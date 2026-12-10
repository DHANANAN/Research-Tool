// Shared client helper for AI Analysis, Dataset Q&A, and Audio Transcription.
// Routes through Vercel /api/ai-extract first, then falls back cleanly to direct
// Gemini calls in the browser when a Google key (AQ. / AIza) is saved for the session/browser.

export function getSavedAiKey() {
  try {
    return (
      localStorage.getItem("research-ai-key") ||
      sessionStorage.getItem("research-ai-key") ||
      ""
    ).trim();
  } catch {
    return "";
  }
}

export function setSavedAiKey(val) {
  const clean = String(val || "").trim();
  try {
    if (clean) {
      localStorage.setItem("research-ai-key", clean);
      sessionStorage.setItem("research-ai-key", clean);
    } else {
      localStorage.removeItem("research-ai-key");
      sessionStorage.removeItem("research-ai-key");
    }
  } catch {}
}

export function getSavedAiProvider() {
  try {
    return (
      localStorage.getItem("research-ai-provider") ||
      sessionStorage.getItem("research-ai-provider") ||
      "auto"
    );
  } catch {
    return "auto";
  }
}

export function setSavedAiProvider(val) {
  try {
    localStorage.setItem("research-ai-provider", val);
    sessionStorage.setItem("research-ai-provider", val);
  } catch {}
}

export function buildDatasetDigest(project, forms, responses) {
  const activeForms =
    responses.length > 0
      ? forms.filter((f) => responses.some((r) => r.form_id === f.id))
      : (forms || []).slice(0, 6);
  const collectorMap = new Map();
  for (const r of responses) {
    const name = r.collector_name || r.collector_id || "Unknown";
    collectorMap.set(name, (collectorMap.get(name) || 0) + 1);
  }

  const formSummaries = activeForms.map((form) => {
    const rows = responses.filter((r) => r.form_id === form.id);
    const questions = form.questions
      .filter((q) => q.kind !== "section")
      .map((q) => {
        const applicable = rows.filter(
          (r) => r.statuses?.[q.id] !== "skipped",
        );
        const answered = applicable.filter(
          (r) => r.statuses?.[q.id] === "answered",
        );
        const values = answered.map((r) => r.answers?.[q.id]);
        const item = {
          id: q.id,
          label: q.label,
          kind: q.kind,
          applicable_count: applicable.length,
          answered_count: answered.length,
        };
        if (q.kind === "boolean") {
          const yes = values.filter((v) => v === true).length;
          item.yes = yes;
          item.no = answered.length - yes;
        } else if (["integer", "decimal"].includes(q.kind)) {
          const nums = values.filter(
            (v) => typeof v === "number" && Number.isFinite(v),
          );
          if (nums.length) {
            item.min = Math.min(...nums);
            item.max = Math.max(...nums);
            item.mean = Number(
              (nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2),
            );
          }
        } else if (["single", "multiple"].includes(q.kind)) {
          item.distribution = (q.choices || []).map((choice) => ({
            option: choice.label,
            count: values.filter((v) =>
              Array.isArray(v) ? v.includes(choice.code) : v === choice.code,
            ).length,
          }));
        } else {
          item.sample_verbatim = values
            .map((v) => {
              if (typeof v !== "string" || !v.trim()) return "";
              if (q.kind === "audio" && v.trim().startsWith("{")) {
                try {
                  const parsed = JSON.parse(v);
                  return String(parsed?.transcript || "[Audio recorded]").trim();
                } catch {}
              }
              return v.trim();
            })
            .filter(Boolean)
            .slice(0, 20)
            .map((v) => v.slice(0, 240));
        }
        return item;
      });
    return {
      title: form.title,
      version: form.version,
      submission_count: rows.length,
      questions,
    };
  });

  return {
    study_name: project?.name || "Research Study",
    study_description: (project?.description || "").slice(0, 300),
    locations: project?.cities || [],
    total_submissions: responses.length,
    collectors: [...collectorMap.entries()].map(([name, count]) => ({
      name,
      count,
    })),
    instruments: formSummaries,
  };
}

function cleanJsonText(txt) {
  const cleaned = String(txt || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  const s = cleaned.indexOf("{");
  const e = cleaned.lastIndexOf("}");
  return JSON.parse(s >= 0 && e > s ? cleaned.slice(s, e + 1) : cleaned);
}

async function callDirectGemini(
  apiKey,
  { systemPrompt, contents, responseMimeType },
) {
  const models = ["gemini-2.5-flash-lite", "gemini-2.5-flash"];
  let lastErr = "Gemini API unavailable";
  for (const model of models) {
    const attemptModes = responseMimeType ? [true, false] : [false];
    for (const withJsonMime of attemptModes) {
      try {
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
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
          lastErr = `${model} (${resp.status})`;
          if (resp.status === 400 && withJsonMime) continue;
          if ([400, 403, 404, 429, 503].includes(resp.status)) break;
          throw new Error(lastErr);
        }
        const data = await resp.json();
        const parts = data?.candidates?.[0]?.content?.parts || [];
        const text =
          parts.find((p) => typeof p?.text === "string" && !p?.thought)?.text ||
          parts.map((p) => p?.text || "").join("\n");
        if (!text.trim()) {
          lastErr = `Empty output from ${model}`;
          continue;
        }
        return { text: text.trim(), model };
      } catch (e) {
        lastErr = e?.message || String(e);
      }
    }
  }
  throw new Error(lastErr);
}

