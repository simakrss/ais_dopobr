"use strict";
const assert = require("node:assert/strict");
const { createInsales } = require("../catalog-insales");

const credentials = { key: "test-id", password: "private-test-value" };
const item = {
  title: "Тестовый курс", type: "ППП", hours: 300, sku: "101", price: 6000, url: "https://edu-plus.ru/test/",
  imageUrl: "https://edu-plus.ru/wp-content/uploads/test.jpg", description: "Курс <пример>"
};
const safeError = error => Boolean(error.publicMessage) && error.publicMessage === error.message
  && !error.message.includes(credentials.password);
const makeVariant = (productId, id, sku, hours) => ({
  id, product_id: productId, sku, price: "5000.0", title: hours + " ч / Профессиональная переподготовка",
  option_values: [
    { option_name_id: 7871992, title: hours + " ч" },
    { option_name_id: 7872085, title: "Профессиональная переподготовка" }
  ]
});
const product = (id, title, variants) => ({
  id, title, category_id: 65683561, currency_code: "RUR", permalink: "course-" + id, variants
});
function mockShop({ anonymous = false, domain = "shop-edu.ru", count = 2, failPath, repeated = false } = {}) {
  const calls = [];
  const products = [
    product(1, item.title, [makeVariant(1, 21, "101", 300), makeVariant(1, 22, "102", 600)]),
    product(2, "Другой курс", [makeVariant(2, 23, "103", 300)])
  ];
  const fetchImpl = async (url, opts) => {
    const { pathname, searchParams, origin } = new URL(url);
    const page = Number(searchParams.get("page") || "1");
    const payload = opts.body && JSON.parse(opts.body);
    const record = { method: opts.method, pathname, page, payload, origin, redirect: opts.redirect, auth: opts.headers.Authorization };
    calls.push(record);
    if (pathname === failPath) return Response.json({ error: credentials.password }, { status: 403 });
    if (pathname === "/admin/domains.json") return Response.json([{ domain }]);
    if (pathname === "/admin/products/count.json") return Response.json({ count });
    if (opts.method === "GET") {
      if (pathname === "/admin/products/1.json") return Response.json(products[0]);
      const rows = repeated ? [products[0]] : products.slice(page - 1, page);
      if (pathname === "/admin/products.json") return Response.json(rows);
      if (pathname === "/collection/all.json") return Response.json({ status: "ok", count, products: rows });
    }
    if (pathname === "/admin/products/1/variants/21.json") return Response.json({ ...products[0].variants[0], ...payload.variant });
    if (pathname === "/admin/products/1/variants.json" || pathname === "/admin/products.json") {
      const current = payload.product ? product(3, payload.product.title, []) : products[0];
      const data = payload.variant || payload.product.variants_attributes[0];
      const variant = { ...makeVariant(current.id, 24, data.sku, data.options[0].value.split(" ")[0]), price: data.price };
      current.variants.push(variant);
      return Response.json(payload.product ? current : variant, { status: 201 });
    }
    if (pathname === "/admin/collects.json") return Response.json(payload.collect, { status: 201 });
    if (pathname === "/admin/products/3/images.json") return Response.json({ id: 501 }, { status: 201 });
    throw new Error("Unrecognized request");
  };
  return {
    api: createInsales({ ...(anonymous ? {} : credentials), fetchImpl }), calls, products,
    writes: () => calls.filter(c => c.method !== "GET")
  };
}

