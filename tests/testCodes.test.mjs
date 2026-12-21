import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

// Test names carry their code: the internal number used in result exam ids and the Answer Key sheet.
function loadRegistry() {
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://ieltsmock.org/", runScripts: "outside-only" });
  dom.window.fetch = async () => ({ ok: true, json: async () => ({ ok: true, exams: [] }) });
  dom.window.IELTS = { Auth: { getAccessToken: async () => null } };
  dom.window.eval(readFileSync(new URL("../assets/js/tests/registry.js", import.meta.url), "utf8"));
  const R = dom.window.IELTS.Registry;
  R.TESTS.byId["imp-full-test-154-2b0ebec3"] = { id: "imp-full-test-154-2b0ebec3", imported: true, title: "Test 154", testNumber: 30, skills: ["listening", "reading", "writing"], content: {} };
  return R;
}

test("built-in tests show their display number with the internal code", () => {
  const R = loadRegistry();
  assert.equal(R.getTestLabel("ielts9"), "IELTS Test 183 (009)");
  assert.equal(R.getTestLabel("ielts10"), "IELTS Test 10 (010)");
  assert.equal(R.getTestCode("ielts23"), "023");
});

test("imported exams show their title with the code from their test number", () => {
  const R = loadRegistry();
  assert.equal(R.getTestLabel("imp-full-test-154-2b0ebec3"), "Test 154 (030)");
  assert.equal(R.getTestCode("imp-full-test-154-2b0ebec3"), "030");
});

test("result exam ids map back to the test name with its code", () => {
  const R = loadRegistry();
  assert.equal(R.getExamIdLabel("ielts-full-030"), "Test 154 (030)");
  assert.equal(R.getExamIdLabel("ielts-full-009"), "IELTS Test 183 (009)");
  assert.equal(R.getExamIdLabel("ielts-full-010"), "IELTS Test 10 (010)");
  assert.equal(R.getExamIdLabel("ielts-full-031"), "Imported exam (031)");
  assert.equal(R.getExamIdLabel("imp-full-test-154-2b0ebec3"), "Test 154 (030)");
  assert.equal(R.getExamIdLabel("ielts-full-imp-full-test-154-2b0ebec3"), "Test 154 (030)");
});
