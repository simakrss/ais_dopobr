"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

const source = fs.readFileSync(path.resolve(__dirname, "..", "app-server.js"), "utf8");
const start = source.indexOf("function prepareWebDavRename(");
const end = source.indexOf("async function collectWebDavOcrDocuments(", start);
assert.ok(start !== -1 && end > start, "Missing WebDAV rename handlers");
assert.match(source, /req\.method === "POST" && requestUrl\.pathname === "\/api\/students\/webdav-documents\/rename"/);
const helpers = [
  "normalizeWebDavPath", "parseHttpResourceUrl", "isYandexWebDavHost", "extractYandexWebDavPath",
  "resolveConfiguredYandexWebDavPath", "normalizeStudentWebDavRelativePath",
  "resolveStudentWebDavBrowserResource", "safeWebDavUploadFileName", "encodeWebDavPath"
].map(name => {
  const match = source.match(new RegExp("^function " + name + "\\([\\s\\S]*?^}", "m"));
  assert.ok(match, name);
  return match[0];
});
const script = new vm.Script([...helpers, source.slice(start, end)].join("\n"));

const root = "/Компания/АИС Допобразование";
const folder = "Слушатели/Тест";
const docs = folder + "/Документы";
const actor = { id: "staff", login: "operator", role: "manager" };
const input = { folder, path: "Документы/План.pdf", fileName: "План 2.pdf", clientId: "test-client" };
const original = root + "/" + folder + "/" + input.path;
const target = root + "/" + docs + "/" + input.fileName;
const student = {
  id: "s1", name: "Тестов Иван", studentPortalDocumentsFolder: docs,
  enrollmentDocuments: [{ id: "doc", kind: "passport", name: "План.pdf", size: 12 }],
  educationDocumentFiles: [{ id: "award", kind: "layout", folder: docs, name: "План.pdf", storage: "yandex" }]
};

// Run only the handlers and path functions. No HTTP, database or production configuration.
async function rename(options = {}) {
  const moves = [], saves = [], audit = [], reads = [];
  const response = {};
  const request = { ...input, ...options.input };
  const collections = { students: options.students || [], contracts: [], recycleBin: [] };
  const context = vm.createContext({
    Buffer, path, URL, structuredClone, DEFAULT_YANDEX_DISK_BASE_PATH: root, serverSettings: { yandexDiskBasePath: root },
    readJsonBody: async () => request,
    sendError: (_, status, message) => Object.assign(response, { status, body: { error: message } }),
    sendJson: (_, status, body) => Object.assign(response, { status, body }),
    isDatabaseDemoModeEnabled: () => Boolean(options.demo),
    sendDatabaseDemoModeReadOnly: () => Object.assign(response, { status: 403 }),
    safelyAppendAuditEntry: async entry => audit.push(entry),
    resolveYandexDiskBasePath: parent => parent ? path.posix.dirname(root) : root,
    resolveYandexDiskSourcePath: source => source ? root + "/" + source.replace(/\\/g, "/").replace(/^\/+/, "") : "",
    studentEnrollment: { documentFolder: row => row.studentPortalDocumentsFolder || "" },
    readSharedApplicationStateDocument: async () => ({
      offline: options.offline,
      document: { revision: 23, data: { collections: structuredClone(collections) } }
    }),
    readSharedRecordLocksDocument: async () => ({ document: { locks: options.locks || [] } }),
    activeSharedRecordLocks: doc => doc.locks,
    saveSharedApplicationState: async body => {
      saves.push(structuredClone(body));
      if (options.lostResponse) {
        if (options.committed) collections.students = body.patch.collections.students.upserts;
        throw new Error("Lost connection");
      }
      return options.conflict ? { conflict: true } : { document: { revision: 24 } };
    },
    readWebDavDirectory: async directory => {
      reads.push(directory);
      return [
        { href: directory, isCollection: true },
        { href: options.original || original, isCollection: Boolean(options.directory) },
        ...(options.collision ? [{ href: target, isCollection: false }] : [])
      ];
    },
    requestYandexWebDav: async (method, davPath, args) => {
      moves.push({ method, davPath, headers: args.headers });
      const statusCode = options.moveStatus || 201;
      if (!args.acceptedStatuses.includes(statusCode)) throw Object.assign(Error("WebDAV"), { statusCode });
      return { statusCode, headers: {}, body: Buffer.alloc(0) };
    }
  });
  script.runInContext(context);
  await context.handleStudentWebDavDocumentRename({}, response, { ...actor, role: options.role || actor.role });
  return { ...response, moves, saves, audit, reads };
}

