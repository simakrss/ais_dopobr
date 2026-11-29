param([Parameter(Mandatory=$true)][string]$TestDirectory)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Load only the functions; never execute bootstrap startup, elevation or an installer.
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'bootstrap-local-system.ps1'), [ref]$null, [ref]$null)
foreach ($name in @('Get-WslMsiPackage','Test-WslMsiInstaller','Test-WslDownloadFailure','Invoke-WslMsiSetup','Invoke-WslDownloadFallback','Invoke-WslSetup','Write-WslLog')) {
  $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false)
  Invoke-Expression $definition.Extent.Text
}
function Assert($Condition, $Message) { if (-not $Condition) { throw $Message } }
function Expect-Failure([scriptblock]$Action, $Pattern) {
  try { & $Action; throw 'Expected failure was not raised' } catch { if ($_.Exception.Message -notmatch $Pattern) { throw } }
}
$x64 = Get-WslMsiPackage 'X64'; $arm = Get-WslMsiPackage 'Arm64'
Assert ($x64.Url -eq 'https://github.com/microsoft/WSL/releases/download/3.0.5/wsl.3.0.5.0.x64.msi') 'Unexpected x64 source'
Assert ($arm.Name -eq 'wsl.3.0.5.0.arm64.msi' -and $arm.Sha256 -ne $x64.Sha256) 'Architecture selection failed'
Expect-Failure { Get-WslMsiPackage '../evil' } 'архитектуры'
foreach ($text in @('Запрещено (403).','HTTP 403 Forbidden','0x80190193','network 0x80072ee7','HTTP 503')) {
  Assert (Test-WslDownloadFailure ([pscustomobject]@{Code=1;Text=$text})) "Download failure not recognized: $text"
}
foreach ($text in @('Отказано в доступе 0x80070005','policy 0x800704ec','0x80070659','error 1603','0x80070005 HTTP 403')) {
  Assert (-not (Test-WslDownloadFailure ([pscustomobject]@{Code=1;Text=$text}))) "Must not retry Windows permissions/policy: $text"
}

# Actual file hash, mocked Authenticode certificate (no real executable).
$fixture = Join-Path $TestDirectory 'wsl-signature-fixture.msi'
[IO.File]::WriteAllText($fixture, 'test bytes')
$hash = (Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash
$script:signatureStatus = 'Valid'; $script:subject = 'CN=Microsoft Corporation, O=Microsoft Corporation, C=US'
function Get-AuthenticodeSignature { [pscustomobject]@{Status=$script:signatureStatus;SignerCertificate=[pscustomobject]@{Subject=$script:subject}} }
Assert (Test-WslMsiInstaller $fixture $hash) 'Valid Microsoft package rejected'
Assert (-not (Test-WslMsiInstaller $fixture ('0' * 64))) 'Hash mismatch accepted'
$script:subject = 'CN=Microsoft Corporation, O=Someone Else, C=US'
Assert (-not (Test-WslMsiInstaller $fixture $hash)) 'Another publisher accepted'
$script:subject = 'CN=Microsoft Corporation, O=Microsoft Corporation, C=US'; $script:signatureStatus = 'HashMismatch'
Assert (-not (Test-WslMsiInstaller $fixture $hash)) 'Invalid signature accepted'

# All subsequent operations are mocked: no Windows feature changes or MSI execution.
$downloadRoot = Join-Path $TestDirectory 'wsl-downloads'
$logPath = Join-Path $TestDirectory 'wsl-fallback.log'
function Get-WindowsOptionalFeature { [pscustomobject]@{State='Enabled'} }
function Enable-WindowsOptionalFeature { throw 'Must not change Windows features in this test' }
function Get-Command { [pscustomobject]@{Source='wsl.exe'} }
function Test-WslReady { return $script:ready }
function Get-WslMsiPackage { return $x64 }
function Test-WslMsiInstaller { return $script:verified }
function Invoke-VerifiedDownload($Url, $Destination) {
  Assert ($Url -eq $x64.Url -and $Destination -eq (Join-Path $downloadRoot $x64.Name)) 'Unexpected download target'
  $script:downloads++; $script:verified = $script:downloadValid
  if ($script:downloadFailure) { throw 'Network unreachable' }
}
function Invoke-BootstrapProbe($FilePath, $Arguments, $TimeoutMilliseconds, $LogPath) {
  $script:calls += $Arguments
  if ($Arguments -eq '--help') { return [pscustomobject]@{Code=0;Text=$script:help} }
  if ($Arguments -eq '--version') { return [pscustomobject]@{Code=1;Text='unknown option'} }
  if ($Arguments -like '--*') { return [pscustomobject]@{Code=1;Text='Запрещено (403).'} }
  Assert ([IO.Path]::GetFileName($FilePath) -eq 'msiexec.exe') 'Unexpected process'
  Assert ($script:verified) 'Unverified MSI started'
  Assert ($Arguments.Contains('/qn /norestart REBOOT=ReallySuppress') -and $Arguments.Contains('/L*v "')) 'Missing unattended/reboot/log options'
  $script:installs++
  if ($script:msiCode -eq 0) { $script:ready = $script:readyAfterInstall }
  return [pscustomobject]@{Code=$script:msiCode;Text='MSI test result'}
}
function Reset-Fixture {
  $script:ready=$false; $script:verified=$false; $script:downloadValid=$true; $script:downloadFailure=$false
  $script:readyAfterInstall=$true; $script:msiCode=0; $script:help='--install --no-distribution'
  $script:downloads=0; $script:installs=0; $script:calls=@()
}
Reset-Fixture
Assert ((Invoke-WslSetup $logPath) -eq 0 -and $script:installs -eq 1 -and $script:downloads -eq 1) 'Fresh Windows 11 / 403 fallback failed'
Assert (-not ($script:calls -match '--web-download')) 'Unsupported inbox flag used'
Assert ([IO.File]::ReadAllText($logPath).Contains('Запрещено (403)')) 'Original Windows error lost'
Reset-Fixture; $script:help='--web-download'; $script:verified=$true
Assert ((Invoke-WslSetup $logPath) -eq 0 -and $script:downloads -eq 0) 'Verified cache not reused'
Assert ($script:calls[2] -eq '--install --no-distribution --web-download' -and $script:calls[3] -eq '--install --no-distribution') 'Channel order changed'
Reset-Fixture; $script:msiCode=3010
Assert ((Invoke-WslSetup $logPath) -eq 3010) 'MSI reboot must use existing resume workflow'
Reset-Fixture; $script:downloadValid=$false
Expect-Failure { Invoke-WslSetup $logPath } 'SHA-256'
Assert ($script:installs -eq 0) 'Invalid MSI executed'
Reset-Fixture; $script:downloadFailure=$true
Expect-Failure { Invoke-WslSetup $logPath } '403.*Network unreachable'
Assert ($script:installs -eq 0) 'MSI executed after failed download'
Reset-Fixture; $script:msiCode=1603
Expect-Failure { Invoke-WslSetup $logPath } '1603'
Reset-Fixture; $script:msiCode=1618
Expect-Failure { Invoke-WslSetup $logPath } 'другую программу'
Reset-Fixture; $script:readyAfterInstall=$false
Expect-Failure { Invoke-WslSetup $logPath } 'проверка готовности'
Write-Host 'WSL MSI fallback: OK (403, x64/ARM64, hash, publisher, cache, reboot, failure handling)'
