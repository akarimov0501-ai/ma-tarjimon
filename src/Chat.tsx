import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { store, type ModelKind } from "./store";

type Msg = { role: "user" | "assistant"; content: string; reasoning?: string };

/** Mirrors `ChatEvent` in src-tauri/src/lib.rs. */
type ChatEvent =
  | { type: "delta"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "done"; stopped: boolean };

type Props = { ready: boolean; kind: ModelKind | null };

const DEFAULT_SYSTEM = "Sen foydali yordamchisan. Foydalanuvchi qaysi tilda yozsa, o'sha tilda javob ber.";

export default function Chat({ ready, kind }: Props) {
  const [messages, setMessages] = useState<Msg[]>(() => store.json<Msg[]>("chat.messages", []));
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showOptions, setShowOptions] = useState(false);
  const [system, setSystem] = useState(() => store.get("chat.system") ?? DEFAULT_SYSTEM);
  const [temperature, setTemperature] = useState(() => store.number("chat.temperature", 0.7));
  const [thinking, setThinking] = useState(() => store.get("chat.thinking") === "1");
  const [copiedAt, setCopiedAt] = useState<number | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const blocked = kind === "translategemma";
  const canSend = ready && !blocked && !busy && input.trim().length > 0;

  useEffect(() => {
    if (!busy) store.set("chat.messages", JSON.stringify(messages));
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages, busy]);

  useEffect(() => store.set("chat.system", system), [system]);
  useEffect(() => store.set("chat.temperature", String(temperature)), [temperature]);
  useEffect(() => store.set("chat.thinking", thinking ? "1" : "0"), [thinking]);

  /** Updates the last (assistant) message while it streams. */
  function patchLast(fn: (m: Msg) => Msg) {
    setMessages((ms) => (ms.length ? [...ms.slice(0, -1), fn(ms[ms.length - 1])] : ms));
  }

  async function send(history?: Msg[]) {
    const base = history ?? [...messages, { role: "user" as const, content: input.trim() }];
    if (!ready || blocked || busy || base.length === 0) return;
    if (!history && !input.trim()) return;
    setMessages([...base, { role: "assistant", content: "" }]);
    if (!history) setInput("");
    setError("");
    setBusy(true);

    const channel = new Channel<ChatEvent>();
    channel.onmessage = (ev) => {
      if (ev.type === "delta") patchLast((m) => ({ ...m, content: m.content + ev.text }));
      else if (ev.type === "reasoning") patchLast((m) => ({ ...m, reasoning: (m.reasoning ?? "") + ev.text }));
    };
    try {
      await invoke("chat", {
        messages: base.map(({ role, content }) => ({ role, content })),
        system,
        temperature,
        thinking,
        onEvent: channel,
      });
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

      <main className="chat">
        {messages.length === 0 ? (
          <div className="chat-empty muted">Suhbatni boshlash uchun pastga xabar yozing.</div>
        ) : (
          messages.map((m, i) => (
            <div key={i} className={`msg ${m.role}`}>
              {m.reasoning && (
                <details className="reasoning">
                  <summary>Fikrlash jarayoni</summary>
                  <div>{m.reasoning}</div>
                </details>
              )}
              <div className="msg-text">
                {m.content || (busy && i === messages.length - 1 ? <span className="typing">…</span> : "")}
              </div>
              {m.role === "assistant" && m.content && !(busy && i === messages.length - 1) && (
                <div className="msg-actions">
                  <button className="link" onClick={() => copy(i)}>
                    {copiedAt === i ? "Nusxalandi ✓" : "Nusxalash"}
                  </button>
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

      <footer className="composer">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={blocked ? "Chat uchun umumiy model kerak" : "Xabar yozing… (Enter — yuborish, Shift+Enter — yangi qator)"}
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
