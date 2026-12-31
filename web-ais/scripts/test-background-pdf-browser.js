"use strict";
// Local HTTPS fixture. Close the submitting context before starting LibreOffice;
// the PHP index and encrypted payloads are the only link between the two logins.
const assert=require("node:assert/strict"),path=require("node:path"),fs=require("node:fs");
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const app=require("../app-server"),{PDFDocument}=require("../vendor/pdf-lib.min.js");
const {call,sample,user,session,data,dispose}=require("./test-background-pdf");
const src=fs.readFileSync(path.join(__dirname,"../app.js"),"utf8");
const part=(start,end)=>src.slice(src.indexOf(start),src.indexOf(end,src.indexOf(start)+1));
const script=[
 'const APP_BASE_URL = new URL("/lms/",location.origin); const authenticatedUser={role:"manager"};',
 part("  function getCurrentAuthUser()", "  function getCurrentUserLogin()"),
 part("  function photoApiUrl(", "  function unavailableLocalDocumentServiceCapabilities"),
 part("  const activeDocumentGenerationTasks", "  function showDocumentGenerationNotice"),
 part("  function pdfInboxAvailable()", "  function renderProfileDialog()"),
 part("  function downloadBlob(", "  function getStudentAddressInput")
].join("\n");
async function makePdf() {
  const docx=app.buildDocxZip([
    {name:"[Content_Types].xml",content:'<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'},
    {name:"_rels/.rels",content:'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'},
    {name:"word/document.xml",content:'<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:sz w:val="48"/></w:rPr><w:t>AIS TEST 12345</w:t></w:r></w:p><w:p><w:r><w:t>23.09.2026</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>'}
  ]);
 return app.convertDocxBytesToPdfWithLibreOffice(docx);
}
async function run(){
 const browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL||undefined,headless:true});
 let submitted=0, generation, polls=0, pdf;
 async function login(sid,uid,width) {
  const ctx=await browser.newContext({acceptDownloads:true,viewport:{width,height:640}});
  const page=await ctx.newPage();
  page.setDefaultTimeout(7500);
  page.on("pageerror",err=>console.error(err.message));
  await page.route("**/*",route=>{
   const req=route.request(), url=new URL(req.url()), headers=req.headers();
   if(url.href==="https://lms.test/lms/") return route.fulfill({contentType:"text/html",body:"<!doctype html><html lang='ru'><body></body></html>"});
   if(!url.pathname.startsWith("/lms/api/contracts/"))return route.abort();
   const leaf=url.pathname.split("/").pop();
   if(leaf==="student-document" || leaf==="student-document-queue"){
    assert.equal(headers["x-ais-pdf-background"],"1");
    const id=headers["x-document-generation-id"];
    if(leaf==="student-document"){
     generation=id;submitted++;
     const item=call("submit",id,uid,sid,req.postData());
     return route.fulfill({status:202,headers:{"X-AIS-Document-Queue":"waiting"},json:{state:"waiting",background:true,position:item.position}});
    }
    polls++;assert.equal(id,generation);assert.equal(req.postData(),"{}");
    const info=call(pdf?"poll":"waiting",id,uid,sid);
    return route.fulfill({status:info.status,headers:info.headers,body:Buffer.from(info.body,"base64")});
   }
   if(leaf==="pdf-jobs")return route.fulfill({json:{items:call("list",generation,uid,sid)}});
   const info=call("get",leaf,uid,sid);assert.ok(info.body);
   return route.fulfill({status:200,headers:info.headers,body:Buffer.from(info.body,"base64")});
  });
  await page.goto("https://lms.test/lms/");
  await page.addStyleTag({path:path.join(__dirname,"../styles.css")});
  await page.addScriptTag({content:script});
  return page;
 }
 async function start(page){
  await page.evaluate(body=>{
    const id=beginDocumentGeneration("Тест");
    window.result=fetchWithTimeout(photoApiUrl("/api/contracts/student-document"),
      {method:"POST",body,...getDocumentGenerationRequestOptions(id,location.origin)},30000,
      "timeout",async r=>({status:r.status,size:(await r.blob()).size,token:r.headers.get("X-Document-Preview-Token")}));
  },sample);
 }
 try {
  const page=await login(session,user,370);
  await start(page);
  await page.getByText(/Вкладку можно закрыть/).waitFor();
  assert.equal(submitted,1);
  await page.context().close();
  assert.equal(call("list")[0].state,"waiting");
  const original=generation;
  pdf=await makePdf();
  assert.equal((await PDFDocument.load(pdf)).getPageCount(),1);
  assert.equal(call("render",original,user,session,pdf).rendered,true);
  const other=await login("fresh","other",380);
  await other.evaluate(()=>showPdfInbox());
  await other.getByText(/Пока нет документов/).waitFor();await other.context().close();
  const next=await login("fresh",user,320);
  await next.evaluate(()=>showPdfInbox());
  const button=next.getByRole("button",{name:"Скачать PDF"});
  await button.waitFor();
  for(const width of [320,390,1280]){
    await next.setViewportSize({width,height:680});
    assert.ok(await next.locator("dialog").evaluate(el=>el.clientWidth>=el.scrollWidth && el.getBoundingClientRect().right<=innerWidth));
  }
  const [file]=await Promise.all([next.waitForEvent("download"),button.click()]);
  assert.equal(file.suggestedFilename(),"Тестовый файл.pdf");
  assert.deepEqual(fs.readFileSync(await file.path()),pdf);
  await next.keyboard.press("Escape");await next.locator("dialog").waitFor({state:"detached"});
  await next.context().close();
  const same=await login("third",user,980);
  await start(same);
  await same.waitForFunction(()=>document.querySelector("[data-document-generation-status]").textContent.includes("Мои PDF"));
  call("render",generation,user,"third",pdf);
  const res=await same.evaluate(()=>window.result);
  assert.deepEqual(res,{status:200,size:pdf.length,token:"test-token"});
  assert.equal(submitted,2);assert.ok(polls>=2);
  console.log("Closed tab / real 1-page PDF / new login / download identical / 320-1280px / live preview OK",pdf.length);
 }finally{await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(dispose);
