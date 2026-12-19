use super::*;

struct Tmp(PathBuf);
impl Tmp {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!("fuchs-mcp-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        Tmp(p)
    }
    fn file(&self) -> PathBuf {
        self.0.join(FILE_NAME)
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn entries_read_the_way_common_configs_mean_them() {
    let local = from_entry("gh", &json!({ "command": "npx", "args": ["-y", "server-github"], "env": { "TOKEN": "t" } }));
    assert_eq!((local.transport.as_str(), local.command.as_str(), local.args.len(), local.enabled), ("stdio", "npx", 2, true));
    assert_eq!(local.env["TOKEN"], "t");
    let remote = from_entry("lin", &json!({ "type": "http", "url": "https://mcp.linear.app/mcp" }));
    assert_eq!((remote.transport.as_str(), remote.url.as_str()), ("http", "https://mcp.linear.app/mcp"));
    // No type with a url is streamable HTTP; Gemini's httpUrl too; sse when it says so.
    assert_eq!(from_entry("a", &json!({ "url": "https://x/mcp" })).transport, "http");
    assert_eq!(from_entry("b", &json!({ "httpUrl": "https://x/mcp" })).url, "https://x/mcp");
    assert_eq!(from_entry("c", &json!({ "type": "sse", "url": "https://x/sse" })).transport, "sse");
    assert!(!from_entry("d", &json!({ "command": "x", "enabled": false })).enabled);
    assert!(!from_entry("e", &json!({ "command": "x", "disabled": true })).enabled);
}

#[test]
fn the_panel_changes_the_file_and_keeps_the_rest() {
    let t = Tmp::new("edit");
    std::fs::write(
        t.file(),
        r#"{ "theme": "kept", "mcpServers": { "zeta": { "command": "z", "timeout": 30 }, "alpha": { "url": "https://a/mcp" } } }"#,
    )
    .unwrap();
    let input = AddInput {
        name: "fs".into(),
        transport: "stdio".into(),
        command_line: r#"npx -y "@scope/server fs" /tmp"#.into(),
        url: String::new(),
        env: "A=1\n\nB = two".into(),
        headers: String::new(),
    };
    add(&t.file(), parse_input(input).unwrap()).unwrap();
    let names: Vec<String> = read_servers(&t.file()).unwrap().into_iter().map(|s| s.name).collect();
    assert_eq!(names, ["zeta", "alpha", "fs"], "order kept, new one last");
    let fs = read_servers(&t.file()).unwrap().into_iter().find(|s| s.name == "fs").unwrap();
    assert_eq!(fs.args, ["-y", "@scope/server fs", "/tmp"]);
    assert_eq!(fs.env["B"], "two");
    assert!(add(&t.file(), McpServer { name: "fs".into(), transport: "stdio".into(), command: "x".into(), enabled: true, ..Default::default() }).is_err());

    // A new command line; an env value changed, one dropped; the others' values kept.
    let edit = EditInput { command_line: Some("uvx fs-server".into()), env: "B=three".into(), remove_env: vec!["A".into()], ..Default::default() };
    update(&t.file(), "fs", edit).unwrap();
    // An unknown key of an entry stays.
    update(&t.file(), "zeta", EditInput { command_line: Some("z --fast".into()), ..Default::default() }).unwrap();
    set_enabled(&t.file(), "alpha", false).unwrap();
    remove(&t.file(), "nope").unwrap_err();

    let root: Value = serde_json::from_str(&std::fs::read_to_string(t.file()).unwrap()).unwrap();
    assert_eq!(root["theme"], "kept");
    assert_eq!(root["mcpServers"]["zeta"]["timeout"], 30);
    assert_eq!(root["mcpServers"]["zeta"]["args"], json!(["--fast"]));
    assert_eq!(root["mcpServers"]["fs"], json!({ "command": "uvx", "args": ["fs-server"], "env": { "B": "three" } }));
    assert_eq!(root["mcpServers"]["alpha"]["enabled"], false);
    set_enabled(&t.file(), "alpha", true).unwrap();
    remove(&t.file(), "zeta").unwrap();
    let root: Value = serde_json::from_str(&std::fs::read_to_string(t.file()).unwrap()).unwrap();
    assert_eq!(root["mcpServers"]["alpha"], json!({ "url": "https://a/mcp" }), "on/off only touches the switch");
    assert!(root["mcpServers"].get("zeta").is_none());
}

#[test]
fn a_bad_file_or_input_is_explained() {
    let t = Tmp::new("bad");
    assert!(read_servers(&t.file()).unwrap().is_empty(), "no file yet: no servers");
    std::fs::write(t.file(), "{ not json").unwrap();
    assert!(read_servers(&t.file()).unwrap_err().contains("isn't valid JSON"));
    let input = |name: &str, transport: &str, cmd: &str, url: &str| AddInput {
        name: name.into(),
        transport: transport.into(),
        command_line: cmd.into(),
        url: url.into(),
        env: String::new(),
        headers: String::new(),
    };
    assert!(parse_input(input("x", "stdio", "", "")).is_err());
    assert!(parse_input(input("x", "stdio", "npx 'open", "")).is_err());
    assert!(check(&parse_input(input("bad name", "stdio", "npx", "")).unwrap()).is_err());
    assert!(check(&parse_input(input("x", "http", "", "ftp://x")).unwrap()).is_err());
    let mut i = input("x", "http", "", "https://x/mcp");
    i.headers = "Authorization: Bearer abc\nX-Team: core".into();
    let s = parse_input(i).unwrap();
    assert_eq!(s.headers["Authorization"], "Bearer abc");
    assert!(signin::has_own_auth(&s) && !signin::applies(&s));
}

#[test]
fn tool_names_are_namespaced_and_safe() {
    assert_eq!(tool_name("git hub", "create.issue"), "mcp__git_hub__create_issue");
    assert_eq!(server_of("mcp__github__create_issue"), Some("github"));
    assert_eq!(server_of("read"), None);
    assert!(tool_name(&"s".repeat(80), "t").len() <= 64);
}
