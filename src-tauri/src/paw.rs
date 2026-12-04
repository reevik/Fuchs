//! Fuchs's AI runs in Paw (<https://github.com/reevik/Paw>). Paw's background
//! process, its daemon, listens on a Unix socket that only this user can open
//! (`~/.paw/daemon.sock`), one JSON object per line:
//!
//! ```text
//! Fuchs → Paw   {"id": 7, "cmd": "paw_complete", "args": {...}}
//! Paw → Fuchs   {"id": 7, "ok": ...}   or   {"id": 7, "err": "..."}
//! Paw → Fuchs   {"event": "paw:delta", "payload": {...}, "dseq": 1234}
//! ```
//!
//! Paw keeps the sign-ins, keys and model lists; Fuchs only names a model.
//! One-shot actions (review, rephrase, translate…) are `paw_complete` calls
//! that Paw doesn't keep. The Editorial chat is a Paw session per note, kept
//! in `~/.paw/apps/fuchs/<session>`, and Fuchs keeps which note has which
//! session (and the thread it shows) in its own folder, so a note's chat
//! follows it when it's renamed or moved.
//!
//! Nothing is started here: when Paw isn't running, calls fail with
//! [`NOT_RUNNING`] and the panels say so, with a link to Paw.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot};

/// Paw isn't running (or isn't installed): the panels show where to get it.
pub const NOT_RUNNING: &str = "paw-not-running";
/// Paw runs, but is too old to serve Fuchs: it needs an update.
pub const OUTDATED: &str = "paw-outdated";
/// Paw runs, but no provider is connected in it yet.
pub const NO_MODEL: &str = "paw-no-model";

/// Where Paw is: its releases.
pub const PAW_URL: &str = "https://github.com/reevik/Paw/releases/latest";

/// How long one answer may take.
const TURN_TIMEOUT: Duration = Duration::from_secs(600);

/// Chat sessions kept running in Paw at once; the least recently used one
/// closes when another starts (its conversation stays, and comes back).
const LIVE_SESSIONS: usize = 6;

/// The daemon's socket: in `PAW_CONFIG_DIR` when set, else `~/.paw`.
fn socket_path() -> PathBuf {
    let home = std::env::var_os("PAW_CONFIG_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".paw"));
    home.join("daemon.sock")
}

// ---------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------

type Pending = Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>;
type Event = (String, Value);

struct Conn {
    tx: mpsc::UnboundedSender<String>,
    pending: Pending,
    subs: Mutex<Vec<mpsc::UnboundedSender<Event>>>,
    next: AtomicU64,
    closed: AtomicBool,
    /// Changes when Paw's daemon starts again: its session ids mean nothing then.
    instance: Mutex<String>,
}

impl Conn {
    async fn open() -> Result<Arc<Conn>, String> {
        let stream = UnixStream::connect(socket_path()).await.map_err(|_| NOT_RUNNING.to_string())?;
        let (rd, mut wr) = stream.into_split();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let conn = Arc::new(Conn {
            tx,
            pending: Mutex::default(),
            subs: Mutex::default(),
            next: AtomicU64::new(1),
            closed: AtomicBool::new(false),
            instance: Mutex::default(),
        });
        tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                if wr.write_all(line.as_bytes()).await.is_err() || wr.write_all(b"\n").await.is_err() {
                    break;
                }
            }
        });
        let reader = conn.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(rd).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                if let Some(event) = v.get("event").and_then(Value::as_str) {
                    let ev = (event.to_string(), v.get("payload").cloned().unwrap_or(Value::Null));
                    reader.subs.lock().unwrap().retain(|s| s.send(ev.clone()).is_ok());
                } else if let Some(id) = v.get("id").and_then(Value::as_u64) {
                    if let Some(done) = reader.pending.lock().unwrap().remove(&id) {
                        let _ = done.send(match v.get("err") {
                            Some(e) => Err(e.as_str().unwrap_or("Paw failed without saying why").to_string()),
                            None => Ok(v.get("ok").cloned().unwrap_or(Value::Null)),
                        });
                    }
                }
            }
            // Paw went away: whoever waits hears so, and event streams end.
            reader.closed.store(true, Ordering::SeqCst);
            for (_, done) in reader.pending.lock().unwrap().drain() {
                let _ = done.send(Err(NOT_RUNNING.to_string()));
            }
            reader.subs.lock().unwrap().clear();
        });
        let hello = conn.call("daemon_hello", json!({})).await?;
        *conn.instance.lock().unwrap() = hello.get("instance").and_then(Value::as_str).unwrap_or_default().to_string();
        Ok(conn)
    }

    async fn call(&self, cmd: &str, args: Value) -> Result<Value, String> {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (done, wait) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, done);
        if self.tx.send(json!({ "id": id, "cmd": cmd, "args": args }).to_string()).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(NOT_RUNNING.into());
        }
        match wait.await {
            Ok(Err(e)) if e.contains("doesn't run") => Err(OUTDATED.into()),
            Ok(r) => r,
            Err(_) => Err(NOT_RUNNING.into()),
        }
    }

    /// Every event from now on, until the connection closes.
    fn subscribe(&self) -> mpsc::UnboundedReceiver<Event> {
        let (tx, rx) = mpsc::unbounded_channel();
        self.subs.lock().unwrap().push(tx);
        rx
    }

    fn instance(&self) -> String {
        self.instance.lock().unwrap().clone()
    }
}

