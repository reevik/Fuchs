//! The built-in agent's MCP servers, as Paw Agent has them.
//!
//! The list is `mcp_servers.json` in the app's config directory (beside
//! `projects.json`), in the shape most MCP clients share, so an entry can be
//! pasted in from a server's README:
//!
//! ```json
//! { "mcpServers": {
//!     "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
//!                 "env": { "GITHUB_TOKEN": "…" } },
//!     "linear": { "type": "http", "url": "https://mcp.linear.app/mcp" },
//!     "old":    { "command": "…", "enabled": false } } }
//! ```
//!
//! The MCP panel changes it (and opens it in an editor for anything else);
//! keys of an entry it doesn't know are kept. Env and header values never
//! reach the panel: it sees their names only.
//!
//! Servers stay connected between prompts (a local server started per prompt
//! would cost seconds each time): a connection is kept per server and is
//! remade when its settings or the project change, or once it has ended.
//! One that failed is tried again after [`RETRY_AFTER`], or from the panel.

use rig_rmcp::{McpConnection, McpTool};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, OnceLock};
use std::time::{Duration, Instant};

#[path = "mcp_signin.rs"]
pub mod signin;

const FILE_NAME: &str = "mcp_servers.json";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const RETRY_AFTER: Duration = Duration::from_secs(5 * 60);

static CONFIG_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Where the app keeps its settings (set once, at start-up).
pub fn set_config_dir(dir: PathBuf) {
    let _ = CONFIG_DIR.set(dir);
}

fn config_file() -> Result<PathBuf, String> {
    CONFIG_DIR.get().map(|d| d.join(FILE_NAME)).ok_or_else(|| "The app's config folder isn't known yet.".to_string())
}

// ---------------------------------------------------------------------------
// The servers and their file
// ---------------------------------------------------------------------------

/// One MCP server.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct McpServer {
    pub name: String,
    /// "stdio" (a local command), "http" (streamable HTTP) or "sse".
    pub transport: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub enabled: bool,
}

fn strs(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
}

fn str_map(v: Option<&Value>) -> BTreeMap<String, String> {
    v.and_then(Value::as_object)
        .map(|o| o.iter().map(|(k, x)| (k.clone(), x.as_str().map(String::from).unwrap_or_else(|| x.to_string()))).collect())
        .unwrap_or_default()
}

