"use strict";
// Exercise the real BAT header and first-run checks without including the installer.
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { spawnSync } = require("node:child_process");
if (process.platform !== "win32") { console.log("SKIP: Windows terminal lifecycle"); process.exit(0); }
const repo = path.resolve(__dirname, "../.."), source = fs.readFileSync(path.join(repo, "ЗАПУСТИТЬ АИС.bat"), "utf8");
const marker = "# AIS_STANDALONE_POWERSHELL", sections = source.split(/^# AIS_STANDALONE_POWERSHELL\r?$/m);
assert.equal(sections.length, 2, "Expected one embedded PowerShell body");
const [header, original] = sections;
assert.ok(header.includes('AIS_LAUNCHER_PS'));
const refusal = "} elseif (!(Confirm-AisInstallation)) { exit 0 }";
assert.equal(original.split(refusal).length, 2, "Missing first-run confirmation gate");
let body = original.slice(0, original.indexOf(refusal) + refusal.length);
function replaceOnce(from, to) {
  assert.equal(body.split(from).length, 2, "Missing test adapter location: " + from);
  body = body.replace(from, to);
}
replaceOnce("([Environment]::GetFolderPath('LocalApplicationData'))", "($env:AIS_TEST_PROFILE)");
replaceOnce("$config = \"$env:ProgramData", "$config = \"$env:AIS_TEST_PROFILE");
replaceOnce("$defaultAisRoot = 'D:\\AIS\\web-ais'", '$defaultAisRoot = "$env:AIS_TEST_PROFILE\\D\\AIS\\web-ais"');
replaceOnce('"$env:SystemDrive\\AIS\\web-ais"', '"$env:AIS_TEST_PROFILE\\C\\AIS\\web-ais"');
replaceOnce("& $env:AIS_LAUNCHER_PS", "Stop-TestController");
replaceOnce("function Test-AisPort([int]$Port) {", "function Unused-TestAisPort([int]$Port) {");
replaceOnce("function Confirm-AisInstallation(", "function Unused-ConfirmationDialog(");
assert.doesNotMatch(body, /Invoke-WebRequest|& \$installer|CreateDirectory\(/, "Unexpected installation code before confirmation");

const mocks = String.raw`
$ErrorActionPreference = 'Stop'
$script:events = @()
function Get-Service { $script:events += 'service' }
function Invoke-RestMethod { $script:events += 'health'; return @{appServerAvailable=$false} }
function Test-AisPort([int]$Port) { $script:events += "port-$Port"; return $false }
function Start-Process { throw 'Unexpected process launch' }
function Stop-TestController { throw 'Unexpected service launch' }
function Confirm-AisInstallation {
  $script:events += 'prompt'
  # A synchronous BAT would deadlock here until the deadline.
  $deadline = [DateTime]::UtcNow.AddSeconds(8)
  while (![IO.File]::Exists($env:AIS_TEST_RELEASE)) {
    if ([DateTime]::UtcNow -gt $deadline) { throw 'BAT waited for confirmation instead of detaching' }
    Start-Sleep -Milliseconds 50
  }
  $script:events += 'declined'
  return $false
}
`;
const guard = String.raw`
  throw 'Installation attempted after refusal'
} catch {
  $script:events += $_.Exception.Message
} finally {
  $result = @{events=$script:events; launcher=$env:AIS_LAUNCHER_FILE} | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($env:AIS_TEST_DONE + '.tmp', $result)
  [IO.File]::Move($env:AIS_TEST_DONE + '.tmp', $env:AIS_TEST_DONE)
}
`;
// This harmless payload alone would overflow the Windows command line if encoded in full.
const child = mocks + "# " + "Я".repeat(20000) + "\r\n" + body + guard;
assert.ok(Buffer.from(child, "utf16le").toString("base64").length > 32767);
const parent = fs.realpathSync(os.tmpdir()), fixture = fs.mkdtempSync(path.join(parent, "ais-terminal-test-"));
const done = path.join(fixture, "done.json"), release = path.join(fixture, "released.txt");
const profile = path.join(fixture, "Пустой профиль");
const launcher = path.join(fixture, "Дистрибутив 'АИС' & документы", "ЗАПУСТИТЬ АИС.bat");
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
try {
  fs.mkdirSync(profile);
  fs.mkdirSync(path.dirname(launcher));
  fs.writeFileSync(launcher, header + marker + "\r\n" + child);
  const env = { ...process.env, AIS_TEST_PROFILE: profile, AIS_TEST_RELEASE: release, AIS_TEST_DONE: done };
  for (const key of Object.keys(env)) if (/^(AIS_LAUNCHER_.*|PSModulePath)$/i.test(key)) delete env[key];
  // cmd /c consumes the outer pair of quotes. Keep the inner pair around the absolute path.
  const gui = path.join(path.dirname(launcher), "ЗАПУСТИТЬ АИС (без консоли).vbs");
  fs.copyFileSync(path.join(__dirname, "start-ais-gui.vbs"), gui);
  for (const [command, args] of [
    ["cmd.exe", ["/d", "/c", '""' + launcher + '""']],
    ["wscript.exe", ["//NoLogo", "//B", '"' + gui + '"']]
  ]) {
    // Measure process exit, not the lifetime of pipe handles inherited by the GUI process.
    const start = Date.now();
    const result = spawnSync(command, args, {
      cwd: fixture, windowsHide: true, windowsVerbatimArguments: true, stdio: "ignore", timeout: 6000, env,
    });
    const elapsed = Date.now() - start;
    fs.writeFileSync(release, "");
    assert.equal(result.status, 0, command + " did not detach: " + (result.error?.message || result.status));
    const deadline = Date.now() + 12000;
    while (!fs.existsSync(done) && Date.now() < deadline) pause(100);
    assert.ok(fs.existsSync(done), "Detached PowerShell never completed first-run confirmation");
    const execution = JSON.parse(fs.readFileSync(done, "utf8"));
    assert.equal(execution.launcher, launcher);
    assert.deepEqual(execution.events, ["service", "prompt", "declined"]);
    assert.deepEqual(fs.readdirSync(profile), [], "Declining must leave the empty profile untouched");
    fs.unlinkSync(done);
    fs.unlinkSync(release);
    console.log("PASS: " + command + " detached in " + elapsed + " ms, Unicode path and refusal without installation");
  }
} finally {
  if (path.dirname(fixture) !== parent || !path.basename(fixture).startsWith("ais-terminal-test-")) throw Error("Unexpected cleanup path");
  fs.rmSync(fixture, { recursive: true, force: true });
}
