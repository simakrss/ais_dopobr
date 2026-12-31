"use strict";

// Only read the published edu-plus.ru landing pages. ACF stores each price block in
// separate rows. Reading them in one statement also keeps the offer snapshot consistent.
const catalogSql = `
  SELECT p.ID AS id, p.post_name AS slug, p.post_type AS postType, p.post_title AS title,
         m.meta_key AS field, m.meta_value AS value, file.meta_value AS imageFile
    FROM wp_posts p
    JOIN wp_postmeta m ON m.post_id = p.ID
    LEFT JOIN wp_posts img ON m.meta_key IN ('_thumbnail_id','izobrazhenie_vydavaemogo_dokumenta','izobrazhenie_vydavaemogo_dokumenta_2') AND img.ID = CAST(m.meta_value AS UNSIGNED)
                          AND img.post_type = 'attachment' AND img.post_status = 'inherit'
    LEFT JOIN wp_postmeta file ON file.post_id = img.ID AND file.meta_key = '_wp_attached_file'
   WHERE p.post_type IN ('courses-pk', 'courses-pp', 'other-course')
     AND p.post_status = 'publish' AND p.post_password = ''
     AND (m.meta_key IN ('_thumbnail_id', 'izobrazhenie_vydavaemogo_dokumenta', 'izobrazhenie_vydavaemogo_dokumenta_2', '_ais_hidden_landing_offers', 'blok_ceny',
                         'opisanie_o_programme', 'opisanie_dokumenta', 'data_starta')
          OR m.meta_key REGEXP '^blok_ceny_[0-9]+_(kolichestvo_chasov|staraya_cena|stoimost_kursa|ssylka_na_registraciyu|primechanie_ceny)$')
   ORDER BY p.ID, m.meta_id`;

const pages = {
  "courses-pk": { path: "courses-pk", type: "КПК" },
  "courses-pp": { path: "courses-pp", type: "ППП" },
  "other-course": { path: "other_course", type: "ПРО" }
};

function fail(message) {
  throw Object.assign(new Error(message), { publicMessage: message });
}

function plainText(value) {
  const entities = { nbsp: " ", amp: "&", quot: '"', apos: "'", laquo: "«", raquo: "»", mdash: "—", ndash: "–" };
  return String(value || "")
    .replace(/<!--[\s\S]*?-->|<(script|style|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>|\[[a-z][^\]]*\]/gi, " ")
    .replace(/&([a-z]+|#\d+|#x[\da-f]+);/gi, (_, key) => {
      if (!key.startsWith("#")) return Object.hasOwn(entities, key) ? entities[key] : " ";
      const n = Number(key.slice(1).replace(/^x/i, "0x"));
      return n > 31 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
    }).replace(/[<>]/g, " ").replace(/\s+/g, " ").trim();
}

function productId(raw) {
  try {
    const url = new URL(String(raw).replace(/&amp;/gi, "&"));
    if (!["http:", "https:"].includes(url.protocol) || url.host !== "zifra-plus.ru" || url.username || url.password) return "";
    const ids = url.searchParams.getAll("add-to-cart");
    return ids.length === 1 && /^[1-9]\d*$/.test(ids[0]) && Number.isSafeInteger(Number(ids[0])) ? ids[0] : "";
  } catch {
    return "";
  }
}

// ais_pg_set_variant_visibility stores an indexed PHP array of numeric product IDs.
// Anything else must prevent export of the page, including its potentially hidden offers.
function hiddenProducts(value) {
  if (value === undefined) return new Set();
  const match = /^a:(\d+):\{((?:i:\d+;i:[1-9]\d*;)*)\}$/.exec(value);
  if (!match) return null;
  const entries = [...match[2].matchAll(/i:(\d+);i:(\d+);/g)];
  if (entries.length !== Number(match[1]) || entries.some(([_, key], i) => Number(key) !== i)) return null;
  return new Set(entries.map(entry => entry[2]));
}

function imageUrl(file) {
  if (!/^(?:\d{4}\/\d{2}\/)?[\p{L}\d_. -]+\.(?:jpe?g|png|webp)$/iu.test(file)) return "";
  return "https://edu-plus.ru/wp-content/uploads/" + file.split("/").map(encodeURIComponent).join("/");
}

function offerType(page, sku, note, programs) {
  // A single page can sell both a diploma and a certificate for the same hours.
  if (/диплом/i.test(note)) return "ППП";
  if (/удост/i.test(note)) return "КПК";
  if (page.postType !== "other-course" && /сертификат/i.test(note)) return "ДОП";
  const types = new Set();
  for (const p of programs) {
    if (String(p?.productId || p?.shopProductId || p?.siteSync?.product?.id || p?.sitePublication?.product?.id) !== sku) continue;
    const code = String(p.landingCode || p.landingPostId || "").trim();
    if (code && code !== String(page.id) && code !== page.slug) continue;
    if (["ПРО", "КПК", "ППП", "ДОП"].includes(p.type)) types.add(p.type);
  }
  return types.size === 1 ? [...types][0] : pages[page.postType].type;
}

