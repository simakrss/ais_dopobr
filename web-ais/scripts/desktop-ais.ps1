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
  $program = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
  $launcher = Join-Path $Root 'scripts\desktop-ais.ps1'
  $arguments = '-NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "' + $launcher + '" -Launch'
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
            $current.WorkingDirectory -ieq $Root -and $current.IconLocation -ieq $icon) { return }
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
      $link.WindowStyle = 7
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

function Start-AisDesktopClient([string]$Root) {
  Assert-AisDesktopRoot $Root
  $url = 'http://127.0.0.1:8081/'
  if (Get-AisDesktopHealth) { Start-Process -FilePath $url; return }
  if ((Test-AisDesktopPort 8081) -or (Test-AisDesktopPort 19081)) {
    throw 'Локальные порты АИС заняты. Если система запускается или обновляется, повторите попытку через минуту.'
  }
  $node = Join-Path (Split-Path -Parent $Root) 'node\node.exe'
  if (![IO.File]::Exists($node)) { $node = Join-Path $env:ProgramFiles 'nodejs\node.exe' }
  if (![IO.File]::Exists($node) -or ([IO.File]::GetAttributes($node) -band [IO.FileAttributes]::ReparsePoint) -or
      ([IO.File]::GetAttributes((Split-Path -Parent $node)) -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'В папке АИС не найдена локальная среда запуска Node.js. Проверьте установку.'
  }
  $env:AIS_NODE_PATH = $node
  $options = '"' + (Join-Path $Root 'scripts\start-lan-system.js') + '" --cloud-client'
  $worker = Start-Process -FilePath $node -WorkingDirectory $Root -WindowStyle Hidden -ArgumentList $options -PassThru
  # The supervisor starts the application and gateway in sequence (180 + 60 s).
  # Allow for its launch lock as well, but stop polling if the worker has exited.
  $deadline = [DateTime]::UtcNow.AddSeconds(270)
  do {
    Start-Sleep -Seconds 1
    if (Get-AisDesktopHealth) { Start-Process -FilePath $url; return }
  } while (!$worker.HasExited -and [DateTime]::UtcNow -lt $deadline)
  throw "Локальная АИС не ответила. Проверьте журналы в $Root\tmp\lan-system."
}

try {
  $root = Split-Path -Parent $PSScriptRoot
  if ($Install) {
    Install-AisDesktopShortcut $root ([Environment]::GetFolderPath('DesktopDirectory'))
  } elseif ($Launch) {
    Start-AisDesktopClient $root
  }
} catch {
  if ($Launch) {
    Add-Type -AssemblyName System.Windows.Forms
    [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Запуск АИС', 'OK', 'Error')
  } else { [Console]::Error.WriteLine($_.Exception.Message) }
  exit 1
}
