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

async function callGeminiModelChain(
  key,
  models,
  { systemPrompt, contents, responseMimeType },
) {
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
            ...(systemPrompt
              ? { systemInstruction: { parts: [{ text: systemPrompt }] } }
              : {}),
            contents,
            generationConfig: {
              temperature: 0.15,
              ...(responseMimeType ? { responseMimeType } : {}),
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
      return { text: textPart.trim(), modelUsed: model };
    } catch (e) {
      lastErr = e?.message || String(e);
    }
  }
  throw new Error(lastErr);
}

const PROVIDER_CONFIGS = {
  openrouter: {
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
    model: "qwen/qwen-2.5-72b-instruct",
  },
  huggingface: {
    endpoint: "https://router.huggingface.co/v1/chat/completions",
    model: "Qwen/Qwen2.5-72B-Instruct",
  },
  dashscope: {
    endpoint:
      "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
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
  openai: {
    endpoint: "https://api.openai.com/v1/chat/completions",
    model: "gpt-4o-mini",
  },
};

async function runTextAI(creds, { systemPrompt, userPrompt, expectJson, modelsOverride }) {
  const { provider, key } = creds;
  if (
    provider === "gemini" ||
    provider === "gemini-hydrogen" ||
    provider === "gemini-neon"
  ) {
    const models =
      modelsOverride ||
      (provider === "gemini-neon"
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
          ]);
    const res = await callGeminiModelChain(key, models, {
      systemPrompt,
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      responseMimeType: expectJson ? "application/json" : undefined,
    });
    return {
      result: expectJson ? parseJsonClean(res.text) : res.text,
      modelUsed: res.modelUsed,
    };
  }

  const cfg =
    provider === "custom"
      ? { endpoint: creds.baseUrl, model: creds.model }
      : PROVIDER_CONFIGS[provider] || PROVIDER_CONFIGS.openai;

  const resp = await fetch(cfg.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0.15,
      ...(expectJson ? { response_format: { type: "json_object" } } : {}),
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(24000),
  });
  if (!resp.ok) throw new Error(`${provider} error (${resp.status})`);
  const data = await resp.json();
  const raw = data?.choices?.[0]?.message?.content;
  if (!raw) throw new Error("Empty AI response");
  return {
    result: expectJson ? parseJsonClean(raw) : raw.trim(),
    modelUsed: cfg.model,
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
  const task = String(body?.task || "extract").trim();
  const apiKey = String(body?.apiKey || "").trim();
  const requestedProvider = String(body?.provider || "").trim();

  const creds = detectProvider(process.env, apiKey, requestedProvider);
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
      const { result, modelUsed } = await runTextAI(creds, {
        systemPrompt: ANALYZE_SYSTEM,
        userPrompt: `Analyze this verified dataset digest accurately:\n${JSON.stringify(digest).slice(0, 95000)}`,
        expectJson: true,
      });
      response.statusCode = 200;
      response.end(
        JSON.stringify({
          available: true,
          provider: creds.provider,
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
        response.end(JSON.stringify({ error: "Provide a dataset digest and question." }));
        return;
      }
      const { result, modelUsed } = await runTextAI(creds, {
        systemPrompt:
          "You are an objective academic research assistant. Answer the researcher's question using ONLY the verified dataset digest provided. Quote exact counts, ratios, and percentages accurately, never extrapolate beyond recorded responses, and keep your answer concise and presentation-ready.",
        userPrompt: `DATASET DIGEST:\n${JSON.stringify(digest).slice(0, 95000)}\n\nRESEARCHER QUESTION:\n${question}`,
        expectJson: false,
      });
      response.statusCode = 200;
      response.end(
        JSON.stringify({
          available: true,
          provider: creds.provider,
          model: modelUsed,
          answer: result,
        }),
      );
      return;
    }

    if (task === "transcribe") {
      const audioBase64 = String(body?.audioBase64 || "").trim();
      const mimeType = String(body?.mimeType || "audio/webm").trim();
      const language = String(body?.language || "en-IN").trim();
      if (!audioBase64) {
        response.statusCode = 400;
        response.end(JSON.stringify({ error: "No audio data provided." }));
        return;
      }
      if (
        !["gemini", "gemini-hydrogen", "gemini-neon"].includes(creds.provider)
      ) {
        response.statusCode = 200;
        response.end(
          JSON.stringify({
            available: false,
            reason: "Audio AI transcription requires a Gemini API key.",
          }),
        );
        return;
      }
      const res = await callGeminiModelChain(
        creds.key,
        [
          "gemini-3.5-transcribe",
          "gemini-4-hydrogen",
          "gemini-3.8-flash",
          "gemini-flash-latest",
        ],
        {
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Transcribe the spoken speech in this interview audio verbatim (language hint: ${language}). Output ONLY clean punctuated transcript text with no markdown headers or commentary.`,
                },
                { inlineData: { mimeType, data: audioBase64 } },
              ],
            },
          ],
        },
      );
      response.statusCode = 200;
      response.end(
        JSON.stringify({
          available: true,
          provider: creds.provider,
          model: res.modelUsed,
          transcript: res.text,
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
    const { result, modelUsed } = await runTextAI(creds, {
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: `Split mode: ${split ? "Create separate draft objects in `drafts` per major section" : "Keep all sections together in ONE single draft object inside `drafts`"}.\n\nDOCUMENT TEXT:\n${text.slice(0, 120000)}`,
      expectJson: true,
    });
    const drafts = normalizeDrafts(result);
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