fn text(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

/// An entry of the file, read the way the common MCP configs mean it.
fn from_entry(name: &str, e: &Value) -> McpServer {
    let ty = text(e, "type");
    let command = text(e, "command");
    let http_url = text(e, "httpUrl");
    let (transport, url) = if !command.is_empty() || ty == "stdio" {
        ("stdio", String::new())
    } else if !http_url.is_empty() {
        ("http", http_url)
    } else if ty == "sse" {
        ("sse", text(e, "url"))
    } else {
        ("http", text(e, "url"))
    };
    McpServer {
        name: name.to_string(),
        transport: transport.into(),
        command,
        args: strs(e.get("args")),
        env: str_map(e.get("env")),
        url,
        headers: str_map(e.get("headers")),
        enabled: e.get("enabled").and_then(Value::as_bool).unwrap_or(true) && e.get("disabled").and_then(Value::as_bool) != Some(true),
    }
}

/// Keys [`from_entry`] reads: replaced on a change; any other key is kept.
const OWN_KEYS: [&str; 9] = ["type", "command", "args", "env", "url", "httpUrl", "headers", "enabled", "disabled"];

/// The server as an entry of the file, on top of what its old entry held.
fn to_entry(s: &McpServer, old: Option<&Value>) -> Value {
    let mut o = old.and_then(Value::as_object).cloned().unwrap_or_default();
    o.retain(|k, _| !OWN_KEYS.contains(&k.as_str()));
    if s.transport == "stdio" {
        o.insert("command".into(), json!(s.command));
        o.insert("args".into(), json!(s.args));
        if !s.env.is_empty() {
            o.insert("env".into(), json!(s.env));
        }
    } else {
        o.insert("type".into(), json!(s.transport));
        o.insert("url".into(), json!(s.url));
        if !s.headers.is_empty() {
            o.insert("headers".into(), json!(s.headers));
        }
    }
    if !s.enabled {
        o.insert("enabled".into(), json!(false));
    }
    Value::Object(o)
}

/// The file as JSON: `{}` while there is none.
fn read_root(path: &Path) -> Result<Value, String> {
    match std::fs::read_to_string(path) {
        Ok(t) if t.trim().is_empty() => Ok(json!({})),
        Ok(t) => {
            let v: Value = serde_json::from_str(&t).map_err(|e| format!("{} isn't valid JSON ({e}). Fix it with Edit JSON.", path.display()))?;
            if v.is_object() {
                Ok(v)
            } else {
                Err(format!("{} should hold a JSON object.", path.display()))
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(format!("Couldn't read {}: {e}", path.display())),
    }
}

/// Every server in the file, in its order.
pub fn read_servers(path: &Path) -> Result<Vec<McpServer>, String> {
    let root = read_root(path)?;
    Ok(root.get("mcpServers").and_then(Value::as_object).map(|m| m.iter().map(|(n, e)| from_entry(n, e)).collect()).unwrap_or_default())
}

/// Write `text` to `path` in one step (a reader never sees half a file).
fn write_file(path: &Path, text: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("Couldn't write {}: {e}", path.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("Couldn't write {}: {e}", path.display()))
}

/// Change the file's server map; the rest of the file stays as it was.
fn edit_file(path: &Path, f: impl FnOnce(&mut Map<String, Value>) -> Result<(), String>) -> Result<(), String> {
    let mut root = read_root(path)?;
    let obj = root.as_object_mut().expect("read_root returns an object");
    let servers = obj.entry("mcpServers").or_insert_with(|| json!({}));
    let servers = servers.as_object_mut().ok_or("Its \"mcpServers\" isn't a JSON object. Fix it with Edit JSON.")?;
    f(servers)?;
    write_file(path, &(serde_json::to_string_pretty(&root).map_err(|e| e.to_string())? + "\n"))
}

pub fn valid_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 64 && n.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
}

fn check(s: &McpServer) -> Result<(), String> {
    if !valid_name(&s.name) {
        return Err("A server name uses letters, digits, - _ and . (up to 64).".into());
    }
    match s.transport.as_str() {
        "stdio" if s.command.trim().is_empty() => Err("A local server needs a command.".into()),
        "http" | "sse" if !(s.url.starts_with("http://") || s.url.starts_with("https://")) => Err("A remote server needs an http(s) URL.".into()),
        "stdio" | "http" | "sse" => Ok(()),
        _ => Err("Pick a local command or an HTTP server.".into()),
    }
}

/// Split a command line the way a shell would (quotes and backslashes).
pub fn split_command(line: &str) -> Result<Vec<String>, String> {
    let mut out = vec![];
    let mut cur = String::new();
    let mut have = false;
    let mut chars = line.chars();
    let mut quote: Option<char> = None;
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some('"'), '\\') => cur.extend(chars.next()),
            (Some(_), c) => cur.push(c),
            (None, '\'' | '"') => {
                quote = Some(c);
                have = true;
            }
            (None, '\\') => {
                cur.extend(chars.next());
                have = true;
            }
            (None, c) if c.is_whitespace() => {
                if have || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                    have = false;
                }
            }
            (None, c) => cur.push(c),
        }
    }
    if quote.is_some() {
        return Err("Unclosed quote in the command.".into());
    }
    if have || !cur.is_empty() {
        out.push(cur);
    }
    Ok(out)
}

/// What the panel sends to add a server: one command line, env and header lines.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AddInput {
    pub name: String,
    pub transport: String,
    #[serde(default)]
    pub command_line: String,
    #[serde(default)]
    pub url: String,
    /// `KEY=value` lines.
    #[serde(default)]
    pub env: String,
    /// `Header: value` lines.
    #[serde(default)]
    pub headers: String,
}

fn lines(text: &str, sep: char, what: &str) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let (k, v) = line.split_once(sep).ok_or(format!("{what}: {line}"))?;
        let k = k.trim();
        if k.is_empty() || k.contains(char::is_whitespace) {
            return Err(format!("“{k}” isn't a name ({line})."));
        }
        out.insert(k.to_string(), v.trim().to_string());
    }
    Ok(out)
}

