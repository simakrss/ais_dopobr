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
