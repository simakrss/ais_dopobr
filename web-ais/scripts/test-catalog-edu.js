"use strict";

const assert = require("node:assert/strict");
const { readEduCatalog } = require("../catalog-edu");

function landing(id, offers, options = {}) {
  const post = { id, title: options.title || "Графика &amp; дизайн (600 ч)", postType: options.postType || "courses-pp", slug: "demo-" + id };
  const fields = {
    blok_ceny: String(offers.length),
    _thumbnail_id: "88",
    opisanie_o_programme: "<p>Основы&nbsp;графики</p><script>hidden</script>",
    ...options.fields
  };
  offers.forEach(({ sku, link, hours = 300, price = "5000", note = "" }, i) => {
    const prefix = "blok_ceny_" + i + "_";
    fields[prefix + "kolichestvo_chasov"] = String(hours);
    fields[prefix + "stoimost_kursa"] = price;
    fields[prefix + "ssylka_na_registraciyu"] = link ?? "https://zifra-plus.ru/checkout/?foo=a&amp;add-to-cart=" + sku;
    fields[prefix + "primechanie_ceny"] = note;
  });
  return Object.entries(fields).map(([field, value]) => ({
    ...post, field, value, imageFile: field === "_thumbnail_id" ? (options.img || "logo.png") : null
  }));
}

function pool(rows) {
  return { query: async () => [rows] };
}

async function run() {
  let queries = 0;
  const rows = [
    ...landing(1, [
      { sku: 112, note: "<strong>Сертификат</strong>" },
      { sku: 113, note: "Диплом", price: "7000" },
      { sku: 114, hours: 600, price: "9000,50" },
      { sku: 115 }
    ], { fields: {
      _ais_hidden_landing_offers: "a:1:{i:0;i:115;}",
      blok_ceny_5_ssylka_na_registraciyu: "https://zifra-plus.ru/?add-to-cart=123",
      blok_ceny_5_kolichestvo_chasov: "200",
      blok_ceny_5_stoimost_kursa: "5500"
    } }),
    ...landing(2, [{ sku: 201 }], { postType: "courses-pk", img: "../unsafe.png" })
  ];
  const result = await readEduCatalog({
    pool: {
      async query({ sql, timeout }) {
        queries++;
        assert.match(sql, /^\s*SELECT\b/i);
        assert.match(sql, /p.post_status = 'publish' AND p.post_password = ''/);
        assert.doesNotMatch(sql, /\b(?:UPDATE|DELETE|INSERT|REPLACE)\b/i);
        assert.ok(timeout > 0);
        return [rows];
      }
    },
    programs: [
      { productId: "112", type: "ППП", price: 99 },
      { productId: 201, type: "ДОП", landingCode: "demo-2", price: 88 },
      { productId: "201", type: "КПК", landingCode: "999" }
    ]
  });
  assert.equal(queries, 1);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.items.map(item => [item.sku, item.type, item.price, item.hours]), [
    ["112", "ДОП", 5000, 300], ["113", "ППП", 7000, 300], ["114", "ППП", 9000.5, 600], ["201", "ДОП", 5000, 300]
  ]);
  assert.equal(result.items[0].title, "Графика & дизайн");
  assert.equal(result.items[0].description, "Основы графики");
  assert.equal(result.items[0].url, "https://edu-plus.ru/courses-pp/demo-1/");
  assert.equal(result.items[0].imageUrl, "https://edu-plus.ru/wp-content/uploads/logo.png");
  assert.equal(result.items[3].imageUrl, "");

  const conflicts = await readEduCatalog({ pool: pool([
    ...landing(1, [{ sku: 12 }, { sku: 13, price: "" }, { sku: 14, price: "-1" }, { sku: 15, hours: 0 }]),
    ...landing(2, [{ sku: 12, price: 2300 }, { link: "#" }, { link: "https://zifra-plus.ru.invalid/?add-to-cart=8" }]),
    ...landing(3, [{ sku: 16 }], { fields: { _ais_hidden_landing_offers: "a:2:{i:0;i:17;}" } }),
    ...landing(4, [{ sku: 17, price: "0" }], { postType: "courses-pk" })
  ]) });
  assert.deepEqual(conflicts.items.map(item => [item.sku, item.price]), [["17", 0]]);
  assert.ok(conflicts.warnings.some(w => w.includes("№12")));
  assert.ok(conflicts.warnings.some(w => w.includes("№3 ")));

  const webinar = (sku, date, start = "По расписанию") => landing(sku, [{ sku, hours: 1 }], {
    postType: "other-course", fields: { data_starta: start, opisanie_dokumenta: "Расписание трансляции — " + date }
  });
  const events = await readEduCatalog({ pool: pool([
    ...webinar(21, "вторник 19 марта 2002 года"),
    ...webinar(22, "12 января"),
    ...webinar(23, "<b>22 декабря 2099 года</b>"),
    ...webinar(24, "", "По договоренности")
  ]) });
  assert.deepEqual(events.items.map(item => !!item.createBlockedReason), [true, true, false, false]);
  assert.equal(events.items[0].url, "https://edu-plus.ru/other_course/demo-21/");

  for (const db of [null, pool([]), pool(landing(4, [{ link: "#" }])), { query: async () => { throw Error("internal-db-info"); } }]) {
    await assert.rejects(() => readEduCatalog({ pool: db }), error => {
      assert.equal(error.message, error.publicMessage);
      assert.doesNotMatch(error.message, /internal-db-info/);
      return true;
    });
  }
  console.log("OK — каталог edu-plus.ru, цены, видимость, неоднозначные варианты и вебинары");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
