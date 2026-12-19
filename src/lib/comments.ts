/**
 * Notes: comments the author leaves on passages of a note, as in Confluence
 * or Google Docs, with the AI answering the ones that are tasks for it.
 *
 * A comment is anchored by the text it was left on, with a little of what
 * came before and after it to tell repeats apart, so it follows the passage
 * as the note is edited (and through edits made outside Fuchs). When the
 * passage is gone the comment stays, marked as detached.
 *
 * The comments of the notes read this run are kept here; the editor (its
 * highlights) and the Notes panel both subscribe.
 */
import { useSyncExternalStore } from "react";
import { noteComments, saveNoteComments } from "./api";

export interface CommentMessage {
  role: "user" | "assistant";
  text: string;
  /** ms since the epoch */
  at: number;
  /** An AI reply's new version of the passage. */
  replacement?: string;
  /** The replacement was put into the note. */
  applied?: boolean;
  /** The AI read this message and judged it not a task for it. */
  skipped?: boolean;
}

export interface NoteComment {
  id: string;
  /** The passage, as it was when last seen. */
  quote: string;
  /** Up to CONTEXT characters before and after it. */
  prefix: string;
  suffix: string;
  created: number;
  resolved?: boolean;
  thread: CommentMessage[];
}

/** A passage being commented on, before the comment is written. */
export interface CommentDraft {
  path: string;
  quote: string;
  prefix: string;
  suffix: string;
}

const CONTEXT = 32;

const byNote = new Map<string, NoteComment[]>();
const loading = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

function changed() {
  version++;
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

function isComment(c: unknown): c is NoteComment {
  const x = c as NoteComment;
  return !!x && typeof x.id === "string" && typeof x.quote === "string" && Array.isArray(x.thread);
}

/** The comments of `path` (loaded on first ask; empty until then). */
export function commentsOf(path: string | null): NoteComment[] {
  if (!path) return [];
  const known = byNote.get(path);
  if (known) return known;
  if (!loading.has(path)) {
    loading.add(path);
    noteComments(path)
      .then((stored) => {
        if (!byNote.has(path)) byNote.set(path, stored.filter(isComment));
      })
      .catch((e) => console.error(e))
      .finally(() => {
        loading.delete(path);
        changed();
      });
  }
  return [];
}

/** Change a note's comments: kept here, saved, and every subscriber told. */
export function updateComments(path: string, change: (prev: NoteComment[]) => NoteComment[]) {
  const next = change(byNote.get(path) ?? []);
  byNote.set(path, next);
  changed();
  saveNoteComments(path, next).catch((e) => console.error(e));
}

/** The comments of `path`, re-rendering when they change. */
export function useComments(path: string | null): NoteComment[] {
  useSyncExternalStore(subscribe, () => version);
  return commentsOf(path);
}

/** Subscribe outside React (the editor's highlights). */
export function onCommentsChanged(l: () => void): () => void {
  return subscribe(l);
}

export function newId(): string {
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** The passage `from`–`to` of `doc` as a draft to comment on. */
export function draftAt(path: string, doc: string, from: number, to: number): CommentDraft {
  return {
    path,
    quote: doc.slice(from, to),
    prefix: doc.slice(Math.max(0, from - CONTEXT), from),
    suffix: doc.slice(to, to + CONTEXT),
  };
}

/** How many characters `a` and `b` share at the end (`back`) or start. */
function shared(a: string, b: string, back: boolean): number {
  let n = 0;
  const max = Math.min(a.length, b.length);
  while (n < max && (back ? a[a.length - 1 - n] === b[b.length - 1 - n] : a[n] === b[n])) n++;
  return n;
}

/** Where the comment's passage is in `doc` now: of its occurrences, the one
 *  whose surroundings match best. Null when it's gone. */
export function locate(doc: string, c: Pick<NoteComment, "quote" | "prefix" | "suffix">): { from: number; to: number } | null {
  if (!c.quote) return null;
  let best: { from: number; score: number } | null = null;
  for (let i = doc.indexOf(c.quote); i !== -1; i = doc.indexOf(c.quote, i + 1)) {
    const before = doc.slice(Math.max(0, i - c.prefix.length), i);
    const after = doc.slice(i + c.quote.length, i + c.quote.length + c.suffix.length);
    const score = shared(before, c.prefix, true) + shared(after, c.suffix, false);
    if (!best || score > best.score) best = { from: i, score };
  }
  return best ? { from: best.from, to: best.from + c.quote.length } : null;
}

// --- Between the editor and the panel ---------------------------------------

/** A draft not yet taken by the panel (it may be collapsed, so unmounted). */
let pendingDraft: CommentDraft | null = null;

/** Start a comment on a passage: the panel opens on Notes and takes it. */
export function startDraft(draft: CommentDraft) {
  pendingDraft = draft;
  window.dispatchEvent(new CustomEvent(NEW_COMMENT_EVENT, { detail: draft }));
}

/** The draft waiting for the panel, taken so it's used once. */
export function claimDraft(): CommentDraft | null {
  const d = pendingDraft;
  pendingDraft = null;
  return d;
}

/** The editor has a passage to comment on: `detail` is a CommentDraft. */
export const NEW_COMMENT_EVENT = "fuchs:new-comment";
/** A highlight was clicked: `detail` is `{ path, id }`; the panel shows it. */
export const FOCUS_COMMENT_EVENT = "fuchs:focus-comment";
/** The panel asks the editor to show a comment's passage: `{ path, id }`. */
export const REVEAL_COMMENT_EVENT = "fuchs:reveal-comment";
/** The panel asks the editor for the selection to comment on. */
export const ADD_COMMENT_EVENT = "fuchs:add-comment";
