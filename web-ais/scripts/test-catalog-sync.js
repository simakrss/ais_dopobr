"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { compareCatalog, syncMirror, configure, runPass, workerKeys, vkFile, createService } = require("../catalog-sync");

const course = (sku, more = {}) => ({
  sku, title: "Программа " + sku, type: "ППП", hours: 300, price: 6400.25,
  url: "https://edu-plus.ru/courses-pp/test-" + sku + "/",
  imageUrl: "https://edu-plus.ru/wp-content/uploads/test.jpg", ...more
});
const offers = [course("11"), course("12")];
const source = async () => ({ items: offers, warnings: ["Пропущен неполный лендинг"] });
const shopAccess = { key: "test-insales", password: "example-private-value" };
const vkAccess = { token: "test-key-not-for-network" };
const visible = output => {
  const serialized = JSON.stringify(output);
  for (const secret of [shopAccess.key, shopAccess.password, vkAccess.token, "PRIVATE KEY", "hidden-internal-error"]) {
    assert.equal(serialized.includes(secret), false);
  }
};

function mockMirror() {
  const products = [course("11", { price: 5000 })], writes = [];
  return {
    writes,
    async list() { return structuredClone(products); },
    async update(target, item) {
      writes.push("update " + item.sku);
      const row = products.find(p => p.sku === target.sku);
      row.price = item.price;
      return row;
    },
    async create(item) {
      assert(!products.some(p => p.sku === item.sku));
      writes.push("create " + item.sku);
      products.push({ ...item });
      return products.at(-1);
    }
  };
}

async function testMatching() {
  const first = (items, targets, mirror = "shop") => compareCatalog(mirror, items, targets)[0];
  const entry = course("11");
  assert.equal(first([entry], [entry]).action, "same");
  assert.equal(first([entry], [course("11", { price: 6400.24 })]).action, "update");
  assert.equal(first([entry], [entry, entry]).action, "skip");
  assert.equal(first([entry, entry], [entry]).action, "skip");
  for (const difference of [{ blocked: true }, { disabled: true }, { type: "КПК" }, { hours: 72 }, { hours: 0 }, { price: NaN }]) {
    assert.equal(first([entry], [{ ...entry, ...difference }]).action, "skip");
  }
  for (const difference of [{ price: 0 }, { sku: "" }, { type: "ПРО" }, { createBlockedReason: "Завершён" }]) {
    assert.equal(first([{ ...entry, ...difference }], []).action, "skip");
  }
  assert.equal(first([entry], [course("10", { title: "Программа 11 (300 ч)" })]).action, "skip");
  assert.equal(first([entry], [course("", { title: "Программа 11 (ППП, 300 ч)" })], "vk").action, "skip");
  assert.equal(first([entry], [course("11", { title: "Чужая программа" })]).action, "skip");
  assert.equal(first([entry], [course("", { url: entry.url })], "vk").action, "skip");
  assert.equal(first([{ ...entry, imageUrl: "" }], [], "vk").action, "skip");
  assert.equal(first([entry], [course("10", { title: entry.title, type: "ДОП" })]).action, "create");
  assert.equal(first([entry], [course("10", { title: entry.title, hours: 600 })]).action, "create");
  assert.equal(first([], [entry]).action, "skip");

  const mock = mockMirror(), steps = [];
  const preview = await syncMirror("shop", mock, offers, false);
  assert.deepEqual(preview.counts, { update: 1, create: 1 });
  assert.equal(preview.applied, false);
  assert.deepEqual(mock.writes, []);
  const applied = await syncMirror("shop", mock, offers, true, (...step) => steps.push(step));
  assert.deepEqual(applied.counts, { updated: 1, created: 1 });
  assert.deepEqual(steps, [[1, 2], [2, 2]]);
  assert.deepEqual((await syncMirror("shop", mock, offers, true)).counts, { same: 2 });
  assert.deepEqual(mock.writes, ["update 11", "create 12"]);
  const noCreate = mockMirror();
  assert.deepEqual((await syncMirror("shop", noCreate, offers, true, undefined, false)).counts, { updated: 1, skip: 1 });
  assert.deepEqual(noCreate.writes, ["update 11"]);
  await assert.rejects(syncMirror("shop", { list: () => [] }, offers, true), /пустой каталог/);

  const failure = mockMirror();
  failure.update = () => ({ sku: "999", price: offers[0].price });
  failure.create = () => { throw new Error("hidden-internal-error"); };
  const failed = await syncMirror("shop", failure, [...offers, course("13"), course("14")], true);
  assert.deepEqual(failed.counts, { error: 3, skip: 1 });
  visible(failed);
}

