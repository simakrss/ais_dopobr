"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const root = path.join(__dirname, "..");
const code = fs.readFileSync(path.join(root, "app.js"), "utf8");
const part = (from, to) => code.slice(code.indexOf(from), code.indexOf(to, code.indexOf(from)));
const panel = part("  const catalogUi =", "  function renderAdvertisingSites()");
const price = part("  function formatAdvertisingSitesPrice(", "  function renderAdvertisingSitesConnection(");
const css = fs.readFileSync(path.join(root, "styles.css"), "utf8");

(async () => {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.setContent('<section class="panel advertising-sites-panel catalog-sync" data-catalog-sync></section>');
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: [
      'const isAdminUser=()=>true, escapeHtml=x=>String(x).replaceAll("<","&lt;"), escapeAttr=escapeHtml;',
      'const downloadBlob=(filename)=>{window.saved=filename}; window.commands=[];',
      'async function authRequest(path,opts){',
      '  if(path.includes("format=yml")) return {ok:true,xml:"<yml_catalog/>"};',
      '  if(path.includes("format=insales")) return {ok:true,csv:"a,b",count:1};',
      '  if(opts.body) window.commands.push(JSON.parse(opts.body));',
      '  return {online:true,links:{shop:"https://myshop-chc805.myinsales.ru/admin2/imports?category_id=35565108",vk:"https://vk.com/market-174955675"},shop:{create:true},vk:{create:true},report:{time:Date.now(),offers:120,',
      '    warnings:["https://edu-plus.ru/"+"x".repeat(90)],',
      '    shop:{total:80,counts:{update:1},rows:[{sku:"101",title:"Программа <img src=x> "+"Длинное".repeat(28),hours:300,type:"ППП",price:9000,previous:18000,action:"update"}]} }};',
      '}', price, panel, 'bindCatalogEvents();'
    ].join("\n") });
    await page.locator("[data-catalog-form]").first().waitFor({ state: "attached" });
    for (const width of [1440, 900, 375, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await page.locator("details").evaluateAll(nodes => nodes.forEach(el => { el.open = true; }));
      assert.equal(await page.locator("img").count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "overflow at " + width);
      assert.equal(await page.locator(".catalog-mirror").evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth + 1)), true, "card overflow at " + width);
    }
    await page.fill('[name="key"]', "test-id");
    await page.fill('[name="password"]', "mock-pass");
    await page.click('[data-catalog-form="shop"] button[type="submit"]');
    assert.deepEqual(await page.evaluate(() => commands[0]), { action:"save", name:"shop", key:"test-id", password:"mock-pass", token:null, categoryId:null, auto:true, create:true });
    assert(!(await page.content()).includes("mock-pass"));
    await page.click('[data-catalog-form="vk"] >> xpath=../summary');
    await page.fill('[name="token"]', "mock-key");
    await page.uncheck('[data-catalog-form="vk"] [name="auto"]');
    await page.click('[data-catalog-form="vk"] button[type="submit"]');
    assert.equal(await page.evaluate(() => commands[1].auto), false);
    await page.click('[data-catalog-action="compare"]');
    assert.equal(await page.evaluate(() => commands[2].action), "compare");
    await page.click('[data-catalog-action="yml"]');
    assert.equal(await page.evaluate(() => window.saved), "edu-plus-vk.xml");
    await page.click('[data-catalog-action="insales"]');
    assert.match(await page.evaluate(() => window.saved), /^InSales-edu-plus-.*\.csv$/);
    assert.equal(await page.locator('[data-catalog-action="repair"]').count(), 0);
    assert.equal(await page.locator('[data-catalog-action="insales"]').count(), 1);
    assert.equal(await page.locator(".catalog-file a[target=_blank]").count(), 2);
    await page.locator("[data-catalog-links]").evaluate(form => form.closest("details").open = true);
    await page.click('[data-catalog-links] button');
    assert.equal(await page.evaluate(() => commands[3].action), "links");
    assert.deepEqual(errors, []);
    console.log("OK: catalog forms, actions, YML, markup and layout (320–1440 px)");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
