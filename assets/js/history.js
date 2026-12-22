(function () {
  "use strict";

  function $(id) {
    return document.getElementById(id);
  }

  const UI = () => window.IELTS?.UI;
  const Auth = () => window.IELTS?.Auth;
  const Access = () => window.IELTS?.Access;
  const Registry = () => window.IELTS?.Registry;
  const Router = () => window.IELTS?.Router;

  const state = { rows: [], filtered: [], email: "" };
  const detailState = { sourceRowId: null, sourceScrollY: 0, matchKey: "", objectivePollToken: 0 };
  const objectiveDetailCache = new Map();
  const objectivePrefetchPending = new Set();
  const fullResultCache = new Map();
  const fullResultPrefetchPending = new Set();
  const historyPrefetchState = { promise: null, email: "", startedAt: 0 };
  const LOCAL_HISTORY_KEY_PREFIX = "IELTS:LOCAL:HISTORY:";
  const LOCAL_HISTORY_LAST_OPEN_KEY = "IELTS:LOCAL:HISTORY:lastOpen";
  const HISTORY_REMOTE_CACHE_KEY_PREFIX = "IELTS:REMOTE:HISTORY:";

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtDate(value) {
    if (!value) return "—";
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleString();
  }

  function examLabel(row) {
    const examId = String(row.exam_id || row.examId || row.active_test_id || "");
    if (examId.toLowerCase() === "placement-diagnostic") return "Placement Diagnostic";
    if (/^ielts-practice-/i.test(examId)) {
      return String(row?.final_payload?.practiceLabel || examId).replace(/^ielts-/, "").trim() || "Practice";
    }
    const viaRegistry = Registry()?.getExamIdLabel?.(examId);
    if (viaRegistry) return viaRegistry;
    const m = examId.match(/(\d+)/);
    return m ? `IELTS Test ${Number(m[1])}` : (examId || "IELTS Test");
  }

  function totalWords(row) {
    return Number(row.task1_words || 0) + Number(row.task2_words || 0);
  }

  function isDiagnosticHistoryRow(row) {
    return String(row?.exam_id || row?.examId || "").toLowerCase() === "placement-diagnostic" || row?.final_payload?.attemptKind === "diagnostic";
  }

  function parseDiagnosticBandMidpoint(value) {
    const text = String(value || "").trim();
    if (!text) return null;
    const parts = text.split("-").map((part) => nullableNumber(part));
    if (parts.length >= 2 && parts[0] !== null && parts[1] !== null) return (parts[0] + parts[1]) / 2;
    return nullableNumber(text);
  }

  function nullableNumber(value) {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    if (!text) return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }

  function hasAnyObjectiveAnswers(payloadSection) {
    if (!payloadSection) return false;
    if (Array.isArray(payloadSection)) return payloadSection.length > 0;
    if (typeof payloadSection === "object") {
      return Object.values(payloadSection).some((value) => {
        if (Array.isArray(value)) return value.length > 0;
        if (value && typeof value === "object") return Object.keys(value).length > 0;
        return String(value ?? "").trim() !== "";
      });
    }
    return String(payloadSection).trim() !== "";
  }

  function taskHasContent(words, text) {
    const wordCount = nullableNumber(words);
    return (wordCount !== null && wordCount > 0) || String(text || "").trim() !== "";
  }

  function writingWordText(words, text) {
    return taskHasContent(words, text) ? String(nullableNumber(words) || 0) : "null";
  }

  function effectiveWritingBand(row) {
    const finalBand = nullableNumber(row?.final_writing_band);
    const task1Band = nullableNumber(row?.task1_band);
    const task2Band = nullableNumber(row?.task2_band);
    const hasTask1 = taskHasContent(row?.task1_words, row?.writing_task1);
    const hasTask2 = taskHasContent(row?.task2_words, row?.writing_task2);
    if (!hasTask1 && !hasTask2) return null;
    if (hasTask1 && hasTask2) {
      if (finalBand !== null) return finalBand;
      if (task1Band !== null && task2Band !== null) {
        return Math.round(((task1Band + task2Band) / 2) * 2) / 2;
      }
      return task1Band ?? task2Band ?? null;
    }
    if (hasTask1) return task1Band;
    if (hasTask2) return task2Band;
    return null;
  }

  function hasWritingContent(row) {
    return taskHasContent(row?.task1_words, row?.writing_task1) || taskHasContent(row?.task2_words, row?.writing_task2);
  }

  function speakingBand(row) {
    return nullableNumber(row?.speaking_band);
  }

  function speakingDisplayText(row, fallback = "Pending") {
    const band = speakingBand(row);
    return band === null ? fallback : `Band ${band.toFixed(1)}`;
  }

  function overallBand(row) {
    const stored = nullableNumber(row?.overall_band);
    if (stored !== null) return stored;
    const nums = [
      nullableNumber(row?.listening_band),
      nullableNumber(row?.reading_band),
      effectiveWritingBand(row),
      speakingBand(row),
    ].filter((value) => value !== null);
    if (!nums.length) return null;
    return Math.round((nums.reduce((sum, value) => sum + value, 0) / nums.length) * 2) / 2;
  }

  function objectiveSectionStatus(row, section) {
    const totalKey = `${section}_total`;
    const bandKey = `${section}_band`;
    const totalQuestionsKey = `${section}_total_questions`;
    const payload = row?.final_payload || {};
    const total = nullableNumber(row?.[totalKey]);
    const band = nullableNumber(row?.[bandKey]);
    const totalQuestions = nullableNumber(row?.[totalQuestionsKey]) || 40;
    if (total !== null || band !== null) {
      const compact = total !== null
        ? `${total} / ${totalQuestions}${band !== null ? ` · ${band.toFixed(1)}` : ""}`
        : `Band ${band === null ? "null" : band.toFixed(1)}`;
      return {
        state: "scored",
        total,
        band,
        listText: compact,
        detailText: `${total === null ? "null" : total} / ${totalQuestions} (Band ${band === null ? "null" : band.toFixed(1)})`,
      };
    }
    if (hasAnyObjectiveAnswers(payload?.[section])) {
      return {
        state: "saved",
        total: null,
        band: null,
        listText: "Saved",
        detailText: "Saved",
      };
    }
    return {
      state: "null",
      total: null,
      band: null,
      listText: "null",
      detailText: "null",
    };
  }

  function writingStatus(row) {
    const band = effectiveWritingBand(row);
    if (band !== null) {
      return {
        state: "scored",
        band,
        text: `Band ${band.toFixed(1)}`,
      };
    }
    if (hasWritingContent(row)) {
      return {
        state: "pending",
        band: null,
        text: "Pending",
      };
    }
    return {
      state: "null",
      band: null,
      text: "null",
    };
  }

  function clearElement(el) {
    if (!el) return;
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function appendLabeledLine(container, label, value, { bold = true } = {}) {
    if (!container) return;
    const line = document.createElement("div");
    line.append(`${label}: `);
    const valueEl = document.createElement(bold ? "b" : "span");
    valueEl.textContent = String(value ?? "");
    line.appendChild(valueEl);
    container.appendChild(line);
  }

  function appendTextBlock(container, text, fallback = "—") {
    if (!container) return;
    const block = document.createElement("div");
    block.className = "admin-detail-text";
    block.textContent = String(text ?? "").trim() || fallback;
    container.appendChild(block);
  }

  function renderObjectiveReviewInto(container, items, emptyMessage) {
    if (!container) return;
    clearElement(container);
    const rows = Array.isArray(items) ? items : [];
    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "objective-review-empty";
      empty.textContent = emptyMessage || "No answer review available yet.";
      container.appendChild(empty);
      return;
    }

    const table = document.createElement("table");
    table.className = "objective-review-table";
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    ["Q#", "Student", "Correct", "Mark"].forEach((label) => {
      const th = document.createElement("th");
      th.textContent = label;
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement("tbody");
    rows.forEach((item) => {
      const tr = document.createElement("tr");
      tr.className = "ui-data-row";
      [String(item.q ?? "—"), String(item.student || "—"), String(item.correct || "—")].forEach((value) => {
        const td = document.createElement("td");
        td.textContent = value;
        tr.appendChild(td);
      });
      const markTd = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = `objective-review-mark ${item.mark ? "ok" : "bad"}`;
      badge.textContent = item.mark ? "Correct" : "Wrong";
      markTd.appendChild(badge);
      tr.appendChild(markTd);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    container.appendChild(table);
  }

  async function fetchObjectiveDetailForRow(row) {
    if (isDiagnosticHistoryRow(row)) return null;
    const payload = row?.final_payload || {};
    if (payload?.attemptKind === "practice" && ["listening", "reading"].includes(String(payload?.practiceSection || ""))) {
      const url = Registry()?.buildAdminApiUrl?.({
        action: "practiceResultDetail",
        id: payload?.practiceId || row?.practice_id || row?.id || "",
        t: Date.now(),
      });
      if (!url) return null;
      const token = await window.IELTS?.Auth?.getAccessToken?.();
      const res = await fetch(url.toString(), {
        method: "GET",
        cache: "no-store",
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.ok !== true || !data.result) return null;
      return data.result;
    }

    const cacheKey = buildMatchKey(row);
    if (objectiveDetailCache.has(cacheKey)) return objectiveDetailCache.get(cacheKey);

    const url = Registry()?.buildAdminApiUrl?.({
      action: "studentObjectiveDetail",
      submittedAt: row.submitted_at || "",
      studentFullName: row.student_full_name || "",
      examId: row.exam_id || row.active_test_id || "",
      reason: row.reason || "",
      t: Date.now(),
    });
    if (!url) return null;

    const token = await window.IELTS?.Auth?.getAccessToken?.();
    const res = await fetch(url.toString(), {
      method: "GET",
      cache: "no-store",
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true || !data.result) return null;
    objectiveDetailCache.set(cacheKey, data.result);
    return data.result;
  }

  function prefetchObjectiveDetails(rows, limit) {
    (rows || [])
      .slice(0, Math.max(0, Number(limit) || 0))
      .forEach((row) => {
        const cacheKey = buildMatchKey(row);
        if (!cacheKey || objectiveDetailCache.has(cacheKey) || objectivePrefetchPending.has(cacheKey)) return;
        objectivePrefetchPending.add(cacheKey);
        fetchObjectiveDetailForRow(row)
          .catch(() => null)
          .finally(() => objectivePrefetchPending.delete(cacheKey));
      });
  }

  function renderObjectiveReview(prefix, result) {
    const listeningEl = $(`${prefix}ListeningReview`);
    const readingEl = $(`${prefix}ReadingReview`);
    renderObjectiveReviewInto(listeningEl, result?.listening, "Listening answer review is not available for this attempt yet.");
    renderObjectiveReviewInto(readingEl, result?.reading, "Reading answer review is not available for this attempt yet.");
  }

  async function withTimeout(promise, timeoutMs, label) {
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label || "Operation"} timed out`)), Math.max(1000, Number(timeoutMs) || 20000));
    });
    try {
      return await Promise.race([promise, timeoutPromise]);
    } finally {
      clearTimeout(timer);
    }
  }

  function getHistoryEmail() {
    const user = getHistoryUser();
    return String(user?.email || "").trim().toLowerCase();
  }

  function getHistoryUser() {
    return Auth()?.getSavedUser?.() || Auth()?.getSharedSession?.()?.user || null;
  }

  function getCurrentOrganizationId() {
    return String(Access()?.getOrganizationId?.() || "").trim().toLowerCase();
  }

  function getLocalHistoryStorageKey(email) {
    return `${LOCAL_HISTORY_KEY_PREFIX}${String(email || "").trim().toLowerCase()}`;
  }

  function loadLocalRows(email) {
    const key = getLocalHistoryStorageKey(email);
    try {
      const rows = window.IELTS?.Storage?.getJSON?.(key, []) || [];
      return Array.isArray(rows) ? rows : [];
    } catch (e) {
      return [];
    }
  }

  function saveLocalRows(email, rows) {
    const key = getLocalHistoryStorageKey(email);
    try {
      window.IELTS?.Storage?.setJSON?.(key, Array.isArray(rows) ? rows.slice(0, 50) : []);
    } catch (e) {}
  }

  function getRemoteHistoryCacheKey(email) {
    return `${HISTORY_REMOTE_CACHE_KEY_PREFIX}${String(email || "").trim().toLowerCase()}`;
  }

  function loadRemoteHistoryCache(email) {
    try {
      return window.IELTS?.Storage?.getJSON?.(getRemoteHistoryCacheKey(email), []) || [];
    } catch (e) {
      return [];
    }
  }

  function saveRemoteHistoryCache(email, rows) {
    try {
      window.IELTS?.Storage?.setJSON?.(getRemoteHistoryCacheKey(email), Array.isArray(rows) ? rows.slice(0, 50) : []);
    } catch (e) {}
  }

  async function loadRows() {
    const supabase = Auth()?.supabase;
    const user = getHistoryUser();
    const table = Registry()?.HISTORY_TABLE || "exam_attempts";
    const email = String(user?.email || "").trim().toLowerCase();
    const localRows = email ? loadLocalRows(email) : [];
    const isSharedPassword = String(user?.provider || user?.app_metadata?.provider || "").trim().toLowerCase() === "shared-password";
    if (!email) return [];
    if (!supabase || isSharedPassword) return localRows;

    const query = supabase
      .from(table)
      .select("id,user_id,user_email,organization_id,student_full_name,exam_id,active_test_id,submitted_at,reason,task1_words,task2_words,writing_task1,writing_task2,final_payload,listening_total,listening_band,reading_total,reading_band,final_writing_band,task1_band,task2_band,task1_breakdown,task2_breakdown,task1_feedback,task2_feedback,overall_feedback")
      .ilike("user_email", email)
      .eq("organization_id", getCurrentOrganizationId() || "")
      .order("submitted_at", { ascending: false })
      .limit(50);

    const { data, error } = await withTimeout(query, Number(Registry()?.TIMEOUTS?.historyLoadMs || 20000), "History load");
    if (error) throw error;
    const merged = mergeRowsByMatchKey(Array.isArray(data) ? data : [], localRows);
    saveRemoteHistoryCache(email, merged);
    return merged;
  }


  async function fetchStudentResultForRow(row) {
    const url = Registry()?.buildAdminApiUrl?.({
      action: "studentResult",
      submittedAt: row.submitted_at || "",
      studentFullName: row.student_full_name || "",
      examId: row.exam_id || row.active_test_id || "",
      reason: row.reason || "",
      t: Date.now(),
    });
    if (!url) return null;

    const timeoutMs = Number(Registry()?.TIMEOUTS?.historySyncMs || 45000);
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = setTimeout(() => {
      try { controller?.abort("history-timeout"); } catch (e) {}
    }, timeoutMs);

    try {
      const token = await window.IELTS?.Auth?.getAccessToken?.();
      const res = await fetch(url.toString(), {
        method: "GET",
        cache: "no-store",
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        signal: controller ? controller.signal : undefined
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.ok !== true) return null;
      if (data?.result) {
        fullResultCache.set(buildMatchKey(row), data.result);
      }
      return data;
    } catch (err) {
      if (String(err?.name || "") === "AbortError") return null;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchStudentBundleForRow(row) {
    if (isDiagnosticHistoryRow(row)) return null;
    const url = Registry()?.buildAdminApiUrl?.({
      action: "studentResultBundle",
      submittedAt: row.submitted_at || "",
      studentFullName: row.student_full_name || "",
      examId: row.exam_id || row.active_test_id || "",
      reason: row.reason || "",
      t: Date.now(),
    });
    if (!url) return null;

    const timeoutMs = Number(Registry()?.TIMEOUTS?.historySyncMs || 45000);
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = setTimeout(() => {
      try { controller?.abort("history-timeout"); } catch (e) {}
    }, timeoutMs);

    try {
      const token = await window.IELTS?.Auth?.getAccessToken?.();
      const res = await fetch(url.toString(), {
        method: "GET",
        cache: "no-store",
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        signal: controller ? controller.signal : undefined,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.ok !== true) return null;
      const cacheKey = buildMatchKey(row);
      if (data?.result) fullResultCache.set(cacheKey, data.result);
      if (data?.objective) objectiveDetailCache.set(cacheKey, data.objective);
      return data;
    } catch (err) {
      if (String(err?.name || "") === "AbortError") return null;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function buildMatchKey(row) {
    // The same moment is written "...Z" by the browser and "...+00:00" by the database.
    const submittedAt = String(row?.submittedAt || row?.submitted_at || "").trim();
    const time = Date.parse(submittedAt);
    return [
      Number.isNaN(time) ? submittedAt.toLowerCase() : new Date(time).toISOString(),
      String(row?.studentFullName || row?.student_full_name || "").replace(/\s+/g, " ").trim().toLowerCase(),
      String(row?.examId || row?.exam_id || row?.active_test_id || "").trim().toLowerCase(),
      String(row?.reason || "").replace(/\s+/g, " ").trim().toLowerCase(),
    ].join("::");
  }

  function isDetailOpenForRow(row) {
    const detail = $("historyDetail");
    return !!detail && !detail.classList.contains("hidden") && buildMatchKey(row) === detailState.matchKey;
  }

  // The server's practice row has the score; what it leaves empty (such as writing text) stays as the browser saved it.
  function withoutEmptyValues(row) {
    return Object.fromEntries(Object.entries(row || {}).filter(([key, value]) =>
      value !== null && value !== undefined && value !== "" && !(value === 0 && /_words$/.test(key))));
  }

  function mergeRowsByMatchKey(primaryRows, secondaryRows) {
    const byKey = new Map();
    (Array.isArray(secondaryRows) ? secondaryRows : []).forEach((row) => {
      const key = buildMatchKey(row);
      if (!key) return;
      byKey.set(key, row);
    });
    (Array.isArray(primaryRows) ? primaryRows : []).forEach((row) => {
      const key = buildMatchKey(row);
      if (!key) return;
      const existing = byKey.get(key) || {};
      byKey.set(key, { ...existing, ...row });
    });
    return Array.from(byKey.values()).sort((a, b) => {
      const aTime = new Date(a?.submitted_at || a?.submittedAt || 0).getTime() || 0;
      const bTime = new Date(b?.submitted_at || b?.submittedAt || 0).getTime() || 0;
      return bTime - aTime;
    });
  }

  function buildLocalAttemptRow(finalPayload) {
    const user = getHistoryUser() || {};
    const listening = finalPayload?.listening || {};
    const reading = finalPayload?.reading || {};
    const writing = finalPayload?.writing || {};
    return {
      id: `local:${buildMatchKey(finalPayload)}`,
      user_id: String(Auth()?.getIdentityKey?.() || user?.id || user?.identityKey || user?.email || "").trim().toLowerCase(),
      user_email: String(user?.email || "").trim().toLowerCase(),
      organization_id: finalPayload?.organizationId || getCurrentOrganizationId() || "",
      student_full_name: finalPayload?.studentFullName || user?.name || "",
      student_profile_id: finalPayload?.studentProfileId || "",
      student_id_code: finalPayload?.studentIdCode || "",
      classroom_id: finalPayload?.classroomId || "",
      official_email: finalPayload?.officialEmail || "",
      exam_id: finalPayload?.examId || "",
      active_test_id: listening?.activeTestId || reading?.activeTestId || finalPayload?.examId || "",
      submitted_at: finalPayload?.submittedAt || new Date().toISOString(),
      reason: finalPayload?.reason || writing?.reason || reading?.reason || listening?.reason || "",
      writing_task1: String(writing?.answers?.task1 || ""),
      writing_task2: String(writing?.answers?.task2 || ""),
      task1_words: Number(writing?.wordCount?.task1 || 0),
      task2_words: Number(writing?.wordCount?.task2 || 0),
      final_payload: {
        attemptKind: finalPayload?.attemptKind || null,
        organizationId: finalPayload?.organizationId || getCurrentOrganizationId() || null,
        practiceSection: finalPayload?.practiceSection || null,
        practiceLabel: finalPayload?.practiceLabel || null,
        practiceId: finalPayload?.practiceId || null,
        examId: finalPayload?.examId || "",
        submittedAt: finalPayload?.submittedAt || "",
        studentFullName: finalPayload?.studentFullName || "",
        studentProfileId: finalPayload?.studentProfileId || "",
        studentIdCode: finalPayload?.studentIdCode || "",
        classroomId: finalPayload?.classroomId || "",
        classroomName: finalPayload?.classroomName || "",
        officialEmail: finalPayload?.officialEmail || "",
        reason: finalPayload?.reason || "",
        listening: listening ? {
          saved: true,
          testId: listening.testId || null,
          answerCount: Object.keys(listening.answers || {}).length
        } : null,
        reading: reading ? {
          saved: true,
          testId: reading.testId || null,
          answerCount: Object.keys(reading.answers || {}).length
        } : null,
        writing: writing ? {
          saved: true,
          testId: writing.testId || null,
          task1Words: Number(writing?.wordCount?.task1 || 0),
          task2Words: Number(writing?.wordCount?.task2 || 0)
        } : null
      },
      listening_total: null,
      listening_band: null,
      reading_total: null,
      reading_band: null,
      final_writing_band: null,
      task1_band: null,
      task2_band: null,
      task1_breakdown: null,
      task2_breakdown: null,
      task1_feedback: null,
      task2_feedback: null,
      overall_feedback: null,
      speaking_band: null,
      overall_band: null,
    };
  }

  function rememberLocalAttempt(finalPayload, options = {}) {
    const email = getHistoryEmail();
    if (!email || !finalPayload?.submittedAt) return null;
    const row = buildLocalAttemptRow(finalPayload);
    const rows = mergeRowsByMatchKey([row], loadLocalRows(email));
    saveLocalRows(email, rows);
    const key = buildMatchKey(row);
    if (options.openAfterSubmit && key) {
      try { window.IELTS?.Storage?.set(LOCAL_HISTORY_LAST_OPEN_KEY, key); } catch (e) {}
    }
    return row;
  }

  function getLastOpenHistoryKey() {
    try {
      return String(window.IELTS?.Storage?.get(LOCAL_HISTORY_LAST_OPEN_KEY, "") || "");
    } catch (e) {
      return "";
    }
  }

  function clearLastOpenHistoryKey() {
    try { window.IELTS?.Storage?.remove?.(LOCAL_HISTORY_LAST_OPEN_KEY); } catch (e) {}
  }

  function mergeBackendResult(row, result) {
    if (!result) return row;
    return {
      ...row,
      organization_id: row.organization_id || result.organizationId || getCurrentOrganizationId() || "",
      submitted_at: row.submitted_at || result.submittedAt || "",
      student_full_name: row.student_full_name || result.studentFullName || "",
      exam_id: row.exam_id || result.examId || row.active_test_id || "",
      reason: row.reason || result.reason || "",
      listening_total: result.listeningTotal ?? row.listening_total ?? null,
      listening_band: result.listeningBand ?? row.listening_band ?? null,
      reading_total: result.readingTotal ?? row.reading_total ?? null,
      reading_band: result.readingBand ?? row.reading_band ?? null,
      final_writing_band: result.finalWritingBand ?? row.final_writing_band ?? null,
      task1_band: result.task1Band ?? row.task1_band ?? null,
      task2_band: result.task2Band ?? row.task2_band ?? null,
      task1_breakdown: result.task1Breakdown ?? row.task1_breakdown ?? null,
      task2_breakdown: result.task2Breakdown ?? row.task2_breakdown ?? null,
      task1_feedback: result.task1Feedback ?? row.task1_feedback ?? null,
      task2_feedback: result.task2Feedback ?? row.task2_feedback ?? null,
      overall_feedback: result.overallFeedback ?? row.overall_feedback ?? null,
      speaking_band: result.speakingBand ?? row.speaking_band ?? null,
      overall_band: result.overallBand ?? row.overall_band ?? null,
      writing_task1: result.writingTask1 ?? row.writing_task1 ?? "",
      writing_task2: result.writingTask2 ?? row.writing_task2 ?? "",
      task1_words: result.task1Words ?? row.task1_words ?? 0,
      task2_words: result.task2Words ?? row.task2_words ?? 0,
    };
  }

  function normalizeHistoryRow(row) {
    if (!row || typeof row !== "object") return row;
    if ("submitted_at" in row || "student_full_name" in row || "user_email" in row) {
      return row;
    }
    return {
      id: row.id || "",
      user_id: row.userId || "",
      user_email: row.studentEmail || row.userEmail || "",
      organization_id: row.organizationId || row.organization_id || "",
      student_full_name: row.studentFullName || "",
      exam_id: row.examId || row.active_test_id || "",
      active_test_id: row.activeTestId || row.examId || "",
      submitted_at: row.submittedAt || "",
      reason: row.reason || "",
      writing_task1: row.writingTask1 || "",
      writing_task2: row.writingTask2 || "",
      task1_words: row.task1Words ?? 0,
      task2_words: row.task2Words ?? 0,
      final_payload: row.finalPayload || {
        attemptKind: /^ielts-practice-/i.test(String(row.examId || "")) ? "practice" : "full",
        organizationId: row.organizationId || row.organization_id || null,
        examId: row.examId || "",
        submittedAt: row.submittedAt || "",
        studentFullName: row.studentFullName || "",
        reason: row.reason || "",
      },
      listening_total: row.listeningTotal ?? null,
      listening_band: row.listeningBand ?? null,
      reading_total: row.readingTotal ?? null,
      reading_band: row.readingBand ?? null,
      final_writing_band: row.finalWritingBand ?? null,
      speaking_band: row.speakingBand ?? null,
      overall_band: row.overallBand ?? null,
      task1_band: row.task1Band ?? null,
      task2_band: row.task2Band ?? null,
      task1_breakdown: row.task1Breakdown ?? null,
      task2_breakdown: row.task2Breakdown ?? null,
      task1_feedback: row.task1Feedback ?? null,
      task2_feedback: row.task2Feedback ?? null,
      overall_feedback: row.overallFeedback ?? null,
      listening_total_questions: row.listeningTotalQuestions ?? null,
      reading_total_questions: row.readingTotalQuestions ?? null,
      diagnostic_percentage: row.diagnosticPercentage ?? row.overallPercentage ?? null,
      diagnostic_band_range: row.diagnosticBandRange ?? row.estimatedIeltsBandRange ?? "",
      diagnostic_cefr_level: row.diagnosticCefrLevel ?? row.estimatedCefrLevel ?? "",
      diagnostic_strength: row.diagnosticStrength ?? row.strengths ?? "",
      diagnostic_weakness: row.diagnosticWeakness ?? row.weaknesses ?? "",
      diagnostic_deadline: row.diagnosticDeadline ?? row.deadlineSelected ?? "",
    };
  }

  function mergeResultIntoLocalRows(matchRow, result) {
    const email = getHistoryEmail();
    if (!email || !matchRow || !result) return null;
    const targetKey = buildMatchKey(matchRow);
    if (!targetKey) return null;
    fullResultCache.set(targetKey, result);
    const mergedRows = mergeRowsByMatchKey(
      loadLocalRows(email).map((row) => (
        buildMatchKey(row) === targetKey ? mergeBackendResult(row, result) : row
      )),
      []
    );
    saveLocalRows(email, mergedRows);
    if (state.email === email && Array.isArray(state.rows)) {
      state.rows = mergeRowsByMatchKey(
        state.rows.map((row) => (buildMatchKey(row) === targetKey ? mergeBackendResult(row, result) : row)),
        []
      );
      state.filtered = state.rows.slice();
    }
    return mergedRows.find((row) => buildMatchKey(row) === targetKey) || null;
  }

  function mergeRowIntoState(row) {
    if (!row) return null;
    const targetKey = buildMatchKey(row);
    if (!targetKey) return row;
    if (Array.isArray(state.rows) && state.rows.length) {
      state.rows = mergeRowsByMatchKey([row], state.rows);
      state.filtered = state.rows.slice();
    }
    const email = state.email || getHistoryEmail();
    if (email) {
      saveRemoteHistoryCache(email, state.rows);
      const localRows = mergeRowsByMatchKey([row], loadLocalRows(email));
      saveLocalRows(email, localRows);
    }
    return state.rows.find((item) => buildMatchKey(item) === targetKey) || row;
  }

  async function fetchStudentResultsForRows(rows) {
    const endpoint = Registry()?.buildAdminApiUrl?.({ action: "studentResults" });
    const eligibleRows = (rows || []).filter((row) => {
      const payload = row?.final_payload || {};
      return !(payload?.attemptKind === "practice" && ["listening", "reading"].includes(String(payload?.practiceSection || "")));
    });
    if (!endpoint || !eligibleRows.length) return [];
    const token = await window.IELTS?.Auth?.getAccessToken?.();
    const res = await fetch(endpoint.toString(), {
      method: "POST",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        rows: eligibleRows.map((row) => ({
          submittedAt: row.submitted_at || "",
          studentFullName: row.student_full_name || "",
          examId: row.exam_id || row.active_test_id || "",
          reason: row.reason || "",
        })),
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true || !Array.isArray(data.results)) return [];
    return data.results;
  }

  async function fetchStudentSummaryRows(options = {}) {
    const endpoint = Registry()?.buildAdminApiUrl?.({
      action: "studentResultsSummary",
      ...(options.forceRefresh ? { refresh: "1", t: Date.now() } : {}),
    });
    if (!endpoint) return [];
    const token = await window.IELTS?.Auth?.getAccessToken?.();
    const res = await fetch(endpoint.toString(), {
      method: "GET",
      cache: "no-store",
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true || !Array.isArray(data.results)) return [];
    return data.results.map(normalizeHistoryRow);
  }

  async function fetchMergedHistoryRows(email, options = {}) {
    let rows = mergeRowsByMatchKey(await fetchStudentSummaryRows(options).catch(() => []), loadLocalRows(email));
    const practiceEndpoint = Registry()?.buildAdminApiUrl?.({ action: "studentPracticeResults" });
    if (practiceEndpoint) {
      const token = await window.IELTS?.Auth?.getAccessToken?.();
      const practiceRes = await fetch(practiceEndpoint.toString(), {
        method: "GET",
        cache: "no-store",
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      }).catch(() => null);
      const practiceData = await practiceRes?.json?.().catch(() => null);
      if (practiceRes?.ok && practiceData?.ok === true && Array.isArray(practiceData.results)) {
        rows = mergeRowsByMatchKey(practiceData.results.map(normalizeHistoryRow).map(withoutEmptyValues), rows);
      }
    }
    const diagnosticEndpoint = Registry()?.buildAdminApiUrl?.({
      action: "studentDiagnosticResults",
      ...(options.forceRefresh ? { refresh: "1", t: Date.now() } : {}),
    });
    if (diagnosticEndpoint) {
      const token = await window.IELTS?.Auth?.getAccessToken?.();
      const diagRes = await fetch(diagnosticEndpoint.toString(), {
        method: "GET",
        cache: "no-store",
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      }).catch(() => null);
      const diagData = await diagRes?.json?.().catch(() => null);
      if (diagRes?.ok && diagData?.ok === true && Array.isArray(diagData.results)) {
        const mapped = diagData.results.map((row) => normalizeHistoryRow({
          id: row.id || "",
          organizationId: row.organizationId || "",
          studentFullName: row.studentFullName || "",
          studentEmail: row.studentEmail || "",
          examId: "placement-diagnostic",
          activeTestId: "placement-diagnostic",
          submittedAt: row.submittedAt || "",
          reason: row.reason || "Placement diagnostic",
          overallBand: parseDiagnosticBandMidpoint(row.estimatedIeltsBandRange),
          finalPayload: {
            attemptKind: "diagnostic",
            examId: "placement-diagnostic",
            submittedAt: row.submittedAt || "",
            studentFullName: row.studentFullName || "",
            reason: row.reason || "Placement diagnostic",
          },
          diagnosticPercentage: row.overallPercentage ?? null,
          diagnosticBandRange: row.estimatedIeltsBandRange || "",
          diagnosticCefrLevel: row.estimatedCefrLevel || "",
          diagnosticStrength: row.strengths || "",
          diagnosticWeakness: row.weaknesses || "",
          diagnosticDeadline: row.deadlineSelected || "",
        }));
        rows = mergeRowsByMatchKey(rows, mapped);
      }
    }
    if (email) saveRemoteHistoryCache(email, rows);
    return rows;
  }

  function prefetchStudentFullResults(rows, limit) {
    (rows || [])
      .slice(0, Math.max(0, Number(limit) || 0))
      .forEach((row) => {
        const cacheKey = buildMatchKey(row);
        if (!cacheKey || fullResultCache.has(cacheKey) || fullResultPrefetchPending.has(cacheKey)) return;
        fullResultPrefetchPending.add(cacheKey);
        fetchStudentBundleForRow(row)
          .then((data) => {
            if (!data?.result) return;
            const merged = mergeBackendResult(row, data.result);
            mergeRowIntoState(merged);
            if (document.body?.dataset?.activeView === "history") {
              fillHistoryExamFilter(state.rows);
              fillHistoryMonthYearFilters(state.rows);
              applyHistoryFilters();
              if (isDetailOpenForRow(merged)) {
                renderDetail(merged, {
                  sourceRowId: detailState.sourceRowId || null,
                  skipBundleFetch: true,
                  objectiveResult: data.objective || null,
                }).catch(() => {});
              }
            }
          })
          .catch(() => null)
          .finally(() => fullResultPrefetchPending.delete(cacheKey));
      });
  }

  function prefetchHistoryRows(options = {}) {
    const email = getHistoryEmail();
    if (!email) return Promise.resolve([]);
    const now = Date.now();
    if (historyPrefetchState.promise && historyPrefetchState.email === email && !options.forceRefresh) return historyPrefetchState.promise;
    if (!options.forceRefresh && state.rows.length && state.email === email && historyPrefetchState.email === email && now - historyPrefetchState.startedAt < 30000) {
      return Promise.resolve(state.rows.slice());
    }
    historyPrefetchState.email = email;
    historyPrefetchState.startedAt = now;
    historyPrefetchState.promise = fetchMergedHistoryRows(email, options)
      .then((rows) => {
        state.rows = rows;
        state.email = email;
        return rows;
      })
      .finally(() => {
        historyPrefetchState.promise = null;
      });
    return historyPrefetchState.promise;
  }

  async function syncRowToSupabase(row, result) {
    const supabase = Auth()?.supabase;
    const user = getHistoryUser();
    const table = Registry()?.HISTORY_TABLE || "exam_attempts";
    const email = String(user?.email || "").trim().toLowerCase();
    const isSharedPassword = String(user?.provider || user?.app_metadata?.provider || "").trim().toLowerCase() === "shared-password";
    if (isSharedPassword) return false;
    if (!supabase || !email || !row?.id || !result) return false;

    const patch = {
      listening_total: result.listeningTotal ?? null,
      listening_band: result.listeningBand ?? null,
      reading_total: result.readingTotal ?? null,
      reading_band: result.readingBand ?? null,
      final_writing_band: result.finalWritingBand ?? null,
      task1_band: result.task1Band ?? null,
      task2_band: result.task2Band ?? null,
      task1_breakdown: result.task1Breakdown ?? null,
      task2_breakdown: result.task2Breakdown ?? null,
      task1_feedback: result.task1Feedback ?? null,
      task2_feedback: result.task2Feedback ?? null,
      overall_feedback: result.overallFeedback ?? null,
      speaking_band: result.speakingBand ?? null,
      overall_band: result.overallBand ?? null,
    };

    const { error } = await supabase
      .from(table)
      .update(patch)
      .eq("id", row.id)
      .eq("organization_id", row.organization_id || getCurrentOrganizationId() || "")
      .ilike("user_email", email);
    if (!error) return true;
    return false;
  }

  function isPending(row) {
    return writingStatus(row).state === "pending";
  }

  async function refreshPendingRows(rows) {
    const limit = Number(Registry()?.POLLING?.historyRefreshPendingLimit || 8);
    const pending = (rows || []).filter((row) => (
      isPending(row) ||
      objectiveSectionStatus(row, "listening").state === "saved" ||
      objectiveSectionStatus(row, "reading").state === "saved"
    )).slice(0, limit);
    if (!pending.length) return false;

    let updatedAny = false;
    for (const row of pending) {
      try {
        const data = await fetchStudentResultForRow(row);
        if (data?.result) {
          mergeResultIntoLocalRows(row, data.result);
          const ok = await syncRowToSupabase(row, data.result);
          if (ok || data?.graded) updatedAny = true;
        }
      } catch (err) {
        if (String(err?.name || "") !== "AbortError") {
          console.error("History sync failed:", err);
        }
      }
    }
    return updatedAny;
  }


  function renderSummary(rows) {
    const setText = (id, value) => {
      const el = $(id);
      if (el) el.textContent = String(value);
    };

    const avg = (items, key, { emptyText = "null" } = {}) => {
      const nums = items
        .map((r) => key === "final_writing_band" ? effectiveWritingBand(r) : key === "overall_band" ? overallBand(r) : nullableNumber(r?.[key]))
        .filter((n) => n !== null);
      if (!nums.length) return emptyText;
      return (nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(1);
    };

    setText("historyStatCount", rows.length);
    setText("historyStatListening", avg(rows, "listening_band"));
    setText("historyStatReading", avg(rows, "reading_band"));
    setText("historyStatWriting", avg(rows, "final_writing_band"));
    setText("historyStatSpeaking", avg(rows, "speaking_band", { emptyText: rows.length ? "Pending" : "null" }));
    setText("historyStatOverall", avg(rows, "overall_band"));
    setText("historyStatLatest", rows[0] ? fmtDate(rows[0].submitted_at) : "—");
    setText("historyStatWords", rows[0] ? totalWords(rows[0]) : 0);
  }

  function setSelectOptions(selectId, values, formatter) {
    const el = $(selectId);
    if (!el) return;
    const current = String(el.value || "");
    while (el.options.length > 1) el.remove(1);
    values.forEach((value) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = formatter ? formatter(value) : value;
      el.appendChild(option);
    });
    if ([...el.options].some((option) => option.value === current)) {
      el.value = current;
    }
  }

  function fillHistoryExamFilter(rows) {
    const values = Array.from(new Set(
      rows
        .map((row) => String(row?.exam_id || row?.active_test_id || "").trim())
        .filter(Boolean)
    )).sort((a, b) => examLabel({ exam_id: a }).localeCompare(examLabel({ exam_id: b })));
    setSelectOptions("historyExamFilter", values, (value) => examLabel({ exam_id: value }));
  }

  function fillHistoryMonthYearFilters(rows) {
    const months = new Set();
    const years = new Set();
    rows.forEach((row) => {
      const d = new Date(row?.submitted_at || 0);
      if (Number.isNaN(d.getTime())) return;
      months.add(String(d.getMonth() + 1).padStart(2, "0"));
      years.add(String(d.getFullYear()));
    });
    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    setSelectOptions("historyMonthFilter", Array.from(months).sort(), (value) => monthNames[Math.max(0, Number(value) - 1)] || value);
    setSelectOptions("historyYearFilter", Array.from(years).sort((a, b) => Number(b) - Number(a)));
  }

  function applyHistoryFilters() {
    const q = String($("historySearch")?.value || "").trim().toLowerCase();
    const examFilter = String($("historyExamFilter")?.value || "").trim();
    const monthFilter = String($("historyMonthFilter")?.value || "").trim();
    const yearFilter = String($("historyYearFilter")?.value || "").trim();
    const sortValue = String($("historySort")?.value || "submitted_at_desc");
    let rows = state.rows.slice();

    if (q) {
      rows = rows.filter((row) => {
        const hay = [row.exam_id, row.active_test_id, row.reason, examLabel(row)]
          .map((value) => String(value || "").toLowerCase())
          .join(" ");
        return hay.includes(q);
      });
    }
    if (examFilter) {
      rows = rows.filter((row) => String(row?.exam_id || row?.active_test_id || "") === examFilter);
    }
    if (monthFilter || yearFilter) {
      rows = rows.filter((row) => {
        const d = new Date(row?.submitted_at || 0);
        if (Number.isNaN(d.getTime())) return false;
        const rowMonth = String(d.getMonth() + 1).padStart(2, "0");
        const rowYear = String(d.getFullYear());
        if (monthFilter && rowMonth !== monthFilter) return false;
        if (yearFilter && rowYear !== yearFilter) return false;
        return true;
      });
    }

    const [field, dir] = sortValue.split("_");
    rows.sort((a, b) => {
      let av = a?.[field];
      let bv = b?.[field];
      if (field === "submitted_at") {
        av = new Date(av || 0).getTime();
        bv = new Date(bv || 0).getTime();
      } else if (["listening_total", "reading_total"].includes(field)) {
        av = nullableNumber(av);
        bv = nullableNumber(bv);
        av = av === null ? -1 : av;
        bv = bv === null ? -1 : bv;
      } else if (field === "final_writing_band") {
        av = effectiveWritingBand(a);
        bv = effectiveWritingBand(b);
        av = av === null ? -1 : av;
        bv = bv === null ? -1 : bv;
      } else if (field === "speaking_band") {
        av = speakingBand(a);
        bv = speakingBand(b);
        av = av === null ? -1 : av;
        bv = bv === null ? -1 : bv;
      } else if (field === "overall_band") {
        av = overallBand(a);
        bv = overallBand(b);
        av = av === null ? -1 : av;
        bv = bv === null ? -1 : bv;
      } else if (field === "exam_id") {
        av = examLabel(a).toLowerCase();
        bv = examLabel(b).toLowerCase();
      } else {
        av = String(av || "").toLowerCase();
        bv = String(bv || "").toLowerCase();
      }
      if (av < bv) return dir === "desc" ? 1 : -1;
      if (av > bv) return dir === "desc" ? -1 : 1;
      return 0;
    });

    state.filtered = rows;
    renderTable(rows);
  }

  function renderTable(rows) {
    const tbody = $("historyTbody");
    const empty = $("historyEmpty");
    if (!tbody || !empty) return;

    clearElement(tbody);
    if (!rows.length) {
      empty.classList.remove("hidden");
      renderSummary([]);
      return;
    }

    empty.classList.add("hidden");
    rows.forEach((row, idx) => {
      const isDiagnostic = isDiagnosticHistoryRow(row);
      const listeningStatus = objectiveSectionStatus(row, "listening");
      const readingStatus = objectiveSectionStatus(row, "reading");
      const writing = writingStatus(row);
      const speaking = speakingBand(row);
      const overall = overallBand(row);
      const rowId = `history-row-${idx}`;
      const tr = document.createElement("tr");
      tr.id = rowId;

      const submittedTd = document.createElement("td");
      submittedTd.textContent = fmtDate(row.submitted_at);
      tr.appendChild(submittedTd);

      const examTd = document.createElement("td");
      examTd.textContent = examLabel(row);
      tr.appendChild(examTd);

      const listeningTd = document.createElement("td");
      listeningTd.textContent = isDiagnostic
        ? (nullableNumber(row?.diagnostic_percentage) === null ? "null" : `${Number(row.diagnostic_percentage).toFixed(1)}%`)
        : listeningStatus.listText;
      tr.appendChild(listeningTd);

      const readingTd = document.createElement("td");
      readingTd.textContent = isDiagnostic ? (row?.diagnostic_cefr_level || "—") : readingStatus.listText;
      tr.appendChild(readingTd);

      const writingTd = document.createElement("td");
      if (isDiagnostic) {
        writingTd.textContent = row?.diagnostic_weakness || "—";
      } else {
        writingTd.append(writing.text);
        writingTd.appendChild(document.createElement("br"));
        const small = document.createElement("span");
        small.className = "small";
        small.textContent = `T1: ${writingWordText(row.task1_words, row.writing_task1)} · T2: ${writingWordText(row.task2_words, row.writing_task2)}`;
        writingTd.appendChild(small);
      }
      tr.appendChild(writingTd);

      const speakingTd = document.createElement("td");
      speakingTd.textContent = isDiagnostic ? (row?.diagnostic_strength || "—") : speakingDisplayText(row);
      tr.appendChild(speakingTd);

      const overallTd = document.createElement("td");
      overallTd.textContent = isDiagnostic
        ? (row?.diagnostic_band_range ? `Band ${row.diagnostic_band_range}` : (overall === null ? "null" : `Band ${overall.toFixed(1)}`))
        : (overall === null ? "null" : `Band ${overall.toFixed(1)}`);
      tr.appendChild(overallTd);

      const actionTd = document.createElement("td");
      const btn = document.createElement("button");
      btn.className = "btn secondary ui-row-action";
      btn.type = "button";
      btn.setAttribute("data-history-view", String(idx));
      btn.setAttribute("data-history-row-id", rowId);
      btn.textContent = "View";
      actionTd.appendChild(btn);
      tr.appendChild(actionTd);

      tbody.appendChild(tr);
    });
    renderSummary(rows);
  }

  function renderDetailFromRow(row) {
    const isDiagnostic = isDiagnosticHistoryRow(row);
    const payload = row.final_payload || {};
    const listeningStatus = objectiveSectionStatus(row, "listening");
    const readingStatus = objectiveSectionStatus(row, "reading");
    const writing = writingStatus(row);
    const speaking = speakingBand(row);
    const overall = overallBand(row);
    $("historyDetailTitle").textContent = examLabel(row);
    const metaEl = $("historyDetailMeta");
    clearElement(metaEl);
    appendLabeledLine(metaEl, "Submitted", fmtDate(row.submitted_at));
    appendLabeledLine(metaEl, "Name used", row.student_full_name || payload?.studentFullName || "—");
    appendLabeledLine(metaEl, "Email", row.user_email || payload?.studentEmail || "—");

    const scoresEl = $("historyDetailScores");
    clearElement(scoresEl);
    if (isDiagnostic) {
      const pct = nullableNumber(row?.diagnostic_percentage);
      appendLabeledLine(scoresEl, "Diagnostic score", pct === null ? "null" : `${pct.toFixed(1)}%`);
      appendLabeledLine(scoresEl, "Estimated IELTS", row?.diagnostic_band_range ? `Band ${row.diagnostic_band_range}` : "Band null");
      appendLabeledLine(scoresEl, "Estimated CEFR", row?.diagnostic_cefr_level || "—");
      appendLabeledLine(scoresEl, "Strongest area", row?.diagnostic_strength || "—");
      appendLabeledLine(scoresEl, "Weakest area", row?.diagnostic_weakness || "—");
      appendLabeledLine(scoresEl, "Deadline", row?.diagnostic_deadline || "Not specified");
      const setScore = (id, label, value) => {
        const el = $(id);
        clearElement(el);
        appendLabeledLine(el, label, value);
      };
      setScore("historyDetailTask1Score", "Diagnostic", "No writing task in this attempt.");
      setScore("historyDetailTask2Score", "Diagnostic", "No writing task in this attempt.");
      const overallFeedbackEl = $("historyDetailOverallFeedback");
      clearElement(overallFeedbackEl);
      appendTextBlock(overallFeedbackEl, "Placement diagnostic result. Use it to guide your study plan.");
      $("historyDetailTask1").textContent = "";
      $("historyDetailTask2").textContent = "";
      $("historyDetailTask1Feedback").textContent = "";
      $("historyDetailTask2Feedback").textContent = "";
      return;
    }
    appendLabeledLine(scoresEl, "Exam ID", row.exam_id || row.active_test_id || payload?.examId || "—");
    appendLabeledLine(scoresEl, "Listening", listeningStatus.detailText);
    appendLabeledLine(scoresEl, "Reading", readingStatus.detailText);
    appendLabeledLine(scoresEl, "Writing", writing.text);
    appendLabeledLine(scoresEl, "Speaking", speakingDisplayText(row));
    appendLabeledLine(scoresEl, "Overall", overall === null ? "null" : `Band ${overall.toFixed(1)}`);
    appendLabeledLine(scoresEl, "Writing words", String(totalWords(row) || "null"));
    scoresEl.appendChild(document.createElement("br"));
    appendLabeledLine(scoresEl, "Task 1 band", nullableNumber(row.task1_band) !== null ? nullableNumber(row.task1_band).toFixed(1) : "null");
    appendLabeledLine(scoresEl, "Task 2 band", nullableNumber(row.task2_band) !== null ? nullableNumber(row.task2_band).toFixed(1) : "null");
    appendLabeledLine(scoresEl, "Overall Writing score", writing.text);
    const setText = (id, value) => {
      const el = $(id);
      if (el) el.textContent = value || "";
    };
    const setScore = (id, label, value) => {
      const el = $(id);
      clearElement(el);
      appendLabeledLine(el, label, value);
    };
    setScore("historyDetailTask1Score", "Task 1 band", row.task1_band || "—");
    setScore("historyDetailTask2Score", "Task 2 band", row.task2_band || "—");
    const overallFeedbackEl = $("historyDetailOverallFeedback");
    clearElement(overallFeedbackEl);
    appendTextBlock(overallFeedbackEl, row.overall_feedback || "", "No overall feedback yet.");
    setText("historyDetailTask1", row.writing_task1 || "");
    setText("historyDetailTask2", row.writing_task2 || "");
    setText("historyDetailTask1Feedback", row.task1_feedback || "");
    setText("historyDetailTask2Feedback", row.task2_feedback || "");
  }

  async function pollObjectiveDetailForRow(row, { attempts = 10, intervalMs = 2500 } = {}) {
    const token = ++detailState.objectivePollToken;
    const cacheKey = buildMatchKey(row);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (detailState.matchKey !== cacheKey || detailState.objectivePollToken !== token) return null;
      const bundle = await fetchStudentBundleForRow(row).catch(() => null);
      const bundleResult = bundle?.result ? mergeBackendResult(row, bundle.result) : null;
      if (bundleResult) {
        const merged = mergeResultIntoLocalRows(row, bundle.result) || mergeRowIntoState(bundleResult) || bundleResult;
        if (detailState.matchKey === cacheKey && detailState.objectivePollToken === token) {
          renderDetailFromRow(merged);
        }
      }
      const result = bundle?.objective || await fetchObjectiveDetailForRow(row).catch(() => null);
      if (result?.listening?.length || result?.reading?.length) {
        if (detailState.matchKey === cacheKey && detailState.objectivePollToken === token) {
          renderObjectiveReview("historyDetail", result);
        }
        return result;
      }
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
    if (detailState.matchKey === cacheKey && detailState.objectivePollToken === token) {
      renderObjectiveReview("historyDetail", null);
    }
    return null;
  }

  async function renderDetail(row, options = {}) {
    const detail = $("historyDetail");
    if (!detail || !row) return;
    detailState.sourceRowId = options.sourceRowId || null;
    detailState.sourceScrollY = window.scrollY || 0;
    detailState.matchKey = buildMatchKey(row);
    renderDetailFromRow(row);
    renderObjectiveReview("historyDetail", {
      listening: [],
      reading: [],
    });
    detail.classList.remove("hidden");
    try {
      detail.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (e) {}
    try {
      let activeRow = row;
      let immediateObjective = options.objectiveResult || null;
      if (isDiagnosticHistoryRow(row)) {
        renderObjectiveReview("historyDetail", null);
        return;
      }
      if (!options.skipBundleFetch) {
        const bundleData = await fetchStudentBundleForRow(row).catch(() => null);
        if (bundleData?.result) {
          activeRow = mergeBackendResult(row, bundleData.result);
          activeRow = mergeResultIntoLocalRows(row, bundleData.result) || mergeRowIntoState(activeRow) || activeRow;
          renderDetailFromRow(activeRow);
          fillHistoryExamFilter(state.rows);
          fillHistoryMonthYearFilters(state.rows);
          applyHistoryFilters();
        }
        immediateObjective = bundleData?.objective || immediateObjective;
      }
      if (immediateObjective?.listening?.length || immediateObjective?.reading?.length) {
        renderObjectiveReview("historyDetail", immediateObjective);
      } else {
        await pollObjectiveDetailForRow(activeRow);
      }
    } catch (e) {
      renderObjectiveReview("historyDetail", null);
    }
  }

  async function openHistory() {
    try {
      if (!getHistoryUser()) return;
      UI()?.showOnly?.("history");
      try {
        const testId = Registry()?.getActiveTestId?.() || Registry()?.TESTS?.defaultTestId || "ielts1";
        Router()?.setHashRoute?.(testId, "history");
      } catch (e) {}
      const email = getHistoryEmail();
      const pendingOpenKey = getLastOpenHistoryKey();
      const cachedRows = email ? mergeRowsByMatchKey(loadRemoteHistoryCache(email), loadLocalRows(email)) : [];
      if (cachedRows.length) {
        state.rows = cachedRows;
        state.filtered = cachedRows.slice();
        state.email = email;
        fillHistoryExamFilter(cachedRows);
        fillHistoryMonthYearFilters(cachedRows);
        applyHistoryFilters();
        prefetchObjectiveDetails(cachedRows, 4);
        if (pendingOpenKey) {
          const cachedIdx = state.filtered.findIndex((row) => buildMatchKey(row) === pendingOpenKey);
          if (cachedIdx >= 0) {
            clearLastOpenHistoryKey();
            renderDetail(state.filtered[cachedIdx], {
              sourceRowId: `history-row-${cachedIdx}`
            }).catch(() => {});
          }
        }
      } else if (state.rows.length && state.email === email) {
        fillHistoryExamFilter(state.rows);
        fillHistoryMonthYearFilters(state.rows);
        applyHistoryFilters();
      } else if ($("historyTbody")) {
        $("historyTbody").innerHTML = '<tr class="ui-table-state-row"><td colspan="8">Loading history...</td></tr>';
      }
      const shouldForceRefresh = !!pendingOpenKey || !!window.IELTS?.Storage?.getJSON?.(window.IELTS?.Registry?.EXAM?.keys?.finalSubmission || "IELTS:EXAM:finalSubmission", null);
      let rows = await prefetchHistoryRows({ forceRefresh: shouldForceRefresh });
      state.rows = rows;
      state.filtered = rows.slice();
      state.email = email;
      fillHistoryExamFilter(rows);
      fillHistoryMonthYearFilters(rows);
      applyHistoryFilters();
      prefetchStudentFullResults(rows, 12);
      prefetchObjectiveDetails(rows, 4);
      if (pendingOpenKey) {
        const idx = state.filtered.findIndex((row) => buildMatchKey(row) === pendingOpenKey);
        if (idx >= 0) {
          clearLastOpenHistoryKey();
          await renderDetail(state.filtered[idx], {
            sourceRowId: `history-row-${idx}`
          });
        }
      }
      if (!rows.length) {
        const lastLocal = window.IELTS?.Storage?.getJSON?.(window.IELTS?.Registry?.EXAM?.keys?.finalSubmission || "IELTS:EXAM:finalSubmission", null);
        if (lastLocal?.submittedAt) {
          const tbody = $("historyTbody");
          if (tbody) {
            tbody.innerHTML = '<tr class="ui-table-state-row"><td colspan="8">No synced history yet. Your latest submission is saved locally and may appear here after the next refresh.</td></tr>';
          }
        }
      }
      refreshPendingRows(rows).then(async (updated) => {
        if (!updated) return;
        let refreshedRows = await fetchMergedHistoryRows(email, { forceRefresh: true });
        state.rows = refreshedRows;
        state.filtered = refreshedRows.slice();
        state.email = email;
        if (email) saveRemoteHistoryCache(email, refreshedRows);
        fillHistoryExamFilter(refreshedRows);
        fillHistoryMonthYearFilters(refreshedRows);
        applyHistoryFilters();
        prefetchStudentFullResults(refreshedRows, 12);
        prefetchObjectiveDetails(refreshedRows, 4);
        if (detailState.matchKey) {
          const openRow = refreshedRows.find((row) => buildMatchKey(row) === detailState.matchKey);
          if (openRow) {
            renderDetail(openRow, {
              sourceRowId: detailState.sourceRowId || null,
            }).catch(() => {});
          }
        }
      }).catch(() => {});
    } catch (err) {
      const tbody = $("historyTbody");
      if (tbody) tbody.innerHTML = `<tr class="ui-table-state-row"><td colspan="8">${escapeHtml(err.message || "Could not load history.")}</td></tr>`;
    }
  }

  function closeHistory() {
    const detail = $("historyDetail");
    detail?.classList.add("hidden");
    detailState.matchKey = "";
    detailState.objectivePollToken += 1;
    if (detailState.sourceRowId) {
      const source = document.getElementById(detailState.sourceRowId);
      if (source) {
        try {
          source.scrollIntoView({ behavior: "smooth", block: "center" });
        } catch (e) {}
      } else {
        try { window.scrollTo({ top: detailState.sourceScrollY || 0, behavior: "smooth" }); } catch (e) {}
      }
      detailState.sourceRowId = null;
      return;
    }
    UI()?.showOnly?.("home");
    UI()?.updateHomeStatusLine?.("Status: Signed in");
    try {
      const testId = Registry()?.getActiveTestId?.() || Registry()?.TESTS?.defaultTestId || "ielts1";
      Router()?.setHashRoute?.(testId, "home");
    } catch (e) {}
  }

  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-history-view]");
    if (!btn) return;
    const idx = Number(btn.getAttribute("data-history-view"));
    renderDetail(state.filtered[idx], {
      sourceRowId: btn.getAttribute("data-history-row-id") || null
    });
  });

  window.IELTS = window.IELTS || {};
  window.IELTS.History = {
    openHistory,
    closeHistory,
    refresh: openHistory,
    loadRows,
    rememberLocalAttempt,
    mergeResultIntoLocalRows,
    prefetch: prefetchHistoryRows
  };

  document.addEventListener("partials:loaded", () => {
    $("openHistoryBtn")?.addEventListener("click", openHistory);
    $("historyRefreshBtn")?.addEventListener("click", openHistory);
    $("historyBackBtn")?.addEventListener("click", closeHistory);
    $("historyDetailCloseBtn")?.addEventListener("click", () => $("historyDetail")?.classList.add("hidden"));
    $("historySearch")?.addEventListener("input", applyHistoryFilters);
    $("historyExamFilter")?.addEventListener("change", applyHistoryFilters);
    $("historyMonthFilter")?.addEventListener("change", applyHistoryFilters);
    $("historyYearFilter")?.addEventListener("change", applyHistoryFilters);
    $("historySort")?.addEventListener("change", applyHistoryFilters);
    window.addEventListener("ielts:authchanged", () => {
      if (getHistoryUser()) prefetchHistoryRows().catch(() => {});
    });
    if (getHistoryUser()) prefetchHistoryRows().catch(() => {});
  }, { once: true });
})();