(async () => {
  const pub = mockShop({ anonymous: true });
  const targets = await pub.api.list();
  assert.deepEqual(targets.map(t => [t.sku, t.hours, t.type, t.price]), [
    ["101", 300, "ППП", 5000], ["102", 600, "ППП", 5000], ["103", 300, "ППП", 5000]
  ]);
  assert.equal(targets[0].url, "https://shop-edu.ru/product/course-1");
  await assert.rejects(pub.api.create(item), safeError);
  await assert.rejects(pub.api.update(targets[0], item), safeError);
  assert.deepEqual(pub.calls.map(c => [c.pathname, c.page, c.auth]), [
    ["/collection/all.json", 1, undefined], ["/collection/all.json", 2, undefined]
  ]);

  for (const options of [{ count: 3 }, { anonymous: true, count: 3 }, { repeated: true },
    { domain: "not-shop-edu.ru" }, { failPath: "/admin/products.json" }]) {
    const bad = mockShop(options);
    await assert.rejects(bad.api.list(), safeError);
    await assert.rejects(bad.api.create({ ...item, sku: "999" }), safeError);
    assert.deepEqual(bad.writes(), []);
  }
  await assert.rejects(createInsales({ key: "test-id", fetchImpl: assert.fail }).list(), safeError);
  await assert.rejects(createInsales({ fetchImpl: () => { throw Error(credentials.password); } }).list(), safeError);

  const update = mockShop();
  const [target] = await update.api.list();
  assert.deepEqual(await update.api.update(target, item), { ...target, price: 6000 });
  assert.equal(update.writes().length, 1);
  assert.equal(update.writes()[0].method, "PUT");
  assert.equal(update.writes()[0].pathname, "/admin/products/1/variants/21.json");
  assert.deepEqual(update.writes()[0].payload, { variant: { price: 6000 } });
  for (const call of update.calls) {
    assert.equal(call.origin, "https://shop-edu.ru");
    assert.equal(call.redirect, "error");
    assert.equal(call.auth, "Basic " + Buffer.from(credentials.key + ":" + credentials.password).toString("base64"));
  }

  for (const changes of [{ type: "КПК" }, { hours: 600 }, { sku: "102" }, { price: -1 }, { price: 6000.012 }]) {
    await assert.rejects(update.api.update(target, { ...item, ...changes }), safeError);
  }
  update.products[0].variants[0].price = 7000;
  await assert.rejects(update.api.update(target, item), safeError);
  assert.equal(update.writes().length, 1);

  const duplicates = mockShop();
  duplicates.products[1].variants[0].sku = "101";
  await assert.rejects(duplicates.api.update(target, item), safeError);
  await assert.rejects(duplicates.api.create(item), safeError);
  await assert.rejects(duplicates.api.create({ ...item, sku: "104" }), safeError);
  await assert.rejects(duplicates.api.create({ ...item, sku: "104", type: "ПРО" }), /категория/);
  const extra = { ...item, sku: "104", hours: 1200 };
  duplicates.products[1].title = item.title;
  await assert.rejects(duplicates.api.create(extra), safeError);
  assert.deepEqual(duplicates.writes(), []);

  const existing = mockShop();
  const [first, second] = await Promise.allSettled([existing.api.create(extra), existing.api.create(extra)]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected");
  assert.match(second.reason.publicMessage, /уже существует/);
  const added = first.value;
  assert.deepEqual([added.productId, added.id, added.hours, added.price], ["1", "24", 1200, 6000]);
  assert.deepEqual(existing.writes().map(c => c.pathname), ["/admin/products/1/variants.json"]);
  assert.deepEqual(existing.writes()[0].payload.variant.options, [
    { option_name_id: 7871992, value: "1200 ч" },
    { option_name_id: 7872085, value: "Профессиональная переподготовка" }
  ]);
  await assert.rejects(existing.api.create(extra), safeError);

  const fresh = { ...extra, title: "Новый курс" };
  const empty = mockShop({ count: 0 });
  empty.products.length = 0;
  await assert.rejects(empty.api.create(fresh), /пустой каталог/);
  assert.deepEqual(empty.writes(), []);
  const creation = mockShop();
  for (const url of ["https://example.invalid/course", "https://edu-plus.ru/course?token=private", "https://edu-plus.ru/"]) {
    await assert.rejects(creation.api.create({ ...fresh, url }), safeError);
  }
  assert.deepEqual(creation.writes(), []);
  const created = await creation.api.create(fresh);
  assert.equal(created.productId, "3");
  const [post, link, image] = creation.writes();
  assert.equal(post.payload.product.category_id, 65683561);
  assert.match(post.payload.product.description, /&lt;пример&gt;/);
  assert.deepEqual(link.payload.collect, { collection_id: 51635153, product_id: 3 });
  assert.equal(image.payload.image.src, fresh.imageUrl);

  const partial = mockShop({ failPath: "/admin/collects.json" });
  await assert.rejects(partial.api.create(fresh), /Товар создан/);
  assert.deepEqual(partial.writes().map(c => c.pathname), ["/admin/products.json", "/admin/collects.json"]);
  console.log("OK: InSales catalog, pagination, identity, conflicts, prices and creation");
})().catch(error => { console.error(error); process.exitCode = 1; });
