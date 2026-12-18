"use strict";

// Distributed only as code in the pinned-key, signed local update package.
// Add confirmed moves here before publishing the next release. Never infer a
// database destination from DNS failures, FTP settings or an unsigned response.
const MOVES = Object.freeze([
  Object.freeze({ from: "vh458.timeweb.ru", to: "vh486.timeweb.ru" }),
  Object.freeze({ from: "vh486.timeweb.ru", to: "bitrix426.timeweb.ru" })
]);
const CONNECTION_FIELDS = Object.freeze([
  "studentApplicationsMySqlConnectionString", "sharedRecordLocksMySqlConnectionString",
  "assistantStatisticsMySqlConnectionString", "advertisingAbitMySqlConnectionString",
  "advertisingMoodleMySqlConnectionString"
]);
const ENV_FIELDS = Object.freeze([
  "STUDENT_APPLICATIONS_MYSQL_CONNECTION_STRING", "AIS_RECORD_LOCKS_MYSQL_CONNECTION_STRING",
  "ASSISTANT_STATISTICS_MYSQL_CONNECTION_STRING", "ADVERTISING_ABIT_MYSQL_CONNECTION_STRING",
  "ADVERTISING_MOODLE_MYSQL_CONNECTION_STRING"
]);
const SETTINGS_FIELDS = Object.freeze([...CONNECTION_FIELDS,
  "sharedRecordLocksMySqlUseApplicationsConnection", "sharedRecordLocksMySqlHost",
  "sharedRecordLocksMySqlPort", "sharedRecordLocksMySqlDatabase",
  "sharedRecordLocksMySqlUser", "sharedRecordLocksMySqlPassword"]);

function destination(host) {
  let current = String(host || "").trim().toLowerCase();
  const visited = new Set();
  while (MOVES.some(move => move.from === current)) {
    if (visited.has(current)) throw Error("MYSQL_HOST_MIGRATION_CYCLE");
    visited.add(current);
    current = MOVES.find(move => move.from === current).to;
  }
  return current;
}

function parseConnection(value) {
  const result = {};
  const expression = /(?:^|;)\s*([^=;]+)\s*=\s*(\{[^}]*\}|[^;]*)/g;
  for (const match of String(value || "").matchAll(expression)) {
    let item = match[2].trim();
    if (item.startsWith("{") && item.endsWith("}")) item = item.slice(1, -1);
    result[match[1].trim().toLowerCase().replace(/\s+/g, "")] = item;
  }
  return result;
}

function moveConnection(value) {
  if (typeof value !== "string") return null;
  const matches = [...value.matchAll(/(?:^|;)\s*([^=;]+)\s*=\s*(\{[^}]*\}|[^;]*)/g)]
    .filter(match => /^(?:server|host)$/i.test(match[1].trim()));
  // Ambiguous aliases/duplicate keys must not redirect credentials.
  if (matches.length !== 1) return null;
  const match = matches[0], braced = match[2].startsWith("{");
  const from = (braced ? match[2].slice(1, -1) : match[2]).trim().toLowerCase();
  const to = destination(from);
  if (from === to) return null;
  const position = match.index + match[0].length - match[2].length;
  const whitespace = braced ? "" : (match[2].match(/\s*$/)?.[0] || "");
  const replacement = braced ? `{${to}}` : to + whitespace;
  return { from, to, after: value.slice(0, position) + replacement + value.slice(position + match[2].length) };
}

function sharedSource(settings, environment) {
  if (environment.AIS_RECORD_LOCKS_MYSQL_CONNECTION_STRING) return "env:AIS_RECORD_LOCKS_MYSQL_CONNECTION_STRING";
  if (settings.sharedRecordLocksMySqlConnectionString) return "settings:sharedRecordLocksMySqlConnectionString";
  if (settings.sharedRecordLocksMySqlUseApplicationsConnection !== false) {
    return settings.studentApplicationsMySqlConnectionString
      ? "settings:studentApplicationsMySqlConnectionString" : "env:STUDENT_APPLICATIONS_MYSQL_CONNECTION_STRING";
  }
  return "settings:sharedRecordLocksMySqlHost";
}

function plan(settings, environment = {}) {
  const shared = sharedSource(settings, environment), candidates = [];
  for (const [scope, keys, source] of [["settings", CONNECTION_FIELDS, settings], ["env", ENV_FIELDS, environment]]) {
    for (const key of keys) {
      const move = moveConnection(source[key]);
      if (move) candidates.push({ scope, key, before: source[key], ...move,
        connection: parseConnection(move.after), shared: `${scope}:${key}` === shared });
    }
  }
  const from = String(settings.sharedRecordLocksMySqlHost || "").trim().toLowerCase();
  const to = destination(from);
  if (from !== to) candidates.push({ scope: "settings", key: "sharedRecordLocksMySqlHost",
    before: settings.sharedRecordLocksMySqlHost, after: to, from, to,
    shared: shared === "settings:sharedRecordLocksMySqlHost",
    connection: { server: to, port: settings.sharedRecordLocksMySqlPort,
      database: settings.sharedRecordLocksMySqlDatabase, uid: settings.sharedRecordLocksMySqlUser,
      pwd: settings.sharedRecordLocksMySqlPassword } });
  return candidates;
}

