import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Runs the Apps Script queue helpers against small fakes of the Google services.
const src = readFileSync(new URL("../src/appsscript.gs", import.meta.url), "utf8");
const pick = (name) => {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  let depth = 0;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${name}`);
};
const constLine = (name) => src.match(new RegExp(`const ${name} = [^;]+;`))[0];

function makeEnv(now = 1_000_000) {
  const triggers = [];
  const props = new Map();
  const cache = new Map();
  let lockHeld = false;
  const ctx = {
    Date: { now: () => ctx.__now },
    __now: now,
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: (fn) => ({ timeBased: () => ({ after: (ms) => ({ create: () => triggers.push({ getHandlerFunction: () => fn, ms, at: ctx.__now + ms }) }) }) }),
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v), deleteProperty: (k) => props.delete(k) }) },
    CacheService: { getScriptCache: () => ({ get: (k) => cache.get(k) ?? null, put: (k, v) => cache.set(k, v), remove: (k) => cache.delete(k) }) },
    LockService: { getScriptLock: () => ({ tryLock: () => (lockHeld ? false : (lockHeld = true)), releaseLock: () => { lockHeld = false; } }) },
    holdLock: () => { lockHeld = true; },
    triggers, props, cache,
  };
  vm.createContext(ctx);
  const code = [
    "WRITING_QUEUE_DUE_KEY", "WRITING_QUEUE_STALE_MS", "WRITING_QUEUE_TRIGGER_GRACE_MS", "WRITING_GRADING_SLOTS_KEY", "WRITING_GRADING_SLOT_TTL_SECONDS", "WRITING_MAX_PARALLEL", "WRITING_MAX_PARALLEL_PROPERTY", "WRITING_QUEUE_PENDING_KEY", "WRITING_QUEUE_NEXT_SECONDS",
  ].map(constLine).join("\n") + "\n" + ["deleteAllGradeTriggers_", "scheduleQueuedWritingProcessing_", "ensureQueuedWritingProcessing_", "writingMaxParallel_", "readGradingSlots_", "writeGradingSlots_", "claimGradingSlotLocked_", "tryAcquireGradingSlot_", "releaseGradingSlot_", "writingQueueWatchdog"].map(pick).join("\n");
  vm.runInContext(code + "\nthis.api = { ensureQueuedWritingProcessing_, scheduleQueuedWritingProcessing_, tryAcquireGradingSlot_, releaseGradingSlot_, writingQueueWatchdog };", ctx);
  return ctx;
}

test("result-page polls no longer push a pending retry into the future", () => {
  const env = makeEnv();
  env.api.ensureQueuedWritingProcessing_(20);
  const firstAt = env.triggers[0].at;
  for (let i = 0; i < 10; i++) { env.__now += 3000; env.api.ensureQueuedWritingProcessing_(20); }
  assert.equal(env.triggers.length, 1);
  assert.equal(env.triggers[0].at, firstAt, "the original retry time stands");
});

test("a later safety request does not delay an earlier retry, but an earlier one replaces a later one", () => {
  const env = makeEnv();
  env.api.ensureQueuedWritingProcessing_(20);
  env.api.ensureQueuedWritingProcessing_(7 * 60);
  assert.equal(env.triggers[0].ms, 20_000);
  const env2 = makeEnv();
  env2.api.ensureQueuedWritingProcessing_(7 * 60);
  env2.api.ensureQueuedWritingProcessing_(20);
  assert.equal(env2.triggers.length, 1);
  assert.equal(env2.triggers[0].ms, 20_000);
});

test("a stale due record (run that never happened) is replaced", () => {
  const env = makeEnv();
  env.api.ensureQueuedWritingProcessing_(20);
  env.__now += 15 * 60 * 1000;
  assert.equal(env.api.ensureQueuedWritingProcessing_(20), true);
});

test("a due time minutes in the past is not a booking (21 Dec: the queue stood still)", () => {
  const env = makeEnv();
  env.api.ensureQueuedWritingProcessing_(20);
  env.__now += 20 * 1000 + 5 * 60 * 1000; // the booked run should have happened 5 minutes ago
  assert.equal(env.api.ensureQueuedWritingProcessing_(60), true);
  env.__now += 30 * 1000; // a fresh booking that is only late by trigger latency still counts
  env.api.ensureQueuedWritingProcessing_(20);
  env.__now += 25 * 1000;
  assert.equal(env.api.ensureQueuedWritingProcessing_(20), false);
});

test("up to three essays are graded at once; a slot frees on release or when it expires", () => {
  const env = makeEnv();
  const { tryAcquireGradingSlot_: take, releaseGradingSlot_: free } = env.api;
  assert.equal(take(101), true);
  assert.equal(take(101), false, "the same essay is never graded twice at once");
  assert.equal(take(102), true);
  assert.equal(take(103), true);
  assert.equal(take(104), false, "a fourth essay waits for the queue");
  free(102);
  assert.equal(take(104), true);
  env.__now += 400 * 1000; // a killed run never releases; its slot expires
  assert.equal(take(105), true);
  env.holdLock(); // another run is choosing an essay right now
  assert.equal(take(106), false);
});

test("the number of parallel graders can be lowered without a code change", () => {
  const env = makeEnv();
  env.props.set("writing_max_parallel", "1");
  assert.equal(env.api.tryAcquireGradingSlot_(1), true);
  assert.equal(env.api.tryAcquireGradingSlot_(2), false);
  env.props.set("writing_max_parallel", "abc");
  assert.equal(env.api.tryAcquireGradingSlot_(2), true, "an invalid value falls back to the default");
});

test("the watchdog books a queue run while essays are pending and none is booked, and stays idle otherwise", () => {
  const env = makeEnv();
  env.api.writingQueueWatchdog();
  assert.equal(env.triggers.length, 0, "nothing pending: no run");
  env.api.ensureQueuedWritingProcessing_(20); // an essay is queued
  env.triggers.splice(0); // the booked run was lost (e.g. a killed run deleted it)
  env.props.delete("writing_queue_due_at");
  env.__now += 5 * 60 * 1000;
  env.api.writingQueueWatchdog();
  assert.equal(env.triggers.length, 1, "watchdog rebooked the queue");
});
