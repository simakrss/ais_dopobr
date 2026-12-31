$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'install-standalone.ps1'), [ref]$null, [ref]$null)
$definition = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-StandaloneInstallBase' }, $false)
Invoke-Expression $definition.Extent.Text
function Drive([string]$Name, [IO.DriveType]$Type = 'Fixed', [bool]$Ready = $true) {
  [pscustomobject]@{Name=$Name; DriveType=$Type; IsReady=$Ready}
}
function Expect([string]$Expected, $Drives, [string]$SystemDirectory = 'C:\Windows\System32') {
  $actual = Get-StandaloneInstallBase -Drives $Drives -SystemDirectory $SystemDirectory
  if ($actual -cne $Expected) { throw "Expected $Expected; got $actual" }
}
Expect 'D:\AIS' @((Drive 'C:\'), (Drive 'D:\'))
Expect 'C:\AIS' @((Drive 'C:\'))
Expect 'C:\AIS' @((Drive 'C:\'), (Drive 'D:\' 'Network'))
Expect 'C:\AIS' @((Drive 'C:\'), (Drive 'D:\' 'Removable'))
Expect 'C:\AIS' @((Drive 'C:\'), (Drive 'D:\' 'CDRom'))
Expect 'C:\AIS' @((Drive 'C:\'), (Drive 'D:\' 'Fixed' $false))
Expect 'E:\AIS' @((Drive 'E:\'), (Drive 'D:\' 'Network')) 'E:\Windows\System32'
try {
  [void](Get-StandaloneInstallBase -Drives @((Drive 'D:\' 'Network')) -SystemDirectory 'C:\Windows\System32')
  throw 'Nonlocal install directory was accepted'
} catch { if ($_.Exception.Message -notmatch 'Не найден локальный диск') { throw } }
Write-Output 'PASS: standalone installation uses D:\AIS or the fixed Windows drive; network, removable and unavailable drives rejected.'
foreach ($name in @('Assert-LocalPath','Resolve-InstallDirectory','Set-InstallDirectory','Test-InstalledFiles','Find-ExistingRoot','Remember-StandaloneInstallation')) {
  $definition = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$false)
  Invoke-Expression $definition.Extent.Text
}
$testDrives = @((Drive 'C:\'),(Drive 'D:\'),(Drive 'N:\' 'Network'))
if ((Resolve-InstallDirectory ' D:\AIS Custom ' $testDrives) -cne 'D:\AIS Custom') { throw 'Custom path not accepted' }
foreach ($invalid in @('\\server\share\AIS','AIS','D:\','N:\AIS','D:\YandexDisk\AIS','D:\OneDrive - Work\AIS')) {
  $rejected=$false
  try { [void](Resolve-InstallDirectory $invalid $testDrives) } catch { $rejected=$true }
  if (-not $rejected) { throw ('Unsafe target accepted: '+$invalid) }
}
$fixture=Join-Path ([IO.Path]::GetTempPath()) ('ais-install-location-'+[Guid]::NewGuid().ToString('N'))
try {
  [void][IO.Directory]::CreateDirectory($fixture)
  $utf8=New-Object Text.UTF8Encoding($false)
  $custom=Join-Path $fixture "Папка 'АИС' & документы"
  Set-InstallDirectory $custom
  if ($appRoot -ne (Join-Path $custom 'web-ais') -or $resumeStatePath -ne (Join-Path $custom 'resume-install.json') -or $resumeScriptPath -ne (Join-Path $custom 'resume-install.ps1')) { throw 'Selected directory was not applied to runtime and resume' }
  [void][IO.Directory]::CreateDirectory((Join-Path $appRoot '.runtime'))
  [IO.File]::WriteAllText((Join-Path $appRoot '.runtime\standalone-install.json'), '{}')
  [void][IO.Directory]::CreateDirectory((Join-Path $appRoot 'scripts'))
  [IO.File]::WriteAllText((Join-Path $appRoot 'scripts\bootstrap-local-system.ps1'), '# fixture only')
  $installRecordPath=Join-Path $fixture 'cache\installation.json'
  Remember-StandaloneInstallation
  $expectedRoot=$appRoot
  # Ignore the real service on this test machine; do not modify it or its files.
  function Test-Path {
    param([string]$LiteralPath,[string]$PathType)
    if ($LiteralPath -like '*AisDopobrWeb\service-config.json') { return $false }
    $arguments=@{LiteralPath=$LiteralPath}
    if ($PathType) {$arguments.PathType=$PathType}
    Microsoft.PowerShell.Management\Test-Path @arguments
  }
  $appRoot=Join-Path $fixture 'fresh-default\web-ais'
  if ((Find-ExistingRoot) -ceq $expectedRoot) { throw 'A marker without the application must not bypass confirmation' }
  foreach ($file in @('app-server.js', 'local-server.js', 'scripts\start-lan-system.js', 'index.html', 'app.js')) {
    [IO.File]::WriteAllText((Join-Path $expectedRoot $file), 'fixture')
  }
  if ((Find-ExistingRoot) -cne $expectedRoot) { throw 'Custom installation was not reused' }
  $resumeRoot=Join-Path $fixture 'resume-other-drive\web-ais'
  [void][IO.Directory]::CreateDirectory((Join-Path $resumeRoot 'scripts'))
  [IO.File]::WriteAllText((Join-Path $resumeRoot 'scripts\bootstrap-local-system.ps1'), '# fixture only')
  if ((Find-ExistingRoot -ResumeRoot $resumeRoot) -cne $resumeRoot) { throw 'Resume followed another recorded installation' }
  $missingRejected=$false
  try { [void](Find-ExistingRoot -ResumeRoot (Join-Path $fixture 'missing')) } catch {$missingRejected=$true}
  if (-not $missingRejected) {throw 'Missing resume root silently switched installation'}
  [IO.File]::WriteAllText($installRecordPath,'not-json')
  if ((Find-ExistingRoot) -cne '') { throw 'Corrupt root record should be ignored' }
} finally {
  if ([IO.Path]::GetDirectoryName($fixture).TrimEnd('\') -ine [IO.Path]::GetTempPath().TrimEnd('\') -or [IO.Path]::GetFileName($fixture) -notlike 'ais-install-location-*') {throw 'Unexpected test cleanup path'}
  Remove-Item -LiteralPath $fixture -Recurse -Force
}
Write-Output 'PASS: custom directory validation, runtime/resume paths and remembered installation; no service changes.'
