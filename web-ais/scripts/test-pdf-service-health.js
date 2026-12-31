"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const vm = require("node:vm");
const path = require("node:path");
const os = require("node:os");

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ais-health-"));
  const app = path.resolve(__dirname, "..");
  const source = await fs.readFile(path.join(app, "app-server.js"), "utf8");
  const client = await fs.readFile(path.join(app, "app.js"), "utf8");
  const cache = path.join(root, "data", "document-capabilities.json");
  let hosted = true, calls = 0, pdf = 1, online = true, binary = "";
  const context = vm.createContext({
    fs, process: {pid: process.pid}, path, SERVER_CODE_ROOT: path.join(root, "runtime"),
    AbortSignal, isHostedDocumentRelayClient: () => hosted,
    resolveLibreOfficeBinary: async () => binary,
    getLocalSystemDocumentsAvailability: async () => ({available: !hosted}),
    readOcrHealthPayload: async () => ({ok: true}),
    getDocumentRelayClient: async () => ({call: async (method, _, signal) => {
      assert.equal(method, "health");
      assert.ok(signal);
      calls++;
      if (!online) throw Error("offline");
      return {ok: true, pdf, ocr: 1};
    }})
  });
  const start = source.indexOf("async function hostedDocumentCapabilities(");
  vm.runInContext(source.slice(start, source.indexOf("async function runDocumentRelayOcr(", start)), context);
  const capabilities = () => context.documentServiceHealth(true);
  try {
    await fs.mkdir(path.dirname(cache));
    const active = await capabilities();
    assert.equal(active.backend, "site-queue");
    assert.equal(active.localDocuments, false);
    assert.equal(active.ocr, true);
    assert.equal((await capabilities()).backend, "site-queue");
    assert.equal(calls, 1);
    await fs.writeFile(cache, JSON.stringify({checkedAt: Date.now()-9000, pdf: true, ocr: true}));
    pdf = 0;
    const waiting = await capabilities();
    assert.equal(waiting.backend, "site-queue");
    assert.equal(waiting.pdfQueueWaiting, true);
    assert.equal(active.pdfQueueWaiting, false);
    await fs.rm(cache);
    pdf = -1;
    assert.equal((await capabilities()).backend, null);
    assert.equal((await capabilities()).ocr, true);
    await fs.writeFile(cache, "{");
    online = false;
    assert.equal((await capabilities()).backend, null);
    assert.equal((await capabilities()).ocr, false);
    binary = "soffice";
    assert.equal((await capabilities()).backend, "local");
    hosted = false;
    const before = calls;
    const local = await capabilities();
    assert.equal(local.localDocuments, true);
    assert.equal(local.backend, "local");
    assert.equal(calls, before);
    binary = "";
    assert.equal((await capabilities()).backend, null);
    assert.equal(calls, before);
    const uiStart = client.indexOf("async function requestLocalDocumentServiceCapabilities(");
    let actual = "site-queue";
    const browser = vm.createContext({
      window: {setTimeout, clearTimeout}, AbortController,
      photoServerOrigin: () => "site", localDocumentServicesOrigin: "local",
      fetch: async () => ({ok: true, headers: {get: () => actual}, json: async () => ({appServerAvailable: true, documentConversionAvailable: true})})
    });
    vm.runInContext(client.slice(uiStart, client.indexOf("async function probeLocalDocumentServices(", uiStart)), browser);
    const probe = header => browser.requestLocalDocumentServiceCapabilities("fixture", header);
    assert.equal((await probe("local-tunnel")).apiOrigin, "site");
    assert.equal(await probe("local-docker"), null);
    actual = "local-tunnel";
    assert.equal((await probe("local-tunnel")).documentConversionAvailable, true);
    actual = "local-docker";
    assert.equal((await probe("local-docker")).apiOrigin, "local");
    actual = "unexpected";
    assert.equal(await probe("local-tunnel"), null);
    console.log("PDF health: hosted, local, stale cache, offline, OCR, browser transport checks passed");
  } finally {
    await fs.rm(root, {recursive: true, force: true});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
