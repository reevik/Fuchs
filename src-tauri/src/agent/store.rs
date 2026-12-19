//! Where the AI sign-ins and keys live: one keychain service (the one the
//! Anthropic API key has always used), an account per item. The account
//! names shown next to sign-ins (an email, a GitHub login) are not secret and
//! live in `signins.json` in the app's config folder, so showing them never reads the
//! keychain.
//!
//! Reading an item's secret is what makes macOS ask for the keychain password
//! (again after every rebuild of a dev build, whose signature changes). So:
//! - status ("signed in?", "key saved?") only checks that an item exists, by
//!   its attributes, which never asks;
//! - a secret is read only when a request needs it, and then kept in memory
//!   for the rest of the run, so each item asks at most once per launch.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

const SERVICE: &str = "com.reevik.markdown-editor";

/// Secrets read (or written) during this run.
static CACHE: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

fn entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, account).map_err(|e| e.to_string())
}

/// Does the item `account` exist? Never asks for the keychain password.
#[cfg(target_os = "macos")]
fn exists(account: &str) -> bool {
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service(SERVICE)
        .account(account)
        .load_attributes(true)
        .limit(Limit::Max(1))
        .search()
        .is_ok_and(|r| !r.is_empty())
}

/// Elsewhere an unlocked keyring answers without asking.
#[cfg(not(target_os = "macos"))]
fn exists(account: &str) -> bool {
    entry(account).ok().and_then(|e| e.get_password().ok()).is_some_and(|s| !s.is_empty())
}

/// Is the item `account` saved? Never asks (see the module comment).
pub fn has(account: &str) -> bool {
    CACHE.lock().unwrap().contains_key(account) || exists(account)
}

/// The item `account`'s secret, or None when there is none (or it can't be
/// read). Asks for the keychain password at most once per item and launch.
pub fn get(account: &str) -> Option<String> {
    if let Some(v) = CACHE.lock().unwrap().get(account) {
        return Some(v.clone());
    }
    // No item: say so without touching its secret (no prompt).
    if !exists(account) {
        return None;
    }
    let v = entry(account).ok()?.get_password().ok().filter(|s| !s.is_empty())?;
    CACHE.lock().unwrap().insert(account.to_string(), v.clone());
    Some(v)
}

pub fn set(account: &str, value: &str) -> Result<(), String> {
    entry(account)?.set_password(value).map_err(|e| format!("Couldn't save to the keychain: {e}"))?;
    CACHE.lock().unwrap().insert(account.to_string(), value.to_string());
    Ok(())
}

/// Removing an item that isn't there succeeds.
pub fn delete(account: &str) -> Result<(), String> {
    CACHE.lock().unwrap().remove(account);
    match entry(account)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("Couldn't remove it from the keychain: {e}")),
    }
}

/// A provider's API key item.
pub fn key_account(provider: &str) -> String {
    format!("{provider}-api-key")
}

/// The app's config folder, set at startup.
static DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

pub fn set_dir(dir: std::path::PathBuf) {
    let _ = DIR.set(dir);
}

fn notes_path() -> Option<std::path::PathBuf> {
    DIR.get().map(|d| d.join("signins.json"))
}

/// A sign-in's account name, kept outside the keychain.
pub fn note(key: &str) -> Option<String> {
    let text = std::fs::read_to_string(notes_path()?).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v.get(key)?.as_str().filter(|s| !s.is_empty()).map(String::from)
}

/// Keep (or with None, forget) a sign-in's account name.
pub fn set_note(key: &str, value: Option<&str>) {
    let Some(path) = notes_path() else { return };
    let mut v: serde_json::Map<String, serde_json::Value> =
        std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    match value.filter(|s| !s.is_empty()) {
        Some(x) => v.insert(key.to_string(), x.into()),
        None => v.remove(key),
    };
    if let Ok(text) = serde_json::to_string_pretty(&v) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(&path, text);
    }
}

/// Keychain calls block: run them off the async threads.
pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(f).await.expect("keychain task")
}
