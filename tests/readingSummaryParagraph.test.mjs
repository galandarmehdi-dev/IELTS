import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

// Pulls renderSentenceGapsBlock out of the Reading engine and runs it against a tiny DOM, so the layout rule is tested
// without booting the whole player: summaries flow as ONE paragraph, notes/sentences stay as separate lines.
const src = readFileSync(new URL("../assets/js/engines/readingEngine.js", import.meta.url), "utf8");
const start = src.indexOf("function renderSentenceGapsBlock");
const end = src.indexOf("function resolveTFNGChoices");
assert.ok(start > 0 && end > start, "renderSentenceGapsBlock not found");
const fnSource = src.slice(start, end);

function render(cfg) {
  const dom = new JSDOM("<body></body>");
  const document = dom.window.document;
  const saved = {};
  const make = new Function("document", "renderPanel", "saveAnswers", "hasSubmittedReading", `${fnSource}; return renderSentenceGapsBlock;`);
  const renderPanel = (title, instructions) => {
    const panel = document.createElement("div");
    panel.className = "panel";
    panel.dataset.title = title;
    return panel;
  };
  const fn = make(document, renderPanel, (a) => Object.assign(saved, a), false);
  const answers = {};
  return { panel: fn(cfg, answers), answers, saved };
}

const summary = {
  title: "Questions 7-13",
  instructions: ["Complete the summary below. Choose ONE WORD ONLY from the passage for each answer.", "Guard rails"],
  items: [
    { q: 7, text: "Guard rails were introduced on British roads to improve the" },
    { q: 8, text: "of pedestrians, while ensuring that the movement of" },
    { q: 9, text: "is not disrupted.", tail: "That is the aim." },
  ],
};

test("summary completion renders as one flowing paragraph with inline gaps", () => {
  const { panel } = render(summary);
  assert.equal(panel.querySelectorAll(".sentenceRow").length, 0, "no separate rows");
  const para = panel.querySelector("[data-reading-flow]");
  assert.ok(para, "one paragraph element");
  assert.equal(para.querySelectorAll("input").length, 3);
  assert.match(para.textContent.replace(/\s+/g, " "), /improve the 7 .*of pedestrians, while ensuring that the movement of 8 .*is not disrupted\. 9 .*That is the aim\./);
  assert.deepEqual([...panel.querySelectorAll("[data-reading-question-host]")].map((e) => e.dataset.readingQuestionHost), ["7", "8", "9"]);
});

test("typing in a flowing gap saves the answer", () => {
  const { panel, answers, saved } = render(summary);
  const input = panel.querySelector('input[data-reading-q="8"]');
  input.value = "traffic";
  input.dispatchEvent(new input.ownerDocument.defaultView.Event("input"));
  assert.equal(answers[8], "traffic");
  assert.equal(saved[8], "traffic");
});

test("notes and sentence completion keep separate lines", () => {
  const notes = { ...summary, instructions: ["Complete the notes below."] };
  const { panel } = render(notes);
  assert.equal(panel.querySelectorAll(".sentenceRow").length, 3);
  assert.equal(panel.querySelector("[data-reading-flow]"), null);
});

test("display flag overrides the instruction wording", () => {
  assert.ok(render({ ...summary, instructions: ["Complete the passage below."], display: "paragraph" }).panel.querySelector("[data-reading-flow]"));
  assert.equal(render({ ...summary, display: "list" }).panel.querySelector("[data-reading-flow]"), null);
});
