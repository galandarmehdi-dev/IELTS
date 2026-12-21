/* assets/js/tests/registry.js */
(function () {
  "use strict";

  const ADMIN_API_PATH = "/api/admin";

  // SPEAKING_UPLOAD_ENDPOINT must not be hardcoded in source.
  // The worker serves it via /api/admin?action=speakingUploadUrl
  // or it is injected at build time. Leave empty here — the speaking
  // engine reads window.__IELTS_SPEAKING_UPLOAD_URL__ at runtime.
  const SPEAKING_UPLOAD_ENDPOINT = (typeof window !== "undefined" && window.__IELTS_SPEAKING_UPLOAD_URL__) || "";

  const REALTIME_SESSION_ENDPOINT =
    "https://ielts-speaking-realtime.galandar-mehdi.workers.dev/realtime/session";

  const ADMIN_SESSION_TTL_MIN = 240;
  const TEST_PASSWORD_VERIFY_PATH = "/api/test-password/verify";
  const TEMP_STUDENT_AUDIO_SCRUB_FULL = true;
  const TEMP_STUDENT_AUDIO_SCRUB_PRACTICE = true;
  const TEMP_STUDENT_AUDIO_SCRUB = TEMP_STUDENT_AUDIO_SCRUB_FULL;
  const HISTORY_TABLE = "exam_attempts";

  const TIMEOUTS = {
    submissionPostMs: 45000,
    resultFetchMs: 45000,
    historySyncMs: 45000,
    historyLoadMs: 20000,
    historyInsertMs: 25000,
    historyUpdateMs: 15000,
  };

  const REMOTE_TEST_CONTENT = new Set(["ielts1", "ielts2", "ielts3", "ielts4", "ielts5", "ielts6", "ielts7", "ielts8", "ielts9", "ielts10", "ielts11", "ielts12", "ielts13", "ielts14", "ielts15", "ielts16", "ielts17", "ielts18", "ielts19", "ielts20", "ielts21", "ielts22", "ielts23"]);
  const remoteTestContentPromises = new Map();
  const remoteScriptPromises = new Map();

  const POLLING = {
    markedResultIntervalMs: 10000,
    markedResultMaxAttempts: 18,
    historyRefreshPendingLimit: 8,
  };

  const EXAM = {
    id: "ielts-full-001",
    keys: {
      finalSubmission: "IELTS:EXAM:finalSubmission",
      finalSubmitted: "IELTS:EXAM:finalSubmitted",
    },
  };

  const KEYS = {
    HOME_LAST_VIEW: "IELTS:HOME:lastView",
    EXAM_STARTED: "IELTS:EXAM:started",
    ACTIVE_TEST_ID: "IELTS:EXAM:activeTestId",
    LAUNCH_CONTEXT: "IELTS:EXAM:launchContext",
  };

  function getSessionValueWithLegacyFallback(key) {
    try {
      const sessionValue = sessionStorage.getItem(key);
      if (sessionValue !== null) return sessionValue;
    } catch (e) {}
    try {
      const legacyValue = localStorage.getItem(key);
      if (legacyValue !== null) {
        try {
          sessionStorage.setItem(key, legacyValue);
          localStorage.removeItem(key);
        } catch (e) {}
      }
      return legacyValue;
    } catch (e) {
      return null;
    }
  }

  function setSessionValue(key, value) {
    try { sessionStorage.setItem(key, String(value)); } catch (e) {}
    try { localStorage.removeItem(key); } catch (e) {}
    return value;
  }

  function removeSessionValue(key) {
    try { sessionStorage.removeItem(key); } catch (e) {}
    try { localStorage.removeItem(key); } catch (e) {}
  }

  const SECTION_META = {
    full: { key: "full", label: "Full Exam", summary: "Full Listening, Reading, and Writing flow" },
    listening: { key: "listening", label: "Listening", summary: "Take only the listening section" },
    reading: { key: "reading", label: "Reading", summary: "Take only the reading section" },
    writing: { key: "writing", label: "Writing", summary: "Take only the writing section" },
    speaking: { key: "speaking", label: "Speaking", summary: "Open speaking practice directly" },
  };

  const READING_TASK_TYPES = {
    tfng: {
      type: "tfng",
      label: "True / False / Not Given",
      shortLabel: "TFNG",
      summary: "Practice accuracy on evidence-based statement questions.",
    },
    headings: {
      type: "headings",
      label: "Matching Headings",
      shortLabel: "Headings",
      summary: "Match paragraph purpose and main idea faster.",
    },
    sentenceGaps: {
      type: "sentenceGaps",
      label: "Sentence / Summary Completion",
      shortLabel: "Completion",
      summary: "Build precision on gap-fill style reading tasks.",
    },
    shortAnswer: {
      type: "shortAnswer",
      label: "Short Answer",
      shortLabel: "Short Answer",
      summary: "Practice extracting exact words from the passage.",
    },
    endingsMatch: {
      type: "endingsMatch",
      label: "Matching Endings / Information",
      shortLabel: "Matching",
      summary: "Train pattern recognition across sentence endings and paragraph match tasks.",
    },
    multiTextChoices: {
      type: "multiTextChoices",
      label: "Multiple Choice",
      shortLabel: "MCQ",
      summary: "Sharpen option elimination and evidence checking.",
    },
    summarySelect: {
      type: "summarySelect",
      label: "Summary Selection",
      shortLabel: "Summary Select",
      summary: "Practice choosing the best word or option for summary completion.",
    },
    mcq: {
      type: "mcq",
      label: "Multiple Choice",
      shortLabel: "MCQ",
      summary: "Sharpen option elimination and evidence checking.",
    },
  };

  const LEGACY = {
    listeningKeys: {
      submitted: "IELTS:LISTENING:submitted",
      started: "IELTS:LISTENING:started",
      answers: "IELTS:LISTENING:answers",
      lastSubmission: "IELTS:LISTENING:lastSubmission",
      pageIndex: "IELTS:LISTENING:pageIndex",
    },
    writingKeys: {
      started: "IELTS:WRITING:started",
      submitted: "IELTS:WRITING:submitted",
      remaining: "IELTS:WRITING:remainingSeconds",
      answers: "IELTS:WRITING:answers",
      lastSubmission: "IELTS:WRITING:lastSubmission",
      studentName: "IELTS:WRITING:studentFullName",
    },
  };

  const TESTS = {
    defaultTestId: "ielts1",
    byId: {
      ielts1: { id: "ielts1", readingTestId: "ielts-reading-3parts-001", writingTestId: "ielts-writing-001", content: { reading: null, writing: null, listening: null } },
      ielts2: { id: "ielts2", readingTestId: "ielts-reading-3parts-002", writingTestId: "ielts-writing-002", content: { reading: null, writing: null, listening: null } },
      ielts3: { id: "ielts3", readingTestId: "ielts-reading-3parts-003", writingTestId: "ielts-writing-003", content: { reading: null, writing: null, listening: null } },
      ielts4: { id: "ielts4", readingTestId: "ielts-reading-3parts-004", writingTestId: "ielts-writing-004", content: { reading: null, writing: null, listening: null } },
      ielts5: { id: "ielts5", readingTestId: "ielts-reading-3parts-005", writingTestId: "ielts-writing-005", content: { reading: null, writing: null, listening: null } },
      ielts6: { id: "ielts6", readingTestId: "ielts-reading-3parts-006", writingTestId: "ielts-writing-006", content: { reading: null, writing: null, listening: null } },
      ielts7: { id: "ielts7", readingTestId: "ielts-reading-3parts-007", writingTestId: "ielts-writing-007", content: { reading: null, writing: null, listening: null } },
      ielts8: { id: "ielts8", readingTestId: "ielts-reading-3parts-008", writingTestId: "ielts-writing-008", content: { reading: null, writing: null, listening: null } },
      ielts9: { id: "ielts9", readingTestId: "ielts-reading-3parts-009", writingTestId: "ielts-writing-009", content: { reading: null, writing: null, listening: null } },
      ielts10: { id: "ielts10", readingTestId: "ielts-reading-3parts-010", writingTestId: "ielts-writing-010", content: { reading: null, writing: null, listening: null } },
      ielts11: { id: "ielts11", readingTestId: "ielts-reading-3parts-011", writingTestId: "ielts-writing-011", content: { reading: null, writing: null, listening: null } },
      ielts12: { id: "ielts12", readingTestId: "ielts-reading-3parts-012", writingTestId: "ielts-writing-012", content: { reading: null, writing: null, listening: null } },
      ielts13: { id: "ielts13", readingTestId: "ielts-reading-3parts-013", writingTestId: "ielts-writing-013", content: { reading: null, writing: null, listening: null } },
      ielts14: { id: "ielts14", readingTestId: "ielts-reading-3parts-014", writingTestId: "ielts-writing-014", content: { reading: null, writing: null, listening: null } },
      ielts15: { id: "ielts15", readingTestId: "ielts-reading-3parts-015", writingTestId: "ielts-writing-015", content: { reading: null, writing: null, listening: null } },
      ielts16: { id: "ielts16", readingTestId: "ielts-reading-3parts-016", writingTestId: "ielts-writing-016", content: { reading: null, writing: null, listening: null } },
      ielts17: { id: "ielts17", readingTestId: "ielts-reading-3parts-017", writingTestId: "ielts-writing-017", content: { reading: null, writing: null, listening: null } },
      ielts18: { id: "ielts18", readingTestId: "ielts-reading-3parts-018", writingTestId: "ielts-writing-018", content: { reading: null, writing: null, listening: null } },
      ielts19: { id: "ielts19", readingTestId: "ielts-reading-3parts-019", writingTestId: "ielts-writing-019", content: { reading: null, writing: null, listening: null } },
      ielts20: { id: "ielts20", readingTestId: "ielts-reading-3parts-020", writingTestId: "ielts-writing-020", content: { reading: null, writing: null, listening: null } },
      ielts21: { id: "ielts21", readingTestId: "ielts-reading-3parts-021", writingTestId: "ielts-writing-021", content: { reading: null, writing: null, listening: null } },
      ielts22: { id: "ielts22", readingTestId: "ielts-reading-3parts-022", writingTestId: "ielts-writing-022", content: { reading: null, writing: null, listening: null } },
      ielts23: { id: "ielts23", readingTestId: "ielts-reading-3parts-023", writingTestId: "ielts-writing-023", content: { reading: null, writing: null, listening: null } },
    },
  };

  function getActiveTestId() {
    try {
      return getSessionValueWithLegacyFallback(KEYS.ACTIVE_TEST_ID) || TESTS.defaultTestId;
    } catch (e) {
      return TESTS.defaultTestId;
    }
  }

  // An imported exam can be opened (for example from an assignment) before the exam list has loaded.
  // Register a placeholder so the id is kept instead of silently falling back to the default test.
  function ensureImportedStub(id) {
    const key = String(id || "").trim().toLowerCase();
    if (!key.startsWith("imp-") || TESTS.byId[key]) return;
    TESTS.byId[key] = { id: key, readingTestId: key, writingTestId: key, imported: true, stub: true, title: "Imported exam", content: { reading: null, writing: null, listening: null } };
    REMOTE_TEST_CONTENT.add(key);
    loadImportedTests(true).catch(() => {});
  }

  function setActiveTestId(id) {
    ensureImportedStub(id);
    const next = TESTS.byId[id] ? id : TESTS.defaultTestId;
    setSessionValue(KEYS.ACTIVE_TEST_ID, next);
    return next;
  }

  function getTestConfig(testId) {
    ensureImportedStub(testId);
    return TESTS.byId[testId] || TESTS.byId[TESTS.defaultTestId];
  }

  // Display numbers for built-in tests whose shown number differs from the internal id (ielts9 is
  // shown as "IELTS Test 183"). Only the name changes; ids, keys, scores and storage keep the old number.
  // Keep in sync with BUILTIN_TEST_DISPLAY_NUMBERS in src/worker.mjs.
  const TEST_DISPLAY_NUMBERS = { 9: 183, 15: 184, 20: 161, 21: 162, 22: 214, 23: 213 };
  // Built-in tests are ielts1-ielts23; imported exams are numbered after them (24, 25, ...).
  const BUILTIN_TEST_COUNT = 23;

  function getTestDisplayNumber(internalNumber) {
    const n = Number(internalNumber);
    if (!Number.isFinite(n)) return internalNumber;
    return TEST_DISPLAY_NUMBERS[n] || n;
  }

  // The internal test number as a 3-digit code: the number in result exam ids ("ielts-full-030") and the
  // Answer Key sheet. Built-in ielts9 -> "009"; imported exams use their testNumber (Test 154 -> "030").
  function padTestCode(n) {
    const v = Number(n);
    return Number.isInteger(v) && v > 0 ? String(v).padStart(3, "0") : "";
  }

  function getTestCode(testId) {
    const id = String(testId || "").trim();
    const cfg = TESTS.byId[id];
    if (cfg?.imported) return padTestCode(cfg.testNumber);
    const m = id.match(/^ielts(\d+)$/i);
    return m ? padTestCode(m[1]) : "";
  }

  function withCode(label, code) {
    return code ? `${label} (${code})` : label;
  }

  function findImportedByNumber(n) {
    const wanted = Number(n);
    return Object.values(TESTS.byId).find((cfg) => cfg?.imported && Number(cfg.testNumber) === wanted && cfg.title) || null;
  }

  // Label for any exam id from saved results ("ielts9", "ielts-full-009", "ielts-full-030",
  // "ielts-practice-reading-009"), with the code: "IELTS Test 183 (009)", "Test 154 (030)".
  function getExamIdLabel(examId) {
    const value = String(examId || "").trim();
    // Imported ids, also when saved inside a prefix ("ielts-full-imp-full-test-154-2b0ebec3").
    const imp = value.match(/imp-[a-z0-9-]+/i);
    if (imp && TESTS.byId[imp[0].toLowerCase()]) return getTestLabel(imp[0].toLowerCase());
    const m = value.match(/(\d+)/);
    if (!m) return value || "IELTS Test";
    const n = Number(m[1]);
    const code = padTestCode(n);
    const imported = n > BUILTIN_TEST_COUNT ? findImportedByNumber(n) : null;
    if (imported) return withCode(imported.title, code);
    if (n > BUILTIN_TEST_COUNT) return withCode("Imported exam", code);
    return withCode(`IELTS Test ${getTestDisplayNumber(n)}`, code);
  }

  function getTestLabel(testId) {
    const cfg = getTestConfig(testId);
    if (!cfg) return "IELTS Test";
    const code = getTestCode(cfg.id);
    if (cfg.imported && cfg.title) return withCode(cfg.title, code);
    const digits = String(cfg.id || testId || "").match(/(\d+)$/);
    return digits ? withCode(`IELTS Test ${getTestDisplayNumber(digits[1])}`, code) : String(cfg.id || "IELTS Test");
  }

  function keysFor(testId) {
    const cfg = getTestConfig(testId);
    return {
      listening: {
        submitted: `IELTS:${cfg.id}:LISTENING:submitted`,
        started: `IELTS:${cfg.id}:LISTENING:started`,
        answers: `IELTS:${cfg.id}:LISTENING:answers`,
        lastSubmission: `IELTS:${cfg.id}:LISTENING:lastSubmission`,
        pageIndex: `IELTS:${cfg.id}:LISTENING:pageIndex`,
      },
      writing: {
        started: `IELTS:${cfg.id}:WRITING:started`,
        submitted: `IELTS:${cfg.id}:WRITING:submitted`,
        remaining: `IELTS:${cfg.id}:WRITING:remainingSeconds`,
        answers: `IELTS:${cfg.id}:WRITING:answers`,
        lastSubmission: `IELTS:${cfg.id}:WRITING:lastSubmission`,
        studentName: `IELTS:${cfg.id}:WRITING:studentFullName`,
      },
    };
  }

  function getActiveTestContent() {
    const active = getActiveTestId();
    const ctx = getLaunchContext();
    if (ctx && ctx.mode === "practice" && ctx.skill === "reading") {
      return buildReadingPracticeContent(ctx.taskType);
    }
    return getTestConfig(active)?.content || {};
  }

  function hasLoadedTestContent(content) {
    return !!(
      content &&
      typeof content === "object" &&
      (content.listening || content.reading || content.writing)
    );
  }

  async function ensureTestContent(testId) {
    const cfg = getTestConfig(testId);
    const id = String(cfg?.id || testId || "").trim().toLowerCase();
    if (!cfg || !id || !REMOTE_TEST_CONTENT.has(id) || hasLoadedTestContent(cfg.content)) {
      return cfg?.content || {};
    }

    if (remoteTestContentPromises.has(id)) {
      return remoteTestContentPromises.get(id);
    }

    const task = (async () => {
      const url = new URL("/api/test-content", window.location.origin);
      url.searchParams.set("testId", id);
      if (cfg.draft) url.searchParams.set("preview", "1");
      const token = await window.IELTS?.Auth?.getAccessToken?.().catch(() => null);
      const res = await fetch(url.toString(), {
        method: "GET",
        credentials: "same-origin",
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.ok !== true || !data.content) {
        throw new Error((data && data.error) || `Could not load protected content for ${id}.`);
      }
      cfg.content = await hydrateProtectedTestContent(id, data.content);
      return cfg.content;
    })()
      .finally(() => {
        remoteTestContentPromises.delete(id);
      });

    remoteTestContentPromises.set(id, task);
    return task;
  }

  let importedLoadedAt = 0;
  let importedPromise = null;

  const IMPORTED_CACHE_KEY = "IELTS:importedExams:v1";

  function registerImportedExam(exam) {
    const id = String(exam?.test_id || "").toLowerCase();
    if (!id.startsWith("imp-") || !["reading", "listening", "full"].includes(exam.skill)) return { id: "", changed: false };
    const draft = exam.status === "draft";
    const title = draft ? `${String(exam.title || id)} (draft preview)` : String(exam.title || id);
    const skills = exam.skill === "full" ? ["listening", "reading", "writing"] : [exam.skill];
    // Imported exams are numbered after the built-in tests (24, 25, ...); the number becomes the exam id.
    const testNumber = Number(exam.testNumber) > 0 ? Number(exam.testNumber) : null;
    const existing = TESTS.byId[id];
    if (!existing) {
      TESTS.byId[id] = { id, readingTestId: id, writingTestId: id, imported: true, draft, title, skills, testNumber, content: { reading: null, writing: null, listening: null } };
      REMOTE_TEST_CONTENT.add(id);
      return { id, changed: true };
    }
    if (!existing.imported) return { id, changed: false };
    if (existing.stub || existing.draft !== draft || existing.title !== title || existing.testNumber !== testNumber) {
      if (existing.draft !== draft) existing.content = { reading: null, writing: null, listening: null };
      Object.assign(existing, { stub: false, draft, title, skills, testNumber });
      return { id, changed: true };
    }
    return { id, changed: false };
  }

  function loadCachedImportedTests() {
    try {
      const cached = JSON.parse(sessionStorage.getItem(IMPORTED_CACHE_KEY) || "null");
      if (!cached || Date.now() - Number(cached.at || 0) > 6 * 60 * 60 * 1000) return;
      (cached.exams || []).forEach((exam) => registerImportedExam({ ...exam, status: "published" }));
    } catch (e) {
      // A missing or broken cache only means the list loads a moment later.
    }
  }

  async function loadImportedTests(force = false) {
    if (!force && Date.now() - importedLoadedAt < 60000) return false;
    if (importedPromise) return importedPromise;
    importedPromise = (async () => {
      let changed = false;
      try {
        const token = await window.IELTS?.Auth?.getAccessToken?.().catch(() => null);
        if (!token) return false;
        const res = await fetch("/api/imported-exams?includeDrafts=1", { credentials: "same-origin", headers: { Authorization: `Bearer ${token}` } });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.ok) return false;
        const live = new Set();
        (data.exams || []).forEach((exam) => {
          const r = registerImportedExam(exam);
          if (r.id) live.add(r.id);
          if (r.changed) changed = true;
        });
        Object.keys(TESTS.byId).forEach((id) => {
          const cfg = TESTS.byId[id];
          if (cfg.imported && !cfg.stub && !live.has(id)) {
            delete TESTS.byId[id];
            changed = true;
          }
        });
        try {
          sessionStorage.setItem(IMPORTED_CACHE_KEY, JSON.stringify({ at: Date.now(), exams: (data.exams || []).filter((e) => e.status === "published") }));
        } catch (e) {
          // Storage can be unavailable; the cache is only a speed-up.
        }
        importedLoadedAt = Date.now();
        if (changed) window.dispatchEvent(new CustomEvent("ielts:imported-tests-changed"));
      } catch (e) {
        // Imported exams are optional; the built-in tests keep working.
      }
      return changed;
    })().finally(() => {
      importedPromise = null;
    });
    return importedPromise;
  }

  // Show imported exams straight away from the last session's list, then refresh as soon as sign-in is ready.
  loadCachedImportedTests();
  [800, 2500, 6000, 12000].forEach((ms) => setTimeout(() => {
    if (!importedLoadedAt) loadImportedTests(true).catch(() => {});
  }, ms));

  function ensureActiveTestContent() {
    return ensureTestContent(getActiveTestId());
  }

  function loadScriptOnce(url) {
    const key = String(url || "").trim();
    if (!key) return Promise.resolve(false);
    if (remoteScriptPromises.has(key)) return remoteScriptPromises.get(key);
    const task = new Promise(async (resolve, reject) => {
      const existing = document.querySelector(`script[data-protected-script="${CSS.escape(key)}"]`);
      if (existing) {
        resolve(true);
        return;
      }
      const token = await window.IELTS?.Auth?.getAccessToken?.().catch(() => null);
      try {
        const res = await fetch(key, {
          method: "GET",
          credentials: "same-origin",
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        });
        const source = await res.text();
        if (!res.ok) throw new Error(source || `Could not load protected script: ${key}`);
        const script = document.createElement("script");
        script.async = true;
        script.dataset.protectedScript = key;
        script.textContent = source;
        document.head.appendChild(script);
        resolve(true);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(`Could not load protected script: ${key}`));
      }
    }).finally(() => {
      remoteScriptPromises.delete(key);
    });
    remoteScriptPromises.set(key, task);
    return task;
  }

  async function hydrateProtectedTestContent(testId, content) {
    const walk = async (value) => {
      if (Array.isArray(value)) {
        const out = [];
        for (const item of value) out.push(await walk(item));
        return out;
      }
      if (!value || typeof value !== "object") return value;

      if (typeof value.legacyFactoryScript === "string" && value.legacyFactoryScript.trim()) {
        await loadScriptOnce(value.legacyFactoryScript);
        const factory =
          window.IELTS?.Registry?.__protectedLegacyFactories?.[String(testId || "").trim().toLowerCase()] || null;
        return factory ? { legacyFactory: factory } : {};
      }

      const out = {};
      for (const [key, child] of Object.entries(value)) {
        out[key] = await walk(child);
      }
      return out;
    };

    return walk(content);
  }

  function setLaunchContext(context) {
    const next = context && typeof context === "object" ? { ...context } : null;
    try {
      if (!next) {
        removeSessionValue(KEYS.LAUNCH_CONTEXT);
      } else {
        setSessionValue(KEYS.LAUNCH_CONTEXT, JSON.stringify(next));
      }
    } catch (e) {}
    return next;
  }

  function getLaunchContext() {
    try {
      const raw = getSessionValueWithLegacyFallback(KEYS.LAUNCH_CONTEXT);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  function clearLaunchContext() {
    return setLaunchContext(null);
  }

  function getScopedKeys(testId) {
    const base = keysFor(testId);
    const ctx = getLaunchContext();
    if (!ctx || !ctx.storageScope) return base;
    const scope = String(ctx.storageScope || "").trim();
    if (!scope) return base;
    return {
      listening: {
        submitted: `${scope}:LISTENING:submitted`,
        started: `${scope}:LISTENING:started`,
        answers: `${scope}:LISTENING:answers`,
        lastSubmission: `${scope}:LISTENING:lastSubmission`,
        pageIndex: `${scope}:LISTENING:pageIndex`,
      },
      writing: {
        started: `${scope}:WRITING:started`,
        submitted: `${scope}:WRITING:submitted`,
        remaining: `${scope}:WRITING:remainingSeconds`,
        answers: `${scope}:WRITING:answers`,
        lastSubmission: `${scope}:WRITING:lastSubmission`,
        studentName: `${scope}:WRITING:studentFullName`,
      },
    };
  }

  function getScopedReadingTestId(testId) {
    const ctx = getLaunchContext();
    if (ctx && ctx.storageScope) return `${ctx.storageScope}:READING`;
    return getTestConfig(testId)?.readingTestId || getTestConfig(TESTS.defaultTestId)?.readingTestId || "ielts-reading-3parts-001";
  }

  function getQuestionCountFromBlock(block) {
    if (!block || typeof block !== "object") return 0;
    if (Array.isArray(block.items)) return block.items.length;
    if (Array.isArray(block.questions)) return block.questions.length;
    if (Array.isArray(block.summaryLines)) return block.summaryLines.filter((line) => line && line.blankQ).length;
    return 0;
  }

  function cloneJsonSafe(value) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (e) {
      return value;
    }
  }

  function stripHtmlToText(html) {
    try {
      return String(html || "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
        .replace(/<li\b[^>]*>/gi, "• ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, "\"")
        .replace(/&#39;/gi, "'")
        .replace(/\s+/g, " ")
        .trim();
    } catch (e) {
      return String(html || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    }
  }

  function escapeHtml(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizePromptKey(value) {
    return String(value || "")
      .toLowerCase()
      .replace(/\\[nr]/g, " ")
      .replace(/task\s*[12]\s*/g, " ")
      .replace(/you should spend about \d+ minutes on this task\.?/g, " ")
      .replace(/write at least \d+ words\.?/g, " ")
      .replace(/graph url:\s*\S+/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\bsummarise\b/g, "summarize")
      .replace(/[^\w\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function toHeadlineCase(value) {
    return String(value || "")
      .toLowerCase()
      .replace(/\b\w/g, (match) => match.toUpperCase())
      .trim();
  }

  function normalizeWritingTopic(value, fallback) {
    const cleaned = String(value || "")
      .replace(/^the\s+/i, "")
      .replace(/\s+/g, " ")
      .replace(/[.]+$/g, "")
      .trim();
    return cleaned ? toHeadlineCase(cleaned) : fallback;
  }

  function inferTask1ChartType(promptText, imageSrc, configuredType) {
    const promptKey = normalizePromptKey(promptText);
    if (/\bcomputer ownership as a percentage of the population\b/.test(promptKey)) return "Bar chart";
    if (/\bperformance of a bus company in terms of punctuality\b/.test(promptKey)) return "Bar chart";
    if (/\bproportion of four different materials\b/.test(promptKey)) return "Line graph";
    if (/\bcoffee and tea buying and drinking habits in five australian cities\b/.test(promptKey)) return "Bar chart";
    if (String(configuredType || "").trim()) return String(configuredType).trim();
    const raw = String(promptText || "").toLowerCase();
    const image = String(imageSrc || "").toLowerCase();
    const hits = [];
    if (/\bbar charts?\b|\bbar graphs?\b/.test(raw) || /bar[-_ ]graph|bar[-_ ]chart/.test(image)) hits.push("Bar chart");
    if (/\bpie charts?\b/.test(raw) || /pie[-_ ]chart/.test(image)) hits.push("Pie chart");
    if (/\bline graphs?\b|\bline charts?\b/.test(raw) || /line[-_ ]graph|line[-_ ]chart/.test(image)) hits.push("Line graph");
    if (/\btables?\b/.test(raw) || /table/.test(image)) hits.push("Table");
    if (/\bmaps?\b/.test(raw) || /map/.test(image)) hits.push("Map");
    if (/\bprocess\b|\bflow charts?\b|\bdiagram\b/.test(raw) || /process|diagram|flow[-_ ]chart/.test(image)) hits.push("Process diagram");
    if (hits.length > 1) return "Mixed chart";
    if (hits.length === 1) return hits[0];
    if (/\bgraphs?\b|\bcharts?\b/.test(raw)) return "Chart";
    return "Task 1 report";
  }

  function inferTask1Topic(promptText) {
    const text = String(promptText || "")
      .replace(/^you should spend about \d+ minutes on this task\.?\s*/i, "")
      .replace(/write at least \d+ words\.?/ig, "")
      .replace(/\s+/g, " ")
      .trim();
    const patterns = [
      /(?:give information|provides information|show|shows|compare|compares|illustrate|illustrates)\s+about\s+(.+?)(?:,|\s+between\b|\s+for\b|\.)/i,
      /(?:give information|provides information|show|shows|compare|compares|illustrate|illustrates)\s+the\s+(.+?)(?:,|\s+between\b|\s+for\b|\.)/i,
      /(?:distribution|proportion)\s+of\s+(.+?)(?:,|\s+between\b|\s+for\b|\.)/i,
    ];
    for (let i = 0; i < patterns.length; i += 1) {
      const match = text.match(patterns[i]);
      if (match && match[1]) return normalizeWritingTopic(match[1], "Writing Task 1 prompt");
    }
    const firstSentence = text.split(/[.?!]/)[0] || "";
    return normalizeWritingTopic(firstSentence, "Writing Task 1 prompt");
  }

  function inferTask2EssayType(promptText, configuredType) {
    if (String(configuredType || "").trim()) return String(configuredType).trim();
    const raw = String(promptText || "").toLowerCase();
    if (/discuss both views/i.test(raw)) return "Discussion essay";
    if (/agree or disagree|to what extent/i.test(raw)) return "Opinion essay";
    if (/advantages.*disadvantages|outweigh/i.test(raw)) return "Advantages and disadvantages";
    if (/positive or negative development/i.test(raw)) return "Positive or negative development";
    if (/problem[s]?.*solution|cause[s]?.*solution/i.test(raw)) return "Problem and solution";
    const questionMarks = (raw.match(/\?/g) || []).length;
    if (questionMarks > 1) return "Two-part question";
    return "Essay";
  }

  function inferTask2Topic(promptText) {
    const text = String(promptText || "")
      .replace(/^you should spend about \d+ minutes on this task\.?\s*/i, "")
      .replace(/write at least \d+ words\.?/ig, "")
      .replace(/\s+/g, " ")
      .trim();
    const firstSentence = text.split(/[.?!]/)[0] || "";
    const lowered = firstSentence.toLowerCase();
    const judgedMatch = firstSentence.match(/judged according to\s+(.+)$/i);
    if (judgedMatch && judgedMatch[1]) return normalizeWritingTopic(judgedMatch[1], "Writing Task 2 topic");
    if (/private information/.test(lowered)) return "Private information online";
    if (/children'?s behavior/.test(lowered)) return "Children's behavior";
    const cleaned = firstSentence
      .replace(/^some\s+(people|parents|teachers)\s+(think|believe)\s+that\s+/i, "")
      .replace(/^today\s+/i, "")
      .replace(/^nowadays\s+/i, "")
      .replace(/^more people\s+/i, "")
      .trim();
    return normalizeWritingTopic(cleaned, "Writing Task 2 topic");
  }

  function normalizeWritingSamples(sampleValue, taskLabel) {
    const rawItems = Array.isArray(sampleValue)
      ? sampleValue
      : (sampleValue && typeof sampleValue === "object" ? [sampleValue] : []);
    const items = rawItems.length ? rawItems : [{}];
    return items.map((sample, index) => {
      const band = String(sample.bandScore || "Coming soon");
      return {
        id: `${taskLabel.toLowerCase().replace(/\s+/g, "-")}-sample-${index + 1}`,
        label: String(sample.label || `${band} sample ${index + 1}`),
        bandScore: band,
        explanation: String(sample.explanation || "A model answer and score explanation can be added for this prompt when the test is uploaded."),
        sampleAnswer: String(sample.sampleAnswer || "Sample answer coming soon."),
        correctedForm: String(sample.correctedForm || ""),
        hasSample: Boolean(sample.sampleAnswer && sample.bandScore),
      };
    });
  }

  function mergeWritingSampleCatalogItems(items) {
    const merged = new Map();
    (items || []).forEach((rawItem) => {
      const item = { ...rawItem, samples: Array.isArray(rawItem?.samples) ? rawItem.samples.slice() : [] };
      const mergeKey = `${item.taskKey || ""}::${normalizePromptKey(item.promptText || item.topic || item.title || item.id)}`;
      if (!mergeKey || mergeKey.endsWith("::")) return;

      if (!merged.has(mergeKey)) {
        item.sampleCount = item.samples.length;
        item.bandScore = item.samples[0]?.bandScore || item.bandScore;
        item.explanation = item.samples[0]?.explanation || item.explanation;
        item.sampleAnswer = item.samples[0]?.sampleAnswer || item.sampleAnswer;
        item.hasSample = item.samples.some((sample) => sample?.hasSample);
        merged.set(mergeKey, item);
        return;
      }

      const existing = merged.get(mergeKey);
      const primary = existing.testId && !/^Writing sheet/i.test(existing.sourceTitle || "") ? existing
        : (item.testId && !/^Writing sheet/i.test(item.sourceTitle || "") ? item : existing);
      const secondary = primary === existing ? item : existing;

      const nextSamples = primary.samples.concat(secondary.samples || []);
      primary.samples = nextSamples;
      primary.sampleCount = nextSamples.length;
      primary.bandScore = nextSamples[0]?.bandScore || primary.bandScore;
      primary.explanation = nextSamples[0]?.explanation || primary.explanation;
      primary.sampleAnswer = nextSamples[0]?.sampleAnswer || primary.sampleAnswer;
      primary.hasSample = nextSamples.some((sample) => sample?.hasSample);
      if ((!primary.imageSrc || !String(primary.imageSrc).trim()) && secondary.imageSrc) primary.imageSrc = secondary.imageSrc;
      if ((!primary.promptHtml || !String(primary.promptHtml).trim()) && secondary.promptHtml) primary.promptHtml = secondary.promptHtml;
      if ((!primary.promptText || !String(primary.promptText).trim()) && secondary.promptText) primary.promptText = secondary.promptText;
      if ((!primary.groupType || primary.groupType === "Chart" || primary.groupType === "Task 1 report") && secondary.groupType) primary.groupType = secondary.groupType;
      if ((!primary.topic || primary.topic === "Writing Task 1 prompt" || primary.topic === "Writing Task 2 topic") && secondary.topic) primary.topic = secondary.topic;
      if ((!primary.sourceTitle || /^Writing sheet/i.test(primary.sourceTitle)) && secondary.sourceTitle) primary.sourceTitle = secondary.sourceTitle;
      merged.set(mergeKey, primary);
    });
    return Array.from(merged.values());
  }

  function getStructuredReadingParts(testId) {
    const reading = getTestConfig(testId)?.content?.reading;
    return Array.isArray(reading?.parts) ? reading.parts : [];
  }

  function buildFullExamCatalog() {
    return Object.values(TESTS.byId).filter((cfg) => !cfg.stub && (!cfg.imported || cfg.skills?.length === 3)).map((cfg) => {
      const content = cfg.content || {};
      return {
        id: cfg.id,
        label: getTestLabel(cfg.id),
        description: "Complete Listening, Reading, and Writing in the exam sequence.",
        meta: [
          content.listening ? "Listening" : null,
          content.reading ? "Reading" : null,
          content.writing ? "Writing" : null,
        ].filter(Boolean),
      };
    });
  }

  function buildSectionCatalog(section) {
    if (!section || section === "speaking") {
      return [{
        id: "speaking-practice",
        label: "Speaking Practice",
        description: "Open the speaking module without starting a full exam.",
        meta: ["Independent practice", "Recorded flow"],
      }];
    }
    return Object.values(TESTS.byId)
      .filter((cfg) => !!cfg?.id && !cfg.stub && (!cfg.skills || cfg.skills.includes(section)))
      .map((cfg) => ({
        id: cfg.id,
        testId: cfg.id,
        section,
        label: cfg.imported && cfg.skills?.length === 1 ? withCode(cfg.title, getTestCode(cfg.id)) : `${getTestLabel(cfg.id)} ${SECTION_META[section]?.label || section}`,
        description: `Open only the ${SECTION_META[section]?.label?.toLowerCase() || section} part from ${getTestLabel(cfg.id)}.`,
        meta: [
          section === "listening" ? "Audio section only" : null,
          section === "reading" ? "Reading section only" : null,
          section === "writing" ? "Writing section only" : null,
        ].filter(Boolean),
      }));
  }

  function buildReadingPracticeCatalog() {
    const buckets = {};
    Object.values(READING_TASK_TYPES).forEach((task) => {
      buckets[task.type] = {
        ...task,
        exerciseCount: 0,
        questionCount: 0,
        tests: new Set(),
      };
    });

    Object.values(TESTS.byId).forEach((cfg) => {
      const parts = getStructuredReadingParts(cfg.id);
      parts.forEach((part, partIndex) => {
        const blocks = Array.isArray(part?.blocks) ? part.blocks : [];
        blocks.forEach((block, blockIndex) => {
          const type = String(block?.type || "").trim();
          if (!buckets[type]) return;
          buckets[type].exerciseCount += 1;
          buckets[type].questionCount += getQuestionCountFromBlock(block);
          buckets[type].tests.add(cfg.id);
        });
      });
    });

    return Object.values(buckets)
      .filter((entry) => entry.exerciseCount > 0)
      .map((entry) => ({
        ...entry,
        tests: Array.from(entry.tests),
      }))
      .sort((a, b) => b.exerciseCount - a.exerciseCount || a.label.localeCompare(b.label));
  }

  function buildReadingPracticeContent(taskType) {
    const task = READING_TASK_TYPES[taskType];
    if (!task) return { reading: { parts: [] } };

    const parts = [];
    Object.values(TESTS.byId).forEach((cfg) => {
      const sourceParts = getStructuredReadingParts(cfg.id);
      sourceParts.forEach((sourcePart, partIndex) => {
        const blocks = Array.isArray(sourcePart?.blocks) ? sourcePart.blocks : [];
        blocks.forEach((block, blockIndex) => {
          if (String(block?.type || "") !== taskType) return;
          parts.push({
            id: `practice-${cfg.id}-${partIndex + 1}-${blockIndex + 1}`,
            title: `${task.label} · ${getTestLabel(cfg.id)}`,
            shortLabel: `${getTestLabel(cfg.id)} · ${sourcePart.title || `Part ${partIndex + 1}`}`,
            passageText: sourcePart.passageText || "",
            blocks: [cloneJsonSafe(block)],
            sourceTestId: cfg.id,
            sourcePartId: sourcePart.id || `part${partIndex + 1}`,
          });
        });
      });
    });

    return {
      reading: {
        title: `${task.label} Practice`,
        practiceType: taskType,
        parts,
      },
    };
  }

  function buildWritingSampleCatalog(extraSamplesByPrompt) {
    const extraMap = extraSamplesByPrompt && typeof extraSamplesByPrompt === "object"
      ? extraSamplesByPrompt
      : {};
    const items = [];
    const seenPromptKeys = new Set();

    Object.values(TESTS.byId)
      .filter((cfg) => cfg?.content?.writing)
      .forEach((cfg) => {
        const writing = cfg.content.writing || {};
        const samples = writing.sampleAnswers || {};

        ["task1", "task2"].forEach((taskKey) => {
          const taskLabel = taskKey === "task1" ? "Task 1" : "Task 2";
          const promptHtml = writing[`${taskKey}Html`] || "";
          const promptText = stripHtmlToText(promptHtml);
          const promptKey = normalizePromptKey(promptText);
          const extraBucket = extraMap[promptKey];
          const groupType = taskKey === "task1"
            ? inferTask1ChartType(promptText, writing.task1ImageSrc, writing.task1Type)
            : inferTask2EssayType(promptText, writing.task2Type);
          const topic = taskKey === "task1"
            ? inferTask1Topic(promptText)
            : inferTask2Topic(promptText);
          const promptId = `${cfg.id}-${taskKey}`;
          const sampleItems = normalizeWritingSamples(samples[taskKey], taskLabel)
            .concat(normalizeWritingSamples(extraBucket?.samples || extraBucket, `${taskLabel} student`));

          items.push({
            id: promptId,
            testId: cfg.id,
            taskKey,
            taskLabel,
            title: `${groupType} - ${topic}`,
            shortTitle: `${groupType} - ${topic}`,
            sourceTitle: `${getTestLabel(cfg.id)} · ${taskLabel}`,
            promptKey,
            groupType,
            topic,
            promptHtml,
            promptText,
            imageSrc: taskKey === "task1" ? (writing.task1ImageSrc || "") : "",
            sampleCount: sampleItems.length,
            samples: sampleItems,
            bandScore: sampleItems[0]?.bandScore || "Coming soon",
            explanation: sampleItems[0]?.explanation || "A model answer and score explanation can be added for this prompt when the test is uploaded.",
            sampleAnswer: sampleItems[0]?.sampleAnswer || "Sample answer coming soon.",
            correctedForm: "",
            hasSample: sampleItems.some((item) => item.hasSample),
          });

          if (promptKey) seenPromptKeys.add(promptKey);
        });
      });

    Object.keys(extraMap).forEach((promptKey) => {
      if (!promptKey || seenPromptKeys.has(promptKey)) return;
      const bucket = extraMap[promptKey] || {};
      const taskKey = String(bucket.taskKey || "").trim() === "task1" ? "task1" : "task2";
      const taskLabel = taskKey === "task1" ? "Task 1" : "Task 2";
      const promptText = String(bucket.promptText || "").trim();
      if (!promptText) return;

      const groupType = taskKey === "task1"
        ? inferTask1ChartType(promptText, "", "")
        : inferTask2EssayType(promptText, "");
      const topic = taskKey === "task1"
        ? inferTask1Topic(promptText)
        : inferTask2Topic(promptText);
      const sampleItems = normalizeWritingSamples(bucket.samples || bucket, `${taskLabel} student`);

      items.push({
        id: `sheet-${taskKey}-${promptKey}`,
        testId: "",
        taskKey,
        taskLabel,
        title: `${groupType} - ${topic}`,
        shortTitle: `${groupType} - ${topic}`,
        sourceTitle: `Writing sheet · ${taskLabel}`,
        promptKey,
        groupType,
        topic,
        promptHtml: `<p>${escapeHtml(promptText)}</p>`,
        promptText,
        imageSrc: "",
        sampleCount: sampleItems.length,
        samples: sampleItems,
        bandScore: sampleItems[0]?.bandScore || "Student sample",
        explanation: sampleItems[0]?.explanation || "Stored student essays are available for this prompt from the writing sheet.",
        sampleAnswer: sampleItems[0]?.sampleAnswer || "Sample answer coming soon.",
        correctedForm: "",
        hasSample: sampleItems.some((item) => item.hasSample),
      });
    });

    return mergeWritingSampleCatalogItems(items);
  }

  function buildHomeCatalog() {
    return {
      fullExams: buildFullExamCatalog(),
      sections: {
        listening: buildSectionCatalog("listening"),
        reading: buildSectionCatalog("reading"),
        writing: buildSectionCatalog("writing"),
        speaking: buildSectionCatalog("speaking"),
      },
      practice: {
        reading: buildReadingPracticeCatalog(),
      },
      writingSamples: buildWritingSampleCatalog(),
    };
  }

  function buildAdminApiUrl(params = {}) {
    const endpoint = String(ADMIN_API_PATH || "").trim();
    if (!endpoint) return null;
    const url = new URL(endpoint, window.location.origin);
    Object.entries(params || {}).forEach(([key, value]) => {
      if (value === undefined || value === null || value === "") return;
      url.searchParams.set(key, String(value));
    });
    return url;
  }

  window.IELTS = window.IELTS || {};
  window.IELTS.Registry = {
    ADMIN_API_PATH,
    SPEAKING_UPLOAD_ENDPOINT,
    REALTIME_SESSION_ENDPOINT,
    ADMIN_SESSION_TTL_MIN,
    TEST_PASSWORD_VERIFY_PATH,
    TEMP_STUDENT_AUDIO_SCRUB_FULL,
    TEMP_STUDENT_AUDIO_SCRUB_PRACTICE,
    TEMP_STUDENT_AUDIO_SCRUB,
    HISTORY_TABLE,
    TIMEOUTS,
    POLLING,
    EXAM,
    KEYS,
    LEGACY,
    TESTS,
    getActiveTestId,
    setActiveTestId,
    getTestConfig,
    getTestLabel,
    getTestDisplayNumber,
    getExamIdLabel,
    getTestCode,
    keysFor,
    getScopedKeys,
    getScopedReadingTestId,
    getActiveTestContent,
    ensureTestContent,
    ensureActiveTestContent,
    loadImportedTests,
    setLaunchContext,
    getLaunchContext,
    clearLaunchContext,
    SECTION_META,
    READING_TASK_TYPES,
    buildHomeCatalog,
    buildWritingSampleCatalog,
    normalizePromptKey,
    buildReadingPracticeContent,
    buildAdminApiUrl,
  };
})();