// ---------------------------------------------------------------------------
// Paw: models, one-shot answers, chats
// ---------------------------------------------------------------------------

/// A note's chat session running in Paw.
struct Live {
    proc: u64,
    instance: String,
    model: String,
    /// The note as the session last saw it (a hash): sent again only when it changed.
    seen: Option<u64>,
    used: Instant,
}

pub struct Paw {
    conn: tokio::sync::Mutex<Option<Arc<Conn>>>,
    live: tokio::sync::Mutex<HashMap<String, Live>>,
    pub chats: ChatStore,
    streams: AtomicU64,
}

impl Paw {
    pub fn new(config_dir: &Path) -> Self {
        Self {
            conn: Default::default(),
            live: Default::default(),
            chats: ChatStore::new(config_dir.join("chats")),
            streams: AtomicU64::new(1),
        }
    }

    /// The open connection, or a new one.
    async fn conn(&self) -> Result<Arc<Conn>, String> {
        let mut guard = self.conn.lock().await;
        if let Some(c) = guard.as_ref().filter(|c| !c.closed.load(Ordering::SeqCst)) {
            return Ok(c.clone());
        }
        let c = Conn::open().await?;
        *guard = Some(c.clone());
        Ok(c)
    }

    pub async fn call(&self, cmd: &str, args: Value) -> Result<Value, String> {
        self.conn().await?.call(cmd, args).await
    }

    /// Paw's providers (connected or not) and their models, and Paw's default.
    pub async fn models(&self, rescan: bool) -> Result<Value, String> {
        self.call("paw_models", json!({ "rescan": rescan })).await
    }

    /// The provider and model to use: Fuchs's choice (`provider/model`), else
    /// Paw's default, else the first model of the first connected provider.
    pub async fn pick(&self, chosen: &str) -> Result<(String, String), String> {
        let chosen = chosen.trim();
        let full = if chosen.contains('/') {
            chosen.to_string()
        } else {
            let m = self.models(false).await?;
            let default = m.get("default").and_then(Value::as_str).filter(|d| d.contains('/')).map(String::from);
            let first = || {
                m.get("providers")?.as_array()?.iter().filter(|p| p["connected"] == true).find_map(|p| {
                    let model = p.get("models")?.as_array()?.first()?.as_str()?;
                    Some(format!("{}/{model}", p.get("id")?.as_str()?))
                })
            };
            default.or_else(first).ok_or_else(|| NO_MODEL.to_string())?
        };
        let (provider, model) = full.split_once('/').ok_or_else(|| NO_MODEL.to_string())?;
        Ok((provider.to_string(), model.to_string()))
    }

