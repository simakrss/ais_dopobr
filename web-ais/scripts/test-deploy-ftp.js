"use strict";
// Local integration test: never reads the production shortcut or contacts TimeWeb.
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
if (process.platform !== "win32") { console.log("SKIP: Windows FTP publisher"); process.exit(0); }
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ais-ftp-test-"));
const source = path.join(__dirname, "deploy-lms.ps1");
const psQuote = value => "'" + value.replace(/'/g, "''") + "'";
const files = new Map([["/site/existing.txt", Buffer.from("old")], ["/site/rollback.txt", Buffer.from("original")], ["/site/unicode.txt", Buffer.from("\ufeffТест: АИС")]]);
const directories = new Set(["/", "/site"]);
const sockets = new Set(), dataServers = new Set();
let logins = 0, connections = 0;
const server = net.createServer(control => {
  connections++;
  sockets.add(control);
  control.on("close", () => sockets.delete(control));
  control.on("error", () => {});
  const reply = value => control.write(value + "\r\n");
  let cwd = "/", renameFrom, dataConnection, dataServer, buffer = "", chain = Promise.resolve();
  const resolve = value => path.posix.resolve(cwd, value);
  reply("220 local test fixture");
  async function command(line) {
    const [verb, ...parts] = line.split(" ");
    const arg = parts.join(" "), remote = resolve(arg);
    switch (verb) {
      case "USER": reply("331 Password required"); break;
      case "PASS": logins++; reply("230 Logged in"); break;
      case "OPTS": case "TYPE": case "NOOP": case "STRU": reply("200 OK"); break;
      case "FEAT": reply("211 No features"); break;
      case "EPSV": reply("502 Use PASV"); break;
      case "SYST": reply("215 UNIX Type: L8"); break;
      case "PWD": reply(`257 "${cwd}"`); break;
      case "CWD":
        if (!directories.has(remote)) reply("550 Directory missing");
        else { cwd = remote; reply("250 Directory changed"); }
        break;
      case "MKD":
        if (directories.has(remote)) reply("550 Already exists");
        else { directories.add(remote); reply(`257 "${remote}" created`); }
        break;
      case "PASV": {
        dataServer = net.createServer(); dataServers.add(dataServer);
        dataConnection = new Promise(resolveData => dataServer.once("connection", socket => {
          sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => {});
          // Install readers before the client can send bytes.
          const chunks = [];
          const received = new Promise(done => { socket.on("data", b => chunks.push(b)); socket.on("end", () => done(Buffer.concat(chunks))); });
          resolveData({ socket, received });
        }));
        await new Promise(done => dataServer.listen(0, "127.0.0.1", done));
        const port = dataServer.address().port;
        reply(`227 Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})`);
        break;
      }
      case "STOR": {
        reply("150 Opening data connection");
        const { socket, received } = await dataConnection;
        files.set(remote, await received); socket.end();
        dataServer.close(); dataServers.delete(dataServer);
        reply("226 Transfer complete"); break;
      }
      case "RETR": {
        if (!files.has(remote)) {
          reply("550 Missing");
          const { socket } = await dataConnection; socket.destroy();
          dataServer.close(); dataServers.delete(dataServer);
          break;
        }
        reply("150 Opening data connection");
        const { socket } = await dataConnection; socket.end(files.get(remote));
        dataServer.close(); dataServers.delete(dataServer);
        reply("226 Transfer complete"); break;
      }
      case "SIZE":
        reply(files.has(remote) ? `213 ${files.get(remote).length + (remote === "/site/rollback.txt" ? 1 : 0)}` : "550 Missing"); break;
      case "DELE": reply(files.delete(remote) ? "250 Deleted" : "550 Missing"); break;
      case "RNFR":
        if (!files.has(remote)) reply("550 Missing");
        else { renameFrom = remote; reply("350 Ready for destination"); }
        break;
      case "RNTO":
        files.set(remote, files.get(renameFrom)); files.delete(renameFrom); reply("250 Renamed"); break;
      case "QUIT": reply("221 Bye"); control.end(); break;
      default: throw new Error(`Unsupported fixture command: ${verb}`);
    }
  }
  control.on("data", chunk => {
    buffer += chunk.toString("utf8");
    let end;
    while ((end = buffer.indexOf("\r\n")) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      chain = chain.then(() => command(line)).catch(error => { console.error(error); control.destroy(); });
    }
  });
});
function runPowerShell(executable, script) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true });
    let output = "";
    child.stdout.on("data", b => output += b); child.stderr.on("data", b => output += b);
    const timeout = setTimeout(() => { child.kill(); reject(new Error("FTP fixture timed out: " + output)); }, 90000);
    child.on("error", reject); child.on("close", code => { clearTimeout(timeout); resolve({ code, output }); });
  });
}
async function main() {
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  const extraction = `
$ErrorActionPreference='Stop'; Set-StrictMode -Version Latest
$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile(${psQuote(source)},[ref]$null,[ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($fn in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
  Invoke-Expression $fn.Extent.Text
}
`;
  const script = extraction + `
$appRoot=${psQuote(temp)}
$ftpProfile=[pscustomobject]@{Server='127.0.0.1:${port}';Credential=(New-Object Net.NetworkCredential('fixture','fixture'))}
$script:ensuredFtpDirectories=@{}
$script:ftpWorker=$null
$script:ftpWorkerPath=${psQuote(path.join(__dirname, "ftp-publisher.js"))}
try {
  foreach ($name in @('existing.txt','new.txt','nested/one.txt','nested/two.txt','Тест # и &.txt','rollback.txt')) {
    $local=Join-Path $appRoot $name
    [IO.Directory]::CreateDirectory((Split-Path -Parent $local)) | Out-Null
    [IO.File]::WriteAllText($local,('new content '+$name))
    if ($name -eq 'rollback.txt') {
      $failed=$false
      try { Publish-FileTarget $name ('/site/'+$name) 'fixture' | Out-Null }
      catch { if ($_.Exception.Message -notlike '*size verification failed*') { throw }; $failed=$true }
      if (-not $failed) { throw 'Expected size mismatch' }
    } else { Publish-FileTarget $name ('/site/'+$name) 'fixture' | Out-Null }
  }
  if ((Read-ProgramSitePrivateFile '/site/new.txt') -cne 'new content new.txt') { throw 'Download mismatch' }
  if ((Read-ProgramSitePrivateFile '/site/unicode.txt') -cne 'Тест: АИС') { throw 'Unicode/BOM mismatch' }
  if ($null -ne (Read-ProgramSitePrivateFile '/site/missing.txt')) { throw 'Missing file should return null' }
  if ((Get-FtpFileSize '/site/missing.txt') -ne -1) { throw 'Missing file size should be -1' }
} finally {
  Close-FtpSession
}
exit 0
`;
  const result = await runPowerShell(path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"), script);
  assert.equal(result.code, 0, result.output);
  assert.equal(files.get("/site/rollback.txt").toString(), "original", "Rollback must preserve the old file");
  for (const name of ["existing.txt", "new.txt", "nested/one.txt", "nested/two.txt", "Тест # и &.txt"]) {
    assert.equal(files.get("/site/" + name).toString(), "new content " + name);
  }
  assert.equal([...files.keys()].some(name => name.includes(".codex-")), false, "Temporary uploads must be cleaned");
  assert.equal(logins, 1, `Expected one login for all FTP operations; saw ${logins} logins / ${connections} connections`);
  console.log("PASS: Windows PowerShell: one FTP login; upload/download/rename/SIZE; expected 550 responses; rollback");
  const beforeCore = logins;
  const core = await runPowerShell(process.env.AIS_TEST_PWSH || "pwsh.exe", script);
  assert.equal(core.code, 0, core.output);
  assert.equal(logins - beforeCore, 1, "PowerShell Core must reuse the same FTP session too");
  console.log("PASS: PowerShell Core: one FTP login for the full publication and rollback");

  const { createPublisher } = require("./ftp-publisher");
  const { FTPError } = require("./vendor/basic-ftp");
  const waits = []; let calls = 0, clock = 0;
  const client = { closed: true, ftp: {}, close() { this.closed = true; }, async access() {
    calls++; throw Object.assign(new Error("unavailable"), { code: "ECONNREFUSED" });
  } };
  const retrying = createPublisher({ client, wait: async ms => { if (ms) waits.push(ms); clock += ms; }, now: () => clock });
  await retrying.execute({ op: "init", server: "localhost", user: "fixture", password: "fixture-secret" });
  await assert.rejects(retrying.execute({ op: "size", path: "/missing" }));
  assert.equal(calls, 3); assert.deepEqual(waits, [60000, 120000]);
  await assert.rejects(retrying.execute({ op: "size", path: "/missing" }));
  assert.equal(calls, 3, "Connection budget applies across the whole publication");
  calls = 0; client.access = async () => { calls++; throw new FTPError({ code: 530, message: "Login failed" }); };
  const rejected = createPublisher({ client, wait: async () => {} });
  await rejected.execute({ op: "init", server: "localhost", user: "fixture", password: "fixture-secret" });
  await assert.rejects(rejected.execute({ op: "size", path: "/missing" }));
  await assert.rejects(rejected.execute({ op: "size", path: "/missing" }));
  assert.equal(calls, 1, "Authentication errors must never be retried");
  assert.equal(rejected.redact("fixture-secret fixture"), "[redacted] [redacted]");
  console.log("PASS: retries wait 60/120 seconds; maximum 3 logins per run; no authentication retries; secret redaction");
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  for (const socket of sockets) socket.destroy();
  for (const listener of dataServers) listener.close();
  server.close();
  if (path.dirname(path.resolve(temp)) !== path.resolve(os.tmpdir()) || !path.basename(temp).startsWith("ais-ftp-test-")) throw new Error("Unsafe test cleanup path");
  fs.rmSync(temp, { recursive: true, force: true });
});
