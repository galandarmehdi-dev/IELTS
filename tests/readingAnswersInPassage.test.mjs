import test from "node:test";
import assert from "node:assert/strict";
import { getProtectedTestContent } from "../src/protectedTestContent.mjs";
import { OBJECTIVE_ANSWER_KEYS as K } from "../src/objectiveAnswerKeys.mjs";

const plain = (value) => String(value || "").replace(/<[^>]+>/g, " ").replace(/[’`]/g, "'").replace(/\s+/g, " ").toLowerCase();

// Students are told to take these answers from the passage, so at least one accepted answer must be there.
for (const id of ["ielts3", "ielts5"]) {
  test(`${id} Reading: every gap-fill and short answer can be found in its passage`, async () => {
    const { reading } = await getProtectedTestContent(id);
    let checked = 0;
    for (const part of reading.parts) {
      const passage = plain(part.passageText);
      for (const block of part.blocks.filter((b) => ["sentenceGaps", "shortAnswer"].includes(b.type))) {
        for (const { q } of block.items || block.questions) {
          const accepted = K[id].reading[q].split("/").map((a) => plain(a).trim());
          assert.ok(accepted.some((a) => passage.includes(a)), `Q${q}: none of ${JSON.stringify(accepted)} is in the passage`);
          checked += 1;
        }
      }
    }
    assert.ok(checked >= 15);
  });
}
