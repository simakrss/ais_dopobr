"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(process.env.AIS_TEST_APP_SOURCE || path.join(__dirname, "..", "app.js"), "utf8");
function extract(start, end) {
  const from = source.indexOf("  function " + start + "(");
  const to = source.indexOf("  function " + end + "(", from);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
}
const createHandler = new Function("document", "state", "createPortalPassword", "confirm", "alert", `
  ${extract("getPortalLoginFromForm", "createPortalPassword")}
  ${extract("generatePortalPassword", "updatePortalAccessMessage")}
  return generatePortalPassword;
`);

function generate(config, login, password, email, accept = true) {
  const events = [], warnings = [];
  let calls = 0, confirmations = 0;
  const input = (name, value) => ({
    value, focus() {}, select() {},
    dispatchEvent(event) { events.push(name + ":" + event.type); }
  });
  const fields = { login: input("login", login), password: input("password", password), email: input("email", email) };
  const form = {
    dataset: { config },
    querySelector(selector) { return fields[selector.match(/name='([^']+)'/u)[1]]; }
  };
  const state = { data: { collections: {} }, modal: { draft: { login: "old", note: "test" } } };
  createHandler({ getElementById: () => form }, state,
    () => { calls++; return "012345"; },
    () => { confirmations++; return accept; },
    message => warnings.push(message)
  )();
  return { login: fields.login.value, password: fields.password.value, modal: state.modal, events, calls, confirmations, warnings };
}

for (const config of ["students", "contracts"]) {
  for (const [email, password] of [["", ""], ["other@example.test", "existing"], ["", "existing"]]) {
    const result = generate(config, "Custom.Login", password, email);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.login, "Custom.Login");
    assert.equal(result.password, "012345");
    assert.equal(result.calls, 1);
    assert.equal(result.confirmations, password ? 1 : 0);
    assert.deepEqual(result.events, ["password:input", "password:change"]);
    assert.deepEqual(result.modal.draft, { login: "Custom.Login", password: "012345", note: "test" });
    assert.equal(result.modal.hasDraftChanges, true);
  }
  const empty = generate(config, "  ", "", "Student@example.test");
  assert.equal(empty.login, "student");
  assert.equal(empty.password, "012345");
  assert.deepEqual(empty.events, ["login:input", "login:change", "password:input", "password:change"]);

  for (const login of ["Custom.Login", ""]) {
    const cancelled = generate(config, login, "original", "other@example.test", false);
    assert.equal(cancelled.login, login);
    assert.equal(cancelled.password, "original");
    assert.equal(cancelled.calls, 0);
    assert.equal(cancelled.confirmations, 1);
    assert.deepEqual(cancelled.events, []);
    assert.deepEqual(cancelled.modal.draft, { login: "old", note: "test" });
  }
  const missing = generate(config, "", "", "");
  assert.match(missing.warnings[0], /адрес электронной почты/u);
  assert.equal(missing.calls, 0);
  assert.deepEqual(missing.events, []);
}
console.log("SDO password generation tests passed.");
