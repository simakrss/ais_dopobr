const fs = require("node:fs");
const { Readable } = require("node:stream");
const {
  ensureStorage,
  startOcrRuntimePreparation,
  closeSharedRecordLocksStorage,
  closeStudentApplicationsMySqlStorage,
  closeAssistantStatisticsMySqlStorage,
  closeAdvertisingAbitMySqlStorage,
  closeAdvertisingMoodleMySqlStorage,
  route
} = require("./app-server");

const [, , requestPath, requestBodyPath, responsePath, responseBodyPath] = process.argv;

function writeResponse(status, headers, body) {
  fs.writeFileSync(responseBodyPath, body || Buffer.alloc(0));
  fs.writeFileSync(responsePath, JSON.stringify({ status, headers }), "utf8");
}

async function main() {
  if (!requestPath || !requestBodyPath || !responsePath || !responseBodyPath) {
    throw new Error("Incomplete CGI request arguments.");
  }

  const inbox = process.argv[6] === "--pdf-inbox";
  const prefix = "AIS-PDF-INBOX-1\n";
  const ticket = fs.readFileSync(requestPath, "utf8");
  if (inbox !== ticket.startsWith(prefix)) throw new Error("Invalid PDF dispatch ticket.");
  const metadata = JSON.parse(inbox ? ticket.slice(prefix.length) : ticket);
  if (inbox && (metadata.method !== "POST" || metadata.url !== "/api/contracts/student-document"
      || metadata.headers?.["x-ais-pdf-defer"] !== "1")) throw new Error("Invalid PDF route.");
  const requestBody = fs.readFileSync(requestBodyPath);
  const req = Readable.from(requestBody.length ? [requestBody] : []);
  req.method = String(metadata.method || "GET").toUpperCase();
  req.url = String(metadata.url || "/");
  req.headers = metadata.headers && typeof metadata.headers === "object"
    ? metadata.headers
    : {};

  let status = 200;
  let headers = {};
  let ended = false;
  const res = {
    writeHead(nextStatus, nextHeaders = {}) {
      status = Number(nextStatus) || 200;
      headers = { ...headers, ...nextHeaders };
      return this;
    },
    end(value) {
      if (ended) return this;
      ended = true;
      const body = value === undefined || value === null
        ? Buffer.alloc(0)
        : Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
      writeResponse(status, headers, body);
      return this;
    }
  };

  // One detached, machine-local installer; CGI requests never wait for downloads.
  startOcrRuntimePreparation();
  await ensureStorage();
  // Consume the ticket synchronously before any document operation or save.
  // An error here must prevent dispatch. The PHP owner cleans up abandoned files.
  if (inbox) fs.unlinkSync(requestPath);
  await route(req, res);
  if (!ended) res.end();
}

main().catch((error) => {
  writeResponse(
    500,
    { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    Buffer.from(JSON.stringify({ error: error.message || "Server request failed." }), "utf8")
  );
  process.exitCode = 1;
}).finally(async () => {
  await Promise.all([
    closeSharedRecordLocksStorage(),
    closeStudentApplicationsMySqlStorage(),
    closeAssistantStatisticsMySqlStorage(),
    closeAdvertisingAbitMySqlStorage(),
    closeAdvertisingMoodleMySqlStorage()
  ]);
});
