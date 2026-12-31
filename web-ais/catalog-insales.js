"use strict";

// InSales Admin API: https://api.insales.ru/. Category IDs and storefront
// collection IDs are different, even when both have the same title.
const SHOP = "https://shop-edu.ru";
const CATEGORIES = {
  "КПК": { category: 65683553, collection: 51635145, label: "Повышение квалификации" },
  "ППП": { category: 65683561, collection: 51635153, label: "Профессиональная переподготовка" },
  "ДОП": { category: 68758569, collection: 54710049, label: "Прочие курсы (сертификат)" }
};
const HOURS_OPTION = 7871992;
const TYPE_OPTION = 7872085;
const PAGE_SIZE = 100;
const incomplete = "InSales вернул неполные данные каталога. Повторите проверку.";
const conflict = "В InSales найден другой товар или вариант. Проверьте артикул, вид программы и часы.";
const clean = value => String(value ?? "").trim();
const name = value => clean(value).normalize("NFC").toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ");
const validId = value => /^[1-9]\d*$/.test(clean(value)) && Number.isSafeInteger(Number(value));
const validMoney = value => /^\d+(?:\.\d{1,2}0*)?$/.test(clean(value)) && Number.isSafeInteger(Math.round(Number(value) * 100));

function fail(message) {
  throw Object.assign(new Error(message), { publicMessage: message });
}

function validateItem(item) {
  if (!Object.hasOwn(CATEGORIES, item?.type)) {
    fail(item?.type === "ПРО" ? "В shop-edu.ru пока не задана категория для вебинаров ПРО." : "Не определена категория программы в InSales.");
  }
  if (!validId(item.sku) || !clean(item.title) || !validId(item.hours) || !validMoney(item.price) || Number(item.price) <= 0) {
    fail("Проверьте артикул, название, количество часов и цену программы на edu-plus.ru.");
  }
}

function escapeHtml(text) {
  return clean(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function sourceUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === "https://edu-plus.ru" && !url.username && !url.password && url.pathname !== "/" && !url.search && !url.hash) return url.href;
  } catch {}
  return "";
}

