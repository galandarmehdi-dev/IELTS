#!/usr/bin/env node
// Round 3 for imported full exams Test 151-154 (cosmetics found in the 2026-12-16 student walkthrough):
//   * Listening sub-bullets showing a literal "o" instead of a bullet (151 Sec 4, 152, 154)
//   * Reading passage titles starting in lower case, and a stray "Reading Passage N" line above some passage titles
//
//   node scripts/fix-tests-151-154-round3.mjs            DRY RUN (default)
//   node scripts/fix-tests-151-154-round3.mjs --apply    PATCH the rows
// Needs SUPABASE_SERVICE_ROLE_KEY. Backups go to private/exam-fix-backups/round3-*.original.json first.
import fs from "node:fs";
import path from "node:path";
import { validateImportedExam } from "../src/importedExams.mjs";

const URL_ = (process.env.SUPABASE_URL || "https://bgujwyknnszwborgbkxq.supabase.co").replace(/\/+$/, "");
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const APPLY = process.argv.includes("--apply");
if (!KEY) { console.error("SUPABASE_SERVICE_ROLE_KEY is not set."); process.exit(1); }
const IDS = { 151: "imp-full-test-151-f7251f4d", 152: "imp-full-test-152-7cc10d2f", 153: "imp-full-test-153-c3fb3fea", 154: "imp-full-test-154-2b0ebec3" };
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const OUT = path.resolve("private/exam-fix-backups");
const log = (t, m) => console.log(`  [${t}] ${m}`);
const BULLET = "◦";

function fixBullets(row) {
  const L = row.content.listening;
  const n = (L.html.match(/<div class="note-row">o /g) || []).length;
  L.html = L.html.replace(/<div class="note-row">o /g, `<div class="note-row">${BULLET} `);
  log(n ? "ok" : "info", `Listening: ${n} stray "o" bullet(s) -> "${BULLET}"`);
}
function fixTitles(row) {
  row.content.reading.parts.forEach((p, i) => {
    const before = p.passageText.split("\n")[0];
    let t = p.passageText.replace(/^Reading Passage \d\s*\n\s*\n/, "");
    const lines = t.split("\n");
    lines[0] = lines[0].replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/\bcanary islands\b/, "Canary Islands");
    p.passageText = lines.join("\n");
    const after = p.passageText.split("\n")[0];
    if (p.passageText !== t || t !== row.content.reading.parts[i].passageText || before !== after) log("ok", `Reading passage ${i + 1} title: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    else log("info", `Reading passage ${i + 1} title unchanged: ${JSON.stringify(after)}`);
  });
}

fs.mkdirSync(OUT, { recursive: true });
console.log(APPLY ? "APPLY mode.\n" : "DRY RUN: nothing is changed.\n");
for (const t of Object.keys(IDS)) {
  console.log(`Test ${t}`);
  const [row] = await (await fetch(`${URL_}/rest/v1/imported_exams?test_id=eq.${IDS[t]}&select=*`, { headers: H })).json();
  fs.writeFileSync(path.join(OUT, `round3-${t}.original.json`), JSON.stringify(row, null, 2));
  const next = structuredClone(row);
  fixBullets(next);
  fixTitles(next);
  const v = validateImportedExam({ skill: "full", title: next.title, content: next.content, answerKeys: next.answer_keys, expectedQuestions: 40 });
  console.log(`  validation: ok=${v.ok} answers=${v.answerCount} errors=${JSON.stringify(v.errors)}`);
  fs.writeFileSync(path.join(OUT, `round3-${t}.patched.json`), JSON.stringify(next, null, 2));
  if (!v.ok || !APPLY) continue;
  next.validation = { ...(row.validation || {}), ok: v.ok, errors: v.errors, warnings: v.warnings, answerCount: v.answerCount };
  const res = await fetch(`${URL_}/rest/v1/imported_exams?test_id=eq.${IDS[t]}`, {
    method: "PATCH", headers: { ...H, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ content: next.content, validation: next.validation }),
  });
  console.log(res.ok ? `  APPLIED to ${IDS[t]}` : `  PATCH FAILED ${res.status} ${await res.text()}`);
}
