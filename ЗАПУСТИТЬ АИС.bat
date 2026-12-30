@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "AIS_LAUNCHER_FILE=%~f0"
set "AIS_LAUNCHER_PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if exist "%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe" set "AIS_LAUNCHER_PS=%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
if /i "%AIS_LAUNCHER_VALIDATE_ONLY%"=="1" goto :validate
"%AIS_LAUNCHER_PS%" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "$ErrorActionPreference='Stop';try{$loader={ $ErrorActionPreference='Stop'; try { $s=[IO.File]::ReadAllText($env:AIS_LAUNCHER_FILE,[Text.Encoding]::UTF8); $p=$s -split '(?m)^# AIS_STANDALONE_POWERSHELL\r?$',2; if($p.Count -ne 2 -or !$p[1].Trim()){throw 'Incomplete AIS launcher'}; & ([scriptblock]::Create($p[1])) } catch { Add-Type -AssemblyName System.Windows.Forms; [void][Windows.Forms.MessageBox]::Show($_.Exception.Message,'AIS - PowerShell','OK','Error'); exit 1 } }; Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WorkingDirectory $env:SystemRoot -WindowStyle Hidden -ArgumentList @('-NoLogo','-NoProfile','-STA','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-Command',([char]34+$loader.ToString()+[char]34)) } catch { Add-Type -AssemblyName System.Windows.Forms; [void][Windows.Forms.MessageBox]::Show($_.Exception.Message,'AIS - Windows','OK','Error'); exit 1 }"
exit /b %ERRORLEVEL%
:validate
"%AIS_LAUNCHER_PS%" -NoLogo -NoProfile -NonInteractive -Command "$s=[IO.File]::ReadAllText($env:AIS_LAUNCHER_FILE,[Text.Encoding]::UTF8); $p=$s -split '(?m)^# AIS_STANDALONE_POWERSHELL\r?$',2; & ([scriptblock]::Create($p[1]))"
exit /b %ERRORLEVEL%
# AIS_STANDALONE_POWERSHELL
$ErrorActionPreference = 'Stop'
if ($env:AIS_LAUNCHER_VALIDATE_ONLY -eq '1') { Write-Output 'Standalone launcher: OK (no downloads or installation)'; exit 0 }
# Sysnative only exists for the original 32-bit process.
$env:AIS_LAUNCHER_PS = Join-Path $PSHOME 'powershell.exe'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$publisherPin = 'FAB72DC25B08084C8E7D2782D65D3ECF0A1D7ABDEB36A91790641D515DA26EC2'
$cache = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'AisDopobrBootstrap'
$temporary = $null
function Test-AisPublisher([string]$File) {
  if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { return $false }
  $signature = Get-AuthenticodeSignature -LiteralPath $File
  if ($signature.Status -ne 'Valid' -or -not $signature.SignerCertificate) { return $false }
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash($signature.SignerCertificate.RawData)).Replace('-','') -ceq $publisherPin } finally { $sha.Dispose() }
}
function Assert-AisBundleManifest([string]$File) {
  # Shape preflight only. The signed installer verifies Ed25519 before using files.
  $stream = [IO.File]::Open($File, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    $bytes = New-Object IO.MemoryStream
    try {
      if ($stream.Length -gt 200000) { throw 'Превышен размер списка файлов комплекта АИС.' }
      $buffer = New-Object byte[] 16384
      while (($count = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
        if ($bytes.Length + $count -gt 200000) { throw 'Превышен размер списка файлов комплекта АИС.' }
        $bytes.Write($buffer, 0, $count)
      }
      $json = [Text.Encoding]::UTF8.GetString($bytes.ToArray())
      try { $envelope = $json | ConvertFrom-Json } catch { throw 'Некорректный список файлов комплекта АИС.' }
      if (-not $json.TrimStart().StartsWith('{') -or $envelope -isnot [pscustomobject] -or
          $envelope.payload -isnot [string] -or [string]::IsNullOrWhiteSpace($envelope.payload) -or
          $envelope.signature -isnot [string] -or [string]::IsNullOrWhiteSpace($envelope.signature)) {
        throw 'Некорректный список файлов комплекта АИС.'
      }
    } finally { $bytes.Dispose() }
  } finally { $stream.Dispose() }
}
function Test-AisReady {
  try {
    $health = Invoke-RestMethod -UseBasicParsing -Uri 'http://127.0.0.1:8081/api/local-document-services/health' -TimeoutSec 4
    return ($health.appServerAvailable -eq $true)
  } catch { return $false }
}
function Test-AisPort([int]$Port) {
  $client = New-Object Net.Sockets.TcpClient
  try { return ($client.ConnectAsync('127.0.0.1', $Port).Wait(800) -and $client.Connected) }
  catch { return $false } finally { $client.Dispose() }
}
function Test-AisLocalFile([string]$Path) {
  if ($Path -notmatch '^[A-Za-z]:[\\/]') { return $false }
  $full = [IO.Path]::GetFullPath($Path)
  if ($full -match '\\(YandexDisk|Яндекс[ ._-]?Диск|OneDrive[^\\]*|Dropbox|Google ?Drive|iCloudDrive)\\') { return $false }
  if (-not [IO.File]::Exists($full)) { return $false }
  $drive = $full.Substring(0,2)
  if (-not (Get-CimInstance Win32_Volume -Filter "DriveLetter='$drive' AND DriveType=3")) { return $false }
  while ($full) {
    if ([IO.File]::GetAttributes($full) -band [IO.FileAttributes]::ReparsePoint) { return $false }
    $full = [IO.Path]::GetDirectoryName($full)
  }
  return $true
}
function Find-AisRoot($service) {
  $config = "$env:ProgramData\AisDopobrWeb\service-config.json"
  $record = "$cache\installation.json"
  $roots = @()
  if ($service) {
    try {
      if (Test-Path -LiteralPath $config) {
        $data = Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json
        $roots += @($data.serviceAppRoot, $data.sourceAppRoot)
      }
    } catch { } # Service configuration can be restricted to administrators.
  } elseif (!$service -and (Test-Path -LiteralPath $record)) {
    try {
      $data = Get-Content -LiteralPath $record -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($data.protocol -eq 1) { $roots += $data.appRoot }
    } catch { } # A stale record must not hide a standard installation.
  }
  $roots += @('D:\AIS\web-ais', "$env:SystemDrive\AIS\web-ais", "$(Split-Path -Parent $cache)\AisDopobrLocal\web-ais")
  foreach ($root in $roots | Select-Object -Unique) {
    if (!$root -or $root -notmatch '^[A-Za-z]:[\\/]') { continue }
    $root = [IO.Path]::GetFullPath($root).TrimEnd('\')
    if (!$service -and [IO.Path]::GetFileName($root) -ne 'web-ais') { continue }
    if ($service) {
      if (Test-AisLocalFile "$root\scripts\control-ais-service.ps1") { return $root }
    } elseif ([IO.File]::Exists("$root\.runtime\standalone-install.json") -or
              ([IO.Directory]::Exists("$root\.runtime") -and [IO.File]::Exists("$root\app-server.js"))) {
      return $root
    }
  }
}
function Start-InstalledAis {
  $service = Get-Service -Name 'AisDopobrWeb' -ErrorAction SilentlyContinue
  $url = 'http://127.0.0.1:8081/'
  $ready = Test-AisReady
  if ($service -and $ready) { Start-Process $url; return $true }
  $root = Find-AisRoot $service
  if ($service) {
    if (!$root) { throw 'Служба АИС установлена, но её файлы недоступны. Проверьте папку службы.' }
    & $env:AIS_LAUNCHER_PS -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$root\scripts\control-ais-service.ps1" -Action Start -ShowTray -OpenBrowser -SourceAppRoot $root | Out-Null
    if ($LASTEXITCODE) { throw 'Не удалось запустить службу АИС. Проверьте журнал службы.' }
    return $true
  }
  $client = $root -and [IO.File]::Exists("$root\.runtime\standalone-install.json")
  if ($client) { $url = 'https://edu-plus.ru/lms/' }
  if ($ready) { Start-Process $url; return $true }
  if ((Test-AisPort 8081) -or (Test-AisPort 19081)) {
    throw 'Локальные порты АИС заняты. Если АИС запускается, повторите попытку через минуту.'
  }
  if (!$root) { return $false }
  $worker = "$root\scripts\start-lan-system.js"
  foreach ($file in @($worker, "$root\app-server.js", "$root\local-server.js")) {
    if (!(Test-AisLocalFile $file)) { throw "Проверьте файлы локальной АИС. Недоступен файл $file" }
  }
  $node = "$(Split-Path -Parent $root)\node\node.exe"
  if (!(Test-AisLocalFile $node)) {
    $node = "$env:ProgramFiles\nodejs\node.exe"
    if (!(Test-AisLocalFile $node)) { throw 'Не найден Node.js для запуска установленной АИС.' }
  }
  $arguments = '"' + $worker + '"'
  if ($client) { $arguments += ' --cloud-client' }
  $env:AIS_NODE_PATH = $node
  $process = Start-Process -FilePath $node -WorkingDirectory $root -WindowStyle Hidden -ArgumentList $arguments -PassThru
  $until = [DateTime]::UtcNow.AddSeconds(90)
  do {
    Start-Sleep -Seconds 1
    if (Test-AisReady) { Start-Process $url; return $true }
  } while (!$process.HasExited -and [DateTime]::UtcNow -lt $until)
  throw "Локальная АИС не ответила. Проверьте журналы в $root\tmp\lan-system."
}
function Confirm-AisInstallation {
  Add-Type -AssemblyName System.Windows.Forms
  $owner = New-Object Windows.Forms.Form
  try {
    $owner.ShowInTaskbar = $false
    $owner.StartPosition = 'CenterScreen'
    $owner.Opacity = 0
    $owner.TopMost = $true
    $owner.Show()
    $owner.Activate()
    return ([Windows.Forms.MessageBox]::Show($owner, 'Локальная АИС не найдена. Начать установку? На следующем шаге вы сможете выбрать папку.', 'Установка АИС', 'YesNo', 'Question', 'Button2') -eq 'Yes')
  } finally { $owner.Dispose() }
}
try {
  if (Start-InstalledAis) { exit 0 }
  if (!(Confirm-AisInstallation)) { exit 0 }
  # Another user may have started AIS while the dialog was open.
  if (Start-InstalledAis) { exit 0 }
  $directory = [IO.Path]::GetFullPath($cache)
  while ($directory) {
    if ((Test-Path -LiteralPath $directory) -and ((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Папка установщика является ссылкой. Запуск остановлен.' }
    $parent = [IO.Directory]::GetParent($directory)
    $directory = if ($parent) { $parent.FullName } else { '' }
  }
  [void][IO.Directory]::CreateDirectory($cache)
  $installer = Join-Path $cache 'install-ais.ps1'
  $temporary = Join-Path $cache ('download-' + [Guid]::NewGuid().ToString('N') + '.ps1')
  $downloaded = $false
  $sourceDirectory = ''
  $bundleDirectory = Join-Path (Split-Path -Parent $env:AIS_LAUNCHER_FILE) '_Ресурсы\AIS'
  $bundledInstaller = Join-Path $bundleDirectory 'install-ais.ps1'
  if (Test-Path -LiteralPath $bundleDirectory -PathType Container) {
    if (-not (Test-Path -LiteralPath (Join-Path $bundleDirectory 'latest.json') -PathType Leaf)) { throw 'Комплект установки АИС неполон: отсутствует подписанный список файлов.' }
    Assert-AisBundleManifest (Join-Path $bundleDirectory 'latest.json')
    if (-not (Test-AisPublisher $bundledInstaller)) { throw 'Подпись установщика в комплекте не подтверждена. Файл не запущен.' }
    # Execute only a reverified local copy; the shared folder supplies signed data.
    Copy-Item -LiteralPath $bundledInstaller -Destination $temporary
    $downloaded = $true
    $sourceDirectory = $bundleDirectory
  } else { try {
    Invoke-WebRequest -UseBasicParsing -Uri 'https://edu-plus.ru/lms/updates/launcher/install-ais.ps1' -OutFile $temporary -TimeoutSec 60
    $downloaded = $true
  } catch {
    if (-not (Test-AisPublisher $installer)) { throw 'Не удалось загрузить подписанный установщик. Проверьте интернет и повторите запуск.' }
  } }
  if ($downloaded) {
    if (-not (Test-AisPublisher $temporary)) { throw 'Цифровая подпись или издатель установщика не подтверждены. Файл не запущен.' }
    Move-Item -LiteralPath $temporary -Destination $installer -Force
  }
  if (-not (Test-AisPublisher $installer)) { throw 'Подпись установщика не прошла повторную проверку.' }
  if ($sourceDirectory) { & $installer -SourceDirectory $sourceDirectory } else { & $installer }
  exit $LASTEXITCODE
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Запуск АИС', 'OK', 'Error')
  exit 1
} finally {
  if ($temporary -and (Test-Path -LiteralPath $temporary)) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
}
