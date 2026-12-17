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

    // At the lower boundary the next page starts at its top; upward returns to the previous bottom.
    await moveTo("bottom");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await nativeWheel(120);
    await page.waitForFunction(() => {
      const area = document.querySelector("[data-pdf-scroll]");
      return area.querySelectorAll("canvas").length === 2 && area.scrollTop > area.firstChild.offsetHeight - area.clientHeight + 20;
    });
    await waitPage(2);
    assert.equal(await scroll.locator("canvas").count(), 1);
    assert.equal(await scroll.evaluate(element => element.scrollTop), 0);
    assert.ok(await scroll.evaluate(element => element.scrollHeight <= element.clientHeight + 1), "Middle page must fit completely");
    await settleGesture();
    await nativeWheel(-120);
    await waitPage(1);
    assert.ok(await scroll.evaluate(element => Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop) <= 2), "Previous page must open at its bottom");
    await settleGesture();
    await moveTo("top");
    await nativeWheel(-120);
    await page.waitForTimeout(60);
    assert.equal(await label.textContent(), "1 / 3", "The first page has no previous page");

    // A burst while rendering must not queue additional page changes or skip the short middle page.
    await moveTo("bottom");
    await settleGesture();
    await scroll.evaluate(element => {
      for (let n = 0; n < 60; n++) element.dispatchEvent(new WheelEvent("wheel", { deltaY: 20, bubbles: true, cancelable: true }));
    });
    await waitPage(2);
    await page.waitForTimeout(80);
    assert.equal(await label.textContent(), "2 / 3");
    await settleGesture();

    // Trackpad-sized deltas do not accumulate across a direction reversal.
    await dispatch({ deltaY: 25 });
    await dispatch({ deltaY: -25 });
    await page.waitForTimeout(25);
    assert.equal(await label.textContent(), "2 / 3");
    await dispatch({ deltaY: -20 });
    await waitPage(1);
    await clickPage("next");
    await waitPage(2);
    await settleGesture();

    // Browser zoom, horizontal scroll and modified gestures remain available.
    const rendered = await page.evaluate(() => renderCount);
    for (const modifier of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) {
      assert.equal(await dispatch({ [modifier]: true }), false, `${modifier} must not be prevented`);
    }
    assert.equal(await dispatch({ deltaX: 120, deltaY: 10 }), false, "Predominantly horizontal gesture must not be prevented");
    assert.equal(await dispatch({ deltaX: 120, deltaY: 0 }), false, "Horizontal-only gesture must not be prevented");
    await page.waitForTimeout(30);
    assert.equal(await label.textContent(), "2 / 3");
    assert.equal(await page.evaluate(() => renderCount), rendered);

    // Line and page delta modes behave like pixel events.
    await dispatch({ deltaY: 3, deltaMode: 1 });
    await waitPage(3);
    assert.equal(await scroll.evaluate(element => element.scrollTop), 0);
    await settleGesture();
    await dispatch({ deltaY: -1, deltaMode: 2 });
    await waitPage(2);
    await settleGesture();

    // A page that fits still advances with a genuine browser wheel event.
    await nativeWheel(120);
    await waitPage(3);
    await settleGesture();
    await moveTo("bottom");
    await nativeWheel(120);
    await page.waitForTimeout(60);
    assert.equal(await label.textContent(), "3 / 3", "The final page has no next page");
    assert.equal(await page.evaluate(() => window.scrollY), 0);

    // Destroy removes the active listener: no interception, rendering or stale page navigation.
    await page.evaluate(() => viewer.destroy());
    const beforeDestroyWheel = await label.textContent();
    assert.equal(await dispatch({ deltaY: -120 }), false);
    await page.waitForTimeout(60);
    assert.equal(await label.textContent(), beforeDestroyWheel);
    assert.equal(await page.locator("canvas").evaluate(canvas => canvas.width + canvas.height), 0);
    assert.deepEqual(await page.evaluate(() => viewerErrors), []);
    assert.deepEqual(errors, []);
    console.log("PASS: real PDF wheel scrolling, page boundaries, short pages, directions, burst/render protection, delta modes, modifiers and cleanup");
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
