"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");
const part = (from, to) => app.slice(app.indexOf("  function " + from + "("), app.indexOf("  function " + to + "("));
const sidebar = app.slice(app.indexOf('<aside class="sidebar">'), app.indexOf("</aside>"));
assert.match(sidebar, /renderPdfInboxNav\(\)[\s\S]*<\/nav>\s*\$\{renderSidebarLinks\(\)\}/);
assert.match(app, /showPdfInbox\)\);\s*openRequestedPdfInbox\(\);/);

const location = { protocol: "http:", pathname: "/lms/", search: "?view=test", hash: "#my-pdf" };
let opened = 0;
const ctx = {
  window: { location, history: { state: {}, replaceState(state, title, url) {
    assert.equal(url, "/lms/?view=test");
    assert.equal(state, this.state);
    location.hash = "";
  } } },
  getCurrentAuthUser: () => ({ role: "admin" }),
  isDatabaseDemoMode: () => false,
  showPdfInbox: () => opened++
};
vm.runInNewContext(part("renderSidebarLinks", "render") + part("pdfInboxAvailable", "showPdfInbox"), ctx);
const links = ctx.renderSidebarLinks();
for (const host of ["edu-plus.ru", "portal.edu-plus.ru"]) {
  assert.ok(links.includes('href="https://' + host + '/" target="_blank" rel="noopener noreferrer"'));
}
assert.match(ctx.renderPdfInboxNav(), /data-open-pdf-inbox/);
assert.doesNotMatch(ctx.renderPdfInboxNav(), /href=|target=/);
ctx.openRequestedPdfInbox();
assert.equal(opened, 1);
opened = 0;
location.hash = "#my-pdf";
location.protocol = "https:";
ctx.getCurrentAuthUser = () => ({ role: "student" });
assert.equal(ctx.renderPdfInboxNav(), "");
ctx.openRequestedPdfInbox();
ctx.getCurrentAuthUser = () => ({ role: "manager" });
ctx.isDatabaseDemoMode = () => true;
assert.equal(ctx.renderPdfInboxNav(), "");
ctx.openRequestedPdfInbox();
assert.equal(opened, 0);
ctx.isDatabaseDemoMode = () => false;
assert.match(ctx.renderPdfInboxNav(), /data-open-pdf-inbox/);
ctx.openRequestedPdfInbox();
ctx.openRequestedPdfInbox();
assert.equal(opened, 1);
console.log("Sidebar links and PDF access checks passed.");
