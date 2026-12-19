//! Fuchs's built-in AI agent (as in Rust ADE and Paw): Rig talks to the
//! model, Rig's read, search and list tools let it look through the vault,
//! and the MCP servers in `mcp_servers.json` add their tools. No other app
//! has to run.
//!
//! Providers and how each is signed in to:
//! - `anthropic`: an Anthropic API key (the keychain item the IDE always used).
//! - `claude`: Claude Pro/Max, claude.ai's OAuth in the browser (see `claude`).
//! - `chatgpt`: ChatGPT Plus/Pro, OpenAI's OAuth in the browser (see `chatgpt`).
//! - `copilot`: GitHub Copilot, GitHub's device flow (see `copilot`).
//! - `openrouter`: OpenRouter's OAuth PKCE in the browser, or a pasted key.
//! - `openai`: an OpenAI API key.
//! - `compatible`: any OpenAI-compatible server (Ollama, LM Studio, vLLM…)
//!   at a base URL, with an optional key.

pub mod chatgpt;
pub mod claude;
pub mod mcp;
pub mod copilot;
pub mod oauth;
pub mod openrouter;
pub mod store;
pub mod vault;

use rig_agent::agent::MultiTurnStreamItem;
use rig_agent::streaming::{Item, StreamEvent};
use rig_agent::AgentBuilder;
use rig_core::message::{AssistantContent, Message};
use rig_core::operation::Completion;
use rig_core::DynModel;
use rig_tools::workspace::Workspace;
use rig_tools::{List, Read, Search, Seen};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tauri::Emitter;
use tauri_plugin_opener::OpenerExt;

/// One message of a conversation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMsg {
    pub role: String,
    pub content: String,
}

static HTTP: LazyLock<reqwest::Client> = LazyLock::new(reqwest::Client::new);

/// The HTTP client the sign-ins share.
pub(crate) fn client() -> &'static reqwest::Client {
    &HTTP
}

/// A device-flow code to enter, and where.
#[derive(Debug, Clone, Serialize)]
pub struct DeviceCode {
    pub uri: String,
    pub code: String,
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

/// Every provider, in the order "Automatic" tries them.
pub const PROVIDERS: &[&str] = &["anthropic", "claude", "chatgpt", copilot::PROVIDER, openrouter::PROVIDER, "openai", "compatible"];

pub const ANTHROPIC_MODELS: &[&str] = &["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"];
const OPENAI_DEFAULT: &str = "gpt-5.5";

pub fn is_provider(id: &str) -> bool {
    PROVIDERS.contains(&id)
}

pub fn label(id: &str) -> &'static str {
    match id {
        "anthropic" => "Anthropic API",
        "claude" => "Claude Pro/Max",
        "chatgpt" => "ChatGPT Plus/Pro",
        "copilot" => "GitHub Copilot",
        "openrouter" => "OpenRouter",
        "openai" => "OpenAI API",
        "compatible" => "OpenAI-compatible",
        _ => "AI provider",
    }
}

/// How a provider is signed in to: "oauth" (browser), "device" (a code),
/// "oauth+key" (browser or a pasted key), "key", "url" (base URL + optional key).
fn kind(id: &str) -> &'static str {
    match id {
        "claude" | "chatgpt" => "oauth",
        "copilot" => "device",
        "openrouter" => "oauth+key",
        "compatible" => "url",
        _ => "key",
    }
}

/// What the frontend set for a provider (it persists them and re-applies
/// them on startup).
#[derive(Default, Clone)]
struct ProviderConfig {
    model: Option<String>,
    base_url: Option<String>,
}

static CONFIG: LazyLock<Mutex<HashMap<String, ProviderConfig>>> = LazyLock::new(Default::default);

fn config(id: &str) -> ProviderConfig {
    CONFIG.lock().unwrap().get(id).cloned().unwrap_or_default()
}

