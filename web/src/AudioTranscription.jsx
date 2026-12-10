import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Copy,
  Download,
  FileAudio,
  FileText,
  LoaderCircle,
  Mic,
  MicOff,
  Pause,
  Play,
  Plus,
  Save,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from "lucide-react";
import { all, del, set } from "./storage.js";
import { transcribeAudioWithAI } from "./ai-service.js";

const LANGUAGES = [
  ["en-IN", "English (India)"],
  ["en-US", "English (US)"],
  ["en-GB", "English (UK)"],
  ["hi-IN", "Hindi (हिन्दी)"],
  ["mr-IN", "Marathi (मराठी)"],
  ["bn-IN", "Bengali (বাংলা)"],
  ["ta-IN", "Tamil (தமிழ்)"],
  ["te-IN", "Telugu (తెలుగు)"],
  ["gu-IN", "Gujarati (ગુજરાતી)"],
  ["kn-IN", "Kannada (ಕನ್ನಡ)"],
  ["ur-PK", "Urdu (اردو)"],
  ["es-ES", "Spanish"],
  ["fr-FR", "French"],
  ["ar-SA", "Arabic"],
];

function getSpeechRecognitionCtor() {
  if (typeof window === "undefined") return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function pickAudioMimeType() {
  if (typeof MediaRecorder === "undefined") return "";
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];
  for (const type of candidates) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return "";
}

function extForMime(mime) {
  const m = (mime || "").toLowerCase();
  if (m.includes("ogg")) return "ogg";
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("wav")) return "wav";
  return "webm";
}

function formatDuration(sec) {
  const total = Math.max(0, Math.round(sec || 0));
  const mins = String(Math.floor(total / 60)).padStart(2, "0");
  const rem = String(total % 60).padStart(2, "0");
  return `${mins}:${rem}`;
}

function formatBytes(bytes) {
  if (!bytes) return "0 KB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function safeSlug(text) {
  return (
    (text || "interview")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "interview"
  );
}

function speechErrorMessage(code) {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "Speech recognition permission was blocked; audio recording continues and can be transcribed manually or retried.";
    case "network":
      return "Browser speech-to-text needs an internet connection; your audio recording continues uninterrupted.";
    case "audio-capture":
      return "Speech recognition could not access the microphone stream; audio recording continues.";
    case "no-speech":
      return "";
    default:
      return "Live transcription paused by browser; audio recording continues.";
  }
}

const MAX_AUDIO_DATA_URL_LEN = 265000;

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not encode audio recording."));
    reader.readAsDataURL(blob);
  });
}

function createCompactRecorder(stream, mimeType) {
  try {
    return mimeType
      ? new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 16000 })
      : new MediaRecorder(stream, { audioBitsPerSecond: 16000 });
  } catch {
    return mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  }
}

export function parseAudioAnswer(value) {
  if (!value) {
    return { transcript: "", audio_data_url: "", mime_type: "", duration_sec: 0 };
  }
  if (typeof value === "object") {
    return {
      transcript: String(value.transcript || ""),
      audio_data_url: String(value.audio_data_url || ""),
      mime_type: String(value.mime_type || ""),
      duration_sec: Number(value.duration_sec || 0),
    };
  }
  const str = String(value);
  if (str.trim().startsWith("{")) {
    try {
      const obj = JSON.parse(str);
      if (obj && typeof obj === "object") {
        return {
          transcript: String(obj.transcript || ""),
          audio_data_url: String(obj.audio_data_url || ""),
          mime_type: String(obj.mime_type || ""),
          duration_sec: Number(obj.duration_sec || 0),
        };
      }
    } catch {}
  }
  return { transcript: str, audio_data_url: "", mime_type: "", duration_sec: 0 };
}

export function serializeAudioAnswer(obj) {
  const transcript = String(obj?.transcript || "").trim();
  const audio_data_url = String(obj?.audio_data_url || "");
  if (!transcript && !audio_data_url) return "";
  return JSON.stringify({
    transcript,
    audio_data_url,
    mime_type: String(obj?.mime_type || ""),
    duration_sec: Math.max(0, Math.round(Number(obj?.duration_sec || 0))),
  });
}

