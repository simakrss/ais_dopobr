"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const migration = require("../mysql-host-migration.js");
const OLD = "vh458.timeweb.ru", NEW = "bitrix426.timeweb.ru";
const connection = `Driver={MySQL};Server={${OLD}};Port=3306;Database={fixture};Uid={fixture};Pwd={a;Server=${OLD};z};SslMode=Required`;
const target = connection.replace(`Server={${OLD}}`, `Server={${NEW}}`);

function fixture(settings = { studentApplicationsMySqlConnectionString: connection }, overrides = {}) {
  let state = structuredClone(settings), time = 0, calls = 0, commits = 0;
  const environment = {}, reports = [];
  const hooks = { settings: () => state, environment, now: () => time, idle: async () => true,
    hasPendingChanges: async () => false, probe: async () => { calls++; },
    commit: async (before, env, items) => {
      assert.equal(migration.unchanged(before, state), true);
      commits++;
      for (const item of items) (item.scope === "env" ? environment : state)[item.key] = item.after;
      return true;
    }, report: item => reports.push(item), ...overrides };
  return { hooks, migrator: migration.createMigrator(hooks), reports, environment,
    get state() { return state; }, set state(value) { state = value; },
    get calls() { return calls; }, get commits() { return commits; }, advance: () => { time += 60001; } };
}

