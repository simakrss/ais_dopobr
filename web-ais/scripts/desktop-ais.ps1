[CmdletBinding(DefaultParameterSetName='Launch')]
param(
  [Parameter(Mandatory=$true, ParameterSetName='Install')][switch]$Install,
  [Parameter(Mandatory=$true, ParameterSetName='Launch')][switch]$Launch
)
# Installed by the signed workstation package. Never run setup from this shortcut.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-AisDesktopRoot([string]$Root) {
  if ($Root -notmatch '^[A-Za-z]:\\' -or [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Root)).DriveType -ne [IO.DriveType]::Fixed) {
    throw 'Для запуска АИС нужна папка на локальном диске.'
  }
  foreach ($directory in @($Root, (Join-Path $Root 'scripts'), (Join-Path $Root '.runtime'))) {
    $item = [IO.DirectoryInfo]::new($directory)
    if (!$item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Папка локальной АИС недоступна или является ссылкой. Проверьте путь $directory."
    }
  }
  foreach ($name in @('.runtime\standalone-install.json', 'scripts\desktop-ais.ps1', 'scripts\start-lan-system.js', 'local-server.js', 'app-server.js', 'app.js', 'index.html')) {
    $file = [IO.FileInfo]::new((Join-Path $Root $name))
    if (!$file.Exists -or !$file.Length -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Установка АИС неполна. Проверьте файл $name в папке $Root."
    }
  }
}

function Get-AisDesktopIcon([string]$Root) {
  $iconPath = Join-Path $Root '.runtime\desktop-ais.ico'
  # The web favicon is a square RGBA PNG. Add the Windows icon directory.
  $png = [IO.File]::ReadAllBytes((Join-Path $Root 'favicon.ico'))
  if ($png.Length -lt 26 -or [BitConverter]::ToString($png, 0, 8) -ne '89-50-4E-47-0D-0A-1A-0A') {
    return (Join-Path $Root 'favicon.ico')
  }
  $header = [byte[]]@(0,0,1,0,1,0,$png[19],$png[23],0,0,1,0,32,0)
  $bytes = [byte[]]($header + [BitConverter]::GetBytes([int]$png.Length) + [BitConverter]::GetBytes([int]22) + $png)
  if (Test-Path -LiteralPath $iconPath) {
    if ((Get-Item -LiteralPath $iconPath -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Путь значка АИС является ссылкой.' }
    if ([Linq.Enumerable]::SequenceEqual([IO.File]::ReadAllBytes($iconPath), $bytes)) { return $iconPath }
  }
  [IO.File]::WriteAllBytes($iconPath, $bytes)
  return $iconPath
}

function Install-AisDesktopShortcut([string]$Root, [string]$Desktop) {
  Assert-AisDesktopRoot $Root
  if (!$Desktop -or ![IO.Directory]::Exists($Desktop)) { throw 'Папка рабочего стола Windows недоступна.' }
  $powerShellPath = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
  $program = Join-Path ([Environment]::SystemDirectory) 'wscript.exe'
  $hostScript = Join-Path $Root 'scripts\ais-hidden-process.vbs'
  $launcher = Join-Path $Root 'scripts\desktop-ais.ps1'
  $launchArgs = '-NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "' + $launcher + '" -Launch'
  # WScript creates PowerShell hidden from its first frame, before the script starts.
  if ([IO.File]::Exists($program) -and [IO.File]::Exists((Join-Path ([Environment]::SystemDirectory) 'vbscript.dll')) -and
      [Microsoft.Win32.Registry]::GetValue('HKEY_CURRENT_USER\Software\Microsoft\Windows Script Host\Settings','Enabled',1) -ne 0 -and
      [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\Software\Microsoft\Windows Script Host\Settings','Enabled',1) -ne 0 -and
      [IO.File]::Exists($hostScript) -and
      [IO.FileInfo]::new($hostScript).Length -and !([IO.File]::GetAttributes($hostScript) -band [IO.FileAttributes]::ReparsePoint)) {
    $arguments = '//NoLogo "' + $hostScript + '" "' + $Root + '" "' + $powerShellPath + '" ' + $launchArgs
    $windowStyle = 1
  } else {
    # Keep a working shortcut on systems where the Windows script host is unavailable.
    $program = $powerShellPath
    $arguments = $launchArgs
    $windowStyle = 7
  }
  $description = 'Запуск локальной АИС Допобразование (127.0.0.1:8081)'
  $icon = (Get-AisDesktopIcon $Root) + ',0'
  $shell = New-Object -ComObject WScript.Shell
  try {
    $available = $null
    foreach ($name in @('АИС Допобразование.lnk', 'АИС Допобразование (локальная).lnk')) {
      $path = Join-Path $Desktop $name
      if (!(Test-Path -LiteralPath $path)) {
        if (!$available) { $available = $path }
        continue
      }
      # Update only our own shortcut, including when a client moves to D:.
      if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
      $current = $null
      try {
        $current = $shell.CreateShortcut($path)
        if ($current.Description -ne $description -or $current.Arguments -notlike '*\scripts\desktop-ais.ps1" -Launch') { continue }
        if ($current.TargetPath -ieq $program -and $current.Arguments -ceq $arguments -and
            $current.WorkingDirectory -ieq $Root -and $current.IconLocation -ieq $icon -and
            $current.WindowStyle -eq $windowStyle) { return }
        $available = $path
        break
      } finally {
        if ($current) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($current) }
      }
    }
    if (!$available) { throw 'На рабочем столе оба имени для ярлыка АИС уже заняты.' }
    $link = $shell.CreateShortcut($available)
    try {
      $link.TargetPath = $program
      $link.Arguments = $arguments
      $link.WorkingDirectory = $Root
      $link.WindowStyle = $windowStyle
      $link.Description = $description
      $link.IconLocation = $icon
      $link.Save()
    } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($link) }
  } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) }
}

