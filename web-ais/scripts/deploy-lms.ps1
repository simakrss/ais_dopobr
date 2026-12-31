[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [string[]]$RelativePath = @(),
  [switch]$All,
  [switch]$ListDeployable,
  [switch]$ValidateProfile,
  [switch]$ValidateProfileConnection,
  [switch]$TunnelRuntime,
  # Locate the existing local FTP shortcut without copying or exposing its secrets.
  [string]$ProfileDirectory = "",
  # Use only the host confirmed in the Timeweb panel after an account migration.
  [ValidatePattern('\A(?:(?:vh[0-9]+|bitrix426)\.timeweb\.ru)?\z')][string]$FtpServer = "",
  # Existing private key may live in the desktop application's redirected LocalAppData.
  [string]$SigningKeyPath = "",
  [switch]$Unattended,
  [switch]$WindowsComponents,
  # Compatibility flag: ordinary releases always include the signed first-run installer.
  [switch]$StandaloneLauncher,
  # Explicit, separately approved installation only; never part of -All.
  [switch]$ProgramSites,
  [switch]$ShopGeneratorOnly,
  [switch]$DocumentRelay,
  [switch]$MoodleSso,
  [switch]$MoodleCheckOnly,
  # Explicit VITU integration deployment; no changes to its database or production config.
  [string]$VituEmailExportRoot = "",
  [switch]$VituCheckOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
if ($ShopGeneratorOnly -and -not $ProgramSites) { throw "Use -ShopGeneratorOnly with -ProgramSites." }
if ($ValidateProfileConnection) { $ValidateProfile = $true }
$utf8 = New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

$appRoot = Split-Path -Parent $PSScriptRoot
$repositoryRoot = Split-Path -Parent $appRoot
$profileRoot = if ([string]::IsNullOrWhiteSpace($ProfileDirectory)) { $repositoryRoot } else { [IO.Path]::GetFullPath($ProfileDirectory) }
$shortcutPath = Get-ChildItem -LiteralPath $profileRoot -Filter "*.lnk" -File |
  Where-Object { $_.Name -like "*vh458.timeweb.ru*" } |
  Select-Object -First 1 -ExpandProperty FullName
$expectedRemoteRoot = "/edu-plus.ru/public_html/lms"
$runtimeAppRoot = "/edu-plus.ru/lms-runtime/app"
$runtimeMirrorFiles = @(
  "student-enrollment.js",
  "student-feedback-history.js", "student-cabinet.js", "student-shop-sso.js",
  "pwa-assets.js",
  "app-server.js",
  "mysql-host-migration.js",
  "document-relay.js",
  "vitu-email-source.js",
  "rusender.js",
  "local-update.js",
  "local-update-components.js",
  "local-update-windows.js",
  "windows-update-service.js",
  "document-workflow.js",
  "program-site-generator.js",
  "program-site-progress.js",
  "program-site-certificates.js",
  "local-document-save-dialog.js",
  "audit-lib.php",
  "auth-lib.php",
  "demo-mode-privacy.js",
  "data/private-defaults.js",
  "data/frdo-export-template.xlsx",
  "services/ocr/server.py",
  "services/ocr/Dockerfile",
  "services/ocr/requirements.txt",
  "services/ocr/ensure_runtime.py",
  "services/ocr/runtime-bootstrap.js",
  "server-cli.js",
  "scripts/sync-student-database.ps1",
  "student-import-worker.js",
  "vendor/mysql2-bundle.cjs",
  "vendor/qrcode-runtime/node_modules/qrcode-generator/qrcode.js"
)

function Normalize-RelativePath([string]$PathValue) {
  $value = [string]$PathValue
  $value = $value.Trim().Replace("\", "/")
  if ($value.StartsWith("web-ais/", [StringComparison]::OrdinalIgnoreCase)) {
    $value = $value.Substring("web-ais/".Length)
  }
  return $value.TrimStart("/")
}

function Test-DeployablePath([string]$PathValue) {
  $path = Normalize-RelativePath $PathValue
  $privateTemplatePaths = @(
    "storage/document-templates/employee-contract-education.docx",
    "storage/document-templates/employee-contract-general.docx"
  )
  if ($privateTemplatePaths -contains $path) { return $false }
  $exactFiles = @(
    "student-enrollment.js",
    "student-feedback-history.js", "student-cabinet.js", "student-shop-sso.js",
    "student-portal.js",
    "pwa-client.js",
    "pwa-assets.js",
    "manifest.webmanifest",
    "pwa-icon-192.png",
    "pwa-icon-512.png",
    "pwa-icon-maskable.png",
    "apple-touch-icon.png",
    ".htaccess",
    "app-server.js",
    "mysql-host-migration.js",
    "document-relay.js",
    "vitu-email-source.js",
    "rusender.js",
    "catalog-edu.js", "catalog-insales.js", "catalog-vk.js", "catalog-sync.js",
    "pdf-preview.js",
    "pdfjs-core.js",
    "pdfjs-worker.js",
    "pdfjs-license.html",
    "app.js",
    "pk-reporting.js",
    "pk-report-templates.js",
    "audit-lib.php",
    "auth-bootstrap.js",
    "auth-lib.php",
    "demo-mode-privacy.js",
    "demo-mode-settings.php",
    "favicon.ico",
    "field-html-links.js",
    "document-workflow.js",
    "program-site-generator.js",
    "program-site-progress.js",
    "program-site-certificates.js",
    "local-document-save-dialog.js",
    "local-update.js",
    "local-update-components.js",
    "local-update-windows.js",
    "windows-update-service.js",
    "local-update-client.js",
    "local-server.js",
    "gateway.php", "background-pdf.php", "shop-sso.php",
    "index.html",
    "partner-app.js",
    "send-mail.php",
    "services/ocr/server.py",
    "services/ocr/Dockerfile",
    "services/ocr/requirements.txt",
    "services/ocr/ensure_runtime.py",
    "services/ocr/runtime-bootstrap.js",
    "server-cli.js",
    "student-import-worker.js",
    "styles.css",
    "scripts/generate-program-payment-registry.js",
    "scripts/query-student-applications.ps1",
    "scripts/sync-student-database.ps1"
  )
  if ($exactFiles -contains $path) { return $true }
  return $path.StartsWith("data/", [StringComparison]::OrdinalIgnoreCase) `
    -or $path.StartsWith("vendor/", [StringComparison]::OrdinalIgnoreCase) `
    -or $path.StartsWith("storage/document-templates/", [StringComparison]::OrdinalIgnoreCase)
}

function Get-GitPath {
  $command = Get-Command git.exe -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  $candidate = Join-Path $env:USERPROFILE ".cache\codex-runtimes\codex-primary-runtime\dependencies\native\git\cmd\git.exe"
  if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
  throw "Git was not found."
}

function Get-TrackedDeployablePaths {
  $tracked = @(& (Get-GitPath) -c core.quotepath=false -c safe.directory=* -C $repositoryRoot ls-files -- web-ais)
  if ($LASTEXITCODE -ne 0) { throw "Could not read the Git tracked-file list." }
  $generatedSafePaths = @(
    "field-html-links.js",
    "vendor/mysql2-bundle.cjs",
    "storage/document-templates/employee-contract-education-no-stamp.docx",
    "storage/document-templates/employee-contract-general-no-stamp.docx"
  ) | Where-Object {
    Test-Path -LiteralPath (Join-Path $appRoot ($_.Replace("/", [IO.Path]::DirectorySeparatorChar))) -PathType Leaf
  }
  return @(
    @($tracked | ForEach-Object { Normalize-RelativePath $_ }) + $generatedSafePaths |
      Where-Object { Test-DeployablePath $_ } |
      Sort-Object -Unique
  )
}

$trackedDeployable = if ($TunnelRuntime) { @() } else { @(Get-TrackedDeployablePaths) }
if ($ListDeployable) {
  $trackedDeployable
  exit 0
}

if ($MoodleSso) {
  if ($VituEmailExportRoot -or $ValidateProfile -or $TunnelRuntime -or $ProgramSites -or $DocumentRelay -or $All -or $RelativePath.Count) { throw 'Moodle SSO deployment must be a separate operation.' }
  $pathsToDeploy = @('services/moodle/ais-sso.php')
} elseif ($MoodleCheckOnly) { throw '-MoodleCheckOnly requires -MoodleSso.'
} elseif ($VituEmailExportRoot) {
  if ($ValidateProfile -or $TunnelRuntime -or $ProgramSites -or $DocumentRelay -or $All -or $RelativePath.Count) { throw "VITU deployment must be a separate operation." }
  $VituEmailExportRoot = (Resolve-Path -LiteralPath $VituEmailExportRoot).Path
  $pathsToDeploy = @('app/ais-email-export.php', 'app/developer-guide-data.php', 'app/developer-guide-pdf-data.php', 'api/ais-email-export.php')
  foreach ($file in $pathsToDeploy) {
    if (-not (Test-Path -LiteralPath (Join-Path $VituEmailExportRoot $file)) -or -not @(& (Get-GitPath) -C $VituEmailExportRoot ls-files -- $file).Count) { throw "VITU file must be committed: $file" }
  }
  if (& (Get-GitPath) -C $VituEmailExportRoot diff HEAD --name-only -- $pathsToDeploy) { throw 'Commit VITU files before deployment.' }
} elseif ($VituCheckOnly) { throw '-VituCheckOnly requires -VituEmailExportRoot.'
} elseif ($ValidateProfile) {
  if ($TunnelRuntime -or $ProgramSites -or $DocumentRelay -or $All -or $RelativePath.Count) {
    throw "-ValidateProfile cannot be combined with deployment parameters."
  }
  $pathsToDeploy = @()
} elseif ($DocumentRelay) {
  if ($ProgramSites -or $TunnelRuntime -or $All -or $RelativePath.Count) { throw "-DocumentRelay нельзя объединять с другими режимами." }
  $moduleTracked = @(& (Get-GitPath) -C $repositoryRoot ls-files -- web-ais/services/wordpress/ais-document-relay.php)
  if (-not $moduleTracked.Count) { throw "Сначала добавьте модуль очереди в проверенный коммит." }
  $pathsToDeploy = @("services/wordpress/ais-document-relay.php")
} elseif ($ProgramSites) {
  if ($TunnelRuntime -or $All -or $RelativePath.Count) { throw "-ProgramSites нельзя объединять с другими режимами публикации." }
  $moduleTracked = @(& (Get-GitPath) -C $repositoryRoot ls-files -- web-ais/services/wordpress/ais-program-generator.php)
  if (-not $moduleTracked.Count) { throw "Сначала добавьте служебный модуль в проверенный коммит." }
  $pathsToDeploy = @("services/wordpress/ais-program-generator.php")
} elseif ($TunnelRuntime) {
  if ($All -or $RelativePath.Count) {
    throw "-TunnelRuntime нельзя объединять с -All или -RelativePath."
  }
  $pathsToDeploy = @(".runtime/tunnel-runtime.json")
} elseif ($All) {
  $pathsToDeploy = $trackedDeployable
} else {
  $requested = @($RelativePath | ForEach-Object { Normalize-RelativePath $_ } | Where-Object { $_ })
  if (-not $requested.Count) { throw "Specify -RelativePath or -All." }
  $pathsToDeploy = @(
    $requested |
      Where-Object { $trackedDeployable -contains $_ } |
      Sort-Object -Unique
  )
  $skipped = @($requested | Where-Object { $trackedDeployable -notcontains $_ } | Sort-Object -Unique)
  foreach ($path in $skipped) {
    Write-Warning "Skipped untracked or non-deployable file: $path"
  }
}

if (-not $ValidateProfile -and -not $pathsToDeploy.Count) {
  throw "No safe tracked files were selected for deployment."
}
if (-not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) {
  throw "FTP shortcut was not found."
}

function Get-FtpProfile {
  try {
    $shell = New-Object -ComObject Shell.Application
    $shortcutDirectory = Split-Path -Parent $shortcutPath
    $shortcutName = Split-Path -Leaf $shortcutPath
    $shortcutItem = $shell.Namespace($shortcutDirectory).ParseName($shortcutName)
    $target = if ($shortcutItem) {
      [string]$shortcutItem.ExtendedProperty("System.Link.TargetParsingPath")
    } else {
      ""
    }
    $uri = $null
    if ($target -and [Uri]::TryCreate($target, [UriKind]::Absolute, [ref]$uri) -and $uri.Scheme -eq "ftp") {
      $userInfo = [Uri]::UnescapeDataString($uri.UserInfo)
      $separator = $userInfo.IndexOf(":")
      if ($separator -gt 0 -and $separator -lt ($userInfo.Length - 1)) {
        $remotePath = [Uri]::UnescapeDataString($uri.AbsolutePath).TrimEnd("/")
        if ($uri.Host -notmatch "^[A-Za-z0-9.-]+\.timeweb\.ru$") {
          throw "The FTP shortcut points to an unexpected server."
        }
        if ($remotePath -ne $expectedRemoteRoot) {
          throw "The FTP shortcut points outside the expected edu-plus.ru/lms directory."
        }
        return [pscustomobject]@{
          Server = $uri.Host
          RemoteRoot = $remotePath
          Credential = New-Object Net.NetworkCredential(
            $userInfo.Substring(0, $separator),
            $userInfo.Substring($separator + 1)
          )
        }
      }
    }
  } catch {
    if ($_.Exception.Message -match "unexpected server|outside the expected") { throw }
  }

  # Compatibility fallback for Windows versions that cannot resolve FTP shell shortcuts.
  $bytes = [IO.File]::ReadAllBytes($shortcutPath)
  $ascii = [Text.Encoding]::GetEncoding(28591).GetString($bytes)
  $strings = @(
    [regex]::Matches($ascii, "[\x20-\x7E]{3,}") |
      ForEach-Object { $_.Value.Trim() } |
      Where-Object { $_ }
  )
  $server = $strings |
    Where-Object { $_ -match "^[A-Za-z0-9.-]+\.timeweb\.ru$" } |
    Select-Object -First 1
  $userIndex = -1
  for ($index = 0; $index -lt $strings.Count; $index += 1) {
    if ($strings[$index] -match "^cl\d+_[A-Za-z0-9_]+$") {
      $userIndex = $index
      break
    }
  }
  if (-not $server -or $userIndex -lt 0 -or $userIndex + 1 -ge $strings.Count) {
    throw "Could not read the FTP profile from the shortcut."
  }
  return [pscustomobject]@{
    Server = $server
    RemoteRoot = $expectedRemoteRoot
    Credential = New-Object Net.NetworkCredential($strings[$userIndex], $strings[$userIndex + 1])
  }
}

$ftpProfile = Get-FtpProfile
if ($FtpServer) { $ftpProfile.Server = $FtpServer }
$remoteRoot = $ftpProfile.RemoteRoot
$script:ensuredFtpDirectories = @{}
$script:ftpWorker = $null
$script:ftpWorkerPath = Join-Path $PSScriptRoot 'ftp-publisher.js'

function Start-FtpSession {
  if ($script:ftpWorker) { return }
  $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
  $nodePath = if ($nodeCommand) { $nodeCommand.Source } else {
    Join-Path $env:USERPROFILE '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe'
  }
  if (-not (Test-Path -LiteralPath $nodePath)) { throw 'Node.js is required for FTP publication.' }
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.FileName = $nodePath
  $info.Arguments = '"' + $script:ftpWorkerPath + '"'
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.StandardOutputEncoding = New-Object Text.UTF8Encoding($false)
  $script:ftpWorker = New-Object Diagnostics.Process
  $script:ftpWorker.StartInfo = $info
  if (-not $script:ftpWorker.Start()) { throw 'FTP worker could not be started.' }
  $script:ftpWriter = New-Object IO.StreamWriter($script:ftpWorker.StandardInput.BaseStream, (New-Object Text.UTF8Encoding($false)))
  $script:ftpWriter.AutoFlush = $true
  # The existing shortcut is the only credential source. Nothing is put in argv.
  Invoke-FtpCommand @{
    op='init'; server=$ftpProfile.Server; localRoot=$appRoot
    user=$ftpProfile.Credential.UserName; password=$ftpProfile.Credential.Password
  } | Out-Null
}

function Invoke-FtpCommand([hashtable]$Command, [switch]$AllowMissing) {
  Start-FtpSession
  $script:ftpWriter.WriteLine(($Command | ConvertTo-Json -Compress))
  $line = $script:ftpWorker.StandardOutput.ReadLine()
  if ($null -eq $line) { throw 'FTP worker stopped unexpectedly. Publication aborted.' }
  $reply = $line | ConvertFrom-Json
  if (-not $reply.ok) {
    if ($AllowMissing -and $reply.code -eq 550) { return $null }
    throw "FTP operation failed ($($reply.code)): $($reply.message)"
  }
  return $reply.value
}

function Close-FtpSession {
  if (-not $script:ftpWorker) { return }
  try {
    if (-not $script:ftpWorker.HasExited) {
      $script:ftpWriter.WriteLine('{"op":"close"}')
      $script:ftpWriter.Dispose()
      if (-not $script:ftpWorker.WaitForExit(5000)) { $script:ftpWorker.Kill() }
    }
  } finally { $script:ftpWorker.Dispose(); $script:ftpWorker = $null }
}

function Get-FtpFileSize([string]$RemotePath) {
  $size = Invoke-FtpCommand @{op='size';path=$RemotePath} -AllowMissing
  if ($null -eq $size) { return [long]-1 }
  return [long]$size
}

function Ensure-FtpDirectory([string]$RemoteDirectory) {
  $current = ''
  foreach ($segment in @($RemoteDirectory.Trim('/').Split('/') | Where-Object { $_ })) {
    $current += "/$segment"
    if ($script:ensuredFtpDirectories.ContainsKey($current)) { continue }
    Invoke-FtpCommand @{op='mkdir';path=$current} -AllowMissing | Out-Null
    $script:ensuredFtpDirectories[$current] = $true
  }
}

function Remove-FtpFileIfExists([string]$RemotePath) {
  Invoke-FtpCommand @{op='delete';path=$RemotePath} -AllowMissing | Out-Null
}

function Rename-FtpFile([string]$RemotePath, [string]$NewName) {
  Invoke-FtpCommand @{op='rename';path=$RemotePath;name=$NewName} | Out-Null
}

function Rename-FtpFileIfExists([string]$RemotePath, [string]$NewName) {
  return [bool](Invoke-FtpCommand @{op='rename';path=$RemotePath;name=$NewName} -AllowMissing)
}

function Send-FtpFile([string]$LocalPath, [string]$RemotePath) {
  Invoke-FtpCommand @{op='upload';path=$RemotePath;local=$LocalPath} | Out-Null
}

function Publish-FileTarget(
  [string]$RelativeFile,
  [string]$RemotePath,
  [string]$Target
) {
  $localPath = Join-Path $appRoot ($RelativeFile.Replace("/", [IO.Path]::DirectorySeparatorChar))
  if (-not (Test-Path -LiteralPath $localPath -PathType Leaf)) {
    throw "Local file is missing; automatic remote deletion is disabled: $RelativeFile"
  }
  $remoteDirectory = $remotePath.Substring(0, $remotePath.LastIndexOf("/"))
  $fileName = $remotePath.Substring($remotePath.LastIndexOf("/") + 1)
  $temporaryName = "$fileName.codex-upload-$([Guid]::NewGuid().ToString('N'))"
  $previousName = "$fileName.codex-prev"
  $temporaryPath = "$remoteDirectory/$temporaryName"
  $previousPath = "$remoteDirectory/$previousName"
  $hadPrevious = $false

  Write-Host "[FTP] ${Target}: $RelativeFile"
  Ensure-FtpDirectory $remoteDirectory
  Send-FtpFile $localPath $temporaryPath
  Remove-FtpFileIfExists $previousPath

  if (Rename-FtpFileIfExists $remotePath $previousName) {
    $hadPrevious = $true
  }

  try {
    Rename-FtpFile $temporaryPath $fileName
  } catch {
    Remove-FtpFileIfExists $temporaryPath
    if ($hadPrevious) {
      Remove-FtpFileIfExists $remotePath
      Rename-FtpFile $previousPath $fileName
    }
    throw
  }

  try {
    $localLength = [long](Get-Item -LiteralPath $localPath).Length
    $remoteLength = Get-FtpFileSize $remotePath
    if ([long]$remoteLength -ne $localLength) {
      throw "FTP size verification failed for $RelativeFile"
    }
  } catch {
    $verificationFailure = $_
    Remove-FtpFileIfExists $remotePath
    if ($hadPrevious) { Rename-FtpFile $previousPath $fileName }
    throw $verificationFailure
  }

  Remove-FtpFileIfExists $previousPath
  return [pscustomobject]@{
    File = $RelativeFile
    Target = $Target
    Bytes = $localLength
    Status = "uploaded"
  }
}

function Read-ProgramSitePrivateFile([string]$RemotePath) {
  return Invoke-FtpCommand @{op='read';path=$RemotePath} -AllowMissing
}

function Install-ProgramSiteModules {
  $keyJsonRemote = "/edu-plus.ru/lms-runtime/data/program-site-keys.json"
  $keyJsonLocal = Join-Path $appRoot "storage/program-site-keys.json"
  $remoteJson = Read-ProgramSitePrivateFile $keyJsonRemote
  $localJson = if (Test-Path -LiteralPath $keyJsonLocal) { [IO.File]::ReadAllText($keyJsonLocal) } else { "" }
  $keys = if ($remoteJson) { $remoteJson | ConvertFrom-Json } elseif ($localJson) { $localJson | ConvertFrom-Json } else { $null }
  if ($null -eq $keys) {
    $values = @{}
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
      foreach ($role in @("edu", "shop")) {
        $buffer = New-Object byte[] 32
        $random.GetBytes($buffer)
        $values[$role] = [BitConverter]::ToString($buffer).Replace("-", "").ToLowerInvariant()
      }
    } finally { $random.Dispose() }
    $keys = [pscustomobject]$values
  }
  foreach ($role in @("edu", "shop")) {
    if (-not $keys.PSObject.Properties[$role] -or [string]$keys.$role -cnotmatch "^[a-f0-9]{64}$") { throw "Некорректные ключи модулей. Существующие ключи не изменены." }
  }
  if ($remoteJson -and $localJson) {
    $localKeys = $localJson | ConvertFrom-Json
    if ($localKeys.edu -cne $keys.edu -or $localKeys.shop -cne $keys.shop) { throw "Локальные ключи отличаются от серверных. Автоматическая перезапись запрещена." }
  }
  $targets = @(
    @{ Role = "edu"; Site = "edu-plus.ru" },
    @{ Role = "shop"; Site = "zifra-plus.ru" }
  )
  # Check ALL existing site keys before writing any of them.
  foreach ($target in $targets) {
    $existing = Read-ProgramSitePrivateFile "/$($target.Site)/ais-program-site.key"
    if ($existing -and $existing.Trim() -cne [string]$keys.($target.Role)) { throw "Ключ сайта $($target.Site) отличается. Установка остановлена без ротации ключей." }
  }
  $keyStageDir = Join-Path $appRoot ".runtime/program-sites"
  [IO.Directory]::CreateDirectory($keyStageDir) | Out-Null
  [IO.Directory]::CreateDirectory((Split-Path -Parent $keyJsonLocal)) | Out-Null
  [IO.File]::WriteAllText($keyJsonLocal, ($keys | ConvertTo-Json -Compress), $utf8)
  Publish-FileTarget "storage/program-site-keys.json" $keyJsonRemote "private generator settings"
  foreach ($target in $targets) {
    $role = $target.Role
    [IO.File]::WriteAllText((Join-Path $keyStageDir "$role.key"), [string]$keys.$role, $utf8)
    Publish-FileTarget ".runtime/program-sites/$role.key" "/$($target.Site)/ais-program-site.key" "private site key"
    Publish-FileTarget "services/wordpress/ais-program-generator.php" "/$($target.Site)/public_html/wp-content/mu-plugins/ais-program-generator.php" "WordPress module $($target.Site)"
    if ($role -eq 'shop') {
      Publish-FileTarget "services/wordpress/ais-student-accounts.php" "/$($target.Site)/public_html/wp-content/mu-plugins/ais-student-accounts.php" "Unified student/shop accounts"
      Publish-FileTarget "services/wordpress/ais-education-info-template.php" "/$($target.Site)/public_html/wp-content/mu-plugins/ais-templates/education-info.php" "Student enrollment instructions"
    }
  }
}

function Publish-VituEmailExport {
  $siteRoot = '/vitu/public_html'
  $privateRoot = '/vitu/.vitu-private'
  $configuration = Read-ProgramSitePrivateFile "$siteRoot/config.local.php"
  if (-not $configuration -or $configuration -notmatch "data_dir['\x22]\s*=>\s*dirname\(__DIR__\)\s*\.\s*['\x22]/\.vitu-private['\x22]" -or (Get-FtpFileSize "$privateRoot/vitu.sqlite") -lt 1) {
    throw 'VITU storage layout differs from the reviewed .vitu-private configuration. No files changed.'
  }
  $keys = [IO.File]::ReadAllText((Join-Path $appRoot 'storage/program-site-keys.json')) | ConvertFrom-Json
  if ([string]$keys.shop -cnotmatch '^[a-f0-9]{64}$') { throw 'VITU integration key source is missing.' }
  $siteKeys = (Read-ProgramSitePrivateFile '/edu-plus.ru/lms-runtime/data/program-site-keys.json') | ConvertFrom-Json
  if (-not $siteKeys -or [string]$siteKeys.shop -cne [string]$keys.shop) { throw 'AIS website and local publisher keys differ. No files changed.' }
  $hmac = New-Object Security.Cryptography.HMACSHA256
  $hmac.Key = $utf8.GetBytes([string]$keys.shop)
  try { $derived = [BitConverter]::ToString($hmac.ComputeHash($utf8.GetBytes('ais-vitu-email-export-v1'))).Replace('-', '').ToLowerInvariant() } finally { $hmac.Dispose() }
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $keyHash = [BitConverter]::ToString($sha.ComputeHash($utf8.GetBytes($derived))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose(); $derived = $null }
  $keyPath = "$privateRoot/ais-email-export-key.json"
  $existingKey = Read-ProgramSitePrivateFile $keyPath
  if ($existingKey -and (($existingKey | ConvertFrom-Json).sha256 -cne $keyHash)) { throw 'Existing VITU export key differs. No automatic key rotation.' }
  $batch = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
  $backupRoot = "D:\Jupiter\VITU-Jupiter\data\ais-email-export-deployment\$batch"
  $entries = @()
  foreach ($relative in $pathsToDeploy) {
    $content = [IO.File]::ReadAllText((Join-Path $VituEmailExportRoot $relative))
    $remote = "$siteRoot/$relative"
    $prior = Read-ProgramSitePrivateFile $remote
    if ($null -ne $prior -and $prior.Replace("`r`n", "`n") -cne $content.Replace("`r`n", "`n")) {
      $existsInBase = & (Get-GitPath) -C $VituEmailExportRoot ls-tree HEAD^ -- $relative
      if (-not $existsInBase) { throw "Unreviewed remote file already exists: $relative" }
      $baseline = ((& (Get-GitPath) -C $VituEmailExportRoot show "HEAD^:$relative") -join "`n") + "`n"
      if ($LASTEXITCODE -ne 0 -or $prior.Replace("`r`n", "`n") -cne $baseline) { throw "Remote drift detected: $relative. No files changed." }
    }
    $entries += [pscustomobject]@{ File = $relative; Remote = $remote; Content = $content; Prior = $prior }
  }
  $entries += [pscustomobject]@{ File = 'ais-email-export-key.json'; Remote = $keyPath; Content = (@{version=1;sha256=$keyHash} | ConvertTo-Json -Compress); Prior = $existingKey }
  if ($VituCheckOnly) { Write-Host 'VITU preflight OK: storage, committed files, remote drift and private key checked; no writes.'; return }
  [IO.Directory]::CreateDirectory($backupRoot) | Out-Null
  $stageRoot = "/vitu/.ais-email-export-stage-$batch"
  $remoteBackup = "/vitu/.ais-email-export-backup-$batch"
  # Stage and verify ALL bytes outside public_html before replacing anything.
  foreach ($entry in $entries) {
    $local = Join-Path $backupRoot ('new/' + $entry.File)
    [IO.Directory]::CreateDirectory((Split-Path -Parent $local)) | Out-Null
    [IO.File]::WriteAllText($local, $entry.Content, $utf8)
    if ($null -ne $entry.Prior) {
      $backup = Join-Path $backupRoot ('previous/' + $entry.File)
      [IO.Directory]::CreateDirectory((Split-Path -Parent $backup)) | Out-Null
      [IO.File]::WriteAllText($backup, $entry.Prior, $utf8)
    }
    $stage = "$stageRoot/$($entry.File)"
    Ensure-FtpDirectory ($stage.Substring(0, $stage.LastIndexOf('/')))
    Send-FtpFile $local $stage
    if ((Read-ProgramSitePrivateFile $stage) -cne $entry.Content) { throw "VITU staged bytes differ: $($entry.File)" }
  }
  # Install the key first and the endpoint last. No credentials ever enter the public root.
  foreach ($entry in ($entries | Sort-Object { if ($_.File -eq 'ais-email-export-key.json') { 0 } elseif ($_.File -eq 'api/ais-email-export.php') { 2 } else { 1 } })) {
    $backup = "$remoteBackup/$($entry.File)"
    Ensure-FtpDirectory ($backup.Substring(0, $backup.LastIndexOf('/')))
    if ($null -ne $entry.Prior) { Rename-FtpFile $entry.Remote $backup }
    try {
      Rename-FtpFile "$stageRoot/$($entry.File)" $entry.Remote
      if ((Read-ProgramSitePrivateFile $entry.Remote) -cne $entry.Content) { throw 'VITU uploaded bytes differ.' }
    } catch {
      $failure = $_
      Rename-FtpFileIfExists $entry.Remote "$stageRoot/failed-$([IO.Path]::GetFileName($entry.File))" | Out-Null
      if ($null -ne $entry.Prior) { Rename-FtpFile $backup $entry.Remote }
      throw $failure
    }
    [pscustomobject]@{File=$entry.File;Target='VITU direct export';Bytes=$utf8.GetByteCount($entry.Content);Status='uploaded and verified'}
  }
  Write-Host "VITU prior files preserved outside public_html and in $backupRoot"
}

function Resolve-MoodleSsoRoot {
  # Moodle 5.3 moved public code into moodle53/public. Check only the live site
  # paths; never select upgrade staging folders or backups.
  $candidates = @('/portal.edu-plus.ru/moodle53/public', '/portal.edu-plus.ru/public_html')
  $matches = @($candidates | Where-Object {
    (Get-FtpFileSize "$_/ais-sso.php") -gt 0 -and (Get-FtpFileSize "$_/config.php") -gt 0
  } | Where-Object {
    $entry = Read-ProgramSitePrivateFile "$_/ais-sso.php"
    $entry.Contains('https://portal.edu-plus.ru') -and $entry.Contains('ais_sso_assertion')
  })
  if ($matches.Count -ne 1) { throw 'Could not uniquely locate the existing Moodle SSO installation. No files changed.' }
  return [string]$matches[0]
}

# Serialize scheduled and manual publishers across Windows sessions.
$publisherMutex = New-Object Threading.Mutex($false, 'Global\AisDopobrFtpPublisher')
$ownsPublisherMutex = $false
try {
  try { $ownsPublisherMutex = $publisherMutex.WaitOne(0) }
  catch [Threading.AbandonedMutexException] { $ownsPublisherMutex = $true }
  if (-not $ownsPublisherMutex) { throw 'Another FTP publication is already running. Wait for it to finish.' }

if ($ValidateProfile) {
  if ($ValidateProfileConnection) {
    foreach ($name in @('index.html', 'auth-bootstrap.js')) {
      if ((Get-FtpFileSize "$remoteRoot/$name") -le 0) { throw 'FTP connection check found an empty or missing entry.' }
    }
    $connectionStats = Invoke-FtpCommand @{op='stats'}
    Write-Host "FTP connection verified: $($connectionStats.connectionAttempts) session(s); no remote files changed."
  }
  Write-Host "FTP profile is valid; target: $remoteRoot (credentials were not displayed)."
  return
}

. (Join-Path $PSScriptRoot 'release-publication.ps1')
# Prepare both signed deliverables before any remote changes. Integration-only modes stay separate.
$signedRelease = if (-not $MoodleSso -and -not $VituEmailExportRoot -and -not $ProgramSites -and -not $DocumentRelay -and -not $TunnelRuntime -and -not $ValidateProfile) {
  New-AisSignedRelease -AppRoot $appRoot -SigningKeyPath $SigningKeyPath -WindowsComponents:$WindowsComponents -Unattended:$Unattended
} else { $null }

$results = if ($MoodleSso) {
  $moodleRoot = Resolve-MoodleSsoRoot
  $moodlePrivateRoot = $moodleRoot.Substring(0, $moodleRoot.LastIndexOf('/'))
  $remoteKeys = (Read-ProgramSitePrivateFile '/edu-plus.ru/lms-runtime/data/program-site-keys.json') | ConvertFrom-Json
  $localKeys = [IO.File]::ReadAllText((Join-Path $appRoot 'storage/program-site-keys.json')) | ConvertFrom-Json
  if (-not $remoteKeys.edu -or $remoteKeys.edu -cne $localKeys.edu) { throw 'SSO issuer key mismatch. No files changed.' }
  if ($MoodleCheckOnly) { Write-Host "Moodle installation verified at $moodleRoot; private issuer key verified. No files changed." }
  else {
    $tracked = @(& (Get-GitPath) -C $repositoryRoot ls-files -- web-ais/services/moodle/ais-sso.php)
    if (-not $tracked.Count -or (& (Get-GitPath) -C $repositoryRoot diff HEAD --name-only -- web-ais/services/moodle/ais-sso.php)) { throw 'Commit Moodle integration before deployment.' }
    $hmac = New-Object Security.Cryptography.HMACSHA256
    $hmac.Key = [Text.Encoding]::UTF8.GetBytes([string]$remoteKeys.edu)
    $derived = ([BitConverter]::ToString($hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes('ais-moodle-sso-v1')))).Replace('-', '').ToLowerInvariant()
    $hmac.Dispose()
    $keyFile = Join-Path $appRoot 'tmp/ais-sso-publish.key'
    [IO.Directory]::CreateDirectory((Split-Path -Parent $keyFile)) | Out-Null
    try {
      [IO.File]::WriteAllText($keyFile, $derived, $utf8)
      Publish-FileTarget 'tmp/ais-sso-publish.key' "$moodlePrivateRoot/ais-sso.key" 'private Moodle SSO key'
      Publish-FileTarget 'services/moodle/ais-sso.php' "$moodleRoot/ais-sso.php" 'Moodle SSO entry'
    } finally { Remove-Item -LiteralPath $keyFile -Force -ErrorAction SilentlyContinue }
  }
} elseif ($VituEmailExportRoot) {
  Publish-VituEmailExport
} elseif ($DocumentRelay) {
  $remoteKey = Read-ProgramSitePrivateFile '/zifra-plus.ru/ais-program-site.key'
  $localKeys = [IO.File]::ReadAllText((Join-Path $appRoot 'storage/program-site-keys.json')) | ConvertFrom-Json
  if (-not $remoteKey -or $remoteKey.Trim() -cne [string]$localKeys.shop) { throw 'Ключ связи с zifra-plus.ru не совпадает. Публикация остановлена без изменения ключей.' }
  Publish-FileTarget 'services/wordpress/ais-document-relay.php' '/zifra-plus.ru/public_html/wp-content/mu-plugins/ais-document-relay.php' 'private document queue module'
} elseif ($ProgramSites -and $ShopGeneratorOnly) {
  Publish-FileTarget "services/wordpress/ais-program-generator.php" "/zifra-plus.ru/public_html/wp-content/mu-plugins/ais-program-generator.php" "WordPress module zifra-plus.ru"
} elseif ($ProgramSites) {
  Install-ProgramSiteModules
} else { foreach ($relativeFile in ($pathsToDeploy | Sort-Object { if ($_ -like 'catalog-*.js') { -2 } elseif ($_ -in @('student-cabinet.js','student-feedback-history.js')) { -1 } elseif ($_ -eq 'student-enrollment.js') { 0 } else { 1 } }, { $_ })) {
  if ($relativeFile -in @("catalog-edu.js", "catalog-insales.js", "catalog-vk.js", "catalog-sync.js", "student-enrollment.js", "student-feedback-history.js", "student-cabinet.js", "background-pdf.php")) {
    Publish-FileTarget $relativeFile "$runtimeAppRoot/$relativeFile" "runtime only"
    continue
  }
  if ($relativeFile -eq ".runtime/tunnel-runtime.json") {
    Publish-FileTarget $relativeFile "$remoteRoot/storage/tunnel-runtime.json" "protected runtime"
    continue
  }
  if ($relativeFile -eq "data/private-defaults.js") {
    Publish-FileTarget $relativeFile "$runtimeAppRoot/$relativeFile" "runtime"
    continue
  }
  if ($relativeFile -eq "rusender.js") {
    Publish-FileTarget $relativeFile "$runtimeAppRoot/$relativeFile" "runtime only"
    # This server module needs no public URL. Preserve an earlier public copy
    # outside public_html (some hosting proxies serve JS before .htaccess).
    $rusenderBackupRoot = "/edu-plus.ru/lms-runtime/publisher-backups"
    Ensure-FtpDirectory $rusenderBackupRoot
    $rusenderBackupName = "rusender-" + [Guid]::NewGuid().ToString('N') + ".js"
    Rename-FtpFileIfExists "$remoteRoot/rusender.js" "$rusenderBackupRoot/$rusenderBackupName" | Out-Null
    continue
  }
  Publish-FileTarget $relativeFile "$remoteRoot/$relativeFile" "public"
  $mirrorToRuntime = ($runtimeMirrorFiles -contains $relativeFile) -or `
    $relativeFile.StartsWith("storage/document-templates/employee-contract-", [StringComparison]::OrdinalIgnoreCase)
  if ($mirrorToRuntime) {
    Publish-FileTarget $relativeFile "$runtimeAppRoot/$relativeFile" "runtime"
  }
} }

$results | Format-Table -AutoSize

if ($signedRelease) {
  Publish-AisSignedRelease -Release $signedRelease -RemoteRoot $remoteRoot | Format-Table -AutoSize
}
} finally {
  try { Close-FtpSession } finally {
    if ($ownsPublisherMutex) { $publisherMutex.ReleaseMutex() }
    $publisherMutex.Dispose()
  }
}
