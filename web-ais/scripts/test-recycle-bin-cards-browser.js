"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = path.resolve(__dirname, "..");
const app = fs.readFileSync(path.join(root, "app.js"), "utf8");

(async () => {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.setDefaultTimeout(3000);
    page.on("pageerror", e => { errors.push(e.stack); console.error(e.stack); });
    page.on("dialog", async d => { errors.push(d.message()); await d.dismiss(); });
    await page.route("**/*", route => {
      if (route.request().url() === "https://fixture.test/") {
        return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="app"></div>' });
      }
      if (route.request().url() === "https://fixture.test/data/max-messenger-icon.png") return route.fulfill({ status: 204 });
      errors.push(route.request().url());
      return route.abort();
    });
    await page.goto("https://fixture.test/");
    await page.evaluate(() => {
      window.AIS_SEED = { meta: {}, collections: { programs: [], students: [], contracts: [], trainingPlans: [] }, dictionaries: {} };
    });
    await page.addStyleTag({ path: path.join(root, "styles.css") });
    await page.addScriptTag({ path: path.join(root, "document-workflow.js") });
    await page.addScriptTag({ content: app.split("  initializeApplication().catch(")[0] + `
      authenticatedUser = { login: "current-viewer", role: "manager" };
      const sample = {
        students: { name: "Иванова Анна Александровна", uid: "222", status: "Обучается", program: "Название программы (300 ч)",
          email: "student@example.test", password: "hidden-secret", portalAccessMessage: "Пароль hidden-secret",
          manager: "original-manager", studyForm: "Заочная", educationType: "ППП",
          directExpenses: [{ id: "e1", uid: "222", type: "Доставка", amount: 490 }] },
        contracts: { name: "Сотрудник", contractNo: "Д-12", password: "hidden-secret", portalCredentials: "hidden-secret" },
        programs: { name: "Курс с учебным планом", hours: 30, type: "КПК" },
        inventory: { itemType: "Бланки", balance: 12 },
        directExpenses: { amount: 501, note: "Такси" },
        generalExpenses: { counterparty: "Компания", amount: 502, description: "Печать" },
        trainingPlans: { discipline: "Тема", totalHours: 30 },
        webinars: { name: "Вебинар" },
        users: { name: "Пользователь", password: "hidden-secret" },
        documentTemplates: { title: "Заявление" }
      };
      const cols = state.data.collections;
      state.data.dictionaries.studyForms = ["Очная"];
      cols.programs = [{ id: "another", name: sample.students.program, type: "КПК" }];
      cols.students = [{ id: "s", name: "Действующая запись", passportNumber: "existing-secret" }];
      cols.trainingPlans = [{ id: "t", programId: "p", discipline: "Первая тема", theoryHours: 10, practiceHours: 20, totalHours: 30 }];
      cols.recycleBin = Object.entries(sample).map(([key, data]) => ({
        id: key, configId: key === "inventory" ? "" : key, collection: key,
        deletedBy: { name: "Администратор" }, deletedAt: "2026-12-29T10:00:00Z",
        record: { id: key[0], ...data },
        related: key === "students" ? { globalDirectExpenses: [
          { id: "e1", uid: "222", type: "Доставка", amount: 490 },
          { id: "e2", uid: "222", type: "Бланк", amount: 310 }
        ] } : {}
      }));
      state.view = "recycleBin";
      state.studentCardTab = "documents";
      state.programCardTab = "email";
      state.contractCardTab = "payment";
      window.snapshot = () => JSON.stringify([state.data, state.modal, state.cardWindow, state.cardSidePanelCollapsed,
        state.studentCardTab, state.programCardTab, state.contractCardTab, state.view]);
      document.getElementById("app").innerHTML = renderRecycleBin();
      bindEvents();
    })();` });
    assert.deepEqual(errors, []);
    const before = await page.evaluate(() => snapshot());
    const dialog = page.locator("dialog[data-deleted-view][open]");
    const check = async () => {
      assert.deepEqual(errors, []);
      assert.equal(await dialog.locator("#recordForm, [data-action], [type=submit], [draggable=true], [contenteditable=true], select:enabled").count(), 0);
      assert.equal(await dialog.locator("button:enabled:not([data-deleted-close], [data-deleted-tab], [data-deleted-panel], [data-deleted-columns])").count(), 0);
      assert.equal(await dialog.locator("input:enabled:not([readonly]), textarea:enabled:not([readonly])").count(), 0);
      assert.doesNotMatch(await dialog.innerHTML(), /hidden-secret|existing-secret|Действующая запись/);
      assert.ok(await page.evaluate(() => snapshot()) === before, "Изменилось состояние АИС");
      assert.ok(await dialog.locator(".modal").evaluate(card => card.scrollWidth <= card.clientWidth + 1), "Карточка шире окна");
      const rect = await dialog.locator("[data-deleted-close]").boundingBox();
      assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= page.viewportSize().width && rect.y >= 0,
        "Кнопка закрытия вне окна " + JSON.stringify(rect));
    };
    for (const width of [1280, 768, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 800 });
      const keys = await page.locator("[data-view-deleted]").evaluateAll(list => list.map(b => b.dataset.viewDeleted));
      assert.equal(keys.length, 10);
      for (const key of keys) {
        await page.locator('[data-view-deleted="' + key + '"]').click();
        await dialog.waitFor();
        await check();
        const tabs = await dialog.locator("[data-deleted-tab]").evaluateAll(list => list.map(b => b.dataset.deletedTab));
        console.log(width, key, tabs.join(","));
        if (key === "students") {
          assert.equal(await dialog.locator('[name="name"]').first().inputValue(), "Иванова Анна Александровна");
          assert.equal(await dialog.locator('[name="manager"]').inputValue(), "original-manager");
          assert.equal(await dialog.locator('[name="studyForm"]').inputValue(), "Заочная");
          assert.equal(await dialog.locator('[name="educationType"]').inputValue(), "ППП");
          assert.ok(tabs.includes("documents") && tabs.includes("income") && tabs.includes("ordersSdo"));
          await dialog.locator("[data-deleted-panel]").click();
          await dialog.locator("[data-deleted-panel]").click();
        }
        if (key === "contracts") assert.ok(tabs.includes("contract") && tabs.includes("payment"));
        if (key === "programs") assert.ok(tabs.includes("trainingPlan"));
        if (key === "inventory") assert.equal(await dialog.locator('[name="balance"]').inputValue(), "12");
        if (key === "generalExpenses") assert.equal(await dialog.locator('[name="amount"]').inputValue(), "502");
        for (const tab of tabs) {
          const button = dialog.locator('[data-deleted-tab="' + tab + '"]');
          await button.click();
          assert.equal(await button.getAttribute("aria-selected"), "true");
          if (tab === "income") assert.match(await dialog.locator("[data-student-finance-expenses]").textContent(), /800/);
          if (tab === "trainingPlan") {
            assert.equal(await dialog.locator('[data-plan-field="discipline"]').first().inputValue(), "Первая тема");
            await dialog.locator("[data-deleted-columns]").click();
          }
          await check();
        }
        if (tabs.length) {
          await dialog.locator("[data-deleted-tab]").last().press("ArrowRight");
          assert.equal(await dialog.locator("[data-deleted-tab]").first().getAttribute("aria-selected"), "true");
        }
        if (width === 320) await dialog.locator("[data-deleted-close]").click();
        else await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        assert.equal(await page.evaluate(() => snapshot()), before);
      }
    }
    assert.deepEqual(errors, []);
    console.log("Recycle bin card previews passed.");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
