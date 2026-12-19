/**
 * Colour themes, after Paw's: a theme is a handful of raw colours — background,
 * text, accent, selection and a 16-colour palette — from which every colour in
 * the app is derived as CSS variables on the document root.
 *
 * The user picks one theme for Light mode and one for Dark mode, and whether the
 * window follows the system or is forced Light or Dark. Custom themes can be
 * created, edited, or imported from iTerm (.itermcolors) and Ghostty files.
 *
 * It's a display preference, so it lives in localStorage — which also lets
 * index.html apply the cached variables before the first paint, so the app never
 * flashes the wrong colours at launch.
 */

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type Appearance = "light" | "dark";
export type AppearanceMode = "system" | Appearance;

export interface Theme {
  id: string;
  name: string;
  appearance: Appearance;
  background: string;
  foreground: string;
  /** The accent: caret, links, selected controls. */
  cursor: string;
  selection: string;
  /** 16 colours: black, red, green, yellow, blue, purple, cyan, white, then brights. */
  palette: string[];
  builtin?: boolean;
}

export interface AppearanceSettings {
  mode: AppearanceMode;
  light: string;
  dark: string;
  /** The window's opacity, MIN_OPACITY – 1. Below the default the native blur
   *  fades out (the desktop shows through); above it the panes turn solid. */
  opacity: number;
  custom: Theme[];
}

export const DEFAULT_OPACITY = 0.5;
export const MIN_OPACITY = 0.1;

// ---------- colour helpers ----------

