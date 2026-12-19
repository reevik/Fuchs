//! Claude Pro/Max, on the user's Claude subscription (ported from Paw).
//!
//! Signs in to claude.ai with the OAuth flow Claude Code uses (PKCE, the
//! answer coming back to a port on localhost): the browser opens claude.ai's
//! consent page, and its redirect carries the code. The access and refresh
//! tokens are kept in the keychain and refreshed when a request needs a token
//! and the saved one is about to expire.
//!
//! Anthropic offers this sign-in only to its own apps. This signs in with
//! Claude Code's client id, sends the token as Claude Code does (Bearer, the
//! `oauth-2025-04-20` beta) and opens every system prompt with Claude Code's
//! identity line. Anthropic's terms reserve subscription use to its apps; it
//! may refuse these requests or stop accepting the sign-in.

use rig_core::driver::DynModel;
use rig_core::http_client::middleware::{Exchange, HttpMiddleware};
use rig_core::http_client::{self, Bytes, HeaderMap, HeaderValue};
use rig_core::operation::Completion;
use rig_core::providers::anthropic::{wire::Auth, AnthropicConfig, ANTHROPIC};
use rig_core::wasm_compat::WasmBoxedFuture;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::oauth::{self, urlencode};
use super::store::{self, blocking};

/// Claude Code's OAuth client, and where it signs in.
const CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const AUTHORIZE_URL: &str = "https://claude.com/cai/oauth/authorize";
const TOKEN_URL: &str = "https://platform.claude.com/v1/oauth/token";
/// The account's email, and use of its models.
const SCOPES: &str = "user:profile user:inference";
const USER_AGENT: &str = "Fuchs";
/// The beta flag subscription tokens are sent with.
const BETA: &str = "oauth-2025-04-20";
/// Claude Code's identity line, the first block of every system prompt.
const IDENTITY: &str = "You are Claude Code, Anthropic's official CLI for Claude.";

const TOKEN_ITEM: &str = "claude-oauth";
const LOGIN_NOTE: &str = "claude";

/// A token this close to expiring is renewed before it's sent.
const MARGIN_MS: u64 = 5 * 60 * 1000;

pub const NOT_SIGNED_IN: &str = "Not signed in to Claude. Sign in with Claude in Settings › AI.";
const SIGNED_OUT: &str = "The Claude sign-in has ended (signed out or revoked on claude.ai). Sign in again in Settings › AI.";

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The sign-in as the keychain keeps it; `expires` in ms since the epoch.
#[derive(Clone, Serialize, Deserialize)]
struct Tokens {
    access: String,
    refresh: String,
    expires: u64,
}

/// The tokens in a token-endpoint answer; a refresh that names no new
/// refresh token keeps `old_refresh`.
fn tokens_from(reply: &Value, old_refresh: Option<&str>) -> Result<Tokens, String> {
    let field = |k: &str| reply.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
    let access = field("access_token").ok_or_else(|| format!("Anthropic's answer had no token: {}", refusal(reply)))?;
    let refresh = field("refresh_token").or(old_refresh).ok_or("Anthropic's answer had no refresh token.")?;
    let expires_in = reply.get("expires_in").and_then(Value::as_u64).unwrap_or(3600);
    Ok(Tokens { access: access.into(), refresh: refresh.into(), expires: now_ms() + expires_in * 1000 })
}

/// Why the token endpoint said no, in its words.
fn refusal(reply: &Value) -> String {
    let s = |p: &str| reply.pointer(p).and_then(Value::as_str);
    s("/error_description").or(s("/error/message")).or(s("/error")).map(String::from).unwrap_or_else(|| reply.to_string())
}

async fn post_json(url: &str, body: &Value) -> Result<(u16, Value), String> {
    let reply = super::client()
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", USER_AGENT)
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| format!("Couldn't reach Anthropic: {e}"))?;
    let status = reply.status().as_u16();
    let text = reply.text().await.map_err(|e| format!("Couldn't read Anthropic's answer: {e}"))?;
    Ok((status, serde_json::from_str(&text).unwrap_or_else(|_| Value::String(text.chars().take(200).collect()))))
}

