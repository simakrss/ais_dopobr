$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$base=if($env:AIS_TEST_TEMP){$env:AIS_TEST_TEMP}else{'D:\Jupiter\AIS-Tests'}
$root=Join-Path $base ('hosting-ftp-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root -Force|Out-Null
$appRoot=$root
. (Join-Path $PSScriptRoot 'hosting-ftp-client.ps1')
$fixture=@{path='/fixture/путь';value='данные'}
$wire=ConvertTo-HostingFtpJson $fixture
if($wire-match '[^\x00-\x7F]' -or ($wire|ConvertFrom-Json).path-ne$fixture.path){throw 'Windows PowerShell pipe encoding is not portable'}
[IO.File]::WriteAllText((Join-Path $root 'fixture.js'),'new-content')
$source=Join-Path $PSScriptRoot 'deploy-lms.ps1'
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'Publisher syntax failed'}
$names=@('Invoke-FtpTransferWithRetry','Get-FtpFileSize','Ensure-FtpDirectory','Remove-FtpFileIfExists','Rename-FtpFile','Rename-FtpFileIfExists','Send-FtpFile','Publish-FileTarget')
foreach($function in $ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in $names},$true)){
  Invoke-Expression $function.Extent.Text
}
function Invoke-HostingFtp([hashtable]$Request,[switch]$AllowMissing){
  $path=$Request.path;$script:requests+=,$Request.action
  switch($Request.action){
    'mkdir' {return [pscustomobject]@{ok=$true}}
    'upload' {$script:remote[$path]=[IO.File]::ReadAllText($Request.local);return [pscustomobject]@{ok=$true}}
    'size' {if(!$script:remote.ContainsKey($path)){if($AllowMissing){return $null};throw 'Missing fixture'};$length=[Text.Encoding]::UTF8.GetByteCount($script:remote[$path]);if($script:badSize){$length+=1};return [pscustomobject]@{ok=$true;value=$length}}
    'delete' {$script:remote.Remove($path);return [pscustomobject]@{ok=$true}}
    'rename' {if(!$script:remote.ContainsKey($path)){if($AllowMissing){return $null};throw 'Missing fixture'};$target=$path.Substring(0,$path.LastIndexOf('/')+1)+$Request.name;$script:remote[$target]=$script:remote[$path];$script:remote.Remove($path);return [pscustomobject]@{ok=$true}}
    default {throw 'Unexpected operation'}
  }
}
function Invoke-FtpCommand([hashtable]$Command,[switch]$AllowMissing){
  $request=@{action=$Command.op;path=$Command.path}
  foreach($name in @('local','name')){if($Command.ContainsKey($name)){$request[$name]=$Command[$name]}}
  $reply=Invoke-HostingFtp $request -AllowMissing:$AllowMissing
  if($null-eq$reply){return $null}
  if($Command.op-eq'size'){return $reply.value}
  return $true
}
$script:ensuredFtpDirectories=@{};$script:remote=@{'/edu-plus.ru/public_html/lms/fixture.js'='old-content'};$script:requests=@();$script:badSize=$false
$result=Publish-FileTarget 'fixture.js' '/edu-plus.ru/public_html/lms/fixture.js' 'fixture'
if($result.Status-ne'uploaded' -or $script:remote['/edu-plus.ru/public_html/lms/fixture.js']-ne'new-content' -or $script:remote.Count-ne1){throw 'Verified publication changed its atomic behavior'}
$script:ensuredFtpDirectories=@{};$script:remote=@{'/edu-plus.ru/public_html/lms/fixture.js'='old-content'};$script:requests=@();$script:badSize=$true;$failed=$false
try{Publish-FileTarget 'fixture.js' '/edu-plus.ru/public_html/lms/fixture.js' 'fixture'|Out-Null}catch{$failed=$true}
if(!$failed -or $script:remote['/edu-plus.ru/public_html/lms/fixture.js']-ne'old-content' -or $script:remote.Count-ne1){throw 'Verification failure did not restore the previous file'}
if(Get-Command Invoke-FtpTransferWithRetry -ErrorAction SilentlyContinue){
  $script:attempts=0;$failed=$false
  try{Invoke-FtpTransferWithRetry {$script:attempts++;throw 'synthetic transfer failure'} 'fixture'}catch{$failed=$true}
  if(!$failed -or $script:attempts-ne1){throw 'Blind retry remains'}
}
foreach($file in Get-ChildItem -LiteralPath $PSScriptRoot -Filter 'deploy-lms*.ps1'){
  $content=[IO.File]::ReadAllText($file.FullName)
  $direct=($content-match "hosting-ftp-client\.ps1" -and $content-match 'finally \{ Stop-HostingFtpSession \}')
  $bridge=($content-match 'ftp-publisher\.js' -and $content-match 'Close-FtpSession')
  if($content-match '\[Net\.FtpWebRequest\]' -or (!$direct -and !$bridge)){throw 'Ungoverned publisher entry point remains'}
  $null=[Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$tokens,[ref]$errors)
  if($errors.Count){throw 'An entry point does not parse'}
}
Write-Output 'PASS: atomic publish, size-failure rollback, no blind retry, governed entry points. No FTP connection opened.'
