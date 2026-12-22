import { EmailMessage } from "cloudflare:email";
import { OBJECTIVE_ANSWER_KEYS } from "./objectiveAnswerKeys.mjs";
import { isAnswerCorrect, alignGroupedAnswerMap, canonicalAnswer, cleanAnswerText, findAnswerGroups, acceptedAnswers, validateAnswerKeyMap, resolveKeyForQuestion } from "./grading.mjs";
import { QUESTION_TYPES } from "./questionTypes.mjs";
import { getKeyVerification } from "./answerKeyVerification.mjs";
import { classifyRejectedAnswer } from "./analyticsHelpers.mjs";
import { applyQuestionVersionKeys, questionVersionFor, getQuestionVersionInfo } from "./questionVersions.mjs";
import { getProtectedTestContent } from "./protectedTestContent.mjs";
import {
  getImportedAnswerMap,
  getImportedTestNumber,
  getPublishedImportedExamByNumber,
  getPublishedImportedExam,
  ensureImportedExam,
  hydrateImportedExams,
  invalidateImportedExamCache,
  isImportedTestId,
  makeImportedTestId,
  normalizeAnswerKeys,
  normalizeFullAnswerKeys,
  sanitizeImportedContent,
  validateImportedExam,
} from "./importedExams.mjs";

const OBJECTIVE_DETAIL_CACHE = new Map();
const OBJECTIVE_DETAIL_TTL_MS = 5 * 60 * 1000;
const ADMIN_RESULTS_SUMMARY_CACHE = new Map();
const ADMIN_RESULTS_SUMMARY_TTL_MS = 5 * 60 * 1000;
const ADMIN_RESULTS_SUMMARY_FETCH_TIMEOUT_MS = 30 * 1000;
const ADMIN_RESULT_DETAIL_FETCH_TIMEOUT_MS = 20 * 1000;
const AUTO_HISTORY_ATTACH_STATE = new Map();
const AUTO_HISTORY_ATTACH_TTL_MS = 5 * 60 * 1000;
const DEFAULT_PRIMARY_ORGANIZATION_ID = "ieltsmock";
const DEFAULT_PRIMARY_TENANT_HOST = "ieltsmock.org";

export default {
  async fetch(request, env, ctx) {
    setTfngPolicy(env);
    const url = new URL(request.url);
    if (isSensitiveAssetPath(url.pathname)) {
      return json(404, { ok: false, error: "Not found." });
    }
    const unknownTenantResponse = rejectUnknownTenant(request, env);
    if (unknownTenantResponse) return unknownTenantResponse;
    if (url.pathname.startsWith("/api/")) await hydrateImportedExams(env, supabaseServiceRequest, ctx);
    if (url.pathname.startsWith("/api/")) await hydrateAnswerKeyFixes(env).catch(() => null);

    if (url.pathname === "/api/contact") {
      return handleContactApi(request, env);
    }

    if (url.pathname === "/api/auth/shared-login") {
      return handleSharedStudentLogin(request, env);
    }

    if (url.pathname === "/api/auth/shared-bypass") {
      return handleSharedStudentBypass(request, env);
    }

    if (url.pathname === "/api/auth/student-id-login") {
      return handleStudentIdLogin(request, env);
    }

    if (url.pathname === "/api/auth/student-profile") {
      return handleStudentProfileApi(request, env);
    }

    if (url.pathname === "/api/auth/student-link") {
      return handleStudentLinkApi(request, env);
    }

    if (url.pathname === "/api/auth/shared-setup") {
      return handleSharedStudentSetup(request, env);
    }

    if (url.pathname === "/api/test-password/verify") {
      return handleTestPasswordVerify(request, env);
    }

    if (url.pathname === "/api/test-content") {
      return handleProtectedTestContentApi(request, env);
    }

    if (url.pathname === "/api/imported-exams") {
      return handleImportedExamListApi(request, env);
    }

    if (url.pathname === "/api/test-content-script") {
      return handleProtectedTestContentScriptApi(request, env);
    }

    if (url.pathname === "/api/admin") {
      return handleAdminApi(request, env, ctx);
    }

    if (url.pathname === "/api/submissions/finalize") {
      return handleFinalizeSubmission(request, env, ctx);
    }

    if (url.pathname === "/api/subscription/status") {
      return handleSubscriptionStatus(request, env);
    }

    if (url.pathname === "/api/subscription/consume-credit") {
      return handleConsumeCredit(request, env);
    }

    if (url.pathname === "/api/checkout") {
      return handleCheckout(request, env);
    }

    if (url.pathname === "/api/paddle-webhook") {
      return handlePaddleWebhook(request, env);
    }

    if (shouldServeAppShell(url.pathname, request.method)) {
      const appShellUrl = new URL("/", url.origin);
      const appShellRequest = new Request(appShellUrl.toString(), request);
      const response = await env.ASSETS.fetch(appShellRequest);
      return applyDocumentSecurityHeaders(response);
    }

    const response = await env.ASSETS.fetch(request);
    return applyDocumentSecurityHeaders(response);
  },

  async scheduled(controller, env, ctx) {
    setTfngPolicy(env);
    // AnswerKey sheet conflict check, at most every 6 hours.
    try {
      const last = await readJsonKv(env.STUDENT_REGISTRY, SHEET_CONFLICTS_KV_KEY).catch(() => null);
      if (!last?.checkedAt || Date.now() - Date.parse(last.checkedAt) > 6 * 3600 * 1000) {
        ctx.waitUntil(checkSheetAnswerKeys(env).catch((e) => console.warn("[answer-key-sheet-check]", e?.message || e)));
      }
    } catch (e) {}
    const retryWork = controller?.cron === EXAM_EMAIL_CRON
      ? sendPendingExamReportEmails(env)
      : retryFailedInboxSubmissions(env, null, {
          limit: 20,
          reason: "scheduled",
        });
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(retryWork);
    else await retryWork;
  },
};

function shouldServeAppShell(pathname = "", method = "GET") {
  const normalizedPath = String(pathname || "").trim().toLowerCase();
  if (!["get", "head"].includes(String(method || "").toLowerCase())) return false;
  const appShellPaths = new Set([
    "/",
    "/mock-tests/",
    "/listening/",
    "/reading/",
    "/writing/",
    "/speaking/",
    "/placement-test/",
    "/vocabulary/",
    "/recent-questions/",
    "/grammar/",
    "/admin/",
    "/admin/results/",
    "/admin/classes/",
    "/admin/assignments/",
    "/admin/exam-converter/",
    "/admin/questions/",
    "/dashboard/",
    "/history/",
    "/assignments/",
  ]);
  return appShellPaths.has(normalizedPath);
}

function isSensitiveAssetPath(pathname = "") {
  const path = String(pathname || "").trim().toLowerCase();
  if (!path || path === "/") return false;
  const blockedExact = new Set([
    "/package.json",
    "/package-lock.json",
    "/wrangler.jsonc",
    "/.gitignore",
    "/.assetsignore",
    "/.dev.vars",
    "/.dev.vars.example",
  ]);
  if (blockedExact.has(path)) return true;
  if (path.startsWith("/.git/")) return true;
  if (path.startsWith("/.github/")) return true;
  if (path.startsWith("/src/")) return true;
  if (path.startsWith("/tools/")) return true;
  if (path.startsWith("/supabase/")) return true;
  if (path.startsWith("/docs/")) return true;
  if (path.startsWith("/tests/")) return true;
  return false;
}

function normalizeOrganizationId(value, fallback = "") {
  return String(value || fallback || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function parseJsonEnvObject(value) {
  if (!String(value || "").trim()) return {};
  try {
    const parsed = JSON.parse(String(value || ""));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (e) {
    return {};
  }
}

function getPrimaryTenantHost(env) {
  return oneLine(env?.PRIMARY_TENANT_HOST || DEFAULT_PRIMARY_TENANT_HOST).toLowerCase();
}

function getPrimaryOrganizationId(env) {
  return normalizeOrganizationId(env?.PRIMARY_ORGANIZATION_ID, DEFAULT_PRIMARY_ORGANIZATION_ID);
}

function getTenantHostMap(env) {
  const configured = parseJsonEnvObject(env?.TENANT_HOST_MAP);
  const out = {};
  Object.entries(configured).forEach(([host, raw]) => {
    const hostname = oneLine(host || "").toLowerCase();
    if (!hostname) return;
    const organizationId =
      typeof raw === "string"
        ? normalizeOrganizationId(raw)
        : normalizeOrganizationId(raw?.organizationId || raw?.organization_id || "");
    if (!organizationId) return;
    out[hostname] = {
      organizationId,
      name: oneLine(raw?.name || "") || organizationId,
      logoUrl: oneLine(raw?.logoUrl || raw?.logo_url || ""),
    };
  });
  const primaryHost = getPrimaryTenantHost(env);
  if (primaryHost && !out[primaryHost]) {
    out[primaryHost] = {
      organizationId: getPrimaryOrganizationId(env),
      name: "IELTS Mock Practice Portal",
      logoUrl: "",
    };
  }
  if (primaryHost && primaryHost.startsWith("www.") && !out[primaryHost.slice(4)]) {
    out[primaryHost.slice(4)] = out[primaryHost];
  } else if (primaryHost && !primaryHost.startsWith("www.") && !out[`www.${primaryHost}`]) {
    out[`www.${primaryHost}`] = out[primaryHost];
  }
  return out;
}

function resolveTenantContext(request, env) {
  const url = new URL(request.url);
  const hostname = oneLine(url.hostname || "").toLowerCase();
  const hostMap = getTenantHostMap(env);
  const primaryHost = getPrimaryTenantHost(env);
  const primaryOrganizationId = getPrimaryOrganizationId(env);
  const workersFallbackHosts = new Set(["localhost", "127.0.0.1"]);

  const mapped = hostMap[hostname]
    || (hostname.startsWith("www.") ? hostMap[hostname.slice(4)] : null)
    || ((!hostname || workersFallbackHosts.has(hostname) || hostname.endsWith(".workers.dev"))
      ? hostMap[primaryHost] || {
        organizationId: primaryOrganizationId,
        name: "IELTS Mock Practice Portal",
        logoUrl: "",
      }
      : null);

  const organizationId = normalizeOrganizationId(mapped?.organizationId || "");
  return {
    hostname,
    organizationId,
    name: oneLine(mapped?.name || "") || organizationId || "Tenant",
    logoUrl: oneLine(mapped?.logoUrl || ""),
    isConfigured: !!organizationId,
    isPrimaryTenant: organizationId === primaryOrganizationId,
  };
}

function rejectUnknownTenant(request, env) {
  const tenant = resolveTenantContext(request, env);
  if (tenant.isConfigured) return null;
  return json(404, {
    ok: false,
    error: "This tenant domain is not configured.",
    hostname: tenant.hostname,
  });
}

function getTenantAdminMap(env) {
  const configured = parseJsonEnvObject(env?.TENANT_ADMIN_MAP);
  const out = {};
  Object.entries(configured).forEach(([email, raw]) => {
    const normalizedEmail = normalizeEmail(email);
    const organizationId =
      typeof raw === "string"
        ? normalizeOrganizationId(raw)
        : normalizeOrganizationId(raw?.organizationId || raw?.organization_id || "");
    if (!normalizedEmail || !organizationId) return;
    out[normalizedEmail] = organizationId;
  });
  return out;
}

const WRITING_SHEET_CSV_URL =
  "https://docs.google.com/spreadsheets/d/1ZTBc4uMJ3ZAA5yG7r7i4RhTz4Eo8onnzVNNJoF1m8iU/export?format=csv&gid=1669784116";

function applyDocumentSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  const contentType = String(headers.get("content-type") || "").toLowerCase();
  const isHtml = contentType.includes("text/html");

  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set(
    "Permissions-Policy",
    "camera=(), geolocation=(), payment=(), usb=(), fullscreen=(self), microphone=(self)"
  );

  if (isHtml) {
    headers.set("Content-Security-Policy", buildContentSecurityPolicy());
    headers.set("Cache-Control", "no-store");
    headers.set("CDN-Cache-Control", "no-store");
    headers.set("Surrogate-Control", "no-store");
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function buildContentSecurityPolicy() {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'self'",
    "form-action 'self'",
    "script-src 'self' 'unsafe-inline' https://esm.sh https://www.googletagmanager.com https://www.google-analytics.com https://static.cloudflareinsights.com https://pagead2.googlesyndication.com https://cdn.paddle.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https://audio.ieltsmock.org https://static.wixstatic.com https://www.ieltsbuddy.com https://ieltscity.vn https://practicepteonline.com https://bgujwyknnszwborgbkxq.supabase.co https://lh3.googleusercontent.com https://www.google-analytics.com https://www.googletagmanager.com https://pagead2.googlesyndication.com https://googleads.g.doubleclick.net https://tpc.googlesyndication.com",
    "media-src 'self' blob: https://audio.ieltsmock.org https://bgujwyknnszwborgbkxq.supabase.co",
    // Removed: script.google.com and script.googleusercontent.com — the frontend never
    // calls Apps Script directly (worker proxies all calls), so these entries only widen
    // the attack surface without providing any benefit.
    "connect-src 'self' https://bgujwyknnszwborgbkxq.supabase.co wss://bgujwyknnszwborgbkxq.supabase.co https://ielts-speaking-realtime.galandar-mehdi.workers.dev https://esm.sh https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com https://static.cloudflareinsights.com https://pagead2.googlesyndication.com https://googleads.g.doubleclick.net https://sandbox-api.paddle.com https://api.paddle.com",
    "frame-src 'self' https://googleads.g.doubleclick.net https://tpc.googlesyndication.com https://sandbox-buy.paddle.com https://buy.paddle.com",
  ].join("; ");
}

async function handleImportedExamListApi(request, env) {
  if (request.method !== "GET") return json(405, { ok: false, error: "Method not allowed." });
  const auth = await authenticateUser(request, env);
  if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
  const tenant = resolveTenantContext(request, env);
  const wantsDrafts = new URL(request.url).searchParams.get("includeDrafts") === "1" && (await authenticateAdmin(request, env)).ok;
  const res = await supabaseServiceRequest(env, "/rest/v1/imported_exams", {
    query: {
      select: "test_id,title,skill,module,status,validation",
      status: wantsDrafts ? "in.(published,draft)" : "eq.published",
      organization_id: `eq.${tenant?.organizationId || DEFAULT_PRIMARY_ORGANIZATION_ID}`,
      order: "published_at.desc",
      limit: "500",
    },
  });
  if (!res.ok) return json(200, { ok: true, exams: [] });
  const exams = (res.data || []).map(({ validation, ...exam }) => ({ ...exam, testNumber: getImportedTestNumber({ validation }) }));
  return json(200, { ok: true, exams }, { "Cache-Control": wantsDrafts ? "private, no-store" : "private, max-age=60" });
}

async function handleProtectedTestContentApi(request, env) {
  if (request.method !== "GET") {
    return json(405, { ok: false, error: "Method not allowed." });
  }

  const auth = await authenticateUser(request, env);
  if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

  const url = new URL(request.url);
  const testId = oneLine(url.searchParams.get("testId") || "").toLowerCase();
  let content = getProtectedTestContent(testId);
  if (!content && isImportedTestId(testId)) {
    const row = getPublishedImportedExam(testId) || (await ensureImportedExam(env, supabaseServiceRequest, testId));
    if (row) content = row.content;
    else if (url.searchParams.get("preview") === "1" && (await authenticateAdmin(request, env)).ok) {
      const res = await supabaseServiceRequest(env, "/rest/v1/imported_exams", {
        query: { select: "content", test_id: `eq.${testId}`, limit: "1" },
      });
      content = Array.isArray(res.data) && res.data[0] ? res.data[0].content : null;
    }
  }
  if (!content) {
    await logSecurityEvent(null, request, "protected_test_content_not_found", { testId });
    return json(404, { ok: false, error: "Test content not found." });
  }

  const clientContent = serializeProtectedTestContentForClient(content, testId, url.origin);

  return json(
    200,
    {
      ok: true,
      testId,
      content: clientContent,
    },
    {
      "Cache-Control": "private, max-age=300",
    }
  );
}

async function handleProtectedTestContentScriptApi(request, env) {
  if (request.method !== "GET") {
    return json(405, { ok: false, error: "Method not allowed." });
  }

  const auth = await authenticateUser(request, env);
  if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

  const url = new URL(request.url);
  const testId = oneLine(url.searchParams.get("testId") || "").toLowerCase();
  const kind = oneLine(url.searchParams.get("kind") || "");
  const content = getProtectedTestContent(testId);
  if (!content || kind !== "reading-legacy" || typeof content?.reading?.legacyFactory !== "function") {
    return json(404, { ok: false, error: "Protected script not found." });
  }

  const source = [
    "(function () {",
    '  "use strict";',
    "  window.IELTS = window.IELTS || {};",
    "  window.IELTS.Registry = window.IELTS.Registry || {};",
    "  window.IELTS.Registry.__protectedLegacyFactories = window.IELTS.Registry.__protectedLegacyFactories || {};",
    `  window.IELTS.Registry.__protectedLegacyFactories[${JSON.stringify(testId)}] = ${content.reading.legacyFactory.toString()};`,
    "})();",
  ].join("\n");

  return new Response(source, {
    status: 200,
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "private, max-age=300",
      "x-content-type-options": "nosniff",
    },
  });
}

function serializeProtectedTestContentForClient(content, testId, origin) {
  const walk = (value, keyName = "") => {
    if (typeof value === "function") {
      if (keyName === "legacyFactory") {
        return {
          legacyFactoryScript: `${origin}/api/test-content-script?testId=${encodeURIComponent(testId)}&kind=reading-legacy`,
        };
      }
      return undefined;
    }
    if (Array.isArray(value)) return value.map((item) => walk(item));
    if (value && typeof value === "object") {
      const out = {};
      for (const [key, child] of Object.entries(value)) {
        const next = walk(child, key);
        if (next !== undefined) out[key] = next;
      }
      return out;
    }
    return value;
  };

  return walk(content);
}

async function handleSharedStudentLogin(request, env) {
  if (request.method !== "POST") {
    return json(405, { ok: false, error: "Method not allowed." });
  }

  const tenant = resolveTenantContext(request, env);
  const payload = await request.json().catch(() => null);
  const email = oneLine(payload?.email).toLowerCase();
  const password = String(payload?.password || "");
  const rate = await consumeRateLimit(
    env,
    `rate:shared-login:${buildRateLimitScope(request, email)}`,
    { limit: 8, windowMs: 10 * 60 * 1000 }
  );
  if (!rate.allowed) {
    await logSecurityEvent(env, request, "shared_login_rate_limited", { email });
    return json(429, { ok: false, error: "Too many sign-in attempts. Please wait and try again." });
  }
  const expectedPassword = String(env.SHARED_STUDENT_PASSWORD || "").trim();
  if (!expectedPassword) {
    await logSecurityEvent(env, request, "shared_login_not_configured", { email });
    return json(503, { ok: false, error: "Shared student sign-in is not configured." });
  }
  const current = (await readJsonKv(env.STUDENT_REGISTRY, `student:${email}`)) || null;
  const hasPersonalPassword = !!(current?.passwordHash && current?.passwordSalt);
  const linkedProfile = hasPersonalPassword
    ? null
    : await getStudentProfileByLinkedEmail(env, email, tenant.organizationId).catch(() => null);
  const hasLinkedProfilePassword = !!(
    linkedProfile &&
    String(linkedProfile.personal_password_hash || "").trim() &&
    String(linkedProfile.personal_password_salt || "").trim()
  );

  if (!isValidEmail(email)) {
    await logSecurityEvent(env, request, "shared_login_invalid_email", { email });
    return json(400, { ok: false, error: "Please enter a valid email address." });
  }

  if (hasPersonalPassword) {
    const matches = await verifyStudentPassword(current, email, password);
    if (!matches) {
      await logSecurityEvent(env, request, "shared_login_wrong_personal_password", { email });
      return json(401, { ok: false, error: "Wrong email or password." });
    }
  } else if (hasLinkedProfilePassword) {
    const matches = await verifyStudentProfilePassword(
      linkedProfile,
      oneLine(linkedProfile?.student_id_code || ""),
      password,
      email
    );
    if (!matches) {
      await logSecurityEvent(env, request, "shared_login_wrong_linked_profile_password", { email });
      return json(401, { ok: false, error: "Wrong email or password." });
    }
  } else if (!password || password !== expectedPassword) {
    await logSecurityEvent(env, request, "shared_login_wrong_password", { email });
    return json(401, { ok: false, error: "Wrong shared password." });
  }

  const linkedPublicProfile = linkedProfile ? publicStudentProfile(linkedProfile) : (current?.studentProfile || null);
  const displayName = oneLine(
    linkedPublicProfile?.fullName ||
    current?.fullName ||
    deriveNameFromEmail(email)
  );
  const setupCompleted = !!(
    hasPersonalPassword ||
    hasLinkedProfilePassword ||
    (linkedPublicProfile && oneLine(linkedPublicProfile.fullName || ""))
  );
  const token = await issueSharedStudentToken(email, env, {
    mode: setupCompleted ? "student" : "setup",
    organizationId: tenant.organizationId,
  });
  const user = buildSharedStudentUser(email, {
    fullName: displayName,
    firstName: current?.firstName || "",
    lastName: current?.lastName || "",
    setupCompleted,
    organizationId: tenant.organizationId,
    studentProfile: linkedPublicProfile || null,
  });

  await upsertStudentRegistry(env, {
    email,
    fullName: displayName,
    firstName: current?.firstName || "",
    lastName: current?.lastName || "",
    provider: "shared-password",
    isSharedPassword: true,
    organizationId: tenant.organizationId,
    studentProfile: linkedPublicProfile || null,
  });

  return json(200, { ok: true, token, user, setupCompleted, requiresSetup: !setupCompleted });
}

async function handleSharedStudentBypass(request, env) {
  if (request.method !== "POST") {
    return json(405, { ok: false, error: "Method not allowed." });
  }

  const tenant = resolveTenantContext(request, env);
  const payload = await request.json().catch(() => null);
  const email = oneLine(payload?.email).toLowerCase();
  const bypassPassword = String(payload?.bypassPassword || "");
  const rate = await consumeRateLimit(
    env,
    `rate:shared-bypass:${buildRateLimitScope(request, email)}`,
    { limit: 5, windowMs: 10 * 60 * 1000 }
  );
  if (!rate.allowed) {
    await logSecurityEvent(env, request, "shared_bypass_rate_limited", { email });
    return json(429, { ok: false, error: "Too many bypass attempts. Please wait and try again." });
  }
  const expectedBypass = String(env.SHARED_STUDENT_BYPASS_PASSWORD || "").trim();

  if (!isValidEmail(email)) {
    await logSecurityEvent(env, request, "shared_bypass_invalid_email", { email });
    return json(400, { ok: false, error: "Please enter a valid email address." });
  }
  if (!expectedBypass) {
    return json(503, { ok: false, error: "Shared student bypass is not configured." });
  }
  if (!bypassPassword || bypassPassword !== expectedBypass) {
    await logSecurityEvent(env, request, "shared_bypass_wrong_password", { email });
    return json(401, { ok: false, error: "Wrong bypass password." });
  }

  const current = (await readJsonKv(env.STUDENT_REGISTRY, `student:${email}`)) || null;
  const displayName = oneLine(current?.fullName || deriveNameFromEmail(email));
  const token = await issueSharedStudentToken(email, env, {
    mode: "setup",
    bypass: true,
    organizationId: tenant.organizationId,
  });
  const user = buildSharedStudentUser(email, {
    fullName: displayName,
    firstName: current?.firstName || "",
    lastName: current?.lastName || "",
    setupCompleted: false,
    organizationId: tenant.organizationId,
    studentProfile: current?.studentProfile || null,
  });

  return json(200, {
    ok: true,
    token,
    user,
    setupCompleted: false,
    requiresSetup: true,
    recoveryMode: "bypass",
  });
}

async function handleStudentIdLogin(request, env) {
  if (request.method !== "POST") {
    return json(405, { ok: false, error: "Method not allowed." });
  }

  const tenant = resolveTenantContext(request, env);
  const payload = await request.json().catch(() => null);
  const studentIdCode = oneLine(payload?.studentIdCode || payload?.student_id_code || "");
  const rate = await consumeRateLimit(
    env,
    `rate:student-id-login:${buildRateLimitScope(request, studentIdCode)}`,
    { limit: 8, windowMs: 10 * 60 * 1000 }
  );
  if (!rate.allowed) {
    await logSecurityEvent(env, request, "student_id_login_rate_limited", { studentIdCode });
    return json(429, { ok: false, error: "Too many sign-in attempts. Please wait and try again." });
  }
  if (!studentIdCode) {
    return json(400, { ok: false, error: "Please enter the Student ID." });
  }

  const profile = await getStudentProfileByCode(env, studentIdCode, tenant.organizationId);
  if (!profile) {
    await logSecurityEvent(env, request, "student_id_login_missing_profile", { studentIdCode });
    return json(404, { ok: false, error: "Student ID not found. Please check it or contact your teacher." });
  }
  if (profile.is_active === false) {
    return json(403, { ok: false, error: "This Student ID is not active. Please contact your teacher/admin." });
  }

  const publicProfile = publicStudentProfile(profile);
  const loginEmail = buildStudentProfileLoginEmail(publicProfile);
  const token = await issueSharedStudentToken(loginEmail, env, {
    mode: "student",
    organizationId: tenant.organizationId,
    studentIdCode: publicProfile.studentIdCode,
  });
  const user = buildSharedStudentUser(loginEmail, {
    fullName: publicProfile.fullName,
    firstName: publicProfile.name,
    lastName: publicProfile.surname,
    setupCompleted: true,
    organizationId: tenant.organizationId,
    studentProfile: publicProfile,
  });

  await upsertStudentRegistry(env, {
    email: loginEmail,
    fullName: publicProfile.fullName,
    firstName: publicProfile.name,
    lastName: publicProfile.surname,
    provider: "student-id",
    isSharedPassword: true,
    organizationId: publicProfile.organizationId || tenant.organizationId,
    studentProfile: publicProfile,
    setupCompleted: true,
  });

  return json(200, { ok: true, token, user, setupCompleted: true, requiresSetup: false });
}

async function handleStudentProfileApi(request, env) {
  if (request.method !== "GET") return json(405, { ok: false, error: "Method not allowed." });
  const auth = await authenticateUser(request, env);
  if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
  const url = new URL(request.url);
  const studentIdCode = oneLine(url.searchParams.get("studentIdCode") || "");
  const organizationId = getActorOrganizationId(auth) || resolveTenantContext(request, env).organizationId;
  const identity = buildAuthLinkIdentity(auth);

  if (studentIdCode) {
    const profile = await getStudentProfileByCode(env, studentIdCode, organizationId);
    if (!profile) return json(404, { ok: false, error: "Student ID not found." });
    return json(200, { ok: true, profile: publicStudentProfile(profile) });
  }

  let profile = await getStudentProfileByAuth(env, identity, organizationId);
  if (!profile && identity.email) {
    profile = await getStudentProfileByLinkedEmail(env, identity.email, organizationId);
    if (profile) {
      profile = await updateStudentProfileById(env, profile.id, {
        linked_auth_user_id: identity.userId || null,
        linked_auth_identity: identity.identity,
        linked_auth_email: identity.email || null,
        linked_at: profile.linked_at || new Date().toISOString(),
      }).catch(() => profile);
    }
  }
  if (!profile && auth.kind === "shared" && auth.user?.student_id_code) {
    profile = await getStudentProfileByCode(env, auth.user.student_id_code, organizationId);
  }
  return json(200, {
    ok: true,
    profile: profile ? publicStudentProfile(profile) : null,
    required: String(env.CLASSROOM_IDENTITY_REQUIRED || "").trim().toLowerCase() === "true",
  });
}

async function handleStudentLinkApi(request, env) {
  if (request.method !== "POST") return json(405, { ok: false, error: "Method not allowed." });
  const auth = await authenticateUser(request, env);
  if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
  const payload = await request.json().catch(() => null);
  const studentIdCode = oneLine(payload?.studentIdCode || payload?.student_id_code || "");
  const password = String(payload?.password || "");
  if (!studentIdCode) return json(400, { ok: false, error: "Student ID is required." });
  if (!password || password.length < 6) return json(400, { ok: false, error: "Enter your student password with at least 6 characters." });

  const organizationId = getActorOrganizationId(auth) || resolveTenantContext(request, env).organizationId;
  const profile = await getStudentProfileByCode(env, studentIdCode, organizationId);
  if (!profile) return json(404, { ok: false, error: "Student ID not found. Please check it or contact your teacher." });
  if (profile.is_active === false) return json(403, { ok: false, error: "This Student ID is not active. Please contact your teacher/admin." });

  const identity = buildAuthLinkIdentity(auth);
  const hasExistingStudentPassword =
    String(profile.personal_password_hash || "").trim() &&
    String(profile.personal_password_salt || "").trim();

  if (hasExistingStudentPassword) {
    const passwordOk = await verifyStudentProfilePassword(profile, studentIdCode, password, identity.email || "");
    if (!passwordOk) {
      return json(401, { ok: false, error: "Student ID or student password is incorrect." });
    }
  }

  const previouslyLinkedProfile = await getStudentProfileByAuth(env, identity, organizationId);
  if (previouslyLinkedProfile?.id && previouslyLinkedProfile.id !== profile.id) {
    await updateStudentProfileById(env, previouslyLinkedProfile.id, {
      linked_auth_user_id: null,
      linked_auth_identity: null,
      linked_auth_email: null,
      linked_at: null,
    });
  }

  const salt = generateStudentPasswordSalt();
  const passwordHash = await hashStudentPassword(studentIdCode, password, salt);
  const updated = await updateStudentProfileById(env, profile.id, {
    personal_password_hash: passwordHash,
    personal_password_salt: salt,
    linked_auth_user_id: identity.userId || null,
    linked_auth_identity: identity.identity,
    linked_auth_email: identity.email || null,
    linked_at: new Date().toISOString(),
  });
  const publicProfile = publicStudentProfile(updated || profile);
  await upsertStudentRegistry(env, {
    email: identity.email,
    fullName: publicProfile.fullName,
    provider: auth.kind === "shared" ? "shared-password" : oneLine(auth?.user?.app_metadata?.provider || "email"),
    isSharedPassword: auth.kind === "shared",
    organizationId: publicProfile.organizationId || organizationId,
    studentProfile: publicProfile,
    setupCompleted: true,
    passwordHash,
    passwordSalt: salt,
  });
  return json(200, {
    ok: true,
    profile: publicProfile,
    message: hasExistingStudentPassword
      ? "Student account verified and linked to this sign-in."
      : "Student ID linked successfully.",
  });
}

async function getLinkedPublicProfileForAuth(env, auth, organizationId = "") {
  const resolvedOrganizationId = organizationId || getActorOrganizationId(auth);
  const identity = buildAuthLinkIdentity(auth);
  let profile = await getStudentProfileByAuth(env, identity, resolvedOrganizationId);
  if (!profile && identity.email) {
    profile = await getStudentProfileByLinkedEmail(env, identity.email, resolvedOrganizationId);
  }
  if (!profile && auth?.kind === "shared" && auth?.user?.student_id_code) {
    profile = await getStudentProfileByCode(env, auth.user.student_id_code, resolvedOrganizationId);
  }
  return profile ? publicStudentProfile(profile) : null;
}

async function applyStudentProfileToSubmissionPayload(env, auth, payload, organizationId = "") {
  if (!payload || typeof payload !== "object") return payload;
  const profile = await getLinkedPublicProfileForAuth(env, auth, organizationId).catch(() => null);
  if (!profile) return payload;
  const loginEmail = normalizeEmail(auth?.user?.email || payload.loginEmail || payload.studentEmail || "");
  const fullName = profile.fullName || oneLine(payload.studentFullName || "");
  payload.studentProfileId = profile.id || payload.studentProfileId || "";
  payload.studentIdCode = profile.studentIdCode || payload.studentIdCode || "";
  payload.classroomId = profile.classroomId || payload.classroomId || "";
  payload.classroomName = profile.classroomName || payload.classroomName || "";
  payload.officialEmail = profile.officialEmail || payload.officialEmail || "";
  payload.loginEmail = loginEmail || payload.loginEmail || "";
  payload.studentFullName = fullName || payload.studentFullName || "";
  // Apps Script result emails use studentEmail. For linked classroom students, send to the teacher-preassigned official email.
  payload.studentEmail = profile.officialEmail || normalizeEmail(payload.studentEmail || loginEmail);
  if (payload.writing && typeof payload.writing === "object") {
    payload.writing.studentFullName = payload.studentFullName;
    payload.writing.studentProfileId = payload.studentProfileId;
    payload.writing.studentIdCode = payload.studentIdCode;
    payload.writing.classroomId = payload.classroomId;
    payload.writing.classroomName = payload.classroomName;
    payload.writing.officialEmail = payload.officialEmail;
  }
  return payload;
}

async function handleSharedStudentSetup(request, env) {
  if (request.method !== "POST") {
    return json(405, { ok: false, error: "Method not allowed." });
  }

  const auth = await authenticateUser(request, env);
  if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

  const email = normalizeEmail(auth?.user?.email || "");
  if (!email) return json(401, { ok: false, error: "Missing student email." });

  const payload = await request.json().catch(() => null);
  const firstName = oneLine(payload?.firstName || "");
  const lastName = oneLine(payload?.lastName || "");
  const password = String(payload?.password || "");

  if (!firstName || !lastName) {
    return json(400, { ok: false, error: "First name and surname are required." });
  }
  if (!password || password.length < 6) {
    return json(400, { ok: false, error: "Choose a password with at least 6 characters." });
  }

  const fullName = `${firstName} ${lastName}`.replace(/\s+/g, " ").trim();
  const salt = generateStudentPasswordSalt();
  const passwordHash = await hashStudentPassword(email, password, salt);
  const current = (await readJsonKv(env.STUDENT_REGISTRY, `student:${email}`)) || {};
  const methods = {
    ...(current.methods && typeof current.methods === "object" ? current.methods : {}),
    "shared-password": true,
  };
  const next = {
    ...current,
    email,
    organizationId: auth.organizationId || current.organizationId || getPrimaryOrganizationId(env),
    fullName,
    firstName,
    lastName,
    methods,
    lastProvider: "shared-password",
    passwordSalt: salt,
    passwordHash,
    passwordChangedAt: new Date().toISOString(),
    setupCompleted: true,
    lastSeenAt: new Date().toISOString(),
    firstSeenAt: current.firstSeenAt || new Date().toISOString(),
  };

  await writeJsonKv(env.STUDENT_REGISTRY, `student:${email}`, next);

  const token = await issueSharedStudentToken(email, env, {
    mode: "student",
    organizationId: auth.organizationId,
  });
  const user = buildSharedStudentUser(email, {
    fullName,
    firstName,
    lastName,
    setupCompleted: true,
    organizationId: auth.organizationId,
  });

  return json(200, {
    ok: true,
    token,
    user,
    setupCompleted: true,
    requiresSetup: false,
    message: "Your student password is ready.",
  });
}

async function handleTestPasswordVerify(request, env) {
  if (request.method !== "POST") {
    return json(405, { ok: false, error: "Method not allowed." });
  }

  const configuredPassword = String(env.TEST_ENTRY_PASSWORD || "").trim();
  if (!configuredPassword) {
    return json(503, { ok: false, error: "Test password is not configured yet." });
  }

  const payload = await request.json().catch(() => null);
  const password = String(payload?.password || "").trim();

  if (!password) {
    return json(400, { ok: false, error: "Please enter the test password." });
  }

  if (password === configuredPassword) {
    return json(200, { ok: true });
  }

  const limitKey = `rate:test-password:${buildRateLimitScope(request, "", "test-password")}`;
  const rate = await consumeRateLimit(env, limitKey, {
    limit: 8,
    windowMs: 10 * 60 * 1000,
  });
  if (!rate.allowed) {
    await logSecurityEvent(env, request, "test_password_rate_limited", {});
    return json(429, {
      ok: false,
      error: "Too many password attempts. Please wait a few minutes and try again.",
    });
  }

  await logSecurityEvent(env, request, "test_password_wrong", {});
  return json(401, { ok: false, error: "Wrong password. Please try again." });
}

async function handleContactApi(request, env) {
  if (request.method !== "POST") {
    return json(405, { ok: false, error: "Method not allowed." });
  }

  const payload = await request.json().catch(() => null);
  const fullName = oneLine(payload?.fullName);
  const email = oneLine(payload?.email).toLowerCase();
  const phone = oneLine(payload?.phone);
  const category = oneLine(payload?.category || "General contact");
  const message = normalizeMessage(payload?.message);

  if (!fullName) return json(400, { ok: false, error: "Full name is required." });
  if (!isValidEmail(email)) return json(400, { ok: false, error: "A valid email address is required." });
  if (!phone) return json(400, { ok: false, error: "Phone number is required." });
  if (!message) return json(400, { ok: false, error: "Please describe your question or problem." });
  if (!env.CONTACT_EMAIL || typeof env.CONTACT_EMAIL.send !== "function") {
    return json(503, { ok: false, error: "Contact email is not configured yet." });
  }

  const submittedAt = new Date().toISOString();
  const subject = `[IELTS Mock Contact] ${category}`;
  const body = [
    "A new contact form submission was sent from ieltsmock.org.",
    "",
    `Submitted at: ${submittedAt}`,
    `Category: ${category}`,
    `Full name: ${fullName}`,
    `Email: ${email}`,
    `Phone: ${phone}`,
    "",
    "Message:",
    message,
  ].join("\n");

  const rawEmail = [
    'From: IELTS Mock Contact <no-reply@ieltsmock.org>',
    `Reply-To: ${email}`,
    "To: info@ieltsmock.org",
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "",
    body,
  ].join("\r\n");

  const mail = new EmailMessage("no-reply@ieltsmock.org", undefined, rawEmail);
  try {
    await env.CONTACT_EMAIL.send(mail);
  } catch (error) {
    return json(502, { ok: false, error: error?.message || "Could not send your message right now." });
  }

  return json(200, { ok: true, message: "Your message has been sent to IELTS Mock support." });
}

async function handleImportedExamAdmin(request, env, url, action) {
  const auth = await authenticateAdmin(request, env);
  if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
  const organizationId = getActorOrganizationId(auth) || DEFAULT_PRIMARY_ORGANIZATION_ID;
  const actorEmail = oneLine(auth?.user?.email || "");
  const table = "/rest/v1/imported_exams";
  const listColumns = "test_id,title,skill,module,status,source_name,source_hash,rights_confirmed,validation,created_at,updated_at,published_at";

  if (request.method === "GET" && action === "importedExamList") {
    // Opening the list only hands out numbers; answers go to the sheet on publish, on edit, or via "Send answers to sheet".
    await ensureImportedTestNumbers(env, request, "", { push: false }).catch((error) => console.warn("[imported-numbers]", error?.message || error));
    const res = await supabaseServiceRequest(env, table, {
      query: { select: listColumns, organization_id: `eq.${organizationId}`, order: "updated_at.desc", limit: "1000" },
    });
    if (!res.ok) return json(500, { ok: false, error: res.error });
    return json(200, { ok: true, exams: res.data || [] });
  }

  if (request.method === "GET" && action === "importedExamGet") {
    const testId = oneLine(url.searchParams.get("testId") || "").toLowerCase();
    const res = await supabaseServiceRequest(env, table, {
      query: { select: "*", organization_id: `eq.${organizationId}`, test_id: `eq.${testId}`, limit: "1" },
    });
    if (!res.ok) return json(500, { ok: false, error: res.error });
    if (!res.data?.[0]) return json(404, { ok: false, error: "Imported exam not found." });
    return json(200, { ok: true, exam: res.data[0] });
  }

  if (request.method !== "POST") return json(405, { ok: false, error: "Method not allowed." });

  if (action === "importedExamMediaUpload") {
    const types = { "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/x-wav": "wav", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
    const contentType = oneLine(request.headers.get("content-type") || "").split(";")[0].toLowerCase();
    const ext = types[contentType];
    if (!ext) return json(415, { ok: false, error: "Only MP3, M4A, WAV, PNG, JPG, WEBP or GIF files can be uploaded." });
    const body = await request.arrayBuffer();
    if (!body.byteLength || body.byteLength > 60 * 1024 * 1024) return json(413, { ok: false, error: "File is empty or larger than 60 MB." });
    const base = String(env?.SUPABASE_URL || "").replace(/\/$/, "");
    const key = getSupabaseServiceKey(env);
    if (!base || !key) return json(503, { ok: false, error: "Storage is not configured." });
    const objectPath = `${organizationId}/${crypto.randomUUID()}.${ext}`;
    const up = await fetch(`${base}/storage/v1/object/exam-media/${objectPath}`, {
      method: "POST",
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": contentType, "x-upsert": "false" },
      body,
    }).catch(() => null);
    if (!up || !up.ok) return json(502, { ok: false, error: "Upload failed. Check that the exam-media storage bucket exists." });
    return json(200, { ok: true, url: `${base}/storage/v1/object/public/exam-media/${objectPath}`, bytes: body.byteLength });
  }

  const payload = await request.json().catch(() => null);
  if (!payload || typeof payload !== "object") return json(400, { ok: false, error: "Invalid JSON body." });

  if (action === "importedExamCheckMedia") {
    const urls = (Array.isArray(payload.urls) ? payload.urls : []).slice(0, 20).map((u) => oneLine(u));
    const results = await Promise.all(
      urls.map(async (u) => {
        let parsed = null;
        try { parsed = new URL(u); } catch { /* invalid */ }
        if (!parsed || parsed.protocol !== "https:" || /^(localhost|.*\.(local|internal))$/i.test(parsed.hostname) || /^[\d.]+$|^\[/.test(parsed.hostname)) {
          return { url: u, ok: false, status: 0, error: "Only public https:// URLs can be checked." };
        }
        const res = await fetch(parsed.toString(), { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(8000) }).catch(() => null);
        return { url: u, ok: !!res && res.ok, status: res ? res.status : 0, type: res ? res.headers.get("content-type") || "" : "" };
      })
    );
    return json(200, { ok: true, results });
  }

  if (action === "importedExamSave") {
    const sourceHash = oneLine(payload.sourceHash || "").toLowerCase();
    if (!/^[a-f0-9]{16,64}$/.test(sourceHash)) return json(400, { ok: false, error: "sourceHash must be a hex digest." });
    const exam = {
      skill: oneLine(payload.skill || "").toLowerCase(),
      title: oneLine(payload.title || "").slice(0, 200),
      content: sanitizeImportedContent(payload.content),
      answerKeys: oneLine(payload.skill || "").toLowerCase() === "full" ? normalizeFullAnswerKeys(payload.answerKeys) : normalizeAnswerKeys(payload.answerKeys),
      expectedQuestions: Number(payload.expectedQuestions) || 40,
    };
    if (!["reading", "listening", "full"].includes(exam.skill)) return json(400, { ok: false, error: "Skill must be reading, listening or full." });
    const validation = validateImportedExam(exam);
    if (!exam.skill || !exam.title || !exam.content) {
      return json(400, { ok: false, error: validation.errors.join(" ") || "Invalid exam.", validation });
    }
    const existing = await supabaseServiceRequest(env, table, {
      query: { select: "test_id,status,validation", organization_id: `eq.${organizationId}`, source_hash: `eq.${sourceHash}`, limit: "1" },
    });
    if (!existing.ok) return json(500, { ok: false, error: existing.error });
    const found = existing.data?.[0];
    const row = {
      title: exam.title,
      skill: exam.skill,
      module: payload.module === "general" ? "general" : "academic",
      content: exam.content,
      answer_keys: exam.answerKeys,
      media: Array.isArray(payload.media) ? payload.media.slice(0, 500) : [],
      validation: { ...validation, converterVersion: Number(payload.converterVersion) || 0 },
      source_name: oneLine(payload.sourceName || "").slice(0, 300),
      updated_at: new Date().toISOString(),
    };
    if (found) {
      if (found.status === "published" && !payload.replacePublished) {
        return json(409, { ok: false, published: true, error: "This exam is already published. Replace it to unpublish it and save this version as a draft.", testId: found.test_id });
      }
      if (found.status !== "published" && !payload.overwriteDraft) {
        return json(409, { ok: false, duplicate: true, testId: found.test_id, error: "A draft of this file already exists." });
      }
      const res = await supabaseServiceRequest(env, table, {
        method: "PATCH",
        query: { organization_id: `eq.${organizationId}`, test_id: `eq.${found.test_id}` },
        body: { ...row, validation: withTestNumber(row.validation, found.validation), status: "draft", rights_confirmed: false, published_at: null },
        headers: { Prefer: "return=minimal" },
      });
      if (!res.ok) return json(500, { ok: false, error: res.error });
      invalidateImportedExamCache();
      return json(200, { ok: true, testId: found.test_id, validation, replaced: found.status === "published" });
    }
    const testId = makeImportedTestId(exam.skill, exam.title, sourceHash);
    const res = await supabaseServiceRequest(env, table, {
      method: "POST",
      body: { ...row, test_id: testId, organization_id: organizationId, status: "draft", source_hash: sourceHash, created_by: actorEmail },
      headers: { Prefer: "return=minimal" },
    });
    if (!res.ok) {
      const outdated = /skill_check|violates check constraint/i.test(String(res.error || ""));
      return json(500, { ok: false, error: outdated ? "The database needs the latest imported_exams.sql (full exams). Run it in Supabase, then save again." : res.error });
    }
    return json(200, { ok: true, testId, validation });
  }

  const testId = oneLine(payload.testId || "").toLowerCase();
  if (!isImportedTestId(testId)) return json(400, { ok: false, error: "Not an imported exam id." });
  const scope = { organization_id: `eq.${organizationId}`, test_id: `eq.${testId}` };

  if (action === "importedExamRename") {
    const title = oneLine(payload.title || "").slice(0, 200);
    if (!title) return json(400, { ok: false, error: "Give the exam a title." });
    const res = await supabaseServiceRequest(env, table, { method: "PATCH", query: scope, body: { title, updated_at: new Date().toISOString() }, headers: { Prefer: "return=minimal" } });
    if (!res.ok) return json(500, { ok: false, error: res.error });
    invalidateImportedExamCache();
    return json(200, { ok: true, testId, title });
  }

  if (action === "importedExamUpdate") {
    const cur = await supabaseServiceRequest(env, table, { query: { select: "skill,status,validation,title", ...scope, limit: "1" } });
    const row = cur.data?.[0];
    if (!row) return json(404, { ok: false, error: "Imported exam not found." });
    const next = {
      skill: row.skill,
      title: oneLine(payload.title || row.title).slice(0, 200),
      content: sanitizeImportedContent(payload.content),
      answerKeys: row.skill === "full" ? normalizeFullAnswerKeys(payload.answerKeys) : normalizeAnswerKeys(payload.answerKeys),
    };
    if (!next.content || typeof next.content !== "object") return json(400, { ok: false, error: "Missing content." });
    const validation = validateImportedExam(next);
    if (row.status === "published" && !validation.ok) {
      return json(422, { ok: false, error: "This exam is live, so changes that would break it are not saved. Fix: " + validation.errors.join(" "), validation });
    }
    const res = await supabaseServiceRequest(env, table, {
      method: "PATCH",
      query: scope,
      body: { title: next.title, content: next.content, answer_keys: next.answerKeys, validation: withTestNumber({ ...validation, converterVersion: Number(row.validation?.converterVersion) || 0 }, row.validation), updated_at: new Date().toISOString() },
      headers: { Prefer: "return=minimal" },
    });
    if (!res.ok) return json(500, { ok: false, error: res.error });
    invalidateImportedExamCache();
    // A live exam's corrected answers must reach the Answer Key sheet too.
    let answerKeySheet = null;
    const number = getImportedTestNumber(row);
    if (row.status === "published" && number) {
      answerKeySheet = await pushImportedAnswerKeysToSheet(env, request, number, { skill: row.skill, answer_keys: next.answerKeys }).catch((error) => ({ ok: false, error: error?.message || String(error) }));
    }
    return json(200, { ok: true, testId, validation, status: row.status, testNumber: number, answerKeySheet });
  }

  if (action === "importedExamPublish") {
    if (payload.rightsConfirmed !== true) {
      return json(400, { ok: false, error: "Confirm you have the right to reuse this content before publishing." });
    }
    const cur = await supabaseServiceRequest(env, table, { query: { select: "*", ...scope, limit: "1" } });
    const row = cur.data?.[0];
    if (!row) return json(404, { ok: false, error: "Imported exam not found." });
    const validation = validateImportedExam({ skill: row.skill, title: row.title, content: row.content, answerKeys: row.answer_keys });
    if (!validation.ok) return json(422, { ok: false, error: "Fix the blocking errors first.", validation });
    const res = await supabaseServiceRequest(env, table, {
      method: "PATCH",
      query: scope,
      body: { status: "published", rights_confirmed: true, published_by: actorEmail, published_at: new Date().toISOString(), validation: withTestNumber({ ...validation, converterVersion: Number(row.validation?.converterVersion) || 0 }, row.validation) },
      headers: { Prefer: "return=minimal" },
    });
    if (!res.ok) return json(500, { ok: false, error: res.error });
    invalidateImportedExamCache();
    const numbering = await ensureImportedTestNumbers(env, request, testId).catch((error) => ({ error: error?.message || String(error) }));
    return json(200, { ok: true, testId, validation, testNumber: numbering?.testNumbers?.[testId] || getImportedTestNumber(row), answerKeySheet: numbering?.sheet?.[testId] || null });
  }

  if (action === "importedExamSyncAnswerKeys") {
    const result = await ensureImportedTestNumbers(env, request, "*");
    return json(200, { ok: true, ...result });
  }

  if (action === "importedExamUnpublish" || action === "importedExamDelete") {
    const isDelete = action === "importedExamDelete";
    let deletedRow = null;
    if (isDelete) {
      const cur = await supabaseServiceRequest(env, table, { query: { select: "status,skill,validation", ...scope, limit: "1" } });
      if (cur.data?.[0]?.status === "published") {
        return json(409, { ok: false, error: "Unpublish before deleting." });
      }
      deletedRow = cur.data?.[0] || null;
    }
    const res = await supabaseServiceRequest(env, table, {
      method: isDelete ? "DELETE" : "PATCH",
      query: scope,
      ...(isDelete ? {} : { body: { status: "draft", updated_at: new Date().toISOString() } }),
      headers: { Prefer: "return=minimal" },
    });
    if (!res.ok) return json(500, { ok: false, error: res.error });
    invalidateImportedExamCache();
    // A deleted exam's answers must not stay in the Answer Key sheet. Its number is not reused.
    let answerKeySheet = null;
    const deletedNumber = getImportedTestNumber(deletedRow);
    if (isDelete && deletedNumber) {
      answerKeySheet = await clearImportedAnswerKeysInSheet(env, request, deletedNumber, deletedRow.skill).catch((error) => ({ ok: false, error: error?.message || String(error) }));
    }
    return json(200, { ok: true, testId, answerKeySheet, testNumber: deletedNumber });
  }

  return json(404, { ok: false, error: "Unknown imported exam action." });
}

// ---------- Imported exam numbering (24, 25, ... after the built-in tests) ----------
const BUILTIN_TEST_COUNT = Math.max(0, ...Object.keys(OBJECTIVE_ANSWER_KEYS || {}).map((key) => Number(String(key).replace(/\D/g, "")) || 0));

function withTestNumber(nextValidation, previousValidation) {
  const n = Number(previousValidation?.testNumber);
  return Number.isInteger(n) && n > 0 ? { ...(nextValidation || {}), testNumber: n } : (nextValidation || {});
}

function importedSkillKeyArray(row, skill) {
  const source = row?.skill === "full" ? row?.answer_keys?.[skill] : (row?.skill === skill ? row?.answer_keys : null);
  if (!source || typeof source !== "object") return null;
  return Array.from({ length: 40 }, (_, i) => String(source[String(i + 1)] ?? source[i + 1] ?? "").trim());
}

// Writes an imported exam's answers into its Answer Key sheet columns, exactly where a built-in test's live.
async function pushImportedAnswerKeysToSheet(env, request, testNumber, row, explicit = null) {
  const backend = String(env.ADMIN_BACKEND_URL || "").trim();
  if (!backend) return { ok: false, error: "ADMIN_BACKEND_URL is not configured." };
  const bodyText = JSON.stringify({
    action: "upsertAnswerKeyColumns",
    testNumber,
    listening: explicit ? explicit.listening : importedSkillKeyArray(row, "listening"),
    reading: explicit ? explicit.reading : importedSkillKeyArray(row, "reading"),
  });
  const backendUrl = new URL(backend);
  backendUrl.searchParams.set("action", "upsertAnswerKeyColumns");
  const signedUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "POST", bodyText, env);
  const synthetic = new Request("https://worker.local/api/admin?action=upsertAnswerKeyColumns", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
  });
  const upstream = await fetch(signedUrl, {
    method: "POST",
    headers: await buildAppsScriptHeaders(request || synthetic, env, signedUrl, bodyText),
    body: bodyText,
  });
  const text = await upstream.text().catch(() => "");
  let data = null;
  try { data = JSON.parse(text); } catch (e) {}
  if (!upstream.ok || data?.ok !== true) {
    return { ok: false, error: data?.error || `Apps Script did not accept the answer key (HTTP ${upstream.status}). Deploy the latest Apps Script.` };
  }
  return { ok: true, columns: data.columns || null };
}

// Empties the sheet columns of a deleted imported exam (only the skills it had).
async function clearImportedAnswerKeysInSheet(env, request, testNumber, skill) {
  const blank = Array.from({ length: 40 }, () => "");
  return pushImportedAnswerKeysToSheet(env, request, testNumber, null, {
    listening: skill === "full" || skill === "listening" ? blank : null,
    reading: skill === "full" || skill === "reading" ? blank : null,
  });
}

const IMPORTED_NUMBER_HIGH_WATER_KEY = "imported_exam_last_test_number";

// Gives every published imported exam a test number and keeps its answers in the sheet.
// New numbers go to full exams first, then single-skill exams, each oldest first.
// pushFor: a test id to (re)send to the sheet, "*" for all numbered published exams, or "" for new ones only.
async function ensureImportedTestNumbers(env, request, pushFor = "", options = {}) {
  const res = await supabaseServiceRequest(env, "/rest/v1/imported_exams", {
    query: { select: "test_id,skill,status,answer_keys,validation,created_at,organization_id", limit: "2000" },
  });
  if (!res.ok) throw new Error(res.error || "Could not load imported exams.");
  const rows = Array.isArray(res.data) ? res.data : [];
  // Never hand out a number twice, even after the exam that had it was deleted.
  const highWater = Number(await env?.STUDENT_REGISTRY?.get(IMPORTED_NUMBER_HIGH_WATER_KEY).catch(() => null)) || 0;
  let next = Math.max(BUILTIN_TEST_COUNT, highWater, ...rows.map((row) => getImportedTestNumber(row) || 0)) + 1;
  const waiting = rows
    .filter((row) => row.status === "published" && !getImportedTestNumber(row) && row.skill !== "writing")
    .sort((a, b) => (a.skill === "full" ? 0 : 1) - (b.skill === "full" ? 0 : 1) || String(a.created_at || "").localeCompare(String(b.created_at || "")));
  const testNumbers = {};
  const assigned = new Set();
  for (const row of waiting) {
    const number = next++;
    const validation = { ...(row.validation || {}), testNumber: number };
    const patch = await supabaseServiceRequest(env, "/rest/v1/imported_exams", {
      method: "PATCH",
      query: { test_id: `eq.${row.test_id}`, organization_id: `eq.${row.organization_id}` },
      body: { validation },
      headers: { Prefer: "return=minimal" },
    });
    if (!patch.ok) throw new Error(patch.error || "Could not save the test number.");
    row.validation = validation;
    assigned.add(row.test_id);
  }
  rows.forEach((row) => { const n = getImportedTestNumber(row); if (n) testNumbers[row.test_id] = n; });
  const sheet = {};
  for (const row of options.push === false ? [] : rows) {
    const number = getImportedTestNumber(row);
    if (!number || row.status !== "published") continue;
    if (!(assigned.has(row.test_id) || pushFor === "*" || pushFor === row.test_id)) continue;
    sheet[row.test_id] = await pushImportedAnswerKeysToSheet(env, request, number, row).catch((error) => ({ ok: false, error: error?.message || String(error) }));
  }
  const used = Math.max(highWater, ...rows.map((row) => getImportedTestNumber(row) || 0));
  if (used > highWater && env?.STUDENT_REGISTRY) await env.STUDENT_REGISTRY.put(IMPORTED_NUMBER_HIGH_WATER_KEY, String(used)).catch(() => null);
  if (assigned.size) invalidateImportedExamCache();
  return { testNumbers, assigned: Array.from(assigned), sheet };
}

async function handleAdminApi(request, env, ctx = null) {
  const url = new URL(request.url);
  const action = String(url.searchParams.get("action") || "").trim();
  if (action.startsWith("importedExam")) return handleImportedExamAdmin(request, env, url, action);
  if (request.method === "GET" && action === "session") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error, authorized: false });
    return json(200, {
      ok: true,
      authorized: true,
      email: auth.user.email || "",
      role: auth.role || "super_admin",
      organizationId: getActorOrganizationId(auth),
      tenant: auth.tenant || resolveTenantContext(request, env),
      isSuperAdmin: auth.isSuperAdmin === true,
    });
  }

  if (request.method === "GET" && action === "tenantBootstrap") {
    const tenant = resolveTenantContext(request, env);
    return json(200, {
      ok: true,
      tenant,
    });
  }

  if (request.method === "GET" && action === "listRecentQuestions") {
    const tenant = resolveTenantContext(request, env);
    const organizationId = normalizeOrganizationId(tenant.organizationId || "ieltsmock");
    const res = await supabaseServiceRequest(env, "/rest/v1/recent_questions", {
      query: {
        select: "id,module,test_type,country,exam_date,question_text,difficulty,created_at",
        organization_id: `eq.${organizationId}`,
        status: "eq.approved",
        order: "created_at.desc",
        limit: "100",
      },
    });
    if (!res.ok) return json(200, { ok: true, posts: [] });
    return json(200, { ok: true, posts: Array.isArray(res.data) ? res.data : [] });
  }

  if (request.method === "POST" && action === "submitRecentQuestion") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const tenant = resolveTenantContext(request, env);
    const organizationId = normalizeOrganizationId(tenant.organizationId || "ieltsmock");
    let body;
    try { body = await request.json(); } catch (e) { return json(400, { ok: false, error: "Invalid JSON body." }); }
    const question_text = oneLine(body?.question_text || "").slice(0, 2000);
    const module = oneLine(body?.module || "").slice(0, 64);
    const test_type = oneLine(body?.test_type || "Academic").slice(0, 32);
    const country = oneLine(body?.country || "").slice(0, 64);
    const exam_date = oneLine(body?.exam_date || "").slice(0, 16);
    const difficulty = Math.min(5, Math.max(1, parseInt(body?.difficulty || 3, 10) || 3));
    if (!question_text || !module) return json(400, { ok: false, error: "question_text and module are required." });
    const res = await supabaseServiceRequest(env, "/rest/v1/recent_questions", {
      method: "POST",
      body: JSON.stringify({
        organization_id: organizationId,
        submitted_by: auth.user.email || "",
        question_text,
        module,
        test_type,
        country: country || null,
        exam_date: exam_date || null,
        difficulty,
        status: "pending",
      }),
    });
    if (!res.ok) return json(500, { ok: false, error: "Could not save your submission. Please try again." });
    return json(200, { ok: true });
  }

  if (request.method === "GET" && action === "classroomStudents") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminClassroomStudents(request, env, auth);
  }

  if (request.method === "GET" && action === "classroomProgress") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminClassroomProgress(request, env, auth);
  }

  if (request.method === "GET" && action === "classroomCoverage") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminClassroomCoverage(request, env, auth);
  }

  if (request.method === "GET" && action === "questionAnalytics") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminQuestionAnalytics(request, env, auth);
  }

  if (request.method === "POST" && (action === "checkSheetAnswerKeys" || action === "resolveSheetConflict")) {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    if (!auth.isSuperAdmin && getActorOrganizationId(auth) !== getPrimaryOrganizationId(env)) {
      return json(403, { ok: false, error: "Only the main site's admins can do this." });
    }
    if (action === "checkSheetAnswerKeys") {
      const result = await checkSheetAnswerKeys(env);
      return json(result.ok ? 200 : 502, result);
    }
    return handleAdminResolveSheetConflict(request, env);
  }

  if (request.method === "POST" && action === "recountPracticeScores") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    if (!auth.isSuperAdmin && getActorOrganizationId(auth) !== getPrimaryOrganizationId(env)) {
      return json(403, { ok: false, error: "Only the main site's admins can recount practice scores." });
    }
    return handleAdminRecountPracticeScores(request, env, auth);
  }

  if (request.method === "POST" && (action === "undoObjectiveRecount" || action === "pushAnswerKeysToSheet")) {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    if (!auth.isSuperAdmin && getActorOrganizationId(auth) !== getPrimaryOrganizationId(env)) {
      return json(403, { ok: false, error: "Only the main site's admins can do this." });
    }
    return action === "undoObjectiveRecount" ? handleAdminUndoObjectiveRecount(request, env) : handleAdminPushAnswerKeysToSheet(request, env);
  }

  if (request.method === "POST" && action === "exportObjectiveResponses") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    if (!auth.isSuperAdmin && getActorOrganizationId(auth) !== getPrimaryOrganizationId(env)) {
      return json(403, { ok: false, error: "Only the main site's admins can export responses." });
    }
    return handleAdminExportObjectiveResponses(env, auth);
  }

  if (request.method === "POST" && action === "recountObjectiveScores") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    if (!auth.isSuperAdmin && getActorOrganizationId(auth) !== getPrimaryOrganizationId(env)) {
      return json(403, { ok: false, error: "Only the main site's admins can recount scores." });
    }
    return handleAdminRecountObjectiveScores(request, env);
  }

  if (request.method === "POST" && action === "answerKeyFix") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminAnswerKeyFix(request, env, auth);
  }

  if (request.method === "GET" && action === "submissionSyncMonitor") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminSubmissionSyncMonitor(request, env, auth);
  }

  if (request.method === "POST" && action === "resyncSubmission") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminResyncSubmission(request, env, auth);
  }

  if (request.method === "POST" && action === "resendSubmissionToSheet") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminResendSubmissionToSheet(request, env, auth);
  }

  if (request.method === "POST" && action === "retrySubmissionProcessing") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminRetrySubmissionProcessing(request, env, auth);
  }

  if (request.method === "GET" && action === "submissionRaw") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminSubmissionRaw(request, env, auth);
  }

  if (request.method === "POST" && action === "markSubmissionReviewed") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminMarkSubmissionReviewed(request, env, auth);
  }

  if (request.method === "GET" && action === "classroomStudentProgress") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminClassroomStudentProgress(request, env, auth);
  }

  if (request.method === "POST" && action === "backfillStudentHistory") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminBackfillStudentHistory(request, env, auth);
  }

  if (request.method === "POST" && action === "saveClassroom") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminSaveClassroom(request, env, auth);
  }

  if (request.method === "POST" && action === "saveStudentProfile") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminSaveStudentProfile(request, env, auth);
  }

  if (request.method === "POST" && action === "assignStudentCodeFromResult") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminAssignStudentCodeFromResult(request, env, auth);
  }

  if (request.method === "POST" && action === "updateStudentClassroom") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminUpdateStudentClassroom(request, env, auth);
  }

  if (request.method === "POST" && action === "resetStudentProfileLink") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminResetStudentProfileLink(request, env, auth);
  }

  if (request.method === "GET" && action === "results") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    if (!auth.isSuperAdmin) {
      return json(403, { ok: false, error: "Tenant admins must use the filtered results summary flow." });
    }

    const backendUrl = new URL(env.ADMIN_BACKEND_URL);
    backendUrl.searchParams.set("action", "results");
    backendUrl.searchParams.set("t", String(Date.now()));
    return proxy(request, backendUrl.toString(), env);
  }

  if (request.method === "GET" && action === "resultsSummary") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const forceRefresh = url.searchParams.get("refresh") === "1";

    const search = normalizeMatchString(url.searchParams.get("q") || "");
    const examFilter = oneLine(url.searchParams.get("examId") || "");
    const monthFilter = oneLine(url.searchParams.get("month") || "");
    const yearFilter = oneLine(url.searchParams.get("year") || "");
    const sortValue = oneLine(url.searchParams.get("sort") || "submittedAt_desc");
    const limitValue = Number(url.searchParams.get("limit") || 0);

    let summaries;
    try {
      summaries = await getAdminResultsSummary(env, {
        forceRefresh,
        actor: auth,
      });
    } catch (error) {
      const staleSummaries = getAnyCachedAdminResultsSummary(auth?.isSuperAdmin ? "all:super" : `all:${getActorOrganizationId(auth) || "public"}`);
      if (staleSummaries?.length) {
        summaries = staleSummaries;
      } else {
        return json(502, { ok: false, error: error?.message || "Could not load admin results summary." });
      }
    }
    let rows = summaries.filter((row) => !isPracticeExamId(row?.examId));

    if (search) {
      rows = rows.filter((row) => {
        const hay = [row.studentFullName, row.reason, row.examId]
          .map((value) => normalizeMatchString(value || ""))
          .join(" ");
        return hay.includes(search);
      });
    }

    if (examFilter) {
      rows = rows.filter((row) => String(row.examId || "") === examFilter);
    }

    if (monthFilter || yearFilter) {
      rows = rows.filter((row) => {
        const d = new Date(row?.submittedAt || 0);
        if (Number.isNaN(d.getTime())) return false;
        const rowMonth = String(d.getMonth() + 1).padStart(2, "0");
        const rowYear = String(d.getFullYear());
        if (monthFilter && rowMonth !== monthFilter) return false;
        if (yearFilter && rowYear !== yearFilter) return false;
        return true;
      });
    }

    const [field, direction] = String(sortValue || "submittedAt_desc").split("_");
    rows.sort((a, b) => compareAdminSummaryRows(a, b, field, direction));

    if (Number.isFinite(limitValue) && limitValue > 0) {
      rows = rows.slice(0, limitValue);
    }

    return json(200, {
      ok: true,
      results: rows,
      total: summaries.filter((row) => !isPracticeExamId(row?.examId)).length,
      filteredTotal: rows.length,
      generatedAt: new Date().toISOString(),
    }, {
      "Cache-Control": "private, no-store"
    });
  }

  if (request.method === "GET" && action === "practiceResultsSummary") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const rows = await getPracticeResultsSummary(env, {
      forceRefresh: url.searchParams.get("refresh") === "1",
      actor: auth,
    });
    return json(200, {
      ok: true,
      results: rows,
      total: rows.length,
      filteredTotal: rows.length,
      generatedAt: new Date().toISOString(),
    });
  }

  if (request.method === "GET" && action === "resultDetail") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const submissionLookup = {
      submittedAt: oneLine(url.searchParams.get("submittedAt") || ""),
      studentFullName: oneLine(url.searchParams.get("studentFullName") || ""),
      examId: oneLine(url.searchParams.get("examId") || ""),
      reason: oneLine(url.searchParams.get("reason") || ""),
    };
    const submissionOrganizationId = await inferSubmissionOrganizationId(env, submissionLookup, getActorOrganizationId(auth));
    if (!canActorAccessOrganization(auth, submissionOrganizationId)) {
      return json(403, { ok: false, error: "This result does not belong to the current tenant." });
    }

    const backendUrl = new URL(env.ADMIN_BACKEND_URL);
    backendUrl.searchParams.set("action", "studentResult");
    backendUrl.searchParams.set("submittedAt", submissionLookup.submittedAt);
    backendUrl.searchParams.set("studentFullName", submissionLookup.studentFullName);
    backendUrl.searchParams.set("examId", submissionLookup.examId);
    backendUrl.searchParams.set("reason", submissionLookup.reason);
    backendUrl.searchParams.set("t", String(Date.now()));
    const signedBackendUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "GET", "", env);
    const { data } = await fetchAppsScriptJsonWithRetry(signedBackendUrl, {
      method: "GET",
      headers: await filteredProxyHeaders(request, env, signedBackendUrl),
      retries: 2,
      timeoutMs: ADMIN_RESULT_DETAIL_FETCH_TIMEOUT_MS,
    });
    const scoreMeta = await readSubmissionScoreMeta(env, submissionLookup);
    const mergedResult = data.result ? mergeSummaryWithScoreMeta(data.result, scoreMeta) : data.result;
    if (mergedResult) {
      await persistHydratedAdminSummary(env, {
        ...submissionLookup,
        organizationId: submissionOrganizationId,
      }, mergedResult).catch(() => null);
    }
    return json(200, { ...data, result: mergedResult });
  }

  if (request.method === "GET" && action === "studentRegistry") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    if (!env.STUDENT_REGISTRY) return json(200, { ok: true, students: [] });

    const listed = await env.STUDENT_REGISTRY.list({ prefix: "student:", limit: 500 });
    const students = [];
    for (const key of listed.keys || []) {
      const value = await readJsonKv(env.STUDENT_REGISTRY, key.name);
      if (value) students.push(value);
    }
    const scopedStudents = auth.isSuperAdmin
      ? students
      : students.filter((value) => {
        const actorOrganizationId = getActorOrganizationId(auth);
        const orgs = Array.isArray(value?.organizationIds)
          ? value.organizationIds.map((entry) => normalizeOrganizationId(entry)).filter(Boolean)
          : [normalizeOrganizationId(value?.organizationId || "")].filter(Boolean);
        return orgs.includes(actorOrganizationId);
      });
    scopedStudents.sort((a, b) => Date.parse(String(b?.lastSeenAt || "")) - Date.parse(String(a?.lastSeenAt || "")));
    return json(200, { ok: true, students: scopedStudents });
  }

  if (request.method === "GET" && action === "writingSamples") {
    // Writing samples are platform content — require a signed-in user so the
    // raw Google Sheets URL in source doesn't also expose content publicly.
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

    const response = await fetch(WRITING_SHEET_CSV_URL, { method: "GET" });
    const csvText = await response.text();
    if (!response.ok || !csvText) {
      return json(response.ok ? 502 : response.status, { ok: false, error: "Could not load writing sheet." });
    }

    const samples = buildWritingSamplesFromSheet(csvText);
    return json(200, { ok: true, samples });
  }

  if (request.method === "POST" && action === "objectiveAnswerCheck") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const adminAuth = await authenticateAdmin(request, env);
    if (!adminAuth.ok) {
      await logSecurityEvent(env, request, "student_answer_check_denied", {
        email: auth?.user?.email || "",
      });
      return json(403, { ok: false, error: "Answer checking is available only in admin review tools. Students can review stored results from History after submission." });
    }

    const payload = await request.json().catch(() => null);
    const testId = oneLine(payload?.testId || "");
    const skill = oneLine(payload?.skill || "").toLowerCase();
    const revealRequested = payload?.reveal === true;
    const reveal = revealRequested;
    const answers = payload?.answers && typeof payload.answers === "object" ? payload.answers : {};
    const overrideMap = payload?.overrideMap && typeof payload.overrideMap === "object" ? payload.overrideMap : {};
    const questionNumbers = Array.isArray(payload?.questionNumbers)
      ? payload.questionNumbers.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0)
      : [];

    if (!testId || !["listening", "reading"].includes(skill) || !questionNumbers.length) {
      return json(400, { ok: false, error: "Missing grading inputs." });
    }

    const answerMap = alignGroupedObjectiveAnswerMap({
      ...buildObjectiveAnswerMap(testId, skill),
      ...sanitizeObjectiveOverrideMap(overrideMap),
    }, answers);
    const review = questionNumbers
      .sort((a, b) => a - b)
      .map((q) => {
        const correctRaw = String(answerMap[q] || "").trim();
        const studentRaw = String(answers?.[q] ?? answers?.[String(q)] ?? "").trim();
        const isCorrect = matchesObjectiveAnswer(studentRaw, correctRaw);
        return {
          q,
          student: studentRaw,
          mark: isCorrect,
          ...(reveal ? { correct: correctRaw || "—" } : {}),
        };
      });

    return json(200, {
      ok: true,
      review,
      totalCorrect: review.filter((item) => item.mark).length,
      totalQuestions: review.length,
      availableCount: Object.keys(answerMap).length,
      revealed: reveal,
    });
  }

  if (request.method === "GET" && action === "studentResult") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

    const submissionLookup = {
      submittedAt: oneLine(url.searchParams.get("submittedAt") || ""),
      studentFullName: oneLine(url.searchParams.get("studentFullName") || ""),
      examId: oneLine(url.searchParams.get("examId") || ""),
      reason: oneLine(url.searchParams.get("reason") || ""),
    };
    const owned = await authorizeStudentSubmissionAccess(submissionLookup, auth, request, env);
    if (!owned.ok) return json(owned.status, { ok: false, error: owned.error });

    const backendUrl = new URL(env.ADMIN_BACKEND_URL);
    backendUrl.search = url.search;
    const signedBackendUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "GET", "", env);
    const response = await fetch(signedBackendUrl, {
      method: "GET",
      headers: await filteredProxyHeaders(request, env, signedBackendUrl),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok !== true) {
      return json(response.ok ? 502 : response.status, { ok: false, error: data?.error || "Could not load student result." });
    }
    const scoreMeta = await readSubmissionScoreMeta(env, submissionLookup);
    const mergedResult = data.result ? mergeSummaryWithScoreMeta(data.result, scoreMeta) : data.result;
    if (mergedResult) {
      const submissionOrganizationId = await inferSubmissionOrganizationId(
        env, submissionLookup, getActorOrganizationId(auth)
      );
      await persistHydratedAdminSummary(env, {
        ...submissionLookup,
        organizationId: submissionOrganizationId,
      }, mergedResult).catch(() => null);
    }
    return json(200, { ...data, result: mergedResult });
  }

  if (request.method === "GET" && action === "studentResultBundle") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

    const submissionLookup = {
      submittedAt: oneLine(url.searchParams.get("submittedAt") || ""),
      studentFullName: oneLine(url.searchParams.get("studentFullName") || ""),
      examId: oneLine(url.searchParams.get("examId") || ""),
      reason: oneLine(url.searchParams.get("reason") || ""),
    };
    const owned = await authorizeStudentSubmissionAccess(submissionLookup, auth, request, env);
    if (!owned.ok) return json(owned.status, { ok: false, error: owned.error });

    const resultBackendUrl = new URL(env.ADMIN_BACKEND_URL);
    resultBackendUrl.search = url.search;
    resultBackendUrl.searchParams.set("action", "studentResult");
    const signedResultUrl = await buildSignedAppsScriptUrl(resultBackendUrl.toString(), "GET", "", env);

    const objectiveBackendUrl = new URL(env.ADMIN_BACKEND_URL);
    objectiveBackendUrl.search = url.search;
    objectiveBackendUrl.searchParams.set("action", "studentObjectiveDetail");
    const signedObjectiveUrl = await buildSignedAppsScriptUrl(objectiveBackendUrl.toString(), "GET", "", env);

    const [resultResponse, objectiveResponse] = await Promise.all([
      fetch(signedResultUrl, {
        method: "GET",
        headers: await filteredProxyHeaders(request, env, signedResultUrl),
      }).catch(() => null),
      fetch(signedObjectiveUrl, {
        method: "GET",
        headers: await filteredProxyHeaders(request, env, signedObjectiveUrl),
      }).catch(() => null),
    ]);

    const resultData = await resultResponse?.json?.().catch(() => null);
    if (!resultResponse?.ok || !resultData || resultData.ok !== true) {
      return json(resultResponse?.ok ? 502 : (resultResponse?.status || 502), {
        ok: false,
        error: resultData?.error || "Could not load student result bundle.",
      });
    }

    const objectiveData = await objectiveResponse?.json?.().catch(() => null);
    const scoreMeta = await readSubmissionScoreMeta(env, submissionLookup);
    const mergedResult = resultData.result ? mergeSummaryWithScoreMeta(resultData.result, scoreMeta) : resultData.result;
    const objectiveResult = objectiveResponse?.ok && objectiveData?.ok === true && objectiveData?.result
      ? objectiveData.result
      : null;

    if (objectiveResult) {
      setCachedObjectiveDetail(buildObjectiveDetailCacheKey(url.searchParams), objectiveResult);
    }

    return json(200, {
      ok: true,
      graded: resultData.graded === true,
      result: mergedResult,
      // The student sees the same marks as the admin: answer-key fixes and the admin's manual corrections.
      objective: objectiveResult
        ? applyObjectiveAnswerOverrides(applyAnswerKeyFixesToDetail(objectiveResult, submissionLookup.examId), await readObjectiveAnswerOverrides(env, submissionLookup).catch(() => null))
        : null,
    });
  }

  if (request.method === "GET" && action === "studentResultsSummary") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

    const email = normalizeEmail(auth?.user?.email || "");
    if (!email) return json(400, { ok: false, error: "Missing student email." });

  const tenant = resolveTenantContext(request, env);
  const linkedProfile = await getLinkedPublicProfileForAuth(env, auth, tenant.organizationId).catch(() => null);
  const summaries = await getAdminResultsSummary(env, {
    forceRefresh: url.searchParams.get("refresh") === "1",
    actor: { isSuperAdmin: false, organizationId: tenant.organizationId, tenant },
  });
  const fullRows = summaries.filter((row) => !isPracticeExamId(row?.examId));
  const owned = [];
  for (const row of fullRows) {
      if (await studentOwnsSubmission(row, email, env, tenant.organizationId, linkedProfile)) owned.push(row);
  }

    return json(200, {
      ok: true,
      results: owned,
      total: owned.length,
      filteredTotal: owned.length,
      generatedAt: new Date().toISOString(),
    });
  }

  if (request.method === "POST" && action === "submitPracticeObjective") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const payload = await request.json().catch(() => null);
    const saved = await savePracticeObjectiveResult(payload, auth, request, env);
    if (!saved.ok) {
      return json(saved.status || 400, { ok: false, error: saved.error || "Could not save practice result." });
    }
    return json(200, { ok: true, row: saved.row, result: saved.result });
  }

  if (request.method === "GET" && action === "submissionMeta") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

    const submissionLookup = {
      submittedAt: url.searchParams.get("submittedAt") || "",
      studentFullName: url.searchParams.get("studentFullName") || "",
      examId: url.searchParams.get("examId") || "",
      reason: url.searchParams.get("reason") || "",
    };
    const keys = buildSubmissionLookupKeys(submissionLookup, getActorOrganizationId(auth));
    if (!keys.length) return json(400, { ok: false, error: "Missing submission lookup fields." });

    let record = null;
    for (const key of keys) {
      record = await readJsonKv(env.STUDENT_REGISTRY, `submission:${key}`);
      if (record) break;
    }
    if (!record) {
      for (const key of keys) {
        const recovery = await getSubmissionRecoveryRow(env, key);
        if (!recovery) continue;
        record = {
          email: normalizeEmail(recovery.user_email || recovery.login_email || ""),
          loginEmail: normalizeEmail(recovery.login_email || recovery.user_email || ""),
          provider: oneLine(recovery.sign_in_method || "email"),
          studentFullName: oneLine(recovery.student_full_name || ""),
          examId: oneLine(recovery.exam_id || ""),
          submittedAt: oneLine(recovery.submitted_at || ""),
          reason: oneLine(recovery.reason || ""),
          organizationId: normalizeOrganizationId(recovery.organization_id || ""),
          studentProfileId: oneLine(recovery.student_profile_id || ""),
          studentIdCode: oneLine(recovery.student_id_code || ""),
          classroomId: oneLine(recovery.classroom_id || ""),
          classroomName: oneLine(recovery.classroom_name || ""),
          officialEmail: normalizeEmail(recovery.official_email || ""),
          updatedAt: oneLine(recovery.updated_at || recovery.created_at || ""),
          backupAvailable: !!recovery.final_payload,
        };
        break;
      }
    }
    const submissionOrganizationId = normalizeOrganizationId(record?.organizationId || getActorOrganizationId(auth));
    if (record && !canActorAccessOrganization(auth, submissionOrganizationId)) {
      return json(403, { ok: false, error: "This result does not belong to the current tenant." });
    }
    return json(200, { ok: true, record: record || null });
  }

  if (request.method === "POST" && action === "adminResultSpeakingScore") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const payload = await request.json().catch(() => null);
    const speakingBand = toNullableBand(payload?.speakingBand);
    const submittedAt = oneLine(payload?.submittedAt || "");
    const studentFullName = oneLine(payload?.studentFullName || "");
    const examId = oneLine(payload?.examId || "");
    const reason = oneLine(payload?.reason || "");
    if (!submittedAt || !studentFullName || !examId) {
      return json(400, { ok: false, error: "Missing result lookup fields." });
    }
    const submissionOrganizationId = await inferSubmissionOrganizationId(
      env,
      { submittedAt, studentFullName, examId, reason },
      getActorOrganizationId(auth)
    );
    if (!canActorAccessOrganization(auth, submissionOrganizationId)) {
      return json(403, { ok: false, error: "This result does not belong to the current tenant." });
    }
    const summaryLookup = { submittedAt, studentFullName, examId, reason, organizationId: submissionOrganizationId };
    const meta = await writeSubmissionScoreMeta(
      env,
      summaryLookup,
      { speakingBand, organizationId: submissionOrganizationId }
    );
    // Narrow patch — only touch speaking_band, never overwrite writing/listening bands.
    const examAttemptQuery = {
      submitted_at: `eq.${submittedAt}`,
      student_full_name: `eq.${studentFullName}`,
      exam_id: `eq.${examId}`,
    };
    if (submissionOrganizationId) examAttemptQuery.organization_id = `eq.${submissionOrganizationId}`;
    if (reason) examAttemptQuery.reason = `eq.${reason}`;
    const { overallBand } = await deriveUpdatedOverallBand(env, examAttemptQuery, { speakingBand });
    await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
      method: "PATCH",
      query: examAttemptQuery,
      body: { speaking_band: speakingBand, ...(overallBand !== null ? { overall_band: overallBand } : {}) },
    }).catch(() => null);
    try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (e) {}
    return json(200, { ok: true, speakingBand, overallBand, meta });
  }

  if (request.method === "POST" && action === "adminResultWritingScore") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const payload = await request.json().catch(() => null);
    const submittedAt = oneLine(payload?.submittedAt || "");
    const studentFullName = oneLine(payload?.studentFullName || "");
    const examId = oneLine(payload?.examId || "");
    const reason = oneLine(payload?.reason || "");
    if (!submittedAt || !studentFullName || !examId) {
      return json(400, { ok: false, error: "Missing result lookup fields." });
    }

    const submissionLookup = { submittedAt, studentFullName, examId, reason };

    // Fetch existing grade from Apps Script backend (best-effort — don't fail hard).
    const backendUrl = new URL(env.ADMIN_BACKEND_URL);
    backendUrl.searchParams.set("action", "studentResult");
    backendUrl.searchParams.set("submittedAt", submittedAt);
    backendUrl.searchParams.set("studentFullName", studentFullName);
    backendUrl.searchParams.set("examId", examId);
    backendUrl.searchParams.set("reason", reason);
    backendUrl.searchParams.set("t", String(Date.now()));
    const signedBackendUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "GET", "", env);
    const { data } = await fetchAppsScriptJsonWithRetry(signedBackendUrl, {
      method: "GET",
      headers: await filteredProxyHeaders(request, env, signedBackendUrl),
      retries: 1,
      timeoutMs: ADMIN_RESULT_DETAIL_FETCH_TIMEOUT_MS,
    }).catch(() => ({ data: null }));
    const existing = data?.result || {};

    // Admin-supplied values always win. Only fall back to the Apps Script backend
    // when the admin provided nothing (i.e. this is a pure sync call with no input).
    const adminTask1Band = toNullableBand(payload?.task1Band);
    const adminTask2Band = toNullableBand(payload?.task2Band);
    const adminFinalWritingBand = toNullableBand(payload?.finalWritingBand);
    const adminHasInput = adminTask1Band !== null || adminTask2Band !== null || adminFinalWritingBand !== null;

    const backendTask1Band = toNullableBand(existing?.task1Band);
    const backendTask2Band = toNullableBand(existing?.task2Band);
    const backendFinalWritingBand = toNullableBand(existing?.finalWritingBand);
    const backendHasWritingGrade = backendTask1Band !== null || backendTask2Band !== null || backendFinalWritingBand !== null;

    let task1Band, task2Band, finalWritingBand, syncedFromBackend;
    if (adminHasInput) {
      // Admin explicitly entered bands — use them regardless of what the backend says.
      task1Band = adminTask1Band;
      task2Band = adminTask2Band;
      finalWritingBand = adminFinalWritingBand ?? toRoundedOverallBand([task1Band, task2Band]);
      syncedFromBackend = false;
    } else if (backendHasWritingGrade) {
      // No admin input: auto-sync whatever Apps Script already graded.
      task1Band = backendTask1Band;
      task2Band = backendTask2Band;
      finalWritingBand = backendFinalWritingBand ?? toRoundedOverallBand([task1Band, task2Band]);
      syncedFromBackend = true;
    } else {
      return json(400, { ok: false, error: "Enter at least one writing band." });
    }

    // Persist to KV.
    await writeSubmissionScoreMeta(env, submissionLookup, { task1Band, task2Band, finalWritingBand }).catch(() => null);

    // Patch only writing-related columns in exam_attempts — never touch speaking_band/overall_band here.
    const submissionOrganizationId = await inferSubmissionOrganizationId(
      env,
      submissionLookup,
      getActorOrganizationId(auth)
    );
    const examAttemptQuery = {
      submitted_at: `eq.${submittedAt}`,
      student_full_name: `eq.${studentFullName}`,
      exam_id: `eq.${examId}`,
    };
    if (submissionOrganizationId) examAttemptQuery.organization_id = `eq.${submissionOrganizationId}`;
    if (reason) examAttemptQuery.reason = `eq.${reason}`;
    const { overallBand } = await deriveUpdatedOverallBand(env, examAttemptQuery, { finalWritingBand });
    await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
      method: "PATCH",
      query: examAttemptQuery,
      body: {
        task1_band: task1Band,
        task2_band: task2Band,
        final_writing_band: finalWritingBand,
        ...(overallBand !== null ? { overall_band: overallBand } : {}),
      },
    }).catch(() => null);

    try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (e) {}
    return json(200, {
      ok: true,
      task1Band,
      task2Band,
      finalWritingBand,
      overallBand,
      syncedFromBackend,
    });
  }

  if (request.method === "POST" && action === "resendExamReport") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const payload = await request.json().catch(() => null);
    const submittedAt = oneLine(payload?.submittedAt || "");
    const studentFullName = oneLine(payload?.studentFullName || "");
    const examId = oneLine(payload?.examId || "");
    const reason = oneLine(payload?.reason || "");
    const studentEmail = oneLine(payload?.studentEmail || payload?.officialEmail || payload?.loginEmail || "");
    if (!submittedAt || !studentFullName || !examId) {
      return json(400, { ok: false, error: "Missing required fields: submittedAt, studentFullName, examId." });
    }
    if (!studentEmail || !isValidEmail(studentEmail)) {
      return json(400, { ok: false, error: "Missing or invalid studentEmail." });
    }
    const emailResult = await sendExamReportEmail(env, {
      submittedAt, studentFullName, examId, reason,
      studentEmail, officialEmail: studentEmail, loginEmail: studentEmail,
    }, null).catch((err) => ({ ok: false, error: String(err) }));
    console.log("[resendExamReport]", studentFullName, emailResult.recipient || studentEmail, emailResult.ok ? "sent" : "failed:" + (emailResult.error || ""));
    return json(emailResult.ok ? 200 : 502, {
      ok: emailResult.ok,
      recipient: emailResult.recipient || studentEmail,
      error: emailResult.ok ? undefined : (emailResult.error || "Send failed"),
    });
  }

  if (request.method === "GET" && action === "objectiveDetailAdmin") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const submissionLookup = {
      submittedAt: oneLine(url.searchParams.get("submittedAt") || ""),
      studentFullName: oneLine(url.searchParams.get("studentFullName") || ""),
      examId: oneLine(url.searchParams.get("examId") || ""),
      reason: oneLine(url.searchParams.get("reason") || ""),
    };
    const submissionOrganizationId = await inferSubmissionOrganizationId(env, submissionLookup, getActorOrganizationId(auth));
    if (!canActorAccessOrganization(auth, submissionOrganizationId)) {
      return json(403, { ok: false, error: "This result does not belong to the current tenant." });
    }

    const cacheKey = buildObjectiveDetailCacheKey(url.searchParams);
    const cached = getCachedObjectiveDetail(cacheKey);
    if (cached) {
      const overrides = await readObjectiveAnswerOverrides(env, submissionLookup, submissionOrganizationId);
      return json(200, { ok: true, result: applyObjectiveAnswerOverrides(applyAnswerKeyFixesToDetail(cached, submissionLookup.examId), overrides), cached: true });
    }

    const backendUrl = new URL(env.ADMIN_BACKEND_URL);
    backendUrl.search = url.search;
    backendUrl.searchParams.set("action", "studentObjectiveDetail");
    const signedBackendUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "GET", "", env);
    const response = await fetch(signedBackendUrl, {
      method: "GET",
      headers: await filteredProxyHeaders(request, env, signedBackendUrl),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok !== true || !data.result) {
      return json(response.ok ? 502 : response.status, { ok: false, error: data?.error || "Could not load objective detail." });
    }
    setCachedObjectiveDetail(cacheKey, data.result);
    const overrides = await readObjectiveAnswerOverrides(env, submissionLookup, submissionOrganizationId);
    return json(200, { ok: true, result: applyObjectiveAnswerOverrides(applyAnswerKeyFixesToDetail(data.result, submissionLookup.examId), overrides) });
  }

  if (request.method === "POST" && action === "adminObjectiveAnswerOverride") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    return handleAdminObjectiveAnswerOverride(request, env, auth);
  }

  if (request.method === "POST" && action === "studentSessionPing") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

    const payload = await request.json().catch(() => null);
    const email = normalizeEmail(auth.user?.email || payload?.email || "");
    if (!email) return json(400, { ok: false, error: "Missing student email." });

    const tenant = resolveTenantContext(request, env);
    const provider = oneLine(payload?.provider || auth.user?.app_metadata?.provider || "email");
    const fullName = oneLine(payload?.fullName || auth.user?.user_metadata?.name || auth.user?.user_metadata?.preferred_name || deriveNameFromEmail(email));
    const record = await upsertStudentRegistry(env, {
      email,
      fullName,
      provider,
      isSharedPassword: provider === "shared-password",
      organizationId: tenant.organizationId,
    });
    return json(200, { ok: true, record });
  }

  if (request.method === "POST" && action === "recordSubmissionMeta") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

    const tenant = resolveTenantContext(request, env);
    const payload = await request.json().catch(() => null);
    const submittedAt = oneLine(payload?.submittedAt);
    const studentFullName = oneLine(payload?.studentFullName);
    const examId = oneLine(payload?.examId);
    const reason = oneLine(payload?.reason);
    const email = normalizeEmail(payload?.email || auth.user?.email || "");
    const provider = oneLine(payload?.provider || auth.user?.app_metadata?.provider || "email");
    if (!submittedAt || !studentFullName || !examId || !email) {
      return json(400, { ok: false, error: "Missing submission metadata." });
    }

    const organizationId = normalizeOrganizationId(payload?.organizationId || tenant.organizationId);
    const profile = await getLinkedPublicProfileForAuth(env, auth, organizationId).catch(() => null);
    const key = buildSubmissionMetaKeyWithOrganization({ submittedAt, studentFullName, examId, reason, organizationId });
    const record = {
      email,
      loginEmail: normalizeEmail(payload?.loginEmail || auth.user?.email || email),
      provider,
      studentFullName: profile?.fullName || studentFullName,
      examId,
      submittedAt,
      reason,
      organizationId,
      studentProfileId: profile?.id || oneLine(payload?.studentProfileId || ""),
      studentIdCode: profile?.studentIdCode || oneLine(payload?.studentIdCode || ""),
      classroomId: profile?.classroomId || oneLine(payload?.classroomId || ""),
      classroomName: profile?.classroomName || oneLine(payload?.classroomName || ""),
      officialEmail: profile?.officialEmail || normalizeEmail(payload?.officialEmail || ""),
      updatedAt: new Date().toISOString(),
    };
    await upsertSubmissionRecoveryRow(env, {
      submission_key: key,
      organization_id: organizationId,
      attempt_kind: "full",
      source: "submission-meta",
      submitted_at: submittedAt,
      exam_id: examId,
      student_full_name: record.studentFullName,
      login_email: record.loginEmail,
      student_email: email,
      user_email: email,
      sign_in_method: provider,
      reason,
      student_profile_id: record.studentProfileId || null,
      student_id_code: record.studentIdCode || null,
      classroom_id: record.classroomId || null,
      classroom_name: record.classroomName || "",
      official_email: record.officialEmail || null,
      sheet_sync_status: "pending",
      summary: {
        backupAvailable: true,
      },
      final_payload: null,
    }).catch((error) => {
      console.warn("[IELTS] submission meta recovery upsert failed:", error?.message || error);
      return null;
    });
    await bestEffortKvWrite(env.STUDENT_REGISTRY, `submission:${key}`, record, "submission-meta");
    await upsertStudentRegistry(env, {
      email: auth.user?.email || email,
      fullName: record.studentFullName,
      provider,
      isSharedPassword: provider === "shared-password",
      organizationId,
      studentProfile: profile || null,
    });
    return json(200, { ok: true, record });
  }

  if (request.method === "POST" && action === "recordSubmissionBackup") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

    const payload = await request.json().catch(() => null);
    const finalPayload = payload?.finalPayload || payload?.payload || payload;
    const saved = await writeSubmissionBackup(env, request, auth, finalPayload, {
      source: oneLine(payload?.source || "pre-sheets-backup"),
    });
    if (!saved.ok) return json(saved.status || 400, { ok: false, error: saved.error || "Could not save submission backup." });
    console.log("[submission-sync] backup confirmed", {
      submissionKey: saved.key || saved.record?.submissionKey || "",
      examId: saved.record?.examId || "",
      source: saved.record?.backupSource || "",
    });
    return json(200, { ok: true, backup: saved.record });
  }

  if (request.method === "GET" && action === "submissionBackups") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const actorOrganizationId = getActorOrganizationId(auth);
    const backups = [];
    const recoveryRes = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, {
      query: {
        select: "*",
        order: "submitted_at.desc",
        limit: "1000",
        ...(auth.isSuperAdmin ? {} : { organization_id: `eq.${actorOrganizationId}` }),
      },
    });
    if (recoveryRes.ok && Array.isArray(recoveryRes.data)) {
      recoveryRes.data
        .filter((row) => row?.final_payload)
        .filter((row) => canActorAccessOrganization(auth, row?.organization_id || ""))
        .forEach((row) => {
          backups.push({
            key: `submission-backup:${row.submission_key}`,
            submissionKey: oneLine(row.submission_key || ""),
            email: normalizeEmail(row.user_email || row.login_email || ""),
            provider: oneLine(row.sign_in_method || ""),
            studentFullName: oneLine(row.student_full_name || ""),
            examId: oneLine(row.exam_id || ""),
            submittedAt: oneLine(row.submitted_at || ""),
            reason: oneLine(row.reason || ""),
            organizationId: normalizeOrganizationId(row.organization_id || ""),
            backupSource: oneLine(row.source || ""),
            backedUpAt: oneLine(row.updated_at || row.created_at || ""),
            payloadBytes: new TextEncoder().encode(stableStringify(row.final_payload || {})).length,
            sheetSyncStatus: oneLine(row.sheet_sync_status || ""),
            sheetLastError: oneLine(row.sheet_last_error || ""),
          });
        });
    } else if (env.STUDENT_REGISTRY) {
      const prefix = auth.isSuperAdmin ? "submission-backup:" : `submission-backup:${actorOrganizationId}::`;
      // Cap at 200 to stay within CPU budget — each KV.get is ~10 ms so 1000 = ~10 s.
      const listed = await env.STUDENT_REGISTRY.list({ prefix, limit: 200 });
      await Promise.all((listed.keys || []).map(async (key) => {
        const record = await readJsonKv(env.STUDENT_REGISTRY, key.name);
        if (!record) return;
        const organizationId = normalizeOrganizationId(record?.organizationId || "");
        if (!canActorAccessOrganization(auth, organizationId)) return;
        backups.push({
          key: key.name,
          email: normalizeEmail(record?.email || ""),
          provider: oneLine(record?.provider || ""),
          studentFullName: oneLine(record?.studentFullName || ""),
          examId: oneLine(record?.examId || ""),
          submittedAt: oneLine(record?.submittedAt || ""),
          reason: oneLine(record?.reason || ""),
          organizationId,
          backupSource: oneLine(record?.backupSource || ""),
          backedUpAt: oneLine(record?.backedUpAt || ""),
          payloadBytes: Number(record?.payloadBytes || 0),
        });
      }));
    }
    backups.sort((a, b) => Date.parse(b.backedUpAt || b.submittedAt || "") - Date.parse(a.backedUpAt || a.submittedAt || ""));
    return json(200, { ok: true, backups });
  }

  if (request.method === "GET" && action === "submissionBackup") {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

    const requestedKey = oneLine(url.searchParams.get("key") || "");
    let keys = [];
    if (requestedKey) {
      keys = [requestedKey];
    } else {
      const lookup = {
        submittedAt: oneLine(url.searchParams.get("submittedAt") || ""),
        studentFullName: oneLine(url.searchParams.get("studentFullName") || ""),
        examId: oneLine(url.searchParams.get("examId") || ""),
        reason: oneLine(url.searchParams.get("reason") || ""),
        organizationId: normalizeOrganizationId(url.searchParams.get("organizationId") || getActorOrganizationId(auth)),
      };
      keys = buildSubmissionLookupKeys(lookup, lookup.organizationId).map((key) => `submission-backup:${key}`);
    }

    for (const key of keys) {
      const lookupKey = key.replace(/^submission-backup:/, "");
      const recovery = await getSubmissionRecoveryRow(env, lookupKey);
      if (recovery?.final_payload) {
        const organizationId = normalizeOrganizationId(recovery.organization_id || "");
        if (!canActorAccessOrganization(auth, organizationId)) {
          return json(403, { ok: false, error: "This backup does not belong to the current tenant." });
        }
        return json(200, {
          ok: true,
          key: `submission-backup:${lookupKey}`,
          backup: {
            email: normalizeEmail(recovery.user_email || recovery.login_email || ""),
            loginEmail: normalizeEmail(recovery.login_email || recovery.user_email || ""),
            provider: oneLine(recovery.sign_in_method || ""),
            studentFullName: oneLine(recovery.student_full_name || ""),
            examId: oneLine(recovery.exam_id || ""),
            submittedAt: oneLine(recovery.submitted_at || ""),
            reason: oneLine(recovery.reason || ""),
            organizationId,
            studentProfileId: oneLine(recovery.student_profile_id || ""),
            studentIdCode: oneLine(recovery.student_id_code || ""),
            classroomId: oneLine(recovery.classroom_id || ""),
            classroomName: oneLine(recovery.classroom_name || ""),
            officialEmail: normalizeEmail(recovery.official_email || ""),
            backupSource: oneLine(recovery.source || ""),
            backedUpAt: oneLine(recovery.updated_at || recovery.created_at || ""),
            finalPayload: recovery.final_payload,
          },
        });
      }
      const record = env.STUDENT_REGISTRY ? await readJsonKv(env.STUDENT_REGISTRY, key) : null;
      if (!record) continue;
      const organizationId = normalizeOrganizationId(record?.organizationId || "");
      if (!canActorAccessOrganization(auth, organizationId)) {
        return json(403, { ok: false, error: "This backup does not belong to the current tenant." });
      }
      return json(200, { ok: true, key, backup: record });
    }

    return json(404, { ok: false, error: "Submission backup not found." });
  }

  if (request.method === "GET" && action === "studentObjectiveDetail") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

    const submissionLookup = {
      submittedAt: oneLine(url.searchParams.get("submittedAt") || ""),
      studentFullName: oneLine(url.searchParams.get("studentFullName") || ""),
      examId: oneLine(url.searchParams.get("examId") || ""),
      reason: oneLine(url.searchParams.get("reason") || ""),
    };
    const owned = await authorizeStudentSubmissionAccess(submissionLookup, auth, request, env);
    if (!owned.ok) return json(owned.status, { ok: false, error: owned.error });

    const cacheKey = buildObjectiveDetailCacheKey(url.searchParams);
    const cached = getCachedObjectiveDetail(cacheKey);
    if (cached) {
      const overrides = await readObjectiveAnswerOverrides(env, submissionLookup);
      return json(200, { ok: true, result: applyObjectiveAnswerOverrides(applyAnswerKeyFixesToDetail(cached, submissionLookup.examId), overrides), cached: true });
    }

    const backendUrl = new URL(env.ADMIN_BACKEND_URL);
    backendUrl.search = url.search;
    const signedBackendUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "GET", "", env);
    const response = await fetch(signedBackendUrl, {
      method: request.method,
      headers: await filteredProxyHeaders(request, env, signedBackendUrl),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok !== true || !data.result) {
      return json(response.ok ? 502 : response.status, { ok: false, error: data?.error || "Could not load objective detail." });
    }
    setCachedObjectiveDetail(cacheKey, data.result);
    const overrides = await readObjectiveAnswerOverrides(env, submissionLookup);
    return json(200, { ok: true, result: applyObjectiveAnswerOverrides(applyAnswerKeyFixesToDetail(data.result, submissionLookup.examId), overrides) });
  }

  if (request.method === "GET" && action === "practiceResultDetail") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const id = oneLine(url.searchParams.get("id") || "");
    if (!id) return json(400, { ok: false, error: "Missing practice result id." });
    let record = await readJsonKv(env.STUDENT_REGISTRY, `practice-result:${id}`);
    if (!record) record = await loadPracticeRecordFromSupabase(env, id);
    if (!record) return json(404, { ok: false, error: "Practice result not found." });

    const adminAuth = await authenticateAdmin(request, env);
    const email = normalizeEmail(auth?.user?.email || "");
    const recordOrganizationId = normalizeOrganizationId(record?.organizationId || resolveTenantContext(request, env).organizationId);
    if (adminAuth.ok && !canActorAccessOrganization(adminAuth, recordOrganizationId)) {
      return json(403, { ok: false, error: "This practice result does not belong to the current tenant." });
    }
    if (!adminAuth.ok && normalizeEmail(record?.email || "") !== email) {
      await logSecurityEvent(env, request, "practice_result_owner_mismatch", {
        email,
        practiceId: id,
      });
      return json(403, { ok: false, error: "This practice result is not available for the current account." });
    }

    const scoreMeta = await readSubmissionScoreMeta(env, record);
    return json(200, {
      ok: true,
      row: mergeSummaryWithScoreMeta(summarizePracticeResultRecord(record), scoreMeta),
      result: buildPracticeObjectiveDetail(record),
    });
  }

  if (request.method === "POST" && action === "studentResults") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const tenant = resolveTenantContext(request, env);

    const payload = await request.json().catch(() => null);
    const rows = Array.isArray(payload?.rows) ? payload.rows : [];
    if (!rows.length) return json(200, { ok: true, results: [] });

    const ownedRows = [];
    for (const row of rows) {
      const owned = await authorizeStudentSubmissionAccess(row, auth, request, env);
      if (owned.ok) ownedRows.push(row);
    }
    if (!ownedRows.length) return json(200, { ok: true, results: [] });

    // Ask the backend only for this student's own attempts. Asking for every result ("results") made Apps Script
    // rebuild all submissions on each history-page visit and run into its 6-minute limit (21 Dec 2026).
    const backendUrl = new URL(env.ADMIN_BACKEND_URL);
    const bodyText = JSON.stringify({ action: "resultsForStudentRows", rows: ownedRows.slice(0, 200) });
    const signedBackendUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "POST", bodyText, env);
    const response = await fetch(signedBackendUrl, {
      method: "POST",
      headers: await buildAppsScriptHeaders(
        new Request(request.url, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8", Accept: "application/json" },
        }),
        env,
        signedBackendUrl,
        bodyText
      ),
      body: bodyText,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok !== true || !Array.isArray(data.results)) {
      return json(response.ok ? 502 : response.status, { ok: false, error: "Could not load student result matches." });
    }
    const visibleResults = await filterRowsForAdminActor(data.results, {
      isSuperAdmin: false,
      organizationId: tenant.organizationId,
      tenant,
    }, env);

    const matches = await Promise.all(ownedRows
      .map((row) => {
        const match = matchStudentResultRow(row, visibleResults);
        if (!match) return null;
        return readSubmissionScoreMeta(env, row).then((scoreMeta) => ({
          requestedKey: buildResultMatchKey(row),
          result: mergeSummaryWithScoreMeta(match, scoreMeta),
        }));
      })
    );
    const filteredMatches = matches.filter(Boolean);
    return json(200, { ok: true, results: filteredMatches });
  }

  if (request.method === "POST" && action === "uploadSpeaking") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const tenant = resolveTenantContext(request, env);
    const payload = await request.json().catch(() => null);
    if (!payload || typeof payload !== "object") {
      return json(400, { ok: false, error: "Missing speaking upload payload." });
    }
    const studentEmail = normalizeEmail(auth?.user?.email || payload?.studentEmail || "");
    const signInMethod = oneLine(payload?.signInMethod || auth?.user?.app_metadata?.provider || "email");
    const nextPayload = {
      ...payload,
      studentEmail,
      signInMethod,
      organizationId: tenant.organizationId,
    };
    const backendUrl = new URL(String(env.ADMIN_BACKEND_URL || ""));
    const bodyText = JSON.stringify(nextPayload);
    const signedUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "POST", bodyText, env);
    const response = await fetch(signedUrl, {
      method: "POST",
      headers: await buildAppsScriptHeaders(
        new Request(request.url, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8", Accept: "application/json" },
        }),
        env,
        signedUrl,
        bodyText
      ),
      body: bodyText,
    });
    const text = await response.text();
    return new Response(text, {
      status: response.status,
      headers: {
        "content-type": response.headers.get("content-type") || "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  if (request.method === "GET" && action === "studentPracticeResults") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const tenant = resolveTenantContext(request, env);
    const rows = await getStudentPracticeRows(env, normalizeEmail(auth?.user?.email || ""), tenant.organizationId);
    return json(200, { ok: true, results: rows });
  }

  const assignmentGetAdminActions = new Set(["listAssignments", "assignmentStudents"]);
  const assignmentGetStudentActions = new Set(["studentAssignments", "assignmentAccess"]);
  const assignmentPostAdminActions = new Set(["createAssignment", "updateAssignment", "deleteAssignment", "assignmentStudentsBulk"]);
  const assignmentPostStudentActions = new Set(["markAssignmentStarted", "markAssignmentComplete"]);

  function deriveAssignmentTypeFields(testId) {
    const v = String(testId || "");
    if (v.startsWith("practice|reading|")) return { assignmentType: "reading_task", taskId: v.split("|")[2] || null };
    return { assignmentType: "test", taskId: null };
  }
  function normalizeAssignmentRow(row) {
    if (!row || typeof row !== "object") return row;
    const { assignmentType, taskId } = deriveAssignmentTypeFields(row.test_id);
    return { ...row, assignmentType, taskId };
  }

  if (request.method === "GET" && assignmentGetAdminActions.has(action)) {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const organizationId = getActorOrganizationId(auth) || "ieltsmock";

    if (action === "listAssignments") {
      const res = await supabaseServiceRequest(env, "/rest/v1/assignments", {
        query: { select: "*", organization_id: `eq.${organizationId}`, order: "created_at.desc", limit: "200" },
      });
      if (!res.ok) return json(500, { ok: false, error: res.error || "Failed to load assignments." });
      const assignments = (Array.isArray(res.data) ? res.data : []).map(normalizeAssignmentRow);
      return json(200, { ok: true, assignments });
    }

    if (action === "assignmentStudents") {
      const assignmentId = oneLine(url.searchParams.get("assignmentId") || "");
      if (!assignmentId) return json(400, { ok: false, error: "assignmentId is required." });
      const res = await supabaseServiceRequest(env, "/rest/v1/assignment_students", {
        query: {
          select: "*, student_profiles(*)",
          assignment_id: `eq.${assignmentId}`,
          organization_id: `eq.${organizationId}`,
        },
      });
      if (!res.ok) return json(500, { ok: false, error: res.error || "Failed to load assignment students." });
      return json(200, { ok: true, students: Array.isArray(res.data) ? res.data : [] });
    }

    return json(400, { ok: false, error: "Unknown assignment action." });
  }

  if (request.method === "GET" && assignmentGetStudentActions.has(action)) {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const organizationId = getActorOrganizationId(auth) || "ieltsmock";
    const profile = await getLinkedPublicProfileForAuth(env, auth, organizationId).catch(() => null);

    if (action === "studentAssignments") {
      if (!profile?.id) return json(200, { ok: true, assignments: [] });
      const res = await supabaseServiceRequest(env, "/rest/v1/assignment_students", {
        query: {
          select: "*, assignments(*)",
          student_profile_id: `eq.${profile.id}`,
          organization_id: `eq.${organizationId}`,
        },
      });
      if (!res.ok) return json(500, { ok: false, error: res.error || "Failed to load assignments." });
      const rows = Array.isArray(res.data) ? res.data : [];
      const assignments = rows
        .filter((r) => r.assignments?.status === "published")
        .map((r) => {
          const a = r.assignments || {};
          const { assignmentType, taskId } = deriveAssignmentTypeFields(a.test_id);
          return {
            ...a,
            assignmentType,
            taskId,
            testId: a.test_id || null,
            completed: !!r.completed,
            completed_at: r.completed_at || null,
            attempted: false,
            studentRecordId: r.id,
          };
        });
      return json(200, { ok: true, assignments });
    }

    if (action === "assignmentAccess") {
      const testId = oneLine(url.searchParams.get("testId") || "");
      if (!testId || !profile?.id) return json(200, { ok: true, access: false });
      const res = await supabaseServiceRequest(env, "/rest/v1/assignment_students", {
        query: {
          select: "id, assignment_id, completed, completed_at, assignments(id, test_id, status, due_date)",
          student_profile_id: `eq.${profile.id}`,
          organization_id: `eq.${organizationId}`,
        },
      });
      if (!res.ok) return json(200, { ok: true, access: false });
      const rows = Array.isArray(res.data) ? res.data : [];
      const match = rows.find(
        (r) => r.assignments?.test_id === testId && r.assignments?.status === "published"
      );
      if (!match) return json(200, { ok: true, access: false });
      const completed = !!match.completed;
      return json(200, {
        ok: true,
        access: !completed,
        assignmentId: match.assignment_id || null,
        dueDate: match.assignments?.due_date || null,
        completed,
        attempted: false,
        attemptedAt: null,
      });
    }

    return json(400, { ok: false, error: "Unknown assignment action." });
  }

  if (request.method === "POST" && assignmentPostAdminActions.has(action)) {
    const auth = await authenticateAdmin(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const organizationId = getActorOrganizationId(auth) || "ieltsmock";
    const rawBody = await request.clone().text().catch(() => "");
    let body = {};
    try { body = rawBody ? JSON.parse(rawBody) : {}; } catch (e) { body = {}; }

    if (action === "createAssignment") {
      const title = oneLine(body.title || "");
      const testId = oneLine(body.testId || "");
      if (!title) return json(400, { ok: false, error: "title is required." });
      if (!testId) return json(400, { ok: false, error: "testId is required." });
      const row = {
        organization_id: organizationId,
        classroom_id: body.classroomId || null,
        title,
        test_id: testId,
        due_date: body.dueDate || null,
        note: body.note ? oneLine(String(body.note)) : null,
        status: "draft",
        created_by_email: normalizeEmail(auth?.user?.email || ""),
      };
      const res = await supabaseServiceRequest(env, "/rest/v1/assignments", {
        method: "POST",
        query: { select: "*" },
        headers: { Prefer: "return=representation" },
        body: row,
      });
      if (!res.ok) return json(500, { ok: false, error: res.error || "Failed to create assignment." });
      const created = Array.isArray(res.data) ? res.data[0] : res.data;
      return json(200, { ok: true, assignment: normalizeAssignmentRow(created) });
    }

    if (action === "updateAssignment") {
      const id = oneLine(body.id || "");
      if (!id) return json(400, { ok: false, error: "id is required." });
      const patch = { updated_at: new Date().toISOString() };
      if (body.title !== undefined) patch.title = oneLine(String(body.title || ""));
      if (body.testId !== undefined) patch.test_id = oneLine(String(body.testId || ""));
      if (body.classroomId !== undefined) patch.classroom_id = body.classroomId || null;
      if (body.dueDate !== undefined) patch.due_date = body.dueDate || null;
      if (body.note !== undefined) patch.note = body.note ? oneLine(String(body.note)) : null;
      if (body.status !== undefined) patch.status = oneLine(String(body.status || ""));
      // "Publish as exam": assign students but never email them (send_emails = false).
      if (body.sendEmails === false) patch.send_emails = false;
      const res = await supabaseServiceRequest(env, "/rest/v1/assignments", {
        method: "PATCH",
        query: { id: `eq.${id}`, organization_id: `eq.${organizationId}`, select: "*" },
        headers: { Prefer: "return=representation" },
        body: patch,
      });
      if (!res.ok) return json(500, { ok: false, error: res.error || "Failed to update assignment." });
      const updated = Array.isArray(res.data) ? res.data[0] : res.data;
      let emailSummary = null;
      if (patch.status === "published") {
        // A class-wide assignment only stores classroom_id, so enrol that class's
        // active students first; otherwise nobody is assigned or emailed.
        const classroomId = oneLine(updated?.classroom_id || "");
        if (classroomId) {
          const classStudentsRes = await supabaseServiceRequest(env, "/rest/v1/student_profiles", {
            query: {
              select: "id",
              classroom_id: `eq.${classroomId}`,
              organization_id: `eq.${organizationId}`,
              is_active: "eq.true",
            },
          });
          const classStudentIds = classStudentsRes.ok && Array.isArray(classStudentsRes.data)
            ? classStudentsRes.data.map((r) => r.id).filter(Boolean)
            : [];
          if (classStudentIds.length > 0) {
            await supabaseServiceRequest(env, "/rest/v1/assignment_students", {
              method: "POST",
              query: { on_conflict: "assignment_id,student_profile_id" },
              headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
              body: classStudentIds.map((spId) => ({
                assignment_id: id,
                student_profile_id: spId,
                organization_id: organizationId,
              })),
            });
          }
        }
        const studentsRes = await supabaseServiceRequest(env, "/rest/v1/assignment_students", {
          query: {
            select: "student_profiles(id,name,surname,official_email,student_id_code)",
            assignment_id: `eq.${id}`,
            organization_id: `eq.${organizationId}`,
          },
        });
        const rows = studentsRes.ok && Array.isArray(studentsRes.data) ? studentsRes.data : [];
        const profiles = rows.map((r) => r.student_profiles).filter(Boolean);
        emailSummary = updated?.send_emails === false
          ? { attempted: 0, sent: 0, failed: 0, skippedNoEmail: 0, skippedDuplicate: 0, failures: [], emailsDisabled: true, assignedCount: profiles.length }
          : await sendAssignmentEmails(env, profiles, updated || {});
      }
      return json(200, { ok: true, assignment: normalizeAssignmentRow(updated), ...(emailSummary ? { emailSummary } : {}) });
    }

    if (action === "deleteAssignment") {
      const id = oneLine(body.id || "");
      if (!id) return json(400, { ok: false, error: "id is required." });
      await supabaseServiceRequest(env, "/rest/v1/assignment_students", {
        method: "DELETE",
        query: { assignment_id: `eq.${id}`, organization_id: `eq.${organizationId}` },
      });
      const res = await supabaseServiceRequest(env, "/rest/v1/assignments", {
        method: "DELETE",
        query: { id: `eq.${id}`, organization_id: `eq.${organizationId}` },
      });
      if (!res.ok) return json(500, { ok: false, error: res.error || "Failed to delete assignment." });
      return json(200, { ok: true });
    }

    if (action === "assignmentStudentsBulk") {
      const assignmentId = oneLine(body.assignmentId || "");
      if (!assignmentId) return json(400, { ok: false, error: "assignmentId is required." });
      const toAdd = Array.isArray(body.add) ? body.add.map((id) => oneLine(String(id || ""))).filter(Boolean) : [];
      const toRemove = Array.isArray(body.remove) ? body.remove.map((id) => oneLine(String(id || ""))).filter(Boolean) : [];
      if (toAdd.length > 0) {
        const rows = toAdd.map((spId) => ({
          assignment_id: assignmentId,
          student_profile_id: spId,
          organization_id: organizationId,
        }));
        await supabaseServiceRequest(env, "/rest/v1/assignment_students", {
          method: "POST",
          query: { on_conflict: "assignment_id,student_profile_id" },
          headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
          body: rows,
        });
      }
      if (toRemove.length > 0) {
        for (const spId of toRemove) {
          await supabaseServiceRequest(env, "/rest/v1/assignment_students", {
            method: "DELETE",
            query: {
              assignment_id: `eq.${assignmentId}`,
              student_profile_id: `eq.${spId}`,
              organization_id: `eq.${organizationId}`,
            },
          });
        }
      }
      let emailSummary = { attempted: 0, sent: 0, failed: 0, skippedNoEmail: 0, skippedDuplicate: 0, failures: [] };
      if (toAdd.length > 0) {
        const [profilesRes, assignmentRes] = await Promise.all([
          supabaseServiceRequest(env, "/rest/v1/student_profiles", {
            query: {
              select: "id,name,surname,official_email,student_id_code",
              id: `in.(${toAdd.join(",")})`,
            },
          }),
          supabaseServiceRequest(env, "/rest/v1/assignments", {
            query: { select: "*", id: `eq.${assignmentId}` },
          }),
        ]);
        const profiles = profilesRes.ok && Array.isArray(profilesRes.data) ? profilesRes.data : [];
        const assignment = assignmentRes.ok && Array.isArray(assignmentRes.data) ? assignmentRes.data[0] : null;
        // Drafts get their emails at publish time; exams never get emails.
        if (assignment?.status === "published" && assignment?.send_emails !== false) {
          emailSummary = await sendAssignmentEmails(env, profiles, assignment || {});
        }
      }
      return json(200, { ok: true, added: toAdd.length, removed: toRemove.length, emailSummary });
    }

    return json(400, { ok: false, error: "Unknown assignment action." });
  }

  if (request.method === "POST" && assignmentPostStudentActions.has(action)) {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const organizationId = getActorOrganizationId(auth) || "ieltsmock";
    const rawBody = await request.clone().text().catch(() => "");
    let payload = {};
    try { payload = rawBody ? JSON.parse(rawBody) : {}; } catch (e) { payload = {}; }
    const profile = await getLinkedPublicProfileForAuth(env, auth, organizationId).catch(() => null);
    const studentProfileId = oneLine(payload.studentProfileId || profile?.id || "");
    const assignmentId = oneLine(payload.assignmentId || "");
    if (!studentProfileId) return json(400, { ok: false, error: "Student profile not found." });
    if (!assignmentId) return json(400, { ok: false, error: "assignmentId is required." });

    if (action === "markAssignmentStarted") {
      await supabaseServiceRequest(env, "/rest/v1/assignment_students", {
        method: "POST",
        query: { on_conflict: "assignment_id,student_profile_id" },
        headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
        body: { assignment_id: assignmentId, student_profile_id: studentProfileId, organization_id: organizationId },
      });
      return json(200, { ok: true });
    }

    if (action === "markAssignmentComplete") {
      await supabaseServiceRequest(env, "/rest/v1/assignment_students", {
        method: "PATCH",
        query: {
          assignment_id: `eq.${assignmentId}`,
          student_profile_id: `eq.${studentProfileId}`,
          organization_id: `eq.${organizationId}`,
        },
        body: { completed: true, completed_at: new Date().toISOString() },
      });
      return json(200, { ok: true });
    }

    return json(400, { ok: false, error: "Unknown assignment action." });
  }

  if (request.method === "POST") {
    const auth = await authenticateUser(request, env);
    if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });
    const tenant = resolveTenantContext(request, env);
    const bodyText = await request.clone().text().catch(() => "");
    const contentType = String(request.headers.get("Content-Type") || "").toLowerCase();
    let nextBodyText = bodyText;
    let parsedSubmissionPayload = null;
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(bodyText);
      const payloadText = params.get("payload");
      if (payloadText) {
        try {
          const parsed = JSON.parse(payloadText);
          parsed.organizationId = normalizeOrganizationId(parsed?.organizationId || tenant.organizationId);
          parsed.studentEmail = normalizeEmail(parsed?.studentEmail || auth?.user?.email || "");
          parsed.signInMethod = oneLine(parsed?.signInMethod || auth?.user?.app_metadata?.provider || "email");
          await applyStudentProfileToSubmissionPayload(env, auth, parsed, parsed.organizationId);
          parsedSubmissionPayload = parsed;
          params.set("payload", JSON.stringify(parsed));
          nextBodyText = params.toString();
        } catch (e) {}
      }
    } else if (contentType.includes("application/json")) {
      try {
        const parsed = JSON.parse(bodyText);
        if (parsed && typeof parsed === "object") {
          parsed.organizationId = normalizeOrganizationId(parsed?.organizationId || tenant.organizationId);
          parsed.studentEmail = normalizeEmail(parsed?.studentEmail || auth?.user?.email || "");
          parsed.signInMethod = oneLine(parsed?.signInMethod || auth?.user?.app_metadata?.provider || "email");
          await applyStudentProfileToSubmissionPayload(env, auth, parsed, parsed.organizationId);
          parsedSubmissionPayload = parsed;
          nextBodyText = JSON.stringify(parsed);
        }
      } catch (e) {}
    }
    if (parsedSubmissionPayload) {
      const savedBackup = await writeSubmissionBackup(env, request, auth, parsedSubmissionPayload, {
        source: `apps-script-proxy:${action || "post"}`,
      });
      if (!savedBackup.ok) {
        await logSecurityEvent(env, request, "submission_backup_failed_before_proxy", {
          error: savedBackup.error || "",
          examId: parsedSubmissionPayload?.examId || "",
          organizationId: parsedSubmissionPayload?.organizationId || "",
        });
      }
    }
    const backendUrl = new URL(String(env.ADMIN_BACKEND_URL || ""));
    backendUrl.search = url.search;
    const signedUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), request.method, nextBodyText, env);
    const upstream = await fetch(signedUrl, {
      method: request.method,
      headers: await buildAppsScriptHeaders(request, env, signedUrl, nextBodyText),
      body: nextBodyText,
    });
    if (parsedSubmissionPayload) {
      const cloned = upstream.clone();
      const bodyTextResponse = await cloned.text().catch(() => "");
      let data = null;
      try { data = JSON.parse(bodyTextResponse); } catch (e) {}
      const okResponse = upstream.ok && (
        /^OK\b/i.test(String(bodyTextResponse || "").trim()) ||
        (data && data.ok === true)
      );
      const summary = extractFinalPayloadSummary(parsedSubmissionPayload, auth, tenant);
      const submissionKey = buildSubmissionMetaKeyWithOrganization(summary);
      if (submissionKey) {
        await updateSubmissionRecoveryRow(env, submissionKey, okResponse
          ? {
              sheet_sync_status: "synced",
              sheet_synced_at: new Date().toISOString(),
              sheet_last_error: "",
            }
          : {
              sheet_sync_status: "failed",
              sheet_last_error: oneLine(data?.error || bodyTextResponse || `HTTP ${upstream.status}`),
            }).catch(() => null);
        console.log("[submission-sync] sheets proxy result", {
          submissionKey,
          action,
          status: okResponse ? "synced" : "failed",
          upstreamStatus: upstream.status,
        });
      }
      if (action === "submitExam" && okResponse) {
        const postSubmitWork = (async () => {
          const emailResult = await sendExamReportEmail(env, parsedSubmissionPayload, data).catch((error) => ({
            ok: false,
            error: error?.message || "threw",
          }));
          console.log("[exam-email]", emailResult.recipient || "(no-recipient)", emailResult.ok ? "sent" : "failed:" + (emailResult.error || ""));
          await mirrorFullExamSubmissionToSupabase(env, parsedSubmissionPayload, data, auth, tenant).catch((error) => {
            console.warn("[submission-supabase-mirror]", error?.message || error || "failed");
          });
          // Clear admin results cache so the next summary fetch re-queries Supabase
          // rather than serving the pre-submission cached list. Resend email is unaffected.
          try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (e) {}
        })();
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(postSubmitWork);
        } else {
          postSubmitWork.catch(() => null);
        }
      }
    }
    return upstream;
  }

  return json(405, { ok: false, error: "Method not allowed." });
}

async function authenticateAdmin(request, env) {
  const auth = await authenticateUser(request, env);
  if (!auth.ok) return auth;
  if (auth.kind === "shared") {
    return { ok: false, status: 403, error: "Shared-password student sign-in cannot use admin tools." };
  }

  const tenant = resolveTenantContext(request, env);
  const allowedEmails = String(env.ADMIN_ALLOWED_EMAILS || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const tenantAdminMap = getTenantAdminMap(env);

  if (!allowedEmails.length && !Object.keys(tenantAdminMap).length) {
    return { ok: false, status: 503, error: "Admin access is not configured." };
  }

  const email = String(auth.user?.email || "").trim().toLowerCase();
  const isSuperAdmin = allowedEmails.includes(email);
  const tenantAdminOrg = tenantAdminMap[email] || "";
  if (!isSuperAdmin && !tenantAdminOrg) {
    return { ok: false, status: 403, error: "Your account is not allowed to use admin tools." };
  }

  if (!isSuperAdmin && tenant.organizationId && tenantAdminOrg !== tenant.organizationId) {
    return { ok: false, status: 403, error: "This admin account is not allowed to use this tenant domain." };
  }

  // When a super admin visits a secondary tenant domain, scope them to that tenant
  // so they only see that school's students (not everyone's). On the primary tenant
  // (ieltsmock.org) they retain full super-admin access as before.
  const isOnPrimaryTenant = tenant.isPrimaryTenant;
  const effectiveIsSuperAdmin = isSuperAdmin && isOnPrimaryTenant;
  const effectiveOrganizationId = isSuperAdmin
    ? (isOnPrimaryTenant ? null : (tenant.organizationId || null))
    : tenantAdminOrg;

  return {
    ...auth,
    role: effectiveIsSuperAdmin ? "super_admin" : "tenant_admin",
    isSuperAdmin: effectiveIsSuperAdmin,
    organizationId: effectiveOrganizationId,
    tenant,
  };
}

async function authenticateUser(request, env) {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return { ok: false, status: 401, error: "Missing access token." };
  }

  const tenant = resolveTenantContext(request, env);
  const token = String(authHeader.slice("Bearer ".length) || "").trim();
  if (token.startsWith("shared.")) {
    const payload = await verifySharedStudentToken(token, env);
    if (!payload?.email) {
      return { ok: false, status: 401, error: "Invalid shared sign-in token." };
    }
    const tokenOrganizationId = normalizeOrganizationId(payload.organizationId || "");
    if (tokenOrganizationId && tenant.organizationId && tokenOrganizationId !== tenant.organizationId) {
      return { ok: false, status: 403, error: "This shared sign-in token is not valid for the current organization." };
    }
    return {
      ok: true,
      status: 200,
      kind: "shared",
      organizationId: tokenOrganizationId || tenant.organizationId,
      tenant,
    user: {
        email: payload.email,
        app_metadata: {
          provider: "shared-password",
          is_shared_student_login: true,
          organization_id: tokenOrganizationId || tenant.organizationId,
          student_id_code: oneLine(payload.studentIdCode || ""),
        },
        user_metadata: {
          name: deriveNameFromEmail(payload.email),
          preferred_name: deriveNameFromEmail(payload.email),
        },
        shared_mode: payload.mode || "student",
        shared_bypass: payload.bypass === true,
        student_id_code: oneLine(payload.studentIdCode || ""),
      },
    };
  }

  const response = await fetch(`${String(env.SUPABASE_URL || "").replace(/\/$/, "")}/auth/v1/user`, {
    method: "GET",
    headers: {
      Authorization: authHeader,
      apikey: String(env.SUPABASE_PUBLISHABLE_KEY || ""),
    },
  });

  const user = await response.json().catch(() => null);
  const email = String(user?.email || "").trim().toLowerCase();
  if (!response.ok || !email) {
    return { ok: false, status: 401, error: "Invalid access token." };
  }

  return { ok: true, status: 200, kind: "supabase", organizationId: tenant.organizationId, tenant, user };
}

function getActorOrganizationId(actor) {
  return normalizeOrganizationId(actor?.organizationId || actor?.tenant?.organizationId || "");
}

function canActorAccessOrganization(actor, organizationId) {
  const normalizedOrganizationId = normalizeOrganizationId(organizationId);
  if (!normalizedOrganizationId) return !!actor?.isSuperAdmin;
  if (actor?.isSuperAdmin) return true;
  return getActorOrganizationId(actor) === normalizedOrganizationId;
}

function deriveNameFromEmail(email) {
  const local = String(email || "").split("@")[0] || "Student";
  const pretty = local
    .replace(/[._-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (match) => match.toUpperCase());
  return pretty || "Student";
}

function getSharedTokenSigningSecret(env) {
  return String(env.SHARED_STUDENT_TOKEN_SECRET || "").trim();
}

async function issueSharedStudentToken(email, env, options = {}) {
  const secret = getSharedTokenSigningSecret(env);
  if (!secret) throw new Error("Shared student token signing secret is not configured.");
  const payload = {
    email: String(email || "").trim().toLowerCase(),
    type: "shared-student",
    exp: Date.now() + (1000 * 60 * 60 * 24 * 30),
    mode: oneLine(options?.mode || "student") || "student",
    bypass: options?.bypass === true,
    organizationId: normalizeOrganizationId(options?.organizationId || ""),
    studentIdCode: oneLine(options?.studentIdCode || ""),
  };
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signature = await signSharedTokenPayload(encodedPayload, secret);
  return `shared.${encodedPayload}.${signature}`;
}

async function verifySharedStudentToken(token, env) {
  const secret = getSharedTokenSigningSecret(env);
  if (!secret) return null;
  const parts = String(token || "").split(".");
  if (parts.length !== 3 || parts[0] !== "shared") return null;
  const encodedPayload = parts[1];
  const signature = parts[2];
  const expected = await signSharedTokenPayload(encodedPayload, secret);
  if (signature !== expected) return null;

  const payload = JSON.parse(fromBase64Url(encodedPayload) || "null");
  if (!payload || payload.type !== "shared-student" || !payload.email) return null;
  if (!Number.isFinite(payload.exp) || Date.now() > payload.exp) return null;
  return payload;
}

function buildSharedStudentUser(email, options = {}) {
  const fullName = oneLine(options?.fullName || deriveNameFromEmail(email));
  const firstName = oneLine(options?.firstName || "");
  const lastName = oneLine(options?.lastName || "");
  const studentProfile = options?.studentProfile || null;
  return {
    id: `shared:${email}`,
    email,
    created_at: new Date().toISOString(),
    last_sign_in_at: new Date().toISOString(),
    app_metadata: {
      provider: "shared-password",
      is_shared_student_login: true,
      setup_completed: options?.setupCompleted === true,
      organization_id: normalizeOrganizationId(options?.organizationId || ""),
      student_id_code: oneLine(studentProfile?.studentIdCode || ""),
    },
    user_metadata: {
      full_name: fullName,
      name: fullName,
      preferred_name: fullName,
      first_name: firstName,
      last_name: lastName,
    },
    studentProfile,
  };
}

function generateStudentPasswordSalt() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return toBase64UrlFromBytes(bytes);
}

function normalizePasswordSubject(value) {
  return String(value || "").trim().toLowerCase();
}

const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_PREFIX = "pbkdf2v1:";

// Hash a password with PBKDF2-SHA-256 using Cloudflare Workers' supported iteration limit.
// Output format: "pbkdf2v1:<base64url-hash>" so legacy SHA-256 hashes
// (which never start with this prefix) can still be verified.
async function hashStudentPassword(subject, password, salt) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(String(password || "")),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const saltBytes = enc.encode(
    `${String(salt || "").trim()}::${normalizePasswordSubject(subject)}`
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations: PBKDF2_ITERATIONS },
    keyMaterial,
    256
  );
  return PBKDF2_PREFIX + toBase64UrlFromBytes(new Uint8Array(bits));
}

// Legacy SHA-256 hash (used only for verifying old stored hashes).
async function hashStudentPasswordLegacy(subject, password, salt) {
  const raw = `${String(salt || "").trim()}::${normalizePasswordSubject(subject)}::${String(password || "")}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return toBase64UrlFromBytes(new Uint8Array(digest));
}

// Timing-safe comparison of two equal-length byte arrays.
async function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  const keyMaterial = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey("raw", keyMaterial, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const [sigA, sigB] = await Promise.all([
    crypto.subtle.sign("HMAC", key, a),
    crypto.subtle.sign("HMAC", key, b),
  ]);
  const bytesA = new Uint8Array(sigA);
  const bytesB = new Uint8Array(sigB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) diff |= bytesA[i] ^ bytesB[i];
  return diff === 0;
}

async function passwordHashesMatch(actual, expected) {
  const enc = new TextEncoder();
  return timingSafeEqual(enc.encode(actual), enc.encode(expected));
}

async function verifyStudentPassword(record, email, password) {
  const expected = String(record?.passwordHash || "").trim();
  const salt = String(record?.passwordSalt || "").trim();
  if (!expected || !salt || !password) return false;
  // New PBKDF2 hashes start with the prefix; legacy hashes do not.
  if (expected.startsWith(PBKDF2_PREFIX)) {
    const actual = await hashStudentPassword(email, password, salt);
    return passwordHashesMatch(actual, expected);
  }
  // Legacy SHA-256 path — still works for existing students.
  const actual = await hashStudentPasswordLegacy(email, password, salt);
  return passwordHashesMatch(actual, expected);
}

async function verifyStudentProfilePassword(profile, studentIdCode, password, currentEmail = "") {
  const expected = String(profile?.personal_password_hash || "").trim();
  const salt = String(profile?.personal_password_salt || "").trim();
  if (!expected || !salt || !password) return false;
  const subjects = [
    studentIdCode,
    profile?.linked_auth_email || "",
    currentEmail,
  ].map((value) => normalizePasswordSubject(value)).filter(Boolean);
  const isPbkdf2 = expected.startsWith(PBKDF2_PREFIX);
  for (const subject of new Set(subjects)) {
    const actual = isPbkdf2
      ? await hashStudentPassword(subject, password, salt)
      : await hashStudentPasswordLegacy(subject, password, salt);
    if (await passwordHashesMatch(actual, expected)) return true;
  }
  return false;
}

async function signSharedTokenPayload(encodedPayload, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret || "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(encodedPayload || "")));
  return toBase64UrlFromBytes(new Uint8Array(signature));
}

function toBase64Url(value) {
  const bytes = new TextEncoder().encode(String(value || ""));
  return toBase64UrlFromBytes(bytes);
}

function toBase64UrlFromBytes(bytes) {
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value) {
  const base64 = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4 || 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function proxy(request, backendUrl, env) {
  if (!backendUrl) {
    return json(503, { ok: false, error: "Admin backend is not configured." });
  }

  const method = String(request.method || "GET").toUpperCase();
  const bodyText =
    method === "GET" || method === "HEAD"
      ? ""
      : await request.clone().text().catch(() => "");
  const signedUrl = await buildSignedAppsScriptUrl(backendUrl, method, bodyText, env);

  return fetch(signedUrl, {
    method: request.method,
    headers: await buildAppsScriptHeaders(request, env, signedUrl, bodyText),
    body: method === "GET" || method === "HEAD" ? undefined : bodyText,
  });
}

async function appendAssignmentIdentityToSearchParams(searchParams, auth, env) {
  if (!searchParams || !auth || !env) return;
  const organizationId = getActorOrganizationId(auth);
  const profile = await getLinkedPublicProfileForAuth(env, auth, organizationId).catch(() => null);
  const authEmail = normalizeEmail(auth?.user?.email || "");
  if (profile?.id) searchParams.set("studentProfileId", oneLine(profile.id));
  if (profile?.studentIdCode) searchParams.set("studentIdCode", oneLine(profile.studentIdCode));
  if (profile?.officialEmail) searchParams.set("officialEmail", normalizeEmail(profile.officialEmail));
  if (authEmail) {
    searchParams.set("email", authEmail);
    searchParams.set("loginEmail", authEmail);
  }
  if (profile?.fullName) searchParams.set("studentName", oneLine(profile.fullName));
}

async function proxyAssignmentActionBody(request, backendUrl, env, action, bodyText) {
  const method = String(request.method || "POST").toUpperCase();
  const signedUrl = await buildSignedAppsScriptUrl(backendUrl, method, bodyText, env);
  const upstream = await fetch(signedUrl, {
    method,
    headers: await buildAppsScriptHeaders(request, env, signedUrl, bodyText),
    body: bodyText,
  });
  return proxyAssignmentActionPayloadFromUpstream(upstream, action);
}

function looksLikeAssignmentSuccessPayload(action, data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (Array.isArray(data.assignments)) return true;
  if (Array.isArray(data.students)) return true;
  if (Object.prototype.hasOwnProperty.call(data, "access")) return true;
  if (Object.prototype.hasOwnProperty.call(data, "assignmentId")) return true;
  if (Object.prototype.hasOwnProperty.call(data, "emailSummary")) return true;
  if (Object.prototype.hasOwnProperty.call(data, "assignment")) return true;
  if (action === "markAssignmentStarted" || action === "markAssignmentComplete") return true;
  return false;
}

async function proxyAssignmentActionPayloadFromUpstream(upstream, action) {
  const status = upstream.status;
  const contentType = String(upstream.headers.get("content-type") || "").toLowerCase();
  const raw = await upstream.text().catch(() => "");

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    parsed = null;
  }

  // Non-JSON upstream response: normalize to clean assignment contract error.
  if (!parsed || typeof parsed !== "object") {
    return {
      status: status >= 400 ? status : 200,
      data: {
      ok: false,
      error: "Assignment backend returned a non-JSON response. Apps Script action may be missing or returning HTML/text.",
      action,
      upstreamStatus: status,
      upstreamContentType: contentType || "unknown",
      },
    };
  }

  // Canonical success contract.
  if (parsed.ok === true) {
    return { status, data: parsed };
  }

  // Canonical failure contract.
  if (parsed.ok === false) {
    return {
      status: status >= 400 ? status : 200,
      data: {
      ...parsed,
      ok: false,
      action,
      upstreamStatus: status,
      },
    };
  }

  // Upstream JSON lacks explicit `ok`, but payload shape looks like assignment success.
  if (looksLikeAssignmentSuccessPayload(action, parsed)) {
    return { status, data: { ok: true, ...parsed } };
  }

  // Fallback unknown JSON shape: normalize to explicit assignment error.
  return {
    status: status >= 400 ? status : 200,
    data: {
      ok: false,
      error: oneLine(parsed.error || parsed.message || "Assignment backend returned an unexpected response shape."),
      action,
      upstreamStatus: status,
    },
  };
}

async function proxyAssignmentActionPayload(request, backendUrl, env, action) {
  const upstream = await proxy(request, backendUrl, env);
  return proxyAssignmentActionPayloadFromUpstream(upstream, action);
}

async function proxyAssignmentAction(request, backendUrl, env, action) {
  const normalized = await proxyAssignmentActionPayload(request, backendUrl, env, action);
  return json(normalized.status, normalized.data);
}

async function sendViaResend(env, payload = {}) {
  const apiKey = String(env?.RESEND_API_KEY || "").trim();
  if (!apiKey) {
    return { ok: false, status: 503, error: "RESEND_API_KEY is not configured." };
  }
  const to = normalizeEmail(payload.to || "");
  if (!to) return { ok: false, status: 400, error: "Missing recipient email." };
  const body = {
    from: "IELTS Mock <no-reply@ieltsmock.org>",
    to: [to],
    subject: oneLine(payload.subject || "IELTS Mock notification"),
    ...(payload.html ? { html: String(payload.html) } : {}),
    ...(payload.text ? { text: String(payload.text) } : {}),
  };
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort("timeout"), 10000);
    let res;
    try {
      res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: oneLine(data?.message || data?.error || "Resend request failed."),
        body: oneLine(JSON.stringify(data || {}).slice(0, 600)),
      };
    }
    return { ok: true, id: oneLine(data?.id || "") };
  } catch (error) {
    const isAbort = String(error?.name || "").toLowerCase() === "aborterror";
    return {
      ok: false,
      status: isAbort ? 504 : 502,
      error: oneLine(isAbort ? "Resend request timed out." : (error?.message || "Resend request failed.")),
    };
  }
}

function buildAssignmentEmailMessage(target = {}, assignment = {}) {
  const studentName = oneLine(target.studentName || "Student") || "Student";
  const studentId = oneLine(target.studentIdCode || "") || "Not set";
  const assignmentTitle = oneLine(assignment.title || "New task");
  const dueDate = oneLine(assignment.dueDate || "") || "Not specified";
  const link = "https://ieltsmock.org";
  const subject = `New task assigned: ${assignmentTitle}`;
  const text = [
    `Dear ${studentName},`,
    "",
    "You have been assigned a task on ieltsmock.org.",
    "",
    `Task: ${assignmentTitle}`,
    `Due date: ${dueDate}`,
    `Use your Student ID: ${studentId}`,
    "",
    "Log in to start it now.",
    "",
    link,
  ].join("\n");
  const html = text.replace(/\n/g, "<br>");
  return { subject, text, html };
}

async function sendAssignmentNotificationsViaResend(env, data = {}) {
  const assignment = data?.assignment || {};
  const sourceTargets = Array.isArray(data?.notificationTargets)
    ? data.notificationTargets
    : (Array.isArray(data?.assignmentStudents) ? data.assignmentStudents : []);
  const normalizedTargets = sourceTargets.map((item) => ({
    studentProfileId: oneLine(item?.studentProfileId || item?.student_profile_id || item?.student?.id || ""),
    studentIdCode: oneLine(item?.studentIdCode || item?.student_id_code || item?.student?.studentIdCode || ""),
    studentName: oneLine(item?.studentName || item?.student_name || item?.student?.name || ""),
    officialEmail: normalizeEmail(item?.officialEmail || item?.official_email || item?.student?.officialEmail || item?.toEmail || ""),
  }));

  let sent = 0;
  let failed = 0;
  let skippedNoEmail = 0;
  let skippedDuplicate = 0;
  const failures = [];
  const dedup = new Set();

  const jobs = [];
  for (const target of normalizedTargets) {
    const recipient = normalizeEmail(target.officialEmail || "");
    if (!recipient) {
      skippedNoEmail += 1;
      continue;
    }
    if (dedup.has(recipient)) {
      skippedDuplicate += 1;
      continue;
    }
    dedup.add(recipient);
    jobs.push({ recipient, target });
  }

  const results = await Promise.allSettled(
    jobs.map(async ({ recipient, target }) => {
      const msg = buildAssignmentEmailMessage(target, assignment);
      const result = await sendViaResend(env, {
        to: recipient,
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
      });
      return { recipient, target, result };
    })
  );

  for (const entry of results) {
    if (entry.status !== "fulfilled") {
      failed += 1;
      failures.push({
        recipient: "",
        studentIdCode: "",
        fullName: "",
        error: oneLine(entry.reason?.message || "send failed"),
        status: 0,
      });
      continue;
    }
    const { recipient, target, result } = entry.value;
    if (result.ok) {
      sent += 1;
      continue;
    }
    failed += 1;
    failures.push({
      recipient,
      studentIdCode: target.studentIdCode || "",
      fullName: target.studentName || "",
      error: result.error || "send failed",
      status: result.status || 0,
    });
  }

  return {
    attempted: sent + failed,
    sent,
    failed,
    skippedNoEmail,
    skippedDuplicate,
    failures,
    provider: "resend",
  };
}

async function filteredProxyHeaders(request, env, backendUrl = "", bodyText = "") {
  return buildAppsScriptHeaders(request, env, backendUrl, bodyText);
}

async function buildAppsScriptHeaders(request, env, backendUrl = "", bodyText = "") {
  const headers = new Headers();
  const accept = oneLine(request.headers.get("Accept") || "");
  const contentType = oneLine(request.headers.get("Content-Type") || "");
  if (accept) headers.set("Accept", accept);
  if (contentType) headers.set("Content-Type", contentType);
  headers.set("X-IELTS-Worker-Proxy", "1");
  const signingSecret = String(env?.ADMIN_BACKEND_SIGNING_SECRET || "").trim();
  if (signingSecret && backendUrl) {
    const url = new URL(backendUrl);
    const timestamp = String(Date.now());
    const bodyHash = await sha256Base64Url(bodyText);
    const signaturePayload = [
      String(request.method || "GET").toUpperCase(),
      timestamp,
      String(url.search || "").replace(/^\?/, ""),
      bodyHash,
    ].join("\n");
    headers.set("X-IELTS-Worker-Timestamp", timestamp);
    headers.set("X-IELTS-Worker-Body-SHA256", bodyHash);
    headers.set(
      "X-IELTS-Worker-Signature",
      await signBackendProxyPayload(signaturePayload, signingSecret)
    );
  }
  return headers;
}

async function signBackendProxyPayload(payload, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(secret || "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(String(payload || ""))
  );
  return toBase64UrlFromBytes(new Uint8Array(signature));
}

async function buildSignedAppsScriptUrl(rawUrl, method, bodyText, env) {
  const url = new URL(String(rawUrl || ""));
  const signingSecret = String(env?.ADMIN_BACKEND_SIGNING_SECRET || "").trim();
  if (!signingSecret) return url.toString();

  const timestamp = String(Date.now());
  const bodyHash = await sha256Base64Url(bodyText);
  url.searchParams.set("_workerTs", timestamp);
  url.searchParams.set("_workerBodySha256", bodyHash);

  const signaturePayload = [
    String(method || "GET").toUpperCase(),
    timestamp,
    canonicalizeSearchParams(url.searchParams, new Set(["_workerSig"])),
    bodyHash,
  ].join("\n");
  url.searchParams.set(
    "_workerSig",
    await signBackendProxyPayload(signaturePayload, signingSecret)
  );
  return url.toString();
}

function canonicalizeSearchParams(searchParams, exclude = new Set()) {
  const pairs = [];
  searchParams.forEach((value, key) => {
    if (exclude.has(key)) return;
    pairs.push([String(key || ""), String(value || "")]);
  });
  pairs.sort((a, b) => {
    if (a[0] === b[0]) return a[1].localeCompare(b[1]);
    return a[0].localeCompare(b[0]);
  });
  return pairs
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
}
function buildWritingSamplesFromSheet(csvText) {
  const rows = parseCsv(csvText);
  if (!rows.length) return [];

  const samples = [];
  rows.forEach((row) => {
    const cols = Array.isArray(row) ? row : [];
    const col0 = String(cols[0] || "").trim();
    const col1 = String(cols[1] || "").trim();
    const col2 = String(cols[2] || "").trim();
    const col3 = String(cols[3] || "").trim();
    const col5 = String(cols[5] || "").trim();

    if (col1 === "Name") return;

    if (col2 !== "Task 1" && col2 !== "Task 2") return;

    const promptText = plainText(col1);
    if (promptText.replace(/\s+/g, " ").trim().length < 20) return;

    samples.push({
      promptKey: normalizePromptKey(col1),
      promptText,
      taskKey: col2 === "Task 1" ? "task1" : "task2",
      label: formatSampleLabel(col3),
      bandScore: formatBand(col3),
      explanation: plainText(col5 || "Stored student essay from the writing sheet."),
      sampleAnswer: col0,
      correctedForm: "",
    });
  });
  return samples;
}

function isValidUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ""));
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function buildSubmissionMetaKey(row) {
  return [
    normalizeMatchString(row?.submittedAt || row?.submitted_at || ""),
    normalizeMatchString(row?.studentFullName || row?.student_full_name || ""),
    normalizeMatchString(row?.examId || row?.exam_id || row?.active_test_id || ""),
    normalizeMatchString(row?.reason || ""),
  ].join("::");
}

function buildSubmissionMetaKeyWithOrganization(row) {
  const organizationId = normalizeOrganizationId(row?.organizationId || row?.organization_id || "");
  const base = buildSubmissionMetaKey(row);
  if (!base) return "";
  return organizationId ? `${organizationId}::${base}` : base;
}

function buildSubmissionLookupKeys(row, preferredOrganizationId = "") {
  const base = buildSubmissionMetaKey(row);
  const organizationId = normalizeOrganizationId(
    row?.organizationId || row?.organization_id || preferredOrganizationId || ""
  );
  const keys = [];
  if (base && organizationId) keys.push(`${organizationId}::${base}`);
  if (base) keys.push(base);
  return Array.from(new Set(keys.filter(Boolean)));
}

function buildSubmissionScoreKey(row) {
  const key = buildSubmissionMetaKeyWithOrganization(row);
  return key ? `score:${key}` : "";
}

function extractFinalPayloadSummary(finalPayload, auth, tenant) {
  const writing = finalPayload?.writing || {};
  const listening = finalPayload?.listening || {};
  const reading = finalPayload?.reading || {};
  const organizationId = normalizeOrganizationId(finalPayload?.organizationId || tenant?.organizationId || "");
  const submittedAt = oneLine(finalPayload?.submittedAt || writing?.submittedAt || reading?.submittedAt || listening?.submittedAt || "");
  const studentFullName = oneLine(
    finalPayload?.studentFullName ||
    writing?.studentFullName ||
    auth?.user?.user_metadata?.name ||
    auth?.user?.user_metadata?.preferred_name ||
    deriveNameFromEmail(auth?.user?.email || "")
  );
  const examId = oneLine(finalPayload?.examId || writing?.examId || reading?.examId || listening?.examId || "");
  const reason = oneLine(finalPayload?.reason || writing?.reason || reading?.reason || listening?.reason || "");
  const loginEmail = normalizeEmail(finalPayload?.loginEmail || auth?.user?.email || finalPayload?.email || "");
  const email = loginEmail || normalizeEmail(finalPayload?.studentEmail || finalPayload?.email || auth?.user?.email || "");
  const provider = oneLine(finalPayload?.signInMethod || auth?.user?.app_metadata?.provider || "email") || "email";
  return {
    organizationId,
    submittedAt,
    studentFullName,
    examId,
    reason,
    email,
    provider,
    loginEmail,
    studentProfileId: oneLine(finalPayload?.studentProfileId || ""),
    studentIdCode: oneLine(finalPayload?.studentIdCode || ""),
    classroomId: oneLine(finalPayload?.classroomId || ""),
    classroomName: oneLine(finalPayload?.classroomName || ""),
    officialEmail: normalizeEmail(finalPayload?.officialEmail || ""),
  };
}

function buildSubmissionBackupRecord(finalPayload, auth, tenant, options = {}) {
  const summary = extractFinalPayloadSummary(finalPayload, auth, tenant);
  if (!summary.organizationId || !summary.submittedAt || !summary.studentFullName || !summary.examId || !summary.email) {
    return { ok: false, status: 400, error: "Missing submission backup fields." };
  }
  const payloadJson = stableStringify(finalPayload || {});
  return {
    ok: true,
    key: buildSubmissionMetaKeyWithOrganization(summary),
    record: {
      ...summary,
      backupSource: oneLine(options?.source || "submission-backup"),
      backedUpAt: new Date().toISOString(),
      payloadBytes: new TextEncoder().encode(payloadJson).length,
      finalPayload,
    },
  };
}

async function writeSubmissionBackup(env, request, auth, finalPayload, options = {}) {
  if (!finalPayload || typeof finalPayload !== "object") {
    return { ok: false, status: 400, error: "Missing submission backup payload." };
  }
  const tenant = resolveTenantContext(request, env);
  await applyStudentProfileToSubmissionPayload(env, auth, finalPayload, tenant.organizationId).catch(() => finalPayload);
  const built = buildSubmissionBackupRecord(finalPayload, auth, tenant, options);
  if (!built.ok) return built;

  const recoveryRow = buildSubmissionRecoveryRow(built.record, finalPayload, {
    source: oneLine(options?.source || "submission-backup"),
    attemptKind: oneLine(finalPayload?.attemptKind || "full"),
    practiceSection: oneLine(finalPayload?.practiceSection || ""),
    practiceLabel: oneLine(finalPayload?.practiceLabel || ""),
    sheetSyncStatus: "pending",
    summary: {
      payloadBytes: Number(built.record.payloadBytes || 0),
      backupSource: oneLine(built.record.backupSource || ""),
    },
  });
  if (!recoveryRow.ok) return recoveryRow;
  const recoverySaved = await upsertSubmissionRecoveryRow(env, recoveryRow.row).catch((error) => ({
    ok: false,
    status: 500,
    error: error?.message || "Could not save submission recovery row.",
  }));
  let kvBackedUp = false;
  if (env.STUDENT_REGISTRY) {
    kvBackedUp = await bestEffortKvWrite(env.STUDENT_REGISTRY, `submission-backup:${built.key}`, built.record, "submission-backup");
  }
  if (!recoverySaved.ok && !kvBackedUp) {
    return { ok: false, status: recoverySaved.status || 503, error: recoverySaved.error || "Could not save submission recovery row." };
  }
  await upsertStudentRegistry(env, {
    email: built.record.email,
    fullName: built.record.studentFullName,
    provider: built.record.provider,
    isSharedPassword: built.record.provider === "shared-password",
    organizationId: built.record.organizationId,
  });

  const metaRecord = {
    email: built.record.email,
    provider: built.record.provider,
    studentFullName: built.record.studentFullName,
    examId: built.record.examId,
    submittedAt: built.record.submittedAt,
    reason: built.record.reason,
    organizationId: built.record.organizationId,
    updatedAt: built.record.backedUpAt,
    backupAvailable: true,
  };
  if (env.STUDENT_REGISTRY) {
    await bestEffortKvWrite(env.STUDENT_REGISTRY, `submission:${built.key}`, metaRecord, "submission-meta-from-backup");
  }

  const { finalPayload: _omitted, ...publicRecord } = built.record;
  return { ok: true, key: built.key, record: publicRecord };
}

function getObjectiveAnswersFromFinalPayload(finalPayload, section) {
  const bucket = finalPayload?.[section];
  const answers = bucket?.answers;
  return answers && typeof answers === "object" ? answers : {};
}

function scoreObjectiveSectionFromFinalPayload(finalPayload, section) {
  const normalizedSection = oneLine(section || "").toLowerCase();
  if (!["listening", "reading"].includes(normalizedSection)) {
    return { total: null, band: null, totalQuestions: null };
  }
  const sectionPayload = finalPayload?.[normalizedSection] || {};
  // Imported exams store their own id ("imp-full-…") as the section test id. normalizeCoverageTestId
  // turns that into "", which left the section unscored (Test 25 Reading, 26 Nov 2026). Keep imported
  // ids as they are and fall back to the exam number (ielts-full-025 → ielts25).
  const candidates = [
    sectionPayload?.activeTestId,
    sectionPayload?.testId,
    finalPayload?.activeTestId,
    finalPayload?.examId,
  ]
    .map((value) => oneLine(value || "").toLowerCase())
    .filter(Boolean)
    .map((value) => (isImportedTestId(value) ? value : normalizeCoverageTestId(value)))
    .filter(Boolean);
  let baseMap = {};
  for (const candidate of candidates) {
    baseMap = buildObjectiveAnswerMap(candidate, normalizedSection);
    if (Object.keys(baseMap).length) break;
  }
  const answers = getObjectiveAnswersFromFinalPayload(finalPayload, normalizedSection);
  const answerMap = alignGroupedObjectiveAnswerMap(baseMap, answers);
  const questions = Object.keys(answerMap);
  if (!questions.length) return { total: null, band: null, totalQuestions: null };

  let total = 0;
  questions.forEach((q) => {
    const studentValue = answers?.[q] ?? answers?.[String(q)] ?? "";
    if (matchesObjectiveAnswer(studentValue, answerMap[q])) total += 1;
  });
  return {
    total,
    band: objectiveBandFromRaw(normalizedSection, total, questions.length),
    totalQuestions: questions.length,
  };
}

async function resolveStudentProfileForSubmission(env, summary = {}) {
  const organizationId = normalizeOrganizationId(summary?.organizationId || "");
  const studentIdCode = oneLine(summary?.studentIdCode || "");
  if (studentIdCode) {
    const byCode = await getStudentProfileByCode(env, studentIdCode, organizationId).catch(() => null);
    if (byCode) return publicStudentProfile(byCode);
  }
  const officialEmail = normalizeEmail(summary?.officialEmail || "");
  if (officialEmail) {
    const byOfficialEmail = await getStudentProfileByOfficialEmail(env, officialEmail, organizationId).catch(() => null);
    if (byOfficialEmail) return publicStudentProfile(byOfficialEmail);
  }
  const loginEmail = normalizeEmail(summary?.loginEmail || summary?.email || "");
  if (loginEmail) {
    const byLinkedEmail = await getStudentProfileByLinkedEmail(env, loginEmail, organizationId).catch(() => null);
    if (byLinkedEmail) return publicStudentProfile(byLinkedEmail);
  }
  return null;
}

async function buildExamAttemptRowFromFinalPayload(env, finalPayload, appsResponse, auth, tenant) {
  const summary = extractFinalPayloadSummary(finalPayload, auth, tenant);
  if (!summary.submittedAt || !summary.studentFullName || !summary.examId) return null;
  const profile = await resolveStudentProfileForSubmission(env, summary);
  const listeningScore = scoreObjectiveSectionFromFinalPayload(finalPayload, "listening");
  const readingScore = scoreObjectiveSectionFromFinalPayload(finalPayload, "reading");
  const writing = finalPayload?.writing || {};
  const task1 = String(writing?.answers?.task1 || "");
  const task2 = String(writing?.answers?.task2 || "");
  const finalWritingBand = toNullableBand(
    appsResponse?.finalWritingBand ??
    appsResponse?.result?.finalWritingBand ??
    writing?.finalWritingBand ??
    null
  );
  const overallBand = toRoundedOverallBand([
    listeningScore.band,
    readingScore.band,
    finalWritingBand,
  ]);
  const activeTestId = normalizeCoverageTestId(
    finalPayload?.activeTestId ||
    finalPayload?.listening?.activeTestId ||
    finalPayload?.reading?.activeTestId ||
    finalPayload?.examId ||
    ""
  );

  return {
    user_id: (() => { const id = oneLine(auth?.user?.id || auth?.user?.sub || ""); return isValidUuid(id) ? id : null; })(),
    user_email: normalizeEmail(summary.loginEmail || summary.email || auth?.user?.email || "") || null,
    organization_id: summary.organizationId || getPrimaryOrganizationId(env),
    student_full_name: profile?.fullName || summary.studentFullName,
    student_profile_id: profile?.id || summary.studentProfileId || null,
    student_id_code: profile?.studentIdCode || summary.studentIdCode || null,
    classroom_id: profile?.classroomId || summary.classroomId || null,
    official_email: profile?.officialEmail || summary.officialEmail || null,
    exam_id: summary.examId,
    active_test_id: activeTestId || summary.examId,
    submitted_at: summary.submittedAt,
    reason: summary.reason || "Student submitted exam.",
    listening_test_id: oneLine(finalPayload?.listening?.testId || "") || null,
    reading_test_id: oneLine(finalPayload?.reading?.testId || "") || null,
    writing_test_id: oneLine(finalPayload?.writing?.testId || "") || null,
    writing_task1: task1,
    writing_task2: task2,
    task1_words: toNullableNumber(writing?.wordCount?.task1) ?? 0,
    task2_words: toNullableNumber(writing?.wordCount?.task2) ?? 0,
    final_payload: finalPayload,
    listening_total: listeningScore.total,
    listening_band: listeningScore.band,
    reading_total: readingScore.total,
    reading_band: readingScore.band,
    final_writing_band: finalWritingBand,
    overall_band: overallBand,
    listening_total_questions: listeningScore.totalQuestions,
    reading_total_questions: readingScore.totalQuestions,
  };
}

function isUserIdConstraintError(error) {
  const msg = String(error || "").toLowerCase();
  return msg.includes("user_id") && (msg.includes("foreign key") || msg.includes("uuid") || msg.includes("invalid input syntax"));
}

async function mirrorFullExamSubmissionToSupabase(env, finalPayload, appsResponse, auth, tenant) {
  const row = await buildExamAttemptRowFromFinalPayload(env, finalPayload, appsResponse, auth, tenant);
  if (!row) return { ok: false, error: "No exam attempt row built." };
  let res = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
    method: "POST",
    query: { on_conflict: "submitted_at,student_full_name,exam_id" },
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: row,
  });
  if (!res.ok && isUserIdConstraintError(res.error)) {
    console.warn("[submission-sync] user_id constraint error, retrying with null", { error: res.error });
    res = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
      method: "POST",
      query: { on_conflict: "submitted_at,student_full_name,exam_id" },
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: { ...row, user_id: null },
    });
  }
  if (!res.ok) throw new Error(res.error || `Supabase HTTP ${res.status}`);
  console.log("[submission-sync] supabase mirror complete", {
    examId: row.exam_id || "",
    submittedAt: row.submitted_at || "",
    organizationId: row.organization_id || "",
  });
  return { ok: true };
}

function getSubmissionInboxTableName() {
  return "submission_inbox";
}

function isMissingSubmissionInboxTable(result) {
  const raw = String(result?.error || result?.data?.message || result?.data?.code || "").toLowerCase();
  return raw.includes("submission_inbox") && (
    raw.includes("does not exist") ||
    raw.includes("could not find") ||
    raw.includes("schema cache") ||
    raw.includes("42p01") ||
    raw.includes("pgrst")
  );
}

function inferFinalSubmissionSection(finalPayload = {}) {
  const attemptKind = oneLine(finalPayload?.attemptKind || "").toLowerCase();
  const practiceSection = oneLine(finalPayload?.practiceSection || "").toLowerCase();
  if (attemptKind === "practice") return practiceSection || "practice";
  const examId = oneLine(finalPayload?.examId || "").toLowerCase();
  if (examId.includes("practice-listening")) return "listening";
  if (examId.includes("practice-reading")) return "reading";
  if (examId.includes("practice-writing")) return "writing";
  if (examId.includes("practice-speaking")) return "speaking";
  return "full mock";
}

function normalizeSubmissionId(value) {
  return oneLine(value || "").replace(/[^a-zA-Z0-9:_-]+/g, "-").slice(0, 160);
}

function buildSubmissionIdentityValue(summary = {}) {
  return oneLine(
    summary.studentIdCode ||
    summary.officialEmail ||
    summary.loginEmail ||
    summary.email ||
    summary.studentProfileId ||
    summary.studentFullName ||
    "unknown-student"
  ).toLowerCase();
}

async function buildSubmissionInboxRecord(finalPayload, auth, tenant, requestedSubmissionId = "") {
  const normalizedPayload = finalPayload && typeof finalPayload === "object" ? finalPayload : {};
  const summary = extractFinalPayloadSummary(normalizedPayload, auth, tenant);
  const section = inferFinalSubmissionSection(normalizedPayload);
  const payloadHash = await sha256Base64Url(stableStringify(normalizedPayload));
  const submittedAtClient = oneLine(summary.submittedAt || new Date().toISOString());
  const logicalIdempotencyKey = [
    normalizeOrganizationId(summary.organizationId || tenant?.organizationId || getPrimaryOrganizationId({})),
    buildSubmissionIdentityValue(summary),
    oneLine(summary.examId || "unknown-test").toLowerCase(),
    section,
    submittedAtClient,
  ].map((part) => String(part || "").trim()).join("|");
  const idempotencyKey = `${logicalIdempotencyKey}|hash:${payloadHash}`;
  const submissionId = normalizeSubmissionId(
    requestedSubmissionId ||
    normalizedPayload.submissionId ||
    `sub_${payloadHash.slice(0, 20)}_${Date.now()}`
  );
  normalizedPayload.submissionId = submissionId;
  return {
    submissionId,
    idempotencyKey,
    logicalIdempotencyKey,
    payloadHash,
    section,
    summary,
    finalPayload: normalizedPayload,
    row: {
      submission_id: submissionId,
      idempotency_key: idempotencyKey,
      logical_idempotency_key: logicalIdempotencyKey,
      organization_id: normalizeOrganizationId(summary.organizationId || tenant?.organizationId || getPrimaryOrganizationId({})),
      student_id: oneLine(summary.studentIdCode || summary.studentProfileId || ""),
      student_name: oneLine(summary.studentFullName || ""),
      official_email: normalizeEmail(summary.officialEmail || ""),
      login_email: normalizeEmail(summary.loginEmail || summary.email || ""),
      test_id: oneLine(summary.examId || ""),
      section,
      submitted_at_client: submittedAtClient,
      payload_hash: payloadHash,
      raw_payload: normalizedPayload,
      processing_status: "received",
      backup_status: "pending",
    },
  };
}

function validateFinalSubmissionPayload(finalPayload, summary) {
  if (!finalPayload || typeof finalPayload !== "object") return { ok: false, error: "Submission payload is missing." };
  if (!summary?.organizationId) return { ok: false, error: "Missing organization id." };
  if (!summary?.studentFullName && !summary?.studentIdCode && !summary?.loginEmail && !summary?.officialEmail) {
    return { ok: false, error: "Missing student identity." };
  }
  if (!summary?.examId) return { ok: false, error: "Missing test id." };
  if (!summary?.submittedAt || Number.isNaN(Date.parse(summary.submittedAt))) {
    return { ok: false, error: "Missing or invalid submitted_at timestamp." };
  }
  const hasPayload =
    finalPayload.listening ||
    finalPayload.reading ||
    finalPayload.writing ||
    finalPayload.speaking ||
    finalPayload.answers;
  if (!hasPayload) return { ok: false, error: "Submission does not contain any answer payload." };
  return { ok: true };
}

async function getSubmissionInboxRow(env, submissionId) {
  const id = normalizeSubmissionId(submissionId);
  if (!id) return null;
  const res = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionInboxTableName()}`, {
    query: {
      select: "*",
      submission_id: `eq.${id}`,
      limit: "1",
    },
  });
  if (!res.ok) return null;
  return Array.isArray(res.data) ? res.data[0] || null : null;
}

async function getSubmissionInboxRowsByLogicalKey(env, logicalKey, organizationId = "") {
  const key = oneLine(logicalKey || "");
  if (!key) return [];
  const res = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionInboxTableName()}`, {
    query: {
      select: "*",
      logical_idempotency_key: `eq.${key}`,
      ...(organizationId ? { organization_id: `eq.${normalizeOrganizationId(organizationId)}` } : {}),
      limit: "20",
    },
  });
  if (!res.ok) return [];
  return Array.isArray(res.data) ? res.data : [];
}

async function patchSubmissionInboxRow(env, submissionId, patch = {}) {
  const id = normalizeSubmissionId(submissionId);
  if (!id) return { ok: false, status: 400, error: "Missing submission id." };
  return supabaseServiceRequest(env, `/rest/v1/${getSubmissionInboxTableName()}`, {
    method: "PATCH",
    query: {
      submission_id: `eq.${id}`,
      select: "*",
    },
    headers: { Prefer: "return=representation" },
    body: patch,
  });
}

async function storeSubmissionInboxFallback(env, record, reason = "") {
  const recoveryRow = buildSubmissionRecoveryRow(record.summary, record.finalPayload, {
    source: "durable-finalize-fallback",
    sheetSyncStatus: "pending",
    summary: {
      durableInboxFallback: true,
      durableInboxFallbackReason: oneLine(reason || "submission_inbox unavailable"),
      submissionId: record.submissionId,
      idempotencyKey: record.idempotencyKey,
      logicalIdempotencyKey: record.logicalIdempotencyKey,
      payloadHash: record.payloadHash,
      processingStatus: "received",
      backupStatus: "pending",
      receivedAtServer: new Date().toISOString(),
    },
  });
  if (!recoveryRow.ok) return { ok: false, status: recoveryRow.status || 400, error: recoveryRow.error || "Could not build fallback row." };
  const existingRecovery = await getSubmissionRecoveryRow(env, recoveryRow.submissionKey).catch(() => null);
  if (existingRecovery?.final_payload) {
    const existingHash = await sha256Base64Url(stableStringify(existingRecovery.final_payload)).catch(() => "");
    if (existingHash && existingHash !== record.payloadHash) {
      await patchSubmissionSyncSummary(env, recoveryRow.submissionKey, {
        durableInboxFallback: true,
        processingStatus: "duplicate_conflict",
        syncMonitorResyncStatus: "duplicate_conflict",
        syncMonitorLastError: "Same fallback submission key was received with a different payload hash.",
        conflictingPayloadHash: record.payloadHash,
      }).catch(() => null);
      return { ok: false, status: "duplicate_conflict", error: "A different payload already exists for this fallback submission key." };
    }
    return {
      ok: true,
      status: "already_received",
      storage: "submission_recovery_fallback",
      row: existingRecovery,
      submissionId: record.submissionId,
      submissionKey: recoveryRow.submissionKey,
    };
  }
  const saved = await upsertSubmissionRecoveryRow(env, recoveryRow.row);
  if (!saved.ok) return saved;
  const row = Array.isArray(saved.data) ? saved.data[0] || recoveryRow.row : recoveryRow.row;
  return {
    ok: true,
    status: "accepted",
    storage: "submission_recovery_fallback",
    row,
    submissionId: record.submissionId,
    submissionKey: row.submission_key || recoveryRow.submissionKey,
  };
}

async function ensureSubmissionInboxStored(env, record) {
  const existingBySubmission = await getSubmissionInboxRow(env, record.submissionId);
  if (existingBySubmission) {
    if (oneLine(existingBySubmission.payload_hash || "") === record.payloadHash) {
      return { ok: true, status: "already_received", storage: "submission_inbox", row: existingBySubmission };
    }
    await patchSubmissionInboxRow(env, record.submissionId, {
      processing_status: "duplicate_conflict",
      last_error: "Same submission_id was received with a different payload hash.",
    }).catch(() => null);
    return { ok: false, status: "duplicate_conflict", storage: "submission_inbox", row: existingBySubmission, error: "Same submission id has a different payload." };
  }

  const conflicts = await getSubmissionInboxRowsByLogicalKey(env, record.logicalIdempotencyKey, record.summary.organizationId);
  const conflictingPayload = conflicts.find((row) => oneLine(row?.payload_hash || "") !== record.payloadHash);
  if (conflictingPayload) {
    await patchSubmissionInboxRow(env, conflictingPayload.submission_id, {
      processing_status: "duplicate_conflict",
      last_error: "Same logical idempotency key was received with a different payload hash.",
    }).catch(() => null);
    return { ok: false, status: "duplicate_conflict", storage: "submission_inbox", row: conflictingPayload, error: "A different payload already exists for this submission identity." };
  }
  const duplicate = conflicts.find((row) => oneLine(row?.payload_hash || "") === record.payloadHash);
  if (duplicate) {
    return { ok: true, status: "already_received", storage: "submission_inbox", row: duplicate };
  }

  const inserted = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionInboxTableName()}`, {
    method: "POST",
    query: { select: "*" },
    headers: { Prefer: "return=representation" },
    body: record.row,
  });
  if (inserted.ok) {
    return {
      ok: true,
      status: "accepted",
      storage: "submission_inbox",
      row: Array.isArray(inserted.data) ? inserted.data[0] || record.row : record.row,
    };
  }
  if (isMissingSubmissionInboxTable(inserted)) {
    return storeSubmissionInboxFallback(env, record, inserted.error || "submission_inbox table missing");
  }
  return inserted;
}

async function writeFinalSubmissionToAppsScriptBackup(env, request, finalPayload) {
  const backend = String(env.ADMIN_BACKEND_URL || "").trim();
  if (!backend) return { ok: false, status: 503, error: "ADMIN_BACKEND_URL is not configured." };
  const bodyText = JSON.stringify(finalPayload || {});
  const backendUrl = new URL(backend);
  backendUrl.searchParams.set("action", "submitExam");
  const signedUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "POST", bodyText, env);
  const syntheticRequest = new Request("https://worker.local/api/admin?action=submitExam", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
  });
  const upstream = await fetch(signedUrl, {
    method: "POST",
    headers: await buildAppsScriptHeaders(request || syntheticRequest, env, signedUrl, bodyText),
    body: bodyText,
  });
  const text = await upstream.text().catch(() => "");
  let data = null;
  try { data = JSON.parse(text); } catch (e) {}
  const ok = upstream.ok && (/^OK\b/i.test(String(text || "").trim()) || data?.ok === true);
  return {
    ok,
    status: upstream.status,
    data,
    error: ok ? "" : oneLine(data?.error || text || `Apps Script HTTP ${upstream.status}`),
  };
}

async function updateFallbackProcessingSummary(env, row, patch = {}) {
  const submissionKey = oneLine(row?.submission_key || "");
  if (!submissionKey) return { ok: false, error: "Missing fallback submission key." };
  const summary = {
    ...getRecoverySummaryObject(row),
    ...patch,
    lastStatusUpdateAt: new Date().toISOString(),
  };
  return updateSubmissionRecoveryRow(env, submissionKey, {
    summary,
    sheet_sync_status: patch.backupStatus === "written" ? "synced" : (patch.backupStatus === "failed" ? "failed" : row.sheet_sync_status || "pending"),
    sheet_synced_at: patch.backupStatus === "written" ? new Date().toISOString() : row.sheet_synced_at || null,
    sheet_last_error: oneLine(patch.backupLastError || row.sheet_last_error || ""),
  });
}

async function processDurableSubmission(env, durable, auth, tenant, request, options = {}) {
  const storage = durable?.storage || "submission_inbox";
  const row = durable?.row || durable;
  const finalPayload = storage === "submission_inbox" ? row?.raw_payload : row?.final_payload;
  const summary = extractFinalPayloadSummary(finalPayload, auth, tenant);
  const validation = validateFinalSubmissionPayload(finalPayload, summary);
  const now = new Date().toISOString();
  const submissionId = oneLine(row?.submission_id || durable?.submissionId || finalPayload?.submissionId || "");
  const initialProcessingStatus = oneLine(row?.processing_status || getRecoverySummaryObject(row).processingStatus || "");
  const shouldSendResultEmail = !["processed", "backup_written", "failed_backup", "reviewed"].includes(initialProcessingStatus);
  const patchStatus = async (patch) => {
    if (storage === "submission_inbox") return patchSubmissionInboxRow(env, submissionId, patch);
    return updateFallbackProcessingSummary(env, row, patch);
  };

  await patchStatus({
    processing_status: validation.ok ? "processing" : "invalid_payload",
    last_error: validation.ok ? "" : validation.error,
    attempt_count: Number(row?.attempt_count || 0) + 1,
  }).catch(() => null);

  if (!validation.ok) {
    console.warn("[submission-pipeline] invalid payload stored", { submissionId, error: validation.error });
    return { ok: false, status: "invalid_payload", error: validation.error };
  }

  // Record the result email first (fast), so it is never lost if later steps are cut off.
  const emailQueued = shouldSendResultEmail
    ? await queueExamReportEmail(env, submissionId, finalPayload).catch((error) => {
        console.warn("[exam-email] queue failed", error?.message || error);
        return false;
      })
    : false;

  try {
    console.log("[submission-pipeline] processing_started", { submissionId, examId: summary.examId });
    await mirrorFullExamSubmissionToSupabase(env, finalPayload, {}, auth, tenant);
    await patchStatus({
      processing_status: "processed",
      last_error: "",
      last_processed_at: now,
    }).catch(() => null);
    try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (e) {}
    console.log("[submission-pipeline] processing_succeeded", { submissionId, examId: summary.examId });
  } catch (error) {
    const message = oneLine(error?.message || error || "Supabase processing failed.");
    await patchStatus({
      processing_status: "failed_processing",
      last_error: message,
      last_processed_at: now,
    }).catch(() => null);
    console.warn("[submission-pipeline] processing_failed", { submissionId, error: message });
    return { ok: false, status: "failed_processing", error: message };
  }

  const previousBackupStatus = oneLine(row?.backup_status || getRecoverySummaryObject(row).backupStatus || "");
  if (previousBackupStatus !== "written" || options.forceBackup === true) {
    try {
      console.log("[submission-pipeline] backup_started", { submissionId, examId: summary.examId });
      const backupResult = await writeFinalSubmissionToAppsScriptBackup(env, request, finalPayload);
      if (!backupResult.ok) throw new Error(backupResult.error || `Apps Script HTTP ${backupResult.status}`);
      await patchStatus({
        processing_status: "backup_written",
        backup_status: "written",
        backupStatus: "written",
        backup_last_error: "",
        backupLastError: "",
        last_backup_at: new Date().toISOString(),
        backup_attempt_count: Number(row?.backup_attempt_count || 0) + 1,
      }).catch(() => null);
      console.log("[submission-pipeline] backup_succeeded", { submissionId, examId: summary.examId });
    } catch (error) {
      const message = oneLine(error?.message || error || "Sheets backup failed.");
      await patchStatus({
        processing_status: "failed_backup",
        backup_status: "failed",
        backupStatus: "failed",
        backup_last_error: message,
        backupLastError: message,
        last_backup_at: new Date().toISOString(),
        backup_attempt_count: Number(row?.backup_attempt_count || 0) + 1,
      }).catch(() => null);
      console.warn("[submission-pipeline] backup_failed", { submissionId, error: message });
    }
  }

  if (shouldSendResultEmail && emailQueued) {
    // Awaited so it stays inside waitUntil. If Cloudflare stops this work early
    // (the Sheets/writing step can be slow), the queued email is sent by the cron sweep.
    const emailResult = await deliverQueuedExamReportEmail(env, submissionId, { requireResult: false }).catch((error) => ({
      ok: false,
      error: error?.message || "threw",
    }));
    console.log("[exam-email]", emailResult.recipient || "(no-recipient)", emailResult.ok ? "sent" : "failed:" + (emailResult.error || emailResult.skipped || ""));
  } else if (shouldSendResultEmail) {
    const emailResult = await sendExamReportEmail(env, finalPayload, {}).catch((error) => ({ ok: false, error: error?.message || "threw" }));
    console.log("[exam-email]", emailResult.recipient || "(no-recipient)", emailResult.ok ? "sent" : "failed:" + (emailResult.error || ""));
  }

  return { ok: true, status: "processed" };
}

async function handleFinalizeSubmission(request, env, ctx = null) {
  if (request.method !== "POST") return json(405, { ok: false, status: "failed_non_retryable", error: "Method not allowed." });
  const auth = await authenticateUser(request, env);
  if (!auth.ok) return json(auth.status, { ok: false, status: "failed_non_retryable", error: auth.error });
  const payload = await request.json().catch(() => null);
  const finalPayload = payload?.finalPayload || payload?.payload || payload;
  if (!finalPayload || typeof finalPayload !== "object") {
    return json(400, { ok: false, status: "failed_non_retryable", error: "Missing final submission payload." });
  }
  const tenant = resolveTenantContext(request, env);
  finalPayload.organizationId = normalizeOrganizationId(finalPayload.organizationId || tenant.organizationId);
  finalPayload.studentEmail = normalizeEmail(finalPayload.studentEmail || auth?.user?.email || "");
  finalPayload.signInMethod = oneLine(finalPayload.signInMethod || auth?.user?.app_metadata?.provider || "email") || "email";
  await applyStudentProfileToSubmissionPayload(env, auth, finalPayload, finalPayload.organizationId).catch(() => null);

  const requestedSubmissionId = normalizeSubmissionId(payload?.submissionId || finalPayload.submissionId || "");
  const record = await buildSubmissionInboxRecord(finalPayload, auth, tenant, requestedSubmissionId);
  const stored = await ensureSubmissionInboxStored(env, record);
  if (!stored.ok) {
    const status = stored.status === "duplicate_conflict" ? "failed_non_retryable" : "failed_retryable";
    return json(stored.status === "duplicate_conflict" ? 409 : (stored.status || 503), {
      ok: false,
      status,
      submissionStatus: stored.status || "inbox_write_failed",
      submissionId: record.submissionId,
      error: stored.error || "Could not durably store submission.",
    });
  }

  console.log(stored.status === "already_received" ? "[submission-pipeline] duplicate_received" : "[submission-pipeline] submission_received", {
    submissionId: record.submissionId,
    storage: stored.storage,
    examId: record.summary.examId,
  });

  const shouldProcess =
    stored.status === "accepted" ||
    ["received", "failed_processing", "failed_backup"].includes(oneLine(stored.row?.processing_status || getRecoverySummaryObject(stored.row).processingStatus || ""));
  if (shouldProcess) {
    const processWork = processDurableSubmission(env, stored, auth, tenant, request).catch((error) => {
      console.warn("[submission-pipeline] waitUntil processing crashed", error?.message || error);
    });
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(processWork);
    else processWork.catch(() => null);
  }

  return json(stored.status === "already_received" ? 200 : 202, {
    ok: true,
    status: stored.status === "already_received" ? "already_received" : "accepted",
    submissionId: record.submissionId,
    idempotencyKey: record.idempotencyKey,
    storage: stored.storage,
    processingStatus: oneLine(stored.row?.processing_status || getRecoverySummaryObject(stored.row).processingStatus || "received"),
    backupStatus: oneLine(stored.row?.backup_status || getRecoverySummaryObject(stored.row).backupStatus || "pending"),
    message: "Submission safely received by the server.",
  });
}

function getRecoverySummaryObject(row) {
  const summary = row?.summary;
  if (summary && typeof summary === "object" && !Array.isArray(summary)) return summary;
  if (typeof summary === "string" && summary.trim()) {
    try {
      const parsed = JSON.parse(summary);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
      return {};
    }
  }
  return {};
}

function buildSubmissionSyncIdentity(row = {}) {
  return {
    organizationId: normalizeOrganizationId(row.organization_id || row.organizationId || ""),
    submittedAt: oneLine(row.submitted_at || row.submittedAt || ""),
    examId: oneLine(row.exam_id || row.examId || ""),
    studentFullName: oneLine(row.student_full_name || row.studentFullName || ""),
    studentIdCode: oneLine(row.student_id_code || row.studentIdCode || ""),
    officialEmail: normalizeEmail(row.official_email || row.officialEmail || ""),
    userEmail: normalizeEmail(row.user_email || row.userEmail || ""),
    loginEmail: normalizeEmail(row.login_email || row.loginEmail || ""),
  };
}

function buildSubmissionSyncMatchKeys(identity = {}) {
  const organizationId = normalizeOrganizationId(identity.organizationId || "");
  const submittedAt = oneLine(identity.submittedAt || "");
  const examId = oneLine(identity.examId || "").toLowerCase();
  if (!organizationId || !submittedAt || !examId) return [];
  const keys = [];
  const base = `${organizationId}|${submittedAt}|${examId}`;
  const add = (kind, value) => {
    const normalized = String(value || "").trim().toLowerCase();
    if (normalized) keys.push(`${base}|${kind}:${normalized}`);
  };
  add("name", identity.studentFullName);
  add("code", identity.studentIdCode);
  add("official", identity.officialEmail);
  add("user", identity.userEmail);
  add("login", identity.loginEmail);
  return Array.from(new Set(keys));
}

function addSubmissionSyncAttemptToIndex(index, attempt = {}) {
  const keys = buildSubmissionSyncMatchKeys(buildSubmissionSyncIdentity(attempt));
  keys.forEach((key) => {
    const existing = index.get(key) || [];
    existing.push(attempt);
    index.set(key, existing);
  });
}

function getSubmissionSyncMatches(index, identity = {}) {
  const matches = new Map();
  buildSubmissionSyncMatchKeys(identity).forEach((key) => {
    (index.get(key) || []).forEach((attempt) => {
      const matchId = oneLine(attempt?.id || `${attempt?.submitted_at || ""}:${attempt?.student_full_name || ""}:${attempt?.exam_id || ""}`);
      if (matchId) matches.set(matchId, attempt);
    });
  });
  return Array.from(matches.values());
}

function inferSubmissionSection(row, finalPayload) {
  const attemptKind = oneLine(row?.attempt_kind || finalPayload?.attemptKind || "").toLowerCase();
  const practiceSection = oneLine(row?.practice_section || finalPayload?.practiceSection || "").toLowerCase();
  if (attemptKind === "practice") return practiceSection || "practice";
  const examId = oneLine(row?.exam_id || finalPayload?.examId || "").toLowerCase();
  if (examId.includes("practice-listening")) return "listening practice";
  if (examId.includes("practice-reading")) return "reading practice";
  if (examId.includes("practice-writing")) return "writing practice";
  if (examId.includes("practice-speaking")) return "speaking practice";
  return "full mock";
}

async function buildSubmissionSyncMonitorRow(row, attemptIndex) {
  const finalPayload = row?.final_payload && typeof row.final_payload === "object" ? row.final_payload : null;
  const summary = getRecoverySummaryObject(row);
  const identity = buildSubmissionSyncIdentity(row);
  const matches = getSubmissionSyncMatches(attemptIndex, identity);
  const payloadHash = finalPayload ? await sha256Base64Url(stableStringify(finalPayload)).catch(() => "") : "";
  const reviewed = summary.syncMonitorReviewed === true;
  let status = "missing_from_supabase";
  let errorReason = "";
  if (!finalPayload) {
    status = "invalid_payload";
    errorReason = "No final payload is available in the recovery table.";
  } else if (summary.syncMonitorResyncStatus === "failed") {
    status = "failed_resync";
    errorReason = oneLine(summary.syncMonitorLastError || "Last resync attempt failed.");
  } else if (matches.length > 1) {
    status = "duplicate_possible";
    errorReason = "More than one Supabase result matches this backup.";
  } else if (matches.length === 1) {
    status = summary.syncMonitorResyncStatus === "resynced" ? "resynced" : "synced";
  }
  return {
    sourceType: "recovery",
    submissionKey: oneLine(row?.submission_key || ""),
    deterministicKey: payloadHash
      ? `submission:${identity.organizationId}:${identity.examId}:${identity.submittedAt}:${payloadHash.slice(0, 16)}`
      : oneLine(row?.submission_key || ""),
    studentFullName: identity.studentFullName,
    studentIdCode: identity.studentIdCode,
    email: identity.officialEmail || identity.loginEmail || identity.userEmail,
    classroomName: oneLine(row?.classroom_name || ""),
    testId: identity.examId,
    section: inferSubmissionSection(row, finalPayload),
    attemptKind: oneLine(row?.attempt_kind || finalPayload?.attemptKind || "full") || "full",
    submittedAt: identity.submittedAt,
    organizationId: identity.organizationId,
    status,
    errorReason,
    reviewed,
    sheetSyncStatus: oneLine(row?.sheet_sync_status || ""),
    sheetLastError: oneLine(row?.sheet_last_error || ""),
    backupSource: oneLine(row?.source || ""),
    payloadHash,
    payloadBytes: finalPayload ? new TextEncoder().encode(stableStringify(finalPayload)).length : 0,
    supabaseAttemptIds: matches.map((match) => oneLine(match?.id || "")).filter(Boolean),
    lastCheckedAt: new Date().toISOString(),
  };
}

function buildSubmissionSyncMonitorRowFromInbox(row, attemptIndex) {
  const finalPayload = row?.raw_payload && typeof row.raw_payload === "object" ? row.raw_payload : null;
  const identity = buildSubmissionSyncIdentity({
    organization_id: row?.organization_id || "",
    submitted_at: row?.submitted_at_client || "",
    exam_id: row?.test_id || "",
    student_full_name: row?.student_name || "",
    student_id_code: row?.student_id || "",
    official_email: row?.official_email || "",
    login_email: row?.login_email || "",
  });
  const matches = getSubmissionSyncMatches(attemptIndex, identity);
  const status = oneLine(row?.processing_status || "received");
  const backupStatus = oneLine(row?.backup_status || "pending");
  const errorReason = oneLine(row?.last_error || row?.backup_last_error || "");
  return {
    sourceType: "inbox",
    inboxSubmissionId: oneLine(row?.submission_id || ""),
    submissionKey: `inbox:${oneLine(row?.submission_id || "")}`,
    deterministicKey: oneLine(row?.idempotency_key || ""),
    studentFullName: identity.studentFullName,
    studentIdCode: identity.studentIdCode,
    email: identity.officialEmail || identity.loginEmail || identity.userEmail,
    classroomName: oneLine(finalPayload?.classroomName || ""),
    testId: identity.examId,
    section: oneLine(row?.section || inferSubmissionSection(row, finalPayload)),
    attemptKind: oneLine(finalPayload?.attemptKind || (row?.section === "full mock" ? "full" : "practice")) || "full",
    submittedAt: identity.submittedAt,
    organizationId: identity.organizationId,
    status,
    errorReason,
    reviewed: row?.reviewed === true,
    sheetSyncStatus: backupStatus,
    sheetLastError: oneLine(row?.backup_last_error || ""),
    backupSource: "submission_inbox",
    payloadHash: oneLine(row?.payload_hash || ""),
    payloadBytes: finalPayload ? new TextEncoder().encode(stableStringify(finalPayload)).length : 0,
    supabaseAttemptIds: matches.map((match) => oneLine(match?.id || "")).filter(Boolean),
    lastCheckedAt: new Date().toISOString(),
  };
}

async function loadSubmissionInboxMonitorRows(env, auth, organizationId, limit) {
  const res = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionInboxTableName()}`, {
    query: {
      select: "*",
      order: "received_at_server.desc",
      limit: String(limit),
      ...(auth.isSuperAdmin ? {} : { organization_id: `eq.${organizationId}` }),
    },
  });
  if (!res.ok) {
    if (isMissingSubmissionInboxTable(res)) return [];
    console.warn("[submission-pipeline] monitor inbox load failed", res.error || res.status);
    return [];
  }
  return Array.isArray(res.data) ? res.data.filter((row) => canActorAccessOrganization(auth, row?.organization_id || "")) : [];
}

async function loadSubmissionSyncAttemptIndex(env, auth, organizationId) {
  const query = {
    select: "id,organization_id,submitted_at,student_full_name,exam_id,student_id_code,official_email,user_email",
    order: "submitted_at.desc",
    limit: "5000",
    ...(auth.isSuperAdmin ? {} : { organization_id: `eq.${organizationId}` }),
  };
  const res = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", { query });
  const index = new Map();
  (Array.isArray(res?.data) ? res.data : []).forEach((attempt) => addSubmissionSyncAttemptToIndex(index, attempt));
  return index;
}

async function handleAdminSubmissionSyncMonitor(request, env, auth) {
  const url = new URL(request.url);
  const actorOrganizationId = getActorOrganizationId(auth);
  const statusFilter = oneLine(url.searchParams.get("status") || "");
  const limit = Math.min(500, Math.max(20, Number(url.searchParams.get("limit") || 200)));
  const recoveryRes = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, {
    query: {
      select: "*",
      order: "submitted_at.desc",
      limit: String(limit),
      ...(auth.isSuperAdmin ? {} : { organization_id: `eq.${actorOrganizationId}` }),
    },
  });
  if (!recoveryRes.ok) {
    return json(recoveryRes.status || 502, {
      ok: false,
      error: recoveryRes.error || "Could not load submission recovery rows.",
    });
  }
  const attemptIndex = await loadSubmissionSyncAttemptIndex(env, auth, actorOrganizationId).catch(() => new Map());
  const inboxRows = await loadSubmissionInboxMonitorRows(env, auth, actorOrganizationId, limit).catch(() => []);
  const sourceRows = (Array.isArray(recoveryRes.data) ? recoveryRes.data : [])
    .filter((row) => canActorAccessOrganization(auth, row?.organization_id || ""));
  const rows = inboxRows.map((row) => buildSubmissionSyncMonitorRowFromInbox(row, attemptIndex));
  for (const row of sourceRows) {
    rows.push(await buildSubmissionSyncMonitorRow(row, attemptIndex));
  }
  const filteredRows = statusFilter ? rows.filter((row) => row.status === statusFilter) : rows;
  const counts = rows.reduce((acc, row) => {
    acc[row.status] = (acc[row.status] || 0) + 1;
    return acc;
  }, {});
  return json(200, {
    ok: true,
    summary: {
      scanned: rows.length,
      shown: filteredRows.length,
      missing: counts.missing_from_supabase || 0,
      received: counts.received || 0,
      failedProcessing: counts.failed_processing || 0,
      failedBackup: counts.failed_backup || 0,
      synced: (counts.synced || 0) + (counts.resynced || 0),
      duplicatePossible: counts.duplicate_possible || 0,
      invalidPayload: counts.invalid_payload || 0,
      failedResync: (counts.failed_resync || 0) + (counts.duplicate_conflict || 0),
    },
    rows: filteredRows,
  });
}

async function findExistingExamAttemptsForRecovery(env, recoveryRow) {
  const identity = buildSubmissionSyncIdentity(recoveryRow || {});
  if (!identity.organizationId || !identity.submittedAt || !identity.examId) return [];
  const res = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
    query: {
      select: "id,organization_id,submitted_at,student_full_name,exam_id,student_id_code,official_email,user_email",
      organization_id: `eq.${identity.organizationId}`,
      submitted_at: `eq.${identity.submittedAt}`,
      exam_id: `eq.${identity.examId}`,
      limit: "20",
    },
  });
  if (!res.ok || !Array.isArray(res.data)) return [];
  const index = new Map();
  res.data.forEach((attempt) => addSubmissionSyncAttemptToIndex(index, attempt));
  return getSubmissionSyncMatches(index, identity);
}

function buildSyntheticSubmissionAuthFromRecovery(row, adminAuth) {
  const email = normalizeEmail(row?.login_email || row?.user_email || row?.official_email || adminAuth?.user?.email || "");
  const profileId = oneLine(row?.student_profile_id || "");
  return {
    user: {
      id: isValidUuid(profileId) ? profileId : "",
      email,
      app_metadata: { provider: oneLine(row?.sign_in_method || "recovery-resync") },
      user_metadata: { name: oneLine(row?.student_full_name || "") },
    },
  };
}

async function patchSubmissionSyncSummary(env, submissionKey, patch) {
  const recovery = await getSubmissionRecoveryRow(env, submissionKey);
  if (!recovery) return { ok: false, status: 404, error: "Submission recovery row was not found." };
  const summary = {
    ...getRecoverySummaryObject(recovery),
    ...patch,
  };
  return updateSubmissionRecoveryRow(env, submissionKey, { summary });
}

async function handleAdminResyncSubmission(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const submissionKey = oneLine(payload?.submissionKey || payload?.key || "");
  if (!submissionKey) return json(400, { ok: false, error: "Missing submission key." });

  const recovery = await getSubmissionRecoveryRow(env, submissionKey);
  if (!recovery) return json(404, { ok: false, error: "Submission recovery row was not found." });
  const organizationId = normalizeOrganizationId(recovery.organization_id || "");
  if (!canActorAccessOrganization(auth, organizationId)) {
    return json(403, { ok: false, error: "This submission does not belong to the current tenant." });
  }
  const finalPayload = recovery.final_payload && typeof recovery.final_payload === "object" ? recovery.final_payload : null;
  if (!finalPayload) {
    await patchSubmissionSyncSummary(env, submissionKey, {
      syncMonitorResyncStatus: "failed",
      syncMonitorLastError: "No final payload is available for resync.",
      syncMonitorLastAttemptAt: new Date().toISOString(),
    }).catch(() => null);
    return json(400, { ok: false, error: "No final payload is available for resync." });
  }

  console.log("[submission-sync] resync requested", { submissionKey, examId: recovery.exam_id, organizationId });
  const beforeMatches = await findExistingExamAttemptsForRecovery(env, recovery).catch(() => []);
  if (beforeMatches.length === 1) {
    await patchSubmissionSyncSummary(env, submissionKey, {
      syncMonitorResyncStatus: "synced_existing",
      syncMonitorLastError: "",
      syncMonitorLastAttemptAt: new Date().toISOString(),
    }).catch(() => null);
    return json(200, {
      ok: true,
      status: "synced",
      message: "A matching Supabase result already exists. No duplicate was inserted.",
      supabaseAttemptIds: beforeMatches.map((match) => oneLine(match.id || "")).filter(Boolean),
    });
  }
  if (beforeMatches.length > 1) {
    await patchSubmissionSyncSummary(env, submissionKey, {
      syncMonitorResyncStatus: "duplicate_possible",
      syncMonitorLastError: "Multiple matching Supabase rows already exist.",
      syncMonitorLastAttemptAt: new Date().toISOString(),
    }).catch(() => null);
    return json(409, {
      ok: false,
      status: "duplicate_possible",
      error: "Multiple matching Supabase rows already exist. Review manually before resyncing.",
      supabaseAttemptIds: beforeMatches.map((match) => oneLine(match.id || "")).filter(Boolean),
    });
  }

  try {
    const syntheticAuth = buildSyntheticSubmissionAuthFromRecovery(recovery, auth);
    const tenant = { organizationId: organizationId || getActorOrganizationId(auth) || getPrimaryOrganizationId(env) };
    const result = await mirrorFullExamSubmissionToSupabase(env, finalPayload, {}, syntheticAuth, tenant);
    if (!result.ok) throw new Error(result.error || "Supabase mirror returned false.");
    const afterMatches = await findExistingExamAttemptsForRecovery(env, recovery).catch(() => []);
    await patchSubmissionSyncSummary(env, submissionKey, {
      syncMonitorResyncStatus: "resynced",
      syncMonitorLastError: "",
      syncMonitorLastAttemptAt: new Date().toISOString(),
      syncMonitorResyncedBy: normalizeEmail(auth?.user?.email || ""),
    }).catch(() => null);
    try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (e) {}
    console.log("[submission-sync] resync complete", { submissionKey, matches: afterMatches.length });
    return json(200, {
      ok: true,
      status: "resynced",
      message: "Submission was resynced to Supabase.",
      supabaseAttemptIds: afterMatches.map((match) => oneLine(match.id || "")).filter(Boolean),
    });
  } catch (error) {
    const message = error?.message || "Could not resync submission.";
    await patchSubmissionSyncSummary(env, submissionKey, {
      syncMonitorResyncStatus: "failed",
      syncMonitorLastError: oneLine(message),
      syncMonitorLastAttemptAt: new Date().toISOString(),
    }).catch(() => null);
    console.warn("[submission-sync] resync failed", { submissionKey, error: message });
    return json(500, { ok: false, status: "failed_resync", error: message });
  }
}

function buildSyntheticSubmissionAuthFromInbox(row, adminAuth) {
  const email = normalizeEmail(row?.login_email || row?.official_email || adminAuth?.user?.email || "");
  const studentId = oneLine(row?.student_id || "");
  return {
    user: {
      id: isValidUuid(studentId) ? studentId : "",
      email,
      app_metadata: { provider: "inbox-admin-retry" },
      user_metadata: { name: oneLine(row?.student_name || "") },
    },
  };
}

// Sends a stored submission to the Apps Script sheet again, without touching Supabase. For a submission
// whose sheet write never finished (no answer review, no writing grade). Refuses if the sheet already has
// the row (by submittedAt + name), so it cannot create a duplicate.
async function handleAdminResendSubmissionToSheet(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const submissionKey = oneLine(payload?.submissionKey || "");
  if (!submissionKey) return json(400, { ok: false, error: "Missing submission key." });
  const row = await getSubmissionRecoveryRow(env, submissionKey);
  if (!row) return json(404, { ok: false, error: "Submission recovery row was not found." });
  if (!canActorAccessOrganization(auth, row.organization_id || "")) {
    return json(403, { ok: false, error: "This submission does not belong to the current tenant." });
  }
  const finalPayload = row.final_payload && typeof row.final_payload === "object" ? row.final_payload : null;
  if (!finalPayload) return json(400, { ok: false, error: "No final payload is stored for this submission." });
  const lookup = {
    submittedAt: oneLine(row.submitted_at || finalPayload.submittedAt || ""),
    studentFullName: oneLine(row.student_full_name || finalPayload.studentFullName || ""),
    examId: oneLine(row.exam_id || finalPayload.examId || ""),
    reason: oneLine(row.reason || finalPayload.reason || ""),
  };
  if (payload?.force !== true) {
    const existing = await fetchRawObjectiveDetail(request, env, lookup).catch(() => null);
    if (existing) return json(409, { ok: false, error: "The sheet already has this submission." });
  }
  const result = await writeFinalSubmissionToAppsScriptBackup(env, request, finalPayload);
  await updateFallbackProcessingSummary(env, row, result.ok
    ? { backupStatus: "written", backupLastError: "", last_backup_at: new Date().toISOString() }
    : { backupStatus: "failed", backupLastError: result.error || "", last_backup_at: new Date().toISOString() }).catch(() => null);
  if (!result.ok) return json(502, { ok: false, error: result.error || "Apps Script did not accept the submission." });
  try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (e) {}
  return json(200, { ok: true, message: "Sent to the sheet.", appsScript: result.data || null });
}

async function handleAdminRetrySubmissionProcessing(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const submissionId = normalizeSubmissionId(payload?.submissionId || payload?.inboxSubmissionId || "");
  const forceBackup = payload?.mode === "backup" || payload?.forceBackup === true;
  if (!submissionId) return json(400, { ok: false, error: "Missing inbox submission id." });
  const row = await getSubmissionInboxRow(env, submissionId);
  if (!row) return json(404, { ok: false, error: "Submission inbox row was not found." });
  if (!canActorAccessOrganization(auth, row.organization_id || "")) {
    return json(403, { ok: false, error: "This submission does not belong to the current tenant." });
  }
  console.log("[submission-pipeline] admin_retry_started", { submissionId, forceBackup });
  const retryAuth = buildSyntheticSubmissionAuthFromInbox(row, auth);
  const tenant = { organizationId: normalizeOrganizationId(row.organization_id || getActorOrganizationId(auth) || getPrimaryOrganizationId(env)) };
  const result = await processDurableSubmission(env, { storage: "submission_inbox", row }, retryAuth, tenant, request, { forceBackup });
  if (!result.ok) {
    console.warn("[submission-pipeline] admin_retry_failed", { submissionId, error: result.error || "" });
    return json(500, { ok: false, status: result.status || "failed_processing", error: result.error || "Retry failed." });
  }
  console.log("[submission-pipeline] admin_retry_succeeded", { submissionId });
  return json(200, { ok: true, status: result.status || "processed", message: "Submission retry completed." });
}

async function handleAdminSubmissionRaw(request, env, auth) {
  const url = new URL(request.url);
  const submissionId = normalizeSubmissionId(url.searchParams.get("submissionId") || "");
  const submissionKey = oneLine(url.searchParams.get("submissionKey") || "");
  if (submissionId) {
    const row = await getSubmissionInboxRow(env, submissionId);
    if (!row) return json(404, { ok: false, error: "Submission inbox row was not found." });
    if (!canActorAccessOrganization(auth, row.organization_id || "")) {
      return json(403, { ok: false, error: "This submission does not belong to the current tenant." });
    }
    return json(200, {
      ok: true,
      sourceType: "inbox",
      submission: {
        ...row,
        raw_payload: row.raw_payload || null,
      },
    });
  }
  if (submissionKey) {
    const row = await getSubmissionRecoveryRow(env, submissionKey);
    if (!row) return json(404, { ok: false, error: "Submission recovery row was not found." });
    if (!canActorAccessOrganization(auth, row.organization_id || "")) {
      return json(403, { ok: false, error: "This submission does not belong to the current tenant." });
    }
    return json(200, { ok: true, sourceType: "recovery", submission: row });
  }
  return json(400, { ok: false, error: "Missing submission id or key." });
}

async function retryFailedInboxSubmissions(env, auth = null, options = {}) {
  const limit = Math.min(100, Math.max(1, Number(options.limit || 20)));
  const statuses = ["received", "failed_processing", "failed_backup"];
  const res = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionInboxTableName()}`, {
    query: {
      select: "*",
      processing_status: `in.(${statuses.join(",")})`,
      order: "received_at_server.asc",
      limit: String(limit),
    },
  });
  if (!res.ok) {
    if (!isMissingSubmissionInboxTable(res)) {
      console.warn("[submission-pipeline] scheduled retry load failed", res.error || res.status);
    }
    return { ok: false, processed: 0, failed: 0, error: res.error || "Could not load retry queue." };
  }
  let processed = 0;
  let failed = 0;
  for (const row of Array.isArray(res.data) ? res.data : []) {
    if (auth && !canActorAccessOrganization(auth, row.organization_id || "")) continue;
    const retryAuth = buildSyntheticSubmissionAuthFromInbox(row, auth || {});
    const tenant = { organizationId: normalizeOrganizationId(row.organization_id || getPrimaryOrganizationId(env)) };
    const result = await processDurableSubmission(env, { storage: "submission_inbox", row }, retryAuth, tenant, null, {
      forceBackup: row.processing_status === "failed_backup",
    }).catch((error) => ({ ok: false, error: error?.message || "Retry crashed." }));
    if (result.ok) processed += 1;
    else failed += 1;
  }
  return { ok: true, processed, failed };
}

async function handleAdminMarkSubmissionReviewed(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const inboxSubmissionId = normalizeSubmissionId(payload?.submissionId || payload?.inboxSubmissionId || "");
  const submissionKey = oneLine(payload?.submissionKey || payload?.key || "");
  const reviewed = payload?.reviewed !== false;
  if (inboxSubmissionId) {
    const row = await getSubmissionInboxRow(env, inboxSubmissionId);
    if (!row) return json(404, { ok: false, error: "Submission inbox row was not found." });
    if (!canActorAccessOrganization(auth, row.organization_id || "")) {
      return json(403, { ok: false, error: "This submission does not belong to the current tenant." });
    }
    const result = await patchSubmissionInboxRow(env, inboxSubmissionId, {
      reviewed,
      processing_status: reviewed ? "reviewed" : (row.processing_status === "reviewed" ? "processed" : row.processing_status),
    });
    if (!result.ok) return json(result.status || 500, { ok: false, error: result.error || "Could not update reviewed status." });
    return json(200, { ok: true, reviewed });
  }
  if (!submissionKey) return json(400, { ok: false, error: "Missing submission key." });
  const recovery = await getSubmissionRecoveryRow(env, submissionKey);
  if (!recovery) return json(404, { ok: false, error: "Submission recovery row was not found." });
  if (!canActorAccessOrganization(auth, recovery.organization_id || "")) {
    return json(403, { ok: false, error: "This submission does not belong to the current tenant." });
  }
  const result = await patchSubmissionSyncSummary(env, submissionKey, {
    syncMonitorReviewed: reviewed,
    syncMonitorReviewedAt: new Date().toISOString(),
    syncMonitorReviewedBy: normalizeEmail(auth?.user?.email || ""),
  });
  if (!result.ok) return json(result.status || 500, { ok: false, error: result.error || "Could not update reviewed status." });
  return json(200, { ok: true, reviewed });
}

// Fetch the four component bands from exam_attempts and compute an updated overall.
// Returns { listeningBand, readingBand, finalWritingBand, speakingBand, overallBand }.
// ---------- Admin corrections to Listening/Reading answer marks ----------
// Overrides live in the submission's score meta (KV) as { listening: { "12": true }, reading: { ... } }.
// Corrections are written to both the site-scoped key and the plain key (see writeObjectiveScoreMetaEverywhere),
// so every reader finds them whether or not it knows the organization.
// The same submission time reaches the worker in two spellings: the Apps Script sheet sends
// "2026-11-24T11:17:13.446Z", Supabase sends "2026-11-24T11:17:13.446+00:00" (and trims trailing zeros:
// "…06.34+00:00"). Score-meta keys were built from whichever spelling the caller had, so a correction
// saved from one view was invisible to readers holding the other spelling (the admin page after a
// reload, the student page, the recounts).
function submittedAtKeyVariants(value) {
  const raw = oneLine(value || "");
  const out = [raw];
  const t = Date.parse(raw);
  if (raw && Number.isFinite(t)) {
    const iso = new Date(t).toISOString(); // 2026-11-24T11:17:13.440Z
    out.push(iso);
    const [, head, frac] = iso.match(/^(.*T\d\d:\d\d:\d\d)\.(\d{3})Z$/) || [];
    if (head) {
      const trimmed = frac.replace(/0+$/, "");
      out.push(`${head}${trimmed ? "." + trimmed : ""}+00:00`, `${head}.${frac}+00:00`);
    }
  }
  return Array.from(new Set(out.filter(Boolean)));
}

function canonicalSubmittedAt(value) {
  const raw = oneLine(value || "");
  const t = Date.parse(raw);
  return raw && Number.isFinite(t) ? new Date(t).toISOString() : raw;
}

function canonicalSubmissionLookup(lookup) {
  return { ...lookup, submittedAt: canonicalSubmittedAt(lookup?.submittedAt) };
}

// One canonical home for admin corrections, independent of timestamp spelling and organization.
function buildAnswerOverridesKey(lookup) {
  const base = buildSubmissionMetaKey(canonicalSubmissionLookup(lookup));
  return base ? `answer_overrides:${base}` : "";
}

function legacyScoreMetaKeys(lookup, organizationId = "") {
  const keys = [];
  submittedAtKeyVariants(lookup?.submittedAt).forEach((submittedAt) => {
    buildSubmissionLookupKeys({ ...lookup, submittedAt }, organizationId).forEach((key) => keys.push(`score:${key}`));
  });
  return Array.from(new Set(keys));
}

async function readObjectiveAnswerOverrides(env, lookup, organizationId = "") {
  if (!env?.STUDENT_REGISTRY) return null;
  const canonicalKey = buildAnswerOverridesKey(lookup);
  if (canonicalKey) {
    const record = await readJsonKv(env.STUDENT_REGISTRY, canonicalKey).catch(() => null);
    if (record?.overrides && typeof record.overrides === "object") return record.overrides;
  }
  // Corrections saved before the canonical key existed: newest record under any spelling wins.
  let best = null;
  for (const key of legacyScoreMetaKeys(lookup, organizationId)) {
    const record = await readJsonKv(env.STUDENT_REGISTRY, key).catch(() => null);
    if (!record?.answerOverrides || typeof record.answerOverrides !== "object") continue;
    if (!best || String(record.updatedAt || "") > String(best.updatedAt || "")) best = record;
  }
  return best ? best.answerOverrides : null;
}

async function writeObjectiveAnswerOverrides(env, lookup, overrides, actor = "") {
  const key = buildAnswerOverridesKey(lookup);
  if (!env?.STUDENT_REGISTRY || !key) return;
  await writeJsonKv(env.STUDENT_REGISTRY, key, { overrides, updatedAt: new Date().toISOString(), updatedBy: actor || undefined });
}

// Writes the score patch under the caller's spelling (plain + organization) and under every other
// spelling that already has a record, so no reader keeps a stale total.
async function writeObjectiveScoreMetaEverywhere(env, lookup, organizationId, patch) {
  const targets = [{ ...lookup, organizationId: "" }];
  if (organizationId) targets.push({ ...lookup, organizationId });
  for (const submittedAt of submittedAtKeyVariants(lookup?.submittedAt)) {
    if (submittedAt === lookup.submittedAt) continue;
    for (const org of [organizationId, ""]) {
      const row = { ...lookup, submittedAt, organizationId: org };
      const key = buildSubmissionScoreKey(row);
      if (key && (await readJsonKv(env.STUDENT_REGISTRY, key).catch(() => null))) targets.push(row);
    }
  }
  const seen = new Set();
  for (const row of targets) {
    const key = buildSubmissionScoreKey(row);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    await writeSubmissionScoreMeta(env, row, patch);
  }
}

function sanitizeObjectiveOverrides(value) {
  const out = {};
  ["listening", "reading"].forEach((skill) => {
    const map = value?.[skill];
    if (!map || typeof map !== "object") return;
    Object.keys(map).forEach((key) => {
      const q = Number(key);
      if (Number.isInteger(q) && q >= 1 && q <= 40 && typeof map[key] === "boolean") {
        (out[skill] = out[skill] || {})[String(q)] = map[key];
      }
    });
  });
  return out;
}

function applyObjectiveAnswerOverrides(result, overrides) {
  if (!result || !overrides) return result;
  const out = { ...result };
  ["listening", "reading"].forEach((skill) => {
    const map = overrides?.[skill];
    if (!Array.isArray(result?.[skill]) || !map || typeof map !== "object") return;
    out[skill] = result[skill].map((item) => {
      const key = String(item?.q ?? "");
      if (!Object.prototype.hasOwnProperty.call(map, key)) return item;
      return { ...item, mark: map[key] === true, originalMark: item?.mark === true, overridden: true };
    });
  });
  return out;
}

async function fetchRawObjectiveDetail(request, env, lookup) {
  const params = new URLSearchParams({
    submittedAt: lookup.submittedAt || "",
    studentFullName: lookup.studentFullName || "",
    examId: lookup.examId || "",
    reason: lookup.reason || "",
  });
  const cacheKey = buildObjectiveDetailCacheKey(params);
  const cached = getCachedObjectiveDetail(cacheKey);
  if (cached) return cached;
  const backendUrl = new URL(env.ADMIN_BACKEND_URL);
  params.forEach((value, key) => backendUrl.searchParams.set(key, value));
  backendUrl.searchParams.set("action", "studentObjectiveDetail");
  const signedBackendUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "GET", "", env);
  const response = await fetch(signedBackendUrl, { method: "GET", headers: await filteredProxyHeaders(request, env, signedBackendUrl) });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.ok !== true || !data.result) return null;
  setCachedObjectiveDetail(cacheKey, data.result);
  return data.result;
}

async function handleAdminObjectiveAnswerOverride(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const lookup = {
    submittedAt: oneLine(payload?.submittedAt || ""),
    studentFullName: oneLine(payload?.studentFullName || ""),
    examId: oneLine(payload?.examId || ""),
    reason: oneLine(payload?.reason || ""),
  };
  const skill = oneLine(payload?.skill || "").toLowerCase();
  const q = Number(payload?.q);
  const mark = payload?.mark === true ? true : payload?.mark === false ? false : null; // null = undo the correction
  if (!lookup.submittedAt || !lookup.studentFullName || !lookup.examId) return json(400, { ok: false, error: "Missing result lookup fields." });
  if (!["listening", "reading"].includes(skill)) return json(400, { ok: false, error: "Skill must be listening or reading." });
  if (!Number.isInteger(q) || q < 1 || q > 40) return json(400, { ok: false, error: "Question number must be 1-40." });

  const organizationId = await inferSubmissionOrganizationId(env, lookup, getActorOrganizationId(auth));
  if (!canActorAccessOrganization(auth, organizationId)) {
    return json(403, { ok: false, error: "This result does not belong to the current tenant." });
  }
  const raw = applyAnswerKeyFixesToDetail(await fetchRawObjectiveDetail(request, env, lookup), lookup.examId);
  const rawItems = Array.isArray(raw?.[skill]) ? raw[skill] : [];
  const rawItem = rawItems.find((item) => Number(item?.q) === q);
  if (!rawItem) return json(404, { ok: false, error: "Answer review is not available for this result." });

  // The page sends the corrections it is showing, which avoids losing one to a stale KV read.
  // Without that, fall back to what is stored.
  const stored = await readObjectiveAnswerOverrides(env, lookup, organizationId);
  const overrides = sanitizeObjectiveOverrides(
    payload?.currentOverrides && typeof payload.currentOverrides === "object" ? payload.currentOverrides : stored || {}
  );
  overrides[skill] = overrides[skill] && typeof overrides[skill] === "object" ? overrides[skill] : {};
  if (mark === null || mark === (rawItem.mark === true)) delete overrides[skill][String(q)];
  else overrides[skill][String(q)] = mark;

  const adjusted = applyObjectiveAnswerOverrides(raw, overrides);
  const total = (adjusted[skill] || []).filter((item) => item?.mark === true).length;
  const band = objectiveBandFromRaw(skill, total, (adjusted[skill] || []).length);
  const skillPatch = skill === "listening" ? { listeningTotal: total, listeningBand: band } : { readingTotal: total, readingBand: band };

  await writeObjectiveAnswerOverrides(env, lookup, overrides, normalizeEmail(auth?.user?.email || ""));
  await writeObjectiveScoreMetaEverywhere(env, lookup, organizationId, { answerOverrides: overrides, ...skillPatch });

  const examAttemptQuery = {
    submitted_at: `eq.${lookup.submittedAt}`,
    student_full_name: `eq.${lookup.studentFullName}`,
    exam_id: `eq.${lookup.examId}`,
  };
  if (organizationId) examAttemptQuery.organization_id = `eq.${organizationId}`;
  if (lookup.reason) examAttemptQuery.reason = `eq.${lookup.reason}`;
  const { overallBand } = await deriveUpdatedOverallBand(env, examAttemptQuery, skill === "listening" ? { listeningBand: band } : { readingBand: band });
  await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
    method: "PATCH",
    query: examAttemptQuery,
    body: {
      ...(skill === "listening" ? { listening_total: total, listening_band: band } : { reading_total: total, reading_band: band }),
      ...(overallBand !== null ? { overall_band: overallBand } : {}),
    },
  }).catch(() => null);

  try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (e) {}
  return json(200, { ok: true, result: adjusted, skill, total, band, overallBand });
}

async function deriveUpdatedOverallBand(env, examAttemptQuery, overrides = {}) {
  try {
    const res = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
      query: { ...examAttemptQuery, select: "listening_band,reading_band,final_writing_band,speaking_band", limit: "1" },
    });
    const row = Array.isArray(res.data) ? res.data[0] : null;
    const listeningBand = toNullableBand(overrides.listeningBand ?? row?.listening_band);
    const readingBand   = toNullableBand(overrides.readingBand   ?? row?.reading_band);
    const finalWritingBand = toNullableBand(overrides.finalWritingBand ?? row?.final_writing_band);
    const speakingBand  = toNullableBand(overrides.speakingBand  ?? row?.speaking_band);
    const overallBand   = toRoundedOverallBand([listeningBand, readingBand, finalWritingBand, speakingBand]);
    return { listeningBand, readingBand, finalWritingBand, speakingBand, overallBand };
  } catch (e) {
    return { overallBand: null };
  }
}

function toRoundedOverallBand(parts) {
  const nums = (Array.isArray(parts) ? parts : [])
    .map((value) => toNullableBand(value))
    .filter((value) => value !== null);
  if (!nums.length) return null;
  const avg = nums.reduce((sum, value) => sum + value, 0) / nums.length;
  return Math.round(avg * 2) / 2;
}

async function readSubmissionScoreMeta(env, row) {
  if (!env?.STUDENT_REGISTRY) return {};
  const keys = buildSubmissionLookupKeys(row).map((key) => `score:${key}`);
  const submissionKeys = buildSubmissionLookupKeys(row).map((key) => `submission:${key}`);
  let submissionRecord = {};
  for (const key of submissionKeys) {
    const record = await readJsonKv(env.STUDENT_REGISTRY, key);
    if (record && typeof record === "object") {
      submissionRecord = record;
      break;
    }
  }
  for (const key of keys) {
    const record = await readJsonKv(env.STUDENT_REGISTRY, key);
    if (record && typeof record === "object") return { ...submissionRecord, ...record };
  }
  return submissionRecord;
}

async function writeSubmissionScoreMeta(env, row, patch = {}) {
  const key = buildSubmissionScoreKey(row);
  if (!env?.STUDENT_REGISTRY || !key) return null;
  const current = (await readJsonKv(env.STUDENT_REGISTRY, key)) || {};
  const next = {
    ...current,
    ...patch,
    organizationId:
      normalizeOrganizationId(
        patch?.organizationId || patch?.organization_id || row?.organizationId || row?.organization_id || current?.organizationId || ""
      ) || undefined,
    updatedAt: new Date().toISOString(),
  };
  await writeJsonKv(env.STUDENT_REGISTRY, key, next);
  return next;
}

function buildHydratedAdminSummaryPatch(summary = {}, organizationId = "", options = {}) {
  const includeClassroomName = options?.includeClassroomName === true;
  return {
    organization_id: normalizeOrganizationId(summary?.organizationId || summary?.organization_id || organizationId || "") || null,
    student_profile_id: oneLine(summary?.studentProfileId || summary?.student_profile_id || "") || null,
    student_id_code: oneLine(summary?.studentIdCode || summary?.student_id_code || "") || null,
    classroom_id: oneLine(summary?.classroomId || summary?.classroom_id || "") || null,
    official_email: normalizeEmail(summary?.officialEmail || summary?.official_email || "") || null,
    listening_total: toNullableNumber(summary?.listeningTotal ?? summary?.listening_total),
    listening_band: toNullableBand(summary?.listeningBand ?? summary?.listening_band),
    reading_total: toNullableNumber(summary?.readingTotal ?? summary?.reading_total),
    reading_band: toNullableBand(summary?.readingBand ?? summary?.reading_band),
    final_writing_band: toNullableBand(summary?.finalWritingBand ?? summary?.final_writing_band),
    task1_words: toNullableNumber(summary?.task1Words ?? summary?.task1_words),
    task2_words: toNullableNumber(summary?.task2Words ?? summary?.task2_words),
    task1_band: toNullableBand(summary?.task1Band ?? summary?.task1_band),
    task2_band: toNullableBand(summary?.task2Band ?? summary?.task2_band),
    speaking_band: toNullableBand(summary?.speakingBand ?? summary?.speaking_band),
    overall_band: toNullableBand(summary?.overallBand ?? summary?.overall_band),
    ...(includeClassroomName ? { classroom_name: oneLine(summary?.classroomName || summary?.classroom_name || summary?.classroom || "") } : {}),
  };
}

async function persistHydratedAdminSummary(env, lookupRow, summary = {}) {
  const normalizedOrganizationId = normalizeOrganizationId(summary?.organizationId || summary?.organization_id || lookupRow?.organizationId || lookupRow?.organization_id || "");
  const patch = buildHydratedAdminSummaryPatch(summary, normalizedOrganizationId);
  const recoveryPatch = buildHydratedAdminSummaryPatch(summary, normalizedOrganizationId, {
    includeClassroomName: true,
    includeSpeaking: true,
    includeOverall: true,
  });
  const examAttemptQuery = {
    submitted_at: `eq.${oneLine(lookupRow?.submittedAt || lookupRow?.submitted_at || "")}`,
    student_full_name: `eq.${oneLine(lookupRow?.studentFullName || lookupRow?.student_full_name || "")}`,
    exam_id: `eq.${oneLine(lookupRow?.examId || lookupRow?.exam_id || "")}`,
  };
  if (normalizedOrganizationId) examAttemptQuery.organization_id = `eq.${normalizedOrganizationId}`;
  if (oneLine(lookupRow?.reason || "")) examAttemptQuery.reason = `eq.${oneLine(lookupRow.reason)}`;
  await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
    method: "PATCH",
    query: examAttemptQuery,
    body: patch,
  }).catch(() => null);

  const keys = buildSubmissionLookupKeys({ ...lookupRow, organizationId: normalizedOrganizationId }, normalizedOrganizationId);
  for (const key of keys) {
    await updateSubmissionRecoveryRow(env, key, recoveryPatch).catch(() => null);
  }
}

function mergeSummaryWithScoreMeta(summary, scoreMeta) {
  const task1Band = toNullableBand(scoreMeta?.task1Band ?? summary?.task1Band);
  const task2Band = toNullableBand(scoreMeta?.task2Band ?? summary?.task2Band);
  const finalWritingBand = toEffectiveWritingBand({
    finalWritingBand: scoreMeta?.finalWritingBand ?? summary?.finalWritingBand,
    task1Words: summary?.task1Words,
    task2Words: summary?.task2Words,
    task1Band,
    task2Band,
  });
  const speakingBand = toNullableBand(scoreMeta?.speakingBand ?? summary?.speakingBand);
  // Admin answer corrections store recalculated Listening/Reading scores in the score meta.
  const listeningBand = toNullableBand(scoreMeta?.listeningBand ?? summary?.listeningBand);
  const readingBand = toNullableBand(scoreMeta?.readingBand ?? summary?.readingBand);
  const listeningTotal = toNullableNumber(scoreMeta?.listeningTotal) ?? summary?.listeningTotal;
  const readingTotal = toNullableNumber(scoreMeta?.readingTotal) ?? summary?.readingTotal;
  const overallBand = toRoundedOverallBand([
    listeningBand,
    readingBand,
    finalWritingBand,
    speakingBand,
  ]);
  return {
    ...summary,
    ...(listeningBand !== null ? { listeningBand } : {}),
    ...(readingBand !== null ? { readingBand } : {}),
    ...(listeningTotal !== undefined && listeningTotal !== null ? { listeningTotal } : {}),
    ...(readingTotal !== undefined && readingTotal !== null ? { readingTotal } : {}),
    organizationId: normalizeOrganizationId(scoreMeta?.organizationId || summary?.organizationId || summary?.organization_id || ""),
    studentProfileId: scoreMeta?.studentProfileId || summary?.studentProfileId || "",
    studentIdCode: scoreMeta?.studentIdCode || summary?.studentIdCode || "",
    classroomId: scoreMeta?.classroomId || summary?.classroomId || "",
    classroomName: scoreMeta?.classroomName || summary?.classroomName || "",
    officialEmail: scoreMeta?.officialEmail || summary?.officialEmail || "",
    loginEmail: scoreMeta?.loginEmail || summary?.loginEmail || "",
    task1Band,
    task2Band,
    finalWritingBand,
    speakingBand,
    overallBand,
  };
}

// High-volume brute-force events that must NOT write to KV on every attempt —
// doing so exhausts the KV write quota and breaks student progress saves.
const SECURITY_EVENTS_NO_KV = new Set([
  "shared_login_wrong_password",
  "shared_login_wrong_personal_password",
  "shared_login_wrong_linked_profile_password",
  "shared_login_rate_limited",
  "shared_bypass_wrong_password",
  "shared_bypass_rate_limited",
  "student_id_login_rate_limited",
  "test_password_wrong",
  "test_password_rate_limited",
]);

async function logSecurityEvent(env, request, type, details = {}) {
  const event = {
    type: oneLine(type || "unknown"),
    at: new Date().toISOString(),
    ip: getClientIp(request),
    userAgent: oneLine(request?.headers?.get("user-agent") || ""),
    ...sanitizeTelemetryDetails(details),
  };

  try {
    console.warn("[IELTS security]", JSON.stringify(event));
  } catch (e) {}

  // Skip KV for high-frequency brute-force events to avoid exhausting write quota.
  if (!env?.STUDENT_REGISTRY || !event.type) return event;
  if (SECURITY_EVENTS_NO_KV.has(event.type)) return event;

  // Deduplicate: one record per IP + event-type per day (not one per occurrence).
  const ip = String(event.ip || "noip").replace(/[^a-zA-Z0-9._:-]/g, "_");
  const day = event.at.slice(0, 10);
  const key = `telemetry:${day}:${event.type}:${ip}`;
  try {
    await writeJsonKv(env.STUDENT_REGISTRY, key, event, { expirationTtl: 7 * 24 * 60 * 60 });
  } catch (e) {}
  return event;
}

function sanitizeTelemetryDetails(details) {
  const out = {};
  if (!details || typeof details !== "object") return out;
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "object") continue;
    out[key] = oneLine(String(value));
  }
  return out;
}

function getClientIp(request) {
  return oneLine(
    request?.headers?.get("CF-Connecting-IP") ||
    request?.headers?.get("x-forwarded-for") ||
    ""
  );
}

function buildRateLimitScope(request, email, suffix = "") {
  const ip = getClientIp(request) || "unknown-ip";
  const normalizedEmail = normalizeEmail(email) || "unknown-email";
  return `${ip}:${normalizedEmail}${suffix ? `:${suffix}` : ""}`;
}

async function consumeRateLimit(env, key, options = {}) {
  if (!env?.STUDENT_REGISTRY || !key) return { allowed: true, remaining: Number(options.limit || 0) };
  const now = Date.now();
  const windowMs = Math.max(1000, Number(options.windowMs) || 10 * 60 * 1000);
  const limit = Math.max(1, Number(options.limit) || 8);
  const record = (await readJsonKv(env.STUDENT_REGISTRY, key)) || {};
  const attempts = Array.isArray(record.attempts)
    ? record.attempts.map((value) => Number(value)).filter((value) => Number.isFinite(value) && now - value < windowMs)
    : [];

  if (attempts.length >= limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.max(1000, windowMs - (now - attempts[0])),
    };
  }

  attempts.push(now);
  try {
    await writeJsonKv(env.STUDENT_REGISTRY, key, {
      attempts,
      updatedAt: new Date(now).toISOString(),
    });
  } catch (error) {
    if (!isKvQuotaExceededError(error)) throw error;
    console.warn("[IELTS] KV rate-limit write skipped:", error?.message || error);
  }
  return {
    allowed: true,
    remaining: Math.max(0, limit - attempts.length),
  };
}

async function readJsonKv(binding, key) {
  if (!binding || !key) return null;
  try {
    const raw = await binding.get(key, "text");
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

async function writeJsonKv(binding, key, value) {
  if (!binding || !key) return null;
  await binding.put(key, JSON.stringify(value));
  return value;
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256Base64Url(value) {
  const bytes = new TextEncoder().encode(String(value || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const chars = Array.from(new Uint8Array(digest), (byte) => String.fromCharCode(byte)).join("");
  return btoa(chars).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function normalizeObjectiveQuestionNumbers(questionNumbers) {
  return Array.isArray(questionNumbers)
    ? questionNumbers
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0)
        .sort((a, b) => a - b)
    : [];
}

async function enforceObjectiveCheckLock(env, auth, request, payload) {
  if (!env?.STUDENT_REGISTRY) return { ok: true };
  const email = normalizeEmail(auth?.user?.email || "");
  if (!email) return { ok: true };

  const skill = oneLine(payload?.skill || "").toLowerCase();
  const testId = oneLine(payload?.testId || "").toLowerCase();
  const questionNumbers = normalizeObjectiveQuestionNumbers(payload?.questionNumbers);
  const answers = payload?.answers && typeof payload.answers === "object" ? payload.answers : {};
  if (!skill || !testId || !questionNumbers.length) return { ok: true };

  const normalizedAnswers = {};
  questionNumbers.forEach((q) => {
    normalizedAnswers[String(q)] = String(answers?.[q] ?? answers?.[String(q)] ?? "").trim();
  });

  const key = `objective-check:${email}:${testId}:${skill}:${questionNumbers.join(",")}`;
  const submittedHash = await sha256Base64Url(stableStringify(normalizedAnswers));
  const existing = await readJsonKv(env.STUDENT_REGISTRY, key);
  if (!existing?.answerHash) {
    await writeJsonKv(env.STUDENT_REGISTRY, key, {
      email,
      skill,
      testId,
      questionNumbers,
      answerHash: submittedHash,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return { ok: true };
  }

  if (String(existing.answerHash) !== submittedHash) {
    await logSecurityEvent(env, request, "objective_answer_recheck_blocked", {
      email,
      skill,
      testId,
      questionCount: String(questionNumbers.length),
    });
    return {
      ok: false,
      status: 409,
      error: "This section has already been checked. Refreshing the same review is allowed, but different answers cannot be re-checked.",
    };
  }

  await writeJsonKv(env.STUDENT_REGISTRY, key, {
    ...existing,
    updatedAt: new Date().toISOString(),
  });
  return { ok: true };
}

async function upsertStudentRegistry(env, payload) {
  const email = normalizeEmail(payload?.email);
  if (!env.STUDENT_REGISTRY || !email) return null;

  const key = `student:${email}`;
  const current = (await readJsonKv(env.STUDENT_REGISTRY, key)) || {};
  const provider = oneLine(payload?.provider || current.lastProvider || "email");
  const now = new Date().toISOString();
  const methods = {
    ...(current.methods && typeof current.methods === "object" ? current.methods : {}),
    [provider]: true,
  };
  const nextOrganizationId = normalizeOrganizationId(payload?.organizationId || current.organizationId || "");
  const organizationIds = new Set(
    Array.isArray(current.organizationIds)
      ? current.organizationIds.map((value) => normalizeOrganizationId(value)).filter(Boolean)
      : []
  );
  if (nextOrganizationId) organizationIds.add(nextOrganizationId);

  const next = {
    email,
    organizationId: nextOrganizationId || undefined,
    organizationIds: Array.from(organizationIds),
    fullName: oneLine(payload?.fullName || current.fullName || deriveNameFromEmail(email)),
    firstName: oneLine(payload?.firstName || current.firstName || ""),
    lastName: oneLine(payload?.lastName || current.lastName || ""),
    firstSeenAt: current.firstSeenAt || now,
    lastSeenAt: now,
    lastProvider: provider,
    signInCount: Number(current.signInCount || 0) + 1,
    sharedPasswordSignInCount: Number(current.sharedPasswordSignInCount || 0) + (payload?.isSharedPassword ? 1 : 0),
    methods,
    setupCompleted: payload?.setupCompleted === true || current.setupCompleted === true,
    passwordHash: current.passwordHash || "",
    passwordSalt: current.passwordSalt || "",
    passwordChangedAt: payload?.passwordHash ? now : (current.passwordChangedAt || ""),
    studentProfile: payload?.studentProfile || current.studentProfile || null,
  };
  if (payload?.passwordHash && payload?.passwordSalt) {
    next.passwordHash = payload.passwordHash;
    next.passwordSalt = payload.passwordSalt;
    next.setupCompleted = true;
  }

  const currentProfileId = oneLine(current?.studentProfile?.id || current?.studentProfileId || "");
  const nextProfileId = oneLine(next?.studentProfile?.id || payload?.studentProfile?.id || "");
  const methodsChanged = JSON.stringify(current.methods || {}) !== JSON.stringify(next.methods || {});
  const organizationChanged = normalizeOrganizationId(current.organizationId || "") !== normalizeOrganizationId(next.organizationId || "");
  const profileChanged = currentProfileId !== nextProfileId;
  const namesChanged =
    oneLine(current.fullName || "") !== oneLine(next.fullName || "") ||
    oneLine(current.firstName || "") !== oneLine(next.firstName || "") ||
    oneLine(current.lastName || "") !== oneLine(next.lastName || "");
  const setupChanged = Boolean(current.setupCompleted) !== Boolean(next.setupCompleted);
  const passwordChanged = !!(payload?.passwordHash && payload?.passwordSalt);
  const lastSeenMs = Date.parse(String(current.lastSeenAt || ""));
  const canSkipWrite =
    !methodsChanged &&
    !organizationChanged &&
    !profileChanged &&
    !namesChanged &&
    !setupChanged &&
    !passwordChanged &&
    Number.isFinite(lastSeenMs) &&
    (Date.now() - lastSeenMs) < (1000 * 60 * 60 * 6);

  if (canSkipWrite) {
    return { ...current, lastSeenAt: now };
  }

  try {
    await writeJsonKv(env.STUDENT_REGISTRY, key, next);
  } catch (error) {
    if (!isKvQuotaExceededError(error)) throw error;
    console.warn("[IELTS] KV student registry write skipped:", error?.message || error);
  }
  return next;
}

function isKvQuotaExceededError(error) {
  const message = String(error?.message || error || "");
  return /KV put\(\) limit exceeded for the day/i.test(message);
}

async function authorizeStudentSubmissionAccess(rowLike, auth, request, env) {
  const email = normalizeEmail(auth?.user?.email);
  if (!email) {
    await logSecurityEvent(env, request, "student_submission_missing_email", {});
    return { ok: false, status: 401, error: "Missing student email." };
  }

  const tenant = resolveTenantContext(request, env);
  const organizationId = normalizeOrganizationId(
    rowLike?.organizationId || rowLike?.organization_id || tenant.organizationId
  );
  const lookupRow = {
    ...rowLike,
    organizationId,
  };
  const keys = buildSubmissionLookupKeys(lookupRow, organizationId);
  if (!keys.length) {
    await logSecurityEvent(env, request, "student_submission_missing_lookup_fields", { email });
    return { ok: false, status: 400, error: "Missing submission lookup fields." };
  }

  let record = null;
  if (env.STUDENT_REGISTRY) {
    for (const key of keys) {
      record = await readJsonKv(env.STUDENT_REGISTRY, `submission:${key}`);
      if (record) break;
    }
  }
  if (!record) {
    for (const key of keys) {
      const recovery = await getSubmissionRecoveryRow(env, key);
      if (!recovery) continue;
      record = {
        email: normalizeEmail(recovery.user_email || recovery.login_email || ""),
        loginEmail: normalizeEmail(recovery.login_email || recovery.user_email || ""),
        provider: oneLine(recovery.sign_in_method || "email"),
        studentFullName: oneLine(recovery.student_full_name || ""),
        examId: oneLine(recovery.exam_id || ""),
        submittedAt: oneLine(recovery.submitted_at || ""),
        reason: oneLine(recovery.reason || ""),
        organizationId: normalizeOrganizationId(recovery.organization_id || ""),
        studentProfileId: oneLine(recovery.student_profile_id || ""),
        studentIdCode: oneLine(recovery.student_id_code || ""),
        classroomId: oneLine(recovery.classroom_id || ""),
        classroomName: oneLine(recovery.classroom_name || ""),
        officialEmail: normalizeEmail(recovery.official_email || ""),
      };
      break;
    }
  }
  const linkedProfile = await getLinkedPublicProfileForAuth(env, auth, organizationId).catch(() => null);
  if (record?.email) {
    const recordOrganizationId = normalizeOrganizationId(record.organizationId || organizationId);
    if (organizationId && recordOrganizationId && recordOrganizationId !== organizationId) {
      await logSecurityEvent(env, request, "student_submission_org_mismatch", {
        email,
        organizationId,
        recordOrganizationId,
      });
      return { ok: false, status: 403, error: "This submission is not available for the current account." };
    }
    const recordProfileId = oneLine(record.studentProfileId || "");
    const recordStudentIdCode = oneLine(record.studentIdCode || "");
    const ownsByProfile =
      !!linkedProfile &&
      (
        (!!recordProfileId && recordProfileId === linkedProfile.id) ||
        (!!recordStudentIdCode && recordStudentIdCode === linkedProfile.studentIdCode)
      );
    if (normalizeEmail(record.email) !== email && !ownsByProfile) {
      await logSecurityEvent(env, request, "student_submission_owner_mismatch", {
        email,
        requestedEmail: record.email,
        examId: rowLike?.examId || rowLike?.exam_id || rowLike?.active_test_id || "",
      });
      return { ok: false, status: 403, error: "This submission is not available for the current account." };
    }
    return { ok: true, status: 200, record };
  }

  const canFallbackToSupabase =
    auth?.kind === "supabase" &&
    !!request?.headers?.get("Authorization") &&
    !!env.SUPABASE_URL &&
    !!env.SUPABASE_PUBLISHABLE_KEY;

  if (!canFallbackToSupabase) {
    await logSecurityEvent(env, request, "student_submission_denied_no_registry_match", {
      email,
      examId: rowLike?.examId || rowLike?.exam_id || rowLike?.active_test_id || "",
      organizationId,
    });
    return { ok: false, status: 403, error: "This submission is not available for the current account." };
  }

  const submittedAt = oneLine(rowLike?.submittedAt || rowLike?.submitted_at || "");
  const examId = oneLine(rowLike?.examId || rowLike?.exam_id || rowLike?.active_test_id || "");
  if (!submittedAt || !examId) {
    await logSecurityEvent(env, request, "student_submission_missing_verify_fields", { email, examId });
    return { ok: false, status: 403, error: "This submission is not available for the current account." };
  }

  const verifyUrl = new URL(`${String(env.SUPABASE_URL || "").replace(/\/$/, "")}/rest/v1/exam_attempts`);
  verifyUrl.searchParams.set("select", "id");
  verifyUrl.searchParams.set("submitted_at", `eq.${submittedAt}`);
  verifyUrl.searchParams.set("exam_id", `eq.${examId}`);
  verifyUrl.searchParams.set("user_email", `eq.${email}`);
  if (organizationId) verifyUrl.searchParams.set("organization_id", `eq.${organizationId}`);
  verifyUrl.searchParams.set("limit", "1");

  const verifyRes = await fetch(verifyUrl.toString(), {
    method: "GET",
    headers: {
      Authorization: request.headers.get("Authorization"),
      apikey: String(env.SUPABASE_PUBLISHABLE_KEY || ""),
    },
  });
  const rows = await verifyRes.json().catch(() => null);
  if (!verifyRes.ok || !Array.isArray(rows) || !rows.length) {
    await logSecurityEvent(env, request, "student_submission_supabase_verify_denied", {
      email,
      examId,
      submittedAt,
      organizationId,
    });
    return { ok: false, status: 403, error: "This submission is not available for the current account." };
  }

  return { ok: true, status: 200, record: null };
}

async function studentOwnsSubmission(rowLike, email, env, organizationId = "", linkedProfile = null) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !env?.STUDENT_REGISTRY) return false;

  const normalizedOrganizationId = normalizeOrganizationId(organizationId);
  const resolvedProfile =
    linkedProfile ||
    await getStudentProfileByLinkedEmail(env, normalizedEmail, normalizedOrganizationId).catch(() => null);
  const keys = buildSubmissionLookupKeys(rowLike, normalizedOrganizationId);
  if (!keys.length) return false;

  for (const key of keys) {
    const record = await readJsonKv(env.STUDENT_REGISTRY, `submission:${key}`);
    if (record?.email) {
      const recordOrganizationId = normalizeOrganizationId(record.organizationId || normalizedOrganizationId);
      if (normalizedOrganizationId && recordOrganizationId && recordOrganizationId !== normalizedOrganizationId) {
        return false;
      }
      if (normalizeEmail(record.email) === normalizedEmail) return true;
      const recordProfileId = oneLine(record.studentProfileId || "");
      const recordStudentIdCode = oneLine(record.studentIdCode || "");
      if (resolvedProfile) {
        const resolvedPublicProfile = publicStudentProfile(resolvedProfile) || resolvedProfile;
        if (recordProfileId && recordProfileId === oneLine(resolvedPublicProfile.id || "")) return true;
        if (recordStudentIdCode && recordStudentIdCode === oneLine(resolvedPublicProfile.studentIdCode || resolvedProfile.student_id_code || "")) return true;
      }
      return false;
    }
  }

  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) return false;
  const submittedAt = oneLine(rowLike?.submittedAt || rowLike?.submitted_at || "");
  const examId = oneLine(rowLike?.examId || rowLike?.exam_id || rowLike?.active_test_id || "");
  if (!submittedAt || !examId) return false;

  const verifyUrl = new URL(`${String(env.SUPABASE_URL || "").replace(/\/$/, "")}/rest/v1/exam_attempts`);
  verifyUrl.searchParams.set("select", "id");
  verifyUrl.searchParams.set("submitted_at", `eq.${submittedAt}`);
  verifyUrl.searchParams.set("exam_id", `eq.${examId}`);
  verifyUrl.searchParams.set("user_email", `eq.${normalizedEmail}`);
  if (normalizedOrganizationId) verifyUrl.searchParams.set("organization_id", `eq.${normalizedOrganizationId}`);
  verifyUrl.searchParams.set("limit", "1");

  const verifyRes = await fetch(verifyUrl.toString(), {
    method: "GET",
    headers: {
      apikey: String(env.SUPABASE_PUBLISHABLE_KEY || ""),
      Authorization: `Bearer ${String(env.SUPABASE_PUBLISHABLE_KEY || "")}`,
    },
  }).catch(() => null);
  if (!verifyRes?.ok) return false;
  const rows = await verifyRes.json().catch(() => []);
  return Array.isArray(rows) && rows.length > 0;
}

function getSupabaseServiceKey(env) {
  return String(env?.SUPABASE_SERVICE_ROLE_KEY || env?.SUPABASE_SERVICE_KEY || "").trim();
}

function getSubmissionRecoveryTableName() {
  return "submission_recovery";
}

async function supabaseServiceRequest(env, path, options = {}) {
  const base = String(env?.SUPABASE_URL || "").replace(/\/$/, "");
  const key = getSupabaseServiceKey(env);
  if (!base || !key) {
    return { ok: false, status: 503, error: "Supabase service access is not configured.", data: null };
  }
  const url = new URL(`${base}${path}`);
  Object.entries(options.query || {}).forEach(([name, value]) => {
    if (value !== undefined && value !== null && String(value) !== "") url.searchParams.set(name, String(value));
  });
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    Accept: "application/json",
    ...(options.headers || {}),
  };
  let body;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const response = await fetch(url.toString(), {
    method: options.method || "GET",
    headers,
    body,
  }).catch((error) => ({ ok: false, status: 0, json: async () => ({ error: error?.message || "Network error" }) }));
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    return { ok: false, status: response.status || 500, error: data?.message || data?.error || `Supabase HTTP ${response.status}`, data };
  }
  return { ok: true, status: response.status, data };
}

async function upsertSubmissionRecoveryRow(env, row) {
  if (!row || typeof row !== "object") {
    return { ok: false, status: 400, error: "Missing submission recovery row." };
  }
  const table = getSubmissionRecoveryTableName();
  return supabaseServiceRequest(env, `/rest/v1/${table}`, {
    method: "POST",
    query: { on_conflict: "submission_key", select: "*" },
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: row,
  });
}

async function getSubmissionRecoveryRow(env, submissionKey) {
  const key = oneLine(submissionKey || "");
  if (!key) return null;
  const table = getSubmissionRecoveryTableName();
  const res = await supabaseServiceRequest(env, `/rest/v1/${table}`, {
    query: {
      select: "*",
      submission_key: `eq.${key}`,
      limit: "1",
    },
  });
  if (!res.ok) return null;
  return Array.isArray(res.data) ? res.data[0] || null : null;
}

async function updateSubmissionRecoveryRow(env, submissionKey, patch = {}) {
  const key = oneLine(submissionKey || "");
  if (!key) return { ok: false, status: 400, error: "Missing submission key." };
  const table = getSubmissionRecoveryTableName();
  return supabaseServiceRequest(env, `/rest/v1/${table}`, {
    method: "PATCH",
    query: {
      submission_key: `eq.${key}`,
      select: "*",
    },
    headers: { Prefer: "return=representation" },
    body: patch,
  });
}

function buildSubmissionRecoveryRow(summary, finalPayload, options = {}) {
  // Practice records use their practice_<hash> id as the submission_key so that
  // loadPracticeRecordFromSupabase can find them with a simple eq query.
  const practiceKey = options?.attemptKind === "practice" ? (options?.practiceId || finalPayload?.id || "") : "";
  const submissionKey = practiceKey || buildSubmissionMetaKeyWithOrganization(summary);
  if (!submissionKey) {
    return { ok: false, status: 400, error: "Missing submission recovery key fields." };
  }
  const attemptKind = oneLine(options?.attemptKind || finalPayload?.attemptKind || "full").toLowerCase() || "full";
  return {
    ok: true,
    submissionKey,
    row: {
      submission_key: submissionKey,
      organization_id: normalizeOrganizationId(summary.organizationId || ""),
      attempt_kind: attemptKind,
      source: oneLine(options?.source || "submission-backup") || "submission-backup",
      submitted_at: oneLine(summary.submittedAt || ""),
      exam_id: oneLine(summary.examId || ""),
      active_test_id: oneLine(options?.activeTestId || finalPayload?.activeTestId || finalPayload?.listening?.activeTestId || finalPayload?.reading?.activeTestId || ""),
      practice_section: oneLine(options?.practiceSection || finalPayload?.practiceSection || ""),
      practice_label: oneLine(options?.practiceLabel || finalPayload?.practiceLabel || ""),
      student_full_name: oneLine(summary.studentFullName || ""),
      login_email: normalizeEmail(summary.loginEmail || summary.email || finalPayload?.loginEmail || ""),
      student_email: normalizeEmail(finalPayload?.studentEmail || summary.email || ""),
      user_email: normalizeEmail(summary.email || finalPayload?.loginEmail || ""),
      sign_in_method: oneLine(summary.provider || finalPayload?.signInMethod || ""),
      reason: oneLine(summary.reason || ""),
      student_profile_id: oneLine(summary.studentProfileId || finalPayload?.studentProfileId || "") || null,
      student_id_code: oneLine(summary.studentIdCode || finalPayload?.studentIdCode || "") || null,
      classroom_id: oneLine(summary.classroomId || finalPayload?.classroomId || "") || null,
      classroom_name: oneLine(summary.classroomName || finalPayload?.classroomName || ""),
      official_email: normalizeEmail(summary.officialEmail || finalPayload?.officialEmail || ""),
      sheet_sync_status: oneLine(options?.sheetSyncStatus || "pending") || "pending",
      sheet_synced_at: options?.sheetSyncedAt || null,
      sheet_last_error: oneLine(options?.sheetLastError || ""),
      summary: options?.summary && typeof options.summary === "object" ? options.summary : {},
      final_payload: finalPayload && typeof finalPayload === "object" ? finalPayload : null,
    },
  };
}

function bestEffortKvWrite(binding, key, value, label = "kv-write") {
  if (!binding || !key) return Promise.resolve(false);
  return writeJsonKv(binding, key, value)
    .then(() => true)
    .catch((error) => {
    if (isKvQuotaExceededError(error)) {
      console.warn(`[IELTS] ${label} skipped because KV is over quota:`, error?.message || error);
      return false;
    }
    throw error;
  });
}

function buildAuthLinkIdentity(auth) {
  const email = normalizeEmail(auth?.user?.email || "");
  const rawId = oneLine(auth?.user?.id || "");
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{12}$/i.test(rawId);
  return {
    userId: isUuid ? rawId : "",
    identity: isUuid ? `supabase:${rawId}` : `shared:${email}`,
    email,
  };
}

function publicStudentProfile(row) {
  if (!row) return null;
  const classroom = row.classroom || null;
  const name = oneLine(row.name || "");
  const surname = oneLine(row.surname || "");
  return {
    id: oneLine(row.id || ""),
    organizationId: normalizeOrganizationId(row.organization_id || ""),
    studentIdCode: oneLine(row.student_id_code || ""),
    name,
    surname,
    fullName: `${name} ${surname}`.replace(/\s+/g, " ").trim(),
    classroomId: oneLine(row.classroom_id || classroom?.id || ""),
    classroomName: oneLine(row.classroom_name || classroom?.name || ""),
    officialEmail: normalizeEmail(row.official_email || ""),
    linkedAuthUserId: oneLine(row.linked_auth_user_id || ""),
    linkedAuthIdentity: oneLine(row.linked_auth_identity || ""),
    linkedAuthEmail: normalizeEmail(row.linked_auth_email || ""),
    isActive: row.is_active !== false,
  };
}

function normalizeStudentNameForMatch(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(oglu|oğlu|qizi|qızı)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeStudentNameForMatch(value) {
  return normalizeStudentNameForMatch(value)
    .split(" ")
    .map((token) => token.trim())
    .filter(Boolean);
}

function levenshteinDistance(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  if (!left) return right.length;
  if (!right) return left.length;
  const matrix = Array.from({ length: left.length + 1 }, () => new Array(right.length + 1).fill(0));
  for (let i = 0; i <= left.length; i += 1) matrix[i][0] = i;
  for (let j = 0; j <= right.length; j += 1) matrix[0][j] = j;
  for (let i = 1; i <= left.length; i += 1) {
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );
    }
  }
  return matrix[left.length][right.length];
}

function scoreStudentNameMatch(leftValue, rightValue) {
  const left = normalizeStudentNameForMatch(leftValue);
  const right = normalizeStudentNameForMatch(rightValue);
  if (!left || !right) return 0;
  if (left === right) return 1;

  const leftTokens = tokenizeStudentNameForMatch(left);
  const rightTokens = tokenizeStudentNameForMatch(right);
  const leftSet = new Set(leftTokens);
  const rightSet = new Set(rightTokens);
  const shared = leftTokens.filter((token) => rightSet.has(token)).length;
  const tokenScore = shared / Math.max(leftSet.size || 1, rightSet.size || 1);
  const editScore = 1 - (levenshteinDistance(left, right) / Math.max(left.length, right.length, 1));
  const sameLast = leftTokens.at(-1) && rightTokens.at(-1) && leftTokens.at(-1) === rightTokens.at(-1) ? 0.16 : 0;
  const sameFirst = leftTokens[0] && rightTokens[0] && leftTokens[0] === rightTokens[0] ? 0.1 : 0;
  const sortedMatch =
    leftTokens.slice().sort().join(" ") === rightTokens.slice().sort().join(" ") ? 0.14 : 0;
  const containsBonus = left.includes(right) || right.includes(left) ? 0.12 : 0;
  return Math.max(0, Math.min(1, (tokenScore * 0.55) + (editScore * 0.35) + sameLast + sameFirst + sortedMatch + containsBonus));
}

function pickMostLikelyStudentName(record) {
  if (!record?.nameCounts || !(record.nameCounts instanceof Map)) return "";
  const ranked = Array.from(record.nameCounts.entries())
    .map(([name, count]) => ({ name, count: Number(count || 0), normalized: normalizeStudentNameForMatch(name) }))
    .filter((entry) => entry.normalized)
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return b.normalized.length - a.normalized.length;
    });
  return ranked[0]?.name || "";
}

function buildStudentProfileMatchIndexes(profiles) {
  const byId = new Map();
  const byCode = new Map();
  const byOfficialEmail = new Map();
  const byLinkedEmail = new Map();
  const byExactName = new Map();
  const rows = Array.isArray(profiles) ? profiles.map((row) => publicStudentProfile(row)).filter(Boolean) : [];
  rows.forEach((profile) => {
    if (profile.id) byId.set(profile.id, profile);
    if (profile.studentIdCode) byCode.set(profile.studentIdCode, profile);
    if (profile.officialEmail) byOfficialEmail.set(profile.officialEmail, profile);
    if (profile.linkedAuthEmail) byLinkedEmail.set(profile.linkedAuthEmail, profile);
    const normalizedName = normalizeStudentNameForMatch(profile.fullName);
    if (!normalizedName) return;
    const bucket = byExactName.get(normalizedName) || [];
    bucket.push(profile);
    byExactName.set(normalizedName, bucket);
  });
  return { rows, byId, byCode, byOfficialEmail, byLinkedEmail, byExactName };
}

function buildStudentProfileLoginEmail(profile) {
  const linkedEmail = normalizeEmail(profile?.linkedAuthEmail || "");
  if (linkedEmail) return linkedEmail;
  const officialEmail = normalizeEmail(profile?.officialEmail || "");
  if (officialEmail) return officialEmail;
  const studentIdCode = oneLine(profile?.studentIdCode || "").toLowerCase();
  return studentIdCode ? `${studentIdCode}@student-id.local` : "student@student-id.local";
}

async function getStudentProfileByCode(env, studentIdCode, organizationId = "") {
  const query = {
    select: "*,classroom:classrooms(id,name)",
    student_id_code: `eq.${studentIdCode}`,
    limit: "1",
  };
  if (organizationId) query.organization_id = `eq.${normalizeOrganizationId(organizationId)}`;
  const res = await supabaseServiceRequest(env, "/rest/v1/student_profiles", { query });
  if (!res.ok) return null;
  return Array.isArray(res.data) ? res.data[0] || null : null;
}

async function getStudentProfileByAuth(env, identity, organizationId = "") {
  if (!identity?.identity && !identity?.userId) return null;
  const query = {
    select: "*,classroom:classrooms(id,name)",
    limit: "1",
  };
  if (identity.userId) query.linked_auth_user_id = `eq.${identity.userId}`;
  else query.linked_auth_identity = `eq.${identity.identity}`;
  if (organizationId) query.organization_id = `eq.${normalizeOrganizationId(organizationId)}`;
  const res = await supabaseServiceRequest(env, "/rest/v1/student_profiles", { query });
  if (!res.ok) return null;
  return Array.isArray(res.data) ? res.data[0] || null : null;
}

async function getStudentProfileByLinkedEmail(env, email, organizationId = "") {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) return null;
  const query = {
    select: "*,classroom:classrooms(id,name)",
    linked_auth_email: `eq.${normalizedEmail}`,
    limit: "1",
  };
  if (organizationId) query.organization_id = `eq.${normalizeOrganizationId(organizationId)}`;
  const res = await supabaseServiceRequest(env, "/rest/v1/student_profiles", { query });
  if (!res.ok) return null;
  return Array.isArray(res.data) ? res.data[0] || null : null;
}

async function getStudentProfileByOfficialEmail(env, email, organizationId = "") {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) return null;
  const query = {
    select: "*,classroom:classrooms(id,name)",
    official_email: `eq.${normalizedEmail}`,
    limit: "1",
  };
  if (organizationId) query.organization_id = `eq.${normalizeOrganizationId(organizationId)}`;
  const res = await supabaseServiceRequest(env, "/rest/v1/student_profiles", { query });
  if (!res.ok) return null;
  return Array.isArray(res.data) ? res.data[0] || null : null;
}

function buildStudentProfileMetaPatch(profile) {
  const publicProfile = publicStudentProfile(profile);
  return {
    organizationId: publicProfile.organizationId || "",
    studentProfileId: publicProfile.id || "",
    studentIdCode: publicProfile.studentIdCode || "",
    classroomId: publicProfile.classroomId || "",
    classroomName: publicProfile.classroomName || "",
    officialEmail: publicProfile.officialEmail || "",
  };
}

async function attachStudentProfileToStoredHistory(env, organizationId, email, profile) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail || !profile) return;
  const patch = buildStudentProfileMetaPatch(profile);
  if (env?.STUDENT_REGISTRY) {
    const registryRecord = (await readJsonKv(env.STUDENT_REGISTRY, `student:${normalizedEmail}`)) || {};
    await bestEffortKvWrite(env.STUDENT_REGISTRY, `student:${normalizedEmail}`, {
      ...registryRecord,
      email: normalizedEmail,
      organizationId: patch.organizationId || registryRecord.organizationId || "",
      fullName: profile.fullName || registryRecord.fullName || deriveNameFromEmail(normalizedEmail),
      firstName: profile.name || registryRecord.firstName || "",
      lastName: profile.surname || registryRecord.lastName || "",
      studentProfile: publicStudentProfile(profile),
      updatedAt: new Date().toISOString(),
    }, "student-registry-attach");
  }

  await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, {
    method: "PATCH",
    query: {
      login_email: `eq.${normalizedEmail}`,
      ...(organizationId ? { organization_id: `eq.${normalizeOrganizationId(organizationId)}` } : {}),
    },
    body: {
      student_profile_id: patch.studentProfileId || null,
      student_id_code: patch.studentIdCode || null,
      classroom_id: patch.classroomId || null,
      classroom_name: patch.classroomName || "",
      official_email: patch.officialEmail || null,
    },
  }).catch(() => null);
  await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, {
    method: "PATCH",
    query: {
      user_email: `eq.${normalizedEmail}`,
      ...(organizationId ? { organization_id: `eq.${normalizeOrganizationId(organizationId)}` } : {}),
    },
    body: {
      student_profile_id: patch.studentProfileId || null,
      student_id_code: patch.studentIdCode || null,
      classroom_id: patch.classroomId || null,
      classroom_name: patch.classroomName || "",
      official_email: patch.officialEmail || null,
    },
  }).catch(() => null);
  await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
    method: "PATCH",
    query: {
      user_email: `eq.${normalizedEmail}`,
      ...(organizationId ? { organization_id: `eq.${normalizeOrganizationId(organizationId)}` } : {}),
    },
    body: {
      student_profile_id: patch.studentProfileId || null,
      student_id_code: patch.studentIdCode || null,
      classroom_id: patch.classroomId || null,
      official_email: patch.officialEmail || null,
    },
  }).catch(() => null);

  if (!env?.STUDENT_REGISTRY) return;
  const submissions = await listJsonByPrefix(env.STUDENT_REGISTRY, "submission:", 1000);
  for (const record of submissions) {
    const recordOrg = normalizeOrganizationId(record?.organizationId || "");
    const recordEmail = normalizeEmail(record?.email || record?.loginEmail || "");
    if (recordEmail !== normalizedEmail) continue;
    if (organizationId && recordOrg && recordOrg !== normalizeOrganizationId(organizationId)) continue;
    const nextRecord = {
      ...record,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const key = buildSubmissionMetaKeyWithOrganization(nextRecord);
    if (!key) continue;
    await writeJsonKv(env.STUDENT_REGISTRY, `submission:${key}`, nextRecord);
    const currentScore = (await readJsonKv(env.STUDENT_REGISTRY, `score:${key}`)) || {};
    await writeJsonKv(env.STUDENT_REGISTRY, `score:${key}`, {
      ...currentScore,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
  }

  const backups = await listJsonByPrefix(env.STUDENT_REGISTRY, "submission-backup:", 1000);
  for (const record of backups) {
    const recordOrg = normalizeOrganizationId(record?.organizationId || "");
    const recordEmail = normalizeEmail(record?.email || record?.loginEmail || "");
    if (recordEmail !== normalizedEmail) continue;
    if (organizationId && recordOrg && recordOrg !== normalizeOrganizationId(organizationId)) continue;
    const nextRecord = {
      ...record,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const key = buildSubmissionMetaKeyWithOrganization(nextRecord);
    if (!key) continue;
    await writeJsonKv(env.STUDENT_REGISTRY, `submission-backup:${key}`, nextRecord);
  }

  const practiceRows = await listJsonByPrefix(env.STUDENT_REGISTRY, `practice-user:${normalizedEmail}:`, 1000);
  for (const record of practiceRows) {
    const nextRecord = {
      ...record,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const practiceId = oneLine(record?.id || "");
    if (!practiceId) continue;
    await writeJsonKv(env.STUDENT_REGISTRY, `practice-user:${normalizedEmail}:${practiceId}`, nextRecord);
    await writeJsonKv(env.STUDENT_REGISTRY, `practice-result:${practiceId}`, nextRecord);
  }
}

async function updateStudentProfileById(env, id, patch) {
  const res = await supabaseServiceRequest(env, "/rest/v1/student_profiles", {
    method: "PATCH",
    query: { id: `eq.${id}`, select: "*,classroom:classrooms(id,name)" },
    headers: { Prefer: "return=representation" },
    body: patch,
  });
  if (!res.ok) throw new Error(res.error || "Could not update student profile.");
  return Array.isArray(res.data) ? res.data[0] || null : null;
}

async function listSupabaseHistoricalAttempts(env, organizationId = "") {
  const normalizedOrganizationId = normalizeOrganizationId(organizationId || "");
  const [recoveryRes, attemptsRes] = await Promise.all([
    supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, {
      query: {
        select: "submission_key,organization_id,login_email,user_email,student_full_name,student_profile_id,student_id_code,classroom_id,classroom_name,official_email,submitted_at,exam_id,reason",
        order: "submitted_at.desc",
        limit: "5000",
        ...(normalizedOrganizationId ? { organization_id: `eq.${normalizedOrganizationId}` } : {}),
      },
    }).catch(() => ({ ok: false, data: [] })),
    supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
      query: {
        select: "id,organization_id,user_email,student_full_name,student_profile_id,student_id_code,classroom_id,official_email,submitted_at,exam_id,reason",
        order: "submitted_at.desc",
        limit: "5000",
        ...(normalizedOrganizationId ? { organization_id: `eq.${normalizedOrganizationId}` } : {}),
      },
    }).catch(() => ({ ok: false, data: [] })),
  ]);

  const recovery = (Array.isArray(recoveryRes?.data) ? recoveryRes.data : []).map((row) => ({
    kind: "recovery",
    id: oneLine(row?.submission_key || ""),
    organizationId: normalizeOrganizationId(row?.organization_id || ""),
    email: normalizeEmail(row?.login_email || row?.user_email || ""),
    fullName: oneLine(row?.student_full_name || ""),
    studentProfileId: oneLine(row?.student_profile_id || ""),
    studentIdCode: oneLine(row?.student_id_code || ""),
    submittedAt: oneLine(row?.submitted_at || ""),
    examId: oneLine(row?.exam_id || ""),
    reason: oneLine(row?.reason || ""),
  }));
  const examAttempts = (Array.isArray(attemptsRes?.data) ? attemptsRes.data : []).map((row) => ({
    kind: "exam_attempt",
    id: oneLine(row?.id || ""),
    organizationId: normalizeOrganizationId(row?.organization_id || ""),
    email: normalizeEmail(row?.user_email || ""),
    fullName: oneLine(row?.student_full_name || ""),
    studentProfileId: oneLine(row?.student_profile_id || ""),
    studentIdCode: oneLine(row?.student_id_code || ""),
    submittedAt: oneLine(row?.submitted_at || ""),
    examId: oneLine(row?.exam_id || ""),
    reason: oneLine(row?.reason || ""),
  }));
  return [...recovery, ...examAttempts];
}

async function attachStudentProfileToHistoricalRow(env, row, profile) {
  if (!row?.id || !profile) return;
  const patch = buildStudentProfileMetaPatch(profile);
  if (row.kind === "recovery") {
    await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, {
      method: "PATCH",
      query: { submission_key: `eq.${row.id}` },
      body: {
        student_profile_id: patch.studentProfileId || null,
        student_id_code: patch.studentIdCode || null,
        classroom_id: patch.classroomId || null,
        classroom_name: patch.classroomName || "",
        official_email: patch.officialEmail || null,
      },
    }).catch(() => null);
    return;
  }
  if (row.kind === "exam_attempt") {
    await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
      method: "PATCH",
      query: { id: `eq.${row.id}` },
      body: {
        student_profile_id: patch.studentProfileId || null,
        student_id_code: patch.studentIdCode || null,
        classroom_id: patch.classroomId || null,
        official_email: patch.officialEmail || null,
      },
    }).catch(() => null);
  }
}

function studentRecordBelongsToOrganization(record, organizationId = "") {
  const target = normalizeOrganizationId(organizationId);
  if (!target) return true;
  const orgs = new Set(
    (Array.isArray(record?.organizationIds) ? record.organizationIds : [record?.organizationId])
      .map((value) => normalizeOrganizationId(value))
      .filter(Boolean)
  );
  return orgs.has(target);
}

async function loadScopedClassroomData(env, auth) {
  const organizationId = getActorOrganizationId(auth);
  const classroomQuery = { select: "*", order: "created_at.desc" };
  const studentQuery = { select: "*,classroom:classrooms(id,name)", order: "created_at.desc" };
  // Scope classrooms to the current site even for super admins, so ieltsmock.org
  // doesn't list leznikmock classes (manage those from leznikmock.online/admin).
  if (organizationId) {
    classroomQuery.organization_id = `eq.${organizationId}`;
    studentQuery.organization_id = `eq.${organizationId}`;
  }
  const [classroomsRes, studentsRes] = await Promise.all([
    supabaseServiceRequest(env, "/rest/v1/classrooms", { query: classroomQuery }),
    supabaseServiceRequest(env, "/rest/v1/student_profiles", { query: studentQuery }),
  ]);
  if (!classroomsRes.ok) return { ok: false, status: classroomsRes.status, error: classroomsRes.error, classrooms: [], students: [] };
  if (!studentsRes.ok) return { ok: false, status: studentsRes.status, error: studentsRes.error, classrooms: [], students: [] };
  return {
    ok: true,
    status: 200,
    classrooms: Array.isArray(classroomsRes.data) ? classroomsRes.data : [],
    students: Array.isArray(studentsRes.data) ? studentsRes.data : [],
  };
}

async function handleAdminClassroomStudents(request, env, auth) {
  const loaded = await loadScopedClassroomData(env, auth);
  if (!loaded.ok) return json(loaded.status, { ok: false, error: loaded.error });
  return json(200, {
    ok: true,
    classrooms: loaded.classrooms,
    students: loaded.students.map(publicStudentProfile),
  });
}

async function collectHistoricalIdentityCandidates(env, organizationId = "") {
  const candidates = new Map();
  const observe = (emailValue, fullNameValue, source, seenAt, extra = {}) => {
    const email = normalizeEmail(emailValue);
    const fullName = oneLine(fullNameValue || "");
    if (!email || email.endsWith("@student-id.local")) return;
    const key = email;
    const current = candidates.get(key) || {
      email,
      nameCounts: new Map(),
      sources: new Set(),
      latestSeenAt: "",
      organizationId: normalizeOrganizationId(extra.organizationId || organizationId || ""),
    };
    if (fullName) {
      current.nameCounts.set(fullName, Number(current.nameCounts.get(fullName) || 0) + 1);
    }
    if (source) current.sources.add(source);
    const nextSeenAt = oneLine(seenAt || "");
    if (nextSeenAt && (!current.latestSeenAt || Date.parse(nextSeenAt) > Date.parse(current.latestSeenAt || ""))) {
      current.latestSeenAt = nextSeenAt;
    }
    candidates.set(key, current);
  };

  const registryRows = await listJsonByPrefix(env?.STUDENT_REGISTRY, "student:", 1000);
  registryRows
    .filter((record) => studentRecordBelongsToOrganization(record, organizationId))
    .forEach((record) => {
      observe(record?.email, record?.fullName, "registry", record?.lastSeenAt || record?.updatedAt, { organizationId });
    });

  const submissionRows = await listJsonByPrefix(env?.STUDENT_REGISTRY, "submission:", 1000);
  submissionRows
    .filter((record) => {
      const recordOrg = normalizeOrganizationId(record?.organizationId || "");
      return !organizationId || !recordOrg || recordOrg === normalizeOrganizationId(organizationId);
    })
    .forEach((record) => {
      observe(record?.email, record?.studentFullName, "submission", record?.submittedAt || record?.updatedAt, record);
      observe(record?.loginEmail, record?.studentFullName, "submission-login", record?.submittedAt || record?.updatedAt, record);
    });

  const backupRows = await listJsonByPrefix(env?.STUDENT_REGISTRY, "submission-backup:", 1000);
  backupRows
    .filter((record) => {
      const recordOrg = normalizeOrganizationId(record?.organizationId || "");
      return !organizationId || !recordOrg || recordOrg === normalizeOrganizationId(organizationId);
    })
    .forEach((record) => {
      observe(record?.email, record?.studentFullName, "backup", record?.submittedAt || record?.backedUpAt, record);
      observe(record?.loginEmail, record?.studentFullName, "backup-login", record?.submittedAt || record?.backedUpAt, record);
    });

  const practiceRows = await listJsonByPrefix(env?.STUDENT_REGISTRY, "practice-result:", 1000);
  practiceRows
    .filter((record) => {
      const recordOrg = normalizeOrganizationId(record?.organizationId || "");
      return !organizationId || !recordOrg || recordOrg === normalizeOrganizationId(organizationId);
    })
    .forEach((record) => {
      observe(record?.email, record?.studentFullName, "practice", record?.submittedAt || record?.updatedAt, record);
      observe(record?.loginEmail, record?.studentFullName, "practice-login", record?.submittedAt || record?.updatedAt, record);
    });

  const recoveryRes = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, {
    query: {
      select: "submission_key,organization_id,login_email,user_email,student_full_name,submitted_at,updated_at",
      order: "submitted_at.desc",
      limit: "5000",
      ...(organizationId ? { organization_id: `eq.${normalizeOrganizationId(organizationId)}` } : {}),
    },
  }).catch(() => ({ ok: false, data: [] }));
  (Array.isArray(recoveryRes?.data) ? recoveryRes.data : []).forEach((record) => {
    observe(record?.user_email, record?.student_full_name, "recovery-user", record?.submitted_at || record?.updated_at, record);
    observe(record?.login_email, record?.student_full_name, "recovery-login", record?.submitted_at || record?.updated_at, record);
  });

  const attemptsRes = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
    query: {
      select: "id,organization_id,user_email,student_full_name,submitted_at",
      order: "submitted_at.desc",
      limit: "5000",
      ...(organizationId ? { organization_id: `eq.${normalizeOrganizationId(organizationId)}` } : {}),
    },
  }).catch(() => ({ ok: false, data: [] }));
  (Array.isArray(attemptsRes?.data) ? attemptsRes.data : []).forEach((record) => {
    observe(record?.user_email, record?.student_full_name, "exam-attempt", record?.submitted_at, record);
  });

  return Array.from(candidates.values()).map((candidate) => ({
    ...candidate,
    fullName: pickMostLikelyStudentName(candidate),
    sources: Array.from(candidate.sources),
  }));
}

function chooseBestStudentProfileForCandidate(indexes, candidate) {
  if (!candidate) return { profile: null, confidence: 0, matchType: "none", alternatives: [] };
  const email = normalizeEmail(candidate.email || "");
  if (email) {
    const byLinked = indexes.byLinkedEmail.get(email);
    if (byLinked) return { profile: byLinked, confidence: 1, matchType: "linked-email", alternatives: [] };
    const byOfficial = indexes.byOfficialEmail.get(email);
    if (byOfficial) return { profile: byOfficial, confidence: 1, matchType: "official-email", alternatives: [] };
  }

  const normalizedName = normalizeStudentNameForMatch(candidate.fullName);
  if (!normalizedName) return { profile: null, confidence: 0, matchType: "none", alternatives: [] };

  const exactProfiles = indexes.byExactName.get(normalizedName) || [];
  if (exactProfiles.length === 1) {
    return { profile: exactProfiles[0], confidence: 0.99, matchType: "exact-name", alternatives: [] };
  }
  if (exactProfiles.length > 1) {
    return { profile: null, confidence: 0, matchType: "ambiguous-exact-name", alternatives: exactProfiles.slice(0, 5) };
  }

  const scored = indexes.rows
    .map((profile) => ({
      profile,
      score: scoreStudentNameMatch(candidate.fullName, profile.fullName),
    }))
    .filter((entry) => entry.score >= 0.75)
    .sort((a, b) => b.score - a.score);
  const best = scored[0];
  const second = scored[1];
  const candidateTokens = tokenizeStudentNameForMatch(candidate.fullName);
  const bestTokens = tokenizeStudentNameForMatch(best?.profile?.fullName || "");
  const sameSurname = candidateTokens.at(-1) && bestTokens.at(-1) && candidateTokens.at(-1) === bestTokens.at(-1);
  if (best && best.score >= 0.9 && (!second || best.score - second.score >= 0.08)) {
    return { profile: best.profile, confidence: best.score, matchType: "fuzzy-name", alternatives: scored.slice(1, 5).map((entry) => entry.profile) };
  }
  if (best && sameSurname && best.score >= 0.86 && (!second || best.score - second.score >= 0.05)) {
    return { profile: best.profile, confidence: best.score, matchType: "surname-weighted-fuzzy-name", alternatives: scored.slice(1, 5).map((entry) => entry.profile) };
  }
  return { profile: null, confidence: best?.score || 0, matchType: "no-safe-match", alternatives: scored.slice(0, 5).map((entry) => entry.profile) };
}

async function backfillHistoricalStudentProfiles(env, auth) {
  const loaded = await loadScopedClassroomData(env, auth);
  if (!loaded.ok) throw new Error(loaded.error || "Could not load classroom data.");
  const organizationId = getActorOrganizationId(auth);
  const indexes = buildStudentProfileMatchIndexes(loaded.students);
  const candidates = await collectHistoricalIdentityCandidates(env, organizationId);
  const historicalRows = await listSupabaseHistoricalAttempts(env, organizationId);

  const attachPlan = new Map();
  const unmatched = [];
  const matched = [];
  for (const candidate of candidates) {
    const decision = chooseBestStudentProfileForCandidate(indexes, candidate);
    if (!decision.profile) {
      if (candidate.fullName || candidate.email) {
        unmatched.push({
          email: candidate.email,
          fullName: candidate.fullName || "",
          confidence: Number(decision.confidence || 0),
          matchType: decision.matchType,
          alternatives: (decision.alternatives || []).map((profile) => profile.fullName || profile.studentIdCode).filter(Boolean),
        });
      }
      continue;
    }
    const current = attachPlan.get(candidate.email);
    if (!current || Number(decision.confidence || 0) > Number(current.confidence || 0)) {
      attachPlan.set(candidate.email, {
        email: candidate.email,
        fullName: candidate.fullName || "",
        confidence: Number(decision.confidence || 0),
        matchType: decision.matchType,
        profile: decision.profile,
      });
    }
  }

  for (const match of attachPlan.values()) {
    await attachStudentProfileToStoredHistory(env, organizationId, match.email, match.profile).catch(() => null);
    matched.push({
      email: match.email,
      fullName: match.fullName,
      studentIdCode: match.profile.studentIdCode || "",
      studentFullName: match.profile.fullName || "",
      classroomName: match.profile.classroomName || "",
      confidence: match.confidence,
      matchType: match.matchType,
    });
  }

  let attachedAttemptCount = 0;
  const unmatchedAttempts = [];
  for (const row of historicalRows) {
    const decision = chooseBestStudentProfileForCandidate(indexes, {
      email: row.email,
      fullName: row.fullName,
    });
    if (!decision.profile) {
      if (row.fullName) {
        unmatchedAttempts.push({
          kind: row.kind,
          id: row.id,
          fullName: row.fullName,
          email: row.email,
          confidence: Number(decision.confidence || 0),
          matchType: decision.matchType,
        });
      }
      continue;
    }
    if (row.studentProfileId === decision.profile.id && row.studentIdCode === decision.profile.studentIdCode) continue;
    await attachStudentProfileToHistoricalRow(env, row, decision.profile).catch(() => null);
    attachedAttemptCount += 1;
  }

  return {
    organizationId,
    scannedCandidates: candidates.length,
    scannedAttemptRows: historicalRows.length,
    attachedEmailCount: matched.length,
    attachedAttemptCount,
    unmatchedCount: unmatched.length,
    matched,
    unmatched: unmatched.slice(0, 50),
    unmatchedAttempts: unmatchedAttempts.slice(0, 50),
  };
}

async function maybeAutoBackfillHistoricalStudentProfiles(env, auth, options = {}) {
  if (!auth) return null;
  const force = options?.force === true;
  const scope = auth?.isSuperAdmin ? "super" : (getActorOrganizationId(auth) || "public");
  const now = Date.now();
  const current = AUTO_HISTORY_ATTACH_STATE.get(scope);
  if (!force && current?.running) return current.promise || null;
  if (!force && current?.completedAt && (now - current.completedAt) < AUTO_HISTORY_ATTACH_TTL_MS) {
    return current.result || null;
  }
  const promise = backfillHistoricalStudentProfiles(env, auth)
    .then((report) => {
      AUTO_HISTORY_ATTACH_STATE.set(scope, {
        running: false,
        completedAt: Date.now(),
        result: report,
        promise: null,
      });
      if (Number(report?.attachedEmailCount || 0) > 0 || Number(report?.attachedAttemptCount || 0) > 0) {
        try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (error) {}
      }
      return report;
    })
    .catch((error) => {
      AUTO_HISTORY_ATTACH_STATE.set(scope, {
        running: false,
        completedAt: Date.now(),
        result: null,
        error: error?.message || String(error || ""),
        promise: null,
      });
      return null;
    });
  AUTO_HISTORY_ATTACH_STATE.set(scope, {
    running: true,
    startedAt: now,
    completedAt: current?.completedAt || 0,
    result: current?.result || null,
    promise,
  });
  return promise;
}

function averageNullable(values) {
  const nums = (Array.isArray(values) ? values : []).map((value) => toNullableNumber(value)).filter((value) => value !== null);
  if (!nums.length) return null;
  return Math.round((nums.reduce((sum, value) => sum + value, 0) / nums.length) * 10) / 10;
}

function buildTrailingMonthSeries(attempts, months = 6) {
  const count = Math.max(2, Number(months) || 6);
  const now = new Date();
  const currentStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const keys = [];
  for (let idx = count - 1; idx >= 0; idx -= 1) {
    const point = new Date(Date.UTC(currentStart.getUTCFullYear(), currentStart.getUTCMonth() - idx, 1));
    keys.push(`${point.getUTCFullYear()}-${String(point.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  const grouped = new Map(keys.map((key) => [key, []]));
  (Array.isArray(attempts) ? attempts : []).forEach((row) => {
    const date = new Date(String(row?.submittedAt || ""));
    if (Number.isNaN(date.getTime())) return;
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    if (!grouped.has(key)) return;
    grouped.get(key).push(row);
  });
  return keys.map((key) => {
    const rows = grouped.get(key) || [];
    const [year, month] = key.split("-").map((value) => Number(value));
    const label = new Date(Date.UTC(year, Math.max(0, month - 1), 1)).toLocaleString("en-US", {
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    const activeStudents = new Set(
      rows.map((row) => oneLine(row?.studentProfileId || row?.studentIdCode || row?.studentFullName || "")).filter(Boolean)
    );
    return {
      monthKey: key,
      label,
      attemptCount: rows.length,
      activeStudentCount: activeStudents.size,
      avgOverallBand: averageNullable(rows.map((row) => row?.overallBand)),
    };
  });
}

function resolveAttemptStudentProfile(indexes, row) {
  if (!row) return null;
  const byId = indexes.byId.get(oneLine(row.studentProfileId || ""));
  if (byId) return byId;
  const byCode = indexes.byCode.get(oneLine(row.studentIdCode || ""));
  if (byCode) return byCode;
  const loginEmail = normalizeEmail(row.loginEmail || row.studentEmail || "");
  if (loginEmail) {
    const byLinked = indexes.byLinkedEmail.get(loginEmail);
    if (byLinked) return byLinked;
    const byOfficial = indexes.byOfficialEmail.get(loginEmail);
    if (byOfficial) return byOfficial;
  }
  const officialEmail = normalizeEmail(row.officialEmail || "");
  if (officialEmail) {
    const byOfficial = indexes.byOfficialEmail.get(officialEmail);
    if (byOfficial) return byOfficial;
  }
  const normalizedName = normalizeStudentNameForMatch(row.studentFullName || "");
  const exactProfiles = indexes.byExactName.get(normalizedName) || [];
  if (exactProfiles.length === 1) return exactProfiles[0];
  const decision = chooseBestStudentProfileForCandidate(indexes, {
    email: loginEmail || officialEmail,
    fullName: row.studentFullName || "",
  });
  return decision.profile || null;
}

function summarizeAttemptsForProfile(profile, attempts) {
  const rows = Array.isArray(attempts) ? attempts : [];
  const fullAttempts = rows.filter((row) => !isPracticeExamId(row?.examId));
  const practiceAttempts = rows.filter((row) => isPracticeExamId(row?.examId));
  const latest = rows[0] || null;
  return {
    studentIdCode: profile.studentIdCode || "",
    studentProfileId: profile.id || "",
    fullName: profile.fullName || "",
    classroomId: profile.classroomId || "",
    classroomName: profile.classroomName || "",
    officialEmail: profile.officialEmail || "",
    linkedAuthEmail: profile.linkedAuthEmail || "",
    attemptCount: rows.length,
    fullAttemptCount: fullAttempts.length,
    practiceAttemptCount: practiceAttempts.length,
    latestSubmittedAt: latest?.submittedAt || "",
    latestOverallBand: toNullableBand(latest?.overallBand),
    avgOverallBand: averageNullable(rows.map((row) => row.overallBand)),
    avgListeningBand: averageNullable(rows.map((row) => row.listeningBand)),
    avgReadingBand: averageNullable(rows.map((row) => row.readingBand)),
    avgWritingBand: averageNullable(rows.map((row) => row.finalWritingBand)),
    avgSpeakingBand: averageNullable(rows.map((row) => row.speakingBand)),
    lastAttempts: rows.slice(0, 8).map((row) => ({
      submittedAt: row.submittedAt || "",
      overallBand: toNullableBand(row.overallBand),
      examId: row.examId || "",
    })),
  };
}

async function buildClassroomProgressPayload(env, auth) {
  const loaded = await loadScopedClassroomData(env, auth);
  if (!loaded.ok) throw new Error(loaded.error || "Could not load classroom data.");
  const indexes = buildStudentProfileMatchIndexes(loaded.students);
  const fullRows = await getAdminResultsSummary(env, { actor: auth }).catch(() => []);
  const practiceRows = await getPracticeResultsSummary(env, { actor: auth }).catch(() => []);
  const attemptRows = [...fullRows, ...practiceRows]
    .map((row) => ({ ...row }))
    .sort((a, b) => Date.parse(String(b?.submittedAt || "")) - Date.parse(String(a?.submittedAt || "")));

  const attemptsByProfileId = new Map();
  attemptRows.forEach((row) => {
    const profile = resolveAttemptStudentProfile(indexes, row);
    if (!profile?.id) return;
    const nextRow = {
      ...row,
      studentProfileId: profile.id,
      studentIdCode: row.studentIdCode || profile.studentIdCode || "",
      classroomId: row.classroomId || profile.classroomId || "",
      classroomName: row.classroomName || profile.classroomName || "",
      officialEmail: row.officialEmail || profile.officialEmail || "",
    };
    const bucket = attemptsByProfileId.get(profile.id) || [];
    bucket.push(nextRow);
    attemptsByProfileId.set(profile.id, bucket);
  });

  const studentSummaries = indexes.rows.map((profile) => {
    const attempts = (attemptsByProfileId.get(profile.id) || []).slice().sort((a, b) => Date.parse(String(b?.submittedAt || "")) - Date.parse(String(a?.submittedAt || "")));
    return summarizeAttemptsForProfile(profile, attempts);
  });

  const classroomSummaries = (Array.isArray(loaded.classrooms) ? loaded.classrooms : []).map((classroom) => {
    const students = studentSummaries
      .filter((student) => student.classroomId === oneLine(classroom.id || ""))
      .sort((a, b) => {
        const attemptDelta = Number(b.attemptCount || 0) - Number(a.attemptCount || 0);
        if (attemptDelta) return attemptDelta;
        return (a.fullName || "").localeCompare(b.fullName || "");
      });
    const allAttempts = students.flatMap((student) => attemptsByProfileId.get(student.studentProfileId) || []);
    const monthlySeries = buildTrailingMonthSeries(allAttempts, 6);
    const currentMonth = monthlySeries[monthlySeries.length - 1] || null;
    const previousMonth = monthlySeries[monthlySeries.length - 2] || null;
    return {
      id: oneLine(classroom.id || ""),
      name: oneLine(classroom.name || ""),
      teacherName: oneLine(classroom.teacher_name || ""),
      teacherEmail: normalizeEmail(classroom.teacher_email || ""),
      studentCount: students.length,
      activeStudentCount: students.filter((student) => student.attemptCount > 0).length,
      linkedStudentCount: students.filter((student) => student.linkedAuthEmail).length,
      attemptCount: allAttempts.length,
      fullAttemptCount: allAttempts.filter((row) => !isPracticeExamId(row?.examId)).length,
      practiceAttemptCount: allAttempts.filter((row) => isPracticeExamId(row?.examId)).length,
      avgOverallBand: averageNullable(allAttempts.map((row) => row.overallBand)),
      avgListeningBand: averageNullable(allAttempts.map((row) => row.listeningBand)),
      avgReadingBand: averageNullable(allAttempts.map((row) => row.readingBand)),
      avgWritingBand: averageNullable(allAttempts.map((row) => row.finalWritingBand)),
      avgSpeakingBand: averageNullable(allAttempts.map((row) => row.speakingBand)),
      latestSubmittedAt: allAttempts[0]?.submittedAt || "",
      monthlySeries,
      currentMonth,
      previousMonth,
      students,
    };
  }).sort((a, b) => (a.name || "").localeCompare(b.name || ""));

  const allAttempts = classroomSummaries.flatMap((classroom) =>
    classroom.students.flatMap((student) => attemptsByProfileId.get(student.studentProfileId) || [])
  );
  return {
    summary: {
      classroomCount: classroomSummaries.length,
      studentCount: studentSummaries.length,
      activeStudentCount: studentSummaries.filter((student) => student.attemptCount > 0).length,
      linkedStudentCount: studentSummaries.filter((student) => student.linkedAuthEmail).length,
      attemptCount: allAttempts.length,
      avgOverallBand: averageNullable(allAttempts.map((row) => row.overallBand)),
      avgListeningBand: averageNullable(allAttempts.map((row) => row.listeningBand)),
      avgReadingBand: averageNullable(allAttempts.map((row) => row.readingBand)),
      avgWritingBand: averageNullable(allAttempts.map((row) => row.finalWritingBand)),
      avgSpeakingBand: averageNullable(allAttempts.map((row) => row.speakingBand)),
      latestSubmittedAt: allAttempts[0]?.submittedAt || "",
    },
    classrooms: classroomSummaries,
    students: studentSummaries,
    attemptsByProfileId,
  };
}

async function handleAdminBackfillStudentHistory(request, env, auth) {
  try {
    const report = await maybeAutoBackfillHistoricalStudentProfiles(env, auth, { force: true });
    try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (error) {}
    return json(200, { ok: true, report });
  } catch (error) {
    return json(500, { ok: false, error: error?.message || "Could not backfill student history." });
  }
}

async function handleAdminClassroomProgress(request, env, auth) {
  try {
    const payload = await buildClassroomProgressPayload(env, auth);
    return json(200, {
      ok: true,
      summary: payload.summary,
      classrooms: payload.classrooms,
    });
  } catch (error) {
    return json(500, { ok: false, error: error?.message || "Could not load classroom progress." });
  }
}

function normalizeCoverageTestId(value) {
  const raw = oneLine(value || "").toLowerCase();
  if (!raw) return "";
  const fullMock = raw.match(/^ielts-full-(\d{1,3})$/i);
  if (fullMock) return `ielts${Number(fullMock[1])}`;
  const scoped = raw.match(/(?:ielts-reading-3parts|ielts-writing|ielts-listening)-0*(\d{1,3})$/i);
  if (scoped) return `ielts${Number(scoped[1])}`;
  const exact = raw.match(/^ielts(\d{1,3})$/i);
  if (exact) return `ielts${Number(exact[1])}`;
  const embedded = raw.match(/ielts(\d{1,3})/i);
  if (embedded) return `ielts${Number(embedded[1])}`;
  return "";
}

function extractCoverageTestIdFromAttempt(row) {
  const inferred = inferObjectiveTestId(row || {}, row?.finalPayload || null);
  return (
    normalizeCoverageTestId(inferred) ||
    normalizeCoverageTestId(row?.activeTestId) ||
    normalizeCoverageTestId(row?.examId) ||
    normalizeCoverageTestId(row?.exam_id) ||
    ""
  );
}

function buildClassroomCoveragePayload(progressPayload) {
  const classrooms = Array.isArray(progressPayload?.classrooms) ? progressPayload.classrooms : [];
  const attemptsByProfileId = progressPayload?.attemptsByProfileId instanceof Map
    ? progressPayload.attemptsByProfileId
    : new Map();

  const testIds = new Set();
  const studentRows = [];
  const classroomRows = [];

  classrooms.forEach((room) => {
    const students = Array.isArray(room?.students) ? room.students : [];
    const studentCount = students.length;
    const perTestCounts = new Map();

    students.forEach((student) => {
      const profileId = oneLine(student?.studentProfileId || "");
      const attempts = (attemptsByProfileId.get(profileId) || [])
        .slice()
        .sort((a, b) => Date.parse(String(b?.submittedAt || "")) - Date.parse(String(a?.submittedAt || "")));

      const tests = {};
      const seenByTest = new Set();
      attempts.forEach((attempt) => {
        const testId = extractCoverageTestIdFromAttempt(attempt);
        if (!testId) return;
        testIds.add(testId);
        const mode = isPracticeExamId(attempt?.examId) ? "practice" : "full";
        const seenKey = `${testId}:${mode}`;
        if (seenByTest.has(seenKey)) return;
        seenByTest.add(seenKey);
        const submittedAt = oneLine(attempt?.submittedAt || "");
        const submitted = !!submittedAt;
        const existing = tests[testId] || {
          fullAttempted: false,
          fullSubmitted: false,
          fullLastSubmittedAt: "",
          practiceAttempted: false,
          practiceSubmitted: false,
          practiceLastSubmittedAt: "",
          overallBand: null,
        };
        if (mode === "practice") {
          existing.practiceAttempted = true;
          existing.practiceSubmitted = existing.practiceSubmitted || submitted;
          if (submittedAt && (!existing.practiceLastSubmittedAt || Date.parse(submittedAt) > Date.parse(existing.practiceLastSubmittedAt || ""))) {
            existing.practiceLastSubmittedAt = submittedAt;
          }
        } else {
          existing.fullAttempted = true;
          existing.fullSubmitted = existing.fullSubmitted || submitted;
          if (submittedAt && (!existing.fullLastSubmittedAt || Date.parse(submittedAt) > Date.parse(existing.fullLastSubmittedAt || ""))) {
            existing.fullLastSubmittedAt = submittedAt;
          }
        }
        existing.overallBand = toNullableBand(attempt?.overallBand);
        tests[testId] = existing;

        const bucket = perTestCounts.get(testId) || {
          fullAttemptedStudents: 0,
          fullSubmittedStudents: 0,
          practiceAttemptedStudents: 0,
          practiceSubmittedStudents: 0,
        };
        if (mode === "practice") {
          bucket.practiceAttemptedStudents += 1;
          if (submitted) bucket.practiceSubmittedStudents += 1;
        } else {
          bucket.fullAttemptedStudents += 1;
          if (submitted) bucket.fullSubmittedStudents += 1;
        }
        perTestCounts.set(testId, bucket);
      });

      studentRows.push({
        id: profileId,
        studentIdCode: oneLine(student?.studentIdCode || ""),
        name: oneLine(student?.fullName || "Student"),
        officialEmail: normalizeEmail(student?.officialEmail || ""),
        classroomId: oneLine(room?.id || ""),
        classroomName: oneLine(room?.name || ""),
        tests,
      });
    });

    const coverageByTest = {};
    Array.from(perTestCounts.keys()).forEach((testId) => {
      const value = perTestCounts.get(testId) || {
        fullAttemptedStudents: 0,
        fullSubmittedStudents: 0,
        practiceAttemptedStudents: 0,
        practiceSubmittedStudents: 0,
      };
      coverageByTest[testId] = {
        fullAttemptedStudents: Number(value.fullAttemptedStudents || 0),
        fullSubmittedStudents: Number(value.fullSubmittedStudents || 0),
        practiceAttemptedStudents: Number(value.practiceAttemptedStudents || 0),
        practiceSubmittedStudents: Number(value.practiceSubmittedStudents || 0),
      };
    });

    classroomRows.push({
      id: oneLine(room?.id || ""),
      name: oneLine(room?.name || "Classroom"),
      studentCount: Number(studentCount || 0),
      coverageByTest,
    });
  });

  const sortedTestIds = Array.from(testIds).sort((a, b) => {
    const ax = Number(String(a).replace(/[^\d]/g, "")) || 0;
    const bx = Number(String(b).replace(/[^\d]/g, "")) || 0;
    return ax - bx;
  });

  return {
    generatedAt: new Date().toISOString(),
    tests: sortedTestIds,
    classrooms: classroomRows,
    students: studentRows,
  };
}

async function handleAdminClassroomCoverage(request, env, auth) {
  try {
    const payload = await buildClassroomProgressPayload(env, auth);
    const coverage = buildClassroomCoveragePayload(payload);
    return json(200, {
      ok: true,
      generatedAt: coverage.generatedAt,
      tests: coverage.tests,
      classrooms: coverage.classrooms,
      students: coverage.students,
    });
  } catch (error) {
    return json(500, { ok: false, error: error?.message || "Could not load classroom coverage." });
  }
}

function toDifficultyLabelFromWrongRate(wrongRate) {
  const value = Number(wrongRate || 0);
  if (value < 25) return "Easy";
  if (value < 50) return "Medium";
  if (value < 75) return "Hard";
  return "Very hard";
}

function formatQuestionAnalyticsAnswerLabel(value) {
  const raw = String(value || "").trim();
  if (!raw) return "blank";
  return raw.toUpperCase();
}

function normalizeQuestionAnalyticsCorrectAnswer(value) {
  const raw = String(value || "").trim();
  if (!raw || raw === "-" || raw === "—" || raw === "–") return "";
  return raw;
}

function extractObjectiveAnswersForSection(finalPayload, section) {
  if (!finalPayload || typeof finalPayload !== "object") return {};
  const bucket = finalPayload?.[section];
  if (!bucket || typeof bucket !== "object") return {};
  const answers = bucket?.answers;
  return answers && typeof answers === "object" ? answers : {};
}

function extractObjectiveReviewForSection(finalPayload, section) {
  if (!finalPayload || typeof finalPayload !== "object") return [];
  const bucket = finalPayload?.[section];
  if (!bucket) return [];
  if (Array.isArray(bucket)) return bucket;
  if (Array.isArray(bucket?.review)) return bucket.review;
  if (Array.isArray(bucket?.rows)) return bucket.rows;
  return [];
}

function isObjectiveReviewItemCorrect(item) {
  if (!item || typeof item !== "object") return false;
  if (item.mark === true) return true;
  const raw = String(item.mark || item.status || item.result || "").trim().toLowerCase();
  return raw === "correct" || raw === "true" || raw === "1";
}

function extractObjectiveReviewFromSummary(summary, section) {
  if (!summary || typeof summary !== "object") return [];
  const sectionKey = String(section || "").toLowerCase();
  if (Array.isArray(summary?.[sectionKey])) return summary[sectionKey];
  if (Array.isArray(summary?.[`${sectionKey}Review`])) return summary[`${sectionKey}Review`];
  if (Array.isArray(summary?.review)) {
    const tagged = summary.review.filter((item) => String(item?.section || "").toLowerCase() === sectionKey);
    if (tagged.length) return tagged;
  }
  return [];
}

function parseFinalPayloadForAnalytics(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

function buildQuestionAnalyticsRecordKey(testId, section, questionNumber) {
  return `${String(testId || "").toLowerCase()}::${String(section || "").toLowerCase()}::${Number(questionNumber || 0)}`;
}

async function getObjectiveAttemptsForQuestionAnalytics(env, actor, options = {}) {
  const serviceRoleKey = oneLine(env?.SUPABASE_SERVICE_ROLE_KEY || "");
  const supabaseUrl = oneLine(env?.SUPABASE_URL || "").replace(/\/$/, "");
  if (!serviceRoleKey || !supabaseUrl) {
    throw new Error("Supabase service role is not configured.");
  }

  const endpoint = new URL(`${supabaseUrl}/rest/v1/exam_attempts`);
  endpoint.searchParams.set("select", [
    "submitted_at",
    "exam_id",
    "active_test_id",
    "organization_id",
    "classroom_id",
    "student_profile_id",
    "student_id_code",
    "student_full_name",
    "final_payload",
  ].join(","));
  const actorOrganizationId = getActorOrganizationId(actor || null);
  if (actor && !actor.isSuperAdmin && actorOrganizationId) {
    endpoint.searchParams.set("organization_id", `eq.${actorOrganizationId}`);
  }
  if (options?.classroomId) {
    endpoint.searchParams.set("classroom_id", `eq.${oneLine(options.classroomId)}`);
  }
  endpoint.searchParams.set("order", "submitted_at.desc");
  endpoint.searchParams.set("limit", String(Math.max(1, Number(options?.limit || 2000))));

  const response = await fetch(endpoint.toString(), {
    method: "GET",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
  });
  const rows = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(rows)) {
    throw new Error("Could not load objective attempts for analytics.");
  }
  return rows;
}

async function getFullAttemptsForQuestionAnalytics(env, actor, options = {}) {
  const actorOrganizationId = getActorOrganizationId(actor || null);
  const query = {
    select: "submission_key,submitted_at,student_full_name,student_id_code,classroom_id,exam_id,active_test_id,final_payload,summary,organization_id",
    attempt_kind: "eq.full",
    order: "submitted_at.desc",
    limit: "3000",
  };
  if (actor && !actor.isSuperAdmin && actorOrganizationId) {
    query.organization_id = `eq.${actorOrganizationId}`;
  }
  if (options?.classroomId) {
    query.classroom_id = `eq.${oneLine(options.classroomId)}`;
  }
  const res = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, { query });
  if (!res.ok || !Array.isArray(res.data)) return [];
  return res.data.filter((row) => !!row?.final_payload);
}

async function getPracticeAttemptsForQuestionAnalytics(env, actor, options = {}) {
  const actorOrganizationId = getActorOrganizationId(actor || null);
  const query = {
    select: "submission_key,submitted_at,student_full_name,student_id_code,classroom_id,exam_id,active_test_id,practice_section,summary,organization_id",
    attempt_kind: "eq.practice",
    order: "submitted_at.desc",
    limit: "3000",
  };
  if (actor && !actor.isSuperAdmin && actorOrganizationId) {
    query.organization_id = `eq.${actorOrganizationId}`;
  }
  if (options?.classroomId) {
    query.classroom_id = `eq.${oneLine(options.classroomId)}`;
  }
  const res = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, { query });
  if (!res.ok || !Array.isArray(res.data)) return [];
  return res.data;
}

// The test an attempt belongs to, as "ielts<N>". Imported exams are saved under their own id
// (imp-full-test-154-…); they map to their exam number (Test 154 is ielts30), whose key buildObjectiveAnswerMap
// already finds. Before 22 Dec 2026 those ids normalised to "" and every imported-exam attempt was dropped.
function questionAnalyticsTestId(row, finalPayload) {
  const candidates = [
    inferObjectiveTestId(row || {}, finalPayload || null),
    row?.active_test_id, row?.activeTestId, row?.exam_id, row?.examId, finalPayload?.examId,
  ].map((value) => oneLine(value || "").toLowerCase()).filter(Boolean);
  for (const value of candidates) {
    if (isImportedTestId(value)) {
      const number = getImportedTestNumber(getPublishedImportedExam(value));
      if (number) return `ielts${number}`;
      continue; // not cached: the exam id (ielts-full-030) still names the number
    }
    const normalized = normalizeCoverageTestId(value);
    if (normalized) return normalized;
  }
  return "";
}

function shouldIncludeSectionForAnalytics(sectionFilter, section) {
  const wanted = String(sectionFilter || "all").toLowerCase();
  if (wanted === "all") return true;
  return wanted === String(section || "").toLowerCase();
}

// Question analytics always marks with the CURRENT key (built-in or imported key + Question analytics
// corrections) through the shared engine. Reviews saved at submit time are used only for the student's
// answers; their saved marks are compared with today's to count historical results that are out of date.
function applyQuestionAnalyticsAttempt({
  targetMap,
  testId,
  section,
  mode,
  studentName,
  studentIdCode,
  submittedAt,
  answers,
  storedMarks = null,
}) {
  const answerMap = buildObjectiveAnswerMap(testId, section, { asOf: submittedAt || null });
  const markingMap = alignGroupedObjectiveAnswerMap(answerMap, answers);
  const groups = findAnswerGroups(answerMap);
  const groupOf = {};
  groups.forEach((g) => g.questions.forEach((q) => { groupOf[q] = g; }));
  // Practice reviews (storedMarks given) cover only the questions shown to the student.
  const questions = Object.keys(answerMap)
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0)
    .filter((value) => !storedMarks || answers?.[value] !== undefined || answers?.[String(value)] !== undefined)
    .sort((a, b) => a - b);
  if (!questions.length) return;

  // Mark the whole attempt first: the section score is each student's "ability" for discrimination.
  const marks = {};
  questions.forEach((q) => {
    const raw = String(answers?.[q] ?? answers?.[String(q)] ?? "");
    marks[q] = !!cleanAnswerText(raw) && matchesObjectiveAnswer(raw, markingMap[q] ?? answerMap[q]);
  });
  const attemptCorrect = questions.filter((q) => marks[q]).length;

  questions.forEach((q) => {
    // Materially revised questions keep separate statistics per version.
    const version = questionVersionFor(canonicalAnswerKeyTestId(testId), section, q, submittedAt || null);
    const key = buildQuestionAnalyticsRecordKey(testId, section, q) + (version ? `::v${version}` : "");
    const existing = targetMap.get(key) || {
      testId,
      section,
      questionNumber: q,
      questionVersion: version,
      attempts: 0,
      correctCount: 0,
      wrongCount: 0,
      blankCount: 0,
      fullMockAttempts: 0,
      practiceAttempts: 0,
      correctAnswer: String(answerMap[q] || "").trim(),
      wrongAnswerCounts: new Map(),
      wrongAnswerLabels: new Map(),
      duplicateGroupCounts: new Map(),
      storedMismatch: 0,
      storedWrongNowCorrect: 0,
      storedRightNowWrong: 0,
      abilityCorrectSum: 0,
      abilityCorrectN: 0,
      abilityWrongSum: 0,
      abilityWrongN: 0,
      groupQuestions: groupOf[q] ? groupOf[q].questions : null,
      lastSubmittedAt: "",
      students: new Map(),
    };
    existing.correctAnswer = String(answerMap[q] || "").trim();
    existing.attempts += 1;
    if (mode === "practice") existing.practiceAttempts += 1;
    else existing.fullMockAttempts += 1;

    const rawStudentAnswer = String(answers?.[q] ?? answers?.[String(q)] ?? "");
    const isBlank = !cleanAnswerText(rawStudentAnswer);
    const isCorrect = marks[q];

    if (storedMarks && typeof storedMarks[q] === "boolean" && storedMarks[q] !== isCorrect) {
      existing.storedMismatch += 1;
      if (isCorrect) existing.storedWrongNowCorrect += 1; else existing.storedRightNowWrong += 1;
    }

    // Rest-of-section score (this question excluded), for answered responses only.
    if (!isBlank && questions.length > 1) {
      const rest = ((attemptCorrect - (isCorrect ? 1 : 0)) / (questions.length - 1)) * 100;
      if (isCorrect) { existing.abilityCorrectSum += rest; existing.abilityCorrectN += 1; }
      else { existing.abilityWrongSum += rest; existing.abilityWrongN += 1; }
    }

    if (isBlank) {
      existing.blankCount += 1;
      existing.wrongCount += 1;
    } else if (isCorrect) {
      existing.correctCount += 1;
    } else {
      existing.wrongCount += 1;
      const canon = canonicalAnswer(rawStudentAnswer);
      const group = groupOf[q];
      const letter = cleanAnswerText(rawStudentAnswer).toUpperCase();
      if (group && group.letters.includes(letter)) {
        // A correct letter of a choose-TWO/THREE group that this student already used on another question
        // of the group: it scores once only, so this one is not an ordinary wrong answer.
        existing.duplicateGroupCounts.set(letter, Number(existing.duplicateGroupCounts.get(letter) || 0) + 1);
      } else {
        existing.wrongAnswerCounts.set(canon, Number(existing.wrongAnswerCounts.get(canon) || 0) + 1);
        if (!existing.wrongAnswerLabels.has(canon)) existing.wrongAnswerLabels.set(canon, cleanAnswerText(rawStudentAnswer).toUpperCase());
      }
    }

    const studentKey = oneLine(studentIdCode || studentName || "");
    if (studentKey) {
      const prev = existing.students.get(studentKey) || {
        name: oneLine(studentName || "Student"),
        studentIdCode: oneLine(studentIdCode || ""),
        fullMock: false,
        practice: false,
        submitted: false,
        submittedAt: "",
      };
      if (mode === "practice") prev.practice = true;
      else prev.fullMock = true;
      prev.submitted = prev.submitted || !!oneLine(submittedAt || "");
      if (submittedAt && (!prev.submittedAt || Date.parse(submittedAt) > Date.parse(prev.submittedAt || ""))) {
        prev.submittedAt = submittedAt;
      }
      existing.students.set(studentKey, prev);
    }

    if (submittedAt && (!existing.lastSubmittedAt || Date.parse(submittedAt) > Date.parse(existing.lastSubmittedAt || ""))) {
      existing.lastSubmittedAt = submittedAt;
    }
    targetMap.set(key, existing);
  });
}

// A practice part covers only some questions: questions missing from the review were never shown to the
// student, so they are not counted as blank.
function applyQuestionAnalyticsReviewAttempt({ reviewRows, targetMap, ...rest }) {
  const safeReviewRows = Array.isArray(reviewRows) ? reviewRows : [];
  if (!safeReviewRows.length) return;
  const answers = {};
  const storedMarks = {};
  safeReviewRows.forEach((item) => {
    const q = Number(item?.q ?? item?.questionNumber ?? item?.question ?? 0);
    if (!Number.isFinite(q) || q <= 0) return;
    answers[q] = String(item?.student ?? item?.studentAnswer ?? "");
    storedMarks[q] = isObjectiveReviewItemCorrect(item);
  });
  const shown = new Set(Object.keys(answers).map(Number));
  const tmp = new Map();
  applyQuestionAnalyticsAttempt({ ...rest, targetMap: tmp, answers, storedMarks });
  tmp.forEach((value, key) => {
    if (shown.has(Number(value.questionNumber))) mergeQuestionAnalyticsRecord(targetMap, key, value);
  });
}

function mergeQuestionAnalyticsRecord(targetMap, key, add) {
  const existing = targetMap.get(key);
  if (!existing) { targetMap.set(key, add); return; }
  ["attempts", "correctCount", "wrongCount", "blankCount", "fullMockAttempts", "practiceAttempts", "storedMismatch", "storedWrongNowCorrect", "storedRightNowWrong", "abilityCorrectSum", "abilityCorrectN", "abilityWrongSum", "abilityWrongN"]
    .forEach((f) => { existing[f] = Number(existing[f] || 0) + Number(add[f] || 0); });
  (add.duplicateGroupCounts || new Map()).forEach((count, letter) => {
    if (!existing.duplicateGroupCounts) existing.duplicateGroupCounts = new Map();
    existing.duplicateGroupCounts.set(letter, Number(existing.duplicateGroupCounts.get(letter) || 0) + count);
  });
  add.wrongAnswerCounts.forEach((count, canon) => {
    existing.wrongAnswerCounts.set(canon, Number(existing.wrongAnswerCounts.get(canon) || 0) + count);
    if (!existing.wrongAnswerLabels.has(canon)) existing.wrongAnswerLabels.set(canon, add.wrongAnswerLabels.get(canon));
  });
  add.students.forEach((st, k) => {
    const prev = existing.students.get(k);
    if (!prev) { existing.students.set(k, st); return; }
    prev.fullMock = prev.fullMock || st.fullMock;
    prev.practice = prev.practice || st.practice;
    prev.submitted = prev.submitted || st.submitted;
    if (st.submittedAt && (!prev.submittedAt || Date.parse(st.submittedAt) > Date.parse(prev.submittedAt))) prev.submittedAt = st.submittedAt;
  });
  if (add.lastSubmittedAt && (!existing.lastSubmittedAt || Date.parse(add.lastSubmittedAt) > Date.parse(existing.lastSubmittedAt))) {
    existing.lastSubmittedAt = add.lastSubmittedAt;
  }
}

// Operational confidence labels by number of answered (non-blank) responses. Not statistical guarantees.
function questionAnalyticsConfidence(answered) {
  const n = Number(answered || 0);
  if (n < 5) return "insufficient";
  if (n < 10) return "low";
  if (n < 20) return "moderate";
  if (n < 50) return "higher";
  return "strongest";
}

// Number of answer options a guesser chooses from (0 = open answer).
function questionOptionCount(row) {
  const accepted = row.acceptedAnswers || [];
  const tf = ["true", "false", "not given", "yes", "no"];
  if (accepted.length && accepted.every((a) => tf.includes(a))) return 3;
  const seen = new Set();
  const add = (v) => { const c = String(v || "").trim().toLowerCase(); if (c) seen.add(c); };
  accepted.forEach(add);
  (row.commonWrongAnswers || []).forEach((w) => add(w.answer));
  const all = Array.from(seen);
  if (all.length && all.every((a) => /^[a-z]$/.test(a))) return Math.max(4, all.length);
  if (all.length && all.every((a) => /^[ivx]+$/.test(a))) return Math.max(5, all.length);
  return 0;
}

const QUESTION_ANALYTICS_FLAG_INFO = {
  "grading-anomaly": { label: "Critical grading anomaly", action: "Saved marks differ from today's marking (wrong saved as right or right saved as wrong). Run the practice/full-mock recount so saved scores match." },
  "key-disputed": { label: "Disputed answer key", action: "The key was checked and the sources disagree. Decide the key (see evidence), then use Fix key." },
  "key-issue": { label: "Possible answer-key issue", action: "Wrong answers concentrate on one option far beyond chance, and students choosing the key are not stronger overall. Check the source; change the key only if it supports this." },
  "alignment": { label: "Possible question alignment issue", action: "The most common wrong answer is a neighbouring question's key (for letters/TFNG: a swap pattern). Check for swapped or shifted keys." },
  "variant": { label: "Possible accepted variant", action: "Rejected answers differ only by article, spacing, plural ending or one word. Accept via Fix key only if the question and source allow it. Spelling mistakes are listed separately and stay wrong." },
  "multiple-answer": { label: "Multiple-answer check", action: "A slash key on one question accepts any listed letter. If this is a choose-TWO/THREE item, put the same key on every question of the group." },
  "high-blank": { label: "High blank rate", action: "Many attempts left this blank. Check the question renders and the answer box saves." },
  "technical": { label: "Possible technical issue", action: "Most attempts are blank. Check rendering, audio, numbering and answer saving for this question." },
  "insufficient-data": { label: "Insufficient data", action: "Fewer than 5 answered responses: too few to judge difficulty." },
  "genuine-difficulty": { label: "Genuine academic difficulty", action: "Key verified against the source and no grading, key, variant, alignment or technical issue: students find this question hard." },
  "potential-difficulty": { label: "Potential academic difficulty", action: "Low accuracy, but the key has not been verified against the source (or another issue is open). Verify the key before treating this as real difficulty." },
};
const QA_UNRESOLVED_FLAGS = ["grading-anomaly", "key-disputed", "key-issue", "alignment", "variant", "multiple-answer", "technical", "high-blank"];

// neighbours: [{ key, topWrong }] for the questions just before and after (outside its own group).
function buildQuestionAnalyticsFlags(row, neighbours) {
  const flags = [];
  const reasons = {};
  const answered = Number(row.answeredCount || 0);
  const correct = Number(row.correctCount || 0);
  const totalAttempts = Number(row.totalAttempts || 0);
  const blankRate = totalAttempts ? (Number(row.blankCount || 0) / totalAttempts) * 100 : 0;
  const top = row.commonWrongAnswers?.[0] || null;
  const accepted = row.acceptedAnswers || [];
  if (Number(row.storedMismatch || 0) > 0 && row.keyStatus !== "disputed") {
    flags.push("grading-anomaly");
    reasons["grading-anomaly"] = `${row.storedWrongNowCorrect} saved wrong but correct now, ${row.storedRightNowWrong} saved correct but wrong now.`;
  }
  if (row.keyStatus === "disputed") {
    flags.push("key-disputed");
    reasons["key-disputed"] = `${row.keyEvidence || ""}${row.storedMismatch ? ` Saved marks differ from the current key on ${row.storedMismatch} response(s); they stay as saved until the key is decided.` : ""}`;
  }
  // A key verified against the source (or decided by the administrator) is not re-flagged as misaligned.
  if (row.keyStatus !== "verified" && top && neighbours.length && top.count >= 3 && answered && top.count / answered >= 0.25) {
    const topCanon = canonicalAnswer(top.answer);
    const shortAnswer = /^([a-z]|[ivx]+|true|false|yes|no|not given)$/.test(topCanon);
    const hit = neighbours.find((n) => acceptedAnswers(n.key).includes(topCanon)
      && (!shortAnswer || (n.topWrong && accepted.includes(canonicalAnswer(n.topWrong)))));
    if (hit) { flags.push("alignment"); reasons.alignment = `Top wrong answer "${top.answer}" is the key of a neighbouring question.`; }
  }
  // Answer-key issue: never from low accuracy alone. Needs enough answers, one wrong answer far more
  // concentrated than guessing among the distractors would give, at least as popular as the key, and no
  // sign that stronger students pick the key.
  const wrongAnswered = Math.max(0, answered - correct);
  if (top && !flags.includes("alignment") && row.keyStatus !== "verified" && answered >= 10 && top.count >= 5 && top.count >= correct && wrongAnswered > 0) {
    const options = questionOptionCount(row);
    const chanceShare = options ? 1 / (options - 1) : 0.15;
    const concentration = top.count / wrongAnswered;
    const needed = Math.min(0.95, Math.max(0.5, chanceShare * 1.5));
    const d = row.discrimination;
    if (concentration >= needed && (d === null || d <= 5)) {
      flags.push("key-issue");
      reasons["key-issue"] = `"${top.answer}" is ${Math.round(concentration * 100)}% of wrong answers (chance ≈ ${Math.round(chanceShare * 100)}%), chosen ${top.count}× vs key ${correct}×${d === null ? "" : `; discrimination ${d > 0 ? "+" : ""}${d.toFixed(0)} pts`}.`;
    }
  }
  const variants = (row.commonWrongAnswers || []).filter((w) => String(w.category || "").startsWith("variant:") && w.count >= 2);
  if (variants.length) { flags.push("variant"); reasons.variant = variants.map((w) => `${w.answer} (${w.category.slice(8)}) ×${w.count}`).join(", "); }
  // A version-1 historical policy that credits several letters ("C / D") is a decision, not a misconfiguration.
  if (!row.groupQuestions && row.questionVersion !== 1 && /^\s*[A-Za-z]\s*(\/\s*[A-Za-z]\s*)+$/.test(row.correctAnswer || "")) flags.push("multiple-answer");
  if (totalAttempts >= 8 && blankRate >= 70) flags.push("technical");
  else if (totalAttempts >= 5 && blankRate >= 30) flags.push("high-blank");
  if (answered < 5) flags.push("insufficient-data");
  const accuracy = answered ? (correct / answered) * 100 : 0;
  if (answered >= 10 && accuracy <= 40) {
    const unresolved = flags.some((f) => QA_UNRESOLVED_FLAGS.includes(f));
    flags.push(!unresolved && row.keyStatus === "verified" ? "genuine-difficulty" : "potential-difficulty");
  }
  return { flags, reasons };
}

// Builds every question row (with flags), unfiltered.
function buildQuestionAnalyticsRows(records, { excludeBlank = false } = {}) {
  const keyLookup = new Map();
  records.forEach((row) => keyLookup.set(`${row.testId}::${row.section}::${row.questionNumber}`, row.correctAnswer || ""));
  const rows = Array.from(records.values()).map((row) => {
    const totalAttempts = Number(row.attempts || 0);
    const correctCount = Number(row.correctCount || 0);
    const blankCount = Number(row.blankCount || 0);
    // wrongCount from the collectors already includes blanks.
    const wrongCount = excludeBlank ? Math.max(0, Number(row.wrongCount || 0) - blankCount) : Number(row.wrongCount || 0);
    const answeredCount = Math.max(0, totalAttempts - blankCount);
    const attempts = excludeBlank ? answeredCount : totalAttempts;
    const correctRate = attempts > 0 ? (correctCount / attempts) * 100 : 0;
    const wrongRate = attempts > 0 ? (wrongCount / attempts) * 100 : 0;
    const blankRate = totalAttempts > 0 ? (blankCount / totalAttempts) * 100 : 0;
    const observedAccuracy = answeredCount > 0 ? (correctCount / answeredCount) * 100 : null;
    const accepted = acceptedAnswers(row.correctAnswer || "");
    const labels = row.wrongAnswerLabels || new Map();
    const allWrong = Array.from(row.wrongAnswerCounts.entries()).map(([canon, count]) => ({
      answer: labels.get(canon) || String(canon || "").toUpperCase(),
      count: Number(count || 0),
      rate: answeredCount > 0 ? (Number(count || 0) / answeredCount) * 100 : 0,
      category: classifyRejectedAnswer(canon, accepted),
    })).sort((a, b) => b.count - a.count);
    const spelling = allWrong.filter((w) => w.category === "spelling");
    const discrimination = row.abilityCorrectN >= 3 && row.abilityWrongN >= 3
      ? Number((row.abilityCorrectSum / row.abilityCorrectN - row.abilityWrongSum / row.abilityWrongN).toFixed(1))
      : null;
    const verification = getKeyVerification(canonicalAnswerKeyTestId(row.testId), row.section, row.questionNumber);
    const out = {
      testId: row.testId,
      section: row.section,
      questionNumber: row.questionNumber,
      questionVersion: row.questionVersion || null,
      questionText: row.questionVersion ? (getQuestionVersionInfo(canonicalAnswerKeyTestId(row.testId), row.section, row.questionNumber)?.[`v${row.questionVersion}`]?.text || "") : "",
      attempts,
      totalAttempts,
      answeredCount,
      excludeBlank,
      fullMockAttempts: Number(row.fullMockAttempts || 0),
      practiceAttempts: Number(row.practiceAttempts || 0),
      uniqueStudents: row.students.size,
      correctCount,
      wrongCount,
      blankCount,
      correctRate: Number(correctRate.toFixed(1)),
      wrongRate: Number(wrongRate.toFixed(1)),
      blankRate: Number(blankRate.toFixed(1)),
      observedAccuracy: observedAccuracy === null ? null : Number(observedAccuracy.toFixed(1)),
      difficulty: toDifficultyLabelFromWrongRate(wrongRate),
      confidence: questionAnalyticsConfidence(answeredCount),
      discrimination,
      keyStatus: verification?.status || "unverified",
      keyEvidence: verification?.evidence || "",
      correctAnswer: row.correctAnswer || "",
      acceptedAnswers: accepted.slice(0, 12),
      groupQuestions: row.groupQuestions || null,
      duplicateGroupAnswers: Array.from((row.duplicateGroupCounts || new Map()).entries()).map(([letter, count]) => ({ letter, count })),
      originalAnswer: getAnswerKeyFixesFor(row.testId, row.section)[String(row.questionNumber)]
        ? (row.originalAnswer || normalizeQuestionAnalyticsCorrectAnswer(buildBaseObjectiveAnswerMap(row.testId, row.section)[row.questionNumber]))
        : "",
      commonWrongAnswers: allWrong.slice(0, 5),
      spellingMistakes: { count: spelling.reduce((n, w) => n + w.count, 0), examples: spelling.slice(0, 4).map((w) => w.answer) },
      storedMismatch: Number(row.storedMismatch || 0),
      storedWrongNowCorrect: Number(row.storedWrongNowCorrect || 0),
      storedRightNowWrong: Number(row.storedRightNowWrong || 0),
      needsReview: wrongRate >= 60 && attempts >= 5,
      studentRows: Array.from(row.students.values()),
    };
    return out;
  });
  const topWrongLookup = new Map(rows.map((r) => [`${r.testId}::${r.section}::${r.questionNumber}`, r.commonWrongAnswers?.[0]?.answer || ""]));
  rows.forEach((out) => {
    const neighbours = [out.questionNumber - 1, out.questionNumber + 1]
      .filter((n) => !(out.groupQuestions || []).includes(n))
      .map((n) => ({ key: keyLookup.get(`${out.testId}::${out.section}::${n}`), topWrong: topWrongLookup.get(`${out.testId}::${out.section}::${n}`) }))
      .filter((n) => n.key);
    const { flags, reasons } = buildQuestionAnalyticsFlags(out, neighbours);
    out.flags = flags;
    out.unresolvedConcerns = flags.filter((f) => QA_UNRESOLVED_FLAGS.includes(f)).length;
    out.flagDetails = flags.map((f) => ({ id: f, ...QUESTION_ANALYTICS_FLAG_INFO[f], reason: reasons[f] || "" }));
  });
  return rows;
}

function filterQuestionAnalyticsRows(rows, filters = {}) {
  const minAttempts = Math.max(0, Number(filters.minAttempts || 0));
  const difficultyFilter = String(filters.difficulty || "").trim().toLowerCase();
  const questionFilter = Number(filters.questionNumber || 0);
  const issueFilter = String(filters.issue || "").trim().toLowerCase();
  return rows
    .filter((row) => (filters.excludeBlank ? row.attempts > 0 : true))
    .filter((row) => (minAttempts ? row.attempts >= minAttempts : true))
    .filter((row) => (questionFilter > 0 ? row.questionNumber === questionFilter : true))
    .filter((row) => !difficultyFilter || String(row.difficulty || "").toLowerCase().replace(/\s+/g, "-") === difficultyFilter)
    .filter((row) => {
      if (!issueFilter) return true;
      if (issueFilter === "any") return row.unresolvedConcerns > 0;
      if (issueFilter === "clean") return row.unresolvedConcerns === 0;
      if (issueFilter === "unverified") return row.keyStatus !== "verified";
      if (issueFilter === "verified") return row.keyStatus === "verified";
      return row.flags.includes(issueFilter);
    })
    .sort((a, b) => Number(b.wrongRate || 0) - Number(a.wrongRate || 0) || Number(b.attempts || 0) - Number(a.attempts || 0));
}

// Kept for callers that only need filtered rows.
function serializeQuestionAnalyticsRows(records, filters = {}) {
  return filterQuestionAnalyticsRows(buildQuestionAnalyticsRows(records, filters), filters);
}

// Per test and section, over ALL its questions (not just hard ones):
//   observedAccuracy      mean per-question accuracy of answered responses
//   reliableWrongRate     mean wrong rate over questions with ≥5 answers and no unresolved concern
//   verifiedWrongRate     the same over questions whose key is verified (null when none)
//   blankRate, unresolvedConcerns, uniqueStudents, attempts, meanTakerScore (proficiency of its takers)
// Ranked by reliableWrongRate; unresolved anomalies never decide the ranking.
function buildQuestionAnalyticsExamSummary(rows) {
  const grouped = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row) => {
    const key = `${String(row.testId || "").toLowerCase()}::${String(row.section || "").toLowerCase()}`;
    const b = grouped.get(key) || { testId: row.testId, section: row.section, questions: 0, accSum: 0, accN: 0, reliableSum: 0, reliableN: 0, verifiedSum: 0, verifiedN: 0, blankSum: 0, unresolved: 0, attempts: 0, students: new Set(), abilitySum: 0, abilityN: 0, hardest: null, easiest: null };
    b.questions += 1;
    b.attempts = Math.max(b.attempts, Number(row.totalAttempts || 0));
    b.blankSum += Number(row.blankRate || 0);
    (row.studentRows || []).forEach((st) => b.students.add(st.studentIdCode || st.name));
    if (row.observedAccuracy !== null && row.observedAccuracy !== undefined) { b.accSum += row.observedAccuracy; b.accN += 1; }
    if (row.unresolvedConcerns > 0) b.unresolved += 1;
    const wrong = row.observedAccuracy === null ? null : 100 - row.observedAccuracy;
    if (wrong !== null && row.answeredCount >= 5 && row.unresolvedConcerns === 0) {
      b.reliableSum += wrong; b.reliableN += 1;
      if (!b.hardest || wrong > b.hardest.wrongRate) b.hardest = { questionNumber: row.questionNumber, wrongRate: Number(wrong.toFixed(1)) };
      if (!b.easiest || wrong < b.easiest.wrongRate) b.easiest = { questionNumber: row.questionNumber, wrongRate: Number(wrong.toFixed(1)) };
      if (row.keyStatus === "verified") { b.verifiedSum += wrong; b.verifiedN += 1; }
    }
    grouped.set(key, b);
  });
  return Array.from(grouped.values()).map((b) => {
    const reliable = b.reliableN ? b.reliableSum / b.reliableN : null;
    return {
      testId: b.testId,
      section: b.section,
      questions: b.questions,
      attempts: b.attempts,
      uniqueStudents: b.students.size,
      observedAccuracy: b.accN ? Number((b.accSum / b.accN).toFixed(1)) : null,
      reliableQuestions: b.reliableN,
      reliableWrongRate: reliable === null ? null : Number(reliable.toFixed(1)),
      verifiedQuestions: b.verifiedN,
      verifiedWrongRate: b.verifiedN ? Number((b.verifiedSum / b.verifiedN).toFixed(1)) : null,
      blankRate: b.questions ? Number((b.blankSum / b.questions).toFixed(1)) : 0,
      unresolvedConcerns: b.unresolved,
      averageWrongRate: reliable === null ? 0 : Number(reliable.toFixed(1)),
      hardestQuestion: b.hardest,
      easiestQuestion: b.easiest,
      difficulty: reliable === null ? "—" : toDifficultyLabelFromWrongRate(reliable),
    };
  }).sort((a, b) => Number(b.reliableWrongRate ?? -1) - Number(a.reliableWrongRate ?? -1));
}

// Audit export: every stored Listening/Reading response (answers plus the key and mark each review saved
// at submit time) is written to KV under "audit:objective_responses" for offline auditing.
async function handleAdminExportObjectiveResponses(env, auth) {
  const out = [];
  const pushReviewOrAnswers = (base, section, review, answers) => {
    const rec = { ...base, section, answers: {}, reviewKey: {}, reviewMark: {} };
    if (Array.isArray(review) && review.length) {
      review.forEach((item) => {
        const q = Number(item?.q ?? item?.questionNumber ?? item?.question ?? 0);
        if (!Number.isFinite(q) || q <= 0) return;
        rec.answers[q] = String(item?.student ?? item?.studentAnswer ?? "");
        rec.reviewKey[q] = String(item?.correct ?? item?.answerKey ?? "");
        rec.reviewMark[q] = isObjectiveReviewItemCorrect(item);
      });
      rec.from = "review";
    } else if (answers && typeof answers === "object" && Object.keys(answers).length) {
      Object.entries(answers).forEach(([q, v]) => { rec.answers[Number(q)] = String(v ?? ""); });
      rec.from = "answers";
    } else return;
    out.push(rec);
  };
  const fullRows = await getFullAttemptsForQuestionAnalytics(env, auth, {});
  fullRows.forEach((row) => {
    const finalPayload = parseFinalPayloadForAnalytics(row?.final_payload);
    const testId = normalizeCoverageTestId(
      inferObjectiveTestId(row, finalPayload) || row?.active_test_id || row?.exam_id || finalPayload?.examId
    );
    if (!testId) return;
    const base = {
      key: oneLine(row?.submission_key || ""),
      testId,
      mode: "full",
      org: oneLine(row?.organization_id || ""),
      student: oneLine(row?.student_id_code || row?.student_full_name || ""),
      submittedAt: oneLine(row?.submitted_at || ""),
    };
    ["listening", "reading"].forEach((section) => {
      const review = extractObjectiveReviewForSection(finalPayload, section);
      const merged = review.length ? review : extractObjectiveReviewFromSummary(row?.summary, section);
      pushReviewOrAnswers(base, section, merged, extractObjectiveAnswersForSection(finalPayload, section));
    });
  });
  const practiceRows = await getPracticeAttemptsForQuestionAnalytics(env, auth, {});
  practiceRows.forEach((row) => {
    const section = String(row?.practice_section || "").toLowerCase();
    if (!["listening", "reading"].includes(section)) return;
    const testId = normalizeCoverageTestId(oneLine(row?.active_test_id || row?.exam_id || ""));
    if (!testId) return;
    pushReviewOrAnswers({
      key: oneLine(row?.submission_key || ""),
      testId,
      mode: "practice",
      org: oneLine(row?.organization_id || ""),
      student: oneLine(row?.student_id_code || row?.student_full_name || ""),
      submittedAt: oneLine(row?.submitted_at || ""),
    }, section, Array.isArray(row?.summary?.review) ? row.summary.review : [], null);
  });
  await hydrateAnswerKeyFixes(env, true).catch(() => null);
  const keys = {};
  new Set(out.map((r) => r.testId)).forEach((testId) => {
    keys[testId] = {
      listening: buildObjectiveAnswerMap(testId, "listening"),
      reading: buildObjectiveAnswerMap(testId, "reading"),
    };
  });
  await env.STUDENT_REGISTRY.put("audit:objective_responses", JSON.stringify({
    generatedAt: new Date().toISOString(),
    fixes: ANSWER_KEY_FIXES,
    keys,
    records: out,
  }));
  return json(200, { ok: true, records: out.length, full: fullRows.length, practice: practiceRows.length });
}

async function handleAdminQuestionAnalytics(request, env, auth) {
  try {
    const url = new URL(request.url);
    const section = String(url.searchParams.get("section") || "all").trim().toLowerCase();
    const testIdFilter = normalizeCoverageTestId(url.searchParams.get("testId") || "");
    const classroomId = oneLine(url.searchParams.get("classroomId") || "");
    const minAttempts = Number(url.searchParams.get("minAttempts") || 0);
    const difficulty = String(url.searchParams.get("difficulty") || "").trim();
    const questionNumber = Number(url.searchParams.get("questionNumber") || 0);
    const excludeBlank = url.searchParams.get("excludeBlank") === "1";
    const issue = String(url.searchParams.get("issue") || "").trim().toLowerCase();
    const modeFilter = String(url.searchParams.get("mode") || "").trim().toLowerCase();
    await hydrateAnswerKeyFixes(env).catch(() => null);

    const records = new Map();

    const fullRows = modeFilter === "practice" ? [] : await getFullAttemptsForQuestionAnalytics(env, auth, { classroomId });
    for (const row of fullRows) {
      const finalPayload = parseFinalPayloadForAnalytics(row?.final_payload);
      const testId = questionAnalyticsTestId(row, finalPayload);
      if (!testId) continue;
      if (testIdFilter && testId !== testIdFilter) continue;

      if (shouldIncludeSectionForAnalytics(section, "listening")) {
        const listeningReview = extractObjectiveReviewForSection(finalPayload, "listening");
        const summaryListeningReview = extractObjectiveReviewFromSummary(row?.summary, "listening");
        const mergedListeningReview = listeningReview.length ? listeningReview : summaryListeningReview;
        if (Array.isArray(mergedListeningReview) && mergedListeningReview.length) {
          applyQuestionAnalyticsReviewAttempt({
            targetMap: records,
            testId,
            section: "listening",
            mode: "full",
            studentName: oneLine(row?.student_full_name || row?.studentFullName || ""),
            studentIdCode: oneLine(row?.student_id_code || row?.studentIdCode || ""),
            submittedAt: oneLine(row?.submitted_at || row?.submittedAt || ""),
            reviewRows: mergedListeningReview,
          });
        } else {
          const listeningAnswers = extractObjectiveAnswersForSection(finalPayload, "listening");
          if (listeningAnswers && Object.keys(listeningAnswers).length) {
            applyQuestionAnalyticsAttempt({
              targetMap: records,
              testId,
              section: "listening",
              mode: "full",
              studentName: oneLine(row?.student_full_name || row?.studentFullName || ""),
              studentIdCode: oneLine(row?.student_id_code || row?.studentIdCode || ""),
              submittedAt: oneLine(row?.submitted_at || row?.submittedAt || ""),
              answers: listeningAnswers,
            });
          }
        }
      }
      if (shouldIncludeSectionForAnalytics(section, "reading")) {
        const readingReview = extractObjectiveReviewForSection(finalPayload, "reading");
        const summaryReadingReview = extractObjectiveReviewFromSummary(row?.summary, "reading");
        const mergedReadingReview = readingReview.length ? readingReview : summaryReadingReview;
        if (Array.isArray(mergedReadingReview) && mergedReadingReview.length) {
          applyQuestionAnalyticsReviewAttempt({
            targetMap: records,
            testId,
            section: "reading",
            mode: "full",
            studentName: oneLine(row?.student_full_name || row?.studentFullName || ""),
            studentIdCode: oneLine(row?.student_id_code || row?.studentIdCode || ""),
            submittedAt: oneLine(row?.submitted_at || row?.submittedAt || ""),
            reviewRows: mergedReadingReview,
          });
        } else {
          const readingAnswers = extractObjectiveAnswersForSection(finalPayload, "reading");
          if (readingAnswers && Object.keys(readingAnswers).length) {
            applyQuestionAnalyticsAttempt({
              targetMap: records,
              testId,
              section: "reading",
              mode: "full",
              studentName: oneLine(row?.student_full_name || row?.studentFullName || ""),
              studentIdCode: oneLine(row?.student_id_code || row?.studentIdCode || ""),
              submittedAt: oneLine(row?.submitted_at || row?.submittedAt || ""),
              answers: readingAnswers,
            });
          }
        }
      }
    }

    if (!fullRows.length && modeFilter !== "practice") {
      const legacyRows = await getObjectiveAttemptsForQuestionAnalytics(env, auth, { classroomId, limit: 3000 });
      legacyRows.forEach((row) => {
        const finalPayload = parseFinalPayloadForAnalytics(row?.final_payload);
        const testId = questionAnalyticsTestId(row, finalPayload);
        if (!testId) return;
        if (testIdFilter && testId !== testIdFilter) return;
        if (shouldIncludeSectionForAnalytics(section, "listening")) {
          const listeningReview = extractObjectiveReviewForSection(finalPayload, "listening");
          if (Array.isArray(listeningReview) && listeningReview.length) {
            applyQuestionAnalyticsReviewAttempt({
              targetMap: records,
              testId,
              section: "listening",
              mode: "full",
              studentName: oneLine(row?.student_full_name || row?.studentFullName || ""),
              studentIdCode: oneLine(row?.student_id_code || row?.studentIdCode || ""),
              submittedAt: oneLine(row?.submitted_at || row?.submittedAt || ""),
              reviewRows: listeningReview,
            });
          } else {
            const listeningAnswers = extractObjectiveAnswersForSection(finalPayload, "listening");
            if (listeningAnswers && Object.keys(listeningAnswers).length) {
              applyQuestionAnalyticsAttempt({
                targetMap: records,
                testId,
                section: "listening",
                mode: "full",
                studentName: oneLine(row?.student_full_name || row?.studentFullName || ""),
                studentIdCode: oneLine(row?.student_id_code || row?.studentIdCode || ""),
                submittedAt: oneLine(row?.submitted_at || row?.submittedAt || ""),
                answers: listeningAnswers,
              });
            }
          }
        }
        if (shouldIncludeSectionForAnalytics(section, "reading")) {
          const readingReview = extractObjectiveReviewForSection(finalPayload, "reading");
          if (Array.isArray(readingReview) && readingReview.length) {
            applyQuestionAnalyticsReviewAttempt({
              targetMap: records,
              testId,
              section: "reading",
              mode: "full",
              studentName: oneLine(row?.student_full_name || row?.studentFullName || ""),
              studentIdCode: oneLine(row?.student_id_code || row?.studentIdCode || ""),
              submittedAt: oneLine(row?.submitted_at || row?.submittedAt || ""),
              reviewRows: readingReview,
            });
          } else {
            const readingAnswers = extractObjectiveAnswersForSection(finalPayload, "reading");
            if (readingAnswers && Object.keys(readingAnswers).length) {
              applyQuestionAnalyticsAttempt({
                targetMap: records,
                testId,
                section: "reading",
                mode: "full",
                studentName: oneLine(row?.student_full_name || row?.studentFullName || ""),
                studentIdCode: oneLine(row?.student_id_code || row?.studentIdCode || ""),
                submittedAt: oneLine(row?.submitted_at || row?.submittedAt || ""),
                answers: readingAnswers,
              });
            }
          }
        }
      });
    }

    const practiceRows = modeFilter === "full" ? [] : await getPracticeAttemptsForQuestionAnalytics(env, auth, { classroomId });
    practiceRows.forEach((row) => {
      const practiceSection = String(row?.practice_section || row?.practiceSection || "").toLowerCase();
      if (!["listening", "reading"].includes(practiceSection)) return;
      if (!shouldIncludeSectionForAnalytics(section, practiceSection)) return;
      const testId = questionAnalyticsTestId(row, null);
      if (!testId) return;
      if (testIdFilter && testId !== testIdFilter) return;
      const review = Array.isArray(row?.summary?.review) ? row.summary.review : [];
      if (!review.length) return;
      applyQuestionAnalyticsReviewAttempt({
        targetMap: records,
        testId,
        section: practiceSection,
        mode: "practice",
        studentName: oneLine(row?.student_full_name || row?.studentFullName || ""),
        studentIdCode: oneLine(row?.student_id_code || row?.studentIdCode || ""),
        submittedAt: oneLine(row?.submitted_at || row?.submittedAt || ""),
        reviewRows: review,
      });
    });

    const filters = { minAttempts, difficulty, questionNumber, excludeBlank, issue };
    const allRows = buildQuestionAnalyticsRows(records, filters);
    const rows = filterQuestionAnalyticsRows(allRows, filters);
    // Test difficulty uses every question of each test (not just the filtered or hard ones); questions with
    // unresolved concerns or too few answers never decide the ranking.
    const examSummary = buildQuestionAnalyticsExamSummary(allRows);
    const reliableRows = allRows.filter((row) => row.unresolvedConcerns === 0 && row.answeredCount >= 5)
      .sort((a, b) => (100 - (b.observedAccuracy ?? 100)) - (100 - (a.observedAccuracy ?? 100)));
    const tests = Array.from(new Set(rows.map((row) => String(row.testId || "")))).sort((a, b) => {
      const ax = Number(String(a).replace(/[^\d]/g, "")) || 0;
      const bx = Number(String(b).replace(/[^\d]/g, "")) || 0;
      return ax - bx;
    });
    const mostMissed = reliableRows[0] || null;
    const hardestExam = examSummary.find((e) => e.reliableQuestions >= 10) || examSummary[0] || null;
    const averageWrongRate = rows.length
      ? Number((rows.reduce((sum, row) => sum + Number(row.wrongRate || 0), 0) / rows.length).toFixed(1))
      : 0;

    return json(200, {
      ok: true,
      summary: {
        totalAttempts: rows.reduce((sum, row) => sum + Number(row.totalAttempts || row.attempts || 0), 0),
        excludeBlank,
        testsAnalyzed: tests.length,
        questionsAnalyzed: rows.length,
        hardestExam,
        mostMissedQuestion: mostMissed
          ? {
              testId: mostMissed.testId,
              section: mostMissed.section,
              questionNumber: mostMissed.questionNumber,
              wrongRate: Number((100 - (mostMissed.observedAccuracy ?? 100)).toFixed(1)),
              attempts: mostMissed.attempts,
            }
          : null,
        averageWrongRate,
        flagged: rows.filter((row) => row.unresolvedConcerns > 0).length,
        flagCounts: allRows.reduce((acc, row) => { row.flags.forEach((f) => { acc[f] = (acc[f] || 0) + 1; }); return acc; }, {}),
        savedDiscrepancies: allRows.reduce((n, row) => n + row.storedMismatch, 0),
        savedDiscrepancyQuestions: allRows.filter((row) => row.storedMismatch > 0).length,
        keyStatusCounts: allRows.reduce((acc, row) => { acc[row.keyStatus] = (acc[row.keyStatus] || 0) + 1; return acc; }, {}),
      },
      flagInfo: QUESTION_ANALYTICS_FLAG_INFO,
      sheetConflicts: await readJsonKv(env.STUDENT_REGISTRY, SHEET_CONFLICTS_KV_KEY).catch(() => null),
      tests,
      examSummary,
      rows,
      generatedAt: new Date().toISOString(),
    }, {
      "Cache-Control": "private, no-store",
    });
  } catch (error) {
    return json(500, { ok: false, error: error?.message || "Could not load question analytics." });
  }
}

async function handleAdminClassroomStudentProgress(request, env, auth) {
  const url = new URL(request.url);
  const studentIdCode = oneLine(url.searchParams.get("studentIdCode") || "");
  if (!studentIdCode) return json(400, { ok: false, error: "Student ID is required." });

  try {
    const payload = await buildClassroomProgressPayload(env, auth);
    const student = payload.students.find((row) => row.studentIdCode === studentIdCode);
    if (!student) return json(404, { ok: false, error: "Student not found." });
    const attempts = (payload.attemptsByProfileId.get(student.studentProfileId) || []).map((row) => ({
      ...row,
      source: isPracticeExamId(row?.examId) ? "practice" : "full",
    }));
    return json(200, {
      ok: true,
      student,
      classroom: payload.classrooms.find((row) => row.id === student.classroomId) || null,
      attempts,
    });
  } catch (error) {
    return json(500, { ok: false, error: error?.message || "Could not load student progress." });
  }
}

async function handleAdminSaveClassroom(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const name = oneLine(payload?.name || "");
  if (!name) return json(400, { ok: false, error: "Classroom name is required." });
  const organizationId = auth.isSuperAdmin
    ? normalizeOrganizationId(payload?.organizationId || getActorOrganizationId(auth) || getPrimaryOrganizationId(env))
    : getActorOrganizationId(auth);
  const body = {
    organization_id: organizationId,
    name,
    teacher_name: oneLine(payload?.teacherName || ""),
    teacher_email: normalizeEmail(payload?.teacherEmail || "") || null,
  };
  const res = await supabaseServiceRequest(env, "/rest/v1/classrooms", {
    method: "POST",
    query: { select: "*" },
    headers: { Prefer: "return=representation" },
    body,
  });
  if (!res.ok) return json(res.status, { ok: false, error: res.error });
  return json(200, { ok: true, classroom: Array.isArray(res.data) ? res.data[0] || null : null });
}

// Moves a student to another class, or removes them from their class (classroom_id = null).
// Only the class link changes: the student account, sign-in code and history are kept.
async function handleAdminUpdateStudentClassroom(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const studentIdCode = oneLine(payload?.studentIdCode || "");
  const fromClassroomId = oneLine(payload?.fromClassroomId || "");
  const toClassroomId = oneLine(payload?.toClassroomId || "") || null;
  if (!studentIdCode || !fromClassroomId) return json(400, { ok: false, error: "Student and current class are required." });
  if (toClassroomId && toClassroomId === fromClassroomId) return json(400, { ok: false, error: "The student is already in that class." });

  const loadClassroom = async (id) => {
    const res = await supabaseServiceRequest(env, "/rest/v1/classrooms", { query: { select: "id,name,organization_id", id: `eq.${id}`, limit: "1" } });
    return res.ok && Array.isArray(res.data) ? res.data[0] || null : null;
  };
  const fromClassroom = await loadClassroom(fromClassroomId);
  if (!fromClassroom) return json(404, { ok: false, error: "Current class not found." });
  const organizationId = normalizeOrganizationId(fromClassroom.organization_id || "");
  if (!canActorAccessOrganization(auth, organizationId)) {
    return json(403, { ok: false, error: "You can only change students in your own classes." });
  }
  let toClassroom = null;
  if (toClassroomId) {
    toClassroom = await loadClassroom(toClassroomId);
    if (!toClassroom) return json(404, { ok: false, error: "Target class not found." });
    if (normalizeOrganizationId(toClassroom.organization_id || "") !== organizationId) {
      return json(400, { ok: false, error: "Students can only be moved between classes of the same site." });
    }
  }
  const student = await getStudentProfileByCode(env, studentIdCode, organizationId);
  if (!student?.id) return json(404, { ok: false, error: "Student not found." });
  if (oneLine(student.classroom_id || "") !== fromClassroomId) {
    return json(409, { ok: false, error: "This student is no longer in that class. Refresh and try again." });
  }
  let updated;
  try {
    updated = await updateStudentProfileById(env, student.id, { classroom_id: toClassroomId });
  } catch (error) {
    return json(500, { ok: false, error: error?.message || "Could not update the student." });
  }
  try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (error) {}
  return json(200, {
    ok: true,
    student: publicStudentProfile(updated),
    from: { id: fromClassroom.id, name: fromClassroom.name },
    to: toClassroom ? { id: toClassroom.id, name: toClassroom.name } : null,
  });
}

async function handleAdminSaveStudentProfile(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const studentIdCode = oneLine(payload?.studentIdCode || payload?.student_id_code || "");
  const name = oneLine(payload?.name || "");
  if (!studentIdCode || !name) return json(400, { ok: false, error: "Student ID and name are required." });
  const organizationId = auth.isSuperAdmin
    ? normalizeOrganizationId(payload?.organizationId || getActorOrganizationId(auth) || getPrimaryOrganizationId(env))
    : getActorOrganizationId(auth);
  const existing = await getStudentProfileByCode(env, studentIdCode, organizationId);
  const body = {
    organization_id: organizationId,
    student_id_code: studentIdCode,
    name,
    surname: oneLine(payload?.surname || ""),
    classroom_id: oneLine(payload?.classroomId || payload?.classroom_id || "") || null,
    linked_auth_email: normalizeEmail(payload?.linkedAuthEmail || payload?.linked_auth_email || "") || null,
    official_email: normalizeEmail(payload?.officialEmail || payload?.official_email || "") || null,
    is_active: payload?.isActive !== false,
  };
  const res = existing?.id
    ? await supabaseServiceRequest(env, "/rest/v1/student_profiles", {
        method: "PATCH",
        query: { id: `eq.${existing.id}`, select: "*,classroom:classrooms(id,name)" },
        headers: { Prefer: "return=representation" },
        body,
      })
    : await supabaseServiceRequest(env, "/rest/v1/student_profiles", {
        method: "POST",
        query: { select: "*,classroom:classrooms(id,name)" },
        headers: { Prefer: "return=representation" },
        body,
      });
  if (!res.ok) return json(res.status, { ok: false, error: res.error });
  const row = Array.isArray(res.data) ? res.data[0] || null : null;
  const linkedAuthEmail = normalizeEmail(body.linked_auth_email || "");
  const officialEmail = normalizeEmail(body.official_email || "");
  if (linkedAuthEmail) {
    await attachStudentProfileToStoredHistory(env, organizationId, linkedAuthEmail, row).catch(() => null);
  }
  if (officialEmail && officialEmail !== linkedAuthEmail) {
    await attachStudentProfileToStoredHistory(env, organizationId, officialEmail, row).catch(() => null);
  }
  try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (error) {}
  return json(200, { ok: true, student: publicStudentProfile(row) });
}

function splitStudentFullName(fullName) {
  const cleaned = String(fullName || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return { name: "", surname: "" };
  const parts = cleaned.split(" ");
  if (parts.length === 1) return { name: parts[0], surname: "" };
  return {
    name: parts.slice(0, -1).join(" ").trim(),
    surname: parts.slice(-1).join(" ").trim(),
  };
}

async function handleAdminAssignStudentCodeFromResult(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const organizationId = auth.isSuperAdmin
    ? normalizeOrganizationId(payload?.organizationId || getActorOrganizationId(auth) || getPrimaryOrganizationId(env))
    : getActorOrganizationId(auth);
  const studentIdCode = oneLine(payload?.studentIdCode || payload?.student_id_code || "");
  const fullName = oneLine(payload?.studentFullName || "");
  if (!studentIdCode) return json(400, { ok: false, error: "Student sign-in code is required." });
  if (!fullName) return json(400, { ok: false, error: "Student name is required." });
  const linkedAuthEmail = normalizeEmail(payload?.studentEmail || "") || null;
  const officialEmail = normalizeEmail(payload?.officialEmail || payload?.studentEmail || "") || null;
  const splitName = splitStudentFullName(fullName);
  if (!splitName.name) return json(400, { ok: false, error: "Could not determine the student name." });

  let existing = null;
  if (linkedAuthEmail) existing = await getStudentProfileByLinkedEmail(env, linkedAuthEmail, organizationId);
  if (!existing && officialEmail) existing = await getStudentProfileByOfficialEmail(env, officialEmail, organizationId);

  let targetProfile = existing || null;
  const sameCodeProfile = await getStudentProfileByCode(env, studentIdCode, organizationId);
  if (sameCodeProfile?.id) {
    targetProfile = sameCodeProfile;
  }

  if (targetProfile?.student_id_code) {
    const nextLinkedEmail = normalizeEmail(targetProfile.linked_auth_email || linkedAuthEmail || "") || null;
    const nextOfficialEmail = normalizeEmail(targetProfile.official_email || officialEmail || "") || null;
    const updatedExisting = await updateStudentProfileById(env, targetProfile.id, {
      name: targetProfile.name || splitName.name,
      surname: targetProfile.surname || splitName.surname || "",
      linked_auth_email: nextLinkedEmail,
      official_email: nextOfficialEmail,
      is_active: true,
    }).catch(() => targetProfile);
    if (linkedAuthEmail) {
      await attachStudentProfileToStoredHistory(
        env,
        organizationId,
        linkedAuthEmail,
        updatedExisting || targetProfile
      ).catch(() => null);
    }
    if (officialEmail && officialEmail !== linkedAuthEmail) {
      await attachStudentProfileToStoredHistory(
        env,
        organizationId,
        officialEmail,
        updatedExisting || targetProfile
      ).catch(() => null);
    }
    return json(200, {
      ok: true,
      student: publicStudentProfile(updatedExisting || targetProfile),
      reused: true,
      attachedExistingAttempts: true,
    });
  }

  const body = {
    organization_id: organizationId,
    student_id_code: studentIdCode,
    name: existing?.name || splitName.name,
    surname: existing?.surname || splitName.surname || "",
    classroom_id: oneLine(existing?.classroom_id || "") || null,
    linked_auth_email: linkedAuthEmail,
    official_email: officialEmail,
    is_active: true,
  };
  const res = existing?.id
    ? await supabaseServiceRequest(env, "/rest/v1/student_profiles", {
        method: "PATCH",
        query: { id: `eq.${existing.id}`, select: "*,classroom:classrooms(id,name)" },
        headers: { Prefer: "return=representation" },
        body,
      })
    : await supabaseServiceRequest(env, "/rest/v1/student_profiles", {
        method: "POST",
        query: { select: "*,classroom:classrooms(id,name)" },
        headers: { Prefer: "return=representation" },
        body,
      });
  if (!res.ok) return json(res.status, { ok: false, error: res.error || "Could not assign Student ID." });
  const row = Array.isArray(res.data) ? res.data[0] || null : null;
  if (linkedAuthEmail) {
    await attachStudentProfileToStoredHistory(env, organizationId, linkedAuthEmail, row).catch(() => null);
  }
  if (officialEmail && officialEmail !== linkedAuthEmail) {
    await attachStudentProfileToStoredHistory(env, organizationId, officialEmail, row).catch(() => null);
  }
  return json(200, { ok: true, student: publicStudentProfile(row), reused: false, attachedExistingAttempts: true });
}

async function handleAdminResetStudentProfileLink(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const studentIdCode = oneLine(payload?.studentIdCode || "");
  if (!studentIdCode) return json(400, { ok: false, error: "Student ID is required." });
  const organizationId = auth.isSuperAdmin
    ? normalizeOrganizationId(payload?.organizationId || getActorOrganizationId(auth) || getPrimaryOrganizationId(env))
    : getActorOrganizationId(auth);
  const profile = await getStudentProfileByCode(env, studentIdCode, organizationId);
  if (!profile) return json(404, { ok: false, error: "Student not found." });
  const updated = await updateStudentProfileById(env, profile.id, {
    linked_auth_user_id: null,
    linked_auth_identity: null,
    linked_auth_email: null,
    linked_at: null,
  });
  return json(200, { ok: true, student: publicStudentProfile(updated || profile) });
}

async function inferSubmissionOrganizationId(env, rowLike, preferredOrganizationId = "") {
  const direct = normalizeOrganizationId(
    rowLike?.organizationId || rowLike?.organization_id || ""
  );
  if (direct) return direct;
  const keys = buildSubmissionLookupKeys(rowLike, preferredOrganizationId);
  for (const key of keys) {
    const record = await readJsonKv(env?.STUDENT_REGISTRY, `submission:${key}`);
    const recordOrganizationId = normalizeOrganizationId(record?.organizationId || "");
    if (recordOrganizationId) return recordOrganizationId;
    const scoreRecord = await readJsonKv(env?.STUDENT_REGISTRY, `score:${key}`);
    const scoreOrganizationId = normalizeOrganizationId(scoreRecord?.organizationId || "");
    if (scoreOrganizationId) return scoreOrganizationId;
  }
  return "";
}

async function filterRowsForAdminActor(rows, actor, env) {
  if (actor?.isSuperAdmin) return Array.isArray(rows) ? rows : [];
  const organizationId = getActorOrganizationId(actor);
  const filtered = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const rowOrganizationId = await inferSubmissionOrganizationId(env, row, organizationId);
    if (rowOrganizationId && rowOrganizationId === organizationId) {
      filtered.push({
        ...row,
        organizationId: rowOrganizationId,
      });
    }
  }
  return filtered;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    if (ch !== "\r") cell += ch;
  }

  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }

  return rows;
}

function normalizePromptKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/task\s*[12]\s*/g, " ")
    .replace(/you should spend about \d+ minutes on this task\.?/g, " ")
    .replace(/write at least \d+ words\.?/g, " ")
    .replace(/graph url:\s*\S+/g, " ")
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatBand(value) {
  const text = String(value || "").trim();
  if (!text) return "Student sample";
  return /^band\s+/i.test(text) ? text : `Band ${text}`;
}

// The answer key a test uses, with any admin corrections made in Question analytics on top.
// TRUE/FALSE vs YES/NO policy: "strict" (default, IELTS exam rules) or "lenient" (accept the counterpart
// word too). Set with the TFNG_POLICY variable in wrangler.jsonc.
let TFNG_POLICY = "strict";
function setTfngPolicy(env) {
  TFNG_POLICY = String(env?.TFNG_POLICY || "").trim().toLowerCase() === "lenient" ? "lenient" : "strict";
}

// asOf: the attempt's submission time. Questions whose wording was revised (src/questionVersions.mjs) are
// marked with their version-1 policy for attempts made before the revision; omit asOf for live marking.
function buildObjectiveAnswerMap(testId, skill, { tfPolicy = TFNG_POLICY, asOf } = {}) {
  const base = buildBaseObjectiveAnswerMap(testId, skill);
  const fixes = getAnswerKeyFixesFor(testId, skill);
  let out = { ...base };
  Object.keys(fixes).forEach((q) => { if (Number(q) > 0 && Object.keys(base).length) out[Number(q)] = fixes[q]; });
  if (asOf !== undefined && Object.keys(out).length) out = applyQuestionVersionKeys(canonicalAnswerKeyTestId(testId), skill, out, asOf);
  const types = QUESTION_TYPES?.[canonicalAnswerKeyTestId(testId)]?.[String(skill || "").toLowerCase()] || {};
  Object.keys(out).forEach((q) => {
    out[q] = resolveKeyForQuestion(out[q], { questionType: types[q] || "", tfPolicy });
  });
  return out;
}

function buildBaseObjectiveAnswerMap(testId, skill) {
  const testKey = String(testId || "").trim().toLowerCase();
  const skillKey = String(skill || "").trim().toLowerCase();
  const imported = isImportedTestId(testKey) ? getImportedAnswerMap(testKey, skillKey) : null;
  if (imported) return imported;
  // ielts24, ielts25, ... are imported exams numbered after the built-in tests.
  const numbered = !OBJECTIVE_ANSWER_KEYS?.[testKey] ? testKey.match(/^ielts(\d+)$/) : null;
  if (numbered) {
    const row = getPublishedImportedExamByNumber(Number(numbered[1]));
    const map = row ? getImportedAnswerMap(row.test_id, skillKey) : null;
    if (map) return map;
  }
  const source = OBJECTIVE_ANSWER_KEYS?.[testKey]?.[skillKey];
  if (!source || typeof source !== "object") return {};
  const map = {};
  Object.entries(source).forEach(([key, value]) => {
    const q = Number(key);
    if (!Number.isFinite(q) || q <= 0) return;
    const next = String(value || "").trim();
    if (!next) return;
    map[q] = next;
  });
  return map;
}

// ---------- Answer key corrections (Question analytics) ----------
// Stored in KV as { "ielts21": { "reading": { "30": "C" } } }. They apply on top of the built-in or imported
// key everywhere the Worker marks or shows answers, and the sheet's Answer Key cell is updated too.
const ANSWER_KEY_FIXES_KV_KEY = "answer_key_fixes";
const ANSWER_KEY_FIXES_TTL_MS = 30 * 1000;
let ANSWER_KEY_FIXES = {};
let ANSWER_KEY_FIXES_LOADED_AT = 0;

async function hydrateAnswerKeyFixes(env, force = false) {
  if (!force && Date.now() - ANSWER_KEY_FIXES_LOADED_AT < ANSWER_KEY_FIXES_TTL_MS) return ANSWER_KEY_FIXES;
  const stored = await readJsonKv(env?.STUDENT_REGISTRY, ANSWER_KEY_FIXES_KV_KEY).catch(() => null);
  ANSWER_KEY_FIXES = stored && typeof stored === "object" ? stored : {};
  ANSWER_KEY_FIXES_LOADED_AT = Date.now();
  return ANSWER_KEY_FIXES;
}

// Every id a test may be stored under: "ielts21", "ielts-full-021", and for imported exams both
// their "imp-..." id and the "ielts24"-style number they were given.
function answerKeyFixCandidates(testId) {
  const raw = oneLine(testId || "").toLowerCase();
  const out = new Set();
  if (!raw) return [];
  out.add(raw);
  const inferred = inferObjectiveTestId({ exam_id: raw }, null);
  if (inferred) out.add(inferred);
  if (!isImportedTestId(raw)) {
    const coverage = normalizeCoverageTestId(raw);
    if (coverage) out.add(coverage);
  }
  Array.from(out).forEach((id) => {
    if (isImportedTestId(id)) {
      const number = getImportedTestNumber(getPublishedImportedExam(id));
      if (number) out.add(`ielts${number}`);
    } else {
      const m = id.match(/^ielts(\d+)$/);
      if (m && Number(m[1]) > BUILTIN_TEST_COUNT) {
        const row = getPublishedImportedExamByNumber(Number(m[1]));
        if (row?.test_id) out.add(String(row.test_id).toLowerCase());
      }
    }
  });
  return Array.from(out);
}

function canonicalAnswerKeyTestId(testId) {
  const raw = oneLine(testId || "").toLowerCase();
  if (isImportedTestId(raw)) return raw;
  return inferObjectiveTestId({ exam_id: raw }, null) || normalizeCoverageTestId(raw) || raw;
}

function getAnswerKeyFixesFor(testId, skill) {
  const skillKey = oneLine(skill || "").toLowerCase();
  const out = {};
  if (!ANSWER_KEY_FIXES || !Object.keys(ANSWER_KEY_FIXES).length) return out;
  answerKeyFixCandidates(testId).forEach((id) => {
    const map = ANSWER_KEY_FIXES?.[id]?.[skillKey];
    if (map && typeof map === "object") Object.assign(out, map);
  });
  return out;
}

function answerKeyTestNumber(testId) {
  for (const id of answerKeyFixCandidates(testId)) {
    const m = id.match(/^ielts(\d+)$/);
    if (m) return Number(m[1]);
  }
  return 0;
}

// Re-marks the corrected questions in an answer review that came from the sheet.
function applyAnswerKeyFixesToDetail(result, examId) {
  if (!result || typeof result !== "object") return result;
  const testId = examId || result.examId || "";
  let out = result;
  ["listening", "reading"].forEach((skill) => {
    const fixes = getAnswerKeyFixesFor(testId, skill);
    if (!Array.isArray(result?.[skill]) || !Object.keys(fixes).length) return;
    if (out === result) out = { ...result };
    out[skill] = result[skill].map((item) => {
      const fix = fixes[String(item?.q ?? "")];
      if (!fix) return item;
      return {
        ...item,
        correct: fix,
        mark: matchesObjectiveAnswer(item?.student ?? "", fix),
        keyCorrected: true,
        originalCorrect: item?.originalCorrect ?? item?.correct ?? "",
      };
    });
  });
  return out;
}

async function pushAnswerKeyCellToSheet(env, testNumber, skill, q, value) {
  const backend = String(env.ADMIN_BACKEND_URL || "").trim();
  if (!backend) return { ok: false, error: "ADMIN_BACKEND_URL is not configured." };
  const bodyText = JSON.stringify({ action: "setAnswerKeyCell", testNumber, skill, q, value });
  const backendUrl = new URL(backend);
  backendUrl.searchParams.set("action", "setAnswerKeyCell");
  const signedUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "POST", bodyText, env);
  const synthetic = new Request("https://worker.local/api/admin?action=setAnswerKeyCell", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
  });
  const upstream = await fetch(signedUrl, {
    method: "POST",
    headers: await buildAppsScriptHeaders(synthetic, env, signedUrl, bodyText),
    body: bodyText,
  }).catch(() => null);
  const text = upstream ? await upstream.text().catch(() => "") : "";
  let data = null;
  try { data = JSON.parse(text); } catch (e) {}
  if (!upstream || !upstream.ok || data?.ok !== true) {
    return { ok: false, error: data?.error || "The sheet did not accept the change. Deploy the latest Apps Script (it needs setAnswerKeyCell)." };
  }
  return { ok: true, cell: data.cell || "" };
}

// ---------- AnswerKey sheet conflict protection ----------
// The Apps Script marks full mocks with the AnswerKey sheet, so a hand edit there silently changes marking.
// This compares every sheet cell of the built-in tests with the website key (current version). The website
// never adopts a sheet value automatically: conflicts are stored for an administrator, verified keys are
// marked as protected, and a conflict is resolved only by an explicit decision.
const SHEET_CONFLICTS_KV_KEY = "answer_key_sheet_conflicts";

async function postAppsScriptAction(env, payload) {
  const backend = String(env.ADMIN_BACKEND_URL || "").trim();
  if (!backend) return { ok: false, error: "ADMIN_BACKEND_URL is not configured." };
  const bodyText = JSON.stringify(payload);
  const backendUrl = new URL(backend);
  backendUrl.searchParams.set("action", payload.action);
  const signedUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "POST", bodyText, env);
  const synthetic = new Request(`https://worker.local/api/admin?action=${payload.action}`, { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" } });
  const upstream = await fetch(signedUrl, { method: "POST", headers: await buildAppsScriptHeaders(synthetic, env, signedUrl, bodyText), body: bodyText }).catch(() => null);
  const text = upstream ? await upstream.text().catch(() => "") : "";
  try { return JSON.parse(text); } catch (e) { return { ok: false, error: upstream ? `Apps Script returned ${upstream.status}` : "Apps Script unreachable." }; }
}

function sameAcceptedSet(a, b) {
  const x = acceptedAnswers(a).sort().join("|");
  const y = acceptedAnswers(b).sort().join("|");
  return x === y;
}

async function checkSheetAnswerKeys(env) {
  await hydrateAnswerKeyFixes(env, true).catch(() => null);
  const sheet = await postAppsScriptAction(env, { action: "getAnswerKeySheet" });
  if (!sheet?.ok || !Array.isArray(sheet.values)) return { ok: false, error: sheet?.error || "Could not read the AnswerKey sheet (deploy the latest Apps Script: it needs getAnswerKeySheet)." };
  const previous = (await readJsonKv(env.STUDENT_REGISTRY, SHEET_CONFLICTS_KV_KEY).catch(() => null)) || {};
  const firstSeen = new Map((previous.conflicts || []).map((c) => [`${c.testId}|${c.skill}|${c.q}|${c.sheet}`, c.firstSeenAt]));
  const conflicts = [];
  for (let n = 1; n <= BUILTIN_TEST_COUNT; n += 1) {
    const testId = `ielts${n}`;
    ["listening", "reading"].forEach((skill, si) => {
      const col = (n - 1) * 2 + si;
      const map = buildObjectiveAnswerMap(testId, skill);
      for (let q = 1; q <= 40; q += 1) {
        const website = map[q];
        const cell = String(sheet.values?.[q - 1]?.[col] ?? "").trim();
        if (!website || sameAcceptedSet(website, cell)) continue;
        const verification = getKeyVerification(testId, skill, q);
        const id = `${testId}|${skill}|${q}|${cell}`;
        conflicts.push({ testId, skill, q, website, sheet: cell, protected: verification?.status === "verified", firstSeenAt: firstSeen.get(id) || new Date().toISOString() });
      }
    });
  }
  const record = { checkedAt: new Date().toISOString(), conflicts };
  await env.STUDENT_REGISTRY.put(SHEET_CONFLICTS_KV_KEY, JSON.stringify(record));
  return { ok: true, ...record };
}

// Payload: { testId, skill, q, keep: "website" }. Writes the website key back into the sheet cell.
// Adopting the sheet value is deliberately not automatic: use Fix key in Question analytics (it re-marks
// students and records the change), and for a verified key also update src/answerKeyVerification.mjs.
async function handleAdminResolveSheetConflict(request, env) {
  const payload = await request.json().catch(() => null);
  const testId = canonicalAnswerKeyTestId(payload?.testId || "");
  const skill = String(payload?.skill || "").toLowerCase();
  const q = Number(payload?.q);
  if (payload?.keep !== "website") {
    return json(400, { ok: false, error: "Only keep: \"website\" is automatic. To adopt the sheet value, use Fix key in Question analytics; a verified key must also be updated in src/answerKeyVerification.mjs." });
  }
  const value = buildObjectiveAnswerMap(testId, skill)[q];
  const number = answerKeyTestNumber(testId);
  if (!value || !number) return json(404, { ok: false, error: "No website key for this question." });
  const res = await pushAnswerKeyCellToSheet(env, number, skill, q, value);
  if (!res.ok) return json(502, res);
  const record = (await readJsonKv(env.STUDENT_REGISTRY, SHEET_CONFLICTS_KV_KEY).catch(() => null)) || { conflicts: [] };
  record.conflicts = (record.conflicts || []).filter((c) => !(c.testId === testId && c.skill === skill && Number(c.q) === q));
  record.resolutions = [{ testId, skill, q, keep: "website", value, at: new Date().toISOString() }].concat(record.resolutions || []).slice(0, 200);
  await env.STUDENT_REGISTRY.put(SHEET_CONFLICTS_KV_KEY, JSON.stringify(record));
  return json(200, { ok: true, cell: res.cell, value });
}

async function handleAdminAnswerKeyFix(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const testId = canonicalAnswerKeyTestId(payload?.testId || "");
  const skill = oneLine(payload?.skill || payload?.section || "").toLowerCase();
  const q = Number(payload?.q ?? payload?.questionNumber);
  const requested = oneLine(payload?.answer ?? "");
  if (!testId) return json(400, { ok: false, error: "Missing test." });
  if (!["listening", "reading"].includes(skill)) return json(400, { ok: false, error: "Section must be listening or reading." });
  if (!Number.isInteger(q) || q < 1 || q > 40) return json(400, { ok: false, error: "Question number must be 1-40." });
  if (requested.length > 120) return json(400, { ok: false, error: "That answer is too long." });

  // Built-in tests are shared by every site, so only the main site's admins may change them.
  if (isImportedTestId(testId)) {
    const exam = getPublishedImportedExam(testId);
    if (exam && !canActorAccessOrganization(auth, exam.organization_id || "")) {
      return json(403, { ok: false, error: "This exam belongs to another site." });
    }
  } else {
    const number = answerKeyTestNumber(testId);
    const imported = number > BUILTIN_TEST_COUNT ? getPublishedImportedExamByNumber(number) : null;
    const allowed = auth?.isSuperAdmin
      || (imported ? canActorAccessOrganization(auth, imported.organization_id || "") : getActorOrganizationId(auth) === getPrimaryOrganizationId(env));
    if (!allowed) return json(403, { ok: false, error: "Only the main site's admins can change the answer key of a built-in test." });
  }

  await hydrateAnswerKeyFixes(env, true);
  const original = oneLine(buildBaseObjectiveAnswerMap(testId, skill)?.[q] || "");
  if (!original) return json(404, { ok: false, error: "This test has no answer key for that question." });
  const previous = oneLine(buildObjectiveAnswerMap(testId, skill)?.[q] || original);
  const next = requested || original;
  if (next === previous) {
    // Nothing to re-mark, but make sure the sheet matches (e.g. it failed the first time).
    const number = answerKeyTestNumber(testId);
    const sheet = number ? await pushAnswerKeyCellToSheet(env, number, skill, q, next) : { ok: false, error: "No sheet column for this test." };
    return json(200, { ok: true, unchanged: true, answer: next, original, changed: [], sheet });
  }

  // Save the correction (or remove it when it goes back to the original answer).
  const fixes = JSON.parse(JSON.stringify(ANSWER_KEY_FIXES || {}));
  answerKeyFixCandidates(testId).forEach((id) => { if (fixes?.[id]?.[skill]) delete fixes[id][skill][String(q)]; });
  if (next !== original) {
    fixes[testId] = fixes[testId] || {};
    fixes[testId][skill] = fixes[testId][skill] || {};
    fixes[testId][skill][String(q)] = next;
  }
  Object.keys(fixes).forEach((id) => {
    ["listening", "reading"].forEach((k) => { if (fixes[id]?.[k] && !Object.keys(fixes[id][k]).length) delete fixes[id][k]; });
    if (!Object.keys(fixes[id] || {}).length) delete fixes[id];
  });
  await writeJsonKv(env.STUDENT_REGISTRY, ANSWER_KEY_FIXES_KV_KEY, fixes);
  ANSWER_KEY_FIXES = fixes;
  ANSWER_KEY_FIXES_LOADED_AT = Date.now();

  const rescore = await rescoreAttemptsForAnswerKeyFix(env, { testId, skill, q, previous, next });

  const testNumber = answerKeyTestNumber(testId);
  const sheet = testNumber
    ? await pushAnswerKeyCellToSheet(env, testNumber, skill, q, next)
    : { ok: false, error: "No sheet column for this test." };

  try { ADMIN_RESULTS_SUMMARY_CACHE.clear(); } catch (e) {}
  try { OBJECTIVE_DETAIL_CACHE.clear(); } catch (e) {}
  return json(200, { ok: true, testId, skill, q, answer: next, previous, original, sheet, ...rescore });
}

// Moves each affected student's Listening/Reading total by one mark and saves the new band,
// the same way a manual correction on a result does.
async function rescoreAttemptsForAnswerKeyFix(env, { testId, skill, q, previous, next }) {
  const changed = [];
  let skippedManual = 0;
  let skippedNoScore = 0;
  let failedUpdates = 0;
  const candidates = new Set(answerKeyFixCandidates(testId));
  const totalCol = `${skill}_total`;
  const bandCol = `${skill}_band`;
  const res = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
    query: {
      select: `id,submitted_at,student_full_name,exam_id,reason,organization_id,active_test_id,${skill}_test_id,listening_total,reading_total,listening_band,reading_band,final_writing_band,speaking_band,${skill}_total_questions`,
      order: "submitted_at.desc",
      limit: "5000",
    },
  });
  if (!res.ok || !Array.isArray(res.data)) {
    return { changed, error: "Could not load the results to rescore." };
  }
  const matching = res.data.filter((row) => {
    const rowTestId = inferObjectiveTestId({ active_test_id: row?.[`${skill}_test_id`] || row?.active_test_id, exam_id: row?.exam_id }, null);
    return rowTestId && candidates.has(String(rowTestId).toLowerCase());
  });

  const payloadById = new Map();
  for (let i = 0; i < matching.length; i += 40) {
    const ids = matching.slice(i, i + 40).map((row) => row.id).filter((id) => id !== undefined && id !== null);
    if (!ids.length) continue;
    const payloadRes = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
      query: { select: "id,final_payload", id: `in.(${ids.join(",")})` },
    });
    (Array.isArray(payloadRes.data) ? payloadRes.data : []).forEach((row) => payloadById.set(String(row.id), parseFinalPayloadForAnalytics(row.final_payload)));
  }

  const patchGroups = new Map();
  for (const row of matching) {
    const finalPayload = payloadById.get(String(row.id)) || {};
    const answers = extractObjectiveAnswersForSection(finalPayload, skill);
    let studentAnswer = answers?.[q] ?? answers?.[String(q)];
    if (studentAnswer === undefined) {
      const reviewItem = extractObjectiveReviewForSection(finalPayload, skill).find((item) => Number(item?.q ?? item?.questionNumber) === q);
      studentAnswer = reviewItem?.student ?? reviewItem?.studentAnswer ?? "";
    }
    const wasCorrect = matchesObjectiveAnswer(studentAnswer, previous);
    const isCorrect = matchesObjectiveAnswer(studentAnswer, next);
    if (wasCorrect === isCorrect) continue;

    const organizationId = normalizeOrganizationId(row.organization_id || "");
    const lookup = {
      submittedAt: oneLine(row.submitted_at || ""),
      studentFullName: oneLine(row.student_full_name || ""),
      examId: oneLine(row.exam_id || ""),
      reason: oneLine(row.reason || ""),
    };
    const meta = await readSubmissionScoreMeta(env, { ...lookup, organizationId }).catch(() => ({}));
    const manualOverrides = await readObjectiveAnswerOverrides(env, lookup, organizationId).catch(() => null);
    if (manualOverrides?.[skill] && Object.prototype.hasOwnProperty.call(manualOverrides[skill], String(q))) {
      skippedManual += 1; // an admin already decided this student's mark by hand
      continue;
    }
    const toScore = (value) => (value === null || value === undefined || value === "" ? NaN : Number(value));
    const metaTotal = toScore(meta?.[`${skill}Total`]);
    const base = Number.isFinite(metaTotal) ? metaTotal : toScore(row?.[totalCol]);
    if (!Number.isFinite(base)) { skippedNoScore += 1; continue; }
    const totalQuestions = Number(row?.[`${skill}_total_questions`]) || 40;
    const total = Math.min(totalQuestions, Math.max(0, base + (isCorrect ? 1 : -1)));
    const band = objectiveBandFromRaw(skill, total, totalQuestions);
    const skillPatch = skill === "listening" ? { listeningTotal: total, listeningBand: band } : { readingTotal: total, readingBand: band };
    await writeObjectiveScoreMetaEverywhere(env, lookup, organizationId, skillPatch).catch(() => { failedUpdates += 1; });

    const overallBand = toRoundedOverallBand([
      toNullableBand(skill === "listening" ? band : row.listening_band),
      toNullableBand(skill === "reading" ? band : row.reading_band),
      toNullableBand(row.final_writing_band),
      toNullableBand(row.speaking_band),
    ]);
    const body = { [totalCol]: total, [bandCol]: band, ...(overallBand !== null && overallBand !== undefined ? { overall_band: overallBand } : {}) };
    const groupKey = JSON.stringify(body);
    if (!patchGroups.has(groupKey)) patchGroups.set(groupKey, { body, ids: [] });
    patchGroups.get(groupKey).ids.push(row.id);
    changed.push({ studentFullName: lookup.studentFullName, answer: oneLine(studentAnswer), from: base, to: total, band, gained: isCorrect });
  }

  for (const { body, ids } of patchGroups.values()) {
    const patchRes = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
      method: "PATCH",
      query: { id: `in.(${ids.join(",")})` },
      body,
    }).catch(() => ({ ok: false }));
    if (!patchRes?.ok) failedUpdates += ids.length;
  }

  return {
    changed,
    gained: changed.filter((item) => item.gained).length,
    lost: changed.filter((item) => !item.gained).length,
    checked: matching.length,
    skippedManual,
    skippedNoScore,
    failedUpdates,
  };
}

// ---------- Score recount ----------
// Uses the shared marking engine (src/grading.mjs), the same rules the Apps Script copy applies.
function sheetMark_isAnswerCorrect_(studentRaw, correctRaw) {
  return isAnswerCorrect(studentRaw, correctRaw);
}

// Sets every saved Listening/Reading total to the number of correct answers under the current keys:
// the built-in or imported key, Question analytics corrections, choose-TWO/THREE groups and any
// per-student manual marks. It writes absolute totals, so running it again changes nothing.
// Payload: { dryRun = true, testIds?: ["ielts23", ...] }.
async function handleAdminRecountObjectiveScores(request, env) {
  const payload = await request.json().catch(() => null);
  // Historical results: older test pages offered TRUE/FALSE/NOT GIVEN on some YES/NO questions, so a saved
  // "TRUE" there was the student's honest choice. Recounts therefore use the lenient TRUE/YES rule unless a
  // run asks for { tfPolicy: "strict" }. New submissions are marked with TFNG_POLICY (strict by default).
  // Passed explicitly (never through the shared TFNG_POLICY) so parallel requests cannot change it mid-run.
  const tfPolicy = payload?.tfPolicy === "strict" ? "strict" : "lenient";
  const dryRun = payload?.dryRun !== false;
  // Older results keep the answers only in the sheet; fetch them from there when the database has none.
  const useSheet = payload?.useSheet !== false;
  const sheetDetailById = new Map();
  let fetchedFromSheet = 0;
  const onlyTests = Array.isArray(payload?.testIds) && payload.testIds.length
    ? new Set(payload.testIds.map((id) => canonicalAnswerKeyTestId(id)))
    : null;
  await hydrateAnswerKeyFixes(env, true);

  const res = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
    query: {
      select: "id,submitted_at,student_full_name,exam_id,reason,organization_id,active_test_id,listening_test_id,reading_test_id,listening_total,reading_total,listening_band,reading_band,overall_band,final_writing_band,speaking_band,listening_total_questions,reading_total_questions",
      order: "submitted_at.desc",
      limit: "5000",
    },
  });
  if (!res.ok || !Array.isArray(res.data)) return json(500, { ok: false, error: "Could not load the results." });

  const work = [];
  res.data.forEach((row) => {
    ["listening", "reading"].forEach((skill) => {
      const rowTestId = inferObjectiveTestId({ active_test_id: row?.[`${skill}_test_id`] || row?.active_test_id, exam_id: row?.exam_id }, null);
      const testId = rowTestId ? canonicalAnswerKeyTestId(rowTestId) : "";
      if (!testId || (onlyTests && !onlyTests.has(testId))) return;
      const map = buildObjectiveAnswerMap(testId, skill, { tfPolicy, asOf: oneLine(row?.submitted_at || "") || null });
      if (Object.keys(map).length) work.push({ row, skill, testId, map });
    });
  });

  const payloadById = new Map();
  const ids = [...new Set(work.map((w) => w.row.id))];
  for (let i = 0; i < ids.length; i += 40) {
    const chunk = ids.slice(i, i + 40);
    const payloadRes = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", { query: { select: "id,final_payload", id: `in.(${chunk.join(",")})` } });
    (Array.isArray(payloadRes.data) ? payloadRes.data : []).forEach((r) => payloadById.set(String(r.id), parseFinalPayloadForAnalytics(r.final_payload)));
  }

  // Results whose answers exist only in the sheet: fetch them up front, 6 at a time (each call takes seconds).
  const hasDbAnswers = (row, skill) => {
    const fp = payloadById.get(String(row.id)) || {};
    const ans = extractObjectiveAnswersForSection(fp, skill);
    if (Object.values(ans).some((v) => String(v ?? "").trim())) return true;
    return extractObjectiveReviewForSection(fp, skill).some((item) => String(item?.student ?? item?.studentAnswer ?? "").trim());
  };
  if (useSheet) {
    const needSheet = [...new Map(work.filter(({ row, skill }) => !hasDbAnswers(row, skill)).map((w) => [String(w.row.id), w.row])).values()];
    let cursor = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (cursor < needSheet.length) {
        const row = needSheet[cursor++];
        const lookup = { submittedAt: oneLine(row.submitted_at || ""), studentFullName: oneLine(row.student_full_name || ""), examId: oneLine(row.exam_id || ""), reason: oneLine(row.reason || "") };
        sheetDetailById.set(String(row.id), await fetchRawObjectiveDetail(request, env, lookup).catch(() => null));
        fetchedFromSheet += 1;
      }
    }));
  }

  const metaCache = new Map();
  const overrideCache = new Map();
  const pending = new Map();
  const changed = [];
  let skippedNoAnswers = 0;
  let unchanged = 0;
  for (const { row, skill, testId, map } of work) {
    const finalPayload = payloadById.get(String(row.id)) || {};
    const answers = { ...extractObjectiveAnswersForSection(finalPayload, skill) };
    extractObjectiveReviewForSection(finalPayload, skill).forEach((item) => {
      const q = Number(item?.q ?? item?.questionNumber);
      if (q > 0 && answers[q] === undefined && answers[String(q)] === undefined) answers[q] = item?.student ?? item?.studentAnswer ?? "";
    });
    const organizationId = normalizeOrganizationId(row.organization_id || "");
    const lookup = {
      submittedAt: oneLine(row.submitted_at || ""),
      studentFullName: oneLine(row.student_full_name || ""),
      examId: oneLine(row.exam_id || ""),
      reason: oneLine(row.reason || ""),
    };
    if (!Object.values(answers).some((v) => String(v ?? "").trim()) && useSheet) {
      if (!sheetDetailById.has(String(row.id))) {
        sheetDetailById.set(String(row.id), await fetchRawObjectiveDetail(request, env, lookup).catch(() => null));
        fetchedFromSheet += 1;
      }
      const detail = sheetDetailById.get(String(row.id));
      (Array.isArray(detail?.[skill]) ? detail[skill] : []).forEach((item) => {
        const q = Number(item?.q);
        if (q > 0) answers[q] = item?.student ?? "";
      });
    }
    if (!Object.values(answers).some((v) => String(v ?? "").trim())) { skippedNoAnswers += 1; continue; }
    if (!metaCache.has(String(row.id))) metaCache.set(String(row.id), await readSubmissionScoreMeta(env, { ...lookup, organizationId }).catch(() => ({})));
    const meta = metaCache.get(String(row.id)) || {};
    if (!overrideCache.has(String(row.id))) overrideCache.set(String(row.id), await readObjectiveAnswerOverrides(env, lookup, organizationId).catch(() => null));
    const manual = overrideCache.get(String(row.id))?.[skill] || {};
    const aligned = alignGroupedObjectiveAnswerMap(map, answers);
    let total = 0;
    Object.keys(map).forEach((q) => {
      if (Object.prototype.hasOwnProperty.call(manual, String(q))) { if (manual[String(q)] === true) total += 1; return; }
      const student = String(answers?.[q] ?? answers?.[String(q)] ?? "");
      if (sheetMark_isAnswerCorrect_(student, aligned[q])) total += 1;
    });
    const toScore = (value) => (value === null || value === undefined || value === "" ? NaN : Number(value));
    const metaTotal = toScore(meta?.[`${skill}Total`]);
    const stored = Number.isFinite(metaTotal) ? metaTotal : toScore(row?.[`${skill}_total`]);
    const rowTotal = toScore(row?.[`${skill}_total`]);
    if (stored === total && rowTotal === total) { unchanged += 1; continue; }
    const totalQuestions = Number(row?.[`${skill}_total_questions`]) || 40;
    const band = objectiveBandFromRaw(skill, total, totalQuestions);
    // explain: answers counted correct that are not a letter-for-letter copy of a key alternative.
    const tfRejected = payload?.explain ? Object.keys(map).flatMap((q) => {
      const student = String(answers?.[q] ?? answers?.[String(q)] ?? "");
      if (!student.trim() || sheetMark_isAnswerCorrect_(student, aligned[q])) return [];
      const lenient = resolveKeyForQuestion(aligned[q], { questionType: "", tfPolicy: "lenient" });
      return lenient !== aligned[q] && sheetMark_isAnswerCorrect_(student, lenient) ? [`${q}:${JSON.stringify(student)}≠${JSON.stringify(aligned[q])}`] : [];
    }) : undefined;
    const forgiven = payload?.explain ? Object.keys(map).flatMap((q) => {
      const student = String(answers?.[q] ?? answers?.[String(q)] ?? "");
      if (Object.prototype.hasOwnProperty.call(manual, String(q)) || !sheetMark_isAnswerCorrect_(student, aligned[q])) return [];
      const literal = String(aligned[q] || "").split("/").map((x) => x.trim());
      return literal.includes(student.trim()) ? [] : [`${q}:${JSON.stringify(student)}=${JSON.stringify(aligned[q])}`];
    }) : undefined;
    const entry = pending.get(String(row.id)) || { row, lookup, organizationId, patch: {} };
    entry.patch[skill] = { total, band };
    pending.set(String(row.id), entry);
    changed.push({ student: lookup.studentFullName, test: testId, skill, from: Number.isFinite(stored) ? stored : null, to: total, band, submittedAt: lookup.submittedAt, examId: lookup.examId, reason: lookup.reason, organizationId, forgiven, tfRejected });
  }

  let failedUpdates = 0;
  let backupKey = "";
  if (!dryRun && pending.size) {
    // Backup first: every value this run overwrites, so undoObjectiveRecount can put it back.
    backupKey = `recount_backup:${new Date().toISOString()}`;
    const backup = [];
    for (const [id, { row, lookup, organizationId, patch }] of pending.entries()) {
      const meta = metaCache.get(id) || {};
      backup.push({
        id,
        lookup,
        organizationId,
        skills: Object.keys(patch),
        row: { listening_total: row.listening_total, listening_band: row.listening_band, reading_total: row.reading_total, reading_band: row.reading_band, overall_band: row.overall_band },
        meta: { listeningTotal: meta.listeningTotal ?? null, listeningBand: meta.listeningBand ?? null, readingTotal: meta.readingTotal ?? null, readingBand: meta.readingBand ?? null },
      });
    }
    await env.STUDENT_REGISTRY.put(backupKey, JSON.stringify({ createdAt: new Date().toISOString(), testIds: onlyTests ? [...onlyTests] : "all", changes: changed, backup }));
    const log = (await readJsonKv(env.STUDENT_REGISTRY, "recount_log").catch(() => null)) || [];
    log.unshift({ backupKey, at: new Date().toISOString(), changed: changed.length, testIds: onlyTests ? [...onlyTests] : "all" });
    await env.STUDENT_REGISTRY.put("recount_log", JSON.stringify(log.slice(0, 50)));
  }
  if (!dryRun) {
    for (const { row, lookup, organizationId, patch } of pending.values()) {
      const metaPatch = {};
      const body = {};
      if (patch.listening) { metaPatch.listeningTotal = patch.listening.total; metaPatch.listeningBand = patch.listening.band; body.listening_total = patch.listening.total; body.listening_band = patch.listening.band; }
      if (patch.reading) { metaPatch.readingTotal = patch.reading.total; metaPatch.readingBand = patch.reading.band; body.reading_total = patch.reading.total; body.reading_band = patch.reading.band; }
      await writeObjectiveScoreMetaEverywhere(env, lookup, organizationId, metaPatch).catch(() => { failedUpdates += 1; });
      const overall = toRoundedOverallBand([
        toNullableBand(patch.listening ? patch.listening.band : row.listening_band),
        toNullableBand(patch.reading ? patch.reading.band : row.reading_band),
        toNullableBand(row.final_writing_band),
        toNullableBand(row.speaking_band),
      ]);
      if (overall !== null && overall !== undefined) body.overall_band = overall;
      const patchRes = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", { method: "PATCH", query: { id: `eq.${row.id}` }, body }).catch(() => ({ ok: false }));
      if (!patchRes?.ok) failedUpdates += 1;
    }
    ADMIN_RESULTS_SUMMARY_CACHE.clear();
    OBJECTIVE_DETAIL_CACHE.clear();
  }

  const byTest = {};
  changed.forEach((c) => {
    const k = `${c.test} ${c.skill}`;
    byTest[k] = byTest[k] || { up: 0, down: 0 };
    byTest[k][c.to > (c.from ?? -1) ? "up" : "down"] += 1;
  });
  return json(200, { ok: true, dryRun, backupKey, checked: work.length, unchanged, skippedNoAnswers, fetchedFromSheet, changedCount: changed.length, byTest, failedUpdates, changed: changed.slice(0, 600) });
}

// Practice sessions store their own per-question marks and total. Re-marks every saved practice review with
// the current key and engine. Payload: { dryRun = true, testIds?: ["ielts12"], undoBackupKey? }.
// Reports false negatives (saved wrong, correct now) and false positives (saved correct, wrong now).
async function handleAdminRecountPracticeScores(request, env, auth) {
  const payload = await request.json().catch(() => null);
  const table = getSubmissionRecoveryTableName();
  if (payload?.undoBackupKey) {
    const saved = await readJsonKv(env.STUDENT_REGISTRY, String(payload.undoBackupKey)).catch(() => null);
    if (!saved || !Array.isArray(saved.backup)) return json(404, { ok: false, error: "Backup not found." });
    let restored = 0; let failed = 0;
    for (const item of saved.backup) {
      const res = await supabaseServiceRequest(env, `/rest/v1/${table}`, { method: "PATCH", query: { submission_key: `eq.${item.submissionKey}` }, body: { summary: item.summary, final_payload: item.finalPayload }, headers: { Prefer: "return=minimal" } }).catch(() => ({ ok: false }));
      if (res?.ok) restored += 1; else failed += 1;
    }
    return json(200, { ok: true, restored, failed });
  }
  const dryRun = payload?.dryRun !== false;
  // Same historical TRUE/YES rule as the full-mock recount, passed explicitly.
  const tfPolicy = payload?.tfPolicy === "strict" ? "strict" : "lenient";
  // Questions whose key is disputed keep their saved marks until an admin decides the key.
  const skipDisputed = payload?.skipDisputed !== false;
  let skippedDisputed = 0;
  const onlyTests = Array.isArray(payload?.testIds) && payload.testIds.length ? new Set(payload.testIds.map((t) => normalizeCoverageTestId(t))) : null;
  await hydrateAnswerKeyFixes(env, true).catch(() => null);
  const res = await supabaseServiceRequest(env, `/rest/v1/${table}`, {
    query: { select: "submission_key,submitted_at,student_full_name,exam_id,active_test_id,practice_section,summary,final_payload", attempt_kind: "eq.practice", order: "submitted_at.desc", limit: "5000" },
  });
  if (!res.ok || !Array.isArray(res.data)) return json(500, { ok: false, error: "Could not load practice results." });
  const changed = [];
  const backup = [];
  const perQuestion = {};
  let checked = 0; let falseNegatives = 0; let falsePositives = 0;
  for (const row of res.data) {
    const section = String(row?.practice_section || "").toLowerCase();
    if (!["listening", "reading"].includes(section)) continue;
    const testId = normalizeCoverageTestId(oneLine(row?.active_test_id || row?.exam_id || ""));
    if (!testId || (onlyTests && !onlyTests.has(testId))) continue;
    const review = Array.isArray(row?.summary?.review) ? row.summary.review : [];
    if (!review.length) continue;
    const map = buildObjectiveAnswerMap(testId, section, { tfPolicy, asOf: oneLine(row?.submitted_at || "") || null });
    if (!Object.keys(map).length) continue;
    checked += 1;
    const answers = {};
    review.forEach((item) => { const q = Number(item?.q); if (q > 0) answers[q] = String(item?.student ?? ""); });
    const aligned = alignGroupedObjectiveAnswerMap(map, answers);
    let diff = 0;
    const nextReview = review.map((item) => {
      const q = Number(item?.q);
      if (!(q > 0) || aligned[q] === undefined) return item;
      if (skipDisputed && getKeyVerification(testId, section, q)?.status === "disputed") {
        if (isObjectiveReviewItemCorrect(item) !== matchesObjectiveAnswer(item?.student ?? "", aligned[q])) skippedDisputed += 1;
        return item;
      }
      const was = isObjectiveReviewItemCorrect(item);
      const now = matchesObjectiveAnswer(item?.student ?? "", aligned[q]);
      const key = String(aligned[q] || "").trim() || "—";
      if (was !== now) {
        diff += 1;
        if (now) falseNegatives += 1; else falsePositives += 1;
        const pq = `${testId} ${section} ${q}`;
        perQuestion[pq] = perQuestion[pq] || { falseNegatives: 0, falsePositives: 0, oldKeys: {}, key };
        perQuestion[pq][now ? "falseNegatives" : "falsePositives"] += 1;
        perQuestion[pq].oldKeys[String(item?.correct ?? "")] = (perQuestion[pq].oldKeys[String(item?.correct ?? "")] || 0) + 1;
      }
      return { ...item, correct: key, mark: now };
    });
    if (!diff) continue;
    const before = Number(row?.summary?.totalCorrect || 0);
    const after = nextReview.filter((item) => item.mark === true).length;
    changed.push({ student: oneLine(row.student_full_name || ""), test: testId, section, submittedAt: oneLine(row.submitted_at || ""), from: before, to: after, outOf: nextReview.length, questionsChanged: diff });
    backup.push({ submissionKey: row.submission_key, summary: row.summary, finalPayload: row.final_payload });
    if (!dryRun) {
      const summary = { ...(row.summary || {}), review: nextReview, totalCorrect: after, totalQuestions: nextReview.length };
      const finalPayload = row.final_payload && typeof row.final_payload === "object" ? { ...row.final_payload, review: nextReview, totalCorrect: after, totalQuestions: nextReview.length } : row.final_payload;
      row._patch = { summary, final_payload: finalPayload };
    }
  }
  let backupKey = "";
  let failedUpdates = 0;
  if (!dryRun && backup.length) {
    backupKey = `practice_recount_backup:${new Date().toISOString()}`;
    await env.STUDENT_REGISTRY.put(backupKey, JSON.stringify({ createdAt: new Date().toISOString(), changes: changed, backup }));
    const log = (await readJsonKv(env.STUDENT_REGISTRY, "recount_log").catch(() => null)) || [];
    log.unshift({ backupKey, at: new Date().toISOString(), practiceChanged: changed.length });
    await env.STUDENT_REGISTRY.put("recount_log", JSON.stringify(log.slice(0, 50)));
    for (const row of res.data) {
      if (!row._patch) continue;
      const r = await supabaseServiceRequest(env, `/rest/v1/${table}`, { method: "PATCH", query: { submission_key: `eq.${row.submission_key}` }, body: row._patch, headers: { Prefer: "return=minimal" } }).catch(() => ({ ok: false }));
      if (!r?.ok) failedUpdates += 1;
    }
    ADMIN_RESULTS_SUMMARY_CACHE.clear();
  }
  return json(200, { ok: true, dryRun, backupKey, checked, changedCount: changed.length, falseNegatives, falsePositives, skippedDisputed, failedUpdates, perQuestion, changed: changed.slice(0, 600) });
}

// Puts back every total a recount run changed, from the backup that run saved. Payload: { backupKey }.
async function handleAdminUndoObjectiveRecount(request, env) {
  const payload = await request.json().catch(() => null);
  const backupKey = String(payload?.backupKey || "");
  if (!backupKey.startsWith("recount_backup:")) return json(400, { ok: false, error: "backupKey is required." });
  const saved = await readJsonKv(env.STUDENT_REGISTRY, backupKey).catch(() => null);
  if (!saved || !Array.isArray(saved.backup)) return json(404, { ok: false, error: "Backup not found." });
  let restored = 0;
  let failed = 0;
  for (const item of saved.backup) {
    const metaPatch = {};
    if (item.skills.includes("listening")) { metaPatch.listeningTotal = item.meta.listeningTotal ?? item.row.listening_total; metaPatch.listeningBand = item.meta.listeningBand ?? item.row.listening_band; }
    if (item.skills.includes("reading")) { metaPatch.readingTotal = item.meta.readingTotal ?? item.row.reading_total; metaPatch.readingBand = item.meta.readingBand ?? item.row.reading_band; }
    await writeObjectiveScoreMetaEverywhere(env, item.lookup, item.organizationId, metaPatch).catch(() => { failed += 1; });
    const body = { overall_band: item.row.overall_band };
    if (item.skills.includes("listening")) { body.listening_total = item.row.listening_total; body.listening_band = item.row.listening_band; }
    if (item.skills.includes("reading")) { body.reading_total = item.row.reading_total; body.reading_band = item.row.reading_band; }
    const res = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", { method: "PATCH", query: { id: `eq.${item.id}` }, body }).catch(() => ({ ok: false }));
    if (res?.ok) restored += 1; else failed += 1;
  }
  ADMIN_RESULTS_SUMMARY_CACHE.clear();
  OBJECTIVE_DETAIL_CACHE.clear();
  const log = (await readJsonKv(env.STUDENT_REGISTRY, "recount_log").catch(() => null)) || [];
  log.unshift({ undoOf: backupKey, at: new Date().toISOString(), restored, failed });
  await env.STUDENT_REGISTRY.put("recount_log", JSON.stringify(log.slice(0, 50)));
  return json(200, { ok: true, restored, failed });
}

// Writes the website's current answer key into the AnswerKey sheet cells, so the Apps Script marks new
// submissions with the same key. Payload: { cells: [{ testId: "ielts21", skill: "reading", q: 10 }, ...] }.
async function handleAdminPushAnswerKeysToSheet(request, env) {
  const payload = await request.json().catch(() => null);
  const cells = Array.isArray(payload?.cells) ? payload.cells.slice(0, 80) : [];
  await hydrateAnswerKeyFixes(env, true).catch(() => null);
  const results = [];
  for (const cell of cells) {
    const testId = canonicalAnswerKeyTestId(cell?.testId || "");
    const skill = String(cell?.skill || "").toLowerCase();
    const q = Number(cell?.q);
    const value = buildObjectiveAnswerMap(testId, skill)[q];
    const testNumber = answerKeyTestNumber(testId);
    if (!value || !testNumber) { results.push({ testId, skill, q, ok: false, error: "No key for this question." }); continue; }
    const res = await pushAnswerKeyCellToSheet(env, testNumber, skill, q, value);
    results.push({ testId, skill, q, value, ...res });
  }
  return json(200, { ok: results.every((r) => r.ok), results });
}

function isPracticeExamId(examId) {
  return /^ielts-practice-/i.test(String(examId || "").trim());
}

function inferPracticeSection(examId) {
  const value = String(examId || "").trim().toLowerCase();
  if (value.includes("-listening-")) return "listening";
  if (value.includes("-reading-")) return "reading";
  if (value.includes("-writing-")) return "writing";
  return "";
}

// Display numbers for built-in tests (ielts9 is shown as "IELTS Test 183"). Names only; ids stay.
// Keep in sync with TEST_DISPLAY_NUMBERS in assets/js/tests/registry.js.
const BUILTIN_TEST_DISPLAY_NUMBERS = { 9: 183, 15: 184, 20: 161, 21: 162, 22: 214, 23: 213 };

function inferPracticeLabel(examId) {
  const value = String(examId || "").trim().toLowerCase();
  if (!isPracticeExamId(value)) return String(examId || "").trim();
  const match = value.match(/ielts-practice-(listening|reading|writing)-(\d+)(?:-(section|part|task)-(\d+))?/i);
  if (!match) return String(examId || "").trim();
  const [, section, number, scopeKind, scopeValue] = match;
  const testLabel = `IELTS Test ${BUILTIN_TEST_DISPLAY_NUMBERS[Number(number)] || Number(number)}`;
  const sectionLabel = section.charAt(0).toUpperCase() + section.slice(1);
  if (!scopeKind || !scopeValue) return `${testLabel} · ${sectionLabel} practice`;
  const scopeMap = { section: "Section", part: "Section", task: "Task" };
  return `${testLabel} · ${sectionLabel} ${scopeMap[scopeKind] || scopeKind} ${Number(scopeValue)} practice`;
}

function objectiveBandFromRaw(skill, rawScore, totalQuestions) {
  const raw = Number(rawScore);
  if (!Number.isFinite(raw) || raw < 0 || Number(totalQuestions) !== 40) return null;
  const bands = skill === "reading"
    ? [
        [39, 9], [37, 8.5], [35, 8], [33, 7.5], [30, 7], [27, 6.5], [23, 6],
        [19, 5.5], [15, 5], [13, 4.5], [10, 4], [8, 3.5], [6, 3], [4, 2.5], [2, 2], [1, 1], [0, 0],
      ]
    : [
        [39, 9], [37, 8.5], [35, 8], [32, 7.5], [30, 7], [26, 6.5], [23, 6],
        [18, 5.5], [16, 5], [13, 4.5], [11, 4], [8, 3.5], [6, 3], [4, 2.5], [2, 2], [1, 1], [0, 0],
      ];
  const found = bands.find(([min]) => raw >= min);
  return found ? found[1] : null;
}

// "Choose TWO/THREE" questions share one key on every question of the group, e.g. "C/E" on Q21 and Q22.
// Each correct letter scores once, in any order, and the same letter never scores twice. Returns a copy of
// the answer map where each grouped question holds the single letter it is marked with for this student.
function alignGroupedObjectiveAnswerMap(answerMap, answers) {
  return alignGroupedAnswerMap(answerMap, answers);
}

function matchesObjectiveAnswer(studentValue, correctValue) {
  return isAnswerCorrect(studentValue, correctValue);
}

function sanitizeObjectiveOverrideMap(value) {
  const out = {};
  if (!value || typeof value !== "object") return out;
  Object.entries(value).forEach(([key, raw]) => {
    const q = Number(key);
    if (!Number.isFinite(q) || q <= 0) return;
    const next = String(raw || "").trim();
    if (!next) return;
    out[q] = next;
  });
  return out;
}

function buildPracticeFinalPayload(record) {
  const section = String(record?.practiceSection || "");
  return {
    attemptKind: "practice",
    practiceId: record?.id || "",
    practiceSection: section,
    practiceLabel: record?.practiceLabel || inferPracticeLabel(record?.examId || ""),
    examId: record?.examId || "",
    submittedAt: record?.submittedAt || "",
    studentFullName: record?.studentFullName || "",
    reason: record?.reason || "",
    studentProfileId: record?.studentProfileId || "",
    studentIdCode: record?.studentIdCode || "",
    classroomId: record?.classroomId || "",
    classroomName: record?.classroomName || "",
    officialEmail: record?.officialEmail || "",
    listening: section === "listening"
      ? {
          saved: true,
          testId: record?.activeTestId || "",
          answerCount: Number(record?.totalQuestions || 0),
        }
      : null,
    reading: section === "reading"
      ? {
          saved: true,
          testId: record?.activeTestId || "",
          answerCount: Number(record?.totalQuestions || 0),
        }
      : null,
    writing: section === "writing"
      ? {
          saved: true,
          testId: record?.activeTestId || "",
          task1Words: Number(record?.task1Words || 0),
          task2Words: Number(record?.task2Words || 0),
        }
      : null,
  };
}

function summarizePracticeResultRecord(record) {
  const section = String(record?.practiceSection || inferPracticeSection(record?.examId || "") || "");
  const totalQuestions = Number(record?.totalQuestions || 0);
  const scoreValue = totalQuestions > 0 ? Number(record?.totalCorrect || 0) : null;
  const bandValue = objectiveBandFromRaw(section, scoreValue, totalQuestions);
  return {
    id: record?.id || "",
    source: record?.source || "practice-objective",
    practiceSection: section,
    practiceLabel: record?.practiceLabel || inferPracticeLabel(record?.examId || ""),
    studentEmail: normalizeEmail(record?.email || ""),
    loginEmail: normalizeEmail(record?.loginEmail || record?.email || ""),
    organizationId: normalizeOrganizationId(record?.organizationId || ""),
    studentProfileId: oneLine(record?.studentProfileId || ""),
    studentIdCode: oneLine(record?.studentIdCode || ""),
    classroomId: oneLine(record?.classroomId || ""),
    classroomName: oneLine(record?.classroomName || ""),
    officialEmail: normalizeEmail(record?.officialEmail || ""),
    signInMethod: oneLine(record?.signInMethod || "email") || "email",
    submittedAt: record?.submittedAt || "",
    studentFullName: record?.studentFullName || "",
    examId: record?.examId || "",
    reason: record?.reason || "",
    listeningTotal: section === "listening" ? scoreValue : null,
    listeningBand: section === "listening" ? bandValue : null,
    listeningTotalQuestions: section === "listening" ? totalQuestions : null,
    readingTotal: section === "reading" ? scoreValue : null,
    readingBand: section === "reading" ? bandValue : null,
    readingTotalQuestions: section === "reading" ? totalQuestions : null,
    finalWritingBand: null,
    speakingBand: null,
    overallBand: toRoundedOverallBand([
      section === "listening" ? bandValue : null,
      section === "reading" ? bandValue : null,
    ]),
    task1Words: null,
    task2Words: null,
    task1Band: null,
    task2Band: null,
    finalPayload: buildPracticeFinalPayload(record),
  };
}

function buildPracticeObjectiveDetail(record) {
  const section = String(record?.practiceSection || "");
  return {
    listening: section === "listening" ? (Array.isArray(record?.review) ? record.review : []) : [],
    reading: section === "reading" ? (Array.isArray(record?.review) ? record.review : []) : [],
  };
}

function buildPracticeHistoryRow(record) {
  const summary = summarizePracticeResultRecord(record);
  return {
    id: summary.id,
    practice_id: summary.id,
    user_id: "",
    user_email: normalizeEmail(record?.email || ""),
    organization_id: summary.organizationId || null,
    student_full_name: summary.studentFullName || "",
    student_profile_id: summary.studentProfileId || null,
    student_id_code: summary.studentIdCode || null,
    classroom_id: summary.classroomId || null,
    official_email: summary.officialEmail || null,
    exam_id: summary.examId || "",
    active_test_id: record?.activeTestId || summary.examId || "",
    submitted_at: summary.submittedAt || "",
    reason: summary.reason || "",
    writing_task1: "",
    writing_task2: "",
    task1_words: 0,
    task2_words: 0,
    final_payload: summary.finalPayload,
    listening_total: summary.listeningTotal,
    listening_band: summary.listeningBand,
    reading_total: summary.readingTotal,
    reading_band: summary.readingBand,
    final_writing_band: null,
    speaking_band: summary.speakingBand,
    overall_band: summary.overallBand,
    task1_band: null,
    task2_band: null,
    task1_breakdown: null,
    task2_breakdown: null,
    task1_feedback: null,
    task2_feedback: null,
    overall_feedback: null,
    listening_total_questions: summary.listeningTotalQuestions,
    reading_total_questions: summary.readingTotalQuestions,
  };
}

async function savePracticeObjectiveResult(payload, auth, request, env) {
  const section = oneLine(payload?.section || payload?.skill || "").toLowerCase();
  const activeTestId = oneLine(payload?.activeTestId || payload?.testId || "").toLowerCase();
  const examId = oneLine(payload?.examId || "");
  const reason = oneLine(payload?.reason || `${section} section finished.`);
  const submittedAt = oneLine(payload?.submittedAt || new Date().toISOString());
  const studentFullName = oneLine(
    payload?.studentFullName ||
    auth?.user?.user_metadata?.name ||
    auth?.user?.user_metadata?.preferred_name ||
    deriveNameFromEmail(auth?.user?.email || "")
  );
  const email = normalizeEmail(auth?.user?.email || payload?.email || "");
  const signInMethod = oneLine(
    payload?.signInMethod ||
    auth?.user?.app_metadata?.provider ||
    auth?.user?.provider ||
    "email"
  ) || "email";
  const answers = payload?.answers && typeof payload.answers === "object" ? payload.answers : {};
  const tenant = resolveTenantContext(request, env);
  const organizationId = tenant.organizationId;
  const profile = await getLinkedPublicProfileForAuth(env, auth, organizationId).catch(() => null);
  const academicName = profile?.fullName || studentFullName;
  const officialEmail = profile?.officialEmail || "";

  if (!email || !["listening", "reading"].includes(section) || !activeTestId || !examId || !studentFullName) {
    return { ok: false, status: 400, error: "Missing practice submission inputs." };
  }

  const answerMap = alignGroupedObjectiveAnswerMap(buildObjectiveAnswerMap(activeTestId, section), answers);
  const questionNumbers = Object.keys(answers)
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  const review = questionNumbers.map((q) => {
    const correctRaw = String(answerMap[q] || "").trim();
    const studentRaw = String(answers?.[q] ?? answers?.[String(q)] ?? "").trim();
    const isCorrect = matchesObjectiveAnswer(studentRaw, correctRaw);
    return {
      q,
      student: studentRaw,
      correct: correctRaw || "—",
      mark: isCorrect,
    };
  });

  const totalQuestions = review.length;
  const totalCorrect = review.filter((item) => item.mark).length;
  const answerHash = await sha256Base64Url(
    stableStringify({
      examId,
      activeTestId,
      section,
      submittedAt,
      email,
      answers,
    })
  );
  const id = `practice_${answerHash.slice(0, 24)}`;

  const record = {
    id,
    source: "practice-objective",
    practiceSection: section,
    practiceLabel: oneLine(payload?.practiceLabel || inferPracticeLabel(examId)),
    submittedAt,
    studentFullName: academicName,
    email,
    loginEmail: email,
    studentProfileId: profile?.id || oneLine(payload?.studentProfileId || ""),
    studentIdCode: profile?.studentIdCode || oneLine(payload?.studentIdCode || ""),
    classroomId: profile?.classroomId || oneLine(payload?.classroomId || ""),
    classroomName: profile?.classroomName || oneLine(payload?.classroomName || ""),
    officialEmail,
    organizationId,
    signInMethod,
    examId,
    activeTestId,
    reason,
    totalQuestions,
    totalCorrect,
    review,
    updatedAt: new Date().toISOString(),
  };
  const recovery = buildSubmissionRecoveryRow({
    submittedAt,
    studentFullName: academicName,
    examId,
    reason,
    email,
    loginEmail: email,
    provider: signInMethod,
    organizationId,
    studentProfileId: profile?.id || oneLine(payload?.studentProfileId || ""),
    studentIdCode: profile?.studentIdCode || oneLine(payload?.studentIdCode || ""),
    classroomId: profile?.classroomId || oneLine(payload?.classroomId || ""),
    classroomName: profile?.classroomName || oneLine(payload?.classroomName || ""),
    officialEmail,
  }, record, {
    source: "practice-objective",
    attemptKind: "practice",
    practiceSection: section,
    practiceLabel: oneLine(payload?.practiceLabel || inferPracticeLabel(examId)),
    sheetSyncStatus: "synced",
    sheetSyncedAt: new Date().toISOString(),
    summary: {
      totalQuestions,
      totalCorrect,
      review,
    },
  });
  if (!recovery.ok) return recovery;
  const savedRecovery = await upsertSubmissionRecoveryRow(env, recovery.row);
  if (!savedRecovery.ok) {
    if (!env?.STUDENT_REGISTRY) {
      return { ok: false, status: savedRecovery.status || 503, error: savedRecovery.error || "Could not save practice recovery row." };
    }
    const savedByUser = await bestEffortKvWrite(env.STUDENT_REGISTRY, `practice-user:${email}:${id}`, record, "practice-user");
    const savedByResult = await bestEffortKvWrite(env.STUDENT_REGISTRY, `practice-result:${id}`, record, "practice-result");
    if (!savedByUser && !savedByResult) {
      return { ok: false, status: savedRecovery.status || 503, error: savedRecovery.error || "Could not save practice recovery row." };
    }
  }

  return {
    ok: true,
    row: summarizePracticeResultRecord(record),
    result: buildPracticeObjectiveDetail(record),
  };
}

async function listJsonByPrefix(namespace, prefix, limit = 1000) {
  if (!namespace) return [];
  const listed = await namespace.list({ prefix, limit });
  const rows = [];
  for (const key of listed.keys || []) {
    const value = await readJsonKv(namespace, key.name);
    if (value) rows.push(value);
  }
  return rows;
}

async function loadPracticeRecordFromSupabase(env, id) {
  if (!id) return null;
  const res = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, {
    query: {
      select: "*",
      attempt_kind: "eq.practice",
      submission_key: `eq.${id}`,
      limit: "1",
    },
  });
  if (!res.ok || !Array.isArray(res.data) || !res.data.length) return null;
  const row = res.data[0];
  const summary = row?.summary && typeof row.summary === "object" ? row.summary : {};
  return {
    id: row.submission_key || row.id,
    source: row.source || "practice-objective",
    practiceSection: row.practice_section || "",
    practiceLabel: row.practice_label || "",
    submittedAt: row.submitted_at || "",
    studentFullName: row.student_full_name || "",
    email: row.user_email || row.login_email || "",
    loginEmail: row.login_email || row.user_email || "",
    studentProfileId: row.student_profile_id || "",
    studentIdCode: row.student_id_code || "",
    classroomId: row.classroom_id || "",
    classroomName: row.classroom_name || "",
    officialEmail: row.official_email || "",
    organizationId: row.organization_id || "",
    signInMethod: row.sign_in_method || "email",
    examId: row.exam_id || "",
    activeTestId: row.active_test_id || "",
    reason: row.reason || "",
    totalQuestions: Number(summary.totalQuestions || 0),
    totalCorrect: Number(summary.totalCorrect || 0),
    review: Array.isArray(summary.review) ? summary.review : [],
  };
}

async function getStudentPracticeRows(env, email, organizationId = "") {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) return [];

  const res = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, {
    query: {
      select: "*",
      attempt_kind: "eq.practice",
      login_email: `eq.${normalizedEmail}`,
      order: "submitted_at.desc",
      limit: "500",
      ...(organizationId ? { organization_id: `eq.${normalizeOrganizationId(organizationId)}` } : {}),
    },
  });
  const records = res.ok && Array.isArray(res.data)
    ? res.data.map((row) => ({
        id: row.submission_key || row.id,
        source: row.source || "practice-objective",
        practiceSection: row.practice_section || "",
        practiceLabel: row.practice_label || "",
        submittedAt: row.submitted_at || "",
        studentFullName: row.student_full_name || "",
        email: row.user_email || row.login_email || "",
        loginEmail: row.login_email || row.user_email || "",
        studentProfileId: row.student_profile_id || "",
        studentIdCode: row.student_id_code || "",
        classroomId: row.classroom_id || "",
        classroomName: row.classroom_name || "",
        officialEmail: row.official_email || "",
        organizationId: row.organization_id || "",
        signInMethod: row.sign_in_method || "email",
        examId: row.exam_id || "",
        activeTestId: row.active_test_id || "",
        reason: row.reason || "",
        totalQuestions: Number(row.summary?.totalQuestions || 0),
        totalCorrect: Number(row.summary?.totalCorrect || 0),
        review: Array.isArray(row.summary?.review) ? row.summary.review : [],
      }))
    : (env?.STUDENT_REGISTRY ? await listJsonByPrefix(env.STUDENT_REGISTRY, `practice-user:${normalizedEmail}:`, 500) : []);

  const rows = await Promise.all(records.map(async (record) => {
    const recordOrganizationId = normalizeOrganizationId(record?.organizationId || "");
    if (organizationId && recordOrganizationId !== normalizeOrganizationId(organizationId)) {
      return null;
    }
    const scoreMeta = await readSubmissionScoreMeta(env, record);
    const row = buildPracticeHistoryRow(record);
    row.speaking_band = toNullableBand(scoreMeta?.speakingBand);
    row.overall_band = toRoundedOverallBand([
      row.listening_band,
      row.reading_band,
      row.final_writing_band,
      row.speaking_band,
    ]);
    return row;
  }));
  return rows
    .filter(Boolean)
    .sort((a, b) => Date.parse(String(b?.submitted_at || "")) - Date.parse(String(a?.submitted_at || "")));
}

async function getPracticeResultsSummary(env, options = {}) {
  const actor = options?.actor || null;
  const recoveryRes = await supabaseServiceRequest(env, `/rest/v1/${getSubmissionRecoveryTableName()}`, {
    query: {
      select: "*",
      attempt_kind: "eq.practice",
      order: "submitted_at.desc",
      limit: "1000",
    },
  });
  const objectiveRows = (recoveryRes.ok && Array.isArray(recoveryRes.data)
    ? recoveryRes.data.map((row) => summarizePracticeResultRecord({
        id: row.submission_key || row.id,
        source: row.source || "practice-objective",
        practiceSection: row.practice_section || "",
        practiceLabel: row.practice_label || "",
        submittedAt: row.submitted_at || "",
        studentFullName: row.student_full_name || "",
        email: row.user_email || row.login_email || "",
        loginEmail: row.login_email || row.user_email || "",
        studentProfileId: row.student_profile_id || "",
        studentIdCode: row.student_id_code || "",
        classroomId: row.classroom_id || "",
        classroomName: row.classroom_name || "",
        officialEmail: row.official_email || "",
        organizationId: row.organization_id || "",
        signInMethod: row.sign_in_method || "email",
        examId: row.exam_id || "",
        activeTestId: row.active_test_id || "",
        reason: row.reason || "",
        totalQuestions: Number(row.summary?.totalQuestions || 0),
        totalCorrect: Number(row.summary?.totalCorrect || 0),
        review: Array.isArray(row.summary?.review) ? row.summary.review : [],
      }))
    : (await listJsonByPrefix(env?.STUDENT_REGISTRY, "practice-result:", 1000)).map(summarizePracticeResultRecord));

  let backendRows = [];
  try {
    const summaries = await getAdminResultsSummary(env, options);
    backendRows = summaries
      .filter((row) => isPracticeExamId(row?.examId))
      .map((row) => ({
        ...row,
        source: "backend-practice",
        practiceSection: inferPracticeSection(row?.examId || ""),
        practiceLabel: inferPracticeLabel(row?.examId || ""),
        listeningTotalQuestions: row?.listeningTotal !== null && row?.listeningTotal !== undefined ? 40 : null,
        readingTotalQuestions: row?.readingTotal !== null && row?.readingTotal !== undefined ? 40 : null,
        finalPayload: {
          attemptKind: "practice",
          practiceSection: inferPracticeSection(row?.examId || ""),
          practiceLabel: inferPracticeLabel(row?.examId || ""),
          examId: row?.examId || "",
          submittedAt: row?.submittedAt || "",
          studentFullName: row?.studentFullName || "",
          reason: row?.reason || "",
        },
      }));
  } catch (err) {
    backendRows = [];
  }

  // A submission can exist both as a sheet row (backend-practice) and as a Worker backup copy in the
  // recovery table (e.g. source "durable-finalize-fallback" when the inbox was unavailable). Same
  // submitted-at instant + exam + student = same attempt: keep the sheet row, which carries the scores.
  const practiceRowKey = (row) => {
    const ms = Date.parse(String(row?.submittedAt || ""));
    if (!Number.isFinite(ms)) return "";
    return [ms, String(row?.examId || "").trim().toLowerCase(), oneLine(row?.studentFullName || "").toLowerCase()].join("::");
  };
  const seenPracticeKeys = new Set();
  const dedupedRows = [];
  for (const row of [...backendRows, ...objectiveRows]) {
    const key = practiceRowKey(row);
    if (key && seenPracticeKeys.has(key)) continue;
    if (key) seenPracticeKeys.add(key);
    dedupedRows.push(row);
  }

  const scopedRows = actor
    ? await filterRowsForAdminActor(dedupedRows, actor, env)
    : dedupedRows;
  const merged = await Promise.all(scopedRows.map(async (row) => {
    const scoreMeta = await readSubmissionScoreMeta(env, row);
    return mergeSummaryWithScoreMeta(row, scoreMeta);
  }));
  return merged.sort((a, b) => Date.parse(String(b?.submittedAt || "")) - Date.parse(String(a?.submittedAt || "")));
}

function buildObjectiveDetailCacheKey(searchParams) {
  return [
    String(searchParams.get("submittedAt") || "").trim(),
    String(searchParams.get("studentFullName") || "").trim().toLowerCase(),
    String(searchParams.get("examId") || "").trim().toLowerCase(),
    String(searchParams.get("reason") || "").trim().toLowerCase(),
  ].join("::");
}

function getCachedObjectiveDetail(key) {
  if (!key) return null;
  const entry = OBJECTIVE_DETAIL_CACHE.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    OBJECTIVE_DETAIL_CACHE.delete(key);
    return null;
  }
  return entry.value || null;
}

function setCachedObjectiveDetail(key, value) {
  if (!key || !value) return;
  OBJECTIVE_DETAIL_CACHE.set(key, {
    value,
    expiresAt: Date.now() + OBJECTIVE_DETAIL_TTL_MS,
  });
}

function getCachedAdminResultsSummary(key) {
  if (!key) return null;
  const entry = ADMIN_RESULTS_SUMMARY_CACHE.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    ADMIN_RESULTS_SUMMARY_CACHE.delete(key);
    return null;
  }
  return Array.isArray(entry.value) ? entry.value : null;
}

function buildAdminResultsSummaryCacheUrl(url, actor = null) {
  const cacheUrl = new URL(url.toString());
  cacheUrl.searchParams.delete("t");
  const scope = actor?.isSuperAdmin ? "super" : getActorOrganizationId(actor) || "public";
  cacheUrl.searchParams.set("_tenantScope", scope);
  return cacheUrl;
}

function setCachedAdminResultsSummary(key, value) {
  if (!key || !Array.isArray(value)) return;
  ADMIN_RESULTS_SUMMARY_CACHE.set(key, {
    value,
    expiresAt: Date.now() + ADMIN_RESULTS_SUMMARY_TTL_MS,
  });
}

function getAnyCachedAdminResultsSummary(key) {
  if (!key) return null;
  const entry = ADMIN_RESULTS_SUMMARY_CACHE.get(key);
  return entry && Array.isArray(entry.value) ? entry.value : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

async function fetchAppsScriptJsonWithRetry(url, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const retries = Math.max(0, Number(options.retries ?? 2));
  const timeoutMs = Math.max(1000, Number(options.timeoutMs ?? 12000));
  const headers = options.headers || {};
  const body = options.body;
  let lastError = null;
  let lastStatus = 0;
  let lastData = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && data && data.ok === true) {
        return { response, data };
      }
      lastStatus = response.status;
      lastData = data;
      if (!(attempt < retries && (response.status >= 500 || !data))) break;
    } catch (error) {
      lastError = error;
      if (attempt >= retries) break;
    }
    await sleep(250 * (attempt + 1));
  }

  throw new Error(
    lastData?.error ||
    (lastStatus ? `Apps Script request failed with HTTP ${lastStatus}.` : "") ||
    (String(lastError?.name || "") === "TimeoutError" || String(lastError?.name || "") === "AbortError"
      ? `The upstream results service took too long to respond (${Math.round(timeoutMs / 1000)}s timeout).`
      : "") ||
    lastError?.message ||
    "Apps Script request failed."
  );
}

async function getAdminResultsSummary(env, options = {}) {
  const actor = options?.actor || null;
  const cacheKey = actor?.isSuperAdmin ? "all:super" : `all:${getActorOrganizationId(actor) || "public"}`;
  const forceRefresh = options?.forceRefresh === true;
  const cached = forceRefresh ? null : getCachedAdminResultsSummary(cacheKey);
  if (cached) return cached;

  if (forceRefresh) {
    const supabaseSummaries = await getAdminResultsSummaryFromSupabase(env, actor, { limit: 1000 }).catch(() => []);
    const appsScriptPromise = getAdminResultsSummaryFromAppsScript(env, actor, true)
      .then((rows) => ({ ok: true, rows: Array.isArray(rows) ? rows : [] }))
      .catch((error) => ({ ok: false, error, rows: [] }));
    const appsScriptFastResult = await Promise.race([
      appsScriptPromise,
      sleep(4500).then(() => ({ ok: false, timedOut: true, rows: [] })),
    ]);
    const appsScriptSummaries = appsScriptFastResult.ok ? appsScriptFastResult.rows : [];
    const merged = mergeAdminSummarySources(appsScriptSummaries, Array.isArray(supabaseSummaries) ? supabaseSummaries : []);
    if (merged.length) {
      setCachedAdminResultsSummary(cacheKey, merged);
      if (appsScriptSummaries.length) {
        upsertAdminSummaryRowsToSupabase(env, appsScriptSummaries).catch(() => null);
      } else {
        appsScriptPromise.then((result) => {
          const rows = Array.isArray(result?.rows) ? result.rows : [];
          if (!rows.length) return;
          upsertAdminSummaryRowsToSupabase(env, rows).catch(() => null);
          const nextMerged = mergeAdminSummarySources(rows, merged);
          setCachedAdminResultsSummary(cacheKey, nextMerged);
        }).catch(() => null);
      }
      return merged;
    }
  }

  // Supabase is the canonical source now that Apps Script auto-syncs every grading.
  // Return Supabase immediately and refresh the Apps Script-augmented cache in the background.
  const supabaseSummaries = await getAdminResultsSummaryFromSupabase(env, actor, { limit: 1000 }).catch(() => null);
  if (Array.isArray(supabaseSummaries) && supabaseSummaries.length) {
    setCachedAdminResultsSummary(cacheKey, supabaseSummaries);
    refreshAdminSummaryFromAppsScriptInBackground(env, actor, cacheKey, forceRefresh);
    return supabaseSummaries;
  }

  // No Supabase data → fall back to Apps Script (slow path, only on cold start / migration).
  try {
    const appsScriptSummaries = await getAdminResultsSummaryFromAppsScript(env, actor, forceRefresh);
    setCachedAdminResultsSummary(cacheKey, appsScriptSummaries);
    return appsScriptSummaries;
  } catch (error) {
    const stale = getAnyCachedAdminResultsSummary(cacheKey);
    if (stale?.length) return stale;
    throw error;
  }
}

function refreshAdminSummaryFromAppsScriptInBackground(env, actor, cacheKey, forceRefresh) {
  // Fire-and-forget: merge Apps Script-augmented data into the in-memory cache for the next request.
  // We don't await this so the current request returns at Supabase speed.
  (async () => {
    try {
      const appsScriptSummaries = await getAdminResultsSummaryFromAppsScript(env, actor, forceRefresh);
      if (!Array.isArray(appsScriptSummaries) || !appsScriptSummaries.length) return;
      const supabaseRecent = await getAdminResultsSummaryFromSupabase(env, actor, { limit: 1000 }).catch(() => []);
      const merged = mergeAdminSummarySources(appsScriptSummaries, supabaseRecent);
      setCachedAdminResultsSummary(cacheKey, merged);
      upsertAdminSummaryRowsToSupabase(env, appsScriptSummaries).catch(() => null);
    } catch (e) {}
  })();
}

async function getAdminResultsSummaryFromAppsScript(env, actor = null, forceRefresh = false) {
  const backendUrl = new URL(env.ADMIN_BACKEND_URL);
  backendUrl.searchParams.set("action", "resultsSummary");
  backendUrl.searchParams.set("t", String(Date.now()));

  const signedBackendUrl = await buildSignedAppsScriptUrl(backendUrl.toString(), "GET", "", env);
  const { data } = await fetchAppsScriptJsonWithRetry(signedBackendUrl, {
    method: "GET",
    retries: forceRefresh ? 1 : 2,
    timeoutMs: ADMIN_RESULTS_SUMMARY_FETCH_TIMEOUT_MS,
  });
  if (!Array.isArray(data.results)) {
    throw new Error("Could not load admin results summary.");
  }

  const visibleRows = await filterRowsForAdminActor(data.results, actor || { isSuperAdmin: true }, env);
  return visibleRows.map((row) => summarizeAdminResultRow(row));
}

const ADMIN_SUMMARY_DEDUP_WINDOW_MS = 5 * 60 * 1000;

function buildAdminSummaryIdentityKey(row) {
  return [
    oneLine(row?.studentFullName || row?.student_full_name || "").toLowerCase(),
    oneLine(row?.examId || row?.exam_id || "").toLowerCase(),
    oneLine(row?.reason || "").toLowerCase(),
  ].join("::");
}

function adminSummaryRowTimestamp(row) {
  const ts = Date.parse(String(row?.submittedAt || row?.submitted_at || ""));
  return Number.isFinite(ts) ? ts : NaN;
}

function adminSummaryRowDataScore(row) {
  let score = 0;
  if (row?.listeningBand !== null && row?.listeningBand !== undefined && row?.listeningBand !== "") score++;
  if (row?.readingBand !== null && row?.readingBand !== undefined && row?.readingBand !== "") score++;
  if (row?.finalWritingBand !== null && row?.finalWritingBand !== undefined && row?.finalWritingBand !== "") score++;
  if (row?.speakingBand !== null && row?.speakingBand !== undefined && row?.speakingBand !== "") score++;
  if (row?.listeningTotal !== null && row?.listeningTotal !== undefined && row?.listeningTotal !== "") score++;
  if (row?.readingTotal !== null && row?.readingTotal !== undefined && row?.readingTotal !== "") score++;
  return score;
}

function mergeAdminSummarySources(primaryRows, fallbackRows) {
  const groups = new Map();
  const consider = (row) => {
    const key = buildAdminSummaryIdentityKey(row);
    if (!key) return;
    const ts = adminSummaryRowTimestamp(row);
    const score = adminSummaryRowDataScore(row);
    const existing = groups.get(key) || [];
    let mergedInto = null;
    for (const entry of existing) {
      if (!Number.isFinite(ts) || !Number.isFinite(entry.ts)) continue;
      if (Math.abs(ts - entry.ts) <= ADMIN_SUMMARY_DEDUP_WINDOW_MS) {
        mergedInto = entry;
        break;
      }
    }
    if (mergedInto) {
      if (score > mergedInto.score) {
        mergedInto.row = row;
        mergedInto.score = score;
        mergedInto.ts = ts;
      }
      return;
    }
    existing.push({ row, ts, score });
    groups.set(key, existing);
  };
  (Array.isArray(primaryRows) ? primaryRows : []).forEach(consider);
  (Array.isArray(fallbackRows) ? fallbackRows : []).forEach(consider);
  const merged = [];
  for (const entries of groups.values()) {
    for (const entry of entries) merged.push(entry.row);
  }
  return merged.sort((a, b) => (adminSummaryRowTimestamp(b) || 0) - (adminSummaryRowTimestamp(a) || 0));
}

function buildSupabaseAttemptPatchFromAdminSummary(row, env) {
  const submittedAt = oneLine(row?.submittedAt || row?.submitted_at || "");
  const studentFullName = oneLine(row?.studentFullName || row?.student_full_name || "");
  const examId = oneLine(row?.examId || row?.exam_id || "");
  if (!submittedAt || !studentFullName || !examId) return null;
  const listeningBand = toNullableBand(row?.listeningBand ?? row?.listening_band);
  const readingBand = toNullableBand(row?.readingBand ?? row?.reading_band);
  const finalWritingBand = toNullableBand(row?.finalWritingBand ?? row?.final_writing_band);
  const speakingBand = toNullableBand(row?.speakingBand ?? row?.speaking_band);
  return {
    submitted_at: submittedAt,
    student_full_name: studentFullName,
    exam_id: examId,
    reason: oneLine(row?.reason || "") || null,
    organization_id: normalizeOrganizationId(row?.organizationId || row?.organization_id || "") || getPrimaryOrganizationId(env),
    student_id_code: oneLine(row?.studentIdCode || row?.student_id_code || "") || null,
    student_profile_id: oneLine(row?.studentProfileId || row?.student_profile_id || "") || null,
    classroom_id: oneLine(row?.classroomId || row?.classroom_id || "") || null,
    official_email: normalizeEmail(row?.officialEmail || row?.official_email || "") || null,
    listening_total: toNullableNumber(row?.listeningTotal ?? row?.listening_total),
    listening_band: listeningBand,
    reading_total: toNullableNumber(row?.readingTotal ?? row?.reading_total),
    reading_band: readingBand,
    final_writing_band: finalWritingBand,
    task1_words: toNullableNumber(row?.task1Words ?? row?.task1_words),
    task2_words: toNullableNumber(row?.task2Words ?? row?.task2_words),
    task1_band: toNullableBand(row?.task1Band ?? row?.task1_band),
    task2_band: toNullableBand(row?.task2Band ?? row?.task2_band),
    speaking_band: speakingBand,
    overall_band: toNullableBand(row?.overallBand ?? row?.overall_band) ?? toRoundedOverallBand([
      listeningBand,
      readingBand,
      finalWritingBand,
      speakingBand,
    ]),
  };
}

async function upsertAdminSummaryRowsToSupabase(env, rows) {
  const patches = (Array.isArray(rows) ? rows : [])
    .map((row) => buildSupabaseAttemptPatchFromAdminSummary(row, env))
    .filter(Boolean);
  if (!patches.length) return { ok: true, count: 0 };
  const chunkSize = 100;
  let count = 0;
  for (let index = 0; index < patches.length; index += chunkSize) {
    const chunk = patches.slice(index, index + chunkSize);
    const res = await supabaseServiceRequest(env, "/rest/v1/exam_attempts", {
      method: "POST",
      query: { on_conflict: "submitted_at,student_full_name,exam_id" },
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: chunk,
    });
    if (!res.ok) throw new Error(res.error || `Supabase HTTP ${res.status}`);
    count += chunk.length;
  }
  return { ok: true, count };
}

async function getAdminResultsSummaryFromSupabase(env, actor = null, options = {}) {
  const serviceRoleKey = oneLine(env?.SUPABASE_SERVICE_ROLE_KEY || "");
  const supabaseUrl = oneLine(env?.SUPABASE_URL || "").replace(/\/$/, "");
  if (!serviceRoleKey || !supabaseUrl) return null;

  const endpoint = new URL(`${supabaseUrl}/rest/v1/exam_attempts`);
  endpoint.searchParams.set(
    "select",
    [
      "submitted_at",
      "student_full_name",
      "exam_id",
      "reason",
      "listening_total",
      "listening_band",
      "reading_total",
      "reading_band",
      "final_writing_band",
      "task1_words",
      "task2_words",
      "task1_band",
      "task2_band",
      "speaking_band",
      "overall_band",
      "student_id_code",
      "student_profile_id",
      "classroom_id",
      "official_email",
      "organization_id",
    ].join(",")
  );
  const actorOrganizationId = getActorOrganizationId(actor || null);
  if (actor && !actor.isSuperAdmin && actorOrganizationId) {
    endpoint.searchParams.set("organization_id", `eq.${actorOrganizationId}`);
  }
  endpoint.searchParams.set("order", "submitted_at.desc");
  endpoint.searchParams.set("limit", String(Math.max(1, Number(options?.limit || 1000))));

  const response = await fetch(endpoint.toString(), {
    method: "GET",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
  });
  const rows = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(rows)) return null;
  const needsProfileHydration = rows.some(
    (row) =>
      oneLine(row?.student_id_code || "") &&
      (!oneLine(row?.classroom_id || "") || !normalizeEmail(row?.official_email || ""))
  );

  // Fetch student profiles in parallel chunks to resolve classroom IDs and official emails.
  const profileByCode = new Map();
  if (needsProfileHydration) {
    const codes = Array.from(
      new Set(rows.map((row) => oneLine(row?.student_id_code || "")).filter(Boolean))
    );
    const chunkSize = 120;
    const profileChunks = [];
    for (let index = 0; index < codes.length; index += chunkSize) {
      const chunk = codes.slice(index, index + chunkSize);
      if (chunk.length) profileChunks.push(chunk);
    }
    const profileResults = await Promise.all(
      profileChunks.map((chunk) => {
        const query = {
          select: "student_id_code,classroom_id,official_email,name,surname,organization_id",
          student_id_code: `in.(${chunk.join(",")})`,
        };
        if (actor && !actor.isSuperAdmin && actorOrganizationId) {
          query.organization_id = `eq.${actorOrganizationId}`;
        }
        return supabaseServiceRequest(env, "/rest/v1/student_profiles", { query }).catch(() => null);
      })
    );
    profileResults.forEach((res) => {
      if (!res?.ok || !Array.isArray(res.data)) return;
      res.data.forEach((profileRow) => {
        const code = oneLine(profileRow?.student_id_code || "");
        if (!code) return;
        profileByCode.set(code, profileRow);
      });
    });
  }

  const classroomIds = new Set();
  rows.forEach((row) => {
    const rowClassroomId = oneLine(row?.classroom_id || "");
    if (rowClassroomId) classroomIds.add(rowClassroomId);
    const code = oneLine(row?.student_id_code || "");
    const profileRow = code ? profileByCode.get(code) : null;
    const profileClassroomId = oneLine(profileRow?.classroom_id || "");
    if (profileClassroomId) classroomIds.add(profileClassroomId);
  });

  // Fetch classroom names in parallel chunks.
  const classroomNameById = new Map();
  const classroomChunks = [];
  const allClassroomIds = Array.from(classroomIds);
  const classroomChunkSize = 120;
  for (let index = 0; index < allClassroomIds.length; index += classroomChunkSize) {
    const chunk = allClassroomIds.slice(index, index + classroomChunkSize);
    if (chunk.length) classroomChunks.push(chunk);
  }
  const classroomResults = await Promise.all(
    classroomChunks.map((chunk) => {
      const query = { select: "id,name", id: `in.(${chunk.join(",")})` };
      if (actor && !actor.isSuperAdmin && actorOrganizationId) {
        query.organization_id = `eq.${actorOrganizationId}`;
      }
      return supabaseServiceRequest(env, "/rest/v1/classrooms", { query }).catch(() => null);
    })
  );
  classroomResults.forEach((res) => {
    if (!res?.ok || !Array.isArray(res.data)) return;
    res.data.forEach((classroomRow) => {
      const id = oneLine(classroomRow?.id || "");
      if (!id) return;
      classroomNameById.set(id, oneLine(classroomRow?.name || ""));
    });
  });

  return rows.map((row) => {
    const code = oneLine(row?.student_id_code || "");
    const profileRow = code ? profileByCode.get(code) : null;
    const profileClassroomId = oneLine(profileRow?.classroom_id || "");
    const rowClassroomId = oneLine(row?.classroom_id || "");
    const resolvedClassroomId = rowClassroomId || profileClassroomId;
    const resolvedClassroomName = oneLine(classroomNameById.get(resolvedClassroomId) || "");
    return summarizeAdminAttemptRow(row, {
      classroomId: resolvedClassroomId,
      classroomName: resolvedClassroomName,
      officialEmail: normalizeEmail(row?.official_email || "") || normalizeEmail(profileRow?.official_email || ""),
      canonicalStudentName: [profileRow?.name, profileRow?.surname].filter(Boolean).join(" ").trim() || oneLine(row?.student_full_name || ""),
    });
  });
}

function summarizeAdminAttemptRow(row, enrichment = {}) {
  const task1Words = toNullableNumber(row?.task1_words);
  const task2Words = toNullableNumber(row?.task2_words);
  const task1Band = toNullableBand(row?.task1_band);
  const task2Band = toNullableBand(row?.task2_band);
  const listeningBand = toNullableBand(row?.listening_band);
  const readingBand = toNullableBand(row?.reading_band);
  const speakingBand = toNullableBand(row?.speaking_band);
  const finalWritingBand = toEffectiveWritingBand({
    finalWritingBand: row?.final_writing_band,
    task1Words,
    task2Words,
    task1Band,
    task2Band,
  });

  return {
    submittedAt: oneLine(row?.submitted_at || ""),
    studentFullName: oneLine(row?.student_full_name || ""),
    examId: oneLine(row?.exam_id || ""),
    reason: oneLine(row?.reason || ""),
    listeningTotal: toNullableNumber(row?.listening_total),
    listeningBand,
    readingTotal: toNullableNumber(row?.reading_total),
    readingBand,
    finalWritingBand,
    speakingBand,
    overallBand: toNullableBand(row?.overall_band) ?? toRoundedOverallBand([
      listeningBand,
      readingBand,
      finalWritingBand,
      speakingBand,
    ]),
    task1Words,
    task2Words,
    task1Band,
    task2Band,
    studentIdCode: oneLine(row?.student_id_code || ""),
    studentProfileId: oneLine(row?.student_profile_id || ""),
    classroomId: oneLine(enrichment?.classroomId || row?.classroom_id || ""),
    classroomName: oneLine(enrichment?.classroomName || ""),
    classroom: oneLine(enrichment?.classroomName || ""),
    canonicalStudentName: oneLine(enrichment?.canonicalStudentName || row?.student_full_name || ""),
    officialEmail: normalizeEmail(enrichment?.officialEmail || row?.official_email || ""),
    organizationId: normalizeOrganizationId(row?.organization_id || ""),
  };
}

function inferObjectiveTestId(row, finalPayload) {
  const candidates = [
    row?.active_test_id,
    finalPayload?.activeTestId,
    finalPayload?.listening?.activeTestId,
    finalPayload?.reading?.activeTestId,
    row?.exam_id,
    finalPayload?.examId,
    finalPayload?.listening?.testId,
    finalPayload?.reading?.testId,
  ]
    .map((value) => oneLine(value || "").toLowerCase())
    .filter(Boolean);

  for (const value of candidates) {
    if (isImportedTestId(value)) return value;
    const direct = value.match(/^ielts(\d+)$/i);
    if (direct) return `ielts${Number(direct[1])}`;
    const full = value.match(/^ielts-full-(\d+)$/i);
    if (full) return `ielts${Number(full[1])}`;
    const parts = value.match(/(?:ielts-reading-3parts|ielts-writing|ielts-listening)-0*(\d+)$/i);
    if (parts) return `ielts${Number(parts[1])}`;
  }
  return "";
}

function deriveObjectiveSummary(skill, testId, answers) {
  const answerMap = alignGroupedObjectiveAnswerMap(buildObjectiveAnswerMap(testId, skill), answers);
  const totalQuestions = Object.keys(answerMap).length;
  if (!totalQuestions || !answers || typeof answers !== "object") {
    return { total: null, band: null };
  }
  let total = 0;
  for (const [q, correctValue] of Object.entries(answerMap)) {
    const studentValue = answers?.[q] ?? answers?.[String(q)] ?? "";
    if (matchesObjectiveAnswer(studentValue, correctValue)) total += 1;
  }
  return {
    total,
    band: objectiveBandFromRaw(skill, total, totalQuestions),
  };
}

function summarizeAdminResultRow(row) {
  const task1Words = toNullableNumber(row?.task1Words ?? row?.task1_words);
  const task2Words = toNullableNumber(row?.task2Words ?? row?.task2_words);
  const task1Band = toNullableBand(row?.task1Band || row?.task1_band || "");
  const task2Band = toNullableBand(row?.task2Band || row?.task2_band || "");
  const finalWritingBand = toEffectiveWritingBand({
    finalWritingBand: row?.finalWritingBand ?? row?.final_writing_band,
    task1Words,
    task2Words,
    task1Band,
    task2Band,
  });
  return {
    submittedAt: oneLine(row?.submittedAt || row?.submitted_at || ""),
    studentFullName: oneLine(row?.studentFullName || row?.student_full_name || ""),
    studentIdCode: oneLine(row?.studentIdCode || row?.student_id_code || ""),
    classroom: oneLine(row?.classroom || row?.classroom_name || ""),
    canonicalStudentName: oneLine(row?.canonicalStudentName || row?.canonical_student_name || ""),
    officialEmail: normalizeEmail(row?.officialEmail || row?.official_email || ""),
    examId: oneLine(row?.examId || row?.exam_id || row?.active_test_id || ""),
    reason: oneLine(row?.reason || ""),
    organizationId: normalizeOrganizationId(row?.organizationId || row?.organization_id || ""),
    listeningTotal: toNullableNumber(row?.listeningTotal ?? row?.listening_total),
    listeningBand: toNullableBand(row?.listeningBand || row?.listening_band || ""),
    readingTotal: toNullableNumber(row?.readingTotal ?? row?.reading_total),
    readingBand: toNullableBand(row?.readingBand || row?.reading_band || ""),
    finalWritingBand,
    speakingBand: toNullableBand(row?.speakingBand || row?.speaking_band || ""),
    overallBand: toNullableBand(row?.overallBand || row?.overall_band || "") ?? toRoundedOverallBand([
      row?.listeningBand ?? row?.listening_band,
      row?.readingBand ?? row?.reading_band,
      finalWritingBand,
      row?.speakingBand ?? row?.speaking_band,
    ]),
    task1Words,
    task2Words,
    task1Band,
    task2Band,
  };
}

function compareAdminSummaryRows(a, b, field, direction) {
  const dir = String(direction || "desc").toLowerCase() === "asc" ? 1 : -1;
  let av = a?.[field];
  let bv = b?.[field];

  if (field === "submittedAt") {
    av = toTimestamp(av);
    bv = toTimestamp(bv);
  } else if (["listeningTotal", "readingTotal", "task1Words", "task2Words", "finalWritingBand", "task1Band", "task2Band", "speakingBand", "overallBand"].includes(field)) {
    av = toSortableNumber(av);
    bv = toSortableNumber(bv);
  } else {
    av = normalizeMatchString(av);
    bv = normalizeMatchString(bv);
  }

  if (av < bv) return -1 * dir;
  if (av > bv) return 1 * dir;
  return 0;
}

function toSafeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function toNullableNumber(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function toNullableBand(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function toSortableNumber(value) {
  const n = toNullableNumber(value);
  return n === null ? -1 : n;
}

function toEffectiveWritingBand(row) {
  const finalBand = toNullableBand(row?.finalWritingBand);
  const task1Words = toNullableNumber(row?.task1Words);
  const task2Words = toNullableNumber(row?.task2Words);
  const task1Band = toNullableBand(row?.task1Band);
  const task2Band = toNullableBand(row?.task2Band);
  const hasTask1 = task1Words !== null && task1Words > 0;
  const hasTask2 = task2Words !== null && task2Words > 0;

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

function formatSampleLabel(band) {
  return `${formatBand(band)} sample`;
}

function plainText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeMatchString(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function buildResultMatchKey(row) {
  return [
    normalizeMatchString(row?.submittedAt || row?.submitted_at),
    normalizeMatchString(row?.studentFullName || row?.student_full_name),
    normalizeMatchString(row?.examId || row?.exam_id || row?.active_test_id),
    normalizeMatchString(row?.reason),
  ].join("::");
}

function toTimestamp(value) {
  const ts = Date.parse(String(value || ""));
  return Number.isFinite(ts) ? ts : NaN;
}

function matchStudentResultRow(requestedRow, results) {
  const wantedExam = normalizeMatchString(requestedRow?.examId || requestedRow?.exam_id || requestedRow?.active_test_id);
  const wantedName = normalizeMatchString(requestedRow?.studentFullName || requestedRow?.student_full_name);
  const wantedReason = normalizeMatchString(requestedRow?.reason);
  const wantedTs = toTimestamp(requestedRow?.submittedAt || requestedRow?.submitted_at);

  const exact = results.find((row) => buildResultMatchKey(row) === buildResultMatchKey(requestedRow));
  if (exact) return exact;

  const filtered = results.filter((row) => {
    const exam = normalizeMatchString(row?.examId || row?.exam_id || row?.active_test_id);
    const name = normalizeMatchString(row?.studentFullName || row?.student_full_name);
    return exam === wantedExam && name === wantedName;
  });
  const fallbackByExam = results.filter((row) => {
    const exam = normalizeMatchString(row?.examId || row?.exam_id || row?.active_test_id);
    return exam === wantedExam;
  });
  if (!filtered.length && !fallbackByExam.length) return null;

  const withReason = wantedReason
    ? filtered.filter((row) => normalizeMatchString(row?.reason) === wantedReason)
    : filtered;
  const fallbackWithReason = wantedReason
    ? fallbackByExam.filter((row) => normalizeMatchString(row?.reason) === wantedReason)
    : fallbackByExam;
  const pool = withReason.length
    ? withReason
    : (filtered.length ? filtered : (fallbackWithReason.length ? fallbackWithReason : fallbackByExam));

  if (!Number.isFinite(wantedTs)) return pool[0];

  let best = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const row of pool) {
    const ts = toTimestamp(row?.submittedAt || row?.submitted_at);
    if (!Number.isFinite(ts)) continue;
    const delta = Math.abs(ts - wantedTs);
    if (delta < bestDelta) {
      best = row;
      bestDelta = delta;
    }
  }

  if (best && bestDelta <= 1000 * 60 * 60 * 12) return best;
  return pool[0] || null;
}

function oneLine(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

function normalizeMessage(value) {
  return String(value || "").replace(/\r/g, "").trim();
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function buildAssignmentEmailText(fullName, title, dueDate, studentIdCode) {
  const due = oneLine(dueDate || "") || "Not specified";
  return [
    `Dear ${oneLine(fullName || "Student")},`,
    "",
    "A new task has been assigned to you on IELTS Mock.",
    "",
    `Task: ${oneLine(title || "")}`,
    `Due date: ${due}`,
    `Student ID: ${oneLine(studentIdCode || "")}`,
    "",
    "Please log in to start your task:",
    "https://ieltsmock.org",
    "",
    "Best regards,",
    "IELTS Mock Team",
  ].join("\n");
}

async function sendAssignmentEmails(env, profiles, assignment) {
  const title = oneLine(assignment?.title || "");
  const dueDate = assignment?.due_date || null;
  const seen = new Set();
  let sent = 0, failed = 0, skippedNoEmail = 0, skippedDuplicate = 0;
  const failures = [];
  for (const p of (profiles || [])) {
    const email = normalizeEmail(p?.official_email || "");
    const fullName = oneLine(`${p?.name || ""} ${p?.surname || ""}`.trim()) || "Student";
    const studentIdCode = oneLine(p?.student_id_code || "");
    if (!email || !isValidEmail(email)) { skippedNoEmail++; continue; }
    if (seen.has(email)) { skippedDuplicate++; continue; }
    seen.add(email);
    const text = buildAssignmentEmailText(fullName, title, dueDate, studentIdCode);
    const result = await sendViaResend(env, {
      to: email,
      subject: "New task assigned on IELTS Mock",
      text,
    });
    if (result.ok) { sent++; } else {
      failed++;
      failures.push({ recipient: email, fullName, studentIdCode, error: result.error || "send failed" });
    }
  }
  return { attempted: sent + failed, sent, failed, skippedNoEmail, skippedDuplicate, failures };
}

function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function fetchExamResultForEmail(env, { submittedAt, studentFullName, examId, reason }) {
  const backendBase = String(env?.ADMIN_BACKEND_URL || "").trim();
  if (!backendBase) return { result: null, objective: null };
  try {
    const resultUrl = new URL(backendBase);
    resultUrl.searchParams.set("action", "studentResult");
    resultUrl.searchParams.set("submittedAt", submittedAt || "");
    resultUrl.searchParams.set("studentFullName", studentFullName || "");
    resultUrl.searchParams.set("examId", examId || "");
    resultUrl.searchParams.set("reason", reason || "");
    const signedResultUrl = await buildSignedAppsScriptUrl(resultUrl.toString(), "GET", "", env);

    const objectiveUrl = new URL(backendBase);
    objectiveUrl.searchParams.set("action", "studentObjectiveDetail");
    objectiveUrl.searchParams.set("submittedAt", submittedAt || "");
    objectiveUrl.searchParams.set("studentFullName", studentFullName || "");
    objectiveUrl.searchParams.set("examId", examId || "");
    objectiveUrl.searchParams.set("reason", reason || "");
    const signedObjectiveUrl = await buildSignedAppsScriptUrl(objectiveUrl.toString(), "GET", "", env);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const [resultRes, objectiveRes] = await Promise.all([
      fetch(signedResultUrl, { method: "GET", signal: controller.signal }).catch(() => null),
      fetch(signedObjectiveUrl, { method: "GET", signal: controller.signal }).catch(() => null),
    ]);
    clearTimeout(timeoutId);
    const resultData = await resultRes?.json?.().catch(() => null);
    const objectiveData = await objectiveRes?.json?.().catch(() => null);
    return {
      result: resultRes?.ok && resultData?.ok === true ? (resultData.result || null) : null,
      objective: objectiveRes?.ok && objectiveData?.ok === true ? (objectiveData.result || null) : null,
    };
  } catch (e) {
    return { result: null, objective: null };
  }
}

function buildExamAnswerTableHtml(title, rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return `<h3 style="margin:24px 0 8px;">${escHtml(title)}</h3><p style="color:#666;">Not available.</p>`;
  }
  const bodyRows = rows.map((item) => {
    const markColor = item.mark ? "#1f845a" : "#c44536";
    const markText = item.mark ? "Correct" : "Wrong";
    return `<tr>
      <td style="padding:5px 8px;border:1px solid #ccc;">${escHtml(String(item.q || ""))}</td>
      <td style="padding:5px 8px;border:1px solid #ccc;">${escHtml(String(item.student || "—"))}</td>
      <td style="padding:5px 8px;border:1px solid #ccc;">${escHtml(String(item.correct || "—"))}</td>
      <td style="padding:5px 8px;border:1px solid #ccc;color:${markColor};font-weight:700;">${markText}</td>
    </tr>`;
  }).join("");
  return `<h3 style="margin:24px 0 8px;">${escHtml(title)}</h3>
<table style="border-collapse:collapse;width:100%;font-size:14px;">
  <thead><tr>
    <th style="padding:5px 8px;border:1px solid #ccc;text-align:left;">Q#</th>
    <th style="padding:5px 8px;border:1px solid #ccc;text-align:left;">Student</th>
    <th style="padding:5px 8px;border:1px solid #ccc;text-align:left;">Correct</th>
    <th style="padding:5px 8px;border:1px solid #ccc;text-align:left;">Mark</th>
  </tr></thead>
  <tbody>${bodyRows}</tbody>
</table>`;
}

function buildExamAnswerTableText(title, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return `${title}\n  Not available.\n`;
  const lines = rows.map((item) =>
    `  Q${String(item.q || "").padStart(2, " ")} | ${String(item.student || "—").padEnd(20)} | ${String(item.correct || "—").padEnd(20)} | ${item.mark ? "Correct" : "Wrong"}`
  );
  return `${title}\n  Q#  | Student              | Correct              | Mark\n${lines.join("\n")}\n`;
}

function buildExamReportEmailHtml({ payload, result, objective }, targetEmail) {
  const p = payload || {};
  const r = result || {};
  const obj = objective || {};
  const nl2br = (s) => escHtml(String(s || "")).replace(/\n/g, "<br>");
  const band = (v) => (v !== undefined && v !== null && String(v).trim() !== "") ? escHtml(String(v)) : "Pending";
  const score = (v) => (v !== undefined && v !== null && String(v).trim() !== "") ? escHtml(String(v)) : "—";
  const t1Words = r.task1Words ?? p.writing?.wordCount?.task1 ?? 0;
  const t2Words = r.task2Words ?? p.writing?.wordCount?.task2 ?? 0;
  const t1Essay = r.writingTask1 || p.writing?.answers?.task1 || "";
  const t2Essay = r.writingTask2 || p.writing?.answers?.task2 || "";

  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="font-family:Arial,sans-serif;line-height:1.55;color:#1b1f23;max-width:900px;margin:0 auto;padding:20px;">
<h1 style="margin-bottom:6px;">${escHtml(r.studentFullName || p.studentFullName || "")}</h1>

<h2 style="margin-top:0;">Submission</h2>
<p>
  <b>Email:</b> ${escHtml(targetEmail)}<br>
  <b>Test:</b> ${escHtml(r.examId || p.examId || "")}<br>
  <b>Submitted:</b> ${escHtml(r.submittedAt || p.submittedAt || "")}<br>
  <b>Reason:</b> ${escHtml(r.reason || p.reason || "")}<br>
  <b>Organization:</b> ${escHtml(r.organizationId || p.organizationId || "")}
</p>

<h2>Scores</h2>
<p>
  <b>Listening:</b> ${score(r.listeningTotal)} / 40 (Band ${band(r.listeningBand)})<br>
  <b>Reading:</b> ${score(r.readingTotal)} / 40 (Band ${band(r.readingBand)})<br>
  <b>Overall Writing:</b> Band ${band(r.finalWritingBand)}<br>
  <b>Writing words:</b> ${escHtml(String(t1Words))} / ${escHtml(String(t2Words))}
</p>

${buildExamAnswerTableHtml("Listening answer review", obj.listening)}
${buildExamAnswerTableHtml("Reading answer review", obj.reading)}

<h2 style="margin-top:28px;">Writing Task 1</h2>
<p><b>Band:</b> ${band(r.task1Band)}</p>
<p><b>Breakdown:</b><br>${nl2br(r.task1Breakdown)}</p>
<p><b>Essay:</b><br>${nl2br(t1Essay)}</p>
<p><b>Feedback:</b><br>${nl2br(r.task1Feedback)}</p>

<h2 style="margin-top:28px;">Writing Task 2</h2>
<p><b>Band:</b> ${band(r.task2Band)}</p>
<p><b>Breakdown:</b><br>${nl2br(r.task2Breakdown)}</p>
<p><b>Essay:</b><br>${nl2br(t2Essay)}</p>
<p><b>Feedback:</b><br>${nl2br(r.task2Feedback)}</p>

<h2 style="margin-top:28px;">Overall Writing Feedback</h2>
<p>${nl2br(r.overallFeedback)}</p>
</body></html>`;
}

function buildExamReportEmailText({ payload, result, objective }, targetEmail) {
  const p = payload || {};
  const r = result || {};
  const obj = objective || {};
  const band = (v) => (v !== undefined && v !== null && String(v).trim() !== "") ? String(v) : "Pending";
  const score = (v) => (v !== undefined && v !== null && String(v).trim() !== "") ? String(v) : "—";
  const t1Words = r.task1Words ?? p.writing?.wordCount?.task1 ?? 0;
  const t2Words = r.task2Words ?? p.writing?.wordCount?.task2 ?? 0;
  const t1Essay = r.writingTask1 || p.writing?.answers?.task1 || "";
  const t2Essay = r.writingTask2 || p.writing?.answers?.task2 || "";

  return [
    r.studentFullName || p.studentFullName || "",
    "",
    "Submission",
    `Email: ${targetEmail}`,
    `Test: ${r.examId || p.examId || ""}`,
    `Submitted: ${r.submittedAt || p.submittedAt || ""}`,
    `Reason: ${r.reason || p.reason || ""}`,
    `Organization: ${r.organizationId || p.organizationId || ""}`,
    "",
    "Scores",
    `Listening: ${score(r.listeningTotal)} / 40 (Band ${band(r.listeningBand)})`,
    `Reading: ${score(r.readingTotal)} / 40 (Band ${band(r.readingBand)})`,
    `Overall Writing: Band ${band(r.finalWritingBand)}`,
    `Writing words: ${t1Words} / ${t2Words}`,
    "",
    buildExamAnswerTableText("Listening answer review", obj.listening),
    buildExamAnswerTableText("Reading answer review", obj.reading),
    "Writing Task 1",
    `Band: ${band(r.task1Band)}`,
    `Breakdown: ${r.task1Breakdown || ""}`,
    `Essay: ${t1Essay}`,
    `Feedback: ${r.task1Feedback || ""}`,
    "",
    "Writing Task 2",
    `Band: ${band(r.task2Band)}`,
    `Breakdown: ${r.task2Breakdown || ""}`,
    `Essay: ${t2Essay}`,
    `Feedback: ${r.task2Feedback || ""}`,
    "",
    "Overall Writing Feedback",
    r.overallFeedback || "",
  ].join("\n");
}

async function sendExamReportEmail(env, payload, appsResponse, options = {}) {
  const p = payload || {};
  await hydrateAnswerKeyFixes(env).catch(() => null);
  const targetEmail = normalizeEmail(p.studentEmail || p.officialEmail || p.loginEmail || "");
  if (!targetEmail || !isValidEmail(targetEmail)) {
    return { ok: false, error: "no-email", recipient: "" };
  }
  const examId = oneLine(p.examId || "");
  const studentFullName = oneLine(p.studentFullName || "");
  const subject = `IELTS Mock Report - ${examId} - ${studentFullName}`;

  const { result, objective } = await fetchExamResultForEmail(env, {
    submittedAt: oneLine(p.submittedAt || ""),
    studentFullName,
    examId,
    reason: oneLine(p.reason || p.writing?.reason || ""),
  }).catch(() => ({ result: null, objective: null }));

  const fixedObjective = applyAnswerKeyFixesToDetail(objective, examId);
  if (options.requireResult && !result) {
    return { ok: false, waiting: true, error: "result-not-ready", recipient: targetEmail };
  }

  const ctx = { payload: p, result, objective: fixedObjective };
  const html = buildExamReportEmailHtml(ctx, targetEmail);
  const text = buildExamReportEmailText(ctx, targetEmail);

  const sendResult = await sendViaResend(env, { to: targetEmail, subject, html, text });
  return { ...sendResult, recipient: targetEmail };
}

// ── Result-email queue ──────────────────────────────────────────────────────
// Submissions are processed in waitUntil, which Cloudflare stops ~30s after the
// student gets their reply. The Sheets/writing step can take longer, so the email
// is queued in KV first and a cron sweep sends anything still waiting.
const EXAM_EMAIL_CRON = "*/2 * * * *";
const EXAM_EMAIL_QUEUE_KEY = "exam_email_queue";
const EXAM_EMAIL_ITEM_PREFIX = "exam_email_pending:";
const EXAM_EMAIL_TTL_SECONDS = 3 * 24 * 60 * 60;
const EXAM_EMAIL_MIN_AGE_MS = 3 * 60 * 1000;
const EXAM_EMAIL_WAIT_FOR_RESULT_MS = 20 * 60 * 1000;
const EXAM_EMAIL_MAX_ATTEMPTS = 6;

async function updateExamEmailQueue(env, mutate) {
  const kv = env?.STUDENT_REGISTRY;
  if (!kv) return [];
  const current = await readJsonKv(kv, EXAM_EMAIL_QUEUE_KEY);
  const list = Array.isArray(current) ? current.filter(Boolean) : [];
  const next = mutate(list.slice());
  if (JSON.stringify(next) !== JSON.stringify(list)) await writeJsonKv(kv, EXAM_EMAIL_QUEUE_KEY, next.slice(-300));
  return next;
}

async function queueExamReportEmail(env, submissionId, payload) {
  const kv = env?.STUDENT_REGISTRY;
  const id = oneLine(submissionId || "");
  if (!kv || !id || !payload) return false;
  const key = EXAM_EMAIL_ITEM_PREFIX + id;
  const existing = await kv.get(key);
  if (!existing) {
    await kv.put(key, JSON.stringify({ submissionId: id, queuedAt: Date.now(), attempts: 0, sendingAt: 0, payload }), {
      expirationTtl: EXAM_EMAIL_TTL_SECONDS,
    });
  }
  await updateExamEmailQueue(env, (list) => (list.includes(id) ? list : [...list, id]));
  return true;
}

async function deliverQueuedExamReportEmail(env, submissionId, { requireResult = false } = {}) {
  const kv = env?.STUDENT_REGISTRY;
  const id = oneLine(submissionId || "");
  const key = EXAM_EMAIL_ITEM_PREFIX + id;
  const item = kv && id ? await readJsonKv(kv, key) : null;
  if (!item) {
    await updateExamEmailQueue(env, (list) => list.filter((x) => x !== id)).catch(() => null);
    return { ok: false, skipped: "not-queued" };
  }
  if (item.sendingAt && Date.now() - Number(item.sendingAt) < EXAM_EMAIL_MIN_AGE_MS) {
    return { ok: false, skipped: "in-progress" };
  }
  const save = (next) => kv.put(key, JSON.stringify(next), { expirationTtl: EXAM_EMAIL_TTL_SECONDS });
  await save({ ...item, sendingAt: Date.now() });
  const result = await sendExamReportEmail(env, item.payload, {}, { requireResult }).catch((error) => ({
    ok: false,
    error: error?.message || "threw",
  }));
  const attempts = Number(item.attempts || 0) + (result.waiting ? 0 : 1);
  const finished = result.ok || result.error === "no-email" || attempts >= EXAM_EMAIL_MAX_ATTEMPTS;
  if (finished) {
    await kv.delete(key).catch(() => null);
    await updateExamEmailQueue(env, (list) => list.filter((x) => x !== id)).catch(() => null);
  } else {
    await save({ ...item, attempts, sendingAt: 0, lastError: oneLine(result.error || "") }).catch(() => null);
  }
  return result;
}

async function sendPendingExamReportEmails(env, { limit = 8 } = {}) {
  const kv = env?.STUDENT_REGISTRY;
  if (!kv) return { ok: false, sent: 0 };
  const queue = await readJsonKv(kv, EXAM_EMAIL_QUEUE_KEY);
  const ids = Array.isArray(queue) ? queue.filter(Boolean) : [];
  let sent = 0;
  let checked = 0;
  for (const id of ids) {
    if (checked >= limit) break;
    const item = await readJsonKv(kv, EXAM_EMAIL_ITEM_PREFIX + id);
    if (!item) {
      await updateExamEmailQueue(env, (list) => list.filter((x) => x !== id)).catch(() => null);
      continue;
    }
    const age = Date.now() - Number(item.queuedAt || 0);
    if (age < EXAM_EMAIL_MIN_AGE_MS) continue;
    checked += 1;
    const result = await deliverQueuedExamReportEmail(env, id, { requireResult: age < EXAM_EMAIL_WAIT_FOR_RESULT_MS });
    if (result.ok) sent += 1;
    console.log("[exam-email-sweep]", id, result.recipient || "", result.ok ? "sent" : result.waiting ? "waiting-for-result" : result.skipped || result.error || "failed");
  }
  return { ok: true, sent, checked, queued: ids.length };
}

function json(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// PADDLE SUBSCRIPTION — ieltsmock.org only
// ─────────────────────────────────────────────────────────────────────────────

function isPrimaryTenantRequest(request, env) {
  const tenant = resolveTenantContext(request, env);
  return tenant.isPrimaryTenant;
}

async function getSubscriptionRow(env, email) {
  const res = await supabaseServiceRequest(env, "/rest/v1/user_subscriptions", {
    query: { email: `eq.${email.toLowerCase()}`, select: "*", limit: "1" },
  });
  return (res.ok && Array.isArray(res.data) && res.data.length > 0) ? res.data[0] : null;
}

async function getCreditsRow(env, email) {
  const res = await supabaseServiceRequest(env, "/rest/v1/exam_credits", {
    query: { email: `eq.${email.toLowerCase()}`, select: "*", limit: "1" },
  });
  return (res.ok && Array.isArray(res.data) && res.data.length > 0) ? res.data[0] : null;
}

function subscriptionIsActive(row) {
  if (!row || row.status !== "active") return false;
  if (!row.current_period_end) return true;
  return new Date(row.current_period_end) > new Date();
}

async function handleSubscriptionStatus(request, env) {
  if (!isPrimaryTenantRequest(request, env)) return json(404, { ok: false, error: "Not found." });
  const auth = await authenticateUser(request, env);
  if (!auth.ok) return json(200, { ok: true, plan: "free", active: false, creditsRemaining: 0, expiresAt: null });

  const email = String(auth.user?.email || "").toLowerCase();
  if (!email) return json(200, { ok: true, plan: "free", active: false, creditsRemaining: 0, expiresAt: null });

  const [subRow, credRow] = await Promise.all([
    getSubscriptionRow(env, email),
    getCreditsRow(env, email),
  ]);

  const active = subscriptionIsActive(subRow);
  return json(200, {
    ok: true,
    plan: active ? (subRow?.plan || "free") : "free",
    active,
    creditsRemaining: credRow?.credits_remaining || 0,
    expiresAt: subRow?.current_period_end || null,
  });
}

async function handleConsumeCredit(request, env) {
  if (!isPrimaryTenantRequest(request, env)) return json(404, { ok: false, error: "Not found." });
  if (request.method !== "POST") return json(405, { ok: false, error: "Method not allowed." });
  const auth = await authenticateUser(request, env);
  if (!auth.ok) return json(auth.status, { ok: false, error: auth.error });

  const email = String(auth.user?.email || "").toLowerCase();
  if (!email) return json(400, { ok: false, error: "No email on account." });

  // Check current credits first
  const credRow = await getCreditsRow(env, email);
  if (!credRow || credRow.credits_remaining < 1) {
    return json(403, { ok: false, error: "No exam credits remaining." });
  }

  // Decrement atomically via RPC or a conditional update
  const res = await supabaseServiceRequest(env, "/rest/v1/exam_credits", {
    method: "PATCH",
    query: {
      email: `eq.${email}`,
      credits_remaining: `gt.0`,
      select: "credits_remaining",
    },
    headers: { Prefer: "return=representation" },
    body: {
      credits_remaining: credRow.credits_remaining - 1,
      updated_at: new Date().toISOString(),
    },
  });

  if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) {
    return json(403, { ok: false, error: "No exam credits remaining." });
  }

  return json(200, { ok: true, creditsRemaining: res.data[0].credits_remaining });
}

async function handleCheckout(request, env) {
  if (!isPrimaryTenantRequest(request, env)) return json(404, { ok: false, error: "Not found." });
  if (request.method !== "GET") return json(405, { ok: false, error: "Method not allowed." });

  const paddleApiKey = String(env?.PADDLE_API_KEY || "").trim();
  if (!paddleApiKey) return json(503, { ok: false, error: "Payment system not configured." });

  const auth = await authenticateUser(request, env);
  if (!auth.ok) {
    return json(401, { ok: false, requireLogin: true });
  }

  const url = new URL(request.url);
  const plan = oneLine(url.searchParams.get("plan") || "").toLowerCase();
  const origin = url.origin;

  const priceIdPass   = String(env?.PADDLE_PRICE_ID_PASS   || "").trim();
  const priceIdBundle = String(env?.PADDLE_PRICE_ID_BUNDLE || "").trim();

  let priceId;
  if (plan === "pass")   priceId = priceIdPass;
  if (plan === "bundle") priceId = priceIdBundle;
  if (!priceId) return json(400, { ok: false, error: "Invalid plan. Use ?plan=pass or ?plan=bundle." });

  const email = String(auth.user?.email || "").toLowerCase();

  // Create a Paddle checkout session
  const paddleRes = await fetch("https://sandbox-api.paddle.com/transactions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${paddleApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      items: [{ price_id: priceId, quantity: 1 }],
      customer: { email },
      custom_data: { email, plan },
      checkout: {
        url: `${origin}/subscribe/success/`,
      },
    }),
  });

  const paddleData = await paddleRes.json().catch(() => null);
  const txnId = paddleData?.data?.id;
  if (!paddleRes.ok || !txnId) {
    const paddleErr = paddleData?.error?.detail || paddleData?.error?.code || JSON.stringify(paddleData).slice(0, 300);
    return json(502, { ok: false, error: `Paddle error: ${paddleErr}` });
  }

  return json(200, { ok: true, transactionId: txnId });
}

async function handlePaddleWebhook(request, env) {
  if (!isPrimaryTenantRequest(request, env)) return json(404, { ok: false, error: "Not found." });
  if (request.method !== "POST") return json(405, { ok: false, error: "Method not allowed." });

  const webhookSecret = String(env?.PADDLE_WEBHOOK_SECRET || "").trim();
  const signatureHeader = request.headers.get("paddle-signature") || "";
  const rawBody = await request.text();

  // Verify Paddle webhook signature (HMAC-SHA256)
  if (webhookSecret && signatureHeader) {
    const parts = Object.fromEntries(signatureHeader.split(";").map((p) => p.split("=")));
    const ts = parts.ts || "";
    const h1 = parts.h1 || "";
    const signed = `${ts}:${rawBody}`;
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(webhookSecret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signed));
    const expected = Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("");
    if (expected !== h1) return json(400, { ok: false, error: "Invalid signature." });
  }

  let event;
  try { event = JSON.parse(rawBody); } catch { return json(400, { ok: false, error: "Invalid JSON." }); }

  const eventType = event?.event_type || "";
  const data = event?.data || {};

  if (eventType === "transaction.completed") {
    const customData = data?.custom_data || {};
    const email = oneLine(customData?.email || "").toLowerCase();
    const plan  = oneLine(customData?.plan  || "").toLowerCase();
    const paddleTransactionId = oneLine(data?.id || "");
    const paddleCustomerId    = oneLine(data?.customer_id || "");

    if (!email) return json(200, { ok: true, note: "No email in custom_data, skipped." });

    if (plan === "bundle") {
      const periodEnd = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
      await supabaseServiceRequest(env, "/rest/v1/user_subscriptions", {
        method: "POST",
        query: { on_conflict: "email" },
        headers: { Prefer: "resolution=merge-duplicates" },
        body: {
          email,
          paddle_customer_id: paddleCustomerId,
          paddle_transaction_id: paddleTransactionId,
          plan: "three_month",
          status: "active",
          current_period_end: periodEnd,
          updated_at: new Date().toISOString(),
        },
      });
    }

    if (plan === "pass") {
      // Get current credits and increment
      const credRow = await getCreditsRow(env, email);
      const current = credRow?.credits_remaining || 0;
      await supabaseServiceRequest(env, "/rest/v1/exam_credits", {
        method: "POST",
        query: { on_conflict: "email" },
        headers: { Prefer: "resolution=merge-duplicates" },
        body: {
          email,
          paddle_transaction_id: paddleTransactionId,
          credits_remaining: current + 1,
          updated_at: new Date().toISOString(),
        },
      });
    }
  }

  return json(200, { ok: true });
}
