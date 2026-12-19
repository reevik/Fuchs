import { commentMarks, commentOnSelection } from "./commentMarks";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Annotation, EditorState, Compartment, StateEffect, StateField, type Extension, type Range } from "@codemirror/state";
import {
  EditorView,
  Decoration,
  type DecorationSet,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
  keymap,
  drawSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { syntaxTree, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { tags as t } from "@lezer/highlight";
import { readImageDataUrl, saveAttachment } from "../lib/api";
import { loadContentIndex, subscribeVaultChanges } from "../lib/contentIndex";
import type { ContentIndexEntry } from "../lib/types";
import {
  agentField,
  collabDecorations,
  collabKeymap,
  rephraseSelection,
  requestTranslate,
  restoreDiacriticsSelection,
  TRANSLATE_REQUEST,
  translateRange,
} from "./collab";
import LanguagePicker from "./LanguagePicker";
import { claimPendingAnchor, openNoteAt, scrollToAnchor } from "./noteAnchor";
import { definitions, findWikilinks, linkClicks, linkCompletion, linkTarget as linkHref, wikiDecorations } from "./linkNav";
import { rememberLanguage } from "../lib/languages";
import { resolveEdits, type AgentEdit } from "../lib/agentEdits";
import { INSERT_ACTIONS } from "./InsertToolbar";
import type { VisualizationSpec } from "vega-embed";
import type { Config } from "vega";
import "katex/dist/katex.min.css";
import { marked } from "marked";
import { liveMermaidInit, liveVegaConfig, subscribeAppearance, themeGeneration } from "../lib/themes";

interface Props {
  /** Initial Markdown. Read once at mount — remount (via `key`) to replace it. */
  initial: string;
  /** Live Preview (Obsidian-style inline rendering) vs. plain highlighted source. */
  livePreview: boolean;
  /** Absolute path of the open note, used to resolve/save relative image paths. */
  notePath: string;
  onChange: (markdown: string) => void;
}

/** A markdown insertion: wraps the selection (or a placeholder) with before/after. */
export interface EditSpec {
  before?: string;
  after?: string;
  placeholder?: string;
  block?: boolean;
}
export interface EditorHandle {
  applyEdit(spec: EditSpec): void;
  /**
   * Apply the Editorial agent's edits to the live document as one transaction,
   * so they autosave like typing and a single ⌘Z takes them all back. Edits are
   * placed against the text as it is now, not as it was when the agent read it.
   */
  applyAgentEdits(edits: AgentEdit[]): { applied: number; failed: string[] };
  /** Replace the document with `next` as one undoable change, touching only
   *  the span that differs so the cursor and scroll stay put. */
  replaceText(next: string): void;
  /** Run the AI rephrase on the current selection (same as ⌘⇧R). */
  rephrase(): void;
  /** Restore missing accents in the current selection (same as ⌘⇧D). */
  restoreDiacritics(): void;
  /** Ask for a language and translate the current selection (same as ⌘⇧T). */
  translate(): void;
  /** Add a note (comment) to the current selection (same as ⌘⌥M). */
  addNote(): void;
}

/**
 * Formatting shortcuts, bound inside the editor so they only fire while it has
 * focus (a global handler would hijack ⌘B in the sidebar filter, etc.). ⌘K is the
 * command palette, so links take ⌘⇧K.
 */
const FORMAT_BINDINGS: Array<{ key: string; action: string }> = [
  { key: "Mod-b", action: "b" },
  { key: "Mod-i", action: "i" },
  { key: "Mod-e", action: "code" },
  { key: "Mod-Shift-k", action: "link" },
  { key: "Mod-Shift-x", action: "s" },
  { key: "Mod-Shift-c", action: "codeblock" },
  { key: "Mod-Shift-l", action: "ul" },
  // ⌘⇧T is Translate; the checklist moved to ⌘⇧U.
  { key: "Mod-Shift-u", action: "task" },
];

const formatKeymap = keymap.of(
  FORMAT_BINDINGS.map(({ key, action }) => ({
    key,
    run: (view: EditorView) => {
      const spec = INSERT_ACTIONS.find((a) => a.key === action)?.spec;
      if (!spec) return false;
      applyEditToView(view, spec);
      return true;
    },
  })),
);

function applyEditToView(view: EditorView | null, spec: EditSpec) {
  if (!view) return;
  const { before = "", after = "", placeholder = "", block = false } = spec;
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to) || placeholder;
  let lead = "";
  let trail = "";
  if (block) {
    const line = view.state.doc.lineAt(from);
    lead = from === line.from ? "" : "\n";
    const nextChar = view.state.sliceDoc(to, to + 1);
    if (nextChar !== "" && nextChar !== "\n") trail = "\n";
  }
  const insert = lead + before + selected + after + trail;
  const selStart = from + lead.length + before.length;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: selStart, head: selStart + selected.length },
  });
  view.focus();
}

// --- Syntax colouring (applies in both modes) ---
const highlightStyle = HighlightStyle.define([
  { tag: t.heading, color: "var(--text-primary)", fontWeight: "700" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through", color: "var(--text-tertiary)" },
  { tag: t.link, color: "var(--accent)", textDecoration: "underline" },
  { tag: t.url, color: "var(--text-tertiary)" },
  { tag: t.monospace, fontFamily: '"SF Mono", ui-monospace, Menlo, monospace', color: "var(--syn-code)" },
  { tag: t.quote, color: "var(--text-secondary)" },
  // NB: `t.list` sits on the BulletList/ListItem container, so colouring it here
  // would tint every list item's whole text. The bullet itself is decorated with
  // `.cm-list-mark` instead.
  { tag: t.contentSeparator, color: "var(--text-tertiary)" },
  { tag: t.processingInstruction, color: "var(--text-tertiary)" },
  // Code-token colours for fenced blocks (nested languages).
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], color: "var(--syn-keyword)" },
  { tag: [t.string, t.special(t.string)], color: "var(--syn-string)" },
  { tag: t.comment, color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [t.number, t.bool, t.atom], color: "var(--syn-number)" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--syn-type)" },
  { tag: t.function(t.variableName), color: "var(--syn-function)" },
  { tag: [t.operator, t.punctuation, t.bracket], color: "var(--syn-operator)" },
]);

// --- Glossy, transparent theme so the window vibrancy shows through ---
const theme = EditorView.theme(
  {
    "&": { height: "100%", backgroundColor: "transparent", color: "var(--text-primary)" },
    "&.cm-focused": { outline: "none" },
    // Passages with a note (comment) on them; the one the Notes panel shows is stronger.
    ".cm-note-comment": {
      backgroundColor: "color-mix(in srgb, #f5b400 22%, transparent)",
      borderBottom: "2px solid color-mix(in srgb, #f5b400 70%, transparent)",
      cursor: "pointer",
    },
    ".cm-note-comment-active": { backgroundColor: "color-mix(in srgb, #f5b400 40%, transparent)" },
    ".cm-scroller": {
      overflow: "auto",
      // Driven by CSS variables so the Settings font applies live, without
      // rebuilding the theme or remounting the editor.
      fontFamily:
        'var(--editor-font-family, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif)',
      fontSize: "var(--editor-font-size, 15px)",
      lineHeight: "1.75",
    },
    ".cm-content": {
      maxWidth: "720px",
      margin: "0 auto",
      padding: "40px 40px 160px",
      caretColor: "var(--accent)",
    },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
    // CodeMirror's own focused-selection rule (a fixed lavender) is more
    // specific than any selector here, so the theme's colour must win outright.
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
      background: "var(--selection) !important",
    },
    ".cm-line": { padding: "0 2px" },
  },
  { dark: false },
);

// --- Image rendering ---

function decodePath(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** data: URL cache keyed by `notePath\0src` so decoration rebuilds don't refetch. */
const imageCache = new Map<string, string>();

/** Resolve an image `src` (vault-relative, http, or data) into the <img>. */
function loadImageSrc(img: HTMLImageElement, notePath: string, src: string, onError: () => void) {
  const key = `${notePath}\0${src}`;
  const cached = imageCache.get(key);
  if (cached) {
    img.src = cached;
    return;
  }
  if (/^(https?:|data:)/i.test(src)) {
    img.src = src;
    imageCache.set(key, src);
    return;
  }
  readImageDataUrl(notePath, decodePath(src))
    .then((url) => {
      imageCache.set(key, url);
      img.src = url;
    })
    .catch(onError);
}

class ImageWidget extends WidgetType {
  constructor(
    readonly notePath: string,
    readonly src: string,
    readonly alt: string,
  ) {
    super();
  }

  eq(other: ImageWidget) {
    return other.src === this.src && other.alt === this.alt && other.notePath === this.notePath;
  }

  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-image-widget";
    const img = document.createElement("img");
    img.alt = this.alt;
    if (this.alt) img.title = this.alt;
    wrap.appendChild(img);

    loadImageSrc(img, this.notePath, this.src, () => wrap.classList.add("cm-image-error"));
    return wrap;
  }
}

// --- Standalone images rendered as resizable/alignable blocks ---

interface ImageBlock {
  from: number;
  to: number;
  alt: string;
  src: string;
  editing: boolean;
}

