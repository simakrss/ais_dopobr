$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# Real WinForms controls and filesystem in a disposable fixture. No downloads,
# production installation, services, startup registration or credentials.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$sourcePath = Join-Path $PSScriptRoot 'install-standalone.ps1'
$source = [IO.File]::ReadAllText($sourcePath)
$ast = [Management.Automation.Language.Parser]::ParseFile($sourcePath, [ref]$null, [ref]$null)
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('ais-install-lifecycle-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($fixture)
$installBase = Join-Path $fixture "Новая АИС & папка"
$utf8 = New-Object Text.UTF8Encoding($false)
$localUrl = 'http://127.0.0.1:8081/'
if ($source -match '\$cloudUrl' -or $source -notmatch 'Start-Process \$localUrl' -or $source -notmatch 'if \(\$existing -and \$health -and \$health.appServerAvailable') { throw 'Standalone launch must require an installation and open the local address' }
foreach ($name in @('Assert-LocalPath','Update-Ui','Step','Set-InstallDirectory','Resolve-InstallDirectory','Select-InstallDirectory','Initialize-InstallationDiagnostics','Initialize-InstallDirectory')) {
  $definition = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name}, $false)
  if (-not $definition) { throw ('Missing function: ' + $name) }
  Invoke-Expression $definition.Extent.Text
}
$uiStart = $source.IndexOf('$form = New-Object Windows.Forms.Form')
$uiEnd = $source.IndexOf('function Update-Ui', $uiStart)
if ($uiStart -lt 0 -or $uiEnd -le $uiStart) { throw 'UI fixture boundary missing' }
Invoke-Expression $source.Substring($uiStart, $uiEnd - $uiStart)
$diagnosticDirectory = Join-Path $fixture 'bootstrap-logs'
$diagnosticPath = Join-Path $diagnosticDirectory 'installation.log'
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 200
$timer.Add_Tick({
  foreach ($window in @([Windows.Forms.Application]::OpenForms)) {
    if ($window.Text -eq 'Папка установки АИС') {
      $timer.Stop()
      @($window.Controls | Where-Object { $_.Text -eq 'Продолжить' })[0].PerformClick()
    }
  }
})
try {
  if ($open.Enabled) { throw 'Local browser button enabled before app readiness' }
  Initialize-InstallationDiagnostics
  Step 'Starting before installation directory exists'
  if (-not (Test-Path -LiteralPath $diagnosticPath) -or (Test-Path -LiteralPath $installBase)) { throw 'Early diagnostics depend on installation directory' }
  $form.Show(); Update-Ui
  $form.Close(); Update-Ui
  if ($form.IsDisposed -or -not $form.Visible) { throw 'Busy installer disappeared without a tray' }
  $timer.Start()
  $selected = Select-InstallDirectory $installBase
  if ($selected -cne $installBase) { throw 'Path dialog did not return selected directory' }
  if (-not $form.Visible) { throw 'Progress window disappeared after path choice' }
  $beforeLog = $diagnosticPath
  Set-InstallDirectory $selected
  Initialize-InstallDirectory
  if (-not (Test-Path -LiteralPath $installBase -PathType Container)) { throw 'Confirmed folder was not created' }
  if (@(Get-ChildItem -LiteralPath $installBase -Force).Count) { throw 'Write probe was left behind' }
  if ($diagnosticPath -cne $beforeLog) { throw 'Path selection lost bootstrap diagnostics' }
  # A non-directory target reproduces a creation failure without changing ACLs.
  $blockedPath = Join-Path $fixture 'occupied'
  [IO.File]::WriteAllText($blockedPath, 'keep')
  Set-InstallDirectory $blockedPath
  $failed = $false
  try { Initialize-InstallDirectory } catch { $failed = $true; Step ('Ошибка: ' + $_.Exception.Message) }
  if (-not $failed -or -not $form.Visible -or $label.Text -notmatch 'Не удалось создать папку') { throw 'Creation error was hidden or unhelpful' }
  if ([IO.File]::ReadAllText($diagnosticPath) -notmatch [regex]::Escape($blockedPath)) { throw 'Creation failure was not logged outside failed target' }
  if ([IO.File]::ReadAllText($blockedPath) -cne 'keep') { throw 'Existing file was modified' }
  $script:working = $false
  $close.Enabled = $true
  $close.PerformClick()
  if (-not $form.IsDisposed) { throw 'Completed/failed installer did not close' }
  Write-Output 'PASS: real path selection, visible busy progress, early logs, immediate directory creation, write check, visible creation errors and close.'
} finally {
  $timer.Stop(); $timer.Dispose()
  $script:working = $false
  if (-not $form.IsDisposed) { $form.Dispose() }
  if ([IO.Path]::GetDirectoryName($fixture).TrimEnd('\') -ine [IO.Path]::GetTempPath().TrimEnd('\') -or [IO.Path]::GetFileName($fixture) -notlike 'ais-install-lifecycle-*') { throw 'Unexpected fixture cleanup path' }
  Remove-Item -LiteralPath $fixture -Recurse -Force
}
