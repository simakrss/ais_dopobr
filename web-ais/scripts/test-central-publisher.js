"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { spawnSync } = require("node:child_process");
const publisher = require("./central-publisher.js");
assert.equal(publisher.versionFromSource('const APPLICATION_RELEASE = Object.freeze({ version: "1.7.655" })'), "1.7.655");
assert.throws(() => publisher.versionFromSource('version: "1.7.655"'));
assert.equal(publisher.compareVersions("1.7.655", "1.7.654"), 1);
assert.equal(publisher.compareVersions("1.7.655", "1.7.655"), 0);
assert.equal(publisher.compareVersions("1.7.9", "1.7.10"), -1);
assert.throws(() => publisher.compareVersions("1.7.655-test", "1.7.655"));
assert.deepEqual(publisher.deploymentPaths(["web-ais/app.js", "web-ais/storage/server-settings.json", "web-ais/app.js", "AGENTS.md", "web-ais/../secret"], ["app.js", "styles.css", "../secret"]), ["app.js"]);
assert.equal(publisher.psQuote("a' $(command)"), "'a'' $(command)'");
const config = {repository:"https://github.com/simakrss/ais_dopobr.git",branch:"codex/harden-static-serving",checkout:path.resolve("central-checkout")};
for (const key of ["git","node","powershell","profileDirectory","signingKeyPath","stateDirectory","localRoot"]) config[key]=path.resolve("fixture",key);
assert.equal(publisher.validateConfig(config),config);
const acceptedFtpServers = ["", "vh458.timeweb.ru", "vh486.timeweb.ru", "bitrix426.timeweb.ru"];
const rejectedFtpServers = ["ftp://bitrix426.timeweb.ru", "evil.test", "bitrix426.timeweb.ru/other", "bitrix426.timeweb.ru; command",
  "bitrix426.timeweb.ru.evil.test", "user@bitrix426.timeweb.ru", "bitrix426.timeweb.ru:21", "bitrix426.timeweb.ru#x",
  "bitrix426.timeweb.ru?x", " bitrix426.timeweb.ru", "bitrix426.timeweb.ru\n", "bitrix426.timeweb.ru\r\n", "bitrix427.timeweb.ru",
  "ftp://vh486.timeweb.ru", "vh486.timeweb.ru/other", "vh486.timeweb.ru.evil.test", "vh486.timeweb.ru\n"];
for (const ftpServer of acceptedFtpServers) assert.equal(publisher.validateConfig({...config,ftpServer}).ftpServer,ftpServer);
for (const ftpServer of rejectedFtpServers) assert.throws(()=>publisher.validateConfig({...config,ftpServer}));
for(const changes of [{repository:"https://example.test/fork.git"},{branch:"../other"},{branch:"x; command"},{checkout:config.localRoot},{signingKeyPath:"relative.pem"}]) assert.throws(()=>publisher.validateConfig({...config,...changes}));
assert.throws(()=>publisher.validateConfig({...config,startupMode:true,localRoot:"\\\\server\\share\\app"}));

// A deploy-only commit must not invalidate a previously prepared immutable
// release. Its full signed payload must still be exactly what was uploaded.
const prepared={protocol:1,version:"1.7.656",build:"test-build",commit:"a".repeat(40),createdAt:"2026-11-28T06:14:00.000Z",files:[{path:"app.js",sha256:"1".repeat(64),size:123}],components:[{path:"component.ps1",sha256:"2".repeat(64),size:456}]};
assert.equal(publisher.confirmPublishedRelease(structuredClone(prepared),prepared,"1.7.656").commit,prepared.commit);
assert.throws(()=>publisher.confirmPublishedRelease(prepared,prepared,"1.7.657"));
for(const mutation of [
  value=>{value.version="1.7.655";},
  value=>{value.commit="b".repeat(40);},
  value=>{value.build="different-build";},
  value=>{value.createdAt="2026-11-28T07:00:00.000Z";},
  value=>{value.files[0].sha256="3".repeat(64);},
  value=>{value.files[0].size++;},
  value=>{value.files=[];},
  value=>{value.components=[];}
]) {
  const changed=structuredClone(prepared); mutation(changed);
  assert.throws(()=>publisher.confirmPublishedRelease(changed,prepared,"1.7.656"));
}

