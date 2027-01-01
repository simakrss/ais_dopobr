# Windows PowerShell. No installation, real desktop changes, server or browser launches.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$source = Join-Path $PSScriptRoot 'desktop-ais.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($source, [ref]$null, [ref]$errors)
if ($errors.Count) { throw ($errors.Message -join '; ') }
foreach ($definition in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]}, $true)) {
  Invoke-Expression $definition.Extent.Text
}

function New-ClientFixture([string]$Base) {
  $root = Join-Path $Base 'web-ais'
  foreach ($directory in @("$root\scripts", "$root\.runtime", "$Base\node")) {
    [void][IO.Directory]::CreateDirectory($directory)
  }
  foreach ($file in @('scripts\start-lan-system.js','app-server.js','local-server.js','index.html','app.js')) {
    [IO.File]::WriteAllText("$root\$file", 'fixture')
  }
  [IO.File]::WriteAllText("$root\.runtime\standalone-install.json", '{"version":"1.7.738"}')
  [IO.File]::WriteAllText("$Base\node\node.exe", 'inert fixture')
  [IO.File]::Copy($source, "$root\scripts\desktop-ais.ps1")
  [IO.File]::Copy((Join-Path $PSScriptRoot 'ais-hidden-process.vbs'), "$root\scripts\ais-hidden-process.vbs")
  [IO.File]::Copy((Join-Path (Split-Path -Parent $PSScriptRoot) 'favicon.ico'), "$root\favicon.ico")
  return $root
}
function Assert-DesktopLink([string]$Path, [string]$Root) {
  if (![IO.File]::Exists($Path)) { throw "Shortcut missing: $Path" }
  $link = $script:testShell.CreateShortcut($Path)
  try {
    if ($link.TargetPath -ine (Join-Path ([Environment]::SystemDirectory) 'wscript.exe') -or ![IO.File]::Exists($link.TargetPath)) { throw "Unexpected target: $($link.TargetPath)" }
    $powerShellPath = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    $prefix = '//NoLogo "' + $Root + '\scripts\ais-hidden-process.vbs" "' + $Root + '" "' + $powerShellPath + '" '
    if (!$link.Arguments.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Incorrect hidden host or installation directory' }
    $scriptFile = [regex]::Escape("$Root\scripts\desktop-ais.ps1")
    if ($link.WindowStyle -ne 1 -or $link.Arguments -notmatch '(?:^|\s)-WindowStyle\s+Hidden\b' -or $link.Arguments -notmatch ('-File\s+"' + $scriptFile + '"\s+-Launch$')) { throw "Invalid hidden launch command: $($link.Arguments)" }
    if ($link.WorkingDirectory.TrimEnd('\') -ine $Root) { throw "Incorrect working directory: $($link.WorkingDirectory)" }
    if ((@($link.TargetPath,$link.WorkingDirectory,$link.Arguments,$link.IconLocation) -join ' ') -match 'Y:[\\/]|https?://|install-ais\.ps1') { throw 'Shortcut depends on the distribution or website' }
    $icon = ($link.IconLocation -replace ',\s*0$', '').Trim('"')
    if (!$icon.StartsWith("$Root\", [StringComparison]::OrdinalIgnoreCase) -or ![IO.File]::Exists($icon)) { throw "Incorrect local icon: $icon" }
    $png = [IO.File]::ReadAllBytes("$Root\favicon.ico")
    $ico = [IO.File]::ReadAllBytes($icon)
    if ([BitConverter]::ToString($ico,0,6) -ne '00-00-01-00-01-00' -or
        $ico[6] -ne $png[19] -or $ico[7] -ne $png[23] -or
        [BitConverter]::ToInt32($ico,14) -ne $png.Length -or [BitConverter]::ToInt32($ico,18) -ne 22 -or
        $ico.Length -ne $png.Length + 22 -or
        [Convert]::ToBase64String($ico,22,$png.Length) -cne [Convert]::ToBase64String($png)) { throw 'Incorrect ICO header or embedded PNG' }
  } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($link) }
}
function New-UnrelatedLink([string]$Path) {
  $link = $script:testShell.CreateShortcut($Path)
  try {
    $link.TargetPath = "$env:SystemRoot\System32\notepad.exe"
    $link.Arguments = ''
    $link.Description = 'Чужой ярлык'
    $link.Save()
  } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($link) }
  return (Get-FileHash -LiteralPath $Path).Hash
}

# These replace only the boundaries of the extracted launch functions.
function Test-AisDesktopPort([int]$Port) { return ($Port -eq $script:occupiedPort) }
function Get-Service { throw 'Unexpected service access' }
function Get-CimInstance { return [pscustomobject]@{DriveType=3} }
function Invoke-WebRequest { throw 'Unexpected download' }
function Invoke-RestMethod {
  param([string]$Uri,[string]$Method,[int]$MaximumRedirection=-1)
  if ($Uri -match '^http://127\.0\.0\.1:8081/api/local-launch/([a-f0-9]{32})$') {
    if ($Matches[1] -cne $script:launchId -or $MaximumRedirection -ne 0) { throw 'Unexpected confirmation URL' }
    $script:confirmations++
    if ($script:confirmations -eq 1) { throw 'Transient connection error' }
    return [pscustomobject]@{opened=($script:confirmations -ge 3)}
  }
  if ($Uri -cne 'http://127.0.0.1:8081/api/local-document-services/health' -or ($Method -and $Method -ine 'Get') -or $MaximumRedirection -ne 0) { throw "Unexpected request: $Method $Uri" }
  if ($script:nodeStarted) { $script:workerChecks++ }
  # The first poll after spawning the worker should not yet open a browser.
  $script:ready = $script:hot -or $script:workerChecks -ge 2
  return [pscustomobject]@{appServerAvailable=$script:ready;standaloneUi=$script:isClient;ocrAvailable=$false;documentEditingAvailable=$false}
}
function Start-Sleep {
  $script:sleeps++
  if ($script:sleeps -gt 8) { throw 'Client readiness loop never completed' }
}
function Start-Process {
  param([string]$FilePath,[string]$WorkingDirectory,[string]$WindowStyle,[string]$ArgumentList,[switch]$PassThru)
  if ($FilePath -cmatch '^http://127\.0\.0\.1:8081/#ais-launch=([a-f0-9]{32})$') {
    if (!$script:ready) { throw 'Browser opened before the local gateway was ready' }
    $script:launchId = $Matches[1]
    if (!$script:launches.Add($script:launchId)) { throw 'Reused browser confirmation ID' }
    if ($script:progress.Message -ne 'Открываем АИС в браузере…') { throw 'Browser phase missing' }
    $script:events.Add('browser')
    return
  }
  if ($FilePath -ine ((Split-Path -Parent $script:clientRoot) + '\node\node.exe') -or $WorkingDirectory -ine $script:clientRoot) { throw "Unexpected process: $FilePath" }
  if (!$PassThru -or $WindowStyle -ne 'Hidden') { throw 'Worker must start hidden with its process handle' }
  if ($ArgumentList -ne ('"' + $script:clientRoot + '\scripts\start-lan-system.js" --cloud-client')) { throw "Unexpected worker arguments: $ArgumentList" }
  if ($script:progress.Message -ne 'Запускаем локальный сервер…') { throw 'Server phase missing' }
  $script:events.Add('node')
  $script:nodeStarted = $true
  return [pscustomobject]@{HasExited=$false}
}
function Assert-ClientLaunch([bool]$HotStart, [int]$BusyPort, [string]$Expected, [bool]$StandaloneUi = $true) {
  $script:hot = $HotStart
  $script:occupiedPort = $BusyPort
  $script:isClient = $StandaloneUi
  $script:ready = $false
  $script:nodeStarted = $false
  $script:workerChecks = 0
  $script:sleeps = 0
  $script:confirmations = 0
  $script:launchId = ''
  $script:progress = [hashtable]::Synchronized(@{Message=''})
  $script:events = [Collections.Generic.List[string]]::new()
  $failed = $false
  try { Start-AisDesktopClient -Root $script:clientRoot -Progress $script:progress } catch {
    if (!$BusyPort -or $_.Exception.Message -notmatch 'порт') { throw }
    $failed = $true
  }
  if ($failed -ne [bool]$BusyPort -or ($script:events -join ',') -cne $Expected) { throw "Unexpected launch sequence: $($script:events -join ',')" }
  if ($script:confirmations -ne $(if ($failed) { 0 } else { 3 })) { throw 'Launcher did not wait for browser confirmation' }
}

$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$fixture = Join-Path $temp ('ais-lnk-' + [Guid]::NewGuid().ToString('N'))
$savedNodePath = $env:AIS_NODE_PATH
$testShell = New-Object -ComObject WScript.Shell
try {
  $desktop = Join-Path $fixture "Стол 'АИС' & ярлыки"
  [void][IO.Directory]::CreateDirectory($desktop)
  $primary = Join-Path $desktop 'АИС Допобразование.lnk'
  $fallback = Join-Path $desktop 'АИС Допобразование (локальная).lnk'
  $first = New-ClientFixture "$fixture\Старая АИС"
  $clientRoot = New-ClientFixture "$fixture\Учёба 'АИС' & курсы"
  # Prior releases linked directly to PowerShell. Simulate an existing legacy shortcut.
  $hostScript = Join-Path $first 'scripts\ais-hidden-process.vbs'
  [IO.File]::WriteAllText($hostScript, '')
  Install-AisDesktopShortcut -Root $first -Desktop $desktop
  $legacy = $testShell.CreateShortcut($primary)
  try {
    if ([IO.Path]::GetFileName($legacy.TargetPath) -ine 'powershell.exe' -or $legacy.WindowStyle -ne 7) { throw 'Missing legacy fallback' }
  } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($legacy) }
  [IO.File]::Copy((Join-Path $PSScriptRoot 'ais-hidden-process.vbs'), $hostScript, $true)
  foreach ($installed in @($first,$first,$clientRoot)) {
    Install-AisDesktopShortcut -Root $installed -Desktop $desktop | Out-Null
    Assert-DesktopLink $primary $installed
    if ([IO.Directory]::GetFiles($desktop, '*.lnk').Length -ne 1) { throw 'Duplicate desktop entry' }
  }
  $foreignHash = New-UnrelatedLink $primary
  foreach ($installed in @($first,$clientRoot,$clientRoot)) {
    Install-AisDesktopShortcut -Root $installed -Desktop $desktop | Out-Null
    Assert-DesktopLink $fallback $installed
    if ((Get-FileHash -LiteralPath $primary).Hash -ne $foreignHash -or [IO.Directory]::GetFiles($desktop,'*.lnk').Length -ne 2) { throw 'Unrelated shortcut overwritten or duplicated' }
  }
  $otherHash = New-UnrelatedLink $fallback
  $conflict = $false
  try { Install-AisDesktopShortcut -Root $clientRoot -Desktop $desktop | Out-Null } catch { $conflict = $true }
  if (!$conflict -or (Get-FileHash -LiteralPath $primary).Hash -ne $foreignHash -or (Get-FileHash -LiteralPath $fallback).Hash -ne $otherHash) { throw 'Two unrelated entries were not protected' }

  $launches = [Collections.Generic.HashSet[string]]::new()
  Assert-ClientLaunch $true 0 'browser'
  Assert-ClientLaunch $false 0 'node,browser'
  Assert-ClientLaunch $false 8081 ''
  Assert-ClientLaunch $false 19081 ''
  Assert-ClientLaunch $true 8081 '' $false
  [IO.File]::WriteAllText("$clientRoot\index.html", '')
  $incomplete = $false
  try { Start-AisDesktopClient -Root $clientRoot } catch { $incomplete = $_.Exception.Message -match 'index\.html' }
  if (!$incomplete -or $events.Count) { throw 'Incomplete installation accepted' }
  Write-Output 'PASS: Windows shortcut, ICO, duplicates, launch phases, warm/cold startup, per-launch confirmation with retry, busy ports, foreign gateway and incomplete files'
} finally {
  $env:AIS_NODE_PATH = $savedNodePath
  [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($testShell)
  if ([IO.Directory]::Exists($fixture)) {
    $absolute = (Resolve-Path -LiteralPath $fixture).ProviderPath
    if ([IO.Path]::GetDirectoryName($absolute) -ine $temp -or [IO.Path]::GetFileName($absolute) -notmatch '^ais-lnk-[0-9a-f]{32}$') { throw 'Unsafe fixture cleanup path' }
    Remove-Item -LiteralPath $absolute -Recurse -Force
  }
}
