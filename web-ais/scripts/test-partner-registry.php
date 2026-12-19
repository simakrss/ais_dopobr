<?php
// Isolated in-memory test of the actual Google callback and read-only access to the register.
declare(strict_types=1);
function requireCheck(bool $ok): void { if (!$ok) throw new Exception('Unexpected result: '.debug_backtrace()[0]['line']); }
class TestResponse extends Exception {
    public function __construct(public int $status,public array $data) {parent::__construct('Response');}
}
function gateway_database_demo_mode_enabled(): bool { return false; }
function gateway_shared_state_key(): string {return 'main';}
function gateway_record_locks_pdo(): PDO {return $GLOBALS['db'];}
function gateway_shared_state_meta(PDO $pdo): array {return ['revision'=>$GLOBALS['revision']];}
function gateway_shared_state_read_collection(PDO $pdo,string $collection): array {
    requireCheck($collection==='contracts');
    return $GLOBALS['contracts'];
}
function gateway_json(int $status,array $payload): void {throw new TestResponse($status,$payload);}
function gateway_fail(int $status,string $message): void {gateway_json($status,['error'=>$message]);}
function callbackTest(array $request,int $expected=200): array {
    try {gateway_partner_registry_sync(json_encode($request));}
    catch (TestResponse $result) {
        requireCheck($result->status===$expected);
        return $result->data;
    }
    throw new Exception('Expected a response');
}
$source=file_get_contents(__DIR__.'/../gateway.php');
$start=strpos($source,'function gateway_partner_registry_pending(');
$end=strpos($source,'function gateway_shared_state_read_collection(', $start);
eval(substr($source,$start,$end-$start));
$db=new PDO('sqlite::memory:');
$db->sqliteCreateFunction('UNIX_TIMESTAMP','time',0);
$db->exec('CREATE TABLE ais_partner_registry_sync (state_key TEXT PRIMARY KEY,access_hash TEXT,pair_hash TEXT,pair_until INTEGER,checked_revision INTEGER,last_seen INTEGER,unresolved INTEGER,confirmed TEXT)');
$token=bin2hex(random_bytes(32));
$pair=bin2hex(random_bytes(32));
$db->prepare("INSERT INTO ais_partner_registry_sync VALUES ('main','',?,?,-1,0,0,'[]')")->execute([hash('sha256',$pair),time()+60]);
$revision=1;
$contracts=[];
callbackTest([],401);
callbackTest(['token'=>$token],403);
requireCheck(callbackTest(compact('pair','token'))===['connected'=>true]);
callbackTest(compact('pair','token'),403);
requireCheck(callbackTest(compact('token'))===['pending'=>[]]);
$id=hash('sha256','saved');
$other=hash('sha256','missing');
$contracts=[['partnerApplicationKey'=>$id,'email'=>'hidden@example.test'],['partnerApplicationKey'=>$other]];
$revision++;
requireCheck(callbackTest(compact('token'))===['pending'=>[$id,$other]]);
callbackTest(['token'=>$token,'done'=>[$id,hash('sha256','unknown')],'checked'=>2]);
requireCheck((int)$db->query('SELECT unresolved FROM ais_partner_registry_sync')->fetchColumn()===1);
requireCheck(callbackTest(compact('token'))===['pending'=>[$other]]);
callbackTest(['token'=>$token,'done'=>[$other],'checked'=>1]);
$revision++;
requireCheck(callbackTest(compact('token'))===['pending'=>[]]);
requireCheck(json_decode($db->query('SELECT confirmed FROM ais_partner_registry_sync')->fetchColumn(),true)===[$id,$other]);
$db->exec("UPDATE ais_partner_registry_sync SET access_hash=''");
callbackTest(compact('token'),403);
echo "Partner registry callback OK\n";