export function AudioAnswerInput({
  questionId,
  questionLabel,
  value,
  onChange,
  notify,
  disabled,
}) {
  const parsed = parseAudioAnswer(value);
  const latestRef = useRef(parsed);
  latestRef.current = parsed;

  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [interim, setInterim] = useState("");
  const [speechNote, setSpeechNote] = useState("");
  const [aiBusy, setAiBusy] = useState(false);

  const mediaRecRef = useRef(null);
  const streamRef = useRef(null);
  const recogRef = useRef(null);
  const chunksRef = useRef([]);
  const activeRef = useRef(false);
  const timerRef = useRef(null);
  const secondsRef = useRef(0);
  const fileInputRef = useRef(null);

  useEffect(() => {
    return () => {
      activeRef.current = false;
      clearInterval(timerRef.current);
      try {
        recogRef.current?.stop();
      } catch {}
      try {
        if (mediaRecRef.current?.state !== "inactive") {
          mediaRecRef.current?.stop();
        }
      } catch {}
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const commit = (patch) => {
    const next = { ...latestRef.current, ...patch };
    latestRef.current = next;
    onChange(serializeAudioAnswer(next));
  };

  const transcribeBlob = async (blob, showToast = false) => {
    if (!blob || !navigator.onLine) return;
    setAiBusy(true);
    try {
      const res = await transcribeAudioWithAI(blob, "en-IN");
      if (res?.transcript) {
        commit({ transcript: res.transcript });
        if (showToast) notify?.(`Transcribed cleanly with ${res.model}.`);
      }
    } catch (e) {
      if (showToast) {
        notify?.(
          e?.message ||
            "Cloud transcription unavailable; audio is safely stored and you can edit the transcript.",
          true,
        );
      }
    } finally {
      setAiBusy(false);
    }
  };

  const stopRecording = () => {
    activeRef.current = false;
    setRecording(false);
    setInterim("");
    clearInterval(timerRef.current);
    try {
      recogRef.current?.stop();
    } catch {}
    recogRef.current = null;
    try {
      if (mediaRecRef.current && mediaRecRef.current.state !== "inactive") {
        mediaRecRef.current.stop();
      }
    } catch {}
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  const startRecording = async () => {
    if (disabled) return;
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      notify?.("Microphone capture is not supported in this browser.", true);
      return;
    }
    setSpeechNote("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      secondsRef.current = 0;
      setSeconds(0);
      activeRef.current = true;

      const mimeType = pickAudioMimeType();
      const recorder = createCompactRecorder(stream, mimeType);
      mediaRecRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = async () => {
        const finalMime = (recorder.mimeType || mimeType || "audio/webm").split(";")[0];
        const blob = new Blob(chunksRef.current, { type: finalMime });
        if (blob.size > 0) {
          try {
            const dataUrl = await blobToDataUrl(blob);
            if (dataUrl.length > MAX_AUDIO_DATA_URL_LEN) {
              notify?.(
                "Audio exceeded ~190 KB limit for storage; keep voice answers under ~90 seconds.",
                true,
              );
              return;
            }
            commit({
              audio_data_url: dataUrl,
              mime_type: finalMime,
              duration_sec: secondsRef.current,
            });
            if (!latestRef.current.transcript.trim()) {
              transcribeBlob(blob, false);
            }
          } catch (err) {
            notify?.(err?.message || "Could not save audio clip.", true);
          }
        }
      };

      recorder.start(500);
      setRecording(true);
      timerRef.current = setInterval(() => {
        secondsRef.current += 1;
        setSeconds(secondsRef.current);
        if (secondsRef.current >= 90) {
          stopRecording();
        }
      }, 1000);

      const SpeechCtor = getSpeechRecognitionCtor();
      if (SpeechCtor) {
        const runRecognition = () => {
          if (!activeRef.current) return;
          const recog = new SpeechCtor();
          recog.continuous = true;
          recog.interimResults = true;
          recog.lang = "en-IN";
          recog.onresult = (event) => {
            let finalAdded = "";
            let interimText = "";
            for (let i = event.resultIndex; i < event.results.length; i++) {
              const res = event.results[i];
              const chunk = res[0]?.transcript || "";
              if (res.isFinal) finalAdded += chunk;
              else interimText += chunk;
            }
            if (finalAdded.trim()) {
              const prev = latestRef.current.transcript.trim();
              commit({
                transcript: prev ? `${prev} ${finalAdded.trim()}` : finalAdded.trim(),
              });
            }
            setInterim(interimText.trim());
          };
          recog.onerror = (ev) => {
            const msg = speechErrorMessage(ev.error);
            if (msg) setSpeechNote(msg);
          };
          recog.onend = () => {
            if (activeRef.current) setTimeout(runRecognition, 250);
          };
          recogRef.current = recog;
          try {
            recog.start();
          } catch {}
        };
        runRecognition();
      } else {
        setSpeechNote("Live browser dictation unavailable; audio saves cleanly and can be transcribed via AI or edited.");
      }
    } catch (err) {
      activeRef.current = false;
      setRecording(false);
      notify?.(
        err?.name === "NotAllowedError"
          ? "Allow microphone access to record an audio answer."
          : err?.message || "Could not access microphone.",
        true,
      );
    }
  };

  const handleUpload = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const dataUrl = await blobToDataUrl(file);
      if (dataUrl.length > MAX_AUDIO_DATA_URL_LEN) {
        throw new Error("Choose a compressed audio clip smaller than ~190 KB.");
      }
      commit({
        audio_data_url: dataUrl,
        mime_type: (file.type || "audio/webm").split(";")[0],
        duration_sec: 0,
      });
      await transcribeBlob(file, true);
    } catch (e) {
      notify?.(e?.message || "Could not attach audio file.", true);
    }
  };

  const reTranscribeFromStored = async () => {
    if (!parsed.audio_data_url) return;
    try {
      const blob = await fetch(parsed.audio_data_url).then((r) => r.blob());
      await transcribeBlob(blob, true);
    } catch (e) {
      notify?.(e?.message || "Could not read stored audio clip.", true);
    }
  };

  return (
    <div className="audio-answer-card">
      <div className="question-dictation-bar">
        {!recording ? (
          <button
            type="button"
            className="btn secondary small"
            disabled={disabled}
            onClick={startRecording}
          >
            <Mic size={14} />
            {parsed.audio_data_url ? "Re-record audio" : "Record & transcribe"}
          </button>
        ) : (
          <button
            type="button"
            className="btn danger small"
            onClick={stopRecording}
          >
            <Square size={14} />
            Stop ({formatDuration(seconds)})
          </button>
        )}
        <button
          type="button"
          className="text-button"
          disabled={disabled || recording}
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload size={14} />
          Upload audio
        </button>
        <input
          ref={fileInputRef}
          hidden
          type="file"
          accept="audio/*"
          aria-label={`Upload audio for ${questionLabel}`}
          onChange={handleUpload}
        />
        {parsed.audio_data_url && !recording && (
          <>
            <button
              type="button"
              className="text-button"
              disabled={disabled || aiBusy}
              onClick={reTranscribeFromStored}
            >
              {aiBusy ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
              {aiBusy ? "Transcribing…" : "Transcribe with AI"}
            </button>
            <a
              className="text-button"
              href={parsed.audio_data_url}
              download={`${safeSlug(questionLabel)}.${extForMime(parsed.mime_type)}`}
            >
              <Download size={14} />
              Save audio{parsed.duration_sec ? ` (${formatDuration(parsed.duration_sec)})` : ""}
            </a>
          </>
        )}
        {recording && (
          <span className="dictation-live">
            <span className="audio-pulse" />
            Recording…{interim ? ` “${interim}”` : ""}
          </span>
        )}
      </div>

      {speechNote && <small className="muted">{speechNote}</small>}

      {parsed.audio_data_url && (
        <div className="question-audio-player">
          <audio controls src={parsed.audio_data_url} preload="metadata" />
          <button
            type="button"
            className="icon-btn"
            aria-label="Remove stored audio"
            title="Remove stored audio"
            disabled={disabled}
            onClick={() => commit({ audio_data_url: "", mime_type: "", duration_sec: 0 })}
          >
            <Trash2 size={15} />
          </button>
        </div>
      )}

      <textarea
        id={`answer-${questionId}`}
        aria-label={`${questionLabel} transcript`}
        rows="3"
        disabled={disabled}
        value={parsed.transcript}
        onChange={(e) => commit({ transcript: e.target.value })}
        placeholder="Transcript appears here automatically and can be edited. Both audio and text are saved with the response…"
      />
    </div>
  );
}

export function QuestionDictation({
  questionId,
  questionLabel,
  value,
  onChange,
  notify,
  userId,
}) {
  const [recording, setRecording] = useState(false);
  const [interim, setInterim] = useState("");
  const [audioClip, setAudioClip] = useState(null); // { url, blob, mimeType, durationSec }
  const [seconds, setSeconds] = useState(0);
  const [speechNote, setSpeechNote] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const mediaRecRef = useRef(null);
  const streamRef = useRef(null);
  const recogRef = useRef(null);
  const chunksRef = useRef([]);
  const activeRef = useRef(false);
  const baseValueRef = useRef("");
  const timerRef = useRef(null);
  const secondsRef = useRef(0);

  useEffect(() => {
    return () => {
      activeRef.current = false;
      clearInterval(timerRef.current);
      try {
        recogRef.current?.stop();
      } catch {}
      try {
        if (mediaRecRef.current?.state !== "inactive") {
          mediaRecRef.current?.stop();
        }
      } catch {}
      streamRef.current?.getTracks().forEach((t) => t.stop());
      if (audioClip?.url) URL.revokeObjectURL(audioClip.url);
    };
  }, []);

  const stopRecording = () => {
    activeRef.current = false;
    setRecording(false);
    setInterim("");
    clearInterval(timerRef.current);
    try {
      recogRef.current?.stop();
    } catch {}
    recogRef.current = null;
    try {
      if (mediaRecRef.current && mediaRecRef.current.state !== "inactive") {
        mediaRecRef.current.stop();
      }
    } catch {}
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  const startRecording = async () => {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      notify?.(
        "Microphone capture is not supported in this browser.",
        true,
      );
      return;
    }
    setSpeechNote("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      secondsRef.current = 0;
      setSeconds(0);
      activeRef.current = true;
      baseValueRef.current = String(value || "").trim();

      const mimeType = pickAudioMimeType();
      const recorder = createCompactRecorder(stream, mimeType);
      mediaRecRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = async () => {
        const finalMime = recorder.mimeType || mimeType || "audio/webm";
        const blob = new Blob(chunksRef.current, { type: finalMime });
        if (blob.size > 0) {
          const url = URL.createObjectURL(blob);
          setAudioClip((prev) => {
            if (prev?.url) URL.revokeObjectURL(prev.url);
            return {
              url,
              blob,
              mimeType: finalMime,
              durationSec: secondsRef.current,
            };
          });
          if (userId) {
            try {
              const id = crypto.randomUUID();
              await set(`${userId}.audio.${id}`, {
                id,
                formTitle: questionLabel || `Question ${questionId}`,
                createdAt: new Date().toISOString(),
                durationSec: secondsRef.current,
                mimeType: finalMime,
                transcript: String(baseValueRef.current || "").trim(),
                blob,
              });
            } catch {}
          }
        }
      };

      recorder.start(500);
      setRecording(true);
      timerRef.current = setInterval(() => {
        secondsRef.current += 1;
        setSeconds(secondsRef.current);
      }, 1000);

      const SpeechCtor = getSpeechRecognitionCtor();
      if (SpeechCtor) {
        const runRecognition = () => {
          if (!activeRef.current) return;
          const recog = new SpeechCtor();
          recog.continuous = true;
          recog.interimResults = true;
          recog.lang = "en-IN";
          recog.onresult = (event) => {
            let finalAdded = "";
            let interimText = "";
            for (let i = event.resultIndex; i < event.results.length; i++) {
              const res = event.results[i];
              const chunk = res[0]?.transcript || "";
              if (res.isFinal) finalAdded += chunk;
              else interimText += chunk;
            }
            if (finalAdded.trim()) {
              baseValueRef.current = baseValueRef.current
                ? `${baseValueRef.current} ${finalAdded.trim()}`
                : finalAdded.trim();
              onChange(baseValueRef.current);
            }
            setInterim(interimText.trim());
          };
          recog.onerror = (ev) => {
            const msg = speechErrorMessage(ev.error);
            if (msg) setSpeechNote(msg);
          };
          recog.onend = () => {
            if (activeRef.current) {
              setTimeout(runRecognition, 250);
            }
          };
          recogRef.current = recog;
          try {
            recog.start();
          } catch {}
        };
        runRecognition();
      } else {
        setSpeechNote(
          "Live speech-to-text is unavailable in this browser; recording audio only.",
        );
      }
    } catch (err) {
      activeRef.current = false;
      setRecording(false);
      notify?.(
        err?.name === "NotAllowedError"
          ? "Allow microphone access in your browser to record and transcribe answers."
          : err?.message || "Could not access microphone.",
        true,
      );
    }
  };

  return (
    <div className="question-dictation">
      <div className="question-dictation-bar">
        {!recording ? (
          <button
            type="button"
            className="btn secondary small"
            onClick={startRecording}
          >
            <Mic size={14} />
            Record &amp; transcribe
          </button>
        ) : (
          <button
            type="button"
            className="btn danger small"
            onClick={stopRecording}
          >
            <Square size={14} />
            Stop ({formatDuration(seconds)})
          </button>
        )}
        {recording && (
          <span className="dictation-live">
            <span className="audio-pulse" />
            Listening…{interim ? ` “${interim}”` : ""}
          </span>
        )}
        {audioClip && !recording && (
          <>
            <button
              type="button"
              className="text-button"
              disabled={aiBusy}
              onClick={async () => {
                setAiBusy(true);
                try {
                  const res = await transcribeAudioWithAI(audioClip.blob, "en-IN");
                  onChange(res.transcript);
                  notify?.(`Transcribed cleanly with ${res.model}.`);
                } catch (e) {
                  notify?.(e?.message || "AI transcription failed.", true);
                } finally {
                  setAiBusy(false);
                }
              }}
            >
              {aiBusy ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
              {aiBusy ? "Transcribing…" : "Transcribe with AI"}
            </button>
            <button
              type="button"
              className="text-button"
              onClick={() =>
                triggerDownload(
                  audioClip.blob,
                  `${safeSlug(questionLabel)}.${extForMime(audioClip.mimeType)}`,
                )
              }
            >
              <Download size={14} />
              Save audio ({formatDuration(audioClip.durationSec)})
            </button>
          </>
        )}
      </div>
      {speechNote && <small className="muted">{speechNote}</small>}
      {audioClip && !recording && (
        <div className="question-audio-player">
          <audio controls src={audioClip.url} preload="metadata" />
          <button
            type="button"
            className="icon-btn"
            aria-label="Remove recorded audio"
            title="Remove recorded audio"
            onClick={() => {
              URL.revokeObjectURL(audioClip.url);
              setAudioClip(null);
            }}
          >
            <Trash2 size={15} />
          </button>
        </div>
      )}
    </div>
  );
}

export default function AudioStudio({
  user,
  form,
  answers,
  setAnswer,
  notify,
}) {
  const [status, setStatus] = useState("idle"); // idle | recording | paused
  const [language, setLanguage] = useState("en-IN");
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const [transcript, setTranscript] = useState("");
  const [interim, setInterim] = useState("");
  const [speechNotice, setSpeechNotice] = useState("");
  const [currentClip, setCurrentClip] = useState(null); // { blob, url, mimeType, durationSec }
  const [savedList, setSavedList] = useState([]);
  const [targetField, setTargetField] = useState("");
  const [saving, setSaving] = useState(false);
  const [aiTranscribing, setAiTranscribing] = useState(false);

  const mediaRecRef = useRef(null);
  const streamRef = useRef(null);
  const recogRef = useRef(null);
  const chunksRef = useRef([]);
  const timerRef = useRef(null);
  const animRef = useRef(null);
  const audioCtxRef = useRef(null);
  const stateRef = useRef("idle");
  const secondsRef = useRef(0);
  const transcriptRef = useRef("");
  const fileInputRef = useRef(null);

  useEffect(() => {
    transcriptRef.current = transcript;
  }, [transcript]);

  const textQuestions = (form?.questions || []).filter((q) =>
    ["long_text", "text"].includes(q.kind),
  );

  useEffect(() => {
    if (!targetField && textQuestions.length > 0) {
      setTargetField(textQuestions[0].id);
    } else if (
      targetField &&
      !textQuestions.some((q) => q.id === targetField)
    ) {
      setTargetField(textQuestions[0]?.id || "");
    }
  }, [form?.id, textQuestions.length]);

  const loadSaved = useCallback(async () => {
    if (!user?.id) return;
    try {
      const entries = await all(`${user.id}.audio.`);
      const hydrated = entries
        .map(({ key, value }) => ({
          key,
          ...value,
          url: value?.blob ? URL.createObjectURL(value.blob) : "",
        }))
        .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
      setSavedList((prev) => {
        prev.forEach((item) => {
          if (item.url) URL.revokeObjectURL(item.url);
        });
        return hydrated;
      });
    } catch {
      /* Storage failures handled globally when saving */
    }
  }, [user?.id]);

  useEffect(() => {
    loadSaved();
    return () => {
      stateRef.current = "idle";
      clearInterval(timerRef.current);
      cancelAnimationFrame(animRef.current);
      try {
        recogRef.current?.stop();
      } catch {}
      try {
        if (mediaRecRef.current && mediaRecRef.current.state !== "inactive") {
          mediaRecRef.current.stop();
        }
      } catch {}
      streamRef.current?.getTracks().forEach((t) => t.stop());
      audioCtxRef.current?.close().catch(() => {});
    };
  }, [loadSaved]);

  const startLevelMeter = (stream) => {
    try {
      const AudioCtx =
        window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (stateRef.current === "idle") return;
        if (stateRef.current === "recording") {
          analyser.getByteFrequencyData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) sum += data[i];
          const avg = sum / data.length;
          setLevel(Math.min(100, Math.round((avg / 90) * 100)));
        } else {
          setLevel(0);
        }
        animRef.current = requestAnimationFrame(tick);
      };
      tick();
    } catch {}
  };

  const launchSpeech = useCallback(
    (lang) => {
      const SpeechCtor = getSpeechRecognitionCtor();
      if (!SpeechCtor) {
        setSpeechNotice(
          "Live speech-to-text requires Chrome, Edge, or Safari; audio recording & file saving still work cleanly.",
        );
        return;
      }
      if (stateRef.current !== "recording") return;
      const recog = new SpeechCtor();
      recog.continuous = true;
      recog.interimResults = true;
      recog.lang = lang;
      recog.onresult = (event) => {
        let finalChunk = "";
        let interimChunk = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const item = event.results[i];
          const text = item[0]?.transcript || "";
          if (item.isFinal) finalChunk += text;
          else interimChunk += text;
        }
        if (finalChunk.trim()) {
          const piece = finalChunk.trim();
          setTranscript((prev) => {
            const next = prev.trim() ? `${prev.trim()} ${piece}` : piece;
            transcriptRef.current = next;
            return next;
          });
        }
        setInterim(interimChunk.trim());
      };
      recog.onerror = (ev) => {
        const msg = speechErrorMessage(ev.error);
        if (msg) setSpeechNotice(msg);
      };
      recog.onend = () => {
        if (stateRef.current === "recording") {
          setTimeout(() => launchSpeech(lang), 250);
        }
      };
      recogRef.current = recog;
      try {
        recog.start();
      } catch {}
    },
    [],
  );

  const persistClip = useCallback(
    async (clip, textOverride) => {
      if (!clip?.blob || !user?.id) return;
      setSaving(true);
      try {
        const id = crypto.randomUUID();
        const title = form?.title || "Field interview recording";
        await set(`${user.id}.audio.${id}`, {
          id,
          formId: form?.id || "",
          formTitle: title,
          createdAt: new Date().toISOString(),
          durationSec: clip.durationSec || 0,
          mimeType: clip.mimeType || clip.blob.type || "audio/webm",
          language,
          transcript: (textOverride ?? transcriptRef.current ?? "").trim(),
          blob: clip.blob,
        });
        await loadSaved();
        notify?.("Audio recording and transcript saved on this device.");
      } catch (e) {
        notify?.(e?.message || "Could not save audio recording.", true);
      } finally {
        setSaving(false);
      }
    },
    [user?.id, form?.id, form?.title, language, loadSaved, notify],
  );

  const startRecording = async () => {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      notify?.(
        "Audio recording is unavailable in this browser. Open via HTTPS or localhost in Chrome, Edge, or Firefox.",
        true,
      );
      return;
    }
    setSpeechNotice("");
    setInterim("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      secondsRef.current = 0;
      setSeconds(0);
      stateRef.current = "recording";
      setStatus("recording");

      const mimeType = pickAudioMimeType();
      const recorder = createCompactRecorder(stream, mimeType);
      mediaRecRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = async () => {
        const finalMime = recorder.mimeType || mimeType || "audio/webm";
        const blob = new Blob(chunksRef.current, { type: finalMime });
        if (blob.size > 0) {
          const url = URL.createObjectURL(blob);
          const clip = {
            blob,
            url,
            mimeType: finalMime,
            durationSec: secondsRef.current,
          };
          setCurrentClip((prev) => {
            if (prev?.url) URL.revokeObjectURL(prev.url);
            return clip;
          });
          await persistClip(clip, transcriptRef.current);
        }
      };

      recorder.start(500);
      startLevelMeter(stream);
      timerRef.current = setInterval(() => {
        if (stateRef.current === "recording") {
          secondsRef.current += 1;
          setSeconds(secondsRef.current);
        }
      }, 1000);
      launchSpeech(language);
    } catch (err) {
      stateRef.current = "idle";
      setStatus("idle");
      notify?.(
        err?.name === "NotAllowedError"
          ? "Microphone permission was denied. Allow access in your browser address bar."
          : err?.message || "Could not start audio recording.",
        true,
      );
    }
  };

  const pauseRecording = () => {
    stateRef.current = "paused";
    setStatus("paused");
    setInterim("");
    try {
      recogRef.current?.stop();
    } catch {}
    if (mediaRecRef.current?.state === "recording") {
      try {
        mediaRecRef.current.pause();
      } catch {}
    }
  };

  const resumeRecording = () => {
    stateRef.current = "recording";
    setStatus("recording");
    if (mediaRecRef.current?.state === "paused") {
      try {
        mediaRecRef.current.resume();
      } catch {}
    }
    launchSpeech(language);
  };

  const stopRecording = () => {
    stateRef.current = "idle";
    setStatus("idle");
    setLevel(0);
    setInterim("");
    clearInterval(timerRef.current);
    cancelAnimationFrame(animRef.current);
    try {
      recogRef.current?.stop();
    } catch {}
    recogRef.current = null;
    try {
      if (mediaRecRef.current && mediaRecRef.current.state !== "inactive") {
        mediaRecRef.current.stop();
      }
    } catch {}
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
  };

  const uploadAudioFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 50 * 1024 * 1024) {
      notify?.("Choose an audio file smaller than 50 MB.", true);
      return;
    }
    const url = URL.createObjectURL(file);
    const clip = {
      blob: file,
      url,
      mimeType: file.type || "audio/webm",
      durationSec: 0,
    };
    setCurrentClip((prev) => {
      if (prev?.url) URL.revokeObjectURL(prev.url);
      return clip;
    });
    await persistClip(clip, transcriptRef.current);
  };

  const insertIntoQuestion = (textToInsert) => {
    if (!targetField || !setAnswer) return;
    const cleaned = (textToInsert || "").trim();
    if (!cleaned) {
      notify?.("Record or enter transcript text first.", true);
      return;
    }
    const prev = String(answers?.[targetField] || "").trim();
    setAnswer(targetField, prev ? `${prev}\n${cleaned}` : cleaned);
    notify?.("Transcript added to the selected answer.");
  };

  const downloadTranscriptText = (textValue, titleValue) => {
    const text = (textValue || "").trim();
    if (!text) {
      notify?.("There is no transcript text to download yet.", true);
      return;
    }
    const content = `# ${titleValue || "Interview Transcript"}\nDate: ${new Date().toISOString()}\n\n${text}\n`;
    triggerDownload(
      new Blob([content], { type: "text/plain;charset=utf-8" }),
      `${safeSlug(titleValue)}-transcript.txt`,
    );
  };

  return (
    <section className="panel audio-studio" aria-label="Audio & transcription">
      <div className="audio-studio-head">
        <div>
          <span className="eyebrow">AUDIO &amp; TRANSCRIPTION</span>
          <h3>Interview voice recorder &amp; transcript</h3>
          <p className="muted">
            Record participant audio with live speech-to-text, play back
            recordings, and download both the audio file and transcript.
          </p>
        </div>
        <label className="audio-lang-select">
          <span>Language</span>
          <select
            aria-label="Transcription language"
            value={language}
            disabled={status !== "idle"}
            onChange={(e) => setLanguage(e.target.value)}
          >
            {LANGUAGES.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="audio-controls-bar">
        {status === "idle" ? (
          <>
            <button
              type="button"
              className="btn primary"
              onClick={startRecording}
            >
              <Mic size={16} />
              Start audio &amp; transcription
            </button>
            <button
              type="button"
              className="btn secondary"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={16} />
              Import audio
            </button>
            <input
              ref={fileInputRef}
              hidden
              type="file"
              accept="audio/*"
              onChange={uploadAudioFile}
            />
          </>
        ) : (
          <>
            {status === "recording" ? (
              <button
                type="button"
                className="btn secondary"
                onClick={pauseRecording}
              >
                <Pause size={16} />
                Pause
              </button>
            ) : (
              <button
                type="button"
                className="btn primary"
                onClick={resumeRecording}
              >
                <Play size={16} />
                Resume
              </button>
            )}
            <button
              type="button"
              className="btn danger"
              onClick={stopRecording}
            >
              <Square size={16} />
              Stop &amp; save ({formatDuration(seconds)})
            </button>
          </>
        )}
        <div className="audio-status-pill">
          <span
            className={`audio-dot ${status === "recording" ? "live" : status === "paused" ? "paused" : ""}`}
          />
          <span>
            {status === "recording"
              ? `Recording · ${formatDuration(seconds)}`
              : status === "paused"
                ? `Paused · ${formatDuration(seconds)}`
                : currentClip
                  ? `Ready · ${formatDuration(currentClip.durationSec)}`
                  : "Microphone ready"}
          </span>
        </div>
      </div>

      {status !== "idle" && (
        <div className="audio-meter" aria-hidden="true">
          <div className="audio-meter-fill" style={{ width: `${level}%` }} />
        </div>
      )}

      {speechNotice && (
        <div className="notice warning audio-notice">
          <MicOff size={16} />
          <span>{speechNotice}</span>
        </div>
      )}

      {currentClip && (
        <div className="audio-preview-box">
          <div className="audio-preview-meta">
            <FileAudio size={17} />
            <strong>
              Latest recording ({formatDuration(currentClip.durationSec)} ·{" "}
              {formatBytes(currentClip.blob.size)})
            </strong>
            <div className="audio-preview-actions">
              <button
                type="button"
                className="btn secondary small"
                disabled={aiTranscribing}
                onClick={async () => {
                  setAiTranscribing(true);
                  try {
                    const res = await transcribeAudioWithAI(currentClip.blob, language);
                    setTranscript((prev) =>
                      prev.trim() ? `${prev.trim()}\n${res.transcript}` : res.transcript,
                    );
                    notify?.(`Audio transcribed with ${res.model}.`);
                  } catch (e) {
                    notify?.(e?.message || "AI audio transcription failed.", true);
                  } finally {
                    setAiTranscribing(false);
                  }
                }}
              >
                {aiTranscribing ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
                {aiTranscribing ? "Transcribing…" : "Transcribe with AI"}
              </button>
              <button
                type="button"
                className="btn secondary small"
                onClick={() =>
                  triggerDownload(
                    currentClip.blob,
                    `${safeSlug(form?.title)}.${extForMime(currentClip.mimeType)}`,
                  )
                }
              >
                <Download size={14} />
                Download audio
              </button>
              <button
                type="button"
                className="btn secondary small"
                disabled={saving}
                onClick={() => persistClip(currentClip, transcript)}
              >
                <Save size={14} />
                Save copy
              </button>
            </div>
          </div>
          <audio controls src={currentClip.url} preload="metadata" />
        </div>
      )}

      <div className="audio-transcript-box">
        <div className="audio-transcript-head">
          <label htmlFor="interview-transcript-area">
            Transcript (editable)
          </label>
          <div className="audio-transcript-actions">
            <button
              type="button"
              className="text-button"
              onClick={async () => {
                if (!transcript.trim()) return;
                await navigator.clipboard?.writeText(transcript).catch(() => {});
                notify?.("Transcript copied.");
              }}
            >
              <Copy size={14} />
              Copy
            </button>
            <button
              type="button"
              className="text-button"
              onClick={() => downloadTranscriptText(transcript, form?.title)}
            >
              <FileText size={14} />
              Save transcript (.txt)
            </button>
            {transcript && (
              <button
                type="button"
                className="text-button danger-text"
                onClick={() => setTranscript("")}
              >
                Clear
              </button>
            )}
          </div>
        </div>
        <textarea
          id="interview-transcript-area"
          rows="4"
          value={transcript}
          onChange={(e) => setTranscript(e.target.value)}
          placeholder="Spoken participant answers appear here live while recording. You can also edit or type notes manually."
        />
        {interim && (
          <p className="audio-interim" aria-live="polite">
            Hearing: <em>{interim}</em>
          </p>
        )}
        {textQuestions.length > 0 && (
          <div className="audio-insert-row">
            <select
              aria-label="Target answer question"
              value={targetField}
              onChange={(e) => setTargetField(e.target.value)}
            >
              {textQuestions.map((q) => (
                <option key={q.id} value={q.id}>
                  {q.label.slice(0, 72)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn secondary small"
              onClick={() => insertIntoQuestion(transcript)}
            >
              <Plus size={14} />
              Insert into answer
            </button>
          </div>
        )}
      </div>

      {savedList.length > 0 && (
        <div className="audio-saved-section">
          <div className="audio-saved-head">
            <strong>Saved audio &amp; transcripts ({savedList.length})</strong>
            <span className="muted">Stored offline on this device</span>
          </div>
          <div className="audio-saved-list">
            {savedList.map((item) => (
              <div className="audio-saved-card" key={item.key}>
                <div className="audio-saved-meta">
                  <div>
                    <strong>{item.formTitle || "Interview audio"}</strong>
                    <small>
                      {item.createdAt
                        ? new Date(item.createdAt).toLocaleString()
                        : ""}{" "}
                      · {formatDuration(item.durationSec)} ·{" "}
                      {formatBytes(item.blob?.size)}
                    </small>
                  </div>
                  <div className="audio-saved-btns">
                    {item.blob && (
                      <button
                        type="button"
                        className="btn secondary small"
                        onClick={() =>
                          triggerDownload(
                            item.blob,
                            `${safeSlug(item.formTitle)}.${extForMime(item.mimeType)}`,
                          )
                        }
                      >
                        <Download size={13} />
                        Audio
                      </button>
                    )}
                    {item.transcript && (
                      <button
                        type="button"
                        className="btn secondary small"
                        onClick={() =>
                          downloadTranscriptText(
                            item.transcript,
                            item.formTitle,
                          )
                        }
                      >
                        <FileText size={13} />
                        Transcript
                      </button>
                    )}
                    {item.transcript && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => setTranscript(item.transcript)}
                      >
                        Load
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label="Delete saved audio recording"
                      onClick={async () => {
                        await del(item.key);
                        await loadSaved();
                        notify?.("Saved audio recording deleted.");
                      }}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
                {item.url && (
                  <audio controls src={item.url} preload="metadata" />
                )}
                {item.transcript && (
                  <p className="audio-saved-snippet">{item.transcript}</p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
