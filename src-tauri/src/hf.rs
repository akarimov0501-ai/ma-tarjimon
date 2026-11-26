//! Hugging Face integration: search GGUF repos, list their files, download with resume,
//! keep a local model library, store the user's HF token in the OS keychain.

use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

use reqwest::{header, StatusCode};
use serde::Serialize;
use serde_json::Value;
use tauri::{ipc::Channel, AppHandle, Manager, State};

const HF: &str = "https://huggingface.co";
const KEYRING_SERVICE: &str = "uz.ma.tarjimon";
const KEYRING_USER: &str = "huggingface-token";

/// Set by `hf_cancel`; a running download checks it between chunks.
#[derive(Default)]
pub struct DownloadCancel(AtomicBool);

// ---------------------------------------------------------------------------------------
// Validation and naming
// ---------------------------------------------------------------------------------------

/// `owner/name` with the characters Hugging Face allows. Rejects anything path-like.
pub fn valid_repo(repo: &str) -> bool {
    let ok = |s: &str| {
        !s.is_empty()
            && s != "."
            && s != ".."
            && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    match repo.split_once('/') {
        Some((owner, name)) => ok(owner) && ok(name),
        None => false,
    }
}

/// A file path inside a repo: relative, no `..`, ends with `.gguf`.
pub fn valid_repo_file(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.contains('\\')
        && path.split('/').all(|p| !p.is_empty() && p != "." && p != "..")
        && path.to_lowercase().ends_with(".gguf")
}

/// Local folder name for a repo: `owner__name`.
pub fn repo_dir_name(repo: &str) -> String {
    repo.replace('/', "__")
}

/// `name-00002-of-00003.gguf` → Some((2, 3)).
pub fn split_part(file_name: &str) -> Option<(u32, u32)> {
    let stem = file_name.strip_suffix(".gguf")?;
    let (rest, total) = stem.rsplit_once("-of-")?;
    let (_, part) = rest.rsplit_once('-')?;
    if part.len() != 5 || total.len() != 5 {
        return None;
    }
    Some((part.parse().ok()?, total.parse().ok()?))
}

/// `dir/name-00002-of-00003.gguf` → `dir/name` (what all parts of a split model share).
pub fn split_prefix(path: &str) -> Option<&str> {
    split_part(file_name(path))?;
    let (head, _) = path.rsplit_once("-of-")?;
    Some(head.rsplit_once('-')?.0)
}

fn is_mmproj(name: &str) -> bool {
    name.to_lowercase().contains("mmproj")
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

// ---------------------------------------------------------------------------------------
// Token (OS keychain)
// ---------------------------------------------------------------------------------------

fn keyring_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).map_err(|e| e.to_string())
}

fn token() -> Option<String> {
    keyring_entry().ok()?.get_password().ok().filter(|t| !t.trim().is_empty())
}

/// Saves (or with an empty string, removes) the HF token.
#[tauri::command]
pub fn hf_set_token(value: String) -> Result<(), String> {
    let entry = keyring_entry()?;
    let value = value.trim();
    if value.is_empty() {
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("Token o'chirilmadi: {e}")),
        }
    } else {
        entry.set_password(value).map_err(|e| format!("Token saqlanmadi: {e}"))
    }
}

/// Only says whether a token is saved; the token itself never goes back to the UI.
#[tauri::command]
pub fn hf_has_token() -> bool {
    token().is_some()
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("ma-tarjimon")
        .connect_timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())
}

fn with_token(req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    match token() {
        Some(t) => req.bearer_auth(t),
        None => req,
    }
}

fn http_message(status: StatusCode, what: &str) -> String {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => format!(
            "{what}: ruxsat yo'q (HTTP {status}). Bu yopiq (gated) model bo'lishi mumkin: \
Hugging Face'da model sahifasida shartlarni qabul qiling va Modellar → HF token'ga tokeningizni kiriting."
        ),
        StatusCode::NOT_FOUND => format!("{what}: topilmadi (HTTP 404)."),
        StatusCode::TOO_MANY_REQUESTS => format!("{what}: juda ko'p so'rov, birozdan keyin urinib ko'ring."),
        s => format!("{what}: HTTP {s}"),
    }
}

