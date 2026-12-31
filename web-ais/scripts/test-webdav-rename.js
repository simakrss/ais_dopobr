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
assert.match(source, /req\.method === "POST" && requestUrl\.pathname === "\/api\/students\/webdav-documents\/delete"/);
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
const deleteInput = { ...input, fileName: "План.pdf", confirmed: true, size: 12, modifiedAt: "timestamp", etag: '"a1"' };
const original = root + "/" + folder + "/" + input.path;
const target = root + "/" + docs + "/" + input.fileName;
const student = {
  id: "s1", name: "Тестов Иван", studentPortalDocumentsFolder: docs,
  enrollmentDocuments: [{ id: "doc", kind: "passport", name: "План.pdf", size: 12 }],
  educationDocumentFiles: [{ id: "award", kind: "layout", folder: docs, name: "План.pdf", storage: "yandex" }]
};

// Run only the handlers and path functions. No HTTP, database or production configuration.
async function rename(options = {}) {
  const moves = [], saves = [], audit = [], reads = [], operations = [];
  const response = {};
  const request = { ...(options.delete ? deleteInput : input), ...options.input };
  const collections = structuredClone({ students: options.students || [], contracts: options.contracts || [], recycleBin: [] });
  let revision = 23;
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
      document: { revision, data: { collections: structuredClone(collections) } }
    }),
    readSharedRecordLocksDocument: async () => ({ document: { locks: options.locks || [] } }),
    activeSharedRecordLocks: doc => doc.locks,
    saveSharedApplicationState: async body => {
      operations.push("save");
      saves.push(structuredClone(body));
      if (options.lostResponse) {
        if (options.committed) collections.students = body.patch.collections.students.upserts;
        throw new Error("Lost connection");
      }
      if (options.conflict || (body.strictRevision && body.baseRevision !== revision)) return { conflict: true };
      for (const [collection, change] of Object.entries(body.patch.collections)) {
        collections[collection] = collections[collection].map(row =>
          structuredClone(change.upserts.find(updated => updated.id === row.id) || row));
      }
      return { document: { revision: ++revision } };
    },
    readWebDavDirectory: async directory => {
      reads.push(directory);
      return [
        { href: directory, isCollection: true },
        { href: options.original || original, isCollection: Boolean(options.directory),
          contentLength: 12, modifiedAt: "timestamp", etag: '"a1"' },
        ...(options.collision ? [{ href: target, isCollection: false }] : [])
      ];
    },
    requestYandexWebDav: async (method, davPath, args) => {
      operations.push(method);
      moves.push({ method, davPath, headers: args.headers });
      const statusCode = options.moveStatus || (method === "DELETE" ? 204 : 201);
      if (!args.acceptedStatuses.includes(statusCode)) throw Object.assign(Error("WebDAV"), { statusCode });
      return { statusCode, headers: {}, body: Buffer.alloc(0) };
    }
  });
  script.runInContext(context);
  const handle = options.delete ? context.handleStudentWebDavDocumentDelete : context.handleStudentWebDavDocumentRename;
  await handle({}, response, { ...actor, role: options.role || actor.role });
  return { ...response, moves, saves, audit, reads, operations, collections };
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
  const helper = ui.match(/^  function applyWebDavFileLinks\([\s\S]*?^  }/m)[0];
  vm.runInNewContext(helper + "\napplyWebDavFileLinks(links);", { state, sharedStateBaseData, links: result.body.links });
  for (const row of [data.collections.students[0], sharedStateBaseData.collections.students[0], draft]) {
    assert.equal(row.educationDocumentFiles[0].name, input.fileName);
    assert.equal(row.studentLayoutApproval.name, input.fileName);
    assert.equal(row.studentLayoutRemarks.name, input.fileName);
    assert.equal(row.studentLayoutRemarks.comment, "Заметка");
  }
  assert.equal(draft.name, "Другая фамилия");
  assert.equal(draft.enrollmentDocuments[0].name, "Уже изменено.pdf");
  const links = result.body.links.map(link => ({ ...link, from: input.fileName }));
  vm.runInNewContext(helper + "\napplyWebDavFileLinks(links, true);",
    { state, sharedStateBaseData, links, document: { getElementById: () => null } });
  for (const row of [data.collections.students[0], sharedStateBaseData.collections.students[0], draft]) {
    assert.equal(row.educationDocumentFiles.length, 0);
  }
  assert.equal(draft.enrollmentDocuments[0].name, "Уже изменено.pdf");
  assert.equal(data.collections.students[0].enrollmentDocuments.length, 0);
});

const removeFile = (options = {}) => rename({ ...options, delete: true });

test("confirmed deletion targets exactly the selected file with the observed ETag", async () => {
  const result = await removeFile();
  assert.equal(result.status, 200, result.body?.error);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.links.length, 0);
  assert.deepEqual(result.operations, ["DELETE"]);
  assert.equal(result.moves[0].davPath, original);
  assert.equal(result.moves[0].headers["If-Match"], deleteInput.etag);
  assert.equal(result.audit.length, 1);
});