function Get-AisDesktopHealth {
  try {
    $status = Invoke-RestMethod -UseBasicParsing -Uri 'http://127.0.0.1:8081/api/local-document-services/health' -TimeoutSec 4 -MaximumRedirection 0
    return ($status.standaloneUi -is [bool] -and $status.standaloneUi -and
            $status.appServerAvailable -is [bool] -and $status.appServerAvailable)
  } catch { return $false }
}

function Test-AisDesktopPort([int]$Port) {
  $socket = New-Object Net.Sockets.TcpClient
  try { return ($socket.ConnectAsync('127.0.0.1', $Port).Wait(800) -and $socket.Connected) }
  catch { return $false } finally { $socket.Dispose() }
}

# Shared with the standalone BAT. Run node scripts/test-shared-launcher.js --sync-progress after editing.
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

function Start-AisDesktopClient([string]$Root, $Progress = $null) {
  Assert-AisDesktopRoot $Root
  if (Get-AisDesktopHealth) { Open-AisDesktopBrowser $Progress; return }
  if ((Test-AisDesktopPort 8081) -or (Test-AisDesktopPort 19081)) {
    throw 'Локальные порты АИС заняты. Если система запускается или обновляется, повторите попытку через минуту.'
  }
  $node = Join-Path (Split-Path -Parent $Root) 'node\node.exe'
  if (![IO.File]::Exists($node)) { $node = Join-Path $env:ProgramFiles 'nodejs\node.exe' }
  if (![IO.File]::Exists($node) -or ([IO.File]::GetAttributes($node) -band [IO.FileAttributes]::ReparsePoint) -or
      ([IO.File]::GetAttributes((Split-Path -Parent $node)) -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'В папке АИС не найдена локальная среда запуска Node.js. Проверьте установку.'
  }
  if ($Progress) { $Progress.Message = 'Запускаем локальный сервер…' }
  $env:AIS_NODE_PATH = $node
  $options = '"' + (Join-Path $Root 'scripts\start-lan-system.js') + '" --cloud-client'
  $worker = Start-Process -FilePath $node -WorkingDirectory $Root -WindowStyle Hidden -ArgumentList $options -PassThru
  # The supervisor starts the application and gateway in sequence (180 + 60 s).
  # Allow for its launch lock as well, but stop polling if the worker has exited.
  $deadline = [DateTime]::UtcNow.AddSeconds(270)
  do {
    Start-Sleep -Seconds 1
    if (Get-AisDesktopHealth) { Open-AisDesktopBrowser $Progress; return }
  } while (!$worker.HasExited -and [DateTime]::UtcNow -lt $deadline)
  throw "Локальная АИС не ответила. Проверьте журналы в $Root\tmp\lan-system."
}

try {
  $root = Split-Path -Parent $PSScriptRoot
  if ($Install) {
    Install-AisDesktopShortcut $root ([Environment]::GetFolderPath('DesktopDirectory'))
  } elseif ($Launch) {
    Start-AisDesktopWithProgress $root { param($progress) Start-AisDesktopClient $root $progress }
  }
} catch {
  if ($Launch) {
    Add-Type -AssemblyName System.Windows.Forms
    [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Запуск АИС', 'OK', 'Error')
  } else { [Console]::Error.WriteLine($_.Exception.Message) }
  exit 1
}
