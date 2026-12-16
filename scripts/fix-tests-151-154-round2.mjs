#!/usr/bin/env node
// Round 2 for imported full exams Test 151 and 152 (found after round 1 was applied, 2026-12-16).
//   151: Listening Q31-40 have no answer boxes (same "(31)" bug as Q1-10); Q29-30 "choose TWO" is a single radio group (Q30 has no input).
//   152: Listening Q23-24 "choose TWO" is a single radio group, and its keys are "B, C" on both questions.
//
//   node scripts/fix-tests-151-154-round2.mjs            DRY RUN (default)
//   node scripts/fix-tests-151-154-round2.mjs --apply    PATCH the two rows
// Needs SUPABASE_SERVICE_ROLE_KEY. Backups go to private/exam-fix-backups/round2-*.json first.
import fs from "node:fs";
import path from "node:path";
import { validateImportedExam } from "../src/importedExams.mjs";

const URL_ = (process.env.SUPABASE_URL || "https://bgujwyknnszwborgbkxq.supabase.co").replace(/\/+$/, "");
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const APPLY = process.argv.includes("--apply");
if (!KEY) { console.error("SUPABASE_SERVICE_ROLE_KEY is not set."); process.exit(1); }
const IDS = { 151: "imp-full-test-151-f7251f4d", 152: "imp-full-test-152-7cc10d2f" };
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const OUT = path.resolve("private/exam-fix-backups");
const GAP = (n) => `<span class="qnum">${n}</span> <input data-lq="${n}" class="l-input ">`;
const log = (t, m) => console.log(`  [${t}] ${m}`);

// Turn "<div class="mcq"><div class="mcq-q"><span qnum=Q>STEM</div> radio labels </div>" into the checkbox group the player
// uses for choose-TWO questions (same markup as Test 153 Q17-18). The player sorts the two ticked letters and marks Q and Q+1.
function radioToChooseTwo(html, q, label) {
  const re = new RegExp(`<div class="mcq"><div class="mcq-q"><span class="qnum">${q}</span>([^<]*)</div>((?:<label class="mcq-opt">.*?</label>)+)</div>`, "s");
  const m = html.match(re);
  if (!m) { log("SKIP", `${label}: radio block for Q${q} not found (already fixed?)`); return html; }
  const boxes = [...m[2].matchAll(/<label class="mcq-opt"><input[^>]*value="([A-O])"[^>]*> [A-O]\) (.*?)<\/label>/gs)];
  if (boxes.length < 4) { log("SKIP", `${label}: found only ${boxes.length} options`); return html; }
  const out = boxes.map(([, L, text]) => `<label class="mcq-opt" for="lq${q}${L}"><input id="lq${q}${L}" name="lq${q}group" type="checkbox" data-lq-check="${q}" data-lq-count="2" value="${L}" autocomplete="off"> ${L}) ${text}</label>`).join("");
  log("ok", `${label}: Q${q}-${q + 1} now a two-answer checkbox group (${boxes.length} options)`);
  return html.replace(re, out);
}
const rep = (t, a, b, label) => { const n = t.split(a).length - 1; if (n !== 1) { log("SKIP", `${label}: expected 1 match of ${JSON.stringify(a.slice(0, 50))}, found ${n}`); return t; } log("ok", label); return t.replace(a, b); };

const FIX = {
  151: (row) => {
    const L = row.content.listening;
    const cut = L.html.indexOf('id="listenSec4"');
    let sec4 = L.html.slice(cut);
    const n = (sec4.match(/<strong>\(\d{2}\)\s*<\/strong>/g) || []).length;
    if (n === 10) { sec4 = sec4.replace(/<strong>\((\d{2})\)\s*<\/strong>\s*/g, (_, q) => `${GAP(q)} `); log("ok", "Listening Q31-40: answer boxes added (10x)"); }
    else log("SKIP", `Listening Q31-40: expected 10 "(nn)" markers, found ${n}`);
    let h = L.html.slice(0, cut) + sec4;
    h = radioToChooseTwo(h, 29, "Listening Q29-30");
    h = rep(h, "Choose <strong>TWO</strong> letter, A-E.", "Choose <strong>TWO</strong> letters A-E.", "Listening Q29-30 instruction wording");
    L.html = h;
  },
  152: (row) => {
    const L = row.content.listening;
    let h = radioToChooseTwo(L.html, 23, "Listening Q23-24");
    h = rep(h, "Choose <strong>TWO</strong> letter A-E.</div>", "Choose <strong>TWO</strong> letters A-E.<br>What are Cathy and Graham’s <strong>TWO</strong> reasons for choosing the novelist Charles Dickens?</div>", "Listening Q23-24 instruction + stem");
    L.html = h;
    const ak = row.answer_keys.listening;
    log("ok", `Listening keys Q23/Q24: ${JSON.stringify([ak["23"], ak["24"]])} -> ["B","C"] (the player sorts the two ticked letters)`);
    ak["23"] = "B"; ak["24"] = "C";
  },
};

fs.mkdirSync(OUT, { recursive: true });
console.log(APPLY ? "APPLY mode.\n" : "DRY RUN: nothing is changed.\n");
for (const t of Object.keys(FIX)) {
  console.log(`Test ${t}`);
  const r = await fetch(`${URL_}/rest/v1/imported_exams?test_id=eq.${IDS[t]}&select=*`, { headers: H });
  const [row] = await r.json();
  fs.writeFileSync(path.join(OUT, `round2-${t}.original.json`), JSON.stringify(row, null, 2));
  const next = structuredClone(row);
  FIX[t](next);
  const v = validateImportedExam({ skill: "full", title: next.title, content: next.content, answerKeys: next.answer_keys, expectedQuestions: 40 });
  console.log(`  validation: ok=${v.ok} answers=${v.answerCount} errors=${JSON.stringify(v.errors)}`);
  fs.writeFileSync(path.join(OUT, `round2-${t}.patched.json`), JSON.stringify(next, null, 2));
  if (!v.ok || !APPLY) continue;
  next.validation = { ...(row.validation || {}), ok: v.ok, errors: v.errors, warnings: v.warnings, answerCount: v.answerCount };
  const res = await fetch(`${URL_}/rest/v1/imported_exams?test_id=eq.${IDS[t]}`, {
    method: "PATCH", headers: { ...H, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ content: next.content, answer_keys: next.answer_keys, validation: next.validation }),
  });
  console.log(res.ok ? `  APPLIED to ${IDS[t]}` : `  PATCH FAILED ${res.status} ${await res.text()}`);
}