// Real Windows signature verification: use the already published, non-secret installer.
const root=path.resolve(__dirname,".."), signed=path.join(root,"updates/launcher/install-ais.ps1");
if (!fs.existsSync(signed)) throw Error("Download the published signed installer to updates/launcher before this test.");
const temp=fs.mkdtempSync(path.join(os.tmpdir(),"ais-launcher-signature-"));
const quote=publisher.psQuote;
try {
  const script=`
    $ErrorActionPreference='Stop'
    # Exercise the actual parameter declarations without invoking registration or a real FTP profile.
    $hostCases = @'
${JSON.stringify({accepted:acceptedFtpServers,rejected:rejectedFtpServers})}
'@ | ConvertFrom-Json
    foreach ($scriptName in @('deploy-lms.ps1','register-central-publisher.ps1')) {
      $tokens=$null; $parseErrors=$null
      $ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path ${quote(__dirname)} $scriptName),[ref]$tokens,[ref]$parseErrors)
      if($parseErrors.Count){throw ('Invalid PowerShell syntax: '+$scriptName)}
      $parameter=$ast.ParamBlock.Parameters|Where-Object {$_.Name.VariablePath.UserPath -eq 'FtpServer'}
      if(-not $parameter){throw ('Missing FtpServer parameter: '+$scriptName)}
      $bind=[scriptblock]::Create('param('+$parameter.Extent.Text+'); $FtpServer')
      foreach ($hostName in $hostCases.accepted) {
        if((& $bind -FtpServer $hostName) -cne $hostName){throw ('Approved host rejected by '+$scriptName)}
      }
      foreach ($hostName in $hostCases.rejected) {
        $rejected=$false; try{& $bind -FtpServer $hostName|Out-Null}catch{$rejected=$true}
        if(-not $rejected){throw ('Unapproved host accepted by '+$scriptName)}
      }
    }
    Write-Output 'FTP host validation: manual deploy, task registration and central publisher accept bitrix426 and reject credentials, ports, paths and trailing data.'
    . ${quote(path.join(__dirname,"publisher-startup.ps1"))}
    $definition=New-AisPublisherTaskDefinition -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -PowerShell "$env:WINDIR\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Launcher ${quote(path.join(temp,"run.ps1"))} -WorkingDirectory ${quote(temp)} -AtStartup
    if ([string]$definition.Principal.LogonType -ne 'S4U' -or [string]$definition.Principal.RunLevel -ne 'Limited') { throw 'Startup task must use a limited non-interactive user logon' }
    if (@($definition.Triggers|Where-Object {$_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger'}).Count -ne 1) { throw 'Missing boot trigger' }
    if (@($definition.Triggers|Where-Object {$_.Repetition.Interval -eq 'PT3M'}).Count -ne 1) { throw 'Missing three-minute repetition' }
    if (@($definition.Triggers|Where-Object {$_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger'}).Count) { throw 'Startup task depends on user sign-in' }
    $fixture=Join-Path ${quote(temp)} 'fixture.txt'; [IO.File]::WriteAllText($fixture,'fixture')
    function Get-CimInstance { param($ClassName,$Filter) if($Filter -eq "DeviceID='W:'") { [pscustomobject]@{DriveType=4;ProviderName='\\\\localhost\\fixture'} } else { [pscustomobject]@{DriveType=3} } }
    function Get-SmbShare { param($Name) if($Name -ne 'fixture'){throw 'Unexpected share'}; [pscustomobject]@{Path=${quote(temp)}} }
    if((Resolve-AisPublisherStartupPath 'W:\\fixture.txt') -ne $fixture){throw 'Mapped local share was not resolved to a physical path'}
    $rejected=$false;try{Resolve-AisPublisherStartupPath '\\\\another-server\\share\\file'|Out-Null}catch{$rejected=$true};if(-not $rejected){throw 'Remote share was accepted for startup'}
    . ${quote(path.join(__dirname,"launcher-signature.ps1"))}
    $signed=${quote(signed)}; $thumb='65F97E8E8A4FD85B23624BDAA1F97541AC87ECEB'
    $text=[IO.File]::ReadAllText($signed); $body=Get-AisLauncherBody $text
    if (-not (Test-AisReusableLauncher $signed $body $thumb)) { $s=Get-AuthenticodeSignature -LiteralPath $signed; throw ('Valid launcher was not reusable: '+$s.Status+'; '+$s.StatusMessage+'; body length '+$body.Length) }
    if (Test-AisReusableLauncher $signed ($body+'changed') $thumb) { throw 'Different installer source accepted' }
    if (Test-AisReusableLauncher $signed $body ('0'*40)) { throw 'Wrong publisher accepted' }
    $unsigned=Join-Path ${quote(temp)} 'unsigned.ps1'; [IO.File]::WriteAllText($unsigned,$body)
    if (Test-AisReusableLauncher $unsigned $body $thumb) { throw 'Unsigned launcher accepted' }
    $tampered=Join-Path ${quote(temp)} 'tampered.ps1'; [IO.File]::WriteAllText($tampered,('# changed'+[Environment]::NewLine+$text),(New-Object Text.UTF8Encoding($true)))
    if (Test-AisReusableLauncher $tampered ('# changed'+[Environment]::NewLine+$body) $thumb) { throw 'Tampered signed launcher accepted' }
    Write-Output 'Real signature: unchanged accepted; source change, wrong publisher, unsigned and tampered files rejected.'
  `;
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^PSModulePath$/i.test(key)));
  const result=spawnSync("powershell.exe",["-NoLogo","-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")],{encoding:"utf8",windowsHide:true,timeout:45000,env});
  assert.equal(result.status,0,result.stdout+result.stderr);console.log(result.stdout.trim());
} finally {
  // Delete only the three explicitly created test files, never a computed directory tree.
  for(const name of ["unsigned.ps1","tampered.ps1","fixture.txt"]) {const file=path.join(temp,name);if(fs.existsSync(file))fs.unlinkSync(file);}
  fs.rmdirSync(temp);
}
console.log("Central publisher: release ordering, origin/branch/path restrictions and source-bound signature reuse: OK");