pub fn parse_input(i: AddInput) -> Result<McpServer, String> {
    let mut s = McpServer { name: i.name.trim().into(), transport: i.transport, enabled: true, ..Default::default() };
    if s.transport == "stdio" {
        let mut parts = split_command(i.command_line.trim())?;
        if parts.is_empty() {
            return Err("A local server needs a command.".into());
        }
        s.command = parts.remove(0);
        s.args = parts;
        s.env = lines(&i.env, '=', "Env lines are KEY=value")?;
    } else {
        s.url = i.url.trim().into();
        s.headers = lines(&i.headers, ':', "Header lines are Name: value")?;
    }
    Ok(s)
}

/// What the panel sends to change a server: its command line or address,
/// new values for env vars and headers by name (the others keep theirs, which
/// the panel never sees), and the names to drop.
#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct EditInput {
    #[serde(default)]
    pub command_line: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    /// `KEY=value` lines to add or change.
    #[serde(default)]
    pub env: String,
    /// `Header: value` lines to add or change.
    #[serde(default)]
    pub headers: String,
    #[serde(default)]
    pub remove_env: Vec<String>,
    #[serde(default)]
    pub remove_headers: Vec<String>,
}

/// The server as edited: what the edit leaves out stays as it was.
pub fn edited(old: &McpServer, e: EditInput) -> Result<McpServer, String> {
    let mut s = old.clone();
    if s.transport == "stdio" {
        if let Some(line) = e.command_line {
            let mut parts = split_command(line.trim())?;
            if parts.is_empty() {
                return Err("A local server needs a command.".into());
            }
            s.command = parts.remove(0);
            s.args = parts;
        }
    } else if let Some(url) = e.url {
        s.url = url.trim().into();
    }
    for k in &e.remove_env {
        s.env.remove(k.trim());
    }
    for k in &e.remove_headers {
        s.headers.remove(k.trim());
    }
    s.env.extend(lines(&e.env, '=', "Env lines are KEY=value")?);
    s.headers.extend(lines(&e.headers, ':', "Header lines are Name: value")?);
    Ok(s)
}

pub fn add(path: &Path, server: McpServer) -> Result<(), String> {
    check(&server)?;
    edit_file(path, |m| {
        if m.contains_key(&server.name) {
            return Err(format!("There's already a server called {}.", server.name));
        }
        m.insert(server.name.clone(), to_entry(&server, None));
        Ok(())
    })
}

pub fn update(path: &Path, name: &str, edit: EditInput) -> Result<(), String> {
    edit_file(path, |m| {
        let raw = m.get(name).cloned().ok_or_else(|| format!("{name} isn't there any more."))?;
        let old = from_entry(name, &raw);
        let new = edited(&old, edit)?;
        check(&new)?;
        if new != old {
            m.insert(name.to_string(), to_entry(&new, Some(&raw)));
        }
        Ok(())
    })
}

pub fn remove(path: &Path, name: &str) -> Result<(), String> {
    edit_file(path, |m| m.shift_remove(name).map(|_| ()).ok_or_else(|| format!("{name} isn't there any more.")))
}

pub fn set_enabled(path: &Path, name: &str, enabled: bool) -> Result<(), String> {
    edit_file(path, |m| {
        let e = m.get_mut(name).and_then(Value::as_object_mut).ok_or_else(|| format!("{name} isn't there any more."))?;
        e.remove("disabled");
        if enabled {
            e.remove("enabled");
        } else {
            e.insert("enabled".into(), json!(false));
        }
        Ok(())
    })
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

/// A tool name the providers accept (`^[a-zA-Z0-9_-]{1,64}$`): `mcp__server__tool`.
pub fn tool_name(server: &str, tool: &str) -> String {
    let clean = |s: &str| s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect::<String>();
    let mut n = format!("mcp__{}__{}", clean(server), clean(tool));
    n.truncate(64);
    n
}

/// The server a model-visible tool name belongs to, for status lines.
pub fn server_of(tool: &str) -> Option<&str> {
    tool.strip_prefix("mcp__")?.split("__").next()
}

/// The PATH a login shell has: an app opened from the Finder gets a bare one,
/// without the folders `npx`, `uvx` or `docker` live in.
fn login_path() -> &'static str {
    static PATH: OnceLock<String> = OnceLock::new();
    PATH.get_or_init(|| {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let found = std::process::Command::new(shell)
            .args(["-lc", "printf %s \"$PATH\""])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|p| !p.is_empty());
        found.unwrap_or_else(|| std::env::var("PATH").unwrap_or_default())
    })
}