function testFile() {
  const time = Date.UTC(2026, 11, 31, 22, 30);
  const items = [course("1", { title: 'Наука & "ИИ" <тест>\u0001' }), course("2"), course("2"),
    course("3", { price: 0 }), course("4", { imageUrl: "" }), course("5", { url: "https://edu-plus.ru.invalid/" }),
    course("6", { createBlockedReason: "Вебинар завершён" })];
  const xml = vkFile(items, time);
  assert.match(xml, /date="2027-01-01 01:30"/);
  assert.equal(xml.match(/<offer /g).length, 1);
  assert.match(xml, /<vendorCode>1<\/vendorCode>/);
  assert.match(xml, /<price>6400\.25<\/price>/);
  assert.match(xml, /Наука &amp; &quot;ИИ&quot; &lt;тест&gt;/);
  assert.doesNotMatch(xml, /[\u0001]/);
  assert.throws(() => vkFile(items.slice(1), time), /Нет предложений/);
}

async function testCommands(keys) {
  const state = {};
  const request = body => configure(state, body, keys.pub);
  assert.throws(() => request({ action: "apply" }), /подключите/);
  assert.throws(() => request({ action: "save", name: "shop", key: shopAccess.key }), /полей/);
  request({ action: "save", name: "shop", ...shopAccess, auto: false, create: true });
  assert.equal(state.command, "compare");
  assert.throws(() => request({ action: "apply" }), /предыдущей/);
  delete state.command;
  const vkState = {};
  configure(vkState, { action: "save", name: "vk", ...vkAccess }, keys.pub);
  assert.equal(vkState.vk.categoryId, 0);
  for (const categoryId of ["-1", "3,2", "VK"]) {
    assert.throws(() => configure({}, { action: "save", name: "vk", ...vkAccess, categoryId }, keys.pub), /категории/);
  }
  request({ action: "save", name: "vk", ...vkAccess, auto: true, create: true, categoryId: "123" });
  assert.equal(state.vk.categoryId, 123);
  assert.equal(state.command, "vk");
  visible(state);
  const shop = mockMirror(), vk = mockMirror();
  const accessLog = [];
  const args = {
    keys, state, source, progress: async () => {},
    adapters: {
      shop: auth => { accessLog.push(["shop", auth]); return shop; },
      vk: auth => { accessLog.push(["vk", auth]); return vk; }
    }
  };
  const first = await runPass({ ...args, command: state.command });
  assert.deepEqual(accessLog, [["shop", shopAccess], ["vk", { ...vkAccess, categoryId: 123 }]]);
  assert.deepEqual(first.report.shop.counts, { update: 1, create: 1 });
  assert.deepEqual(first.report.vk.counts, { updated: 1, created: 1 });
  assert.deepEqual(shop.writes, []);
  assert.deepEqual(vk.writes, ["update 11", "create 12"]);
  assert.deepEqual(first.report.warnings, ["Пропущен неполный лендинг"]);
  visible(first.report);

  delete state.command;
  request({ action: "save", name: "shop", auto: true, create: false });
  assert.equal(state.command, "shop");
  const auto = await runPass({ ...args, command: "timer" });
  assert.deepEqual(auto.report.shop.counts, { updated: 1, skip: 1 });
  assert.deepEqual(auto.report.vk.counts, { same: 2 });
  assert.deepEqual(shop.writes, ["update 11"]);
  const other = mockMirror();
  const partial = await runPass({ ...args, command: "apply", adapters: {
    shop: () => { throw new Error("hidden-internal-error"); }, vk: () => other
  } });
  assert(partial.report.shop.error);
  assert.deepEqual(partial.report.vk.counts, { updated: 1, created: 1 });
  visible(partial.report);
  await assert.rejects(runPass({ ...args, source: async () => ({ items: [] }), command: "apply" }), /Запись отменена/);
  delete state.command;
  request({ action: "disconnect", name: "vk" });
  assert.equal(state.vk, undefined);
  const after = await runPass({ ...args, command: state.command });
  assert.equal(after.report.vk, undefined);
  const partialVk = await runPass({ ...args, command: "apply", adapters: { ...args.adapters, publicVkSample: async () => [course("11")] } });
  assert.equal(partialVk.report.vk.partial, true);
  assert.equal(partialVk.report.vk.applied, false);
  assert.deepEqual(partialVk.report.vk.counts, { same: 1 });
  assert.equal(after.report.shop.applied, false);
}

