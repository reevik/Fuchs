import FontSelect from "./FontSelect";
import { useEffect, useRef, useState } from "react";
import AppearanceSettings from "./AppearanceSettings";
import AiSettings from "./AiSettings";
import McpSettings from "./McpSettings";
import {
  applyEditorFont,
  applyPanelFont,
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
  /** The open vault, where local MCP servers start. */
  vault?: string | null;
}

type Tab = "appearance" | "editor" | "ai" | "mcp";
const TAB_KEY = "settings.tab";

const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
  { id: "appearance", label: "Appearance", icon: <PaletteIcon /> },
  // Kept as "editor" so a remembered tab still opens here.
  { id: "editor", label: "Fonts", icon: <EditorIcon /> },
  { id: "ai", label: "AI", icon: <SparkIcon /> },
  { id: "mcp", label: "MCP Servers", icon: <PlugIcon /> },
];

export default function SettingsModal({ onClose, vault = null }: Props) {
  // Reopen on the tab used last.
  const [tab, setTabState] = useState<Tab>(() => {
    try {
      const saved = localStorage.getItem(TAB_KEY);
      return TABS.some((t) => t.id === saved) ? (saved as Tab) : "editor";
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
                <FontSelect value={font.family} onChange={(id) => updateFont(id, font.size)} />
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
                <FontSelect value={panel.family} onChange={(id) => updatePanel(id, panel.size)} />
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

          {tab === "ai" && <AiSettings />}

          {tab === "mcp" && <McpSettings root={vault} />}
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

function PlugIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 3v5M15 3v5M6.5 8h11v3a5.5 5.5 0 01-11 0V8zM12 16.5V21" />
    </svg>
  );
}