    /// One question, the whole answer back; `on_text` gets the answer so far
    /// as it's written. Paw keeps nothing of it.
    pub async fn complete(
        &self,
        model: &str,
        system: &str,
        prompt: &str,
        max_tokens: Option<u32>,
        mut on_text: impl FnMut(&str),
    ) -> Result<String, String> {
        let (provider, model) = self.pick(model).await?;
        let conn = self.conn().await?;
        let stream = format!("fuchs-{}-{}", std::process::id(), self.streams.fetch_add(1, Ordering::SeqCst));
        let mut events = conn.subscribe();
        let opts = json!({
            "provider": provider,
            "model": model,
            "system": system,
            "prompt": prompt,
            "max_tokens": max_tokens,
            "stream": stream,
        });
        let call = conn.call("paw_complete", json!({ "opts": opts }));
        tokio::pin!(call);
        let deadline = tokio::time::sleep(TURN_TIMEOUT);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                reply = &mut call => {
                    return reply.and_then(|v| v.as_str().map(String::from).ok_or_else(|| "Paw sent no answer.".to_string()));
                }
                Some((event, p)) = events.recv() => {
                    if event == "paw:complete" && p["stream"] == stream.as_str() {
                        on_text(p["text"].as_str().unwrap_or_default());
                    }
                }
                _ = &mut deadline => return Err(format!("{model} took too long to answer.")),
            }
        }
    }

    /// One turn of a note's chat: its session in Paw is started (or continued)
    /// as needed, the note goes along when it changed since the session last
    /// saw it, and `on_text` gets the reply so far as it's written.
    pub async fn chat(
        &self,
        model: &str,
        note_path: &str,
        note_text: &str,
        message: &str,
        mut on_text: impl FnMut(&str),
    ) -> Result<String, String> {
        let (provider, model) = self.pick(model).await?;
        let full = format!("{provider}/{model}");
        let session = self.chats.session_for(note_path)?;
        let hash = hash_of(note_text);
        let conn = self.conn().await?;

        // A session from before Paw started again, or on another model, starts anew.
        for attempt in 0..2 {
            let (proc, seen) = self.live_session(&conn, &session, &provider, &model, &full, note_path).await?;
            let text = turn_text(note_path, note_text, (seen != Some(hash)).then_some(note_text), message);
            let mut events = conn.subscribe();
            if let Err(e) = conn.call("paw_agent_send", json!({ "id": proc, "text": text })).await {
                self.live.lock().await.remove(&session);
                if attempt == 0 && e != NOT_RUNNING && e != OUTDATED {
                    continue;
                }
                return Err(e);
            }
            if let Some(l) = self.live.lock().await.get_mut(&session) {
                l.seen = Some(hash);
            }
            return wait_for_turn(&mut events, proc, &mut on_text).await;
        }
        Err("Paw couldn't continue this note's chat.".into())
    }

    /// The note's running session (started when there's none), and what it has seen.
    async fn live_session(
        &self,
        conn: &Conn,
        session: &str,
        provider: &str,
        model: &str,
        full: &str,
        note_path: &str,
    ) -> Result<(u64, Option<u64>), String> {
        let instance = conn.instance();
        {
            let mut live = self.live.lock().await;
            if let Some(l) = live.get_mut(session) {
                if l.instance == instance && l.model == full {
                    l.used = Instant::now();
                    return Ok((l.proc, l.seen));
                }
            }
            // Another model, or an old daemon's: let it go.
            if let Some(old) = live.remove(session) {
                if old.instance == instance {
                    let _ = conn.call("paw_agent_close", json!({ "id": old.proc })).await;
                }
            }
            // Room for one more.
            while live.len() >= LIVE_SESSIONS {
                let Some(oldest) = live.iter().min_by_key(|(_, l)| l.used).map(|(k, _)| k.clone()) else { break };
                if let Some(old) = live.remove(&oldest) {
                    if old.instance == instance {
                        let _ = conn.call("paw_agent_close", json!({ "id": old.proc })).await;
                    }
                }
            }
        }
        let name = Path::new(note_path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let cwd = Path::new(note_path).parent().filter(|p| p.is_dir()).map(Path::to_path_buf).unwrap_or_else(std::env::temp_dir);
        let opts = json!({
            "name": format!("Fuchs · {name}"),
            "provider": provider,
            "model": model,
            "cwd": cwd.to_string_lossy(),
            "approval": "plan",
            "app": "fuchs",
            "paw_session": session,
            "session": self.chats.conversation(session),
            "system": crate::llm::CHAT_PROMPT,
            "tools": [],
        });
        let reply = conn.call("paw_agent_start", json!({ "opts": opts })).await?;
        let proc = reply.get("id").and_then(Value::as_u64).ok_or("Paw didn't start the chat.")?;
        if let Some(conversation) = reply.get("session").and_then(Value::as_str) {
            self.chats.set_conversation(session, conversation);
        }
        self.live.lock().await.insert(
            session.to_string(),
            Live { proc, instance, model: full.to_string(), seen: None, used: Instant::now() },
        );
        Ok((proc, None))
    }

    /// Forget a note's chat: its session in Paw closes, its thread goes.
    pub async fn forget_chat(&self, note_path: &str) {
        let Some(session) = self.chats.remove(note_path) else { return };
        self.close_session(&session).await;
        // Paw kept its conversation in the folder it keeps for Fuchs.
        if let Some(dir) = paw_app_dir(&session) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    async fn close_session(&self, session: &str) {
        let Some(old) = self.live.lock().await.remove(session) else { return };
        if let Some(conn) = self.conn.lock().await.clone() {
            if !conn.closed.load(Ordering::SeqCst) && conn.instance() == old.instance {
                let _ = conn.call("paw_agent_close", json!({ "id": old.proc })).await;
            }
        }
    }

    /// The model changed: running chats close, and come back on the new one.
    pub async fn close_all(&self) {
        let sessions: Vec<String> = self.live.lock().await.keys().cloned().collect();
        for s in sessions {
            self.close_session(&s).await;
        }
    }
}

/// Paw's folder for one of Fuchs's sessions.
fn paw_app_dir(session: &str) -> Option<PathBuf> {
    if !valid_id(session) {
        return None;
    }
    let home = std::env::var_os("PAW_CONFIG_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".paw")))?;
    Some(home.join("apps").join("fuchs").join(session))
}

fn hash_of(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}

/// What the session is told in a turn: the note when it changed, then the
/// author's message.
fn turn_text(note_path: &str, note_text: &str, changed: Option<&str>, message: &str) -> String {
    let name = Path::new(note_path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    match changed {
        Some(_) if note_text.trim().is_empty() => format!("(The note `{name}` is empty now.)\n\n{message}"),
        Some(text) => {
            let snippet: String = text.chars().take(crate::llm::MAX_TEXT_CHARS).collect();
            format!("The note `{name}` as it is now:\n\n<note>\n{snippet}\n</note>\n\n{message}")
        }
        None => message.to_string(),
    }
}

/// Waits for the end of a turn of session `proc`: its answer, or what went wrong.
async fn wait_for_turn(events: &mut mpsc::UnboundedReceiver<Event>, proc: u64, on_text: &mut impl FnMut(&str)) -> Result<String, String> {
    let deadline = tokio::time::sleep(TURN_TIMEOUT);
    tokio::pin!(deadline);
    let mut said = String::new();
    let mut error: Option<String> = None;
    loop {
        let (event, p) = tokio::select! {
            e = events.recv() => match e {
                Some(e) => e,
                None => return Err(NOT_RUNNING.into()),
            },
            _ = &mut deadline => return Err("The reply took too long.".into()),
        };
        if p.get("id").and_then(Value::as_u64) != Some(proc) {
            continue;
        }
        match event.as_str() {
            "paw:delta" => {
                let partial = p["text"].as_str().unwrap_or_default();
                // An empty delta clears the preview once the text is final.
                if !partial.is_empty() {
                    on_text(&format!("{said}{partial}"));
                }
            }
            "agent:output" => {
                let text = p["text"].as_str().unwrap_or_default();
                if p["stream"] == "stderr" {
                    if let Some(e) = text.strip_prefix("✗ ") {
                        error = Some(e.trim().to_string());
                    }
                    continue;
                }
                let Ok(line) = serde_json::from_str::<Value>(text) else { continue };
                match line["type"].as_str() {
                    Some("assistant") => {
                        for block in line["message"]["content"].as_array().into_iter().flatten() {
                            if block["type"] == "text" {
                                if !said.is_empty() {
                                    said.push_str("\n\n");
                                }
                                said.push_str(block["text"].as_str().unwrap_or_default());
                            }
                        }
                        on_text(&said);
                    }
                    Some("result") => {
                        if line["is_error"] == true {
                            return Err(error.unwrap_or_else(|| "The request failed before it finished.".into()));
                        }
                        let result = line["result"].as_str().filter(|r| !r.trim().is_empty()).map(String::from);
                        return Ok(result.unwrap_or(said));
                    }
                    _ => {}
                }
            }
            "agent:status" if p["status"] != "running" => {
                return Err(error.unwrap_or_else(|| "The chat's session in Paw ended.".into()));
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Which note has which chat
// ---------------------------------------------------------------------------

/// Session ids Paw takes for a folder name.
fn valid_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn new_id() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    format!("note-{:016x}", h.finish())
}

/// In Fuchs's folder: `chats/index.json` maps each note (its path) to its
/// session; `chats/<session>.json` keeps the session's conversation id in
/// Paw and the thread the panel shows.
pub struct ChatStore {
    dir: PathBuf,
    lock: Mutex<()>,
}

impl ChatStore {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir, lock: Mutex::new(()) }
    }

    fn index(&self) -> HashMap<String, String> {
        std::fs::read_to_string(self.dir.join("index.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| serde_json::from_value(v.get("notes")?.clone()).ok())
            .unwrap_or_default()
    }

    fn save_index(&self, index: &HashMap<String, String>) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        write_atomic(&self.dir.join("index.json"), &json!({ "notes": index }))
    }

    fn file(&self, session: &str) -> Option<PathBuf> {
        valid_id(session).then(|| self.dir.join(format!("{session}.json")))
    }

    fn read(&self, session: &str) -> Value {
        self.file(session)
            .and_then(|f| std::fs::read_to_string(f).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_else(|| json!({}))
    }

    fn write(&self, session: &str, v: &Value) -> Result<(), String> {
        let f = self.file(session).ok_or("Not a valid chat id")?;
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        write_atomic(&f, v)
    }

    /// The note's session, made when it has none yet.
    pub fn session_for(&self, note: &str) -> Result<String, String> {
        let _g = self.lock.lock().unwrap();
        let mut index = self.index();
        if let Some(s) = index.get(note).filter(|s| valid_id(s)) {
            return Ok(s.clone());
        }
        let s = new_id();
        index.insert(note.to_string(), s.clone());
        self.save_index(&index)?;
        Ok(s)
    }

    fn conversation(&self, session: &str) -> Option<String> {
        let _g = self.lock.lock().unwrap();
        self.read(session).get("conversation").and_then(Value::as_str).map(String::from)
    }

    fn set_conversation(&self, session: &str, conversation: &str) {
        let _g = self.lock.lock().unwrap();
        let mut v = self.read(session);
        v["conversation"] = json!(conversation);
        let _ = self.write(session, &v);
    }

    /// The thread the panel shows for a note (none yet: empty).
    pub fn thread(&self, note: &str) -> Vec<Value> {
        let _g = self.lock.lock().unwrap();
        let Some(session) = self.index().get(note).cloned() else { return vec![] };
        self.read(&session).get("messages").and_then(Value::as_array).cloned().unwrap_or_default()
    }

    pub fn save_thread(&self, note: &str, messages: Vec<Value>) -> Result<(), String> {
        if messages.is_empty() && !self.index().contains_key(note) {
            return Ok(());
        }
        let session = self.session_for(note)?;
        let _g = self.lock.lock().unwrap();
        let mut v = self.read(&session);
        v["messages"] = Value::Array(messages);
        self.write(&session, &v)
    }

    /// Drop a note's chat; answers its session.
    fn remove(&self, note: &str) -> Option<String> {
        let _g = self.lock.lock().unwrap();
        let mut index = self.index();
        let session = index.remove(note)?;
        let _ = self.save_index(&index);
        if let Some(f) = self.file(&session) {
            let _ = std::fs::remove_file(f);
        }
        Some(session)
    }

    /// A note or folder moved: its chats go with it.
    pub fn moved(&self, from: &str, to: &str) {
        let _g = self.lock.lock().unwrap();
        let mut index = self.index();
        let keys: Vec<String> = index.keys().filter(|k| under(k, from)).cloned().collect();
        if keys.is_empty() {
            return;
        }
        for k in keys {
            if let Some(s) = index.remove(&k) {
                index.insert(format!("{to}{}", &k[from.len()..]), s);
            }
        }
        let _ = self.save_index(&index);
    }

    /// The notes at or under `path` (a deleted note or folder).
    pub fn notes_under(&self, path: &str) -> Vec<String> {
        self.index().into_keys().filter(|k| under(k, path)).collect()
    }
}

/// `path` is `root`, or inside the folder `root`.
fn under(path: &str, root: &str) -> bool {
    path == root || path.strip_prefix(root).is_some_and(|rest| rest.starts_with('/'))
}

fn write_atomic(path: &Path, v: &Value) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(v).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (ChatStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("fuchs-chats-{}", new_id()));
        (ChatStore::new(dir.clone()), dir)
    }

    #[test]
    fn a_note_keeps_its_session_and_thread() {
        let (s, dir) = store();
        let a = s.session_for("/v/a.md").unwrap();
        assert!(valid_id(&a));
        assert_eq!(s.session_for("/v/a.md").unwrap(), a);
        assert_ne!(s.session_for("/v/b.md").unwrap(), a);
        s.save_thread("/v/a.md", vec![json!({ "role": "user", "content": "hi" })]).unwrap();
        s.set_conversation(&a, "abcdef12-3456");
        assert_eq!(s.thread("/v/a.md").len(), 1);
        assert_eq!(s.conversation(&a).as_deref(), Some("abcdef12-3456"));
        // Saving the thread keeps the conversation.
        s.save_thread("/v/a.md", vec![]).unwrap();
        assert_eq!(s.conversation(&a).as_deref(), Some("abcdef12-3456"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_empty_thread_makes_no_session() {
        let (s, dir) = store();
        s.save_thread("/v/a.md", vec![]).unwrap();
        assert!(s.index().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn chats_follow_their_notes() {
        let (s, dir) = store();
        let a = s.session_for("/v/dir/a.md").unwrap();
        let b = s.session_for("/v/dir-2/b.md").unwrap();
        s.moved("/v/dir", "/v/new");
        let index = s.index();
        assert_eq!(index.get("/v/new/a.md"), Some(&a));
        // A folder whose name only starts the same stays.
        assert_eq!(index.get("/v/dir-2/b.md"), Some(&b));
        s.moved("/v/new/a.md", "/v/new/c.md");
        assert_eq!(s.index().get("/v/new/c.md"), Some(&a));
        assert_eq!(s.notes_under("/v/new"), vec!["/v/new/c.md".to_string()]);
        assert_eq!(s.remove("/v/new/c.md"), Some(a));
        assert!(s.thread("/v/new/c.md").is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_note_goes_along_only_when_it_changed() {
        assert_eq!(turn_text("/v/a.md", "text", None, "Hi"), "Hi");
        let t = turn_text("/v/a.md", "text", Some("text"), "Hi");
        assert!(t.contains("`a.md`") && t.contains("<note>\ntext\n</note>") && t.ends_with("Hi"));
        assert!(turn_text("/v/a.md", "  ", Some("  "), "Hi").contains("is empty now"));
    }
}
