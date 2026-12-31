"use strict";
// Simulated bound spreadsheet. No real triggers, requests or edits.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");
const XLSX = require("../vendor/sheetjs/xlsx.full.min.js");
const { parsePartnerApplications, buildPartnerRegistryScript } = require("../app-server.js");
const text = buildPartnerRegistryScript("a".repeat(64));
assert.ok(text.startsWith("/** @OnlyCurrentDoc */"));
assert.ok(!text.includes("__AIS_PAIR__"));
const headers = ["Внесено в реестр", "Отметка времени", "Ваше ФИО", "Место проживания",
  "Мобильный телефон (желательно с WhatsApp)", "Адрес электронной почты"];
const serial = 46375.14357252315;
const row = [false, serial, "Тест Иван Иванович", "Город", "8 900 000 00 01", "TEST@example.test"];
const other = [...row]; other[1] -= 1;
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([headers,row,other]),"Ответы на форму (1)");
const bytes = XLSX.write(wb,{type:"buffer",bookType:"xlsx"});
const [app, previous] = parsePartnerApplications(bytes).applications;
assert.equal(app.received, "2026-12-19T03:26:45");
assert.notEqual(app.registryKey,previous.registryKey);
assert.equal(parsePartnerApplications(Buffer.from(XLSX.utils.sheet_to_csv(
  XLSX.utils.aoa_to_sheet([headers,[false,"19.12.2026 3:26:45",row[2],"","+79000000001","test@example.test"]])
))).applications[0].registryKey,app.registryKey);
const id = app.registryKey;
const dbPending = (contracts,confirmed=[]) => JSON.parse(execFileSync("php",["-r",
  'define("AIS_GATEWAY_LIBRARY_ONLY",true);require "gateway.php";echo json_encode(gateway_partner_registry_pending(...json_decode(stream_get_contents(STDIN),true)));'
],{cwd:require("node:path").resolve(__dirname,".."),input:JSON.stringify([contracts,confirmed]),encoding:"utf8"}));
const saved = {partnerApplicationKey:id};
assert.deepEqual(dbPending([{name:row[2],email:row[5]}, {partnerApplicationKey:"invalid"}]),[]);
assert.deepEqual(dbPending([saved,saved]),[id]);
assert.deepEqual(dbPending([saved],[id]),[]);
const toRow = source => [false,new Date((source[1]-25569)*86400000),...source.slice(2)];
let grid=[headers,toRow(other),toRow(row)], pending=[], writes=[], requests=[], scheduled=0, formula="", reorder=false;
const properties = new Map();
const sheet={
  getName:()=>"Ответы на форму (1)",
  getParent:()=>({getSpreadsheetTimeZone:()=>"Europe/Moscow"}),
  getDataRange:()=>({getValues:()=>grid.map(r=>[...r])}),
  getRange(n,c){
    if(n==="A1") return {getValue:()=>headers[0]};
    assert.equal(c,1);
    return {
      getValues(){
        if (reorder) { reorder=false; [grid[1],grid[2]]=[grid[2],grid[1]]; }
        return [[...grid[n-1]]];
      },
      getFormula:()=>formula,
      setValue(value){ assert.equal(value,true); grid[n-1][0]=value;writes.push(n); }
    };
  }
};
const context={
  Date, console:{log(){}},
  SpreadsheetApp:{getActiveSpreadsheet:()=>({getId:()=>"1SQXe2d9O3y6UGIn0iKocm9Yw9N8hCsWB1yf7QrS0qjY",
    getSheetById:n=>n===723332815?sheet:null}),flush(){}},
  PropertiesService:{getUserProperties:()=>({
    setProperty:(k,v)=>properties.set(k,v),getProperty:k=>properties.get(k)
  })},
  LockService:{getScriptLock:()=>({tryLock:()=>true,releaseLock(){}})},
  ScriptApp:{getProjectTriggers:()=>[],newTrigger(name){
    assert.equal(name,"syncAisPartnerRegistry");
    return {timeBased:()=>({everyMinutes:n=>({create(){assert.equal(n,1);scheduled++;}})})};
  }},
  Utilities:{getUuid:crypto.randomUUID,DigestAlgorithm:{SHA_256:"sha256"},Charset:{UTF_8:"utf8"},
    computeDigest:(alg,v,enc)=>[...crypto.createHash(alg).update(v,enc).digest()].map(byte=>byte>127?byte-256:byte),
    formatDate:(d,zone,format)=>{assert.equal(zone,"Europe/Moscow");assert.equal(format,"yyyy-MM-dd'T'HH:mm:ss");return d.toISOString().slice(0,19);}
  },
  UrlFetchApp:{fetch(url,options){
    assert.equal(url,"https://edu-plus.ru/lms/api/contracts/partner-registry-sync");
    assert.equal(options.followRedirects,false);
    const request=JSON.parse(options.payload);
    assert.match(request.token,/^[0-9a-f]{64}$/);
    assert.doesNotMatch(options.payload,/Иван|example\.test|7900/);
    requests.push(request);
    return {getResponseCode:()=>200,getContentText:()=>JSON.stringify({connected:true,pending})};
  }}
};
vm.runInNewContext(text,context);
context.installAisPartnerRegistry();
assert.equal(scheduled,1);
assert.deepEqual(writes,[]);
assert.equal(requests[0].pair,"a".repeat(64));
pending=dbPending([saved]);
const run = () => { context.syncAisPartnerRegistry(); return requests.at(-1).done; };
assert.deepEqual(run(),[id]);
assert.deepEqual(writes,[3]);
assert.equal(grid[1][0],false);
assert.deepEqual(run(),[id]); // retry after lost acknowledgement
assert.deepEqual(writes,[3]);
grid=[headers,toRow(row),toRow(row)];
assert.deepEqual(run(),[]); // ambiguous
grid=[headers,toRow(row),toRow(other)];
formula="=FALSE()";
assert.deepEqual(run(),[]);
formula="";
reorder=true;
assert.deepEqual(run(),[]); // moved while the sheet was being read
assert.deepEqual(writes,[3]);
assert.deepEqual(run(),[id]);
assert.deepEqual(writes,[3,3]);
console.log("Partner registry: bound script, round trip, committed keys, duplicate, retry and reordering checks OK");
