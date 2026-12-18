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
  for (const name of ["runStudentBulkDocuments","downloadStudentDocumentFromTemplate","reviewStudentBulkEmail","runStudentBulkMessage","getStudentBulkPortalLogin","runStudentBulkPortalAccess"]) {
    const code = source.match(new RegExp("^  (?:async )?function "+name+"\\([\\s\\S]*?^  }","m"))[0];
    vm.runInContext(code,c);
  }
  return c;
}
(async()=>{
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
  console.log("Bulk review: 42 personalized letters, back, cancel, error, document-only and portal checks passed");
})().catch(err=>{console.error(err);process.exitCode=1;});
