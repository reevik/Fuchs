import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import PawHint, { problemOf } from "./PawHint";
import AppearanceSettings from "./AppearanceSettings";
import { pawStatus, setModel } from "../lib/api";
import type { PawStatus } from "../lib/types";
import {
  applyEditorFont,
  applyPanelFont,
  FONT_OPTIONS,
  loadEditorFont,
  loadPanelFont,
  MAX_SIZE,
  MIN_SIZE,
  PANEL_MAX_SIZE,
  PANEL_MIN_SIZE,
  saveEditorFont,
  savePanelFont,
  stackFor,
} from "../lib/editorFont";

interface Props {
  onClose: () => void;
}

type Tab = "appearance" | "editor" | "ai";
const TAB_KEY = "settings.tab";

const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
  { id: "appearance", label: "Appearance", icon: <PaletteIcon /> },
  // Kept as "editor" so a remembered tab still opens here.
  { id: "editor", label: "Fonts", icon: <EditorIcon /> },
  { id: "ai", label: "AI", icon: <SparkIcon /> },
];

export default function SettingsModal({ onClose }: Props) {
  const qc = useQueryClient();
  // Reopen on the tab used last.
  const [tab, setTabState] = useState<Tab>(() => {
    try {
      const saved = localStorage.getItem(TAB_KEY);
      return saved === "ai" || saved === "editor" || saved === "appearance" ? saved : "editor";
    } catch {
      return "editor";
    }
  });
  const setTab = (t: Tab) => {
    setTabState(t);
    try {
      localStorage.setItem(TAB_KEY, t);
    } catch {
      /* the tab just won't be remembered */
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Drag the dialog by its header. Uses the `translate` property, which
  // composes with the entrance animation's `transform` instead of fighting it.
  const dialogRef = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const startDrag = (e: React.MouseEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, input, select, a")) return;
    e.preventDefault();
    const rect = dialogRef.current?.getBoundingClientRect();
    if (!rect) return;
    const start = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y };
    // Keep at least the header on screen.
    const min = { x: -rect.left - rect.width + 80 + offset.x, y: -rect.top + offset.y };
    const max = { x: window.innerWidth - rect.left - 80 + offset.x, y: window.innerHeight - rect.top - 48 + offset.y };
    const onMove = (ev: MouseEvent) => {
      setOffset({
        x: Math.min(max.x, Math.max(min.x, start.ox + ev.clientX - start.x)),
        y: Math.min(max.y, Math.max(min.y, start.oy + ev.clientY - start.y)),
      });
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    document.body.style.cursor = "grabbing";
  };

  // Typography is a pure display preference, so it lives in localStorage and is
  // applied immediately as the user changes it.
  const [font, setFont] = useState(() => loadEditorFont());
  const updateFont = (family: string, size: number) => {
    setFont({ family, size });
    saveEditorFont(family, size);
    applyEditorFont(family, size);
  };

  // The AI panels' own font, applied live the same way.
  const [panel, setPanel] = useState(() => loadPanelFont());
  const updatePanel = (family: string, size: number) => {
    setPanel({ family, size });
    savePanelFont(family, size);
    applyPanelFont(family, size);
  };

  const { data: paw } = useQuery({ queryKey: ["paw-status"], queryFn: () => pawStatus() });
  // Paw checks its providers again: a sign-in may be new since.
  const recheck = useMutation({
    mutationFn: () => pawStatus(true),
    onSuccess: (s) => qc.setQueryData(["paw-status"], s),
    onError: () => qc.invalidateQueries({ queryKey: ["paw-status"] }),
  });
  const saveModel = useMutation({
    mutationFn: (id: string) => setModel(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["paw-status"] }),
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[rgb(0_0_0/0.4)] p-6"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        style={{ translate: `${offset.x}px ${offset.y}px` }}
        className="dialog-surface rise relative flex h-[min(620px,86vh)] w-full max-w-lg flex-col overflow-hidden rounded-2xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
      >
        <button
          onClick={onClose}
          aria-label="Close"
          className="absolute right-3 top-3 z-10 flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-tertiary)] transition-colors hover:bg-black/[0.06] hover:text-[var(--text-primary)]"
        >
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>

        {/* Preferences-style tab bar: icon above label, centred. */}
        <header
          onMouseDown={startDrag}
          className="shrink-0 cursor-grab select-none border-b border-black/[0.07] px-6 pb-2 pt-4 active:cursor-grabbing"
        >
          <h2 className="text-center text-[13px] font-semibold text-[var(--text-primary)]">Settings</h2>
          <div className="mt-2.5 flex justify-center gap-1" role="tablist">
            {TABS.map((t) => (
              <button
                key={t.id}
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={`flex w-[5.5rem] flex-col items-center gap-1 rounded-lg px-2 py-1.5 text-[11.5px] transition-colors ${
                  tab === t.id
                    ? "bg-black/[0.07] text-[var(--accent-strong)]"
                    : "text-[var(--text-secondary)] hover:bg-black/[0.04]"
                }`}
              >
                {t.icon}
                {t.label}
              </button>
            ))}
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
          {tab === "appearance" && <AppearanceSettings />}

          {tab === "editor" && (
            <section>
              <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">Editor</h3>

              <div className="mt-3 flex items-center gap-3">
                <label className="w-20 shrink-0 text-[12px] font-medium text-[var(--text-secondary)]">Font</label>
                <select
                  value={font.family}
                  onChange={(e) => updateFont(e.target.value, font.size)}
                  className="field min-w-0 flex-1 px-2 py-1.5 text-[13px]"
                >
                  {FONT_OPTIONS.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label} ({f.kind})
                    </option>
                  ))}
                </select>
              </div>

              <div className="mt-2.5 flex items-center gap-3">
                <label className="w-20 shrink-0 text-[12px] font-medium text-[var(--text-secondary)]">Size</label>
                <input
                  type="range"
                  min={MIN_SIZE}
                  max={MAX_SIZE}
                  step={1}
                  value={font.size}
                  onChange={(e) => updateFont(font.family, Number(e.target.value))}
                  className="min-w-0 flex-1 accent-[var(--accent)]"
                />
                <span className="w-10 shrink-0 text-right text-[12px] tabular-nums text-[var(--text-secondary)]">
                  {font.size}px
                </span>
              </div>

              <p
                className="mt-3 rounded-lg border border-black/8 bg-black/[0.03] p-3 leading-relaxed text-[var(--text-primary)]"
                style={{ fontFamily: stackFor(font.family), fontSize: `${font.size}px` }}
              >
                The quick brown fox jumps over the lazy dog.
              </p>

              <h3 className="mt-7 text-[13px] font-semibold text-[var(--text-primary)]">AI panels</h3>
              <p className="mt-0.5 text-[11px] text-[var(--text-tertiary)]">Editorial, Analyze and References.</p>

              <div className="mt-3 flex items-center gap-3">
                <label className="w-20 shrink-0 text-[12px] font-medium text-[var(--text-secondary)]">Font</label>
                <select
                  value={panel.family}
                  onChange={(e) => updatePanel(e.target.value, panel.size)}
                  className="field min-w-0 flex-1 px-2 py-1.5 text-[13px]"
                >
                  {FONT_OPTIONS.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label} ({f.kind})
                    </option>
                  ))}
                </select>
              </div>

              <div className="mt-2.5 flex items-center gap-3">
                <label className="w-20 shrink-0 text-[12px] font-medium text-[var(--text-secondary)]">Size</label>
                <input
                  type="range"
                  min={PANEL_MIN_SIZE}
                  max={PANEL_MAX_SIZE}
                  step={1}
                  value={panel.size}
                  onChange={(e) => updatePanel(panel.family, Number(e.target.value))}
                  className="min-w-0 flex-1 accent-[var(--accent)]"
                />
                <span className="w-10 shrink-0 text-right text-[12px] tabular-nums text-[var(--text-secondary)]">
                  {panel.size}px
                </span>
              </div>

              <p
                className="mt-3 rounded-lg border border-black/8 bg-black/[0.03] p-3 leading-relaxed text-[var(--text-primary)]"
                style={{ fontFamily: stackFor(panel.family), fontSize: `${panel.size}px` }}
              >
                I tightened the opening paragraph and moved the summary to the end.
              </p>
            </section>
          )}

          {tab === "ai" && <AiSettingsTab paw={paw} recheck={() => recheck.mutate()} checking={recheck.isPending}
                                            choose={(id) => saveModel.mutate(id)} saving={saveModel.isPending} />}
        </div>
      </div>
    </div>
  );
}

function EditorIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 19l5-14h1l5 14M6.2 13h7.6" />
      <path d="M17 10.5c.6-.4 1.3-.6 2-.6 1.3 0 2 .7 2 2V19m0-4.2c-.6-.5-1.4-.8-2.3-.8-1.3 0-2.2.7-2.2 1.9s.9 2 2.1 2c1 0 1.8-.5 2.4-1.2" />
    </svg>
  );
}

function PaletteIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3a9 9 0 100 18c1.1 0 1.8-.8 1.8-1.7 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-1 .8-1.7 1.8-1.7H17a4 4 0 004-4c0-4.4-4-8.2-9-8.2z" />
      <circle cx="7.5" cy="11.5" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="7.3" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="14.5" cy="7.3" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="17.2" cy="11" r="1.1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function SparkIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
      <path d="M19 15l.9 2.4L22 18l-2.1.6L19 21l-.9-2.4L16 18l2.1-.6z" />
    </svg>
  );
}

/** Settings › AI: Paw's state, and the model Fuchs uses from Paw's providers. */
function AiSettingsTab({
  paw,
  recheck,
  checking,
  choose,
  saving,
}: {
  paw: PawStatus | undefined;
  recheck: () => void;
  checking: boolean;
  choose: (model: string) => void;
  saving: boolean;
}) {
  const problem = problemOf(paw?.status);
  const connected = (paw?.providers ?? []).filter((p) => p.connected && p.models.length > 0);
  const offline = (paw?.providers ?? []).filter((p) => !p.connected);
  const chosen = paw?.chosen ?? "";
  const listed = connected.some((p) => p.models.some((m) => `${p.id}/${m}` === chosen));

  return (
    <section>
      <div className="flex items-start gap-2.5">
        <span
          className={`mt-1 h-2 w-2 shrink-0 rounded-full ${
            !paw ? "bg-black/20" : paw.status === "ready" ? "bg-green-400" : paw.status === "missing" ? "bg-red-400" : "bg-yellow-400"
          }`}
        />
        <p className="min-w-0 flex-1 text-[12px] leading-relaxed text-[var(--text-secondary)]">
          {paw?.status === "ready" ? (
            <>
              <span className="font-medium text-[var(--text-primary)]">Connected to Paw.</span> Fuchs's AI runs through
              Paw, which keeps your sign-ins and keys — add or change providers in Paw's Settings › Agents.
            </>
          ) : (
            <>
              <span className="font-medium text-[var(--text-primary)]">Fuchs's AI runs in Paw.</span> Paw keeps your
              sign-ins and keys, so Fuchs needs none of its own.
            </>
          )}
        </p>
        <button onClick={recheck} disabled={checking} className="btn-bezel shrink-0 px-2.5 py-1 text-[11px]">
          {checking ? "Checking…" : "Check again"}
        </button>
      </div>
      {problem && <PawHint problem={problem} className="mt-3" />}

      {paw?.status === "ready" && (
        <div className="mt-4">
          <label className="text-[12px] font-medium text-[var(--text-secondary)]">Model</label>
          <div className="mt-1.5 flex max-h-72 flex-col gap-0.5 overflow-auto">
            <ModelRow
              active={chosen === ""}
              label="Paw's default"
              note={paw.default ? paw.default : paw.using ? `${paw.using} (the first connected model)` : ""}
              onClick={() => choose("")}
              disabled={saving}
            />
            {chosen !== "" && !listed && (
              <ModelRow active label={chosen} note="Not offered by Paw right now" onClick={() => {}} disabled={saving} />
            )}
            {connected.map((p) => (
              <div key={p.id} className="mt-1.5">
                <p className="px-2.5 pb-0.5 text-[10px] font-medium uppercase tracking-wider text-[var(--text-tertiary)]">
                  {p.name}
                </p>
                {p.models.map((m) => {
                  const id = `${p.id}/${m}`;
                  return (
                    <ModelRow key={id} active={chosen === id} label={m} onClick={() => choose(id)} disabled={saving} />
                  );
                })}
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-tertiary)]">
            Used by the Editorial chat, Analyze, rephrasing, accents, translation, rating and reorganizing. A note's chat
            goes on with a newly picked model from its next message.
            {offline.length > 0 && ` Not connected in Paw: ${offline.map((p) => p.name).join(", ")}.`}
          </p>
        </div>
      )}
    </section>
  );
}

function ModelRow({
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
  disabled: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
        active ? "bg-[var(--accent-soft)]" : "hover:bg-black/5"
      }`}
    >
      <span
        className={`h-3 w-3 shrink-0 rounded-full border ${active ? "border-[5px] border-[var(--accent)]" : "border-black/25"}`}
      />
      <span className="min-w-0 flex-1">
        <span
          className={`block truncate text-[12.5px] font-medium ${
            active ? "text-[var(--accent-strong)]" : "text-[var(--text-primary)]"
          }`}
        >
          {label}
        </span>
        {note && <span className="block truncate text-[11px] text-[var(--text-tertiary)]">{note}</span>}
      </span>
    </button>
  );
}
