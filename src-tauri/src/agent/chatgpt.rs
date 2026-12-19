//! ChatGPT Plus/Pro, on the user's ChatGPT subscription (ported from Paw).
//!
//! Rig signs in to ChatGPT (`providers::chatgpt::auth`): the browser opens
//! OpenAI's sign-in page and comes back to a port on localhost, or, when
//! those ports are taken, the user enters a code at OpenAI's device page.
//! Rig's sign-in record goes to the keychain item `chatgpt-oauth`, and Rig
//! renews the token when a request needs one and the saved one has expired.
//! Requests go to ChatGPT's own backend (Rig's ChatGPT dialect).

use rig_core::driver::DynModel;
use rig_core::error::BoxError;
use rig_core::http_client::middleware::{Exchange, HttpMiddleware};
use rig_core::http_client::{self, HeaderMap, HeaderValue};
use rig_core::operation::Completion;
use rig_core::providers::chatgpt::auth::{AuthError, AuthSource, Authenticator, DeviceCodeHandler, SignInMethod, SignInPrompt, TokenStore};
use rig_core::providers::chatgpt::DIALECT;
use rig_core::providers::openai::{wire::Auth, OpenAIConfig};
use rig_core::wasm_compat::WasmBoxedFuture;
use serde_json::Value;
use std::sync::LazyLock;

use super::store;
use super::DeviceCode;

pub const PROVIDER: &str = "chatgpt";
const TOKEN_ITEM: &str = "chatgpt-oauth";
pub const NOT_SIGNED_IN: &str = "Not signed in to ChatGPT. Sign in with ChatGPT in Settings › AI.";

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, BoxError> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.into())
}

/// Rig's token store, kept in the keychain: the record under key `k` is the
/// item `<k>-oauth`.
struct KeychainStore;

impl TokenStore for KeychainStore {
    fn load<'a>(&'a self, key: &'a str) -> WasmBoxedFuture<'a, Result<Option<String>, BoxError>> {
        let item = format!("{key}-oauth");
        Box::pin(async move { blocking(move || store::get(&item)).await })
    }

    fn save<'a>(&'a self, key: &'a str, record: &'a str) -> WasmBoxedFuture<'a, Result<(), BoxError>> {
        let (item, record) = (format!("{key}-oauth"), record.to_string());
        if let Some(email) = login_of(&record) {
            store::set_note(PROVIDER, Some(&email));
        }
        Box::pin(async move { blocking(move || store::set(&item, &record)).await?.map_err(BoxError::from) })
    }

    fn delete<'a>(&'a self, key: &'a str) -> WasmBoxedFuture<'a, Result<(), BoxError>> {
        let item = format!("{key}-oauth");
        store::set_note(PROVIDER, None);
        Box::pin(async move { blocking(move || store::delete(&item)).await?.map_err(BoxError::from) })
    }
}

/// The authenticator requests share: one renewal at a time, and the token
/// kept in memory until it expires. It never starts a sign-in itself.
static SESSIONS: LazyLock<Authenticator> =
    LazyLock::new(|| Authenticator::new(AuthSource::OAuth, KeychainStore, DeviceCodeHandler::default(), false));

fn signed_in_error(e: AuthError) -> String {
    match e {
        AuthError::Message(m) if m.contains("sign-in required") => NOT_SIGNED_IN.into(),
        e => format!("The ChatGPT sign-in couldn't be used: {e}"),
    }
}

/// Puts the account's token and id on every request, renewed when it has expired.
struct SignedIn(Authenticator);

impl HttpMiddleware for SignedIn {
    fn before_request_headers<'a>(&'a self, _exchange: Exchange<'a>, headers: &'a mut HeaderMap) -> WasmBoxedFuture<'a, http_client::Result<()>> {
        Box::pin(async move {
            let ctx = self.0.auth_context(&rig_reqwest::shared()).await.map_err(|e| http_client::Error::Instance(signed_in_error(e).into()))?;
            headers.insert(http::header::AUTHORIZATION, HeaderValue::from_str(&format!("Bearer {}", ctx.api_key.expose()))?);
            if let Some(account) = ctx.account_id.filter(|a| !a.is_empty()) {
                headers.insert("ChatGPT-Account-Id", HeaderValue::from_str(&account)?);
            }
            Ok(())
        })
    }
}

/// `model` on the account's ChatGPT plan.
pub fn model(model: &str) -> DynModel<Completion> {
    // The middleware sends the token; the dialect sends none of its own.
    let mut dialect = DIALECT;
    dialect.quirks.auth = Auth::OptionalBearer;
    OpenAIConfig::with_key(&dialect, String::new())
        .connect(rig_reqwest::shared().with_middleware(SignedIn(SESSIONS.clone())))
        .completion(model)
        .into()
}

/// The plan's models that can call tools, from Rig's catalog.
pub fn list_models() -> Vec<String> {
    rig_core::catalog::Catalog::builtin()
        .iter()
        .filter(|m| m.provider.vendor() == PROVIDER && m.tools && !m.deprecated)
        .map(|m| m.id.clone())
        .collect()
}

pub fn default_model() -> String {
    rig_core::providers::chatgpt::DEFAULT_MODEL.to_string()
}

/// The email in a sign-in record's id token.
fn login_of(record: &str) -> Option<String> {
    use base64::Engine;
    let record: Value = serde_json::from_str(record).ok()?;
    let payload = record.get("id_token")?.as_str()?.split('.').nth(1)?;
    let claims: Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?).ok()?;
    let email = claims.get("email").or_else(|| claims.pointer("/https:~1~1api.openai.com~1profile/email"))?;
    email.as_str().filter(|e| !e.is_empty()).map(String::from)
}

/// Signed in, and as whom.
pub fn status() -> (bool, Option<String>) {
    let signed_in = store::has(TOKEN_ITEM);
    (signed_in, signed_in.then(|| store::note(PROVIDER)).flatten())
}

/// Sign in with ChatGPT in the browser: `page` gets the sign-in page's
/// address and whether the browser opened it. When the localhost ports are
/// taken, `code` gets a code to enter at OpenAI's device page instead.
/// Answers the account's email ("" when unknown).
pub async fn sign_in(mut page: impl FnMut(String, bool) + Send, code: impl Fn(DeviceCode) + Send + Sync + 'static) -> Result<String, String> {
    let handler = DeviceCodeHandler::new(move |p| code(DeviceCode { uri: p.verification_uri, code: p.user_code }));
    let auth = Authenticator::new(AuthSource::OAuth, KeychainStore, handler, true);
    let prompt = |p: SignInPrompt| {
        if let SignInPrompt::Browser(b) = p {
            page(b.authorize_url, b.browser_launched);
        }
    };
    auth.sign_in(&rig_reqwest::shared(), SignInMethod::Browser, prompt).await.map_err(|e| format!("The ChatGPT sign-in didn't go through: {e}"))?;
    SESSIONS.forget();
    Ok(store::blocking(status).await.1.unwrap_or_default())
}

/// Forget the sign-in; OpenAI revokes its tokens (best effort).
pub async fn sign_out() -> Result<(), String> {
    let auth = Authenticator::new(AuthSource::OAuth, KeychainStore, DeviceCodeHandler::default(), false);
    let out = auth.sign_out(&rig_reqwest::shared()).await.map(|_| ()).map_err(|e| format!("Couldn't sign out of ChatGPT: {e}"));
    SESSIONS.forget();
    out
}