async fn connect_one(s: &McpServer, cwd: Option<&Path>) -> Result<(McpConnection, Vec<McpTool>), String> {
    use rmcp::ServiceExt;
    let service = match s.transport.as_str() {
        "stdio" => {
            let mut cmd = tokio::process::Command::new(&s.command);
            cmd.args(&s.args).envs(&s.env);
            if !s.env.contains_key("PATH") {
                cmd.env("PATH", login_path());
            }
            if let Some(dir) = cwd {
                cmd.current_dir(dir);
            }
            let (transport, _) = rmcp::transport::TokioChildProcess::builder(cmd)
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|e| format!("couldn't start {}: {e}", s.command))?;
            ().serve(transport).await.map_err(|e| e.to_string())?
        }
        "http" => {
            use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
            let mut config = StreamableHttpClientTransportConfig::with_uri(s.url.clone());
            let mut custom = HashMap::new();
            for (k, v) in &s.headers {
                if k.eq_ignore_ascii_case("authorization") {
                    // The transport adds "Bearer " itself.
                    config = config.auth_header(v.strip_prefix("Bearer ").unwrap_or(v).to_string());
                } else {
                    let name = http::HeaderName::from_bytes(k.as_bytes()).map_err(|_| format!("bad header name {k}"))?;
                    let value = http::HeaderValue::from_str(v).map_err(|_| format!("bad value for header {k}"))?;
                    custom.insert(name, value);
                }
            }
            if !custom.is_empty() {
                config = config.custom_headers(custom);
            }
            // A server signed in to from the panel: its saved token, refreshed when it runs out.
            let signed = if signin::applies(s) { signin::client(&s.url).await? } else { None };
            let had_sign_in = signed.is_some();
            let served = match signed {
                Some(client) => ().serve(rmcp::transport::StreamableHttpClientTransport::with_client(client, config)).await,
                None => ().serve(rmcp::transport::StreamableHttpClientTransport::from_config(config)).await,
            };
            served.map_err(|e| {
                let e = e.to_string();
                if signin::has_own_auth(s) {
                    e
                } else {
                    signin::explain(&e, had_sign_in).unwrap_or(e)
                }
            })?
        }
        _ => return Err("SSE servers aren't supported; use the server's streamable HTTP URL.".into()),
    };
    let conn = McpConnection::new(service);
    let tools = conn.tools().await.map_err(|e| e.to_string())?;
    let tools = tools
        .into_iter()
        .map(|t| {
            let name = rig_core::message::ToolName::try_from(tool_name(&s.name, t.name())).map_err(|e| e.to_string())?;
            Ok(t.with_name(name))
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok((conn, tools))
}

enum Outcome {
    Up { conn: McpConnection, tools: Vec<McpTool> },
    Down { why: String, at: Instant },
}

struct Live {
    /// The settings (and, for a local server, the folder) it was made with.
    key: String,
    outcome: Outcome,
}

/// Connections by server name.
static POOL: LazyLock<tokio::sync::Mutex<HashMap<String, Live>>> = LazyLock::new(Default::default);

/// A local server runs in the project's folder; a remote one is the same everywhere.
fn key(s: &McpServer, cwd: Option<&Path>) -> String {
    let dir = if s.transport == "stdio" { cwd.map(|d| d.display().to_string()) } else { None };
    format!("{}|{}", serde_json::to_string(s).unwrap_or_default(), dir.unwrap_or_default())
}

fn usable(live: &Live, key: &str) -> bool {
    live.key == key
        && match &live.outcome {
            Outcome::Up { conn, .. } => !conn.is_closed(),
            Outcome::Down { at, .. } => at.elapsed() < RETRY_AFTER,
        }
}

fn close(live: Live) {
    if let Outcome::Up { conn, .. } = live.outcome {
        tokio::spawn(async move { conn.close().await });
    }
}

/// Make the pool match the enabled `servers`: drop the rest, (re)connect any
/// that need it (side by side). `force` names a server to connect afresh.
async fn sync(servers: &[McpServer], cwd: Option<&Path>, force: Option<&str>, on_status: &mut impl FnMut(&str)) {
    let mut pool = POOL.lock().await;
    let gone: Vec<String> = pool.keys().filter(|n| !servers.iter().any(|s| s.enabled && &s.name == *n)).cloned().collect();
    for n in gone {
        if let Some(live) = pool.remove(&n) {
            close(live);
        }
    }
    let todo: Vec<&McpServer> = servers
        .iter()
        .filter(|s| s.enabled)
        .filter(|s| force == Some(s.name.as_str()) || !pool.get(&s.name).is_some_and(|l| usable(l, &key(s, cwd))))
        .collect();
    if todo.is_empty() {
        return;
    }
    on_status(if todo.len() == 1 { "Starting an MCP server" } else { "Starting MCP servers" });
    let attempts = todo.iter().map(|s| async move {
        let r = match tokio::time::timeout(CONNECT_TIMEOUT, connect_one(s, cwd)).await {
            Ok(r) => r,
            Err(_) => Err(format!("no answer within {} s", CONNECT_TIMEOUT.as_secs())),
        };
        (s, r)
    });
    for (s, r) in futures::future::join_all(attempts).await {
        let outcome = match r {
            Ok((conn, tools)) => Outcome::Up { conn, tools },
            Err(why) => Outcome::Down { why, at: Instant::now() },
        };
        if let Some(old) = pool.insert(s.name.clone(), Live { key: key(s, cwd), outcome }) {
            close(old);
        }
    }
}

/// The tools of every enabled server, for one prompt; only those the server
/// marks read-only when `read_only`. A server that can't be reached is left
/// out and reported (`name: why`).
pub async fn tools_for(cwd: Option<&Path>, read_only: bool, on_status: &mut impl FnMut(&str)) -> (Vec<McpTool>, Vec<String>) {
    let Ok(path) = config_file() else { return (vec![], vec![]) };
    let servers = match tokio::task::spawn_blocking(move || read_servers(&path)).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return (vec![], vec![e]),
        Err(e) => return (vec![], vec![e.to_string()]),
    };
    if !servers.iter().any(|s| s.enabled) && POOL.lock().await.is_empty() {
        return (vec![], vec![]);
    }
    sync(&servers, cwd, None, on_status).await;
    let pool = POOL.lock().await;
    let (mut tools, mut failed) = (vec![], vec![]);
    for s in servers.iter().filter(|s| s.enabled) {
        match pool.get(&s.name).map(|l| &l.outcome) {
            Some(Outcome::Up { tools: t, .. }) => tools.extend(
                t.iter()
                    .filter(|t| !read_only || t.definition().annotations.as_ref().and_then(|a| a.read_only_hint) == Some(true))
                    .cloned(),
            ),
            Some(Outcome::Down { why, .. }) => failed.push(format!("{}: {why}", s.name)),
            None => {}
        }
    }
    (tools, failed)
}

