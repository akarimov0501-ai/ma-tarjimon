import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { joinPieces, MAX_CHUNK, MAX_CHUNK_CHAT, splitText } from "./chunk";

type Status = "none" | "loading" | "ready" | "error";
/** Resolved by the backend after the model loads. */
type Mode = "translategemma" | "chat";
/** What the user asked for in settings. */
type PromptMode = "auto" | Mode;

type EngineInfo = { mode: Mode; ctx_size: number };

/** Must match `LANGS` in src-tauri/src/lib.rs. */
const LANGS: { code: string; label: string }[] = [
  { code: "en", label: "English" },
  { code: "uz", label: "O'zbekcha" },
  { code: "ru", label: "Русский" },
  { code: "tr", label: "Türkçe" },
  { code: "kk", label: "Қазақша" },
  { code: "ky", label: "Кыргызча" },
  { code: "tg", label: "Тоҷикӣ" },
  { code: "tk", label: "Türkmençe" },
  { code: "az", label: "Azərbaycanca" },
  { code: "de", label: "Deutsch" },
  { code: "fr", label: "Français" },
  { code: "es", label: "Español" },
  { code: "it", label: "Italiano" },
  { code: "pt", label: "Português" },
  { code: "ar", label: "العربية" },
  { code: "fa", label: "فارسی" },
  { code: "hi", label: "हिन्दी" },
  { code: "zh", label: "中文" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
];
const TG_LANGS = ["en", "uz"];
const CTX_OPTIONS = [2048, 4096, 8192, 16384, 32768];

const store = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* ignore */
    }
  },
};

function fileName(path: string) {
  return path.split(/[\\/]/).pop() ?? path;
}

function langLabel(code: string) {
  return LANGS.find((l) => l.code === code)?.label ?? code;
}

function storedNumber(key: string, fallback: number) {
  const v = Number(store.get(key));
  return Number.isFinite(v) && store.get(key) !== null ? v : fallback;
}

