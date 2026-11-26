/// <reference types="vite/client" />
// Reading attachments (documents, images, audio) and saving results. Everything runs locally
// in the app: no converters or other programs need to be installed.

import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";

export const DOC_ACCEPT = ".txt,.md,.srt,.vtt,.csv,.json,.html,.htm,.xml,.log,.docx,.pdf";
export const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/bmp";
export const AUDIO_ACCEPT = "audio/*,.wav,.mp3,.m4a,.ogg,.webm,.flac";

export type Doc = { name: string; text: string };
export type AudioClip = { data: string; format: "wav" | "mp3" };

function ext(name: string) {
  return name.toLowerCase().split(".").pop() ?? "";
}

// ---------------------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------------------

export async function readDocument(file: File): Promise<Doc> {
  const e = ext(file.name);
  let text: string;
  if (e === "docx") text = await readDocx(file);
  else if (e === "pdf") text = await readPdf(file);
  else if (e === "doc") throw new Error("Eski .doc format qo'llanmaydi — faylni .docx qilib saqlang.");
  else text = await file.text();
  text = text.replace(/\r\n/g, "\n");
  if (!text.trim()) throw new Error(`${file.name}: matn topilmadi (skaner qilingan PDF bo'lishi mumkin).`);
  return { name: file.name, text };
}

async function readDocx(file: File): Promise<string> {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const xml = await zip.file("word/document.xml")?.async("string");
  if (!xml) throw new Error(`${file.name}: Word hujjati ichida matn topilmadi.`);
  return docxXmlToText(xml);
}

/** Paragraphs become lines; tabs and manual line breaks are kept. */
export function docxXmlToText(xml: string): string {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const lines: string[] = [];
  for (const p of Array.from(doc.getElementsByTagNameNS(W, "p"))) {
    let line = "";
    const walk = (node: Element) => {
      for (const child of Array.from(node.children)) {
        if (child.namespaceURI !== W) continue;
        if (child.localName === "t") line += child.textContent ?? "";
        else if (child.localName === "tab") line += "\t";
        else if (child.localName === "br" || child.localName === "cr") line += "\n";
        else if (child.localName !== "p") walk(child);
      }
    };
    walk(p);
    lines.push(line);
  }
  return lines.join("\n");
}

async function readPdf(file: File): Promise<string> {
  // pdf.js 4 needs Promise.withResolvers, missing in older macOS WebKit.
  const P = Promise as unknown as { withResolvers?: unknown };
  if (!P.withResolvers) {
    P.withResolvers = function <T>() {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
  }
  const pdfjs = await import("pdfjs-dist");
  const { default: workerUrl } = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const pages: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const content = await (await pdf.getPage(i)).getTextContent();
    let page = "";
    for (const item of content.items) {
      if (!("str" in item)) continue;
      page += item.str + (item.hasEOL ? "\n" : "");
    }
    pages.push(page.trim());
  }
  return pages.join("\n\n");
}

/** Subtitle numbering, timing and header lines: kept as they are, never translated. */
export function isSubtitleMeta(line: string): boolean {
  const t = line.trim();
  return /^\d+$/.test(t) || t.includes("-->") || t === "WEBVTT";
}

export function isSubtitleFile(name: string | null | undefined) {
  return !!name && ["srt", "vtt"].includes(ext(name));
}

// ---------------------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------------------

const MAX_IMAGE_SIDE = 1536;

/** Returns a data URL. Large photos are scaled down so requests stay small and fast. */
export async function readImage(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error(`${file.name}: rasm o'qilmadi.`));
      i.src = url;
    });
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL(file.type === "image/png" ? "image/png" : "image/jpeg", 0.9);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------------------

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** wav and mp3 go as they are; anything else (m4a, ogg, webm, a recording) becomes 16 kHz WAV. */
export async function readAudio(blob: Blob, name = ""): Promise<AudioClip> {
  const e = ext(name);
  if (e === "mp3" || blob.type === "audio/mpeg") return { data: toBase64(new Uint8Array(await blob.arrayBuffer())), format: "mp3" };
  if (e === "wav" || blob.type === "audio/wav") return { data: toBase64(new Uint8Array(await blob.arrayBuffer())), format: "wav" };
  return { data: toBase64(await toWav16k(blob)), format: "wav" };
}

const SAMPLE_RATE = 16000;

