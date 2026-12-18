"use strict";
// Exercise the actual BAT launch header with a harmless hidden PowerShell child.
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { spawnSync } = require("node:child_process");
if (process.platform !== "win32") { console.log("SKIP: Windows terminal lifecycle"); process.exit(0); }
const repo = path.resolve(__dirname, "../.."), source = fs.readFileSync(path.join(repo, "ЗАПУСТИТЬ АИС.bat"), "utf8");
const marker = "# AIS_STANDALONE_POWERSHELL", header = source.slice(0, source.indexOf(marker + "\r\n") >= 0 ? source.indexOf(marker + "\r\n") : source.indexOf(marker + "\n"));
assert.ok(header.includes('AIS_LAUNCHER_PS'));
const parent = fs.realpathSync(os.tmpdir()), fixture = fs.mkdtempSync(path.join(parent, "ais-terminal-test-"));
const done = path.join(fixture, "done.txt"), started = path.join(fixture, "started.txt"), launcher = path.join(fixture, "launch.bat");
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
try {
  const child = `$ErrorActionPreference='Stop'\n[IO.File]::WriteAllText($env:AIS_TEST_STARTED,'started')\nStart-Sleep -Seconds 5\n[IO.File]::WriteAllText($env:AIS_TEST_DONE,'done')\nexit 0\n`;
  fs.writeFileSync(launcher, header + marker + "\r\n" + child);
  const began = Date.now();
  const result = spawnSync("cmd.exe", ["/d", "/c", "launch.bat"], { cwd: fixture, windowsHide: true, encoding: "utf8", timeout: 12000,
    env: { ...process.env, AIS_LAUNCHER_VALIDATE_ONLY: "", AIS_TEST_STARTED: started, AIS_TEST_DONE: done } });
  assert.equal(result.status, 0, (result.error?.message || "") + result.stdout + result.stderr);
  assert.ok(Date.now() - began < 4000, "BAT terminal stayed attached to the long-running installer process");
  const deadline = Date.now() + 12000;
  while (!fs.existsSync(done) && Date.now() < deadline) pause(100);
  assert.ok(fs.existsSync(started) && fs.existsSync(done), "Detached installer did not finish its own work");
  console.log("PASS: BAT exits promptly while the detached hidden installer continues and completes");
} finally {
  if (path.dirname(fixture) !== parent || !path.basename(fixture).startsWith("ais-terminal-test-")) throw Error("Unexpected cleanup path");
  fs.rmSync(fixture, { recursive: true, force: true });
}
