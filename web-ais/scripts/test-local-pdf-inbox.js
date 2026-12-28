"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), crypto = require("node:crypto");
const vm = require("node:vm"), path = require("node:path"), os = require("node:os");
async function run() {
  const source = await fs.readFile(path.join(__dirname,"../app-server.js"),"utf8");
  const part = (from,to) => source.slice(source.indexOf(from),source.indexOf(to,source.indexOf(from)));
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"ais-pdf-test-"));
  const user = {role:"manager",id:"u1",authSessionKey:"one"};
  const doc = "/api/contracts/student-document", list = "/api/contracts/pdf-jobs";
  const pdf = Buffer.from("%PDF-test");
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  function server() {
    const ctx = {fs,path,crypto,Buffer,console,STORAGE_ROOT:root,setInterval:()=>({unref(){}}),
      isDatabaseDemoModeEnabled:()=>false,readJsonBody:async()=>({previewOnly:true}),
      safeDocumentFileName:()=>"test.pdf",CORS_HEADERS:{},
      runCancellableDocumentRequest:(req,res,user,op)=>op(),
      async handleContractDocument(req,res) {
        calls++;
        await gate;
        ctx.sendFile(res,200,pdf,"Проверка.pdf","application/pdf",{"X-Document-Preview-Token":"private"});
      }};
    vm.runInNewContext([
      part("function generatedDocumentPreviewOwner(","\n}").concat("\n}"),
      part("function sendJson(","function escapeXmlText(").split("function sendError(")[0],
      part("function sendError(","\n}").concat("\n}"),
      part("function sendFile(","function escapeXmlText("),
      part("const localPdfJobs =","async function handleContractDocument(")
    ].join("\n"),ctx);
    return ctx;
  }
  let ctx = server();
  const key = crypto.randomUUID();
  async function request(route,method="GET",who=user,id=key) {
    const req = {method,headers:{"x-ais-local-pdf":id,"x-document-generation-id":"document-"+key,"x-requested-with":"AIS-Web"}};
    const res = {writeHead(status,headers){this.status=status;this.headers=headers;},
      end(bytes){this.body=Buffer.isBuffer(bytes)?bytes:JSON.parse(bytes);}};
    await ctx.localPdfRequest(req,res,who,route);
    return res;
  }
  try {
    assert.equal((await request(list,"GET",{...user,role:"student"})).status,403);
    assert.equal((await request(doc,"POST")).status,202);
    await request(doc,"POST");
    await request(doc,"POST",user,crypto.randomUUID());
    const rows = (await request(list)).body.items;
    assert.equal(rows.length,2);
    const waiting = rows.find(row=>row.state==="waiting");
    const file = list+"/"+rows.find(row=>row.state==="running").id;
    assert.equal((await request(list+"/"+waiting.id,"DELETE",{...user,id:"u2"})).status,404);
    assert.equal((await request(list+"/"+waiting.id,"DELETE")).status,200);
    release();
    for(let i=0;i<100 && vm.runInNewContext("localPdfWorking",ctx);i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(calls,1);
    const ready = await request(doc+"-queue","POST");
    assert.equal(ready.headers["X-Document-Preview-Token"],"private");
    assert.deepEqual(ready.body,pdf);
    ctx = server();
    const next = {...user,authSessionKey:"two"};
    assert.equal((await request(doc+"-queue","POST",next)).status,404);
    assert.equal((await request(list,"GET",{...user,id:"u2"})).body.items.length,0);
    assert.equal((await request(file,"GET",{...user,id:"u2"})).status,404);
    const download = await request(file,"GET",next);
    assert.deepEqual(download.body,pdf);
    assert.equal(download.headers["X-Document-Preview-Token"],undefined);
    assert.equal((await request(list)).body.items.find(r=>r.state==="ready").name,"Проверка.pdf");
    await vm.runInNewContext("for (const job of localPdfJobs.values()) job.expiresAt = 0; cleanLocalPdfs()",ctx);
    assert.equal((await request(file)).status,404);
    assert.deepEqual(await fs.readdir(path.join(root,"local-pdf-inbox")),[]);
    console.log("Local PDF queue, cancellation, ownership, restart, download and expiration OK");
  } finally { await fs.rm(root,{recursive:true,force:true}); }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
