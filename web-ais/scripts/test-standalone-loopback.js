"use strict";
// No sockets. Exercise the bridge from the signed client source without starting the LAN server.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Readable, Writable } = require("node:stream");
const { once } = require("node:events");

const source = fs.readFileSync(path.join(__dirname, "..", "local-server.js"), "utf8");
const block = source.match(/\/\/ BEGIN standalone API\b([\s\S]*?)\/\/ END standalone API\b/);
assert.ok(block, "Missing standalone API bridge");
const local = "http://127.0.0.1:8081";
const lower = headers => Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
const calls = [];
let reply;
function fakeRequest(target, options, callback) {
  if (typeof options === "function") {
    callback = options;
    options = target;
  } else {
    const url = new URL(target);
    options = { protocol: url.protocol, hostname: url.hostname, port: url.port, path: url.pathname + url.search, ...options };
  }
  const fixture = reply;
  const chunks = [];
  const call = { ...options, headers: lower(options.headers) };
  calls.push(call);
  const request = new Writable({ write(chunk, _, next) { chunks.push(chunk); next(); } });
  request.setTimeout = () => request;
  request.once("finish", () => {
    call.body = Buffer.concat(chunks);
    const response = Readable.from([fixture.body || Buffer.from("{}")]);
    Object.assign(response, { statusCode: fixture.status || 200, headers: lower(fixture.headers) });
    callback(response);
  });
  return request;
}

const https = { request: fakeRequest };
const bridge = vm.runInNewContext(block[1] + "\ncreateClientApiBridge(testRequest)", {
  require(name) {
    if (["https", "node:https"].includes(name)) return https;
    if (["crypto", "node:crypto"].includes(name)) return crypto;
    throw Error("Unexpected module in standalone API fixture: " + name);
  },
  https, crypto, URL, Buffer, setTimeout, clearTimeout, setInterval, clearInterval,
  testRequest: fakeRequest, process: { env: { AIS_CLOUD_CLIENT: "1" } },
  port: 8081, host: "127.0.0.1", localDocumentServicesHealthPath: "/api/local-document-services/health",
  send(res, status, body, type) { res.writeHead(status, { "Content-Type": type }); res.end(body); },
  isLoopbackAddress(ip) { return ip === "127.0.0.1"; }
}, { filename: "standalone-api.js" });

async function visit(route, { method = "GET", headers = {}, ip = "127.0.0.1", body = "", upstream = {} } = {}) {
  const request = Readable.from(body ? [Buffer.from(body)] : [], { autoDestroy: false });
  Object.assign(request, {
    url: route, method, socket: { remoteAddress: ip },
    headers: { host: "127.0.0.1:8081", "sec-fetch-site": "same-origin", ...headers }
  });
  const result = { headers: {} };
  const chunks = [];
  const response = new Writable({ write(chunk, _, next) { chunks.push(chunk); next(); } });
  response.setHeader = (key, value) => { result.headers[key.toLowerCase()] = value; };
  response.writeHead = (status, values) => {
    response.headersSent = true;
    result.status = status;
    Object.assign(result.headers, lower(values));
    return response;
  };
  reply = upstream;
  const count = calls.length;
  const finished = once(response, "finish");
  if (!bridge(request, response, new URL(route, local))) {
    assert.equal(calls.length, count);
    return null;
  }
  await finished;
  result.body = Buffer.concat(chunks);
  assert.ok(calls.length - count <= 1, "Request retried or redirect followed");
  if (calls.length > count) {
    const call = result.call = calls[count];
    assert.equal(call.hostname || call.host, "edu-plus.ru");
    assert.equal(call.headers.host || "edu-plus.ru", "edu-plus.ru");
    assert.equal(call.protocol || "https:", "https:");
    assert.equal(Number(call.port || 443), 443);
    assert.notEqual(call.rejectUnauthorized, false);
    assert.equal(call.path, "/lms" + route);
    assert.equal(call.method, method);
  }
  return result;
}

const serverId = name => "fixture" + name.repeat(24);
const post = { method: "POST", headers: { origin: local, "content-type": "application/json" }, body: "{}" };
async function login(name, previous = "") {
  const body = JSON.stringify({ login: "test-" + name, password: "fixture" });
  const res = await visit("/api/auth/login", {
    ...post, body, headers: { ...post.headers, cookie: previous },
    upstream: { headers: { "set-cookie": [
      "AIS_SESSION=" + serverId(name) + "; Path=/lms/; Secure; HttpOnly; SameSite=Strict",
      "UNRELATED=should-not-leak; Secure; Path=/"
    ] } }
  });
  assert.equal(res.status, 200);
  assert.equal(res.call.body.toString(), body);
  const cookies = [res.headers["set-cookie"]].flat();
  assert.equal(cookies.length, 1);
  const cookie = cookies[0];
  assert.match(cookie, /;\s*HttpOnly\b/i);
  assert.match(cookie, /;\s*SameSite=Strict\b/i);
  assert.match(cookie, /;\s*Path=\/(?:;|$)/i);
  assert.doesNotMatch(cookie, /AIS_SESSION=|fixture|UNRELATED|;\s*Domain=/i);
  assert.match(cookie, /^[^=]+=[^;]{24,};/);
  return cookie.split(";")[0];
}

