import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { FIT_LABEL, fitOf, formatSize, pickMmproj, quantOf, recommend, type RepoFile } from "./quant";

type RepoHit = { id: string; downloads: number; likes: number; gated: boolean; updated: string | null };
type LocalModel = { path: string; name: string; repo: string | null; size: number; has_mmproj: boolean; partial: boolean };
type SystemInfo = { total_memory: number; available_memory: number; models_dir: string };
type DlEvent = { type: "progress"; file: string; done: number; total: number } | { type: "done"; path: string };

type Download = {
  repo: string;
  files: string[];
  sizes: number[];
  file: string;
  done: number;
  total: number;
  speed: number;
  error?: string;
  finished?: string;
};

const FEATURED: { id: string; note: string }[] = [
  { id: "Muhammadaziz3101/translategemma-4b-uzbek-gguf", note: "MA Tarjimon modeli — English ⇄ O'zbek tarjima uchun eng yaxshisi" },
  { id: "ggml-org/gemma-3-4b-it-GGUF", note: "Umumiy chat + rasmni tushunadi, ko'p tilli" },
  { id: "ggml-org/Qwen2.5-Omni-3B-GGUF", note: "Chat + rasm + ovoz (mikrofon bilan gaplashish)" },
  { id: "Qwen/Qwen3-4B-GGUF", note: "Tez umumiy chat model, \"o'ylash\" rejimi bilan" },
];

type Props = {
  /** Loads a model file into the engine. */
  onLoad: (path: string) => void;
  currentModel: string | null;
  loading: boolean;
};

function short(n: number) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