fn nonempty(s: Option<String>) -> Option<String> {
    s.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Is the provider signed in (or has a key, or an address)? Reads the keychain.
pub fn ready(id: &str) -> bool {
    match id {
        "claude" => claude::status().0,
        "chatgpt" => chatgpt::status().0,
        "copilot" => copilot::status().0,
        "compatible" => config(id).base_url.is_some(),
        p => store::has(&store::key_account(p)),
    }
}

/// The first ready provider, in `PROVIDERS` order.
pub fn first_ready() -> Option<String> {
    PROVIDERS.iter().find(|p| ready(p)).map(|p| p.to_string())
}

/// The model a provider uses: the one picked for it, else its default.
pub fn model_for(id: &str) -> String {
    if let Some(m) = config(id).model {
        return m;
    }
    match id {
        "anthropic" | "claude" => ANTHROPIC_MODELS[0].to_string(),
        "chatgpt" => chatgpt::default_model(),
        "copilot" => copilot::MODELS[0].to_string(),
        "openrouter" => openrouter::DEFAULT_MODEL.to_string(),
        "openai" => OPENAI_DEFAULT.to_string(),
        _ => String::new(),
    }
}

fn compatible_model(base_url: &str, key: Option<&str>, model: &str) -> DynModel<Completion> {
    use rig_core::providers::openai::wire::{Auth, OPENAI};
    use rig_core::providers::openai::{OpenAIConfig, Route};
    OpenAIConfig::with_key(&OPENAI, key.unwrap_or_default())
        .with_base_url(base_url.trim().trim_end_matches('/'))
        .with_auth(Auth::OptionalBearer)
        .with_route(Route::Chat)
        .client()
        .completion(model)
        .into()
}

/// The providers that search the web themselves, with a tool they host.
pub fn searches_web(id: &str) -> bool {
    matches!(id, "anthropic" | "claude" | "openai" | "chatgpt" | "openrouter")
}

/// The provider's hosted web search, as a tool to send with the request.
/// OpenRouter has none to send: its `:online` models search instead.
fn web_search_tool(id: &str) -> Option<rig_core::completion::ProviderToolDefinition> {
    use rig_core::completion::ProviderToolDefinition;
    match id {
        "anthropic" | "claude" => Some(
            ProviderToolDefinition::new("web_search_20250305")
                .with_config("name", Value::from("web_search"))
                .with_config("max_uses", Value::from(8)),
        ),
        "openai" | "chatgpt" => Some(ProviderToolDefinition::new("web_search")),
        _ => None,
    }
}

/// The provider's model, with web search when `web` (OpenRouter's `:online`
/// variant of it), ready to call, and its name.
async fn connect_to(id: &str, web: bool) -> Result<(DynModel<Completion>, String), String> {
    let mut model = model_for(id);
    if web && id == openrouter::PROVIDER && !model.ends_with(":online") && !model.is_empty() {
        model.push_str(":online");
    }
    if model.is_empty() {
        return Err(format!("Pick a model for {} in Settings › AI.", label(id)));
    }
    let key = {
        let account = store::key_account(id);
        store::blocking(move || store::get(&account)).await
    };
    let handle = match id {
        "anthropic" => {
            use rig_core::providers::anthropic::AnthropicConfig;
            let key = key.ok_or("No Anthropic API key yet. Add one in Settings › AI.")?;
            AnthropicConfig::new(key).client().completion(&model).into()
        }
        "claude" => {
            if !store::blocking(|| claude::status().0).await {
                return Err(claude::NOT_SIGNED_IN.into());
            }
            claude::model(&model)
        }
        "chatgpt" => {
            if !store::blocking(|| chatgpt::status().0).await {
                return Err(chatgpt::NOT_SIGNED_IN.into());
            }
            chatgpt::model(&model)
        }
        "copilot" => copilot::model(&model).await?,
        "openrouter" => openrouter::model(&key.ok_or(openrouter::NO_KEY)?, &model),
        "openai" => {
            use rig_core::providers::openai::{wire::OPENAI, OpenAIConfig};
            let key = key.ok_or("No OpenAI API key yet. Add one in Settings › AI.")?;
            OpenAIConfig::with_key(&OPENAI, key).client().completion(&model).into()
        }
        "compatible" => {
            let base = config(id).base_url.ok_or("The OpenAI-compatible provider has no address. Set its base URL in Settings › AI.")?;
            compatible_model(&base, key.as_deref(), &model)
        }
        other => return Err(format!("Unknown AI provider “{other}”.")),
    };
    Ok((handle, model))
}

// ---------------------------------------------------------------------------
// Running a prompt
// ---------------------------------------------------------------------------

/// The longest an agent run may go on for, and a one-shot answer.
const AGENT_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Model calls in one agent run.
const MAX_TURNS: usize = 60;

/// Which tools a run gets.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Tools {
    /// None: a one-shot answer.
    None,
    /// Read, search and list in the vault, and the MCP tools their servers
    /// mark read-only: research without changing anything.
    #[allow(dead_code)]
    ReadOnly,
    /// Read, search and list in the vault, and every MCP tool: the Editorial
    /// chat. Its edits to the note go through Fuchs's edit blocks, never files.
    Chat,
    /// The provider's own web search (see [`searches_web`]), nothing else:
    /// finding references.
    WebSearch,
}