/** Images that are alone on their line become block widgets (resize/align). */
function imageBlocks(state: EditorState): ImageBlock[] {
  const out: ImageBlock[] = [];
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name !== "Image") return;
      const line = state.doc.lineAt(node.from);
      const raw = state.doc.sliceString(node.from, node.to);
      if (line.text.trim() !== raw.trim()) return; // only images alone on their line
      const m = /^!\[([^\]]*)\]\(\s*<?([^>\s)]+)>?[^)]*\)$/.exec(raw);
      if (!m) return;
      const editing = state.selection.ranges.some((r) => r.from <= node.to && r.to >= node.from);
      out.push({ from: line.from, to: line.to, alt: m[1], src: m[2], editing });
    },
  });
  return out;
}

/** Layout is stored in the alt text as `alt|width|align` (Obsidian-style width). */
function parseImageAlt(alt: string): { text: string } & ChartMeta {
  const parts = alt.split("|");
  let width: number | undefined;
  let align: "left" | "center" | "right" | undefined;
  for (const p of parts.slice(1)) {
    const t = p.trim();
    if (/^\d+$/.test(t)) width = Number(t);
    else if (t === "left" || t === "center" || t === "right") align = t;
  }
  return { text: parts[0], width, align };
}

function buildImageAlt(text: string, meta: ChartMeta): string {
  let alt = text;
  if (meta.width) alt += `|${meta.width}`;
  if (meta.align && meta.align !== "left") alt += `|${meta.align}`;
  return alt;
}

class ImageBlockWidget extends WidgetType {
  constructor(
    readonly notePath: string,
    readonly src: string,
    readonly alt: string,
  ) {
    super();
  }
  eq(other: ImageBlockWidget) {
    return other.src === this.src && other.alt === this.alt && other.notePath === this.notePath;
  }

  /** Rewrite this image's markdown (alt tokens) to persist width/alignment. */
  private commit(view: EditorView, wrap: HTMLElement, patch: ChartMeta) {
    const pos = view.posAtDOM(wrap);
    const block = imageBlocks(view.state).find((b) => b.from <= pos && pos <= b.to);
    if (!block) return;
    const text = view.state.doc.sliceString(block.from, block.to);
    const m = /^(\s*)!\[([^\]]*)\]\((.*)\)(\s*)$/.exec(text);
    if (!m) return;
    const parsed = parseImageAlt(m[2]);
    const meta: ChartMeta = { width: parsed.width, align: parsed.align, ...patch };
    view.dispatch({
      changes: { from: block.from, to: block.to, insert: `${m[1]}![${buildImageAlt(parsed.text, meta)}](${m[3]})${m[4]}` },
    });
  }

  toDOM(view: EditorView) {
    const meta = parseImageAlt(this.alt);
    const wrap = document.createElement("div");
    wrap.className = "cm-image";

    const frame = document.createElement("div");
    frame.className = "cm-image-frame";
    if (meta.width) frame.style.maxWidth = `${meta.width}px`;
    const align = meta.align ?? "left";
    frame.style.marginLeft = align === "left" ? "0" : "auto";
    frame.style.marginRight = align === "right" ? "0" : "auto";

    const img = document.createElement("img");
    img.className = "cm-image-el";
    img.alt = meta.text;
    if (meta.text) img.title = meta.text;
    if (meta.width) img.style.width = "100%";
    loadImageSrc(img, this.notePath, this.src, () => wrap.classList.add("cm-image-error"));
    frame.appendChild(img);

    const handle = document.createElement("div");
    handle.className = "cm-chart-resize";
    handle.title = "Drag to resize";
    frame.appendChild(handle);

    const toolbar = document.createElement("div");
    toolbar.className = "cm-chart-toolbar";
    (["left", "center", "right"] as const).forEach((a) => {
      const b = document.createElement("button");
      b.className = "cm-chart-btn";
      b.title = `Align ${a}`;
      b.innerHTML = alignIcon(a);
      b.addEventListener("mousedown", (e) => {
        e.preventDefault();
        this.commit(view, wrap, { align: a });
      });
      toolbar.appendChild(b);
    });
    const edit = document.createElement("button");
    edit.className = "cm-chart-btn cm-chart-edit-btn";
    edit.textContent = "Edit";
    edit.addEventListener("mousedown", (e) => {
      e.preventDefault();
      view.dispatch({ selection: { anchor: view.posAtDOM(wrap) + 1 } });
      view.focus();
    });
    toolbar.appendChild(edit);
    frame.appendChild(toolbar);
    wrap.appendChild(frame);

    handle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = frame.getBoundingClientRect().width;
      const maxW = wrap.getBoundingClientRect().width;
      let w = startW;
      img.style.width = "100%";
      frame.style.maxWidth = `${startW}px`;
      const onMove = (ev: MouseEvent) => {
        w = Math.max(80, Math.min(maxW, startW + (ev.clientX - startX)));
        frame.style.maxWidth = `${w}px`;
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        document.body.style.cursor = "";
        this.commit(view, wrap, { width: Math.round(w) });
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      document.body.style.cursor = "col-resize";
    });

    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

function imageDecoration(notePath: string): Extension {
  return EditorView.decorations.compute(["doc", "selection"], (state) => {
    const blocks = imageBlocks(state).filter((b) => !b.editing);
    if (blocks.length === 0) return Decoration.none;
    return Decoration.set(
      blocks.map((b) =>
        Decoration.replace({ widget: new ImageBlockWidget(notePath, b.src, b.alt), block: true }).range(b.from, b.to),
      ),
      true,
    );
  });
}

// --- YAML frontmatter rendered as a single "Document Metadata" badge ---

class FrontmatterWidget extends WidgetType {
  constructor(readonly raw: string) {
    super();
  }
  eq(other: FrontmatterWidget) {
    return other.raw === this.raw;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-frontmatter";

    const badge = document.createElement("span");
    badge.className = "cm-fm-badge";
    badge.title = "Click to edit document metadata";
    badge.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
    const label = document.createElement("span");
    label.textContent = "Document Metadata";
    badge.appendChild(label);
    wrap.appendChild(badge);

    // Click reveals the raw YAML for editing.
    wrap.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      view.dispatch({ selection: { anchor: 1 } });
      view.focus();
    });
    return wrap;
  }
  ignoreEvent() {
    return false;
  }
}

/** End position of a leading `--- … ---` frontmatter block, or -1 if none. */
function frontmatterEnd(state: EditorState): number {
  const doc = state.doc;
  if (doc.lines < 2 || doc.line(1).text.trim() !== "---") return -1;
  for (let n = 2; n <= doc.lines; n++) {
    if (doc.line(n).text.trim() === "---") return doc.line(n).to;
  }
  return -1;
}

/** Frontmatter end when it should render as badges (cursor not inside), else -1. */
function frontmatterRendered(state: EditorState): number {
  const to = frontmatterEnd(state);
  if (to < 0) return -1;
  const inside = state.selection.ranges.some((r) => r.from <= to && r.to >= 0);
  return inside ? -1 : to;
}

/** Initial caret just past the frontmatter, so a freshly opened note renders it. */
function bodyStart(text: string): number {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return 0;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      return Math.min(lines.slice(0, i + 1).join("\n").length + 1, text.length);
    }
  }
  return 0;
}

// Block decoration must come from the state (facet), not a view plugin.
const frontmatterDecoration = EditorView.decorations.compute(["doc", "selection"], (state) => {
  const to = frontmatterRendered(state);
  if (to < 0) return Decoration.none;
  const raw = state.doc.sliceString(0, to);
  return Decoration.set([
    Decoration.replace({ widget: new FrontmatterWidget(raw), block: true }).range(0, to),
  ]);
});

// --- Vega-Lite chart code blocks (```vega-lite) rendered in Live Preview ---

const CHART_LANGS = new Set(["vega-lite", "vegalite", "vl"]);

// Chart theme: transparent surface, app fonts/ink, validated categorical palette.

interface ChartBlock {
  from: number;
  to: number;
  codeFrom: number;
  codeTo: number;
  code: string;
  editing: boolean;
}

/** Find fenced code blocks tagged as a chart language, with their spec + edit state. */
function chartBlocks(state: EditorState): ChartBlock[] {
  const out: ChartBlock[] = [];
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name !== "FencedCode") return;
      const info = node.node.getChild("CodeInfo");
      const lang = info ? state.doc.sliceString(info.from, info.to).trim().toLowerCase() : "";
      if (!CHART_LANGS.has(lang)) return;
      const codeNode = node.node.getChild("CodeText");
      if (!codeNode) return;
      const editing = state.selection.ranges.some((r) => r.from <= node.to && r.to >= node.from);
      out.push({
        from: node.from,
        to: node.to,
        codeFrom: codeNode.from,
        codeTo: codeNode.to,
        code: state.doc.sliceString(codeNode.from, codeNode.to),
        editing,
      });
    },
  });
  return out;
}

type ChartMeta = { width?: number; align?: "left" | "center" | "right" };

/** Layout metadata is stashed in the spec's `usermeta` (which Vega-Lite ignores). */
function readChartMeta(spec: Record<string, unknown>): ChartMeta {
  const um = (spec.usermeta as Record<string, unknown> | undefined)?.vellum as Record<string, unknown> | undefined;
  const width = typeof um?.width === "number" ? um.width : undefined;
  const align =
    um?.align === "left" || um?.align === "center" || um?.align === "right" ? um.align : undefined;
  return { width, align };
}

