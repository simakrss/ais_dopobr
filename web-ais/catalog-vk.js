"use strict";

// Only the zifra_plus storefront. Never follow a renamed alias to a different owner.
const { setTimeout: delay } = require("node:timers/promises");
const GROUP = 174955675;
const OWNER = -GROUP;
const INCOMPLETE = "ВК вернул неполный или противоречивый каталог. Повторите сверку.";
const VERIFY = "ВК не подтвердил запись товара. Повторите сверку перед следующей попыткой.";
const fail = publicMessage => { throw Object.assign(new Error(publicMessage), { publicMessage }); };
const validId = value => ["number", "string"].includes(typeof value) && /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
const plain = value => String(value ?? "").replace(/\s+/g, " ").trim();

function eduUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === "https://edu-plus.ru" && !url.username && !url.password && url.pathname !== "/" && !url.search && !url.hash) return url.href;
  } catch {}
  return "";
}

function targetFrom(row) {
  const price = row?.price;
  if (Number(row?.owner_id) !== OWNER || !validId(row?.id) || !plain(row.title)
    || Number(price?.currency?.id) !== 643 || !/^\d+$/.test(String(price?.amount))
    || !Number.isSafeInteger(Number(price.amount))) fail(INCOMPLETE);
  const title = plain(row.title);
  const description = String(row.description || "");
  const suffix = title.match(/\((ППП|КПК|ДОП|ПРО),\s*(\d{1,5})\s*ч\)$/u);
  const hours = title.match(/(?:^|[\s(,])(\d{1,5})\s*ч(?:ас(?:а|ов)?)?\.?(?!\p{L})/iu);
  const type = title.match(/(?:^|[^\p{L}])(ППП|КПК|ДОП|ПРО)(?!\p{L})/u);
  const links = [...new Set((description.match(/https:\/\/edu-plus\.ru\/[a-z0-9_/-]+/gi) || []).map(eduUrl).filter(Boolean))];
  return {
    id: String(row.id), sku: plain(row.sku), title, price: Number(price.amount) / 100,
    type: suffix?.[1] || type?.[1] || "", hours: Number(suffix?.[2] || hours?.[1] || 0),
    categoryId: Number(row.category?.id || row.category_v2?.id) || 0,
    disabled: Number(row.availability || 0) !== 0,
    blocked: Number(row.availability) === 1 || Number(price.price_type || 0) !== 0,
    url: eduUrl(row.url) || (links.length === 1 ? links[0] : "")
  };
}

function checkSource(item) {
  if (!validId(item?.sku) || typeof item.price !== "number" || !(item.price > 0 && item.price <= 999999999999)
    || Number(item.price.toFixed(2)) !== item.price) fail("Для ВК нужен артикул и положительная цена в рублях с точностью до копейки.");
}

function newProduct(item, categoryId, catalog) {
  const title = plain(item.title), url = eduUrl(item.url);
  if (!title || !url || url.length > 320 || !["ППП", "КПК", "ДОП", "ПРО"].includes(item.type) || !validId(item.hours)) {
    fail("Для нового товара ВК нужны название, тип, количество часов и ссылка на программу edu-plus.ru.");
  }
  const categories = rows => [...new Set(rows.map(row => row.categoryId).filter(validId))];
  const byType = categories(catalog.filter(row => row.type === item.type));
  const options = byType.length ? byType : categories(catalog);
  const category = categoryId || (options.length === 1 ? options[0] : 0);
  if (!validId(category)) fail("Укажите категорию ВК для новых товаров. Однозначно определить её по витрине не удалось.");
  const suffix = " (" + item.type + ", " + item.hours + " ч)";
  const name = Array.from(title).slice(0, 100 - suffix.length).join("").trimEnd() + suffix;
  const details = plain(item.description) || title;
  // VK ignores the button URL in advanced stores, keep the landing page in the text as well.
  const description = [title + suffix, details === title ? "" : details.slice(0, 3000), url].filter(Boolean).join("\n\n");
  return { owner_id: OWNER, sku: item.sku, name, category_id: category, description, url, price: item.price };
}

function createVk({ token, categoryId, fetchImpl = fetch } = {}) {
  const key = String(token || "").trim();
  const attempted = new Set();
  let catalog = null;
  let nextCall = 0;

  // HTTP exceptions, upload URLs and VK error bodies may contain credentials.
  async function request(url, options, maxBytes, message) {
    try {
      const response = await fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(20000) });
      if (!response.ok || response.redirected || Number(response.headers.get("content-length")) > maxBytes) {
        await response.body?.cancel();
        fail(message);
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > maxBytes) fail(message);
        chunks.push(chunk);
      }
      return { data: Buffer.concat(chunks), mime: response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() };
    } catch { fail(message); }
  }

  async function api(method, fields) {
    if (!key || /\s/.test(key)) fail("Укажите ключ пользователя ВК с правом market для группы «Цифровизация+».");
    const start = Math.max(nextCall, Date.now());
    nextCall = start + 360;
    if (start > Date.now()) await delay(start - Date.now());
    const writing = method === "market.add" || method === "market.edit";
    const message = writing ? VERIFY : "Не удалось получить ответ от API ВК. Проверьте подключение и ключ пользователя.";
    const { data } = await request("https://api.vk.ru/method/" + method, {
      method: "POST", headers: { Authorization: "Bearer " + key }, body: new URLSearchParams({ v: "5.199", ...fields })
    }, 16 * 1024 * 1024, message);
    let json;
    try { json = JSON.parse(data); } catch { fail(message); }
    if (json?.error) {
      const code = Number(json.error.error_code);
      if ([5, 7, 15, 27, 28].includes(code)) fail("ВК отклонил доступ. Нужен ключ пользователя с правом market и доступом к товарам «Цифровизация+».");
      if (code === 6 || code === 29) fail("ВК ограничил частоту вызовов. Повторите сверку позднее.");
      fail("ВК отклонил запрос " + method + (validId(code) ? " (код " + code + ")" : "") + ".");
    }
    if (json?.response == null) fail(message);
    return json.response;
  }

  async function list() {
    catalog = null;
    const group = await api("utils.resolveScreenName", { screen_name: "zifra_plus" });
    if (group.type !== "group" || Number(group.object_id) !== GROUP) fail("ВК не подтвердил адрес сообщества «Цифровизация+». Синхронизация остановлена.");
    const items = new Map(), primary = new Set();
    let total;
    do {
      const page = await api("market.get", {
        owner_id: OWNER, count: 200, offset: primary.size, extended: 1, need_variants: 1, with_disabled: 1
      });
      if (total === undefined) total = page.count;
      if (!Number.isSafeInteger(total) || total < 0 || total !== page.count || !Array.isArray(page.items)
        || (page.variants != null && !Array.isArray(page.variants))
        || (!page.items.length && primary.size < total) || primary.size + page.items.length > total) fail(INCOMPLETE);
      for (const [rows, main] of [[page.items, true], [page.variants || [], false]]) {
        for (const raw of rows) {
          const item = targetFrom(raw);
          const previous = items.get(item.id);
          if ((main && primary.has(item.id)) || (previous && (previous.sku !== item.sku || previous.price !== item.price))) fail(INCOMPLETE);
          if (main) primary.add(item.id);
          items.set(item.id, item);
        }
      }
    } while (primary.size < total);
    catalog = items;
    attempted.clear();
    return [...items.values()].map(item => ({ ...item }));
  }

  async function uploadPhoto(imageUrl) {
    const image = eduUrl(imageUrl);
    const invalid = "Для создания товара ВК нужна доступная обложка JPEG, PNG или WebP с сайта edu-plus.ru.";
    if (!/^https:\/\/edu-plus\.ru\/wp-content\/uploads\/[^?#]+\.(?:jpe?g|png|webp)$/i.test(image) || /%(?:2f|5c|00)/i.test(image)) fail(invalid);
    const { data, mime } = await request(image, {}, 12 * 1024 * 1024, invalid);
    const png = mime === "image/png" && data.length >= 24 && data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
    const jpg = mime === "image/jpeg" && data.length >= 16 && data.subarray(0, 3).toString("hex") === "ffd8ff";
    const webp = mime === "image/webp" && data.length >= 24 && data.toString("ascii", 0, 4) === "RIFF"
      && data.toString("ascii", 8, 15) === "WEBPVP8";
    if (!png && !jpg && !webp) fail(invalid);
    const failure = "ВК не подтвердил загрузку обложки товара.";
    const server = await api("market.getProductPhotoUploadServer", { group_id: GROUP });
    let upload;
    try { upload = new URL(server.upload_url); } catch { fail(failure); }
    if (upload.protocol !== "https:" || upload.username || upload.password || upload.port
      || !/(^|\.)(vk\.ru|vk\.com|userapi\.com|vkuserphoto\.ru)$/i.test(upload.hostname)) fail(failure);
    const form = new FormData();
    form.set("file", new Blob([data], { type: mime }), png ? "cover.png" : webp ? "cover.webp" : "cover.jpg");
    const result = await request(upload.href, { method: "POST", body: form }, 128 * 1024, failure);
    let receipt;
    try { receipt = JSON.parse(result.data); } catch { fail(failure); }
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) || receipt.error || !receipt.sha || !receipt.secret) fail(failure);
    if (receipt.group_id && Number(receipt.group_id) !== GROUP) fail(failure);
    const saved = await api("market.saveProductPhoto", { upload_response: result.data.toString("utf8") });
    if (!validId(saved.photo_id)) fail(failure);
    return saved.photo_id;
  }

  async function readProduct(id, sku) {
    const response = await api("market.getById", { item_ids: OWNER + "_" + id, extended: 1 });
    if (!Array.isArray(response.items) || response.items.length !== 1) fail(VERIFY);
    const saved = targetFrom(response.items[0]);
    if (saved.id !== String(id) || saved.sku !== sku || saved.blocked || saved.disabled) fail(VERIFY);
    return saved;
  }

  async function verify(id, sku, price) {
    const saved = await readProduct(id, sku);
    if (saved.price !== price) fail(VERIFY);
    catalog.set(saved.id, saved);
    return { ...saved };
  }

  async function create(item) {
    checkSource(item);
    if (!catalog) fail(INCOMPLETE);
    const rows = [...catalog.values()];
    if (rows.some(row => row.sku === String(item.sku))) fail("Товар с этим артикулом уже есть в ВК. Повторите сверку.");
    // VK does not support a request id for market.add. Never retry an uncertain create within a pass.
    if (attempted.has(String(item.sku))) fail(VERIFY);
    const fields = newProduct(item, categoryId, rows);
    const photoId = await uploadPhoto(item.imageUrl);
    if (attempted.has(String(item.sku))) fail(VERIFY);
    attempted.add(String(item.sku));
    const result = await api("market.add", { ...fields, main_photo_id: photoId });
    if (!validId(result.market_item_id)) fail(VERIFY);
    return verify(result.market_item_id, String(item.sku), item.price);
  }

  async function update(target, item) {
    checkSource(item);
    const known = catalog?.get(String(target?.id));
    if (!known || known.blocked || known.disabled || known.sku !== target.sku || known.sku !== String(item.sku)
      || [...catalog.values()].filter(row => row.sku === known.sku).length !== 1) fail(INCOMPLETE);
    if (known.price === item.price) return { ...known };
    const current = await readProduct(known.id, known.sku);
    if (current.price === item.price) {
      catalog.set(known.id, current);
      return { ...current };
    }
    if (current.price !== known.price || current.price !== target.price) fail("Цена товара в ВК уже изменилась. Повторите сверку.");
    if (await api("market.edit", { owner_id: OWNER, item_id: known.id, price: item.price }) !== 1) fail(VERIFY);
    return verify(known.id, known.sku, item.price);
  }

  return { list, create, update };
}

// Read-only sample of the public storefront. VK renders just the first
// page for visitors. Never use this incomplete result for add/edit calls.
async function publicVkSample(fetchImpl = fetch) {
  const response = await fetchImpl("https://vk.ru/market-174955675", {
    signal: AbortSignal.timeout(12000), redirect: "error", cache: "no-store"
  });
  if (!response.ok) return [];
  let size = 0;
  const bytes = [];
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 4000000) return [];
    bytes.push(chunk);
  }
  const page = Buffer.concat(bytes).toString("utf8");
  const pattern = /"owner_id":-174955675,"price":\{"amount":"(\d+)","currency":\{"id":643,[^}]{0,256}\}[^}]{0,512}\},"title":"((?:[^"\\]|\\.){1,600})"[^{}]{0,1100}?"sku":"(\d+)"/g;
  return Array.from(page.matchAll(pattern), ([, amount, title, sku]) => ({
    price: Number(amount) / 100, title: JSON.parse('"' + title + '"'), sku
  })).filter(item => Number.isSafeInteger(Math.round(item.price * 100)));
}

module.exports = { createVk, publicVkSample };