/// Prompt caching, for every provider: a cached start costs a fraction of
/// fresh input, and an agent run resends the conversation on every call.
fn prompt_caching() -> rig_core::completion::GenerationOptions {
    use rig_core::completion::{CacheRetention, GenerationOptions, OnUnsupported};
    GenerationOptions::default().cache(CacheRetention::Short).on_unsupported(OnUnsupported::Ignore)
}

/// How long a Claude reply may be (streamed, so a large limit is safe).
fn anthropic_max_tokens(model: &str) -> u64 {
    let m = model.to_ascii_lowercase();
    if m.contains("claude-3") {
        8_192
    } else if m.contains("opus-4-0") || m.contains("opus-4-1") || m.contains("opus-4-2025") {
        32_000
    } else {
        64_000
    }
}

/// The conversation as Rig's history, and the last user turn as the prompt.
fn split(messages: &[ChatMsg]) -> (Vec<Message>, String) {
    let mut history: Vec<Message> = messages
        .iter()
        .map(|m| if m.role == "assistant" { Message::assistant(m.content.clone()) } else { Message::user(m.content.clone()) })
        .collect();
    let prompt = match messages.last() {
        Some(m) if m.role != "assistant" => {
            history.pop();
            m.content.clone()
        }
        _ => "Continue.".to_string(),
    };
    (history, prompt)
}

/// What the activity line says while a tool runs.
fn verb(tool: &str) -> String {
    match tool {
        "read" => "Reading notes".into(),
        "search" => "Searching the vault".into(),
        "list" => "Looking through the vault".into(),
        _ => match mcp::server_of(tool) {
            Some(server) => format!("Using {server}"),
            None => "Working".into(),
        },
    }
}

