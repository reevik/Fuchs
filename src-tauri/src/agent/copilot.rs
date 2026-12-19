//! GitHub Copilot, on the user's Copilot subscription (ported from Paw).
//!
//! Signs in to GitHub with GitHub's device flow: Settings shows a code, the
//! browser opens github.com/login/device, and the user approves there. The
//! GitHub token goes to the keychain. Requests go straight to Copilot's API:
//! `api.github.com/copilot_internal/user` names the account's endpoint, and
//! the requests carry the editor headers of Rig's Copilot dialect. The
//! sign-in uses the GitHub app id VS Code's Copilot uses, as other
//! third-party clients do; GitHub may stop accepting it.

use rig_core::driver::DynModel;
use rig_core::operation::Completion;
use rig_core::providers::copilot::{model_listing::Models, DIALECT};
use rig_core::providers::openai::OpenAIConfig;
use serde_json::Value;
use std::time::{Duration, Instant};

use super::oauth::urlencode;
use super::store;
use super::DeviceCode;

pub const PROVIDER: &str = "copilot";
/// Suggested until the sign-in can list the account's models.
pub const MODELS: &[&str] = &["claude-sonnet-4.6", "claude-opus-4.7", "gpt-5.5", "gpt-5.3-codex", "gemini-3.1-pro-preview"];

const TOKEN_ITEM: &str = "copilot-github-token";
const GITHUB: &str = "https://github.com";
const GITHUB_API: &str = "https://api.github.com";
/// The GitHub OAuth app VS Code's Copilot signs in with.
const CLIENT_ID: &str = "Iv1.b507a08c87ecfe98";
const USER_AGENT: &str = "GitHubCopilotChat/0.35.0";

pub const NOT_SIGNED_IN: &str = "Not signed in to GitHub Copilot. Sign in with GitHub in Settings › AI.";

/// Signed in, and as whom.
pub fn status() -> (bool, Option<String>) {
    let signed_in = store::has(TOKEN_ITEM);
    (signed_in, signed_in.then(|| store::note(PROVIDER)).flatten())
}

/// The API root of the account's Copilot (`endpoints.api`), or why there is none.
async fn endpoint(token: &str) -> Result<String, String> {
    let reply = super::client()
        .get(format!("{GITHUB_API}/copilot_internal/user"))
        .header("Authorization", format!("token {token}"))
        .header("Accept", "application/json")
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .map_err(|e| format!("Couldn't reach GitHub: {e}"))?;
    let status = reply.status().as_u16();
    let body = reply.text().await.unwrap_or_default();
    match status {
        200 => {}
        401 => return Err("GitHub didn't accept the Copilot sign-in. Sign in again in Settings › AI.".into()),
        403 | 404 => return Err("This GitHub account has no GitHub Copilot.".into()),
        s => return Err(format!("GitHub answered {s} when asked for the account's Copilot.")),
    }
    let v: Value = serde_json::from_str(&body).map_err(|e| format!("GitHub's Copilot answer couldn't be read: {e}"))?;
    if v.get("chat_enabled").and_then(Value::as_bool) == Some(false) {
        return Err("Copilot Chat is turned off for this GitHub account (its organization's policy).".into());
    }
    Ok(v.pointer("/endpoints/api").and_then(Value::as_str).filter(|s| s.starts_with("https://")).unwrap_or("https://api.githubcopilot.com").to_string())
}

fn config(token: &str, api: String) -> OpenAIConfig {
    OpenAIConfig::with_key(&DIALECT, token).with_base_url(api)
}

/// `model` on the account's Copilot.
pub async fn model(model: &str) -> Result<DynModel<Completion>, String> {
    let token = store::blocking(|| store::get(TOKEN_ITEM)).await.ok_or(NOT_SIGNED_IN)?;
    let api = endpoint(&token).await?;
    Ok(config(&token, api).client().completion(model).into())
}

