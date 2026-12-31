"use strict";

const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const path = require("node:path");
const { promisify } = require("node:util");
const { createInsales, insalesCsv } = require("./catalog-insales");
const { createVk, publicVkSample } = require("./catalog-vk");

const mirrors = ["shop", "vk"];
const hour = 3600000;
const interval = 6 * hour;
const fail = message => { throw Object.assign(new Error(message), { publicMessage: message }); };
const titleKey = title => String(title || "").toLowerCase().replace(/ё/g, "е")
  .replace(/\s*\(\s*(?:(?:ппп|кпк|доп|про)\s*,\s*)?\d+\s*ч(?:ас(?:а|ов)?)?\.?\s*\)\s*$/u, "").replace(/[^\p{L}\d]/gu, "");
const publicError = error => String(error?.publicMessage || "Площадка не подтвердила операцию. Проверьте подключение и повторите сверку.").slice(0, 360);
function titleMatches(a, b) {
  const x = titleKey(a), y = titleKey(b);
  return x === y || (Math.min(x.length, y.length) >= 20 && (x.startsWith(y) || y.startsWith(x)));
}
function grouped(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = String(row.sku ?? "").trim();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

// SKU is the add-to-cart ID, not the landing ID. Several offers on one
// landing can even have identical durations but different qualifications.
function compareCatalog(name, items, targets) {
  const source = grouped(items);
  const existing = grouped(targets);
  const rows = [];
  for (const [sku, offers] of source) {
    const item = offers[0];
    const matches = existing.get(sku) || [];
    const target = matches.length === 1 ? matches[0] : null;
    const row = { sku, title: item.title, hours: item.hours, type: item.type, price: item.price,
      previous: target?.price ?? null, action: "skip", message: "" };
    rows.push(row);
    if (!/^[1-9]\d*$/.test(sku) || offers.length !== 1 || matches.length > 1) {
      row.message = "Неоднозначный артикул";
    } else if (!Number.isFinite(item.price) || item.price <= 0 || !item.title || !item.type || !item.hours) {
      row.message = item.price === 0 ? "Бесплатная программа" : "Неполные данные программы";
    } else if (!target && item.createBlockedReason) {
      row.message = item.createBlockedReason;
    } else if (name === "shop" && item.type === "ПРО") {
      row.message = "Для вебинаров в магазине не задана категория";
    } else if (target) {
      if (target.blocked || target.disabled || !Number.isFinite(target.price)
        || (target.hours && Number(target.hours) !== Number(item.hours))
        || (target.type && target.type !== item.type)
        || !titleMatches(item.title, target.title) || (name === "shop" && (!target.type || !target.hours))) {
        row.message = "Проверьте название, доступность, вид программы и часы";
      } else {
        row.action = Math.round(target.price * 100) === Math.round(item.price * 100) ? "same" : "update";
      }
    } else if (targets.some(t => (!t.sku || !source.has(String(t.sku)) || (t.hours && t.type && titleMatches(item.title, t.title)))
      && (titleMatches(item.title, t.title) || (item.url && item.url === t.url))
      && (!t.hours || t.hours === item.hours) && (!t.type || t.type === item.type))) {
      row.message = "Есть похожий товар с другим или пустым артикулом";
    } else if (name === "vk" && !item.imageUrl) {
      row.message = "Для нового товара ВК нужна обложка";
    } else {
      row.action = "create";
    }
  }
  for (const t of targets) {
    if (!source.has(String(t.sku))) rows.push({ sku: t.sku, title: t.title, hours: t.hours, type: t.type,
      price: null, previous: t.price, action: "skip", message: "Нет однозначного предложения на edu-plus.ru" });
  }
  return rows;
}

async function syncMirror(name, adapter, items, apply, progress = async () => {}, allowCreate = true) {
  const targets = await adapter.list();
  if (!Array.isArray(targets) || !targets.length) fail("Площадка вернула пустой каталог. Автоматическое создание остановлено.");
  const rows = compareCatalog(name, items, targets);
  if (!allowCreate) {
    for (const row of rows.filter(r => r.action === "create")) {
      row.action = "skip";
      row.message = "Создание новых товаров выключено";
    }
  }
  const changes = ["update", "create"].flatMap(action => rows.filter(row => row.action === action));
  if (apply && changes.length) {
    const source = grouped(items), existing = grouped(targets);
    let errors = 0;
    for (const [index, row] of changes.entries()) {
      if (errors >= 3) {
        row.action = "skip";
        row.message = "Синхронизация остановлена после трёх ошибок подряд";
        continue;
      }
      await progress(index + 1, changes.length);
      const item = source.get(row.sku)[0];
      try {
        const updated = row.action === "update"
          ? await adapter.update(existing.get(row.sku)[0], item)
          : await adapter.create(item);
        if (!updated || String(updated.sku) !== row.sku || updated.price !== row.price) fail("Изменения не подтверждены площадкой");
        row.action = row.action === "update" ? "updated" : "created";
        errors = 0;
      } catch (error) {
        errors++;
        row.action = "error";
        row.message = publicError(error);
      }
    }
  }
  const counts = {};
  for (const row of rows) counts[row.action] = (counts[row.action] || 0) + 1;
  return { total: targets.length, applied: apply, counts, rows };
}

function vkFile(items, date) {
  const xml = str => String(str ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const categories = { "ППП": "Профессиональная переподготовка", "КПК": "Повышение квалификации",
    "ДОП": "Дополнительные программы", "ПРО": "Вебинары" };
  const names = Object.keys(categories);
  const offers = [];
  for (const [sku, group] of grouped(items)) {
    const item = group[0];
    if (group.length !== 1 || !/^[1-9]\d*$/.test(sku) || !names.includes(item.type) || !(item.price > 0) || item.createBlockedReason
      || !item.hours || !/^https:\/\/edu-plus\.ru\//i.test(item.imageUrl) || !/^https:\/\/edu-plus\.ru\//i.test(item.url)) continue;
    const suffix = " (" + item.type + ", " + item.hours + " ч)";
    const name = item.title.slice(0, 100 - suffix.length).trimEnd() + suffix;
    offers.push('<offer id="' + sku + '" available="true"><url>' + xml(item.url) + '</url><price>' + item.price
      + '</price><currencyId>RUB</currencyId><categoryId>' + (names.indexOf(item.type) + 1) + '</categoryId><picture>'
      + xml(item.imageUrl) + '</picture><name>' + xml(name) + '</name><vendorCode>' + sku + '</vendorCode><description>'
      + xml(categories[item.type] + ". " + item.title + ". Объём программы — " + item.hours + " ч.") + '</description></offer>');
  }
  if (!offers.length) fail("Нет предложений с обложками для выгрузки в ВК.");
  return '<?xml version="1.0" encoding="utf-8"?>\n<yml_catalog date="' + new Date(date + 3 * hour).toISOString().slice(0, 16).replace("T", " ")
    + '"><shop><name>Цифровизация Плюс</name><company>ООО «Цифровизация Плюс»</company><url>https://edu-plus.ru/</url>'
    + '<currencies><currency id="RUB" rate="1"/></currencies><categories>'
    + names.map((type, i) => '<category id="' + (i + 1) + '">' + categories[type] + '</category>').join("")
    + '</categories><offers>\n' + offers.join("\n") + '\n</offers></shop></yml_catalog>';
}

// The cloud and desktop clients only enqueue requests. SERVER owns the
// decryption key, runs the timer and writes to the two external catalogs.
async function workerKeys(folder) {
  const file = path.join(folder, "catalog-private.pem");
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    await fs.access(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const pair = await promisify(crypto.generateKeyPair)("rsa", { modulusLength: 3072 });
    const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" });
    try { await fs.writeFile(file, pem, { flag: "wx", mode: 0o600 }); }
    catch (e) { if (e.code !== "EEXIST") throw e; }
  }
  const key = crypto.createPrivateKey(await fs.readFile(file));
  return { key, pub: crypto.createPublicKey(key).export({ type: "spki", format: "pem" }) };
}
function protect(pub, name, value) {
  const secret = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", secret, iv);
  cipher.setAAD(Buffer.from(name));
  const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return {
    key: crypto.publicEncrypt({ key: pub, oaepHash: "sha256" }, secret).toString("base64"),
    data: Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64")
  };
}
function unprotect(key, name, value) {
  try {
    const secret = crypto.privateDecrypt({ key, oaepHash: "sha256" }, Buffer.from(value.key, "base64"));
    const data = Buffer.from(value.data, "base64");
    const cipher = crypto.createDecipheriv("aes-256-gcm", secret, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(name));
    cipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8"));
  } catch { fail("Не удалось открыть ключ подключения. Подключите площадку заново."); }
}

const defaultLinks = {
  shop: "https://myshop-chc805.myinsales.ru/admin2/imports?category_id=35565108",
  vk: "https://vk.com/market-174955675"
};

function catalogLinks(values = {}) {
  const links = {};
  for (const name of mirrors) {
    const value = String(values[name] || "").trim() || defaultLinks[name];
    let url;
    try { url = new URL(value); } catch { fail("Проверьте адрес каталога."); }
    const valid = name === "shop" ? /^[a-z0-9-]+\.myinsales\.ru$/.test(url.hostname)
      : ["vk.ru","vk.com","www.vk.com","www.vk.ru"].includes(url.hostname);
    if (!valid || url.protocol !== "https:" || url.port || url.username || url.password || value.length > 1024) {
      fail("Укажите HTTPS-ссылку на кабинет myinsales.ru или каталог ВК.");
    }
    links[name] = url.href;
  }
  return links;
}

function configure(state, body, pub) {
  const { action, name } = body;
  if (action === "links") {
    state.links = catalogLinks(body.links || {});
    return;
  }
  if (state.command) fail("Дождитесь выполнения предыдущей операции.");
  if (action === "compare") {
    state.command = "compare";
  } else if (action === "apply") {
    if (!mirrors.some(n => state[n]?.credentials)) fail("Сначала подключите площадку.");
    state.command = "apply";
  } else if (mirrors.includes(name)) {
    if (action === "disconnect") {
      delete state[name];
      state.command = "compare";
    } else if (action === "save") {
      const field = key => typeof body[key] === "string" ? body[key].trim() : "";
      const value = name === "shop" ? { key: field("key"), password: field("password") } : { token: field("token") };
      let credentials = state[name]?.credentials;
      if (Object.values(value).some(Boolean)) {
        if (Object.values(value).some(v => !v || v.length > 4096 || /[\r\n]/.test(v))) fail("Проверьте заполнение полей доступа.");
        credentials = protect(pub, name, value);
      }
      if (!credentials) fail(name === "shop" ? "Введите идентификатор и пароль ключа InSales." : "Введите ключ пользователя ВК.");
      const options = { credentials, auto: body.auto === true, create: body.create === true };
      if (name === "vk") {
        const category = String(body.categoryId ?? "").trim();
        if (category && !/^[1-9]\d{0,8}$/.test(category)) fail("Укажите числовой код категории ВК или оставьте поле пустым.");
        options.categoryId = Number(category);
      }
      state[name] = options;
      state.command = options.auto ? name : "compare";
    } else fail("Неизвестная операция.");
  } else fail("Выберите площадку.");
  state.queued = Date.now();
}

async function runPass({ source, adapters, state, keys, progress, command }) {
  const { items, warnings } = await source();
  if (!items?.length) fail("На edu-plus.ru нет доступных предложений. Запись отменена.");
  const report = { time: Date.now(), offers: items.length, warnings, command };
  for (const name of mirrors) {
    const options = state[name];
    const connected = Boolean(options?.credentials);
    if (!connected && name === "vk") {
      if (adapters.publicVkSample) {
        try {
          const targets = await adapters.publicVkSample();
          if (targets.length) {
            const ids = new Set(targets.map(row => row.sku));
            const sample = items.filter(item => ids.has(item.sku));
            report.vk = await syncMirror(name, { list: async () => targets }, sample, false);
            report.vk.partial = true;
          }
        } catch { /* Optional public preview may be unavailable. Never infer missing VK products. */ }
      }
      continue;
    }
    const apply = connected && (command === "apply" || command === name || (command === "timer" && options.auto));
    await progress(name);
    try {
      const access = connected ? unprotect(keys.key, name, options.credentials) : {};
      if (name === "vk") access.categoryId = options.categoryId || undefined;
      report[name] = await syncMirror(name, adapters[name](access), items, apply,
        (step, total) => progress(name, step, total), options?.create !== false);
    } catch (error) {
      report[name] = { error: publicError(error) };
    }
  }
  return { report, items };
}

function createService({ getPool, source, folder, blocked, adapters = { shop: createInsales, vk: createVk, publicVkSample } }) {
  let active = false, initialized, keys, timer;
  async function database() {
    const pool = await getPool();
    if (!pool) fail("Для синхронизации нужна общая база АИС.");
    if (initialized !== pool) {
      await pool.query("CREATE TABLE IF NOT EXISTS ais_catalog_sync (" +
        "id TINYINT PRIMARY KEY, config TEXT NOT NULL, pub TEXT, pulse BIGINT DEFAULT 0, " +
        "progress TEXT, report MEDIUMTEXT, offers MEDIUMTEXT) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");
      await pool.query("INSERT IGNORE INTO ais_catalog_sync(id, config) VALUES(1, '{}')");
      initialized = pool;
    }
    return pool;
  }
  async function exclusive(job) {
    const conn = await (await database()).getConnection();
    let acquired;
    try {
      const [[lock]] = await conn.query("SELECT GET_LOCK('ais_edu_plus_catalog',0) AS ok");
      acquired = lock.ok === 1;
      if (!acquired) fail("Идёт синхронизация. Дождитесь её завершения.");
      const [[row]] = await conn.query("SELECT config,pub,pulse FROM ais_catalog_sync WHERE id=1");
      return await job(conn, JSON.parse(row.config), row);
    } finally {
      if (acquired) await conn.query("SELECT RELEASE_LOCK('ais_edu_plus_catalog')").catch(() => conn.destroy());
      conn.release();
    }
  }
  async function snapshot() {
    const [[row]] = await (await database()).query("SELECT config,pulse,progress,report FROM ais_catalog_sync WHERE id=1");
    const config = JSON.parse(row.config);
    const status = { ok: true, links: catalogLinks(config.links), online: Date.now() - Number(row.pulse) < 120000, queued: Boolean(config.command),
      progress: row.progress ? JSON.parse(row.progress) : null, report: row.report ? JSON.parse(row.report) : null,
      next: mirrors.some(name => config[name]?.auto) ? config.next || 0 : 0 };
    for (const name of mirrors) {
      status[name] = { connected: Boolean(config[name]?.credentials), auto: Boolean(config[name]?.auto),
        create: config[name]?.create !== false, categoryId: config[name]?.categoryId || 0 };
    }
    return status;
  }
  async function request(body) {
    await exclusive(async (conn, state, row) => {
      if (body.action !== "links" && (!row.pub || Date.now() - Number(row.pulse) > 120000)) fail("Нет связи с SERVER. Проверьте запуск локальной АИС на нём.");
      configure(state, body, row.pub);
      await conn.query("UPDATE ais_catalog_sync SET config=? WHERE id=1", [JSON.stringify(state)]);
    });
    return snapshot();
  }
  // A certificate and a qualification can share a landing, duration and warehouse card.
  // Only repair the CSV grouping when both source identities are unambiguous and
  // all matching InSales variants belong to one card. Never reassign a foreign SKU.
  function sharedCardVariants(courses, targets) {
    const bySku = grouped(courses), existing = grouped(targets);
    const variants = new Map(), corrections = [];
    for (const cert of courses.filter(item => item.type === "ДОП" && item.price > 0 && item.url)) {
      const pair = courses.filter(i => i.url === cert.url && i.title === cert.title && i.hours === cert.hours);
      const course = pair.find(i => i.type === "КПК" && i.price > 0);
      if (pair.length !== 2 || !course || pair.some(i => !/^[1-9]\d*$/.test(i.sku) || bySku.get(i.sku)?.length !== 1)) continue;
      const matches = targets.filter(t => t.title === cert.title && t.hours === cert.hours);
      if (!matches.length || new Set(matches.map(t => t.productId)).size !== 1 ||
          matches.some(t => !t.productId || t.blocked || t.disabled || existing.get(t.sku)?.length !== 1 ||
            (t.rootType || t.type) !== "КПК" || !pair.some(i => i.sku === t.sku))) continue;
      if (pair.some(i => (existing.get(i.sku) || []).some(t => !matches.includes(t)))) continue;
      // Keep the existing SKU first. It anchors the category, name and options
      // before InSales encounters a previously unknown sibling variant.
      for (const item of pair) {
        const current = matches.find(t => t.sku === item.sku);
        const variant = { ...item, rootType: "КПК", existing: Boolean(current), sharedTitle: item.title + " (" + item.hours + " ч)" };
        variants.set(item.sku, variant);
        if (current && current.type !== item.type) corrections.push(item.sku);
      }
    }
    return { variants, corrections };
  }

  async function exportInsales() {
    // Always read the current WordPress offers. No API credentials or write operations.
    const { items } = await source();
    const targets = await adapters.shop({}).list();
    const plan = compareCatalog("shop", items, targets);
    const accepted = new Set(plan.filter(row => row.action !== "skip").map(row => row.sku));
    const courses = items.filter(item => ["КПК","ППП","ДОП"].includes(item.type));
    const { variants, corrections } = sharedCardVariants(courses, targets);
    const selected = courses.filter(item => variants.has(item.sku) || accepted.has(item.sku) ||
      (item.price === 0 && !targets.some(row => row.sku === item.sku || !row.sku && titleMatches(row.title, item.title) && row.type === item.type)));
    // Resolve each SKU once, including repairs in place of its original row.
    const existing = grouped(targets), sourceSkus = grouped(courses), merged = new Map();
    for (const item of selected) {
      if (sourceSkus.get(item.sku)?.length !== 1) continue;
      const target = existing.get(item.sku)?.[0];
      const row = variants.get(item.sku) || { ...item, existing: Boolean(target), rootType: target?.rootType || item.type };
      merged.set(item.sku, row);
    }
    const rows = [...merged.values()];
    return { ok: true, csv: insalesCsv(rows), corrections, count: rows.length,
      skipped: courses.filter(item => !merged.has(item.sku)).map(item => item.sku) };
  }
  async function exportFile() {
    const [[row]] = await (await database()).query("SELECT report,offers FROM ais_catalog_sync WHERE id=1");
    const report = JSON.parse(row.report || "{}");
    if (!report.time || report.error || !row.offers) fail("Сначала выполните сверку с edu-plus.ru.");
    return { ok: true, xml: vkFile(JSON.parse(row.offers), report.time) };
  }
  async function tick() {
    if (active || blocked()) return;
    active = true;
    try {
      keys ||= await workerKeys(folder);
      await exclusive(async (conn, state, previous) => {
        const now = Date.now();
        const command = state.command || (now >= (state.next || 0) ? "timer" : "");
        if (!command) {
          if (previous.pub !== keys.pub || now - Number(previous.pulse) > 45000) {
            await conn.query("UPDATE ais_catalog_sync SET pulse=?,pub=?,progress=NULL WHERE id=1", [now, keys.pub]);
          }
          return;
        }
        const progress = async (name, step = 0, total = 0) => {
          if (blocked()) fail("Синхронизация прервана на время обслуживания АИС.");
          await conn.query("UPDATE ais_catalog_sync SET pulse=?,pub=?,progress=? WHERE id=1",
            [Date.now(), keys.pub, JSON.stringify({ name, step, total })]);
        };
        let report, items;
        try {
          await progress("edu");
          ({ report, items } = await runPass({ source, adapters, state, keys, progress, command }));
        } catch (error) {
          report = { time: Date.now(), error: error.publicMessage || "Не удалось получить каталог edu-plus.ru. Проверьте подключение к базе сайта." };
        }
        delete state.command;
        delete state.queued;
        if (!state.next || command === "timer") state.next = Date.now() + (report.error ? 15 * 60000 : interval);
        if (command === "compare" && !mirrors.some(n => state[n]?.auto)) state.next = Date.now() + interval;
        await conn.query("UPDATE ais_catalog_sync SET pulse=?,config=?,report=?,offers=?,progress=NULL WHERE id=1",
          [Date.now(), JSON.stringify(state), JSON.stringify(report), items ? JSON.stringify(items) : null]);
      });
    } finally { active = false; }
  }
  function start() {
    if (timer) return;
    const poll = () => tick().catch(() => { /* An offline database is retried at the next tick. */ });
    timer = setInterval(poll, 15000);
    timer.unref();
    poll();
  }
  return { snapshot, request, exportFile, exportInsales, tick, start, busy: () => active };
}
module.exports = { createService, compareCatalog, syncMirror, configure, runPass, workerKeys, vkFile };
