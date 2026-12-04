"use strict";
// Private pipe only: the shared SERVER governor owns every FTP connection.
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const python = "C:/Python314/python.exe";
const helper = "D:/Jupiter/VITU-Jupiter/runtime/hosting-ftp/rpc.py";
const state = "D:/Jupiter/VITU-Jupiter/data/hosting-ftp";

function createBridge({ spawnProcess = spawn, exists = fs.existsSync, platform = process.platform } = {}) {
  if (platform !== "win32" || !exists(python) || !exists(helper)) {
    throw new Error("Shared Jupiter FTP policy is not installed on the publishing owner; publication stopped.");
  }
  const child = spawnProcess(python, ["-I", "-B", helper], {
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, TEMP: state, TMP: state }
  });
  let pending, stopped = false, closing = false;
  const input = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const fail = () => {
    stopped = true;
    if (pending) { const current = pending; pending = undefined; current.reject(new Error("Shared FTP worker stopped; reconnect disabled.")); }
  };
  child.stderr.resume(); // Never expose protocol replies or credentials.
  child.on("error", fail); child.on("close", fail);
  child.stdin.on("error", fail); child.stdout.on("error", fail);
  input.on("line", line => {
    if (!pending) return;
    const current = pending; pending = undefined;
    try { current.resolve(JSON.parse(line)); }
    catch { current.reject(new Error("Invalid shared FTP worker reply.")); }
  });
  return {
    request(value) {
      if (stopped || closing || pending) return Promise.reject(new Error("Shared FTP pipe unavailable; reconnect disabled."));
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        // ASCII escapes preserve Cyrillic irrespective of Windows pipe encoding.
        const line = JSON.stringify(value).replace(/[^\x00-\x7f]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
        child.stdin.write(line + "\n", error => { if (error) fail(); });
      });
    },
    close() {
      if (closing) return;
      closing = true; fail(); input.close(); child.stdin.end();
      const timer = setTimeout(() => { if (child.exitCode === null) child.kill(); }, 5000);
      timer.unref(); child.once("close", () => clearTimeout(timer));
    }
  };
}

function createPublisher({ makeBridge = createBridge } = {}) {
  let credentials, localRoot, bridge, started = false, fatal = false, busy = false, attempts = 0;
  async function exchange(request) {
    const reply = await bridge.request(request);
    if (!reply || !reply.ok) {
      const code = Number(reply?.code) || 0;
      const error = Object.assign(new Error(reply?.deferred ? "FTP deferred by shared policy: " + reply.deferred : "FTP operation stopped by shared policy."), { code });
      if (code !== 550) { fatal = true; bridge.close(); }
      throw error;
    }
    return reply;
  }
  async function connect() {
    if (fatal) throw new Error("FTP publication stopped; reconnect disabled.");
    if (started) return;
    started = true;
    try {
      bridge = makeBridge(); attempts++;
      await exchange({ parentPid: process.pid, localRoot, credentials });
    } catch (error) { fatal = true; if (bridge) bridge.close(); throw error; }
  }
  async function execute(request) {
    if (busy) throw new Error("FTP operations must be sequential.");
    busy = true;
    try {
      if (request.op === "init") {
        if (credentials || started || fatal || !request.localRoot) throw new Error("Invalid FTP initialization.");
        credentials = { host: request.server, username: request.user, password: request.password, tls: false };
        localRoot = request.localRoot; return true;
      }
      if (request.op === "stats") return { connectionAttempts: attempts };
      if (request.op === "close") {
        if (bridge && !fatal) await exchange({ action: "close" });
        close(); return true;
      }
      if (!credentials || !["size", "mkdir", "delete", "rename", "upload", "read"].includes(request.op)) throw new Error("Invalid FTP operation.");
      await connect();
      const reply = await exchange({ action: request.op, path: request.path, name: request.name, local: request.local });
      if (request.op === "size") return reply.value;
      if (request.op === "read") return Buffer.from(reply.base64, "base64").toString("utf8").replace(/^\uFEFF/, "");
      return true;
    } catch (error) {
      if (started && Number(error.code) !== 550) { fatal = true; if (bridge) bridge.close(); }
      throw error;
    } finally { busy = false; }
  }
  function close() { fatal = true; if (bridge) bridge.close(); }
  return { execute, close, redact(message) {
    let value = String(message);
    for (const secret of [credentials?.password, credentials?.username]) if (secret) value = value.split(secret).join("[redacted]");
    return value;
  } };
}

async function main() {
  const publisher = createPublisher();
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of input) {
      let request;
      try {
        request = JSON.parse(line);
        const value = await publisher.execute(request);
        process.stdout.write(JSON.stringify({ ok: true, value }) + "\n");
      } catch (error) {
        process.stdout.write(JSON.stringify({ ok: false, code: Number(error.code) || 0, message: publisher.redact(error.message) }) + "\n");
      }
      if (request?.op === "close") break;
    }
  } finally { publisher.close(); }
}
if (require.main === module) main().catch(() => { process.exitCode = 1; });
module.exports = { createPublisher, createBridge };