export default function App() {
  const [modelPath, setModelPath] = useState<string | null>(() => store.get("modelPath"));
  const [useGpu, setUseGpu] = useState(() => store.get("useGpu") !== "0");
  const [status, setStatus] = useState<Status>("none");
  const [error, setError] = useState("");
  const [mode, setMode] = useState<Mode | null>(null);

  const [promptMode, setPromptMode] = useState<PromptMode>(
    () => (store.get("promptMode") as PromptMode | null) ?? "auto",
  );
  const [ctxSize, setCtxSize] = useState(() => storedNumber("ctxSize", 4096));
  const [temperature, setTemperature] = useState(() => storedNumber("temperature", 0));
  const [showSettings, setShowSettings] = useState(false);

  const [src, setSrc] = useState(() => store.get("src") ?? "en");
  const [tgt, setTgt] = useState(() => store.get("tgt") ?? "uz");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [copied, setCopied] = useState(false);
  const cancelRef = useRef(false);

  const available = mode === "translategemma" ? LANGS.filter((l) => TG_LANGS.includes(l.code)) : LANGS;

  useEffect(() => store.set("src", src), [src]);
  useEffect(() => store.set("tgt", tgt), [tgt]);

  // TranslateGemma only knows en ⇄ uz: snap other language choices back.
  useEffect(() => {
    if (mode !== "translategemma") return;
    if (!TG_LANGS.includes(src) || !TG_LANGS.includes(tgt) || src === tgt) {
      const s = TG_LANGS.includes(src) ? src : "en";
      setSrc(s);
      setTgt(s === "en" ? "uz" : "en");
    }
  }, [mode, src, tgt]);

  const loadModel = useCallback(
    async (path: string, gpu: boolean, pm: PromptMode, ctx: number) => {
      setStatus("loading");
      setError("");
      setMode(null);
      try {
        const info = await invoke<EngineInfo>("start_engine", {
          modelPath: path,
          useGpu: gpu,
          ctxSize: ctx,
          promptMode: pm,
        });
        setMode(info.mode);
        setStatus("ready");
      } catch (e) {
        setStatus("error");
        setError(String(e));
      }
    },
    [],
  );

  // Load the last used model on start.
  useEffect(() => {
    if (modelPath) loadModel(modelPath, useGpu, promptMode, ctxSize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function pickModel() {
    const picked = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "GGUF model", extensions: ["gguf"] }],
    });
    if (typeof picked !== "string") return;
    setModelPath(picked);
    store.set("modelPath", picked);
    loadModel(picked, useGpu, promptMode, ctxSize);
  }

  function toggleGpu() {
    const next = !useGpu;
    setUseGpu(next);
    store.set("useGpu", next ? "1" : "0");
    if (modelPath) loadModel(modelPath, next, promptMode, ctxSize);
  }

  function changePromptMode(pm: PromptMode) {
    setPromptMode(pm);
    store.set("promptMode", pm);
    if (modelPath) loadModel(modelPath, useGpu, pm, ctxSize);
  }

  function changeCtx(ctx: number) {
    setCtxSize(ctx);
    store.set("ctxSize", String(ctx));
    if (modelPath) loadModel(modelPath, useGpu, promptMode, ctx);
  }

  function changeTemperature(t: number) {
    setTemperature(t);
    store.set("temperature", String(t));
  }

  function changeSrc(code: string) {
    if (code === tgt) setTgt(src);
    setSrc(code);
  }

  function changeTgt(code: string) {
    if (code === src) setSrc(tgt);
    setTgt(code);
  }

  async function translate() {
    if (status !== "ready" || busy || !input.trim() || src === tgt) return;
    const pieces = splitText(input, mode === "chat" ? MAX_CHUNK_CHAT : MAX_CHUNK);
    const todo = pieces.map((p, i) => (p.translate ? i : -1)).filter((i) => i >= 0);
    const out: string[] = [];
    setBusy(true);
    setOutput("");
    setError("");
    cancelRef.current = false;
    try {
      for (let n = 0; n < todo.length; n++) {
        if (cancelRef.current) break;
        setProgress([n + 1, todo.length]);
        const i = todo[n];
        out[i] = await invoke<string>("translate", { text: pieces[i].text, src, tgt, temperature });
        setOutput(joinPieces(pieces, out));
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  function swap() {
    setSrc(tgt);
    setTgt(src);
    if (output) {
      setInput(output);
      setOutput(input);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(output);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      translate();
    }
  }

  const loading = status === "loading";

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <span className="logo">MA</span>
          <span className="title">Tarjimon</span>
        </div>
        <div className="model">
          <span className={`dot ${status}`} />
          <span className="model-text">
            {status === "none" && "Model tanlanmagan"}
            {status === "loading" && `Yuklanmoqda… ${modelPath ? fileName(modelPath) : ""}`}
            {status === "ready" && modelPath && fileName(modelPath)}
            {status === "error" && "Model yuklanmadi"}
          </span>
          {status === "ready" && mode && (
            <span
              className="badge"
              title={
                mode === "translategemma"
                  ? "MA'ning maxsus tarjima modeli: English ⇄ O'zbek"
                  : "Umumiy model: modelning o'z chat shabloni ishlatiladi"
              }
            >
              {mode === "translategemma" ? "TranslateGemma" : "Umumiy model"}
            </span>
          )}
          <label className="gpu" title="Video karta (GPU) bo'lsa tezroq ishlaydi">
            <input type="checkbox" checked={useGpu} onChange={toggleGpu} disabled={loading} />
            GPU
          </label>
          <button className="ghost" onClick={() => setShowSettings((v) => !v)} aria-expanded={showSettings}>
            Sozlamalar
          </button>
          <button className="ghost" onClick={pickModel} disabled={loading}>
            {modelPath ? "Modelni almashtirish" : "Model tanlash (.gguf)"}
          </button>
        </div>
      </header>

      {showSettings && (
        <section className="settings">
          <label>
            <span>Prompt rejimi</span>
            <select value={promptMode} onChange={(e) => changePromptMode(e.target.value as PromptMode)} disabled={loading}>
              <option value="auto">Avtomatik aniqlash</option>
              <option value="translategemma">TranslateGemma (MA modeli)</option>
              <option value="chat">Umumiy chat model</option>
            </select>
          </label>
          <label>
            <span>Kontekst hajmi</span>
            <select value={ctxSize} onChange={(e) => changeCtx(Number(e.target.value))} disabled={loading}>
              {CTX_OPTIONS.map((c) => (
                <option key={c} value={c}>
                  {c.toLocaleString("en-US")} token
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>Temperature: {temperature.toFixed(1)}</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.1}
              value={temperature}
              onChange={(e) => changeTemperature(Number(e.target.value))}
            />
          </label>
          <p className="muted settings-note">
            Rejim yoki kontekst o'zgarsa, model qayta yuklanadi. Kattaroq kontekst ko'proq xotira oladi. Tarjima uchun
            temperature 0 tavsiya etiladi.
          </p>
        </section>
      )}

      {status === "none" && (
        <div className="notice">
          Boshlash uchun <b>Model tanlash</b> tugmasini bosing va kompyuteringizdagi <code>.gguf</code> model faylini
          tanlang. MA'ning TranslateGemma modeli ham, istalgan umumiy model (Qwen, Llama, Gemma, Mistral…) ham ishlaydi.
          Tarjima butunlay kompyuteringizda bajariladi, internet kerak emas.
        </div>
      )}
      {error && <pre className="error">{error}</pre>}

      <main className="panes">
        <section className="pane">
          <div className="pane-head">
            <select className="lang" value={src} onChange={(e) => changeSrc(e.target.value)} disabled={busy} aria-label="Asl til">
              {available.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={src === "uz" ? "Tarjima qilinadigan matnni kiriting…" : "Enter text to translate…"}
            spellCheck={false}
            autoFocus
          />
          <div className="pane-foot">
            <span className="muted">{input.length} belgi</span>
            {input && (
              <button className="link" onClick={() => { setInput(""); setOutput(""); }}>
                Tozalash
              </button>
            )}
          </div>
        </section>

        <button className="swap" onClick={swap} title="Tillarni almashtirish" disabled={busy}>
          ⇄
        </button>

        <section className="pane">
          <div className="pane-head">
            <select className="lang" value={tgt} onChange={(e) => changeTgt(e.target.value)} disabled={busy} aria-label="Tarjima tili">
              {available.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
          <textarea value={output} readOnly placeholder={`Tarjima shu yerda chiqadi (${langLabel(tgt)})`} />
          <div className="pane-foot">
            <span className="muted">{progress ? `${progress[0]} / ${progress[1]} qism` : ""}</span>
            {output && (
              <button className="link" onClick={copy}>
                {copied ? "Nusxalandi ✓" : "Nusxalash"}
              </button>
            )}
          </div>
        </section>
      </main>

      <footer className="bottom">
        <span className="muted hint">Ctrl + Enter — tarjima qilish</span>
        {busy ? (
          <button className="primary" onClick={() => (cancelRef.current = true)}>
            To'xtatish
          </button>
        ) : (
          <button className="primary" onClick={translate} disabled={status !== "ready" || !input.trim()}>
            Tarjima qilish
          </button>
        )}
      </footer>
    </div>
  );
}
