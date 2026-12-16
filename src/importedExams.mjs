import { validateAnswerKeyMap } from "./grading.mjs";

const CACHE_TTL_MS = 60 * 1000;
// A refresh that takes longer than this is abandoned for the current request, so a slow or
// unreachable Supabase cannot hold up every /api/ call (login included).
const REFRESH_TIMEOUT_MS = 4 * 1000;
// After a failed first load, retry after this long instead of waiting a whole TTL (a stale map is fine, an empty one is not).
const FAILED_LOAD_RETRY_MS = 5 * 1000;
const published = { at: 0, byId: new Map(), loaded: false, inflight: null };

// Marks a refresh as failed. Once the exams have loaded, keep serving them for a whole TTL (back off);
// if nothing has ever loaded, retry soon so one bad request cannot leave this isolate empty for a minute.
function markRefreshFailed() {
  published.at = published.loaded ? Date.now() : Date.now() - (CACHE_TTL_MS - FAILED_LOAD_RETRY_MS);
}

export const IMPORTED_ID_PREFIX = "imp-";

export function invalidateImportedExamCache() {
  published.at = 0;
}

export function isImportedTestId(testId) {
  return String(testId || "").toLowerCase().startsWith(IMPORTED_ID_PREFIX);
}

export function sanitizeImportedHtml(value) {
  let html = String(value ?? "");
  html = html.replace(/<!--[\s\S]*?-->/g, "");
  html = html.replace(/<\s*(script|style|iframe|object|embed|link|meta|base|form)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, "");
  html = html.replace(/<\s*(script|style|iframe|object|embed|link|meta|base|form)\b[^>]*>/gi, "");
  html = html.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  html = html.replace(/\s(href|src|xlink:href|action|formaction)\s*=\s*("|')?\s*(javascript|vbscript|data:text\/html)[^"'>\s]*("|')?/gi, "");
  return html;
}

export function sanitizeImportedContent(value) {
  if (typeof value === "string") return sanitizeImportedHtml(value);
  if (Array.isArray(value)) return value.map(sanitizeImportedContent);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = sanitizeImportedContent(child);
    return out;
  }
  return value;
}

export function normalizeAnswerKeys(input) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  for (const [key, raw] of Object.entries(input)) {
    const q = Number(key);
    if (!Number.isInteger(q) || q < 1 || q > 80) continue;
    const text = String(raw ?? "").trim();
    if (text) out[String(q)] = text;
  }
  return out;
}

export function normalizeFullAnswerKeys(input) {
  return { listening: normalizeAnswerKeys(input?.listening), reading: normalizeAnswerKeys(input?.reading) };
}

