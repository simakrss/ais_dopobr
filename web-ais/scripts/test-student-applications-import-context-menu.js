"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const requestedSource = String(process.env.AIS_TEST_APP_SOURCE || "").trim();
const appPath = requestedSource
  ? path.resolve(process.cwd(), requestedSource)
  : path.resolve(__dirname, "..", "app.js");
const appSource = fs.readFileSync(appPath, "utf8").replace(/\r\n/gu, "\n");

function extractNamedFunction(name) {
  const marker = `  function ${name}(`;
  const start = appSource.indexOf(marker);
  assert.ok(start >= 0, `Не найдена функция ${name}`);
  const nextFunction = appSource.indexOf("\n\n  function ", start + marker.length);
  const nextAsyncFunction = appSource.indexOf("\n\n  async function ", start + marker.length);
  const candidates = [nextFunction, nextAsyncFunction].filter((index) => index > start);
  assert.ok(candidates.length, `Не найден конец функции ${name}`);
  return appSource.slice(start, Math.min(...candidates)).replace(/^  /gmu, "");
}

function createContextEvent(overrides = {}) {
  return {
    clientX: 340,
    clientY: 210,
    key: "",
    shiftKey: false,
    currentTarget: null,
    prevented: 0,
    stopped: 0,
    preventDefault() { this.prevented += 1; },
    stopPropagation() { this.stopped += 1; },
    ...overrides
  };
}

const linksCalls = [];
const linksContext = {
  getStudentApplicationsSingleProgramFilterId() {
    return "";
  },
  getStudentApplicationProgram(row) {
    linksCalls.push(["program", row?.id || ""]);
    return row?.testProgram || null;
  },
  getProgramPromoUrl(program) {
    linksCalls.push(["promo", program?.id || ""]);
    return String(program?.testPromoUrl || "");
  },
  getProgramLandingPageUrl(landingCode) {
    linksCalls.push(["landing", String(landingCode || "")]);
    return landingCode ? `https://edu-plus.ru/?p=${encodeURIComponent(landingCode)}` : "";
  },
  getStudentOrderAdminUrl(orderId) {
    linksCalls.push(["order", String(orderId || "")]);
    return orderId ? `https://shop.example.test/orders/${encodeURIComponent(orderId)}` : "";
  }
};
vm.createContext(linksContext);
vm.runInContext(
  `${extractNamedFunction("getStudentApplicationsImportContextLinks")}
   this.getStudentApplicationsImportContextLinks = getStudentApplicationsImportContextLinks;`,
  linksContext
);

const promoProgram = {
  id: "program-promo",
  landingCode: "145",
  testPromoUrl: "https://landing.example.test/program-promo"
};
let links = linksContext.getStudentApplicationsImportContextLinks({
  id: "mysql-1",
  orderId: "801",
  sourceType: "mysql",
  source: "WooCommerce",
  testProgram: promoProgram
});
assert.equal(links.landingUrl, promoProgram.testPromoUrl, "Явная ссылка программы должна иметь приоритет");
assert.equal(links.orderUrl, "https://shop.example.test/orders/801");
assert.equal(links.landingUnavailableReason, "");
assert.equal(links.orderUnavailableReason, "");

const landingCodeProgram = {
  id: "program-code",
  landingCode: "972",
  testPromoUrl: ""
};
links = linksContext.getStudentApplicationsImportContextLinks({
  id: "mysql-2",
  orderId: "802",
  sourceType: "mysql",
  source: "Интернет-магазин",
  testProgram: landingCodeProgram
});
assert.equal(
  links.landingUrl,
  "https://edu-plus.ru/?p=972",
  "При отсутствии прямой ссылки должен использоваться код лендинга программы"
);
assert.equal(links.orderUrl, "https://shop.example.test/orders/802");

