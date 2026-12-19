use crate::fs_vault::{self, IndexEntry, TreeNode};
use crate::llm::{self, Review};
use crate::agent::{self, ChatMsg};
use crate::ai::{self, AiSettings, ProviderSettings};
use crate::chats::ChatStore;
use crate::{AppState, VaultRef};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use std::path::{Path, PathBuf};
use tauri::{Emitter, State};
use tauri_plugin_opener::OpenerExt;

// ---------------------------------------------------------------------------
// Vault management
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn list_vaults(state: State<'_, AppState>) -> Vec<VaultRef> {
    state.vaults.lock().unwrap().clone()
}

/// Registers a folder as a vault. Validates it is a real directory, de-duplicates
/// against the existing list, persists the updated list, and returns it.
#[tauri::command(async)]
pub fn add_vault(path: String, state: State<'_, AppState>) -> Result<Vec<VaultRef>, String> {
    let dir = PathBuf::from(&path);
    if !dir.is_dir() {
        return Err(format!("{path} is not a directory"));
    }
    let name = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| path.clone());

    let mut vaults = state.vaults.lock().unwrap();
    if !vaults.iter().any(|v| v.path == path) {
        vaults.push(VaultRef { path, name });
    }
    let snapshot = vaults.clone();
    drop(vaults);
    save_vaults(&state.vaults_path, &snapshot)?;
    Ok(snapshot)
}

/// Creates a brand-new vault: makes a folder called `name` inside `parent`, then
/// registers it. Unlike `create_folder`, `parent` need not already be inside a
/// registered vault — this is how a first/independent vault root is established.
#[tauri::command(async)]
pub fn create_vault(parent: String, name: String, state: State<'_, AppState>) -> Result<String, String> {
    let parent_dir = PathBuf::from(&parent);
    if !parent_dir.is_dir() {
        return Err(format!("{parent} is not a directory"));
    }
    let new_path = fs_vault::create_folder(&parent_dir, &name).map_err(|e| e.to_string())?;
    let path_str = new_path.to_string_lossy().to_string();
    let vault_name = new_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or(name);

    let mut vaults = state.vaults.lock().unwrap();
    if !vaults.iter().any(|v| v.path == path_str) {
        vaults.push(VaultRef {
            path: path_str.clone(),
            name: vault_name,
        });
    }
    let snapshot = vaults.clone();
    drop(vaults);
    save_vaults(&state.vaults_path, &snapshot)?;
    Ok(path_str)
}

#[tauri::command(async)]
pub fn remove_vault(path: String, state: State<'_, AppState>) -> Result<Vec<VaultRef>, String> {
    let mut vaults = state.vaults.lock().unwrap();
    vaults.retain(|v| v.path != path);
    let snapshot = vaults.clone();
    drop(vaults);
    save_vaults(&state.vaults_path, &snapshot)?;
    Ok(snapshot)
}

