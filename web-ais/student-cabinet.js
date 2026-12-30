"use strict";
const crypto = require("node:crypto");
const { educationLayoutFileName } = require("./document-workflow.js");
const text = value => String(value ?? "").trim();
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const cents = value => Math.round(Number(value) * 100);
function eventActive(record, key) {
  const deleted = text(record.eventDeleted).split(/[,;\s]+/u);
  const state = text(record[`event_${key}_state`]).toLowerCase();
  return !deleted.includes(key) && !["unchecked", "none", "false", "0"].includes(state)
    && (["checked", "dated"].includes(state) || Boolean(record[`event_${key}_date`]));
}
const layoutAvailable = record => eventActive(record, "educationDocMaketSent") || eventActive(record, "macro_hb0dir");
const fileRevision = entry => crypto.createHash("sha256").update(JSON.stringify([entry.id, entry.size, entry.uploadedAt])).digest("hex");
function awardProgram(record, programs) {
  const normalize = value => text(value).normalize("NFKC").replace(/\s+/gu, " ").toLocaleLowerCase("ru-RU");
  const id = text(record.programId), name = normalize(record.program);
  if (!id && !name) return null;
  let matches = id ? programs.filter(item => text(item.id) === id)
    : programs.filter(item => normalize(item.name) === name);
  if (!id && !matches.length) matches = programs.filter(item => normalize(item.shortName) === name);
  return matches.length === 1 ? matches[0] : null;
}
function awardScanName(record, programs, extension) {
  const prefix = { "ППП": "ДипломПП", "КПК": "УдостовПК", "ДОП": "Сертификат" }[text(record.educationType).toUpperCase()];
  const part = value => text(value).replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "_").replace(/[. ]+$/u, "");
  const code = part(awardProgram(record, programs)?.groupIndex);
  const [surname, ...names] = text(record.name).split(/\s+/u);
  const person = part(surname + names.slice(0, 2).map(value => [...value][0]?.toLocaleUpperCase("ru-RU") || "").join(""));
  if (!prefix || !code) fail("Для имени скана укажите код программы в поле «Индекс группы» реестра программ и проверьте связь программы со слушателем.", 409);
  if (!person || !/^(pdf|jpe?g|png)$/iu.test(extension)) fail("Проверьте ФИО слушателя и формат скана.", 400);
  return `${prefix}-${code}-${person}.${extension.toLowerCase()}`;
}
function legacyLayoutLocation(record) {
  const types = { "КПК": ["Удостоверение", "Удостоверения ПК"], "ППП": ["Диплом", "Дипломы ПП"], "ДОП": ["Сертификат", "Сертификаты мероприятия"] };
  const type = types[text(record.educationType)], name = text(record.name), number = text(record.registrationNo || record.diplomaRegistrationNo);
  if (!type || name.split(/\s+/u).length < 2 || number.length < 3) return null;
  const part = value => value.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "").replace(/\s+/gu, "_");
  return { folder: `Документы/${type[1]}`, name: `${type[0]}_${part(name)}_${part(number)}.pdf` };
}
function rootFolder(record, documentFolder) {
  const folder = documentFolder(record).replace(/\/+$/u, "").replace(/\/Документы$/iu, "");
  if (!folder || !folder.includes("/")) fail("Не настроена личная папка слушателя.", 409);
  return folder;
}
function createService({ deps, context, mutate, portal, documentFolder, finances, validateUpload, portalEligible }) {
  async function photo(user, id, body) {
    const { record } = await context(user, id);
    const file = validateUpload({ ...body, kind: "passport" });
    if (file.extension === "pdf" || file.bytes.length > 16 * 1024 * 1024) fail("Выберите фотографию JPEG или PNG размером до 16 МБ.");
    const folder = documentFolder(record), name = `Фото-${crypto.randomUUID()}.${file.extension}`;
    await deps.upload(folder, name, file.bytes, file.contentType);
    const updated = await mutate(id, user, item => ({ ...item, studentPortalDocumentsFolder: documentFolder(item),
      photoPath: deps.photoPath ? deps.photoPath(folder, name) : `${folder}/${name}`, photoData: "", photoUrl: "" }));
    await deps.audit("Слушатель загрузил фотографию", updated, user);
    return portal(user, id);
  }
  async function staffRecord(actor, id) {
    if (!["admin", "manager"].includes(actor?.role)) fail("Операция доступна сотруднику учебного центра.", 403);
    deps.assertWritable?.();
    const current = await deps.readState(), record = current.data.collections.students.find(row => row.id === id);
    if (!record) fail("Слушатель не найден.", 404);
    return record;
  }
  async function awardUpload(actor, id, body) {
    const record = await staffRecord(actor, id);
    if (!portalEligible(record)) fail("Документы в кабинете слушателя сохраняются только для программ КПК, ППП и ДОП.", 409);
    const kind = body.kind === "layout" ? "layout" : "scan";
    let stage = "Проверка блокировки карточки", savedStorage = "";
    try {
      const writeOptions = await awardWriteOptions(actor, id, body);
      if (body.storage && !["local", "yandex"].includes(body.storage)) fail("Неизвестное место сохранения документа.");
      stage = "Подготовка файла";
      let file;
      if (kind === "layout" && body.format === "docx") {
        if (typeof body.base64 !== "string" || body.base64.length > 28 * 1024 * 1024) fail("Слишком большой файл.");
        const bytes = Buffer.from(body.base64, "base64");
        if (bytes.subarray(0, 2).toString() !== "PK") fail("Некорректный DOCX.");
        file = { bytes: await deps.toPdf(bytes), extension: "pdf", contentType: "application/pdf" };
      } else file = validateUpload({ ...body, kind: "passport" });
      const current = await deps.readState(), programs = current.data.collections.programs || [];
      const folder = await awardRoot(record, current), fileId = crypto.randomUUID();
      const baseName = kind === "scan" ? awardScanName(record, programs, file.extension)
        : educationLayoutFileName(record, awardProgram(record, programs), file.extension);
      if (!baseName) fail("Для имени макета проверьте ФИО слушателя, связь с программой и поле «Индекс группы» в реестре программ.", 409);
      const existingNames = new Set((current.data.collections.students || []).flatMap(item => item.educationDocumentFiles || [])
        .filter(entry => entry.folder === folder).map(entry => entry.name.toLocaleLowerCase("ru-RU")));
      stage = "Загрузка файла в папку слушателя";
      let name = baseName, saved;
      for (let number = 1; number <= 100; number++) {
        name = number === 1 ? baseName : baseName.replace(/(\.[^.]+)$/u, ` (${number})$1`);
        if (existingNames.has(name.toLocaleLowerCase("ru-RU"))) continue;
        try {
          saved = deps.uploadAward
            ? await deps.uploadAward(folder, name, file.bytes, file.contentType, body.storage)
            : (await deps.upload(folder, name, file.bytes, file.contentType), { storage: "yandex" });
          break;
        } catch (error) { if (error.code !== "EEXIST") throw error; }
      }
      if (!saved) fail("Не удалось подобрать свободное имя файла. Проверьте файлы в папке слушателя.", 409);
      savedStorage = saved.storage;
      const entry = { id: fileId, kind, name, folder, storage: savedStorage, size: file.bytes.length, uploadedAt: new Date().toISOString() };
      stage = "Сохранение ссылки в карточке слушателя";
      const updated = await mutate(id, actor, item => ({ ...item, educationDocumentFiles: [
        ...(item.educationDocumentFiles || []).filter(value => kind !== "layout" || value.kind !== "layout"), entry] }), writeOptions);
      await deps.audit(kind === "layout" ? "Сохранён макет документа в кабинете слушателя" : "Загружен скан выданного документа об образовании", updated, actor);
      return { ok: true, storage: savedStorage, files: updated.educationDocumentFiles };
    } catch (error) {
      // Keep the failure trace in the record history without logging file bytes or credentials.
      await Promise.resolve().then(() => deps.audit(kind === "layout" ? "Не удалось сохранить макет в кабинете слушателя" : "Не удалось сохранить скан документа", record, actor,
        `${stage}. Код: ${Number(error.statusCode) || 503}.`)).catch(() => {});
      if (error.statusCode) throw error;
      fail(savedStorage
        ? "Файл сохранён, но не удалось записать ссылку в карточку слушателя. Проверьте доступность общей базы и повторите загрузку."
        : `${stage}. ${body.storage === "local" ? "Проверьте доступность локальной папки документов и право записи в неё." : "Проверьте подключение к Яндекс Диску и право записи в папку слушателя."}`, 503);
    }
  }
  async function awardWriteOptions(actor, id, body) {
    const lock = (await deps.readRecordLocks?.() || []).find(item => item.entityType === "students" && String(item.entityId) === String(id));
    const clientId = text(body.clientId);
    // A known client id alone is not permission to write through someone else's lock.
    if (lock && (!clientId || lock.clientId !== clientId || !actor.login || text(lock.ownerLogin) !== text(actor.login))) {
      fail("Карточка редактируется в другом окне. Сохраните и закройте её перед загрузкой документа.", 423);
    }
    return { clientId: lock ? clientId : "" };
  }
  async function localAwardTicket(actor, id, body) {
    const record = await staffRecord(actor, id);
    if (!portalEligible(record)) fail("Документы в кабинете слушателя сохраняются только для программ КПК, ППП и ДОП.", 409);
    await awardWriteOptions(actor, id, body);
    if (!/^[a-f0-9]{64}$/u.test(text(body.sha256))) fail("Не удалось проверить файл для локального сохранения.");
    return deps.issueAwardTicket(actor, { id, kind: body.kind === "layout" ? "layout" : "scan",
      format: body.format === "docx" ? "docx" : "", clientId: text(body.clientId), sha256: body.sha256 });
  }
  function publicAwards(records, staff = false) {
    return { programs: records.map(record => ({ id: record.id, program: record.program, educationType: record.educationType,
      number: text(record.diplomaBlankNo), debt: finances(record).debt,
      layoutApproved: eventActive(record, "educationDocMaketApproved"),
      layoutApprovedAt: eventActive(record, "educationDocMaketApproved") ? text(record.event_educationDocMaketApproved_date) : "",
      canApproveLayout: eventActive(record, "educationDocMaketSent") && !eventActive(record, "educationDocMaketApproved"),
      layoutRemarks: record.studentLayoutRemarks ? { comment: text(record.studentLayoutRemarks.comment), createdAt: record.studentLayoutRemarks.createdAt,
        name: record.studentLayoutRemarks.name, fileId: record.studentLayoutRemarks.fileId, revision: record.studentLayoutRemarks.revision,
        resolvedAt: record.studentLayoutRemarks.resolvedAt || "" } : null,
      files: (record.educationDocumentFiles || []).filter(entry => staff || entry.kind !== "layout" || (!entry.unassigned && layoutAvailable(record)))
        .map(entry => ({ id: entry.id, kind: entry.kind, name: entry.name, size: entry.size, uploadedAt: entry.uploadedAt,
          unassigned: Boolean(entry.unassigned), revision: fileRevision(entry) })) })) };
  }
  async function awardRoot(record, current = null) {
    current ||= await deps.readState();
    const owner = current.data.collections.students.find(item => item.id === (record.studentPortalAccountId || record.id));
    return rootFolder(owner || record, documentFolder);
  }
  async function discover(records) {
    const result = records.filter(portalEligible).map(item => ({ ...item, educationDocumentFiles: [...(item.educationDocumentFiles || [])] }));
    if (!deps.listRoot && !deps.legacyLayout) return result;
    const current = await deps.readState(), checked = new Set();
    for (const record of result) {
      if (!deps.listRoot) break;
      const folder = await awardRoot(record, current); if (checked.has(folder)) continue; checked.add(folder);
      const account = record.studentPortalAccountId || record.id;
      // Legacy folders sometimes share abbreviated names. Never infer ownership if
      // another account points to the same folder; explicitly uploaded files still work.
      if (current.data.collections.students.some(item => (item.studentPortalAccountId || item.id) !== account && rootFolder(item, documentFolder) === folder)) continue;
      let entries;
      try { entries = await deps.listRoot(folder); } catch { continue; }
      for (const file of entries) {
        if (!/\.(?:pdf|png|jpe?g|docx)$/iu.test(file.name) || !/(?:диплом|удостоверен|сертификат|документ об образовании|макет)/iu.test(file.name)) continue;
        if (result.some(item => item.educationDocumentFiles.some(entry => entry.folder === folder && entry.name === file.name))) continue;
        if (/^(?:Макет|Документ об образовании) — .+ — [a-f0-9-]{36}\./iu.test(file.name)) continue;
        // A superseded layout is not a new scan. Its group index is not a registration number.
        if (/-макет(?: \(\d+\))?\.[^.]+$/iu.test(file.name)) continue;
        const matches = result.filter(item => [item.diplomaBlankNo, item.registrationNo, item.diplomaRegistrationNo].some(number =>
          text(number).length >= 3 && new RegExp(`(?:^|[^\\p{L}\\p{N}])${text(number).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^\\p{L}\\p{N}])`, "iu").test(file.name)));
        const target = matches.length === 1 ? matches[0] : null;
        const entry = { id: `disk-${crypto.createHash("sha256").update(`${folder}/${file.name}`).digest("hex")}`, kind: /макет|\.docx$/iu.test(file.name) ? "layout" : "scan",
          name: file.name, folder, size: file.size, uploadedAt: file.modifiedAt, unassigned: !target };
        // Keep unassigned documents in the shared person folder; do not pretend to
        // know which of several programs an old filename belongs to.
        (target || record).educationDocumentFiles.push(entry);
      }
    }
    // Older generations predate cabinet attachments. Resolve only the exact
    // standard filename for a uniquely identified, already released document.
    if (deps.legacyLayout) for (const record of result) {
      if (!layoutAvailable(record) || record.educationDocumentFiles.some(file => file.kind === "layout" && !file.unassigned)) continue;
      const location = legacyLayoutLocation(record); if (!location) continue;
      const key = value => JSON.stringify(legacyLayoutLocation(value)).toLocaleLowerCase("ru-RU");
      if (current.data.collections.students.filter(item => key(item) === key(record)).length !== 1) continue;
      let file; try { file = await deps.legacyLayout(location.folder, location.name); } catch { continue; }
      if (!file) continue;
      record.educationDocumentFiles.push({ ...location, id: `disk-${crypto.createHash("sha256").update(`${location.folder}/${location.name}`).digest("hex")}`,
        kind: "layout", size: file.size, uploadedAt: file.modifiedAt, unassigned: false });
    }
    return result;
  }
  async function awards(user, id) { return publicAwards(await discover((await context(user, id)).records)); }
  async function staffAwards(actor, id) { return publicAwards(await discover([await staffRecord(actor, id)]), true); }
  async function awardFile(user, id, fileId, staff = false) {
    let records = staff ? [await staffRecord(user, id)] : (await context(user, id)).records;
    if (String(fileId || "").startsWith("disk-")) records = await discover(records);
    const record = records.find(item => item.id === id), entry = record?.educationDocumentFiles?.find(item => item.id === fileId);
    if (!entry || /[\\/]/u.test(entry.name)) fail("Документ не найден.", 404);
    if (!staff && entry.kind === "layout" && (entry.unassigned || !layoutAvailable(record))) fail("Макет пока недоступен. Доступ появится после отправки макета на согласование или отправки электронного документа учебным центром.", 403);
    // The location comes exclusively from the saved, staff-owned attachment metadata.
    let file = deps.downloadAward ? await deps.downloadAward(entry) : await deps.download(entry.folder, entry.name);
    let name = entry.name;
    if (/\.docx$/iu.test(name)) {
      file = { body: await deps.toPdf(file.body), contentType: "application/pdf" };
      name = name.replace(/\.docx$/iu, ".pdf");
    }
    // Older attachments retain their stored location, but download with the current readable name.
    if (entry.kind === "layout" && !entry.unassigned && !/-макет(?: \(\d+\))?\.[^.]+$/iu.test(name)) {
      const programs = (await deps.readState()).data.collections.programs || [];
      name = educationLayoutFileName(record, awardProgram(record, programs), name.split(".").at(-1)) || name;
    }
    if (entry.kind === "scan" && /^Документ об образовании — /u.test(name)) {
      try { name = awardScanName(record, (await deps.readState()).data.collections.programs || [], name.split(".").at(-1)); }
      catch { /* Keep a downloadable legacy file even if its program code is missing. */ }
    }
    return { ...file, name };
  }
  function validateLayoutRequest(body) {
    if (typeof body?.fileId !== "string" || body.fileId.length > 128 || !/^[a-f0-9]{64}$/u.test(text(body.revision))) fail("Обновите список документов и повторите согласование.");
  }
  async function reviewLayoutEntry(record, records, body) {
    if (!eventActive(record, "educationDocMaketSent")) fail("Учебный центр ещё не отправил макет на согласование.", 403);
    const current = body.fileId.startsWith("disk-")
      ? (await discover(records.map(item => item.id === record.id ? record : item))).find(item => item.id === record.id) : record;
    const entry = current?.educationDocumentFiles?.find(item => item.id === body.fileId && item.kind === "layout" && !item.unassigned);
    if (!entry || fileRevision(entry) !== body.revision) fail("Макет изменился. Обновите список и проверьте новый макет.", 409);
    const exists = deps.awardFileExists ? await deps.awardFileExists(entry) : !deps.fileExists || await deps.fileExists(entry.folder, entry.name);
    if (!exists) fail("Файл макета недоступен. Обновите список документов или обратитесь в учебный центр.", 409);
    return entry;
  }
  async function approveLayout(user, id, body) {
    validateLayoutRequest(body);
    // Serialize repeated clicks across server instances, then revalidate ownership,
    // event and file version inside the same revision-checked record mutation.
    return deps.lock(`student-layout-approval:${id}`, async () => {
      const { records } = await context(user, id);
      let changed = false;
      const updated = await mutate(id, user, async record => {
        changed = false;
        const entry = await reviewLayoutEntry(record, records, body);
        if (eventActive(record, "educationDocMaketApproved")) return record;
        changed = true;
        const approvedAt = new Date().toISOString();
        return { ...record, event_educationDocMaketApproved_state: "dated",
          event_educationDocMaketApproved_date: new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(approvedAt)),
          eventDeleted: text(record.eventDeleted).split(/[,;\s]+/u).filter(key => key && key !== "educationDocMaketApproved").join(","),
          eventOrder: [...new Set([...text(record.eventOrder).split(/[,;\s]+/u).filter(Boolean), "educationDocMaketApproved"])].join(","),
          studentLayoutApproval: { fileId: entry.id, revision: body.revision, name: entry.name, approvedAt },
          ...(record.studentLayoutRemarks ? { studentLayoutRemarks: { ...record.studentLayoutRemarks, resolvedAt: approvedAt } } : {}) };
      });
      if (changed) await deps.audit("Согласован макет документа об образовании", updated, user, updated.studentLayoutApproval.name);
      return { ok: true, approved: true, approvedAt: updated.event_educationDocMaketApproved_date || "" };
    });
  }
  async function layoutRemarks(user, id, body) {
    validateLayoutRequest(body);
    if (typeof body.comment !== "string" || !body.comment.trim() || body.comment.length > 4000) fail("Напишите, что нужно исправить в макете (до 4000 символов).");
    const comment = body.comment.trim();
    return deps.lock(`student-layout-approval:${id}`, async () => {
      const { records } = await context(user, id);
      let changed = false;
      const updated = await mutate(id, user, async record => {
        changed = false;
        const entry = await reviewLayoutEntry(record, records, body);
        if (eventActive(record, "educationDocMaketApproved")) fail("Макет уже согласован. Обновите список документов.", 409);
        const previous = record.studentLayoutRemarks;
        if (previous?.fileId === entry.id && previous.revision === body.revision && previous.comment === comment && !previous.resolvedAt) return record;
        changed = true;
        return { ...record, event_educationDocMaketApproved_state: "unchecked", event_educationDocMaketApproved_date: "",
          studentLayoutRemarks: { fileId: entry.id, revision: body.revision, name: entry.name, comment, createdAt: new Date().toISOString(), resolvedAt: "" } };
      });
      if (changed) await deps.audit("Получены замечания слушателя к макету документа об образовании", updated, user, `${updated.studentLayoutRemarks.name}\n${comment}`);
      return { ok: true };
    });
  }
  async function settlePayment(orderId) {
    if (!/^[1-9]\d{0,15}$/u.test(text(orderId))) fail("Некорректный номер платежа.");
    const payment = await deps.paymentShop("/student-payment-status", { orderId: text(orderId) });
    if (!payment.studentId || !payment.intentKey) fail("Платёж не относится к кабинету слушателя.", 409);
    return deps.lock(`student-payment:${payment.studentId}`, async () => {
      const current = await deps.readState(), record = current.data.collections.students.find(row => row.id === payment.studentId);
      if (!record) fail("Не найдена заявка платежа.", 409);
      if ((record.portalPaymentReceipts || []).some(item => item.orderId === text(orderId))) return { ok: true, paid: true, duplicate: true };
      const intent = (record.portalPaymentIntents || []).find(item => item.key === payment.intentKey);
      if (!intent || cents(intent.amount) !== cents(payment.amount) || payment.currency !== "RUB") fail("Параметры платежа не совпали с заявкой.", 409);
      if (!payment.paid) {
        if (["cancelled", "refunded"].includes(payment.status)) await mutate(record.id, deps.systemUser, item => ({ ...item,
          portalPaymentIntents: (item.portalPaymentIntents || []).map(value => value.key === intent.key ? { ...value, status: payment.status } : value) }));
        return { ok: true, paid: false, status: payment.status };
      }
      if (!payment.transactionId || !payment.yookassa) fail("ЮKassa ещё не подтвердила платёж.", 409);
      const date = text(payment.paidAt).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) fail("Не подтверждена дата оплаты.", 409);
      let duplicate = false;
      const updated = await mutate(record.id, deps.systemUser, item => {
        if ((item.portalPaymentReceipts || []).some(entry => entry.orderId === text(orderId))) { duplicate = true; return item; }
        const slot = Array.from({ length: 8 }, (_, index) => index + 1).find(index =>
          !text(item[`payment${index}Amount`]) && !text(item[`payment${index}Date`]) && !text(item[`payment${index}Note`])) || 0;
        const receipt = { orderId: text(orderId), transactionId: payment.transactionId, amount: Number(payment.amount), date, slot };
        const result = { ...item, portalPaymentReceipts: [...(item.portalPaymentReceipts || []), receipt],
          portalPaymentIntents: (item.portalPaymentIntents || []).map(value => value.key === intent.key ? { ...value, status: "paid" } : value) };
        if (slot) Object.assign(result, { [`payment${slot}Amount`]: receipt.amount, [`payment${slot}Date`]: date,
          [`payment${slot}Note`]: `ЮKassa · заказ ${orderId} · ${payment.transactionId}` });
        const totals = finances(result); result.paidAmount = totals.paid; result.balance = Math.round((totals.total - totals.paid) * 100) / 100;
        return result;
      });
      if (!duplicate) await deps.audit("Оплата задолженности через ЮKassa привязана к слушателю", updated, deps.systemUser, `Заказ ${orderId}; сумма ${payment.amount} ₽`);
      return { ok: true, paid: true };
    });
  }
  async function payment(user, id) {
    await context(user, id);
    // Reconcile previous payments before computing the current debt; network failures
    // must never cause a second payment to be offered for an unverified old attempt.
    const previous = (await context(user, id)).record.portalPaymentIntents || [];
    for (const intent of previous.filter(item => item.orderId && item.status === "pending")) await settlePayment(intent.orderId);
    return deps.lock(`student-payment:${id}`, async () => {
      const { record } = await context(user, id), amount = finances(record).debt;
      if (amount <= 0) return { ok: true, paid: true, message: "Задолженности нет." };
      for (const previous of (record.portalPaymentIntents || []).filter(item => item.orderId && item.status === "pending" && cents(item.amount) !== cents(amount))) {
        const cancelled = await deps.paymentShop("/student-payment-cancel", { orderId: previous.orderId, intentKey: previous.key });
        if (!cancelled.cancelled) fail("Предыдущий платёж ещё обрабатывается. Нажмите «Проверить оплату» и повторите позже.", 409);
        await mutate(id, user, item => ({ ...item, portalPaymentIntents: (item.portalPaymentIntents || []).map(value => value.key === previous.key ? { ...value, status: "cancelled" } : value) }));
      }
      let intent = (record.portalPaymentIntents || []).find(item => item.status === "pending" && cents(item.amount) === cents(amount));
      if (!intent) {
        intent = { key: crypto.randomUUID(), amount, status: "pending", createdAt: Date.now() };
        await mutate(id, user, item => ({ ...item, portalPaymentIntents: [...(item.portalPaymentIntents || []), intent] }));
      }
      const result = await deps.paymentShop("/student-payment", { intentKey: intent.key, studentId: id, amount: amount.toFixed(2),
        email: record.email, name: record.name, phone: record.phone, program: record.program, productId: record.productId || "" });
      const target = new URL(result.url);
      if (target.origin !== "https://zifra-plus.ru" || target.username || target.password || !/^\d+$/u.test(text(result.orderId))) fail("Магазин вернул некорректную ссылку оплаты.", 502);
      await mutate(id, user, item => ({ ...item, portalPaymentIntents: (item.portalPaymentIntents || []).map(value =>
        value.key === intent.key ? { ...value, orderId: text(result.orderId) } : value) }));
      return { ok: true, url: target.href, amount, orderId: text(result.orderId) };
    });
  }
  async function paymentStatus(user, id) {
    const { record } = await context(user, id);
    for (const intent of (record.portalPaymentIntents || []).filter(item => item.orderId && item.status === "pending")) await settlePayment(intent.orderId);
    return portal(user, id);
  }
  return { photo, awardUpload, localAwardTicket, awards, staffAwards, awardFile, approveLayout, layoutRemarks, payment, paymentStatus, settlePayment };
}
module.exports = { createService, rootFolder };