function writeChartMeta(spec: Record<string, unknown>, patch: ChartMeta) {
  const usermeta = (spec.usermeta as Record<string, unknown>) ?? {};
  const vellum = { ...(usermeta.vellum as Record<string, unknown> | undefined), ...patch };
  spec.usermeta = { ...usermeta, vellum };
}

const ALIGN_ICONS: Record<"left" | "center" | "right", string> = {
  left: '<line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="14" y2="12"/><line x1="4" y1="17" x2="17" y2="17"/>',
  center: '<line x1="4" y1="7" x2="20" y2="7"/><line x1="7" y1="12" x2="17" y2="12"/><line x1="5" y1="17" x2="19" y2="17"/>',
  right: '<line x1="4" y1="7" x2="20" y2="7"/><line x1="10" y1="12" x2="20" y2="12"/><line x1="7" y1="17" x2="20" y2="17"/>',
};
const alignIcon = (a: "left" | "center" | "right") =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">${ALIGN_ICONS[a]}</svg>`;

// --- Theme changes ---
// Charts and diagrams bake the theme's colours into their SVG, so their widgets
// carry the theme generation and are redrawn when it changes.
const themeChanged = StateEffect.define<number>();
const themeGenField = StateField.define<number>({
  create: () => themeGeneration(),
  update: (gen, tr) => {
    for (const e of tr.effects) if (e.is(themeChanged)) return e.value;
    return gen;
  },
});

class ChartWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly gen: number,
  ) {
    super();
  }
  eq(other: ChartWidget) {
    return other.code === this.code && other.gen === this.gen;
  }

  /** Rewrite the spec JSON for this block in the document (persists layout). */
  private commit(view: EditorView, wrap: HTMLElement, mutate: (s: Record<string, unknown>) => void) {
    const pos = view.posAtDOM(wrap);
    const block = chartBlocks(view.state).find((b) => b.from <= pos && pos <= b.to);
    if (!block) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(block.code) as Record<string, unknown>;
    } catch {
      return;
    }
    mutate(parsed);
    view.dispatch({
      changes: { from: block.codeFrom, to: block.codeTo, insert: JSON.stringify(parsed, null, 2) },
    });
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-chart";

    const frame = document.createElement("div");
    frame.className = "cm-chart-frame";
    const target = document.createElement("div");
    target.className = "cm-chart-target";
    frame.appendChild(target);
    const handle = document.createElement("div");
    handle.className = "cm-chart-resize";
    handle.title = "Drag to resize";
    frame.appendChild(handle);
    wrap.appendChild(frame);

    // Hover toolbar: alignment + edit.
    const toolbar = document.createElement("div");
    toolbar.className = "cm-chart-toolbar";
    (["left", "center", "right"] as const).forEach((a) => {
      const b = document.createElement("button");
      b.className = "cm-chart-btn";
      b.title = `Align ${a}`;
      b.innerHTML = alignIcon(a);
      b.addEventListener("mousedown", (e) => {
        e.preventDefault();
        this.commit(view, wrap, (s) => writeChartMeta(s, { align: a }));
      });
      toolbar.appendChild(b);
    });
    const edit = document.createElement("button");
    edit.className = "cm-chart-btn cm-chart-edit-btn";
    edit.textContent = "Edit";
    edit.addEventListener("mousedown", (e) => {
      e.preventDefault();
      view.dispatch({ selection: { anchor: view.posAtDOM(wrap) + 1 } });
      view.focus();
    });
    toolbar.appendChild(edit);
    frame.appendChild(toolbar);

    let spec: Record<string, unknown>;
    try {
      spec = JSON.parse(this.code) as Record<string, unknown>;
    } catch {
      wrap.classList.add("cm-chart-error");
      target.textContent = "⚠ Invalid chart JSON";
      return wrap;
    }

    // Apply persisted layout (width + alignment) to the frame.
    const meta = readChartMeta(spec);
    frame.style.maxWidth = meta.width ? `${meta.width}px` : "";
    const align = meta.align ?? "left";
    frame.style.marginLeft = align === "left" ? "0" : "auto";
    frame.style.marginRight = align === "right" ? "0" : "auto";

    // Fill the frame by default so small charts don't sit cramped; author's fixed
    // width is respected only when no explicit layout has been set here.
    const composed =
      "facet" in spec || "concat" in spec || "hconcat" in spec || "vconcat" in spec || "repeat" in spec;
    if (!composed && (meta.width || !("width" in spec))) spec.width = "container";

    // Lazy-load the (large) chart library only when a chart is actually rendered.
    import("vega-embed")
      .then(({ default: embed }) =>
        embed(target, spec as VisualizationSpec, {
          actions: false,
          renderer: "svg",
          config: liveVegaConfig() as unknown as Config,
        }),
      )
      .then((res) => {
        (target as unknown as { __view?: { finalize(): void } }).__view = res.view;
      })
      .catch((err: unknown) => {
        wrap.classList.add("cm-chart-error");
        target.textContent = `⚠ ${err instanceof Error ? err.message : String(err)}`;
      });

    // Drag the right edge to resize; commit the final width to the spec.
    handle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = frame.getBoundingClientRect().width;
      const maxW = wrap.getBoundingClientRect().width;
      let w = startW;
      frame.style.maxWidth = `${startW}px`;
      const onMove = (ev: MouseEvent) => {
        w = Math.max(180, Math.min(maxW, startW + (ev.clientX - startX)));
        frame.style.maxWidth = `${w}px`;
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        document.body.style.cursor = "";
        this.commit(view, wrap, (s) => writeChartMeta(s, { width: Math.round(w) }));
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      document.body.style.cursor = "col-resize";
    });

    return wrap;
  }
  destroy(dom: HTMLElement) {
    const target = dom.querySelector(".cm-chart-target") as unknown as { __view?: { finalize(): void } } | null;
    target?.__view?.finalize();
  }
  ignoreEvent() {
    return true;
  }
}

// Block decorations must come from state, not a plugin.
const chartDecoration = EditorView.decorations.compute(["doc", "selection", themeGenField], (state) => {
  const blocks = chartBlocks(state).filter((b) => !b.editing);
  if (blocks.length === 0) return Decoration.none;
  const gen = state.field(themeGenField);
  return Decoration.set(
    blocks.map((b) => Decoration.replace({ widget: new ChartWidget(b.code, gen), block: true }).range(b.from, b.to)),
    true,
  );
});

// --- Mermaid diagram code blocks (```mermaid) rendered in Live Preview ---
// Layout is stored in the fence info tokens: ```mermaid|<width>|<align>

interface MermaidBlock {
  from: number;
  to: number;
  infoFrom: number;
  infoTo: number;
  code: string;
  editing: boolean;
  width?: number;
  align?: "left" | "center" | "right";
}

function mermaidBlocks(state: EditorState): MermaidBlock[] {
  const out: MermaidBlock[] = [];
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name !== "FencedCode") return;
      const info = node.node.getChild("CodeInfo");
      if (!info) return;
      const parts = state.doc.sliceString(info.from, info.to).split("|");
      if (parts[0].trim().toLowerCase() !== "mermaid") return;
      const codeNode = node.node.getChild("CodeText");
      if (!codeNode) return;
      let width: number | undefined;
      let align: "left" | "center" | "right" | undefined;
      for (const p of parts.slice(1)) {
        const t = p.trim();
        if (/^\d+$/.test(t)) width = Number(t);
        else if (t === "left" || t === "center" || t === "right") align = t;
      }
      const editing = state.selection.ranges.some((r) => r.from <= node.to && r.to >= node.from);
      out.push({
        from: node.from,
        to: node.to,
        infoFrom: info.from,
        infoTo: info.to,
        code: state.doc.sliceString(codeNode.from, codeNode.to),
        editing,
        width,
        align,
      });
    },
  });
  return out;
}

let mermaidCounter = 0;

class MermaidWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly width: number | undefined,
    readonly align: "left" | "center" | "right" | undefined,
    readonly gen: number,
  ) {
    super();
  }
  eq(other: MermaidWidget) {
    return (
      other.code === this.code && other.width === this.width && other.align === this.align && other.gen === this.gen
    );
  }

  /** Rewrite the ```mermaid fence info tokens to persist width/alignment. */
  private commit(view: EditorView, wrap: HTMLElement, patch: ChartMeta) {
    const pos = view.posAtDOM(wrap);
    const block = mermaidBlocks(view.state).find((b) => b.from <= pos && pos <= b.to);
    if (!block) return;
    const meta: ChartMeta = { width: block.width, align: block.align, ...patch };
    let info = "mermaid";
    if (meta.width) info += `|${meta.width}`;
    if (meta.align && meta.align !== "left") info += `|${meta.align}`;
    view.dispatch({ changes: { from: block.infoFrom, to: block.infoTo, insert: info } });
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-mermaid";

    const frame = document.createElement("div");
    frame.className = "cm-mermaid-frame";
    if (this.width) frame.style.maxWidth = `${this.width}px`;
    const align = this.align ?? "left";
    frame.style.marginLeft = align === "left" ? "0" : "auto";
    frame.style.marginRight = align === "right" ? "0" : "auto";

    const target = document.createElement("div");
    target.className = "cm-mermaid-target";
    frame.appendChild(target);

    const handle = document.createElement("div");
    handle.className = "cm-chart-resize";
    handle.title = "Drag to resize";
    frame.appendChild(handle);

    const toolbar = document.createElement("div");
    toolbar.className = "cm-chart-toolbar";
    (["left", "center", "right"] as const).forEach((a) => {
      const b = document.createElement("button");
      b.className = "cm-chart-btn";
      b.title = `Align ${a}`;
      b.innerHTML = alignIcon(a);
      b.addEventListener("mousedown", (e) => {
        e.preventDefault();
        this.commit(view, wrap, { align: a });
      });
      toolbar.appendChild(b);
    });
    const edit = document.createElement("button");
    edit.className = "cm-chart-btn cm-chart-edit-btn";
    edit.textContent = "Edit";
    edit.addEventListener("mousedown", (e) => {
      e.preventDefault();
      view.dispatch({ selection: { anchor: view.posAtDOM(wrap) + 1 } });
      view.focus();
    });
    toolbar.appendChild(edit);
    frame.appendChild(toolbar);
    wrap.appendChild(frame);

    const widthSet = this.width;
    import("mermaid")
      .then(({ default: mermaid }) => {
        // Initialised for every diagram: the theme may have changed, and PDF
        // export initialises the same global with its print colours.
        mermaid.initialize(liveMermaidInit() as Parameters<typeof mermaid.initialize>[0]);
        return mermaid.render(`vellum-mermaid-${mermaidCounter++}`, this.code);
      })
      .then(({ svg }) => {
        target.innerHTML = svg;
        const el = target.querySelector("svg");
        if (el) {
          el.style.maxWidth = "100%";
          el.style.height = "auto";
          if (widthSet) el.style.width = "100%";
        }
      })
      .catch((err: unknown) => {
        wrap.classList.add("cm-chart-error");
        target.textContent = `⚠ ${err instanceof Error ? err.message : String(err)}`;
      });

    handle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const svg = target.querySelector("svg");
      if (svg) {
        svg.style.width = "100%";
        svg.style.maxWidth = "none";
      }
      const startX = e.clientX;
      const startW = frame.getBoundingClientRect().width;
      const maxW = wrap.getBoundingClientRect().width;
      let w = startW;
      frame.style.maxWidth = `${startW}px`;
      const onMove = (ev: MouseEvent) => {
        w = Math.max(120, Math.min(maxW, startW + (ev.clientX - startX)));
        frame.style.maxWidth = `${w}px`;
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        document.body.style.cursor = "";
        this.commit(view, wrap, { width: Math.round(w) });
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      document.body.style.cursor = "col-resize";
    });

    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

const mermaidDecoration = EditorView.decorations.compute(["doc", "selection", themeGenField], (state) => {
  const blocks = mermaidBlocks(state).filter((b) => !b.editing);
  if (blocks.length === 0) return Decoration.none;
  const gen = state.field(themeGenField);
  return Decoration.set(
    blocks.map((b) =>
      Decoration.replace({ widget: new MermaidWidget(b.code, b.width, b.align, gen), block: true }).range(b.from, b.to),
    ),
    true,
  );
});

// --- Content Index (```content-index) — a generated, Confluence-style contents list ---
//
// The block holds no content of its own: the fence is a directive, and the list
// is read off the vault each time it renders. That is what makes it immutable —
// there is nothing in the document to edit, and nothing that can fall behind the
// files it describes. Depth is capped with a fence token: ```content-index|2

interface IndexBlock {
  from: number;
  to: number;
  /** The fence's info string, the one editable thing about the block. */
  infoFrom: number;
  infoTo: number;
  /** Folder levels to include; 0 means the whole hierarchy. */
  maxDepth: number;
  /** Deepest heading level to pull out of each note; 0 means none. */
  includeHeaders: number;
  editing: boolean;
}

/**
 * Marks a transaction as the block reconfiguring itself.
 *
 * The list a Content Index shows is immutable, and so is its source — but its
 * *settings* have to be changeable or the component is a dead end. Rather than
 * reopening the text to free typing, the widget's own controls rewrite the fence
 * and stamp the change with this, which is the one thing the read-only filter
 * lets through.
 */
const contentIndexConfigEdit = Annotation.define<boolean>();

function contentIndexBlocks(state: EditorState): IndexBlock[] {
  const out: IndexBlock[] = [];
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name !== "FencedCode") return;
      const info = node.node.getChild("CodeInfo");
      if (!info) return;
      const parts = state.doc.sliceString(info.from, info.to).split("|");
      if (parts[0].trim().toLowerCase() !== "content-index") return;
      let maxDepth = 0;
      let includeHeaders = 0;
      for (const p of parts.slice(1)) {
        const t = p.trim();
        // A bare number is the folder depth; everything else is key=value.
        if (/^\d+$/.test(t)) {
          maxDepth = Number(t);
          continue;
        }
        const kv = /^([a-z-]+)\s*=\s*(\d+)$/i.exec(t);
        if (!kv) continue;
        const value = Number(kv[2]);
        if (kv[1].toLowerCase() === "include-headers") includeHeaders = Math.min(value, 6);
        else if (kv[1].toLowerCase() === "depth") maxDepth = value;
      }
      const editing = state.selection.ranges.some((r) => r.from <= node.to && r.to >= node.from);
      out.push({
        from: node.from,
        to: node.to,
        infoFrom: info.from,
        infoTo: info.to,
        maxDepth,
        includeHeaders,
        editing,
      });
    },
  });
  return out;
}

function dirOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut > 0 ? path.slice(0, cut) : "/";
}

/**
 * The directive is generated scaffolding, not prose, so it is read-only: putting
 * the cursor inside a Content Index shows the raw Markdown, but typing, pasting
 * or backspacing into it does nothing.
 *
 * A change that covers a whole block still goes through — otherwise a block
 * could never be removed. So deleting one means selecting all of it (or a range
 * around it) rather than nibbling at its edges.
 *
 * This lives outside the Live Preview compartment: the source is just as
 * protected in Markdown source mode, where it is on screen the whole time.
 */
const contentIndexReadOnly = EditorState.changeFilter.of((tr) => {
  // The block's own controls rewriting its settings — the sanctioned way in.
  if (tr.annotation(contentIndexConfigEdit)) return true;

  const blocks = contentIndexBlocks(tr.startState);
  if (blocks.length === 0) return true;

  const wholeBlockGoes = (block: IndexBlock) => {
    let covered = false;
    tr.changes.iterChangedRanges((fromA, toA) => {
      if (fromA <= block.from && toA >= block.to) covered = true;
    });
    return covered;
  };

  // A flat [from, to, …] array of spans the transaction may not touch.
  const preserve: number[] = [];
  for (const block of blocks) {
    if (!wholeBlockGoes(block)) preserve.push(block.from, block.to);
  }
  return preserve.length === 0 ? true : preserve;
});

/** Widget DOM keeps its unsubscribe here, the way ChartWidget stashes its view. */
type DisposableEl = HTMLElement & { __dispose?: () => void };

/** `path`, made relative to the note that hosts the index. */
function relativeTo(notePath: string, path: string): string {
  const base = `${dirOf(notePath)}/`;
  return path.startsWith(base) ? path.slice(base.length) : path;
}

/** Bare targets are fine until they contain spaces or brackets; then `<…>`. */
function linkTarget(rel: string): string {
  return /[ ()<>]/.test(rel) ? `<${rel}>` : rel;
}

