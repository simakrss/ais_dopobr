"use strict";
// Synthetic card, real client and Word template. Intercept document transport before any external requests.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const server = require("../app-server");
const root = path.resolve(__dirname, "..");
const source = fs.readFileSync(process.env.AIS_TEST_APP_SOURCE || path.join(root, "app.js"), "utf8");

(async () => {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1160, height: 800 } });
    page.setDefaultTimeout(4500);
    const errors = [], requests = [], cancelled = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("dialog", async dialog => { errors.push(dialog.message()); await dialog.dismiss(); });
    const pdf = await require("../vendor/pdf-lib.min.js").PDFDocument.create();
    pdf.addPage().drawText("Preview");
    const pdfBytes = Buffer.from(await pdf.save());
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="app"></div>' });
      if (url.pathname === "/api/contracts/student-document") {
        requests.push(route.request().postDataJSON());
        return route.fulfill({ contentType: "application/pdf", headers: { "X-Document-Preview-Token": "sample" }, body: pdfBytes });
      }
      if (url.pathname === "/api/contracts/student-document-preview/cancel") {
        cancelled.push(route.request().postDataJSON());
        return route.fulfill({ json: { ok: true } });
      }
      if (["/pdf-preview.js", "/pdfjs-core.js", "/pdfjs-worker.js"].includes(url.pathname)) {
        return route.fulfill({ contentType: "text/javascript", path: path.join(root, url.pathname.slice(1)) });
      }
      if (route.request().method() === "POST") errors.push(url.pathname);
      return route.abort();
    });
    await page.goto("https://fixture.test/");
    await page.evaluate(() => {
      window.AIS_SEED = { meta: {}, collections: { programs: [], students: [], trainingPlans: [], contracts: [] }, dictionaries: {} };
    });
    await page.addStyleTag({ path: path.join(root, "styles.css") });
    await page.addScriptTag({ path: path.join(root, "document-workflow.js") });
    await page.addScriptTag({ content: source.split("  initializeApplication().catch(")[0] + `
      canAccessView = view => view !== "students" || !window.denyStudents;
      resolveDocumentProcessingOrigin = async () => location.origin;
      documentProcessingApiUrl = path => location.origin + path;
      const program = { id: "p", name: "Методика (300 ч)", type: "ППП", groupIndex: "ИЛП3", hours: 300, qualification: "Методист", activityScope: "Образование" };
      state.data.collections.programs = [program];
      state.data.collections.students = [
        {id:"s1", uid:"101", program:program.name, name:"Иванов Пётр Львович"},
        {id:"s2", uid:"202", programId:"p", program:"Старое название", name:"Тестова Мария Ивановна",
          registrationNo:"AB-202", diplomaIssueDate:"2026-11-15", finalGrade:"Отлично"},
        {id:"s3", programId:"other", program:program.name, name:"Другая программа"}
      ];
      state.data.dictionaries.programTypes = ["ППП", "КПК", "ПРО", "ДОП"];
      state.data.collections.trainingPlans = [
        {id:"r1", programId:"p", discipline:"Исходный модуль", theoryHours:10, practiceHours:20, totalHours:30},
        {id:"r2", programId:"p", discipline:"Практикум", theoryHours:20, practiceHours:250, totalHours:270}
      ];
      state.modal = {config:"programs", id:"p"};
      state.programCardTab = "trainingPlan";
      window.snapshot = () => JSON.stringify(state.data.collections);
      window.previewLayoutFromCard = async type => {
        const student = { id: "fixture", name: "Самылова Марина Викторовна", programId: program.id,
          program: program.name, group: "ИЛП3-612", educationType: type };
        program.type = type;
        const template = getEducationDocumentTemplateForRecord(student);
        const oldPrefix = type === "ППП" ? "Диплом" : type === "КПК" ? "Удостоверение" : "Сертификат";
        const migratedName = normalizeOrderDocumentFileNameTemplate({ id: template.id, fileNameTemplate: oldPrefix + "_#ФИО#_#РегНомер#" });
        if (migratedName !== template.fileNameTemplate) throw new Error("Старое имя не обновилось для " + type);
        const preview = requestGeneratedDocumentPreview, show = showGeneratedDocumentPreview;
        let name;
        try {
          requestGeneratedDocumentPreview = async request => ({ fileName: request.fileName, previewToken: "" });
          showGeneratedDocumentPreview = async (_, options) => { name = options.fileName; return false; };
          await downloadStudentDocumentFromTemplate({ ...template, previewBeforeGeneration: true, generationFormat: "pdf" },
            student, null, "Ошибка теста", { skipEmail: true, fieldValues: {}, sourceValues: {} });
          return name;
        } finally {
          requestGeneratedDocumentPreview = preview;
          showGeneratedDocumentPreview = show;
        }
      };
      document.getElementById("app").innerHTML = renderProgramModal(program);
      bindEvents();
    })();` });
    assert.deepEqual(errors, []);
    const before = await page.evaluate(() => snapshot());
    const button = page.locator('[data-action="preview-program-education-document"]');
    const add = page.locator('[data-action="add-program-training-plan-row"]');
    const row = page.locator("[data-program-training-plan-row]");
    await button.waitFor();
    assert.ok((await button.boundingBox()).x < (await add.boundingBox()).x);
    const preview = async () => {
      await button.click();
      const modal = page.locator("[data-generated-document-preview]");
      await modal.waitFor().catch(e => { throw Error(errors.join("\n") || e.message); });
      await modal.locator('[data-pdf-state="ready"]').waitFor();
      assert.equal(await modal.locator('[data-action="confirm-generated-document-preview"]').isVisible(), false);
      assert.equal(await modal.locator('[data-action="edit-generated-document-preview"]').isVisible(), false);
      await modal.locator('[data-action="cancel-generated-document-preview"]').click();
      await page.waitForFunction(() => !document.querySelector('[data-action="preview-program-education-document"]').disabled);
      assert.equal(cancelled.length, requests.length);
      assert.equal(await page.evaluate(() => snapshot()), before);
      const request = requests.at(-1);
      assert.equal(request.previewOnly, true);
      assert.equal(request.saveToYandexDisk, false);
      assert.equal(request.autoSaveLocal, false);
      assert.equal(request.documentKind, "education");
      return request;
    };
    await row.first().locator('[data-plan-field="discipline"]').fill("Новая дисциплина");
    await row.first().locator('[data-plan-field="practiceHours"]').fill("25");
    await row.first().locator('[data-action="move-program-training-plan-row"][data-direction="1"]').click();
    const request = await preview();
    const plan = "Практикум\t270\tЗачтено\nНовая дисциплина\t35\tЗачтено";
    assert.equal(request.sourceValues.УчебныйПлан, plan);
    assert.equal(request.fieldValues.УчебныйПлан, plan);
    assert.match(request.templatePath, /Диплом/);
    const bytes = fs.readFileSync(path.join(root, request.templatePath));
    const values = request.useCustomDocumentProperties
      ? server.applyCustomDocumentPropertyFormulas(bytes, request.fieldValues, request.sourceValues) : request.fieldValues;
    const doc = server.fillDocxMarkers(bytes, values);
    const xml = server.readDocxZipEntries(doc).find(entry => entry.name === "word/document.xml").content.toString();
    assert.match(xml, /Практикум[\s\S]+Новая дисциплина/);
    assert.doesNotMatch(xml, /Исходный модуль/);
    // Exercise switching and filtering without saving the program or selecting an unrelated student.
    await button.click();
    const modal = page.locator("[data-generated-document-preview]");
    const picker = modal.locator("[data-preview-student]");
    const search = modal.locator("[data-preview-student-search]");
    await picker.waitFor();
    assert.deepEqual(await picker.locator("option").evaluateAll(items => items.map(item => item.value)), ["", "s1", "s2"]);
    await search.fill("202");
    assert.equal(await picker.locator("option").count(), 2);
    const choose = async id => {
      const current = await modal.elementHandle();
      await picker.selectOption(id);
      await current.waitForElementState("hidden");
      await modal.locator('[data-pdf-state="ready"]').waitFor();
      assert.equal(await picker.inputValue(), id);
      return requests.at(-1);
    };
    const student = await choose("s2");
    assert.equal(student.fileName, "ДипломПП-ИЛП3-ТестоваМИ-макет.pdf");
    assert.equal(student.fieldValues.ФИО, "Тестова Мария Ивановна");
    assert.equal(student.sourceValues.РегНомер, "AB-202");
    assert.equal(student.sourceValues["Номер бланка"], "—");
    assert.equal(student.sourceValues["Дата начала обучения"], "—");
    assert.equal(student.sourceValues["Дата выдачи документа"], "15.11.2026");
    assert.equal(student.sourceValues.УчебныйПлан, plan);
    assert.equal(student.sourceValues["Оценка ИА"], "Отлично");
    assert.equal(student.previewOnly, true);
    assert.equal((await choose("s1")).fieldValues.ФИО, "Иванов Пётр Львович");
    assert.match((await choose("")).fieldValues.ФИО, /ОБРАЗЕЦ/);
    await modal.locator('[data-action="cancel-generated-document-preview"]').click();
    assert.equal(await page.evaluate(() => snapshot()), before);
    assert.equal(cancelled.length, requests.length);
    await page.setViewportSize({ width: 390, height: 800 });
    for (const control of [button, add]) {
      const box = await control.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
    }
    await page.evaluate(() => {
      document.querySelectorAll("[data-program-training-plan-row]").forEach(node => node.remove());
      document.querySelector('#recordForm [name="type"]').value = "КПК";
    });
    const empty = await preview();
    assert.equal(empty.sourceValues.УчебныйПлан, "");
    await page.evaluate(() => { window.denyStudents = true; });
    await button.click();
    assert.equal(await picker.isDisabled(), true);
    assert.equal(await picker.locator("option").count(), 1);
    await modal.locator('[data-action="cancel-generated-document-preview"]').click();
    assert.match(empty.templatePath, /Удостоверение/);
    for (const [type, prefix] of [["ППП","ДипломПП"], ["КПК","УдостПК"], ["ПРО","Сертификат"], ["ДОП","Сертификат"]]) {
      const name = await page.evaluate(type => window.previewLayoutFromCard(type), type);
      assert.deepEqual(errors, []);
      assert.equal(name, prefix + "-ИЛП3-СамыловаМВ-макет.pdf");
    }
    assert.deepEqual(errors, []);
    console.log("Program preview, draft order, hours, DOCX, empty plan, narrow screen, cleanup and no writes OK");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
