import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { joinPieces, MAX_CHUNK, MAX_CHUNK_CHAT, splitText } from "./chunk";
import {
  DOC_ACCEPT,
  IMAGE_ACCEPT,
  isSubtitleFile,
  isSubtitleMeta,
  readDocument,
  readImage,
  saveTextAs,
  speak,
  stopSpeaking,
  translatedName,
  ttsAvailable,
} from "./files";
import { LANGS, TG_LANGS, langEnglish, langLabel } from "./langs";
import { ask, stopAsk } from "./llm";
import { store, type ModelKind } from "./store";

type Props = {
  ready: boolean;
  kind: ModelKind | null;
  vision: boolean;
  temperature: number;
  /** Opens the current source and translation in Canvas for editing. */
  onOpenCanvas: (text: string, docName: string | null) => void;
};

export default function Translator({ ready, kind, vision, temperature, onOpenCanvas }: Props) {
  const [src, setSrc] = useState(() => store.get("src") ?? "en");
  const [tgt, setTgt] = useState(() => store.get("tgt") ?? "uz");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [docName, setDocName] = useState<string | null>(null);
  const [image, setImage] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [copied, setCopied] = useState(false);
  const [speaking, setSpeaking] = useState<"in" | "out" | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const cancelRef = useRef(false);
  const docInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);

  const available = kind === "translategemma" ? LANGS.filter((l) => TG_LANGS.includes(l.code)) : LANGS;
  const imageOk = vision && kind === "chat";

  useEffect(() => store.set("src", src), [src]);
  useEffect(() => store.set("tgt", tgt), [tgt]);
  useEffect(() => () => stopSpeaking(), []);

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

  async function loadFile(file: File) {
    setError("");
    setNotice("");
    try {
      if (file.type.startsWith("image/")) {
        if (!imageOk) throw new Error("Rasmdan tarjima uchun rasmni tushunadigan umumiy model va uning mmproj fayli kerak.");
        setImage(await readImage(file));
        setDocName(file.name);
        setInput("");
      } else {
        const doc = await readDocument(file);
        setImage(null);
        setDocName(doc.name);
        setInput(doc.text);
      }
      setOutput("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragOver(false);
    const f = e.dataTransfer.files[0];
    if (f) loadFile(f);
  }

  function clearAll() {
    setInput("");
    setOutput("");
    setDocName(null);
    setImage(null);
    setNotice("");
  }

  async function translate() {
    if (!ready || busy || src === tgt) return;
    if (image) return translateImage();
    if (!input.trim()) return;
    const subtitles = isSubtitleFile(docName);
    const pieces = splitText(input, kind === "chat" ? MAX_CHUNK_CHAT : MAX_CHUNK, subtitles ? isSubtitleMeta : undefined);
    const todo = pieces.map((p, i) => (p.translate ? i : -1)).filter((i) => i >= 0);
    const out: string[] = [];
    setBusy(true);
    setOutput("");
    setError("");
    setNotice("");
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

  /** Vision models: read the text in the picture and translate it in one go. */
  async function translateImage() {
    if (!image) return;
    setBusy(true);
    setOutput("");
    setError("");
    try {
      const prompt =
        `Read all text in this image and translate it into ${langEnglish(tgt)}. ` +
        `Output only the ${langEnglish(tgt)} translation, keeping the line structure. ` +
        `If there is no text, describe the image briefly in ${langEnglish(tgt)}.`;
      const result = await ask(prompt, { images: [image], temperature, onText: setOutput });
      setOutput(result);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  function stop() {
    cancelRef.current = true;
    if (image) stopAsk();
  }

  function swap() {
    setSrc(tgt);
    setTgt(src);
    if (output && !image) {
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

  async function saveOutput() {
    try {
      if (await saveTextAs(output, translatedName(docName, tgt))) setNotice("Tarjima saqlandi ✓");
    } catch (e) {
      setError(String(e));
    }
  }

  function toggleSpeak(which: "in" | "out") {
    if (speaking === which) {
      stopSpeaking();
      setSpeaking(null);
      return;
    }
    const ok = speak(which === "in" ? input : output, which === "in" ? src : tgt, () =>
      setSpeaking((s) => (s === which ? null : s)),
    );
    if (ok) setSpeaking(which);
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
      {notice && <div className="notice">{notice}</div>}

      <main className="panes">
        <section
          className={`pane${dragOver ? " drag" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
        >
          <div className="pane-head">
            {langSelect(src, changeSrc, "Asl til")}
            <span className="head-actions">
              <button className="link" onClick={() => docInput.current?.click()} disabled={busy} title="txt, docx, pdf, srt, vtt, md…">
                Fayl ochish
              </button>
              {imageOk && (
                <button className="link" onClick={() => imageInput.current?.click()} disabled={busy}>
                  Rasm
                </button>
              )}
            </span>
          </div>
          <input ref={docInput} type="file" hidden accept={DOC_ACCEPT} onChange={(e) => { const f = e.target.files?.[0]; if (f) loadFile(f); e.target.value = ""; }} />
          <input ref={imageInput} type="file" hidden accept={IMAGE_ACCEPT} onChange={(e) => { const f = e.target.files?.[0]; if (f) loadFile(f); e.target.value = ""; }} />
          {image ? (
            <div className="image-src">
              <img src={image} alt="Tarjima qilinadigan rasm" />
            </div>
          ) : (
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={
                src === "uz"
                  ? "Matnni kiriting yoki faylni shu yerga tashlang…"
                  : "Enter text or drop a file here…"
              }
              spellCheck={false}
              autoFocus
            />
          )}
          <div className="pane-foot">
            <span className="muted">
              {docName ? `${docName}${image ? "" : " · "}` : ""}
              {image ? "" : `${input.length} belgi`}
            </span>
            <span className="head-actions">
              {ttsAvailable && input && !image && (
                <button className="link" onClick={() => toggleSpeak("in")}>
                  {speaking === "in" ? "To'xtatish" : "Tinglash"}
                </button>
              )}
              {(input || image) && (
                <button className="link" onClick={clearAll}>
                  Tozalash
                </button>
              )}
            </span>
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
            {output && !busy && (
              <span className="head-actions">
                {ttsAvailable && (
                  <button className="link" onClick={() => toggleSpeak("out")}>
                    {speaking === "out" ? "To'xtatish" : "Tinglash"}
                  </button>
                )}
                <button className="link" onClick={() => onOpenCanvas(output, docName)} title="Tarjimani Canvas'da tahrirlash">
                  Canvas'da ochish
                </button>
                <button className="link" onClick={saveOutput}>
                  Saqlash
                </button>
                <button className="link" onClick={copy}>
                  {copied ? "Nusxalandi ✓" : "Nusxalash"}
                </button>
              </span>
            )}
          </div>
        </section>
      </main>

      <footer className="bottom">
        <span className="muted hint">Ctrl + Enter — tarjima qilish</span>
        {busy ? (
          <button className="primary" onClick={stop}>
            To'xtatish
          </button>
        ) : (
          <button className="primary" onClick={translate} disabled={!ready || (!input.trim() && !image)}>
            Tarjima qilish
          </button>
        )}
      </footer>
    </>
  );
}