async fn refresh(t: &Tokens) -> Result<Tokens, String> {
    let (status, reply) =
        post_json(TOKEN_URL, &json!({ "grant_type": "refresh_token", "refresh_token": t.refresh, "client_id": CLIENT_ID, "scope": SCOPES })).await?;
    match status {
        200 => tokens_from(&reply, Some(&t.refresh)),
        400 | 401 if reply.get("error").and_then(Value::as_str) == Some("invalid_grant") => Err(SIGNED_OUT.into()),
        s => Err(format!("Anthropic answered {s} when renewing the Claude sign-in: {}", refusal(&reply))),
    }
}

/// One renewal at a time, so two requests don't both spend the same refresh token.
static RENEWING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The saved tokens, renewed (and saved) first when they're about to expire.
async fn tokens() -> Result<Tokens, String> {
    let _one = RENEWING.lock().await;
    let saved = blocking(|| store::get(TOKEN_ITEM)).await;
    let t: Tokens = saved.and_then(|s| serde_json::from_str(&s).ok()).ok_or(NOT_SIGNED_IN)?;
    if t.expires > now_ms() + MARGIN_MS {
        return Ok(t);
    }
    let t = refresh(&t).await?;
    let json = serde_json::to_string(&t).map_err(|e| e.to_string())?;
    blocking(move || store::set(TOKEN_ITEM, &json)).await?;
    Ok(t)
}

/// The access token requests send, kept until it's about to expire.
#[derive(Default)]
struct Token {
    cached: tokio::sync::Mutex<Option<(String, u64)>>,
}

impl Token {
    async fn get(&self) -> Result<String, String> {
        let mut cached = self.cached.lock().await;
        if let Some((access, expires)) = cached.as_ref() {
            if *expires > now_ms() + MARGIN_MS {
                return Ok(access.clone());
            }
        }
        let t = tokens().await?;
        *cached = Some((t.access.clone(), t.expires));
        Ok(t.access)
    }
}

/// `body` (a Messages request) with Claude Code's identity as its first
/// system block. Anything else passes unchanged.
fn with_identity(body: Bytes) -> Bytes {
    let Ok(Value::Object(mut o)) = serde_json::from_slice::<Value>(&body) else {
        return body;
    };
    if !o.contains_key("messages") {
        return body;
    }
    let identity = json!({ "type": "text", "text": IDENTITY });
    let blocks = match o.get_mut("system").map(Value::take) {
        None | Some(Value::Null) => vec![identity],
        Some(Value::String(s)) if s.trim().is_empty() => vec![identity],
        Some(Value::String(s)) => vec![identity, json!({ "type": "text", "text": s })],
        Some(Value::Array(mut blocks)) => {
            if blocks.first().and_then(|b| b.get("text")).and_then(Value::as_str) != Some(IDENTITY) {
                blocks.insert(0, identity);
            }
            blocks
        }
        Some(_) => return body,
    };
    o.insert("system".into(), Value::Array(blocks));
    serde_json::to_vec(&o).map(Bytes::from).unwrap_or(body)
}

/// Puts the access token on every request, and Claude Code's identity in
/// front of its system prompt.
struct SignedIn(Token);

impl HttpMiddleware for SignedIn {
    fn before_request_headers<'a>(&'a self, _exchange: Exchange<'a>, headers: &'a mut HeaderMap) -> WasmBoxedFuture<'a, http_client::Result<()>> {
        Box::pin(async move {
            let token = self.0.get().await.map_err(|e| http_client::Error::Instance(e.into()))?;
            headers.insert(http::header::AUTHORIZATION, HeaderValue::from_str(&format!("Bearer {token}"))?);
            Ok(())
        })
    }

    fn before_request_body<'a>(&'a self, _exchange: Exchange<'a>, _headers: &'a HeaderMap, body: Bytes) -> WasmBoxedFuture<'a, http_client::Result<Bytes>> {
        Box::pin(async move { Ok(with_identity(body)) })
    }
}

/// `model` on the account's Claude plan, at Anthropic's API.
pub fn model(model: &str) -> DynModel<Completion> {
    // The middleware sends the token; the dialect sends none of its own.
    let mut dialect = ANTHROPIC;
    dialect.quirks.auth = Auth::OptionalBearer;
    AnthropicConfig::with_key(&dialect, String::new())
        .with_beta(BETA)
        .connect(rig_reqwest::shared().with_middleware(SignedIn(Token::default())))
        .completion(model)
        .into()
}

/// Signed in, and as whom.
pub fn status() -> (bool, Option<String>) {
    let signed_in = store::has(TOKEN_ITEM);
    (signed_in, signed_in.then(|| store::note(LOGIN_NOTE)).flatten())
}