/// The chat models the account offers; None without a sign-in or when the
/// list can't be had.
pub async fn list_models() -> Option<Vec<String>> {
    let token = store::blocking(|| store::get(TOKEN_ITEM)).await?;
    let api = endpoint(&token).await.ok()?;
    let list = rig_core::driver::Model::new(Models::new(config(&token, api)), rig_reqwest::shared()).list().await.ok()?;
    let mut ids: Vec<String> = list.iter().filter(|m| m.r#type.as_deref().is_none_or(|t| t == "chat")).map(|m| m.id.clone()).collect();
    ids.dedup();
    (!ids.is_empty()).then_some(ids)
}

async fn post_form(url: &str, form: &[(&str, &str)]) -> Result<Value, String> {
    let body: String = form.iter().map(|(k, v)| format!("{k}={}", urlencode(v))).collect::<Vec<_>>().join("&");
    let reply = super::client()
        .post(url)
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("User-Agent", USER_AGENT)
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Couldn't reach GitHub: {e}"))?;
    let text = reply.text().await.map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|_| format!("GitHub's answer couldn't be read: {}", text.chars().take(200).collect::<String>()))
}

/// The GitHub login a token belongs to.
async fn github_login(token: &str) -> Option<String> {
    let reply = super::client()
        .get(format!("{GITHUB_API}/user"))
        .header("Authorization", format!("token {token}"))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", USER_AGENT)
        .send()
        .await
        .ok()?;
    let v: Value = serde_json::from_str(&reply.text().await.ok()?).ok()?;
    v.get("login")?.as_str().map(String::from)
}

/// Run GitHub's device flow: `show` gets the code to enter and where. Once
/// the user has approved and the account turns out to have Copilot, the
/// token replaces any earlier sign-in. Answers the GitHub login.
pub async fn sign_in(show: impl Fn(DeviceCode)) -> Result<String, String> {
    let device = post_form(&format!("{GITHUB}/login/device/code"), &[("client_id", CLIENT_ID), ("scope", "read:user")]).await?;
    let field = |k: &str| device.get(k).and_then(Value::as_str).map(String::from);
    let (Some(device_code), Some(code), Some(uri)) = (field("device_code"), field("user_code"), field("verification_uri")) else {
        return Err(format!("GitHub didn't start the sign-in: {device}"));
    };
    show(DeviceCode { uri, code });
    let deadline = Instant::now() + Duration::from_secs(device.get("expires_in").and_then(Value::as_u64).unwrap_or(900));
    let mut wait = device.get("interval").and_then(Value::as_u64).unwrap_or(5).max(1);
    let token = loop {
        if Instant::now() >= deadline {
            return Err("The sign-in code expired before it was approved. Try again.".into());
        }
        tokio::time::sleep(Duration::from_secs(wait)).await;
        let reply = post_form(
            &format!("{GITHUB}/login/oauth/access_token"),
            &[("client_id", CLIENT_ID), ("device_code", &device_code), ("grant_type", "urn:ietf:params:oauth:grant-type:device_code")],
        )
        .await?;
        if let Some(t) = reply.get("access_token").and_then(Value::as_str).filter(|t| !t.is_empty()) {
            break t.to_string();
        }
        match reply.get("error").and_then(Value::as_str) {
            Some("authorization_pending") => {}
            Some("slow_down") => wait = reply.get("interval").and_then(Value::as_u64).unwrap_or(wait + 5),
            Some("access_denied") => return Err("The sign-in was declined on GitHub.".into()),
            Some("expired_token") => return Err("The sign-in code expired before it was approved. Try again.".into()),
            Some(e) => return Err(format!("GitHub refused the sign-in: {e}")),
            None => return Err(format!("GitHub's answer had no token: {reply}")),
        }
    };
    endpoint(&token).await?;
    let login = github_login(&token).await.unwrap_or_default();
    let note = login.clone();
    store::blocking(move || {
        store::set_note(PROVIDER, Some(&note));
        store::set(TOKEN_ITEM, &token)
    })
    .await?;
    Ok(login)
}

pub fn sign_out() -> Result<(), String> {
    store::set_note(PROVIDER, None);
    store::delete(TOKEN_ITEM)
}
