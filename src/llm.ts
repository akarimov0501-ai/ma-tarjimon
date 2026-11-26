// One-shot requests to the loaded model through the streaming `chat` command.

import { Channel, invoke } from "@tauri-apps/api/core";

type ChatEvent = { type: "delta"; text: string } | { type: "reasoning"; text: string } | { type: "done"; stopped: boolean };

/**
 * Sends one user message (optionally with images) and returns the full answer.
 * `onText` gets the answer as it grows, for live display.
 */
export async function ask(
  prompt: string,
  opts: { images?: string[]; temperature?: number; system?: string; onText?: (soFar: string) => void } = {},
): Promise<string> {
  let text = "";
  const channel = new Channel<ChatEvent>();
  channel.onmessage = (ev) => {
    if (ev.type === "delta") {
      text += ev.text;
      opts.onText?.(text);
    }
  };
  await invoke("chat", {
    messages: [{ role: "user", content: prompt, images: opts.images ?? [], audio: [] }],
    system: opts.system ?? null,
    temperature: opts.temperature ?? 0.3,
    thinking: false,
    onEvent: channel,
  });
  return text.trim();
}

export function stopAsk() {
  return invoke("stop_chat").catch(() => {});
}