/** The generated list written out as the Markdown it stands for. */
function indexAsMarkdown(notePath: string, entries: ContentIndexEntry[]): string {
  return entries
    .map((e) => {
      const indent = "  ".repeat(e.depth);
      if (e.kind === "dir") return `${indent}- ${e.title}`;
      const target = linkTarget(`${relativeTo(notePath, e.path)}${e.anchor ? `#${e.anchor}` : ""}`);
      return `${indent}- [${e.title}](${target})`;
    })
    .join("\n");
}

class ContentIndexWidget extends WidgetType {
  constructor(
    readonly notePath: string,
    readonly maxDepth: number,
    readonly includeHeaders: number,
    /** Cursor is in the block: show the Markdown behind the list instead. */
    readonly editing: boolean,
  ) {
    super();
  }

  // Only these identify the widget, so an unrelated keystroke reuses the
  // existing DOM instead of tearing down its subscription and reloading.
  eq(other: ContentIndexWidget) {
    return (
      other.notePath === this.notePath &&
      other.maxDepth === this.maxDepth &&
      other.includeHeaders === this.includeHeaders &&
      other.editing === this.editing
    );
  }

  /**
   * Rewrite this block's fence info to persist a settings change. Located from
   * the widget's DOM position, the way ChartWidget finds its own spec.
   */
  private commit(view: EditorView, wrap: HTMLElement, patch: { depth?: number; headers?: number }) {
    const pos = view.posAtDOM(wrap);
    const block = contentIndexBlocks(view.state).find((b) => b.from <= pos && pos <= b.to);
    if (!block) return;
    const depth = patch.depth ?? block.maxDepth;
    const headers = patch.headers ?? block.includeHeaders;
    let info = "content-index";
    if (depth > 0) info += `|${depth}`;
    if (headers > 0) info += `|include-headers=${headers}`;
    view.dispatch({
      changes: { from: block.infoFrom, to: block.infoTo, insert: info },
      annotations: contentIndexConfigEdit.of(true),
    });
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement("div") as DisposableEl;
    wrap.className = this.editing ? "cm-content-index cm-ci-source" : "cm-content-index";

    // Clicking the block puts the cursor inside it, which flips it to the
    // Markdown view — the same gesture the chart and image widgets use to reveal
    // their source. Links and the settings bar stop the event before this.
    if (!this.editing) {
      wrap.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        view.dispatch({ selection: { anchor: view.posAtDOM(wrap) + 1 } });
        view.focus();
      });
    }

    // Settings, on hover. The block's text is sealed, so this is how its two
    // knobs are turned.
    const toolbar = document.createElement("div");
    toolbar.className = "cm-ci-toolbar";
    toolbar.addEventListener("mousedown", (ev) => ev.stopPropagation());

    const control = (
      label: string,
      options: [number, string][],
      current: number,
      onPick: (value: number) => void,
    ) => {
      const field = document.createElement("label");
      field.className = "cm-ci-control";
      const caption = document.createElement("span");
      caption.textContent = label;
      const select = document.createElement("select");
      for (const [value, name] of options) {
        const option = document.createElement("option");
        option.value = String(value);
        option.textContent = name;
        option.selected = value === current;
        select.appendChild(option);
      }
      select.addEventListener("change", () => onPick(Number(select.value)));
      field.append(caption, select);
      return field;
    };

    toolbar.append(
      control(
        "Depth",
        [
          [0, "All"],
          [1, "This folder"],
          [2, "2 levels"],
          [3, "3 levels"],
          [4, "4 levels"],
        ],
        this.maxDepth,
        (v) => this.commit(view, wrap, { depth: v }),
      ),
      control(
        "Headings",
        [
          [0, "None"],
          [1, "H1"],
          [2, "H1–H2"],
          [3, "H1–H3"],
          [4, "H1–H4"],
        ],
        this.includeHeaders,
        (v) => this.commit(view, wrap, { headers: v }),
      ),
    );
    wrap.appendChild(toolbar);

    // The list is repainted on every reload; the settings bar above is not.
    const body = document.createElement("div");
    body.className = "cm-ci-body";
    wrap.appendChild(body);

    const note = (text: string, cls: string) => {
      const el = document.createElement("p");
      el.className = cls;
      el.textContent = text;
      body.replaceChildren(el);
    };
    note("Reading the vault…", "cm-ci-note");

    const paint = (entries: ContentIndexEntry[]) => {
      if (entries.length === 0) {
        note("No other pages in this folder yet.", "cm-ci-note");
        return;
      }

      // Cursor inside: show the Markdown this list stands for, read-only.
      if (this.editing) {
        const source = document.createElement("pre");
        source.className = "cm-ci-markdown";
        source.textContent = indexAsMarkdown(this.notePath, entries);
        body.replaceChildren(source);
        return;
      }

      const row = (entry: ContentIndexEntry) => {
        const item = document.createElement("li");
        item.className = `cm-ci-item cm-ci-${entry.kind}`;
        if (entry.kind === "dir") {
          // Nothing to open — a folder is a heading over the pages inside it.
          const folder = document.createElement("span");
          folder.className = "cm-ci-folder";
          folder.textContent = entry.title;
          item.appendChild(folder);
        } else {
          const link = document.createElement("a");
          link.className = "cm-ci-link";
          link.href = "#";
          link.textContent = entry.title;
          link.title = entry.anchor ? `${entry.path}#${entry.anchor}` : entry.path;
          // Opening the note must win over the block's click-to-reveal.
          link.addEventListener("mousedown", (ev) => ev.stopPropagation());
          link.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            openNoteAt(entry.path, entry.anchor || null);
          });
          item.appendChild(link);
        }
        return item;
      };

      // The backend hands back a flat, depth-tagged, depth-first sequence; nest it
      // into real <ul>s so the bullets and indentation come out the way a plain
      // Markdown list does, rather than being faked with padding.
      const root = document.createElement("ul");
      root.className = "cm-ci-list";
      const open: HTMLUListElement[] = [root];
      for (const entry of entries) {
        while (open.length <= entry.depth) {
          const parent = open[open.length - 1];
          const host = parent.lastElementChild;
          const nested = document.createElement("ul");
          // A depth jump with no parent row above it can't happen from the walk,
          // but hanging the list off the parent keeps it well-formed either way.
          (host ?? parent).appendChild(nested);
          open.push(nested);
        }
        open.length = entry.depth + 1;
        open[entry.depth].appendChild(row(entry));
      }
      body.replaceChildren(root);
    };

    let disposed = false;
    const load = () => {
      loadContentIndex(dirOf(this.notePath), this.maxDepth, this.includeHeaders, this.notePath)
        .then((entries) => {
          if (!disposed) paint(entries);
        })
        .catch((err: unknown) => {
          if (disposed) return;
          note(`⚠ ${err instanceof Error ? err.message : String(err)}`, "cm-ci-note cm-ci-error");
        });
    };

    const unsubscribe = subscribeVaultChanges(load);
    wrap.__dispose = () => {
      disposed = true;
      unsubscribe();
    };
    load();
    return wrap;
  }

  destroy(dom: HTMLElement) {
    (dom as DisposableEl).__dispose?.();
  }

  // Clicks belong to the links inside, not to the editor's cursor.
  ignoreEvent() {
    return true;
  }
}

/**
 * Unlike the other block widgets, this one stays in place when the cursor enters
 * it: the fence is scaffolding nobody needs to read, so edit mode shows the
 * Markdown the list stands for instead of the directive that generated it.
 */
function contentIndexDecoration(notePath: string): Extension {
  return EditorView.decorations.compute(["doc", "selection"], (state) => {
    const blocks = contentIndexBlocks(state);
    if (blocks.length === 0) return Decoration.none;
    return Decoration.set(
      blocks.map((b) =>
        Decoration.replace({
          widget: new ContentIndexWidget(notePath, b.maxDepth, b.includeHeaders, b.editing),
          block: true,
        }).range(b.from, b.to),
      ),
      true,
    );
  });
}

// --- LaTeX math ($...$ inline, $$...$$ display) rendered with KaTeX ---

class MathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly display: boolean,
  ) {
    super();
  }
  eq(other: MathWidget) {
    return other.tex === this.tex && other.display === this.display;
  }
  toDOM() {
    const el = document.createElement(this.display ? "div" : "span");
    el.className = this.display ? "cm-math cm-math-display" : "cm-math";
    import("katex")
      .then(({ default: katex }) => {
        katex.render(this.tex, el, { displayMode: this.display, throwOnError: false, output: "html" });
      })
      .catch(() => {
        el.classList.add("cm-math-error");
        el.textContent = this.display ? `$$${this.tex}$$` : `$${this.tex}$`;
      });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

interface MathBlock {
  from: number;
  to: number;
  tex: string;
  editing: boolean;
}

/** Display math blocks: `$$ … $$` on their own line(s). */
function mathBlocks(state: EditorState): MathBlock[] {
  const out: Omit<MathBlock, "editing">[] = [];
  const doc = state.doc;
  let n = 1;
  while (n <= doc.lines) {
    const line = doc.line(n);
    const t = line.text.trim();
    const single = /^\$\$(.+?)\$\$$/.exec(t);
    if (single) {
      out.push({ from: line.from, to: line.to, tex: single[1].trim() });
      n += 1;
      continue;
    }
    if (t === "$$") {
      let m = n + 1;
      while (m <= doc.lines && doc.line(m).text.trim() !== "$$") m += 1;
      if (m <= doc.lines && m > n + 1) {
        const tex = doc.sliceString(doc.line(n + 1).from, doc.line(m - 1).to);
        out.push({ from: line.from, to: doc.line(m).to, tex });
        n = m + 1;
        continue;
      }
    }
    n += 1;
  }
  return out.map((b) => ({
    ...b,
    editing: state.selection.ranges.some((r) => r.from <= b.to && r.to >= b.from),
  }));
}

const mathDecoration = EditorView.decorations.compute(["doc", "selection"], (state) => {
  const blocks = mathBlocks(state).filter((b) => !b.editing);
  if (blocks.length === 0) return Decoration.none;
  return Decoration.set(
    blocks.map((b) => Decoration.replace({ widget: new MathWidget(b.tex, true), block: true }).range(b.from, b.to)),
    true,
  );
});

// --- GFM tables ------------------------------------------------------------

type Align = "left" | "center" | "right";

interface TableBlock {
  from: number;
  to: number;
  header: string[];
  rows: string[][];
  align: Align[];
  editing: boolean;
}

/** A delimiter row: `|---|:--:|---:|` — what makes the block above it a table. */
const DELIMITER_ROW = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/** Split a row on unescaped pipes, dropping the optional leading/trailing ones. */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && line[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (c === "|") {
      cells.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  cells.push(cur);
  if (cells.length && cells[0].trim() === "") cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

function alignmentsFrom(line: string): Align[] {
  return splitRow(line).map((c) => {
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    return left && right ? "center" : right ? "right" : "left";
  });
}

/** Finds GFM tables: a header row, a delimiter row, then body rows. */
function tableBlocks(state: EditorState): TableBlock[] {
  const out: Omit<TableBlock, "editing">[] = [];
  const doc = state.doc;
  let n = 1;
  while (n < doc.lines) {
    const head = doc.line(n);
    const next = doc.line(n + 1);
    if (head.text.includes("|") && DELIMITER_ROW.test(next.text) && next.text.includes("-")) {
      const align = alignmentsFrom(next.text);
      const header = splitRow(head.text);
      const rows: string[][] = [];
      let m = n + 2;
      while (m <= doc.lines) {
        const t = doc.line(m).text;
        if (!t.includes("|") || t.trim() === "") break;
        rows.push(splitRow(t));
        m += 1;
      }
      out.push({ from: head.from, to: doc.line(m - 1).to, header, rows, align });
      n = m;
      continue;
    }
    n += 1;
  }
  return out.map((b) => ({
    ...b,
    editing: state.selection.ranges.some((r) => r.from <= b.to && r.to >= b.from),
  }));
}

class TableWidget extends WidgetType {
  constructor(private readonly block: Omit<TableBlock, "editing">) {
    super();
  }

  eq(other: TableWidget) {
    return JSON.stringify(this.block) === JSON.stringify(other.block);
  }

  toDOM() {
    const wrap = document.createElement("div");
    wrap.className = "cm-table-wrap";
    const table = document.createElement("table");
    table.className = "cm-table";

    const alignOf = (i: number) => this.block.align[i] ?? "left";
    // Cells may contain inline Markdown (bold, code, links) — render it rather
    // than showing the raw syntax inside an otherwise-rendered table.
    const cell = (tag: "th" | "td", text: string, i: number) => {
      const el = document.createElement(tag);
      el.style.textAlign = alignOf(i);
      try {
        el.innerHTML = marked.parseInline(text, { async: false }) as string;
      } catch {
        el.textContent = text;
      }
      return el;
    };

    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    this.block.header.forEach((h, i) => hr.appendChild(cell("th", h, i)));
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const row of this.block.rows) {
      const tr = document.createElement("tr");
      // Pad/trim so a ragged row still lines up with the header.
      for (let i = 0; i < this.block.header.length; i++) {
        tr.appendChild(cell("td", row[i] ?? "", i));
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    wrap.appendChild(table);
    return wrap;
  }

  ignoreEvent() {
    return false;
  }
}

const tableDecoration = EditorView.decorations.compute(["doc", "selection"], (state) => {
  const blocks = tableBlocks(state).filter((b) => !b.editing);
  if (blocks.length === 0) return Decoration.none;
  return Decoration.set(
    blocks.map((b) =>
      Decoration.replace({ widget: new TableWidget(b), block: true }).range(b.from, b.to),
    ),
    true,
  );
});

// --- Horizontal rules ------------------------------------------------------

interface HrBlock {
  from: number;
  to: number;
  editing: boolean;
}

/** `---`, `***`, `___` on their own line — rendered as an actual rule. */
function hrBlocks(state: EditorState): HrBlock[] {
  // The `---` fences of YAML frontmatter parse as rules too; that block has its
  // own widget, so skip anything inside it.
  const fmEnd = frontmatterEnd(state);
  const out: Omit<HrBlock, "editing">[] = [];
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name !== "HorizontalRule" || node.from < fmEnd) return;
      out.push({ from: node.from, to: node.to });
    },
  });
  return out.map((b) => ({
    ...b,
    editing: state.selection.ranges.some((r) => r.from <= b.to && r.to >= b.from),
  }));
}

/** The round bullet Live Preview shows in place of a list's `*`, `-` or `+`. */
class BulletWidget extends WidgetType {
  eq() {
    return true;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-list-mark cm-list-bullet";
    span.textContent = "•";
    return span;
  }

  ignoreEvent() {
    return false;
  }
}
const bulletWidget = new BulletWidget();

class HrWidget extends WidgetType {
  eq() {
    return true; // all rules render identically
  }

  toDOM() {
    const wrap = document.createElement("div");
    wrap.className = "cm-hr-wrap";
    wrap.appendChild(document.createElement("hr"));
    return wrap;
  }

  ignoreEvent() {
    return false;
  }
}

const hrDecoration = EditorView.decorations.compute(["doc", "selection"], (state) => {
  const blocks = hrBlocks(state).filter((b) => !b.editing);
  if (blocks.length === 0) return Decoration.none;
  return Decoration.set(
    blocks.map((b) => Decoration.replace({ widget: new HrWidget(), block: true }).range(b.from, b.to)),
    true,
  );
});

// --- Inline HTML blocks ----------------------------------------------------

/**
 * Markdown allows raw HTML, and READMEs lean on it heavily (`<img>` screenshots,
 * `<div align="center">`, `<details>`). We render a conservative subset.
 *
 * Everything is sanitised before it reaches the DOM: notes can come from anywhere
 * (imported files, AI output, a synced folder), so unrestricted HTML would mean
 * running someone else's script inside the app.
 */
const HTML_ALLOWED = new Set([
  "a", "b", "blockquote", "br", "center", "code", "div", "details", "em", "h1", "h2",
  "h3", "h4", "h5", "h6", "hr", "i", "img", "kbd", "li", "ol", "p", "picture", "pre",
  "s", "samp", "small", "source", "span", "strong", "sub", "summary", "sup", "table",
  "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul",
]);
/** Dropped entirely, contents included — these carry or fetch code. */
const HTML_FORBIDDEN = new Set([
  "script", "style", "iframe", "object", "embed", "form", "input", "button",
  "link", "meta", "base", "noscript", "svg", "math",
]);
const HTML_ATTRS = new Set([
  "src", "srcset", "alt", "title", "href", "width", "height", "align", "colspan",
  "rowspan", "open", "type", "media",
]);

function safeUrl(value: string): string | null {
  const v = value.trim();
  if (/^(https?:)?\/\//i.test(v) || v.startsWith("data:image/")) return v;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return null; // javascript:, file:, etc.
  return v; // relative — resolved against the vault below
}

/**
 * Swap a failed image for a compact note. Without this a broken link still
 * reserves its declared `width`/`height` — e.g. a 1884×1012 screenshot leaves a
 * huge empty gap with a tiny broken-image icon in the corner.
 */
function attachImageFallback(img: HTMLImageElement) {
  img.addEventListener(
    "error",
    () => {
      const note = document.createElement("span");
      note.className = "cm-html-img-error";
      const alt = (img.getAttribute("alt") ?? "").trim();
      const src = img.getAttribute("src") ?? "";
      note.textContent = alt ? `Image unavailable — ${alt}` : "Image unavailable";
      note.title = src;
      img.replaceWith(note);
    },
    { once: true },
  );
}

function sanitizeInto(host: HTMLElement, html: string, notePath: string) {
  const parsed = new DOMParser().parseFromString(html, "text/html");

  const walk = (src: Node, dest: Node) => {
    for (const node of Array.from(src.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        dest.appendChild(document.createTextNode(node.textContent ?? ""));
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      const tag = el.tagName.toLowerCase();
      if (HTML_FORBIDDEN.has(tag)) continue;
      if (!HTML_ALLOWED.has(tag)) {
        walk(el, dest); // unknown tag: keep its text, drop the wrapper
        continue;
      }

      const out = document.createElement(tag);
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on") || !HTML_ATTRS.has(name)) continue; // no handlers
        if (name === "src" || name === "href" || name === "srcset") {
          const url = safeUrl(attr.value);
          if (url === null) continue;
          if (name === "src" && tag === "img" && !/^(https?:)?\/\/|^data:/i.test(url)) {
            // Vault-relative image — load it through the same cache as Markdown images.
            const img = out as HTMLImageElement;
            img.setAttribute("alt", el.getAttribute("alt") ?? "");
            attachImageFallback(img);
            loadImageSrc(img, notePath, url, () => img.dispatchEvent(new Event("error")));
            continue;
          }
          out.setAttribute(name, url);
          continue;
        }
        out.setAttribute(name, attr.value);
      }
      if (tag === "img") attachImageFallback(out as HTMLImageElement);
      walk(el, out);
      dest.appendChild(out);
    }
  };

  walk(parsed.body, host);
}

interface HtmlBlock {
  from: number;
  to: number;
  html: string;
  editing: boolean;
}

/**
 * True when a paragraph contains nothing but HTML tags and whitespace.
 *
 * CommonMark only produces `HTMLBlock` for block-level tags (`div`, `table`, …).
 * A standalone `<img>` or `<picture>` is *inline* HTML — parsed as `HTMLTag`
 * inside a `Paragraph` — so matching `HTMLBlock` alone misses the most common
 * case in a README.
 */
function pureHtmlParagraph(state: EditorState, p: SyntaxNode): boolean {
  let child = p.firstChild;
  if (!child) return false;
  let pos = p.from;
  while (child) {
    if (child.name !== "HTMLTag") return false;
    if (state.sliceDoc(pos, child.from).trim() !== "") return false;
    pos = child.to;
    child = child.nextSibling;
  }
  return state.sliceDoc(pos, p.to).trim() === "";
}

function htmlBlocks(state: EditorState): HtmlBlock[] {
  const out: Omit<HtmlBlock, "editing">[] = [];
  syntaxTree(state).iterate({
    enter: (node) => {
      const isBlock = node.name === "HTMLBlock";
      const isHtmlOnlyParagraph = node.name === "Paragraph" && pureHtmlParagraph(state, node.node);
      if (!isBlock && !isHtmlOnlyParagraph) return;
      const html = state.sliceDoc(node.from, node.to);
      // A lone closing/opening fragment isn't worth rendering.
      if (!/<[a-z][\s\S]*>/i.test(html)) return;
      out.push({ from: node.from, to: node.to, html });
      return false; // don't descend — the whole node is one widget
    },
  });
  return out.map((b) => ({
    ...b,
    editing: state.selection.ranges.some((r) => r.from <= b.to && r.to >= b.from),
  }));
}

class HtmlWidget extends WidgetType {
  constructor(
    private readonly html: string,
    private readonly notePath: string,
  ) {
    super();
  }

  eq(other: HtmlWidget) {
    return other.html === this.html && other.notePath === this.notePath;
  }

  toDOM() {
    const wrap = document.createElement("div");
    wrap.className = "cm-html-block";
    sanitizeInto(wrap, this.html, this.notePath);
    return wrap;
  }

  ignoreEvent() {
    return false;
  }
}

function htmlDecoration(notePath: string): Extension {
  return EditorView.decorations.compute(["doc", "selection"], (state) => {
    const blocks = htmlBlocks(state).filter((b) => !b.editing);
    if (blocks.length === 0) return Decoration.none;
    return Decoration.set(
      blocks.map((b) =>
        Decoration.replace({ widget: new HtmlWidget(b.html, notePath), block: true }).range(b.from, b.to),
      ),
      true,
    );
  });
}

/** Inline `$…$` math on a single line (used by the live-preview view plugin). */
const INLINE_MATH = /(?<![\\$])\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\$)/g;