fn authorize_url(redirect: &str, challenge: &str, state: &str) -> String {
    let query = [
        ("code", "true"),
        ("client_id", CLIENT_ID),
        ("response_type", "code"),
        ("redirect_uri", redirect),
        ("scope", SCOPES),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256"),
        ("state", state),
    ];
    let query: Vec<String> = query.iter().map(|(k, v)| format!("{k}={}", urlencode(v))).collect();
    format!("{AUTHORIZE_URL}?{}", query.join("&"))
}

/// Sign in with claude.ai: `show` gets the consent page's address (opened in
/// the browser). Answers the account's email.
pub async fn sign_in(show: impl Fn(String)) -> Result<String, String> {
    let verifier = oauth::random_token()?;
    let state = oauth::random_token()?;
    let (listener, redirect) = oauth::listen().await?;
    show(authorize_url(&redirect, &oauth::challenge(&verifier), &state));
    let code = tokio::time::timeout(oauth::SIGN_IN_TIMEOUT, oauth::callback(&listener, Some(&state), "Claude", "claude.ai"))
        .await
        .map_err(|_| "The sign-in wasn't finished in time. Try again.".to_string())??;
    let (status, reply) = post_json(
        TOKEN_URL,
        &json!({
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect,
            "client_id": CLIENT_ID,
            "code_verifier": verifier,
            "state": state,
        }),
    )
    .await?;
    if status != 200 {
        return Err(format!("Anthropic refused the sign-in: {}", refusal(&reply)));
    }
    let tokens = tokens_from(&reply, None)?;
    if reply.get("scope").and_then(Value::as_str).is_some_and(|s| !s.split_whitespace().any(|s| s == "user:inference")) {
        return Err("The sign-in didn't give use of the account's Claude models.".into());
    }
    let login = reply.pointer("/account/email_address").and_then(Value::as_str).unwrap_or_default().to_string();
    let json = serde_json::to_string(&tokens).map_err(|e| e.to_string())?;
    let email = login.clone();
    blocking(move || {
        store::set_note(LOGIN_NOTE, Some(&email));
        store::set(TOKEN_ITEM, &json)
    })
    .await?;
    Ok(login)
}

/// Forget the sign-in and revoke its refresh token (best effort).
pub async fn sign_out() -> Result<(), String> {
    let _one = RENEWING.lock().await;
    let saved = blocking(|| store::get(TOKEN_ITEM)).await;
    blocking(|| {
        store::set_note(LOGIN_NOTE, None);
        store::delete(TOKEN_ITEM)
    })
    .await?;
    if let Some(t) = saved.and_then(|s| serde_json::from_str::<Tokens>(&s).ok()) {
        let revoke = json!({ "token": t.refresh, "token_type_hint": "refresh_token", "client_id": CLIENT_ID });
        let _ = tokio::time::timeout(Duration::from_secs(5), post_json(&format!("{TOKEN_URL}/revoke"), &revoke)).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_leads_the_system_prompt() {
        let first = json!({ "type": "text", "text": IDENTITY });
        let system = |b: &Bytes| serde_json::from_slice::<Value>(b).unwrap()["system"].clone();
        let out = with_identity(Bytes::from(r#"{"model":"m","system":"You are Fuchs.","messages":[]}"#));
        assert_eq!(system(&out), json!([first, { "type": "text", "text": "You are Fuchs." }]));
        assert_eq!(with_identity(out.clone()), out, "once only");
        let other = Bytes::from(r#"{"system":"x"}"#);
        assert_eq!(with_identity(other.clone()), other);
    }

    #[test]
    fn authorize_url_carries_pkce_and_the_local_redirect() {
        let url = authorize_url("http://localhost:4242/callback", "chal", "st");
        assert!(url.starts_with("https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-"), "{url}");
        for part in ["redirect_uri=http%3A%2F%2Flocalhost%3A4242%2Fcallback", "code_challenge=chal", "code_challenge_method=S256", "state=st"] {
            assert!(url.contains(part), "{part} in {url}");
        }
    }

    #[test]
    fn a_refresh_without_a_new_refresh_token_keeps_the_old_one() {
        let t = tokens_from(&json!({ "access_token": "a2", "expires_in": 60 }), Some("r1")).unwrap();
        assert_eq!((t.access.as_str(), t.refresh.as_str()), ("a2", "r1"));
    }
}
