import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import {
  AUDIO_ACCEPT,
  DOC_ACCEPT,
  IMAGE_ACCEPT,
  guessLang,
  readAudio,
  readDocument,
  readImage,
  speak,
  startRecording,
  stopSpeaking,
  ttsAvailable,
  type AudioClip,
  type Doc,
} from "./files";
import { store, type ModelKind } from "./store";

type Msg = {
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  /** Data URLs. Not persisted (too big for local storage). */
  images?: string[];
  audio?: AudioClip[];
  /** Names of attached documents and clips, shown as chips. */
  files?: string[];
};

/** Mirrors `ChatEvent` in src-tauri/src/lib.rs. */
type ChatEvent =
  | { type: "delta"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "done"; stopped: boolean };

type Pending = { images: { name: string; url: string }[]; audio: { name: string; clip: AudioClip }[]; docs: Doc[] };
const EMPTY: Pending = { images: [], audio: [], docs: [] };

type Props = { ready: boolean; kind: ModelKind | null; vision: boolean; audio: boolean };

const DEFAULT_SYSTEM = "Sen foydali yordamchisan. Foydalanuvchi qaysi tilda yozsa, o'sha tilda javob ber.";

/** Persisted history drops image/audio data but keeps a note that they were there. */
function forStorage(ms: Msg[]): Msg[] {
  return ms.map(({ images, audio, ...m }) => ({
    ...m,
    files: [
      ...(m.files ?? []),
      ...(images?.length && !m.files?.some((f) => f.startsWith("🖼")) ? [`🖼 ${images.length} ta rasm`] : []),
    ],
  }));
}

