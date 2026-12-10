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

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripTags(html) {
  return decodeHtmlEntities(
    String(html || "")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

export function docxHtmlToStructuredText(html) {
  let out = String(html || "")
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, "$1")
    .replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, tableInner) => {
      const rows = [];
      for (const rowMatch of tableInner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [];
        for (const cellMatch of rowMatch[1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)) {
          const val = stripTags(cellMatch[1]);
          if (val) cells.push(val);
        }
        if (cells.length) rows.push(cells.join("\t"));
      }
      return rows.length ? `\n${rows.join("\n")}\n` : "\n";
    })
    .replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_, listInner) => {
      let idx = 0;
      const items = [];
      for (const liMatch of listInner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
        const txt = stripTags(liMatch[1]);
        if (txt) items.push(`${++idx}. ${txt}`);
      }
      return items.length ? `\n${items.join("\n")}\n` : "\n";
    })
    .replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (_, listInner) => {
      const items = [];
      for (const liMatch of listInner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
        const txt = stripTags(liMatch[1]);
        if (txt) items.push(`- ${txt}`);
      }
      return items.length ? `\n${items.join("\n")}\n` : "\n";
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => `\n- ${stripTags(inner)}\n`)
    .replace(/<\/(?:h[1-6]|p|div)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  return decodeHtmlEntities(out)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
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
    const buffer = await file.arrayBuffer();
    const mammoth = await import("mammoth/mammoth.browser");
    if (typeof mammoth.convertToHtml === "function") {
      const htmlResult = await mammoth.convertToHtml({ arrayBuffer: buffer });
      text = docxHtmlToStructuredText(htmlResult.value || "");
    }
    if (!text.trim() && typeof mammoth.extractRawText === "function") {
      const result = await mammoth.extractRawText({ arrayBuffer: buffer });
      text = result.value || "";
    }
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

// Global table/score noise (never a question in any scale)
const GLOBAL_NOISE_RE =
  /^(?:Parameters|Smart city service name|Awareness\s+(?:Usage|Familiarity|Ease of Use).*|Sum of (?:all )?score|Total\s*score|Statement\s+Strongly\s+Disagree.*|\(CIRCLE YOUR SELECTED OPTION\)|(?:Not at all|Slightly|Moderately|Very|Extremely)\s+(?:aware|familiar)(?:\s+(?:Never|Rarely|Occasionally|Frequently|Very Frequently|Not at all|Slightly|Moderately|Very|Extremely|Very difficult|Difficult|Neither easy nor difficult|Neither easy nor|Easy|Very easy).*)?|(?:Never|Rarely|Occasionally|Frequently|Very Frequently)(?:\s+(?:Not at all|Slightly|Moderately|Very|Extremely|Very difficult|Difficult|Neither easy nor|Easy|Very easy).*)?|(?:Very difficult|Neither easy nor difficult|Neither easy nor|Very easy)(?:\s+.*)?)$/i;

// Single/wrapped cell fragments inside Smart City matrix tables
const MATRIX_CELL_FRAGMENT_RE =
  /^(?:Parameters|Smart city service(?:\s+name)?|name|Awareness|Usage|Familiarity(?:\s+with)?(?:\s+operating the)?(?:\s+service)?|with|operating the|service|Ease of Use|(?:Not at all|Slightly|Moderately|Very|Extremely)(?:\s+(?:aware|familiar))?|aware|familiar|Never|Rarely|Occasionally|Frequently|Very Frequently|Very difficult|Difficult|Neither easy(?:\s+nor(?:\s+difficult)?)?|nor difficult|difficult|Easy|Very easy)$/i;

const MATRIX_TRAILING_SCALE_RE =
  /\s+(?:Not at all aware|Slightly aware|Moderately aware|Very aware|Extremely aware|Not at all\b|Never|Rarely|Occasionally|Frequently|Very Frequently|Not at all familiar|Slightly familiar|Moderately familiar|Very familiar|Extremely familiar|Very difficult|Difficult|Neither easy nor difficult|Neither easy nor|Easy|Very easy)\b.*$/i;

function extractDocumentTitle(rawLines) {
  const studyLine = rawLines.find((l) => /^Study Title\s*:/i.test(l));
  if (studyLine) {
    return studyLine.replace(/^Study Title\s*:/i, "").trim().slice(0, 120);
  }
  const first = rawLines.find(
    (l) => !/^(?:Stakeholder|Page \d+|Funding Body)\b/i.test(l),
  );
  const cleaned = (first || "Imported questionnaire")
    .replace(/^#+\s*/, "")
    .replace(/\*\*/g, "")
    .trim();
  return (cleaned || "Imported questionnaire").slice(0, 120);
}

// Strip repeated running PDF page headers/footers (e.g. "Stakeholder: Oldest Old Person" on 13 pages)
function stripRepeatedHeaders(rawLines) {
  const counts = new Map();
  for (const line of rawLines) {
    const key = line.replace(/\s+/g, " ").trim().toLowerCase();
    if (!key || key.length > 100) continue;
    if (
      /^\d+[.)]\s/.test(key) ||
      parseOptionLine(line) ||
      PARAM_HEADING_RE.test(line) ||
      TYPE_HINT_RE.test(line)
    )
      continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return rawLines.filter((line) => {
    const key = line.replace(/\s+/g, " ").trim().toLowerCase();
    if (!key) return false;
    if (parseOptionLine(line) || PARAM_HEADING_RE.test(line) || TYPE_HINT_RE.test(line)) {
      return true;
    }
    const count = counts.get(key) || 0;
    if (
      count >= 3 &&
      !isSectionHeading(line) &&
      !isLikertHeader(line) &&
      !isMatrixHeader(line)
    ) {
      return false;
    }
    if (/^(?:Stakeholder|Page\s+\d+\s*(?:of\s*\d+)?)\s*:/i.test(line)) {
      return false;
    }
    return true;
  });
}

// Ignore cover pages, metadata tables, FAQ bullets, and consent preamble before the questionnaire starts.
const PARAM_HEADING_RE =
  /^(?:Awareness|Usage|Familiarity with operating the service|Ease of Use)$/i;

const TYPE_HINT_RE =
  /^(?:short\s+text\s*(?:or|\/)\s*number|short\s+text|long\s+text|text\s+answer|open\s+text|paragraph|descriptive|number|numeric|integer|whole\s+number|date)$/i;

const BULLET_CHARS = [
  "•",
  "\uf0b7",
  "●",
  "○",
  "◯",
  "◦",
  "▪",
  "▫",
  "■",
  "‣",
  "⁃",
  "∙",
  "- ",
  "* ",
];

function findQuestionnaireStart(rawLines) {
  const structuredIdx = rawLines.findIndex((l) =>
    /^(?:STRUCTURED QUESTIONNAIRE|PART\s+[IVX\d]+\s*[:.-]?\s*QUESTIONNAIRE)\s*$/i.test(
      l.replace(/^#+\s*/, "").trim(),
    ),
  );
  const firstSectionIdx = rawLines.findIndex((l) =>
    /^(?:Section|Part|Module)\s+(?:[IVXLCDM]+|\d+)\s*[:.-]/i.test(
      l.replace(/^#+\s*/, "").trim(),
    ),
  );

  // Determine brief study summary from "What is this study about?" for metadata description only
  const aboutLimit =
    structuredIdx > 0
      ? structuredIdx
      : firstSectionIdx > 0
        ? firstSectionIdx
        : Math.min(rawLines.length, 30);
  const aboutIdx = rawLines
    .slice(0, aboutLimit)
    .findIndex((l) => /^What is this study about\??$/i.test(l));
  const summary =
    aboutIdx >= 0
      ? rawLines
          .slice(aboutIdx + 1, Math.min(aboutIdx + 3, aboutLimit))
          .map((l) => l.replace(/^[\-•]\s*/, "").trim())
          .join(" ")
          .slice(0, 320)
      : "";

  if (structuredIdx >= 0) {
    return { startIdx: structuredIdx + 1, summary };
  }

  // If cover/consent metadata precedes Section I / Section 1, OR there are no numbered questions before Section 1, jump straight to Section 1
  if (firstSectionIdx > 0) {
    const preambleLines = rawLines.slice(0, firstSectionIdx);
    const preamble = preambleLines.join(" ");
    const hasCoverOrConsent =
      /Study Title|Funding Body|Principal Investigator|INFORMED CONSENT|Consent Declaration|What is this study about|Respondent Name|RESPONDENT DETAILS/i.test(
        preamble,
      );
    const hasNumberedQuestionBeforeSection = preambleLines.some((l) =>
      /^(?:Question\s+|Q\.?\s*)?\d+[.):]\s+/.test(l),
    );
    if (hasCoverOrConsent || !hasNumberedQuestionBeforeSection) {
      return { startIdx: firstSectionIdx, summary };
    }
  }

  return { startIdx: rawLines.length > 1 ? 1 : 0, summary };
}

function splitInlineChoices(line) {
  const multiQ = line.match(
    /^(.+?\?)\s+((?:Which|What|Who|Where|When|Why|How|Do|Does|Did|Are|Is|Have|Has|Had|Can|Could|Would|Will|If|Please)\b.+)$/i,
  );
  if (multiQ && (multiQ[2].includes("?") || /\([^()]*\/[^()]*\)\s*$/.test(multiQ[2]))) {
    return [
      ...splitInlineChoices(multiQ[1].trim()),
      ...splitInlineChoices(multiQ[2].trim()),
    ];
  }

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

  const letterRegex =
    /(?:^|\t+|\s{2,}|\s(?=\([a-zA-Z]\)\s|[a-zA-Z][.)]\s))(\(?[a-zA-Z][.)])\s+/g;
  const matches = [...line.matchAll(letterRegex)];
  if (matches.length >= 1) {
    const firstIdx = matches[0].index;
    const head = line.slice(0, firstIdx).trim();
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
  for (const prefix of BULLET_CHARS) {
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
    !isSectionHeading(line) &&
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
  const options = label.match(
    /\(((?:(?:Select all that apply|Check all that apply|Tick all that apply|Multiple(?:\s+options|\s+choices|\s+selections)?(?:\s+can be selected|\s+allowed)?|Choose(?:\s+all|\s+one)?)\s*:\s*)?)([^()]*\/[^()]*)\)\s*$/i,
  );
  const colon = label.match(/^([^:]+):\s*(.+\/.+)$/s);

  if (binary) {
    kind = "boolean";
    label = label.slice(0, binary.index).trim();
  } else if (
    options &&
    !/\b(?:Rs|USD|INR|DD\/MM|MM\/DD|s\/he)\b/i.test(options[2]) &&
    options[2].split("/").every((s) => s.trim().length > 0 && s.trim().length <= 120) &&
    !/multiple can be/i.test(options[2])
  ) {
    const values = options[2]
      .split("/")
      .map((v) => v.trim())
      .filter(Boolean);
    if (values.length > 1) {
      const hintPrefix = `${options[1] || ""} ${label.slice(0, options.index)}`;
      kind = /select all|check all|tick all|multiple/i.test(hintPrefix)
        ? "multiple"
        : "single";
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

  const rawLines = stripRepeatedHeaders(
    String(text || "")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );

  if (!rawLines.length) {
    throw new Error("No question candidates found. Review the extracted text.");
  }

  const title = extractDocumentTitle(rawLines);
  const { startIdx, summary } = findQuestionnaireStart(rawLines);

  // Split Markdown pipe-table rows cleanly while keeping tab-delimited PDF rows intact for columnar alignment
  const sourceLines = rawLines.slice(startIdx).flatMap((raw) => {
    if (raw.startsWith("|") && raw.endsWith("|")) {
      const cells = raw
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim())
        .filter((c) => c && !/^[:\- ]+$/.test(c));
      if (!cells.length) return [];
      const out = [];
      for (let i = 0; i < cells.length; i++) {
        const cell = cells[i];
        if (
          /^(?:Q\.?|Question)?\s*\d{1,3}[.):]?$/i.test(cell) &&
          i + 1 < cells.length
        ) {
          const prefix = /[.):]$/.test(cell) ? cell : `${cell}.`;
          out.push(`${prefix}\t${cells[i + 1]}`);
          i++;
        } else {
          out.push(cell);
        }
      }
      return out;
    }
    return [raw];
  });

  const groups = [];
  let counter = 0;
  let qualitative = false;
  let activeScale = null; // null | "likert" | "matrix_awareness"
  let explicitChoicesStarted = false;
  let group = {
    title,
    description:
      summary ||
      "Imported draft. Compare every item with the source before publication.",
    questions: [],
  };

  const pushGroup = () => {
    finalizeInstrument(group);
    if (group.questions.some((q) => q.kind !== "section")) {
      groups.push(group);
    }
  };

  let activeServiceBase = null;
  const addNumbered = (bodyText) => {
    let cleanedNumQ = bodyText;
    if (activeScale === "matrix_awareness") {
      cleanedNumQ = cleanedNumQ.replace(MATRIX_TRAILING_SCALE_RE, "").trim();
    }
    const inferred = inferQuestionFields(cleanedNumQ, qualitative);
    if (!inferred.label) return null;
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
    const q = {
      id: `q_import_${++counter}`,
      ...inferred,
      required: false,
    };
    group.questions.push(q);
    explicitChoicesStarted = false;
    activeServiceBase = activeScale
      ? null
      : { label: q.label, hasSubParam: false };
    return q;
  };

  const addOptionToLast = (opt, rawLine) => {
    const last = group.questions.at(-1);
    if (!last || last.kind === "section" || last.choices.length >= 100) return;
    if (activeScale === "matrix_awareness" && /^\(\d+\)/.test(rawLine)) {
      last.label = cleanLabel(`${last.label} ${rawLine}`);
      return;
    }
    const cleanOpt = cleanLabel(opt.text) || opt.text;
    if (last.choices.length === 0 && TYPE_HINT_RE.test(cleanOpt)) {
      const hint = cleanOpt.toLowerCase();
      if (hint.includes("long") || hint.includes("paragraph")) {
        last.kind = "long_text";
      } else if (
        hint === "date"
      ) {
        last.kind = "date";
      } else if (
        /^(?:number|numeric|integer|whole\s+number)$/.test(hint) ||
        (hint.includes("number") &&
          /\b(?:age|years|count|number|how many)\b/i.test(last.label))
      ) {
        last.kind = "integer";
      } else {
        last.kind = "text";
      }
      return;
    }
    last.choices.push({
      code: `option_${last.choices.length + 1}`,
      label: cleanOpt,
    });
    delete last.min;
    delete last.max;
    const lower = last.label.toLowerCase();
    last.kind =
      opt.isCheckbox ||
      /multiple\s+(?:options|choices|answers)|multiple\s+can\s+be|select\s+all|check\s+all|tick\s+all|all\s+that\s+apply/i.test(
        lower,
      )
        ? "multiple"
        : "single";
    explicitChoicesStarted = true;
  };

  const appendToActiveQuestion = (textChunk, forceQuestionLabel = false) => {
    const cleaned = cleanLabel(
      activeScale === "matrix_awareness"
        ? textChunk.replace(MATRIX_TRAILING_SCALE_RE, "")
        : textChunk,
    );
    if (!cleaned) return;
    if (
      activeScale === "matrix_awareness" &&
      MATRIX_CELL_FRAGMENT_RE.test(cleaned)
    ) {
      return;
    }
    const prev = group.questions.at(-1);
    if (!prev || prev.kind === "section") return;

    // Tabular left/middle column cells preceding an option column ALWAYS belong to the question wording.
    // Single-column wrapped lines after explicit choices started belong to the previous choice wording.
    if (
      !forceQuestionLabel &&
      !activeScale &&
      explicitChoicesStarted &&
      prev.choices.length > 0
    ) {
      const lastChoice = prev.choices.at(-1);
      lastChoice.label = cleanLabel(`${lastChoice.label} ${cleaned}`);
      return;
    }
    if (prev.label.length < 700) {
      prev.label = cleanLabel(`${prev.label} ${cleaned}`);
      if (activeServiceBase && !activeServiceBase.hasSubParam) {
        activeServiceBase.label = prev.label;
      }
    }
  };

  let seenNumberedInSection = false;
  let skippingInstructions = false;
  const processSingleSegment = (seg, isQuestionColumn = false) => {
    const line = seg.trim();
    if (!line || /^[_.\-…\s]+$/.test(line)) return;
    if (GLOBAL_NOISE_RE.test(line)) return;
    if (
      activeScale === "matrix_awareness" &&
      MATRIX_CELL_FRAGMENT_RE.test(line)
    ) {
      return;
    }
    if (/^\d{1,2}$/.test(line) && activeScale === "likert") return;

    const numQ = parseNumberedQuestion(line);
    if (numQ) {
      skippingInstructions = false;
      seenNumberedInSection = true;
      addNumbered(numQ);
      return;
    }

    const opt = parseOptionLine(line);
    if (opt && !isQuestionColumn) {
      skippingInstructions = false;
      addOptionToLast(opt, line);
      return;
    }

    if (/^Instructions\s*:/i.test(line)) {
      skippingInstructions = true;
      return;
    }

    // Sub-parameter blocks under Section IV service items (e.g. Awareness / Usage / Familiarity / Ease of Use)
    if (!isQuestionColumn && PARAM_HEADING_RE.test(line) && activeServiceBase) {
      skippingInstructions = false;
      const paramName = cleanLabel(line);
      if (!activeServiceBase.hasSubParam) {
        const currentQ = group.questions.at(-1);
        if (currentQ && currentQ.kind !== "section") {
          currentQ.label = `${activeServiceBase.label} — ${paramName}`;
          currentQ.choices = [];
        }
        activeServiceBase.hasSubParam = true;
      } else {
        group.questions.push({
          id: `q_import_${++counter}`,
          label: `${activeServiceBase.label} — ${paramName}`,
          kind: "single",
          choices: [],
          required: false,
        });
      }
      explicitChoicesStarted = false;
      return;
    }

    if (skippingInstructions) {
      return;
    }

    const prev = group.questions.at(-1);
    if (
      /^\(\s*Multiple\s+(?:options|choices|answers|selections)/i.test(line) &&
      prev &&
      prev.kind !== "section"
    ) {
      prev.label = cleanLabel(`${prev.label} ${line}`);
      if (prev.choices.length > 0) prev.kind = "multiple";
      return;
    }
    if (
      TYPE_HINT_RE.test(line) &&
      prev &&
      prev.kind !== "section" &&
      prev.choices.length === 0
    ) {
      const hint = line.toLowerCase();
      if (hint.includes("long") || hint.includes("paragraph")) {
        prev.kind = "long_text";
      } else if (hint === "date") {
        prev.kind = "date";
      } else if (
        /^(?:number|numeric|integer|whole\s+number)$/.test(hint) ||
        (hint.includes("number") &&
          /\b(?:age|years|count|number|how many)\b/i.test(prev.label))
      ) {
        prev.kind = "integer";
      } else {
        prev.kind = "text";
      }
      return;
    }
    const activeQuestionNeedsContinuation =
      prev &&
      prev.kind !== "section" &&
      !/[?]$/.test(prev.label) &&
      (isQuestionColumn ||
        (seenNumberedInSection &&
          !/^(?:Does|Do|Did|Is|Are|Was|Were|Have|Has|Had|Can|Could|Would|Will|Which|What|Who|Where|When|Why|How|On|If|Please)\b/.test(
            line,
          )));

    const looksLikeColonOptions =
      !activeQuestionNeedsContinuation &&
      (/^[^:]{2,80}:\s*[^/\n]+\/[^/\n]+/.test(line) ||
        /\[\s*Yes\s*\/\s*No\s*\]\s*$/i.test(line));
    const looksLikeStandaloneQuestion =
      !activeQuestionNeedsContinuation &&
      (line.endsWith("?") || /\?\s*\([^()]+\)\s*$/.test(line));
    const looksLikeFieldPrompt =
      !activeQuestionNeedsContinuation &&
      /[_]{3,}\s*$/.test(line) &&
      !/^Other:/i.test(line) &&
      line.length <= 120;

    if (
      looksLikeColonOptions ||
      looksLikeStandaloneQuestion ||
      looksLikeFieldPrompt
    ) {
      const inferred = inferQuestionFields(line, qualitative);
      if (inferred.label) {
        group.questions.push({
          id: `q_import_${++counter}`,
          ...inferred,
          required: false,
        });
        explicitChoicesStarted = false;
        activeServiceBase = null;
      }
      return;
    }

    appendToActiveQuestion(line, isQuestionColumn);
  };

  for (let i = 0; i < sourceLines.length; i++) {
    const rawLine = sourceLines[i].trim();
    if (!rawLine || /^[_.\-…\s]+$/.test(rawLine)) continue;
    if (/^Data Analysis\s*(?:&|and)\s*Coding Guide/i.test(rawLine)) break;
    if (
      /^(?:Research Objective|STRUCTURED QUESTIONNAIRE)\s*:?$/i.test(rawLine)
    ) {
      continue;
    }

    const rowText = rawLine.replace(/\t+/g, " ").replace(/\s{2,}/g, " ").trim();

    if (isSectionHeading(rowText)) {
      const heading = rowText.replace(/^#+\s*/, "").trim();
      activeScale = null;
      explicitChoicesStarted = false;
      seenNumberedInSection = false;
      activeServiceBase = null;
      skippingInstructions = false;
      if (split && !/^===+$/.test(heading)) {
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

    if (/^Instructions\s*:/i.test(rowText)) {
      skippingInstructions = true;
      continue;
    }

    if (isLikertHeader(rowText)) {
      activeScale = "likert";
      skippingInstructions = false;
      continue;
    }
    if (isMatrixHeader(rowText)) {
      activeScale = "matrix_awareness";
      skippingInstructions = false;
      continue;
    }
    if (GLOBAL_NOISE_RE.test(rowText)) {
      continue;
    }

    // Handle tab-delimited columnar table rows (PDF / Word copy-paste)
    if (rawLine.includes("\t")) {
      const rawCells = rawLine
        .split(/\t+/)
        .map((c) => c.trim())
        .filter((c) => c && !/^[_.\-…\s]+$/.test(c));
      if (!rawCells.length) continue;

      // Rejoin PDF hanging-indent bullet rows like "•\tFemale" into "• Female"
      if (
        rawCells.length >= 2 &&
        (/^[\u2022\uf0b7\u25cf\u25cb\u25ef\u25e6\u25aa\u25ab\u2023\u2043\u2219\u25a0\-*]$/.test(
          rawCells[0],
        ) ||
          ["[ ]", "[x]", "[X]", "☐", "□", "☑"].includes(rawCells[0]))
      ) {
        const joinedBullet = `${rawCells[0]} ${rawCells.slice(1).join(" ")}`;
        processSingleSegment(joinedBullet);
        continue;
      }

      const isMatrixCell = (c) =>
        GLOBAL_NOISE_RE.test(c) ||
        (activeScale === "matrix_awareness" && MATRIX_CELL_FRAGMENT_RE.test(c));

      const bareNumMatch = rawCells[0].match(
        /^(?:Question\s+|Q\.?\s*)?(\d{1,3})[.):]?$/i,
      );
      if (bareNumMatch && rawCells.length >= 2) {
        const qParts = [];
        let k = 1;
        while (k < rawCells.length) {
          const cell = rawCells[k];
          if (parseOptionLine(cell) || isMatrixCell(cell)) break;
          const pieces = splitInlineChoices(cell);
          if (pieces.length > 1) {
            qParts.push(pieces[0]);
            seenNumberedInSection = true;
            addNumbered(qParts.join(" "));
            for (const p of pieces.slice(1)) processSingleSegment(p);
            qParts.length = 0;
            k++;
            break;
          }
          qParts.push(cell);
          k++;
        }
        if (qParts.length) {
          seenNumberedInSection = true;
          addNumbered(qParts.join(" "));
        }
        for (let m = k; m < rawCells.length; m++) {
          for (const seg of splitInlineChoices(rawCells[m])) {
            processSingleSegment(seg);
          }
        }
        continue;
      }

      const firstPieces = splitInlineChoices(rawCells[0]);
      const firstIsNum = parseNumberedQuestion(firstPieces[0]);
      if (firstIsNum) {
        for (const seg of firstPieces) processSingleSegment(seg);
        for (let m = 1; m < rawCells.length; m++) {
          const cell = rawCells[m];
          if (isMatrixCell(cell)) continue;
          for (const seg of splitInlineChoices(cell)) {
            processSingleSegment(seg);
          }
        }
        continue;
      }

      // Unnumbered columnar row: e.g. ["education completed", "b. Under graduation"]
      // or ["System (ITS)", "Slightly aware", "Rarely", "Difficult"]
      const hasLaterOptionOrScale =
        rawCells.length >= 2 &&
        rawCells.slice(1).some((c) => Boolean(parseOptionLine(c)) || isMatrixCell(c));
      for (let m = 0; m < rawCells.length; m++) {
        const cell = rawCells[m];
        if (isMatrixCell(cell)) continue;
        const inLeftQuestionCol =
          m === 0 && hasLaterOptionOrScale && !parseOptionLine(cell);
        for (const seg of splitInlineChoices(cell)) {
          processSingleSegment(seg, inLeftQuestionCol);
        }
      }
      continue;
    }

    for (const seg of splitInlineChoices(rawLine)) {
      processSingleSegment(seg);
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
      "All answers start optional. Review inferred types, options, consent and branching before publishing.",
    ],
  }));
}

const BROWSER_GEMINI_SYSTEM = `Convert raw questionnaire text into clean JSON, ignoring cover pages, metadata (Funding Body, Principal Investigator, Date), Respondent Name/City, FAQ bullets, Informed Consent blocks, page headers, Instructions, and score summary rows. Keep every section heading (kind:"section") and every real question in order with kind in [section,text,long_text,integer,decimal,boolean,single,multiple,date], clean label (without leading numbers), and choices:["Opt 1",...]. Convert "Short text"/"Short text or number" into text/integer (choices:[]). Split multi-parameter service blocks (Awareness, Usage, Familiarity, Ease of Use) into separate single questions. Return strictly JSON: {"drafts":[{"title":"...","description":"...","questions":[{"kind":"...","label":"...","choices":[]}]}]}`;

function normalizeAiDrafts(payload, modelUsed) {
  const valid = new Set(["section", "text", "long_text", "integer", "decimal", "boolean", "single", "multiple", "date"]);
  const rawDrafts = Array.isArray(payload?.drafts) ? payload.drafts : payload?.questions ? [payload] : [];
  let c = 0;
  const out = [];
  for (const d of rawDrafts) {
    const qs = [];
    for (const q of Array.isArray(d?.questions) ? d.questions : []) {
      const label = String(q?.label || "").trim();
      if (!label) continue;
      let kind = valid.has(q?.kind) ? q.kind : "text";
      let choices = (Array.isArray(q?.choices) ? q.choices : [])
        .map((ch, idx) => {
          const l = String(typeof ch === "string" ? ch : ch?.label || "").trim();
          return l ? { code: `option_${idx + 1}`, label: l } : null;
        })
        .filter(Boolean);
      if (kind === "section") choices = [];
      else if (choices.length === 2 && choices.every((ch) => ["yes", "no"].includes(ch.label.toLowerCase()))) {
        kind = "boolean";
        choices = [];
      } else if (choices.length > 0 && !["single", "multiple"].includes(kind)) {
        kind = "single";
      } else if (choices.length === 0 && ["single", "multiple"].includes(kind)) {
        kind = "text";
      }
      qs.push({ id: kind === "section" ? `section_${++c}` : `q_import_${++c}`, kind, label, required: false, choices });
    }
    if (!qs.some((q) => q.kind !== "section")) continue;
    for (let i = 0; i < qs.length; i += MAX_IMPORT_QUESTIONS) {
      out.push({
        title: String(d?.title || "Imported questionnaire").trim().slice(0, 120) + (qs.length > MAX_IMPORT_QUESTIONS ? ` (Part ${Math.floor(i / MAX_IMPORT_QUESTIONS) + 1})` : ""),
        description: String(d?.description || "AI-extracted draft. Review questions before publishing.").trim().slice(0, 400),
        questions: qs.slice(i, i + MAX_IMPORT_QUESTIONS),
        warnings: [`Structured with ${modelUsed}. Review wording, question types, choices, and branching before publishing.`],
        aiExtracted: true,
        aiModel: modelUsed,
      });
    }
  }
  return out;
}

async function callBrowserGemini(apiKey, text, split) {
  const models = ["gemini-2.5-flash-lite", "gemini-2.5-flash"];
  const prompt = `Split mode: ${split ? "Split drafts per major section" : "Keep everything in ONE single draft inside drafts"}.\n\nDOCUMENT:\n${text.slice(0, 120000)}`;
  let lastErr = "Gemini call failed";
  for (const model of models) {
    for (const withJsonMime of [true, false]) {
      try {
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: BROWSER_GEMINI_SYSTEM }] },
              contents: [{ role: "user", parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0.1,
                ...(withJsonMime ? { responseMimeType: "application/json" } : {}),
              },
            }),
            signal: AbortSignal.timeout(18000),
          },
        );
        if (!r.ok) {
          lastErr = `${model} (${r.status})`;
          if (r.status === 400 && withJsonMime) continue;
          if ([400, 403, 404, 429, 503].includes(r.status)) break;
          throw new Error(lastErr);
        }
        const data = await r.json();
        const parts = data?.candidates?.[0]?.content?.parts || [];
        const txt =
          parts.find((p) => typeof p?.text === "string" && !p?.thought)?.text ||
          parts.map((p) => p?.text || "").join("\n");
        const cleaned = txt
          .replace(/^```(?:json)?\s*/i, "")
          .replace(/```\s*$/i, "")
          .trim();
        const start = cleaned.indexOf("{");
        const end = cleaned.lastIndexOf("}");
        const parsed = JSON.parse(start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned);
        const drafts = normalizeAiDrafts(parsed, model);
        if (drafts.length) return drafts;
      } catch (e) {
        lastErr = e?.message || String(e);
      }
    }
  }
  throw new Error(lastErr);
}

