import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import {
  aiCancelSignIn,
  aiConfigure,
  aiDeleteKey,
  aiModels,
  aiProviders,
  aiSetKey,
  aiSignIn,
  aiSignOut,
  aiStatus,
  setAiProvider,
  type AiProvider,
  type DeviceCodeEvent,
} from "../lib/api";

const SIGN_IN_LABEL: Record<string, string> = {
  claude: "Sign in with Claude",
  chatgpt: "Sign in with ChatGPT",
  copilot: "Sign in with GitHub",
  openrouter: "Sign in with OpenRouter",
};

const PROVIDER_NOTE: Record<string, string> = {
  claude:
    "Uses your Claude Pro/Max plan through Claude Code's sign-in. Anthropic reserves subscription use to its own apps and may refuse these requests.",
  chatgpt: "Uses your ChatGPT Plus/Pro plan through OpenAI's Codex sign-in.",
  copilot: "Uses your GitHub Copilot plan through VS Code's GitHub sign-in: enter the code on github.com.",
  openrouter: "Sign in to have OpenRouter make a key for Fuchs, or paste one of your own.",
  anthropic: "An Anthropic Console API key (sk-ant-…).",
  openai: "An OpenAI API key (sk-…).",
  compatible: "Any server that speaks OpenAI's Chat Completions: Ollama (http://localhost:11434/v1), LM Studio, vLLM…",
};

