//! Fuchs's AI, run by the built-in agent (see `agent`): which provider
//! answers, the settings that pick it, one-shot answers, and the turns of a
//! note's Editorial chat.

use crate::agent::{self, ChatMsg, Tools};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

/// No provider is set up yet: the panels point to Settings › AI.
pub const NO_PROVIDER: &str = "ai-no-provider";

/// What a provider was set to in Settings › AI.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct ProviderSettings {
    pub model: Option<String>,
    pub base_url: Option<String>,
}

/// The AI settings, kept in `settings.json`: the provider to use ("" =
/// automatic, the first one set up) and each provider's model and address.
/// Sign-ins and keys are in the keychain, never here.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AiSettings {
    pub provider: String,
    pub providers: BTreeMap<String, ProviderSettings>,
}

impl AiSettings {
    /// Reads `settings.json`. Files from the Paw versions hold only a Paw
    /// model, and older ones a provider of their own; whatever isn't one of
    /// the agent's providers reads as unset.
    pub fn load(path: &Path) -> Self {
        let mut s: AiSettings = std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        if !agent::is_provider(&s.provider) {
            s.provider.clear();
        }
        s.providers.retain(|id, _| agent::is_provider(id));
        s
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(path, serde_json::to_string_pretty(self).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
    }

    /// Hand every provider's model and address to the agent (at startup).
    pub fn apply(&self) {
        for (id, p) in &self.providers {
            let _ = agent::configure(id.clone(), p.model.clone(), p.base_url.clone());
        }
    }
}

/// The provider to ask: the one picked in Settings, else the first one set
/// up. Checking the keychain never asks for its password.
pub async fn provider(preferred: &str) -> Result<String, String> {
    if agent::is_provider(preferred) {
        return Ok(preferred.to_string());
    }
    agent::store::blocking(agent::first_ready).await.ok_or_else(|| NO_PROVIDER.to_string())
}

/// One question, the whole answer back; `on_text` gets the answer so far.
pub async fn complete(preferred: &str, system: &str, prompt: &str, on_text: impl FnMut(&str)) -> Result<String, String> {
    let provider = provider(preferred).await?;
    let messages = [ChatMsg { role: "user".into(), content: prompt.to_string() }];
    agent::run(&provider, system, &messages, None, &[], Tools::None, None, on_text, |_| {}).await
}

/// One question answered with the provider's own web search; `on_text`
/// gets the answer so far. Providers without one are refused.
pub async fn search(provider: &str, system: &str, prompt: &str, on_text: impl FnMut(&str)) -> Result<String, String> {
    let messages = [ChatMsg { role: "user".into(), content: prompt.to_string() }];
    agent::run(provider, system, &messages, None, &[], Tools::WebSearch, None, on_text, |_| {}).await
}

/// How much of a chat goes back to the model with each turn.
const HISTORY_MESSAGES: usize = 40;
const HISTORY_CHARS: usize = 60_000;

/// The end of a chat, newest last, as much of it as fits.
fn recent(history: &[ChatMsg]) -> Vec<ChatMsg> {
    let mut kept = Vec::new();
    let mut chars = 0;
    for m in history.iter().rev().filter(|m| !m.content.trim().is_empty()).take(HISTORY_MESSAGES) {
        chars += m.content.len();
        if chars > HISTORY_CHARS && !kept.is_empty() {
            break;
        }
        kept.push(ChatMsg { role: if m.role == "assistant" { "assistant".into() } else { "user".into() }, content: m.content.clone() });
    }
    kept.reverse();
    // A conversation starts with the author.
    while kept.first().is_some_and(|m| m.role == "assistant") {
        kept.remove(0);
    }
    kept
}

/// What the agent is told in a turn: the note as it is now, then the
/// author's message.
fn turn_text(note_path: &str, note_text: &str, message: &str) -> String {
    let name = Path::new(note_path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if note_text.trim().is_empty() {
        return format!("(The note `{name}` is empty.)\n\n{message}");
    }
    let snippet: String = note_text.chars().take(crate::llm::MAX_TEXT_CHARS).collect();
    format!("The note `{name}` as it is now:\n\n<note>\n{snippet}\n</note>\n\n{message}")
}

/// One turn of a note's chat: `history` is the conversation so far, `vault`
/// where the agent may read and search, never in `hidden`. The reply streams
/// to `on_text`, what the agent is doing to `on_status`.
#[allow(clippy::too_many_arguments)]
pub async fn chat(
    preferred: &str,
    vault: Option<&Path>,
    hidden: &[std::path::PathBuf],
    note_path: &str,
    note_text: &str,
    history: &[ChatMsg],
    message: &str,
    on_text: impl FnMut(&str),
    on_status: impl FnMut(&str),
) -> Result<String, String> {
    let provider = provider(preferred).await?;
    let mut messages = recent(history);
    messages.push(ChatMsg { role: "user".into(), content: turn_text(note_path, note_text, message) });
    let tools = if vault.is_some() { Tools::Chat } else { Tools::None };
    agent::run(&provider, crate::llm::CHAT_PROMPT, &messages, vault, hidden, tools, None, on_text, on_status).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: &str, content: &str) -> ChatMsg {
        ChatMsg { role: role.into(), content: content.into() }
    }

    #[test]
    fn the_note_goes_along_with_every_turn() {
        let t = turn_text("/v/a.md", "text", "Hi");
        assert!(t.contains("`a.md`") && t.contains("<note>\ntext\n</note>") && t.ends_with("Hi"));
        assert!(turn_text("/v/a.md", "  ", "Hi").contains("is empty"));
    }

    #[test]
    fn the_history_is_the_recent_end_and_starts_with_the_author() {
        let h = vec![msg("assistant", "hello"), msg("user", "a"), msg("assistant", ""), msg("assistant", "b"), msg("user", "c")];
        let r = recent(&h);
        assert_eq!(r.iter().map(|m| m.content.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
        let long: Vec<ChatMsg> = (0..100).map(|i| msg(if i % 2 == 0 { "user" } else { "assistant" }, "x")).collect();
        assert!(recent(&long).len() <= HISTORY_MESSAGES);
    }

    #[test]
    fn old_settings_read_as_unset() {
        let dir = std::env::temp_dir().join(format!("fuchs-ai-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("settings.json");
        std::fs::write(&f, r#"{"model":"copilot/gpt-5"}"#).unwrap();
        let s = AiSettings::load(&f);
        assert!(s.provider.is_empty() && s.providers.is_empty());
        std::fs::write(&f, r#"{"provider":"claude-cli","providers":{"openai":{"model":"gpt-5.5"},"nope":{}}}"#).unwrap();
        let s = AiSettings::load(&f);
        assert!(s.provider.is_empty());
        assert_eq!(s.providers.keys().collect::<Vec<_>>(), ["openai"]);
        let _ = std::fs::remove_dir_all(dir);
    }
}
