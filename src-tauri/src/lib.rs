//! MA Tarjimon backend.
//!
//! Runs a bundled llama.cpp `llama-server` (from `resources/llama/`) on a free local port
//! with the .gguf model the user picked. Two model kinds:
//! - **TranslateGemma**: the exact raw prompt format MA's model was trained on (`/completion`).
//!   Translator mode only.
//! - **Chat**: any other GGUF model. llama-server runs with `--jinja`, so the model's own
//!   embedded chat template is used (`/v1/chat/completions`). Works in both the translator
//!   and the chat mode of the app.

mod hf;

use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{ipc::Channel, AppHandle, Manager, RunEvent, State};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    /// MA's fine-tuned TranslateGemma model: raw prompt, en/uz only.
    TranslateGemma,
    /// Any general instruct model: chat template from the GGUF.
    Chat,
}

struct Engine {
    child: Child,
    port: u16,
    mode: Mode,
}

#[derive(Default)]
struct EngineState(Mutex<Option<Engine>>);

#[derive(Serialize)]
struct EngineInfo {
    mode: Mode,
    ctx_size: u32,
    /// The model accepts images (projector loaded).
    vision: bool,
    /// The model accepts audio (projector loaded).
    audio: bool,
    /// Projector file in use, if any.
    mmproj: Option<String>,
}

/// Languages offered in the UI. TranslateGemma mode only accepts `en` and `uz`.
const LANGS: &[(&str, &str)] = &[
    ("en", "English"),
    ("uz", "Uzbek"),
    ("ru", "Russian"),
    ("tr", "Turkish"),
    ("kk", "Kazakh"),
    ("ky", "Kyrgyz"),
    ("tg", "Tajik"),
    ("tk", "Turkmen"),
    ("az", "Azerbaijani"),
    ("de", "German"),
    ("fr", "French"),
    ("es", "Spanish"),
    ("it", "Italian"),
    ("pt", "Portuguese"),
    ("ar", "Arabic"),
    ("fa", "Persian"),
    ("hi", "Hindi"),
    ("zh", "Chinese"),
    ("ja", "Japanese"),
    ("ko", "Korean"),
];

const DEFAULT_CTX: u32 = 4096;

fn lang_name(code: &str) -> Result<&'static str, String> {
    LANGS
        .iter()
        .find(|(c, _)| *c == code)
        .map(|(_, n)| *n)
        .ok_or_else(|| format!("Noma'lum til kodi: {code}"))
}

/// Exactly the prompt format the adapter was trained on (TranslateGemma chat template).
fn build_prompt(src: &str, tgt: &str, text: &str) -> Result<String, String> {
    for code in [src, tgt] {
        if code != "en" && code != "uz" {
            return Err(format!(
                "TranslateGemma modeli faqat English ⇄ O'zbek tarjima qiladi (so'ralgan: {code})"
            ));
        }
    }
    let (sn, tn) = (lang_name(src)?, lang_name(tgt)?);
    Ok(format!(
        "<start_of_turn>user\n\
You are a professional {sn} ({src}) to {tn} ({tgt}) translator. Your goal is to accurately convey the meaning and nuances of the original {sn} text while adhering to {tn} grammar, vocabulary, and cultural sensitivities.\n\
Produce only the {tn} translation, without any additional explanations or commentary. Please translate the following {sn} text into {tn}:\n\n\n\
{text}<end_of_turn>\n<start_of_turn>model\n"
    ))
}

/// Instruction for general chat models. Sent as a single user message (no system role),
/// because some chat templates (e.g. Gemma 2) reject a system message.
fn build_chat_message(src: &str, tgt: &str, text: &str) -> Result<String, String> {
    let (sn, tn) = (lang_name(src)?, lang_name(tgt)?);
    Ok(format!(
        "You are a professional {sn} to {tn} translator. Translate the text below from {sn} into {tn}.\n\
Rules: output only the {tn} translation. Do not add explanations, notes, quotes or a preamble. \
Keep names, numbers and line breaks as in the original.\n\n\
Text:\n{text}"
    ))
}