/// One prompt to `provider`, with `system` as its instructions and
/// `messages` as the conversation. The reply streams to `on_text` (the text
/// so far); tool activity goes to `on_status`. File tools work in `root`
/// (the vault) and can't reach outside it, nor the notes in `hidden`.
/// `cancel` stops it: what was said so far comes back.
#[allow(clippy::too_many_arguments)]
pub async fn run(
    provider: &str,
    system: &str,
    messages: &[ChatMsg],
    root: Option<&Path>,
    hidden: &[PathBuf],
    tools: Tools,
    cancel: Option<&AtomicBool>,
    mut on_text: impl FnMut(&str),
    mut on_status: impl FnMut(&str),
) -> Result<String, String> {
    use futures::StreamExt;
    let web = tools == Tools::WebSearch;
    if web && !searches_web(provider) {
        return Err(format!("{} can't search the web.", label(provider)));
    }
    let (model, model_name) = connect_to(provider, web).await?;
    let mut b = AgentBuilder::new(model).name("Fuchs Agent").preamble(system).options(prompt_caching());
    if matches!(provider, "anthropic" | "claude") {
        b = b.max_tokens(anthropic_max_tokens(&model_name));
    }
    if let Some(search) = web.then(|| web_search_tool(provider)).flatten() {
        b = b.provider_tool(search);
    }
    let root: Option<PathBuf> = root.map(Path::to_path_buf);
    if let (Some(dir), true) = (&root, matches!(tools, Tools::ReadOnly | Tools::Chat)) {
        // Reading stays inside the vault, and away from hidden notes.
        let ws: Arc<dyn Workspace> = Arc::new(vault::VaultFiles::new(dir, hidden));
        let base = Some(dir.clone());
        b = b.tool(Read { workspace: ws.clone(), base: base.clone(), confine: true, seen: Seen::default() });
        b = b.tool(Search { workspace: ws.clone(), base: base.clone(), confine: true });
        b = b.tool(List { workspace: ws, base, confine: true });
    }
    // The MCP servers' tools (Settings › MCP Servers keeps the list);
    // a read-only run gets only the tools their servers mark read-only.
    if matches!(tools, Tools::ReadOnly | Tools::Chat) {
        let (found, failed) = mcp::tools_for(root.as_deref(), tools == Tools::ReadOnly, &mut on_status).await;
        for f in &failed {
            on_status(&format!("MCP server unavailable — {f}"));
        }
        let found: Vec<rig_core::tool::DynamicTool> = found.into_iter().filter_map(|t| rig_core::tool::DynamicTool::try_from(t).ok()).collect();
        if !found.is_empty() {
            b = b.dynamic_tools(found);
        }
    }
    let agent = b.build();
    let (history, prompt) = split(messages);
    // A hosted search runs inside the model's turn; a long one may pause it.
    let turns = match tools {
        Tools::None => 1,
        Tools::WebSearch => 4,
        _ => MAX_TURNS,
    };
    let mut stream = agent.prompt(prompt).history(history).max_turns(turns).stream();

    let mut text = String::new();
    // A tool ran since the last text: the next text starts a new paragraph.
    let mut paragraph = false;
    let mut calls: HashMap<String, (String, Value)> = HashMap::new();
    let mut tick = tokio::time::interval(Duration::from_millis(200));
    let deadline = tokio::time::sleep(if matches!(tools, Tools::None | Tools::WebSearch) { ANSWER_TIMEOUT } else { AGENT_TIMEOUT });
    tokio::pin!(deadline);

    // A call is reported twice (as the model ends it, then once committed): note it once.
    fn note_call(calls: &mut HashMap<String, (String, Value)>, call: &rig_core::message::ToolCall, on_status: &mut dyn FnMut(&str)) {
        if let std::collections::hash_map::Entry::Vacant(slot) = calls.entry(call.id.to_string()) {
            let name = call.function.name.to_string();
            on_status(&verb(&name));
            slot.insert((name, Value::Object(call.function.arguments.clone())));
        }
    }

    let outcome: Result<String, String> = loop {
        tokio::select! {
            _ = tick.tick() => {
                if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
                    let partial = text.trim();
                    break Ok(if partial.is_empty() { "_(stopped)_".into() } else { format!("{partial}\n\n_⏹ stopped._") });
                }
            }
            _ = &mut deadline => break Err(format!("{model_name} took too long to answer.")),
            item = stream.next() => match item {
                None => break Err(format!("{model_name} gave no answer.")),
                Some(Err(e)) => break Err(friendly_error(provider, &model_name, &e.to_string())),
                Some(Ok(item)) => match item {
                    MultiTurnStreamItem::StreamAssistantItem(Item::Event(StreamEvent::Text { text: t, .. })) => {
                        if paragraph && !text.trim().is_empty() {
                            text.push_str("\n\n");
                        }
                        paragraph = false;
                        text.push_str(&t);
                        on_text(&text);
                    }
                    MultiTurnStreamItem::StreamAssistantItem(Item::Event(StreamEvent::End { content: AssistantContent::ToolCall(call), .. })) => {
                        note_call(&mut calls, &call, &mut on_status);
                    }
                    MultiTurnStreamItem::ToolCall { tool_call } => note_call(&mut calls, &tool_call, &mut on_status),
                    MultiTurnStreamItem::ToolResult { .. } => paragraph = true,
                    MultiTurnStreamItem::ModelTurnRetried { .. } => {
                        text.clear();
                        on_text("");
                    }
                    MultiTurnStreamItem::FinalResponse(r) => {
                        let out = r.output();
                        break Ok(if out.trim().is_empty() { text.clone() } else { out });
                    }
                    _ => {}
                },
            },
        }
    };
    drop(stream);
    outcome
}

/// A provider's error, with what to do about the common ones.
fn friendly_error(provider: &str, model: &str, e: &str) -> String {
    let lower = e.to_ascii_lowercase();
    let who = label(provider);
    if lower.contains("401") || lower.contains("unauthorized") || lower.contains("authentication") {
        format!("{who} didn't accept the sign-in or key. Check it in Settings › AI. ({e})")
    } else if lower.contains("404") && lower.contains("model") {
        format!("{who} has no model “{model}”. Pick another in Settings › AI. ({e})")
    } else if lower.contains("429") || lower.contains("rate limit") {
        format!("{who} is rate-limiting requests right now. Try again shortly. ({e})")
    } else {
        format!("{who} ({model}): {e}")
    }
}