async function probe(mysql, candidate, stateKey = "main") {
  const c = candidate.connection;
  const options = { host: c.server || c.host, port: Number(c.port) || 3306,
    database: c.database || c.initialcatalog, user: c.uid || c.user || c.userid,
    password: c.pwd || c.password, connectTimeout: 2500 };
  if (!options.host || !options.database || !options.user || !options.password) throw Error("MYSQL_HOST_INCOMPLETE");
  let connection;
  try {
    connection = await mysql.createConnection(options);
    await connection.query({ sql: "SELECT 1 AS ok", timeout: 2500 });
    if (candidate.shared) {
      const [rows] = await connection.query({ sql: "SELECT revision FROM ais_shared_state_meta WHERE state_key = ?", timeout: 2500 }, [stateKey]);
      if (!rows.length || Number(rows[0].revision) < 1) throw Error("MYSQL_HOST_SHARED_STATE_MISSING");
      await connection.query({ sql: "SELECT 1 FROM ais_auth_roles LIMIT 1", timeout: 2500 });
      return Number(rows[0].revision);
    }
  } finally {
    // Close even after a timeout; no new pool or schema is created by a probe.
    connection?.destroy();
  }
}

// Never replay full snapshots or a queue from a different database on a new host.
function canCarryQueue(candidate, pending, backendId) {
  return candidate.shared && candidate.from !== candidate.to && destination(candidate.from) === candidate.to
    && Boolean(backendId) && pending.backendId === backendId
    && Number.isSafeInteger(candidate.verifiedRevision) && candidate.verifiedRevision > 0
    && candidate.verifiedRevision >= Number(pending.operations[0]?.baseRevision)
    && pending.operations.every(op => op.patch && !op.data);
}

function unchanged(snapshot, current) {
  return SETTINGS_FIELDS.every(key => snapshot[key] === current[key]);
}

function createMigrator(hooks) {
  let running = null, lastAttempt = -Infinity;
  const environment = hooks.environment || process.env;
  const now = hooks.now || Date.now;
  function run() {
    if (running) return running;
    if (now() - lastAttempt < 60000) return Promise.resolve(false);
    running = (async () => {
      const snapshot = { ...hooks.settings() }, envSnapshot = { ...environment };
      const candidates = plan(snapshot, envSnapshot);
      if (!candidates.length || !await hooks.idle()) return false;
      lastAttempt = now();
      const verified = [];
      // Small, bounded batches: no unbounded connection fan-out on startup.
      for (let offset = 0; offset < candidates.length; offset += 2) {
        await Promise.all(candidates.slice(offset, offset + 2).map(async candidate => {
          try {
            const pending = candidate.shared && await hooks.hasPendingChanges();
            if (pending && !hooks.canCarryQueue) throw Error("MYSQL_HOST_PENDING_CHANGES");
            candidate.verifiedRevision = await hooks.probe(candidate);
            if (pending && !await hooks.canCarryQueue(candidate)) throw Error("MYSQL_HOST_PENDING_CHANGES");
            verified.push(candidate);
          } catch (error) {
            hooks.report?.({ field: candidate.key, from: candidate.from, to: candidate.to,
              status: "deferred", code: /^[A-Z0-9_]+$/.test(error.code || error.message) ? (error.code || error.message) : "MYSQL_HOST_CHECK_FAILED" });
          }
        }));
      }
      if (!verified.length || !await hooks.idle()) return false;
      if (!unchanged(snapshot, hooks.settings()) || ENV_FIELDS.some(key => envSnapshot[key] !== environment[key])) return false;
      // The application commits under its settings queue with a second CAS check.
      const applied = await hooks.commit(snapshot, envSnapshot, verified);
      if (applied) for (const candidate of verified) hooks.report?.({ field: candidate.key,
        from: candidate.from, to: candidate.to, status: "updated" });
      return applied;
    })().catch(() => {
      hooks.report?.({ status: "deferred", code: "MYSQL_HOST_MIGRATION_FAILED" });
      return false;
    }).finally(() => { running = null; });
    return running;
  }
  return { run };
}

module.exports = { MOVES, CONNECTION_FIELDS, ENV_FIELDS, SETTINGS_FIELDS, destination,
  parseConnection, moveConnection, sharedSource, plan, probe, canCarryQueue, unchanged, createMigrator };
