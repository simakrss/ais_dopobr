const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const server = fs.readFileSync(path.join(root, "app-server.js"), "utf8");
const group = new Function(server.slice(server.indexOf("function groupAuditMail("),
  server.indexOf("function getAuditFilterOptions(")) + "\nreturn groupAuditMail;")();
const base = { source: "smtp", userId: "1", user: "admin", mailBatchId: "batch-00000000001",
  mailSubject: "Тема", action: "Отправлено письмо", createdAt: "2026-12-18T07:00:00Z" };
const rows = Array.from({length: 61}, (_, i) => ({...base, after: i + "@example.org"}));
rows[1].action = "Ошибка отправки письма";
rows[2].action = "Отправка письма не подтверждена";
rows.splice(5, 0, {...base, mailBatchId: "batch-00000000002"}, {...base, userId: "2"},
  {...base, mailBatchId: ""}, {...base, mailBatchId: ""}, {action: "Другое действие"});
const journal = group(rows);
assert.equal(journal.length, 6);
assert.equal(journal[0].mailRecipients.length, 61);
assert.equal(journal[0].mailRecipients[1].action, rows[1].action);
assert.equal(journal[0].mailRecipients[2].action, rows[2].action);
assert.equal(journal[0].mailRecipients[60].after, "60@example.org");
assert.ok(rows.every(row => !row.mailRecipients));
const php = execFileSync("php", ["-r",
  'require "audit-lib.php"; echo json_encode(ais_audit_group_mail(json_decode(stream_get_contents(STDIN), true)));'
], {cwd: root, input: JSON.stringify(rows), encoding: "utf8"});
assert.deepEqual(JSON.parse(php), JSON.parse(JSON.stringify(journal)));
console.log("Mail audit: local and hosted grouping agree, independent runs and legacy rows preserved");
