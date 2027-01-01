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
  let ready, handle, now = 1000;
  const modules = {
    http: { createServer: callback => { handle = callback; return { listen: (p, h, start) => { ready = start; } }; } },
    https: { request: () => assert.fail("A launch ID reached the shared API") },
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
    __dirname: root, URL, Date: { now: () => now }, console: { log() {}, warn() {} }, require: name => modules[name] || require(name)
  });
  assert.equal(calls.length, 0, "Shortcut creation must wait until the gateway is listening");
  ready();
  function request(id, method = "GET", headers = {}, remoteAddress = host, localAddress = host) {
    const res = {
      writeHead(status, fields) { this.status = status; this.headers = fields; },
      end(body) { this.body = body; }
    };
    handle({ url: "/api/local-launch/" + id, method, headers: { host: host + ":" + port, ...headers }, socket: { remoteAddress, localAddress } }, res);
    assert.equal(res.headers["Cache-Control"], "no-store");
    return res;
  }
  return { calls, request, advance: ms => { now += ms; } };
}
for (const options of [{ client: "0" }, { service: "1" }, { marker: false }, { host: "0.0.0.0" },
  { platform: "linux" }, { port: "28781" }]) assert.equal(boot(options).calls.length, 0);
const { calls, request, advance } = boot();
assert.equal(calls.length, 1);
const [shell, args, options, done] = calls[0];
assert.equal(shell, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
assert.deepEqual(Array.from(args.slice(-3)), ["-File", path.win32.join(root, launcher), "-Install"]);
assert.equal(options.cwd, root);
assert.equal(options.windowsHide, true);
assert.doesNotThrow(() => done(new Error("Desktop unavailable"), "", "Access denied"));
const browser = { origin: "http://127.0.0.1:8081", "x-requested-with": "AIS-Web", "sec-fetch-site": "same-origin", "content-length": "0" };
const a = "a".repeat(32), b = "b".repeat(32);
function opened(id) {
  const res = request(id);
  assert.equal(res.status, 200);
  return JSON.parse(res.body).opened;
}
for (const service of ["0", "1"]) {
  const server = boot({ client: "0", service, host: "0.0.0.0" });
  const head = { host: "127.0.0.1:8081" }, loopback = "127.0.0.1", lan = "192.168.1.55";
  assert.equal(server.request(a, "POST", { ...head, ...browser }, lan, loopback).status, 403);
  assert.equal(server.request(a, "POST", { ...head, ...browser }, loopback, lan).status, 404);
  assert.equal(server.request(a, "POST", { ...head, ...browser }, loopback, loopback).status, 204);
  assert.equal(server.request(a, "GET", head, lan, loopback).status, 403);
  assert.equal(server.request(a, "GET", head, loopback, lan).status, 404);
  assert.equal(JSON.parse(server.request(a, "GET", head, loopback, loopback).body).opened, true);
}
assert.equal(boot({ host: "0.0.0.0" }).request(a).status, 404);
for (const id of ["", a.slice(1), a.toUpperCase(), a + "0", a + "/extra", a + "?bad"]) {
  assert.equal(request(id, "POST", browser).status, 404);
}
for (const bad of [{ host: "localhost:8081" }, { origin: "https://edu-plus.ru" }, { origin: "http://127.0.0.1:8082" },
  { origin: undefined }, { "x-requested-with": "" }, { cookie: "test=1" }, { "sec-fetch-site": "cross-site" }, { "content-length": "1" }]) {
  assert.equal(request(a, "POST", { ...browser, ...bad }).status, 403);
}
assert.equal(request(a, "POST", browser, "192.0.2.1").status, 403);
assert.equal(request(a, "GET", browser).status, 403);
assert.equal(opened(a), false);
assert.equal(request(a, "POST", browser).status, 204);
assert.equal(opened(a), true);
assert.equal(opened(b), false);
advance(59000);
assert.equal(request(b, "POST", browser).status, 204);
assert.equal(opened(a), true);
advance(1000);
assert.equal(opened(a), false);
assert.equal(opened(b), true);
for (let i = 0; i < 64; i++) request(i.toString(16).padStart(32, "0"), "POST", browser);
assert.equal(opened(b), false);
assert.equal(opened("0".repeat(32)), true);
console.log("PASS: workstation shortcut, per-launch browser confirmation, loopback isolation, expiry and capacity");
