"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),os=require("node:os"),{execFileSync}=require("node:child_process");
const relay=require("../document-relay");
let checks=0;
const check=(value,message)=>{assert.ok(value,message);checks++;};
async function main(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"ais-relay-policy-"));
 assert.ok(path.resolve(root).toLowerCase().startsWith("d:\\jupiter\\"));
 const stateRoot=path.join(root,"policy");fs.mkdirSync(stateRoot);fs.mkdirSync(path.join(stateRoot,"https"));
 const fakeModule=path.join(root,"fake-policy.py");
 fs.writeFileSync(fakeModule,"from pathlib import Path\nclass Deferred(Exception):\n def __init__(self,reason):self.reason=reason\nclass WindowsMutex:\n def __init__(self,root):self.root=root\n def __enter__(self):\n  flag=self.root/'owner'\n  if flag.exists():raise Deferred(flag.read_text())\n  return self\n def __exit__(self,*args):pass\ndef _safe_root(root):\n assert Path(root).is_dir()\n");
 const helper=path.join(root,"helper.py");
 fs.writeFileSync(helper,relay.NETWORK_STATE_HELPER.replace("D:/Jupiter/VITU-Jupiter/data/hosting-ftp",stateRoot.replaceAll("\\","/")).replace("D:/Jupiter/VITU-Jupiter/runtime/hosting-ftp/transport.py",fakeModule.replaceAll("\\","/")));
 const statePath=path.join(stateRoot,"ais-relay.json"),ftpPath=path.join(stateRoot,"timeweb.json"),httpPath=path.join(stateRoot,"https/timeweb.json");
 const py=process.env.PYTHON_BINARY||"C:/Python314/python.exe";
 const cmd=(action,id,claim=false,idle=false,retry=0)=>JSON.parse(execFileSync(py,["-I","-B",helper,action,String(id),claim?"1":"0",idle?"1":"0",String(retry)],{encoding:"utf8",windowsHide:true,timeout:10000}));
 const get=()=>JSON.parse(fs.readFileSync(statePath));
 const change=values=>fs.writeFileSync(statePath,JSON.stringify({...get(),...values}));
 try{
  for(const [index,seconds] of [60,120,240,480,900,900].entries()){
   if(fs.existsSync(statePath))change({cooldownUntil:0,nextClaimAt:0});
   const now=Date.now();check(cmd("reserve",index+1).allowed,"reserve accepted");const state=get();check(Math.abs(state.cooldownUntil-now-seconds*1000)<1500,"bounded exponential backoff");
   check(cmd("failure",index+1).allowed,"failure retains checkpoint");
  }
  change({cooldownUntil:0,nextClaimAt:0});cmd("reserve",9);cmd("success",9);check(get().failures===0&&get().cooldownUntil===0,"success resets own failure state");
  change({failures:2,operationId:10,cooldownUntil:Date.now()-1});cmd("failure",10);
  check(get().cooldownUntil>Date.now()+119000,"backoff starts from observed failure, not earlier request start");
  change({failures:0,cooldownUntil:0});
  for(const [index,seconds] of [30,30,60].entries()){
   change({nextClaimAt:0,cooldownUntil:0});cmd("reserve",20+index,true);const now=Date.now();cmd("success",20+index,true,true);check(Math.abs(get().nextClaimAt-now-seconds*1000)<1500,"idle30to60 persisted");
  }
  change({nextClaimAt:0,cooldownUntil:0});cmd("reserve",30,true);check(get().nextClaimAt-Date.now()>59000,"unknown claim waits longer than40s server lease");
  cmd("success",30,true,false);check(get().idle===0,"active job resets idle cadence");
  cmd("reserve",31);const until=Date.now()+1800000;cmd("failure",31,false,false,until);check(get().cooldownUntil>=until,"Retry-After preserved");
  const saved=fs.readFileSync(statePath);fs.writeFileSync(ftpPath,JSON.stringify({version:1,cooldownUntil:Date.now()/1000+3600}));
  check(!cmd("reserve",32).allowed,"shared FTP cooldown prevents reservation");check(fs.readFileSync(statePath).equals(saved),"shared deferral changes no own state");
  fs.writeFileSync(ftpPath,JSON.stringify({version:1,cooldownUntil:0,authenticationStopped:true}));check(!cmd("read",0).allowed,"authentication stop respected");
  fs.writeFileSync(ftpPath,"{malformed");check(!cmd("reserve",33).allowed,"corrupt present FTP state fails closed");
  fs.writeFileSync(ftpPath,'{"version":1}');fs.writeFileSync(httpPath,'{"version":1,"reviewRequired":true}');check(!cmd("reserve",34).allowed,"HTTPS review flag respected");
  fs.writeFileSync(httpPath,'{"version":1}');change({failures:1.5,cooldownUntil:0});check(!cmd("reserve",35).allowed,"corrupt own counters fail closed");
  change({failures:0,cooldownUntil:0,nextClaimAt:0});cmd("reserve",36);check(!cmd("success",37).allowed,"stale completion cannot clear a different reservation");
  check(!/token|url|secret|payload/i.test(fs.readFileSync(statePath,"utf8")),"durable state carries only numeric policy fields");
  const owner=path.join(stateRoot,"owner"),beforeBusy=fs.readFileSync(statePath);
  fs.writeFileSync(owner,"another-project-is-using-ftp");
  const busy=cmd("reserve",38,true);
  check(!busy.allowed&&busy.ownerBusy&&!busy.review&&Math.abs(busy.retryAt-Date.now()-3000)<1200,"brief owner contention is local");
  check(fs.readFileSync(statePath).equals(beforeBusy),"busy claim never changes the checkpoint");
  fs.writeFileSync(owner,"publication-lock-unavailable");
  const unavailableLock=cmd("reserve",39,true);
  check(unavailableLock.ownerBusy&&!unavailableLock.allowed&&fs.readFileSync(statePath).equals(beforeBusy),"inaccessible owner still blocks all requests");
  fs.writeFileSync(owner,"authentication-stopped");
  const other=cmd("reserve",39,true);
  check(!other.allowed&&other.review&&!other.ownerBusy&&other.retryAt>Date.now()+298000,"unknown deferrals fail closed");
  fs.unlinkSync(owner);
  check(cmd("success",36).allowed,"original operation can still finish");
  let gateCalls=0,network=0;
  const localGate=relay.createNetworkPolicy({command:async action=>{
   if(action==="reserve"&&++gateCalls===1)return {...busy,retryAt:Date.now()+3000};
   return {allowed:true,retryAt:0};
  }});
  const gated=relay.createClient("a".repeat(64),{networkPolicy:localGate,fetch:async()=>{network++;return new Response('{"ok":true}');}});
  let worker,poll,limit;
  try {
   await new Promise((resolve,reject)=>{
    limit=setTimeout(()=>reject(new Error("worker did not recheck busy owner")),6500);
    worker=relay.startWorker({getClient:async()=>gated,getCapabilities:async()=>[],onError:reject});
    poll=setInterval(()=>{
     if(network){clearInterval(poll);clearTimeout(limit);resolve();}
    },50);
   });
   check(gateCalls===2&&network===1,"busy worker rechecks locally and makes just one HTTP request");
  } finally {clearInterval(poll);clearTimeout(limit);worker?.stop();}
  const phases=[],deadline=Date.now()+172000;
  let realCalls=0;
  const recovery=relay.createNetworkPolicy({command:async action=>{
   phases.push(action);
   if(phases.length===1)throw Object.assign(new Error("bridge"),{deliveryDeferred:true});
   if(phases.length===2)return {allowed:false,review:true,retryAt:Date.now()+300000};
   if(phases.length===3)return {allowed:false,retryAt:deadline};
   if(phases.length===5)return {allowed:false,retryAt:deadline+1000};
   return {allowed:true,retryAt:0};
  }});
  const guarded=relay.createClient("a".repeat(64),{networkPolicy:recovery,fetch:async()=>{realCalls++;return new Response('{"ok":true}');}});
  for(let i=0;i<2;i++)await assert.rejects(guarded.call("claim"),e=>e.policyUnavailable&&e.localClaimGate&&Math.abs(e.retryAt-Date.now()-10000)<1000);
  await assert.rejects(guarded.call("claim"),e=>e.localClaimGate&&e.retryAt===deadline);
  await assert.rejects(guarded.call("claim"),e=>e.localClaimGate&&e.retryAt===deadline+1000);
  check(realCalls===0&&phases.join()==="reserve,read,read,read,reserve","failed probes, cooldowns and new owner stop delivery before HTTP");
  await guarded.call("claim");
  check(realCalls===1&&phases.slice(-3).join()==="read,reserve,success","full local revalidation and fresh reservation precede a single fetch");
  let checkpointFailures=0;
  const finalPolicy=relay.createNetworkPolicy({command:async action=>{
   if(action==="failure")checkpointFailures++;
   return action==="success"?busy:{allowed:true,retryAt:0};
  }});
  const finalized=relay.createClient("a".repeat(64),{networkPolicy:finalPolicy,fetch:async()=>new Response('{"ok":true}')});
  await assert.rejects(finalized.call("claim"),e=>e.deliveryDeferred&&!e.claimOwnerBusy);
  check(checkpointFailures===0,"a blocked success checkpoint never posts a new failure");
  let bridgeCalls=0;
  const unavailableBridge=async()=>{bridgeCalls++;throw new Error("managed policy unavailable");};
  const ordinaryWindows=relay.createNetworkPolicy({platform:"win32",hostname:"TEACHER-PC",managedCommand:unavailableBridge});
  const ordinaryTicket=await ordinaryWindows.begin("status");await ordinaryWindows.success(ordinaryTicket,{});
  check(bridgeCalls===0,"ordinary Windows clients need no Jupiter or Python installation");
  const managedWindows=relay.createNetworkPolicy({platform:"win32",hostname:"SERVER",managedCommand:unavailableBridge});
  await assert.rejects(managedWindows.begin("status"));
  check(bridgeCalls===1,"managed SERVER cannot fall back when required policy is missing");
  let fetches=0,failures=0;
  const policy={begin:async()=>({}),success:async()=>{},failed:async(_,error)=>{failures++;error.retryAt=Date.now()+60000;},nextClaimDelay:()=>30000};
  const client=relay.createClient("a".repeat(64),{networkPolicy:policy,fetch:async()=>{fetches++;throw new Error("synthetic connection failure");}});
  await assert.rejects(client.put("put",{id:"fixture"},Buffer.from("fixture")));check(fetches===1&&failures===1,"no immediate chunk retry");
  let seenRetry=0;
  const retryClient=relay.createClient("a".repeat(64),{networkPolicy:{...policy,failed:async(_,e)=>{seenRetry=e.retryAt;}},fetch:async()=>new Response("service unavailable",{status:503,headers:{"Retry-After":"1800"}})});
  await assert.rejects(retryClient.call("claim"));check(seenRetry>Date.now()+1799000,"Retry-After on nonJSON503 preserved");
  const blocked=relay.createClient("a".repeat(64),{networkPolicy:{...policy,begin:async()=>{throw new Error("blocked");}},fetch:async()=>{fetches++;}});
  const prior=fetches;await assert.rejects(blocked.call("claim"));check(fetches===prior,"state/mutex gate failure sends no fetch");
  let releaseFirst, enteredFirst, inFlight=0, maximum=0, total=0;
  const firstEntered=new Promise(resolve=>{enteredFirst=resolve;});
  const firstRelease=new Promise(resolve=>{releaseFirst=resolve;});
  const sharedPolicy={...policy,begin:async()=>{
   check(inFlight===0,"separate clients never overlap reservation");inFlight++;return {};
  },success:async()=>{inFlight--;},failed:async()=>{inFlight--;}};
  const serialFetch=async()=>{
   total++;maximum=Math.max(maximum,inFlight);
   if(total===1){enteredFirst();await firstRelease;}
   return new Response('{"ok":true}');
  };
  const first=relay.createClient("a".repeat(64),{networkPolicy:sharedPolicy,fetch:serialFetch});
  const second=relay.createClient("a".repeat(64),{networkPolicy:sharedPolicy,fetch:serialFetch});
  const running=first.call("status");await firstEntered;
  const waiting=second.call("renew");await new Promise(resolve=>setImmediate(resolve));
  check(total===1,"second client waits locally without fetch");releaseFirst();
  await Promise.all([running,waiting]);check(total===2&&maximum===1,"two clients both succeed serially");
  let failureRelease, failureEntered, gateUntil=0, failureFetches=0;
  const failureStarted=new Promise(resolve=>{failureEntered=resolve;});
  const releaseFailure=new Promise(resolve=>{failureRelease=resolve;});
  const failingPolicy={...policy,begin:async()=>{
   if(gateUntil>Date.now())throw Object.assign(new Error("deferred"),{retryAt:gateUntil});return {};
  },failed:async()=>{gateUntil=Date.now()+60000;}};
  const failingFetch=async()=>{failureFetches++;failureEntered();await releaseFailure;throw new Error("synthetic");};
  const failOne=relay.createClient("a".repeat(64),{networkPolicy:failingPolicy,fetch:failingFetch});
  const failTwo=relay.createClient("a".repeat(64),{networkPolicy:failingPolicy,fetch:failingFetch});
  const failed=failOne.call("status");await failureStarted;
  const deferredSecond=failTwo.call("renew");
  const settled=Promise.allSettled([failed,deferredSecond]);failureRelease();
  const outcomes=await settled;
  check(outcomes.every(item=>item.status==="rejected")&&failureFetches===1,"queued call cannot fetch after first failure");
  check(gateUntil>Date.now()+59000&&outcomes[1].reason.retryAt===gateUntil,"queued deferral preserves backoff");
  let releaseAbort, enteredAbort, abortFetches=0, abortReservations=0;
  const abortEntered=new Promise(resolve=>{enteredAbort=resolve;});
  const abortRelease=new Promise(resolve=>{releaseAbort=resolve;});
  const abortPolicy={...policy,begin:async()=>{abortReservations++;return {};}};
  const abortClient=relay.createClient("a".repeat(64),{networkPolicy:abortPolicy,fetch:async()=>{
   abortFetches++;enteredAbort();await abortRelease;return new Response('{"ok":true}');
  }});
  const blocker=abortClient.call("status");await abortEntered;
  const abortController=new AbortController();
  const aborted=abortClient.call("renew",{},abortController.signal);
  const abortedResult=assert.rejects(aborted);abortController.abort();await abortedResult;
  check(abortFetches===1&&abortReservations===1,"abort while queued sends no request or reservation");
  await assert.rejects(abortClient.call("renew",{},abortController.signal));
  check(abortReservations===1,"already aborted request never reserves");
  releaseAbort();await blocker;
  const {mock}=require("node:test");
  mock.timers.enable({apis:["Date","setTimeout","setInterval"],now:Date.now()});
  try{
   let slowRelease, slowEntered;const order=[];
   const slowStarted=new Promise(resolve=>{slowEntered=resolve;});
   const slowWait=new Promise(resolve=>{slowRelease=resolve;});
   const plainPolicy={begin:async()=>({}),success:async()=>{},failed:async()=>{},nextClaimDelay:()=>30000};
   const slowFetch=async url=>{
    const action=new URL(url).searchParams.get("action");order.push(action);
    if(order.length===1){slowEntered();await slowWait;}
    return new Response('{"ok":true}');
   };
   const slowOne=relay.createClient("a".repeat(64),{networkPolicy:plainPolicy,fetch:slowFetch});
   const slowTwo=relay.createClient("a".repeat(64),{networkPolicy:plainPolicy,fetch:slowFetch});
   const slowFirst=slowOne.call("put");await slowStarted;
   const slowSecond=slowTwo.call("read");
   const urgentRenew=slowTwo.call("renew",{},undefined,{deadlineAt:Date.now()+40000});
   mock.timers.tick(10000);await new Promise(resolve=>setImmediate(resolve));
   check(order.length===1,"ten-second request does not fail queued client");
   slowRelease();await Promise.all([slowFirst,slowSecond,urgentRenew]);
   check(order.join(",")==="put,renew,read","lease renewal has priority over queued chunks");
   let queueRelease,queueEntered;const queueStarted=new Promise(resolve=>{queueEntered=resolve;});
   const queueWait=new Promise(resolve=>{queueRelease=resolve;});let queuedFetches=0;
   const bounded=relay.createClient("a".repeat(64),{networkPolicy:plainPolicy,fetch:async()=>{
    queuedFetches++;queueEntered();await queueWait;return new Response('{"ok":true}');
   }});
   const queuedFirst=bounded.call("put");await queueStarted;
   const expiredRenew=bounded.call("renew",{},undefined,{deadlineAt:Date.now()+1000});
   const expiredResult=assert.rejects(expiredRenew);mock.timers.tick(1001);await expiredResult;
   check(queuedFetches===1,"expired lease request leaves queue without fetching");
   queueRelease();await queuedFirst;
   let leaseController,renewals=0,completions=0,firstDeadline=0,claimStart=0;
   const leaseClient={
    call:async(action,payload,signal,timing)=>{
     if(action==="claim"){claimStart=Date.now();timing.onSent(claimStart);return {job:{id:"fixture",lease:"fixture",kind:"pdf",size:28,digest:"a".repeat(64)}};}
     if(action==="renew"){
      renewals++;if(renewals===1){firstDeadline=timing.deadlineAt;timing.onSent(Date.now());return {ok:true};}
      throw new Error("synthetic unavailable");
     }
     if(action==="complete")completions++;
     return {};
    },read:async()=>Buffer.alloc(28),decrypt:()=>({kind:"pdf",payload:{}})
   };
   const worker=relay.startWorker({getClient:async()=>leaseClient,getCapabilities:async()=>["pdf"],
    execute:async(kind,payload,controller)=>{leaseController=controller;return new Promise((resolve,reject)=>controller.signal.addEventListener("abort",()=>reject(controller.signal.reason),{once:true}));}});
   mock.timers.tick(0);await new Promise(resolve=>setImmediate(resolve));
   mock.timers.tick(8000);await new Promise(resolve=>setImmediate(resolve));
   check(renewals===1&&firstDeadline===claimStart+40000,"worker renewal uses confirmed claim deadline");
   mock.timers.tick(32001);await new Promise(resolve=>setImmediate(resolve));
   check(!leaseController.signal.aborted,"confirmed renewal extends lease from request start");
   mock.timers.tick(8000);await new Promise(resolve=>setImmediate(resolve));
   check(leaseController.signal.aborted&&completions===0,"unknown renewals cannot extend lease or publish result");
   worker.stop();
  }finally{mock.timers.reset();}
  check(relay.retryAfter("999999999999999999999")>Date.now()+3600000,"unbounded provider deadline is never shortened");
  check(relay.POLL_MS===3000,"active job status timing remains unchanged");
  console.log(JSON.stringify({passed:checks,networkCalls:0,liveStateWrites:0,sharedStateWrites:0}));
 }finally{assert.ok(path.basename(root).startsWith("ais-relay-policy-"));fs.rmSync(root,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
