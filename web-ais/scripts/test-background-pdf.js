"use strict";
// Use separate PHP processes for submission, rendering and a subsequent login.
// No production paths, accounts, browser cookies, network requests or real records.
const assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {spawnSync}=require("node:child_process");
const root=path.resolve(__dirname,"..");
const fixture=String.raw`
define('AIS_GATEWAY_LIBRARY_ONLY',true);
require 'gateway.php';
require 'background-pdf.php';
$d=$argv[1];
$mode=$argv[2];
$uid=$argv[3];
$session=$argv[4];
$id=$argv[5];
$body=stream_get_contents(STDIN);
$q=new AisPdfInbox($d,hash('sha256','fixture-only-'.$d));
$user=['id'=>$uid,'login'=>$uid,'name'=>'Test','role'=>'manager','status'=>'active'];
$up=fn()=>['ok'=>true,'pdf'=>1];
function check($ok){ if(!$ok) throw new LogicException('fixture check failed'); }
$result=[];
try {
 switch ($mode) {
 case 'bind':
    $q->bindLocalAccount($user,hash('sha256','principal'),hash('sha256',$id));$result=true;break;
 case 'local':
    $result=$q->publishLocal($user,['id'=>$id,'name'=>'Общий.pdf','createdAt'=>time(),
      'expiresAt'=>time()+259200,'state'=>$session],$body);break;
 case 'submit': $result=$q->submit($user,$session,$id,$body); break;
 case 'poll': $result=$q->resume($user,$session,$id); break;
 case 'waiting':
    $slot=fopen($d.'/lms-document-generation.lock','c');
    check(flock($slot,LOCK_EX|LOCK_NB));
    $result=$q->resume($user,$session,$id);
    fclose($slot);
    break;
 case 'list': $result=$q->items($user); break;
 case 'cancel': $q->cancelWaiting($user,$id); break;
 case 'stop': $result=$q->cancel($user,$id,$session); break;
 case 'get': $result=$q->download($user,$id); break;
 case 'blocked': $q->tick(null,fn()=>['status'=>'blocked']+$user,$up);break;
 case 'offline': $q->tick(null,fn()=>throw new LogicException(),fn()=>['ok'=>true,'pdf'=>0]);break;
 case 'expired':
 case 'abandoned':
 case 'due':
    (new ReflectionMethod($q,'locked'))->invoke($q,static function(&$jobs,$now)use($mode,$id){
        if($mode==='expired') $jobs[$id]['until']=$now-1;
        if($mode==='abandoned') $jobs[$id]['state']='running';
        if($mode==='due') $jobs[$id]['retryAt']=$now-1;
    });
    break;
 case 'render':
 case 'defer':
    $out=$q->tick(null,fn()=> $user,$up,function($url,$method,$headers,$raw,$slot)use($mode,$d,$id,$body){
        check($url==='/api/contracts/student-document' && $method==='POST' && is_resource($slot));
        check(!isset($headers['cookie']) && $headers['x-document-generation-id']===$id);
        check(json_decode($raw,true)['fieldValues']['fixture']==='not-in-plaintext');
        $other=fopen($d.'/lms-document-generation.lock','c');
        check(!flock($other,LOCK_EX|LOCK_NB));
        fclose($other);
        if($mode==='defer') return ['status'=>202,'headers'=>['X-AIS-PDF-Deferred'=>'1']];
        return ['status'=>200,'headers'=>['Content-Type'=>'application/pdf','X-Document-Preview-Token'=>'test-token','Set-Cookie'=>'invalid'],
            'body'=>$body];
    });
    $result=['rendered'=>$out!==null];break;
 default: throw new LogicException('unknown step');
 }
 if(isset($result['body'])) $result['body']=base64_encode($result['body']);
 echo json_encode($result,JSON_THROW_ON_ERROR);
} catch(RuntimeException $e) {echo json_encode(['fault'=>$e->getCode()]);}
`;
const data=fs.mkdtempSync(path.join(os.tmpdir(),"ais-bg-"));
const id="document-9928-20261217",user="one",session="before";
const sample=JSON.stringify({fileName:"Тестовый файл.docx",fieldValues:{fixture:"not-in-plaintext"},previewOnly:true});
const call=(...args)=>callAt(data,...args);
function callAt(data,mode,key=id,uid=user,sid=session,input="") {
 const ret=spawnSync(process.env.PHP_BINARY||"php",["-r",fixture,data,mode,uid,sid,key],{input,cwd:root,maxBuffer:16000000,windowsHide:true});
 assert.equal(ret.status,0,String(ret.stderr));return JSON.parse(ret.stdout);
}
function sharedTests(call){
 const shared="a".repeat(64),cancelled="b".repeat(64);
 assert.equal(call("bind","account"),true);
 assert.equal(call("bind","changed").fault,403);
 assert.equal(call("bind","account","new-user").fault,403);
 assert.equal(call("local",shared,user,"waiting").state,"waiting");
 assert.equal(call("local",shared,user,"running").state,"running");
 assert.equal(call("local",cancelled,user,"waiting").state,"waiting");
 call("cancel",cancelled);
 assert.equal(call("local",cancelled,user,"running").state,"cancelled");
 assert.equal(call("render",id,user,session,"bad").rendered,false);
 assert.equal(call("local",shared,user,"ready","bad").fault,400);
 const bytes="%PDF-1.4\nlocal\n%%EOF";
 assert.equal(call("local",shared,user,"ready",bytes).state,"ready");
 assert.equal(call("local",shared,user,"running").state,"ready");
 assert.equal(call("local",shared,"other","ready",bytes).fault,403);
 assert.equal(call("get",shared,"other").fault,404);
 assert.equal(Buffer.from(call("get",shared).body,"base64").toString(),bytes);
 assert.equal(call("list").filter(item=>item.id===shared).length,1);
}
function tests(){
 const other=fs.mkdtempSync(path.join(data,"shared-"));
 sharedTests((...args)=>callAt(other,...args));
 const submit=(key=id,uid=user)=>call("submit",key,uid,session,sample);
 const first=submit(),second=submit(id+"2","two");
 assert.equal(first.position,1);assert.equal(second.position,2);assert.deepEqual(submit(),first);
 assert.equal(call("submit",id,user,session,sample+" ").fault,409);
 assert.equal(call("submit",id,user,"after",sample).fault,409);
 assert.equal(call("cancel",first.id,"two").fault,404);
 assert.equal(call("list",id,"two").length,1);
 call("offline");
 const held=call("waiting");assert.equal(held.status,202);
 assert.equal(JSON.parse(Buffer.from(held.body,"base64")).background,true);
 assert.equal(call("defer").rendered,false);assert.equal(call("list")[0].state,"waiting");
 call("due",first.id);
 const pdf="%PDF-1.6\nnot-in-plaintext\n%%EOF";
 assert.equal(call("render",id,user,session,pdf).rendered,true);
 assert.equal(call("poll",id,user,"after").fault,409);
 const replay=call("poll");assert.equal(replay.headers["X-Document-Preview-Token"],"test-token");
 assert.equal(replay.headers["Set-Cookie"],undefined);
 const download=call("get",first.id,user,"after");
 assert.equal(download.headers["X-Document-Preview-Token"],undefined);
 assert.equal(Buffer.from(download.body,"base64").toString(),pdf);
 assert.equal(call("get",first.id,"two").fault,404);
 assert.equal(call("cancel",first.id).fault,409);
 assert.ok(Math.abs(call("list")[0].expiresAt-Date.now()/1000-259200)<30);
 const dir=path.join(data,"pdf-inbox");
 for(const file of fs.readdirSync(dir)) {
   const bytes=fs.readFileSync(path.join(dir,file));
   for(const forbidden of ["not-in-plaintext","Тестовый файл","test-token","%PDF-"]) assert.ok(!bytes.includes(forbidden));
 }
 const file=path.join(dir,first.id+".pdf"), bytes=fs.readFileSync(file);
 bytes[20]^=1;fs.writeFileSync(file,bytes);assert.equal(call("get",first.id).fault,0);
 call("expired",first.id);call("offline");assert.equal(call("get",first.id).fault,404);assert.ok(!fs.existsSync(file));
 call("blocked",id+"2","two");assert.equal(call("list",id,"two")[0].state,"failed");
 const third=submit(id+"3");call("abandoned",third.id);call("offline");assert.equal(call("list")[0].state,"interrupted");
 const fourth=submit(id+"4");call("cancel",fourth.id);assert.equal(submit(id+"4").state,"cancelled");
 submit(id+"5");assert.equal(call("stop",id+"5",user,"other"),false);assert.equal(call("stop",id+"5"),true);
 assert.equal(fs.readdirSync(dir).filter(f=>/\.(pdf|req)$/.test(f)).length,0);
 for(let i=0;i<16;i++)assert.equal(submit(id+"-waiting-"+i).position,i+1);
 assert.equal(submit(id+"-overflow").fault,429);
 console.log("PDF inbox isolation, deferred execution, relogin, encryption, quotas, cancellation and retention OK");
}
const dispose=()=>fs.rmSync(data,{recursive:true,force:true});
if(require.main===module){try {tests();} finally {dispose();}}
module.exports={call,sample,user,session,data,dispose};
