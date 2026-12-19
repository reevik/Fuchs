import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  mcpAdd,
  mcpConnect,
  mcpList,
  mcpNeedsSignIn,
  mcpRemove,
  mcpSetEnabled,
  mcpSignIn,
  mcpSignOut,
  mcpUpdate,
  openMcpConfig,
  type McpServerView,
} from "../lib/api";

interface Props {
  /** The open vault: local servers start in it, as they do for the chat. */
  root: string | null;
}

const STATUS: Record<McpServerView["status"], { label: string; color: string }> = {
  connected: { label: "Connected", color: "#1a7f37" },
  connecting: { label: "Connecting…", color: "#9a6700" },
  failed: { label: "Failed", color: "#d1242f" },
  idle: { label: "Starts with the agent", color: "var(--text-tertiary)" },
  off: { label: "Off", color: "var(--text-tertiary)" },
};

const TRANSPORT: Record<McpServerView["transport"], string> = { stdio: "local", http: "HTTP", sse: "SSE" };

/** Quote one word for a command line, as a shell would read it back. */
function shq(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
const target = (s: McpServerView) => (s.transport === "stdio" ? [s.command, ...s.args].map(shq).join(" ") : s.url);

const iconBtn = "rounded p-1 text-[var(--text-tertiary)] hover:bg-black/[0.05] hover:text-[var(--text-secondary)]";

/** Settings › MCP Servers: the agent's MCP servers (the app's
 *  mcp_servers.json), each switched on or off, edited, connected, signed in
 *  to, and the file itself one click away. */
export default function McpSettings({ root }: Props) {
  const qc = useQueryClient();
  const key = ["mcp-servers", root];
  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: key,
    queryFn: () => mcpList(root),
    // Picks up edits made to the file by hand, and connections the agent made.
    refetchInterval: 5000,
  });
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);

  const refresh = () => qc.invalidateQueries({ queryKey: ["mcp-servers"] });
  const act = async (f: () => Promise<unknown>, done?: string) => {
    setMsg(null);
    try {
      await f();
      if (done) setMsg({ text: done, error: false });
    } catch (e) {
      setMsg({ text: String(e), error: true });
    } finally {
      void refresh();
    }
  };
  const editJson = () => void act(() => openMcpConfig());

  const servers = data?.servers ?? [];
  const connected = servers.filter((s) => s.status === "connected").length;

  return (
    <section>
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
          MCP servers give the Editorial chat's agent more tools — your issue tracker, a database, a calendar. Their
          tools reach it as <span className="font-mono text-[11px]">mcp__server__tool</span>.
        </p>
        <button onClick={() => void refetch()} title="Refresh" className={iconBtn}>
          <RefreshIcon spinning={isFetching} />
        </button>
        <button onClick={editJson} title="Edit mcp_servers.json" className={iconBtn}>
          <BracesIcon />
        </button>
        <button onClick={() => setAdding((a) => !a)} title="Add a server" className={iconBtn}>
          <PlusIcon />
        </button>
      </div>

      <p className="mt-1 text-[11px] text-[var(--text-tertiary)]" title={data?.file}>
        {servers.length} server{servers.length === 1 ? "" : "s"} · {connected} connected
      </p>

      {msg && (
        <p className={`mt-2 rounded-md px-2 py-1.5 text-[11px] leading-snug ${msg.error ? "bg-red-500/10 text-red-700" : "bg-green-500/10 text-green-700"}`}>
          {msg.text}
        </p>
      )}

      <div className="mt-3">
        {adding && (
          <AddForm
            taken={servers.map((s) => s.name)}
            onCancel={() => setAdding(false)}
            onAdd={async (input) => {
              await mcpAdd(input);
              setAdding(false);
              setMsg({ text: `Added ${input.name}. It starts with the chat's next message (or Connect it now).`, error: false });
              void refresh();
            }}
          />
        )}
        {data?.error ? (
          <div className="py-2 text-[12px] leading-relaxed text-red-700">
            {data.error}{" "}
            <button onClick={editJson} className="text-[var(--accent-strong)] hover:underline">Edit JSON</button>
          </div>
        ) : isLoading ? (
          <p className="py-2 text-[12px] text-[var(--text-tertiary)]">Reading servers…</p>
        ) : servers.length === 0 && !adding ? (
          <div className="rounded-lg border border-dashed border-black/15 px-3 py-4 text-[12px] leading-relaxed text-[var(--text-tertiary)]">
            No MCP servers yet. <button onClick={() => setAdding(true)} className="text-[var(--accent-strong)] hover:underline">Add one</button>, or paste
            a server's config into <button onClick={editJson} className="font-mono text-[11px] text-[var(--accent-strong)] hover:underline">mcp_servers.json</button>.
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {servers.map((s) => <McpRow key={s.name} server={s} root={root} act={act} />)}
          </div>
        )}
      </div>

      {data?.file && (
        <button onClick={editJson} title="Open it in your text editor" className="mt-3 block max-w-full truncate text-left font-mono text-[10px] text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]">
          {data.file.replace(/^\/Users\/[^/]+/, "~")}
        </button>
      )}
    </section>
  );
}

