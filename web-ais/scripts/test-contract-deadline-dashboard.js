"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8").replace(/\r\n/g, "\n");
function extract(name) {
  const match = source.match(new RegExp("^  function " + name + "\\([\\s\\S]*?^  }", "m"));
  assert.ok(match, name);
  return match[0];
}

const sections = source.match(/^  const CONTRACT_SECTIONS = Object\.freeze\(\[[\s\S]*?^  \]\);/m);
assert.ok(sections);
const contracts = { collection: "contracts" };
let records = [], allowed = true, now = "2026-12-30T21:00:00Z";
const context = vm.createContext({
  configs: { contracts },
  getRowsForConfig(config) { assert.equal(config, contracts); return records; },
  canAccessView(view) { assert.equal(view, "contracts"); return allowed; },
  Date: class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
  }
});
vm.runInContext([sections[0], ...[
  "normalizeContractSection", "normalizeContractCalendarDateKey", "getMoscowCalendarDateKey",
  "parseTableSortDate", "pluralizeRu", "escapeHtml", "escapeAttr", "formatContractDate",
  "getContractDeadlineRows", "contractDeadlineLabel", "renderContractDeadlineDashboardTile"
].map(extract)].join("\n"), context);

const row = (id, endDate, fields = {}) => ({ id, endDate, name: "Петров П. П.", status: "Действует", ...fields });
const summary = today => Array.from(context.getContractDeadlineRows(today), ({ record, days }) => [record.id, days]);
const tile = () => context.renderContractDeadlineDashboardTile();
records = [
  row("yesterday", "30.12.2026"), row("too-late", "2027-01-08"),
  row("partner", "2027-01-01", { section: "ПАРТНЁРСКАЯ ПРОГРАММА" }),
  row("expired", "2027-01-01", { status: "Истёк" }),
  row("empty", ""), row("invalid", "31.12.нет"), row("impossible", "32.12.2026")
];
assert.deepEqual(summary(), []);
assert.equal(tile(), "");

records.push(
  row("week", "7.1.2027", { section: "ДЕЙСТВУЮЩИЕ ДОГОВОРА" }),
  row("tomorrow", "2027-01-01T00:00:00"), row("today", "31.12.2026"),
  row("other", "2027-01-01", { name: "Андреев А. А." })
);
assert.deepEqual(summary(), [["today", 0], ["other", 1], ["tomorrow", 1], ["week", 7]]);
assert.match(tile(), /data-action=["']open-contract-deadlines["']/);
for (const [days, text] of [[0, "Сегодня"], [1, "Завтра"], [2, "Через 2 дня"], [7, "Через 7 дней"]]) {
  assert.equal(context.contractDeadlineLabel(days), text);
}
allowed = false;
assert.equal(tile(), "");
allowed = true;

// The date switches at Moscow midnight, independently of the browser's time zone.
records = [row("new-year", "2027-01-07")];
now = "2026-12-30T20:59:59.999Z";
assert.equal(tile(), "");
now = "2026-12-30T21:00:00.000Z";
assert.deepEqual(summary(), [["new-year", 7]]);
records = [row("leap", "29.02.2028"), row("march", "2028-03-01"), row("invalid", "30.02.2028")];
assert.deepEqual(summary("2028-02-28"), [["leap", 1], ["march", 2]]);

console.log("PASS: employee contract dashboard, active contracts only, Moscow dates 0–7, sorting, labels and access");