export async function fetchGoogleFormOrDoc(url, split = false, { onProgress, skipNetwork = false } = {}) {
  const cleanUrl = String(url || "").trim();
  if (!cleanUrl) throw new Error("Paste a public Google Form or Google Doc link.");
  onProgress?.({
    phase: "ai",
    percent: 35,
    message: "Fetching Google Form / Doc…",
  });
  const resp = await fetch("/api/ai-extract", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task: "fetch_google", url: cleanUrl }),
    signal: AbortSignal.timeout(18000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.error) {
    throw new Error(data.error || "Unable to fetch that Google Form or Doc.");
  }
  if (Array.isArray(data.drafts) && data.drafts.length > 0) {
    onProgress?.({
      phase: "done",
      percent: 100,
      message: "Imported from Google Forms structure",
    });
    return { drafts: data.drafts, rawText: "" };
  }
  if (data.text) {
    const drafts = await extractWithAI(data.text, split, { onProgress, skipNetwork });
    return { drafts, rawText: data.text };
  }
  throw new Error("No questions found in the linked Google Form or Doc.");
}

export async function extractWithAI(
  text,
  split = false,
  { apiKey = "", onProgress, skipNetwork = false } = {},
) {
  const words = countWords(text);
  if (words > MAX_IMPORT_WORDS) {
    throw new Error(
      `Split documents larger than ${MAX_IMPORT_WORDS.toLocaleString()} words before importing (received ${words.toLocaleString()} words).`,
    );
  }
  let aiFallbackNote = "";
  const trimmedKey = String(apiKey || "").trim();
  const isGoogleKey = trimmedKey.startsWith("AQ.") || trimmedKey.startsWith("AIza");

  if (!skipNetwork && typeof fetch === "function") {
    try {
      onProgress?.({
        phase: "ai",
        percent: 82,
        message: "Structuring questions & options with Gemini 2.5 Flash-Lite…",
      });
      const resp = await fetch("/api/ai-extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ task: "extract", text, split, apiKey: trimmedKey }),
        signal: AbortSignal.timeout(26000),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data?.available && Array.isArray(data.drafts) && data.drafts.length > 0) {
          const modelUsed = data.model || "google/gemini-2.5-flash-lite";
          onProgress?.({
            phase: "done",
            percent: 100,
            message: `Structured ${data.drafts.length} draft${data.drafts.length === 1 ? "" : "s"} with ${modelUsed}`,
          });
          return data.drafts.map((d) => ({ ...d, aiModel: modelUsed }));
        }
        if (data?.reason && data.reason !== "no_ai_key") {
          aiFallbackNote = `AI Gateway (${data.reason}) unavailable; used smart local parser.`;
        }
      }
    } catch {
      /* Server endpoint unavailable; fallback below */
    }

    if (trimmedKey && isGoogleKey) {
      try {
        onProgress?.({
          phase: "ai",
          percent: 88,
          message: "Connecting directly to Gemini 2.5 Flash-Lite…",
        });
        const directDrafts = await callBrowserGemini(trimmedKey, text, split);
        onProgress?.({
          phase: "done",
          percent: 100,
          message: `Structured with ${directDrafts[0]?.aiModel || "gemini-2.5-flash-lite"}`,
        });
        return directDrafts;
      } catch (e) {
        aiFallbackNote = `Gemini API (${e?.message || "unavailable"}); used smart local parser.`;
      }
    }
  }

  const fallback = parseQuestionnaires(text, split);
  if (aiFallbackNote) {
    return fallback.map((d) => ({
      ...d,
      warnings: [aiFallbackNote, ...(d.warnings || [])],
    }));
  }
  return fallback;
}
