//! Each note's Editorial chat and its notes (comments on passages), kept in
//! Fuchs's config folder and following the note when it's renamed or moved.
//! The chat's thread is also what the agent is given as the conversation so far.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Chat ids, which name files.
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
/// chat; `chats/<id>.json` keeps the thread the panel shows, which is also
/// the conversation the agent is given.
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

    /// A note's comments, as the Notes panel keeps them (none yet: empty).
    pub fn comments(&self, note: &str) -> Vec<Value> {
        let _g = self.lock.lock().unwrap();
        let Some(session) = self.index().get(note).cloned() else { return vec![] };
        self.read(&session).get("comments").and_then(Value::as_array).cloned().unwrap_or_default()
    }

    pub fn save_comments(&self, note: &str, comments: Vec<Value>) -> Result<(), String> {
        if comments.is_empty() && !self.index().contains_key(note) {
            return Ok(());
        }
        let session = self.session_for(note)?;
        let _g = self.lock.lock().unwrap();
        let mut v = self.read(&session);
        v["comments"] = Value::Array(comments);
        self.write(&session, &v)
    }

    /// Drop everything kept for a note (it was deleted); answers its id.
    pub fn remove(&self, note: &str) -> Option<String> {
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
        assert_eq!(s.thread("/v/a.md").len(), 1);
        s.save_thread("/v/a.md", vec![]).unwrap();
        assert!(s.thread("/v/a.md").is_empty());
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
    fn comments_live_beside_the_chat() {
        let (s, dir) = store();
        s.save_thread("/v/a.md", vec![json!({ "role": "user", "content": "hi" })]).unwrap();
        s.save_comments("/v/a.md", vec![json!({ "id": "c1", "quote": "x" })]).unwrap();
        // Clearing the chat keeps the comments.
        s.save_thread("/v/a.md", vec![]).unwrap();
        assert_eq!(s.comments("/v/a.md").len(), 1);
        s.moved("/v/a.md", "/v/b.md");
        assert_eq!(s.comments("/v/b.md").len(), 1);
        assert!(s.comments("/v/a.md").is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}