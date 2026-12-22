#!/usr/bin/env node
// Round 5 for imported full exams Test 151-154 (Cambridge 15 Tests 1-4), from a group-by-group comparison with the
// engnovate originals on 2026-12-22:
//   * Listening question stems / instructions that were never imported (152 Q25-30, 153 Q27-30, 154 Q17-18, Q19-20, Q25-30)
//   * 151 Reading Q1-4: the notes' last line "the tree has yellow flowers and fruit" was dropped
//   * Listening group subtitles and table headings that were dropped, and question / notes wording that differs
//   * Reading passage typos from PDF text extraction (3 Ion -> 3 km, Tn -> In, '1 -> 'I, Gorina -> Corina, ...)
// Answer options were compared too and all match; answer keys are not touched.
//
//   node scripts/fix-tests-151-154-round5.mjs            DRY RUN (default)
//   node scripts/fix-tests-151-154-round5.mjs --apply    PATCH the rows
// Needs SUPABASE_SERVICE_ROLE_KEY. Backups go to private/exam-fix-backups/round5-*.original.json first.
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
const rep = (t, a, b, label) => {
  const n = t.split(a).length - 1;
  if (n !== 1) { log("SKIP", `${label}: expected 1 match of ${JSON.stringify(a.slice(0, 60))}, found ${n}`); return t; }
  log("ok", label);
  return t.replace(a, b);
};
const title = (range) => `<div class="listen-card-title">Questions ${range}</div>`;
const inst = (html) => `<div class="listen-inst">${html}</div>`;
const twoLetters = `<div class="listen-inst">Choose <strong>TWO</strong> letters A-E.</div>`;
const abc = (comma) => `<div class="listen-inst">Choose the correct letter A, B${comma ? "," : ""} or C.</div>`;
const heading = (text) => `<div class="listen-inst"><strong>${text}</strong></div>`;
// Text fixes inside a reading passage: each must match exactly once across the parts.
function passageFix(row, a, b, label) {
  const parts = row.content.reading.parts;
  const hits = parts.filter((p) => String(p.passageText || "").includes(a));
  const count = parts.reduce((n, p) => n + (String(p.passageText || "").split(a).length - 1), 0);
  if (count !== 1) return log("SKIP", `${label}: expected 1 match of ${JSON.stringify(a)}, found ${count}`);
  hits[0].passageText = hits[0].passageText.replace(a, b);
  log("ok", label);
}

