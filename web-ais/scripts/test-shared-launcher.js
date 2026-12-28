"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
if (process.platform !== "win32") { console.log("SKIP: Windows shared launcher tests"); process.exit(0); }
const repo = path.resolve(__dirname, "../..");
const bat = fs.readFileSync(path.join(repo, "ЗАПУСТИТЬ АИС.bat"), "utf8");
const sections = bat.split(/^# AIS_STANDALONE_POWERSHELL\r?$/m);
assert.equal(sections.length, 2, "Expected one embedded PowerShell body");
const testPin = crypto.createHash("sha256").update(Buffer.from([1, 2, 3, 4])).digest("hex").toUpperCase();
let body = sections[1];
function replaceOnce(from, to) {
  assert.equal(body.split(from).length, 2, "Expected one test adapter location: " + from);
  body = body.replace(from, to);
}
const pinMatch = body.match(/\$publisherPin = '[A-F0-9]{64}'/);
assert.ok(pinMatch);
replaceOnce(pinMatch[0], "$publisherPin = '" + testPin + "'");
replaceOnce("([Environment]::GetFolderPath('LocalApplicationData'))", "($env:AIS_TEST_LOCALAPPDATA)");
replaceOnce("[void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Запуск АИС', 'OK', 'Error')", "Write-Output ('Launcher blocked: ' + $_.Exception.Message)");
assert.match(body, /'YesNo', 'Question', 'Button2'\) -eq 'Yes'/);
replaceOnce("function Confirm-AisInstallation {", "function Unused-ConfirmationDialog {");
body = body.replaceAll("Add-Type -AssemblyName System.Windows.Forms", "# No dialogs in this test fixture.");
replaceOnce("$config = \"$env:ProgramData", "$config = \"$env:AIS_TEST_LOCALAPPDATA");
replaceOnce("$roots += @('D:\\AIS\\web-ais', \"$env:SystemDrive\\AIS\\web-ais\",", "$roots += @(");
replaceOnce("Get-CimInstance Win32_Volume -Filter \"DriveLetter='$drive' AND DriveType=3\"", "$true");
replaceOnce("& $env:AIS_LAUNCHER_PS", "Invoke-TestController");
replaceOnce("function Test-AisPort([int]$Port) {", "function Unused-TestAisPort([int]$Port) {");
// UNC tests map only filesystem access to a local fixture. The launcher retains
// its UNC source path, and the same real FileStream enforces manifest limits.
replaceOnce("[IO.File]::Open($File, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)", "(Open-TestManifest $File)");
const prefix = String.raw`
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$utf8=New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding=$utf8
function Confirm-AisInstallation {
  Write-TestEvent @{kind='prompt'}
  if ($env:AIS_TEST_MODE -eq 'started-during-prompt') { $script:started=$true }
  return ($env:AIS_TEST_MODE -ne 'declined')
}
function Get-Service { if ($env:AIS_TEST_MODE -like 'service-*') { return @{Name='AisDopobrWeb'} } }
function Invoke-RestMethod { return @{appServerAvailable=($env:AIS_TEST_MODE -like '*-running' -or $script:started);ok=$false} }
function Test-AisPort { return ($env:AIS_TEST_MODE -eq 'busy') }
function Invoke-TestController {
  Write-TestEvent @{kind='controller';arguments=($args -join ' ')}
  $global:LASTEXITCODE=0
}
function Start-Process {
  param($FilePath,$WorkingDirectory,$WindowStyle,$ArgumentList,[switch]$PassThru)
  Write-TestEvent @{kind='start';path=$FilePath;arguments=$ArgumentList}
  $script:started=$true
  if ($PassThru) { return @{HasExited=$false} }
}
function Convert-TestPath([string]$Value) {
  $unc=$env:AIS_TEST_UNC_ROOT
  if ($unc -and ($Value -eq $unc -or $Value.StartsWith($unc+'\', [StringComparison]::OrdinalIgnoreCase))) {
    return [IO.Path]::Combine($env:AIS_TEST_SHARE_ROOT, $Value.Substring($unc.Length).TrimStart('\'))
  }
  return $Value
}
function Write-TestEvent($Event) { [IO.File]::AppendAllText($env:AIS_TEST_TRACE, (($Event | ConvertTo-Json -Compress)+[Environment]::NewLine), $utf8) }
function Test-Path {
  [CmdletBinding()]param([string]$LiteralPath, [string]$PathType='Any')
  Microsoft.PowerShell.Management\Test-Path -LiteralPath (Convert-TestPath $LiteralPath) -PathType $PathType
}
function Get-Item {
  [CmdletBinding()]param([string]$LiteralPath, [switch]$Force)
  Microsoft.PowerShell.Management\Get-Item -LiteralPath (Convert-TestPath $LiteralPath) -Force:$Force
}
function Open-TestManifest([string]$File) {
  Write-TestEvent @{kind='manifest';path=$File}
  return [IO.File]::Open((Convert-TestPath $File), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
}
function Get-AuthenticodeSignature {
  param([string]$LiteralPath)
  $status='Valid'; $raw=[byte[]](1,2,3,4)
  $shared=$LiteralPath.StartsWith($env:AIS_TEST_LAUNCHER_DIRECTORY+'\', [StringComparison]::OrdinalIgnoreCase)
  $sha=[Security.Cryptography.SHA256]::Create()
  try { $actual=[BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes((Convert-TestPath $LiteralPath)))).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
  if ($actual -cne $env:AIS_TEST_INSTALLER_HASH) { $status='HashMismatch' }
  if ($shared -and $env:AIS_TEST_MODE -eq 'unsigned') { $status='NotSigned' }
  if ($shared -and $env:AIS_TEST_MODE -eq 'wrong-publisher') { $raw=[byte[]](9,9) }
  Write-TestEvent @{kind='signature';path=$LiteralPath;status=$status}
  return [pscustomobject]@{Status=$status;SignerCertificate=[pscustomobject]@{RawData=$raw}}
}
function Copy-Item {
  [CmdletBinding()]param([string]$LiteralPath,[string]$Destination)
  Write-TestEvent @{kind='copy';source=$LiteralPath;destination=$Destination}
  Microsoft.PowerShell.Management\Copy-Item -LiteralPath (Convert-TestPath $LiteralPath) -Destination $Destination
  if ($env:AIS_TEST_MODE -eq 'tampered-copy') { [IO.File]::AppendAllText($Destination, '# Changed after copy', $utf8) }
}
function Move-Item {
  [CmdletBinding()]param([string]$LiteralPath,[string]$Destination,[switch]$Force)
  Write-TestEvent @{kind='move';source=$LiteralPath;destination=$Destination}
  Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination -Force:$Force
  if ($env:AIS_TEST_MODE -eq 'tampered-cache') { [IO.File]::AppendAllText($Destination, '# Changed after move', $utf8) }
}
function Invoke-WebRequest {
  [CmdletBinding()]param([switch]$UseBasicParsing,[string]$Uri,[string]$OutFile,[int]$TimeoutSec)
  Write-TestEvent @{kind='network'}
  throw 'Test network is unavailable'
}
`;
const stub = "\ufeffparam([string]$SourceDirectory='')\n" +
  "[IO.File]::WriteAllText($env:AIS_TEST_RESULT, (@{sourceDirectory=$SourceDirectory;script=$PSCommandPath;directory=$PSScriptRoot} | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))\nexit 0\n";
