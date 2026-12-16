#!/usr/bin/env node
// Fixes for imported full exams Test 151-154 (Cambridge 15 Academic 1-4), found in the 2026-12-16 review.
//
//   node scripts/fix-tests-151-154.mjs            DRY RUN (default): reads live rows, writes backups + patched copies, changes nothing
//   node scripts/fix-tests-151-154.mjs --apply    uploads the two map images, then PATCHes the 4 rows
//   node scripts/fix-tests-151-154.mjs --only=154 limit to one test (151|152|153|154)
//
// Needs SUPABASE_SERVICE_ROLE_KEY in the environment. SUPABASE_URL defaults to the project in wrangler.jsonc.
// Backups of the untouched rows go to private/exam-fix-backups/ first (that folder holds student-facing exam data only).
// Every text replacement states how many matches it expects; a mismatch is reported and that one edit is skipped.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { validateImportedExam } from "../src/importedExams.mjs";

const URL_ = (process.env.SUPABASE_URL || "https://bgujwyknnszwborgbkxq.supabase.co").replace(/\/+$/, "");
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const APPLY = process.argv.includes("--apply");
const ONLY = (process.argv.find((a) => a.startsWith("--only=")) || "").slice(7);
if (!KEY) { console.error("SUPABASE_SERVICE_ROLE_KEY is not set."); process.exit(1); }

const IDS = {
  151: "imp-full-test-151-f7251f4d",
  152: "imp-full-test-152-7cc10d2f",
  153: "imp-full-test-153-c3fb3fea",
  154: "imp-full-test-154-2b0ebec3",
};
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const OUT = path.resolve("private/exam-fix-backups");
const GAP = (n) => `<span class="qnum">${n}</span> <input data-lq="${n}" class="l-input ">`;
const report = [];
const log = (t, msg) => { report.push(`  [${t}] ${msg}`); console.log(`  [${t}] ${msg}`); };