/// Removes `<think>…</think>` blocks that reasoning models (Qwen3, DeepSeek-R1…) may emit.
fn strip_reasoning(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(start) = rest.find("<think>") {
        out.push_str(&rest[..start]);
        match rest[start..].find("</think>") {
            Some(end) => rest = &rest[start + end + "</think>".len()..],
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

fn is_translategemma_name(model_path: &str) -> bool {
    Path::new(model_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase().contains("translategemma"))
        .unwrap_or(false)
}

/// The TranslateGemma chat template carries its translator instruction.
fn is_translategemma_template(template: &str) -> bool {
    let t = template.to_lowercase();
    t.contains("start_of_turn") && t.contains("professional") && t.contains("translator")
}

fn free_port() -> Result<u16, String> {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .map_err(|e| e.to_string())
}

fn server_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("llama");
    let exe = dir.join(if cfg!(windows) { "llama-server.exe" } else { "llama-server" });
    if !exe.exists() {
        return Err(format!("llama-server topilmadi: {}", exe.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755));
    }
    Ok(exe)
}

fn log_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("engine.log"))
}

fn log_tail(path: &PathBuf) -> String {
    let Ok(mut f) = File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let _ = f.seek(SeekFrom::Start(len.saturating_sub(1500)));
    let mut s = String::new();
    let _ = f.read_to_string(&mut s);
    s
}

fn stop_inner(state: &EngineState) {
    if let Some(mut e) = state.0.lock().unwrap().take() {
        let _ = e.child.kill();
        let _ = e.child.wait();
    }
}

fn current(state: &EngineState) -> Result<(u16, Mode), String> {
    state
        .0
        .lock()
        .unwrap()
        .as_ref()
        .map(|e| (e.port, e.mode))
        .ok_or_else(|| "Model yuklanmagan".to_string())
}

