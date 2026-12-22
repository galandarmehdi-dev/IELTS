import test from "node:test";
import assert from "node:assert/strict";
import { ownerFilter, ownsResult, resultKey, selectOwnedResults, withRecordTime } from "../src/studentHistory.mjs";

const profile = { id: "p1", studentIdCode: "S-001" };
const row = (name, extra = {}) => ({ submittedAt: "2026-12-22T10:00:00Z", studentFullName: name, examId: "ielts-full-027", ...extra });
const dbRow = (name, user_email) => ({ submitted_at: "2026-12-22T10:00:00+00:00", student_full_name: name, exam_id: "ielts-full-027", user_email });

test("the same result matches across time formats and letter case", () => {
  assert.equal(resultKey(row("Ada  Test")), resultKey(dbRow("ada test")));
});

test("the filter quotes values so they cannot change the query", () => {
  const filter = ownerFilter(["user_email"], 'a"),b@x.com', profile);
  assert.match(filter, /user_email\.eq\."a\\"\),b@x\.com"/);
  assert.match(filter, /and\(user_email\.is\.null,student_profile_id\.is\.null,student_id_code\.is\.null\)/);
});

test("the ownership record beats the email saved with the result", () => {
  const base = { email: "a@x.com", profile, organizationId: "ieltsmock" };
  assert.equal(ownsResult({ ...base, record: { email: "b@x.com" }, savedEmail: "a@x.com" }), false);
  assert.equal(ownsResult({ ...base, record: { email: "b@x.com", studentProfileId: "p1" }, savedEmail: "" }), true);
  assert.equal(ownsResult({ ...base, record: { email: "a@x.com", organizationId: "other" }, savedEmail: "" }), false);
  assert.equal(ownsResult({ ...base, record: null, savedEmail: "" }), false);
  assert.equal(ownsResult({ ...base, profile: null, record: { email: "b@x.com", studentProfileId: "" }, savedEmail: "" }), false);
});

test("a history page makes two database queries, however many results the site has", async () => {
  let queries = 0;
  let recordReads = 0;
  const rows = [row("Mine"), row("Unowned Mine"), row("Unowned Other"), ...Array.from({ length: 800 }, (_, i) => row(`Other ${i}`))];
  const owned = await selectOwnedResults({
    rows, email: "a@x.com", profile: null, organizationId: "ieltsmock",
    loadAttempts: async () => { queries += 1; return [dbRow("Mine", "a@x.com"), dbRow("Unowned Mine", null), dbRow("Unowned Other", null)]; },
    loadRecovery: async () => { queries += 1; return []; },
    readRecord: async (r) => { recordReads += 1; return r.studentFullName === "Unowned Mine" ? { email: "a@x.com" } : null; },
  });
  assert.deepEqual(owned.map((r) => r.studentFullName), ["Mine", "Unowned Mine"]);
  assert.equal(queries, 2);
  assert.equal(recordReads, 3);
});

test("a failed query is an error, not an empty history", async () => {
  await assert.rejects(selectOwnedResults({
    rows: [row("Mine")], email: "a@x.com", profile: null, organizationId: "",
    loadAttempts: async () => { throw new Error("down"); }, loadRecovery: async () => [], readRecord: async () => null,
  }), /down/);
});

test("ownership records are looked up by the time format they were saved with", () => {
  assert.equal(withRecordTime({ submittedAt: "2026-06-12T07:54:49.64+00:00" }).submittedAt, "2026-06-12T07:54:49.640Z");
  assert.equal(withRecordTime({ submittedAt: "unknown" }).submittedAt, "unknown");
});
