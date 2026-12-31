"use strict";
// Exercise the real workbook parser, settings, and unsaved employee card with synthetic data.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const XLSX = require("../vendor/sheetjs/xlsx.full.min.js");
const { parsePartnerApplications } = require("../app-server.js");
const root = path.resolve(__dirname, "..");
const headers = ["Внесено в реестр", "Отметка времени", "Ваше ФИО", "Место проживания",
  "Мобильный телефон (желательно с WhatsApp)", "Адрес электронной почты",
  "Возможные направления сотрудничества", "Дополнительные сведения о себе",
  "Согласие на обработку персональных данных"];
const rows = [
  headers,
  [true, "02.02.2025 13:15", "Внесённый Пётр", "Казань", "123", "old@example.test", "", "", "Да"],
  [false, "18.12.2026 10:11", "Новый Иван Петрович", "Москва", "+7 (900) 000-00-01", "new@example.test",
    "Обучение", "Строка 1,\nСтрока 2", "Даю согласие"],
  [false, "18.12.2026 09:11", "В базе", "", "8 900 000-00-02", "", "", "", "Даю согласие"],
  [false, "18.12.2026 09:12", "Заявка <b>тест</b>", "", "", "DuP@example.test", "", "", "Даю согласие"],
  [false, "19.12.2026 12:00", "Отказ", "", "", "no@example.test", "", "", "Не даю согласие"]
];
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["other"]]), "Notes");
const sheet = XLSX.utils.aoa_to_sheet(rows);
XLSX.utils.book_append_sheet(wb, sheet, "Ответы на форму (1)");
const data = parsePartnerApplications(XLSX.write(wb, {type:"buffer", bookType:"xlsx"}));
const csv = Buffer.from(XLSX.utils.sheet_to_csv(sheet));
assert.equal(data.skipped, 1);
assert.equal(data.applications.length, 4);
assert.ok(data.applications.at(-1).registered);
assert.equal(data.applications[0].name, "Новый Иван Петрович");
assert.deepEqual(parsePartnerApplications(csv), data);
assert.throws(() => parsePartnerApplications(Buffer.from("invalid,header\ninvalid,user")));
const app = fs.readFileSync(path.join(root,"app.js"), "utf8").replaceAll("\r\n","\n");
(async () => {
  const browser = await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL || undefined, headless:true});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4500);
    const errors = [];
    page.on("pageerror", e => { errors.push(e.message); console.error(e.stack); });
    const decisions = [];
    page.on("dialog", async d => { decisions.push(d.message()); await d.dismiss(); });
    await page.route("**/*", route => {
      const req = route.request();
      if (req.url() === "https://fixture.test/") return route.fulfill({contentType:"text/html", body:'<!doctype html><html lang="ru"><body><div id="app"></div></body></html>'});
      if (req.url() === "https://fixture.test/api/admin/partner-registry") {
        assert.equal(req.method(),"POST");
        const action = req.postDataJSON().action;
        return route.fulfill({ json: action === "setup" ? {script:"function setupTest(){}"}
          : {connected:true,lastSeen:Date.now(),unresolved:1} });
      }
      if (req.url() !== "https://fixture.test/api/contracts/partner-applications") return route.abort();
      assert.equal(req.method(),"POST");
      const q = req.postDataJSON();
      const parsed = q.source === "file" ? parsePartnerApplications(Buffer.from(q.base64, "base64")) : data;
      return route.fulfill({json:q.checkOnly ? {count:parsed.applications.length,skipped:parsed.skipped} : parsed});
    });
    await page.goto("https://fixture.test/");
    await page.evaluate(() => {
      Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.copied=text;}}});
      window.AIS_SEED = {meta:{},collections:{programs:[],students:[],trainingPlans:[],contracts:[]},dictionaries:{}};
    });
    await page.addStyleTag({path:path.join(root,"styles.css")});
    await page.addScriptTag({path:path.join(root,"document-workflow.js")});
    await page.addScriptTag({content:app.split("  initializeApplication().catch(")[0]+`
      state.data.collections.contracts = [{id:"existing",email:"dup@example.test",phone:"+79000000002",name:"Совпадение"}];
      state.data.dictionaries.contractTypes=["Сотрудники","Партнеры"];
      persist = render = addAudit = () => {};
      bindShiftDragRequirement();
      window.fixture = {
        templates(employee) {
          state.tabOrders=loadTabOrders();
          const messages=employee?employeeCommunicationMessages:studentCommunicationMessages;
          document.querySelector("#app").innerHTML=renderCommunicationTemplateAudienceForm({
            audience:employee?"employees":"students",messages,active:true,templateFields:[],
            descriptions:messages.map(item=>"Описание "+item.key),templates:messages.map(item=>"Текст "+item.key)
          });
          bindMessageOrdering();
          bindCommunicationTemplateDragAndDrop();
          annotateShiftRequiredDraggableElements();
          window.snapshot=()=>captureSettingsFormSnapshot(document.querySelector(".communication-template-form"));
          window.collect=()=>collectCommunicationTemplateFormDraft(document.querySelector(".communication-template-form"));
        },
        messages(employee) {
          state.tabOrders=loadTabOrders();
          const fields=studentCommunicationMessages.filter(item=>item.showInCommunications!==false);
          const content=employee ? renderContractCommunicationMessages({message5:"Свой текст"})
            : renderStudentCommunicationMessages({fields},{note2:"Свой текст"});
          document.querySelector("#app").innerHTML='<form id="recordForm">'+content+'</form>';
          bindMessageOrdering();
          annotateShiftRequiredDraggableElements();
          window.snapshot=()=>captureFormSnapshot(document.querySelector("#recordForm"));
        },
        state, settings() {
          document.querySelector("#app").innerHTML=renderPartnerProgramSettingsDictionary();
          const form = document.querySelector(".partner-program-settings");
          bindPartnerImportSettings(form);
          form.onsubmit=savePartnerProgramSettingsDraft;
        },
        edit() {
          state.modal={config:"contracts",id:"",draft:{note:"Заметка",position:"Автор"}};
          const el=document.querySelector("#app");
          el.innerHTML=renderContractModal(state.modal.draft);
          el.querySelector("[data-action='open-partner-applications']").onclick=openPartnerApplications;
        }
      };
    })();`});
    const open = page.locator('[data-action="open-partner-applications"]');
    const picker = page.locator(".partner-import-dialog");
    const items = picker.locator("[data-partner-index]");
    for (const width of [1250,375]) {
      await page.setViewportSize({width,height:800});
      await page.evaluate(()=>fixture.settings());
      await page.locator("[data-partner-registry] summary").click();
      await page.locator("[data-partner-registry-status]").filter({hasText:"Ожидают подтверждения: 1"}).waitFor();
      await page.locator('[data-registry-action="setup"]').click();
      await page.locator("[data-partner-registry-status]").filter({hasText:"Скрипт скопирован"}).waitFor();
      assert.equal(await page.evaluate(()=>window.copied),"function setupTest(){}");
      await page.locator("[data-check-partner-source]").click();
      await page.locator("[data-partner-source-status]").filter({hasText:"таблице: 4"}).waitFor();
      assert.ok(await page.locator(".partner-import-settings").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await page.evaluate(()=>fixture.edit());
      const cards = page.locator(".contract-messages-section .communication-message-card");
      assert.deepEqual(await cards.locator("textarea").evaluateAll(nodes=>nodes.map(el=>el.name)),
        [1,5,2,3,4,6,7,8,9].map(n=>"message"+n));
      assert.equal(await cards.nth(1).locator("strong").innerText(),"Сообщение 2");
      assert.equal(await cards.nth(1).locator('[data-action="copy-communication-message"]').getAttribute("data-message-key"),"message5");
      await open.click();
      await items.first().waitFor();
      assert.ok(await picker.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      assert.equal(await items.count(),1);
      await picker.locator("[data-show-entered]").check();
      assert.equal(await items.count(),4);
      assert.equal(await items.locator("b").count(),0);
      await items.last().click();
      assert.ok(await picker.isVisible());
      await picker.locator("[type=search]").fill("89000000001");
      assert.equal(await items.count(),1);
      await items.first().click();
      assert.equal(await picker.count(),0);
      const draft=await page.evaluate(()=>fixture.state.modal.draft);
      assert.equal(draft.partnerApplicationKey,data.applications[0].registryKey);
      assert.match(draft.partnerApplicationKey,/^[a-f0-9]{64}$/);
      assert.equal(draft.name,"Новый Иван Петрович");
      assert.equal(draft.email,"new@example.test");
      assert.equal(draft.section,"ПАРТНЕРСКАЯ ПРОГРАММА");
      assert.equal(draft.position,"Автор");
      assert.match(draft.note,/Заметка[\s\S]+18.12.2026 10:11[\s\S]+Москва[\s\S]+Обучение[\s\S]+Строка 2/);
      assert.equal(await page.evaluate(()=>fixture.state.data.collections.contracts.length),1);
    }
    await page.evaluate(()=>fixture.settings());
    await page.selectOption("[name=partnerImportSource]","file");
    await page.uncheck("[name=partnerImportIncludeNotes]");
    await page.uncheck("[name=partnerImportHideRegistered]");
    await page.locator(".partner-program-settings [type=submit]").click();
    assert.deepEqual(await page.evaluate(()=>fixture.state.data.meta.partnerImportSettings),
      {source:"file",includeNotes:false,hideRegistered:false});
    await page.evaluate(()=>fixture.edit());
    await open.click();
    assert.equal(await picker.locator("[data-partner-refresh]").count(),0);
    await picker.locator("[type=file]").setInputFiles({name:"Google.csv",mimeType:"text/csv",buffer:csv});
    await items.first().waitFor();
    assert.equal(await items.count(),4);
    await items.first().click();
    assert.equal(await page.evaluate(()=>fixture.state.modal.draft.note),"Заметка");
    await page.setViewportSize({width:1150,height:900});
    for(const employee of [true,false]){
      await page.evaluate(flag=>fixture.messages(flag),employee);
      const cards=page.locator(".communication-message-card");
      const initial=await page.evaluate(()=>snapshot());
      const key=employee?"message5":"note2";
      const move=async (from,to)=>cards.nth(from).locator("[data-message-handle]").dragTo(cards.nth(to).locator("textarea"));
      await move(1,4);
      assert.equal(await cards.nth(4).locator("textarea").getAttribute("name"),key);
      assert.equal(await cards.nth(4).locator("strong").innerText(),"Сообщение 5");
      assert.equal(await page.evaluate(()=>snapshot()),initial);
      await page.evaluate(flag=>fixture.messages(flag),employee);
      assert.equal(await cards.nth(4).locator("textarea").inputValue(),"Свой текст");
      await cards.nth(4).locator("textarea").evaluate(el=>{el.readOnly=false;el.value="Черновик";});
      await move(4,0);
      assert.equal(await cards.first().locator("textarea").inputValue(),"Черновик");
      assert.notEqual(await page.evaluate(()=>snapshot()),initial);
      assert.equal(await cards.first().locator('[data-action="copy-communication-message"]').getAttribute("data-message-key"),key);
      assert.equal(await cards.first().locator(".communication-message-menu").getAttribute("aria-label"),"Действия для сообщения 1");
    }
    await page.evaluate(()=>fixture.messages(true));
    assert.equal(await page.locator(".communication-message-card textarea").first().getAttribute("name"),"message5");
    for(const employee of [true,false]){
      const key=employee?"message5":"note2";
      const index=employee?4:1;
      await page.evaluate(flag=>fixture.templates(flag),employee);
      const templates=page.locator(".communication-template-item");
      assert.equal(await templates.first().getAttribute("data-message-id"),key);
      if(!employee) assert.equal(await templates.last().locator("[data-message-handle]").count(),0);
      const before=await page.evaluate(()=>snapshot());
      await templates.first().locator("[data-message-handle]").dragTo(templates.nth(1).locator("[data-template-editor]"));
      assert.equal(await templates.nth(1).getAttribute("data-message-id"),key);
      assert.equal(await templates.nth(1).locator("strong").innerText(),"Сообщение 2");
      assert.equal(await page.evaluate(()=>snapshot()),before);
      await templates.nth(1).locator("[data-template-editor]").fill("Черновик шаблона");
      await templates.nth(1).locator("[data-message-handle]").dragTo(templates.nth(2).locator("[data-message-handle]"));
      assert.notEqual(await page.evaluate(()=>snapshot()),before);
      await page.evaluate(()=>collect());
      const dict=await page.evaluate(()=>fixture.state.data.dictionaries);
      assert.equal(dict[employee?"employeeCommunicationTemplates":"communicationTemplates"][index],"Черновик шаблона");
      await page.evaluate(flag=>fixture.messages(flag),employee);
      const third=page.locator(".communication-message-card").nth(2);
      assert.equal(await third.locator("textarea").getAttribute("name"),key);
      assert.equal(await third.locator("strong").innerText(),"Сообщение 3");
      assert.equal(await third.locator(".communication-message-head span").innerText(),"Описание "+key);
    }
    assert.equal(decisions.length,2);
    assert.deepEqual(errors,[]);
    console.log("Partner import OK: XLSX, CSV, settings, search, duplicate checks, unsaved card, desktop and mobile.");
  } finally { await browser.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