/** Settings › AI: which provider answers, and each provider's sign-in, key and model. */
export default function AiSettings() {
  const qc = useQueryClient();
  const { data: status } = useQuery({ queryKey: ["ai-status"], queryFn: aiStatus });
  const { data: providers, isLoading } = useQuery({ queryKey: ["ai-providers"], queryFn: aiProviders });
  // The device-flow code to show while a sign-in waits for it.
  const [device, setDevice] = useState<DeviceCodeEvent | null>(null);

  useEffect(() => {
    const un = listen<DeviceCodeEvent>("ai:device-code", (e) => setDevice(e.payload));
    return () => void un.then((off) => off());
  }, []);

  const refresh = () => {
    for (const k of ["ai-providers", "ai-status"]) void qc.invalidateQueries({ queryKey: [k] });
  };
  const preferred = status?.preferred ?? "";
  const choose = (id: string) => void setAiProvider(id).then(refresh);

  return (
    <section>
      <div className="flex items-start gap-2.5">
        <span className={`mt-1 h-2 w-2 shrink-0 rounded-full ${!status ? "bg-black/20" : status.status === "ready" ? "bg-green-400" : "bg-yellow-400"}`} />
        <p className="min-w-0 flex-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
          {status?.status === "ready" ? (
            <>
              <span className="font-medium text-[var(--text-primary)]">
                {status.label} · {status.model}
              </span>{" "}
              answers the Editorial chat, Analyze, rephrasing, accents, translation, rating and reorganizing.
            </>
          ) : (
            <>
              <span className="font-medium text-[var(--text-primary)]">No AI provider yet.</span> Fuchs's agent runs
              inside Fuchs on a provider of yours: sign in to one below, or add an API key.
            </>
          )}
        </p>
      </div>

      <h3 className="mt-5 text-[13px] font-semibold text-[var(--text-primary)]">Provider</h3>
      <div className="mt-1.5 flex flex-col gap-0.5">
        <ChoiceRow
          active={preferred === ""}
          label="Automatic"
          note="The first provider you're signed in to, or have a key for."
          onClick={() => choose("")}
        />
        {providers?.map((p) => (
          <ChoiceRow
            key={p.id}
            active={preferred === p.id}
            label={p.label}
            note={p.ready ? p.model || "No model picked" : "Not set up — see below"}
            disabled={!p.ready && preferred !== p.id}
            onClick={() => choose(p.id)}
          />
        ))}
      </div>

      <h3 className="mt-5 text-[13px] font-semibold text-[var(--text-primary)]">Sign-ins & keys</h3>
      <p className="mb-2 mt-0.5 text-[11px] leading-relaxed text-[var(--text-tertiary)]">
        The agent reads and searches your vault and can use your MCP servers' tools. Sign-ins and keys stay in the
        macOS keychain.
      </p>
      {isLoading ? (
        <p className="text-[12px] text-[var(--text-tertiary)]">Loading…</p>
      ) : (
        <div className="flex flex-col gap-1.5">
          {providers?.map((p) => (
            <ProviderCard
              key={p.id}
              p={p}
              device={device?.provider === p.id ? device : null}
              clearDevice={() => setDevice(null)}
              onChanged={refresh}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function ChoiceRow({
  active,
  label,
  note,
  onClick,
  disabled,
}: {
  active: boolean;
  label: string;
  note?: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
        active ? "bg-[var(--accent-soft)]" : disabled ? "opacity-50" : "hover:bg-black/5"
      }`}
    >
      <span className={`h-3 w-3 shrink-0 rounded-full border ${active ? "border-[5px] border-[var(--accent)]" : "border-black/25"}`} />
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-[12.5px] font-medium ${active ? "text-[var(--accent-strong)]" : "text-[var(--text-primary)]"}`}>
          {label}
        </span>
        {note && <span className="block truncate text-[11px] text-[var(--text-tertiary)]">{note}</span>}
      </span>
    </button>
  );
}

function ProviderCard({
  p,
  device,
  clearDevice,
  onChanged,
}: {
  p: AiProvider;
  device: DeviceCodeEvent | null;
  clearDevice: () => void;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [key, setKey] = useState("");
  // The model in effect (the provider's default until one is picked).
  const [model, setModelText] = useState(p.model);
  const [baseUrl, setBaseUrl] = useState(p.baseUrl ?? "");
  const { data: models } = useQuery({
    queryKey: ["ai-models", p.id, p.ready],
    queryFn: () => aiModels(p.id),
    enabled: open,
    staleTime: 5 * 60_000,
  });

  const canSignIn = p.kind === "oauth" || p.kind === "device" || p.kind === "oauth+key";
  const takesKey = p.kind === "key" || p.kind === "oauth+key" || p.kind === "url";
  const signedInBySignIn = p.kind === "oauth" || p.kind === "device";

  const run = async (what: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await what();
      if (done) setMsg(done);
    } catch (e) {
      setMsg(String(e));
    } finally {
      setBusy(false);
      clearDevice();
      onChanged();
    }
  };

  const signIn = () =>
    run(async () => {
      const login = await aiSignIn(p.id);
      setMsg(login ? `Signed in as ${login}.` : "Signed in.");
    });
  const signOut = () => run(() => aiSignOut(p.id), "Signed out.");
  const saveKey = () =>
    run(async () => {
      await aiSetKey(p.id, key);
      setKey("");
    }, "Key saved to the keychain.");
  const removeKey = () => run(() => aiDeleteKey(p.id), "Key removed.");
  // An empty model goes back to the provider's default.
  const saveCfg = () => {
    if (model.trim() === p.model && (baseUrl.trim() || null) === (p.baseUrl ?? null)) return;
    void aiConfigure(p.id, model.trim() || null, baseUrl.trim() || null)
      .then(onChanged)
      .catch((e) => setMsg(String(e)));
  };

  const status = p.ready
    ? p.login
      ? `Signed in as ${p.login}`
      : p.kind === "url"
        ? p.baseUrl ?? "Configured"
        : signedInBySignIn
          ? "Signed in"
          : "Key saved"
    : canSignIn && p.kind !== "oauth+key"
      ? "Not signed in"
      : p.kind === "url"
        ? "No address set"
        : "No key";

  return (
    <div className={`rounded-lg border ${p.ready ? "border-black/10" : "border-dashed border-black/15"}`}>
      <button onClick={() => setOpen((v) => !v)} className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left hover:bg-black/[0.04]">
        <span className={`h-2 w-2 shrink-0 rounded-full ${p.ready ? "bg-green-500" : "bg-black/20"}`} />
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] font-medium text-[var(--text-primary)]">{p.label}</span>
          <span className="block truncate text-[11px] text-[var(--text-tertiary)]">
            {status}
            {p.ready && p.model ? ` · ${p.model}` : ""}
          </span>
        </span>
        <span className="shrink-0 text-[11px] text-[var(--text-tertiary)]">{open ? "▾" : p.ready ? "Manage" : "Set up"}</span>
      </button>

      {open && (
        <div className="flex flex-col gap-2 border-t border-black/10 px-3 py-2.5">
          {PROVIDER_NOTE[p.id] && <p className="text-[11px] leading-relaxed text-[var(--text-tertiary)]">{PROVIDER_NOTE[p.id]}</p>}

          {canSignIn && (
            <div className="flex flex-wrap items-center gap-2">
              {busy && !device ? (
                <>
                  <span className="text-[12px] text-[var(--text-secondary)]">Waiting for the browser…</span>
                  <button onClick={() => void aiCancelSignIn()} className="btn-bezel px-2.5 py-1 text-[12px]">
                    Cancel
                  </button>
                </>
              ) : signedInBySignIn && p.ready ? (
                <button onClick={() => void signOut()} disabled={busy} className="btn-bezel px-2.5 py-1 text-[12px]">
                  Sign out
                </button>
              ) : (
                <button onClick={() => void signIn()} disabled={busy} className="btn-accent px-2.5 py-1 text-[12px] disabled:opacity-50">
                  {SIGN_IN_LABEL[p.id] ?? "Sign in"}
                </button>
              )}
            </div>
          )}

          {device && (
            <div className="rounded-md bg-[var(--accent-soft)] px-2.5 py-2 text-[12px]">
              <p className="text-[var(--text-secondary)]">
                Enter this code at <span className="font-mono">{device.uri}</span> (opened in your browser):
              </p>
              <div className="mt-1 flex items-center gap-2">
                <span className="select-all font-mono text-[15px] font-semibold tracking-widest text-[var(--text-primary)]">{device.code}</span>
                <button onClick={() => void navigator.clipboard.writeText(device.code)} className="btn-bezel px-2 py-0.5 text-[11px]">
                  Copy
                </button>
                <button onClick={() => void aiCancelSignIn()} className="btn-bezel px-2 py-0.5 text-[11px]">
                  Cancel
                </button>
              </div>
            </div>
          )}

          {p.kind === "url" && (
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Base URL</span>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                onBlur={saveCfg}
                placeholder="http://localhost:11434/v1"
                spellCheck={false}
                className="field w-full px-2 py-1.5 font-mono text-[12px]"
              />
            </label>
          )}

          {takesKey && (
            <div className="flex items-center gap-2">
              <input
                type="password"
                value={key}
                onChange={(e) => {
                  setKey(e.target.value);
                  setMsg(null);
                }}
                placeholder={
                  p.hasKey ? "•••••••• (a key is saved — enter a new one to replace it)" : p.kind === "url" ? "API key (optional)" : "Paste an API key"
                }
                className="field min-w-0 flex-1 px-2 py-1.5 font-mono text-[12px]"
              />
              <button onClick={() => void saveKey()} disabled={!key.trim() || busy} className="btn-accent shrink-0 px-3 py-1.5 text-[12px] disabled:opacity-40">
                Save
              </button>
              {p.hasKey && (
                <button onClick={() => void removeKey()} disabled={busy} className="btn-bezel shrink-0 px-2.5 py-1.5 text-[12px]">
                  Remove
                </button>
              )}
            </div>
          )}

          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-[var(--text-secondary)]">Model</span>
            <input
              value={model}
              list={`models-${p.id}`}
              onChange={(e) => setModelText(e.target.value)}
              onBlur={saveCfg}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveCfg();
              }}
              placeholder={p.id === "compatible" ? "a model the server offers" : "The provider's default"}
              spellCheck={false}
              className="field w-full px-2 py-1.5 font-mono text-[12px]"
            />
            <datalist id={`models-${p.id}`}>
              {models?.map((m) => <option key={m} value={m} />)}
            </datalist>
          </label>

          {msg && <p className="text-[11px] text-[var(--text-tertiary)]">{msg}</p>}
        </div>
      )}
    </div>
  );
}
