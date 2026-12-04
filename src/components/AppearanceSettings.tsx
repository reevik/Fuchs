import { useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import Segmented from "./Segmented";
import {
  allThemes,
  appearanceOf,
  currentAppearance,
  DEFAULT_THEME,
  deleteCustomTheme,
  getAppearance,
  importThemeFile,
  MIN_OPACITY,
  mix,
  normalize,
  saveCustomTheme,
  subscribeAppearance,
  themeFor,
  updateAppearance,
  type Appearance,
  type AppearanceMode,
  type Theme,
} from "../lib/themes";

const MODES: { id: AppearanceMode; label: string }[] = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

const COLOUR_NAMES = ["Black", "Red", "Green", "Yellow", "Blue", "Purple", "Cyan", "White"];
const MAX_IMPORT_BYTES = 1024 * 1024;

/** Settings ▸ Appearance: Light/Dark/System, pane opacity, and a theme for each mode. */
export default function AppearanceSettings() {
  const settings = useSyncExternalStore(subscribeAppearance, getAppearance);
  // Re-render when the system flips, so "— Active" moves with it.
  const active = currentAppearance(settings);
  const [editing, setEditing] = useState<Theme | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const newTheme = (mode: Appearance) => {
    const base = themeFor(mode, settings);
    const n = settings.custom.length + 1;
    setEditing({ ...base, id: `custom-${Math.random().toString(36).slice(2, 9)}`, name: `Custom ${n}`, builtin: false });
  };

  const onImport = async (file: File | undefined) => {
    if (!file) return;
    try {
      if (file.size > MAX_IMPORT_BYTES) throw new Error("That file is too large to be a theme.");
      const theme = importThemeFile(file.name, await file.text());
      saveCustomTheme(theme);
      setStatus({ ok: true, text: `Imported “${theme.name}” as the ${theme.appearance} theme.` });
    } catch (e) {
      setStatus({ ok: false, text: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <section>
      <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">Window</h3>
      <div className="mt-3 flex items-center gap-3">
        <label className="w-20 shrink-0 text-[12px] font-medium text-[var(--text-secondary)]">Appearance</label>
        <Segmented size="md" options={MODES} value={settings.mode} onChange={(mode) => updateAppearance({ mode })} />
      </div>
      <div className="mt-2.5 flex items-center gap-3">
        <label className="w-20 shrink-0 text-[12px] font-medium text-[var(--text-secondary)]">Opacity</label>
        <input
          type="range"
          min={MIN_OPACITY * 100}
          max={100}
          step={5}
          value={Math.round(settings.opacity * 100)}
          onChange={(e) => updateAppearance({ opacity: Number(e.target.value) / 100 })}
          className="min-w-0 flex-1 accent-[var(--accent)]"
        />
        <span className="w-10 shrink-0 text-right text-[12px] tabular-nums text-[var(--text-secondary)]">
          {Math.round(settings.opacity * 100)}%
        </span>
      </div>

      {(["light", "dark"] as const).map((mode) => (
        <ThemeRow
          key={mode}
          mode={mode}
          active={active === mode}
          selected={settings[mode]}
          themes={allThemes(settings).filter((t) => t.appearance === mode)}
          onPick={(id) => updateAppearance({ [mode]: id })}
          onNew={() => newTheme(mode)}
          onEdit={setEditing}
        />
      ))}

      <h3 className="mt-6 text-[13px] font-semibold text-[var(--text-primary)]">Import Theme</h3>
      <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-tertiary)]">
        iTerm (<code>.itermcolors</code>) and Ghostty theme files. A dark background makes it a Dark Mode theme.
      </p>
      <div className="mt-2.5 flex items-center gap-3">
        <button onClick={() => fileRef.current?.click()} className="btn-bezel px-3 py-1.5 text-[12.5px]">
          Import…
        </button>
        {status && (
          <span className={`text-[11.5px] ${status.ok ? "text-[var(--text-secondary)]" : "text-red-600"}`}>{status.text}</span>
        )}
        <input
          ref={fileRef}
          type="file"
          accept=".itermcolors,.conf,.txt,.toml"
          className="hidden"
          onChange={(e) => {
            void onImport(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </div>

      {editing && <ThemeEditor initial={editing} onClose={() => setEditing(null)} />}
    </section>
  );
}

function ThemeRow({
  mode,
  active,
  selected,
  themes,
  onPick,
  onNew,
  onEdit,
}: {
  mode: Appearance;
  active: boolean;
  selected: string;
  themes: Theme[];
  onPick: (id: string) => void;
  onNew: () => void;
  onEdit: (t: Theme) => void;
}) {
  const groups: [string, Theme[]][] = [
    ["Default", themes.filter((t) => t.id === DEFAULT_THEME[mode])],
    ["Custom", themes.filter((t) => !t.builtin)],
    ["Built-in", themes.filter((t) => t.builtin && t.id !== DEFAULT_THEME[mode])],
  ];
  // A theme id that no longer exists falls back to the default.
  const sel = themes.some((t) => t.id === selected) ? selected : DEFAULT_THEME[mode];
  return (
    <div className="mt-6">
      <div className="flex items-baseline gap-2">
        <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
          {mode === "light" ? "Light Mode" : "Dark Mode"}
          {active && <span className="font-normal text-[var(--text-tertiary)]"> — Active</span>}
        </h3>
        <button onClick={onNew} className="ml-auto text-[12px] font-medium text-[var(--accent)] hover:underline">
          + New
        </button>
      </div>
      <div className="theme-row mt-2.5">
        {groups.map(([label, list]) =>
          list.length === 0 ? null : (
            <div key={label} className="theme-group">
              <div className="theme-group-label">{label}</div>
              <div className="theme-cards">
                {list.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    title={t.name}
                    className={`theme-card${t.id === sel ? " sel" : ""}`}
                    onClick={() => onPick(t.id)}
                    onDoubleClick={() => !t.builtin && onEdit(t)}
                  >
                    <ThemePreview theme={t} />
                    <span className="theme-name">{t.name}</span>
                    {!t.builtin && (
                      <span
                        role="button"
                        title="Edit theme"
                        className="theme-edit"
                        onClick={(e) => {
                          e.stopPropagation();
                          onEdit(t);
                        }}
                      >
                        ✎
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          ),
        )}
      </div>
    </div>
  );
}

/** A small preview in the theme's own colours: a heading, a link, the caret and the palette. */
function ThemePreview({ theme: t, large = false }: { theme: Theme; large?: boolean }) {
  const chip = mix(t.background, t.cursor, t.appearance === "dark" ? 0.3 : 0.2);
  return (
    <div
      className={`theme-preview${large ? " large" : ""}`}
      style={{ background: t.background, color: t.foreground, ["--ring" as string]: t.background }}
    >
      <div className="tp-top">
        <span className="tp-aa">Aa</span>
        <span className="tp-chip" style={{ background: chip, color: t.foreground }}>
          #
        </span>
        <span className="tp-cur" style={{ background: t.cursor }} />
      </div>
      <div className="tp-dots">
        {t.palette.slice(0, 8).map((c, i) => (
          <span key={i} style={{ background: c }} />
        ))}
      </div>
    </div>
  );
}

/** Create or edit a custom theme. Light or dark follows the background colour. */
function ThemeEditor({ initial, onClose }: { initial: Theme; onClose: () => void }) {
  const [t, setT] = useState<Theme>(() => normalize(initial));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const exists = getAppearance().custom.some((c) => c.id === initial.id);
  const set = (patch: Partial<Theme>) => setT((cur) => ({ ...cur, ...patch, appearance: appearanceOf(patch.background ?? cur.background) }));
  const setPalette = (i: number, c: string) =>
    setT((cur) => {
      const palette = [...cur.palette];
      palette[i] = c;
      return { ...cur, palette };
    });

  // Portalled: Settings' entrance animation transforms its box, which would
  // otherwise confine this fixed overlay to it.
  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[rgb(0_0_0/0.3)] p-6"
      onClick={onClose}
    >
      <div
        className="dialog-surface rise w-full max-w-md rounded-2xl p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Edit theme"
      >
        <div className="flex gap-4">
          <ThemePreview theme={t} large />
          <div className="min-w-0 flex-1">
            <label className="text-[12px] font-medium text-[var(--text-secondary)]">Name</label>
            <input
              value={t.name}
              onChange={(e) => set({ name: e.target.value })}
              className="field mt-1 w-full px-2.5 py-1.5 text-[13px]"
            />
            <p className="mt-2 text-[11px] text-[var(--text-tertiary)]">
              {t.appearance === "dark" ? "Dark" : "Light"} Mode theme — set by the background.
            </p>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2">
          {(
            [
              ["background", "Background"],
              ["foreground", "Text"],
              ["cursor", "Accent"],
              ["selection", "Selection"],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="flex items-center gap-2.5 text-[12px] text-[var(--text-secondary)]">
              <input type="color" value={t[key]} onChange={(e) => set({ [key]: e.target.value })} className="swatch" />
              {label}
            </label>
          ))}
        </div>

        {(["Normal", "Bright"] as const).map((row, r) => (
          <div key={row} className="mt-3">
            <div className="text-[11px] font-medium text-[var(--text-tertiary)]">{row}</div>
            <div className="mt-1 flex gap-1.5">
              {COLOUR_NAMES.map((name, i) => (
                <input
                  key={name}
                  type="color"
                  title={`${row === "Bright" ? "Bright " : ""}${name}`}
                  value={t.palette[r * 8 + i]}
                  onChange={(e) => setPalette(r * 8 + i, e.target.value)}
                  className="swatch"
                />
              ))}
            </div>
          </div>
        ))}

        <div className="mt-5 flex items-center gap-2">
          {exists &&
            (confirmDelete ? (
              <button
                onClick={() => {
                  deleteCustomTheme(t.id);
                  onClose();
                }}
                className="rounded-[var(--radius)] bg-red-500 px-3 py-1.5 text-[12.5px] font-semibold text-[#fff]"
              >
                Delete “{t.name}”
              </button>
            ) : (
              <button onClick={() => setConfirmDelete(true)} className="btn-bezel px-3 py-1.5 text-[12.5px] text-red-600">
                Delete
              </button>
            ))}
          <span className="flex-1" />
          <button onClick={onClose} className="btn-bezel px-3 py-1.5 text-[12.5px]">
            Cancel
          </button>
          <button
            onClick={() => {
              saveCustomTheme({ ...t, name: t.name.trim() || "Custom" });
              onClose();
            }}
            className="btn-accent px-3.5 py-1.5 text-[12.5px]"
          >
            Save
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
