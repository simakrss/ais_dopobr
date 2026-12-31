"use strict";
// Local, synthetic queue. Do not start a hosted worker or use the shared network policy.
const assert = require("node:assert/strict");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {mock} = require("node:test");
const relay = require("../document-relay");
const {data, dispose} = require("./test-background-pdf");
const fixture = String.raw`
define('AIS_GATEWAY_LIBRARY_ONLY',true);
require 'gateway.php';
require 'background-pdf.php';
$d=$argv[1];
function check($ok){if(!$ok)throw new LogicException('batch invariant failed');}
function queue($n){
    global $d;
    static $index=0;
    $dir=$d.'/set'.(++$index);
    mkdir($dir,0700);
    $box=new AisPdfInbox($dir,hash('sha256','test-only-'.$dir));
    for($i=0;$i<$n;$i++){
        $user=['id'=>'test-'.$i,'login'=>'t','name'=>'Fixture','role'=>'manager','status'=>'active'];
        $box->submit($user,'start','test-generation-000'.$i,json_encode(['fileName'=>'file-'.$i.'.docx']));
    }
    return [$box,$dir];
}
$resolve=fn($job)=>['id'=>$job['userId'],'login'=>'t','name'=>'Fixture','role'=>'manager','status'=>'active'];
$up=fn()=>['ok'=>true,'pdf'=>1];
$calls=[];
$render=function($url,$method,$headers,$raw,$slot)use(&$calls){
    check(is_resource($slot));
    $calls[]=[$headers['x-ais-user-id'],isset($headers['x-ais-pdf-next'])];
    return ['status'=>200,'headers'=>['Content-Type'=>'application/pdf'],'body'=>"%PDF-1.6\n%%EOF"];
};
[$box,$dir]=queue(5);
$lock=fopen($dir.'/lms-document-generation.lock','c');
check(flock($lock,LOCK_EX|LOCK_NB));
check($box->drain($resolve,$up,$render)===0&&!$calls);
fclose($lock);
check($box->drain($resolve,$up,$render)===4);
check($calls===[['test-0',true],['test-1',true],['test-2',true],['test-3',false]]);
check($box->drain($resolve,$up,$render)===1);
check(end($calls)===['test-4',false]);
check($box->drain($resolve,$up,$render)===0);
[$box]=queue(3);
$calls=[];$probes=0;
check($box->drain($resolve,function()use(&$probes){return ['ok'=>true,'pdf'=>(int)(++$probes===1)];},$render)===1);
check($probes===2&&count($calls)===1);
check($box->drain($resolve,$up,$render)===2);
check($calls===[['test-0',true],['test-1',true],['test-2',false]]);
[$box]=queue(3);
$starts=0;
$delay=function(...$args)use(&$starts,$render){
    if(++$starts===2)return gateway_inbox_deferred('capacity');
    return $render(...$args);
};
check($box->drain($resolve,$up,$delay)===1);
check($box->drain($resolve,$up,$delay)===0&&$starts===2);
[$box]=queue(2);
$calls=[];
check($box->drain(fn()=>null,$up,$render)===0&&!$calls);
check($box->drain($resolve,$up,$render)===1&&end($calls)===['test-1',false]);
[$box]=queue(2);
check($box->drain($resolve,$up,fn()=>['status'=>200,'headers'=>[],'body'=>'not a pdf'])===0);
check($box->drain($resolve,$up,$render)===1);
[$box]=queue(2);
$calls=[];
check($box->tick(null,$resolve,$up,$render)['status']===200);
check($calls===[['test-0',false]]);
check($box->drain($resolve,$up,$render)===1);
echo 'ok';
`;
async function interval(pdfFollows,expected) {
  mock.timers.enable({apis:["setTimeout","setInterval"]});
  let claims=0;
  const client={
    call:async action=>{
      if(action==="claim" && ++claims===1) return {job:{id:"fake",kind:"pdf",lease:"fake"}};
      return {};
    },
    read:async()=>Buffer.alloc(1),decrypt:()=>({kind:"pdf",payload:{},pdfFollows}),
    encrypt:()=>Buffer.from("fake"),put:async()=>{},nextClaimDelay:()=>60000
  };
  const worker=relay.startWorker({getClient:async()=>client,getCapabilities:async()=>["pdf"],execute:async()=>({})});
  const advance=async ms=>{mock.timers.tick(ms);await new Promise(resolve=>setImmediate(resolve));};
  try{
    await advance(0);
    assert.equal(worker.status().completed,1);
    await advance(expected-1);
    assert.equal(claims,1);
    await advance(1);
    assert.equal(claims,2);
    await advance(59999);
    assert.equal(claims,2);
    await advance(1);
    assert.equal(claims,3);
  }finally{worker.stop();mock.timers.reset();}
}
async function main(){
  const result=spawnSync(process.env.PHP_BINARY||"php",["-d","display_errors=stderr","-r",fixture,data],{cwd:path.resolve(__dirname,".."),encoding:"utf8",windowsHide:true});
  assert.equal(result.status,0,result.stderr+result.stdout);
  assert.equal(result.stdout,"ok");
  await interval(true,6000);
  await interval(false,3000);
  console.log("PDF batch: FIFO, 4 per run, busy lock, per-job permissions and health, deferral, corrupt result, browser tick and relay timing OK");
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(dispose);