type Act = (f: () => Promise<unknown>, done?: string) => Promise<void>;

function McpRow({ server: s, root, act }: { server: McpServerView; root: string | null; act: Act }) {
  const [editing, setEditing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const meta = STATUS[s.status];
  // A remote server that may want a sign-in: asked once, without credentials.
  const { data: needsSignIn } = useQuery({
    queryKey: ["mcp-needs-sign-in", s.url],
    queryFn: () => mcpNeedsSignIn(s.url),
    enabled: s.canSignIn && !s.signedIn && s.enabled,
    staleTime: 10 * 60_000,
  });
  const run = async (label: string, f: () => Promise<unknown>, done?: string) => {
    setBusy(label);
    await act(f, done);
    setBusy(null);
  };

  return (
    <div className={`group rounded-md px-2 py-1.5 hover:bg-black/[0.05] ${s.enabled ? "" : "opacity-60"}`}>
      <div className="flex items-center gap-2">
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: meta.color }} title={meta.label} />
        <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-primary)]">{s.name}</span>
        <span className="shrink-0 rounded bg-black/[0.06] px-1 text-[9.5px] uppercase tracking-wide text-[var(--text-tertiary)]">{TRANSPORT[s.transport]}</span>
        <span className="min-w-0 flex-1 truncate text-[10px]" style={{ color: meta.color }}>
          {busy ?? (s.status === "connected" ? `${s.tools.length} tool${s.tools.length === 1 ? "" : "s"}` : meta.label)}
        </span>
        <input
          type="checkbox"
          checked={s.enabled}
          title={s.enabled ? "On — click to switch off" : "Off — click to switch on"}
          onChange={(e) => void run(e.target.checked ? "Switching on…" : "Switching off…", () => mcpSetEnabled(s.name, e.target.checked))}
          className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
        />
      </div>

      <div className="mt-0.5 truncate pl-4 font-mono text-[10.5px] text-[var(--text-tertiary)]" title={target(s)}>{target(s)}</div>
      {(s.envKeys.length > 0 || s.headerKeys.length > 0) && (
        <div className="mt-1 flex flex-wrap gap-1 pl-4">
          {s.envKeys.map((k) => <span key={`e${k}`} className="rounded bg-black/[0.05] px-1 font-mono text-[9.5px] text-[var(--text-tertiary)]" title="Environment variable (value hidden)">{k}</span>)}
          {s.headerKeys.map((k) => <span key={`h${k}`} className="rounded bg-black/[0.05] px-1 font-mono text-[9.5px] text-[var(--text-tertiary)]" title="HTTP header (value hidden)">{k}:</span>)}
        </div>
      )}
      {s.error && <div className="mt-1 pl-4 text-[10.5px] leading-snug text-red-700">{s.error}</div>}
      {showTools && s.tools.length > 0 && (
        <div className="mt-1 pl-4 font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]">{s.tools.join(" · ")}</div>
      )}

      {!editing && (
        <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-4 text-[10.5px]">
          {s.enabled && (
            <LinkBtn onClick={() => void run("Connecting…", () => mcpConnect(s.name, root))}>
              {s.status === "connected" ? "Reconnect" : "Connect"}
            </LinkBtn>
          )}
          {s.tools.length > 0 && <LinkBtn onClick={() => setShowTools((v) => !v)}>{showTools ? "Hide tools" : "Tools"}</LinkBtn>}
          <LinkBtn onClick={() => setEditing(true)}>Edit</LinkBtn>
          {s.canSignIn && (s.signedIn ? (
            <LinkBtn onClick={() => void run("Signing out…", () => mcpSignOut(s.name, s.url), `Signed out of ${s.name}.`)}>Sign out</LinkBtn>
          ) : (needsSignIn || s.status === "failed") && (
            <LinkBtn strong onClick={() => void run("Sign in in the browser…", () => mcpSignIn(s.name, s.url), `Signed in to ${s.name}.`)}>Sign in</LinkBtn>
          ))}
          <span className="flex-1" />
          {confirmRemove ? (
            <>
              <LinkBtn danger onClick={() => void run("Removing…", () => mcpRemove(s.name), `Removed ${s.name}.`)}>Remove {s.name}?</LinkBtn>
              <LinkBtn onClick={() => setConfirmRemove(false)}>Keep</LinkBtn>
            </>
          ) : (
            <LinkBtn danger onClick={() => setConfirmRemove(true)}>Remove</LinkBtn>
          )}
        </div>
      )}

      {editing && <EditForm server={s} onDone={() => setEditing(false)} act={act} />}
    </div>
  );
}

