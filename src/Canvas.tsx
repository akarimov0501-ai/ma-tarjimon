import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { joinPieces, MAX_CHUNK, MAX_CHUNK_CHAT, splitText } from "./chunk";
import { DOC_ACCEPT, guessLang, isSubtitleFile, isSubtitleMeta, readDocument, saveTextAs, speak, stopSpeaking, ttsAvailable } from "./files";
import { LANGS, TG_LANGS } from "./langs";
import { ask, stopAsk } from "./llm";
import { store, type ModelKind } from "./store";

type Props = {
  ready: boolean;
  kind: ModelKind | null;
  temperature: number;
  /** Text sent from the translator ("Canvas'da ochish"); `nonce` changes on every send. */
  incoming: { text: string; name: string | null; nonce: number } | null;
};

type Action = { id: string; label: string; instruction: string };

const ACTIONS: Action[] = [
  { id: "fix", label: "Imloni tuzatish", instruction: "Fix spelling, grammar and punctuation in the text below. Keep the meaning, language and style." },
  { id: "formal", label: "Rasmiyroq", instruction: "Rewrite the text below in a more formal, professional tone." },
  { id: "simple", label: "Soddaroq", instruction: "Rewrite the text below in simpler, clearer language that anyone can understand." },
  { id: "shorter", label: "Qisqartirish", instruction: "Make the text below shorter and more concise while keeping the key points." },
  { id: "longer", label: "Kengaytirish", instruction: "Expand the text below with more detail and explanation while keeping its meaning and tone." },
];

const MAX_VERSIONS = 50;

function rewritePrompt(instruction: string, text: string) {
  return (
    `${instruction}\n` +
    "Return only the resulting text, in the same language as the original unless the instruction says otherwise. " +
    "No explanations, notes, quotes or preamble.\n\nText:\n" +
    text
  );
}

