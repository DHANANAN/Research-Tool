/* AI-powered instrument extractor for Research-Tool.
 * Reads GEMINI_API_KEY / GOOGLE_API_KEY / OPENAI_API_KEY / GROQ_API_KEY from
 * server environment, or accepts an optional user-supplied key for live demos.
 * Returns { available: false } cleanly when no key is configured so the client
 * falls back to local deterministic parsing without errors.
 */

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

const SYSTEM_PROMPT = `You are a precision research-instrument parser. Convert raw document text (from PDF, DOCX, Markdown, or pasted text) into clean structured survey JSON.

STRICT EXTRACTION RULES:
1. EXCLUDE all non-questionnaire front matter and noise:
   - Cover pages, study metadata (Funding Body, Principal Investigator, Research Associate, Institution, Date),
   - Respondent administrative header fields (Respondent Name, Respondent City, Date),
   - Study FAQ prose ("What is this study about?", etc.),
   - Informed Consent Form / Consent Declaration blocks at the start,
   - Running page headers/footers (e.g. "Stakeholder: ...", "Page X of Y"),
   - "Instructions: ..." paragraphs, "(CIRCLE YOUR SELECTED OPTION)",
   - Matrix scoring summary rows ("Sum of score", "Total Score").
2. EXTRACT every real section heading (kind: "section") and every real question in exact order:
   - Preserve section headings cleanly (e.g. "Section I: Socio demographic profile").
   - Strip leading question numbers ("1.", "2.", "Q1.") from question labels.
   - Automatically detect all answer options/choices (whether bulleted, lettered a./b./c., checkbox, inline, or tabular).
   - If a bullet/line is a field-type hint like "Short text", "Short text or number", "Long text", "Number", or "Date", DO NOT add it as a choice; instead set choices: [] and set kind appropriately ("integer" for age/number hints, "text" for Short text, "long_text" for Long text).
   - If choices are strictly ["Yes", "No"] (2 options), use kind: "boolean" and choices: [].
   - If question mentions "multiple", "select all", "check all", "tick all", or uses checkboxes, use kind: "multiple".
   - If a numbered service has multiple parameter sub-blocks (e.g., "Awareness", "Usage", "Familiarity with operating the service", "Ease of Use"), create a separate "single" question per parameter (e.g. "Indore 311 App — Awareness", "Indore 311 App — Usage", etc.) with its respective choices.
   - For Likert/matrix statement tables (Strongly Disagree .. Strongly Agree), include all 5 scale choices on each statement question.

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

function detectProvider(env, userKey, requestedProvider) {
  const key = (userKey || "").trim();
  const req = (requestedProvider || "").trim().toLowerCase();
  if (key) {
    if (req && req !== "auto") return { provider: req, key };
    if (key.startsWith("AIza") || key.startsWith("AQ.")) {
      return { provider: "gemini", key };
    }
    if (key.startsWith("gsk_")) return { provider: "groq", key };
    if (key.startsWith("hf_")) return { provider: "huggingface", key };
    if (key.startsWith("sk-or-")) return { provider: "openrouter", key };
    return { provider: "openai", key };
  }
  if (
    (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) &&
    (!req || req === "gemini" || req === "gemini-hydrogen" || req === "gemini-neon")
  ) {
    return {
      provider: req && req !== "auto" ? req : "gemini",
      key: (env.GEMINI_API_KEY || env.GOOGLE_API_KEY).trim(),
    };
  }
  if (env.OPENROUTER_API_KEY && (!req || req === "openrouter")) {
    return { provider: "openrouter", key: env.OPENROUTER_API_KEY.trim() };
  }
  if (
    (env.HF_TOKEN || env.HUGGINGFACE_API_KEY) &&
    (!req || req === "huggingface")
  ) {
    return {
      provider: "huggingface",
      key: (env.HF_TOKEN || env.HUGGINGFACE_API_KEY).trim(),
    };
  }
  if (env.DASHSCOPE_API_KEY && (!req || req === "dashscope")) {
    return { provider: "dashscope", key: env.DASHSCOPE_API_KEY.trim() };
  }
  if (env.TOGETHER_API_KEY && (!req || req === "together")) {
    return { provider: "together", key: env.TOGETHER_API_KEY.trim() };
  }
  if (env.GROQ_API_KEY && (!req || req === "groq")) {
    return { provider: "groq", key: env.GROQ_API_KEY.trim() };
  }
  if (env.AI_API_KEY && env.AI_BASE_URL) {
    return {
      provider: "custom",
      key: env.AI_API_KEY.trim(),
      baseUrl: env.AI_BASE_URL.trim(),
      model: env.AI_MODEL?.trim() || "qwen2.5-72b-instruct",
    };
  }
  if (env.OPENAI_API_KEY && (!req || req === "openai")) {
    return { provider: "openai", key: env.OPENAI_API_KEY.trim() };
  }
  return null;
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

async function callGeminiModelChain(key, models, userPrompt) {
  let lastErr = "Gemini request failed";
  for (const model of models) {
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
            systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
            contents: [{ role: "user", parts: [{ text: userPrompt }] }],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: "application/json",
              ...(model.startsWith("gemini-4") || model.startsWith("gemini-3")
                ? { thinkingConfig: { thinkingBudget: 512 } }
                : {}),
            },
          }),
          signal: AbortSignal.timeout(12000),
        },
      );
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        lastErr = `${model} (${resp.status})${errBody.includes("quota") ? " quota exceeded" : ""}`;
        if ([403, 404, 429, 503].includes(resp.status)) continue;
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
      return { parsed: parseJsonClean(textPart), modelUsed: model };
    } catch (e) {
      lastErr = e?.message || String(e);
    }
  }
  throw new Error(lastErr);
}

async function callLLM(creds, text, split) {
  const { provider, key } = creds;
  const userPrompt = `Split mode: ${split ? "Create separate draft objects in `drafts` per major section" : "Keep all sections together in ONE single draft object inside `drafts`"}.\n\nDOCUMENT TEXT:\n${text.slice(0, 120000)}`;

  if (
    provider === "gemini" ||
    provider === "gemini-hydrogen" ||
    provider === "gemini-neon"
  ) {
    const models =
      provider === "gemini-neon"
        ? [
            "gemini-4-neon",
            "gemini-4-hydrogen",
            "gemini-3.5-flash-lite",
            "gemini-3.8-flash",
            "gemini-flash-latest",
          ]
        : [
            "gemini-4-hydrogen",
            "gemini-3.5-flash-lite",
            "gemini-3.8-flash",
            "gemini-flash-latest",
            "gemini-4-neon",
          ];
    return callGeminiModelChain(key, models, userPrompt);
  }

  const providerConfigs = {
    openrouter: {
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      model: "qwen/qwen-2.5-72b-instruct",
    },
    huggingface: {
      endpoint: "https://router.huggingface.co/v1/chat/completions",
      model: "Qwen/Qwen2.5-72B-Instruct",
    },
    dashscope: {
      endpoint: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
      model: "qwen-plus",
    },
    together: {
      endpoint: "https://api.together.xyz/v1/chat/completions",
      model: "Qwen/Qwen2.5-72B-Instruct-Turbo",
    },
    groq: {
      endpoint: "https://api.groq.com/openai/v1/chat/completions",
      model: "qwen/qwen3-32b",
    },
    custom: {
      endpoint: creds.baseUrl,
      model: creds.model,
    },
    openai: {
      endpoint: "https://api.openai.com/v1/chat/completions",
      model: "gpt-4o-mini",
    },
  };
  const cfg = providerConfigs[provider] || providerConfigs.openai;

  const resp = await fetch(cfg.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0.1,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(24000),
  });
  if (!resp.ok) throw new Error(`${provider} error (${resp.status})`);
  const data = await resp.json();
  const raw = data?.choices?.[0]?.message?.content;
  if (!raw) throw new Error("Empty AI response");
  return { parsed: parseJsonClean(raw), modelUsed: cfg.model };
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
      } else if (
        choices.length > 0 &&
        !["single", "multiple"].includes(kind)
      ) {
        kind = "single";
      } else if (
        choices.length === 0 &&
        ["single", "multiple"].includes(kind)
      ) {
        kind = "text";
      }

      questions.push({
        id:
          kind === "section"
            ? `section_${++counter}`
            : `q_import_${++counter}`,
        kind,
        label,
        required: false,
        choices,
      });
    }
    if (!questions.some((q) => q.kind !== "section")) continue;

    // Auto-chunk >200 items cleanly if needed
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
          "Extracted with AI. Review wording, question types, choices, and branching before publishing.",
        ],
        aiExtracted: true,
      });
    }
  }
  return out;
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
  const text = String(body?.text || "").trim();
  const split = Boolean(body?.split);
  const apiKey = String(body?.apiKey || "").trim();
  const requestedProvider = String(body?.provider || "").trim();

  if (!text) {
    response.statusCode = 400;
    response.end(JSON.stringify({ error: "No document text provided." }));
    return;
  }

  const creds = detectProvider(process.env, apiKey, requestedProvider);
  if (!creds) {
    response.statusCode = 200;
    response.end(JSON.stringify({ available: false, reason: "no_ai_key" }));
    return;
  }

  try {
    const { parsed, modelUsed } = await callLLM(creds, text, split);
    const drafts = normalizeDrafts(parsed);
    if (!drafts.length) {
      response.statusCode = 200;
      response.end(JSON.stringify({ available: false, reason: "empty_ai" }));
      return;
    }
    response.statusCode = 200;
    response.end(
      JSON.stringify({
        available: true,
        provider: creds.provider,
        model: modelUsed,
        drafts,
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
