import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { hydrateImportedExams, getPublishedImportedExam, ensureImportedExam, __resetImportedExamCacheForTests } from "../src/importedExams.mjs";

const ROW = (id) => ({ test_id: id, skill: "full", content: { reading: {} }, answer_keys: {}, organization_id: "ieltsmock", validation: { testNumber: 27 } });
const ok = (rows) => ({ ok: true, status: 200, data: rows });
const bad = { ok: false, status: 0, data: null };
const scripted = (...results) => {
  const calls = [];
  const fn = async (_env, _path, options) => {
    calls.push(options?.query || {});
    const next = results.length > 1 ? results.shift() : results[0];
    return typeof next === "function" ? next(options) : next;
  };
  fn.calls = calls;
  return fn;
};

test("a cold isolate whose first load fails retries before answering, so the exams are not 'missing'", async () => {
  __resetImportedExamCacheForTests();
  const sr = scripted(bad, ok([ROW("imp-full-test-151-aaa")]));
  await hydrateImportedExams({}, sr);
  assert.ok(getPublishedImportedExam("imp-full-test-151-aaa"), "exam available after the retry");
  assert.equal(sr.calls.length, 2);
});

test("if nothing has ever loaded, a failed load is retried within seconds, not after a whole TTL", async () => {
  __resetImportedExamCacheForTests();
  let now = 1_000_000;
  const clock = mock.method(Date, "now", () => now);
  try {
    const down = scripted(bad);
    await hydrateImportedExams({}, down);          // first attempt + retry both fail
    const callsAfterFirst = down.calls.length;
    await hydrateImportedExams({}, down);          // inside the back-off window: no new calls
    assert.equal(down.calls.length, callsAfterFirst);
    now += 6_000;                                   // 6 s later (> 5 s retry delay, < 60 s TTL)
    const up = scripted(ok([ROW("imp-full-test-152-bbb")]));
    await hydrateImportedExams({}, up);
    assert.ok(getPublishedImportedExam("imp-full-test-152-bbb"));
  } finally {
    clock.mock.restore();
  }
});

test("once loaded, a failed refresh keeps serving the cached exams and backs off a full TTL", async () => {
  __resetImportedExamCacheForTests();
  let now = 2_000_000;
  const clock = mock.method(Date, "now", () => now);
  try {
    await hydrateImportedExams({}, scripted(ok([ROW("imp-full-test-153-ccc")])));
    now += 61_000;                                  // stale
    const failing = scripted(bad);
    await hydrateImportedExams({}, failing);        // serves cache, refreshes in the background
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(getPublishedImportedExam("imp-full-test-153-ccc"), "stale cache still served");
    const calls = failing.calls.length;
    now += 10_000;                                  // still inside the TTL back-off
    await hydrateImportedExams({}, failing);
    assert.equal(failing.calls.length, calls, "no hammering while backing off");
  } finally {
    clock.mock.restore();
  }
});

test("ensureImportedExam falls back to one published row from the database and caches it", async () => {
  __resetImportedExamCacheForTests();
  const sr = scripted(ok([ROW("imp-full-test-154-ddd")]));
  const row = await ensureImportedExam({}, sr, "IMP-full-test-154-ddd");
  assert.equal(row.test_id, "imp-full-test-154-ddd");
  assert.equal(sr.calls[0].test_id, "eq.imp-full-test-154-ddd");
  assert.equal(sr.calls[0].status, "eq.published");
  assert.ok(getPublishedImportedExam("imp-full-test-154-ddd"), "cached for later requests");
  await ensureImportedExam({}, sr, "imp-full-test-154-ddd");
  assert.equal(sr.calls.length, 1, "second lookup served from cache");
});

test("ensureImportedExam does not query for built-in ids and returns null when the row is missing or the database fails", async () => {
  __resetImportedExamCacheForTests();
  const sr = scripted(ok([]));
  assert.equal(await ensureImportedExam({}, sr, "ielts5"), null);
  assert.equal(sr.calls.length, 0);
  assert.equal(await ensureImportedExam({}, sr, "imp-full-test-999-zzz"), null);
  assert.equal(await ensureImportedExam({}, scripted(bad), "imp-full-test-998-yyy"), null);
  assert.equal(await ensureImportedExam({}, async () => { throw new Error("boom"); }, "imp-full-test-997-xxx"), null);
});
