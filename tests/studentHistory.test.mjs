import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("a result saved in the browser and returned by the server shows once", async () => {
  const owned = await selectOwnedResults({
    rows: [{ ...row("Mine"), submittedAt: "2026-12-22T08:53:27.778+00:00" }], email: "a@x.com", profile: null, organizationId: "",
    loadAttempts: async () => [{ ...dbRow("Mine", "a@x.com"), submitted_at: "2026-12-22T08:53:27.778+00:00" }],
    loadRecovery: async () => [], readRecord: async () => null,
  });
  assert.equal(owned[0].submittedAt, "2026-12-22T08:53:27.778Z");

  const source = readFileSync(new URL("../assets/js/history.js", import.meta.url), "utf8");
  const cut = (name) => source.match(new RegExp(`  function ${name}\\([\\s\\S]*?\\n  }\\n`))[0];
  const merge = new Function(`${cut("buildMatchKey")}${cut("mergeRowsByMatchKey")}return mergeRowsByMatchKey;`)();
  const saved = { submitted_at: "2026-12-22T08:53:27.778Z", student_full_name: "Mine", exam_id: "e", reason: "Finished" };
  assert.equal(merge([{ ...saved, submitted_at: "2026-12-22T08:53:27.778+00:00" }], [saved]).length, 1);
  assert.equal(merge([{ ...saved, submitted_at: "2026-12-22T08:53:28.778+00:00" }], [saved]).length, 2);
});

test("a practice result keeps the server's score and the browser's saved text", () => {
  const source = readFileSync(new URL("../assets/js/history.js", import.meta.url), "utf8");
  const cut = (name) => source.match(new RegExp(`  function ${name}\\([\\s\\S]*?\\n  }\\n`))[0];
  const { merge, clean } = new Function(
    `${cut("buildMatchKey")}${cut("withoutEmptyValues")}${cut("mergeRowsByMatchKey")}return { merge: mergeRowsByMatchKey, clean: withoutEmptyValues };`
  )();
  const base = { submitted_at: "2026-12-16T11:24:33.000Z", student_full_name: "Mine", exam_id: "ielts-practice-reading-153", reason: "Done" };
  const [shown, ...rest] = merge(
    [clean({ ...base, id: "s1", reading_total: 0, writing_task1: "", task1_words: 0, overall_feedback: null })],
    [{ ...base, id: "", reading_total: null, writing_task1: "My text", task1_words: 2 }]
  );
  assert.equal(rest.length, 0);
  assert.deepEqual([shown.id, shown.reading_total, shown.writing_task1, shown.task1_words], ["s1", 0, "My text", 2]);
  assert.match(source, /mergeRowsByMatchKey\(practiceData\.results\.map\(normalizeHistoryRow\)\.map\(withoutEmptyValues\), rows\)/);
});