// --- Obsidian-style Live Preview: style blocks, render images, conceal markers ---

const MARK_NODES = new Set([
  "HeaderMark",
  "EmphasisMark",
  "StrikethroughMark",
  "QuoteMark",
  "LinkMark",
  "CodeMark",
  "URL",
]);

function buildDecorations(view: EditorView, notePath: string): DecorationSet {
  const deco: Range<Decoration>[] = [];
  const { doc } = view.state;
  const sel = view.state.selection;
  const editing = (from: number, to: number) => sel.ranges.some((r) => r.from <= to && r.to >= from);

  const addLine = (pos: number, cls: string) => {
    const line = doc.lineAt(pos);
    deco.push(Decoration.line({ class: cls }).range(line.from));
  };
  const addLines = (from: number, to: number, cls: string) => {
    for (let pos = from; pos <= to; ) {
      const line = doc.lineAt(pos);
      addLine(line.from, cls);
      pos = line.to + 1;
    }
  };

  // The frontmatter/chart block widgets are provided by state facets; here we only
  // skip the underlying nodes while they're rendered.
  const fmEnd = frontmatterRendered(view.state);
  const charts = chartBlocks(view.state).filter((c) => !c.editing);
  const mermaids = mermaidBlocks(view.state).filter((m) => !m.editing);
  // Always replaced by a widget, editing or not — the plugin must not touch them.
  const indexes = contentIndexBlocks(view.state);
  const maths = mathBlocks(view.state).filter((m) => !m.editing);
  const tables = tableBlocks(view.state).filter((t) => !t.editing);
  const htmls = htmlBlocks(view.state).filter((h) => !h.editing);
  const codeRanges: [number, number][] = [];

  // [[wikilinks]] aren't part of the Markdown grammar, so they're found
  // separately — outside any block drawn as a widget — and the `[…]` the parser
  // sees inside one is left alone below.
  const widgetBlocks = [...charts, ...mermaids, ...indexes, ...maths, ...tables, ...htmls];
  const wikis = view.visibleRanges
    .flatMap(({ from, to }) => findWikilinks(view.state, from, to))
    .filter((w) => !(fmEnd > 0 && w.from < fmEnd) && !widgetBlocks.some((b) => w.from < b.to && w.to > b.from));
  deco.push(...wikiDecorations(wikis, notePath, editing));
  const inWiki = (a: number, b: number) => wikis.some((w) => a >= w.from && b <= w.to);
  // A `[text]` is only a link if it points somewhere (see linkTarget).
  const defs = definitions(view.state);

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: (node) => {
        // Track code regions so inline math ($…$) never fires inside code.
        if (node.name === "FencedCode" || node.name === "CodeBlock" || node.name === "InlineCode") {
          codeRanges.push([node.from, node.to]);
        }
        // Skip nodes inside a rendered frontmatter, chart, mermaid, or math block.
        if (fmEnd > 0 && node.from < fmEnd) return;
        if (charts.some((c) => node.from >= c.from && node.from < c.to)) return;
        if (mermaids.some((m) => node.from >= m.from && node.from < m.to)) return;
        if (indexes.some((i) => node.from >= i.from && node.from < i.to)) return;
        if (maths.some((m) => node.from >= m.from && node.from < m.to)) return;
        const name = node.name;

        if (/^ATXHeading[1-6]$/.test(name)) {
          addLine(node.from, `cm-h${name.slice(-1)}`);
        } else if (name === "Blockquote") {
          addLines(node.from, node.to, "cm-quote");
        } else if (name === "HorizontalRule") {
          addLine(node.from, "cm-hr");
        } else if (name === "FencedCode" || name === "CodeBlock") {
          // Gray background only while the cursor is inside (edit mode); rendered
          // blocks are transparent.
          const codeEditing = editing(node.from, node.to);
          addLines(node.from, node.to, codeEditing ? "cm-codeblock cm-codeblock-editing" : "cm-codeblock");
          // Hide the ``` fence lines in Live Preview (reveal when editing the block).
          if (name === "FencedCode" && !codeEditing) {
            const first = doc.lineAt(node.from);
            const last = doc.lineAt(Math.max(node.from, node.to - 1));
            if (last.number > first.number) {
              if (first.length > 0) deco.push(Decoration.replace({}).range(first.from, first.to));
              if (last.length > 0) deco.push(Decoration.replace({}).range(last.from, last.to));
            }
          }
        } else if (name === "InlineCode") {
          deco.push(Decoration.mark({ class: "cm-inline-code" }).range(node.from, node.to));
        } else if (name === "Image") {
          const imgRaw = doc.sliceString(node.from, node.to); // ![alt](src "title")
          // Images alone on their line are rendered as resizable blocks by a facet.
          if (doc.lineAt(node.from).text.trim() === imgRaw.trim()) return;
          if (!editing(node.from, node.to)) {
            const m = /^!\[([^\]]*)\]\(\s*<?([^>\s)]+)>?[^)]*\)/.exec(imgRaw);
            if (m) {
              const widget = new ImageWidget(notePath, m[2], m[1]);
              deco.push(Decoration.replace({ widget }).range(node.from, node.to));
            }
          }
        } else if (name === "ListMark") {
          // A `*`, `-` or `+` bullet shows as a round bullet, and as typed while
          // the cursor is on it. Numbers stay; either way only the mark is tinted.
          const bulleted = node.node.parent?.parent?.name === "BulletList";
          if (bulleted && !editing(node.from, node.to)) {
            deco.push(Decoration.replace({ widget: bulletWidget }).range(node.from, node.to));
          } else {
            deco.push(Decoration.mark({ class: "cm-list-mark" }).range(node.from, node.to));
          }
        } else if (name === "Link") {
          if (inWiki(node.from, node.to) || !linkHref(view.state, node.node, defs)) return;
          deco.push(Decoration.mark({ class: "cm-link" }).range(node.from, node.to));
        } else if (MARK_NODES.has(name)) {
          const parent = node.node.parent;
          if (!parent) return;
          if (name === "CodeMark" && parent.name !== "InlineCode") return;
          if ((name === "LinkMark" || name === "URL") && parent.name !== "Link") return;
          // Brackets of a wikilink, or of a `[text]` that isn't a link, stay visible.
          if (name === "LinkMark" && (inWiki(parent.from, parent.to) || !linkHref(view.state, parent, defs))) return;
          // Only the address after `](` is hidden. A URL written as the link's
          // text (`[https://…](…)`) is a URL node in the Link too, and is the
          // very text that shows.
          if (name === "URL") {
            const close = parent.getChildren("LinkMark").find((m) => doc.sliceString(m.from, m.to) === "]");
            if (!close || node.from < close.from) return;
          }
          if (editing(parent.from, parent.to)) return;

          let end = node.to;
          if (name === "HeaderMark" || name === "QuoteMark") {
            while (doc.sliceString(end, end + 1) === " ") end++;
          }
          if (end > node.from) deco.push(Decoration.replace({}).range(node.from, end));
        }
      },
    });
  }

  // Inline math ($…$): rendered per visible line, but never inside code or a block.
  const skip: [number, number][] = [
    ...(fmEnd > 0 ? ([[0, fmEnd]] as [number, number][]) : []),
    ...charts.map((c) => [c.from, c.to] as [number, number]),
    ...mermaids.map((m) => [m.from, m.to] as [number, number]),
    ...indexes.map((i) => [i.from, i.to] as [number, number]),
    ...maths.map((m) => [m.from, m.to] as [number, number]),
    ...tables.map((t) => [t.from, t.to] as [number, number]),
    ...htmls.map((h) => [h.from, h.to] as [number, number]),
    ...codeRanges,
  ];
  const inSkip = (a: number, b: number) => skip.some(([x, y]) => x < b && y > a);
  for (const { from, to } of view.visibleRanges) {
    let line = doc.lineAt(from);
    for (;;) {
      INLINE_MATH.lastIndex = 0;
      let mm: RegExpExecArray | null;
      while ((mm = INLINE_MATH.exec(line.text)) !== null) {
        const mFrom = line.from + mm.index;
        const mTo = mFrom + mm[0].length;
        if (inSkip(mFrom, mTo) || editing(mFrom, mTo)) continue;
        deco.push(Decoration.replace({ widget: new MathWidget(mm[1], false) }).range(mFrom, mTo));
      }
      if (line.to >= to || line.to + 1 > doc.length) break;
      line = doc.lineAt(line.to + 1);
    }
  }

  return Decoration.set(deco, true);
}