export default function Canvas({ ready, kind, temperature, incoming }: Props) {
  const [hist, setHist] = useState(() => ({ list: [store.get("canvas.doc") ?? ""], at: 0 }));
  const versions = hist.list;
  const at = hist.at;
  const [draft, setDraft] = useState(() => store.get("canvas.doc") ?? "");
  const [docName, setDocName] = useState<string | null>(() => store.get("canvas.name"));
  const [sel, setSel] = useState<[number, number]>([0, 0]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [custom, setCustom] = useState("");
  const [src, setSrc] = useState(() => store.get("canvas.src") ?? "en");
  const [tgt, setTgt] = useState(() => store.get("canvas.tgt") ?? "uz");
  const [speaking, setSpeaking] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const cancelRef = useRef(false);

  const chatModel = kind === "chat";
  const langs = kind === "translategemma" ? LANGS.filter((l) => TG_LANGS.includes(l.code)) : LANGS;
  const hasSel = sel[1] > sel[0];
  const disabled = !ready || !!busy;

  useEffect(() => store.set("canvas.doc", draft), [draft]);
  useEffect(() => store.set("canvas.name", docName ?? ""), [docName]);
  useEffect(() => store.set("canvas.src", src), [src]);
  useEffect(() => store.set("canvas.tgt", tgt), [tgt]);
  useEffect(() => () => stopSpeaking(), []);

  useEffect(() => {
    if (kind !== "translategemma") return;
    if (!TG_LANGS.includes(src) || !TG_LANGS.includes(tgt) || src === tgt) {
      setSrc("en");
      setTgt("uz");
    }
  }, [kind, src, tgt]);

  useEffect(() => {
    if (incoming) replaceDoc(incoming.text, incoming.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming?.nonce]);

  /** Saves `text` as the newest version (drops any "redo" versions after the current one). */
  function commit(text: string) {
    setHist((h) => {
      const kept = h.list.slice(0, h.at + 1);
      if (kept[kept.length - 1] === text) return { list: kept, at: kept.length - 1 };
      const list = [...kept, text].slice(-MAX_VERSIONS);
      return { list, at: list.length - 1 };
    });
  }

  function replaceDoc(text: string, name: string | null) {
    commit(draft);
    commit(text);
    setDraft(text);
    setDocName(name);
    setSel([0, 0]);
  }

  function goTo(i: number) {
    if (i < 0 || i >= versions.length || busy) return;
    setHist((h) => ({ ...h, at: i }));
    setDraft(versions[i]);
    setSel([0, 0]);
  }

  function undo() {
    if (busy) return;
    // Unsaved manual edits become a version first, so "redo" can bring them back.
    if (draft !== versions[at]) {
      commit(draft);
      setHist((h) => ({ ...h, at: h.at - 1 }));
      setDraft(versions[at]);
      setSel([0, 0]);
      return;
    }
    goTo(at - 1);
  }

  function trackSelection() {
    const el = area.current;
    if (el) setSel([el.selectionStart, el.selectionEnd]);
  }

  /** Target range: the selection, or the whole document when nothing is selected. */
  function target(): [number, number] {
    return hasSel ? sel : [0, draft.length];
  }

  async function run(label: string, produce: (text: string, onText: (s: string) => void) => Promise<string>) {
    const [a, b] = target();
    const original = draft.slice(a, b);
    if (!original.trim()) return;
    const before = draft.slice(0, a);
    const after = draft.slice(b);
    commit(draft);
    setBusy(label);
    setError("");
    setNotice("");
    cancelRef.current = false;
    try {
      const result = await produce(original, (s) => setDraft(before + s + after));
      const final = before + result + after;
      setDraft(final);
      commit(final);
      setSel([a, a + result.length]);
      requestAnimationFrame(() => area.current?.setSelectionRange(a, a + result.length));
    } catch (e) {
      setError(String(e));
      setDraft(before + original + after);
    } finally {
      setBusy(null);
    }
  }

  function rewrite(action: Action) {
    run(action.label, (text, onText) => ask(rewritePrompt(action.instruction, text), { temperature: Math.max(temperature, 0.3), onText }));
  }

  function runCustom() {
    const instruction = custom.trim();
    if (!instruction) return;
    run("Ko'rsatma", (text, onText) =>
      ask(rewritePrompt(`Follow this instruction for the text below: ${instruction}`, text), {
        temperature: Math.max(temperature, 0.3),
        onText,
      }),
    );
  }

  function translate() {
    if (src === tgt) return;
    run("Tarjima", async (text, onText) => {
      const pieces = splitText(text, chatModel ? MAX_CHUNK_CHAT : MAX_CHUNK, isSubtitleFile(docName) ? isSubtitleMeta : undefined);
      const out: string[] = [];
      for (let i = 0; i < pieces.length; i++) {
        if (cancelRef.current) break;
        if (!pieces[i].translate) continue;
        out[i] = await invoke<string>("translate", { text: pieces[i].text, src, tgt, temperature });
        onText(joinPieces(pieces, out));
      }
      return joinPieces(pieces, out);
    });
  }

  function stop() {
    cancelRef.current = true;
    stopAsk();
  }

  async function openFile(file: File) {
    setError("");
    try {
      const doc = await readDocument(file);
      replaceDoc(doc.text, doc.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function saveDoc() {
    try {
      if (await saveTextAs(draft, docName ?? "hujjat.txt")) setNotice("Hujjat saqlandi ✓");
    } catch (e) {
      setError(String(e));
    }
  }

  function toggleSpeak() {
    if (speaking) {
      stopSpeaking();
      setSpeaking(false);
      return;
    }
    const [a, b] = target();
    const text = draft.slice(a, b);
    if (speak(text, guessLang(text), () => setSpeaking(false))) setSpeaking(true);
  }

  const needChat = chatModel ? undefined : "Bu amal uchun umumiy chat model kerak (TranslateGemma faqat tarjima qiladi).";

  return (
    <>
      {error && <pre className="error">{error}</pre>}
      {notice && <div className="notice">{notice}</div>}

      <div className="canvas-bar">
        <button className="ghost" onClick={() => fileInput.current?.click()} disabled={!!busy}>
          Fayl ochish
        </button>
        <input ref={fileInput} type="file" hidden accept={DOC_ACCEPT} onChange={(e) => { const f = e.target.files?.[0]; if (f) openFile(f); e.target.value = ""; }} />
        <button className="ghost" onClick={saveDoc} disabled={!draft || !!busy}>
          Saqlash
        </button>
        <span className="sep" />
        <button className="ghost" onClick={undo} disabled={!!busy || (at === 0 && draft === versions[0])} title="Oldingi versiya (avvalgi holat)">
          ↶ Orqaga
        </button>
        <button className="ghost" onClick={() => goTo(at + 1)} disabled={!!busy || at >= versions.length - 1 || draft !== versions[at]} title="Keyingi versiya">
          Oldinga ↷
        </button>
        <span className="muted">
          Versiya {at + 1} / {versions.length}
        </span>
        {ttsAvailable && (
          <button className="ghost" onClick={toggleSpeak} disabled={!draft.trim()}>
            {speaking ? "To'xtatish" : "Tinglash"}
          </button>
        )}
        <span className="muted canvas-name">{docName}</span>
      </div>

      <div className="canvas">
        <section className="pane canvas-doc">
          <textarea
            ref={area}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onSelect={trackSelection}
            onBlur={() => draft !== versions[at] && commit(draft)}
            readOnly={!!busy}
            placeholder="Matnni shu yerga yozing yoki fayl oching. Keyin matnning bir qismini belgilang va o'ngdagi amallardan birini tanlang — faqat o'sha qism o'zgaradi."
            spellCheck={false}
          />
          <div className="pane-foot">
            <span className="muted">{draft.length} belgi</span>
            <span className="muted">{busy ? `${busy}…` : hasSel ? `Belgilangan: ${sel[1] - sel[0]} belgi` : "Belgilanmagan — amal butun hujjatga qo'llanadi"}</span>
          </div>
        </section>

        <aside className="tools">
          <div className="tool-group">
            <div className="tool-title">Tarjima</div>
            <div className="tool-row">
              <select className="lang" value={src} onChange={(e) => setSrc(e.target.value)} disabled={disabled} aria-label="Asl til">
                {langs.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </select>
              →
              <select className="lang" value={tgt} onChange={(e) => setTgt(e.target.value)} disabled={disabled} aria-label="Tarjima tili">
                {langs.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </select>
            </div>
            <button className="primary small" onClick={translate} disabled={disabled || !draft.trim() || src === tgt}>
              Tarjima qilish
            </button>
          </div>

          <div className="tool-group">
            <div className="tool-title">Tahrirlash</div>
            {ACTIONS.map((a) => (
              <button key={a.id} className="ghost" onClick={() => rewrite(a)} disabled={disabled || !chatModel || !draft.trim()} title={needChat}>
                {a.label}
              </button>
            ))}
          </div>

          <div className="tool-group">
            <div className="tool-title">O'z ko'rsatmangiz</div>
            <textarea
              className="system"
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              rows={3}
              placeholder="Masalan: rasmiy xat ko'rinishiga keltir"
              disabled={!chatModel}
              title={needChat}
            />
            <button className="ghost" onClick={runCustom} disabled={disabled || !chatModel || !custom.trim() || !draft.trim()} title={needChat}>
              Bajarish
            </button>
          </div>

          {busy && (
            <button className="primary small" onClick={stop}>
              To'xtatish
            </button>
          )}
        </aside>
      </div>
    </>
  );
}
