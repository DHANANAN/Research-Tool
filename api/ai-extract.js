/* Locked low-cost Gemini AI endpoint (google/gemini-2.5-flash-lite) powered by
 * Vercel AI Gateway (AI SDK) with safe Google Gemini REST fallback when only
 * GEMINI_API_KEY / GOOGLE_API_KEY is configured, plus Google Forms/Docs import.
 */

const GATEWAY_MODEL = "google/gemini-2.5-flash-lite";
const DIRECT_GEMINI_MODELS = ["gemini-2.5-flash-lite", "gemini-2.5-flash"];

const VALID_KINDS = new Set([
  "section",
  "text",
  "long_text",
  "integer",
  "decimal",
  "boolean",
  "single",
  "multiple",
  "date",
]);

const SYSTEM_PROMPT = `You are a precision research-instrument parser. Convert raw document text (from PDF, DOCX, Markdown, Google Docs, or pasted text) into clean structured survey JSON.

STRICT EXTRACTION RULES:
1. EXCLUDE all non-questionnaire front matter and noise:
   - Cover pages, study metadata (Funding Body, Principal Investigator, Research Associate, Institution, Date),
   - Respondent administrative header fields (Respondent Name, Respondent City, Date),
   - Study FAQ prose ("What is this study about?", etc.),
   - Informed Consent Form / Consent Declaration blocks at the start (unless they are explicit survey items after consent headings),
   - Running page headers/footers (e.g. "Stakeholder: ...", "Page X of Y"),
   - "Instructions: ..." paragraphs and "(CIRCLE YOUR SELECTED OPTION)",
   - Matrix scoring summary rows ("Sum of score", "Total Score").
2. EXTRACT every real section heading (kind: "section") and every real question in exact order:
   - Preserve section headings cleanly (e.g. "Section I: Socio demographic profile").
   - Strip leading question numbers ("1.", "2.", "Q1.") from question labels.
   - Automatically detect all answer options/choices (whether bulleted, lettered a./b./c., checkbox, slash-separated inside "(Select all that apply: A / B / C)", or tabular).
   - Split adjacent questions in the same paragraph into separate questions.
   - If a hint says "Short text", "Short text or number", "Long text", "Number", or "Date", DO NOT add it as a choice; set choices: [] and pick integer/text/long_text/date appropriately.
   - If choices are strictly ["Yes", "No"] (2 options), use kind: "boolean" and choices: [].
   - If question mentions "multiple", "select all", "check all", "tick all", or uses checkboxes, use kind: "multiple".
   - If a numbered service has parameter sub-blocks ("Awareness", "Usage", "Familiarity with operating the service", "Ease of Use"), create a separate "single" question per parameter (e.g. "Indore 311 App — Awareness") with its respective choices.
   - For Likert statement tables (Strongly Disagree .. Strongly Agree), attach all 5 choices to each statement question.

Return ONLY valid JSON matching this exact shape:
{
  "drafts": [
    {
      "title": "Clean concise study/instrument title",
      "description": "Brief 1-sentence study description",
      "questions": [
        {
          "kind": "section | text | long_text | integer | decimal | boolean | single | multiple | date",
          "label": "Clean question or section wording",
          "choices": ["Option 1", "Option 2"]
        }
      ]
    }
  ]
}`;

const ANALYZE_SYSTEM = `You are a careful academic research statistician and qualitative analyst. Analyze ONLY the verified aggregated dataset digest provided.
STRICT ACCURACY RULES:
- Cite ONLY exact numbers, percentages, sample sizes (n), and verbatim excerpts present in the digest. NEVER invent statistics or misinterpret skipped items.
- Respect answered_count vs applicable_count accurately.
- Return strictly valid JSON with keys:
  {
    "headline": "1 crisp headline summarizing the dataset state",
    "executiveSummary": ["3 to 5 concrete bullet points with observed numbers"],
    "keyPatterns": ["3 to 5 notable quantitative distributions, disparities, or risk signals"],
    "qualitativeThemes": ["2 to 4 themes from open-text answers, or state that no open-text responses were recorded"],
    "dataQuality": ["2 to 3 observations about completion rate, missing slots, or collector balance"],
    "recommendations": ["2 to 3 actionable study or policy next steps grounded in findings"]
  }`;

