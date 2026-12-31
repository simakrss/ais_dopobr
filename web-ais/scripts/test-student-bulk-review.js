"use strict";
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const source = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8").replace(/\r\n/g, "\n");
const noop = () => {}, identity = x => x;
const rows = Array.from({length:42}, (_, i) => ({id:String(i), name:"Слушатель " + i, email:i + "@example.test"}));
function fixture(decision) {
  const calls = [];
  const c = vm.createContext({
    calls, state:{}, window:{AIS_DOCUMENT_WORKFLOW:{getGenerationDateValues:()=>({})}},
    createMailBatchId:()=>"batch", getStudentProgramTypeCode:()=>"ПРО",
    getStudentBulkDocumentTemplate:()=>({documentKind:"education",templatePath:"sample.docx",title:"Сертификат",previewBeforeGeneration:false}),
    getMissingStudentDocumentFields:()=>[], normalizeDocumentGenerationFormat:identity,
    normalizeDocumentEmailDeliveryMode:identity, getStudentBulkDocumentStorageRequest:()=>({}),
    persistStudentBulkChanges:noop, isChecked:Boolean, beginDocumentGeneration:noop, endDocumentGeneration:noop,
    throwIfDocumentGenerationCancelled:noop, getDocumentGenerationSignal:noop, setDocumentGenerationStatus:noop,
    awaitDocumentGenerationStage:(_,fn)=>fn(), evaluateContractTemplateFields:r=>({name:r.name}),
    collectContractTemplateSourceValues:()=>({}), ensureGeneratedDocumentFileName:identity,
    applyContractTemplateMarkers:(_,fields)=>fields.name+".pdf", resolveDocumentProcessingOrigin:noop,
    prepareStudentDocumentEmailRequest:(t,r)=>t.emailDeliveryMode==="off"?null:{recipient:r.email,subject:r.name,message:r.name,recipientMode:"student"},
    getAdditionalDocumentStorageRequests:()=>[], getOpenDocumentsLocally:noop,
    requestGeneratedDocumentPreview:async req=>{
      calls.push("preview:"+req.fileName);
      if(decision==="error")throw Error("Preview failed");
      return {previewToken:"sample",fileName:req.fileName};
    },
    showGeneratedDocumentPreview:async (_,o)=>{calls.push("document:"+o.bulkCount);return decision!=="cancelDoc";},
    showGeneratedDocumentEmailPreview:async (mail,o)=>{
      calls.push("letter:"+mail.subject);
      if(decision==="back" && calls.filter(s=>s.startsWith("letter")).length===1)return {backToDocument:true,emailRequest:mail};
      return decision==="cancelMail"?null:mail;
    },
    cancelGeneratedDocumentPreview:()=>calls.push("discard"),
    prepareDocumentStorageRequestForEmail:identity, documentProcessingApiUrl:identity,
    getDocumentGenerationRequestOptions:()=>({}),
    fetchWithTimeout:async (url,req)=>{
      calls.push(url.endsWith("finalize")?"finalize":"generate");
      return {response:{headers:{get:noop}},responseDetails:{fileName:"test.pdf",outputFormat:"pdf"},blob:{}};
    },
    studentCabinetProgramAllowed:()=>false, finishStudentDocumentGeneration:()=>({}),
    addAudit:noop, createStudentDocumentEmailAttachment:()=>({}),
    sendServerEmail:async mail=>{calls.push("send:"+mail.email);return true;}, markStudentEducationDocumentEmailSent:noop,
    studentCommunicationMessages:[], generateStudentCommunicationMessages:r=>({hello:r.name}),
    isWebinarEmail:email=>email.includes("@"),getSdoSettingValue:()=>"",todayIso:()=>"2026-12-18",
    acquireRecordLock:()=>true,releaseRecordLock:noop,createPortalPassword:()=>"fixture"
  });
  for (const name of ["replaceStudentBulkRecord","getRowsByIds","getStudentOrderDocumentRecords","runStudentBulkDocuments","downloadStudentDocumentFromTemplate","reviewStudentBulkEmail","runStudentBulkMessage","getStudentBulkPortalLogin","runStudentBulkPortalAccess"]) {
    const code = source.match(new RegExp("^  (?:async )?function "+name+"\\([\\s\\S]*?^  }","m"))[0];
    vm.runInContext(code,c);
  }
  return c;
}
function autofillFixture(decision) {
  const c = fixture(decision);
  const students = rows.map(r => ({ ...r }));
  const events = [], batches = [], progress = [];
  Object.assign(c, {
    state: { data: { collections: { students } } }, sharedStateRevision: 7,
    configs: { students: { title: "Слушатели" } },
    getRecordLockForEntity: noop,
    prepareStudentRecordForBulkDocument: (source, operation, date, orderNo) => {
      events.push("prepare:" + source.id);
      if (operation === "enrollmentOrder") return { ...source, enrollmentOrderNo: orderNo };
      return { ...source, number: 1 + Math.max(0, ...students.map(r => r.number || 0)) };
    },
    acquireRecordLock: (_, id) => { events.push("lock:" + id); return true; },
    releaseRecordLock: () => { events.push("release"); },
    addAudit: (action, area, name, info) => events.push(info.source + ":" + info.entityId),
    persistStudentBulkChanges: () => { events.push("persist"); return ""; },
    parseOrdersSdoDate: noop, getGeneratedNumberFromDataFormula: () => ({ value: "П-1" }),
    normalizeOrderDocumentNumber: identity, markStudentEventsCompleted: noop
  });
  for (const name of ["showGeneratedDocumentPreview", "showGeneratedDocumentEmailPreview"]) {
    const original = c[name];
    c[name] = async (...args) => {
      events.push(name);
      return original(...args);
    };
  }
  const send = c.sendServerEmail;
  c.sendServerEmail = async mail => {
    batches.push(mail.mailBatchId);
    events.push("send:" + mail.entityId);
    return send(mail);
  };
  const run = (operation = "education", mode = "student") => c.runStudentBulkDocuments(
    [...students], operation, "2026-12-18", true, "pdf", mode, step => progress.push(step)
  );
  return { c, students, events, batches, progress, run };
}
async function checkAutofill() {
  for (const decision of ["confirm", "cancelDoc", "cancelMail", "error", "back", "off"]) {
    const { c, students, events, batches, progress, run } = autofillFixture(decision);
    const result = await run("education", decision === "off" ? "off" : "student");
    const reviews = ["prepare:0"];
    if (decision !== "error") reviews.push("showGeneratedDocumentPreview");
    if (["confirm", "back", "cancelMail"].includes(decision)) reviews.push("showGeneratedDocumentEmailPreview");
    if (decision === "back") reviews.push("showGeneratedDocumentPreview", "showGeneratedDocumentEmailPreview");
    if (["error", "cancelDoc", "cancelMail"].includes(decision)) {
      assert.equal(result.cancelled, true);
      assert.deepEqual(events, reviews);
      assert.deepEqual(students, rows);
      assert.equal(c.calls.some(s => /^(finalize|generate|send)/.test(s)), false);
      continue;
    }
    assert.equal(result.success, 42, JSON.stringify(result.details));
    assert.deepEqual(events.slice(0, reviews.length + 2), [...reviews, "lock:0", "bulk-document-autofill:0"]);
    assert.deepEqual(events.filter(s => s.startsWith("prepare:")), rows.map(r => "prepare:" + r.id));
    assert.deepEqual(students.map(r => r.number), rows.map((r, i) => i + 1));
    assert.deepEqual(progress, Array.from({length:84}, (_, i) => i));
    assert.equal(events.filter(s => s === "release").length, 42);
    assert.deepEqual(batches, decision === "off" ? [] : rows.map(() => "batch"));
    assert.deepEqual(c.calls.filter(s => s.startsWith("send:")), decision === "off" ? [] : rows.map(r => "send:" + r.email));
  }
  const changed = autofillFixture("confirm");
  changed.c.showGeneratedDocumentEmailPreview = mail => {
    changed.students[0].name = "Новые данные";
    return mail;
  };
  assert.equal((await changed.run()).cancelled, true);
  assert.equal(changed.students[0].name, "Новые данные");
  assert.equal(changed.events.at(-1), "release");
  assert.equal(changed.c.calls.at(-1), "discard");
  const refreshed = autofillFixture("confirm");
  refreshed.c.showGeneratedDocumentEmailPreview = mail => {
    refreshed.students[1] = { ...refreshed.students[1], email: "updated@example.test" };
    return mail;
  };
  assert.equal((await refreshed.run()).success, 42);
  assert.ok(refreshed.c.calls.includes("send:updated@example.test"));
  assert.ok(!refreshed.c.calls.includes("send:" + rows[1].email));
  const locked = autofillFixture("cancelMail");
  locked.c.getRecordLockForEntity = (_, id) => id === "0" ? { ownedByClient: false } : null;
  assert.equal((await locked.run()).skipped, 1);
  assert.deepEqual(locked.events, ["prepare:1", "showGeneratedDocumentPreview", "showGeneratedDocumentEmailPreview"]);
  for (const mode of ["off", "student"]) {
    const { c, students, run } = autofillFixture("confirm");
    students[3].enrollmentOrderNo = "П-1";
    const sizes = [];
    c.evaluateContractTemplateFields = r => {
      sizes.push(c.getStudentOrderDocumentRecords(r, "enrollmentOrderNo").length);
      return { name: r.name };
    };
    const result = await run("enrollmentOrder", mode);
    assert.equal(result.success, 42, JSON.stringify(result.details));
    assert.deepEqual(sizes, [1, ...Array(mode === "off" ? 1 : 42).fill(42)]);
    assert.equal(c.calls.includes("finalize"), false);
    assert.equal(c.calls.filter(s => s === "discard").length, 1);
    assert.equal(c.calls.filter(s => s.startsWith("send:")).length, mode === "off" ? 0 : 42);
  }
}
(async()=>{
  await checkAutofill();
  for(const decision of ["confirm","cancelDoc","cancelMail","error","back","off"]){
    const c=fixture(decision);
    const result=await c.runStudentBulkDocuments(rows,"education","",false,"pdf",decision==="off"?"off":"student",noop);
    const {calls}=c;
    assert.equal(calls[0],"preview:Слушатель 0.pdf",JSON.stringify(result.details[0]));
    if(["cancelDoc","cancelMail","error"].includes(decision)){
      assert.equal(result.cancelled,true);
      assert.ok(!calls.some(s=>/^(send|generate|finalize)/.test(s)));
      continue;
    }
    assert.equal(result.success,42,JSON.stringify(result.details[0]));
    assert.equal(calls.filter(s=>s==="finalize").length,1);
    assert.equal(calls.filter(s=>s==="generate").length,41);
    assert.equal(calls.filter(s=>s==="document:42").length,decision==="back"?2:1);
    assert.deepEqual(calls.filter(s=>s.startsWith("send:")),decision==="off"?[]:rows.map(r=>"send:"+r.email));
    if(decision!=="off")assert.equal(calls[2],"letter:Слушатель 0");
  }
  const mixed=fixture("confirm");
  const mixedResult=await mixed.runStudentBulkDocuments([{...rows[0],email:""},...rows.slice(1)],"education","",false,"pdf","student",noop);
  assert.equal(mixedResult.skipped,1);
  assert.equal(mixed.calls[0],"preview:Слушатель 1.pdf");
  assert.equal(mixed.calls.filter(s=>s.startsWith("send:")).length,41);
  const c=fixture("confirm");
  await c.runStudentBulkMessage(rows,"hello",noop);
  assert.equal(c.calls[0].startsWith("letter:"),true);
  assert.equal(c.calls.length,43);
  const cancel=fixture("cancelMail");
  cancel.generateStudentCommunicationMessages=r=>({portalAccessMessage:r.name});
  assert.ok((await cancel.runStudentBulkPortalAccess(rows,"",noop)).cancelled);
  assert.equal(cancel.calls.length,1);
  console.log("Bulk review: single draft, sequential autofill, orders, 42 letters, back, cancellation, conflict and portal checks passed");
})().catch(err=>{console.error(err);process.exitCode=1;});