pub fn save_vaults(path: &Path, vaults: &[VaultRef]) -> Result<(), String> {
    let json = serde_json::to_string_pretty(vaults).map_err(|e| e.to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, json).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Documents (filesystem)
// ---------------------------------------------------------------------------
//
// Every command that touches vault files is `#[tauri::command(async)]`. A plain
// sync command runs on the main thread, and in an iCloud vault any file access
// can stall for seconds while macOS downloads an evicted file — freezing the
// whole window. `(async)` runs the same body on Tauri's async runtime instead.

#[tauri::command(async)]
pub fn read_vault_tree(vault: String, state: State<'_, AppState>) -> Result<Vec<TreeNode>, String> {
    let root = PathBuf::from(&vault);
    ensure_within_vaults(&root, &state)?;
    fs_vault::read_tree(&root).map_err(|e| e.to_string())
}

/// Backs the Content Index block: every Markdown note at or below `dir`, titled
/// from its frontmatter, ready to render as a contents list.
#[tauri::command(async)]
pub fn read_content_index(
    dir: String,
    max_depth: usize,
    include_headers: usize,
    exclude: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<IndexEntry>, String> {
    let root = PathBuf::from(&dir);
    ensure_within_vaults(&root, &state)?;
    let skip = exclude.map(PathBuf::from);
    fs_vault::read_index(&root, max_depth, include_headers, skip.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn read_note(path: String, state: State<'_, AppState>) -> Result<String, String> {
    let p = PathBuf::from(&path);
    ensure_within_vaults(&p, &state)?;
    fs_vault::read_note(&p).map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
pub struct FileStat {
    pub size: u64,
    /// Last-modified time as epoch milliseconds (0 if unavailable).
    pub modified_ms: i64,
}

#[tauri::command(async)]
pub fn file_stat(path: String, state: State<'_, AppState>) -> Result<FileStat, String> {
    let p = PathBuf::from(&path);
    ensure_within_vaults(&p, &state)?;
    let meta = std::fs::metadata(&p).map_err(|e| e.to_string())?;
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok(FileStat {
        size: meta.len(),
        modified_ms,
    })
}

#[tauri::command(async)]
pub fn write_note(path: String, contents: String, state: State<'_, AppState>) -> Result<(), String> {
    let p = PathBuf::from(&path);
    ensure_within_vaults(&p, &state)?;
    fs_vault::write_note(&p, &contents).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn create_note(dir: String, name: String, state: State<'_, AppState>) -> Result<String, String> {
    let d = PathBuf::from(&dir);
    ensure_within_vaults(&d, &state)?;
    fs_vault::create_note(&d, &name)
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn create_folder(dir: String, name: String, state: State<'_, AppState>) -> Result<String, String> {
    let d = PathBuf::from(&dir);
    ensure_within_vaults(&d, &state)?;
    fs_vault::create_folder(&d, &name)
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn rename_path(from: String, name: String, chats: State<'_, ChatStore>, state: State<'_, AppState>) -> Result<String, String> {
    let f = PathBuf::from(&from);
    ensure_within_vaults(&f, &state)?;
    let to = fs_vault::rename_path(&f, &name)
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())?;
    // A note's chat goes with it.
    chats.moved(&from, &to);
    Ok(to)
}

/// Copy external files into the vault. Only the destination is path-guarded —
/// the sources are deliberately outside the vault, which is the whole point.
#[tauri::command(async)]
pub fn import_files(
    dir: String,
    sources: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let d = PathBuf::from(&dir);
    ensure_within_vaults(&d, &state)?;
    let mut added = Vec::new();
    for s in sources {
        let path = fs_vault::import_into(Path::new(&s), &d).map_err(|e| e.to_string())?;
        added.push(path.to_string_lossy().to_string());
    }
    Ok(added)
}

#[tauri::command(async)]
pub fn move_path(from: String, dir: String, chats: State<'_, ChatStore>, state: State<'_, AppState>) -> Result<String, String> {
    let f = PathBuf::from(&from);
    let d = PathBuf::from(&dir);
    ensure_within_vaults(&f, &state)?;
    ensure_within_vaults(&d, &state)?;
    let to = fs_vault::move_into(&f, &d)
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())?;
    chats.moved(&from, &to);
    Ok(to)
}

/// Copies a note or folder into `dir` (its own folder makes a duplicate).
#[tauri::command(async)]
pub fn copy_path(from: String, dir: String, state: State<'_, AppState>) -> Result<String, String> {
    let f = PathBuf::from(&from);
    let d = PathBuf::from(&dir);
    ensure_within_vaults(&f, &state)?;
    ensure_within_vaults(&d, &state)?;
    fs_vault::copy_into(&f, &d)
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub async fn delete_path(path: String, chats: State<'_, ChatStore>, state: State<'_, AppState>) -> Result<(), String> {
    let p = PathBuf::from(&path);
    ensure_within_vaults(&p, &state)?;
    fs_vault::delete_path(&p).map_err(|e| e.to_string())?;
    // Its chats go too.
    for note in chats.notes_under(&path) {
        chats.remove(&note);
    }
    Ok(())
}

/// Open the native print panel for the main window. The frontend first swaps the
/// rendered document into `#print-root`, which the print stylesheet shows in place
/// of the app UI; macOS's panel then offers "PDF ▸ Save as PDF".
#[tauri::command]
pub fn print_page(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    win.print().map_err(|e| e.to_string())
}

/// Set the native "View ▸ Toolbar" checkmark to match the frontend's state
/// (called on startup so the menu reflects the persisted preference).
#[tauri::command]
pub fn set_toolbar_checked(checked: bool, app: tauri::AppHandle) {
    use tauri::menu::MenuItemKind;
    let Some(menu) = app.menu() else { return };
    let Ok(items) = menu.items() else { return };
    for item in items {
        if let MenuItemKind::Submenu(sub) = item {
            if let Ok(subs) = sub.items() {
                for s in subs {
                    if let MenuItemKind::Check(c) = s {
                        if c.id().0 == "view.toolbar" {
                            let _ = c.set_checked(checked);
                        }
                    }
                }
            }
        }
    }
}

#[tauri::command(async)]
pub fn reveal_in_finder(path: String, app: tauri::AppHandle) -> Result<(), String> {
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| e.to_string())
}

/// Open a reference in the user's default browser. Restricted to http(s) so a
/// bad AI reply can't turn this into "open an arbitrary file/scheme".
#[tauri::command]
pub fn open_external(url: String, app: tauri::AppHandle) -> Result<(), String> {
    // Web pages and email only — never `file:` or app schemes from a note.
    if !(url.starts_with("https://") || url.starts_with("http://") || url.starts_with("mailto:")) {
        return Err("only http(s) and mailto links can be opened".to_string());
    }
    app.opener()
        .open_url(&url, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Guards every filesystem command: the target (or, for not-yet-created targets,
/// its nearest existing ancestor) must live inside one of the registered vault
/// roots. Prevents a compromised frontend from reading/writing arbitrary files.
fn ensure_within_vaults(target: &Path, state: &AppState) -> Result<(), String> {
    // Resolve the paths after letting go of the lock: on iCloud that can be slow.
    let vaults = state.vaults.lock().unwrap().clone();
    let roots: Vec<PathBuf> = vaults.iter().filter_map(|v| std::fs::canonicalize(&v.path).ok()).collect();
    if roots.is_empty() {
        return Err("no vaults are registered".to_string());
    }

    // Canonicalize the nearest existing ancestor so create-targets resolve too.
    let mut probe = target;
    let canonical = loop {
        if let Ok(c) = std::fs::canonicalize(probe) {
            break c;
        }
        match probe.parent() {
            Some(parent) => probe = parent,
            None => return Err("path could not be resolved".to_string()),
        }
    };

    if roots.iter().any(|r| canonical.starts_with(r)) {
        Ok(())
    } else {
        Err(format!("{} is outside every registered vault", target.display()))
    }
}

// ---------------------------------------------------------------------------
// Images / attachments
// ---------------------------------------------------------------------------

fn mime_for(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        _ => "application/octet-stream",
    }
}

/// Reads an image referenced by a note and returns it as a `data:` URL. `src` is
/// resolved relative to the note's directory (or used as-is when absolute), and
/// must resolve inside a registered vault.
#[tauri::command(async)]
pub fn read_image_data_url(
    note_path: String,
    src: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let note = PathBuf::from(&note_path);
    let base = note.parent().unwrap_or_else(|| Path::new("."));
    let src_path = PathBuf::from(&src);
    let candidate = if src_path.is_absolute() { src_path } else { base.join(&src_path) };

    ensure_within_vaults(&candidate, &state)?;
    let bytes = std::fs::read(&candidate).map_err(|e| e.to_string())?;
    let ext = candidate.extension().and_then(|e| e.to_str()).unwrap_or("");
    Ok(format!("data:{};base64,{}", mime_for(ext), B64.encode(bytes)))
}

/// Saves a pasted/dropped image into an `assets/` folder beside the note and
/// returns the note-relative path to embed, e.g. `assets/image-….png`.
#[tauri::command(async)]
pub fn save_attachment(
    note_path: String,
    data_base64: String,
    ext: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let note = PathBuf::from(&note_path);
    let dir = note.parent().ok_or("note has no parent directory")?.to_path_buf();
    let assets = dir.join("assets");
    ensure_within_vaults(&assets, &state)?;
    std::fs::create_dir_all(&assets).map_err(|e| e.to_string())?;

    let bytes = B64.decode(data_base64.as_bytes()).map_err(|e| e.to_string())?;
    let ext = ext.trim_start_matches('.').to_ascii_lowercase();
    let ext = if ext.is_empty() { "png".to_string() } else { ext };
    let name = format!("image-{}.{ext}", chrono::Local::now().format("%Y%m%d-%H%M%S-%3f"));
    std::fs::write(assets.join(&name), &bytes).map_err(|e| e.to_string())?;

    Ok(format!("assets/{name}"))
}

// ---------------------------------------------------------------------------
// AI: the built-in agent (see agent/ and ai.rs)
// ---------------------------------------------------------------------------

fn preferred(state: &State<'_, AppState>) -> String {
    state.ai.lock().map(|a| a.provider.clone()).unwrap_or_default()
}

fn save_ai(state: &State<'_, AppState>, change: impl FnOnce(&mut AiSettings)) -> Result<AiSettings, String> {
    let updated = {
        let mut ai = state.ai.lock().map_err(|e| e.to_string())?;
        change(&mut ai);
        ai.clone()
    };
    updated.save(&state.settings_path)?;
    Ok(updated)
}

/// Where Fuchs's AI stands, for the panels and Settings: `ready` with the
/// provider and model that will answer, or `no-provider` when none is set up.
/// `preferred` is the provider picked in Settings ("" = automatic).
#[tauri::command]
pub async fn ai_status(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let chosen = preferred(&state);
    Ok(match ai::provider(&chosen).await {
        Ok(p) => {
            let model = agent::model_for(&p);
            serde_json::json!({ "status": "ready", "provider": p, "label": agent::label(&p), "model": model, "preferred": chosen, "webSearch": agent::searches_web(&p) })
        }
        Err(_) => serde_json::json!({ "status": "no-provider", "provider": null, "label": null, "model": null, "preferred": chosen, "webSearch": false }),
    })
}

/// Pick the provider Fuchs uses; "" goes back to automatic.
#[tauri::command]
pub fn set_ai_provider(provider: String, state: State<'_, AppState>) -> Result<(), String> {
    let provider = provider.trim().to_string();
    if !provider.is_empty() && !agent::is_provider(&provider) {
        return Err(format!("Unknown AI provider “{provider}”."));
    }
    save_ai(&state, |ai| ai.provider = provider).map(|_| ())
}

/// Set a provider's model and (OpenAI-compatible) base URL; empty clears them.
#[tauri::command]
pub fn ai_configure(provider: String, model: Option<String>, base_url: Option<String>, state: State<'_, AppState>) -> Result<(), String> {
    agent::configure(provider.clone(), model.clone(), base_url.clone())?;
    let clean = |s: Option<String>| s.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let p = ProviderSettings { model: clean(model), base_url: clean(base_url) };
    save_ai(&state, |ai| {
        if p == ProviderSettings::default() {
            ai.providers.remove(&provider);
        } else {
            ai.providers.insert(provider, p);
        }
    })
    .map(|_| ())
}

/// Open `mcp_servers.json` (made when missing) in the default text editor.
#[tauri::command]
pub async fn open_mcp_config() -> Result<(), String> {
    let file = agent::mcp::mcp_config_file().await?;
    let status = std::process::Command::new("/usr/bin/open").args(["-t", &file]).status().map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("Couldn't open {file}."))
    }
}

/// Rephrases a selected span of text.
#[tauri::command]
pub async fn rephrase(text: String, state: State<'_, AppState>) -> Result<String, String> {
    // Truncating would silently drop the end of the selection, so refuse instead.
    if text.chars().count() > llm::MAX_TEXT_CHARS {
        return Err("The selection is too long — rephrase a section at a time.".to_string());
    }
    complete_rewrite(&state, llm::REPHRASE_PROMPT, "", &text).await
}

/// Finds sources for the note's topic with the provider's own web search, so
/// every reference is one the model saw in a search result. The reply
/// streams to the panel as it's written.
#[tauri::command]
pub async fn find_references(text: String, app: tauri::AppHandle, state: State<'_, AppState>) -> Result<llm::ReferenceResult, String> {
    let provider = ai::provider(&preferred(&state)).await?;
    if !agent::searches_web(&provider) {
        return Err(format!(
            "{} can't search the web, so it can't find references. Pick Claude, ChatGPT, OpenAI or OpenRouter in Settings › AI.",
            agent::label(&provider)
        ));
    }
    let emit = |acc: &str| {
        let _ = app.emit("ai:references-progress", serde_json::json!({ "text": acc, "activity": "" }));
    };
    let prompt = llm::references_prompt(&text);
    let reply = ai::search(&provider, llm::REFERENCES_PROMPT, &prompt, &emit).await?;
    if llm::find_json(&reply, llm::is_references).is_some() {
        return llm::parse_references(&reply).map_err(|e| format!("{e:#}"));
    }
    let again = llm::retry_prompt(llm::REFERENCES_PROMPT, &prompt);
    let reply = ai::search(&provider, llm::REFERENCES_PROMPT, &again, &emit).await?;
    llm::parse_references(&reply).map_err(|e| format!("{e:#}"))
}

/// Reviews the given note text; the reply streams to the panel as it's written.
#[tauri::command]
pub async fn suggest_improvements(text: String, app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Review, String> {
    let emit = |acc: &str| {
        let _ = app.emit("ai:review-progress", acc.to_string());
    };
    let reply = complete_json(&state, llm::SYSTEM_PROMPT, &llm::review_prompt(&text), llm::is_review, emit).await?;
    llm::parse_review(&reply).map_err(|e| format!("{e:#}"))
}

/// The registered vault a note is in.
fn vault_of(note: &Path, state: &AppState) -> Option<PathBuf> {
    state.vaults.lock().unwrap().iter().map(|v| PathBuf::from(&v.path)).filter(|v| note.starts_with(v)).max_by_key(|v| v.as_os_str().len())
}

/// One turn of a note's Editorial chat. `history` is the conversation so far
/// (the thread the panel shows), and the note's current text goes along. The
/// agent may read and search the note's vault and use the MCP servers' tools.
/// `context` tells it what came of its last reply (the edits Fuchs applied).
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn chat(
    note_path: String,
    note_text: String,
    message: String,
    context: Option<String>,
    history: Option<Vec<ChatMsg>>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let message = message.trim();
    if message.is_empty() {
        return Err("Nothing to send.".to_string());
    }
    ensure_within_vaults(Path::new(&note_path), &state)?;
    let vault = vault_of(Path::new(&note_path), &state);
    let message = match context.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
        Some(c) => format!("[{c}]\n\n{message}"),
        None => message.to_string(),
    };
    let on_text = |acc: &str| {
        let _ = app.emit("ai:chat-progress", serde_json::json!({ "note": note_path, "text": acc }));
    };
    let on_status = |status: &str| {
        let _ = app.emit("ai:chat-status", serde_json::json!({ "note": note_path, "status": status }));
    };
    let history = history.unwrap_or_default();
    // Hidden notes are never sent to the AI: the agent can't open them.
    let hidden = vault.as_deref().map(hidden_notes).unwrap_or_default();
    ai::chat(&preferred(&state), vault.as_deref(), &hidden, &note_path, &note_text, &history, &message, on_text, on_status).await
}

/// A note's chat as the panel shows it.
#[tauri::command]
pub fn chat_thread(note_path: String, chats: State<'_, ChatStore>) -> Vec<serde_json::Value> {
    chats.thread(&note_path)
}

#[tauri::command(async)]
pub fn save_chat_thread(note_path: String, messages: Vec<serde_json::Value>, chats: State<'_, ChatStore>, state: State<'_, AppState>) -> Result<(), String> {
    ensure_within_vaults(Path::new(&note_path), &state)?;
    chats.save_thread(&note_path, messages)
}

/// Clear a note's chat (its comments stay).
#[tauri::command]
pub fn clear_chat(note_path: String, chats: State<'_, ChatStore>) -> Result<(), String> {
    chats.save_thread(&note_path, vec![])
}

/// A note's comments, as the Notes panel shows them.
#[tauri::command]
pub fn note_comments(note_path: String, chats: State<'_, ChatStore>) -> Vec<serde_json::Value> {
    chats.comments(&note_path)
}

#[tauri::command(async)]
pub fn save_note_comments(note_path: String, comments: Vec<serde_json::Value>, chats: State<'_, ChatStore>, state: State<'_, AppState>) -> Result<(), String> {
    ensure_within_vaults(Path::new(&note_path), &state)?;
    chats.save_comments(&note_path, comments)
}

/// The AI's take on a comment the author left on a passage: whether it's a
/// task for the AI and, if so, its reply, and a new version of the passage
/// when the comment asks for a change. `thread` is the comment and its
/// replies so far, oldest first.
#[tauri::command]
pub async fn comment_reply(
    note_path: String,
    note_text: String,
    quote: String,
    thread: Vec<ChatMsg>,
    state: State<'_, AppState>,
) -> Result<llm::CommentReply, String> {
    ensure_within_vaults(Path::new(&note_path), &state)?;
    let name = Path::new(&note_path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let prompt = llm::comment_prompt(&name, &note_text, &quote, &thread);
    let reply = complete_json(&state, llm::COMMENT_SYSTEM, &prompt, llm::is_comment_reply, |_| {}).await?;
    llm::parse_comment_reply(&reply).map_err(|e| format!("{e:#}"))
}

/// The version as shown to people, e.g. "1.1.0.beta".
#[tauri::command]
pub fn app_version() -> &'static str {
    crate::DISPLAY_VERSION
}

// --- Taming the vault ----------------------------------------------------------

/// A note's signature: size and modification time. A rating is reused until
/// this changes, so re-running only spends AI calls on notes that were edited.
#[derive(serde::Serialize)]
pub struct NoteSignature {
    pub path: String,
    pub sig: String,
}

fn signature(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    Some(format!("{}:{modified}", meta.len()))
}

#[tauri::command(async)]
pub fn note_signatures(paths: Vec<String>, state: State<'_, AppState>) -> Result<Vec<NoteSignature>, String> {
    Ok(paths
        .into_iter()
        .filter_map(|path| {
            let p = PathBuf::from(&path);
            ensure_within_vaults(&p, &state).ok()?;
            Some(NoteSignature { sig: signature(&p)?, path })
        })
        .collect())
}

/// A note's completeness rating, as stored by the panel.
#[derive(serde::Serialize)]
pub struct RatedNote {
    pub path: String,
    pub score: u8,
    /// "keep" | "unfinished" | "stub" (probably safe to delete).
    pub verdict: String,
    pub reason: String,
    pub sig: String,
}

/// The note's text with any YAML frontmatter removed: a note that is only
/// frontmatter is an empty template, whatever its fields say.
fn body_of(text: &str) -> &str {
    if let Some(rest) = text.strip_prefix("---\n") {
        if let Some(end) = rest.find("\n---") {
            return rest[end + 4..].trim_start_matches('\n');
        }
    }
    text
}

fn word_count(text: &str) -> usize {
    text.split_whitespace().filter(|w| w.chars().any(char::is_alphanumeric)).count()
}

/// Rates one batch of notes for completeness. The panel sends a handful at a
/// time; notes with no content to speak of are rated here without asking the
/// AI at all.
#[tauri::command]
pub async fn rate_notes(paths: Vec<String>, state: State<'_, AppState>) -> Result<Vec<RatedNote>, String> {
    let mut out = Vec::new();
    let mut to_ask: Vec<(usize, String, usize, String)> = Vec::new();
    let mut pending: Vec<(String, String)> = Vec::new(); // (path, sig), indexed by id - 1

    for path in paths {
        let p = PathBuf::from(&path);
        if ensure_within_vaults(&p, &state).is_err() {
            continue;
        }
        let (Ok(text), Some(sig)) = (std::fs::read_to_string(&p), signature(&p)) else {
            continue;
        };
        let body = body_of(&text);
        let words = word_count(body);
        if words <= 3 {
            let has_title = body.lines().any(|l| l.trim_start().starts_with('#'));
            out.push(RatedNote {
                path,
                score: 0,
                verdict: "stub".to_string(),
                reason: if has_title { "Empty apart from its title." } else { "Empty." }.to_string(),
                sig,
            });
            continue;
        }
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        pending.push((path, sig));
        to_ask.push((pending.len(), name, words, body.to_string()));
    }

    if !to_ask.is_empty() {
        let reply = complete_json(&state, llm::RATE_SYSTEM, &llm::rate_user_prompt(&to_ask), llm::is_ratings, |_| {}).await?;
        let ratings = llm::parse_ratings(&reply).map_err(|e| format!("{e:#}"))?;
        for r in ratings {
            let Some((path, sig)) = pending.get(r.id.wrapping_sub(1)) else { continue };
            out.push(RatedNote {
                path: path.clone(),
                score: r.score,
                verdict: r.verdict,
                reason: r.reason,
                sig: sig.clone(),
            });
        }
    }
    Ok(out)
}

/// One prompt to the agent, as plain text.
async fn complete(state: &State<'_, AppState>, system: &str, user: &str) -> Result<String, String> {
    ai::complete(&preferred(state), system, user, |_| {}).await
}

/// A rewrite of the author's selection: only the result between the reply's
/// tags goes back, so a model's preamble or opinion never replaces their text.
/// A reply without one is asked again once; after that the selection stays.
async fn complete_rewrite(state: &State<'_, AppState>, instructions: &str, preface: &str, text: &str) -> Result<String, String> {
    let prompt = llm::rewrite_prompt(instructions, preface, text);
    for _ in 0..2 {
        let reply = complete(state, instructions, &prompt).await?;
        if let Some(result) = llm::rewrite_result(&reply) {
            return Ok(result);
        }
    }
    Err(llm::REWRITE_FAILED.to_string())
}

/// One prompt whose answer must be a JSON object that `accept`s. Models now
/// and then answer in prose, or in JSON of their own making; asking once more,
/// with the instructions in the message itself, usually gets the right shape.
async fn complete_json(
    state: &State<'_, AppState>,
    system: &str,
    user: &str,
    accept: fn(&serde_json::Value) -> bool,
    on_text: impl Fn(&str),
) -> Result<String, String> {
    let chosen = preferred(state);
    let reply = ai::complete(&chosen, system, user, &on_text).await?;
    if llm::find_json(&reply, accept).is_some() {
        return Ok(reply);
    }
    let again = llm::retry_prompt(system, user);
    let reply = ai::complete(&chosen, system, &again, &on_text).await?;
    match llm::find_json(&reply, accept) {
        Some(_) => Ok(reply),
        None => Err(llm::not_json(&reply)),
    }
}

// --- Reorganize the vault ------------------------------------------------------

/// The registered vault `vault` names, canonicalized; anything else is refused.
fn vault_root(vault: &str, state: &AppState) -> Result<PathBuf, String> {
    let root = PathBuf::from(vault);
    let known = state.vaults.lock().unwrap().iter().any(|v| Path::new(&v.path) == root);
    if !known {
        return Err("that folder isn't a registered vault".to_string());
    }
    ensure_within_vaults(&root, state)?;
    Ok(root)
}

/// Asks the AI for a folder per note. Read-only: nothing moves until the
/// author approves the proposal and the panel calls `apply_reorganization`.
#[tauri::command]
pub async fn propose_reorganization(
    vault: String,
    exclude: Vec<String>,
    state: State<'_, AppState>,
) -> Result<crate::reorganize::Proposal, String> {
    let root = vault_root(&vault, &state)?;
    // Hidden notes are never sent to the AI, and so stay where they are.
    let skip: std::collections::HashSet<PathBuf> = exclude.iter().map(PathBuf::from).collect();
    let notes: Vec<PathBuf> = crate::reorganize::walk_notes(&root)
        .into_iter()
        .filter(|p| !skip.contains(p))
        .collect();
    if notes.is_empty() {
        return Err("This vault has no notes to organize.".to_string());
    }
    let prompt = crate::reorganize::user_prompt(&root, &notes);
    let reply = complete(&state, crate::reorganize::SYSTEM, &prompt).await?;
    crate::reorganize::build_proposal(&root, &notes, &reply).map_err(|e| format!("{e:#}"))
}

/// Applies approved moves, rewriting links so images and note links keep
/// working. Also used, with the moves reversed, to undo.
#[tauri::command(async)]
pub fn apply_reorganization(
    vault: String,
    moves: Vec<crate::reorganize::Move>,
    chats: State<'_, ChatStore>,
    state: State<'_, AppState>,
) -> Result<crate::reorganize::ApplyReport, String> {
    let root = vault_root(&vault, &state)?;
    let pairs: Vec<(PathBuf, PathBuf)> = moves
        .into_iter()
        .map(|m| (PathBuf::from(m.from), PathBuf::from(m.to)))
        .collect();
    for (from, to) in &pairs {
        ensure_within_vaults(from, &state)?;
        ensure_within_vaults(to, &state)?;
    }
    let report = crate::reorganize::apply(&root, &pairs).map_err(|e| format!("{e:#}"))?;
    // All moved (or none): the notes' chats go with them.
    for (from, to) in &pairs {
        chats.moved(&from.to_string_lossy(), &to.to_string_lossy());
    }
    Ok(report)
}

// --- Labels ----------------------------------------------------------------------

/// The frontmatter of every note that has one, keyed by path — the frontend
/// parses the labels out of it, so there is a single parser. Same rule as the
/// editor: first line `---`, ending at the next `---` line.
#[tauri::command(async)]
pub fn read_frontmatters(
    vault: String,
    state: State<'_, AppState>,
) -> Result<std::collections::HashMap<String, String>, String> {
    use std::io::{BufRead, BufReader};
    let root = vault_root(&vault, &state)?;
    let mut out = std::collections::HashMap::new();
    for note in crate::reorganize::walk_notes(&root) {
        let Ok(file) = std::fs::File::open(&note) else { continue };
        let mut lines = BufReader::new(file).lines().map_while(Result::ok);
        if lines.next().is_none_or(|l| l.trim() != "---") {
            continue;
        }
        let mut body = Vec::new();
        // Frontmatter is short; don't read a whole note hunting for a fence.
        for line in lines.take(200) {
            if line.trim() == "---" {
                out.insert(note.to_string_lossy().into_owned(), body.join("\n"));
                break;
            }
            body.push(line);
        }
    }
    Ok(out)
}

fn label_colors_path(root: &Path) -> PathBuf {
    root.join(".reevik").join("labels.json")
}

/// Label colours for this vault, kept in `.reevik/labels.json` so they sync
/// with it; Obsidian ignores dot-folders.
#[tauri::command(async)]
pub fn read_label_colors(
    vault: String,
    state: State<'_, AppState>,
) -> Result<std::collections::HashMap<String, String>, String> {
    let root = vault_root(&vault, &state)?;
    let Ok(text) = std::fs::read_to_string(label_colors_path(&root)) else {
        return Ok(Default::default());
    };
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    Ok(v.get("colors")
        .and_then(|c| serde_json::from_value(c.clone()).ok())
        .unwrap_or_default())
}

#[tauri::command(async)]
pub fn write_label_colors(
    vault: String,
    colors: std::collections::HashMap<String, String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let root = vault_root(&vault, &state)?;
    let path = label_colors_path(&root);
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let body = serde_json::json!({ "colors": colors });
    std::fs::write(&path, serde_json::to_string_pretty(&body).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

/// Puts missing accents back into a selection (⌘⇧D). The editor checks the
/// reply changed nothing but accents before applying it.
#[tauri::command]
pub async fn restore_diacritics(text: String, state: State<'_, AppState>) -> Result<String, String> {
    // Truncating would silently drop the end of the selection, so refuse instead.
    if text.chars().count() > 40_000 {
        return Err("The selection is too long — restore accents a section at a time.".to_string());
    }
    complete_rewrite(&state, llm::DIACRITICS_PROMPT, "", &text).await
}

/// Translates a selection into `language` (⌘⇧T).
#[tauri::command]
pub async fn translate(text: String, language: String, state: State<'_, AppState>) -> Result<String, String> {
    let language = language.trim();
    if language.is_empty() {
        return Err("No target language.".to_string());
    }
    if text.chars().count() > 40_000 {
        return Err("The selection is too long — translate a section at a time.".to_string());
    }
    complete_rewrite(&state, llm::TRANSLATE_PROMPT, &format!("Target language: {language}\n\n"), &text).await
}

// --- Hidden notes -------------------------------------------------------------------

fn hidden_path(root: &Path) -> PathBuf {
    root.join(".reevik").join("hidden.json")
}

/// Notes the author has hidden, as absolute paths. Stored relative to the vault
/// in `.reevik/hidden.json`, since the vault sits at a different path on each Mac.
#[tauri::command(async)]
pub fn read_hidden(vault: String, state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let root = vault_root(&vault, &state)?;
    let Ok(text) = std::fs::read_to_string(hidden_path(&root)) else {
        return Ok(Vec::new());
    };
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    Ok(hidden_entries(&root, &v).into_iter().map(|p| p.to_string_lossy().into_owned()).collect())
}

/// The hidden notes listed in `.reevik/hidden.json`, as absolute paths.
fn hidden_entries(root: &Path, v: &serde_json::Value) -> Vec<PathBuf> {
    v.get("hidden")
        .and_then(|h| h.as_array())
        .into_iter()
        .flatten()
        .filter_map(|p| p.as_str())
        // Relative only: an absolute or `..` entry would point outside the vault.
        .filter(|p| !p.starts_with('/') && !p.split('/').any(|seg| seg == ".."))
        .map(|p| root.join(p))
        .collect()
}

/// The vault's hidden notes (none when the file is missing or unreadable).
fn hidden_notes(root: &Path) -> Vec<PathBuf> {
    std::fs::read_to_string(hidden_path(root))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .map(|v| hidden_entries(root, &v))
        .unwrap_or_default()
}

#[tauri::command(async)]
pub fn write_hidden(vault: String, paths: Vec<String>, state: State<'_, AppState>) -> Result<(), String> {
    let root = vault_root(&vault, &state)?;
    let mut rel: Vec<String> = paths
        .iter()
        .filter_map(|p| Path::new(p).strip_prefix(&root).ok())
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    rel.sort();
    rel.dedup();
    let path = hidden_path(&root);
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let body = serde_json::json!({ "hidden": rel });
    std::fs::write(&path, serde_json::to_string_pretty(&body).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