(async () => {
  assert.equal(migration.moveConnection(connection).after, target);
  assert.equal(migration.parseConnection(target).pwd, `a;Server=${OLD};z`);
  assert.equal(migration.moveConnection(`host = ${OLD}  ;Pwd=x`).after, `host = ${NEW}  ;Pwd=x`);
  for (const value of [`Server=db.company.test;Pwd=${OLD}`, "Server=localhost;Pwd=x", "Server=127.0.0.1;Pwd=x", target,
    `Server=${OLD};Host=other.test;Pwd=x`, `Server=${OLD};Server=${OLD};Pwd=x`, `Pwd={Server=${OLD}}`, ""]) {
    assert.equal(migration.moveConnection(value), null, "Custom hosts, password text and ambiguous aliases are not migrated");
  }
  const f = fixture();
  await Promise.all([f.migrator.run(), f.migrator.run(), f.migrator.run()]);
  assert.equal(f.calls, 1); assert.equal(f.commits, 1); assert.equal(f.state.studentApplicationsMySqlConnectionString, target);
  f.advance(); await f.migrator.run(); assert.equal(f.commits, 1, "Idempotent after success");
  assert.ok(!JSON.stringify(f.reports).includes("Pwd"));

  const failed = fixture(undefined, { probe: async () => { throw Object.assign(Error("private password in raw driver message"), { code: "ETIMEDOUT" }); } });
  assert.equal(await failed.migrator.run(), false); assert.equal(failed.commits, 0);
  assert.equal(failed.state.studentApplicationsMySqlConnectionString, connection);
  assert.ok(!JSON.stringify(failed.reports).includes("password"));
  failed.hooks.probe = async () => {}; await failed.migrator.run(); assert.equal(failed.commits, 0, "Bounded retries");
  failed.advance(); await failed.migrator.run(); assert.equal(failed.commits, 1, "Retry succeeds when network returns");

  const busy = fixture(undefined, { idle: async () => false });
  await busy.migrator.run(); assert.equal(busy.calls, 0);
  busy.hooks.idle = async () => true; await busy.migrator.run(); assert.equal(busy.commits, 1, "Busy windows do not consume retry interval");
  const pending = fixture(undefined, { hasPendingChanges: async () => true });
  await pending.migrator.run(); assert.equal(pending.commits, 0); assert.equal(pending.calls, 0, "Do not move an offline queue to another backend");

  assert.equal(migration.destination("vh486.timeweb.ru"), NEW);
  const queue = { backendId: "old", operations: [{ baseRevision: 10, patch: { meta: { test: true } } }] };
  const safe = fixture(undefined, { hasPendingChanges: async () => true, probe: async () => 11,
    canCarryQueue: candidate => migration.canCarryQueue(candidate, queue, "old") });
  assert.equal(await safe.migrator.run(), true);
  const verified = { ...migration.plan({studentApplicationsMySqlConnectionString:connection})[0], verifiedRevision: 11 };
  assert.equal(migration.canCarryQueue(verified, queue, "other"), false);
  assert.equal(migration.canCarryQueue({...verified, verifiedRevision:9}, queue, "old"), false);
  assert.equal(migration.canCarryQueue({...verified, to:"other.test"}, queue, "old"), false);
  assert.equal(migration.canCarryQueue(verified, {...queue, operations:[{baseRevision:10,data:{}}]}, "old"), false);

  const raced = fixture();
  raced.hooks.probe = async () => { raced.state.studentApplicationsMySqlConnectionString = "Server=custom.example;Pwd=other"; };
  await raced.migrator.run(); assert.equal(raced.commits, 0, "Concurrent administrator connection wins");
  const selectorRace = fixture();
  selectorRace.hooks.probe = async () => { selectorRace.state.sharedRecordLocksMySqlUseApplicationsConnection = false; };
  await selectorRace.migrator.run(); assert.equal(selectorRace.commits, 0);
  const becameBusy = fixture();
  becameBusy.hooks.probe = async () => { becameBusy.hooks.idle = async () => false; };
  await becameBusy.migrator.run(); assert.equal(becameBusy.commits, 0);

  const dedicated = migration.plan({ sharedRecordLocksMySqlUseApplicationsConnection: false,
    sharedRecordLocksMySqlHost: OLD, sharedRecordLocksMySqlPort: 3306, sharedRecordLocksMySqlDatabase: "fixture",
    sharedRecordLocksMySqlUser: "fixture", sharedRecordLocksMySqlPassword: "password" });
  assert.equal(dedicated.length, 1); assert.equal(dedicated[0].shared, true); assert.equal(dedicated[0].after, NEW);
  const env = fixture({}); env.environment.AIS_RECORD_LOCKS_MYSQL_CONNECTION_STRING = connection;
  await env.migrator.run(); assert.equal(env.environment.AIS_RECORD_LOCKS_MYSQL_CONNECTION_STRING, target);
  assert.deepEqual(env.state, {}, "Environment credentials never copied into settings");
  for (const key of migration.CONNECTION_FIELDS) {
    const each = fixture({ [key]: connection, keep: "untouched" }); await each.migrator.run();
    assert.equal(each.state[key], target); assert.equal(each.state.keep, "untouched");
  }

  let queries = [], destroyed = 0, options;
  const driver = { createConnection: async value => { options = value; return {
    query: async (request, values) => { queries.push({ request, values }); return [[{ revision: 42 }]]; },
    destroy: () => { destroyed++; }
  }; } };
  await migration.probe(driver, migration.plan({ studentApplicationsMySqlConnectionString: connection })[0], "fixture-state");
  assert.equal(options.host, NEW); assert.equal(options.password, `a;Server=${OLD};z`); assert.equal(destroyed, 1);
  assert.ok(queries.every(q => q.request.sql.startsWith("SELECT ") && q.request.timeout === 2500));
  assert.deepEqual(queries[1].values, ["fixture-state"]);
  const missing = { createConnection: async () => ({ query: async () => [[]], destroy: () => { destroyed++; } }) };
  await assert.rejects(migration.probe(missing, migration.plan({ studentApplicationsMySqlConnectionString: connection })[0]), /SHARED_STATE_MISSING/);
  assert.equal(destroyed, 2);

  // Exercise the real application commit queue, not a second implementation.
  const source = fs.readFileSync(path.join(__dirname, "../app-server.js"), "utf8");
  const deploy = fs.readFileSync(path.join(__dirname, "deploy-lms.ps1"), "utf8");
  const runtimeFiles = deploy.match(/\$runtimeMirrorFiles = @\(([\s\S]*?)\r?\n\)/)[1];
  assert.ok(runtimeFiles.includes('"mysql-host-migration.js"'), "The cloud worker must receive the new dependency in its private runtime too");
  const extract = name => source.match(new RegExp(`^async function ${name}\\([^]*?^}`, "m"))[0];
  const snapshot = { studentApplicationsMySqlConnectionString: connection, unrelated: "memory" };
  let disk = { ...snapshot, unrelated: "new disk value" }, written = null, poolClosures = 0;
  const close = async () => { poolClosures++; };
  const context = vm.createContext({ serverSettings: { ...snapshot }, serverSettingsSaveQueue: Promise.resolve(),
    mysqlHostMigration: migration, localMySqlHostMigrationIdle: () => true, process: { env: {} },
    fs: { readFile: async () => JSON.stringify(disk) }, SERVER_SETTINGS_PATH: "fixture",
    readSharedApplicationStatePendingDocument: async () => ({ operations: [] }),
    writeJsonAtomic: async (name, next) => { written = next; }, sharedStateMySqlUnavailableUntil: 100,
    closeSharedRecordLocksStorage: close, closeStudentApplicationsMySqlStorage: close,
    closeAssistantStatisticsMySqlStorage: close, closeAdvertisingAbitMySqlStorage: close, closeAdvertisingMoodleMySqlStorage: close });
  vm.runInContext(extract("commitLocalMySqlHostMigration"), context);
  assert.equal(await context.commitLocalMySqlHostMigration(snapshot, {}, migration.plan(snapshot)), true);
  assert.equal(written.studentApplicationsMySqlConnectionString, target); assert.equal(written.unrelated, "new disk value");
  assert.equal(poolClosures, 5); assert.equal(context.sharedStateMySqlUnavailableUntil, 0);
  assert.ok(!JSON.stringify(written.mysqlHostMigrations).includes("Pwd"));
  context.serverSettings = { ...snapshot }; disk = { ...snapshot, studentApplicationsMySqlConnectionString: "Server=changed" }; written = null;
  assert.equal(await context.commitLocalMySqlHostMigration(snapshot, {}, migration.plan(snapshot)), false);
  assert.equal(written, null, "Changed on-disk connection is preserved");

  context.crypto = require("node:crypto");
  context.SHARED_STATE_MYSQL_KEY = "main";
  context.parseSharedRecordLocksMySqlConnectionString = migration.parseConnection;
  context.getSharedRecordLocksMySqlConnectionString = () => context.serverSettings.studentApplicationsMySqlConnectionString;
  vm.runInContext(source.match(/^function sharedApplicationStateMySqlBackendId\([^]*?^}/m)[0],context);
  disk = { ...snapshot }; context.serverSettings = { ...snapshot };
  queue.backendId = context.sharedApplicationStateMySqlBackendId();
  context.readSharedApplicationStatePendingDocument = async () => queue;
  assert.equal(await context.commitLocalMySqlHostMigration(snapshot, {}, [verified]), true);
  context.serverSettings = JSON.parse(JSON.stringify(written));
  assert.equal(context.sharedApplicationStateMySqlBackendId(), queue.backendId);
  context.serverSettings.studentApplicationsMySqlConnectionString = target.replace("Database={fixture}", "Database={another}");
  assert.notEqual(context.sharedApplicationStateMySqlBackendId(), queue.backendId);

  console.log("MySQL migration: host-only changes, custom/ambiguous settings, all connection forms, read-only probes, timeouts, retry, single flight, idle/offline guards and real atomic commit/CAS: OK");
})().catch(error => { console.error(error); process.exitCode = 1; });