/// Starts llama-server with the chosen model and waits until it reports healthy.
///
/// `prompt_mode`: "auto" (default), "translategemma" or "chat".
/// `mmproj`: "auto" (default, look next to the model), "none", or a path to the projector.
#[tauri::command]
async fn start_engine(
    app: AppHandle,
    state: State<'_, EngineState>,
    model_path: String,
    use_gpu: bool,
    ctx_size: Option<u32>,
    prompt_mode: Option<String>,
    mmproj: Option<String>,
) -> Result<EngineInfo, String> {
    stop_inner(&state);

    if !PathBuf::from(&model_path).is_file() {
        return Err(format!("Model fayli topilmadi: {model_path}"));
    }
    let ctx = ctx_size.unwrap_or(DEFAULT_CTX).clamp(512, 131_072);
    let requested = match prompt_mode.as_deref().unwrap_or("auto") {
        "auto" => None,
        "translategemma" => Some(Mode::TranslateGemma),
        "chat" => Some(Mode::Chat),
        other => return Err(format!("Noma'lum prompt rejimi: {other}")),
    };
    // Guess before launch so TranslateGemma never depends on --jinja parsing its template.
    let guess = requested.unwrap_or(if is_translategemma_name(&model_path) {
        Mode::TranslateGemma
    } else {
        Mode::Chat
    });

    let exe = server_path(&app)?;
    let port = free_port()?;
    let log = log_path(&app)?;
    let log_file = File::create(&log).map_err(|e| e.to_string())?;

    // Images / audio need the model's projector file. TranslateGemma is text-only here.
    let projector: Option<PathBuf> = if guess == Mode::TranslateGemma {
        None
    } else {
        match mmproj.as_deref().unwrap_or("auto") {
            "none" => None,
            "auto" => find_mmproj(Path::new(&model_path)),
            path => {
                let p = PathBuf::from(path);
                if !p.is_file() {
                    return Err(format!("mmproj fayli topilmadi: {path}"));
                }
                Some(p)
            }
        }
    };

    let port_s = port.to_string();
    let ctx_s = ctx.to_string();
    let mut cmd = Command::new(&exe);
    cmd.args([
        "-m", model_path.as_str(),
        "--host", "127.0.0.1",
        "--port", port_s.as_str(),
        "-c", ctx_s.as_str(),
        "-ngl", if use_gpu { "99" } else { "0" },
    ]);
    if guess == Mode::Chat {
        cmd.arg("--jinja");
    }
    if let Some(p) = &projector {
        cmd.arg("--mmproj").arg(p);
        if !use_gpu {
            cmd.arg("--no-mmproj-offload");
        }
    }
    cmd.current_dir(exe.parent().unwrap())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(log_file));

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn().map_err(|e| format!("llama-server ishga tushmadi: {e}"))?;
    *state.0.lock().unwrap() = Some(Engine { child, port, mode: guess });

    // Loading a large model can take a while on slow disks.
    let client = reqwest::Client::new();
    let base = format!("http://127.0.0.1:{port}");
    let mut healthy = false;
    for _ in 0..600 {
        {
            let mut guard = state.0.lock().unwrap();
            match guard.as_mut() {
                Some(e) => {
                    if let Ok(Some(status)) = e.child.try_wait() {
                        *guard = None;
                        return Err(format!(
                            "Model yuklanmadi (kod {status}).\n\n{}",
                            log_tail(&log)
                        ));
                    }
                }
                None => return Err("To'xtatildi".into()),
            }
        }
        if let Ok(r) = client
            .get(format!("{base}/health"))
            .timeout(Duration::from_secs(2))
            .send()
            .await
        {
            if r.status().is_success() {
                healthy = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    if !healthy {
        stop_inner(&state);
        return Err(format!("Model 5 daqiqada yuklanmadi.\n\n{}", log_tail(&log)));
    }

    let props: Value = match client
        .get(format!("{base}/props"))
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        Ok(r) => r.json().await.unwrap_or(Value::Null),
        Err(_) => Value::Null,
    };

    // Auto mode: a TranslateGemma model with a renamed file is recognised by its template.
    let mut mode = guess;
    if requested.is_none() && mode == Mode::Chat {
        let tpl = props.get("chat_template").and_then(Value::as_str).unwrap_or("");
        if is_translategemma_template(tpl) {
            mode = Mode::TranslateGemma;
        }
    }
    if let Some(e) = state.0.lock().unwrap().as_mut() {
        e.mode = mode;
    }
    let (vision, audio) = modalities(&props, projector.is_some());
    Ok(EngineInfo {
        mode,
        ctx_size: ctx,
        vision,
        audio,
        mmproj: projector.map(|p| p.to_string_lossy().into_owned()),
    })
}

/// Reads what the loaded model accepts besides text. Older llama-server builds have no
/// `modalities` field: then a loaded projector is assumed to mean images.
fn modalities(props: &Value, has_projector: bool) -> (bool, bool) {
    match props.get("modalities") {
        Some(m) => (
            m.get("vision").and_then(Value::as_bool).unwrap_or(false),
            m.get("audio").and_then(Value::as_bool).unwrap_or(false),
        ),
        None => (has_projector, false),
    }
}

/// Finds a multimodal projector (`*mmproj*.gguf`) next to the model. When there are several,
/// the one sharing the longest name prefix with the model wins.
fn find_mmproj(model_path: &Path) -> Option<PathBuf> {
    let dir = model_path.parent()?;
    let model_name = model_path.file_name()?.to_string_lossy().to_lowercase();
    let mut best: Option<(usize, PathBuf)> = None;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if !name.contains("mmproj") || !name.ends_with(".gguf") || path == model_path {
            continue;
        }
        let score = mmproj_score(&model_name, &name);
        if best.as_ref().map_or(true, |(s, _)| score > *s) {
            best = Some((score, path));
        }
    }
    best.map(|(_, p)| p)
}

/// Length of the common prefix of the model name and the projector name with "mmproj-" removed.
fn mmproj_score(model_name: &str, mmproj_name: &str) -> usize {
    let cleaned = mmproj_name.replacen("mmproj-", "", 1).replacen("-mmproj", "", 1);
    model_name
        .chars()
        .zip(cleaned.chars())
        .take_while(|(a, b)| a == b)
        .count()
}

/// Writes a file the user chose in a save dialog (translations, documents).
#[tauri::command]
fn save_file(path: String, data: Vec<u8>) -> Result<(), String> {
    std::fs::write(&path, data).map_err(|e| format!("Fayl saqlanmadi: {e}"))
}

#[tauri::command]
fn stop_engine(state: State<'_, EngineState>) {
    stop_inner(&state);
}

#[derive(Deserialize)]
struct CompletionResp {
    content: String,
}

#[derive(Deserialize)]
struct ChatMessage {
    content: Option<String>,
}