function LinkBtn({ onClick, children, danger, strong }: { onClick: () => void; children: React.ReactNode; danger?: boolean; strong?: boolean }) {
  const color = danger ? "text-[var(--text-tertiary)] hover:text-red-600" : strong ? "font-medium text-[var(--accent-strong)]" : "text-[var(--accent-strong)]";
  return <button onClick={onClick} className={`${color} hover:underline`}>{children}</button>;
}

function AddForm({ taken, onAdd, onCancel }: { taken: string[]; onAdd: (i: Parameters<typeof mcpAdd>[0]) => Promise<void>; onCancel: () => void }) {
  const [transport, setTransport] = useState<"stdio" | "http">("stdio");
  const [name, setName] = useState("");
  const [commandLine, setCommandLine] = useState("");
  const [url, setUrl] = useState("");
  const [pairs, setPairs] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (taken.includes(name.trim())) return setError(`There's already a server called ${name.trim()}.`);
    setBusy(true);
    setError(null);
    try {
      await onAdd({ name: name.trim(), transport, commandLine, url, env: transport === "stdio" ? pairs : "", headers: transport === "http" ? pairs : "" });
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="mb-3 flex flex-col gap-1.5 rounded-md border border-black/10 p-2" autoComplete="off">
      <div className="flex gap-1 text-[11px]">
        {(["stdio", "http"] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTransport(t)}
            className={`flex-1 rounded px-2 py-1 ${transport === t ? "bg-[var(--accent)] text-white" : "bg-black/[0.05] text-[var(--text-secondary)] hover:bg-black/[0.08]"}`}
          >
            {t === "stdio" ? "Local command" : "Remote (HTTP)"}
          </button>
        ))}
      </div>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. github" spellCheck={false} autoFocus className="field px-2 py-1 text-[12px]" />
      {transport === "stdio" ? (
        <input value={commandLine} onChange={(e) => setCommandLine(e.target.value)} placeholder="npx -y @modelcontextprotocol/server-github" spellCheck={false} className="field px-2 py-1 font-mono text-[11px]" />
      ) : (
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" spellCheck={false} className="field px-2 py-1 font-mono text-[11px]" />
      )}
      <textarea
        value={pairs}
        onChange={(e) => setPairs(e.target.value)}
        rows={2}
        spellCheck={false}
        placeholder={transport === "stdio" ? "Environment, one per line: GITHUB_TOKEN=…" : "Headers, one per line: Authorization: Bearer …\n(or leave empty and Sign in)"}
        className="field resize-y px-2 py-1 font-mono text-[11px]"
      />
      {error && <p className="text-[11px] leading-snug text-red-700">{error}</p>}
      <div className="flex justify-end gap-1.5">
        <button type="button" onClick={onCancel} className="btn-bezel px-2.5 py-0.5 text-[11.5px]">Cancel</button>
        <button type="submit" disabled={busy || !name.trim()} className="btn-bezel px-2.5 py-0.5 text-[11.5px] font-medium disabled:opacity-50">{busy ? "Adding…" : "Add"}</button>
      </div>
    </form>
  );
}

