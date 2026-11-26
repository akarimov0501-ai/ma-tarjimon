import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import Canvas from "./Canvas";
import Chat from "./Chat";
import Models from "./Models";
import Translator from "./Translator";
import { store, type ModelKind } from "./store";

type Status = "none" | "loading" | "ready" | "error";
/** Model kind the user asked for in settings. */
type KindSetting = "auto" | ModelKind;
type View = "translate" | "chat" | "canvas" | "models";
/** "auto" = look for *mmproj*.gguf next to the model, "none" = text only, otherwise a path. */
type Projector = string;

type EngineInfo = { mode: ModelKind; ctx_size: number; vision: boolean; audio: boolean; mmproj: string | null };

const CTX_OPTIONS = [2048, 4096, 8192, 16384, 32768];

function fileName(path: string) {
  return path.split(/[\\/]/).pop() ?? path;
}

export default function App() {
  const [view, setView] = useState<View>(() => {
    const v = store.get("view");
    return v === "chat" || v === "canvas" || v === "models" ? v : "translate";
  });
  const [modelPath, setModelPath] = useState<string | null>(() => store.get("modelPath"));
  const [useGpu, setUseGpu] = useState(() => store.get("useGpu") !== "0");
  const [status, setStatus] = useState<Status>("none");
  const [loadError, setLoadError] = useState("");
  const [kind, setKind] = useState<ModelKind | null>(null);
  const [engine, setEngine] = useState<EngineInfo | null>(null);
  const [projector, setProjector] = useState<Projector>(() => store.get("mmproj") || "auto");
  const [canvasIn, setCanvasIn] = useState<{ text: string; name: string | null; nonce: number } | null>(null);

  const [kindSetting, setKindSetting] = useState<KindSetting>(
    () => (store.get("promptMode") as KindSetting | null) ?? "auto",
  );
  const [ctxSize, setCtxSize] = useState(() => store.number("ctxSize", 4096));
  const [temperature, setTemperature] = useState(() => store.number("temperature", 0));
  const [showSettings, setShowSettings] = useState(false);

  useEffect(() => store.set("view", view), [view]);

  const loadModel = useCallback(async (path: string, gpu: boolean, ks: KindSetting, ctx: number, proj?: Projector) => {
    setStatus("loading");
    setLoadError("");
    setKind(null);
    setEngine(null);
    try {
      const info = await invoke<EngineInfo>("start_engine", {
        modelPath: path,
        useGpu: gpu,
        ctxSize: ctx,
        promptMode: ks,
        mmproj: proj ?? (store.get("mmproj") || "auto"),
      });
      setKind(info.mode);
      setEngine(info);
      setStatus("ready");
    } catch (e) {
      setStatus("error");
      setLoadError(String(e));
    }
  }, []);

  // Load the last used model on start.
  useEffect(() => {
    if (modelPath) loadModel(modelPath, useGpu, kindSetting, ctxSize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function pickModel() {
    const picked = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "GGUF model", extensions: ["gguf"] }],
    });
    if (typeof picked !== "string") return;
    useModel(picked);
  }

  function useModel(path: string) {
    setModelPath(path);
    store.set("modelPath", path);
    loadModel(path, useGpu, kindSetting, ctxSize);
  }

  function toggleGpu() {
    const next = !useGpu;
    setUseGpu(next);
    store.set("useGpu", next ? "1" : "0");
    if (modelPath) loadModel(modelPath, next, kindSetting, ctxSize);
  }

  function changeKind(ks: KindSetting) {
    setKindSetting(ks);
    store.set("promptMode", ks);
    if (modelPath) loadModel(modelPath, useGpu, ks, ctxSize);
  }

  function changeCtx(ctx: number) {
    setCtxSize(ctx);
    store.set("ctxSize", String(ctx));
    if (modelPath) loadModel(modelPath, useGpu, kindSetting, ctx);
  }

  function changeProjector(p: Projector) {
    setProjector(p);
    store.set("mmproj", p);
    if (modelPath) loadModel(modelPath, useGpu, kindSetting, ctxSize, p);
  }

  async function pickProjector() {
    const picked = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "mmproj (GGUF)", extensions: ["gguf"] }],
    });
    if (typeof picked === "string") changeProjector(picked);
  }

  function openInCanvas(text: string, name: string | null) {
    setCanvasIn({ text, name, nonce: Date.now() });
    setView("canvas");
  }

  function changeTemperature(t: number) {
    setTemperature(t);
    store.set("temperature", String(t));
  }

  const loading = status === "loading";
  const ready = status === "ready";

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <span className="logo">MA</span>
          <span className="title">Tarjimon</span>
          <nav className="tabs" role="tablist" aria-label="Rejim">
            <button role="tab" aria-selected={view === "translate"} onClick={() => setView("translate")}>
              Tarjimon
            </button>
            <button role="tab" aria-selected={view === "chat"} onClick={() => setView("chat")}>
              Chat
            </button>
            <button role="tab" aria-selected={view === "canvas"} onClick={() => setView("canvas")}>
              Canvas
            </button>
            <button role="tab" aria-selected={view === "models"} onClick={() => setView("models")}>
              Modellar
            </button>
          </nav>
        </div>
        <div className="model">
          <span className={`dot ${status}`} />
          <span className="model-text">
            {status === "none" && "Model tanlanmagan"}
            {status === "loading" && `Yuklanmoqda… ${modelPath ? fileName(modelPath) : ""}`}
            {ready && modelPath && fileName(modelPath)}
            {status === "error" && "Model yuklanmadi"}
          </span>
          {ready && kind && (
            <span
              className="badge"
              title={
                kind === "translategemma"
                  ? "MA'ning maxsus tarjima modeli: faqat English ⇄ O'zbek tarjima"
                  : "Umumiy model: tarjima ham, chat ham ishlaydi"
              }
            >
              {kind === "translategemma" ? "TranslateGemma" : "Umumiy model"}
            </span>
          )}
          {ready && engine?.vision && (
            <span className="badge" title="Model rasmni tushunadi">
              Rasm
            </span>
          )}
          {ready && engine?.audio && (
            <span className="badge" title="Model ovozni tushunadi">
              Ovoz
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
            <span>Model turi</span>
            <select value={kindSetting} onChange={(e) => changeKind(e.target.value as KindSetting)} disabled={loading}>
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
            <span>Rasm / ovoz (mmproj)</span>
            <span className="row">
              <select
                value={projector === "auto" || projector === "none" ? projector : "file"}
                onChange={(e) => (e.target.value === "file" ? pickProjector() : changeProjector(e.target.value))}
                disabled={loading}
              >
                <option value="auto">Avto (model papkasidan)</option>
                <option value="none">O'chirilgan (faqat matn)</option>
                <option value="file">{projector !== "auto" && projector !== "none" ? fileName(projector) : "Faylni tanlash…"}</option>
              </select>
            </span>
          </label>
          <label>
            <span>Tarjima temperature: {temperature.toFixed(1)}</span>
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
            Model turi, kontekst yoki mmproj o'zgarsa, model qayta yuklanadi. Kattaroq kontekst ko'proq xotira oladi va
            uzun suhbatlar, rasm va audio uchun kerak. Rasm va ovozni tushunadigan modellar (Gemma 3, Qwen2.5-VL,
            Qwen2.5-Omni, Gemma 3n…) yonida <code>mmproj-….gguf</code> fayli bo'ladi: uni model bilan bir papkaga qo'ysangiz,
            avtomatik topiladi.
            {ready && engine && (
              <>
                {" "}
                Hozir: {engine.mmproj ? `mmproj — ${fileName(engine.mmproj)}` : "mmproj yuklanmagan"}.
              </>
            )}
          </p>
        </section>
      )}

      {status === "none" && view !== "models" && (
        <div className="notice">
          Boshlash uchun{" "}
          <button className="link inline" onClick={() => setView("models")}>
            Modellar
          </button>{" "}
          bo'limidan modelni yuklab oling yoki <b>Model tanlash</b> tugmasi bilan kompyuteringizdagi <code>.gguf</code>{" "}
          faylni tanlang. <b>Tarjimon</b> rejimi MA'ning TranslateGemma modeli bilan ham, umumiy modellar bilan ham ishlaydi;{" "}
          <b>Chat</b> va <b>Canvas</b> tahriri uchun umumiy model (Qwen, Llama, Gemma, Mistral…) kerak. Rasm va ovoz
          uchun ularni tushunadigan model va uning <code>mmproj</code> fayli kerak. Hammasi kompyuteringizda bajariladi,
          internet kerak emas.
        </div>
      )}
      {loadError && <pre className="error">{loadError}</pre>}

      {/* Both views stay mounted so switching tabs keeps text, progress and a running chat. */}
      <div className="view" hidden={view !== "translate"}>
        <Translator
          ready={ready}
          kind={kind}
          vision={!!engine?.vision}
          temperature={temperature}
          onOpenCanvas={openInCanvas}
        />
      </div>
      <div className="view" hidden={view !== "chat"}>
        <Chat ready={ready} kind={kind} vision={!!engine?.vision} audio={!!engine?.audio} />
      </div>
      <div className="view" hidden={view !== "canvas"}>
        <Canvas ready={ready} kind={kind} temperature={temperature} incoming={canvasIn} />
      </div>
      <div className="view" hidden={view !== "models"}>
        <Models onLoad={useModel} currentModel={ready ? modelPath : null} loading={loading} />
      </div>
    </div>
  );
}
