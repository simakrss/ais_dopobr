"use strict";
// Workstation-only helper. Credentials arrive through stdin and never enter argv/logs.
const { Client, FTPError } = require("./vendor/basic-ftp");
const { Writable } = require("node:stream");
const readline = require("node:readline");
const posix = require("node:path").posix;
const transientCodes = new Set([421, 425, 426, 450, 451, 452, "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EPIPE", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);

function createPublisher({ client = new Client(300000), wait = ms => new Promise(done => setTimeout(done, ms)), now = Date.now } = {}) {
  let credentials, connectionAttempts = 0, lastConnect = -Infinity, fatal = false;
  client.ftp.verbose = false;
  function isTransient(error) {
    return transientCodes.has(error.code) || (!(error instanceof FTPError) && /timeout|socket closed|client is closed/i.test(error.message));
  }
  async function connect() {
    if (!client.closed) return;
    if (fatal || connectionAttempts >= 3) throw new Error("FTP connection attempts exhausted; stop and check connectivity before restarting.");
    await wait(Math.max(0, 60000 - (now() - lastConnect)));
    connectionAttempts++; lastConnect = now();
    client.ftp.timeout = 20000;
    try { await client.access(credentials); }
    catch (error) { if (!isTransient(error)) fatal = true; throw error; }
    finally { client.ftp.timeout = 300000; }
  }
  async function execute(request) {
    if (request.op === "init") {
      if (credentials) throw new Error("FTP session already initialized.");
      const server = new URL("ftp://" + request.server);
      credentials = { host: server.hostname, port: Number(server.port || 21), user: request.user, password: request.password, secure: false };
      return true; // Lazy connection: no login until an operation is needed.
    }
    if (request.op === "close") { client.close(); credentials = undefined; return true; }
    if (request.op === "stats") return { connectionAttempts };
    if (!credentials) throw new Error("FTP session is not initialized.");
    for (const field of ["path", "name"]) {
      if (typeof request[field] === "string" && /[\r\n\0]/.test(request[field])) throw new Error("Invalid FTP path.");
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await connect();
        switch (request.op) {
          case "size": return await client.size(request.path);
          case "mkdir": await client.send("MKD " + request.path); return true;
          case "delete": await client.remove(request.path); return true;
          case "rename":
            await client.rename(request.path, request.name.startsWith("/") ? request.name : posix.join(posix.dirname(request.path), request.name));
            return true;
          case "upload": await client.uploadFrom(request.local, request.path); return true;
          case "read": {
            const chunks = []; let length = 0;
            const stream = new Writable({ write(chunk, encoding, done) {
              length += chunk.length;
              if (length > 16 * 1024 * 1024) return done(new Error("Private file exceeds the read limit."));
              chunks.push(chunk); done();
            } });
            await client.downloadTo(stream, request.path);
            return Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "");
          }
          default: throw new Error("Unknown FTP operation.");
        }
      } catch (error) {
        // A rename may already have completed remotely. Never replay it blindly.
        if (!isTransient(error) || request.op === "rename" || attempt === 3 || connectionAttempts >= 3) throw error;
        client.close();
        await wait(60000 * attempt);
      }
    }
  }
  return { execute, close: () => client.close(), redact(message) {
    let value = String(message);
    for (const secret of [credentials?.password, credentials?.user]) if (secret) value = value.split(secret).join("[redacted]");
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
module.exports = { createPublisher };