function EditForm({ server: s, onDone, act }: { server: McpServerView; onDone: () => void; act: Act }) {
  const stdio = s.transport === "stdio";
  const [line, setLine] = useState(target(s));
  const keys = stdio ? s.envKeys : s.headerKeys;
  const [dropped, setDropped] = useState<string[]>([]);
  const [pairs, setPairs] = useState("");

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    await act(async () => {
      await mcpUpdate(s.name, {
        ...(stdio ? { commandLine: line, env: pairs, removeEnv: dropped } : { url: line, headers: pairs, removeHeaders: dropped }),
      });
      onDone();
    }, `Saved ${s.name}.`);
  };

  return (
    <form onSubmit={(e) => void save(e)} className="mt-1.5 flex flex-col gap-1.5 pl-4" autoComplete="off">
      <input value={line} onChange={(e) => setLine(e.target.value)} spellCheck={false} autoFocus className="field px-2 py-1 font-mono text-[11px]" />
      {keys.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {keys.map((k) => {
            const gone = dropped.includes(k);
            return (
              <button
                key={k}
                type="button"
                onClick={() => setDropped((d) => (gone ? d.filter((x) => x !== k) : [...d, k]))}
                title={gone ? "Keep it" : "Remove it (its value stays hidden)"}
                className={`rounded px-1 font-mono text-[10px] ${gone ? "bg-red-500/10 text-red-700 line-through" : "bg-black/[0.05] text-[var(--text-secondary)]"}`}
              >
                {k}{stdio ? "" : ":"} ×
              </button>
            );
          })}
        </div>
      )}
      <textarea
        value={pairs}
        onChange={(e) => setPairs(e.target.value)}
        rows={2}
        spellCheck={false}
        placeholder={stdio ? "Add or change, one per line: KEY=value" : "Add or change, one per line: Name: value"}
        className="field resize-y px-2 py-1 font-mono text-[11px]"
      />
      <div className="flex justify-end gap-1.5">
        <button type="button" onClick={onDone} className="btn-bezel px-2.5 py-0.5 text-[11.5px]">Cancel</button>
        <button type="submit" className="btn-bezel px-2.5 py-0.5 text-[11.5px] font-medium">Save</button>
      </div>
    </form>
  );
}

function RefreshIcon({ spinning }: { spinning?: boolean }) {
  return <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={spinning ? "animate-spin" : ""}><path d="M21 12a9 9 0 1 1-2.6-6.3M21 3v6h-6" /></svg>;
}
function PlusIcon() {
  return <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>;
}
function BracesIcon() {
  return <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M8 4H7a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2 2 2 0 0 1 2 2v4a2 2 0 0 0 2 2h1M16 4h1a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2 2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-1" /></svg>;
}