const temporaryParent = fs.realpathSync(os.tmpdir());
const temp = fs.mkdtempSync(path.join(temporaryParent, "ais-shared-launcher-test-"));
let cases = 0;
function run(name, options = {}) {
  const fixture = path.join(temp, name);
  const sharedRoot = path.join(fixture, "Дистрибутив 'АИС' & документы");
  const localData = path.join(fixture, "Локальный профиль 'АИС' & папка");
  const cache = path.join(localData, "AisDopobrBootstrap");
  const cachedInstaller = path.join(cache, "install-ais.ps1");
  const bundle = path.join(sharedRoot, "_Ресурсы", "AIS");
  const resultPath = path.join(fixture, "execution.json");
  const tracePath = path.join(fixture, "trace.jsonl");
  const unc = options.unc ? "\\\\ais-test.invalid\\Общая папка 'АИС' & документы" : "";
  const launcherRoot = unc || sharedRoot;
  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(sharedRoot, { recursive: true });
  // An old valid cached installer must not become a fallback for a bad bundle.
  fs.writeFileSync(cachedInstaller, stub);
  fs.writeFileSync(tracePath, "");
  const root = path.join(localData, "Моя АИС", "web-ais");
  if (options.mode?.startsWith("client-") || options.mode === "service-stopped") {
    const configDir = path.join(localData, "AisDopobrWeb");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "service-config.json"), JSON.stringify({ serviceAppRoot: root }));
    fs.writeFileSync(path.join(cache, "installation.json"), JSON.stringify({ protocol: 1, appRoot: root }));
    for (const file of [".runtime/standalone-install.json", "scripts/control-ais-service.ps1", "scripts/start-lan-system.js",
      "app-server.js", "local-server.js", "../node/node.exe"]) {
      if (options.mode === "client-damaged" && file === "local-server.js") continue;
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "");
    }
  }
  if (!options.noBundle) {
    fs.mkdirSync(bundle, { recursive: true });
    if (!options.missingInstaller) fs.writeFileSync(path.join(bundle, "install-ais.ps1"), stub);
    if (!options.missingManifest) fs.writeFileSync(path.join(bundle, "latest.json"), options.manifest ?? JSON.stringify({ payload: "test-payload", signature: "test-signature" }));
  }
  const harness = path.join(fixture, "launcher-fixture.ps1");
  fs.writeFileSync(harness, "\ufeff" + prefix + body);
  const env = {
    ...process.env, AIS_LAUNCHER_FILE: path.join(launcherRoot, "ЗАПУСТИТЬ АИС.bat"), AIS_LAUNCHER_VALIDATE_ONLY: "",
    AIS_TEST_LOCALAPPDATA: localData, AIS_TEST_SHARE_ROOT: sharedRoot, AIS_TEST_UNC_ROOT: unc,
    AIS_TEST_LAUNCHER_DIRECTORY: launcherRoot, AIS_TEST_RESULT: resultPath, AIS_TEST_TRACE: tracePath,
    AIS_TEST_MODE: options.mode || "valid", AIS_TEST_INSTALLER_HASH: crypto.createHash("sha256").update(stub).digest("hex"),
  };
  for (const key of Object.keys(env)) if (key.toLowerCase() === "psmodulepath") delete env[key];
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", harness], {
    encoding: "utf8", windowsHide: true, timeout: 15000, env,
  });
  const detail = name + ": " + (result.error?.message || "") + result.stdout + result.stderr;
  assert.equal(result.status, options.blocked ? 1 : 0, detail);
  assert.equal(fs.existsSync(resultPath), !options.blocked && !options.events, detail);
  const trace = fs.readFileSync(tracePath, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  if (options.events) {
    assert.deepEqual(trace.map(event => event.kind), options.events, detail);
    if (options.url) assert.equal(trace.at(-1).path, options.url);
    if (options.mode === "client-stopped") assert.equal(trace[0].arguments, '"' + path.join(root, "scripts/start-lan-system.js") + '" --cloud-client');
    if (options.mode === "service-stopped") {
      assert.match(trace[0].arguments, /-Action Start -ShowTray -OpenBrowser/);
      assert.doesNotMatch(trace[0].arguments, /InstallIfMissing/);
    }
    cases++;
    return;
  }
  assert.equal(trace[0].kind, "prompt", detail);
  assert.equal(trace.filter(event => event.kind === "network").length, options.noBundle ? 1 : 0, detail);
  assert.equal(fs.readdirSync(cache).some(file => /^download-.*\.ps1$/.test(file)), false, "Temporary launcher leaked: " + name);
  if (!options.blocked) {
    const execution = JSON.parse(fs.readFileSync(resultPath, "utf8"));
    assert.equal(execution.script.toLowerCase(), cachedInstaller.toLowerCase(), detail);
    assert.equal(execution.directory.toLowerCase(), cache.toLowerCase(), detail);
    assert.equal(execution.sourceDirectory, options.noBundle ? "" : path.join(launcherRoot, "_Ресурсы", "AIS"), detail);
    assert.equal(fs.readFileSync(cachedInstaller, "utf8"), stub);
  } else {
    assert.match(result.stdout, /Launcher blocked:/, detail);
    assert.equal(result.stdout.includes("private-fixture-do-not-print"), false, "Manifest contents leaked");
  }
  const operations = trace.filter(event => ["signature", "copy", "move"].includes(event.kind)).map(event => event.kind);
  if (options.operations) assert.deepEqual(operations, options.operations, detail);
  for (const event of trace.filter(event => event.kind === "copy" || event.kind === "move")) assert.equal(path.dirname(event.destination).toLowerCase(), cache.toLowerCase());
  if (options.mode?.startsWith("tampered-")) assert.equal(trace.findLast(event => event.kind === "signature").status, "HashMismatch");
  cases++;
}
try {
  const success = ["signature", "copy", "signature", "move", "signature"];
  const local = "http://127.0.0.1:8081/", cloud = "https://edu-plus.ru/lms/";
  run("running", { mode: "service-running", events: ["start"], url: local });
  run("stopped", { mode: "service-stopped", events: ["controller"] });
  run("running-client", { mode: "client-running", events: ["start"], url: cloud });
  run("stopped-client", { mode: "client-stopped", events: ["start", "start"], url: cloud });
  run("damaged", { mode: "client-damaged", blocked: true, events: [] });
  run("busy", { mode: "busy", blocked: true, events: [] });
  run("declined", { mode: "declined", noBundle: true, events: ["prompt"] });
  run("started-during-prompt", { mode: "started-during-prompt", events: ["prompt", "start"], url: local });
  run("valid-local", { operations: success });
  run("valid-unc", { unc: true, operations: success });
  run("missing-manifest", { missingManifest: true, blocked: true, operations: [] });
  run("malformed-manifest", { manifest: "private-fixture-do-not-print", blocked: true, operations: [] });
  for (const [name, manifest] of Object.entries({ empty: "", missingFields: "{}", wrongTypes: '{"payload":1,"signature":true}', emptyStrings: '{"payload":" ","signature":""}', array: '[{"payload":"x","signature":"y"}]' })) {
    run("manifest-" + name, { manifest, blocked: true, operations: [] });
  }
  run("oversized-manifest", { manifest: Buffer.alloc(200001, "x"), blocked: true, operations: [] });
  run("missing-installer", { missingInstaller: true, blocked: true, operations: [] });
  run("unsigned-installer", { mode: "unsigned", blocked: true, operations: ["signature"] });
  run("wrong-publisher", { mode: "wrong-publisher", blocked: true, operations: ["signature"] });
  run("tampered-copy", { mode: "tampered-copy", blocked: true, operations: ["signature", "copy", "signature"] });
  run("tampered-cache", { mode: "tampered-cache", blocked: true, operations: success });
  run("online-cache-reuse", { noBundle: true, operations: ["signature", "signature"] });
  console.log(`shared launcher tests: OK (${cases} cases: local/UNC source, quoting, cache execution, bounded manifest shape, signature pin, rechecks, no bundle fallback, cleanup)`);
} finally {
  if (path.dirname(temp) !== temporaryParent || !path.basename(temp).startsWith("ais-shared-launcher-test-")) throw Error("Unsafe test cleanup path");
  fs.rmSync(temp, { recursive: true, force: true });
}
