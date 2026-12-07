import test from "node:test";
import assert from "node:assert/strict";
import {
  countWords,
  MAX_IMPORT_WORDS,
  parseQuestionnaires,
  readDocument,
} from "./document-import.js";

test("preserves access_smoke split-section workflow exactly", () => {
  const text =
    "Import practice\n\nSection 1: Binary\n\nDo you use the service? [ Yes / No ]\n\nSection 2: Preferences\n\nPreferred mode: Online / In person";
  const drafts = parseQuestionnaires(text, true);
  assert.equal(drafts.length, 2);
  assert.equal(drafts[0].questions[1].kind, "boolean");
  assert.equal(drafts[1].questions[1].kind, "single");
  assert.deepEqual(
    drafts[1].questions[1].choices.map((c) => c.label),
    ["Online", "In person"],
  );
});

test("handles scattered, blocky, tabular, and checkbox documents cleanly", () => {
  const scattered = `
# Civic Accessibility Study
## Section 1: Respondent Info
1. Full name of participant: ____
| Q2 | How old are you in completed years? |
3. Which city do you live in? a) Delhi   b) Chennai   c) Aizawl
4. Select all barriers you face: ☐ Cost  ☐ Transport  ☐ Digital literacy
5. Date of interview (DD/MM/YYYY): ____
`;
  const drafts = parseQuestionnaires(scattered, false);
  assert.equal(drafts.length, 1);
  const qs = drafts[0].questions;
  assert.ok(qs.some((q) => q.kind === "section"));
  assert.equal(qs.find((q) => q.label.includes("How old")).kind, "integer");
  assert.equal(qs.find((q) => q.label.includes("Which city")).kind, "single");
  assert.equal(qs.find((q) => q.label.includes("Which city")).choices.length, 3);
  assert.equal(qs.find((q) => q.label.includes("barriers")).kind, "multiple");
  assert.equal(qs.find((q) => q.label.includes("barriers")).choices.length, 3);
  assert.equal(qs.find((q) => q.label.includes("Date of interview")).kind, "date");
});

test("enforces 20,000-word limit and reads Markdown files", async () => {
  const over = Array.from({ length: MAX_IMPORT_WORDS + 1 }, () => "word").join(" ");
  assert.equal(countWords(over), MAX_IMPORT_WORDS + 1);
  assert.throws(() => parseQuestionnaires(over), /20,000 words/);

  const md = await readDocument({
    name: "study.md",
    type: "text/markdown",
    size: 100,
    async text() {
      return "# Clinic Intake\n\n1. Satisfied? [ Yes / No ]";
    },
  });
  const drafts = parseQuestionnaires(md, false);
  assert.equal(drafts[0].questions[0].kind, "boolean");
});