/// Close a server's connection (it was changed, switched off or removed).
async fn forget(name: &str) {
    if let Some(live) = POOL.lock().await.remove(name) {
        close(live);
    }
}

// ---------------------------------------------------------------------------
// What the panel sees, and its commands
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerView {
    pub name: String,
    pub transport: String,
    pub command: String,
    pub args: Vec<String>,
    pub env_keys: Vec<String>,
    pub url: String,
    pub header_keys: Vec<String>,
    pub enabled: bool,
    /// "connected" | "connecting" | "failed" | "idle" (not started for this
    /// project yet) | "off".
    pub status: String,
    /// Why it failed.
    pub error: Option<String>,
    /// The server's own names for its tools, while connected.
    pub tools: Vec<String>,
    /// A remote server without its own Authorization header: it can be signed in to.
    pub can_sign_in: bool,
    /// A sign-in is saved for its address.
    pub signed_in: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpReport {
    pub file: String,
    pub servers: Vec<ServerView>,
    /// The file couldn't be read.
    pub error: Option<String>,
}

async fn report(root: Option<&Path>) -> Result<McpReport, String> {
    let path = config_file()?;
    let p = path.clone();
    let read = tokio::task::spawn_blocking(move || read_servers(&p)).await.map_err(|e| e.to_string())?;
    let (servers, error) = match read {
        Ok(s) => (s, None),
        Err(e) => (vec![], Some(e)),
    };
    // Servers being started hold the pool: say so rather than wait for them.
    let pool = POOL.try_lock().ok();
    let views = servers
        .iter()
        .map(|s| {
            let live = pool.as_ref().and_then(|p| p.get(&s.name)).filter(|l| l.key == key(s, root));
            let (status, error, tools) = match live.map(|l| &l.outcome) {
                _ if pool.is_none() => ("connecting", None, vec![]),
                Some(Outcome::Up { conn, tools }) if !conn.is_closed() => {
                    ("connected", None, tools.iter().map(|t| t.definition().name.to_string()).collect())
                }
                Some(Outcome::Down { why, .. }) => ("failed", Some(why.clone()), vec![]),
                _ => ("idle", None, vec![]),
            };
            let can_sign_in = signin::applies(s);
            ServerView {
                name: s.name.clone(),
                transport: s.transport.clone(),
                command: s.command.clone(),
                args: s.args.clone(),
                env_keys: s.env.keys().cloned().collect(),
                url: s.url.clone(),
                header_keys: s.headers.keys().cloned().collect(),
                enabled: s.enabled,
                status: if s.enabled { status.into() } else { "off".into() },
                error,
                tools,
                can_sign_in,
                signed_in: can_sign_in && signin::signed_in(&s.url),
            }
        })
        .collect();
    Ok(McpReport { file: path.display().to_string(), servers: views, error })
}

fn root_path(root: &Option<String>) -> Option<PathBuf> {
    root.as_deref().filter(|r| !r.is_empty()).map(PathBuf::from)
}

async fn blocking<T: Send + 'static>(f: impl FnOnce(&Path) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let path = config_file()?;
    tokio::task::spawn_blocking(move || f(&path)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mcp_list(root: Option<String>) -> Result<McpReport, String> {
    report(root_path(&root).as_deref()).await
}

#[tauri::command]
pub async fn mcp_add(server: AddInput) -> Result<(), String> {
    let server = parse_input(server)?;
    blocking(move |p| add(p, server)).await
}

#[tauri::command]
pub async fn mcp_update(name: String, edit: EditInput) -> Result<(), String> {
    let n = name.clone();
    blocking(move |p| update(p, &n, edit)).await?;
    forget(&name).await;
    Ok(())
}

#[tauri::command]
pub async fn mcp_remove(name: String) -> Result<(), String> {
    let n = name.clone();
    blocking(move |p| remove(p, &n)).await?;
    forget(&name).await;
    Ok(())
}

#[tauri::command]
pub async fn mcp_set_enabled(name: String, enabled: bool) -> Result<(), String> {
    let n = name.clone();
    blocking(move |p| set_enabled(p, &n, enabled)).await?;
    if !enabled {
        forget(&name).await;
    }
    Ok(())
}

/// Connect to one server now (afresh), for the panel's Connect button.
#[tauri::command]
pub async fn mcp_connect(name: String, root: Option<String>) -> Result<McpReport, String> {
    let root = root_path(&root);
    let servers = blocking(read_servers).await?;
    if !servers.iter().any(|s| s.name == name && s.enabled) {
        return Err(format!("{name} is switched off or gone."));
    }
    sync(&servers, root.as_deref(), Some(&name), &mut |_: &str| {}).await;
    report(root.as_deref()).await
}

/// The file, created (empty) when there is none, to open in an editor.
#[tauri::command]
pub async fn mcp_config_file() -> Result<String, String> {
    blocking(|p| {
        if !p.exists() {
            write_file(p, "{\n  \"mcpServers\": {}\n}\n")?;
        }
        Ok(p.display().to_string())
    })
    .await
}

/// Sign in to a remote server: the browser opens at its sign-in page; this
/// returns once it's done.
#[tauri::command]
pub async fn mcp_sign_in(app: tauri::AppHandle, name: String, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    signin::sign_in(&name, &url, |page| app.opener().open_url(page, None::<&str>).map_err(|e| format!("Couldn't open the browser: {e}"))).await?;
    forget(&name).await;
    Ok(())
}

#[tauri::command]
pub async fn mcp_sign_out(name: String, url: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || signin::sign_out(&url)).await.map_err(|e| e.to_string())??;
    forget(&name).await;
    Ok(())
}

/// Does a remote server want a sign-in we don't have? Asked once, without credentials.
#[tauri::command]
pub async fn mcp_needs_sign_in(url: String) -> bool {
    !signin::signed_in(&url) && signin::needs_sign_in(&url).await
}

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;