async function main() {
  for (const route of ["/", "/index.html", "/app.js", "/api/health", "/api/local-document-services/health",
    "/api/local-update/status", "/api/local-update/runtime", "/api/postal-index"]) {
    assert.equal(await visit(route), null, route + " must remain local");
  }
  for (const rejected of [
    { ip: "192.0.2.1" },
    { headers: { host: "not-local.invalid:8081" } },
    { headers: { host: "127.0.0.1:8082" } },
    { headers: { origin: "http://127.0.0.1:8082" } },
    { headers: { origin: "https://not-local.invalid" } },
    { headers: { origin: "null" } },
    { headers: { "sec-fetch-site": "cross-site" } }
  ]) {
    const res = await visit("/api/auth/me", rejected);
    assert.ok(res.status >= 400 && res.status < 500, JSON.stringify(rejected));
    assert.equal(res.call, undefined, "Untrusted request reached API");
  }
  for (const route of ["/api/client-private-defaults", "/data/max-messenger-icon.png", "/send-mail.php"]) {
    const res = await visit(route, route.endsWith(".php") ? post : {});
    assert.equal(res.status, 200);
    assert.ok(res.call);
  }
  const anonymous = await visit("/api/auth/me", {
    upstream: { status: 401, headers: { "content-type": "application/json" }, body: Buffer.from('{"user":null}') }
  });
  assert.equal(anonymous.status, 401);
  assert.deepEqual(JSON.parse(anonymous.body.toString()), { user: null });
  const spoofed = await visit("/api/shared-state?revision=7&view=1", { headers: {
    cookie: "AIS_SESSION=browser; unrelated=value", authorization: "Bearer forbidden",
    "x-ais-gateway-token": "forbidden", "x-ais-user-role": "admin", "x-ais-session-id": "fake",
    "x-forwarded-host": "not-local.invalid", "x-ais-user-id": "fake", "x-requested-with": "AIS-Web"
  } });
  assert.equal(spoofed.call.headers["x-requested-with"], "AIS-Web");
  for (const key of ["cookie", "authorization", "x-ais-gateway-token", "x-ais-user-role",
    "x-ais-session-id", "x-forwarded-host", "x-ais-user-id"]) {
    assert.ok(!spoofed.call.headers[key], "Unexpected forwarded header " + key);
  }

  const a = await login("a");
  const b = await login("b");
  assert.notEqual(a, b);
  const me = async cookie => (await visit("/api/auth/me", { headers: { cookie } })).call.headers.cookie;
  assert.equal(await me("unrelated=x; " + a + "; AIS_SESSION=browser"), "AIS_SESSION=" + serverId("a"));
  assert.equal(await me(b), "AIS_SESSION=" + serverId("b"));
  const c = await login("c", a);
  assert.notEqual(c, a, "Login must rotate local session");
  assert.ok(!(await me(a)), "Stale session still valid after login");
  assert.equal(await me(c), "AIS_SESSION=" + serverId("c"));
  const logout = await visit("/api/auth/logout", {
    ...post, headers: { ...post.headers, cookie: c },
    upstream: { headers: { "set-cookie": ["AIS_SESSION=deleted; Max-Age=0; Path=/lms/; Secure; HttpOnly"] } }
  });
  assert.equal(logout.call.headers.cookie, "AIS_SESSION=" + serverId("c"));
  assert.match(String(logout.headers["set-cookie"]), /Max-Age=0|Expires=.*1970/i);
  assert.ok(!(await me(c)), "Old session still valid after logout");
  assert.equal(await me(b), "AIS_SESSION=" + serverId("b"));

  const redirected = await visit("/api/auth/me", { upstream: {
    status: 302, headers: { location: "https://not-local.invalid/", "set-cookie": ["OTHER=leak"] }
  } });
  assert.ok(redirected.status >= 400);
  assert.ok(!redirected.headers.location && !redirected.headers["set-cookie"]);
  const lostConnection = await visit("/api/auth/logout", {
    ...post, headers: { ...post.headers, cookie: b },
    upstream: { status: 302, headers: { location: "https://not-local.invalid/" } }
  });
  assert.equal(lostConnection.status, 502);
  assert.match(String(lostConnection.headers["set-cookie"]), /Max-Age=0/);
  assert.ok(!(await me(b)), "A failed remote logout must still invalidate the local session");

  const bytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from([0, 128, 255, 13, 10])]);
  const pdf = await visit("/api/contracts/student-document", {
    ...post, headers: {
      ...post.headers, cookie: b, "x-document-generation-id": "doc1", "x-ais-document-queue": "1"
    },
    upstream: { body: bytes, headers: {
      "content-type": "application/pdf", "content-disposition": "attachment; filename=test.pdf",
      "x-generated-document-format": "pdf", "access-control-allow-origin": "*"
    } }
  });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.call.headers["x-document-generation-id"], "doc1");
  assert.equal(pdf.call.headers["x-ais-document-queue"], "1");
  assert.equal(pdf.headers["content-type"], "application/pdf");
  assert.equal(pdf.headers["content-disposition"], "attachment; filename=test.pdf");
  assert.equal(pdf.headers["x-generated-document-format"], "pdf");
  assert.equal(pdf.headers["access-control-allow-origin"], undefined);
  assert.deepEqual(pdf.body, bytes);
  console.log("PASS: standalone loopback routes, origin checks, shared sessions, redirects and binary PDFs");
}

const deadline = setTimeout(() => { throw Error("Standalone API test timed out"); }, 5000);
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => clearTimeout(deadline));