const ANALYZE_SYSTEM = `You are a careful academic research statistician and qualitative analyst. Analyze ONLY the verified aggregated dataset digest provided.
STRICT ACCURACY RULES:
- Cite ONLY exact numbers, percentages, sample sizes (n), and verbatim excerpts present in the digest. NEVER invent statistics, demographic extrapolations, or causal claims.
- Respect skipped/unrecorded items (use answered_count / applicable_count accurately).
- Return strictly valid JSON with keys:
  {
    "headline": "1 crisp headline summarizing the dataset state",
    "executiveSummary": ["3 to 5 concrete bullet points with observed numbers"],
    "keyPatterns": ["3 to 5 notable quantitative distributions, disparities, or risk signals"],
    "qualitativeThemes": ["2 to 4 themes from open-text answers, or state that no open-text responses were recorded"],
    "dataQuality": ["2 to 3 observations about completion rate, missing slots, or collector balance"],
    "recommendations": ["2 to 3 actionable study or policy next steps grounded in findings"]
  }`;

export async function analyzeDatasetWithAI(digest, { apiKey } = {}) {
  const key = (apiKey ?? getSavedAiKey()).trim();

  try {
    const resp = await fetch("/api/ai-extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task: "analyze",
        digest,
        apiKey: key,
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data?.available && data?.analysis) {
        return { analysis: data.analysis, model: data.model || "google/gemini-2.5-flash-lite" };
      }
      if (data?.reason && data.reason !== "no_ai_key" && !key) {
        throw new Error(data.reason);
      }
    }
  } catch {}

  if (!key) {
    throw new Error(
      "Set AI_GATEWAY_API_KEY in Vercel / .env.local (or enter an API key below) to run Gemini 2.5 Flash-Lite analysis.",
    );
  }
  if (!key.startsWith("AQ.") && !key.startsWith("AIza")) {
    throw new Error("Vercel /api/ai-extract is unavailable for Gateway keys in this offline/local mode.");
  }

  const { text, model } = await callDirectGemini(key, {
    systemPrompt: ANALYZE_SYSTEM,
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `Analyze this research dataset digest strictly and accurately:\n${JSON.stringify(digest).slice(0, 90000)}`,
          },
        ],
      },
    ],
    responseMimeType: "application/json",
  });
  return { analysis: cleanJsonText(text), model };
}

export async function askDatasetWithAI(digest, question, { apiKey } = {}) {
  const key = (apiKey ?? getSavedAiKey()).trim();

  try {
    const resp = await fetch("/api/ai-extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task: "ask",
        digest,
        question,
        apiKey: key,
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data?.available && data?.answer) {
        return { answer: data.answer, model: data.model || "google/gemini-2.5-flash-lite" };
      }
      if (data?.reason && data.reason !== "no_ai_key" && !key) {
        throw new Error(data.reason);
      }
    }
  } catch {}

  if (!key) {
    throw new Error(
      "Set AI_GATEWAY_API_KEY in Vercel / .env.local (or enter an API key below) to ask questions.",
    );
  }
  if (!key.startsWith("AQ.") && !key.startsWith("AIza")) {
    throw new Error("Vercel /api/ai-extract is unavailable for Gateway keys in this offline/local mode.");
  }
  const { text, model } = await callDirectGemini(key, {
    systemPrompt:
      "You are an objective academic research assistant. Answer the researcher's question using ONLY the verified dataset digest provided. Quote exact counts, ratios, and percentages accurately, never extrapolate beyond recorded responses, and keep your answer concise and presentation-ready.",
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `DATASET DIGEST:\n${JSON.stringify(digest).slice(0, 90000)}\n\nRESEARCHER QUESTION:\n${question}`,
          },
        ],
      },
    ],
  });
  return { answer: text, model };
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const str = String(reader.result || "");
      const idx = str.indexOf(",");
      resolve(idx >= 0 ? str.slice(idx + 1) : str);
    };
    reader.onerror = () => reject(new Error("Could not read audio data."));
    reader.readAsDataURL(blob);
  });
}

export async function transcribeAudioWithAI(
  audioBlob,
  language = "en-IN",
  { apiKey } = {},
) {
  if (!audioBlob) throw new Error("No audio recording available to transcribe.");
  if (audioBlob.size > 3.2 * 1024 * 1024) {
    throw new Error(
      "Audio file exceeds 3.2 MB for direct AI transcription. Record shorter interview segments under ~5 minutes.",
    );
  }
  const key = (apiKey ?? getSavedAiKey()).trim();
  const mimeType = (audioBlob.type || "audio/webm").split(";")[0];
  const audioBase64 = await blobToBase64(audioBlob);

  try {
    const resp = await fetch("/api/ai-extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task: "transcribe",
        audioBase64,
        mimeType,
        language,
        apiKey: key,
      }),
      signal: AbortSignal.timeout(26000),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data?.available && data?.transcript) {
        return { transcript: data.transcript, model: data.model || "google/gemini-2.5-flash-lite" };
      }
      if (data?.reason && data.reason !== "no_ai_key" && !key) {
        throw new Error(data.reason);
      }
    }
  } catch {}

  if (!key || (!key.startsWith("AQ.") && !key.startsWith("AIza"))) {
    throw new Error(
      "Set AI_GATEWAY_API_KEY in Vercel / .env.local (or enter a Gemini API key) for AI audio transcription.",
    );
  }

  const { text, model } = await callDirectGemini(key, {
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `Transcribe the spoken speech in this interview audio verbatim (language hint: ${language}). Output ONLY clean punctuated transcript text with no markdown headers or commentary.`,
          },
          {
            inlineData: { mimeType, data: audioBase64 },
          },
        ],
      },
    ],
  });
  return { transcript: text, model };
}