#[derive(Deserialize)]
struct ChatChoice {
    message: ChatMessage,
}

#[derive(Deserialize)]
struct ChatResp {
    choices: Vec<ChatChoice>,
}

async fn http_error(resp: reqwest::Response) -> String {
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    let body: String = body.chars().take(500).collect();
    format!("Tarjima xatosi: HTTP {status}\n{body}")
}

/// Translates one chunk of text (a sentence or a paragraph).
#[tauri::command]
async fn translate(
    state: State<'_, EngineState>,
    text: String,
    src: String,
    tgt: String,
    temperature: Option<f32>,
) -> Result<String, String> {
    let (port, mode) = current(&state)?;
    let text = text.trim();
    let temperature = temperature.unwrap_or(0.0).clamp(0.0, 2.0);
    let client = reqwest::Client::new();

    match mode {
        Mode::TranslateGemma => {
            let body = json!({
                "prompt": build_prompt(&src, &tgt, text)?,
                "n_predict": 512,
                "temperature": temperature,
                "repeat_penalty": 1.1,
                "stop": ["<end_of_turn>", "<start_of_turn>"],
                "cache_prompt": true
            });
            let resp = client
                .post(format!("http://127.0.0.1:{port}/completion"))
                .json(&body)
                .timeout(Duration::from_secs(300))
                .send()
                .await
                .map_err(|e| format!("Tarjima xatosi: {e}"))?;
            if !resp.status().is_success() {
                return Err(http_error(resp).await);
            }
            let out: CompletionResp = resp.json().await.map_err(|e| e.to_string())?;
            Ok(out.content.trim().to_string())
        }
        Mode::Chat => {
            // Room for the translation: roughly as many tokens as input characters, bounded.
            let max_tokens = (text.chars().count() as u32 * 2).clamp(256, 4096);
            let body = json!({
                "messages": [{ "role": "user", "content": build_chat_message(&src, &tgt, text)? }],
                "temperature": temperature,
                "max_tokens": max_tokens,
                "stream": false,
                "cache_prompt": true,
                // Reasoning models: skip the thinking phase, it only slows translation down.
                "chat_template_kwargs": { "enable_thinking": false }
            });
            let resp = client
                .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
                .json(&body)
                .timeout(Duration::from_secs(600))
                .send()
                .await
                .map_err(|e| format!("Tarjima xatosi: {e}"))?;
            if !resp.status().is_success() {
                return Err(http_error(resp).await);
            }
            let out: ChatResp = resp.json().await.map_err(|e| e.to_string())?;
            let content = out
                .choices
                .into_iter()
                .next()
                .and_then(|c| c.message.content)
                .unwrap_or_default();
            Ok(strip_reasoning(&content))
        }
    }
}

// ---------------------------------------------------------------------------------------
// Chat mode
// ---------------------------------------------------------------------------------------

/// Set by `stop_chat`; the running `chat` stream checks it between chunks.
#[derive(Default)]
struct ChatCancel(AtomicBool);

#[derive(Deserialize)]
struct ChatTurn {
    role: String,
    content: String,
    /// Images as data URLs (`data:image/png;base64,...`). User turns only.
    #[serde(default)]
    images: Vec<String>,
    /// Audio clips, base64 without a data-URL prefix. User turns only.
    #[serde(default)]
    audio: Vec<AudioClip>,
}

#[derive(Deserialize)]
struct AudioClip {
    data: String,
    /// "wav" or "mp3" (what llama-server accepts).
    format: String,
}

/// OpenAI-style content: a plain string, or parts when images / audio are attached.
fn turn_content(t: &ChatTurn) -> Result<Value, String> {
    if t.images.is_empty() && t.audio.is_empty() {
        return Ok(Value::String(t.content.clone()));
    }
    if t.role != "user" {
        return Err("Rasm va audio faqat foydalanuvchi xabarida bo'lishi mumkin".into());
    }
    let mut parts = Vec::new();
    if !t.content.trim().is_empty() {
        parts.push(json!({ "type": "text", "text": t.content }));
    }
    for url in &t.images {
        if !url.starts_with("data:image/") {
            return Err("Rasm data URL ko'rinishida bo'lishi kerak".into());
        }
        parts.push(json!({ "type": "image_url", "image_url": { "url": url } }));
    }
    for a in &t.audio {
        if a.format != "wav" && a.format != "mp3" {
            return Err(format!("Audio formati qo'llanmaydi: {} (faqat wav/mp3)", a.format));
        }
        parts.push(json!({ "type": "input_audio", "input_audio": { "data": a.data, "format": a.format } }));
    }
    Ok(Value::Array(parts))
}

