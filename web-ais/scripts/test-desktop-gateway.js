"use strict";
// Simulate gateway starts without access to the user's desktop or any real sockets.
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");
const update = require("../local-update.js");
const source = fs.readFileSync(path.resolve(__dirname, "../local-server.js"), "utf8");
const root = "D:\\Папка АИС & курсы\\web-ais";
const launcher = "scripts/desktop-ais.ps1";
assert.ok(update.FILES.includes(launcher));
assert.ok(fs.existsSync(path.resolve(__dirname, "..", launcher)));

function boot({ platform = "win32", client = "1", service = "0", marker = true, port = "8081", host = "127.0.0.1" } = {}) {
  const calls = [];
  let ready;
  const modules = {
    http: { createServer: () => ({ listen: (p, h, start) => { ready = start; } }) },
    "node:fs": { existsSync: name => {
      assert.equal(name, path.win32.join(root, ".runtime", "standalone-install.json"));
      return marker;
    } },
    "node:path": path.win32,
    "node:child_process": { execFile: (...args) => calls.push(args) },
    "./local-update.js": update
  };
  vm.runInNewContext(source, {
    process: { platform, env: { SystemRoot: "C:\\Windows", AIS_CLOUD_CLIENT: client, AIS_SERVICE_MODE: service, PORT: port, HOST: host } },
    __dirname: root, URL, console: { log() {}, warn() {} }, require: name => modules[name] || require(name)
  });
  assert.equal(calls.length, 0, "Shortcut creation must wait until the gateway is listening");
  ready();
  return calls;
}
for (const options of [{ client: "0" }, { service: "1" }, { marker: false }, { host: "0.0.0.0" },
  { platform: "linux" }, { port: "28781" }]) assert.equal(boot(options).length, 0);
const calls = boot();
assert.equal(calls.length, 1);
const [shell, args, options, done] = calls[0];
assert.equal(shell, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
assert.deepEqual(Array.from(args.slice(-3)), ["-File", path.win32.join(root, launcher), "-Install"]);
assert.equal(options.cwd, root);
assert.equal(options.windowsHide, true);
assert.doesNotThrow(() => done(new Error("Desktop unavailable"), "", "Access denied"));
console.log("PASS: desktop shortcut requested only by a running, installed Windows workstation");
