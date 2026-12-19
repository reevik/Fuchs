//! Signing in to remote MCP servers that ask for it (OAuth, as the MCP
//! specification describes it), as Paw does.
//!
//! A server that answers 401 needs a sign-in. Its authorization server is
//! found from the server's metadata; the app registers itself there (Dynamic
//! Client Registration, or a Client ID Metadata Document where offered),
//! opens the browser at the sign-in page and waits on localhost for the code,
//! which it trades for tokens (PKCE). The tokens and the registration are one
//! keychain item per server address (`mcp-oauth-…`); the connection reads it,
//! refreshes the token when it runs out and saves the new one there.
//!
//! A server with its own `Authorization` header doesn't use any of this.

use super::McpServer;
use crate::agent::{oauth, store};
use rmcp::transport::auth::{
    AuthClient, AuthError, AuthorizationManager, AuthorizationRequest, AuthorizationSession, CredentialStore, StoredCredentials,
};

/// The keychain item for a server's sign-in: by address, so renaming the
/// server keeps it.
pub fn account(url: &str) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, url.trim().trim_end_matches('/').as_bytes());
    let hex: String = digest.as_ref()[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("mcp-oauth-{hex}")
}

/// Is the server set up with its own Authorization header (a token pasted in)?
pub fn has_own_auth(s: &McpServer) -> bool {
    s.headers.keys().any(|k| k.eq_ignore_ascii_case("authorization"))
}

/// Can this server use a sign-in at all: remote, no header of its own.
pub fn applies(s: &McpServer) -> bool {
    s.transport == "http" && !s.url.trim().is_empty() && !has_own_auth(s)
}

/// Is a sign-in saved for this address? Never asks for the keychain password.
pub fn signed_in(url: &str) -> bool {
    store::has(&account(url))
}

/// The sign-in's tokens in the keychain.
struct KeychainStore {
    account: String,
}

fn store_error(e: impl std::fmt::Display) -> AuthError {
    AuthError::CredentialStoreError(e.to_string())
}

#[async_trait::async_trait]
impl CredentialStore for KeychainStore {
    async fn load(&self) -> Result<Option<StoredCredentials>, AuthError> {
        let account = self.account.clone();
        match store::blocking(move || store::get(&account)).await {
            Some(text) => serde_json::from_str(&text).map(Some).map_err(store_error),
            None => Ok(None),
        }
    }

    async fn save(&self, credentials: StoredCredentials) -> Result<(), AuthError> {
        let text = serde_json::to_string(&credentials).map_err(store_error)?;
        let account = self.account.clone();
        store::blocking(move || store::set(&account, &text)).await.map_err(store_error)
    }

    async fn clear(&self) -> Result<(), AuthError> {
        let account = self.account.clone();
        store::blocking(move || store::delete(&account)).await.map_err(store_error)
    }
}

const SIGN_IN_AGAIN: &str = "the sign-in ran out or was refused: sign in again (MCP panel › the server's Sign in button)";

/// What went wrong, in words.
fn say(e: &AuthError) -> String {
    match e {
        AuthError::AuthorizationRequired | AuthError::TokenRefreshRejected(..) => SIGN_IN_AGAIN.into(),
        other => other.to_string(),
    }
}

async fn manager(url: &str, store: impl CredentialStore + 'static) -> Result<AuthorizationManager, String> {
    let mut m = AuthorizationManager::new(url).await.map_err(|e| format!("{url} isn't a usable address: {e}"))?;
    m.set_credential_store(store);
    Ok(m)
}

/// Knock without credentials: an `initialize` the way an MCP client starts.
async fn knock(url: &str, wait: std::time::Duration) -> Option<reqwest::Response> {
    let hello = serde_json::json!({
        "jsonrpc": "2.0", "id": 0, "method": "initialize",
        "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "Fuchs", "version": env!("CARGO_PKG_VERSION") } }
    });
    reqwest::Client::new()
        .post(url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .body(hello.to_string())
        .timeout(wait)
        .send()
        .await
        .ok()
}

/// The `WWW-Authenticate` header a server sends when it wants a sign-in,
/// which says where its metadata is.
async fn challenge(url: &str) -> Option<String> {
    let reply = knock(url, std::time::Duration::from_secs(15)).await?;
    if reply.status() != reqwest::StatusCode::UNAUTHORIZED {
        return None;
    }
    reply.headers().get("www-authenticate").and_then(|v| v.to_str().ok()).map(String::from)
}

/// Does the server want a sign-in? Asks it once, without credentials.
pub async fn needs_sign_in(url: &str) -> bool {
    knock(url, std::time::Duration::from_secs(8)).await.is_some_and(|r| r.status() == reqwest::StatusCode::UNAUTHORIZED)
}

/// Sign in to the server at `url`: the browser opens at its sign-in page,
/// and this returns once it has come back (or the sign-in failed).
pub async fn sign_in(name: &str, url: &str, open: impl FnOnce(&str) -> Result<(), String>) -> Result<(), String> {
    let store = KeychainStore { account: account(url) };
    let site = reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_else(|| url.to_string());
    let (listener, redirect_uri) = oauth::listen().await?;
    let mut m = manager(url, store).await?;
    let challenge = challenge(url).await;
    let metadata = m
        .resolve_metadata_from_challenge(challenge.as_deref())
        .await
        .map_err(|e| format!("{site} doesn't say where to sign in ({e}); if it takes a token instead, add it as an Authorization header"))?;
    m.set_metadata(metadata.metadata);
    let request = AuthorizationRequest::new(redirect_uri).with_client_name("Fuchs").with_initial_scope_selection();
    let request = match &challenge {
        Some(c) => request.with_challenge(c.clone()),
        None => request,
    };
    let session = AuthorizationSession::new(m, request).await.map_err(|(_, e)| format!("{site} wouldn't let Fuchs sign in: {e}"))?;
    open(session.get_authorization_url())?;
    let back = tokio::time::timeout(oauth::SIGN_IN_TIMEOUT, oauth::redirect(&listener, name, &site))
        .await
        .map_err(|_| "The browser didn't come back within 10 minutes. Try again.".to_string())??;
    session
        .handle_callback_with_issuer(&back.code, &back.state, back.issuer.as_deref())
        .await
        .map_err(|e| format!("{site} didn't accept the sign-in: {e}"))?;
    Ok(())
}

/// Forget the server's sign-in.
pub fn sign_out(url: &str) -> Result<(), String> {
    store::delete(&account(url))
}

/// An HTTP client that sends the saved sign-in's token (refreshing it when
/// it runs out), or None when there's no sign-in for this address.
pub async fn client(url: &str) -> Result<Option<AuthClient<reqwest::Client>>, String> {
    if !signed_in(url) {
        return Ok(None);
    }
    let mut m = manager(url, KeychainStore { account: account(url) }).await?;
    match m.initialize_from_store().await {
        Ok(true) => Ok(Some(AuthClient::new(reqwest::Client::new(), m))),
        // Nothing saved, or the server moved to another authorization server: sign in again.
        Ok(false) => Err(SIGN_IN_AGAIN.into()),
        Err(e) => Err(say(&e)),
    }
}

/// A connection error, in words, when it means the server wants a sign-in.
pub fn explain(error: &str, signed_in: bool) -> Option<String> {
    let auth = error.contains("Auth required") || error.contains("AuthRequired") || error.contains("401");
    auth.then(|| {
        if signed_in {
            SIGN_IN_AGAIN.into()
        } else {
            "it wants you to sign in: MCP panel › the server's Sign in button".into()
        }
    })
}