// ---------------------------------------------------------------------------
// Commands: status, keys, models, signing in and out
// ---------------------------------------------------------------------------

/// What Settings shows for one provider (never a secret).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    pub id: String,
    pub label: String,
    /// "oauth" | "device" | "oauth+key" | "key" | "url"
    pub kind: String,
    /// Signed in, has a key, or (compatible) has an address.
    pub ready: bool,
    /// The account signed in (email or login), when known.
    pub login: Option<String>,
    pub has_key: bool,
    /// The model in effect.
    pub model: String,
    pub base_url: Option<String>,
}

fn status_of(id: &str) -> ProviderStatus {
    let login = match id {
        "claude" => claude::status().1,
        "chatgpt" => chatgpt::status().1,
        "copilot" => copilot::status().1,
        _ => None,
    };
    let has_key = matches!(id, "anthropic" | "openrouter" | "openai" | "compatible") && store::has(&store::key_account(id));
    ProviderStatus {
        id: id.into(),
        label: label(id).into(),
        kind: kind(id).into(),
        ready: ready(id),
        login,
        has_key,
        model: model_for(id),
        base_url: config(id).base_url,
    }
}

#[tauri::command]
pub async fn ai_providers() -> Vec<ProviderStatus> {
    store::blocking(|| PROVIDERS.iter().map(|p| status_of(p)).collect()).await
}

/// Set a provider's model and (compatible) base URL; empty clears them.
/// In-memory: Fuchs keeps them in settings.json and applies them at startup.
pub fn configure(provider: String, model: Option<String>, base_url: Option<String>) -> Result<(), String> {
    if !is_provider(&provider) {
        return Err(format!("Unknown AI provider “{provider}”."));
    }
    CONFIG.lock().unwrap().insert(provider, ProviderConfig { model: nonempty(model), base_url: nonempty(base_url) });
    Ok(())
}

fn key_provider(provider: &str) -> Result<(), String> {
    match provider {
        "anthropic" | "openrouter" | "openai" | "compatible" => Ok(()),
        _ => Err(format!("{} takes no API key.", label(provider))),
    }
}

#[tauri::command]
pub async fn ai_set_key(provider: String, key: String) -> Result<(), String> {
    key_provider(&provider)?;
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("The key is empty.".into());
    }
    store::blocking(move || store::set(&store::key_account(&provider), &key)).await
}

#[tauri::command]
pub async fn ai_delete_key(provider: String) -> Result<(), String> {
    key_provider(&provider)?;
    store::blocking(move || store::delete(&store::key_account(&provider))).await
}

/// The models a provider offers (suggestions: any id can be typed).
#[tauri::command]
pub async fn ai_models(provider: String) -> Result<Vec<String>, String> {
    let catalog = |vendor: &str| -> Vec<String> {
        rig_core::catalog::Catalog::builtin().iter().filter(|m| m.provider.vendor() == vendor && m.tools && !m.deprecated).map(|m| m.id.clone()).collect()
    };
    Ok(match provider.as_str() {
        "anthropic" | "claude" => ANTHROPIC_MODELS.iter().map(|s| s.to_string()).collect(),
        "chatgpt" => chatgpt::list_models(),
        "copilot" => copilot::list_models().await.unwrap_or_else(|| copilot::MODELS.iter().map(|s| s.to_string()).collect()),
        "openrouter" => openrouter::list_models().await,
        "openai" => {
            let mut ids = catalog("openai");
            if ids.is_empty() {
                ids.push(OPENAI_DEFAULT.into());
            }
            ids
        }
        "compatible" => {
            let Some(base) = config("compatible").base_url else { return Ok(vec![]) };
            let key = store::blocking(|| store::get(&store::key_account("compatible"))).await;
            let mut req = client().get(format!("{}/models", base.trim_end_matches('/'))).timeout(Duration::from_secs(15));
            if let Some(k) = key {
                req = req.bearer_auth(k);
            }
            let reply = req.send().await.map_err(|e| format!("Couldn't reach {base}: {}", e.without_url()))?;
            let v: Value = serde_json::from_str(&reply.text().await.unwrap_or_default()).unwrap_or(Value::Null);
            v.get("data").and_then(Value::as_array).map(|a| a.iter().filter_map(|m| m.get("id")?.as_str().map(String::from)).collect()).unwrap_or_default()
        }
        other => return Err(format!("Unknown AI provider “{other}”.")),
    })
}