test("reject unauthorized, unconfirmed, missing, directory, protected and stale selections before deletion", async () => {
  for (const options of [
    { demo: true }, { role: "student" }, { role: "partner" },
    { input: { confirmed: undefined } }, { input: { confirmed: false } }, { input: { confirmed: "true" } },
    { input: { fileName: "Другой.pdf" } }, { input: { path: "../План.pdf" } },
    { input: { folder: "Системные данные" }, original: root + "/Системные данные/" + input.path },
    { directory: true }, { original: root + "/Другой.pdf" },
    { input: { size: 13 } }, { input: { modifiedAt: "changed" } }, { input: { etag: '"a2"' } }
  ]) {
    const result = await removeFile({ students: [student], ...options });
    assert.ok(result.status >= 400 && result.status < 500, JSON.stringify({ options, status: result.status }));
    assert.deepEqual(result.operations, [], JSON.stringify(options));
    assert.deepEqual(result.collections.students, [student]);
  }
});

test("detach only the exact enrollment and award attachments before deleting, with no unrelated data in the response", async () => {
  const otherFolder = "Слушатели/Другой/Документы";
  const otherDoc = { id: "keep-doc", name: "План 2.pdf" };
  const otherAward = { ...student.educationDocumentFiles[0], id: "keep-award", folder: otherFolder };
  const record = {
    ...student, email: "private@example.test",
    enrollmentDocuments: [...student.enrollmentDocuments, otherDoc],
    educationDocumentFiles: [...student.educationDocumentFiles, otherAward]
  };
  const other = { ...student, id: "s2", studentPortalDocumentsFolder: otherFolder, educationDocumentFiles: [] };
  const result = await removeFile({ students: [record, other] });
  assert.equal(result.status, 200, result.body?.error);
  assert.deepEqual(result.operations, ["save", "DELETE"]);
  assert.equal(result.saves[0].baseRevision, 23);
  assert.equal(result.saves[0].strictRevision, true);
  assert.equal(result.saves[0].clientId, input.clientId);
  assert.deepEqual(result.saves[0].patch.recordKeys, ["students:s1"]);
  assert.deepEqual(result.collections.students, [
    { ...record, enrollmentDocuments: [otherDoc], educationDocumentFiles: [otherAward] }, other
  ]);
  assert.deepEqual(Array.from(result.body.links, link => link.fileId).sort(), ["award", "doc"]);
  const response = JSON.stringify(result.body);
  for (const value of [student.name, record.email, otherFolder, otherDoc.name]) assert.ok(!response.includes(value));
});

test("clear photo links only for the selected image on student and employee cards", async () => {
  const photoPath = docs + "/Фото.jpg";
  const linked = { id: "s1", name: "Не выводить", photoPath };
  const untouched = { id: "s2", photoPath: "Слушатели/Другой/Документы/Фото.jpg" };
  const employee = { id: "c1", name: "Сотрудник", photoPath: photoPath.replaceAll("/", "\\") };
  const result = await removeFile({
    input: { path: "Документы/Фото.jpg", fileName: "Фото.jpg" },
    original: root + "/" + photoPath, students: [linked, untouched], contracts: [employee]
  });
  assert.equal(result.status, 200, result.body?.error);
  assert.deepEqual(result.operations, ["save", "DELETE"]);
  assert.equal(result.moves[0].davPath, root + "/" + photoPath);
  assert.equal(result.collections.students[0].photoPath, "");
  assert.equal(result.collections.contracts[0].photoPath, "");
  assert.deepEqual(result.collections.students[1], untouched);
  assert.deepEqual(Array.from(result.body.links, link => link.collection).sort(), ["contracts", "students"]);
  assert.doesNotMatch(JSON.stringify(result.body), /Не выводить|Сотрудник|Другой/);
});

test("a save conflict, foreign lock or offline data blocks deletion", async () => {
  const lock = { key: "students:s1", ownerLogin: actor.login, clientId: input.clientId };
  for (const [options, expected] of [
    [{ conflict: true }, 409], [{ offline: true }, 503],
    [{ locks: [{ ...lock, clientId: "other" }] }, 423],
    [{ locks: [{ ...lock, ownerLogin: "other" }] }, 423]
  ]) {
    const result = await removeFile({ students: [student], ...options });
    assert.equal(result.status, expected, result.body?.error);
    assert.equal(result.moves.length, 0);
    assert.deepEqual(result.collections.students, [student]);
  }
  assert.equal((await removeFile({ students: [student], locks: [lock] })).status, 200);
});

test("a WebDAV precondition failure restores the original attachments against the detach revision", async () => {
  const result = await removeFile({ students: [student], moveStatus: 412 });
  assert.equal(result.status, 409, result.body?.error);
  assert.deepEqual(result.operations, ["save", "DELETE", "save"]);
  assert.equal(result.moves[0].headers["If-Match"], deleteInput.etag);
  const [detach, restore] = result.saves;
  assert.equal(detach.strictRevision, true);
  assert.equal(restore.strictRevision, true);
  assert.equal(restore.baseRevision, 24);
  assert.deepEqual(restore.patch.recordKeys, ["students:s1"]);
  assert.deepEqual(result.collections.students, [student]);
});
