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
function Get-AisReadyHealth {
  try {
    $health = Invoke-RestMethod -UseBasicParsing -Uri 'http://127.0.0.1:8081/api/local-document-services/health' -MaximumRedirection 0 -TimeoutSec 4
    # OCR and the editor may still be starting. Their status fields identify the local gateway.
    if ($health.appServerAvailable -is [bool] -and $health.appServerAvailable -and
        $health.ocrAvailable -is [bool] -and $health.documentEditingAvailable -is [bool]) { return $health }
  } catch { return $null }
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
  if (-not [IO.File]::Exists($full) -or [IO.FileInfo]::new($full).Length -eq 0) { return $false }
  $drive = $full.Substring(0,2)
  if (-not (Get-CimInstance Win32_Volume -Filter "DriveLetter='$drive' AND DriveType=3")) { return $false }
  while ($full) {
    if ([IO.File]::GetAttributes($full) -band [IO.FileAttributes]::ReparsePoint) { return $false }
    $full = [IO.Path]::GetDirectoryName($full)
  }
  return $true
}
$defaultAisRoot = 'D:\AIS\web-ais'
$legacyAisRoots = @("$env:SystemDrive\AIS\web-ais", "$(Split-Path -Parent $cache)\AisDopobrLocal\web-ais")
function Test-AisInstallOnD([string]$Root) {
  if (!$Root -or $Root -eq $defaultAisRoot -or $Root -notin $legacyAisRoots -or
      !(Test-AisLocalFile "$Root\.runtime\standalone-install.json")) { return $false }
  try {
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($defaultAisRoot))
    $base = [IO.Path]::GetDirectoryName($defaultAisRoot)
    return ($drive.DriveType -eq [IO.DriveType]::Fixed -and $drive.IsReady -and !(Test-Path -LiteralPath $base))
  } catch { return $false }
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
  $roots += @($defaultAisRoot) + $legacyAisRoots
  foreach ($root in $roots | Select-Object -Unique) {
    if (!$root -or $root -notmatch '^[A-Za-z]:[\\/]') { continue }
    try { $root = [IO.Path]::GetFullPath($root).TrimEnd('\') } catch { continue }
    if (!$service -and [IO.Path]::GetFileName($root) -ne 'web-ais') { continue }
    if (!$service -and ![IO.Directory]::Exists("$root\.runtime")) { continue }
    if ($service -and !(Test-AisLocalFile "$root\scripts\control-ais-service.ps1")) { continue }
    $complete = $true
    foreach ($file in @('app-server.js', 'local-server.js', 'scripts\start-lan-system.js', 'index.html', 'app.js')) {
      if (!(Test-AisLocalFile "$root\$file")) { $complete = $false; break }
    }
    if ($complete) { return $root }
  }
}
# BEGIN AIS PROGRESS (generated from scripts/desktop-ais.ps1)
function Show-AisDesktopProgress($State, [string]$Root) {
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  [Windows.Forms.Application]::EnableVisualStyles()
  $form = New-Object Windows.Forms.Form
  $timer = New-Object Windows.Forms.Timer
  $icon = $null
  $image = $null
  try {
    $form.Text = 'Запуск АИС'
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedSingle'
    $form.MaximizeBox = $false
    $form.BackColor = [Drawing.Color]::White
    $form.AutoScaleDimensions = [Drawing.SizeF]::new(96,96)
    $form.AutoScaleMode = 'Dpi'
    $form.ClientSize = [Drawing.Size]::new(424,126)
    $inset = 24
    try {
      $iconPath = Join-Path $Root '.runtime\desktop-ais.ico'
      if ([IO.File]::Exists($iconPath)) {
        $icon = [Drawing.Icon]::new($iconPath)
        $form.Icon = $icon
        $image = $icon.ToBitmap()
      } else {
        # A server installation has the PNG logo but no desktop shortcut.
        $source = [Drawing.Image]::FromFile((Join-Path $Root 'favicon.ico'))
        try { $image = [Drawing.Bitmap]::new($source) } finally { $source.Dispose() }
      }
      $logo = New-Object Windows.Forms.PictureBox
      $logo.SetBounds(24,22,52,52)
      $logo.SizeMode = 'Zoom'
      $logo.Image = $image
      $form.Controls.Add($logo)
      $inset = 92
    } catch { } # The launcher can still report progress if its icon was removed.
    $heading = New-Object Windows.Forms.Label
    $heading.SetBounds($inset,20,(408 - $inset),30)
    $heading.Font = [Drawing.Font]::new('Segoe UI',14,[Drawing.FontStyle]::Bold)
    $heading.ForeColor = [Drawing.Color]::FromArgb(19,63,58)
    $heading.Text = 'АИС Допобразование'
    $status = New-Object Windows.Forms.Label
    $status.SetBounds($inset,53,(408 - $inset),26)
    $status.Font = [Drawing.Font]::new('Segoe UI',10)
    $status.ForeColor = [Drawing.Color]::FromArgb(65,91,85)
    $status.Text = $State.Message
    $bar = New-Object Windows.Forms.ProgressBar
    $bar.SetBounds(24,93,376,10)
    $bar.AccessibleName = 'Загрузка АИС'
    $bar.Style = 'Marquee'
    $bar.MarqueeAnimationSpeed = 24
    $form.Controls.AddRange(@($heading, $status, $bar))
    $form.Add_Shown({ $form.Activate(); $State.Visible = $true })
    $timer.Interval = 80
    $timer.Add_Tick({
      if ($State.Finished) { $form.Close(); return }
      if ($status.Text -ne $State.Message) { $status.Text = $State.Message }
    })
    $timer.Start()
    if (!$State.Finished) { [void]$form.ShowDialog() }
  } finally {
    $timer.Dispose()
    $form.Dispose()
    if ($image) { $image.Dispose() }
    if ($icon) { $icon.Dispose() }
  }
}

function Start-AisDesktopWithProgress([string]$Root, [scriptblock]$LaunchAction) {
  # Keep the UI responsive even while PowerShell waits for a port or an HTTP timeout.
  $state = [hashtable]::Synchronized(@{ Message='Проверяем готовность системы…'; Visible=$false; Finished=$false })
  $space = [RunspaceFactory]::CreateRunspace()
  $space.ApartmentState = 'STA'
  $ui = [PowerShell]::Create()
  $handle = $null
  try {
    $space.Open()
    $ui.Runspace = $space
    [void]$ui.AddScript((Get-Command Show-AisDesktopProgress).Definition).AddArgument($state).AddArgument($Root)
    $handle = $ui.BeginInvoke()
    $wait = [Diagnostics.Stopwatch]::StartNew()
    while (!$state.Visible -and !$handle.IsCompleted -and $wait.ElapsedMilliseconds -lt 2000) {
      Start-Sleep -Milliseconds 25
    }
    & $LaunchAction $state
  } finally {
    $state.Finished = $true
    if ($handle) {
      if (!$handle.AsyncWaitHandle.WaitOne(2000)) { $ui.Stop() }
      try { [void]$ui.EndInvoke($handle) } catch { [Console]::Error.WriteLine($_.Exception.Message) }
    }
    $ui.Dispose()
    $space.Dispose()
  }
}

function Open-AisDesktopBrowser($Progress) {
  $id = [Guid]::NewGuid().ToString('N')
  $url = 'http://127.0.0.1:8081/' + '#ais-launch=' + $id
  if ($Progress) { $Progress.Message = 'Открываем АИС в браузере…' }
  Start-Process -FilePath $url
  # The shell can return before the browser even starts. Wait only for this launch,
  # and never leave the progress window open indefinitely if the browser is closed.
  $confirmation = 'http://127.0.0.1:8081/api/local-launch/' + $id
  $wait = [Diagnostics.Stopwatch]::StartNew()
  while ($wait.Elapsed.TotalSeconds -lt 40) {
    Start-Sleep -Milliseconds 250
    try {
      $reply = Invoke-RestMethod -UseBasicParsing -Uri $confirmation -TimeoutSec 2 -MaximumRedirection 0
      if ($reply.opened -is [bool] -and $reply.opened) { return }
    } catch { } # The local gateway may be restarting for an update.
  }
}

# END AIS PROGRESS
function Test-AisBrowserConfirmation {
  # Older gateways do not understand launch IDs. Probe with a constant, never a real launch ID.
  try {
    $probe = Invoke-RestMethod -UseBasicParsing -Uri 'http://127.0.0.1:8081/api/local-launch/00000000000000000000000000000000' -MaximumRedirection 0 -TimeoutSec 2
    return ($probe.opened -is [bool])
  } catch { return $false }
}
function Open-LocalAis($health, [bool]$client, $progress) {
  $currentClient = $health.standaloneUi -is [bool] -and $health.standaloneUi
  if ((!$client -or $currentClient) -and (Test-AisBrowserConfirmation)) {
    Open-AisDesktopBrowser $progress
    return
  }
  $progress.Message = 'Открываем АИС в браузере…'
  Start-Process 'http://127.0.0.1:8081/'
  $progress.Finished = $true
  if (!$client -or $currentClient) { return }
  # Older document-only clients need their regular update. Never create an activity
  # lease, request a forced update, or trust arbitrary text from a local response.
  $detail = 'Дождитесь автоматического обновления в открытой вкладке АИС.'
  try {
    $status = Invoke-RestMethod -UseBasicParsing -Method Get -Uri 'http://127.0.0.1:8081/api/local-update/status' -MaximumRedirection 0 -TimeoutSec 3
    if ($status.protocol -eq 1) {
      if ($status.phase -in @('downloading','warning','draining','installing','restarting','rollback')) {
        $detail = 'Обновление уже выполняется. Дождитесь его завершения.'
      } elseif ($status.phase -eq 'waiting') {
        $detail = 'Сохраните изменения и закройте карточки в АИС, чтобы обновление продолжилось.'
      } elseif ($status.phase -in @('error','recovery-error')) {
        $detail = 'Не удалось обновить АИС. Проверьте уведомление об обновлении в открытой вкладке.'
      }
    }
  } catch { $detail = 'Статус обновления недоступен. Проверьте уведомления в открытой вкладке АИС.' }
  $message = 'Установлена старая версия АИС. Для входа через 127.0.0.1 требуется штатное обновление.' + [Environment]::NewLine + $detail
  Show-AisDialog $message -Notice
}
function Start-InstalledAis($service, [string]$root) {
  Start-AisDesktopWithProgress $root {
    param($progress)
    Start-InstalledAisCore $service $root $progress
  }
}
function Start-InstalledAisCore($service, [string]$root, $progress) {
  $client = !$service -and $root -and [IO.File]::Exists("$root\.runtime\standalone-install.json")
  $health = Get-AisReadyHealth
  if ($health -and ($root -or ($service -and $service.Status -eq 'Running'))) {
    Open-LocalAis $health $client $progress
    return
  }
  if ($service) {
    if (!$root) { throw 'Служба АИС установлена, но её файлы недоступны. Проверьте папку службы.' }
    $progress.Message = 'Запускаем службу АИС…'
    & $env:AIS_LAUNCHER_PS -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$root\scripts\control-ais-service.ps1" -Action Start -ShowTray -SourceAppRoot $root | Out-Null
    $health = Get-AisReadyHealth
    if ($LASTEXITCODE -or !$health) { throw 'Не удалось запустить службу АИС. Проверьте журнал службы.' }
    Open-LocalAis $health $false $progress
    return
  }
  if ((Test-AisPort 8081) -or (Test-AisPort 19081)) {
    throw 'Локальные порты АИС заняты. Если АИС запускается, повторите попытку через минуту.'
  }
  $progress.Message = 'Запускаем локальный сервер…'
  $worker = "$root\scripts\start-lan-system.js"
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
    $health = Get-AisReadyHealth
    if ($health) { Open-LocalAis $health $client $progress; return }
  } while (!$process.HasExited -and [DateTime]::UtcNow -lt $until)
  throw "Локальная АИС не ответила. Проверьте журналы в $root\tmp\lan-system."
}
function Confirm-AisInstallation([string]$ExistingRoot = '') {
  $message = 'Локальная АИС не найдена. Начать установку? На следующем шаге вы сможете выбрать папку.'
  if ($ExistingRoot) {
    $message = "Локальная АИС найдена в $ExistingRoot." + [Environment]::NewLine +
      'Установить новую копию в D:\AIS? Прежняя папка останется без изменений.' + [Environment]::NewLine +
      'Нажмите «Нет», чтобы открыть имеющуюся копию на http://127.0.0.1:8081/.'
  }
  return (Show-AisDialog $message)
}
function Show-AisDialog([string]$Message, [switch]$Notice) {
  Add-Type -AssemblyName System.Windows.Forms
  $owner = New-Object Windows.Forms.Form
  try {
    $owner.ShowInTaskbar = $false
    $owner.StartPosition = 'CenterScreen'
    $owner.Opacity = 0
    $owner.TopMost = $true
    $owner.Show()
    $owner.Activate()
    if ($Notice) {
      [void][Windows.Forms.MessageBox]::Show($owner, $Message, 'Обновление АИС', 'OK', 'Information')
      return
    }
    return ([Windows.Forms.MessageBox]::Show($owner, $message, 'Установка АИС', 'YesNo', 'Question', 'Button2') -eq 'Yes')
  } finally { $owner.Dispose() }
}
try {
  $service = Get-Service -Name 'AisDopobrWeb' -ErrorAction SilentlyContinue
  $root = Find-AisRoot $service
  $installOnD = $false
  if ($service -or $root) {
    $installOnD = !$service -and (Test-AisInstallOnD $root) -and (Confirm-AisInstallation $root)
    if (!$installOnD) { Start-InstalledAis $service $root; exit 0 }
  } elseif (!(Confirm-AisInstallation)) { exit 0 }
  # Another user may have started or installed AIS while the dialog was open.
  $service = Get-Service -Name 'AisDopobrWeb' -ErrorAction SilentlyContinue
  $currentRoot = Find-AisRoot $service
  if ($installOnD) {
    if ($service -or $root -ne $currentRoot -or !(Test-AisInstallOnD $currentRoot)) {
      throw 'Папка установки или состояние АИС изменились. Повторите запуск.'
    }
  } elseif ($service -or $currentRoot) { Start-InstalledAis $service $currentRoot; exit 0 }
  if ((Get-AisReadyHealth) -or (Test-AisPort 8081) -or (Test-AisPort 19081)) {
    if ($installOnD) { throw 'Сначала остановите старую АИС через значок на панели задач, затем повторите установку в D:\AIS.' }
    throw 'Порты 8081 или 19081 заняты, а папка локальной АИС не найдена. Освободите порты и повторите установку.'
  }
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
  # A previously signed bootstrapper in the cache can still launch the website.
  # Require the local-launch protocol before running any authenticated installer.
  $parseErrors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($installer, [ref]$null, [ref]$parseErrors)
  if ($parseErrors.Count -or 'InstallOnD' -notin $ast.ParamBlock.Parameters.Name.VariablePath.UserPath) {
    throw 'Установщик устарел. Обновите комплект АИС и повторите запуск.'
  }
  $options = @{}
  if ($sourceDirectory) { $options.SourceDirectory = $sourceDirectory }
  if ($installOnD) { $options.InstallOnD = $true }
  & $installer @options
  exit $LASTEXITCODE
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Запуск АИС', 'OK', 'Error')
  exit 1
} finally {
  if ($temporary -and (Test-Path -LiteralPath $temporary)) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
}