function livePreviewExtension(notePath: string): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, notePath);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.selectionSet || u.viewportChanged || u.focusChanged) {
          this.decorations = buildDecorations(u.view, notePath);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}

// --- Paste / drop image insertion ---

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function extForFile(file: File): string {
  const dot = file.name.lastIndexOf(".");
  if (dot >= 0 && dot < file.name.length - 1) return file.name.slice(dot + 1);
  const m = /image\/([\w+.-]+)/.exec(file.type);
  return m ? m[1].replace("+xml", "") : "png";
}

function imagesFromTransfer(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const out: File[] = [];
  for (const f of Array.from(dt.files ?? [])) {
    if (f.type.startsWith("image/")) out.push(f);
  }
  if (out.length === 0) {
    for (const it of Array.from(dt.items ?? [])) {
      if (it.kind === "file" && it.type.startsWith("image/")) {
        const f = it.getAsFile();
        if (f) out.push(f);
      }
    }
  }
  return out;
}

async function insertImages(view: EditorView, notePath: string, files: File[], at: number) {
  let pos = at;
  for (const file of files) {
    try {
      const b64 = arrayBufferToBase64(await file.arrayBuffer());
      const rel = await saveAttachment(notePath, b64, extForFile(file));
      const needLead = pos > 0 && view.state.doc.sliceString(pos - 1, pos) !== "\n";
      const text = `${needLead ? "\n" : ""}![](${rel})\n`;
      view.dispatch({
        changes: { from: pos, insert: text },
        selection: { anchor: pos + text.length },
      });
      pos += text.length;
    } catch (e) {
      console.error("image insert failed", e);
    }
  }
}

function hasFiles(dt: DataTransfer | null): boolean {
  return !!dt && Array.from(dt.types ?? []).includes("Files");
}

function attachmentHandlers(notePath: string): Extension {
  return EditorView.domEventHandlers({
    paste(event, view) {
      const imgs = imagesFromTransfer(event.clipboardData);
      if (imgs.length === 0) return false;
      event.preventDefault();
      insertImages(view, notePath, imgs, view.state.selection.main.head);
      return true;
    },
    // The browser only fires `drop` when `dragover` is prevented for the drag.
    dragover(event) {
      if (hasFiles(event.dataTransfer)) {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      }
      return false;
    },
    drop(event, view) {
      const imgs = imagesFromTransfer(event.dataTransfer);
      if (imgs.length === 0) return false;
      event.preventDefault();
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
      insertImages(view, notePath, imgs, pos);
      return true;
    },
  });
}

// --- Component ---

const CodeMirrorEditor = forwardRef<EditorHandle, Props>(function CodeMirrorEditor(
  { initial, livePreview, notePath, onChange },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  // ⌘⇧T: the range to translate and where to ask for the language.
  const [translatePick, setTranslatePick] = useState<{ from: number; to: number; x: number; y: number } | null>(
    null,
  );
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useImperativeHandle(
    ref,
    () => ({
      applyEdit: (spec) => applyEditToView(viewRef.current, spec),
      applyAgentEdits: (edits) => {
        const view = viewRef.current;
        if (!view) return { applied: 0, failed: edits.map((e) => (e.kind === "replace" ? e.find : "")) };
        const { changes, failed } = resolveEdits(view.state.doc.toString(), edits);
        if (changes.length > 0) {
          view.dispatch({
            changes,
            userEvent: "input.agent",
            // Bring the first change into view so the author sees what moved.
            effects: EditorView.scrollIntoView(changes[0].from, { y: "center" }),
          });
        }
        return { applied: changes.length, failed };
      },
      replaceText: (next) => {
        const view = viewRef.current;
        if (!view) return;
        const cur = view.state.doc.toString();
        if (cur === next) return;
        let a = 0;
        while (a < cur.length && a < next.length && cur[a] === next[a]) a++;
        let b = 0;
        while (b < cur.length - a && b < next.length - a && cur[cur.length - 1 - b] === next[next.length - 1 - b]) b++;
        view.dispatch({ changes: { from: a, to: cur.length - b, insert: next.slice(a, next.length - b) } });
      },
      rephrase: () => {
        const view = viewRef.current;
        if (!view) return;
        view.focus();
        rephraseSelection(view);
      },
      restoreDiacritics: () => {
        const view = viewRef.current;
        if (!view) return;
        view.focus();
        restoreDiacriticsSelection(view);
      },
      translate: () => {
        const view = viewRef.current;
        if (!view) return;
        view.focus();
        requestTranslate(view);
      },
      addNote: () => {
        const view = viewRef.current;
        if (!view) return;
        view.focus();
        commentOnSelection(view, notePath);
      },
    }),
    [notePath],
  );

  const [compartment] = useState(() => new Compartment());
  // Live-mode extensions: inline/line decorations (plugin) + the frontmatter block
  // decoration (must come from the state facet, not the plugin).
  const [liveExt] = useState<Extension>(() => [
    livePreviewExtension(notePath),
    frontmatterDecoration,
    chartDecoration,
    mermaidDecoration,
    contentIndexDecoration(notePath),
    mathDecoration,
    tableDecoration,
    hrDecoration,
    htmlDecoration(notePath),
    imageDecoration(notePath),
  ]);

  // Create the editor once. Content is seeded from `initial`; the parent remounts
  // (via `key`) to swap notes or apply external edits.
  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: initial,
      selection: { anchor: bodyStart(initial) },
      extensions: [
        history(),
        collabKeymap,
        formatKeymap,
        keymap.of([...defaultKeymap, ...historyKeymap]),
        drawSelection(),
        themeGenField,
        agentField,
        collabDecorations,
        commentMarks(notePath),
        keymap.of([{ key: "Mod-Alt-m", run: (v) => (commentOnSelection(v, notePath), true) }]),
        EditorView.lineWrapping,
        markdown({ base: markdownLanguage, codeLanguages: languages }),
        syntaxHighlighting(highlightStyle),
        contentIndexReadOnly,
        theme,
        attachmentHandlers(notePath),
        linkClicks(notePath),
        linkCompletion(notePath),
        compartment.of(livePreview ? liveExt : []),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) onChangeRef.current(u.state.doc.toString());
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;

    // A Content Index link asked for a heading in this note: either the click
    // opened it (parked before this editor existed) or the note was already
    // open, in which case the event arrives while we're mounted.
    const claimAnchor = () => {
      const anchor = claimPendingAnchor(notePath);
      if (anchor) scrollToAnchor(view, anchor);
    };
    claimAnchor();
    window.addEventListener("reevik:open-note", claimAnchor);

    const onTranslate = (e: Event) => setTranslatePick((e as CustomEvent).detail);
    view.dom.addEventListener(TRANSLATE_REQUEST, onTranslate);

    // Redraw charts and diagrams in the new theme's colours.
    const unsubscribeTheme = subscribeAppearance(() => {
      if (view.state.field(themeGenField) !== themeGeneration()) {
        view.dispatch({ effects: themeChanged.of(themeGeneration()) });
      }
    });

    return () => {
      unsubscribeTheme();
      view.dom.removeEventListener(TRANSLATE_REQUEST, onTranslate);
      window.removeEventListener("reevik:open-note", claimAnchor);
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Toggle Live Preview without tearing down the editor (keeps cursor/history).
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartment.reconfigure(livePreview ? liveExt : []),
    });
  }, [livePreview, compartment, liveExt]);

  return (
    <>
      <div ref={hostRef} className="cm-host h-full" />
      {translatePick && (
        <LanguagePicker
          x={translatePick.x}
          y={translatePick.y}
          onClose={() => {
            setTranslatePick(null);
            viewRef.current?.focus();
          }}
          onPick={(language) => {
            const view = viewRef.current;
            const { from, to } = translatePick;
            setTranslatePick(null);
            rememberLanguage(language);
            if (!view) return;
            view.focus();
            translateRange(view, from, to, language);
          }}
        />
      )}
    </>
  );
});

export default CodeMirrorEditor;
