//! MA Tarjimon backend.
//!
//! Runs a bundled llama.cpp `llama-server` (from `resources/llama/`) on a free local port
//! with the .gguf model the user picked. Two prompt modes:
//! - **TranslateGemma**: the exact raw prompt format MA's model was trained on (`/completion`).
//! - **Chat**: any other GGUF model. llama-server runs with `--jinja`, so the model's own
//!   embedded chat template is used (`/v1/chat/completions`).

use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, RunEvent, State};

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
#[tauri::command]
async fn start_engine(
    app: AppHandle,
    state: State<'_, EngineState>,
    model_path: String,
    use_gpu: bool,
    ctx_size: Option<u32>,
    prompt_mode: Option<String>,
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

    // Auto mode: a TranslateGemma model with a renamed file is recognised by its template.
    let mut mode = guess;
    if requested.is_none() && mode == Mode::Chat {
        if let Ok(r) = client
            .get(format!("{base}/props"))
            .timeout(Duration::from_secs(5))
            .send()
            .await
        {
            if let Ok(props) = r.json::<Value>().await {
                let tpl = props.get("chat_template").and_then(Value::as_str).unwrap_or("");
                if is_translategemma_template(tpl) {
                    mode = Mode::TranslateGemma;
                }
            }
        }
    }
    if let Some(e) = state.0.lock().unwrap().as_mut() {
        e.mode = mode;
    }
    Ok(EngineInfo { mode, ctx_size: ctx })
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(EngineState::default())
        .invoke_handler(tauri::generate_handler![start_engine, stop_engine, translate])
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
    fn language_codes_are_unique() {
        let mut codes: Vec<_> = LANGS.iter().map(|(c, _)| *c).collect();
        codes.sort();
        codes.dedup();
        assert_eq!(codes.len(), LANGS.len());
    }
}