// Only the state machine talks to this in-memory row. No SQL or HTTP leaves the test.
function mockDatabase() {
  const row = { config: "{}", pub: null, pulse: 0, progress: null, report: null, offers: null };
  let locked = false;
  const pool = {
    row,
    async getConnection() { return pool; },
    release() { assert.equal(locked, false); },
    async query(sql, params = []) {
      if (/^(CREATE TABLE|INSERT IGNORE)/.test(sql)) return [[]];
      if (sql.startsWith("SELECT GET_LOCK")) { locked = true; return [[{ ok: 1 }]]; }
      if (sql.startsWith("SELECT RELEASE_LOCK")) { locked = false; return [[]]; }
      if (sql.startsWith("SELECT ")) return [[{ ...row }]];
      assert(locked);
      const update = sql.match(/^UPDATE ais_catalog_sync SET (.+) WHERE id=1$/);
      assert(update);
      const changes = params.slice();
      for (const assignment of update[1].split(",")) {
        const [column, value] = assignment.trim().split("=");
        row[column] = value === "NULL" ? null : changes.shift();
      }
      assert.equal(changes.length, 0);
      return [[]];
    }
  };
  return pool;
}

async function testService(folder) {
  const pool = mockDatabase();
  const shop = mockMirror();
  let maintenance = true, readCount = 0;
  const service = createService({
    getPool: async () => pool, folder, blocked: () => maintenance,
    source: () => { readCount++; return source(); }, adapters: { shop: () => shop, vk: assert.fail }
  });
  await service.tick();
  assert.equal(readCount, 0);
  await assert.rejects(service.request({ action: "compare" }), /Нет связи/);
  await assert.rejects(service.exportFile(), /сверку/);
  maintenance = false;
  await service.tick();
  const initial = await service.snapshot();
  assert.equal(initial.online, true);
  assert.equal(initial.shop.connected, false);
  assert.equal(initial.progress, null);
  await service.tick();
  assert.equal(readCount, 1);
  assert.equal(initial.links.shop, "https://myshop-chc805.myinsales.ru/admin2/imports?category_id=35565108");
  assert.equal(initial.links.vk, "https://vk.com/market-174955675");
  await assert.rejects(service.request({ action:"links", links:{ shop:"https://bad.myinsales.ru.example.com/" } }), /HTTPS/);
  const links = { shop:"https://shop.myinsales.ru/admin2/imports", vk:"https://vk.ru/market-174955675" };
  assert.equal((await service.request({ action:"links", links })).queued, false);
  assert.deepEqual((await service.snapshot()).links, links);
  const file = await service.exportInsales();
  assert.equal(readCount, 2);
  assert.equal(file.count, 2);
  assert.match(file.csv, /"6400.25",""/);
  assert.deepEqual(shop.writes, []);
  assert.equal((await service.request({ action: "save", name: "shop", ...shopAccess, auto: false, create: true })).queued, true);
  await service.tick();
  assert.deepEqual(shop.writes, []);
  visible(pool.row);
  assert.match((await service.exportFile()).xml, /<offer id="11"/);
  await service.request({ action: "apply" });
  await service.tick();
  const after = await service.snapshot();
  assert.equal(after.queued, false);
  assert.equal(after.shop.connected, true);
  assert.deepEqual(after.report.shop.counts, { updated: 1, created: 1 });
  visible(after);
  await service.request({ action: "disconnect", name: "shop" });
  await service.tick();
  assert.equal((await service.snapshot()).shop.connected, false);
  await assert.rejects(service.request({ action: "apply" }), /подключите/);
  assert.deepEqual(shop.writes, ["update 11", "create 12"]);
}