// ---------------------------------------------------------------------------------------
// Search and repo files
// ---------------------------------------------------------------------------------------

#[derive(Serialize, Debug, PartialEq)]
pub struct RepoHit {
    id: String,
    downloads: u64,
    likes: u64,
    gated: bool,
    updated: Option<String>,
}

pub fn parse_search(v: &Value) -> Vec<RepoHit> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    let id = m.get("id").or_else(|| m.get("modelId"))?.as_str()?.to_string();
                    Some(RepoHit {
                        id,
                        downloads: m.get("downloads").and_then(Value::as_u64).unwrap_or(0),
                        likes: m.get("likes").and_then(Value::as_u64).unwrap_or(0),
                        // `gated` is false, "auto" or "manual".
                        gated: matches!(m.get("gated"), Some(Value::String(_)) | Some(Value::Bool(true))),
                        updated: m.get("lastModified").and_then(Value::as_str).map(str::to_string),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Searches GGUF models, most downloaded first.
#[tauri::command]
pub async fn hf_search(query: String) -> Result<Vec<RepoHit>, String> {
    let q = query.trim();
    let resp = with_token(client()?.get(format!("{HF}/api/models")).query(&[
        ("search", q),
        ("filter", "gguf"),
        ("sort", "downloads"),
        ("direction", "-1"),
        ("limit", "40"),
    ]))
    .timeout(Duration::from_secs(30))
    .send()
    .await
    .map_err(|e| format!("Hugging Face'ga ulanib bo'lmadi: {e}"))?;
    if !resp.status().is_success() {
        return Err(http_message(resp.status(), "Qidiruv"));
    }
    Ok(parse_search(&resp.json().await.map_err(|e| e.to_string())?))
}

#[derive(Serialize, Debug, PartialEq)]
pub struct RepoFile {
    /// Path of the first file (for split models: part 1).
    path: String,
    /// Every file to download (all parts of a split model).
    parts: Vec<String>,
    /// Total size in bytes.
    size: u64,
    mmproj: bool,
}

/// Turns the repo tree into downloadable GGUF entries; split parts are merged into one.
pub fn parse_tree(v: &Value) -> Vec<RepoFile> {
    let mut files: Vec<(String, u64)> = v
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|e| e.get("type").and_then(Value::as_str) == Some("file"))
                .filter_map(|e| {
                    let path = e.get("path")?.as_str()?.to_string();
                    let size = e
                        .get("lfs")
                        .and_then(|l| l.get("size"))
                        .and_then(Value::as_u64)
                        .or_else(|| e.get("size").and_then(Value::as_u64))
                        .unwrap_or(0);
                    valid_repo_file(&path).then_some((path, size))
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort();

    let mut out: Vec<RepoFile> = Vec::new();
    for (path, size) in files {
        match split_part(file_name(&path)) {
            Some((part, _)) if part > 1 => {
                let prefix = split_prefix(&path).unwrap_or(&path).to_string();
                if let Some(first) = out.iter_mut().find(|f| split_prefix(&f.path) == Some(prefix.as_str())) {
                    first.parts.push(path);
                    first.size += size;
                }
            }
            _ => out.push(RepoFile {
                mmproj: is_mmproj(file_name(&path)),
                parts: vec![path.clone()],
                path,
                size,
            }),
        }
    }
    out
}

/// Lists the GGUF files of a repo (model variants and projectors).
#[tauri::command]
pub async fn hf_files(repo: String) -> Result<Vec<RepoFile>, String> {
    if !valid_repo(&repo) {
        return Err(format!("Noto'g'ri repo nomi: {repo}"));
    }
    let resp = with_token(client()?.get(format!("{HF}/api/models/{repo}/tree/main?recursive=true")))
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| format!("Hugging Face'ga ulanib bo'lmadi: {e}"))?;
    if !resp.status().is_success() {
        return Err(http_message(resp.status(), &repo));
    }
    Ok(parse_tree(&resp.json().await.map_err(|e| e.to_string())?))
}

// ---------------------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------------------

pub fn models_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("models");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum DlEvent {
    /// Bytes so far for the whole download (all files), and the total.
    Progress { file: String, done: u64, total: u64 },
    /// Everything finished. `path` = the main model file to load.
    Done { path: String },
}

/// Downloads `files` of `repo` into the library. Partly downloaded files (`.part`) resume.
/// `sizes` are the expected byte sizes (for the overall progress bar).
#[tauri::command]
pub async fn hf_download(
    app: AppHandle,
    cancel: State<'_, DownloadCancel>,
    repo: String,
    files: Vec<String>,
    sizes: Vec<u64>,
    on_event: Channel<DlEvent>,
) -> Result<String, String> {
    if !valid_repo(&repo) {
        return Err(format!("Noto'g'ri repo nomi: {repo}"));
    }
    if files.is_empty() || files.iter().any(|f| !valid_repo_file(f)) {
        return Err("Yuklanadigan fayllar noto'g'ri".into());
    }
    cancel.0.store(false, Ordering::SeqCst);
    let dir = models_dir(&app)?.join(repo_dir_name(&repo));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let total: u64 = sizes.iter().sum();
    let mut before: u64 = 0;
    let client = client()?;
    let mut first_path = None;
    for (i, f) in files.iter().enumerate() {
        let dest = dir.join(file_name(f));
        let url = format!("{HF}/{repo}/resolve/main/{f}");
        download_one(&client, &url, &dest, &cancel, |done| {
            let _ = on_event.send(DlEvent::Progress {
                file: file_name(f).to_string(),
                done: before + done,
                total: total.max(before + done),
            });
        })
        .await?;
        before += sizes.get(i).copied().unwrap_or_else(|| fs::metadata(&dest).map(|m| m.len()).unwrap_or(0));
        if first_path.is_none() && !is_mmproj(file_name(f)) {
            first_path = Some(dest.clone());
        }
        first_path.get_or_insert(dest);
    }
    let path = first_path.unwrap().to_string_lossy().into_owned();
    let _ = on_event.send(DlEvent::Done { path: path.clone() });
    Ok(path)
}

#[tauri::command]
pub fn hf_cancel(cancel: State<'_, DownloadCancel>) {
    cancel.0.store(true, Ordering::SeqCst);
}

fn part_path(dest: &Path) -> PathBuf {
    let mut s = dest.as_os_str().to_owned();
    s.push(".part");
    PathBuf::from(s)
}

async fn download_one(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    cancel: &DownloadCancel,
    mut progress: impl FnMut(u64),
) -> Result<(), String> {
    if dest.is_file() {
        progress(fs::metadata(dest).map(|m| m.len()).unwrap_or(0));
        return Ok(());
    }
    let part = part_path(dest);
    let mut have = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);

    let mut req = with_token(client.get(url));
    if have > 0 {
        req = req.header(header::RANGE, format!("bytes={have}-"));
    }
    let mut resp = req.send().await.map_err(|e| format!("Yuklab olish xatosi: {e}"))?;
    match resp.status() {
        StatusCode::PARTIAL_CONTENT => {}
        StatusCode::OK => have = 0, // server ignored the range: start over
        StatusCode::RANGE_NOT_SATISFIABLE if have > 0 => {
            // The .part file is already complete.
            fs::rename(&part, dest).map_err(|e| e.to_string())?;
            progress(have);
            return Ok(());
        }
        s => return Err(http_message(s, file_name(url))),
    }

    let mut out = if have > 0 {
        OpenOptions::new().append(true).open(&part)
    } else {
        File::create(&part)
    }
    .map_err(|e| format!("Faylga yozib bo'lmadi: {e}"))?;

    let mut done = have;
    let mut last = Instant::now();
    progress(done);
    loop {
        if cancel.0.load(Ordering::SeqCst) {
            return Err("Yuklab olish to'xtatildi. Qayta bossangiz, to'xtagan joyidan davom etadi.".into());
        }
        let chunk = match resp.chunk().await {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(e) => {
                return Err(format!(
                    "Aloqa uzildi: {e}. Qayta bossangiz, to'xtagan joyidan davom etadi."
                ))
            }
        };
        out.write_all(&chunk)
            .map_err(|e| format!("Faylga yozib bo'lmadi (diskda joy bormi?): {e}"))?;
        done += chunk.len() as u64;
        if last.elapsed() >= Duration::from_millis(250) {
            progress(done);
            last = Instant::now();
        }
    }
    out.flush().map_err(|e| e.to_string())?;
    drop(out);
    fs::rename(&part, dest).map_err(|e| format!("Fayl saqlanmadi: {e}"))?;
    progress(done);
    Ok(())
}

// ---------------------------------------------------------------------------------------
// Local library
// ---------------------------------------------------------------------------------------

#[derive(Serialize, Debug)]
pub struct LocalModel {
    path: String,
    name: String,
    /// `owner/name` when the folder came from a download.
    repo: Option<String>,
    size: u64,
    has_mmproj: bool,
    /// Unfinished download (`.part`) of this file exists.
    partial: bool,
}

/// Models in the library folder (one level of `owner__name` folders).
#[tauri::command]
pub fn list_local_models(app: AppHandle) -> Result<Vec<LocalModel>, String> {
    let root = models_dir(&app)?;
    let mut out = Vec::new();
    for dir in fs::read_dir(&root).map_err(|e| e.to_string())?.flatten() {
        let dir_path = dir.path();
        if !dir_path.is_dir() {
            continue;
        }
        let folder = dir.file_name().to_string_lossy().into_owned();
        let repo = folder.split_once("__").map(|(o, n)| format!("{o}/{n}"));
        let entries: Vec<_> = fs::read_dir(&dir_path).map_err(|e| e.to_string())?.flatten().collect();
        let has_mmproj = entries.iter().any(|e| {
            let n = e.file_name().to_string_lossy().to_lowercase();
            n.ends_with(".gguf") && is_mmproj(&n)
        });
        for e in &entries {
            let name = e.file_name().to_string_lossy().into_owned();
            let lower = name.to_lowercase();
            let (base, partial) = match lower.strip_suffix(".part") {
                Some(b) => (b.to_string(), true),
                None => (lower.clone(), false),
            };
            if !base.ends_with(".gguf") || is_mmproj(&base) {
                continue;
            }
            if matches!(split_part(&base), Some((p, _)) if p > 1) {
                continue;
            }
            let shown = name.strip_suffix(".part").unwrap_or(&name).to_string();
            let path = dir_path.join(&shown);
            // A finished file and its stale .part: list once.
            if partial && path.is_file() {
                continue;
            }
            out.push(LocalModel {
                path: path.to_string_lossy().into_owned(),
                name: shown,
                repo: repo.clone(),
                size: e.metadata().map(|m| m.len()).unwrap_or(0),
                has_mmproj,
                partial,
            });
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// Deletes a model (all split parts and any `.part`) from the library. If no other model is
/// left in its folder, the folder (with its mmproj) goes too. Never touches files outside it.
#[tauri::command]
pub fn delete_local_model(app: AppHandle, path: String) -> Result<(), String> {
    let root = models_dir(&app)?.canonicalize().map_err(|e| e.to_string())?;
    let p = PathBuf::from(&path);
    let dir = p.parent().ok_or("Noto'g'ri yo'l")?;
    let dir = dir.canonicalize().map_err(|e| e.to_string())?;
    if dir.parent() != Some(root.as_path()) {
        return Err("Faqat kutubxonadagi modellarni o'chirish mumkin".into());
    }
    let name = p.file_name().ok_or("Noto'g'ri yo'l")?.to_string_lossy().into_owned();
    let prefix = split_prefix(&name).map(str::to_string);
    for e in fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        let base = n.strip_suffix(".part").unwrap_or(&n);
        let same = base == name || (prefix.is_some() && split_prefix(base).map(str::to_string) == prefix);
        if same {
            fs::remove_file(e.path()).map_err(|e| format!("O'chirilmadi: {e}"))?;
        }
    }
    let models_left = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .any(|e| {
            let n = e.file_name().to_string_lossy().to_lowercase();
            (n.ends_with(".gguf") || n.ends_with(".gguf.part")) && !is_mmproj(&n)
        });
    if !models_left {
        fs::remove_dir_all(&dir).map_err(|e| format!("Papka o'chirilmadi: {e}"))?;
    }
    Ok(())
}

#[derive(Serialize)]
pub struct SystemInfo {
    /// Total RAM in bytes.
    total_memory: u64,
    /// Free RAM right now in bytes.
    available_memory: u64,
    models_dir: String,
}

#[tauri::command]
pub fn system_info(app: AppHandle) -> Result<SystemInfo, String> {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    Ok(SystemInfo {
        total_memory: sys.total_memory(),
        available_memory: sys.available_memory(),
        models_dir: models_dir(&app)?.to_string_lossy().into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn repo_names() {
        assert!(valid_repo("ggml-org/gemma-3-4b-it-GGUF"));
        assert!(valid_repo("Muhammadaziz3101/translategemma-4b-uzbek-gguf"));
        assert!(!valid_repo("../etc"));
        assert!(!valid_repo("a/.."));
        assert!(!valid_repo("a/b/c"));
        assert!(!valid_repo("noslash"));
        assert!(!valid_repo("a b/c"));
        assert_eq!(repo_dir_name("ggml-org/x"), "ggml-org__x");
    }

    #[test]
    fn repo_files() {
        assert!(valid_repo_file("model-Q4_K_M.gguf"));
        assert!(valid_repo_file("Q8_0/model-00001-of-00002.gguf"));
        assert!(!valid_repo_file("../model.gguf"));
        assert!(!valid_repo_file("/abs.gguf"));
        assert!(!valid_repo_file("a\\b.gguf"));
        assert!(!valid_repo_file("README.md"));
    }

    #[test]
    fn split_names() {
        assert_eq!(split_part("m-Q8_0-00002-of-00003.gguf"), Some((2, 3)));
        assert_eq!(split_part("m-Q8_0.gguf"), None);
        assert_eq!(split_part("model-of-life.gguf"), None);
        assert_eq!(split_prefix("Q8_0/big-Q8_0-00002-of-00003.gguf"), Some("Q8_0/big-Q8_0"));
        assert_eq!(split_prefix("big-Q8_0.gguf"), None);
    }

    #[test]
    fn tree_parsing() {
        let tree = json!([
            {"type": "file", "path": ".gitattributes", "size": 10},
            {"type": "file", "path": "gemma-3-4b-it-Q4_K_M.gguf", "size": 100, "lfs": {"size": 2489757856u64}},
            {"type": "file", "path": "mmproj-model-f16.gguf", "size": 851251104u64},
            {"type": "directory", "path": "Q8_0"},
            {"type": "file", "path": "Q8_0/big-Q8_0-00002-of-00002.gguf", "size": 5},
            {"type": "file", "path": "Q8_0/big-Q8_0-00001-of-00002.gguf", "size": 7}
        ]);
        let files = parse_tree(&tree);
        assert_eq!(files.len(), 3);
        let big = files.iter().find(|f| f.path.starts_with("Q8_0/")).unwrap();
        assert_eq!(big.parts.len(), 2);
        assert_eq!(big.size, 12);
        let q4 = files.iter().find(|f| f.path.contains("Q4_K_M")).unwrap();
        assert_eq!(q4.size, 2489757856);
        assert!(!q4.mmproj);
        assert!(files.iter().any(|f| f.mmproj));
    }

    #[test]
    fn search_parsing() {
        let v = json!([
            {"id": "a/b", "downloads": 5, "likes": 1, "gated": false},
            {"id": "c/d", "gated": "manual"},
            {"noid": true}
        ]);
        let hits = parse_search(&v);
        assert_eq!(hits.len(), 2);
        assert!(!hits[0].gated);
        assert!(hits[1].gated);
        assert_eq!(hits[0].downloads, 5);
    }

    #[test]
    fn part_suffix() {
        assert_eq!(part_path(Path::new("x/m.gguf")), PathBuf::from("x/m.gguf.part"));
    }
}
