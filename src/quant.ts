// Picking a GGUF variant that fits the computer, like LM Studio's recommendation.

export type RepoFile = { path: string; parts: string[]; size: number; mmproj: boolean };
export type Fit = "good" | "tight" | "big";

const GB = 1024 ** 3;

export function formatSize(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** "gemma-3-4b-it-Q4_K_M.gguf" → "Q4_K_M". */
export function quantOf(name: string): string | null {
  const m = name.match(/(?:^|[-_.])((?:I?Q\d(?:_[KSML01]+)*(?:_[SML])?)|BF16|F16|F32|MXFP4)(?=[-_.])/i);
  return m ? m[1].toUpperCase() : null;
}

/**
 * Whether a model of `size` bytes fits in RAM, leaving room for the context and the OS.
 * (With a GPU, VRAM matters too, but RAM is what every computer reports reliably.)
 */
export function fitOf(size: number, totalRam: number, extra = 0): Fit {
  if (!totalRam) return "tight";
  const s = size + extra;
  if (s * 1.2 + 1.5 * GB <= totalRam * 0.7) return "good";
  if (s * 1.1 + 0.5 * GB <= totalRam * 0.9) return "tight";
  return "big";
}

/** Plenty of room: near-lossless Q8_0 is worth it. */
function roomy(size: number, totalRam: number, extra: number) {
  return (size + extra) * 1.2 + 1.5 * GB <= totalRam * 0.35;
}

export const FIT_LABEL: Record<Fit, string> = {
  good: "Mos keladi",
  tight: "Sig'ishi qiyin",
  big: "Juda katta",
};

/** Best quality first, among the ones that are good value. */
const PREFERRED = ["Q6_K", "Q5_K_M", "Q4_K_M", "Q5_K_S", "Q4_K_S", "IQ4_XS", "Q4_0", "Q8_0", "Q3_K_M", "Q3_K_L", "IQ3_M", "Q3_K_S", "Q2_K"];

/**
 * The variant to suggest: Q8_0 when there is plenty of room, else the best preferred quant
 * that fits comfortably, else the smallest that may fit. `extra` = projector size, if it is
 * downloaded too.
 */
export function recommend(files: RepoFile[], totalRam: number, extra = 0): RepoFile | null {
  const models = files.filter((f) => !f.mmproj);
  if (models.length === 0) return null;
  const q8 = models.find((m) => quantOf(m.path) === "Q8_0");
  if (q8 && totalRam && roomy(q8.size, totalRam, extra)) return q8;
  for (const q of PREFERRED) {
    const f = models.find((m) => quantOf(m.path) === q);
    if (f && fitOf(f.size, totalRam, extra) === "good") return f;
  }
  const good = models.filter((m) => fitOf(m.size, totalRam, extra) === "good").sort((a, b) => b.size - a.size);
  if (good.length) return good[0];
  const tight = models.filter((m) => fitOf(m.size, totalRam, extra) === "tight").sort((a, b) => a.size - b.size);
  return tight[0] ?? null;
}

/** Smallest projector: quality differences between f16 / q8 projectors are minor. */
export function pickMmproj(files: RepoFile[]): RepoFile | null {
  const p = files.filter((f) => f.mmproj).sort((a, b) => a.size - b.size);
  return p[0] ?? null;
}