function checkMove(call, from, to) {
  assert.equal(call.method, "MOVE");
  assert.equal(call.davPath, from);
  assert.equal(call.headers.Overwrite, "F");
  const url = new URL(call.headers.Destination);
  assert.equal(url.origin, "https://webdav.yandex.ru");
  assert.equal(url.search + url.hash, "");
  assert.equal(decodeURIComponent(url.pathname), to);
  assert.doesNotMatch(call.headers.Destination, /[^\x21-\x7e]/u);
}

test("rename only a file in its own nested directory, encoding the destination once", async () => {
  const result = await rename();
  assert.equal(result.status, 200, result.body?.error);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.name, input.fileName);
  assert.equal(result.body.path, "Документы/План 2.pdf");
  assert.ok(result.reads.includes(path.posix.dirname(original)));
  assert.equal(result.moves.length, 1);
  checkMove(result.moves[0], original, target);
  assert.equal(result.saves.length, 0);
});

test("reopen a renamed file with a literal percent sign and undo the move using the same URL", async () => {
  const calls = [];
  const context = vm.createContext({
    URL, Buffer, documentGenerationContext: { getStore: () => undefined },
    getYandexDiskCredentials: () => ({}), throwIfDocumentGenerationCancelled: () => {},
    https: { request(url, options, receive) {
      const request = new EventEmitter();
      request.setTimeout = () => {};
      request.end = () => {
        calls.push({ address: url.href, destination: options.headers.Destination });
        const reply = new EventEmitter();
        reply.statusCode = options.method === "GET" ? 200 : 201;
        reply.headers = {};
        receive(reply);
        reply.emit("end");
      };
      return request;
    } }
  });
  script.runInContext(context);
  vm.runInContext(source.match(/^function requestYandexWebDav\([\s\S]*?^}/m)[0], context);
  const renamed = root + "/" + docs + "/План 50% + #2 & 3.pdf";
  await context.moveWebDavDocument(original, renamed);
  await context.requestYandexWebDav("GET", renamed);
  await context.moveWebDavDocument(renamed, original);
  assert.equal(calls[0].destination, calls[1].address);
  assert.equal(calls[1].address, calls[2].address);
  assert.equal(calls[2].destination, calls[0].address);
  assert.equal(decodeURIComponent(new URL(calls[1].address).pathname), renamed);
});

test("reject path traversal, invalid names, extension changes, missing files and folders before MOVE", async () => {
  for (const options of [
    { input: { fileName: "План.pdf" } }, { input: { fileName: "" } },
    { input: { fileName: "../Другой.pdf" } }, { input: { fileName: "Папка\\Другой.pdf" } },
    { input: { fileName: "Запрещено?.pdf" } }, { input: { fileName: "План.exe" } },
    { input: { path: "../План.pdf" } }, { input: { path: "" } },
    { directory: true }, { original: root + "/Другой.pdf" }
  ]) {
    const result = await rename(options);
    assert.ok(result.status >= 400 && result.status < 500, JSON.stringify({ options, status: result.status }));
    assert.equal(result.moves.length + result.saves.length, 0);
  }
});

test("non-staff accounts and demo mode cannot rename files", async () => {
  for (const options of [{ role: "student" }, { role: "partner" }, { demo: true }]) {
    const result = await rename(options);
    assert.equal(result.status, 403);
    assert.equal(result.reads.length + result.moves.length + result.saves.length, 0);
  }
});

test("a visible collision or concurrent create never overwrites another file", async () => {
  for (const options of [{ collision: true }, { moveStatus: 412 }]) {
    const result = await rename(options);
    assert.equal(result.status, 409);
    assert.equal(result.moves.length, options.collision ? 0 : 1);
    if (result.moves.length) checkMove(result.moves[0], original, target);
    assert.equal(result.saves.length, 0);
  }
});