export function parseHex(hex: string | undefined | null): [number, number, number] | null {
  let h = String(hex ?? "").trim().replace(/^#/, "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  if (!/^[0-9a-f]{6}/i.test(h)) return null;
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}
export const toHex = (rgb: number[]) =>
  "#" + rgb.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("");
export function mix(a: string, b: string, t: number): string {
  const x = parseHex(a);
  const y = parseHex(b);
  if (!x || !y) return a;
  return toHex(x.map((v, i) => v + (y[i] - v) * t));
}
export function rgba(hex: string, alpha: number): string {
  const c = parseHex(hex) ?? [0, 0, 0];
  return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha})`;
}
/** "r g b", for `rgb(var(--x-rgb) / alpha)` in CSS. */
const channels = (hex: string) => (parseHex(hex) ?? [0, 0, 0]).join(" ");
/** Relative luminance, 0 (black) … 1 (white). */
export function luminance(hex: string): number {
  const c = (parseHex(hex) ?? [0, 0, 0]).map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
export const appearanceOf = (background: string): Appearance => (luminance(background) < 0.4 ? "dark" : "light");

// ---------- built-in themes ----------

type BuiltinDef = Omit<Theme, "palette" | "builtin"> & { base: string[] };

const BUILTIN: BuiltinDef[] = [
  { id: "reevik-light", name: "Fuchs Light", appearance: "light", background: "#ffffff", foreground: "#1d1d1f", cursor: "#6366f1", selection: "#d9dafc",
    base: ["#24292f", "#c7254e", "#0a7d3c", "#b45309", "#2a78d6", "#9333ea", "#0369a1", "#6e7781"] },
  { id: "parchment", name: "Parchment", appearance: "light", background: "#fbf6ea", foreground: "#3b3226", cursor: "#c0623a", selection: "#efdcc0",
    base: ["#3b3226", "#b8432f", "#6a8a2e", "#b07d1a", "#3f6fa8", "#8c4f9e", "#2f8a83", "#a39784"] },
  { id: "seafoam", name: "Seafoam", appearance: "light", background: "#f1faf7", foreground: "#1f3330", cursor: "#12a08a", selection: "#c6ebe3",
    base: ["#1f3330", "#c44a4a", "#2e8a57", "#a17b16", "#2f6fb0", "#8a55b5", "#12a08a", "#8fa6a1"] },
  { id: "sakura", name: "Sakura", appearance: "light", background: "#fdf5f7", foreground: "#3a2a30", cursor: "#d94f7a", selection: "#f6d3de",
    base: ["#3a2a30", "#c93d5c", "#4f8a4a", "#b07a1f", "#4b6fb5", "#a24fa8", "#2e8f95", "#a8939a"] },
  { id: "fog", name: "Fog", appearance: "light", background: "#f3f4f6", foreground: "#2b2f36", cursor: "#5b6bd8", selection: "#d6dbf5",
    base: ["#2b2f36", "#c0463f", "#3f8a4f", "#a8781a", "#4a62c9", "#8b55b8", "#2f8798", "#8c919b"] },
  { id: "reevik-dark", name: "Fuchs Dark", appearance: "dark", background: "#141418", foreground: "#e6e6ea", cursor: "#8b8ff8", selection: "#2e3160",
    base: ["#2a2b36", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5"] },
  { id: "midnight-tide", name: "Midnight Tide", appearance: "dark", background: "#0b1622", foreground: "#d6e2ee", cursor: "#4fd6be", selection: "#1c3550",
    base: ["#13202e", "#ff6b7a", "#4fd6a0", "#f2c36b", "#5ca8ff", "#b48cff", "#4fd6be", "#c5d4e3"] },
  { id: "ember", name: "Ember", appearance: "dark", background: "#17110c", foreground: "#f1e3cf", cursor: "#ffb547", selection: "#3a2a18",
    base: ["#2a1f16", "#ff6a3d", "#b8c25a", "#ffb547", "#d49a62", "#e38a6e", "#d8b56a", "#e8d6bd"] },
  { id: "moss", name: "Moss", appearance: "dark", background: "#121612", foreground: "#dfe6d8", cursor: "#9fd479", selection: "#26331f",
    base: ["#1f261e", "#e5786d", "#9fd479", "#e3c56f", "#7fb0c9", "#c39ac9", "#79c7a8", "#cdd6c4"] },
  { id: "graphite", name: "Graphite", appearance: "dark", background: "#1b1b1d", foreground: "#e6e4e1", cursor: "#f08d5a", selection: "#3a3633",
    base: ["#2a2a2d", "#e06c5f", "#a8b882", "#d9b26f", "#8aa1b8", "#b393ad", "#86b3a8", "#cfccc7"] },
];

export const DEFAULT_THEME: Record<Appearance, string> = { light: "reevik-light", dark: "reevik-dark" };

function derivePalette(base: string[], t: { appearance: Appearance; background: string; foreground: string }): string[] {
  const dark = t.appearance === "dark";
  const bright = base.map((c, i) => {
    if (i === 0) return mix(t.foreground, t.background, 0.5);
    if (i === 7) return dark ? mix(t.foreground, "#ffffff", 0.5) : mix(t.background, "#000000", 0.08);
    return dark ? mix(c, "#ffffff", 0.22) : mix(c, "#ffffff", 0.12);
  });
  return [...base, ...bright];
}

/** Fill in whatever a (custom or imported) theme leaves out. */
export function normalize(t: Partial<Theme> & { background: string; foreground: string }): Theme {
  const appearance = t.appearance ?? appearanceOf(t.background);
  const pal = (t.palette ?? []).filter((c) => parseHex(c));
  const fallback = BUILTIN.find((b) => b.id === DEFAULT_THEME[appearance])!.base;
  const shape = { appearance, background: t.background, foreground: t.foreground };
  const palette =
    pal.length >= 16 ? pal.slice(0, 16) : pal.length >= 8 ? derivePalette(pal.slice(0, 8), shape) : derivePalette(fallback, shape);
  const cursor = parseHex(t.cursor) ? t.cursor! : palette[4];
  return {
    id: t.id ?? `custom-${Math.random().toString(36).slice(2, 9)}`,
    name: t.name ?? "Custom",
    appearance,
    background: t.background,
    foreground: t.foreground,
    cursor,
    selection: parseHex(t.selection) ? t.selection! : mix(t.background, cursor, 0.3),
    palette,
    builtin: t.builtin,
  };
}

export const BUILTIN_THEMES: Theme[] = BUILTIN.map(({ base, ...b }) => normalize({ ...b, palette: base, builtin: true }));

// ---------- settings ----------

const KEY = "appearance";
/** The derived variables for both modes, read by the pre-paint script in index.html. */
const CACHE_KEY = "appearance.cache";

function load(): AppearanceSettings {
  let raw: Partial<AppearanceSettings> = {};
  try {
    raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<AppearanceSettings>;
  } catch {
    /* defaults */
  }
  const mode = raw.mode === "light" || raw.mode === "dark" ? raw.mode : "system";
  const opacity = typeof raw.opacity === "number" ? Math.max(MIN_OPACITY, Math.min(1, raw.opacity)) : DEFAULT_OPACITY;
  const custom = Array.isArray(raw.custom)
    ? raw.custom.filter((t) => t && t.id && parseHex(t.background) && parseHex(t.foreground)).map((t) => normalize(t))
    : [];
  return {
    mode,
    light: typeof raw.light === "string" ? raw.light : DEFAULT_THEME.light,
    dark: typeof raw.dark === "string" ? raw.dark : DEFAULT_THEME.dark,
    opacity,
    custom,
  };
}

let settings = load();
let generation = 0;
const listeners = new Set<() => void>();

export const getAppearance = () => settings;
/** Bumps on every applied change; widgets that bake colours in compare it. */
export const themeGeneration = () => generation;

export function subscribeAppearance(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function allThemes(s: AppearanceSettings = settings): Theme[] {
  return [...s.custom, ...BUILTIN_THEMES];
}

export const systemAppearance = (): Appearance =>
  window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";

export function currentAppearance(s: AppearanceSettings = settings): Appearance {
  return s.mode === "system" ? systemAppearance() : s.mode;
}

export function themeFor(appearance: Appearance, s: AppearanceSettings = settings): Theme {
  const list = allThemes(s).filter((t) => t.appearance === appearance);
  return list.find((t) => t.id === s[appearance]) ?? list.find((t) => t.id === DEFAULT_THEME[appearance])!;
}

export const activeTheme = () => themeFor(currentAppearance());

export function updateAppearance(patch: Partial<AppearanceSettings>): void {
  const modeChanged = patch.mode !== undefined && patch.mode !== settings.mode;
  settings = { ...settings, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    /* applies for this session only */
  }
  if (modeChanged) void syncWindowTheme();
  applyTheme();
}

// ---------- derived variables ----------

/** A 50–950 colour scale around `c`, so Tailwind's `red-700` etc. follow the theme. */
function scale(c: string, bg: string, fg: string): Record<string, string> {
  const steps: [string, string][] = [
    ["50", mix(bg, c, 0.1)], ["100", mix(bg, c, 0.18)], ["200", mix(bg, c, 0.32)], ["300", mix(bg, c, 0.55)],
    ["400", mix(bg, c, 0.8)], ["500", c], ["600", mix(c, fg, 0.18)], ["700", mix(c, fg, 0.34)],
    ["800", mix(c, fg, 0.5)], ["900", mix(c, fg, 0.62)], ["950", mix(c, fg, 0.75)],
  ];
  return Object.fromEntries(steps);
}

/** The app logo's tile: the accent, darkened until the white fox on it
 *  stands out (a contrast of about 3:1 against white). */
export function logoTile(accent: string): string {
  let c = accent;
  for (let t = 0.05; luminance(c) > 0.3 && t <= 0.6; t += 0.05) c = mix(accent, "#000000", t);
  return c;
}

export function themeVars(t: Theme, opacity = settings.opacity): Record<string, string> {
  const dark = t.appearance === "dark";
  const bg = t.background;
  const fg = t.foreground;
  const a = t.cursor;
  const p = t.palette;
  // A sheet over the window's blur: near-white in light themes, the theme's own
  // background in dark ones — tinted by the background either way.
  const paper = dark ? mix(bg, fg, 0.06) : mix(bg, "#ffffff", 0.5);
  const pane = dark ? bg : paper;
  const solid = dark ? mix(bg, fg, 0.07) : mix(bg, "#ffffff", 0.7);
  const v: Record<string, string> = {
    "--accent": a,
    "--accent-strong": dark ? mix(a, "#ffffff", 0.15) : mix(a, "#000000", 0.12),
    "--accent-2": p[5],
    "--accent-soft": rgba(a, dark ? 0.2 : 0.14),
    "--accent-glow": rgba(a, 0.4),
    "--accent-rgb": channels(a),
    "--logo-tile": logoTile(a),
    "--text-primary": fg,
    "--text-secondary": mix(fg, bg, 0.33),
    "--text-tertiary": mix(fg, bg, 0.5),
    "--separator": rgba(fg, 0.1),
    "--ink-rgb": channels(fg),
    "--paper-rgb": channels(paper),
    "--pane-rgb": channels(pane),
    // Pane alphas are written for the default opacity; scale them from it.
    "--pane-alpha": String(opacity / DEFAULT_OPACITY),
    "--surface-solid": solid,
    "--selection": rgba(t.selection, dark ? 0.75 : 0.9),
    "--red": p[1],
    "--green": p[2],
    "--yellow": p[3],
    "--blue": p[4],
    "--purple": p[5],
    "--cyan": p[6],
    // Code-token colours in fenced blocks.
    "--syn-keyword": p[5],
    "--syn-string": p[2],
    "--syn-comment": mix(fg, bg, 0.45),
    "--syn-number": p[3],
    "--syn-type": p[6],
    "--syn-function": p[4],
    "--syn-operator": mix(fg, bg, 0.25),
    "--syn-code": p[1],
    // Tailwind's palette: black/white utilities and the status colours.
    "--color-black": fg,
    "--color-white": solid,
  };
  const scales: Record<string, string> = { red: p[1], green: p[2], yellow: p[3], amber: mix(p[3], p[1], 0.25) };
  for (const [name, c] of Object.entries(scales)) {
    for (const [step, col] of Object.entries(scale(c, bg, fg))) v[`--color-${name}-${step}`] = col;
  }
  return v;
}

let applied: string[] = [];

/** Apply the active theme to the document root, and cache both modes for the next launch. */
export function applyTheme(): void {
  const t = activeTheme();
  const vars = themeVars(t);
  const root = document.documentElement;
  for (const k of applied) if (!(k in vars)) root.style.removeProperty(k);
  for (const [k, val] of Object.entries(vars)) root.style.setProperty(k, val);
  applied = Object.keys(vars);
  root.style.colorScheme = t.appearance;
  root.dataset.appearance = t.appearance;
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        mode: settings.mode,
        light: { scheme: "light", vars: themeVars(themeFor("light")) },
        dark: { scheme: "dark", vars: themeVars(themeFor("dark")) },
      }),
    );
  } catch {
    /* no pre-paint cache */
  }
  void syncWindowBlur();
  generation++;
  for (const cb of listeners) cb();
}

let blurApplied = -1;
/** Fade the native blur below the default opacity: fully frosted at the
 *  default and above, gone at the minimum. */
async function syncWindowBlur(): Promise<void> {
  const alpha = Math.max(0, Math.min(1, (settings.opacity - MIN_OPACITY) / (DEFAULT_OPACITY - MIN_OPACITY)));
  if (alpha === blurApplied) return;
  blurApplied = alpha;
  try {
    await invoke("set_window_blur", { alpha });
  } catch {
    /* outside Tauri: the panes' own opacity still applies */
  }
}

/** Force the native window Light or Dark, or let it follow the system. The
 *  window's blur and the webview's `prefers-color-scheme` follow it. */
async function syncWindowTheme(): Promise<void> {
  try {
    await getCurrentWindow().setTheme(settings.mode === "system" ? null : settings.mode);
  } catch {
    /* outside Tauri, or not permitted: colours still apply */
  }
}

let started = false;
/** Apply at launch and keep following the system appearance. */
export function startTheming(): void {
  if (started) return;
  started = true;
  void syncWindowTheme();
  applyTheme();
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (settings.mode === "system") applyTheme();
  });
}

// ---------- custom themes ----------

export function saveCustomTheme(theme: Theme): void {
  const t = normalize({ ...theme, builtin: false, appearance: appearanceOf(theme.background) });
  const custom = settings.custom.some((c) => c.id === t.id)
    ? settings.custom.map((c) => (c.id === t.id ? t : c))
    : [...settings.custom, t];
  updateAppearance({ custom, [t.appearance]: t.id });
}

export function deleteCustomTheme(id: string): void {
  const patch: Partial<AppearanceSettings> = { custom: settings.custom.filter((c) => c.id !== id) };
  if (settings.light === id) patch.light = DEFAULT_THEME.light;
  if (settings.dark === id) patch.dark = DEFAULT_THEME.dark;
  updateAppearance(patch);
}

// ---------- import: Ghostty & iTerm ----------

/** Keep 16 colours if all are present, else the first 8 (brights get derived), else none. */
function completePalette(p: (string | undefined)[]): string[] {
  const take = (n: number) => Array.from({ length: n }, (_, i) => p[i]);
  if (take(16).every(Boolean)) return take(16) as string[];
  if (take(8).every(Boolean)) return take(8) as string[];
  return [];
}

interface Parsed {
  background?: string;
  foreground?: string;
  cursor?: string;
  selection?: string;
  palette: string[];
}

function parseGhostty(text: string): Parsed {
  const t: Parsed = { palette: [] };
  const pal: (string | undefined)[] = [];
  const hex = (v: string) => (parseHex(v) ? "#" + v.replace(/^#/, "").slice(0, 6) : undefined);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    const val = line.slice(i + 1).trim();
    if (key === "palette") {
      const j = val.indexOf("=");
      const idx = Number(val.slice(0, j));
      const c = hex(val.slice(j + 1).trim());
      if (j > 0 && idx >= 0 && idx < 16 && c) pal[idx] = c;
    } else if (key === "background") t.background = hex(val);
    else if (key === "foreground") t.foreground = hex(val);
    else if (key === "cursor-color") t.cursor = hex(val);
    else if (key === "selection-background") t.selection = hex(val);
  }
  t.palette = completePalette(pal);
  return t;
}

function parseITerm(xml: string): Parsed {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const root = doc.querySelector("plist > dict");
  if (!root) throw new Error("This isn't an iTerm colour file.");
  const t: Parsed = { palette: [] };
  const pal: (string | undefined)[] = [];
  const kids = [...root.children];
  for (let i = 0; i < kids.length - 1; i++) {
    if (kids[i].tagName !== "key" || kids[i + 1].tagName !== "dict") continue;
    const name = kids[i].textContent?.trim() ?? "";
    const comp: Record<string, number> = {};
    const dk = [...kids[i + 1].children];
    for (let j = 0; j < dk.length - 1; j++) {
      if (dk[j].tagName === "key") comp[dk[j].textContent?.trim() ?? ""] = parseFloat(dk[j + 1].textContent ?? "");
    }
    if (comp["Red Component"] == null) continue;
    const hex = toHex(["Red", "Green", "Blue"].map((c) => (comp[`${c} Component`] || 0) * 255));
    const ansi = name.match(/^Ansi (\d+) Color$/);
    if (ansi && Number(ansi[1]) < 16) pal[Number(ansi[1])] = hex;
    else if (name === "Background Color") t.background = hex;
    else if (name === "Foreground Color") t.foreground = hex;
    else if (name === "Cursor Color") t.cursor = hex;
    else if (name === "Selection Color") t.selection = hex;
  }
  t.palette = completePalette(pal);
  return t;
}

/** Parse a Ghostty or iTerm theme file into a custom theme (not yet saved). */
export function importThemeFile(fileName: string, text: string): Theme {
  const parsed = /<plist[\s>]/.test(text) ? parseITerm(text) : parseGhostty(text);
  if (!parsed.background || !parsed.foreground) throw new Error("No background and text colours found in this file.");
  const name =
    fileName.replace(/\.(itermcolors|conf|txt|toml)$/i, "").replace(/[-_]+/g, " ").trim() || "Imported";
  return normalize({ ...parsed, background: parsed.background, foreground: parsed.foreground, name });
}

// ---------- charts & diagrams in the live editor ----------

/** Vega-Lite config in the active theme's colours (PDF export keeps its own light one). */
export function liveVegaConfig(): Record<string, unknown> {
  const t = activeTheme();
  const fg = t.foreground;
  const bg = t.background;
  const p = t.palette;
  return {
    background: "transparent",
    font: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif',
    title: { color: fg, fontSize: 14, fontWeight: 600 },
    axis: {
      labelColor: mix(fg, bg, 0.33),
      titleColor: fg,
      gridColor: rgba(fg, 0.07),
      domainColor: rgba(fg, 0.2),
      tickColor: rgba(fg, 0.2),
    },
    legend: { labelColor: mix(fg, bg, 0.33), titleColor: fg },
    view: { stroke: "transparent" },
    range: {
      category: [p[4], p[2], p[3], p[1], p[5], p[6], p[12], p[11]],
      ramp: [mix(bg, p[4], 0.2), mix(bg, p[4], 0.5), p[4], mix(p[4], fg, 0.25), mix(p[4], fg, 0.5)],
    },
  };
}

/** Mermaid initialisation in the active theme's colours. */
export function liveMermaidInit(): Record<string, unknown> {
  const t = activeTheme();
  const dark = t.appearance === "dark";
  const bg = t.background;
  const fg = t.foreground;
  const a = t.cursor;
  const p = t.palette;
  return {
    startOnLoad: false,
    theme: "base",
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif',
    themeVariables: {
      darkMode: dark,
      background: bg,
      fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif',
      primaryColor: mix(bg, a, dark ? 0.22 : 0.12),
      primaryTextColor: fg,
      primaryBorderColor: mix(a, bg, 0.35),
      secondaryColor: mix(bg, p[2], dark ? 0.22 : 0.14),
      secondaryTextColor: fg,
      secondaryBorderColor: mix(p[2], bg, 0.35),
      tertiaryColor: mix(bg, p[3], dark ? 0.2 : 0.12),
      tertiaryTextColor: fg,
      tertiaryBorderColor: mix(p[3], bg, 0.35),
      lineColor: mix(fg, bg, 0.35),
      textColor: fg,
      mainBkg: mix(bg, a, dark ? 0.22 : 0.12),
      nodeBorder: mix(a, bg, 0.35),
      clusterBkg: mix(bg, fg, dark ? 0.06 : 0.03),
      clusterBorder: mix(fg, bg, 0.7),
      titleColor: fg,
      edgeLabelBackground: dark ? mix(bg, fg, 0.08) : mix(bg, "#ffffff", 0.7),
      noteBkgColor: mix(bg, p[3], dark ? 0.25 : 0.18),
      noteTextColor: fg,
      noteBorderColor: mix(p[3], bg, 0.3),
      actorBkg: mix(bg, a, dark ? 0.22 : 0.12),
      actorBorder: mix(a, bg, 0.35),
      actorTextColor: fg,
      actorLineColor: mix(fg, bg, 0.45),
      signalColor: fg,
      signalTextColor: fg,
      labelBoxBkgColor: mix(bg, a, dark ? 0.22 : 0.12),
      labelBoxBorderColor: mix(a, bg, 0.35),
      labelTextColor: fg,
      loopTextColor: fg,
      sequenceNumberColor: bg,
    },
  };
}
