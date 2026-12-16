#!/usr/bin/env node
// Round 4: choose-TWO pairs in Tests 151-154 get ONE shared key ("C / D" on both questions) so they mark in any order,
// like the built-in tests and Tests 203/204 (see docs/CONTENT-AUDIT-2026-11-26.md section 2).
//   node scripts/fix-tests-151-154-round4.mjs            DRY RUN
//   node scripts/fix-tests-151-154-round4.mjs --apply    PATCH answer_keys
import fs from "node:fs";
import path from "node:path";
import { validateImportedExam } from "../src/importedExams.mjs";
import { findAnswerGroups } from "../src/grading.mjs";

const URL_ = (process.env.SUPABASE_URL || "https://bgujwyknnszwborgbkxq.supabase.co").replace(/\/+$/, "");
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const APPLY = process.argv.includes("--apply");
if (!KEY) { console.error("SUPABASE_SERVICE_ROLE_KEY is not set."); process.exit(1); }
const IDS = { 151: "imp-full-test-151-f7251f4d", 152: "imp-full-test-152-7cc10d2f", 153: "imp-full-test-153-c3fb3fea", 154: "imp-full-test-154-2b0ebec3" };
const PAIRS = { 151: { listening: [[29, 30]], reading: [[23, 24], [25, 26]] }, 152: { listening: [[21, 22], [23, 24]] }, 153: { listening: [[17, 18], [19, 20]] }, 154: { listening: [[17, 18], [19, 20]] } };
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const OUT = path.resolve("private/exam-fix-backups");
fs.mkdirSync(OUT, { recursive: true });
console.log(APPLY ? "APPLY mode.\n" : "DRY RUN: nothing is changed.\n");
for (const t of Object.keys(IDS)) {
  console.log(`Test ${t}`);
  const [row] = await (await fetch(`${URL_}/rest/v1/imported_exams?test_id=eq.${IDS[t]}&select=*`, { headers: H })).json();
  fs.writeFileSync(path.join(OUT, `round4-${t}.original.json`), JSON.stringify(row, null, 2));
  const next = structuredClone(row);
  for (const [section, pairs] of Object.entries(PAIRS[t])) {
    const ak = next.answer_keys[section];
    for (const pair of pairs) {
      const letters = [...new Set(pair.flatMap((q) => String(ak[q]).split(/[,/]/).map((x) => x.trim().toUpperCase()).filter(Boolean)))].sort();
      if (letters.length !== pair.length || !letters.every((l) => /^[A-O]$/.test(l))) { console.log(`  [SKIP] ${section} Q${pair.join("-")}: unexpected keys ${JSON.stringify(pair.map((q) => ak[q]))}`); continue; }
      const shared = letters.join(" / ");
      console.log(`  [ok] ${section} Q${pair.join("-")}: ${JSON.stringify(pair.map((q) => ak[q]))} -> "${shared}" on both`);
      pair.forEach((q) => { ak[q] = shared; });
    }
    const groups = findAnswerGroups(ak).map((g) => g.questions.join("-"));
    console.log(`  ${section} groups recognised by the marking engine: ${groups.join(", ") || "none"}`);
  }
  const v = validateImportedExam({ skill: "full", title: next.title, content: next.content, answerKeys: next.answer_keys, expectedQuestions: 40 });
  console.log(`  validation: ok=${v.ok} answers=${v.answerCount} errors=${JSON.stringify(v.errors)}`);
  fs.writeFileSync(path.join(OUT, `round4-${t}.patched.json`), JSON.stringify(next, null, 2));
  if (!v.ok || !APPLY) continue;
  const res = await fetch(`${URL_}/rest/v1/imported_exams?test_id=eq.${IDS[t]}`, { method: "PATCH", headers: { ...H, "Content-Type": "application/json", Prefer: "return=minimal" }, body: JSON.stringify({ answer_keys: next.answer_keys }) });
  console.log(res.ok ? `  APPLIED to ${IDS[t]}` : `  PATCH FAILED ${res.status} ${await res.text()}`);
}
