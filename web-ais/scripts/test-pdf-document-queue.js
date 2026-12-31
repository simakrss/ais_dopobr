"use strict";
// No production sessions, network, relay keys or student records.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const {spawnSync} = require("node:child_process");
const root = path.resolve(__dirname, "..");
const php = process.env.PHP_BINARY || "php";
const data = fs.mkdtempSync(path.join(os.tmpdir(), "ais-ticket-"));
const fixture = String.raw`
define('AIS_GATEWAY_LIBRARY_ONLY',true);
require 'gateway.php';
$data=$argv[1];
$id=$argv[2];
$mode=$argv[3];
$worker=(int)$argv[4];
$owner=['x-ais-user-id'=>'fixture','x-ais-session-id'=>$argv[5]];
$key=gateway_queue_id($owner,$id);
if ($mode==='cancel') { echo json_encode(['removed'=>gateway_queue_forget($data,$key)]); return; }
if ($mode==='age') { gateway_queue_change($data,static function(&$q)use($key){$q[$key]['seen']-=121;}); echo '{}';return; }
$request=$mode==='poll'? null : ['digest'=>hash('sha256','test-only-body'.$id),'pdf'=>$mode!=='docx'];
$slot=null;
$external=null;
if ($mode==='busy') {
    $external=fopen($data.'/lms-document-generation.lock','c');
    flock($external,LOCK_EX|LOCK_NB);
}
$probes=0;
$probe=static function()use(&$probes,$worker){$probes++;return ['ok'=>true,'pdf'=>$worker];};
$r=gateway_document_admit($data,$key,$request,$slot,fn()=>$mode!=='full',$probe);
if ($mode==='restore' && !$r) $r=gateway_queue_restore($data,$key,$request);
echo json_encode(['probes'=>$probes,'holdsSlot'=>is_resource($slot)] + ($r ? json_decode($r['body'],true) : ['state'=>'admitted']));
`;
const ids = ["first", "second", "third"].map(name => "test-generation-" + name);
function request(id, mode, worker = 1, session = "session-a") {
  const result = spawnSync(php, ["-r", fixture, data, id, mode, String(worker), session],
    {cwd: root, encoding:"utf8", windowsHide:true, timeout:10000});
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}
async function run() {
  const [a,b,c] = ids;
  assert.equal(request(a, "busy").state, "waiting");
  assert.equal(request(a, "poll", 0, "session-b").state, "expired");
  assert.equal(request(b, "generate").position, 2);
  assert.equal(request(c, "generate").position, 3);
  assert.equal(request(b, "poll").probes, 0);
  assert.equal(request(a, "full").probes, 0);
  assert.equal(request(c, "cancel", 1, "session-b").removed, false);
  assert.equal(request(c, "cancel").removed, true);
  assert.equal(request(c, "docx", 0).state, "admitted");
  assert.equal(request(a, "poll", 0).holdsSlot, false);
  assert.equal(request(a, "poll").state, "ready");
  assert.equal(request(a, "restore").state, "waiting");
  assert.equal(request(b, "poll").position, 2);
  assert.equal(request(a, "generate").holdsSlot, true);
  request(b, "age");
  assert.equal(request(c, "generate").state, "admitted");
  assert.equal(request(b, "poll").state, "expired");

  const source = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const helpers = source.slice(source.indexOf("  async function fetchWithTimeout("), source.indexOf("  function updateDocumentGenerationIndicator("));
  const start = Date.now();
  const liveDelay = process.argv.includes("--long");
  const delay = liveDelay ? 105000 : 0;
  let admitted = 0, posts = 0, polls = 0, worker = 0, finish = false;
  const statuses = [];
  const url = "https://fixture.invalid/lms/api/contracts/student-document";
  const body = JSON.stringify({outputFormat: "pdf", fileName: "test-only-body"});
  const clock = { location: {protocol: "https:", origin: "https://fixture.invalid"}, clearTimeout,
    setTimeout: (callback, ms) => setTimeout(callback, !liveDelay && ms < 15000 ? 1 : ms) };
  const ctx = vm.createContext({window:clock, AbortController,
    setDocumentGenerationStatus: (id,status) => statuses.push([id,status]),
    fetch: async (target, options) => {
      const id = options.headers["X-Document-Generation-Id"];
      assert.equal(options.headers["X-AIS-Document-Queue"],"1");
      assert.equal(target,options.body === "{}" ? url + "-queue" : url);
      const poll = target !== url;
      if (poll) {
        polls++;
        if (polls === 1) throw Error("transient poll failure");
      }
      else {posts++; assert.equal(options.body,body);}
      if (!worker && polls >= 2 && Date.now() - start >= delay) worker = 1;
      const check = request(id, poll ? "poll" : "generate", worker);
      if (check.state === "admitted") {
        assert.equal(worker,1); assert.ok(check.holdsSlot);
        admitted++;
        if (finish) throw Error("unknown delivery");
        return new Response("%PDF-fixture");
      }
      assert.equal(check.holdsSlot,false);
      return Response.json(check,{status:check.state==="waiting" ? 202 : 200,
        headers:{"X-AIS-Document-Queue":check.state,"Retry-After":"6"}});
    }
  });
  vm.runInContext(helpers,ctx);
  const generate = (id, signal) => ctx.fetchWithTimeout(url, {method:"POST", headers:{"X-Document-Generation-Id":id}, body, signal},
    20000, "Only an active operation may time out", response => response.text());
  const first = generate(a), second = generate(b);
  const ctl = new AbortController();
  const third = generate(c,ctl.signal);
  await new Promise(resolve=>setTimeout(resolve,1));
  assert.ok(statuses[0][1].includes("место 1"));
  assert.ok(statuses[1][1].includes("место 2"));
  const file = fs.readFileSync(path.join(data, "lms-document-waiting.json"),"utf8");
  assert.ok(!file.includes("test-only-body") && !file.includes(a) && !file.includes("session-a"));
  ctl.abort();
  await assert.rejects(third,{name:"AbortError"});
  assert.equal(request(c,"cancel").removed,true);
  assert.deepEqual(await Promise.all([first,second]),["%PDF-fixture","%PDF-fixture"]);
  assert.equal(admitted,2);
  assert.equal(posts,5);
  finish = true;
  await assert.rejects(generate(c),/unknown delivery/);
  assert.equal(posts,6, "Never replay an uncertain generation");
  console.log("Queue OK. FIFO, resource guard, session isolation, stale tickets, withdrawal, cancellation, lost response.", {polls,elapsedMs:Date.now()-start});
}
run().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{
  assert.ok(path.basename(data).startsWith("ais-ticket-"));
  fs.rmSync(data,{recursive:true,force:true});
});
