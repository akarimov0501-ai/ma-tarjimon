import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { joinPieces, MAX_CHUNK, MAX_CHUNK_CHAT, splitText } from "./chunk";
import { store, type ModelKind } from "./store";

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

function langLabel(code: string) {
  return LANGS.find((l) => l.code === code)?.label ?? code;
}

type Props = { ready: boolean; kind: ModelKind | null; temperature: number };

export default function Translator({ ready, kind, temperature }: Props) {
  const [src, setSrc] = useState(() => store.get("src") ?? "en");
  const [tgt, setTgt] = useState(() => store.get("tgt") ?? "uz");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [copied, setCopied] = useState(false);
  const cancelRef = useRef(false);

  const available = kind === "translategemma" ? LANGS.filter((l) => TG_LANGS.includes(l.code)) : LANGS;

  useEffect(() => store.set("src", src), [src]);
  useEffect(() => store.set("tgt", tgt), [tgt]);

  // TranslateGemma only knows en ⇄ uz: snap other language choices back.
  useEffect(() => {
    if (kind !== "translategemma") return;
    if (!TG_LANGS.includes(src) || !TG_LANGS.includes(tgt) || src === tgt) {
      const s = TG_LANGS.includes(src) ? src : "en";
      setSrc(s);
      setTgt(s === "en" ? "uz" : "en");
    }
  }, [kind, src, tgt]);

  function changeSrc(code: string) {
    if (code === tgt) setTgt(src);
    setSrc(code);
  }

  function changeTgt(code: string) {
    if (code === src) setSrc(tgt);
    setTgt(code);
  }

  async function translate() {
    if (!ready || busy || !input.trim() || src === tgt) return;
    const pieces = splitText(input, kind === "chat" ? MAX_CHUNK_CHAT : MAX_CHUNK);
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

  const langSelect = (value: string, onChange: (c: string) => void, label: string) => (
    <select className="lang" value={value} onChange={(e) => onChange(e.target.value)} disabled={busy} aria-label={label}>
      {available.map((l) => (
        <option key={l.code} value={l.code}>
          {l.label}
        </option>
      ))}
    </select>
  );

  return (
    <>
      {error && <pre className="error">{error}</pre>}

      <main className="panes">
        <section className="pane">
          <div className="pane-head">{langSelect(src, changeSrc, "Asl til")}</div>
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
          <div className="pane-head">{langSelect(tgt, changeTgt, "Tarjima tili")}</div>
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
          <button className="primary" onClick={translate} disabled={!ready || !input.trim()}>
            Tarjima qilish
          </button>
        )}
      </footer>
    </>
  );
}