function resolveCredentials(env, userKey) {
  const manual = String(userKey || "").trim();
  const gatewayEnv = String(env.AI_GATEWAY_API_KEY || "").trim();
  const geminiEnv = String(env.GEMINI_API_KEY || env.GOOGLE_API_KEY || "").trim();

  if (manual && !manual.startsWith("hf_")) {
    if (manual.startsWith("AIza") || manual.startsWith("AQ.")) {
      return { mode: "gemini_direct", key: manual };
    }
    return { mode: "gateway", key: manual };
  }
  if (gatewayEnv) {
    return { mode: "gateway", key: gatewayEnv };
  }
  if (geminiEnv) {
    return { mode: "gemini_direct", key: geminiEnv };
  }
  return null;
}

const HF_ASR_MODELS = [
  "openai/whisper-large-v3-turbo",
  "openai/whisper-large-v3",
];

async function callHuggingFaceWhisper(hfKey, audioBase64, mimeType) {
  const bytes = Buffer.from(audioBase64, "base64");
  const cleanMime = String(mimeType || "audio/webm").split(";")[0].trim() || "audio/webm";
  let lastErr = "Hugging Face Whisper unavailable";
  for (const model of HF_ASR_MODELS) {
    try {
      const resp = await fetch(
        `https://router.huggingface.co/hf-inference/models/${model}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${hfKey}`,
            "Content-Type": cleanMime,
          },
          body: bytes,
          signal: AbortSignal.timeout(22000),
        },
      );
      if (!resp.ok) {
        const msg = await resp.text().catch(() => "");
        lastErr = `${model} (${resp.status})${msg ? `: ${msg.slice(0, 120)}` : ""}`;
        continue;
      }
      const data = await resp.json();
      const txt = String(
        data?.text || (Array.isArray(data) ? data[0]?.text : "") || "",
      ).trim();
      if (txt) return { transcript: txt, modelUsed: model };
      lastErr = `Empty transcription from ${model}`;
    } catch (e) {
      lastErr = e?.message || String(e);
    }
  }
  throw new Error(lastErr);
}

function parseJsonClean(raw) {
  const cleaned = String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  return JSON.parse(start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned);
}

async function callGatewayText(key, { systemPrompt, userPrompt, messages }) {
  const { generateText, createGateway } = await import("ai");
  const gw = createGateway({ apiKey: key });
  const options = {
    model: gw(GATEWAY_MODEL),
    temperature: 0.15,
    abortSignal: AbortSignal.timeout(25000),
    ...(systemPrompt ? { system: systemPrompt } : {}),
    ...(messages ? { messages } : { prompt: userPrompt }),
  };
  const { text } = await generateText(options);
  if (!String(text || "").trim()) {
    throw new Error("Empty response from Vercel AI Gateway.");
  }
  return { text: text.trim(), modelUsed: GATEWAY_MODEL };
}

async function callDirectGemini(key, { systemPrompt, contents, responseMimeType }) {
  let lastErr = "Gemini request failed";
  for (const model of DIRECT_GEMINI_MODELS) {
    const attemptModes = responseMimeType ? [true, false] : [false];
    for (const withJsonMime of attemptModes) {
      try {
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": key,
            },
            body: JSON.stringify({
              ...(systemPrompt
                ? { systemInstruction: { parts: [{ text: systemPrompt }] } }
                : {}),
              contents,
              generationConfig: {
                temperature: 0.15,
                ...(withJsonMime ? { responseMimeType: "application/json" } : {}),
              },
            }),
            signal: AbortSignal.timeout(18000),
          },
        );
        if (!resp.ok) {
          const errBody = await resp.text().catch(() => "");
          lastErr = `${model} (${resp.status})${errBody.includes("quota") ? " quota exceeded" : ""}`;
          if (resp.status === 400 && withJsonMime) continue;
          if ([400, 403, 404, 429, 503].includes(resp.status)) break;
          throw new Error(lastErr);
        }
        const data = await resp.json();
        const parts = data?.candidates?.[0]?.content?.parts || [];
        const textPart =
          parts.find((p) => typeof p?.text === "string" && !p?.thought)?.text ||
          parts.map((p) => p?.text || "").join("\n");
        if (!textPart.trim()) {
          lastErr = `Empty response from ${model}`;
          continue;
        }
        return { text: textPart.trim(), modelUsed: model };
      } catch (e) {
        lastErr = e?.message || String(e);
      }
    }
  }
  throw new Error(lastErr);
}

