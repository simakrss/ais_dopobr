"use strict";

const assert = require("node:assert/strict");
const { createVk, publicVkSample } = require("../catalog-vk");
const group = { type: "group", object_id: 174955675 };
const token = "test-key-not-a-real-token";
const row = (id, sku, amount = "800000") => ({
  id, owner_id: -group.object_id, title: "Управление персоналом", sku, category: { id: 30347 },
  price: { amount, currency: { id: 643 } }, availability: 0
});
const item = {
  sku: "456", title: "Управление персоналом", type: "ППП", hours: 600, price: 7250.25,
  description: "Профессиональная переподготовка", url: "https://edu-plus.ru/pp-up",
  imageUrl: "https://edu-plus.ru/wp-content/uploads/cover.png"
};
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const failSafely = error => error.message === error.publicMessage && !/test-key|upload-secret|request_params/.test(error.message);
const ok = response => Response.json({ response });
const market = (...items) => ok({ count: items.length, items });

function mock(answers, options = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = url.startsWith("https://api.vk.ru/method/") ? url.split("/").pop() : url;
    calls.push({ method, url, init, params: Object.fromEntries(init.body || []) });
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { ...createVk({ token, fetchImpl, ...options }), calls };
}

async function edit() {
  const original = row(24, "456"), saved = row(24, "456", "725025");
  const vk = mock([
    ok(group), ok({ count: 2, items: [original], variants: [row(27, "789")] }),
    ok({ count: 2, items: [{ ...row(25, "457"), availability: 2 }] }),
    market(original), ok(1), market(saved)
  ]);
  const list = await vk.list();
  assert.equal(list.length, 3);
  assert.equal(list[0].price, 8000);
  assert.equal(list[0].id, "24");
  assert.equal(list.find(target => target.id === "25").disabled, true);
  assert.equal(vk.calls[0].params.screen_name, "zifra_plus");
  assert.equal(vk.calls[1].params.with_disabled, "1");
  assert.equal(vk.calls[2].params.offset, "1");
  await assert.rejects(vk.update(list[0], { ...item, sku: "457" }), failSafely);
  await assert.rejects(vk.create(item), failSafely);
  const updated = await vk.update(list[0], item);
  assert.equal(updated.price, item.price);
  assert.equal(updated.sku, item.sku);
  assert.deepEqual(vk.calls[4].params, { owner_id: "-174955675", item_id: "24", price: "7250.25", v: "5.199" });
  assert.equal(vk.calls[4].method, "market.edit");
  assert.equal(vk.calls[5].params.item_ids, "-174955675_24");
  await vk.update(updated, item);
  assert.equal(vk.calls.length, 6);
}

async function create() {
  const upload = "https://pu.vk.ru/upload?token=upload-secret";
  const receipt = { sha: "demo", secret: "upload-secret", group_id: group.object_id };
  const title = "Управление персоналом (ППП, 600 ч)";
  const vk = mock([
    ok(group), market(row(25, "457")),
    new Response(png, { headers: { "content-type": "image/png" } }),
    ok({ upload_url: upload }), Response.json(receipt), ok({ photo_id: 43 }),
    ok({ market_item_id: 45 }), market({ ...row(45, "456", "725025"), title, url: item.url })
  ]);
  await vk.list();
  for (const imageUrl of [
    "https://edu-plus.ru.evil.invalid/wp-content/uploads/test.jpg",
    "https://test:pass@edu-plus.ru/wp-content/uploads/test.jpg", "https://edu-plus.ru/lms/private.jpg",
    "http://edu-plus.ru/wp-content/uploads/test.jpg"
  ]) {
    await assert.rejects(vk.create({ ...item, imageUrl }), failSafely);
  }
  await assert.rejects(vk.create({ ...item, price: 0 }), failSafely);
  const target = await vk.create(item);
  assert.equal(target.sku, item.sku);
  assert.equal(target.price, item.price);
  assert.equal(target.hours, 600);
  assert.equal(target.type, "ППП");
  assert.equal(vk.calls[2].url, item.imageUrl);
  assert.equal(vk.calls[3].params.group_id, "174955675");
  assert.equal(vk.calls[4].url, upload);
  assert.equal(vk.calls[4].params.file.size, png.length);
  assert.deepEqual(JSON.parse(vk.calls[5].params.upload_response), receipt);
  const add = vk.calls[6];
  assert.equal(add.method, "market.add");
  assert.equal(add.params.main_photo_id, "43");
  assert.equal(add.params.name, title);
  assert.equal(add.params.sku, item.sku);
  assert.equal(add.params.category_id, "30347");
  assert.equal(add.params.price, "7250.25");
  assert.ok(add.params.description.includes(item.url));
  for (const call of vk.calls) {
    assert.equal(call.init.redirect, "error");
    assert.ok(!call.url.includes(token));
    assert.equal(call.init.headers?.Authorization, call.url.startsWith("https://api.vk.ru/") ? "Bearer " + token : undefined);
  }
  await assert.rejects(vk.create(item), failSafely);
  assert.equal(vk.calls.length, 8);
}

async function rejectedList(...answers) {
  const vk = mock(answers);
  await assert.rejects(vk.list(), failSafely);
  await assert.rejects(vk.create(item), failSafely);
  assert.ok(!vk.calls.some(call => call.method === "market.add"));
}

async function rejectedUpdate(rows, check) {
  const vk = mock([ok(group), market(...rows), check]);
  const list = await vk.list();
  await assert.rejects(vk.update(list[0], item), failSafely);
  assert.ok(!vk.calls.some(call => call.method === "market.edit"));
}

async function invalidUpload() {
  const vk = mock([ok(group), market(row(25, "457")), new Response(png, { headers: { "content-type": "image/png" } }),
    ok({ upload_url: "https://pu.vk.ru.invalid/file?secret=upload-secret" })]);
  await vk.list();
  await assert.rejects(vk.create(item), failSafely);
  assert.equal(vk.calls.length, 4);
}

async function sample() {
  const product = { owner_id: -174955675, price: { amount: "12345", currency: { id: 643, name: "RUB" } },
    title: 'Курс "Тест"', sku: "999" };
  const page = JSON.stringify([product, { ...product, owner_id: -123 }]);
  assert.deepEqual(await publicVkSample(async () => new Response(page)), [{ sku: "999", price: 123.45, title: product.title }]);
  assert.deepEqual(await publicVkSample(async () => new Response("no products")), []);
}

Promise.all([sample(),
  create(), edit(), invalidUpload(), rejectedList(ok({ ...group, object_id: 12 })),
  rejectedList(ok(group), ok({ count: 1, items: [] })),
  rejectedList(ok(group), ok({ count: 2, items: [row(12, "456")] }), ok({ count: 2, items: [row(12, "456")] })),
  rejectedList(ok(group), market({ ...row(12, "456"), owner_id: -123 })),
  rejectedList(ok(group), market(row(2, "456", "1.5"))),
  rejectedList(new Error(token)), rejectedList(Response.json({ error: { error_code: 5, request_params: [token] } })),
  rejectedUpdate([row(10, "456"), row(11, "456")]),
  rejectedUpdate([row(10, "456")], market({ ...row(10, "456"), availability: 2 })),
  rejectedUpdate([row(10, "")]), rejectedUpdate([row(10, "456")], market(row(10, "456", "999900"))),
  rejectedUpdate([row(10, "456")], market(row(10, "999")))
]).then(() => console.log("VK catalog mock tests passed")).catch(error => { console.error(error); process.exitCode = 1; });