export default function Chat({ ready, kind, vision, audio }: Props) {
  const [messages, setMessages] = useState<Msg[]>(() => store.json<Msg[]>("chat.messages", []));
  const [input, setInput] = useState("");
  const [pending, setPending] = useState<Pending>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showOptions, setShowOptions] = useState(false);
  const [system, setSystem] = useState(() => store.get("chat.system") ?? DEFAULT_SYSTEM);
  const [temperature, setTemperature] = useState(() => store.number("chat.temperature", 0.7));
  const [thinking, setThinking] = useState(() => store.get("chat.thinking") === "1");
  const [voiceMode, setVoiceMode] = useState(() => store.get("chat.voice") === "1");
  const [recording, setRecording] = useState<Awaited<ReturnType<typeof startRecording>> | null>(null);
  const [speakingAt, setSpeakingAt] = useState<number | null>(null);
  const [copiedAt, setCopiedAt] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const answerRef = useRef("");
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const audioInput = useRef<HTMLInputElement>(null);

  const blocked = kind === "translategemma";
  const hasPending = pending.images.length + pending.audio.length + pending.docs.length > 0;
  const canSend = ready && !blocked && !busy && !recording && (input.trim().length > 0 || hasPending);

  useEffect(() => {
    if (!busy) store.set("chat.messages", JSON.stringify(forStorage(messages)));
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages, busy]);

  useEffect(() => store.set("chat.system", system), [system]);
  useEffect(() => store.set("chat.temperature", String(temperature)), [temperature]);
  useEffect(() => store.set("chat.thinking", thinking ? "1" : "0"), [thinking]);
  useEffect(() => store.set("chat.voice", voiceMode ? "1" : "0"), [voiceMode]);
  useEffect(() => () => stopSpeaking(), []);

  /** Updates the last (assistant) message while it streams. */
  function patchLast(fn: (m: Msg) => Msg) {
    setMessages((ms) => (ms.length ? [...ms.slice(0, -1), fn(ms[ms.length - 1])] : ms));
  }

  // ---- attachments -------------------------------------------------------------------

  async function addFiles(files: FileList | File[]) {
    setError("");
    for (const f of Array.from(files)) {
      try {
        if (f.type.startsWith("image/")) {
          if (!vision) throw new Error(`${f.name}: bu model rasm qabul qilmaydi. Rasmni tushunadigan model va uning mmproj faylini yuklang.`);
          const url = await readImage(f);
          setPending((p) => ({ ...p, images: [...p.images, { name: f.name, url }] }));
        } else if (f.type.startsWith("audio/") || /\.(wav|mp3|m4a|ogg|webm|flac)$/i.test(f.name)) {
          if (!audio) throw new Error(`${f.name}: bu model audio qabul qilmaydi. Audioni tushunadigan model va uning mmproj faylini yuklang.`);
          const clip = await readAudio(f, f.name);
          setPending((p) => ({ ...p, audio: [...p.audio, { name: f.name, clip }] }));
        } else {
          const doc = await readDocument(f);
          setPending((p) => ({ ...p, docs: [...p.docs, doc] }));
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  }

  function removePending(type: keyof Pending, i: number) {
    setPending((p) => ({ ...p, [type]: p[type].filter((_, j) => j !== i) }));
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  }

  function onPaste(e: ClipboardEvent) {
    const files = Array.from(e.clipboardData.files);
    if (files.length) {
      e.preventDefault();
      addFiles(files);
    }
  }

  // ---- voice ---------------------------------------------------------------------------

  async function toggleRecording() {
    setError("");
    if (recording) {
      setRecording(null);
      try {
        const clip = await recording.stop();
        if (voiceMode) send(undefined, { ...EMPTY, audio: [{ name: "Ovozli xabar", clip }] });
        else setPending((p) => ({ ...p, audio: [...p.audio, { name: "Ovozli xabar", clip }] }));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    try {
      stopSpeaking();
      setRecording(await startRecording());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function speakMessage(i: number, text = messages[i]?.content ?? "") {
    if (speakingAt === i) {
      stopSpeaking();
      setSpeakingAt(null);
      return;
    }
    if (speak(text, guessLang(text), () => setSpeakingAt((s) => (s === i ? null : s)))) setSpeakingAt(i);
  }

  // ---- sending -------------------------------------------------------------------------

  async function send(history?: Msg[], attach: Pending = pending) {
    let base = history;
    if (!base) {
      const docsText = attach.docs.map((d) => `\n\n--- Fayl: ${d.name} ---\n${d.text}`).join("");
      const content = (input.trim() + docsText).trim();
      const user: Msg = {
        role: "user",
        content,
        images: attach.images.map((x) => x.url),
        audio: attach.audio.map((x) => x.clip),
        files: [...attach.docs.map((d) => `📄 ${d.name}`), ...attach.audio.map((a) => `🎤 ${a.name}`)],
      };
      if (!content && !user.images!.length && !user.audio!.length) return;
      base = [...messages, user];
    }
    if (!ready || blocked || busy || base.length === 0) return;

    setMessages([...base, { role: "assistant", content: "" }]);
    if (!history) {
      setInput("");
      setPending(EMPTY);
    }
    setError("");
    setBusy(true);
    stopSpeaking();
    answerRef.current = "";
    const answerIndex = base.length;

    const channel = new Channel<ChatEvent>();
    channel.onmessage = (ev) => {
      if (ev.type === "delta") {
        answerRef.current += ev.text;
        patchLast((m) => ({ ...m, content: m.content + ev.text }));
      } else if (ev.type === "reasoning") {
        patchLast((m) => ({ ...m, reasoning: (m.reasoning ?? "") + ev.text }));
      }
    };
    try {
      await invoke("chat", {
        messages: base.map(({ role, content, images, audio }) => ({
          role,
          content,
          images: images ?? [],
          audio: audio ?? [],
        })),
        system,
        temperature,
        thinking,
        onEvent: channel,
      });
      if (voiceMode && answerRef.current.trim()) speakMessage(answerIndex, answerRef.current);
    } catch (e) {
      setError(String(e));
      // Drop an empty answer bubble left by a failed request.
      setMessages((ms) => {
        const last = ms[ms.length - 1];
        return last?.role === "assistant" && !last.content && !last.reasoning ? ms.slice(0, -1) : ms;
      });
    } finally {
      setBusy(false);
    }
  }

  function stop() {
    invoke("stop_chat").catch(() => {});
  }

  /** Asks again for the last answer. */
  function regenerate() {
    const lastUser = messages.map((m) => m.role).lastIndexOf("user");
    if (lastUser >= 0) send(messages.slice(0, lastUser + 1));
  }

  function newChat() {
    if (busy) return;
    stopSpeaking();
    setMessages([]);
    setError("");
  }

  async function copy(i: number) {
    try {
      await navigator.clipboard.writeText(messages[i].content);
      setCopiedAt(i);
      setTimeout(() => setCopiedAt(null), 1500);
    } catch {
      /* ignore */
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canSend) send();
    }
  }

  const noVision = "Bu model rasm qabul qilmaydi. Rasmni tushunadigan model (Gemma 3, Qwen2.5-VL…) va uning mmproj faylini yuklang.";
  const noAudio = "Bu model ovoz qabul qilmaydi. Audioni tushunadigan model (Qwen2.5-Omni, Gemma 3n, Voxtral…) va uning mmproj faylini yuklang.";

  return (
    <>
      {blocked && (
        <div className="notice">
          Hozir <b>TranslateGemma</b> modeli yuklangan. U faqat tarjima qiladi, suhbatlasha olmaydi. Chat uchun umumiy
          modelni tanlang (masalan, Qwen, Llama, Gemma yoki Mistral GGUF).
        </div>
      )}
      {error && <pre className="error">{error}</pre>}

      <div className="chat-bar">
        <span className="muted caps">
          {ready && !blocked && (
            <>
              Kirish: matn, fayl{vision ? ", rasm" : ""}
              {audio ? ", ovoz" : ""}
            </>
          )}
        </span>
        {ttsAvailable && (
          <label className="gpu" title="Javoblar ovozda o'qiladi, mikrofon bilan yozilgan xabar darhol yuboriladi">
            <input type="checkbox" checked={voiceMode} onChange={(e) => setVoiceMode(e.target.checked)} />
            Ovozli suhbat
          </label>
        )}
        <button className="ghost" onClick={newChat} disabled={busy || messages.length === 0}>
          Yangi suhbat
        </button>
        <button className="ghost" onClick={() => setShowOptions((v) => !v)} aria-expanded={showOptions}>
          Chat sozlamalari
        </button>
      </div>

      {showOptions && (
        <section className="settings">
          <label className="grow">
            <span>Tizim ko'rsatmasi (system prompt)</span>
            <textarea className="system" value={system} onChange={(e) => setSystem(e.target.value)} rows={2} />
          </label>
          <label>
            <span>Temperature: {temperature.toFixed(1)}</span>
            <input
              type="range"
              min={0}
              max={1.5}
              step={0.1}
              value={temperature}
              onChange={(e) => setTemperature(Number(e.target.value))}
            />
          </label>
          <label className="check">
            <input type="checkbox" checked={thinking} onChange={(e) => setThinking(e.target.checked)} />
            <span>"O'ylash" (reasoning modellar uchun)</span>
          </label>
        </section>
      )}

      <main
        className={`chat${dragOver ? " drag" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
      >
        {messages.length === 0 ? (
          <div className="chat-empty muted">
            Suhbatni boshlash uchun pastga xabar yozing. Fayl, rasm yoki audioni shu yerga tashlashingiz ham mumkin.
          </div>
        ) : (
          messages.map((m, i) => (
            <div key={i} className={`msg ${m.role}`}>
              {m.reasoning && (
                <details className="reasoning">
                  <summary>Fikrlash jarayoni</summary>
                  <div>{m.reasoning}</div>
                </details>
              )}
              {!!m.images?.length && (
                <div className="msg-images">
                  {m.images.map((src, j) => (
                    <img key={j} src={src} alt="" />
                  ))}
                </div>
              )}
              {!!m.files?.length && (
                <div className="chips">
                  {m.files.map((f, j) => (
                    <span key={j} className="chip">
                      {f}
                    </span>
                  ))}
                </div>
              )}
              {(m.content || m.role === "assistant") && (
                <div className="msg-text">
                  {m.content || (busy && i === messages.length - 1 ? <span className="typing">…</span> : "")}
                </div>
              )}
              {m.role === "assistant" && m.content && !(busy && i === messages.length - 1) && (
                <div className="msg-actions">
                  <button className="link" onClick={() => copy(i)}>
                    {copiedAt === i ? "Nusxalandi ✓" : "Nusxalash"}
                  </button>
                  {ttsAvailable && (
                    <button className="link" onClick={() => speakMessage(i)}>
                      {speakingAt === i ? "To'xtatish" : "Ovozda o'qish"}
                    </button>
                  )}
                  {i === messages.length - 1 && (
                    <button className="link" onClick={regenerate} disabled={!ready || blocked}>
                      Qayta javob
                    </button>
                  )}
                </div>
              )}
            </div>
          ))
        )}
        <div ref={endRef} />
      </main>

      {hasPending && (
        <div className="chips pending">
          {pending.images.map((x, i) => (
            <span key={`i${i}`} className="chip thumb">
              <img src={x.url} alt="" />
              {x.name}
              <button className="x" onClick={() => removePending("images", i)} aria-label="Olib tashlash">×</button>
            </span>
          ))}
          {pending.docs.map((d, i) => (
            <span key={`d${i}`} className="chip" title={`${d.text.length} belgi`}>
              📄 {d.name}
              <button className="x" onClick={() => removePending("docs", i)} aria-label="Olib tashlash">×</button>
            </span>
          ))}
          {pending.audio.map((a, i) => (
            <span key={`a${i}`} className="chip">
              🎤 {a.name}
              <button className="x" onClick={() => removePending("audio", i)} aria-label="Olib tashlash">×</button>
            </span>
          ))}
        </div>
      )}

      <footer className="composer">
        <div className="attach">
          <button className="icon" title="Fayl biriktirish (txt, docx, pdf, srt…)" onClick={() => fileInput.current?.click()} disabled={blocked || busy}>
            📄
          </button>
          <button className="icon" title={vision ? "Rasm biriktirish" : noVision} onClick={() => imageInput.current?.click()} disabled={blocked || busy || !vision}>
            🖼
          </button>
          <button className="icon" title={audio ? "Audio fayl biriktirish" : noAudio} onClick={() => audioInput.current?.click()} disabled={blocked || busy || !audio}>
            🎵
          </button>
          <button
            className={`icon${recording ? " rec" : ""}`}
            title={audio ? (recording ? "Yozishni tugatish" : "Mikrofondan gapirish") : noAudio}
            onClick={toggleRecording}
            disabled={blocked || busy || !audio}
          >
            {recording ? "■" : "🎙"}
          </button>
        </div>
        <input ref={fileInput} type="file" hidden multiple accept={DOC_ACCEPT} onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }} />
        <input ref={imageInput} type="file" hidden multiple accept={IMAGE_ACCEPT} onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }} />
        <input ref={audioInput} type="file" hidden multiple accept={AUDIO_ACCEPT} onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }} />
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={
            blocked
              ? "Chat uchun umumiy model kerak"
              : recording
                ? "Gapiring… tugatish uchun ■ tugmasini bosing"
                : "Xabar yozing… (Enter — yuborish, Shift+Enter — yangi qator)"
          }
          disabled={blocked}
          rows={2}
        />
        {busy ? (
          <button className="primary" onClick={stop}>
            To'xtatish
          </button>
        ) : (
          <button className="primary" onClick={() => send()} disabled={!canSend}>
            Yuborish
          </button>
        )}
      </footer>
    </>
  );
}