const orderCallsBeforeInSales = linksCalls.filter(([kind]) => kind === "order").length;
links = linksContext.getStudentApplicationsImportContextLinks({
  id: "insales-1",
  orderId: "803",
  sourceType: "email",
  source: "Заявка InSales",
  testProgram: landingCodeProgram
});
assert.equal(links.orderUrl, "", "Для InSales нельзя строить ссылку по шаблону WooCommerce");
assert.ok(links.orderUnavailableReason, "Для InSales должна быть объяснена недоступность перехода");
assert.equal(
  linksCalls.filter(([kind]) => kind === "order").length,
  orderCallsBeforeInSales,
  "Для InSales не следует вызывать генератор административной ссылки WooCommerce"
);

links = linksContext.getStudentApplicationsImportContextLinks({
  id: "email-woocommerce",
  orderId: "804",
  sourceType: "email",
  source: "WooCommerce",
  testProgram: landingCodeProgram
});
assert.equal(
  links.orderUrl,
  "https://shop.example.test/orders/804",
  "Сам по себе почтовый источник не должен отключать переход для WooCommerce"
);

links = linksContext.getStudentApplicationsImportContextLinks({
  id: "unmatched-product",
  orderId: "",
  productId: "441",
  sourceType: "mysql",
  source: "WooCommerce",
  testProgram: null
});
assert.equal(
  links.landingUrl,
  "https://edu-plus.ru/?p=441",
  "Код товара импортируемой заявки должен оставаться запасным кодом лендинга"
);

links = linksContext.getStudentApplicationsImportContextLinks({
  id: "missing-links",
  orderId: "",
  sourceType: "mysql",
  source: "WooCommerce",
  testProgram: null
});
assert.equal(links.landingUrl, "");
assert.equal(links.orderUrl, "");
assert.ok(links.landingUnavailableReason, "Причина недоступности лендинга должна быть показана пользователю");
assert.ok(links.orderUnavailableReason, "Причина недоступности заявки должна быть показана пользователю");

const closeSource = extractNamedFunction("closeStudentApplicationsImportContextMenu");
const showSource = extractNamedFunction("showStudentApplicationsImportContextMenu");
const bindSource = extractNamedFunction("bindStudentApplicationsImportRowContextMenu");

assert.match(closeSource, /\[data-student-applications-import-context-menu\]/u);
assert.match(closeSource, /\.remove\(\)/u, "Закрытие должно удалять контекстное меню");
assert.match(closeSource, /restoreFocus/u, "Закрытие должно уметь возвращать фокус строке");