/// Streamed to the UI through a Tauri channel.
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum ChatEvent {
    /// A piece of the answer.
    Delta { text: String },
    /// A piece of the model's reasoning (thinking models, when thinking is on).
    Reasoning { text: String },
    /// Generation finished. `stopped` = the user pressed stop.
    Done { stopped: bool },
}

#[derive(Debug, PartialEq)]
enum SseItem {
    Skip,
    Done,
    Data { content: String, reasoning: String },
    Error(String),
}

/// Parses one line of llama-server's OpenAI-style SSE stream.
fn parse_sse_line(line: &str) -> SseItem {
    let line = line.trim_end_matches('\r');
    let Some(payload) = line.strip_prefix("data:") else { return SseItem::Skip };
    let payload = payload.trim();
    if payload == "[DONE]" {
        return SseItem::Done;
    }
    let Ok(v) = serde_json::from_str::<Value>(payload) else { return SseItem::Skip };
    if let Some(err) = v.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| err.to_string());
        return SseItem::Error(msg);
    }
    let delta = &v["choices"][0]["delta"];
    let text = |key: &str| delta.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    let (content, reasoning) = (text("content"), text("reasoning_content"));
    if content.is_empty() && reasoning.is_empty() {
        SseItem::Skip
    } else {
        SseItem::Data { content, reasoning }
    }
}

/// Builds the `messages` array: optional system prompt + the conversation.
fn chat_messages(system: Option<&str>, turns: &[ChatTurn]) -> Result<Vec<Value>, String> {
    let mut out = Vec::with_capacity(turns.len() + 1);
    if let Some(s) = system.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(json!({ "role": "system", "content": s }));
    }
    for t in turns {
        if t.role != "user" && t.role != "assistant" {
            return Err(format!("Noma'lum xabar roli: {}", t.role));
        }
        out.push(json!({ "role": t.role, "content": turn_content(t)? }));
    }
    if out.last().and_then(|m| m["role"].as_str()) != Some("user") {
        return Err("Oxirgi xabar foydalanuvchidan bo'lishi kerak".into());
    }
    Ok(out)
}

/// Sends the conversation to the model and streams the answer back through `on_event`.
#[tauri::command]
async fn chat(
    state: State<'_, EngineState>,
    cancel: State<'_, ChatCancel>,
    messages: Vec<ChatTurn>,
    system: Option<String>,
    temperature: Option<f32>,
    thinking: Option<bool>,
    on_event: Channel<ChatEvent>,
) -> Result<(), String> {
    let (port, mode) = current(&state)?;
    if mode == Mode::TranslateGemma {
        return Err(
            "Chat rejimi uchun umumiy model kerak (Qwen, Llama, Gemma…). \
TranslateGemma faqat tarjima qiladi — u bilan Tarjimon rejimidan foydalaning."
                .into(),
        );
    }
    cancel.0.store(false, Ordering::SeqCst);

    let body = json!({
        "messages": chat_messages(system.as_deref(), &messages)?,
        "temperature": temperature.unwrap_or(0.7).clamp(0.0, 2.0),
        "stream": true,
        "cache_prompt": true,
        "chat_template_kwargs": { "enable_thinking": thinking.unwrap_or(false) }
    });
    let mut resp = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Chat xatosi: {e}"))?;
    if !resp.status().is_success() {
        return Err(http_error(resp).await);
    }

    // SSE lines can be split across chunks (and inside a UTF-8 character), so buffer bytes.
    let mut buf: Vec<u8> = Vec::new();
    loop {
        if cancel.0.load(Ordering::SeqCst) {
            // Dropping `resp` closes the connection; llama-server then stops generating.
            let _ = on_event.send(ChatEvent::Done { stopped: true });
            return Ok(());
        }
        let chunk = match resp.chunk().await {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(e) => return Err(format!("Chat xatosi: {e}")),
        };
        buf.extend_from_slice(&chunk);
        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=pos).collect();
            match parse_sse_line(&String::from_utf8_lossy(&line[..line.len() - 1])) {
                SseItem::Skip => {}
                SseItem::Done => {
                    let _ = on_event.send(ChatEvent::Done { stopped: false });
                    return Ok(());
                }
                SseItem::Error(msg) => return Err(format!("Chat xatosi: {msg}")),
                SseItem::Data { content, reasoning } => {
                    if !reasoning.is_empty() {
                        let _ = on_event.send(ChatEvent::Reasoning { text: reasoning });
                    }
                    if !content.is_empty() {
                        let _ = on_event.send(ChatEvent::Delta { text: content });
                    }
                }
            }
        }
    }
    let _ = on_event.send(ChatEvent::Done { stopped: false });
    Ok(())
}