function targets(product) {
  if (!validId(product?.id) || !clean(product.title) || !Array.isArray(product.variants) || !product.variants.length) fail(incomplete);
  const rootType = Object.keys(CATEGORIES).find(key => CATEGORIES[key].category === Number(product.category_id)) || "";
  const productId = clean(product.id);
  const path = product.permalink ? "/product/" + encodeURIComponent(product.permalink) : clean(product.url);
  const url = /^\/product\/[^/?#\\]+$/.test(path) ? SHOP + path : SHOP + "/collection/all";
  return product.variants.map(variant => {
    if (!validId(variant?.id) || clean(variant.product_id) !== productId || !validMoney(variant.price)) fail(incomplete);
    const options = variant.option_values ?? [];
    if (!Array.isArray(options)) fail(incomplete);
    const hoursText = options.find(o => Number(o?.option_name_id) === HOURS_OPTION)?.title ?? variant.title;
    const hours = Number(clean(hoursText).match(/^(\d+)\s*ч(?:ас(?:а|ов)?)?\.?(?:\s*\/|$)/iu)?.[1]) || 0;
    const label = options.find(o => Number(o?.option_name_id) === TYPE_OPTION)?.title;
    // The warehouse category belongs to the card, the qualification to the variant.
    const optionType = Object.keys(CATEGORIES).find(key => CATEGORIES[key].label === label);
    const type = optionType || rootType;
    const blocked = !rootType || !hours || (label && !optionType)
      || product.archived || product.is_hidden || product.bundle
      || (product.currency_code && !["RUB", "RUR"].includes(product.currency_code));
    return {
      id: clean(variant.id), productId, sku: clean(variant.sku), title: clean(product.title),
      price: Number(variant.price), hours, type, rootType, url, blocked: Boolean(blocked)
    };
  });
}

function createInsales({ key, password, fetchImpl = fetch } = {}) {
  const withCredentials = Boolean(clean(key) || clean(password));
  let skuCounts;

  async function request(path, method = "GET", data) {
    const headers = { Accept: "application/json" };
    if (path.startsWith("/admin/")) {
      if (!clean(key) || !clean(password) || clean(key).includes(":")) fail("Укажите идентификатор и пароль API-ключа InSales.");
      headers.Authorization = "Basic " + Buffer.from(clean(key) + ":" + clean(password)).toString("base64");
    }
    if (data) headers["Content-Type"] = "application/json";
    let result;
    try {
      result = await fetchImpl(SHOP + path, {
        method, headers, body: data ? JSON.stringify(data) : undefined,
        signal: AbortSignal.timeout(20000), redirect: "error", cache: "no-store"
      });
    } catch {
      fail(method === "GET" ? "Нет ответа от shop-edu.ru. Повторите проверку." : "InSales не подтвердил запись. Проверьте товар перед повторной синхронизацией.");
    }
    if (result.status === 401 || result.status === 403) fail("InSales отклонил API-ключ. Проверьте идентификатор, пароль ключа и права.");
    if (result.status === 429) fail("Лимит запросов InSales исчерпан. Повторите через пять минут.");
    if (!result.ok || result.redirected) fail("Не удалось выполнить запрос к InSales. Проверьте подключение и параметры товара.");
    try { return await result.json(); } catch { fail(incomplete); }
  }

  async function verifyShop() {
    const domains = await request("/admin/domains.json");
    if (!Array.isArray(domains) || !domains.some(d => name(d?.domain) === "shop-edu.ru")) {
      fail("Этот API-ключ не подтверждён для магазина shop-edu.ru.");
    }
  }

  async function list() {
    skuCounts = null;
    let count;
    if (withCredentials) {
      await verifyShop();
      count = (await request("/admin/products/count.json"))?.count;
      if (!Number.isSafeInteger(count) || count < 0) fail(incomplete);
    }
    const ids = new Set(), variants = new Set(), rows = [];
    for (let page = 1; ; page++) {
      if (page > 100) fail(incomplete);
      const path = withCredentials ? "/admin/products.json" : "/collection/all.json";
      const result = await request(path + "?per_page=" + PAGE_SIZE + "&page=" + page);
      if (!withCredentials) {
        if (result?.status !== "ok" || !Number.isSafeInteger(result.count) || result.count < 0) fail(incomplete);
        if (page === 1) count = result.count;
        if (count !== result.count) fail(incomplete);
      }
      const products = withCredentials ? result : result.products;
      if (!Array.isArray(products) || ids.size + products.length > count || (!products.length && ids.size < count)) fail(incomplete);
      for (const product of products) {
        if (ids.has(clean(product?.id))) fail(incomplete);
        ids.add(clean(product?.id));
        for (const row of targets(product)) {
          if (variants.has(row.id)) fail(incomplete);
          variants.add(row.id);
          rows.push(row);
        }
      }
      if (ids.size === count) {
        skuCounts = new Map();
        for (const { sku } of rows) skuCounts.set(sku, (skuCounts.get(sku) || 0) + 1);
        return rows;
      }
    }
  }

  function checkWrite(item) {
    if (!withCredentials) fail("Для записи в shop-edu.ru подключите API InSales.");
    validateItem(item);
  }

  async function update(target, item) {
    checkWrite(item);
    if (!validId(target?.id) || !validId(target.productId) || target.sku !== clean(item.sku)) fail(conflict);
    if (!skuCounts) await list();
    if (skuCounts?.get(target.sku) !== 1) fail(conflict);
    // Re-read the product immediately before writing, including all its options.
    const path = "/admin/products/" + target.productId;
    const current = targets(await request(path + ".json")).find(row => row.id === target.id);
    if (!current || current.blocked || current.productId !== target.productId || current.sku !== target.sku
      || current.hours !== Number(item.hours) || current.type !== item.type) fail(conflict);
    const price = Number(item.price);
    if (current.price === price) return current;
    if (current.price !== target.price) fail("С момента проверки цена в InSales изменилась. Обновите список товаров.");
    const saved = await request(path + "/variants/" + current.id + ".json", "PUT", { variant: { price } });
    if (clean(saved?.id) !== current.id || clean(saved.product_id) !== current.productId || clean(saved.sku) !== current.sku
      || Number(saved.price) !== price) fail("InSales не подтвердил новую цену варианта. Проверьте товар.");
    return { ...current, price };
  }

  async function create(item) {
    checkWrite(item);
    const rows = await list();
    const sku = clean(item.sku);
    if (!rows.length) fail("InSales вернул пустой каталог. Проверьте подключение к shop-edu.ru перед созданием товаров.");
    if (rows.some(row => row.sku === sku)) fail("Товар с этим артикулом уже существует в InSales. Обновите список.");
    const category = CATEGORIES[item.type];
    const hours = Number(item.hours);
    const title = clean(item.title);
    const candidates = rows.filter(row => name(row.title) === name(title) && (!row.type || row.type === item.type || row.rootType === item.type));
    if (candidates.some(row => row.blocked || (row.type === item.type && row.hours === hours)) || new Set(candidates.map(row => row.productId)).size > 1) {
      fail(conflict);
    }
    const variant = {
      sku, price: Number(item.price), quantity: null, // unlimited stock, like the existing courses
      options: [
        { option_name_id: HOURS_OPTION, value: hours + " ч" },
        { option_name_id: TYPE_OPTION, value: category.label }
      ]
    };
    // Never replay a POST after a timeout. The next run checks the whole catalog again.
    skuCounts = null;
    let product;
    if (candidates.length) {
      const path = "/admin/products/" + candidates[0].productId;
      const added = await request(path + "/variants.json", "POST", { variant });
      if (!validId(added?.id) || clean(added.product_id) !== candidates[0].productId || clean(added.sku) !== sku) fail(incomplete);
      product = await request(path + ".json");
    } else {
      const url = sourceUrl(item.url);
      if (!url) fail("Не найдена ссылка на программу на edu-plus.ru.");
      const description = escapeHtml(item.description).replace(/\r?\n/g, "<br>");
      product = await request("/admin/products.json", "POST", { product: {
        category_id: category.category, title, short_description: category.label,
        description: description + '<p><a href="' + escapeHtml(url) + '">Подробнее о программе</a></p>',
        variants_attributes: [variant]
      } });
    }
    const matches = targets(product).filter(row => row.sku === sku);
    const created = matches[0];
    if (matches.length !== 1 || created.blocked || created.type !== item.type || created.hours !== hours
      || name(created.title) !== name(title) || created.price !== variant.price
      || (candidates.length && created.productId !== candidates[0].productId)) {
      fail("InSales не подтвердил параметры созданного варианта. Проверьте карточку товара.");
    }
    if (!candidates.length) {
      try {
        if (!product.collections_ids?.includes(category.collection)) {
          const link = await request("/admin/collects.json", "POST", { collect: {
            collection_id: category.collection, product_id: Number(created.productId)
          } });
          if (clean(link?.product_id) !== created.productId || Number(link.collection_id) !== category.collection) fail(incomplete);
        }
      } catch {
        fail("Товар создан в InSales. Проверьте его привязку к категории на витрине.");
      }
      const src = sourceUrl(item.imageUrl);
      if (src) {
        try {
          await request("/admin/products/" + created.productId + "/images.json", "POST", { image: { src, title } });
        } catch {
          fail("Товар создан в InSales. Не удалось подтвердить загрузку изображения.");
        }
      }
    }
    return created;
  }

  // Serialize creates so a second request sees the product or variant the first just added.
  let pending = Promise.resolve();
  function enqueueCreate(item) {
    const operation = pending.then(() => create(item));
    pending = operation.then(() => {}, () => {});
    return operation;
  }
  return { list, create: enqueueCreate, update };
}

function insalesCsv(items) {
  const header = "Параметр: Категория Яндекс Маркета, Параметр: Категория товара в VK,Корневая,Название товара или услуги,Артикул,Описание,Дополнительное описание,Тег title,Мета-тег description,Размещение на сайте,Изображения,Свойство: Объем,Свойство: Тип образовательной программы,Цена продажи,Старая цена";
  const quote = value => {
    const s = String(value ?? "").replace(/\r\n?/g, "\n");
    return '"' + (/^\s*[=+@-]/.test(s) ? "'" : "") + s.replace(/"/g, '""') + '"';
  };
  if (!items.length) fail("Нет предложений для выгрузки в InSales.");
  const seen = new Set();
  const lines = items.slice().sort((a,b) => a.title.localeCompare(b.title,"ru")
    || (a.rootType || a.type).localeCompare(b.rootType || b.type,"ru")
    || Number(Boolean(b.existing)) - Number(Boolean(a.existing))
    || a.hours - b.hours || a.type.localeCompare(b.type,"ru"))
    .map(item => {
      const label = CATEGORIES[item.type].label;
      const root = CATEGORIES[item.rootType || item.type].label;
      const hours = item.hours + " ч" + (item.inPerson ? " / очно" : "");
      const identity = JSON.stringify([root, name(item.title), hours, label]);
      if (seen.has(identity)) fail("У программы «" + item.title + "» совпали свойства разных вариантов. Проверьте артикулы перед импортом.");
      seen.add(identity);
      const title = item.sharedTitle || item.title + " (" + (item.type === "ДОП" ? "сертиф. " : "") + hours + ")";
      const images = [...new Set([item.imageUrl, ...(item.samples || [])].map(sourceUrl).filter(Boolean))].join(" ");
      const url = sourceUrl(item.url);
      const text = item.description || item.title;
      const mismatch = (item.type !== "КПК" && /удостоверени|повышения квалификации/i.test(text))
        || (item.type !== "ППП" && /диплом|профессиональной переподготовки/i.test(text));
      const intro = mismatch ? item.title : text;
      const description = item.sharedTitle
        ? "<p>" + escapeHtml(item.title) + ". " + hours + ". Варианты обучения — сертификат или удостоверение о повышении квалификации.</p>\n<p><a href='" + escapeHtml(url).replace(/'/g,"&#39;") + "'>Подробнее о программе</a></p>"
        : "<p>" + escapeHtml(intro).replace(/\r?\n/g, "<br>") + "</p>\n<p>" + label + ", " + hours +
        ".</p>\n<p><a href='" + escapeHtml(url).replace(/'/g,"&#39;") + "'>Подробнее о программе</a></p>";
      return ["", "Хобби и развлечения/Подарочные сертификаты/Обучение и мастер-классы",
        root, item.title, item.sku, description, root, title, root, "Каталог/" + root, images,
        hours, label, item.price, item.oldPrice].map(quote).join(",");
    });
  return [header, ...lines].join("\n");
}

module.exports = { createInsales, insalesCsv };
