"use strict";
// Offline fixtures only: no FTP/HTTP sockets, live profiles or production state.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs"), vm = require("node:vm");
const { createPublisher, createBridge } = require("./ftp-publisher");

const init = { op: "init", server: "bitrix426.timeweb.ru", user: "fixture-user", password: "fixture-secret", localRoot: "D:/Jupiter/fixture/Тест" };
function fixture(responder = request => request.action === "read" ? { ok: true, base64: Buffer.from("\ufeffАИС").toString("base64") } : { ok: true, value: 42 }) {
  const calls = []; let created = 0, closed = 0;
  const publisher = createPublisher({ makeBridge() { created++; return {
    async request(request) { calls.push(request); return responder(request); },
    close() { closed++; }
  }; } });
  return { publisher, calls, counts: () => ({ created, closed }) };
}
test("62 files share one governed session, initialization stays lazy, private read stays Unicode", async () => {
  const f = fixture(); await f.publisher.execute(init); assert.equal(f.counts().created, 0);
  for (let i = 0; i < 62; i++) await f.publisher.execute({ op: "upload", path: "/edu-plus.ru/app/file" + i, local: "D:/Jupiter/fixture/file" });
  assert.equal(await f.publisher.execute({ op: "read", path: "/edu-plus.ru/private.json" }), "АИС");
  assert.equal(f.counts().created, 1); assert.equal(f.calls[0].credentials.password, init.password);
  assert.equal(f.calls[0].localRoot, init.localRoot); assert.equal(f.calls[0].parentPid, process.pid);
  assert.deepEqual(await f.publisher.execute({ op: "stats" }), { connectionAttempts: 1 });
  await f.publisher.execute({ op: "close" });
});
test("expected 550 preserves the same session and does not reconnect", async () => {
  const f = fixture(request => request.path === "/missing" ? { ok: false, code: 550 } : { ok: true });
  await f.publisher.execute(init);
  await assert.rejects(f.publisher.execute({ op: "size", path: "/missing" }), error => error.code === 550);
  await f.publisher.execute({ op: "upload", path: "/edu-plus.ru/app/new", local: "D:/Jupiter/fixture/file" });
  assert.equal(f.counts().created, 1); assert.equal(f.counts().closed, 0); f.publisher.close();
});
for (const error of [{ ok: false, code: 421 }, { ok: false, code: 530 }, { ok: false, code: 532 }, { ok: false, deferred: "cooldown", retryAt: 12345 }]) {
  test("shared refusal never retries or reconnects: " + (error.code || error.deferred), async () => {
    const f = fixture(() => error); await f.publisher.execute(init);
    await assert.rejects(f.publisher.execute({ op: "size", path: "/fixture" }));
    await assert.rejects(f.publisher.execute({ op: "size", path: "/fixture" }));
    assert.equal(f.counts().created, 1); assert.equal(f.calls.length, 1);
    assert.equal(f.publisher.redact("fixture-secret fixture-user"), "[redacted] [redacted]");
  });
}
test("absolute rename remains intact for the governor's same-project validation", async () => {
  const f = fixture(); await f.publisher.execute(init);
  await f.publisher.execute({ op: "rename", path: "/edu-plus.ru/public_html/app.js", name: "/edu-plus.ru/lms-runtime/backup/app.js" });
  assert.equal(f.calls.at(-1).name, "/edu-plus.ru/lms-runtime/backup/app.js"); f.publisher.close();
});
test("missing shared runtime fails closed without spawning or fallback", () => {
  let spawned = 0;
  assert.throws(() => createBridge({ platform: "win32", exists: () => false, spawnProcess() { spawned++; } }), /not installed/);
  assert.equal(spawned, 0);
});
test("private bridge sends ASCII JSON through stdin, never credentials in argv or environment", async () => {
  let args, options, executable, wire;
  const child = new EventEmitter(); child.exitCode = null;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new Writable({
    write(chunk, encoding, done) { wire = chunk.toString(); done(); queueMicrotask(() => child.stdout.write('{"ok":true}\n')); },
    final(done) { done(); child.exitCode = 0; queueMicrotask(() => child.emit("close", 0)); }
  }); child.kill = () => { child.exitCode = 1; child.emit("close", 1); };
  const bridge = createBridge({ platform: "win32", exists: () => true,
    spawnProcess(command, argv, config) { executable = command; args = argv; options = config; return child; } });
  await bridge.request({ credentials: { password: init.password }, localRoot: init.localRoot });
  assert.doesNotMatch(wire, /[^\x00-\x7f]/); assert.equal(JSON.parse(wire).localRoot, init.localRoot);
  assert.doesNotMatch(JSON.stringify([executable, args, options.env]), /fixture-secret/);
  assert.equal(options.windowsHide, true); assert.equal(options.env.TEMP, "D:/Jupiter/VITU-Jupiter/data/hosting-ftp");
  bridge.close();
});
test("child termination rejects pending work without any new process", async () => {
  let starts = 0; const child = new EventEmitter(); child.exitCode = null;
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
  const bridge = createBridge({ platform: "win32", exists: () => true, spawnProcess() { starts++; return child; } });
  const pending = bridge.request({ action: "size" }); child.exitCode = 1; child.emit("close", 1);
  await assert.rejects(pending, /stopped/); await assert.rejects(bridge.request({ action: "size" }), /unavailable/);
  assert.equal(starts, 1); bridge.close();
});
test("PowerShell atomic publication keeps verified rollback in both supported shells", () => {
  if (process.platform !== "win32") return;
  for (const shell of [path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"), process.env.AIS_TEST_PWSH || "pwsh.exe"]) {
    const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-File", path.join(__dirname, "test-hosting-ftp-policy.ps1")],
      { encoding: "utf8", windowsHide: true, env: { ...process.env, AIS_TEST_TEMP: process.env.AIS_TEST_TEMP || "D:/Jupiter/AIS-Tests" } });
    assert.equal(result.status, 0, result.stdout + result.stderr + String(result.error || ""));
    assert.match(result.stdout, /PASS: atomic publish/);
  }
});
test("central publisher records an error, never a published revision, after governor refusal", async () => {
  const temporary = process.env.AIS_TEST_TEMP || "D:/Jupiter/AIS-Tests"; fs.mkdirSync(temporary, { recursive: true });
  const root = fs.mkdtempSync(path.join(temporary, "ais-central-policy-"));
  try {
    const checkout = path.join(root, "central-checkout"); fs.mkdirSync(checkout);
    const candidate = "b".repeat(40), published = { version: "1.0.0", commit: "a".repeat(40) }; let fetches = 0;
    const moduleObject = { exports: {} };
    function fakeSpawn(file, args) {
      let output = "";
      if (args.includes("remote")) output = "https://github.com/simakrss/ais_dopobr.git";
      if (args.includes("rev-parse")) output = candidate;
      if (args.includes("show")) output = 'const APPLICATION_RELEASE = Object.freeze({ version: "1.0.1" });';
      if (args.includes("diff")) output = "web-ais/app.js";
      if (args.includes("-ListDeployable")) output = "app.js";
      if (args.includes("-EncodedCommand")) return { status: 1, stdout: "FTP deferred by shared policy", stderr: "" };
      return { status: 0, stdout: output, stderr: "" };
    }
    const customRequire = name => name === "node:child_process" ? { spawnSync: fakeSpawn }
      : name === "../local-update.js" ? { validateEnvelope: value => value } : require(name);
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "central-publisher.js"), "utf8"), {
      module: moduleObject, require: customRequire, Buffer, process, URL, AbortSignal, console,
      fetch: async () => { fetches++; return { ok: true, arrayBuffer: async () => Buffer.from(JSON.stringify(published)) }; }
    });
    const config = { repository: "https://github.com/simakrss/ais_dopobr.git", branch: "codex/harden-static-serving", checkout,
      git: path.join(root, "git.exe"), node: process.execPath, powershell: path.join(root, "powershell.exe"),
      profileDirectory: path.join(root, "profile"), signingKeyPath: path.join(root, "key"),
      stateDirectory: path.join(root, "state"), localRoot: path.join(root, "local") };
    await assert.rejects(moduleObject.exports.run(config), /failed/);
    const status = JSON.parse(fs.readFileSync(path.join(config.stateDirectory, "status.json"), "utf8"));
    assert.equal(status.phase, "error"); assert.equal(status.publishedVersion, undefined);
    assert.equal(fetches, 1, "No publication confirmation or local update request after FTP refusal");
    assert.equal(fs.existsSync(path.join(config.stateDirectory, "publisher.lock")), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