#[tauri::command]
fn stop_chat(cancel: State<'_, ChatCancel>) {
    cancel.0.store(true, Ordering::SeqCst);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(EngineState::default())
        .manage(ChatCancel::default())
        .manage(hf::DownloadCancel::default())
        .invoke_handler(tauri::generate_handler![
            start_engine,
            stop_engine,
            translate,
            chat,
            stop_chat,
            save_file,
            hf::hf_search,
            hf::hf_files,
            hf::hf_download,
            hf::hf_cancel,
            hf::hf_set_token,
            hf::hf_has_token,
            hf::list_local_models,
            hf::delete_local_model,
            hf::system_info
        ])
        .build(tauri::generate_context!())
        .expect("error while building MA Tarjimon");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            stop_inner(&handle.state::<EngineState>());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_matches_training_format() {
        let p = build_prompt("en", "uz", "Hello").unwrap();
        assert!(p.starts_with("<start_of_turn>user\nYou are a professional English (en) to Uzbek (uz) translator."));
        assert!(p.contains("Please translate the following English text into Uzbek:\n\n\nHello<end_of_turn>\n<start_of_turn>model\n"));
        assert!(build_prompt("uz", "en", "Salom").unwrap().contains("Uzbek (uz) to English (en)"));
        assert!(build_prompt("ru", "uz", "x").is_err());
    }

    #[test]
    fn chat_message_names_languages() {
        let m = build_chat_message("ru", "uz", "Привет").unwrap();
        assert!(m.contains("from Russian into Uzbek"));
        assert!(m.ends_with("Text:\nПривет"));
        assert!(build_chat_message("xx", "uz", "a").is_err());
    }

    #[test]
    fn reasoning_is_stripped() {
        assert_eq!(strip_reasoning("<think>hmm\nok</think>\n\nSalom"), "Salom");
        assert_eq!(strip_reasoning("Salom"), "Salom");
        assert_eq!(strip_reasoning("A <think>x</think>B"), "A B");
        assert_eq!(strip_reasoning("<think>never closed"), "");
    }

    #[test]
    fn detects_translategemma() {
        assert!(is_translategemma_name(r"C:\m\TranslateGemma-4B-uz-Q8_0.gguf"));
        assert!(is_translategemma_name("/m/translategemma-4b-uzbek.gguf"));
        assert!(!is_translategemma_name("/m/Qwen3-8B-Q4_K_M.gguf"));
        assert!(is_translategemma_template(
            "<start_of_turn>user\nYou are a professional {{ src }} translator"
        ));
        assert!(!is_translategemma_template("<|im_start|>user\n{{ content }}"));
    }

    #[test]
    fn sse_lines_parse() {
        assert_eq!(parse_sse_line(""), SseItem::Skip);
        assert_eq!(parse_sse_line("data: [DONE]"), SseItem::Done);
        assert_eq!(
            parse_sse_line(r#"data: {"choices":[{"delta":{"content":"Salom"}}]}"#),
            SseItem::Data { content: "Salom".into(), reasoning: String::new() }
        );
        assert_eq!(
            parse_sse_line("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hmm\"}}]}\r"),
            SseItem::Data { content: String::new(), reasoning: "hmm".into() }
        );
        assert_eq!(parse_sse_line(r#"data: {"choices":[{"delta":{"role":"assistant"}}]}"#), SseItem::Skip);
        assert_eq!(
            parse_sse_line(r#"data: {"error":{"message":"context full"}}"#),
            SseItem::Error("context full".into())
        );
    }

    fn turn(role: &str, content: &str) -> ChatTurn {
        ChatTurn { role: role.into(), content: content.into(), images: vec![], audio: vec![] }
    }

    #[test]
    fn attachments_become_parts() {
        let mut t = turn("user", "Bu nima?");
        assert_eq!(turn_content(&t).unwrap(), Value::String("Bu nima?".into()));
        t.images.push("data:image/png;base64,AAAA".into());
        t.audio.push(AudioClip { data: "UklGRg==".into(), format: "wav".into() });
        let parts = turn_content(&t).unwrap();
        assert_eq!(parts[0]["type"], "text");
        assert_eq!(parts[1]["image_url"]["url"], "data:image/png;base64,AAAA");
        assert_eq!(parts[2]["input_audio"]["format"], "wav");

        let mut no_text = turn("user", "  ");
        no_text.images.push("data:image/jpeg;base64,BBBB".into());
        assert_eq!(turn_content(&no_text).unwrap().as_array().unwrap().len(), 1);

        let mut bad_url = turn("user", "x");
        bad_url.images.push("file:///etc/passwd".into());
        assert!(turn_content(&bad_url).is_err());

        let mut bad_fmt = turn("user", "x");
        bad_fmt.audio.push(AudioClip { data: "x".into(), format: "ogg".into() });
        assert!(turn_content(&bad_fmt).is_err());

        let mut assistant_img = turn("assistant", "x");
        assistant_img.images.push("data:image/png;base64,AAAA".into());
        assert!(turn_content(&assistant_img).is_err());
    }

    #[test]
    fn mmproj_matching() {
        assert_eq!(props_modalities_vision_audio(r#"{"modalities":{"vision":true,"audio":true}}"#, true), (true, true));
        assert_eq!(props_modalities_vision_audio(r#"{"modalities":{"vision":false}}"#, true), (false, false));
        assert_eq!(props_modalities_vision_audio("{}", true), (true, false));
        assert_eq!(props_modalities_vision_audio("{}", false), (false, false));

        let model = "gemma-3-4b-it-q4_k_m.gguf";
        assert!(
            mmproj_score(model, "mmproj-gemma-3-4b-it-f16.gguf") > mmproj_score(model, "mmproj-qwen2.5-vl-7b-f16.gguf")
        );

        let dir = std::env::temp_dir().join(format!("ma-tarjimon-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let model_path = dir.join("Qwen2.5-Omni-3B-Q4_K_M.gguf");
        for name in ["Qwen2.5-Omni-3B-Q4_K_M.gguf", "mmproj-Qwen2.5-Omni-3B-f16.gguf", "mmproj-gemma-3-4b-f16.gguf", "notes.txt"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        let found = find_mmproj(&model_path).unwrap();
        assert_eq!(found.file_name().unwrap(), "mmproj-Qwen2.5-Omni-3B-f16.gguf");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn props_modalities_vision_audio(json: &str, has_projector: bool) -> (bool, bool) {
        modalities(&serde_json::from_str(json).unwrap(), has_projector)
    }

    #[test]
    fn chat_messages_build() {
        let turns = vec![turn("user", "Salom"), turn("assistant", "Assalomu alaykum!"), turn("user", "Qalaysan?")];
        let m = chat_messages(Some("  Sen yordamchisan  "), &turns).unwrap();
        assert_eq!(m.len(), 4);
        assert_eq!(m[0]["role"], "system");
        assert_eq!(m[0]["content"], "Sen yordamchisan");
        assert_eq!(m[3]["content"], "Qalaysan?");
        assert_eq!(chat_messages(Some("   "), &turns).unwrap().len(), 3);
        assert!(chat_messages(None, &turns[..2]).is_err());
        let bad = vec![turn("tool", "x")];
        assert!(chat_messages(None, &bad).is_err());
    }

    #[test]
    fn language_codes_are_unique() {
        let mut codes: Vec<_> = LANGS.iter().map(|(c, _)| *c).collect();
        codes.sort();
        codes.dedup();
        assert_eq!(codes.len(), LANGS.len());
    }
}
