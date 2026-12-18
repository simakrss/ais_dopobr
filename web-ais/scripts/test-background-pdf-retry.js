"use strict";
// Tests use a memory-only policy and synthetic data, even when run on SERVER.
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const {spawn}=require("node:child_process");
const {data,call,dispose,sample,user,session}=require("./test-background-pdf");
const relay=require("../document-relay");
const root=path.resolve(__dirname,"..");
const php=process.env.PHP_BINARY||"php";
const src=fs.readFileSync(path.join(root,"app-server.js"),"utf8");
const deferred=vm.runInNewContext(src.slice(src.indexOf("function documentRelayDiagnostics("),src.indexOf("async function handleContractDocument("))+
  "\nsendDeferredDocument",{sendJson:(_,status,_body,headers)=>({status,headers})});
async function rejection(step,status,shouldWait,options={}) {
  const calls=[];
  const client=relay.createClient("a".repeat(64),{
    networkPolicy:relay.createNetworkPolicy({platform:"linux"}),
    fetch:async url=>{
      const action=new URL(url).searchParams.get("action");
      calls.push(action);
      if(action!==step) return new Response('{"ok":true}');
      if(!status)throw Object.assign(new TypeError("fetch failed"),{cause:{code:"ECONNRESET"}});
      return new Response(options.html?"Busy":'{"message":"test"}',{status,headers:{"retry-after":"182"}});
    }
  });
  const e=await client.run(options.kind||"pdf",{base64:"eA=="},{timeoutMs:2000,deferUnclaimed:options.defer!==false}).catch(err=>err);
  assert.equal(!!e.pdfUnclaimed,shouldWait,step+" "+status);
  assert.equal(calls.filter(a=>a==="submit").length,1);
  if(shouldWait){
    assert.ok(!calls.includes("commit"));
    const response=deferred(null,e);
    assert.equal(response.status,202);
    assert.equal(response.headers["X-AIS-PDF-Stage"],step);
    assert.equal(+response.headers["X-AIS-PDF-HTTP"],status);
    if(status)assert.ok(+response.headers["Retry-After"]>=181);
  }
}
function worker(code,args,stdin="") {
  return new Promise((ok,fail)=>{
    const child=spawn(php,["-r","define('AIS_GATEWAY_LIBRARY_ONLY',true);require 'gateway.php';require 'background-pdf.php';"+
      "$d=$argv[1];$q=new AisPdfInbox($d,hash('sha256','fixture-only-'.$d));"+
      "$u=['id'=>'one','name'=>'Fixture','login'=>'one','role'=>'manager','status'=>'active'];"+code,data,...args],{cwd:root,windowsHide:true});
    let stdout="",stderr="";
    child.stdout.on("data",b=>stdout+=b);
    child.stderr.on("data",b=>stderr+=b);
    child.once("error",fail);child.stdin.end(stdin);
    child.once("close",n=>{if(n||stderr)fail(new Error("worker "+n+" "+stderr));else ok(stdout);});
  });
}
async function simultaneous() {
  const keys=Array.from({length:5},(_,i)=>"document-batch-0000"+i);
  const items=await Promise.all(keys.map(id=>worker("echo json_encode($q->submit($u,'before',$argv[2],stream_get_contents(STDIN)));",[id],sample).then(JSON.parse)));
  const positions=items.map(x=>x.position);
  assert.deepEqual(positions.slice().sort(),[1,2,3,4,5]);
  const first=items[positions.indexOf(1)];
  const defer="$q->tick(null,fn()=>$u,fn()=>['ok'=>true,'pdf'=>1],fn()=>gateway_inbox_deferred('put',185,503));";
  await worker(defer,[]);
  const oldest=()=>call("list").at(-1);
  assert.ok(oldest().retryAt*1000>Date.now()+180000);
  assert.equal(oldest().state,"waiting");
  const tick=String.raw`
  $r=$q->tick(null,fn()=>$u,fn()=>['ok'=>true,'pdf'=>1],function($url,$method,$headers,$raw,$slot)use($d){
    $id=$headers['x-document-generation-id'];
    if(!is_resource($slot) || !fopen($d.'/guard','x'))throw new Exception('overlap');
    try {
      usleep(150000);
      file_put_contents($d.'/done',$id."\n",FILE_APPEND|LOCK_EX);
      return ['status'=>200,'headers'=>['Content-Type'=>'application/pdf'],'body'=>"%PDF-1.6\n$id\n%%EOF"];
    } finally {unlink($d.'/guard');}
  });echo $r ? 'ready':'waiting';
  `;
  assert.equal(await worker(tick,[]),"waiting");
  call("due",first.id);
  for(let i=0;i<5 && !call("list").every(it=>it.state==="ready");i++){
    await Promise.all([worker(tick,[]),worker(tick,[]),worker(tick,[])]);
  }
  assert.ok(call("list").every(it=>it.state==="ready"));
  assert.deepEqual(fs.readFileSync(path.join(data,"done"),"utf8").trim().split(/\r?\n/),items.slice().sort((a,b)=>a.position-b.position).map(x=>keys[items.indexOf(x)]));
  for (const [i,item] of items.entries()){
    const pdf=call("get",item.id,user,"next");
    assert.ok(Buffer.from(pdf.body,"base64").toString().includes(keys[i]));
    assert.equal(call("get",item.id,"other").fault,404);
  }
  const last=call("submit","document-unknown-00000",user,session,sample);
  await worker("$q->tick(null,fn()=>$u,fn()=>['ok'=>true,'pdf'=>1],fn()=>['status'=>500]);",[]);
  assert.equal(await worker(tick,[]),"waiting");
  assert.equal(call("get",last.id).fault,409);
}
// Run the actual CLI with a synthetic route. The same exit/signal is safe to
// retry before route(), but not once a document could already have been saved.
function dispatchBoundary(){
  const {spawnSync}=require("node:child_process");
  const dir=fs.mkdtempSync(path.join(data,"dispatch-"));
  const file=n=>path.join(dir,n);
  const cli=file("server-cli.js");
  fs.copyFileSync(path.join(root,"server-cli.js"),cli);
  fs.writeFileSync(file("app-server.js"),[
    'const fs=require("node:fs");',
    'exports.startOcrRuntimePreparation=()=>{};',
    'exports.ensureStorage=async()=>{if(process.env.STOP_AT==="before")process.exit(134);};',
    'exports.route=async(req,res)=>{fs.writeFileSync("entered",req.url);',
    'if(process.env.STOP_AT==="after")process.exit(134); res.end("ok");};',
    'for(const n of ["SharedRecordLocks","StudentApplicationsMySql","AssistantStatisticsMySql","AdvertisingAbitMySql","AdvertisingMoodleMySql"])exports["close"+n+"Storage"]=async()=>{};'
  ].join("\n"));
  const args=["req","in","meta","out"].map(file);
  const prefix="AIS-PDF-INBOX-1\n";
  const request=JSON.stringify({method:"POST",url:"/api/contracts/student-document",headers:{"x-ais-pdf-defer":"1"}});
  const ticket=prefix+request;
  fs.writeFileSync(file("in"),"{}");
  function inspect(code){
    const body=String.raw`define("AIS_GATEWAY_LIBRARY_ONLY",true);require "gateway.php";
      echo json_encode(gateway_unstarted_pdf($argv[1],stream_get_contents(STDIN),["exitcode"=>(int)$argv[2],"termsig"=>6]));`;
    const r=spawnSync(php,["-r",body,file("req"),String(code)],{input:ticket,cwd:root,encoding:"utf8"});
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout);
  }
  for(const stop of ["before","after","ok","legacy","invalid"]){
    const legacy=stop==="legacy";
    const text=legacy?request:stop==="invalid"?ticket.replace("student-document","not-a-document"):ticket;
    fs.writeFileSync(file("req"),text);
    fs.rmSync(file("entered"),{force:true});
    const p=spawnSync(process.execPath,[cli,...args,...(legacy?[]:["--pdf-inbox"])],
      {cwd:dir,env:{...process.env,STOP_AT:stop},timeout:6000,encoding:"utf8"});
    if(stop==="invalid"){
      assert.equal(p.status,1);
      assert.equal(fs.existsSync(file("entered")),false);
      assert.equal(inspect(-1),null);
      continue;
    }
    assert.equal(p.status,["before","after"].includes(stop)?134:0,p.stderr);
    assert.equal(fs.existsSync(file("entered")),stop!=="before");
    assert.equal(fs.existsSync(file("req")),stop==="before"||legacy);
    if(stop==="before"){
      const deferred=inspect(-1);
      assert.equal(deferred.status,202);
      assert.equal(deferred.headers["X-AIS-PDF-Stage"],"node-start");
      assert.equal(deferred.headers["X-AIS-PDF-Signal"],"6");
      assert.equal(inspect(75).headers["X-AIS-PDF-Stage"],"capacity");
      assert.throws(()=>JSON.parse(text));
    }else{
      assert.equal(inspect(-1),null);
      assert.equal(inspect(75),null);
    }
  }
  fs.rmSync(dir,{recursive:true,force:true});
}

async function main(){
  dispatchBoundary();
  for(const status of [0,408,429,500,502,503,504]){
    for (const action of ["submit","put"])await rejection(action,status,true,{html:status===502});
    for (const action of ["commit","status"])await rejection(action,status,false);
  }
  for(const status of [400,401,403,409,413])await rejection("submit",status,false,{html:true});
  await rejection("submit",429,false,{kind:"ocr"});
  await rejection("submit",429,false,{defer:false});
  await simultaneous();
  console.log("5 CLI dispatch scenarios, 35 relay faults, five simultaneous submissions, three competing workers, delayed FIFO, no replay, access checks OK");
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(dispose);
