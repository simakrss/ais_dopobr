"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const update = require("../local-update.js");
const names = [...update.FILES, ...update.COMPONENTS];
const keys = crypto.generateKeyPairSync("ed25519");
const bytes = new Map(names.map(name => [name, Buffer.from(name)]));
const descriptor = name => ({ path: name, size: bytes.get(name).length, sha256: update.hash(bytes.get(name)) });
const release = { protocol: 1, version: "1.7.659", commit: "a".repeat(40), files: update.FILES.map(descriptor), components: update.COMPONENTS.map(descriptor) };
const sign = value => {
  const payload = Buffer.from(JSON.stringify(value));
  return { payload: payload.toString("base64"), signature: crypto.sign(null, payload, keys.privateKey).toString("base64") };
};
const envelope = sign(release);
const temporaryParent = fs.realpathSync(os.tmpdir());
const temp = fs.mkdtempSync(path.join(temporaryParent, "ais-local-source-test-"));
const sourceDirectory = path.join(temp, "Общий комплект 'АИС' & документы");
const manifestPath = path.join(sourceDirectory, "latest.json");
const payloadDirectory = path.join(sourceDirectory, "files");
const firstFile = release.files[0];
const firstPayload = path.join(payloadDirectory, firstFile.sha256 + ".bin");
let networkCalls = 0;
const forbidNetwork = () => { networkCalls++; throw Error("Local bundle must not access the network"); };
function writeManifest(value = envelope) { fs.writeFileSync(manifestPath, JSON.stringify(value)); }
function assertNoStage() { assert.equal(fs.readdirSync(temp).some(name => name.startsWith("ais-install-")), false); }
async function main() {
  try {
    // The replacement key exists only in this isolated test fixture.
    const helper = path.join(temp, "standalone-package.fixture.js");
    fs.writeFileSync(helper, "global.fetch = () => { throw Error('Unexpected online fetch'); };\n" + fs.readFileSync(path.join(__dirname, "standalone-package.js"), "utf8")
      .replace(update.PUBLIC_KEY, keys.publicKey.export({ format: "der", type: "spki" }).toString("base64")));
    const api = require(helper);
    fs.mkdirSync(payloadDirectory, { recursive: true });
    writeManifest();
    for (const file of [...release.files, ...release.components]) fs.writeFileSync(path.join(payloadDirectory, file.sha256 + ".bin"), bytes.get(file.path));
    // Unlisted data must neither be read nor carried into a new installation.
    fs.writeFileSync(path.join(sourceDirectory, "settings.json"), "private-fixture-do-not-copy");
    fs.mkdirSync(path.join(sourceDirectory, "storage"));
    fs.writeFileSync(path.join(sourceDirectory, "storage", "users.json"), "private-fixture-do-not-copy");
    fs.writeFileSync(path.join(payloadDirectory, "unlisted.bin"), "private-fixture-do-not-copy");

    const target = path.join(temp, "Installed AIS");
    assert.deepEqual(await api.install(target, { sourceDirectory, download: forbidNetwork }), { version: release.version, files: names.length });
    for (const name of names) assert.deepEqual(fs.readFileSync(path.join(target, name)), bytes.get(name));
    assert.equal(fs.existsSync(path.join(target, "settings.json")), false);
    assert.equal(fs.existsSync(path.join(target, "storage")), false);
    assert.equal(fs.existsSync(path.join(target, "files")), false);
    assert.equal(fs.existsSync(path.join(target, "latest.json")), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(target, ".runtime", "standalone-install.json"))).version, release.version);
    assert.deepEqual(await api.install(target, { sourceDirectory: path.join(temp, "missing-source"), download: forbidNetwork }), { reused: true });
    assertNoStage();

    const cliTarget = path.join(temp, "CLI installation 'АИС' & папка");
    const cli = spawnSync(process.execPath, [helper, cliTarget, sourceDirectory], { encoding: "utf8", windowsHide: true, timeout: 30000 });
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    assert.match(cli.stdout, /1\.7\.659/);
    assert.deepEqual(fs.readFileSync(path.join(cliTarget, firstFile.path)), bytes.get(firstFile.path));

    let attempt = 0;
    const reject = async (expected, options = {}) => {
      const failedTarget = path.join(temp, "failed-" + ++attempt);
      await assert.rejects(api.install(failedTarget, { sourceDirectory, download: forbidNetwork, ...options }), expected);
      assert.equal(fs.existsSync(failedTarget), false);
      assertNoStage();
      assert.equal(networkCalls, 0);
    };
    await reject(/Не указана папка/, { sourceDirectory: "" });
    await reject(/Не указана папка/, { sourceDirectory: null });
    await reject(/Не удалось прочитать/, { sourceDirectory: path.join(temp, "missing-source") });
    fs.writeFileSync(manifestPath, Buffer.alloc(200001, "x"));
    await reject(/Превышен размер/);
    fs.writeFileSync(manifestPath, "private-fixture-do-not-print");
    await reject(error => error.message === "Некорректное описание установки.");
    writeManifest({ ...envelope, signature: Buffer.alloc(64).toString("base64") });
    await reject(/Подпись/);
    writeManifest(sign({ ...release, files: [{ ...firstFile, path: "../private.js" }, ...release.files.slice(1)] }));
    await reject(/Недопустимый/);
    writeManifest();

    fs.unlinkSync(firstPayload);
    await reject(/Не удалось прочитать.*ENOENT/);
    fs.mkdirSync(firstPayload);
    await reject(/Недопустимый файл|Не удалось прочитать/);
    fs.rmdirSync(firstPayload);
    fs.writeFileSync(firstPayload, Buffer.alloc(firstFile.size + 1));
    await reject(/Превышен размер/);
    fs.writeFileSync(firstPayload, Buffer.alloc(firstFile.size));
    await reject(/Контрольная сумма/);
    fs.writeFileSync(firstPayload, Buffer.alloc(firstFile.size - 1));
    await reject(/Контрольная сумма/);
    fs.writeFileSync(firstPayload, bytes.get(firstFile.path));

    // The limit must still hold when an SMB/sync writer grows a payload after
    // the initial size check. Keep the same open handle for this test too.
    const originalOpen = fs.promises.open;
    let grewAfterStat = false;
    fs.promises.open = async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] === firstPayload) {
        const originalStat = handle.stat.bind(handle);
        handle.stat = async () => {
          const stat = await originalStat();
          fs.appendFileSync(firstPayload, Buffer.alloc(65536));
          grewAfterStat = true;
          return stat;
        };
      }
      return handle;
    };
    try { await reject(/Превышен размер/); } finally { fs.promises.open = originalOpen; }
    assert.equal(grewAfterStat, true);
    fs.writeFileSync(firstPayload, bytes.get(firstFile.path));
    // A prior failure leaves the bundle reusable; a fresh installation succeeds.
    await api.install(path.join(temp, "after-failure"), { sourceDirectory, download: forbidNetwork });
    assert.equal(networkCalls, 0);
    assertNoStage();
    console.log("standalone local source tests: OK (signed bundle, CLI, bounded reads, invalid/missing files, no fallback, no private data, atomic cleanup, reuse)");
  } finally {
    if (path.dirname(temp) !== temporaryParent || !path.basename(temp).startsWith("ais-local-source-test-")) throw Error("Unsafe test cleanup path");
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