async function runLockedGemini(creds, { systemPrompt, userPrompt, expectJson, messages }) {
  if (creds.mode === "gateway") {
    const res = await callGatewayText(creds.key, {
      systemPrompt,
      userPrompt,
      messages,
    });
    return {
      result: expectJson ? parseJsonClean(res.text) : res.text,
      modelUsed: res.modelUsed,
    };
  }
  const contents = messages
    ? messages.map((m) => ({
        role: "user",
        parts: (Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content) }]).map((part) =>
          part.type === "file"
            ? { inlineData: { mimeType: part.mediaType, data: part.data } }
            : { text: part.text },
        ),
      }))
    : [{ role: "user", parts: [{ text: userPrompt }] }];

  const res = await callDirectGemini(creds.key, {
    systemPrompt,
    contents,
    responseMimeType: expectJson ? "application/json" : undefined,
  });
  return {
    result: expectJson ? parseJsonClean(res.text) : res.text,
    modelUsed: res.modelUsed,
  };
}

function normalizeDrafts(payload) {
  const rawDrafts = Array.isArray(payload?.drafts)
    ? payload.drafts
    : Array.isArray(payload)
      ? payload
      : payload?.questions
        ? [payload]
        : [];
  let counter = 0;
  const out = [];
  for (const d of rawDrafts) {
    const rawQs = Array.isArray(d?.questions) ? d.questions : [];
    const questions = [];
    for (const q of rawQs) {
      const label = String(q?.label || "").trim();
      if (!label) continue;
      let kind = VALID_KINDS.has(q?.kind) ? q.kind : "text";
      const rawChoices = Array.isArray(q?.choices) ? q.choices : [];
      let choices = rawChoices
        .map((c, idx) => {
          const lbl = typeof c === "string" ? c : c?.label;
          const clean = String(lbl || "").trim();
          return clean ? { code: `option_${idx + 1}`, label: clean } : null;
        })
        .filter(Boolean);

      if (kind === "section") {
        choices = [];
      } else if (choices.length === 2) {
        const a = choices[0].label.toLowerCase();
        const b = choices[1].label.toLowerCase();
        if ((a === "yes" && b === "no") || (a === "no" && b === "yes")) {
          kind = "boolean";
          choices = [];
        }
      } else if (choices.length > 0 && !["single", "multiple"].includes(kind)) {
        kind = "single";
      } else if (choices.length === 0 && ["single", "multiple"].includes(kind)) {
        kind = "text";
      }

      questions.push({
        id: kind === "section" ? `section_${++counter}` : `q_import_${++counter}`,
        kind,
        label,
        required: false,
        choices,
      });
    }
    if (!questions.some((q) => q.kind !== "section")) continue;

    for (let i = 0; i < questions.length; i += 200) {
      const baseTitle =
        String(d?.title || "Imported questionnaire").trim().slice(0, 120) ||
        "Imported questionnaire";
      out.push({
        title:
          questions.length > 200
            ? `${baseTitle} (Part ${Math.floor(i / 200) + 1})`
            : baseTitle,
        description: String(
          d?.description ||
            "AI-extracted draft. Review questions, types, and choices before publishing.",
        )
          .trim()
          .slice(0, 400),
        questions: questions.slice(i, i + 200),
        warnings: [
          "Extracted with Gemini 2.5 Flash-Lite. Review wording, types, choices, and branching before publishing.",
        ],
        aiExtracted: true,
      });
    }
  }
  return out;
}

function chunkDocumentText(text, maxChars = 14000) {
  const clean = String(text || "").trim();
  if (clean.length <= maxChars) return [clean];
  const lines = clean.split("\n");
  const chunks = [];
  let buf = [];
  let len = 0;
  for (const line of lines) {
    const isSectionBreak = /^(?:SECTION|PART|MODULE)\s+(?:[IVXLCDM]+|\d+|[A-Z])\b/i.test(
      line.trim(),
    );
    if ((len + line.length > maxChars || (isSectionBreak && len > 6500)) && buf.length) {
      chunks.push(buf.join("\n"));
      buf = [];
      len = 0;
    }
    buf.push(line);
    len += line.length + 1;
  }
  if (buf.length) chunks.push(buf.join("\n"));
  return chunks;
}

function isAllowedGoogleUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (host !== "docs.google.com" && host !== "forms.gle") return null;
  return u;
}

async function fetchGoogleSafe(initialUrl) {
  let current = initialUrl;
  for (let hop = 0; hop < 4; hop++) {
    const valid = isAllowedGoogleUrl(current);
    if (!valid) {
      if (current.includes("accounts.google.com")) {
        throw new Error(
          "This Google Form or Doc requires sign-in. Set sharing/form access to 'Anyone with the link', or paste its text below.",
        );
      }
      throw new Error("Only https://docs.google.com and https://forms.gle links are supported.");
    }
    const resp = await fetch(valid.toString(), {
      redirect: "manual",
      headers: { "User-Agent": "Research-Tool/1.1" },
      signal: AbortSignal.timeout(12000),
    });
    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      const loc = resp.headers.get("location");
      if (!loc) break;
      current = new URL(loc, valid).toString();
      continue;
    }
    if (!resp.ok) {
      throw new Error(`Google returned HTTP ${resp.status}. Make sure the Form or Doc is publicly viewable.`);
    }
    return { finalUrl: valid.toString(), body: await resp.text() };
  }
  throw new Error("Too many redirects while reading Google Form or Doc.");
}

function extractBalancedJsonArray(text, marker) {
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const start = text.indexOf("[", idx);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        return JSON.parse(text.slice(start, i + 1));
      }
    }
  }
  return null;
}

function parseGoogleFormsHtml(html) {
  const data = extractBalancedJsonArray(html, "FB_PUBLIC_LOAD_DATA_");
  if (!Array.isArray(data) || !Array.isArray(data[1])) return null;
  const formBody = data[1];
  const title =
    String(data[3] || formBody[8] || "Google Form import").trim() ||
    "Google Form import";
  const description = String(formBody[0] || "").trim().slice(0, 400);
  const rawItems = Array.isArray(formBody[1]) ? formBody[1] : [];
  const questions = [];
  let qCount = 0;

  for (const item of rawItems) {
    if (!Array.isArray(item)) continue;
    const label = String(item[1] || "").trim();
    const typeId = item[3];
    if (!label) continue;

    if (typeId === 8) {
      questions.push({
        id: `section_${++qCount}`,
        kind: "section",
        label,
        required: false,
        choices: [],
      });
      continue;
    }

    const meta = Array.isArray(item[4]) ? item[4][0] : null;
    const rawOpts = Array.isArray(meta?.[1]) ? meta[1] : [];
    const optLabels = rawOpts
      .map((o) => String(Array.isArray(o) ? o[0] : "").trim())
      .filter(Boolean);
    const required = Boolean(meta?.[2]);

    let kind = "text";
    let choices = [];
    if (typeId === 1) kind = "long_text";
    else if (typeId === 9 || typeId === 10) kind = "date";
    else if (typeId === 2 || typeId === 3 || typeId === 5) {
      if (
        optLabels.length === 2 &&
        optLabels.every((o) => ["yes", "no"].includes(o.toLowerCase()))
      ) {
        kind = "boolean";
      } else {
        kind = optLabels.length > 0 ? "single" : "text";
        choices = optLabels.map((lbl, idx) => ({ code: `option_${idx + 1}`, label: lbl }));
      }
    } else if (typeId === 4) {
      kind = optLabels.length > 0 ? "multiple" : "text";
      choices = optLabels.map((lbl, idx) => ({ code: `option_${idx + 1}`, label: lbl }));
    }

    questions.push({
      id: `q_import_${++qCount}`,
      kind,
      label,
      required,
      choices,
    });
  }

  if (!questions.some((q) => q.kind !== "section")) return null;
  return {
    title: title.slice(0, 120),
    description:
      description ||
      "Imported directly from Google Forms structure. Review before publishing.",
    questions: questions.slice(0, 200),
    warnings: [
      "Imported directly from Google Forms framework (`FB_PUBLIC_LOAD_DATA_`). Review wording, types, and branching before publishing.",
    ],
    aiExtracted: false,
  };
}