async function toWav16k(blob: Blob): Promise<Uint8Array> {
  const ctx = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  } catch {
    throw new Error("Audio fayl o'qilmadi. WAV yoki MP3 formatini sinab ko'ring.");
  } finally {
    ctx.close();
  }
  const length = Math.max(1, Math.ceil(decoded.duration * SAMPLE_RATE));
  const offline = new OfflineAudioContext(1, length, SAMPLE_RATE);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start();
  return encodeWav((await offline.startRendering()).getChannelData(0), SAMPLE_RATE);
}

/** 16-bit PCM mono WAV. */
export function encodeWav(samples: Float32Array, rate: number): Uint8Array {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true));
  return new Uint8Array(buf);
}

/** Microphone recording. `stop()` resolves with a WAV clip. */
export async function startRecording(): Promise<{ stop: () => Promise<AudioClip>; cancel: () => void }> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("Mikrofon bu qurilmada mavjud emas.");
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    throw new Error("Mikrofonga ruxsat berilmadi. Tizim sozlamalarida MA Tarjimon uchun mikrofonni yoqing.");
  }
  const rec = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.start();
  const end = () => stream.getTracks().forEach((t) => t.stop());
  return {
    stop: () =>
      new Promise((resolve, reject) => {
        rec.onstop = async () => {
          end();
          try {
            resolve(await readAudio(new Blob(chunks, { type: rec.mimeType })));
          } catch (e) {
            reject(e);
          }
        };
        rec.stop();
      }),
    cancel: () => {
      rec.onstop = null;
      if (rec.state !== "inactive") rec.stop();
      end();
    },
  };
}

// ---------------------------------------------------------------------------------------
// Text to speech (voices installed in the operating system)
// ---------------------------------------------------------------------------------------

export const ttsAvailable = typeof window !== "undefined" && "speechSynthesis" in window;

/** Best OS voice for a language code, if any. */
function voiceFor(lang: string): SpeechSynthesisVoice | undefined {
  const voices = speechSynthesis.getVoices();
  return voices.find((v) => v.lang.toLowerCase().startsWith(lang.toLowerCase()));
}

/** Detects the dominant script to choose a voice when the language is not known. */
export function guessLang(text: string): string {
  if (/[Ѐ-ӿ]/.test(text)) return "ru";
  if (/[؀-ۿ]/.test(text)) return "ar";
  if (/[一-鿿]/.test(text)) return "zh";
  if (/[og][‘ʻ'’]|\b(va|bu|uchun|bilan|emas|men|siz)\b/i.test(text)) return "uz";
  return "en";
}

export function speak(text: string, lang: string, onEnd?: () => void): boolean {
  if (!ttsAvailable || !text.trim()) return false;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const voice = voiceFor(lang) ?? (lang === "uz" ? voiceFor("tr") : undefined);
  if (voice) {
    u.voice = voice;
    u.lang = voice.lang;
  } else u.lang = lang;
  u.onend = () => onEnd?.();
  u.onerror = () => onEnd?.();
  speechSynthesis.speak(u);
  return true;
}

export function stopSpeaking() {
  if (ttsAvailable) speechSynthesis.cancel();
}

// ---------------------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------------------

function escapeXml(s: string) {
  return s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);
}

/** Minimal valid .docx: one paragraph per line. */
export async function buildDocx(text: string): Promise<Uint8Array> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  const paras = text
    .split("\n")
    .map((l) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(l)}</w:t></w:r></w:p>`)
    .join("");
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras}</w:body></w:document>`,
  );
  return zip.generateAsync({ type: "uint8array" });
}

/** Asks where to save, then writes `.txt` / `.srt` / `.md` as UTF-8 or `.docx` as Word. Returns false if cancelled. */
export async function saveTextAs(text: string, defaultName: string): Promise<boolean> {
  const path = await save({
    defaultPath: defaultName,
    filters: [
      { name: "Matn", extensions: ["txt", "md", "srt", "vtt"] },
      { name: "Word", extensions: ["docx"] },
    ],
  });
  if (!path) return false;
  const bytes = ext(path) === "docx" ? await buildDocx(text) : new TextEncoder().encode(text);
  await invoke("save_file", { path, data: Array.from(bytes) });
  return true;
}

/** "report.docx" + "uz" → "report.uz.docx"; subtitles keep their extension. */
export function translatedName(name: string | null, lang: string): string {
  if (!name) return `tarjima.${lang}.txt`;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const e = dot > 0 ? name.slice(dot + 1).toLowerCase() : "txt";
  const keep = ["srt", "vtt", "md", "docx"].includes(e) ? e : e === "pdf" ? "docx" : "txt";
  return `${base}.${lang}.${keep}`;
}
