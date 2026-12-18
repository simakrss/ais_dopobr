# Private pipe to the shared governor. Never put credentials in argv, files or logs.
$script:HostingFtpProcess=$null
$script:ensuredFtpDirectories=@{}
function ConvertTo-HostingFtpJson([hashtable]$Value,[int]$Depth=4) {
  # Windows PowerShell 5.1 cannot set StandardInputEncoding. ASCII JSON escapes
  # preserve Cyrillic paths and credentials independently of the pipe codepage.
  return [regex]::Replace(($Value|ConvertTo-Json -Compress -Depth $Depth),'[^\x00-\x7F]',{param($match) '\u{0:x4}' -f [int][char]$match.Value})
}
function Start-HostingFtpSession {
  if($script:HostingFtpProcess){return}
  $helper='D:\Jupiter\VITU-Jupiter\runtime\hosting-ftp\rpc.py'
  $python='C:\Python314\python.exe'
  if(!(Test-Path -LiteralPath $helper) -or !(Test-Path -LiteralPath $python)){throw 'Установите общий безопасный модуль FTP Юпитера; публикация остановлена.'}
  $info=New-Object Diagnostics.ProcessStartInfo
  $info.FileName=$python;$info.Arguments='-I -B "'+$helper+'"'
  # -I removes implicit cwd imports; the helper explicitly loads its sibling module.
  $info.UseShellExecute=$false;$info.CreateNoWindow=$true
  $info.RedirectStandardInput=$true;$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
  $info.StandardOutputEncoding=New-Object Text.UTF8Encoding($false)
  $info.EnvironmentVariables['TEMP']='D:\Jupiter\VITU-Jupiter\data\hosting-ftp'
  $info.EnvironmentVariables['TMP']='D:\Jupiter\VITU-Jupiter\data\hosting-ftp'
  $process=New-Object Diagnostics.Process;$process.StartInfo=$info
  if(!$process.Start()){throw 'Не удалось запустить безопасный модуль FTP.'}
  $script:HostingFtpProcess=$process
  $request=@{parentPid=$PID;localRoot=$appRoot;credentials=@{host=$ftpProfile.Server;username=$ftpProfile.Credential.UserName;password=$ftpProfile.Credential.Password;tls=$false}}
  $process.StandardInput.WriteLine((ConvertTo-HostingFtpJson $request));$process.StandardInput.Flush()
  $answer=$process.StandardOutput.ReadLine()
  if(!$answer){throw 'Безопасный модуль FTP завершился до подключения.'}
  $reply=$answer|ConvertFrom-Json
  if(!$reply.ok){throw 'FTP отложен общей политикой. Проверьте состояние Юпитера; повторное подключение автоматически не выполняется.'}
}
function Invoke-HostingFtp([hashtable]$Request,[switch]$AllowMissing) {
  Start-HostingFtpSession
  $script:HostingFtpProcess.StandardInput.WriteLine((ConvertTo-HostingFtpJson $Request 3));$script:HostingFtpProcess.StandardInput.Flush()
  $line=$script:HostingFtpProcess.StandardOutput.ReadLine()
  if(!$line){throw 'FTP-соединение завершилось; повторное подключение отключено.'}
  $reply=$line|ConvertFrom-Json
  if(!$reply.ok){
    if($AllowMissing -and $reply.PSObject.Properties['code'] -and $reply.code -eq 550){return $null}
    throw 'FTP-операция остановлена. Автоматического переподключения нет; детали статуса доступны в Юпитере.'
  }
  return $reply
}
function Stop-HostingFtpSession {
  $process=$script:HostingFtpProcess;$script:HostingFtpProcess=$null
  $script:ensuredFtpDirectories=@{}
  if(!$process){return}
  try{
    if(!$process.HasExited){$process.StandardInput.WriteLine('{"action":"close"}');$process.StandardInput.Flush();$process.StandardInput.Close();if(!$process.WaitForExit(5000)){$process.Kill()}}
  }catch{try{if(!$process.HasExited){$process.Kill()}}catch{}}
  finally{$process.Dispose()}
}
