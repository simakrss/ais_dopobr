const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8").replace(/\r\n/g, "\n");
const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
const extract = (start, end) => {
  const from = app.indexOf("  function " + start + "(");
  const to = app.indexOf("  function " + end + "(", from);
  assert.ok(from !== -1 && to > from, start);
  return app.slice(from, to);
};
const program = { id: "1", name: "Научное цитирование преподавателей", type: "ПРО" };
const context = {
  state: { studentApplicationsImport: { detailCollapsed: false } },
  getStudentApplicationsSingleProgramFilterId: () => "",
  getStudentApplicationProgram: () => program,
  getStudentApplicationFinancialTerms: row => row.terms,
  getStudentApplicationInferredProgramType: () => "",
  getProgramRows: () => [program],
  getStudentApplicationProgramRecommendations: () => [],
  getStudentApplicationRepeatComment: row => row.repeat
};
const { render, heading } = new Function(...Object.keys(context), [
  extract("renderStudentImportDetailHeading", "getStudentApplicationsImportPagination"),
  extract("escapeHtml", "normalizePartnerProgramDescriptionLink"),
  extract("money", "percent"),
  "return { render: renderStudentApplicationDetail, heading: renderStudentImportDetailHeading };"
].join("\n"))(...Object.values(context));

const row = {
  id: "demo", name: "Иванова Анна Сергеевна", phone: "+7 900 000-00-00", email: "anna@example.org",
  city: "Кызыл", date: "19.12.2026 09:59:44", order: "10000111",
  program: 'Доступ к онлайн-семинару «Основные направления повышения персонального индекса научного цитирования преподавателей» [4917]',
  organization: "Тувинский государственный университет", position: "доцент", source: "Почтовая рассылка",
  shopAmount: 0, terms: { paymentAmount: 0, contractAmount: 0 }
};
const full = {
  ...row, note: "Проверить <документы> & договор", repeat: "Повторная заявка",
  terms: { registryPrice: 10000, paymentAmount: 8000, contractAmount: 8000, coupon: "ЛЕТО", percent: 20, description: "скидка по купону" }
};

assert.match(render(null, {}), /Выберите заявку в таблице/);
const compact = render(row, {});
assert.deepEqual([...compact.matchAll(/<dl class="student-application-detail-(\w+)">/g)].map(m => m[1]),
  ["contacts", "order", "payment", "meta"]);
for (const key of ["name", "phone", "email", "city", "date", "order", "program", "organization", "position", "source"]) {
  assert.equal(compact.split(`<dd>${row[key]}</dd>`).length - 1, 1, key);
}
assert.match(compact, /<dt>Категория<\/dt><dd>ПРО<\/dd>/);
assert.match(compact, /<dt>Сумма договора<\/dt><dd>0\s₽<\/dd>/);
assert.doesNotMatch(compact, /Купон|Стоимость по реестру|Скидка \/ рассрочка|Примечание/);
const populated = render(full, {});
assert.match(populated, /<dt>Оплата<\/dt><dd>8\s000\s₽/);
assert.match(populated, /Стоимость по реестру<\/dt><dd>10\s000\s₽/);
assert.match(populated, /Купон<\/dt><dd>ЛЕТО/);
assert.match(populated, /20% — скидка по купону/);
assert.match(populated, /Проверить &lt;документы&gt; &amp; договор/);
assert.match(populated, /data-student-application-program-map="demo"/);
assert.match(populated, /Повторная заявка/);
assert.doesNotMatch(render({ terms: {} }, {}), /student-application-detail-meta/);
assert.match(heading(), /aria-expanded="true"/);
context.state.studentApplicationsImport.detailCollapsed = true;
assert.match(heading(), /aria-expanded="false"/);
assert.match(app, /data-student-applications-detail role="region" tabindex="0" aria-labelledby="student-applications-detail-title"/);
assert.match(app, /detail\.innerHTML\s*=\s*`[\s\S]*?detail\.scrollTop\s*=\s*0;/);
assert.match(css, /\.student-applications-import-detail:focus-visible\s*\{[^}]*outline:/);
assert.match(css, /\.student-applications-import-detail\s*\{[^}]*overflow-y:\s*auto/);
assert.match(css, /\.student-applications-import-detail h3\s*\{[^}]*position:\s*sticky/);
assert.match(css, /\.student-application-detail-grid dd\s*\{[^}]*overflow-wrap:\s*anywhere/);
assert.match(css, /@container \(max-width: 475px\)[\s\S]*?grid-column:\s*1 \/ -1/);
console.log("student application detail layout tests: OK");