module.exports = async function handler(request, response) {
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  if (request.method !== "POST") {
    response.statusCode = 405;
    response.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  let body = request.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }
  const task = String(body?.task || "extract").trim();
  const apiKey = String(body?.apiKey || "").trim();

  if (task === "fetch_google") {
    const rawUrl = String(body?.url || "").trim();
    if (!isAllowedGoogleUrl(rawUrl)) {
      response.statusCode = 400;
      response.end(
        JSON.stringify({
          error:
            "Enter a valid public https://docs.google.com/forms/... or https://docs.google.com/document/... or https://forms.gle/... URL.",
        }),
      );
      return;
    }
    try {
      const docMatch = rawUrl.match(
        /https:\/\/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]+)/,
      );
      if (docMatch) {
        const exportUrl = `https://docs.google.com/document/d/${docMatch[1]}/export?format=txt`;
        const { body: docText } = await fetchGoogleSafe(exportUrl);
        if (!String(docText || "").trim()) {
          throw new Error("The Google Doc returned empty text.");
        }
        response.statusCode = 200;
        response.end(
          JSON.stringify({
            ok: true,
            sourceType: "google_doc",
            text: docText.trim(),
          }),
        );
        return;
      }

      const { body: html } = await fetchGoogleSafe(rawUrl);
      const parsedForm = parseGoogleFormsHtml(html);
      if (parsedForm) {
        response.statusCode = 200;
        response.end(
          JSON.stringify({
            ok: true,
            sourceType: "google_form",
            drafts: [parsedForm],
          }),
        );
        return;
      }
      throw new Error(
        "Could not read public Google Form fields. Confirm the form is public ('Anyone with the link can respond') or copy/paste its text.",
      );
    } catch (e) {
      response.statusCode = 422;
      response.end(
        JSON.stringify({
          error: e?.message || "Failed to fetch Google Form / Doc.",
        }),
      );
      return;
    }
  }

  const creds = resolveCredentials(process.env, apiKey);

  if (task === "transcribe") {
    const audioBase64 = String(body?.audioBase64 || "").trim();
    const mimeType = String(body?.mimeType || "audio/webm").trim();
    const language = String(body?.language || "en-IN").trim();
    if (!audioBase64) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: "No audio data provided." }));
      return;
    }

    const hfKey =
      (apiKey.startsWith("hf_") ? apiKey : "") ||
      String(process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY || "").trim();
    let hfError = "";
    if (hfKey) {
      try {
        const hfRes = await callHuggingFaceWhisper(hfKey, audioBase64, mimeType);
        response.statusCode = 200;
        response.end(
          JSON.stringify({
            available: true,
            provider: "huggingface",
            model: hfRes.modelUsed,
            transcript: hfRes.transcript,
          }),
        );
        return;
      } catch (e) {
        hfError = e?.message || "hf_failed";
      }
    }

    if (!creds) {
      response.statusCode = 200;
      response.end(
        JSON.stringify({
          available: false,
          reason: hfError || "no_ai_key",
        }),
      );
      return;
    }

    try {
      const promptText = `Transcribe the spoken speech in this interview audio verbatim (language hint: ${language}). Output ONLY clean punctuated transcript text with no markdown headers or commentary.`;
      const { result, modelUsed } = await runLockedGemini(creds, {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: promptText },
              { type: "file", data: audioBase64, mediaType: mimeType },
            ],
          },
        ],
        expectJson: false,
      });
      response.statusCode = 200;
      response.end(
        JSON.stringify({
          available: true,
          provider: "gemini-2.5-flash-lite",
          model: modelUsed,
          transcript: result,
        }),
      );
      return;
    } catch (err) {
      response.statusCode = 200;
      response.end(
        JSON.stringify({
          available: false,
          reason: err?.message || hfError || "ai_failed",
        }),
      );
      return;
    }
  }

  if (!creds) {
    response.statusCode = 200;
    response.end(JSON.stringify({ available: false, reason: "no_ai_key" }));
    return;
  }

  try {
    if (task === "analyze") {
      const digest = body?.digest;
      if (!digest) {
        response.statusCode = 400;
        response.end(JSON.stringify({ error: "No dataset digest provided." }));
        return;
      }
      const { result, modelUsed } = await runLockedGemini(creds, {
        systemPrompt: ANALYZE_SYSTEM,
        userPrompt: `Analyze this verified dataset digest accurately:\n${JSON.stringify(digest).slice(0, 95000)}`,
        expectJson: true,
      });
      response.statusCode = 200;
      response.end(
        JSON.stringify({
          available: true,
          provider: "gemini-2.5-flash-lite",
          model: modelUsed,
          analysis: result,
        }),
      );
      return;
    }

    if (task === "ask") {
      const digest = body?.digest;
      const question = String(body?.question || "").trim();
      if (!digest || !question) {
        response.statusCode = 400;
        response.end(
          JSON.stringify({ error: "Provide a dataset digest and question." }),
        );
        return;
      }
      const { result, modelUsed } = await runLockedGemini(creds, {
        systemPrompt:
          "You are an objective academic research assistant. Answer the researcher's question using ONLY the verified dataset digest provided. Quote exact counts, ratios, and percentages accurately, never extrapolate beyond recorded responses, and keep your answer concise and presentation-ready.",
        userPrompt: `DATASET DIGEST:\n${JSON.stringify(digest).slice(0, 95000)}\n\nRESEARCHER QUESTION:\n${question}`,
        expectJson: false,
      });
      response.statusCode = 200;
      response.end(
        JSON.stringify({
          available: true,
          provider: "gemini-2.5-flash-lite",
          model: modelUsed,
          answer: result,
        }),
      );
      return;
    }

    // Default task === "extract"
    const text = String(body?.text || "").trim();
    const split = Boolean(body?.split);
    if (!text) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: "No document text provided." }));
      return;
    }

    const chunks = chunkDocumentText(text, 14000);
    let combinedDrafts = [];
    let lastModel = GATEWAY_MODEL;

    for (let idx = 0; idx < chunks.length; idx++) {
      const chunkNote =
        chunks.length > 1
          ? `Chunk ${idx + 1} of ${chunks.length} of the same document. Preserve sections and extract every single question and choice in this chunk without skipping.\n`
          : "";
      const { result, modelUsed } = await runLockedGemini(creds, {
        systemPrompt: SYSTEM_PROMPT,
        userPrompt: `${chunkNote}Split mode: ${split ? "Create separate draft objects in `drafts` per major section" : "Keep all sections together in ONE single draft object inside `drafts`"}.\n\nDOCUMENT TEXT:\n${chunks[idx]}`,
        expectJson: true,
      });
      lastModel = modelUsed;
      const chunkDrafts = normalizeDrafts(result);
      if (split) {
        combinedDrafts.push(...chunkDrafts);
      } else if (chunkDrafts.length) {
        if (!combinedDrafts.length) {
          combinedDrafts.push(chunkDrafts[0]);
          for (const extra of chunkDrafts.slice(1)) {
            combinedDrafts[0].questions.push(...extra.questions);
          }
        } else {
          for (const d of chunkDrafts) {
            combinedDrafts[0].questions.push(...d.questions);
          }
        }
      }
    }

    // Re-number IDs uniquely after chunk merges and respect 200-item split safety
    let seq = 0;
    const finalized = [];
    for (const d of combinedDrafts) {
      const qs = d.questions.map((q) => ({
        ...q,
        id: q.kind === "section" ? `section_${++seq}` : `q_import_${++seq}`,
      }));
      for (let i = 0; i < qs.length; i += 200) {
        finalized.push({
          ...d,
          title: qs.length > 200 ? `${d.title} (Part ${Math.floor(i / 200) + 1})` : d.title,
          questions: qs.slice(i, i + 200),
          aiModel: lastModel,
        });
      }
    }

    if (!finalized.length) {
      response.statusCode = 200;
      response.end(JSON.stringify({ available: false, reason: "empty_ai" }));
      return;
    }
    response.statusCode = 200;
    response.end(
      JSON.stringify({
        available: true,
        provider: "gemini-2.5-flash-lite",
        model: lastModel,
        drafts: finalized,
      }),
    );
  } catch (err) {
    response.statusCode = 200;
    response.end(
      JSON.stringify({
        available: false,
        reason: err?.message || "ai_failed",
      }),
    );
  }
};
