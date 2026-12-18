"use strict";
// A private, encrypted compute queue. Never contains database credentials or arbitrary commands/URLs.
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const {execFile} = require("node:child_process");
const BASE = "https://zifra-plus.ru/wp-content/mu-plugins/ais-document-relay.php";
const POLL_MS = 3000;
const CHUNK_BYTES = 384 * 1024;
const MAX_BYTES = 48 * 1024 * 1024;
const KINDS = ["pdf", "ocr", "vitu-emails"];
// Windows background clients share the existing backup/restore mutex. This
// bridge accepts only fixed operations and numeric values; no URL/key/payload.
const NETWORK_STATE_HELPER = String.raw`
import contextlib,importlib.util,json,math,os,sys,time
from pathlib import Path
ROOT=Path('D:/Jupiter/VITU-Jupiter/data/hosting-ftp')
MODULE=Path('D:/Jupiter/VITU-Jupiter/runtime/hosting-ftp/transport.py')
now=time.time()*1000
try:
 action=sys.argv[1];ident=int(sys.argv[2]);claim=int(sys.argv[3]);idle=int(sys.argv[4]);retry=float(sys.argv[5])
 if action not in ('read','reserve','success','failure') or not 0<=ident<2**53 or claim not in (0,1) or idle not in (0,1) or not math.isfinite(retry) or not 0<=retry<1e15:raise ValueError()
 spec=importlib.util.spec_from_file_location('ais_shared_ftp_lock',MODULE);mod=importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)
 # A concurrent publisher is normal. Wait only for local ownership, never
 # retry HTTP. Give an in-flight ticket longer to record its final result.
 limit=time.monotonic()+(5 if action in ('success','failure') else 1)
 with contextlib.ExitStack() as stack:
  while True:
   try:
    stack.enter_context(mod.WindowsMutex(ROOT))
    break
   except getattr(mod,'Deferred',()) as exc:
    if getattr(exc,'reason',None) not in ('another-project-is-using-ftp','publication-lock-unavailable'):raise
    if time.monotonic()>=limit:
     print(json.dumps({'allowed':False,'retryAt':time.time()*1000+3000,'ownerBusy':True}))
     sys.exit(0)
    time.sleep(0.2)
  now=time.time()*1000
  mod._safe_root(ROOT)
  target=ROOT/'ais-relay.json'
  state=json.loads(target.read_text('utf-8')) if target.exists() else {'version':1,'failures':0,'cooldownUntil':0,'nextClaimAt':0,'idle':0,'operationId':0}
  if set(state)!={'version','failures','cooldownUntil','nextClaimAt','idle','operationId'} or state['version']!=1 or any(type(v) not in (int,float) or not math.isfinite(v) or not 0<=v<1e15 for v in state.values()):raise ValueError()
  if any(type(state[k]) is not int for k in ('version','failures','idle','operationId')) or state['failures']>16 or state['idle']>3 or state['operationId']>=2**53:raise ValueError()
  shared=0
  for file in (ROOT/'timeweb.json',ROOT/'https/timeweb.json'):
   if not file.exists():continue
   value=json.loads(file.read_text('utf-8-sig'))
   if value.get('version')!=1 or value.get('reviewRequired') or value.get('authenticationStopped'):raise ValueError()
   until=value.get('cooldownUntil',0)
   if type(until) not in (int,float) or not math.isfinite(until) or until<0:raise ValueError()
   shared=max(shared,until*1000)
  blocked=max(shared,state['cooldownUntil'],state['nextClaimAt'] if claim else 0)
  if action in ('read','reserve') and now<blocked:
   result={'allowed':False,'retryAt':blocked}
  else:
   if action=='reserve':
    state['failures']=min(16,state['failures']+1)
    state['cooldownUntil']=now+min(900000,60000*2**(state['failures']-1))
    state['operationId']=ident
    if claim:state['nextClaimAt']=max(state['nextClaimAt'],now+60000)
   elif action in ('success','failure'):
    if state['operationId']!=ident:raise ValueError()
    if action=='success':
     state['failures']=0;state['cooldownUntil']=0
     if claim:
      state['idle']=min(3,state['idle']+1) if idle else 0
      state['nextClaimAt']=now+(60000 if state['idle']>=3 else 30000) if idle else now
    else:state['cooldownUntil']=max(state['cooldownUntil'],now+min(900000,60000*2**max(0,state['failures']-1)),retry)
   if action!='read':
    temporary=target.with_suffix('.json.tmp')
    with temporary.open('w',encoding='utf-8') as stream:json.dump(state,stream,sort_keys=True);stream.flush();os.fsync(stream.fileno())
    os.replace(temporary,target)
   result={'allowed':True,'retryAt':max(shared,state['cooldownUntil'],state['nextClaimAt'] if claim else 0)}
 print(json.dumps(result))
except Exception:
 print(json.dumps({'allowed':False,'retryAt':now+300000,'review':True}))
`;
function deferred(retryAt, review = false) {
  return Object.assign(failure(review ? "Состояние сетевой паузы требует проверки." : "Соединение с хостингом отложено."), {retryAt, deliveryDeferred:true});
}
function retryAfter(value, now=Date.now()) {
  if (!value) return 0;
  const text=String(value).trim();
  if (/^\d+$/.test(text)) {
    const seconds=Number(text);
    return Number.isSafeInteger(seconds) && seconds<1e11 ? now+seconds*1000 : 9e14;
  }
  const date=Date.parse(text);return Number.isFinite(date)?Math.max(now,date):0;
}
function stateCommand(action, ident, claim, idle, retry) {
  return new Promise((resolve,reject)=>{
    execFile("C:/Python314/python.exe",["-I","-B","-c",NETWORK_STATE_HELPER,action,String(ident),claim?"1":"0",idle?"1":"0",String(retry||0)],
      {windowsHide:true,timeout:10000,maxBuffer:16384},(error,stdout)=>{
        if(error){reject(deferred(Date.now()+300000,true));return;}
        try { const result=JSON.parse(stdout);if(typeof result.allowed!=="boolean"||!Number.isFinite(result.retryAt))throw new Error();resolve(result); }
        catch {reject(deferred(Date.now()+300000,true));}
      });
  });
}
function createNetworkPolicy(options={}) {
  const clock=options.clock||Date.now;
  // Only the managed hosting owner SERVER depends on Jupiter's durable policy.
  // Ordinary Windows/Linux clients retain memory pacing without a new install.
  // Missing/corrupt policy on SERVER must never silently select that fallback.
  const managed=(options.platform||process.platform)==="win32"&&String(options.hostname||os.hostname()).toLowerCase()==="server";
  let state={failures:0,cooldownUntil:0,nextClaimAt:0,idle:0,operationId:0};
  const command=options.command||(managed?(options.managedCommand||stateCommand):async(action,id,claim,idle,retry)=>{
    const now=clock(),until=Math.max(state.cooldownUntil,claim?state.nextClaimAt:0);
    if((action==="reserve"||action==="read")&&now<until)return {allowed:false,retryAt:until};
    if(action==="reserve"){state.failures++;state.cooldownUntil=now+Math.min(900000,60000*2**Math.min(15,state.failures-1));state.operationId=id;if(claim)state.nextClaimAt=now+60000;}
    if(action==="success"||action==="failure"){
      if(state.operationId!==id)throw deferred(now+300000,true);
      if(action==="success"){state.failures=0;state.cooldownUntil=0;if(claim){state.idle=idle?Math.min(3,state.idle+1):0;state.nextClaimAt=idle?now+(state.idle>=3?60000:30000):now;}}
      else state.cooldownUntil=Math.max(state.cooldownUntil,now+Math.min(900000,60000*2**Math.max(0,Math.min(15,state.failures-1))),retry||0);
    }
    return {allowed:true,retryAt:Math.max(state.cooldownUntil,claim?state.nextClaimAt:0)};
  });
  let nextClaim=0, verifyBeforeClaim=false;
  async function checkClaim(action,id){
    let result;
    try {
      result=await command(action,id,true,false,0);
    } catch (error) {
      // Only a local policy-bridge error before HTTP can schedule a probe.
      if(!error.deliveryDeferred)throw error;
      result={allowed:false,review:true};
    }
    if(result.allowed)return;
    const review=result.review===true;
    if(review)verifyBeforeClaim=true;
    const until=review?clock()+10000:result.retryAt;
    throw Object.assign(deferred(until,review),{
      localClaimGate:true,claimOwnerBusy:!review&&result.ownerBusy===true,policyUnavailable:review
    });
  }
  return {
    async begin(action){
      const id=crypto.randomInt(1,2**48),claim=action==="claim";
      if(claim){
        // A failed policy read never authorizes a request. First verify
        // locally without writing, then reserve again under the mutex.
        if(verifyBeforeClaim)await checkClaim("read",0);
        await checkClaim("reserve",id);
        verifyBeforeClaim=false;
      }else{
        const result=await command("reserve",id,false,false,0);
        if(!result.allowed)throw deferred(result.retryAt,result.review);
      }
      return {id,claim};
    },
    async success(ticket,result){
      const value=await command("success",ticket.id,ticket.claim,ticket.claim&&!result.job,0);
      if(!value.allowed)throw deferred(value.retryAt,value.review);
      if(ticket.claim)nextClaim=value.retryAt;
    },
    async failed(ticket,error){
      const value=await command("failure",ticket.id,ticket.claim,false,error.retryAt||0);
      if(!value.allowed)throw deferred(value.retryAt,value.review);
      error.retryAt=Math.max(error.retryAt||0,value.retryAt);error.deliveryDeferred=true;
    },
    nextClaimDelay(){return Math.max(0,nextClaim-clock());}
  };
}
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const derive = (secret, purpose) => crypto.createHmac("sha256", secret).update(`ais-document-relay-v1:${purpose}`).digest();
function failure(message, status = 503) { return Object.assign(new Error(message), { statusCode: status }); }
function encrypt(secret, value, id, direction) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", derive(secret, "encryption"), iv);
  cipher.setAAD(Buffer.from(`${id}:${direction}`));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  const result = Buffer.concat([iv, cipher.getAuthTag(), bytes]);
  if (result.length > MAX_BYTES) throw failure("Документ превышает размер задания очереди.", 413);
  return result;
}
function decrypt(secret, bytes, id, direction) {
  if (bytes.length < 28 || bytes.length > MAX_BYTES) throw failure("Повреждён пакет обработки документов.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", derive(secret, "encryption"), bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${id}:${direction}`));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
}
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason || failure("Обработка отменена.", 499)); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, {once: true});
  });
}
// Every client in this process shares one reservation/HTTP/completion turn.
// Waiting is local and abortable; no competing call can replace operationId.
const networkTurns = [];
let networkTurnActive = false;
function acquireNetworkTurn(signal, action, deadlineAt = Infinity) {
  return new Promise((resolve, reject) => {
    let timer;
    const entry = {priority: action === "renew", grant() {
      clearTimeout(timer); signal?.removeEventListener("abort", abort);
      networkTurnActive = true;
      let released = false;
      resolve(() => { if (!released) { released = true; networkTurnActive = false; advance(); } });
    }};
    const remove = error => {
      const index = networkTurns.indexOf(entry);
      if (index >= 0) networkTurns.splice(index, 1);
      clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(error);
    };
    const abort = () => remove(signal.reason || failure("Обработка отменена.", 499));
    function advance() {
      if (!networkTurnActive && networkTurns.length) {
        const urgent = networkTurns.findIndex(item => item.priority);
        networkTurns.splice(urgent < 0 ? 0 : urgent, 1)[0].grant();
      }
    }
    if (signal?.aborted) { abort(); return; }
    const wait = Math.min(30000, deadlineAt - Date.now());
    if (wait <= 0) { remove(deferred(Date.now() + 30000)); return; }
    timer = setTimeout(() => remove(deferred(Date.now() + 30000)), wait);
    signal?.addEventListener("abort", abort, {once:true});
    networkTurns.push(entry); advance();
  });
}
function createClient(secret, options = {}) {
  if (!/^[a-f0-9]{64}$/.test(secret || "")) throw failure("Ключ защищённой очереди не настроен.");
  const fetcher = options.fetch || fetch;
  const base = options.base || BASE;
  const networkPolicy=options.networkPolicy||createNetworkPolicy();
  async function call(action, payload = {}, signal, timing = {}) {
    const deadlineAt = Number.isFinite(timing.deadlineAt) ? timing.deadlineAt : Infinity;
    const release = await acquireNetworkTurn(signal, action, deadlineAt);
    try {
    signal?.throwIfAborted();
    // Reserve+HTTP share the existing 20-second request budget. A worker also
    // supplies its last confirmed lease deadline; queuing never extends it.
    const requestDeadline = Math.min(Date.now() + 20000, deadlineAt);
    const ticket=await networkPolicy.begin(action);
    let result, relayHttpStatus = 0;
    try {
    signal?.throwIfAborted();
    const body = JSON.stringify(payload), resource = `/wp-json/ais-document-relay/v1/${action}`;
    const timestamp = String(Math.floor(Date.now() / 1000)), nonce = crypto.randomBytes(16).toString("hex");
    const proof = crypto.createHmac("sha256", derive(secret, "authentication"))
      .update(["POST", resource, timestamp, nonce, hash(body)].join("\n")).digest("hex");
    const remaining = requestDeadline - Date.now();
    if (remaining <= 0) throw failure("Истекло время ожидания сетевого запроса.");
    const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(remaining)]) : AbortSignal.timeout(remaining);
    const endpoint = base.endsWith(".php") ? `${base}?action=${action}` : `${base}/${action}`;
    timing.onSent?.(Date.now());
    const response = await fetcher(endpoint, {method: "POST", redirect: "error", signal: requestSignal,
      headers: {"Content-Type": "application/json", "X-AIS-Timestamp": timestamp, "X-AIS-Nonce": nonce, "X-AIS-Signature": proof}, body});
    relayHttpStatus = response.status;
    // Read incrementally so a broken endpoint cannot exhaust the worker's memory.
    let length = 0; const chunks = [];
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 1024 * 1024) throw failure("Сайт вернул слишком большой ответ очереди.");
      chunks.push(chunk);
    }
    try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw Object.assign(failure(`Очередь zifra-plus.ru недоступна (HTTP ${response.status}).`),{retryAt:retryAfter(response.headers.get("Retry-After"))}); }
    if (!response.ok) {
      const noWorker = action === "submit" && payload.kind === "pdf" && response.status === 503
        && String(result?.message || "").startsWith("Нет доступного компьютера с LibreOffice.");
      throw Object.assign(failure("Очередь отклонила запрос.", response.status), {
        retryAt: retryAfter(response.headers.get("Retry-After")), pdfUnclaimed: noWorker
      });
    }
    } catch(error) {
      // Keep response status even for a proxy's HTML error. The default
      // failure() status (503) is not evidence that the remote service was busy.
      if (error instanceof Error && Object.isExtensible(error)) error.relayHttpStatus = relayHttpStatus;
      // An explicit caller cancellation is not a provider/network failure. Its
      // separate owner-authenticated cancel still observes shared cooldowns.
      if(signal?.aborted)await networkPolicy.success(ticket,{});
      else await networkPolicy.failed(ticket,error);
      throw error;
    }
    // Recording a confirmed reply is local. A blocked checkpoint must
    // not turn a successful HTTP response into a second failure write.
    await networkPolicy.success(ticket,result);
    return result;
    } finally { release(); }
  }
  async function put(action, identity, bytes, signal) {
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      const data = bytes.subarray(offset, offset + CHUNK_BYTES).toString("base64");
      // Preserve exact offset/bytes, but never replay after an unknown response.
      // The server lease/checkpoint remains the authority for later recovery.
      await call(action, {...identity, offset, data}, signal);
    }
  }
  async function read(identity, size, digest, signal) {
    if (!Number.isSafeInteger(size) || size < 28 || size > MAX_BYTES || !/^[a-f0-9]{64}$/.test(digest || "")) throw failure("Некорректный размер результата очереди.");
    const chunks = []; let length = 0;
    while (length < size) {
      const part = await call("read", {...identity, offset: length}, signal);
      const bytes = Buffer.from(String(part.data || ""), "base64");
      if (!bytes.length || bytes.length > CHUNK_BYTES || length + bytes.length > size) throw failure("Повреждён фрагмент документа.");
      chunks.push(bytes); length += bytes.length;
    }
    const bytes = Buffer.concat(chunks);
    if (hash(bytes) !== digest) throw failure("Контрольная сумма документа не совпадает.");
    return bytes;
  }
  async function run(kind, payload, {signal, timeoutMs = 6 * 60 * 1000, onProgress, deferUnclaimed = false, pdfFollows = false} = {}) {
    if (!KINDS.includes(kind)) throw failure("Недопустимый вид обработки.", 400);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(failure("Серверы не завершили обработку вовремя. Проверьте доступные компьютеры.")), timeoutMs);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const id = crypto.randomBytes(16).toString("hex"), owner = crypto.randomBytes(32).toString("hex");
    const request = {kind, payload};
    if (kind === "pdf" && deferUnclaimed && pdfFollows === true) request.pdfFollows = true;
    const input = encrypt(secret, request, id, "input");
    const identity = {id, owner}; let submitted = false;
    let stage = "submit";
    try {
      // Remember before sending: even a lost response must be followed by cancellation.
      submitted = true;
      await call("submit", {...identity, kind, size: input.length, digest: hash(input)}, combined);
      stage = "put";
      await put("put", identity, input, combined);
      // The relay cannot claim an "uploading" job. Once commit is attempted
      // even a lost reply is ambiguous, so never requeue based on HTTP alone.
      stage = "commit";
      await call("commit", identity, combined);
      stage = "status";
      const queuedAt = Date.now();
      for (;;) {
        combined.throwIfAborted();
        const status = await call("status", identity, combined);
        onProgress?.(status);
        // A worker can lose its channel just after the health check. Release
        // the scarce CGI slot only after a confirmed withdrawal, never after
        // a transport error or an attempt that has already started.
        if (deferUnclaimed && kind === "pdf" && status.state === "queued" && status.attempts === 0
            && Date.now() - queuedAt >= 75000) {
          const withdrawn = await call("cancel", identity, combined);
          if (withdrawn?.ok !== true) throw failure("Очередь не подтвердила отмену документа.");
          submitted = false;
          throw Object.assign(failure("Ожидание исполнителя PDF."), {pdfUnclaimed: true});
        }
        if (status.state === "complete") {
          stage = "read";
          const bytes = await read(identity, status.size, status.digest, combined);
          const result = decrypt(secret, bytes, id, "output");
          stage = "ack";
          await call("ack", identity, combined);
          submitted = false;
          if (!result.ok) throw failure(result.error || "Не удалось обработать документ.");
          return result.result;
        }
        if (["cancelled", "failed"].includes(status.state)) throw failure("Задание отменено или исполнитель недоступен. Повторите обработку.");
        await pause(POLL_MS, combined);
      }
    } catch (error) {
      if (deferUnclaimed && kind === "pdf" && !combined.aborted && error instanceof Error && Object.isExtensible(error)) {
        const http = error.relayHttpStatus;
        const network = http === 0 && (["TimeoutError", "AbortError"].includes(error.name)
          || ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT",
              "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT"].includes(error.cause?.code || error.code));
        error.pdfStage = stage;
        if ((stage === "submit" || stage === "put")
          && (network || [408, 429, 500, 502, 503, 504].includes(http))) error.pdfUnclaimed = true;
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      if (submitted) await call("cancel", identity).catch(() => null);
    }
  }
  return {call, put, read, run, nextClaimDelay:()=>networkPolicy.nextClaimDelay(), encrypt: (value, id, direction) => encrypt(secret, value, id, direction), decrypt: (bytes, id, direction) => decrypt(secret, bytes, id, direction)};
}
async function fromStorage(storageRoot, options) {
  const keys = JSON.parse(await fs.readFile(path.join(storageRoot, "program-site-keys.json"), "utf8"));
  return createClient(keys.shop, options);
}
function startWorker({getClient, getCapabilities, execute, isPaused = () => false, onError = () => {}, workerId}) {
  const worker = workerId || hash(`${os.hostname().toLowerCase()}\0${process.cwd()}`).slice(0, 32);
  let stopped = false, busy = false, timer = null, current = null, lastError = "", completed = 0;
  async function tick() {
    if (stopped || busy) return;
    busy = true;
    let renewal = null, leaseTimer = null;
    let nextPollMs=POLL_MS;
    try {
      const client = await getClient();
      const capabilities = isPaused() ? [] : await getCapabilities();
      let claimSentAt = Date.now();
      const claim = await client.call("claim", {worker, capabilities}, undefined, {onSent:at=>{claimSentAt=at;}});
      lastError = "";
      if (!claim.job || stopped) {nextPollMs=Math.max(30000,client.nextClaimDelay?.()||30000);return;}
      const {id, lease, kind, size, digest} = claim.job;
      const identity = {id, lease, worker};
      const controller = new AbortController(); current = controller;
      let renewBusy = false, leaseActive = true, leaseDeadline = claimSentAt + 40000;
      const armLease = () => {
        clearTimeout(leaseTimer);
        const remaining = leaseDeadline - Date.now();
        if (remaining <= 0) controller.abort(failure("Срок задания очереди истёк.", 409));
        else leaseTimer = setTimeout(() => controller.abort(failure("Срок задания очереди истёк.", 409)), remaining);
      };
      armLease();
      renewal = setInterval(async () => {
        if (renewBusy || controller.signal.aborted) return;
        renewBusy = true;
        try {
          let sentAt = 0;
          await client.call("renew", identity, controller.signal, {deadlineAt:leaseDeadline,onSent:at=>{sentAt=at;}});
          if (!leaseActive || controller.signal.aborted) return;
          // Use request start, not response time: a slow response cannot grant
          // a fictitious extension beyond the server's 40-second lease.
          leaseDeadline = sentAt + 40000; armLease();
        }
        catch (error) { if (error.statusCode === 409 || Date.now() >= leaseDeadline) controller.abort(error); }
        finally { renewBusy = false; }
      }, 8000);
      try {
        const bytes = await client.read(identity, size, digest, controller.signal);
        const request = client.decrypt(bytes, id, "input");
        if (request.kind !== kind || !KINDS.includes(kind)) throw failure("Некорректное задание очереди.");
        let result;
        try { result = {ok: true, result: await execute(kind, request.payload, controller)}; }
        catch (error) { controller.signal.throwIfAborted(); result = {ok: false, error: String(error.message || error).slice(0, 500)}; }
        const output = client.encrypt(result, id, "output");
        await client.call("result-start", {...identity, size: output.length, digest: hash(output)}, controller.signal);
        await client.put("result-put", identity, output, controller.signal);
        await client.call("complete", identity, controller.signal);
        completed++;
        // The sender polls for completion every POLL_MS. Allow it one extra
        // interval to collect the result and commit the next PDF. A premature
        // empty claim would put this worker back on the 30–60 s idle schedule.
        if (kind === "pdf" && result.ok && request.pdfFollows === true) nextPollMs = 2 * POLL_MS;
      } finally { leaseActive = false; clearTimeout(leaseTimer); current = null; }
    } catch (error) {
      // Only a claim denied before sending may recheck the local gate
      // promptly. Every attempt re-reads both provider cooldowns.
      const localGate=error.localClaimGate===true && error.deliveryDeferred;
      nextPollMs=Math.max(localGate?POLL_MS:60000,(Number(error.retryAt)||0)-Date.now());
      if (localGate && error.claimOwnerBusy) return;
      const message = error.policyUnavailable ? "Очередь документов: локальная проверка сетевых ограничений временно недоступна."
        : error.deliveryDeferred?"Очередь документов: действует сетевая пауза.":"Очередь документов временно недоступна.";
      if (message !== lastError) onError(message);
      lastError = message;
    } finally {
      clearInterval(renewal); clearTimeout(leaseTimer); busy = false;
      if (!stopped) timer = setTimeout(tick, Math.min(2147483647,nextPollMs));
    }
  }
  timer = setTimeout(tick, 0);
  return {stop() { stopped = true; clearTimeout(timer); current?.abort(failure("Исполнитель остановлен.")); },
    status: () => ({worker, active: Boolean(current), busy, completed, error: lastError, pollMs: POLL_MS})};
}
async function mapConcurrent(items, concurrency, processItem) {
  let next = 0; const results = new Array(items.length);
  await Promise.all(Array.from({length: Math.min(items.length, Math.max(1, Math.min(6, concurrency || 1)))}, async () => {
    while (next < items.length) { const index = next++; results[index] = await processItem(items[index], index); }
  }));
  return results;
}
module.exports = {BASE, POLL_MS, CHUNK_BYTES, MAX_BYTES, hash, derive, encrypt, decrypt, createClient, fromStorage, startWorker, mapConcurrent, createNetworkPolicy, retryAfter, NETWORK_STATE_HELPER};