// ---- small helpers -------------------------------------------------------
function replaceExact(text, find, repl, expect, label) {
  const n = text.split(find).length - 1;
  if (n !== expect) { log("SKIP", `${label}: expected ${expect} match(es) of ${JSON.stringify(find.slice(0, 50))}, found ${n}`); return text; }
  log("ok", `${label} (${n}x)`);
  return text.split(find).join(repl);
}
function replaceRe(text, re, repl, expect, label) {
  const n = (text.match(re) || []).length;
  if (n !== expect) { log("SKIP", `${label}: expected ${expect} match(es) of ${re}, found ${n}`); return text; }
  log("ok", `${label} (${n}x)`);
  return text.replace(re, repl);
}
const stripIn = (html, label) => {
  const n = (html.match(/⟦IN⟧/g) || []).length;
  log(n ? "ok" : "info", `${label}: removed ${n} stray ⟦IN⟧ marker(s)`);
  return html.replace(/\s*⟦IN⟧/g, "");
};
async function getRow(id) {
  const r = await fetch(`${URL_}/rest/v1/imported_exams?test_id=eq.${id}&select=*`, { headers: H });
  const rows = await r.json();
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error(`Row ${id} not found (${JSON.stringify(rows).slice(0, 120)})`);
  return rows[0];
}
// Copy a hot-linked image into our own storage so it cannot disappear; returns the new public URL.
async function mirrorImage(srcUrl) {
  const res = await fetch(srcUrl);
  if (!res.ok) throw new Error(`Download failed ${res.status} ${srcUrl}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!APPLY) return { url: `${URL_}/storage/v1/object/public/exam-media/ieltsmock/<new-uuid>.png`, bytes: bytes.length, dry: true };
  const name = `ieltsmock/${crypto.randomUUID()}.png`;
  const up = await fetch(`${URL_}/storage/v1/object/exam-media/${name}`, { method: "POST", headers: { ...H, "Content-Type": "image/png", "x-upsert": "false" }, body: bytes });
  if (!up.ok) throw new Error(`Upload failed ${up.status} ${await up.text()}`);
  return { url: `${URL_}/storage/v1/object/public/exam-media/${name}`, bytes: bytes.length };
}

// ---- per-test fixes ---------------------------------------------------------
const FIX = {
  151: async (row) => {
    const L = row.content.listening;
    // Q1-10: the answer boxes were lost, only "(1)".."(10)" was left in the notes.
    const cut = L.html.indexOf('id="listenSec2"');
    let sec1 = L.html.slice(0, cut);
    const gaps = (sec1.match(/<strong>\((\d{1,2})\)<\/strong>/g) || []).length;
    if (gaps === 10) { sec1 = sec1.replace(/<strong>\((\d{1,2})\)<\/strong>\s*/g, (_, n) => `${GAP(n)} `); log("ok", "Listening Q1-10: answer boxes added (10x)"); }
    else log("SKIP", `Listening Q1-10: expected 10 "(n)" markers in section 1, found ${gaps}`);
    let h = sec1 + L.html.slice(cut);
    h = replaceExact(h, "not 1979", "not 979", 1, "Listening Q16 note: 1979 -> 979");
    h = replaceExact(h, "Castledtwn", "Castletown", 1, "Listening Q20 note: Castledtwn -> Castletown");
    h = replaceExact(h, "<td>lease the island", "<td>Leave the island", 1, "Listening Day 6 note: lease -> Leave");
    h = replaceExact(h, "Willian Jackson", "William Jackson", 1, "Listening: Willian -> William");
    h = replaceExact(h, "family side", "family size", 1, "Listening Q27 stem: side -> size");
    L.html = h;
    const p = row.content.reading.parts[0];
    p.passageText = replaceExact(p.passageText, "about 2cm across", "about 2 cm across", 1, "Reading passage 1: 2cm -> 2 cm");
  },

  152: async (row) => {
    const L = row.content.listening;
    const audio = "https://bgujwyknnszwborgbkxq.supabase.co/storage/v1/object/public/exam-media/ieltsmock/cab895c4-9e9f-42a1-aebd-5fc5ef949733.mp3";
    // The recording was uploaded into the map-image slot, and the real audio link (/wp-content/...182_we.mp3) is a 404.
    const old = L.audioSrc;
    L.audioSrc = audio;
    log("ok", `Listening audio: ${old} -> uploaded MP3 (21 MB). CHECK it is the Test 152 recording before applying.`);
    const map = await mirrorImage("https://practicepteonline.com/wp-content/uploads/2024/09/lis-test-182.png");
    L.html = replaceExact(L.html, `<img src="${audio}"`, `<img src="${map.url}"`, 1, `Listening Q15-20 map: MP3 -> image copy (${map.bytes} bytes)`);
    L.html = replaceExact(L.html, "A) 203<", "A) 2013<", 1, "Listening Q14 option: 203 -> 2013");
    L.html = replaceExact(L.html, "well know now", "well known now", 1, "Listening Q23 option: know -> known");
    L.html = replaceExact(L.html, "Dicken’s travels", "Dickens’s travels", 1, "Listening Q25-30 option: Dicken’s -> Dickens’s");
    L.html = stripIn(L.html, "Listening");
    const p = row.content.reading.parts[0];
    p.passageText = replaceExact(p.passageText, "purpose-built street cafes", "purpose-built street cafés", 1, "Reading passage 1: cafes -> cafés");
    p.passageText = replaceExact(p.passageText, "other experiences of the city", "other experience of the city", 1, "Reading passage 1: experiences -> experience");
    row.media = (row.media || []).map((m) => (m.kind === "audio" ? { ...m, original: audio, clean: audio, resolved: audio, status: "unchecked" } : m));
  },

  153: async (row) => {
    const L = row.content.listening;
    L.html = stripIn(L.html, "Listening");
    const r = row.content.reading.parts;
    r[0].passageText = replaceExact(r[0].passageText, "movement in modem art", "movement in modern art", 1, "Reading passage 1: modem -> modern");
    // A timeline caption from passage 1 ended up at the top of passage 2.
    r[1].passageText = replaceExact(r[1].passageText, "1950s\n\n• Moore’s series of bronze figures marks a further change in his style\n\n", "", 1, "Reading passage 2: stray Moore caption removed");
  },

  154: async (row) => {
    const L = row.content.listening;
    L.html = replaceExact(L.html, "Cost of ticket: (5) £ ⟦IN⟧", `Cost of ticket: £ ${GAP(5)}`, 1, "Listening Q5: answer box added");
    L.html = stripIn(L.html, "Listening");
    L.html = replaceExact(L.html, "good value of money", "good value for money", 1, "Listening Q24 option: of -> for");
    L.html = replaceExact(L.html, "In connection with modern refrigeration both", "In connection with modern refrigerators both", 1, "Listening Q23 stem: refrigeration -> refrigerators");
    const hot = "https://practicepteonline.com/wp-content/uploads/2024/09/lis-test-184.png";
    const map = await mirrorImage(hot);
    L.html = replaceExact(L.html, `<img src="${hot}"`, `<img src="${map.url}"`, 1, `Listening Q11-16 map: hot-link -> own copy (${map.bytes} bytes)`);
    row.media = (row.media || []).map((m) => ((m.original || "").includes("lis-test-184") ? { ...m, resolved: map.url, status: "unchecked" } : m));

    // Reading: the Q6-8 table was split off as a fake "passage 2", which also carried Q9-13.
    const parts = row.content.reading.parts;
    const fake = parts[1];
    if (parts.length === 4 && /traditional uses of the huarango tree/i.test(fake.passageText || "") && (fake.passageText || "").length < 400 && fake.blocks.length === 1 && fake.blocks[0].title === "Questions 9-13") {
      const gaps = parts[0].blocks.findIndex((b) => b.title === "Questions 6-8");
      parts[0].blocks[gaps] = {
        type: "sentenceGaps",
        title: "Questions 6-8",
        instructions: ["Complete the table below.", "Choose NO MORE THAN TWO WORDS from the passage for each answer.", "Traditional uses of the huarango tree"],
        items: [
          { q: 6, text: "Fuel – part of the tree:", tail: "" },
          { q: 7, text: "Medicine – part of the tree: leaves and", tail: "" },
          { q: 8, text: "Construction – part of the tree:", tail: "" },
        ],
      };
      parts[0].blocks.push(fake.blocks[0]);
      row.content.reading.parts = [parts[0], { ...parts[2], id: "part2" }, { ...parts[3], id: "part3" }];
      log("ok", "Reading: fake passage 2 removed; Q6-8 table items and Q9-13 now belong to passage 1; 3 passages remain");
    } else log("SKIP", "Reading restructure: part layout is not the expected broken one (already fixed?)");
    const p = row.content.reading.parts[0];
    p.passageText = replaceExact(p.passageText, "rumiing", "running", 1, "Reading passage 1: rumiing -> running");
    p.passageText = replaceRe(p.passageText, /\b(Lower|Middle|of) lea\b/g, "$1 Ica", 6, "Reading passage 1: Lea -> Ica");
    const ak = row.answer_keys.reading;
    const before = JSON.stringify({ 6: ak["6"], 7: ak["7"], 8: ak["8"] });
    ak["6"] = "branches / its branches / the branches / huarango branches";
    ak["7"] = "bark / its bark / the bark / huarango bark";
    ak["8"] = "trunk / its trunk / the trunk / huarango trunk";
    log("ok", `Reading keys Q6-8 set to the official answers (was ${before})`);
  },
};

// ---- run --------------------------------------------------------------------
fs.mkdirSync(OUT, { recursive: true });
console.log(APPLY ? "APPLY mode: rows will be changed.\n" : "DRY RUN: nothing is changed.\n");
const tests = Object.keys(FIX).filter((t) => !ONLY || t === ONLY);
for (const t of tests) {
  console.log(`Test ${t}`);
  const row = await getRow(IDS[t]);
  fs.writeFileSync(path.join(OUT, `${t}.original.json`), JSON.stringify(row, null, 2));
  const next = structuredClone(row);
  await FIX[t](next);
  const v = validateImportedExam({ skill: "full", title: next.title, content: next.content, answerKeys: next.answer_keys, expectedQuestions: 40 });
  console.log(`  validation: ok=${v.ok} answers=${v.answerCount} errors=${JSON.stringify(v.errors)} warnings=${JSON.stringify(v.warnings)}`);
  if (!v.ok) { console.log("  Validation FAILED: this test will not be applied."); continue; }
  next.validation = { ...(row.validation || {}), ok: v.ok, errors: v.errors, warnings: v.warnings, answerCount: v.answerCount };
  fs.writeFileSync(path.join(OUT, `${t}.patched.json`), JSON.stringify(next, null, 2));
  if (!APPLY) continue;
  const res = await fetch(`${URL_}/rest/v1/imported_exams?test_id=eq.${IDS[t]}`, {
    method: "PATCH",
    headers: { ...H, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ content: next.content, answer_keys: next.answer_keys, media: next.media, validation: next.validation }),
  });
  console.log(res.ok ? `  APPLIED to ${IDS[t]}` : `  PATCH FAILED ${res.status} ${await res.text()}`);
}
console.log(`\nBackups and patched copies: ${OUT}`);
if (APPLY) console.log("The site caches published imported exams for a short time; hard-refresh or wait a few minutes before checking.");