assert.match(
  showSource,
  /data-student-applications-import-context-menu|dataset\.studentApplicationsImportContextMenu/u
);
const landingButton = showSource.match(
  /<button\b(?=[^>]*data-student-application-import-link=["']landing["'])[^>]*>[\s\S]*?<\/button>/u
)?.[0] || "";
const orderButton = showSource.match(
  /<button\b(?=[^>]*data-student-application-import-link=["']order["'])[^>]*>[\s\S]*?<\/button>/u
)?.[0] || "";
assert.ok(landingButton, "В меню отсутствует пункт перехода к лендингу");
assert.ok(orderButton, "В меню отсутствует пункт перехода к заявке");
assert.match(landingButton, /Перейти к лендингу/u);
assert.match(orderButton, /Перейти к заявке в интернет-магазин/u);
assert.match(landingButton, /disabled/u, "Недоступный лендинг должен блокировать кнопку");
assert.match(orderButton, /disabled/u, "Недоступная заявка должна блокировать кнопку");
assert.match(showSource, /landingUnavailableReason/u);
assert.match(showSource, /orderUnavailableReason/u);
assert.match(showSource, /openExternalUrl\s*\(/u, "Внешние ссылки должны открываться общим безопасным helper'ом");
assert.doesNotMatch(showSource, /(?:window\.)?location\s*=|window\.open\s*\(/u);
assert.match(showSource, /pointerdown/u, "Щелчок вне меню должен закрывать его");
assert.match(showSource, /(?:Escape|Tab)/u, "Меню должно закрываться с клавиатуры");

assert.match(showSource, /Сообщение для диалога/u);
const dialogueSource = extractNamedFunction("openApplicationDialogue");
const popupSource = extractNamedFunction("showFieldCopyPopup");
assert.match(dialogueSource, /custom-record-email-backdrop/u);
assert.match(popupSource, /popup\.dataset\.fieldCopyPopup\s*=/u);
const styles = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
const layer = selector => Number(styles.split(selector + " {")[1]?.split("}")[0]?.match(/z-index:\s*(\d+)/u)?.[1]);
const fieldMenuLayer = layer(".field-copy-popup[data-field-copy-popup]");
for (const overlay of [".custom-record-email-backdrop", ".webinar-formula-backdrop",
  ".generated-document-email-preview-backdrop", "[data-mail-dock]"]) {
  assert.ok(fieldMenuLayer > layer(overlay), `Меню поля должно находиться поверх ${overlay}`);
}
const dialogue = vm.runInNewContext(
  ["getStudentApplicationProgramTitle", "splitFullName", "getStudentCommunicationAddressee", "getApplicationDialogue"]
    .map(extractNamedFunction).join("\n") + "\ngetApplicationDialogue",
  { getStudentApplicationReceiptAmount: row => row.paymentAmount || 0, isChecked: Boolean }
);
const paymentLink = "https://zifra-plus.ru/pay/51-1800000000-0123456789abcdef0123456789abcdef";
for (const [name, greeting] of [
  ["Иванова Анна Петровна", "Анна Петровна"], ["Иванова Анна", "Анна"], ["Анна", "Анна"],
  ["Анна Петровна", "Анна Петровна"], ["Анна Петровна Иванова", "Анна Петровна"]
]) {
  const { text } = dialogue({ name, program: "Курс" }, null, paymentLink);
  assert.ok(text.startsWith("Здравствуйте, " + greeting + "!"));
  assert.ok(text.includes(paymentLink));
  assert.ok(text.endsWith("\n\nС уважением,\nСимак Роман Сергеевич\nЦифровизация Плюс"));
}
const draft = dialogue({ program: "Курс 600 ч [2059]" });
assert.match(draft.text, /«Курс 600 ч»/u);
assert.doesNotMatch(draft.text, /2059/u);
assert.ok(draft.text.endsWith("\n\nС уважением,\nСимак Роман Сергеевич\nЦифровизация Плюс"));
assert.match(dialogue({}, { name: "Вебинар" }).text, /«Вебинар»/u);
assert.ok(dialogue({ paid: true, program: "Курс" }).reason);
assert.ok(dialogue({ paymentAmount: 100, program: "Курс" }).reason);
assert.ok(dialogue({}).reason);
assert.match(showSource, /Выделить уникальных на программе/u);
assert.match(showSource, /Выделить уникальных в списке/u);
const rows = [
  { id: 1, _programMatch: { kind: "stored", programId: "a" }, payment: 100 },
  { id: 2, _programMatch: { kind: "exact", programId: "b" }, payment: 200 },
  { id: 3, _programMatch: { kind: "product", programId: "a" }, payment: 300 },
  { id: 4, _programMatch: { kind: "suggested", programId: "a" }, program: "Курс 300 ч", payment: 400 },
  { id: 5, _programMatch: { kind: "exact", programId: "a" }, payment: 500, hidden: true }
];
const form = { rows, selected: ["2"], pageSize: 1 };
let refresh = false;
const selection = vm.createContext({
  state: { studentApplicationsImport: form },
  getVisibleStudentApplications: () => rows.filter(row => !row.hidden),
  getStudentApplicationReceiptAmount: row => row.payment,
  updateStudentApplicationsSelectionUi: options => { refresh = options.refreshAll; }
});
vm.runInContext(["getStudentApplicationProgramTitle", "studentApplicationSelectionProgramKey",
  "normalizeStudentApplicationPersonName", "getStudentApplicationCredentialIdentity", "parseStudentApplicationSortDate",
  "latestStudentApplicationIds", "selectUniqueStudentApplications", "toggleAllStudentApplications",
  "selectStudentApplicationsByProgram", "applyStudentApplicationSelection"].map(extractNamedFunction).join("\n"), selection);
const key = selection.studentApplicationSelectionProgramKey;
selection.selectStudentApplicationsByProgram(key(rows[0]));
selection.selectStudentApplicationsByProgram(key(rows[0]));
assert.deepEqual(Array.from(form.selected), ["2", "1", "3"]);
assert.equal(form.selectedPayment, 600);
assert.equal(refresh, true);
assert.equal(key({}), "");
assert.equal(key({program:" КУРС  300 ч "}), key(rows[3]));
assert.notEqual(key({program:"Курс 600 ч"}), key(rows[3]));
assert.notEqual(key({productId:42}), key({productId:43}));

const duplicates = [
  { id: 8, program: "Курс", email: "A@example.org ", dateCreated: "2026-12-01T10:01:01", payment: 1 },
  { id: 7, program: "Курс", email: "a@example.org", dateCreated: "2026-12-01T10:01:22", payment: 2 },
  { id: 6, program: "Курс", email: "a@example.org", date: "02.12.2026 10:01", hidden: true, payment: 4 },
  { id: 5, program: "Другой", email: "a@example.org", date: "30.11.2026", payment: 8 },
  { id: 4, program: "Курс", phone: "+7 999 123-45-67", date: "01.12.2026", orderId: "9", payment: 16 },
  { id: 3, program: "Курс", phone: "89991234567", date: "01.12.2026", orderId: "10", payment: 32 },
  { id: 2, program: "Курс", name: "Пётр Иванов", date: "01.11.2026", payment: 64 },
  { id: 1, program: "Курс", name: "петр  иванов", date: "02.11.2026", payment: 128 }
];
rows.splice(0, rows.length, ...duplicates);
form.selected = ["8", "5"];
selection.selectStudentApplicationsByProgram(key(rows[0]));
assert.deepEqual(Array.from(form.selected).sort(), ["1","3","5","7"]);
assert.equal(form.selectedPayment, 170);
rows.reverse();
form.selected = [];
selection.toggleAllStudentApplications();
assert.deepEqual(Array.from(form.selected).sort(), ["1","3","5","7"]);
selection.toggleAllStudentApplications();
assert.equal(form.selected.length, 0);
assert.equal(form.selectedPayment, 0);
const mixed = [
  { id: "1", program: "Курс", phone: "89991234567", email: "one@example.org", date: "01.12.2026" },
  { id: "2", program: "Курс", phone: "+79991234567", date: "02.12.2026" }
];
assert.deepEqual(Array.from(selection.latestStudentApplicationIds(mixed)), ["2"]);
mixed[1].email = "two@example.org";
assert.equal(selection.latestStudentApplicationIds(mixed).size, 2);

class FakeRow {
  constructor() {
    this.dataset = { studentApplicationRow: "row-1" };
    this.listeners = new Map();
    this.tabIndex = 0;
    this.isConnected = true;
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  getBoundingClientRect() {
    return { left: 120, top: 80, right: 560, bottom: 112, width: 440, height: 32 };
  }
}

const fakeRow = new FakeRow();
const updateCalls = [];
const showCalls = [];
const bindContext = {
  Element: FakeRow,
  HTMLElement: FakeRow,
  state: {
    studentApplicationsImport: {
      activeId: "",
      selected: ["already-selected"],
      rows: [{ id: "row-1" }]
    }
  },
  updateStudentApplicationsSelectionUi(options) {
    updateCalls.push(options);
  },
  showStudentApplicationsImportContextMenu(...args) {
    showCalls.push(args);
  }
};
vm.createContext(bindContext);
vm.runInContext(
  `${bindSource}
   this.bindStudentApplicationsImportRowContextMenu = bindStudentApplicationsImportRowContextMenu;`,
  bindContext
);

bindContext.bindStudentApplicationsImportRowContextMenu(fakeRow);
bindContext.bindStudentApplicationsImportRowContextMenu(fakeRow);
assert.equal(fakeRow.listeners.get("contextmenu")?.length, 1, "Повторная привязка не должна дублировать меню");
assert.equal(fakeRow.listeners.get("keydown")?.length, 1, "Клавиатурный обработчик не должен дублироваться");

const pointerEvent = createContextEvent({ currentTarget: fakeRow });
fakeRow.listeners.get("contextmenu")[0](pointerEvent);
assert.equal(pointerEvent.prevented, 1);
assert.equal(pointerEvent.stopped, 1);
assert.equal(bindContext.state.studentApplicationsImport.activeId, "row-1");
assert.deepEqual(
  Array.from(bindContext.state.studentApplicationsImport.selected),
  ["already-selected"],
  "Правый щелчок не должен менять выбор заявок"
);
assert.equal(updateCalls.length, 1, "Правая кнопка должна обновить подробности активной заявки");
assert.equal(updateCalls[0].row, fakeRow);
assert.equal(updateCalls[0].updateDetail, true);
assert.deepEqual(showCalls[0], [fakeRow, 340, 210]);

const contextMenuKey = createContextEvent({ key: "ContextMenu", currentTarget: fakeRow });
fakeRow.listeners.get("keydown")[0](contextMenuKey);
assert.equal(contextMenuKey.prevented, 1);
assert.equal(contextMenuKey.stopped, 1);
assert.equal(showCalls.length, 2, "Клавиша контекстного меню должна открыть меню у строки");

const plainF10 = createContextEvent({ key: "F10", currentTarget: fakeRow });
fakeRow.listeners.get("keydown")[0](plainF10);
assert.equal(plainF10.prevented, 0, "F10 без Shift должен сохранить обычное поведение");
assert.equal(showCalls.length, 2);

const shiftF10 = createContextEvent({ key: "F10", shiftKey: true, currentTarget: fakeRow });
fakeRow.listeners.get("keydown")[0](shiftF10);
assert.equal(shiftF10.prevented, 1);
assert.equal(shiftF10.stopped, 1);
assert.equal(showCalls.length, 3, "Shift+F10 должен открыть меню у строки");

assert.doesNotMatch(
  bindSource,
  /toggleStudentApplicationSelection/u,
  "Контекстное меню не должно переключать checkbox заявки"
);
assert.match(bindSource, /updateStudentApplicationsSelectionUi/u);
assert.match(bindSource, /showStudentApplicationsImportContextMenu/u);

assert.match(
  appSource,
  /scope\.querySelectorAll\("\[data-student-application-row\]"\)[\s\S]{0,500}bindStudentApplicationsImportRowContextMenu\(row\)/u,
  "Контекстное меню должно привязываться ко всем строкам импорта"
);
assert.match(
  extractNamedFunction("closeStudentApplicationsImport"),
  /closeStudentApplicationsImportContextMenu\s*\(/u,
  "Закрытие окна импорта должно удалить его контекстное меню"
);
assert.match(
  extractNamedFunction("refreshStudentApplicationsImportDialog"),
  /closeStudentApplicationsImportContextMenu\s*\(/u,
  "Перерисовка окна импорта должна удалить устаревшее контекстное меню"
);
assert.match(
  extractNamedFunction("render"),
  /closeStudentApplicationsImportContextMenu\s*\(/u,
  "Общая перерисовка интерфейса должна удалить контекстное меню импорта"
);

assert.match(
  appSource,
  /data-student-application-row="\$\{escapeAttr\(row\.id\)\}"[^>]*tabindex="0"/u,
  "Строки импорта должны получать фокус для клавиатурного контекстного меню"
);

console.log("student applications import context menu tests: OK");