function webinarRestriction(fields, today) {
  const start = plainText(fields.data_starta);
  if (/по договор[её]нности/i.test(start)) return "";
  const schedule = plainText(fields.opisanie_dokumenta).match(/расписание трансляци.{0,100}/i)?.[0] || start;
  const months = "января февраля марта апреля мая июня июля августа сентября октября ноября декабря".split(" ");
  const parts = schedule.match(/\b(\d{1,2})[ ./-]+([а-яё]+|\d{1,2})[ ./-]+(20\d{2})\b/i);
  const iso = schedule.match(/\b20\d\d-\d\d-\d\d\b/)?.[0];
  const month = parts && (Number(parts[2]) || months.indexOf(parts[2].toLowerCase()) + 1);
  const date = iso || (parts && [parts[3], String(month).padStart(2, "0"), parts[1].padStart(2, "0")].join("-"));
  if (!date || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
    return "На сайте нет однозначной даты вебинара.";
  }
  return date < today ? "Дата вебинара уже прошла." : "";
}

async function readEduCatalog({ pool, programs = [] } = {}) {
  let rows;
  try {
    [rows] = await pool.query({ sql: catalogSql, timeout: 20000 });
  } catch {
    fail("Не удалось прочитать опубликованные программы edu-plus.ru. Проверьте подключение к базе лендингов.");
  }
  if (!Array.isArray(rows) || !rows.length) fail("На edu-plus.ru не найдены опубликованные программы.");
  const byPage = new Map(), bySku = new Map(), warnings = [];
  for (const row of rows) {
    if (!byPage.has(row.id)) byPage.set(row.id, { ...row, fields: Object.create(null) });
    const page = byPage.get(row.id);
    if (Object.hasOwn(page.fields, row.field)) page.ambiguous = true;
    page.fields[row.field] = row.value;
    if (row.field === "_thumbnail_id") page.image = imageUrl(row.imageFile);
    if (row.field.startsWith("izobrazhenie_vydavaemogo_dokumenta") && row.imageFile) {
      (page.samples ||= []).unshift(imageUrl(row.imageFile));
    }
  }

  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow" }).format(new Date());
  for (const page of byPage.values()) {
    const { id, fields, slug, postType } = page;
    const title = plainText(page.title).replace(/\s*\(\s*\d+\s*(?:ч\.?|час(?:ов|а)?)\s*\)\s*$/i, "").trim();
    const hidden = hiddenProducts(fields._ais_hidden_landing_offers);
    const count = Number(fields.blok_ceny);
    if (page.ambiguous || !hidden || !title || !Object.hasOwn(pages, postType) || !/^[a-z0-9][a-z0-9_-]*$/i.test(slug)
        || !Number.isSafeInteger(count) || count < 1 || count > 1000) {
      warnings.push("Лендинг №" + id + " пропущен. Проверьте его реквизиты и видимость вариантов.");
      continue;
    }
    const url = "https://edu-plus.ru/" + pages[postType].path + "/" + slug + "/";
    const description = plainText(fields.opisanie_o_programme) || title;
    const unlinked = [];
    for (let i = 0; i < count; i++) {
      const field = name => fields["blok_ceny_" + i + "_" + name];
      const sku = productId(field("ssylka_na_registraciyu"));
      if (!sku) {
        unlinked.push(i + 1);
        continue;
      }
      if (hidden.has(sku)) continue;
      if (bySku.has(sku)) {
        const previous = bySku.get(sku);
        if (previous) warnings.push("Товар №" + sku + " указан несколько раз (" + previous.url + " и " + url + "). Пропущен.");
        bySku.set(sku, null);
        continue;
      }
      const rawPrice = String(field("stoimost_kursa") ?? "").trim().replace(",", ".");
      const price = Number(rawPrice), hours = Number(field("kolichestvo_chasov"));
      if (!/^\d+(?:\.\d{1,2})?$/.test(rawPrice) || !Number.isSafeInteger(Math.round(price * 100))
          || !Number.isSafeInteger(hours) || hours <= 0) {
        warnings.push("Товар №" + sku + " пропущен. Проверьте цену и часы на " + url);
        bySku.set(sku, null);
        continue;
      }
      const note = plainText(field("primechanie_ceny"));
      const type = offerType(page, sku, note, programs);
      const old = String(field("staraya_cena") ?? "").trim().replace(",", ".");
      const oldPrice = /^\d+(?:\.\d{1,2})?$/.test(old) && Number(old) > price ? Number(old) : null;
      const item = { sku, title, hours, type, price, oldPrice, url, imageUrl: page.image || "", description,
        inPerson: /(?:^|\s)очное обучение(?:\s|$)/i.test(note), samples: page.samples || [] };
      const reason = type === "ПРО" && webinarRestriction(fields, today);
      if (reason) item.createBlockedReason = reason;
      bySku.set(sku, item);
    }
    if (unlinked.length) warnings.push(url + " — нет ссылки на товар в ценовых блоках " + unlinked.join(", ") + ".");
  }
  const items = [...bySku.values()].filter(Boolean);
  if (!items.length) fail("На edu-plus.ru не найдено доступных предложений с однозначным номером товара и ценой.");
  return { items, warnings };
}

module.exports = { readEduCatalog };