test("update only matching cloud references, preserve attachment IDs and unrelated rows", async () => {
  const other = { ...student, id: "other", studentPortalDocumentsFolder: "Слушатели/Другой/Документы", educationDocumentFiles: [] };
  const result = await rename({ students: [student, other] });
  assert.equal(result.status, 200, result.body?.error);
  assert.equal(result.saves.length, 1);
  const [write] = result.saves;
  assert.equal(write.baseRevision, 23);
  assert.equal(write.strictRevision, true);
  const changed = write.patch.collections.students.upserts;
  assert.equal(changed.length, 1);
  assert.equal(changed[0].id, student.id);
  for (const key of ["enrollmentDocuments", "educationDocumentFiles"]) {
    assert.equal(changed[0][key][0].name, input.fileName);
    assert.equal(changed[0][key][0].id, student[key][0].id);
  }
  assert.ok(JSON.stringify(result.body.links).includes(input.fileName));
  assert.ok(!JSON.stringify(result.body.links).includes(student.name));
});

test("photo references point to the renamed image", async () => {
  const photoPath = docs + "/Фото.jpg";
  const result = await rename({
    input: { path: "Документы/Фото.jpg", fileName: "Портрет.jpg" },
    original: root + "/" + photoPath, students: [{ id: "s1", photoPath }]
  });
  assert.equal(result.status, 200, result.body?.error);
  const row = result.saves[0].patch.collections.students.upserts[0];
  assert.equal(row.photoPath.replace(/\\/g, "/"), docs + "/Портрет.jpg");
  assert.ok(JSON.stringify(result.body.links).includes("Портрет.jpg"));
});

test("roll back the WebDAV move if saving the linked record conflicts", async () => {
  const result = await rename({ students: [student], conflict: true });
  assert.equal(result.status, 409, result.body?.error);
  assert.equal(result.saves.length, 1);
  assert.equal(result.moves.length, 2);
  checkMove(result.moves[0], original, target);
  checkMove(result.moves[1], target, original);
});

test("require live data and respect another editor's lock before moving a linked file", async () => {
  const lock = { key: "students:s1", ownerLogin: actor.login, clientId: input.clientId };
  for (const options of [{ offline: true }, { locks: [{ ...lock, clientId: "other" }] }, { locks: [{ ...lock, ownerLogin: "other" }] }]) {
    const result = await rename({ students: [student], ...options });
    assert.equal(result.status, options.offline ? 503 : 423);
    assert.equal(result.moves.length, 0);
  }
  assert.equal((await rename({ students: [student], locks: [lock] })).status, 200);
});

test("verify the saved links before rolling back after a lost response", async () => {
  for (const committed of [true, false]) {
    const result = await rename({ students: [student], lostResponse: true, committed });
    assert.equal(result.status, committed ? 200 : 503);
    assert.equal(result.moves.length, committed ? 1 : 2);
    if (!committed) checkMove(result.moves[1], target, original);
  }
});

test("update the open card, saved names and baseline without overwriting pending edits", async () => {
  const reference = { fileId: "award", name: "План.pdf" };
  const record = { ...student, studentLayoutRemarks: { ...reference, comment: "Заметка" }, studentLayoutApproval: reference };
  const result = await rename({ students: [record] });
  const saved = result.saves[0].patch.collections.students.upserts[0];
  assert.equal(saved.studentLayoutApproval.name, input.fileName);
  assert.equal(saved.studentLayoutRemarks.name, input.fileName);
  const data = { collections: { students: [structuredClone(record)] } };
  const sharedStateBaseData = structuredClone(data);
  const draft = structuredClone(record);
  draft.name = "Другая фамилия";
  draft.enrollmentDocuments[0].name = "Уже изменено.pdf";
  const state = { data, modal: { config: "students", id: student.id, draft } };
  const ui = fs.readFileSync(path.resolve(__dirname, "..", "app.js"), "utf8");
  const helper = ui.match(/^  function applyWebDavRenameLinks\([\s\S]*?^  }/m)[0];
  vm.runInNewContext(helper + "\napplyWebDavRenameLinks(links);", { state, sharedStateBaseData, links: result.body.links });
  for (const row of [data.collections.students[0], sharedStateBaseData.collections.students[0], draft]) {
    assert.equal(row.educationDocumentFiles[0].name, input.fileName);
    assert.equal(row.studentLayoutApproval.name, input.fileName);
    assert.equal(row.studentLayoutRemarks.name, input.fileName);
    assert.equal(row.studentLayoutRemarks.comment, "Заметка");
  }
  assert.equal(draft.name, "Другая фамилия");
  assert.equal(draft.enrollmentDocuments[0].name, "Уже изменено.pdf");
});
