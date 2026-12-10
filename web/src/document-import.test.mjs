import test from "node:test";
import assert from "node:assert/strict";
import {
  countWords,
  docxHtmlToStructuredText,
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

test("ignores starting preamble and extracts all 57 questions across 8 sections from realistic 13-page PDF tables", () => {
  const icssrPdfDoc = `Stakeholder: Oldest Old Person
Study Title: Smart Cities, Silent Citizens — The Impact of “Digital-by-Default” Governance on the Autonomy and Well-being of the Oldest Old Population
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
-\tThis is an academic research project studying how new digital services introduced in Smart Cities affect older persons above the age of 75.
What will you be asked to do?
-\tAnswer a set of questions about your experiences.
Will your answers be kept private?
-\tYes. Your name will never appear on any research document.
Is participation voluntary?
-\tYes. You may withdraw at any time.

Stakeholder: Oldest Old Person
INFORMED CONSENT FORM
I understand that I am being invited to participate as a respondent in an ICSSR-funded academic research project.
Consent Declaration
As a person in ‘75 and above’ age group and as a resident of this smart city, I am a valid respondent for this study.\tYES\tNO
My participation is entirely voluntary.\tYES\tNO
My responses will be used for academic research and policy analysis only and not for any commercial use.\tYES\tNO

Stakeholder: Oldest Old Person
STRUCTURED QUESTIONNAIRE
Section I: Socio demographic profile
1.\tCurrent age -
____________
2.\tGender-\ta. Female
b. Male
c. Third Gender
d. Prefer Not to Say
3.\tMother\ttongue/First
Language-
4.\tHighest Level of formal\ta. Post graduation
education completed\tb. Under graduation
c. Higher secondary (completed class 12)
d. Secondary (completed class 10)
e. Primary school (completed class 5)
f. No formal education
5.\tCurrent\tliving\ta. Alone
arrangement\tb. With spouse
c. With Adult Children or Grandchildren or a
family member
d. Old age home (govt.)
e. Old age home (private)
f. NGO
g. Other: ___________________________
6.\tHow long have you been\ta. More than 10 years
living in the smart city\tb. Between 5-10 years
region of your city?\tc. Less than 5 years
d. Less than 1 year
7.\tPrimary source of monthly\ta. Government pension (central/state)
income\tb. Private/employer pension
c. Family-aided financial support (from
wife/husband or adult children or other family
members)
d. Own savings
e. Investing
f. Freelance
g. Rental earnings
h. Government welfare scheme
i. Other: _______________________
8.\tEstimate monthly income\ta. Equal to or Below Rs. 10,000
(including all sources)\tb. Between Rs.10,000 to Rs. 20,000
Stakeholder: Oldest Old Person
c. Between Rs.20,000 to Rs.30,000
d. Between Rs.30,000 to Rs.40,000
e. Between Rs.40,000 to Rs.50,000
f. Above Rs.50,000

Section II: General Health profile
9.\tHow would you describe your general\ta. Feeling very healthy
health currently?\tb. Feeling healthy
c. Feeling moderately healthy
d. Feeling less healthy
e. Feeling not at all healthy
10.\tDo you have these difficulties?\ta. Visual difficulty
(multiple can be marked)\tb. Hearing difficulty
c. Memory difficulty
d. Movement-related difficulty
e. None of the above
11.\tIs the difficulty(s) experienced by you\ta. Chronic
of chronic or acute nature?\tb. Acute
c. None of the above
12.\tDo you have a paid or unpaid\ta. Paid caregiver
caregiver?\tb. Unpaid caregiver
c. No caregiver
13.\tIs it full-time or part-time care?\ta. Full-time
b. Part-time
c. No caregiver

Section III: Digital Devices Ownership and Exposure
14.\tDo you own a smartphone having\ta. Yes
internet access/Wi-Fi?\tb. No
15.\tDo you use and access a smartphone\ta. Yes
having internet access/Wi-Fi?\tb. No
16.\tAre you able to operate your\ta. By myself
smartphone by your own, or require\tb. Require some assistance with few
help from someone else?\taspects
c. Require lot of assistance
d. Do not own or access smartphone
17.\tDo you access and use any other kinds\ta. Computer/Laptop
of digital device?\tb. Television
c. Digital Kiosk (like in banks or
library or hospital)
d. ATM Machine
Stakeholder: Oldest Old Person
e. Fitness smartwatch
f. Fitness Tracker
g. None of the following
h. Other: _________________
18.\tAre you able to operate this digital\ta. By myself
device by your own, or require help\tb. Require some assistance with few
from someone else?\taspects (of these devices).
c. Require lot of assistance
d. Do not access or use any of these
devices
19.\tOn a scale of 1 to 5, do you think that\ta. very easy
You can lead your life easily\tb. easy
nowadays, without using some kind of\tc. neutral
digital device access?\td. not easy
e. difficult

Section IV: Awareness/Usage of INDORE Smart City Mission Services
(CIRCLE YOUR SELECTED OPTION)
Parameters
Smart city service\tAwareness\tUsage\tFamiliarity\tEase of Use
name\t\t\twith
\t\t\toperating the
\t\t\tservice
20.\tIndore-311 App\tNot at all\tNever\tNot at all\tVery difficult
\taware\t\tfamiliar
\tSlightly aware\tRarely\tSlightly\tDifficult
\t\t\tfamiliar
\tModerately\tOccasionally\tModerately\tNeither easy
\taware\t\tfamiliar\tnor difficult
\tVery aware\tFrequently\tVery familiar\tEasy
\tExtremely\tVery\tExtremely\tVery easy
\taware\tFrequently\tfamiliar
21.\tIntelligent\tNot at all\tNever\tNot at all\tVery difficult
\tTransportation\taware\t\tfamiliar
Stakeholder: Oldest Old Person
\tSystem (ITS)\tSlightly aware\tRarely\tSlightly\tDifficult
\tConsisting of:\t\t\tfamiliar
\t(1) Adaptive Traffic\tModerately\tOccasionally\tModerately\tNeither easy
\tControl System (ATCS)\taware\t\tfamiliar\tnor difficult
\t(2) Electronic\tVery aware\tFrequently\tVery familiar\tEasy
\tPayment\tExtremely\tVery\tExtremely\tVery easy
\t(3) Variable\taware\tFrequently\tfamiliar
\tMessage Sign Boards (VMSB)
\t(4) Emergency Call Box (ECB),
\t(5) Public Address (PA) system,
\t(6) Video Management System
22.\tPataa App\tNot at all\tNever\tNot at all\tVery difficult
\t(Digital structured\taware\t\tfamiliar
\taddressing, QR-\tSlightly aware\tRarely\tSlightly\tDifficult
\tBased Digital\t\t\tfamiliar
\tAddress)\tModerately\tOccasionally\tModerately\tNeither easy
\t\taware\t\tfamiliar\tnor difficult
\t\tVery aware\tFrequently\tVery familiar\tEasy
\t\tExtremely\tVery\tExtremely\tVery easy
\t\taware\tFrequently\tfamiliar
Smart city service\tAwareness\tUsage\tFamiliarity\tEase of Use
name\t\t\twith operating the
\t\t\tservice
23.\tChalo App\tNot at all\tNever\tNot at all\tVery difficult
\t(live tracking of all\taware\t\tfamiliar
\tbus routes)\tSlightly aware\tRarely\tSlightly\tDifficult
Stakeholder: Oldest Old Person
\taware\t\tfamiliar\tnor difficult
\tVery aware\tFrequently\tVery familiar\tEasy
\tExtremely\tVery\tExtremely\tVery easy
\taware\tFrequently\tfamiliar
Stakeholder: Oldest Old Person
\tSmart city service name\tAwareness\tUsage\tEase of Use
24.\tInstallation of Energy Efficient LED Street Lighting with Smart Controls in various wards in Pan City Indore\tNot at all aware\tNever\tVery difficult
25.\tInstallation of Lifts and Elevators in various buildings\tNot at all aware\tNever\tVery difficult
26.\tWater Purifier & Cooler at 100 Locations in Indore\tNot at all aware\tNever\tVery difficult
27.\tWaste bottle compaction with reverse vending machine\tNot at all aware\tNever\tVery difficult
\tSmart city service name\tAwareness\tUsage\tEase of Use
Stakeholder: Oldest Old Person
28.\tDoor to Door Waste Transportation Vehicle\tNot at all aware\tNever\tVery difficult

Section V: Perception and Usage of Digitally-provided Government Services
29.\tHave you ever experienced that a particular Government service has become only digitally available?\ta. yes, more than once
b. yes, once.
c. Yes, but someone else did it for me or helped me.
d. No, this has never happened.
e. I don't know
30.\tHave you ever been unable to access a government service due to it becoming digitalised?\ta. yes, more than once
b. yes, once.
c. Yes, but someone else did it for me or helped me.
d. No, this has never happened.
e. I don't know
31.\tDo you think a digitally-provided government service is something you should be able to access independently?\ta. Strongly agree
b. Agree
c. Neutral
d. Disagree
e. Strongly disagree
32.\tDo you think you can confidently identify if a message or a call sent to you, in trying to commit fraud/scam?\ta. Strongly agree
b. Agree
c. Neutral
d. Disagree
e. Strongly disagree
33.\tDo you think digital availability of government services has improved the accessibility of such services, by you?\ta. Strongly agree
b. Agree
c. Neutral
d. Disagree
e. Strongly disagree
34.\tHave you ever gotten to know about a government welfare scheme or service, benefitting you or people your age, by digital device or platforms?\ta. yes, more than once
b. yes, once.
c. Yes, but someone else did it
for me or helped me.
Stakeholder: Oldest Old Person
d. No, this has never happened.
e. I don't know
35.\tHave you ever accessed your government welfare benefits or schemes through their online portals or apps?\tf. yes, more than once
g. yes, once.
h. Yes, but someone else did it for me or helped me.
i. No, this has never happened.
j. I don't know
36.\tHave you ever missed out or opted out of any services due to digital-access difficulties/lack of knowledge?\tk. yes, more than once
l. yes, once.
m. Yes, but someone else did it for me or helped me.
n. No, this has never happened.
o. I don't know
37.\tIf yes, mark what kind of services that you missed-out or opted-out of, for digital-access issues?\ta. Medical appointments or checkups
b. Government pension/
financial benefits
c. Utility payments
d. Travel/Public Transport
e. Public infrastructure
f. Other: _________________
g. Not Applicable.
38.\tIf you have ever stopped going to a specific public place only due to the digital nature or digital ability required to access the place, kindly mark (multiple can be ticked).\ta. Government office
b. Banks
c. ATM
d. Public Transport
e. Public Hospital
f. Others: _________________
g. Not applicable.

Stakeholder: Oldest Old Person
Section VI: Anxiety relating to Digitally-provided Services
\tStatement\tStrongly Disagree\tDisagree\tNeutral\tAgree\tStrongly Agree
39.\tI feel nervous or worried when I am asked to use a government app, website, or digital kiosk to do something.
40.\tI am afraid that I will make a mistake and something bad will happen — like losing money or important data — when I use digital services.
41.\tWhen I am not able to complete a task on a digital device, I feel ashamed or embarrassed in front of others.
42.\tI have stopped going to certain public places or stopped trying to access certain services because I cannot use the digital systems required.
43.\tI feel that the new digital systems in this city were not designed with people like me in mind.
44.\tWhen a family member or neighbour has to help me complete a digital task, I feel like a burden to them.
45.\tI feel more disconnected from city life than I did ten years ago, because so many things have moved to apps and online systems.
\tStatement\tStrongly Disagree\tDisagree\tNeutral\tAgree\tStrongly Agree
46.\tI feel angry or frustrated when a service I used to access easily at an office has moved to an app or online-only system.
47.\tThinking about having to use a touchscreen or digital device
Stakeholder: Oldest Old Person
for something important — like banking or a medical appointment — makes me feel stressed.
Sum of all score\t
Total Score\t

Section VII: Dignity Perception Scale
\tStatement\tStrongly Disagree\tDisagree\tNeutral\tAgree\tStrongly Agree
48.\tI feel that this city respects my ability to participate in public life independently, as an older person.
49.\tI feel that my personal dignity is affected when I cannot access services that others access easily through phones or apps.
50.\tI feel the government has taken adequate steps to ensure that older people like me are not left behind by new technology.
Stakeholder: Oldest Old Person
\tStatement\tStrongly Disagree\tDisagree\tNeutral\tAgree\tStrongly Agree
51.\tHaving to constantly depend on others for tasks I should be able to do myself makes me feel less respected as a person.
52.\tI feel that digital systems in this city have taken away some of my freedom and independence.
53.\tI feel that the people who design city services understand the needs and limitations of older persons like me.
Sum of score\t
Total score\t

Section VIII: Digital Literacy efforts
54.\tAre you aware that digital literacy programmes are available for you?\ta. Yes
b. No
c. I am not sure
55.\tHave you ever attended a formal digital literacy programme/trial-class/ workshop/certificate course/ training session organised by government/NGO/private persons?\ta. Yes, more than once.
d. Yes, once.
e. No, I have never.
f. Not applicable.
56.\tIf yes, do you think such a digital literacy programme has benefitted you in accessing and using your digital device better?\ta. Strongly agree
b. Agree
c. Neutral
d. Disagree
e. Strongly disagree
f. Not applicable.
57.\tIf no, do you think such formal training in digital literacy can benefit you?\ta. Strongly agree
b. Agree
c. Neutral
d. Disagree
e. Strongly disagree
`;

  const unified = parseQuestionnaires(icssrPdfDoc, false);
  assert.equal(unified.length, 1);
  assert.match(unified[0].title, /Smart Cities, Silent Citizens/);
  const items = unified[0].questions;
  const sections = items.filter((q) => q.kind === "section");
  const questions = items.filter((q) => q.kind !== "section");

  assert.equal(sections.length, 8);
  assert.equal(questions.length, 57);

  // Starting preamble & repeated header/noise ignored completely
  assert.ok(
    !questions.some((q) =>
      /Funding Body|Principal Investigator|Respondent Name|What is this study about|INFORMED CONSENT|Consent Declaration|Stakeholder|Sum of|Total [Ss]core|Slightly aware|Smart city service|nor difficult|Frequently/.test(
        q.label,
      ),
    ),
    "Preamble, consent declaration, headers, and matrix noise must be excluded",
  );
  assert.ok(
    !questions.some((q) => q.id === "q_consent"),
    "Should ignore starting consent form rather than inventing q_consent",
  );

  // Verify tricky multi-line / columnar PDF table questions
  assert.equal(questions[0].kind, "integer");
  assert.equal(
    questions[3].label,
    "Highest Level of formal education completed",
  );
  assert.equal(questions[3].choices.length, 6);
  assert.equal(
    questions[4].choices[2].label,
    "With Adult Children or Grandchildren or a family member",
  );
  assert.equal(questions[9].kind, "multiple"); // Q10 difficulties
  assert.equal(questions[13].kind, "boolean"); // Q14 smartphone Yes/No
  assert.equal(questions[16].choices.length, 8); // Q17 cross-page options a..h
  assert.equal(questions[18].kind, "single"); // Q19 options a..e
  assert.equal(questions[18].choices.length, 5);
  assert.equal(questions[19].label, "Indore-311 App");
  assert.equal(questions[19].choices.length, 5);
  assert.match(questions[20].label, /Intelligent Transportation System \(ITS\)/);
  assert.match(questions[20].label, /\(6\) Video Management System/);
  assert.equal(questions[20].choices.length, 5);
  assert.equal(questions[33].choices.length, 5); // Q34 split across page 9->10
  assert.match(
    questions[33].choices[2].label,
    /Yes, but someone else did it for me or helped me\./,
  );
  assert.equal(questions[34].choices.length, 5); // Q35 f..j
  assert.equal(questions[35].choices.length, 5); // Q36 k..o
  assert.equal(questions[37].kind, "multiple"); // Q38 multiple can be ticked
  assert.equal(questions[37].choices.length, 7);
  assert.match(questions[46].label, /makes me feel stressed\./); // Q47 cross-page split
  assert.equal(questions[46].choices.length, 5);
  assert.equal(questions[53].choices.length, 3); // Q54
  assert.equal(questions[54].choices.length, 4); // Q55 a, d, e, f
  assert.equal(questions[56].choices.length, 5); // Q57

  const splitDrafts = parseQuestionnaires(icssrPdfDoc, true);
  assert.equal(splitDrafts.length, 8);
});

test("extracts 17-page bulleted ICSSR format cleanly as one questionnaire", () => {
  const bulletedDoc = `SMART CITIES, SILENT CITIZENS
The Impact of Digital by Default Governance on the Autonomy and Well being of the Oldest Old Population
Funding Body: Indian Council of Social Science Research (ICSSR), Major Research Project 2025 to 2026
Principal Investigator: Dr. Prem Chand, Associate Professor, NLU Delhi
Research Associate: Ms. Kaveri, NLU Delhi
Institution: National Law University, Delhi

RESPONDENT DETAILS
• Date: Date
• Respondent Name: Person
• Respondent City: Place

INFORMED CONSENT DECLARATION
1. As a person in the 75 and above age group and as a resident of this smart city, I am a valid respondent for this study.
• YES
• NO
2. My participation is entirely voluntary.
• YES
• NO
3. My responses will be used for academic research and policy analysis only and not for any commercial use.
• YES
• NO

SECTION I: SOCIO DEMOGRAPHIC PROFILE
1. Current age
•\tShort text or number
2. Gender
•\tFemale
•\tMale
\uf0b7\tThird Gender
•\tPrefer Not to Say
3. Mother tongue or First Language
•\tShort text
10. Do you have these difficulties? (Multiple options can be selected)
• Visual difficulty
• Hearing difficulty
• Memory difficulty
• Movement related difficulty
• None of the above

SECTION IV: AWARENESS AND USAGE OF INDORE SMART CITY MISSION SERVICES
Instructions: For Services 22 to 25, select one option under each of the four parameters (Awareness, Usage, Familiarity, Ease of Use).
22. Indore 311 App
Awareness
• Not at all aware
• Slightly aware
• Moderately aware
• Very aware
• Extremely aware
Usage
• Never
• Rarely
• Occasionally
• Frequently
• Very Frequently
Familiarity with operating the service
• Not at all familiar
• Slightly familiar
• Moderately familiar
• Very familiar
• Extremely familiar
Ease of Use
• Very difficult
• Difficult
• Neither easy nor difficult
• Easy
• Very easy
Instructions: For Services 26 to 30, select one option under each of the three parameters (Awareness, Usage, Ease of Use).
26. Installation of Energy Efficient LED Street Lighting
Awareness
• Not at all aware
• Extremely aware
Usage
• Never
• Very Frequently
Ease of Use
• Very difficult
• Very easy

SECTION V: PERCEPTION AND USAGE OF DIGITALLY PROVIDED SMART CITY SERVICES
33. If yes, kindly name the smart city project or services.
• Short text
37. Have you ever stopped going to a specific public place due to the digital nature or digital accessing ability required to visit the place? If yes, kindly choose.
(Multiple options can be selected)
• Government office
• Banks
• Not applicable

SECTION VI: ANXIETY RELATING TO DIGITALLY PROVIDED SERVICES
Instructions: Select one rating for each statement (1 equals Strongly Disagree, 2 equals Disagree, 3 equals Neutral, 4 equals Agree, 5 equals Strongly Agree).
41. I feel nervous or worried when I am asked to use a government app, website, or digital kiosk to do something.
• Strongly Disagree
• Disagree
• Neutral
• Agree
• Strongly Agree

SECTION VIII: DIGITAL LITERACY TRAINING
57. If yes, what is the programme name and the organising authority?
• Short text

SECTION IX: RIGHTS AND INTERESTS
61. Do you think Age inclusive Urban Cities must be a protected right within the
ambit of Article 21 (right to live with dignity) and Article 41 (state duty to extend
public assistance in old age)?
• Yes
• Maybe
• Neutral
• No
• Not sure
63. If yes, what specific area or subject matter would you like to have these
trainings or awareness in, or access of? (Multiple options can be selected)
• Using smartphones and digital devices
• Booking appointments or accessing digital healthcare and telemedicine
services
• Other
`;

  const unified = parseQuestionnaires(bulletedDoc, false);
  assert.equal(unified.length, 1);
  assert.equal(unified[0].title, "SMART CITIES, SILENT CITIZENS");

  const items = unified[0].questions;
  const sections = items.filter((q) => q.kind === "section");
  const qs = items.filter((q) => q.kind !== "section");

  assert.equal(sections.length, 6);
  // Cover details & consent declaration must be excluded
  assert.ok(
    !qs.some((q) =>
      /Respondent Name|valid respondent|Instructions:|Short text/.test(q.label),
    ),
  );

  // Q1 Short text or number -> integer, no choices
  assert.equal(qs[0].label, "Current age");
  assert.equal(qs[0].kind, "integer");
  assert.equal(qs[0].choices.length, 0);

  // Q2 PUA + tab bulleted options preserved
  assert.equal(qs[1].label, "Gender");
  assert.equal(qs[1].choices.length, 4);

  // Q3 Short text -> text, no choices
  assert.equal(qs[2].label, "Mother tongue or First Language");
  assert.equal(qs[2].kind, "text");
  assert.equal(qs[2].choices.length, 0);

  // Q10 Multiple options can be selected -> multiple
  assert.equal(qs[3].kind, "multiple");
  assert.equal(qs[3].choices.length, 5);

  // Q22 split cleanly across its 4 parameters
  assert.equal(qs[4].label, "Indore 311 App — Awareness");
  assert.equal(qs[4].choices.length, 5);
  assert.equal(qs[5].label, "Indore 311 App — Usage");
  assert.equal(qs[5].choices.length, 5);
  assert.equal(qs[6].label, "Indore 311 App — Familiarity with operating the service");
  assert.equal(qs[7].label, "Indore 311 App — Ease of Use");
  // Q26 Ease of Use did not absorb Instructions line onto "Very easy"
  assert.equal(qs[10].choices[1].label, "Very easy");

  // Q33 & Q57 Short text hints
  assert.equal(qs[11].kind, "text");
  assert.equal(qs[11].choices.length, 0);

  // Q37 wrapped "(Multiple options can be selected)"
  assert.equal(qs[12].kind, "multiple");
  assert.equal(qs[12].choices.length, 3);

  // Q61 & Q63 wrapped labels & wrapped choices
  const q63 = qs.find((q) => q.label.includes("specific area or subject matter"));
  assert.equal(q63?.kind, "multiple");
  assert.equal(q63?.choices.length, 3);
  assert.equal(
    q63?.choices[1].label,
    "Booking appointments or accessing digital healthcare and telemedicine services",
  );
});

test("preserves DOCX HTML list structure, repeated scale options, and inline Select-all choices", () => {
  const html = `
    <p>SMART CITIES STUDY</p>
    <h1>SECTION I: DEMOGRAPHICS</h1>
    <ol><li>Current age</li></ol><ul><li>Short text or number</li></ul>
    <ol><li>Gender</li></ol><ul><li>Female</li><li>Male</li></ul>
    <h1>SECTION VI: ANXIETY</h1>
    <ol><li>Statement one</li></ol><ul><li>Strongly Disagree</li><li>Disagree</li><li>Neutral</li><li>Agree</li><li>Strongly Agree</li></ul>
    <ol><li>Statement two</li></ol><ul><li>Strongly Disagree</li><li>Disagree</li><li>Neutral</li><li>Agree</li><li>Strongly Agree</li></ul>
    <ol><li>Statement three</li></ol><ul><li>Strongly Disagree</li><li>Disagree</li><li>Neutral</li><li>Agree</li><li>Strongly Agree</li></ul>
  `;
  const text = docxHtmlToStructuredText(html);
  const drafts = parseQuestionnaires(text, false);
  const qs = drafts[0].questions;
  assert.equal(qs.find((q) => q.label === "Current age")?.kind, "integer");
  assert.equal(qs.find((q) => q.label === "Gender")?.choices.length, 2);
  assert.equal(qs.find((q) => q.label === "Statement three")?.choices.length, 5);

  const inline = parseQuestionnaires(
    "Study\n\nSection 1: Workshops\n1. Are you aware of workshops? Which areas would you like support in? (Select all that apply: Smartphones / Free Wi-Fi / Healthcare / Not sure)",
    false,
  );
  const iqs = inline[0].questions.filter((q) => q.kind !== "section");
  assert.equal(iqs.length, 2);
  assert.equal(iqs[1].kind, "multiple");
  assert.equal(iqs[1].choices.length, 4);
});