function eta(left: number, speed: number) {
  if (speed <= 0) return "";
  const s = Math.round(left / speed);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} daq`;
  return `${(s / 3600).toFixed(1)} soat`;
}

export default function Models({ onLoad, currentModel, loading }: Props) {
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [local, setLocal] = useState<LocalModel[]>([]);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<RepoHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [repo, setRepo] = useState<string | null>(null);
  const [files, setFiles] = useState<RepoFile[] | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [withMmproj, setWithMmproj] = useState(true);
  const [dl, setDl] = useState<Download | null>(null);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [hasToken, setHasToken] = useState(false);
  const [tokenEdit, setTokenEdit] = useState(false);
  const [tokenValue, setTokenValue] = useState("");

  const ram = sys?.total_memory ?? 0;
  const downloading = !!dl && !dl.error && !dl.finished;

  const refreshLocal = useCallback(() => {
    invoke<LocalModel[]>("list_local_models").then(setLocal).catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    invoke<SystemInfo>("system_info").then(setSys).catch(() => {});
    invoke<boolean>("hf_has_token").then(setHasToken).catch(() => {});
    refreshLocal();
  }, [refreshLocal]);

  async function search(e?: FormEvent) {
    e?.preventDefault();
    if (!query.trim()) {
      setHits(null);
      return;
    }
    setSearching(true);
    setError("");
    try {
      setHits(await invoke<RepoHit[]>("hf_search", { query }));
    } catch (err) {
      setError(String(err));
    } finally {
      setSearching(false);
    }
  }

  async function openRepo(id: string) {
    setRepo(id);
    setFiles(null);
    setChosen(null);
    setError("");
    try {
      const list = await invoke<RepoFile[]>("hf_files", { repo: id });
      setFiles(list);
      setChosen(recommend(list, ram, pickMmproj(list)?.size ?? 0)?.path ?? list.find((f) => !f.mmproj)?.path ?? null);
      setWithMmproj(true);
    } catch (err) {
      setError(String(err));
      setFiles([]);
    }
  }

  async function startDownload(repoId: string, entries: RepoFile[]) {
    const fileList = entries.flatMap((f) => f.parts);
    // The API gives one size per entry; split parts are counted as equal shares for the progress bar.
    const sizes = entries.flatMap((f) => f.parts.map(() => Math.round(f.size / f.parts.length)));
    const state: Download = { repo: repoId, files: fileList, sizes, file: "", done: 0, total: sizes.reduce((a, b) => a + b, 0), speed: 0 };
    setDl(state);
    setError("");
    let lastT = performance.now();
    let lastDone = 0;
    let speed = 0;
    const channel = new Channel<DlEvent>();
    channel.onmessage = (ev) => {
      if (ev.type !== "progress") return;
      const now = performance.now();
      if (now - lastT >= 1000) {
        const inst = ((ev.done - lastDone) * 1000) / (now - lastT);
        speed = speed ? speed * 0.7 + inst * 0.3 : inst;
        lastT = now;
        lastDone = ev.done;
      }
      setDl((d) => (d ? { ...d, file: ev.file, done: ev.done, total: ev.total, speed } : d));
    };
    try {
      const path = await invoke<string>("hf_download", { repo: repoId, files: fileList, sizes, onEvent: channel });
      setDl((d) => (d ? { ...d, finished: path, done: d.total } : d));
    } catch (err) {
      setDl((d) => (d ? { ...d, error: String(err) } : d));
    } finally {
      refreshLocal();
    }
  }

  function downloadChosen() {
    if (!repo || !files || !chosen) return;
    const main = files.find((f) => f.path === chosen);
    if (!main) return;
    const proj = withMmproj ? pickMmproj(files) : null;
    startDownload(repo, proj ? [main, proj] : [main]);
  }

  /** Continues an unfinished download from the library. */
  async function resume(m: LocalModel) {
    if (!m.repo) return;
    try {
      const list = await invoke<RepoFile[]>("hf_files", { repo: m.repo });
      const main = list.find((f) => f.path.split("/").pop() === m.name);
      if (!main) throw new Error(`${m.name} endi ${m.repo} ichida topilmadi.`);
      const proj = m.has_mmproj ? null : pickMmproj(list);
      startDownload(m.repo, proj ? [main, proj] : [main]);
    } catch (err) {
      setError(String(err));
    }
  }

  async function remove(path: string) {
    if (confirmDelete !== path) {
      setConfirmDelete(path);
      return;
    }
    setConfirmDelete(null);
    try {
      await invoke("delete_local_model", { path });
      refreshLocal();
    } catch (err) {
      setError(String(err));
    }
  }

  async function saveToken() {
    try {
      await invoke("hf_set_token", { value: tokenValue });
      setHasToken(!!tokenValue.trim());
      setTokenValue("");
      setTokenEdit(false);
    } catch (err) {
      setError(String(err));
    }
  }

  const list: { id: string; note?: string; hit?: RepoHit }[] = hits
    ? hits.map((h) => ({ id: h.id, hit: h }))
    : FEATURED.map((f) => ({ id: f.id, note: f.note }));
  const mm = files ? pickMmproj(files) : null;
  const extra = withMmproj && mm ? mm.size : 0;
  const rec = files ? recommend(files, ram, extra) : null;

  return (
    <>
      {error && <pre className="error">{error}</pre>}

      <div className="models-bar">
        <form className="search" onSubmit={search}>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Hugging Face'da GGUF model qidirish (masalan: gemma, qwen, llama, uzbek)…"
            aria-label="Model qidirish"
          />
          <button className="primary small" disabled={searching}>
            {searching ? "Qidirilmoqda…" : "Qidirish"}
          </button>
        </form>
        <span className="muted">{ram ? `Kompyuter: ${formatSize(ram)} RAM` : ""}</span>
        {tokenEdit ? (
          <span className="token">
            <input
              type="password"
              value={tokenValue}
              onChange={(e) => setTokenValue(e.target.value)}
              placeholder="hf_… (bo'sh qoldirsangiz o'chadi)"
              aria-label="Hugging Face token"
              autoComplete="off"
            />
            <button className="ghost" onClick={saveToken}>
              Saqlash
            </button>
            <button className="ghost" onClick={() => setTokenEdit(false)}>
              Bekor
            </button>
          </span>
        ) : (
          <button
            className="ghost"
            onClick={() => setTokenEdit(true)}
            title="Yopiq (gated) modellar uchun kerak. Token kompyuterning xavfsiz kalitlar omborida saqlanadi."
          >
            HF token: {hasToken ? "saqlangan ✓" : "yo'q"}
          </button>
        )}
      </div>

      {dl && (
        <section className={`download${dl.error ? " failed" : ""}`}>
          <div className="dl-head">
            <b>{dl.repo}</b>
            <span className="muted">{dl.file}</span>
          </div>
          <div className="bar">
            <div style={{ width: `${dl.total ? Math.min(100, (dl.done / dl.total) * 100) : 0}%` }} />
          </div>
          <div className="dl-foot">
            <span className="muted">
              {formatSize(dl.done)} / {formatSize(dl.total)}
              {downloading && dl.speed > 0 && ` · ${formatSize(dl.speed)}/s · ${eta(dl.total - dl.done, dl.speed)} qoldi`}
            </span>
            {downloading && (
              <button className="ghost" onClick={() => invoke("hf_cancel")}>
                To'xtatish
              </button>
            )}
            {dl.error && (
              <>
                <span className="dl-error">{dl.error}</span>
                <button className="ghost" onClick={() => startDownload(dl.repo, dl.files.map((p, i) => ({ path: p, parts: [p], size: dl.sizes[i], mmproj: false })))}>
                  Davom ettirish
                </button>
              </>
            )}
            {dl.finished && (
              <>
                <span>Yuklab olindi ✓</span>
                <button className="primary small" onClick={() => onLoad(dl.finished!)} disabled={loading}>
                  Modelni ishga tushirish
                </button>
              </>
            )}
            {!downloading && (
              <button className="link" onClick={() => setDl(null)}>
                Yopish
              </button>
            )}
          </div>
        </section>
      )}

      <div className="models">
        <section className="pane models-col">
          <div className="pane-head">
            <span>Kutubxona</span>
            <span className="muted">{local.length} ta</span>
          </div>
          <div className="list">
            {local.length === 0 && (
              <p className="muted pad">Hali model yuklab olinmagan. O'ng tomondan modelni tanlang va yuklab oling.</p>
            )}
            {local.map((m) => (
              <div key={m.path} className={`item${m.path === currentModel ? " active" : ""}`}>
                <div className="item-main">
                  <div className="item-title" title={m.path}>
                    {m.name}
                  </div>
                  <div className="muted item-sub">
                    {m.repo ?? ""} · {formatSize(m.size)}
                    {quantOf(m.name) && <span className="tag">{quantOf(m.name)}</span>}
                    {m.has_mmproj && <span className="tag">mmproj</span>}
                    {m.partial && <span className="tag warn">tugallanmagan</span>}
                  </div>
                </div>
                <div className="item-actions">
                  {m.partial ? (
                    <button className="ghost" onClick={() => resume(m)} disabled={downloading || !m.repo}>
                      Davom ettirish
                    </button>
                  ) : (
                    <button
                      className="ghost"
                      onClick={() => onLoad(m.path)}
                      disabled={loading || m.path === currentModel}
                    >
                      {m.path === currentModel ? "Ishlamoqda" : "Ishga tushirish"}
                    </button>
                  )}
                  <button className="ghost danger" onClick={() => remove(m.path)} onBlur={() => setConfirmDelete(null)} disabled={downloading}>
                    {confirmDelete === m.path ? "Rostdan o'chirilsinmi?" : "O'chirish"}
                  </button>
                </div>
              </div>
            ))}
          </div>
          {sys && <div className="pane-foot muted models-path" title={sys.models_dir}>Papka: {sys.models_dir}</div>}
        </section>

        <section className="pane models-col">
          <div className="pane-head">
            <span>{hits ? `Qidiruv natijalari (${hits.length})` : "Tavsiya etilgan modellar"}</span>
            {hits && (
              <button className="link" onClick={() => { setHits(null); setQuery(""); }}>
                Tavsiyalarga qaytish
              </button>
            )}
          </div>
          <div className="list">
            {hits?.length === 0 && <p className="muted pad">Hech narsa topilmadi.</p>}
            {list.map((r) => (
              <div key={r.id} className={`repo${repo === r.id ? " open" : ""}`}>
                <button className="repo-head" onClick={() => (repo === r.id ? setRepo(null) : openRepo(r.id))} aria-expanded={repo === r.id}>
                  <span className="item-title">{r.id}</span>
                  <span className="muted item-sub">
                    {r.note}
                    {r.hit && (
                      <>
                        ⬇ {short(r.hit.downloads)} · ♥ {short(r.hit.likes)}
                        {r.hit.gated && <span className="tag warn">token kerak</span>}
                      </>
                    )}
                  </span>
                </button>

                {repo === r.id && (
                  <div className="variants">
                    {!files && <p className="muted">Fayllar yuklanmoqda…</p>}
                    {files && files.filter((f) => !f.mmproj).length === 0 && <p className="muted">Bu repo'da GGUF model fayli yo'q.</p>}
                    {files
                      ?.filter((f) => !f.mmproj)
                      .map((f) => {
                        const fit = fitOf(f.size, ram, extra);
                        return (
                          <label key={f.path} className={`variant${chosen === f.path ? " chosen" : ""}`}>
                            <input type="radio" name={`v-${r.id}`} checked={chosen === f.path} onChange={() => setChosen(f.path)} />
                            <span className="v-quant">{quantOf(f.path) ?? "—"}</span>
                            <span className="v-name" title={f.path}>
                              {f.path.split("/").pop()}
                              {f.parts.length > 1 && ` (${f.parts.length} qism)`}
                            </span>
                            <span className="v-size">{formatSize(f.size)}</span>
                            <span className={`tag fit-${fit}`}>{FIT_LABEL[fit]}</span>
                            {rec?.path === f.path && <span className="tag rec">★ Tavsiya</span>}
                          </label>
                        );
                      })}
                    {mm && (
                      <label className="check mm">
                        <input type="checkbox" checked={withMmproj} onChange={(e) => setWithMmproj(e.target.checked)} />
                        Rasm/ovoz uchun proyektor ham yuklansin ({mm.path.split("/").pop()}, {formatSize(mm.size)})
                      </label>
                    )}
                    {files && chosen && (
                      <button className="primary small" onClick={downloadChosen} disabled={downloading}>
                        Yuklab olish
                        {(() => {
                          const main = files.find((f) => f.path === chosen);
                          const total = (main?.size ?? 0) + (withMmproj && mm ? mm.size : 0);
                          return total ? ` (${formatSize(total)})` : "";
                        })()}
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
    </>
  );
}
