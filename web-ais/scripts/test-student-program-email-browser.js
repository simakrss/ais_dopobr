"use strict";
// Real client templates and dialogs, with synthetic records and no network, storage or SMTP.
const root = require('node:path').resolve(__dirname, '..');
const fs=require('fs'),assert=require('node:assert/strict'),{chromium}=require('playwright');
const source=fs.readFileSync(root+'/app.js','utf8').replaceAll('\r\n','\n');
(async() => {
 const browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL || undefined, headless:true});try{
 const page=await browser.newPage({viewport:{width:1250,height:800}});
 page.setDefaultTimeout(6000);
 const errors=[];
 page.on('console',m => {if(m.type()==='error')console.log(m.text().slice(0,260))});
 page.on('pageerror',e => {errors.push(e.message);console.log(e.stack)});
 page.on('dialog',async d => {console.log('dialog',d.message());errors.push(d.message());
 await d.dismiss()});
 await page.route('**/*',route => route.request().url()==='https://fixture.test/'?route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ru"><body><div id="app"></div></body></html>'}):route.abort());
 await page.goto('https://fixture.test/');
 await page.evaluate(() => {window.AIS_SEED={meta:{},collections:{programs:[],students:[],trainingPlans:[],contracts:[]},dictionaries:{}}});
 await page.addStyleTag({path:root+'/styles.css'});
 await page.addScriptTag({path:root+'/document-workflow.js'});
 await page.addScriptTag({content:source.split('  initializeApplication().catch(')[0]+`
   canAccessView = view => view !== "students" || !window.denyStudents;
   window.sent=[];window.saved=[];
   saveStudentProgramMessage = async (...args) => {saved.push(args);};
   sendServerEmail = async mail => {sent.push(mail);return true;};
   getStudentBulkDocumentTemplate = () => ({...getProgramEducationDocumentTemplate({type:"ПРО"}),documentKind:"education",title:"Сертификат",templatePath:"sample.docx",emailSubjectTemplate:"Сертификат #Прогр обуч факт#",emailMessageTemplate:"Здравствуйте, [ФИО]"});
   getMissingStudentDocumentFields = () => [];
   getStudentBulkDocumentStorageRequest = () => ({});
   getAdditionalDocumentStorageRequests = () => [];
   persistStudentBulkChanges = async () => "";
   resolveDocumentProcessingOrigin = async () => location.origin;
   requestGeneratedDocumentPreview = async req => ({previewToken:"sample",fileName:req.fileName});
   showGeneratedDocumentPreview = async () => true;
   cancelGeneratedDocumentPreview = async () => {};
   fetchWithTimeout = async () => ({response:{headers:{get:() => null}},responseDetails:{fileName:"test.pdf",outputFormat:"pdf"},blob:{}});
   finishStudentDocumentGeneration = async () => ({});
   createStudentDocumentEmailAttachment = async () => ({});
   addAudit = markStudentEducationDocumentEmailSent = markStudentEventsCompleted = () => {};
   acquireRecordLock = async () => true;
   releaseRecordLock = async () => {};
   window.testApp = {
     state, configs, runStudentBulkDocuments, runStudentBulkPortalAccess, runStudentBulkMessage,
     renderProgramModal, renderStudentProgramLine, bindDocumentEmailTemplateEditors,
     viewStudentProgram, switchProgramTab, previewProgramEmail, getProgramEducationDocumentTemplate
   };
 })();`});
 assert.deepEqual(errors,[]);
 await page.evaluate(() => {
 const t=testApp;
 const program={id:"p",type:"ПРО",name:"Тестовый вебинар",hours:2,emailMessageTemplate:"<p>#ФИО#, ваш курс #Прогр обуч факт#</p>"};
 t.state.data.collections.programs=[program];
 t.program=program;
 t.state.modal={config:"students",id:"s"};
 });
 const act=name => page.locator('[data-action="'+name+'"]');

// A single approved edit must be rendered with the fields of each subsequent recipient.
const startBatch = async mode =>  page.evaluate(mode => {
 const t=testApp;
 window.sent=[];window.saved=[];
 t.state.data.collections.students=[{id:"s1",name:"Тестов Иван Иванович",program:t.program.name,email:"one@example.test",login:"login1",password:"101010",diplomaIssueDate:"2026-12-01"},{id:"s2",name:"Другая Анна Олеговна",program:"Другая программа",email:"two@example.test",login:"login2",password:"202020",diplomaIssueDate:"2026-12-02"}];
 const rows=t.state.data.collections.students;
 const noop=() => {};
 window.running=(mode==="credentials"?t.runStudentBulkPortalAccess(rows,"2026-12-18",noop):mode==="letter"?t.runStudentBulkMessage(rows,"note1",noop):t.runStudentBulkDocuments(rows,"education","",false,"pdf","student",noop)).then(r => {if(r.failed||r.skipped)console.error(JSON.stringify(r.details));return r;});
},mode);
const subject=page.locator("[data-generated-document-email-subject-input]");
const message=page.locator("[data-generated-document-email-message-input]");
const confirm=act("confirm-generated-document-email-preview");
for(const decision of ["save","discard","subject"]){
 await startBatch("doc");
 await act("edit-generated-document-email").click();
 assert.equal(await message.inputValue(),"<p>#ФИО#, ваш курс #Прогр обуч факт#</p>");
 await subject.fill("Готово #ФИО# [Прогр обуч факт]");
 const text="<p>Добрый день, #ФИО#! Ваш курс [Прогр обуч факт] от {Дата выдачи}.</p>";
 if(decision!=="subject")await message.fill(text);
 await act("back-generated-document-email-preview").click();
 await subject.waitFor({state:"visible"});
 assert.equal(await subject.inputValue(),"Готово #ФИО# [Прогр обуч факт]");
 await act("apply-generated-document-email").click();
 assert.match(await page.locator("[data-generated-document-email-subject]").innerText(),/Иван Иванович/);
 await confirm.click();
 if(decision!=="subject"){
   assert.ok((await page.locator("[data-unsaved-changes-dialog]").innerText()).includes("Тестовый вебинар"));
   await act("cancel-unsaved-changes").click();
   assert.equal(await page.evaluate(() => sent.length),0);
   await confirm.click();
   await act(decision+"-unsaved-changes").click();
 }
 const result=await page.evaluate(() => running);
 assert.equal(result.success,2,JSON.stringify(result.details));
 const [mail,updates]=await page.evaluate(() => [sent,saved]);
 assert.equal(updates.length,decision==="save"?1:0);
 if(decision==="save")assert.deepEqual(updates[0].slice(0,3),["p","emailMessageTemplate",text]);
 assert.equal(mail[0].subject,"Готово Тестов Иван Иванович Тестовый вебинар");
 assert.equal(mail[1].subject,"Готово Другая Анна Олеговна Другая программа");
 assert.equal(mail[1].message,decision==="subject"?"Здравствуйте, Другая Анна Олеговна":"<p>Добрый день, Другая Анна Олеговна! Ваш курс Другая программа от 02.12.2026.</p>");
 assert.equal(mail[0].email,"one@example.test");
 assert.equal(mail[1].email,"two@example.test");
 console.log("document",decision,"OK");
}
for (const mode of ["letter","credentials"]){
 await startBatch(mode);
 await act("edit-generated-document-email").click();
 await subject.fill("Новое письмо {ФИОКарточки}");
 await message.fill("Общий текст: {ФИОКарточки} {ПрограммаКарточки} {ЛогинКарточки} {ПарольКарточки}");
 await confirm.click();
 const result=await page.evaluate(() => running);
 assert.equal(result.success,2,JSON.stringify(result.details));
 const mail=await page.evaluate(() => sent);
 assert.equal(mail[1].subject,"Новое письмо Другая Анна Олеговна");
 assert.match(mail[1].message,/Общий текст: Другая Анна Олеговна Другая программа login2 202020/);
 assert.doesNotMatch(mail[1].message,/Иван|101010|login1/);
 console.log(mode,"OK");
}

// Inspect a program from the student card, then preview unsaved content in its editor.
for(const width of [1250,375]) {
 await page.setViewportSize({width,height:800});
 await page.evaluate(() => {
 const t=testApp;
 t.program.shortName="Короткое";
 const template=t.getProgramEducationDocumentTemplate(t.program);
 t.state.data.dictionaries.documentTemplates=[{...template,emailSubjectTemplate:"Сертификат #ФИО#"}];
 t.state.data.collections.students=[
  {id:"s1",uid:"11",name:"Тестов Иван Иванович",program:t.program.name,email:"one@example.test",diplomaIssueDate:"2026-12-01"},
  {id:"s2",uid:"22",name:"Другая Анна Олеговна",program:"Короткое",email:"two@example.test",diplomaIssueDate:"2026-12-02"},
  {id:"s3",uid:"33",name:"Тестов Иван Иванович",programId:"p",program:"Старое",diplomaIssueDate:"2026-11-30"},
  {id:"x",name:"Чужой",programId:"other",program:t.program.name},
  ...Array.from({length:9},(_,i)=>({id:"extra"+i,name:"Слушатель "+i,programId:"p"}))
 ];
 t.state.modal={config:"students",id:"s1"};
 const item=k => t.configs.students.fields.find(i => i.key===k);
 document.querySelector("#app").innerHTML='<form class="student-main-tab" id="recordForm"><input name="draft" value="черновик">'+t.renderStudentProgramLine(item("program"),item("internship"),{program:t.program.name})+'</form>';
 const b=document.querySelector('[data-action="view-student-program"]'); b.onclick=() => t.viewStudentProgram(b);
 });
 assert.ok(await page.locator('.student-program-link-row').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
 await act('view-student-program').click();
 assert.equal(await page.locator('#recordForm').count(),1);
 assert.equal(await page.locator('[data-student-program-view] input[name="name"]').inputValue(),"Тестовый вебинар");
 assert.ok(!await page.locator('[data-student-program-view] input[name="name"]').isEditable());
 await page.locator('[data-program-tab="email"]').click();
 const b=page.locator('[data-preview-program-email]');
 await b.scrollIntoViewIfNeeded();
 assert.ok(await page.locator(".program-modal").evaluate(e => e.scrollWidth <= e.clientWidth + 1));
 await b.click();
 const preview=page.locator('[data-generated-document-email-preview]'); await preview.waitFor();
 assert.equal(await preview.locator('[data-action="confirm-generated-document-email-preview"]').count(),0);
 const select=page.locator("[data-preview-student]");
 const search=page.locator("[data-preview-student-search]");
 const iframe=page.frameLocator('[data-generated-document-email-frame]').locator('body');
 assert.equal(await select.inputValue(),"s1");
 assert.equal(await select.locator("option").count(),13);
 assert.doesNotMatch(await select.innerText(),/Чужой/);
 assert.ok(await preview.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
 assert.match(await iframe.innerText(),/Тестов Иван Иванович/);
 await select.selectOption("");
 await iframe.filter({hasText:"Иванова Анна Сергеевна"}).waitFor();
 const body=await iframe.innerText();

 assert.ok(body.includes("Иванова Анна Сергеевна"));
 assert.ok(body.includes("Тестовый вебинар"));
 await act('cancel-generated-document-email-preview').last().click();
 await page.locator('[data-close-program-view]').click();
 assert.equal(await page.locator('[name="draft"]').inputValue(),"черновик");
 await page.evaluate(() => {
 const t=testApp;t.state.modal={config:"programs",id:"p"};
 document.querySelector("#app").innerHTML=t.renderProgramModal(t.program);
 t.bindDocumentEmailTemplateEditors();t.switchProgramTab("email");
 document.querySelector('[data-preview-program-email]').onclick=e => t.previewProgramEmail(e.target.closest("form"));
 });
 await page.locator('[data-program-email-editor]').fill('<p>Новый текст #ФИО#, #Прогр обуч факт# от #Дата выдачи#</p>');
 await page.locator('[data-preview-program-email]').click();
 assert.match(await iframe.innerText(),/Новый текст Иванова Анна Сергеевна/);
 await search.fill("two@");
 assert.equal(await select.locator("option").count(),2);
 await select.selectOption("s2");
 await iframe.filter({hasText:"Другая Анна Олеговна"}).waitFor();
 assert.match(await iframe.innerText(),/Новый текст Другая Анна Олеговна.*02\.12\.2026/);
 assert.match(await preview.locator('[data-generated-document-email-subject]').innerText(),/Сертификат Другая Анна Олеговна/);
 await search.fill("[33]");
 assert.equal(await select.inputValue(),"");
 assert.match(await select.innerText(),/Email не указан/);
 await select.selectOption("s3");
 await iframe.filter({hasText:"30.11.2026"}).waitFor();
 assert.doesNotMatch(await iframe.innerText(),/Олеговна/);
 await search.fill("ТЕСТОВ");
 assert.equal(await select.locator("option").count(),3);
 assert.equal(await select.inputValue(),"s3");
 await search.fill("none");
 assert.equal(await select.inputValue(),"");
 assert.match(await select.innerText(),/не найдены/);
 await act('cancel-generated-document-email-preview').last().click();
 assert.ok((await page.locator('[data-program-email-editor]').innerText()).includes("Новый текст"));
 assert.ok(!await page.evaluate(() => testApp.program.emailMessageTemplate.includes("Новый текст")));
 await page.evaluate(()=>{window.denyStudents=true;});
 await b.click();
 assert.ok(await select.isDisabled());
 assert.equal(await select.locator("option").count(),1);
 assert.match(await iframe.innerText(),/Иванова Анна Сергеевна/);
 await act('cancel-generated-document-email-preview').last().click();
 await page.evaluate(()=>{window.denyStudents=false;});
}
 assert.deepEqual(errors,[]);
 console.log('Program preview and unsaved draft checks passed');
 }finally{await browser.close()}
})().catch(e => {console.error(e);process.exitCode=1;});