/// The sign-in under way, so Cancel can end it.
static CANCEL_SIGN_IN: Mutex<Option<tokio::sync::oneshot::Sender<()>>> = Mutex::new(None);

/// Sign in to `provider` in the browser (Claude, ChatGPT, OpenRouter) or with
/// a device code (Copilot, and ChatGPT when its localhost ports are taken:
/// the code goes out as an `ai:device-code` event `{provider, uri, code}`).
/// Answers the account signed in to ("" when unknown).
#[tauri::command]
pub async fn ai_sign_in(app: tauri::AppHandle, provider: String) -> Result<String, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    // A sign-in still waiting is replaced (its sender dropped: it ends).
    *CANCEL_SIGN_IN.lock().unwrap() = Some(tx);
    let open = |url: String| {
        let _ = app.opener().open_url(url, None::<&str>);
    };
    let device = {
        let app = app.clone();
        let provider = provider.clone();
        move |d: DeviceCode| {
            #[derive(Serialize, Clone)]
            struct Event {
                provider: String,
                uri: String,
                code: String,
            }
            let _ = app.emit("ai:device-code", Event { provider: provider.clone(), uri: d.uri.clone(), code: d.code });
            let _ = app.opener().open_url(d.uri, None::<&str>);
        }
    };
    let work = async {
        match provider.as_str() {
            "claude" => claude::sign_in(open).await,
            "openrouter" => openrouter::sign_in(open).await.map(|_| String::new()),
            "copilot" => copilot::sign_in(device).await,
            "chatgpt" => {
                chatgpt::sign_in(
                    |url, launched| {
                        if !launched {
                            open(url)
                        }
                    },
                    device,
                )
                .await
            }
            other => Err(format!("{} has no sign-in.", label(other))),
        }
    };
    let out = tokio::select! {
        r = work => r,
        _ = rx => Err("The sign-in was cancelled.".to_string()),
    };
    *CANCEL_SIGN_IN.lock().unwrap() = None;
    out
}

#[tauri::command]
pub fn ai_cancel_sign_in() {
    if let Some(tx) = CANCEL_SIGN_IN.lock().unwrap().take() {
        let _ = tx.send(());
    }
}

