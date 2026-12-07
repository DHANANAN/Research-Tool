// Extraction stays local. No HTML from a document is rendered.
// Supports PDF (native text + automatic scanned-PDF OCR), Word (.docx),
// Markdown (.md), and plain text (.txt) up to 20,000 words.

export const MAX_IMPORT_WORDS = 20000;
export const MAX_IMPORT_QUESTIONS = 200;

export function countWords(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function reconstructPdfPageLines(items) {
  const positioned = items
    .filter((item) => item && typeof item.str === "string" && item.str.trim())
    .map((item) => ({
      str: item.str,
      x: item.transform?.[4] ?? 0,
      y: item.transform?.[5] ?? 0,
      w: item.width ?? 0,
    }));
  if (!positioned.length) return "";
  positioned.sort((a, b) => {
    if (Math.abs(b.y - a.y) > 4.5) return b.y - a.y;
    return a.x - b.x;
  });
  const rows = [];
  let current = null;
  for (const item of positioned) {
    if (!current || Math.abs(current.y - item.y) > 4.5) {
      current = { y: item.y, items: [item] };
      rows.push(current);
    } else {
      current.items.push(item);
    }
  }
  return rows
    .map((row) => {
      row.items.sort((a, b) => a.x - b.x);
      let line = "";
      let prevEnd = null;
      for (const item of row.items) {
        if (prevEnd !== null) {
          const gap = item.x - prevEnd;
          if (gap > 28) line += "\t";
          else if (gap > 2 && !line.endsWith(" ") && !item.str.startsWith(" "))
            line += " ";
        }
        line += item.str;
        prevEnd = item.x + item.w;
      }
      return line.trim();
    })
    .filter(Boolean)
    .join("\n");
}

async function readPdfDocument(file, onProgress) {
  onProgress?.({
    phase: "loading",
    percent: 5,
    message: "Loading PDF reader…",
  });
  const [pdfjs, workerModule] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = workerModule.default;

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (
    bytes.length < 5 ||
    String.fromCharCode(...bytes.subarray(0, 5)) !== "%PDF-"
  ) {
    throw new Error("The selected file is not a valid PDF document.");
  }
  const pdf = await pdfjs.getDocument({ data: bytes }).promise;
  if (pdf.numPages > 100) {
    throw new Error(
      "PDFs are limited to 100 pages. Split large documents into smaller instruments.",
    );
  }

  const pageTexts = [];
  const scannedPages = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    onProgress?.({
      phase: "text",
      page: p,
      totalPages: pdf.numPages,
      percent: Math.round((p / pdf.numPages) * 45),
      message: `Reading PDF page ${p} of ${pdf.numPages}…`,
    });
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const reconstructed = reconstructPdfPageLines(content.items || []);
    if (reconstructed.replace(/\s+/g, "").length >= 20) {
      pageTexts[p - 1] = reconstructed;
    } else {
      pageTexts[p - 1] = "";
      scannedPages.push(p);
    }
  }

  if (scannedPages.length > 0) {
    const ocrLimit = Math.min(scannedPages.length, 40);
    onProgress?.({
      phase: "ocr-init",
      percent: 48,
      message: `Detected ${scannedPages.length} scanned ${scannedPages.length === 1 ? "page" : "pages"}. Starting OCR…`,
    });
    const [{ createWorker }, tessWorkerUrl] = await Promise.all([
      import("tesseract.js"),
      import("tesseract.js/dist/worker.min.js?url"),
    ]);
    let worker;
    try {
      worker = await createWorker("eng", 1, {
        workerPath: tessWorkerUrl.default,
        workerBlobURL: false,
      });
      for (let i = 0; i < ocrLimit; i++) {
        const pageNum = scannedPages[i];
        onProgress?.({
          phase: "ocr",
          page: pageNum,
          totalPages: pdf.numPages,
          percent: 50 + Math.round(((i + 1) / ocrLimit) * 48),
          message: `Running OCR on scanned page ${pageNum} (${i + 1}/${ocrLimit})…`,
        });
        const page = await pdf.getPage(pageNum);
        const viewport = page.getViewport({ scale: 2.0 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext("2d");
        await page.render({ canvasContext: ctx, viewport }).promise;
        const {
          data: { text: ocrText },
        } = await worker.recognize(canvas);
        pageTexts[pageNum - 1] = (ocrText || "").trim();
        canvas.width = 0;
        canvas.height = 0;
      }
    } finally {
      if (worker) await worker.terminate().catch(() => {});
    }
  }

  const combined = pageTexts.filter(Boolean).join("\n\n").trim();
  if (combined.replace(/\s+/g, "").length < 10) {
    throw new Error(
      "No readable text could be extracted or recognized via OCR from this PDF.",
    );
  }
  return combined;
}

export async function readDocument(file, onProgress) {
  if (!file) throw new Error("Choose a PDF, DOCX, Markdown, or text document.");
  if (file.size > 15 * 1024 * 1024) {
    throw new Error("Choose a document smaller than 15 MB.");
  }

  let text = "";
  const name = (file.name || "").toLowerCase();
  const type = (file.type || "").toLowerCase();
  if (name.endsWith(".pdf") || type === "application/pdf") {
    text = await readPdfDocument(file, onProgress);
  } else if (name.endsWith(".docx")) {
    onProgress?.({
      phase: "docx",
      percent: 45,
      message: "Reading Word (.docx) document…",
    });
    const { extractRawText } = await import("mammoth/mammoth.browser");
    const result = await extractRawText({
      arrayBuffer: await file.arrayBuffer(),
    });
    text = result.value || "";
  } else if (/\.(txt|md|markdown)$/i.test(name) || type.startsWith("text/")) {
    onProgress?.({
      phase: "text",
      percent: 60,
      message: "Reading text document…",
    });
    text = await file.text();
  } else {
    throw new Error(
      "Use PDF, DOCX, Markdown (.md), or TXT. For Google Docs: File → Download → Microsoft Word (.docx). For old .doc files, save as .docx first.",
    );
  }

  if (!text.trim()) {
    throw new Error("The selected document did not contain readable text.");
  }
  const words = countWords(text);
  if (words > MAX_IMPORT_WORDS) {
    throw new Error(
      `Extracted document has ${words.toLocaleString()} words, exceeding the ${MAX_IMPORT_WORDS.toLocaleString()}-word maximum. Split it into smaller instruments.`,
    );
  }
  onProgress?.({
    phase: "done",
    percent: 100,
    message: `Extracted ${words.toLocaleString()} words`,
  });
  return text;
}

export function documentSections(text) {
  return text
    .split(/^\s*===+\s*$/m)
    .map((part) => part.trim())
    .filter(Boolean);
}

// ── Intelligent questionnaire-only extractor ────────────────────────────────

const LIKERT_STANDARD = [
  "Strongly Disagree",
  "Disagree",
  "Neutral",
  "Agree",
  "Strongly Agree",
];
const MATRIX_AWARENESS_SCALE = [
  "Not at all aware",
  "Slightly aware",
  "Moderately aware",
  "Very aware",
  "Extremely aware",
];
const MATRIX_NOISE_RE =
  /^(?:Parameters|Smart city service name|Awareness(?:\s+Usage)?(?:\s+Familiarity.*)?(?:\s+Ease of Use)?|Usage|Familiarity with operating the service|Ease of Use|Sum of (?:all )?score|Total\s*score|Statement\s+Strongly\s+Disagree.*|\(CIRCLE YOUR SELECTED OPTION\)|(?:Not at all|Slightly|Moderately|Very|Extremely)\s+(?:aware|familiar).*|(?:Never|Rarely|Occasionally|Frequently|Very Frequently)(?:\s+(?:Not at all|Slightly|Moderately|Very|Extremely)\s+familiar.*)?|(?:Very difficult|Difficult|Neither easy nor difficult|Easy|Very easy)\b.*)$/i;

const MATRIX_TRAILING_SCALE_RE =
  /\s+(?:Not at all aware|Slightly aware|Moderately aware|Very aware|Extremely aware|Never|Rarely|Occasionally|Frequently|Very Frequently|Not at all familiar|Slightly familiar|Moderately familiar|Very familiar|Extremely familiar|Very difficult|Difficult|Neither easy nor difficult|Easy|Very easy)\b.*$/i;

function extractDocumentTitle(rawLines) {
  const studyLine = rawLines.find((l) => /^Study Title\s*:/i.test(l));
  if (studyLine) {
    return studyLine.replace(/^Study Title\s*:/i, "").trim().slice(0, 120);
  }
  const first = (rawLines[0] || "Imported questionnaire")
    .replace(/^#+\s*/, "")
    .replace(/\*\*/g, "")
    .trim();
  return (first || "Imported questionnaire").slice(0, 120);
}

function splitInlineChoices(line) {
  // Handle checkbox markers: "[ ] A  [ ] B" or "☐ A  ☐ B"
  for (const marker of ["[ ]", "[x]", "[X]", "☐", "□", "○", "◯", "●"]) {
    const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(?:^|\\s)${escaped}\\s*`, "g");
    const matches = [...line.matchAll(regex)];
    if (matches.length >= 2) {
      const out = [];
      const head = line.slice(0, matches[0].index).trim();
      if (head) out.push(head.replace(/[:\-–—\s]+$/, "").trim());
      for (let i = 0; i < matches.length; i++) {
        const start = matches[i].index + matches[i][0].length;
        const end =
          i + 1 < matches.length ? matches[i + 1].index : line.length;
        const opt = line.slice(start, end).trim();
        if (opt) out.push(`${marker} ${opt}`);
      }
      return out.filter(Boolean);
    }
  }

  // Handle single or multiple lettered options separated by tab/spaces:
  // e.g. "2. Gender- \t a. Female" or "14. Do you own...? \t a. Yes b. No"
  const letterRegex =
    /(?:^|\t+|\s{2,}|\s(?=\([a-zA-Z]\)\s|[a-zA-Z][.)]\s))(\(?[a-zA-Z][.)])\s+/g;
  const matches = [...line.matchAll(letterRegex)];
  if (matches.length >= 1) {
    const firstIdx = matches[0].index;
    const head = line.slice(0, firstIdx).trim();
    // Only split if there are >=2 inline options OR a question precedes the first option
    const looksLikeQuestionHead =
      /^(?:Question\s+|Q\.?\s*)?\d+[.):-]\s+/i.test(head) ||
      head.endsWith("?") ||
      head.endsWith("-") ||
      head.endsWith(":");
    if (matches.length >= 2 || (firstIdx > 0 && looksLikeQuestionHead)) {
      const out = [];
      if (head) out.push(head);
      for (let i = 0; i < matches.length; i++) {
        const start = matches[i].index + matches[i][0].length;
        const end =
          i + 1 < matches.length ? matches[i + 1].index : line.length;
        const opt = line.slice(start, end).trim();
        const prefix = matches[i][1].replace(/^\(/, "");
        if (opt) out.push(`${prefix} ${opt}`);
      }
      if (out.length) return out;
    }
  }

  return [line];
}

function expandLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
    const cells = trimmed
      .slice(1, -1)
      .split("|")
      .map((c) => c.trim())
      .filter((c) => c && !/^[:\- ]+$/.test(c));
    if (!cells.length) return [];
    const out = [];
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      const numOnly = /^(?:Q\.?|Question)?\s*\d{1,3}[.):]?$/i.test(cell);
      if (numOnly && i + 1 < cells.length) {
        const prefix = /[.):]$/.test(cell) ? cell : `${cell}.`;
        out.push(...splitInlineChoices(`${prefix} ${cells[i + 1]}`));
        i++;
      } else {
        out.push(...splitInlineChoices(cell));
      }
    }
    return out;
  }
  return splitInlineChoices(trimmed);
}

function parseNumberedQuestion(line) {
  const m = line.match(
    /^(?:Question\s+|Q\.?\s*|\[)?([A-Za-z]?\d{1,3}(?:\.\d{1,2})?)(?:\]|\s*[.):-])\s+(.+)$/i,
  );
  if (!m) return null;
  if (/^\d{4}$/.test(m[1])) return null;
  return m[2].trim() || null;
}

function parseOptionLine(line) {
  for (const prefix of ["[ ]", "[x]", "[X]", "☐", "□", "☑", "- [ ]", "* [ ]"]) {
    if (line.startsWith(prefix)) {
      return { text: line.slice(prefix.length).trim(), isCheckbox: true };
    }
  }
  for (const prefix of ["•", "○", "◯", "●", "▪", "- ", "* "]) {
    if (line.startsWith(prefix)) {
      const text = line.slice(prefix.length).trim();
      if (text && !text.endsWith("?")) return { text, isCheckbox: false };
    }
  }
  const alpha = line.match(/^\(?([a-zA-Z])[.)]\s+(.+)$/);
  if (alpha) return { text: alpha[2].trim(), isCheckbox: false };
  const numOpt = line.match(/^\((\d{1,2})\)\s+(.+)$/);
  if (numOpt) return { text: numOpt[2].trim(), isCheckbox: false };
  return null;
}

function isSectionHeading(line) {
  const clean = line.replace(/^#+\s*/, "").trim();
  if (/^===+$/.test(clean)) return true;
  if (/^(?:Section|Part|Module)\s+(?:[IVXLCDM]+|\d+|[A-Z])\s*[:.\-\s]/i.test(clean)) {
    return clean.length <= 140;
  }
  if (/^Respondent Demographics/i.test(clean)) return true;
  return false;
}

function isLikertHeader(line) {
  return (
    /Strongly\s+Disagree/i.test(line) &&
    /Disagree/i.test(line) &&
    /Agree/i.test(line) &&
    /Strongly\s+Agree/i.test(line)
  );
}

function isMatrixHeader(line) {
  return (
    /(?:Awareness|Smart city service name)/i.test(line) &&
    /(?:Usage|Ease of Use|Familiarity)/i.test(line)
  );
}

function cleanLabel(text) {
  return text
    .replace(/\t+/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\*\*/g, "")
    .replace(/_{2,}/g, "")
    .replace(/[…]{2,}\s*$/g, "")
    .replace(/[\s\-:]+$/g, (m) => (m.includes("?") ? "?" : ""))
    .trim();
}

function inferQuestionFields(rawLabel, qualitative) {
  let label = cleanLabel(rawLabel);
  let kind = qualitative ? "long_text" : "text";
  let choices = [];
  let extra = {};

  const binary = label.match(/[\[(]\s*Yes\s*\/\s*No\s*[\])]\s*$/i);
  const options = label.match(/\(([^()]*\/[^()]*)\)\s*$/);
  const colon = label.match(/^([^:]+):\s*(.+\/.+)$/s);

  if (binary) {
    kind = "boolean";
    label = label.slice(0, binary.index).trim();
  } else if (
    options &&
    !/\b(?:Rs|USD|INR|DD\/MM|MM\/DD|Yes\/No|s\/he)\b/i.test(options[1]) &&
    options[1].split("/").every((s) => s.trim().length <= 40) &&
    !/multiple can be/i.test(options[1])
  ) {
    const values = options[1]
      .split("/")
      .map((v) => v.trim())
      .filter(Boolean);
    if (values.length > 1) {
      kind = "single";
      choices = values.map((v, i) => ({ code: `option_${i + 1}`, label: v }));
      label = label.slice(0, options.index).trim();
    }
  } else if (colon && colon[2].split("/").length >= 2 && colon[2].length <= 120) {
    const values = colon[2]
      .split("/")
      .map((v) => v.trim())
      .filter(Boolean);
    if (values.length > 1) {
      kind = "single";
      choices = values.map((v, i) => ({ code: `option_${i + 1}`, label: v }));
      label = colon[1].trim();
    }
  } else if (/scale of 1 to 5/i.test(label)) {
    kind = "integer";
    extra = { min: 1, max: 5 };
  } else if (/what percentage/i.test(label)) {
    kind = "decimal";
    extra = { min: 0, max: 100 };
  } else if (
    /\b(how many|at what age|how old|completed years|current age)\b/i.test(
      label,
    )
  ) {
    kind = "integer";
    extra = { min: 0 };
  } else if (
    /\b(date of|birth date|dob|dd\/mm\/yyyy|yyyy-mm-dd|interview date)\b/i.test(
      label,
    )
  ) {
    kind = "date";
  }

  return { label: label.replace(/:\s*$/, "").trim(), kind, choices, ...extra };
}

function detectConsentPreamble(lines) {
  const qMarker = lines.findIndex((l) =>
    /^(?:STRUCTURED QUESTIONNAIRE|QUESTIONNAIRE|Section\s+(?:[IVXLCDM]+|\d+)\s*:)/i.test(
      l.replace(/^#+\s*/, ""),
    ),
  );
  if (qMarker <= 0) return { bodyStart: 0, consentFound: false, summary: "" };
  const preamble = lines.slice(0, qMarker).join(" ");
  const consentFound = /INFORMED CONSENT|Consent Declaration/i.test(preamble);
  const aboutIdx = lines
    .slice(0, qMarker)
    .findIndex((l) => /^What is this study about\??/i.test(l));
  const summary =
    aboutIdx >= 0
      ? lines
          .slice(aboutIdx + 1, Math.min(aboutIdx + 4, qMarker))
          .map((l) => l.replace(/^[\-•]\s*/, "").trim())
          .join(" ")
          .slice(0, 400)
      : "";
  return { bodyStart: qMarker, consentFound, summary };
}

function finalizeInstrument(group) {
  for (const q of group.questions) {
    if (["single", "multiple"].includes(q.kind) && q.choices.length === 2) {
      const a = q.choices[0].label.trim().toLowerCase();
      const b = q.choices[1].label.trim().toLowerCase();
      if ((a === "yes" && b === "no") || (a === "no" && b === "yes")) {
        q.kind = "boolean";
        q.choices = [];
      }
    }
  }
}

// Split oversized instruments (> 200 items) into clean <= 200-item parts instead of failing.
function chunkOversizedGroup(group) {
  if (group.questions.length <= MAX_IMPORT_QUESTIONS) return [group];
  const parts = [];
  for (let i = 0; i < group.questions.length; i += MAX_IMPORT_QUESTIONS) {
    parts.push({
      title: `${group.title} (Part ${parts.length + 1})`,
      description: group.description,
      questions: group.questions.slice(i, i + MAX_IMPORT_QUESTIONS),
      wasSplitForSize: true,
    });
  }
  return parts;
}

export function parseQuestionnaires(text, split = true) {
  const words = countWords(text);
  if (words > MAX_IMPORT_WORDS) {
    throw new Error(
      `Split documents larger than ${MAX_IMPORT_WORDS.toLocaleString()} words before importing (received ${words.toLocaleString()} words).`,
    );
  }
  if (String(text || "").length > 500000) {
    throw new Error(
      "Document exceeds the 500,000-character safety limit. Split it into smaller instruments.",
    );
  }

  const rawLines = String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  if (!rawLines.length) {
    throw new Error("No question candidates found. Review the extracted text.");
  }

  const title = extractDocumentTitle(rawLines);
  const { bodyStart, consentFound, summary } = detectConsentPreamble(rawLines);
  const effectiveStart =
    bodyStart > 0 ? bodyStart : rawLines.length > 1 ? 1 : 0;

  const lines = rawLines.slice(effectiveStart).flatMap(expandLine);
  const groups = [];
  let counter = 0;
  let qualitative = false;
  let activeScale = null; // null | "likert" | "matrix_awareness"
  let group = {
    title,
    description:
      summary ||
      "Imported draft. Compare every item with the source before publication.",
    questions: [],
  };

  if (consentFound) {
    group.questions.push({
      id: "q_consent",
      label:
        "Have you read or heard the study information and voluntarily consented to participate as an eligible respondent?",
      kind: "boolean",
      required: true,
      choices: [],
    });
  }

  const pushGroup = () => {
    finalizeInstrument(group);
    if (group.questions.some((q) => q.kind !== "section")) {
      groups.push(group);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || /^[_.\-…\s]+$/.test(line)) continue;
    if (/^Data Analysis\s*(?:&|and)\s*Coding Guide/i.test(line)) break;
    if (/^(?:Research Objective|Instructions|STRUCTURED QUESTIONNAIRE)\s*:?$/i.test(line)) {
      continue;
    }

    if (isSectionHeading(line)) {
      const heading = line.replace(/^#+\s*/, "").trim();
      activeScale = null;
      if (split && !/^===+$/.test(heading)) {
        if (
          groups.length === 0 &&
          consentFound &&
          group.questions.length === 1 &&
          group.questions[0].id === "q_consent"
        ) {
          group.title = `${title} — Informed Consent`;
        }
        pushGroup();
        group = {
          title: `${title} — ${heading}`,
          description:
            summary ||
            "Imported draft. Compare every item with the source before publication.",
          questions: [],
        };
      }
      qualitative = /qualitative|in.depth/i.test(heading);
      if (!/^===+$/.test(heading)) {
        group.questions.push({
          id: `section_${++counter}`,
          kind: "section",
          label: heading,
          required: false,
          choices: [],
        });
      }
      continue;
    }

    if (isLikertHeader(line)) {
      activeScale = "likert";
      continue;
    }
    if (isMatrixHeader(line)) {
      activeScale = "matrix_awareness";
      continue;
    }
    if (MATRIX_NOISE_RE.test(line)) {
      continue;
    }

    // Numbered question (1., Q1., etc.)
    const numQ = parseNumberedQuestion(line);
    if (numQ) {
      let cleanedNumQ = numQ;
      if (activeScale === "matrix_awareness") {
        cleanedNumQ = cleanedNumQ.replace(MATRIX_TRAILING_SCALE_RE, "").trim();
      }
      const inferred = inferQuestionFields(cleanedNumQ, qualitative);
      if (!inferred.label) continue;
      if (activeScale === "likert" && inferred.choices.length === 0) {
        inferred.kind = "single";
        inferred.choices = LIKERT_STANDARD.map((lbl, idx) => ({
          code: `option_${idx + 1}`,
          label: lbl,
        }));
      } else if (
        activeScale === "matrix_awareness" &&
        inferred.choices.length === 0
      ) {
        inferred.kind = "single";
        inferred.choices = MATRIX_AWARENESS_SCALE.map((lbl, idx) => ({
          code: `option_${idx + 1}`,
          label: lbl,
        }));
      }
      group.questions.push({
        id: `q_import_${++counter}`,
        ...inferred,
        required: false,
      });
      continue;
    }

    // Choice option (a., b., f., [ ], ☐, etc.)
    const opt = parseOptionLine(line);
    if (opt) {
      const last = group.questions.at(-1);
      if (last && last.kind !== "section" && last.choices.length < 100) {
        // Inside a matrix service description (e.g. "21. ITS Consisting of: (1) ATCS (2) ..."),
        // parenthesized numbers "(1)" are sub-components, not answer choices when activeScale is matrix.
        if (activeScale === "matrix_awareness" && /^\(\d+\)/.test(line)) {
          last.label = `${last.label} ${opt.text}`.trim();
          continue;
        }
        last.choices.push({
          code: `option_${last.choices.length + 1}`,
          label: cleanLabel(opt.text) || opt.text,
        });
        const lower = last.label.toLowerCase();
        last.kind =
          opt.isCheckbox ||
          /multiple can be|select all|check all|tick all|multiple answers|all that apply/i.test(
            lower,
          )
            ? "multiple"
            : "single";
      }
      continue;
    }

    // Unnumbered standalone question or colon/slash prompt (e.g. "Do you use the service? [ Yes / No ]" or "Preferred mode: Online / In person")
    const looksLikeColonOptions =
      /^[^:]{2,80}:\s*[^/\n]+\/[^/\n]+/.test(line) ||
      /\[\s*Yes\s*\/\s*No\s*\]\s*$/i.test(line);
    const looksLikeStandaloneQuestion =
      line.endsWith("?") &&
      !/^(?:What is this study about|What will you be asked to do|Will your answers be kept private|Is participation voluntary)\??$/i.test(
        line,
      );
    const looksLikeFieldPrompt =
      /[_]{3,}\s*$/.test(line) &&
      !/^Other:/i.test(line) &&
      line.length <= 120;

    if (looksLikeColonOptions || looksLikeStandaloneQuestion || looksLikeFieldPrompt) {
      const inferred = inferQuestionFields(line, qualitative);
      if (inferred.label) {
        group.questions.push({
          id: `q_import_${++counter}`,
          ...inferred,
          required: false,
        });
      }
      continue;
    }

    // Continuation line for an active question (e.g. Q21 multi-line service description or wrapped question text)
    const prev = group.questions.at(-1);
    if (
      prev &&
      prev.kind !== "section" &&
      prev.label.length < 600 &&
      (activeScale === "matrix_awareness" ||
        (prev.choices.length === 0 && !/[?:]$/.test(prev.label) && line.length <= 160))
    ) {
      const cleanedCont = cleanLabel(
        line.replace(MATRIX_TRAILING_SCALE_RE, ""),
      );
      if (cleanedCont) {
        prev.label = `${prev.label} ${cleanedCont}`.trim();
      }
    }
  }
  pushGroup();

  if (
    split &&
    groups.length > 1 &&
    /Respondent Demographics/i.test(groups[0].title)
  ) {
    const demographics = groups.shift().questions;
    groups.forEach((instrument) => {
      instrument.questions = [
        ...demographics.map((question) => ({ ...question })),
        ...instrument.questions,
      ];
    });
  }

  if (!groups.length) {
    throw new Error("No question candidates found. Review the extracted text.");
  }

  const finalGroups = groups.flatMap(chunkOversizedGroup);
  return finalGroups.map((g) => ({
    title: g.title,
    description: g.description,
    questions: g.questions,
    warnings: [
      ...(g.wasSplitForSize
        ? [
            "This section exceeded 200 items and was automatically split into parts so every item is preserved.",
          ]
        : []),
      "All answers start optional (except consent gate when detected). Review inferred types, options, consent and branching before publishing.",
    ],
  }));
}
