"use strict";
// Real PDF.js/canvas and browser wheel events; no production app, accounts or documents.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

async function main() {
  const root = path.resolve(__dirname, "..");
  const { PDFDocument, StandardFonts } = require("../vendor/pdf-lib.min.js");
  const pdf = await PDFDocument.create(), font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const [index, height] of [900, 240, 1000].entries()) {
    pdf.addPage([600, height]).drawText(`WHEEL TEST - PAGE ${index + 1}`, { x: 25, y: height - 50, font, size: 20 });
  }
  const bytes = Buffer.from(await pdf.save()).toString("base64");
  const html = `<!doctype html><html lang="ru"><meta charset="utf-8"><link rel="stylesheet" href="/styles.css">
    <style>body{margin:0;min-height:1800px}#preview{width:420px;height:400px;margin:20px}</style>
    <body><div id="preview" class="generated-document-pdf-viewer"></div><script src="/pdf-preview.js"></script>
    <script>
      window.renderCount=0;window.viewerErrors=[];
      window.fixtureBlob=new Blob([Uint8Array.from(atob(${JSON.stringify(bytes)}),c=>c.charCodeAt(0))],{type:"application/pdf"});
      window.viewer=AisPdfPreview.mount(document.querySelector("#preview"),fixtureBlob,{
        onRender(){renderCount++},onError(message){viewerErrors.push(message)}
      });
    </script></body></html>`;
  const assets = new Set(["styles.css", "pdf-preview.js", "pdfjs-core.js", "pdfjs-worker.js"]);
  const server = http.createServer((request, response) => {
    const name = new URL(request.url, "http://localhost").pathname.slice(1);
    if (!name) {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return response.end(html);
    }
    if (!assets.has(name)) { response.writeHead(404); return response.end(); }
    response.writeHead(200, { "Content-Type": name.endsWith(".css") ? "text/css" : "text/javascript" });
    fs.createReadStream(path.join(root, name)).pipe(response);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
    browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const scroll = page.locator("[data-pdf-scroll]");
    const label = page.locator("[data-pdf-page]");
    const waitPage = async number => {
      await page.waitForFunction(n => document.querySelector("[data-pdf-page]")?.textContent === `${n} / 3`
        && document.querySelector("#preview").dataset.pdfState === "ready", number);
      await page.evaluate(() => new Promise(requestAnimationFrame));
    };
    const settleGesture = () => page.waitForTimeout(360);
    const moveTo = position => scroll.evaluate((element, where) => {
      element.scrollTop = where === "bottom" ? element.scrollHeight : 0;
    }, position);
    const nativeWheel = async deltaY => { await scroll.hover(); await page.mouse.wheel(0, deltaY); };
    const dispatch = options => scroll.evaluate((element, init) => {
      const event = new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true, ...init });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    }, options);
    const clickPage = async direction => {
      await page.locator(`[data-pdf-${direction}]`).click();
      await page.evaluate(() => new Promise(requestAnimationFrame));
    };
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await waitPage(1);
    assert.ok(await scroll.evaluate(element => element.scrollHeight > element.clientHeight + 100), "First page must overflow");

    // A normal wheel movement scrolls the tall page, rather than skipping it.
    await nativeWheel(80);
    await page.waitForFunction(() => document.querySelector("[data-pdf-scroll]").scrollTop > 20);
    assert.equal(await label.textContent(), "1 / 3");
    assert.equal(await page.evaluate(() => window.scrollY), 0, "The containing page must not scroll");

    // Both sides of the page break remain visible, including after stopping the wheel.
    await scroll.evaluate(el => { el.scrollTop = el.querySelector(".pdf-preview-sheet").offsetHeight - el.clientHeight + 20; });
    await nativeWheel(105);
    await page.waitForFunction(() => {
      const area = document.querySelector("[data-pdf-scroll]");
      const sheets = area.querySelectorAll(".pdf-preview-sheet");
      return sheets[0].querySelector("canvas") && sheets[1].querySelector("canvas")
        && sheets[1].getBoundingClientRect().top < area.getBoundingClientRect().bottom - 45;
    });
    await settleGesture();
    const atBreak = await scroll.evaluate(el => {
      const [a,b] = el.querySelectorAll(".pdf-preview-sheet");
      const bounds = el.getBoundingClientRect();
      return a.getBoundingClientRect().bottom > bounds.top + 60 && b.getBoundingClientRect().top < bounds.bottom - 45;
    });
    assert.ok(atBreak, "The viewer must not snap to a single page");
    await nativeWheel(-80);
    await settleGesture();
    await clickPage("next");
    await waitPage(2);
    await clickPage("next");
    await waitPage(3);
    await clickPage("prev");
    await waitPage(2);
    await clickPage("prev");
    await waitPage(1);
    await moveTo("top");

    // Cursor anchoring, browser zoom suppression, large ranges and bounded sharp tiles.
    const cursor = await scroll.evaluate(el => {
      const box = el.getBoundingClientRect();
      return {clientX: Math.round(box.x + 175), clientY: Math.round(box.y + 147)};
    });
    const anchor = () => scroll.evaluate((el, point) => {
      const box = el.querySelector(".pdf-preview-sheet").getBoundingClientRect();
      return [(point.clientX - box.left) / box.width, (point.clientY - box.top) / box.height];
    },cursor);
    const zoomLabel = page.locator("[data-pdf-zoom]");
    const start = await anchor();
    for (let i=0; i<12; i++) assert.equal(await dispatch({...cursor,ctrlKey:true,deltaY:-120}),true);
    assert.equal(await zoomLabel.textContent(),"800%");
    const after = await anchor();
    assert.ok(after.every((value,i)=>Math.abs(value-start[i]) < 0.01), JSON.stringify({start,after}));
    await page.waitForFunction(() => {
      const tile = document.querySelector(".pdf-preview-sheet canvas");
      return tile && tile.width > 750 && tile.width * tile.height <= 4000000 && !tile.style.transform;
    });
    await scroll.evaluate(el => { el.scrollLeft = el.scrollWidth; el.scrollTop = el.scrollHeight; });
    await waitPage(3);
    await page.waitForFunction(() => {
      const tile = document.querySelector(".pdf-preview-sheet:last-child canvas");
      return tile && parseFloat(tile.style.left) > 0 && parseFloat(tile.style.top) > 0;
    });
    for (let i=0; i<20; i++) await dispatch({...cursor,ctrlKey:true,deltaY:160});
    assert.equal(await zoomLabel.textContent(),"10%");
    await settleGesture();
    assert.ok(await scroll.evaluate(el => el.scrollHeight <= el.clientHeight+1));
    await zoomLabel.click();
    assert.equal(await zoomLabel.textContent(),"100%");
    await dispatch({...cursor,ctrlKey:true,deltaMode:1,deltaY:-3});
    assert.ok(parseInt(await zoomLabel.textContent()) > 100);
    await dispatch({...cursor,ctrlKey:true,deltaMode:2,deltaY:1});
    assert.ok(parseInt(await zoomLabel.textContent()) < 100);
    await zoomLabel.click();
    await settleGesture();
    for (const modifier of ["metaKey", "shiftKey", "altKey"]) {
      assert.equal(await dispatch({ [modifier]: true }), false);
    }
    assert.equal(await dispatch({deltaX:120,deltaY:0}),false);
    assert.equal(await dispatch({deltaY:50}),false);
    assert.equal(await page.evaluate(() => window.scrollY),0);
    await page.evaluate(() => viewer.destroy());
    assert.equal(await dispatch({ctrlKey:true,deltaY:-120}),false);
    assert.equal(await scroll.locator("canvas").count(),0);
    assert.deepEqual(await page.evaluate(() => viewerErrors), []);
    assert.deepEqual(errors, []);
    console.log("PASS: continuous PDF scroll, stable page breaks, zoom, anchored high-resolution tiles, navigation and cleanup");
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
