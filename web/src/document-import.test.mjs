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

test("extracts real multi-section ICSSR 57-question document accurately under 200 items", () => {
  const icssrDoc = `Study Title: Smart Cities, Silent Citizens — The Impact of “Digital-by-Default” Governance on the Autonomy and Well-being of the Oldest Old Population
Funding Body:\tIndian Council of Social Science Research (ICSSR), Major Research Project 2025-26
Principal Investigator:\tDr. Prem Chand
Associate Professor, NLU Delhi
Research Associate:\tMs. Kaveri
NLU Delhi
Institution\tNational Law University, Delhi
Date\t

Respondent Name:\t
Respondent City:\t

What is this study about?
-\tThis is an academic research project studying how new digital services introduced in Smart Cities — such as mobile apps, QR codes, online portals, and digital kiosks — affect the daily lives, independence, and well-being of older persons above the age of 75.
What will you be asked to do?
-\tAnswer a set of questions about your experiences using (or trying to use) digital services in your city. This takes approximately 30-35 minutes.
-\tAll participation is entirely voluntary.
Will your answers be kept private?
-\tYes. Your name will never appear on any research document.
Is participation voluntary?
-\tYes. You may withdraw at any time.

INFORMED CONSENT FORM

I understand that I am being invited to participate as a respondent in an ICSSR-funded academic research project.

Consent Declaration
As a person in ‘75 and above’ age group and as a resident of this smart city, I am a valid respondent for this study.\tYES\tNO
My participation is entirely voluntary.\tYES\tNO
My responses will be used for academic research and policy analysis only and not for any commercial use.\tYES\tNO

STRUCTURED QUESTIONNAIRE

Section I: Socio demographic profile
1.\t\tCurrent age - \t
____________
2.\t\tGender- \ta.\tFemale
b.\tMale
c.\tThird Gender
d.\tPrefer Not to Say
3.\t\tMother tongue/First Language- \t
_____________________
4.\t\tHighest Level of formal education completed\ta.\tPost graduation
b.\tUnder graduation
c.\tHigher secondary (completed class 12)
d.\tSecondary (completed class 10)
e.\tPrimary school (completed class 5)
f.\tNo formal education
5.\t\tCurrent living arrangement \ta.\tAlone
b.\tWith spouse
c.\tWith Adult Children or Grandchildren or a family member
d.\tOld age home (govt.)
e.\tOld age home (private)
f.\tNGO
g.\tOther: ___________________________
6.\t\tHow long have you been living in the smart city region of your city?\ta.\tMore than 10 years
b.\tBetween 5-10 years
c.\tLess than 5 years
d.\tLess than 1 year
7.\t\tPrimary source of monthly income \ta.\tGovernment pension (central/state)
b.\tPrivate/employer pension
c.\tFamily-aided financial support
d.\tOwn savings
e.\tInvesting
f.\tFreelance
g.\tRental earnings
h.\tGovernment welfare scheme
i.\tOther: _______________________
8.\t\tEstimate monthly income (including all sources) \ta.\tEqual to or Below Rs. 10,000
b.\tBetween Rs.10,000 to Rs. 20,000
c.\tBetween Rs.20,000 to Rs.30,000
d.\tBetween Rs.30,000 to Rs.40,000
e.\tBetween Rs.40,000 to Rs.50,000
f.\tAbove Rs.50,000

Section II: General Health profile
9.\t\tHow would you describe your general health currently? \ta.\tFeeling very healthy
b.\tFeeling healthy
c.\tFeeling moderately healthy
d.\tFeeling less healthy
e.\tFeeling not at all healthy
10.\t\tDo you have these difficulties? (multiple can be marked) \ta.\tVisual difficulty
b.\tHearing difficulty
c.\tMemory difficulty
d.\tMovement-related difficulty
e.\tNone of the above
11.\t\tIs the difficulty(s) experienced by you of chronic or acute nature? \ta.\tChronic
b.\tAcute
c.\tNone of the above
12.\t\tDo you have a paid or unpaid caregiver? \ta.\tPaid caregiver
b.\tUnpaid caregiver
c.\tNo caregiver
13.\t\tIs it full-time or part-time care? \ta.\tFull-time
b.\tPart-time
c.\tNo caregiver

Section III: Digital Devices Ownership and Exposure
14.\t\tDo you own a smartphone having internet access/Wi-Fi? \ta.\tYes b.\tNo
15.\t\tDo you use and access a smartphone having internet access/Wi-Fi? \ta.\tYes
b.\tNo
16.\t\tAre you able to operate your smartphone by your own, or require help from someone else?\ta.\tBy myself
b.\tRequire some assistance with few aspects
c.\tRequire lot of assistance
d.\tDo not own or access smartphone
17.\t\tDo you access and use any other kinds of digital device? \ta.\tComputer/Laptop
b.\tTelevision
c.\tDigital Kiosk
d.\tATM Machine
e.\tFitness smartwatch
f.\tFitness Tracker
g.\tNone of the following
h.\tOther: _________________
18.\t\tAre you able to operate this digital device by your own, or require help from someone else?\ta.\tBy myself
b.\tRequire some assistance with few aspects
c.\tRequire lot of assistance
d.\tDo not access or use any of these devices
19.\t\tOn a scale of 1 to 5, do you think that You can lead your life easily nowadays, without using some kind of digital device access? \ta.\tvery easy
b.\teasy
c.\tneutral
d.\tnot easy
e.\tdifficult

Section IV: Awareness/Usage of INDORE Smart City Mission Services
(CIRCLE YOUR SELECTED OPTION)
\tParameters
\tSmart city service name
\tAwareness\tUsage\tFamiliarity with operating the service\tEase of Use
20.\t\tIndore-311 App \tNot at all aware
\tNever\tNot at all familiar\tVery difficult
\t\tSlightly aware\tRarely\tSlightly familiar\tDifficult
\t\tModerately aware\tOccasionally\tModerately familiar\tNeither easy nor difficult
\t\tVery aware\tFrequently\tVery familiar\tEasy
\t\tExtremely aware\tVery Frequently\tExtremely familiar\tVery easy
21.\t\tIntelligent Transportation System (ITS)
Consisting   of:
(1) Adaptive Traffic Control System (ATCS)
(2) Electronic Payment
(3) Variable Message Sign Boards (VMSB)
(4) Emergency Call Box (ECB),
(5) Public Address (PA) system,
(6) Video Management System\tNot at all aware
\tNever\tNot at all familiar\tVery difficult
\t\tSlightly aware\tRarely\tSlightly familiar\tDifficult
\t\tModerately aware\tOccasionally\tModerately familiar\tNeither easy nor difficult
\t\tVery aware\tFrequently\tVery familiar\tEasy
\t\tExtremely aware\tVery Frequently\tExtremely familiar\tVery easy
22.\t\tPataa App (Digital structured addressing)\tNot at all aware\tNever
23.\t\tCity Bus Pass App\tNot at all aware\tNever
24.\t\tChalo App\tNot at all aware\tNever
25.\t\tIndore One App\tNot at all aware\tNever
26.\t\tSmart Parking System\tNot at all aware\tNever
27.\t\tPublic Bike Sharing\tNot at all aware\tNever
28.\t\tSmart Health Cards\tNot at all aware\tNever

Section V: Digital Exclusion & Barriers
29.\t\tHave you faced difficulty in accessing essential city services because they shifted online?\ta.\tYes b.\tNo
f.\tLack of digital skills
g.\tFear of online fraud
h.\tComplex app interface
i.\tLanguage barrier
j.\tSmall font size
k.\tPoor eyesight
l.\tNo family help
m.\tPoor internet
n.\tPrefer in-person
o.\tOther: ____________
30.\t\tWhich service caused the biggest barrier?\t____________

Section VI: Psychological Autonomy & Well-being
Statement\tStrongly Disagree\tDisagree\tNeutral\tAgree\tStrongly Agree
39.\t\tI feel independent when using city services.\t1\t2\t3\t4\t5
40.\t\tI feel left behind by rapid digitization.\t1\t2\t3\t4\t5
Sum of all score\t
Total Score\t

Section VII: Trust & Privacy
48.\t\tI trust digital city portals with my personal data.\t1\t2\t3\t4\t5
Sum of score\t
Total score\t

Section VIII: Policy Recommendations
54.\t\tShould cities retain physical counters alongside digital portals?\ta.\tYes b.\tNo
55.\t\tAny suggestions for improving digital services for elderly citizens?\t____________
`;

  const unified = parseQuestionnaires(icssrDoc, false);
  assert.equal(unified.length, 1);
  assert.match(unified[0].title, /Smart Cities, Silent Citizens/);
  const items = unified[0].questions;
  const nonSections = items.filter((q) => q.kind !== "section");
  const sections = items.filter((q) => q.kind === "section");
  assert.equal(sections.length, 8);
  assert.ok(
    items.length < 100,
    `Expected compact item count under 100, got ${items.length}`,
  );
  assert.ok(
    nonSections.some((q) => q.id === "q_consent" && q.kind === "boolean"),
  );
  assert.ok(
    !nonSections.some((q) => /^_+$/.test(q.label)),
    "Underscore blank lines should not create empty questions",
  );
  assert.equal(
    nonSections.find((q) => q.label.startsWith("Current age"))?.kind,
    "integer",
  );
  assert.equal(
    nonSections.find((q) => q.label === "Indore-311 App")?.choices.length,
    5,
  );
  assert.equal(
    nonSections.find((q) => q.label.startsWith("Do you own a smartphone"))?.kind,
    "boolean",
  );
  assert.equal(
    nonSections.find((q) => q.label.startsWith("Do you have these difficulties"))?.kind,
    "multiple",
  );
  assert.equal(
    nonSections.find((q) => q.label.startsWith("Have you faced difficulty"))?.choices.length,
    12,
  );
  assert.equal(
    nonSections.find((q) => q.label.startsWith("I feel independent"))?.choices.length,
    5,
  );
  assert.ok(
    !nonSections.some((q) => /Sum of|Total [Ss]core|Slightly aware|Parameters/.test(q.label)),
  );

  const splitDrafts = parseQuestionnaires(icssrDoc, true);
  assert.equal(splitDrafts.length, 9);
  assert.match(splitDrafts[0].title, /Informed Consent/);
  assert.ok(
    splitDrafts[0].questions.some((q) => q.id === "q_consent"),
  );
});