/// Sign out of `provider` (an OpenRouter sign-in is its key: removed too).
#[tauri::command]
pub async fn ai_sign_out(provider: String) -> Result<(), String> {
    match provider.as_str() {
        "claude" => claude::sign_out().await,
        "chatgpt" => chatgpt::sign_out().await,
        "copilot" => store::blocking(copilot::sign_out).await,
        "openrouter" => store::blocking(|| store::delete(&store::key_account(openrouter::PROVIDER))).await,
        other => Err(format!("{} has no sign-in.", label(other))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: &str, content: &str) -> ChatMsg {
        ChatMsg { role: role.into(), content: content.into() }
    }

    #[test]
    fn the_last_user_turn_is_the_prompt() {
        let (history, prompt) = split(&[msg("user", "a"), msg("assistant", "b"), msg("user", "c")]);
        assert_eq!(prompt, "c");
        assert_eq!(history.len(), 2);
        let (history, prompt) = split(&[msg("user", "a"), msg("assistant", "b")]);
        assert_eq!((history.len(), prompt.as_str()), (2, "Continue."));
    }

    /// A fake OpenAI-compatible server: each request gets the next SSE body.
    async fn fake_server(replies: Vec<String>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut bodies = vec![];
            for reply in replies {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut got = Vec::new();
                let mut buf = vec![0u8; 65536];
                loop {
                    let n = sock.read(&mut buf).await.unwrap();
                    got.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&got).to_string();
                    let done = text.split_once("\r\n\r\n").is_some_and(|(head, body)| {
                        let len = head.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().to_string()));
                        len.and_then(|l| l.parse::<usize>().ok()).is_some_and(|l| body.len() >= l)
                    });
                    if n == 0 || done {
                        bodies.push(text.split_once("\r\n\r\n").map(|(_, b)| b.to_string()).unwrap_or_default());
                        break;
                    }
                }
                let resp = format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}", reply.len());
                sock.write_all(resp.as_bytes()).await.unwrap();
                let _ = sock.shutdown().await;
            }
            bodies
        });
        (format!("http://{addr}/v1"), server)
    }

    fn sse(chunks: &[Value]) -> String {
        let mut out: String = chunks.iter().map(|c| format!("data: {c}\n\n")).collect();
        out.push_str("data: [DONE]\n\n");
        out
    }

    /// The end-to-end tests share the "compatible" provider's settings.
    static PROVIDER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// The agent reads a note with Rig's `read` tool, inside the vault, says
    /// what it's doing, and answers with the model's final text. It has no
    /// tools that change files.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_agent_reads_a_note_and_answers() {
        let _one = PROVIDER.lock().await;
        use serde_json::json;
        let chunk = |delta: Value, finish: Value| json!({ "id": "c1", "object": "chat.completion.chunk", "created": 0, "model": "m",
            "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }] });
        let call = sse(&[
            chunk(json!({ "role": "assistant", "tool_calls": [{ "index": 0, "id": "call_1", "type": "function",
                "function": { "name": "read", "arguments": "{\"path\":\"hello.md\"}" } }] }), Value::Null),
            chunk(json!({}), json!("tool_calls")),
        ]);
        let answer = sse(&[chunk(json!({ "role": "assistant", "content": "It says hi." }), Value::Null), chunk(json!({}), json!("stop"))]);
        let (base, server) = fake_server(vec![call, answer]).await;
        configure("compatible".into(), Some("test-model".into()), Some(base)).unwrap();

        let root = std::env::temp_dir().join(format!("fuchs-agent-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("hello.md"), "hi there\n").unwrap();
        let mut statuses = vec![];
        let reply = run("compatible", "You are a test.", &[msg("user", "what does hello.md say?")], Some(&root), &[], Tools::Chat, None, |_| {}, |s| statuses.push(s.to_string()))
            .await
            .unwrap();
        assert_eq!(reply, "It says hi.");
        assert!(statuses.contains(&"Reading notes".to_string()), "{statuses:?}");
        let bodies = server.await.unwrap();
        let first: Value = serde_json::from_str(&bodies[0]).unwrap();
        let tools: Vec<&str> = first["tools"].as_array().unwrap().iter().filter_map(|t| t["function"]["name"].as_str()).collect();
        assert!(tools.contains(&"read") && tools.contains(&"search") && tools.contains(&"list"), "{tools:?}");
        assert!(!tools.iter().any(|t| matches!(*t, "write" | "edit" | "shell")), "no tools that change files: {tools:?}");
        assert!(bodies[1].contains("hi there"), "the note went back to the model: {}", bodies[1]);
        std::fs::remove_dir_all(root).ok();
    }

    /// A minimal MCP server over stdio (JSON-RPC lines): `echo` is read-only,
    /// `note` is not.
    const MCP_SERVER_PY: &str = r#"
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    m, r = msg["method"], None
    if m == "initialize":
        r = {"protocolVersion": msg["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "test", "version": "1"}}
    elif m == "tools/list":
        schema = {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}
        r = {"tools": [
            {"name": "echo", "description": "Echo text", "inputSchema": schema, "annotations": {"readOnlyHint": True}},
            {"name": "note", "description": "Save a note", "inputSchema": schema, "annotations": {"readOnlyHint": False}},
        ]}
    elif m == "tools/call":
        r = {"content": [{"type": "text", "text": msg["params"]["name"] + ": " + msg["params"]["arguments"]["text"]}]}
    if r is None:
        out = {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": "no " + m}}
    else:
        out = {"jsonrpc": "2.0", "id": msg["id"], "result": r}
    sys.stdout.write(json.dumps(out) + "\n"); sys.stdout.flush()
"#;

    /// The servers in the app's mcp_servers.json reach the agent as
    /// `mcp__<server>__<tool>`: all of them in a chat, only the
    /// read-only ones on a read-only run; one that can't start is reported.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_agent_uses_the_mcp_servers_from_the_config_file() {
        use serde_json::json;
        if std::process::Command::new("python3").arg("-V").output().is_err() {
            eprintln!("python3 not found; skipped");
            return;
        }
        let _one = PROVIDER.lock().await;
        let dir = std::env::temp_dir().join(format!("fuchs-mcp-agent-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("server.py");
        std::fs::write(&script, MCP_SERVER_PY).unwrap();
        mcp::set_config_dir(dir.clone());
        let config = dir.join("mcp_servers.json");
        std::fs::write(
            &config,
            json!({ "mcpServers": {
                "test": { "command": "python3", "args": [script.display().to_string()] },
                "broken": { "command": "/nonexistent/mcp" },
                "off": { "command": "python3", "args": [script.display().to_string()], "enabled": false } } })
            .to_string(),
        )
        .unwrap();

        let (ro, failed) = mcp::tools_for(Some(&dir), true, &mut |_: &str| {}).await;
        let names: Vec<&str> = ro.iter().map(|t| t.name()).collect();
        assert_eq!(names, ["mcp__test__echo"], "read-only run: read-only tools only");
        assert!(failed.len() == 1 && failed[0].starts_with("broken:"), "{failed:?}");

        let chunk = |delta: Value, finish: Value| json!({ "id": "c1", "object": "chat.completion.chunk", "created": 0, "model": "m",
            "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }] });
        let call = sse(&[
            chunk(json!({ "role": "assistant", "tool_calls": [{ "index": 0, "id": "call_1", "type": "function",
                "function": { "name": "mcp__test__note", "arguments": "{\"text\":\"remember\"}" } }] }), Value::Null),
            chunk(json!({}), json!("tool_calls")),
        ]);
        let answer = sse(&[chunk(json!({ "role": "assistant", "content": "Noted." }), Value::Null), chunk(json!({}), json!("stop"))]);
        let (base, server) = fake_server(vec![call, answer]).await;
        configure("compatible".into(), Some("test-model".into()), Some(base)).unwrap();
        let mut statuses = vec![];
        let reply = run("compatible", "You are a test.", &[msg("user", "note it")], Some(&dir), &[], Tools::Chat, None, |_| {}, |s| statuses.push(s.to_string()))
            .await
            .unwrap();
        assert_eq!(reply, "Noted.");
        assert!(statuses.contains(&"Using test".to_string()), "{statuses:?}");
        assert!(statuses.iter().any(|s| s.contains("broken")), "{statuses:?}");
        let bodies = server.await.unwrap();
        let first: Value = serde_json::from_str(&bodies[0]).unwrap();
        let tools: Vec<&str> = first["tools"].as_array().unwrap().iter().filter_map(|t| t["function"]["name"].as_str()).collect();
        assert!(tools.contains(&"mcp__test__echo") && tools.contains(&"mcp__test__note"), "{tools:?}");
        assert!(!tools.iter().any(|t| t.contains("off")), "a switched-off server isn't offered: {tools:?}");
        assert!(bodies[1].contains("note: remember"), "the server's answer went back to the model: {}", bodies[1]);

        // Taken out of the file: its connection closes, the next run has no MCP tools.
        std::fs::remove_file(&config).unwrap();
        let (none, _) = mcp::tools_for(Some(&dir), false, &mut |_: &str| {}).await;
        assert!(none.is_empty());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn every_provider_has_a_label_and_kind() {
        for p in PROVIDERS {
            assert_ne!(label(p), "AI provider", "{p}");
            assert!(!kind(p).is_empty());
        }
        assert!(!is_provider("claude-code"));
    }

    #[test]
    fn web_search_is_the_providers_own() {
        let anthropic = serde_json::to_value(web_search_tool("claude").unwrap()).unwrap();
        assert_eq!(anthropic, serde_json::json!({ "type": "web_search_20250305", "name": "web_search", "max_uses": 8 }));
        assert_eq!(serde_json::to_value(web_search_tool("openai").unwrap()).unwrap(), serde_json::json!({ "type": "web_search" }));
        assert!(web_search_tool("openrouter").is_none() && searches_web("openrouter"));
        assert!(!searches_web("copilot") && !searches_web("compatible"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_provider_without_search_is_refused() {
        let err = run("compatible", "s", &[msg("user", "q")], None, &[], Tools::WebSearch, None, |_| {}, |_| {}).await.unwrap_err();
        assert!(err.contains("can't search the web"), "{err}");
    }
}