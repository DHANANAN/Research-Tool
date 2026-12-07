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
          if (gap > 28) line += "   ";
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
  } else if (
    /\.(txt|md|markdown)$/i.test(name) ||
    type.startsWith("text/")
  ) {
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

// ── Scattered & blocky questionnaire parser ───────────────────────────────────

function splitInlineOptions(line) {
  const results = [];
  const boxMarkers = ["[ ]", "[x]", "[X]", "☐", "□", "○", "◯", "●"];
  for (const marker of boxMarkers) {
    const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(?:^|\\s)${escaped}\\s*`, "g");
    const matches = [...line.matchAll(regex)];
    if (matches.length >= 2) {
      const head = line.slice(0, matches[0].index).trim();
      if (head) results.push(head.replace(/[:\-–—\s]+$/, "").trim());
      for (let i = 0; i < matches.length; i++) {
        const start = matches[i].index + matches[i][0].length;
        const end =
          i + 1 < matches.length ? matches[i + 1].index : line.length;
        const opt = line.slice(start, end).trim();
        if (opt) results.push(`${marker} ${opt}`);
      }
      return results.filter(Boolean);
    }
  }

  const letterRegex =
    /(?:^|\s{2,}|\s(?=\([a-hA-H]\)|[a-hA-H][.)]\s))(\(?[a-hA-H][.)])\s+/g;
  const letterMatches = [...line.matchAll(letterRegex)];
  if (letterMatches.length >= 2) {
    const head = line.slice(0, letterMatches[0].index).trim();
    if (head) results.push(head.replace(/[:\-–—\s]+$/, "").trim());
    for (let i = 0; i < letterMatches.length; i++) {
      const start = letterMatches[i].index + letterMatches[i][0].length;
      const end =
        i + 1 < letterMatches.length
          ? letterMatches[i + 1].index
          : line.length;
      const opt = line.slice(start, end).trim();
      const prefix = letterMatches[i][1].replace(/^\(/, "");
      if (opt) results.push(`${prefix} ${opt}`);
    }
    return results.filter(Boolean);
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
        out.push(...splitInlineOptions(`${prefix} ${cells[i + 1]}`));
        i++;
      } else {
        out.push(...splitInlineOptions(cell));
      }
    }
    return out;
  }
  return splitInlineOptions(trimmed);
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

function isSectionBlock(block) {
  const clean = block.replace(/^#+\s*/, "").trim();
  return (
    /^===+$/.test(clean) ||
    /^(?:Section|Part|Module)\s+[A-Z0-9]+\s*[:.\-\s]/i.test(clean) ||
    /^Respondent Demographics/i.test(clean)
  );
}

function cleanQuestionLabel(text) {
  return text
    .replace(
      /^(?:Question\s+|Q\.?\s*|\[)?(?:[A-Za-z]?\d{1,3}(?:\.\d{1,2})?)(?:\]|\s*[.):-])\s+/i,
      "",
    )
    .replace(/\*\*/g, "")
    .replace(/__/g, "")
    .replace(/[_…]{2,}\s*$/g, "")
    .trim();
}

function inferQuestionFields(rawLabel, qualitative) {
  let label = cleanQuestionLabel(rawLabel);
  let kind = qualitative ? "long_text" : "text";
  let choices = [];
  let extra = {};

  const binary = label.match(/[\[(]\s*Yes\s*\/\s*No\s*[\])]\s*$/i);
  const options = label.match(/\(([^()]*\/[^()]*)\)\s*$/);
  const colon = label.match(/^([^:]+):\s*(.+\/.+)$/s);

  if (binary) {
    kind = "boolean";
    label = label.slice(0, binary.index).trim();
  } else if (options || colon) {
    const match = options || colon;
    const values = (options ? match[1] : match[2])
      .split("/")
      .map((v) => v.trim())
      .filter(Boolean);
    if (values.length > 1) {
      kind = "single";
      choices = values.map((v, index) => ({
        code: `option_${index + 1}`,
        label: v,
      }));
      label = options
        ? label.slice(0, match.index).trim()
        : match[1].trim();
    }
  } else if (/scale of 1 to 5/i.test(label)) {
    kind = "integer";
    extra = { min: 1, max: 5 };
  } else if (/what percentage/i.test(label)) {
    kind = "decimal";
    extra = { min: 0, max: 100 };
  } else if (/how many|at what age|how old|completed years/i.test(label)) {
    kind = "integer";
    extra = { min: 0 };
  } else if (
    /\b(date of|birth date|dob|dd\/mm\/yyyy|yyyy-mm-dd|interview date)\b/i.test(
      label,
    )
  ) {
    kind = "date";
  }

  label = label.replace(/:\s*$/, "").trim();
  return { label, kind, choices, ...extra };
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

  const expandedText = String(text || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .flatMap((line) => (line.trim() ? expandLine(line) : [""]))
    .join("\n");

  const blocks = expandedText
    .split(
      /\n\s*\n|\n(?=\s*(?:(?:Question\s+|Q\.?\s*)?\d+[.):]\s|#{1,4}\s|(?:Section|Part|Module)\s+[A-Z0-9]+\s*[:.\-\s]|Respondent Demographics|===+))/i,
    )
    .map((value) => value.trim())
    .filter(Boolean);

  const title =
    blocks[0]?.replace(/^#+\s*/, "").replace(/\*\*/g, "").trim() ||
    "Imported questionnaire";
  const groups = [];
  let group = { title, questions: [] };
  let counter = 0;
  let qualitative = false;

  const finalizeGroup = (target) => {
    for (const q of target.questions) {
      if (["single", "multiple"].includes(q.kind) && q.choices.length === 2) {
        const a = q.choices[0].label.trim().toLowerCase();
        const b = q.choices[1].label.trim().toLowerCase();
        if ((a === "yes" && b === "no") || (a === "no" && b === "yes")) {
          q.kind = "boolean";
          q.choices = [];
        }
      }
    }
  };
  const push = () => {
    finalizeGroup(group);
    if (group.questions.some((q) => q.kind !== "section")) groups.push(group);
  };

  for (const block of blocks.slice(1)) {
    if (/^Data Analysis\s*(?:&|and)\s*Coding Guide/i.test(block)) break;
    if (/^Research Objective:|^Instructions:/i.test(block)) continue;
    if (isSectionBlock(block)) {
      const heading = block.replace(/^#+\s*/, "").trim();
      if (split && !/^===+$/.test(heading)) {
        push();
        group = { title: `${title} — ${heading}`, questions: [] };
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

    const subLines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const firstOpt = subLines[0] ? parseOptionLine(subLines[0]) : null;
    if (subLines.length === 1 && firstOpt) {
      const last = group.questions.at(-1);
      if (last && last.kind !== "section" && last.choices.length < 100) {
        last.choices.push({
          code: `option_${last.choices.length + 1}`,
          label: firstOpt.text,
        });
        const lower = last.label.toLowerCase();
        last.kind =
          firstOpt.isCheckbox ||
          /select all|check all|tick all|multiple answers|all that apply/i.test(
            lower,
          )
            ? "multiple"
            : "single";
      }
      continue;
    }

    const questionLines = [];
    const inlineOpts = [];
    for (const sl of subLines) {
      const parsedOpt = parseOptionLine(sl);
      if (parsedOpt && questionLines.length > 0) {
        inlineOpts.push(parsedOpt);
      } else {
        questionLines.push(sl);
      }
    }

    const mergedLabel = questionLines.join(" ").trim();
    const inferred = inferQuestionFields(mergedLabel, qualitative);
    if (!inferred.label) continue;

    if (inlineOpts.length > 0 && inferred.choices.length === 0) {
      const hasCheckbox = inlineOpts.some((o) => o.isCheckbox);
      inferred.choices = inlineOpts.slice(0, 100).map((o, idx) => ({
        code: `option_${idx + 1}`,
        label: o.text,
      }));
      inferred.kind =
        hasCheckbox ||
        /select all|check all|tick all|multiple answers|all that apply/i.test(
          inferred.label,
        )
          ? "multiple"
          : "single";
    }

    group.questions.push({
      id: `q_import_${++counter}`,
      ...inferred,
      required: false,
    });
  }
  push();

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
  if (groups.some((g) => g.questions.length > MAX_IMPORT_QUESTIONS)) {
    throw new Error(
      "More than 200 items in one instrument. Enable separate-section drafts or split the document. Nothing has been truncated.",
    );
  }
  return groups.map((g) => ({
    ...g,
    description:
      "Imported draft. Compare every item with the source before publication.",
    warnings: [
      "All answers start optional. Review inferred types, options, consent and branching. Headings are preserved; the analysis guide is not a question.",
    ],
  }));
}