(async () => {
  await testMatching();
  const common = { title: "Основы проектного управления", hours: 72, url: "https://edu-plus.ru/courses-pk/pk-opu/" };
  const cert = course("4530", { ...common, price: 3000, type: "ДОП" });
  const training = course("4528", { ...common, price: 5000, type: "КПК" });
  const target = { ...cert, type: "КПК", productId: "123", rootType: "КПК" };
  const exportRows = (targets, items = [cert, training]) => createService({
    source: async () => ({ items }),
    adapters: { shop: () => ({ list: async () => targets }) }
  }).exportInsales();
  const initial = await exportRows([target]);
  const full = await exportRows([target], [training, ...offers, cert]);
  assert.equal(full.count, 4);
  assert.equal(full.csv.split("\n")[0].split(",").length, 15);
  for (const sku of ["4530","4528","11","12"]) assert.equal(full.csv.split('","' + sku + '","').length, 2);
  assert(full.csv.indexOf('"4530"') < full.csv.indexOf('"4528"'));
  const reverse = await exportRows([{ ...target, ...training }]);
  assert(reverse.csv.indexOf('"4528"') < reverse.csv.indexOf('"4530"'));
  const second = { ...cert, sku: "999", price: 0 };
  await assert.rejects(exportRows([{ ...target, type: "ДОП", rootType: "ДОП" }], [cert, second]), /совпали свойства/);
  const modes = await exportRows([{ ...target, type: "ДОП", rootType: "ДОП" }], [cert, { ...second, inPerson: true }]);
  assert.match(modes.csv, /72 ч \/ очно/);
  assert.equal(initial.count, 2);
  assert.deepEqual(initial.corrections, ["4530"]);
  assert.equal(initial.csv.match(/"Повышение квалификации","Основы проектного управления","45/g).length, 2);
  assert.match(initial.csv, /"72 ч","Прочие курсы \(сертификат\)","3000"/);
  assert.match(initial.csv, /"72 ч","Повышение квалификации","5000"/);
  const repeat = await exportRows([{ ...target, type: "ДОП" }, { ...target, ...training }]);
  assert.equal(repeat.csv, initial.csv);
  assert.deepEqual(repeat.corrections, []);
  await assert.rejects(exportRows([target, target]), /Нет предложений/);
  testFile();
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "ais-catalog-test-"));
  try {
    const keys = await workerKeys(folder);
    assert.equal((await workerKeys(folder)).pub, keys.pub);
    await testCommands(keys);
    await testService(folder);
  } finally {
    await fs.rm(path.join(folder, "catalog-private.pem"), { force: true });
    await fs.rmdir(folder);
  }
  console.log("OK: catalog comparison, commands, isolated mirrors, worker, VK file");
})().catch(error => { console.error(error); process.exitCode = 1; });
