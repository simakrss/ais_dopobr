const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8").replace(/\r\n/g, "\n");
const functions = new Map([...source.matchAll(/^  function (\w+)\([^\n]*\) \{[\s\S]*?^  \}/gmu)].map(m => [m[1], m[0]]));
const programs = [
  { id: "a", productId: 4733, name: "Курс (сертиф. 300 ч)", price: 5000, hours: 300 },
  { id: "b", productId: 2059, name: "Курс (600 ч)", price: 9000, hours: 600 }
];
const data = { collections: { programs }, meta: { studentApplicationProgramMappings: [
  { sourceProductId: "2052", sourceProgram: "Курс (300 ч)", programId: "a" }
] } };
const c = vm.createContext({
  state: { data }, unique: values => [...new Set(values)], getProgramRows: () => programs,
  makeId: () => "student", getApplicationSourceAgent: () => "", getCurrentUserLogin: () => "",
  reuseExistingStudentPersonalData: r => r, fillMissingPersonGender: r => r,
  resolveProStudentAdditionalStatus: () => "", isStudentExpelledStatus: () => false,
  addAutomaticStudentExpenses: record => ({record}), applyStudentEventTemplateDefaults: r => r,
  recalculateAutomaticProgramAuthorExpenses: r => r, sumStudentPayments: r => r.payment1Amount,
  todayIso: () => "2026-12-18"
});
const names = [
  "normalizeProgramName", "normalizeEducationProgramType", "studentApplicationProgramMatchesInferredType",
  "normalizeStudentApplicationProgramName", "normalizeStudentApplicationProgramMappings",
  "getStoredStudentApplicationProgramMapping", "resolveStoredStudentApplicationProgram",
  "buildStudentApplicationProgramMatchContext", "buildStudentApplicationProgramMatchFeatures",
  "resolveStudentApplicationProgramMatch", "parseStudentApplicationMoney", "createStudentFromApplication",
  "calculateStudentFinance", "calculateStudentBalance",
  ...["Program", "ProgramTitle", "ProgramMappingSource", "ProgramHours", "ProgramBigrams", "ProgramMatchTokens",
    "CanonicalProgramTitle", "InferredProgramType", "ReceiptAmount", "CouponTerms", "FinancialTerms", "SourceKey"]
    .map(s => "getStudentApplication" + s)
];
for (const name of names) {
  assert.ok(functions.has(name), name);
  vm.runInContext(functions.get(name), c);
}
const row = { id: "101-1", orderId: "101", productId: "2059", program: "Курс (600 ч) [2059]",
  paymentAmount: 0, shopAmount: 9000, shopSubtotal: 9000 };
assert.equal(c.getStudentApplicationProgram(row).id, "b");
row._programMatch = c.resolveStudentApplicationProgramMatch(row);
assert.equal(row._programMatch.programId, "b");
const imported = c.createStudentFromApplication(row, 1);
assert.deepEqual([imported.hours, imported.contractAmount, imported.payment1Amount, imported.balance], [600, 9000, 0, 9000]);
assert.equal(c.getStudentApplicationFinancialTerms(row, programs[0]).contractAmount, 9000);
for (const [amount, coupon, expected] of [[7200, "SALE20", 7200], [4500, "RASS50", 9000], [0, "SALE100", 0], [null, "", 5000]]) {
  const result = c.getStudentApplicationFinancialTerms({...row, shopAmount:amount, coupon}, programs[0]);
  assert.equal(result.contractAmount, expected);
}
console.log("Order amount, balance and product matching passed");