const FIX = {
  151: (row) => {
    const parts = row.content.reading.parts;
    const block = parts[0].blocks.find((b) => b.title === "Questions 1-4");
    if (!block) return log("SKIP", "Reading Q1-4 block not found");
    if (block.inlineSections) return log("SKIP", "Reading Q1-4 already uses notes lines (already fixed?)");
    block.instructions = ["Complete the notes below.", "Choose ONE WORD ONLY from the passage for each answer."];
    block.items = [{ q: 1 }, { q: 2 }, { q: 3 }, { q: 4 }];
    block.inlineSections = [{
      heading: "The nutmeg tree and fruit",
      lines: [
        { bullet: true, segments: ["the leaves of the tree are ", { q: 1 }, " in shape"] },
        { bullet: true, segments: ["the ", { q: 2 }, " surrounds the fruit and breaks open when the fruit is ripe"] },
        { bullet: true, segments: ["the ", { q: 3 }, " is used to produce the spice nutmeg"] },
        { bullet: true, segments: ["the covering known as the aril is used to produce ", { q: 4 }] },
        { bullet: true, segments: ["the tree has yellow flowers and fruit"] },
      ],
    }];
    log("ok", "Reading Q1-4: notes laid out as on the original, with the missing last line");
    passageFix(row, "only 3 Ion long", "only 3 km long", "Reading passage 1: \"3 Ion long\" -> \"3 km long\"");
    const L = row.content.listening;
    let h = L.html;
    h = rep(h, title("11-14") + abc(true), title("11-14") + abc(true) + heading("Matthews Island Holidays"), "Listening Q11-14 subtitle");
    h = rep(h, "before traveling to the Isle of Man?", "before travelling to the Isle of Man?", "Listening Q12 wording");
    h = rep(h, "included in the price of holiday?", "included in the price of the holiday?", "Listening Q13 wording");
    h = rep(h, "train to Laxey; train to <span class=\"qnum\">17</span>", "train to Laxey; train to the <span class=\"qnum\">17</span>", "Listening Q17 wording");
    h = rep(h, "the personality traits of a child is likely", "the personality traits a child is likely", "Listening Q21-26 question wording");
    h = rep(h, "<b>F</b> cooperative", "<b>F</b> co-operative", "Listening Q21-26 option F spelling");
    L.html = h;
  },
  152: (row) => {
    const L = row.content.listening;
    let h = L.html;
    h = rep(h, title("25-30"), title("25-30") + inst("What topic do Cathy and Graham choose to illustrate with each novel?<br>Choose <strong>SIX</strong> answers from the box and write the correct letter, <strong>A-H</strong>, next to Questions 25-30.") + heading("Topics"), "Listening Q25-30 question + instruction");
    h = rep(h, "<div class=\"note-row\">The Pickwick Papers", heading("Novels by Dickens") + "<div class=\"note-row\">The Pickwick Papers", "Listening Q25-30 heading \"Novels by Dickens\"");
    h = rep(h, title("11-14") + abc(true), title("11-14") + abc(true) + heading("Minster Park"), "Listening Q11-14 subtitle");
    h = rep(h, "See the festival organisers’", "See the festival organiser’s", "Listening Q10 wording");
    h = rep(h, "organised by farmer’s associations", "organised by farmers’ associations", "Listening Q32 wording");
    h = rep(h, "• Fenced areas were created to keep animals away from crops", "• Fenced areas created to keep animals away from crops", "Listening notes wording (fenced areas)");
    h = rep(h, "> for the suitable crops", "> for suitable crops", "Listening Q34 wording");
    L.html = h;
    passageFix(row, "a form of ‘‘genetic rescue”", "a form of “genetic rescue”", "Reading passage 1: doubled quote mark before \"genetic rescue\"");
    const q27 = row.content.reading.parts.flatMap((p) => p.blocks || []).flatMap((b) => b.items || []).find((it) => it.q === 27 && typeof it.text === "string");
    if (q27 && q27.text.includes("in the first paragraph,")) { q27.text = q27.text.replace("in the first paragraph,", "in the first paragraphs,"); log("ok", "Reading Q27 wording"); }
    else log("SKIP", "Reading Q27 wording not found");
  },
  153: (row) => {
    const L = row.content.listening;
    let h = L.html;
    h = rep(h, title("27-30"), title("27-30") + inst("What does Hazel decide to do about each of the following types of articles?<br>Write the correct letter, <strong>A</strong>, <strong>B</strong> or <strong>C</strong>, next to Questions 27-30."), "Listening Q27-30 question + instruction");
    h = rep(h, "<div class=\"note-row\">national news item", heading("Types of articles") + "<div class=\"note-row\">national news item", "Listening Q27-30 heading \"Types of articles\"");
    h = rep(h, "• Very organized and", "• Very organised and", "Listening Q7 spelling");
    L.html = h;
    passageFix(row, "a cast of a Mayan”‘ sculpture", "a cast of a Mayan* sculpture", "Reading passage 1: \"Mayan”‘\" -> \"Mayan*\"");
    passageFix(row, "Tn 1942, he returned", "In 1942, he returned", "Reading passage 1: \"Tn 1942\" -> \"In 1942\"");
    passageFix(row, "‘1 was confronted", "‘I was confronted", "Reading passage 2: \"‘1 was\" -> \"‘I was\"");
    passageFix(row, "‘It might be what we find", "‘It might be that what we find", "Reading passage 3: missing word \"that\"");
  },
  154: (row) => {
    const L = row.content.listening;
    let h = L.html;
    h = rep(h, title("17-18") + twoLetters, title("17-18") + inst("Choose <strong>TWO</strong> letters A-E.<br>What does the speaker say about the adventure playground?"), "Listening Q17-18 question");
    h = rep(h, title("19-20") + twoLetters, title("19-20") + inst("Choose <strong>TWO</strong> letters A-E.<br>What does the speaker say about the glass houses?"), "Listening Q19-20 question");
    h = rep(h, title("25-30"), title("25-30") + inst("Who is going to do research into each topic?<br>Write the correct letter, <strong>A</strong>, <strong>B</strong> or <strong>C</strong>, next to Questions 25-30.") + heading("People"), "Listening Q25-30 question + instruction");
    h = rep(h, "<div class=\"note-row\">the goods that are refrigerated", heading("Topics") + "<div class=\"note-row\">the goods that are refrigerated", "Listening Q25-30 heading \"Topics\"");
    h = rep(h, title("21-24") + abc(false), title("21-24") + abc(false) + heading("Presentation about refrigeration"), "Listening Q21-24 subtitle");
    L.html = h;
    passageFix(row, "’ Gorina says.", "’ Corina says.", "Reading passage 2: \"Gorina\" -> \"Corina\"");
  },
};

fs.mkdirSync(OUT, { recursive: true });
console.log(APPLY ? "APPLY mode.\n" : "DRY RUN: nothing is changed.\n");
for (const t of Object.keys(FIX)) {
  console.log(`Test ${t}`);
  const [row] = await (await fetch(`${URL_}/rest/v1/imported_exams?test_id=eq.${IDS[t]}&select=*`, { headers: H })).json();
  fs.writeFileSync(path.join(OUT, `round5-${t}.original.json`), JSON.stringify(row, null, 2));
  const next = structuredClone(row);
  FIX[t](next);
  const v = validateImportedExam({ skill: "full", title: next.title, content: next.content, answerKeys: next.answer_keys, expectedQuestions: 40 });
  console.log(`  validation: ok=${v.ok} answers=${v.answerCount} errors=${JSON.stringify(v.errors)}`);
  fs.writeFileSync(path.join(OUT, `round5-${t}.patched.json`), JSON.stringify(next, null, 2));
  if (!v.ok || !APPLY) continue;
  next.validation = { ...(row.validation || {}), ok: v.ok, errors: v.errors, warnings: v.warnings, answerCount: v.answerCount };
  const res = await fetch(`${URL_}/rest/v1/imported_exams?test_id=eq.${IDS[t]}`, {
    method: "PATCH", headers: { ...H, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ content: next.content, validation: next.validation }),
  });
  console.log(res.ok ? `  APPLIED to ${IDS[t]}` : `  PATCH FAILED ${res.status} ${await res.text()}`);
}