export function makeImportedTestId(skill, title, sourceHash) {
  const slug = String(title || "exam")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${IMPORTED_ID_PREFIX}${skill}-${slug || "exam"}-${String(sourceHash || "").slice(0, 8)}`;
}

// Returns blocking errors (cannot publish) and warnings (publishable, review advised).
function validateFullExam(exam) {
  const errors = [];
  const warnings = [];
  if (!String(exam?.title || "").trim()) errors.push("Title is required.");
  let answerCount = 0;
  ["listening", "reading"].forEach((skill) => {
    const label = skill === "listening" ? "Listening" : "Reading";
    const sub = validateImportedExam({ skill, title: exam?.title || "x", content: { [skill]: exam?.content?.[skill] }, answerKeys: exam?.answerKeys?.[skill], expectedQuestions: exam?.expectedQuestions });
    sub.errors.forEach((e) => errors.push(`${label}: ${e}`));
    sub.warnings.forEach((w) => warnings.push(`${label}: ${w}`));
    answerCount += sub.answerCount;
  });
  const writing = exam?.content?.writing;
  if (!writing || !String(writing.task1Html || "").trim() || !String(writing.task2Html || "").trim()) errors.push("Writing: both Task 1 and Task 2 are required.");
  else if (writing.task1ImageSrc && !/^(https:\/\/|\/media\/)/.test(String(writing.task1ImageSrc))) errors.push("Writing: the Task 1 image has no usable URL. Upload it before publishing.");
  return { ok: errors.length === 0, errors, warnings, answerCount };
}

export function validateImportedExam(exam) {
  if (exam?.skill === "full") return validateFullExam(exam);
  const errors = [];
  const warnings = [];
  const skill = String(exam?.skill || "");
  if (!["reading", "listening"].includes(skill)) errors.push("Skill must be reading, listening or full.");
  if (!String(exam?.title || "").trim()) errors.push("Title is required.");
  const content = exam?.content && typeof exam.content === "object" ? exam.content : null;
  const section = content?.[skill];
  if (!section || typeof section !== "object") errors.push(`Missing content.${skill}.`);

  const keys = normalizeAnswerKeys(exam?.answerKeys);
  const count = Object.keys(keys).length;
  const expected = Number(exam?.expectedQuestions) || 40;
  if (count === 0) errors.push("No answer keys were extracted.");
  else if (count !== expected) warnings.push(`Expected ${expected} answers but found ${count}.`);
  // Answer-key checks shared with the marking engine. A missing key or a key the engine cannot parse
  // (unbalanced brackets, empty alternatives, a choose-TWO group with too few letters) blocks publishing.
  if (count > 0) {
    validateAnswerKeyMap(keys, { expectedCount: expected }).forEach((issue) => {
      const text = issue.message === "No answer key." ? `Question ${issue.q} has no answer key.` : `Question ${issue.q}: ${issue.message} (key: "${keys[String(issue.q)] ?? ""}")`;
      (issue.level === "error" ? errors : warnings).push(text);
    });
  }

  if (skill === "listening") {
    const audio = String(section?.audioSrc || "").trim();
    if (!audio) errors.push("Listening exam has no audio. Upload or link the recording.");
    else if (!/^(https:\/\/|\/)/i.test(audio)) errors.push("Audio source must be an https:// or site-relative URL.");
  }
  const flat = JSON.stringify(content || {});
  const badImage = flat.match(/"imageSrc":"(?!https:\/\/|\/media\/)[^"]*"/) || flat.match(/<img [^>]*?src=\\"(?!https:\/\/|\/media\/)[^"\\]*\\"/);
  if (badImage) errors.push("An image has no usable URL. Upload it before publishing.");
  if (skill === "reading" && Array.isArray(section?.parts) && section.parts.length !== 3) {
    warnings.push(`Reading exam has ${section.parts.length} passages (expected 3).`);
  }
  return { ok: errors.length === 0, errors, warnings, answerCount: count };
}

async function refresh(env, serviceRequest) {
  if (Date.now() - published.at < CACHE_TTL_MS) return;
  const res = await serviceRequest(env, "/rest/v1/imported_exams", {
    query: { select: "test_id,skill,content,answer_keys,organization_id,validation", status: "eq.published", limit: "1000" },
  });
  if (!res.ok) {
    markRefreshFailed();
    return;
  }
  const next = new Map();
  for (const row of Array.isArray(res.data) ? res.data : []) {
    next.set(String(row.test_id).toLowerCase(), row);
  }
  published.byId = next;
  published.at = Date.now();
  published.loaded = true;
}

async function waitFor(promise, ms) {
  let timer;
  try {
    await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

function startRefresh(env, serviceRequest, force = false) {
  if (force && !published.inflight) published.at = 0;
  if (!published.inflight) {
    published.inflight = refresh(env, serviceRequest)
      .catch(() => {
        // Imported exams are optional; back off instead of retrying on every request.
        markRefreshFailed();
      })
      .finally(() => {
        published.inflight = null;
      });
  }
  return published.inflight;
}

// Keeps the published imported exams cached in this isolate.
// - Fresh cache: returns at once.
// - Stale cache that has loaded before: serves the cached exams and refreshes in the background
//   (through ctx.waitUntil when given), so requests never wait on Supabase.
// - Nothing loaded yet: waits for the first load, but at most REFRESH_TIMEOUT_MS.
export async function hydrateImportedExams(env, serviceRequest, ctx) {
  try {
    if (Date.now() - published.at < CACHE_TTL_MS) return;
    const pending = startRefresh(env, serviceRequest);
    if (published.loaded) {
      if (typeof ctx?.waitUntil === "function") ctx.waitUntil(pending);
      return;
    }
    await waitFor(pending, REFRESH_TIMEOUT_MS);
    // The first load FAILED (it finished without loading anything): try once more before answering, so a cold isolate
    // does not report imported exams as missing. A load that is merely slow or hanging is not retried here, so an
    // unreachable Supabase still costs at most REFRESH_TIMEOUT_MS per request.
    if (!published.loaded && !published.inflight) await waitFor(startRefresh(env, serviceRequest, true), REFRESH_TIMEOUT_MS);
  } catch {
    // Imported exams are optional; never break the request path.
  }
}

// Imported exams are numbered after the built-in tests (built-in 1-23, then 24, 25, ...).
// The number lives in validation.testNumber and decides the exam id and the Answer Key sheet columns.
export function getImportedTestNumber(row) {
  const n = Number(row?.validation?.testNumber);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function getPublishedImportedExamByNumber(testNumber) {
  const wanted = Number(testNumber);
  for (const row of published.byId.values()) {
    if (getImportedTestNumber(row) === wanted) return row;
  }
  return null;
}

export function getPublishedImportedExam(testId) {
  return published.byId.get(String(testId || "").toLowerCase()) || null;
}

// Cache first, then ONE published row straight from the database (added to the cache). For request paths that must
// not report a published exam as missing just because this isolate's cache is empty or stale.
export async function ensureImportedExam(env, serviceRequest, testId) {
  const id = String(testId || "").toLowerCase();
  const cached = getPublishedImportedExam(id);
  if (cached || !isImportedTestId(id)) return cached;
  try {
    const res = await serviceRequest(env, "/rest/v1/imported_exams", {
      query: { select: "test_id,skill,content,answer_keys,organization_id,validation", status: "eq.published", test_id: `eq.${id}`, limit: "1" },
    });
    const row = res.ok && Array.isArray(res.data) ? res.data[0] : null;
    if (row) published.byId.set(id, row);
    return row || null;
  } catch {
    return null;
  }
}

// Test hook: resets the module cache.
export function __resetImportedExamCacheForTests() {
  published.at = 0;
  published.byId = new Map();
  published.loaded = false;
  published.inflight = null;
}

export function getImportedAnswerMap(testId, skill) {
  const row = getPublishedImportedExam(testId);
  const wanted = String(skill || "").toLowerCase();
  if (!row || (row.skill !== wanted && row.skill !== "full")) return null;
  const source = row.skill === "full" ? row.answer_keys?.[wanted] : row.answer_keys;
  if (!source) return null;
  const map = {};
  for (const [key, value] of Object.entries(source)) {
    const q = Number(key);
    const text = String(value || "").trim();
    if (Number.isFinite(q) && q > 0 && text) map[q] = text;
  }
  return map;
}
