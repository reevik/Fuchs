import { invoke } from "@tauri-apps/api/core";
import type {
  AiSettings,
  ChatMessage,
  ContentIndexEntry,
  PawStatus,
  ReferenceResult,
  Review,
  TreeNode,
  Vault,
} from "./types";

// --- Vaults ---
export function listVaults(): Promise<Vault[]> {
  return invoke("list_vaults");
}

export function addVault(path: string): Promise<Vault[]> {
  return invoke("add_vault", { path });
}

/** Creates a new vault folder `name` inside `parent`, registers it, returns its path. */
export function createVault(parent: string, name: string): Promise<string> {
  return invoke("create_vault", { parent, name });
}

export function removeVault(path: string): Promise<Vault[]> {
  return invoke("remove_vault", { path });
}

// --- Documents ---
export function readVaultTree(vault: string): Promise<TreeNode[]> {
  return invoke("read_vault_tree", { vault });
}

/**
 * The latest write issued for each note. File commands run off the main thread,
 * so they no longer finish in the order they were sent: an autosave stalled by
 * iCloud could land after the next one and leave older text on disk. Each write
 * to a note waits for the previous one, and a read waits for both.
 */
const pendingWrites = new Map<string, Promise<void>>();

export async function readNote(path: string): Promise<string> {
  await pendingWrites.get(path)?.catch(() => {});
  return invoke("read_note", { path });
}

/**
 * Every Markdown note at or below `dir`, flattened for a contents list. Titles
 * come from each note's frontmatter, falling back to its file name.
 *
 * `maxDepth` of 0 means the whole hierarchy; `includeHeaders` pulls in each
 * note's own headings down to that `#` level (0 = none); `exclude` drops one
 * file (the note that hosts the index).
 */
export function readContentIndex(
  dir: string,
  maxDepth: number,
  includeHeaders: number,
  exclude: string | null,
): Promise<ContentIndexEntry[]> {
  return invoke("read_content_index", { dir, maxDepth, includeHeaders, exclude });
}

export interface FileStat {
  size: number;
  modified_ms: number;
}

export function fileStat(path: string): Promise<FileStat> {
  return invoke("file_stat", { path });
}

export function writeNote(path: string, contents: string): Promise<void> {
  const prev = pendingWrites.get(path);
  const write = prev
    ? prev.catch(() => {}).then(() => invoke<void>("write_note", { path, contents }))
    : invoke<void>("write_note", { path, contents });
  pendingWrites.set(path, write);
  const settle = () => {
    if (pendingWrites.get(path) === write) pendingWrites.delete(path);
  };
  write.then(settle, settle);
  return write;
}

/** Settles once every write to `path`, or to a note under it, has finished, so
 *  a rename, move or delete can't be overtaken by one and recreate the file. */
function writesUnder(path: string): Promise<unknown> {
  const prefix = `${path}/`;
  const waits: Promise<void>[] = [];
  for (const [p, write] of pendingWrites) {
    if (p === path || p.startsWith(prefix)) waits.push(write);
  }
  return Promise.allSettled(waits);
}

export function createNote(dir: string, name: string): Promise<string> {
  return invoke("create_note", { dir, name });
}

export function createFolder(dir: string, name: string): Promise<string> {
  return invoke("create_folder", { dir, name });
}

export async function renamePath(from: string, name: string): Promise<string> {
  await writesUnder(from);
  return invoke("rename_path", { from, name });
}

/** Copy external files into `dir`; returns the paths of the new copies. */
export function importFiles(dir: string, sources: string[]): Promise<string[]> {
  return invoke("import_files", { dir, sources });
}

/** Move a file/folder into `dir`; returns the new path. */
export async function movePath(from: string, dir: string): Promise<string> {
  await writesUnder(from);
  return invoke("move_path", { from, dir });
}

/** Copy a file/folder into `dir` (its own folder duplicates it); returns the
 *  copy's path. A clashing name becomes "Name copy", "Name copy 2"… */
export async function copyPath(from: string, dir: string): Promise<string> {
  await writesUnder(from);
  return invoke("copy_path", { from, dir });
}

export async function deletePath(path: string): Promise<void> {
  await writesUnder(path);
  return invoke("delete_path", { path });
}

export function revealInFinder(path: string): Promise<void> {
  return invoke("reveal_in_finder", { path });
}

// --- Images / attachments ---
/** Resolve an image `src` (relative to the note) to a data: URL for display. */
export function readImageDataUrl(notePath: string, src: string): Promise<string> {
  return invoke("read_image_data_url", { notePath, src });
}

/** Save a pasted/dropped image beside the note; returns the note-relative path. */
export function saveAttachment(notePath: string, dataBase64: string, ext: string): Promise<string> {
  return invoke("save_attachment", { notePath, dataBase64, ext });
}

// --- AI agent: everything runs in Paw ---

/** Paw isn't running, or isn't installed. */
export const PAW_NOT_RUNNING = "paw-not-running";
/** Paw runs, but is too old for Fuchs. */
export const PAW_OUTDATED = "paw-outdated";
/** Paw runs, but no provider is connected in it. */
export const PAW_NO_MODEL = "paw-no-model";

export type PawProblem = "missing" | "outdated" | "no-model";

/** The Paw problem an AI call failed with, if that's why it failed. */
export function pawProblem(error: unknown): PawProblem | null {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  if (text === PAW_NOT_RUNNING) return "missing";
  if (text === PAW_OUTDATED) return "outdated";
  if (text === PAW_NO_MODEL) return "no-model";
  return null;
}

/** Fired on `window` when an AI call finds Paw missing, so the app can say so. */
export const PAW_PROBLEM_EVENT = "fuchs:paw-problem";

/** An AI call: when it fails because of Paw, the app hears about it too. */
function viaPaw<T>(call: Promise<T>): Promise<T> {
  return call.catch((e) => {
    const problem = pawProblem(e);
    if (problem) window.dispatchEvent(new CustomEvent(PAW_PROBLEM_EVENT, { detail: problem }));
    throw e;
  });
}

/** Whether Paw runs, its providers and models, and the model Fuchs uses.
 *  `rescan` has Paw check its providers again. */
export function pawStatus(rescan = false): Promise<PawStatus> {
  return invoke("paw_status", { rescan });
}

/** Start Paw.app. */
export function openPaw(): Promise<void> {
  return invoke("open_paw");
}

export function getAiSettings(): Promise<AiSettings> {
  return invoke("get_ai_settings");
}

/** The Paw model to use, `provider/model`; "" for Paw's default. */
export function setModel(model: string): Promise<AiSettings> {
  return invoke("set_model", { model });
}

/** Open the native print panel for the main window (macOS offers "Save as PDF"). */
export function printPage(): Promise<void> {
  return invoke("print_page");
}

/** Sync the native "View ▸ Toolbar" checkmark to the frontend's state. */
export function setToolbarChecked(checked: boolean): Promise<void> {
  return invoke("set_toolbar_checked", { checked });
}

export function suggestImprovements(text: string): Promise<Review> {
  return viaPaw(invoke("suggest_improvements", { text }));
}

/** Research the note's topic and return real, web-searched sources. */
export function findReferences(text: string): Promise<ReferenceResult> {
  return invoke("find_references", { text });
}

/** Open an http(s) link in the default browser. */
export function openExternal(url: string): Promise<void> {
  return invoke("open_external", { url });
}

/** Rephrase a selected span; returns the rephrased text. */
export function rephrase(text: string): Promise<string> {
  return viaPaw(invoke("rephrase", { text }));
}

/**
 * One turn of a note's Editorial chat. The note has its own session in Paw,
 * which keeps the conversation; its current text goes along so the agent never
 * answers against a stale copy. `context`: what came of the last reply's edits.
 * The reply streams as `ai:chat-progress` events `{ note, text }`.
 */
export function chat(notePath: string, noteText: string, message: string, context?: string): Promise<string> {
  return viaPaw(invoke("chat", { notePath, noteText, message, context }));
}

/** A note's chat, as the panel shows it. */
export function chatThread(notePath: string): Promise<ChatMessage[]> {
  return invoke("chat_thread", { notePath });
}

export function saveChatThread(notePath: string, messages: ChatMessage[]): Promise<void> {
  return invoke("save_chat_thread", { notePath, messages });
}

/** Clear a note's chat; Paw forgets the conversation too. */
export function clearChat(notePath: string): Promise<void> {
  return invoke("clear_chat", { notePath });
}

/** The version as shown to people, e.g. "1.1.0.beta" (manifests hold plain semver). */
export function appVersion(): Promise<string> {
  return invoke("app_version");
}

// --- Taming the vault ---

export interface NoteSignature {
  path: string;
  /** Size and modified time; a rating is reused until this changes. */
  sig: string;
}

export type Verdict = "keep" | "unfinished" | "stub";

export interface RatedNote {
  path: string;
  score: number;
  /** `stub`: barely started, probably safe to delete. */
  verdict: Verdict;
  reason: string;
  sig: string;
}

export function noteSignatures(paths: string[]): Promise<NoteSignature[]> {
  return invoke("note_signatures", { paths });
}

/** Rates a small batch of notes for completeness (the caller batches). */
export function rateNotes(paths: string[]): Promise<RatedNote[]> {
  return viaPaw(invoke("rate_notes", { paths }));
}

// --- Reorganize the vault ---

export interface Move {
  from: string;
  to: string;
}

export interface ReorgProposal {
  /** Every note now, relative to the vault. */
  notes: string[];
  folders: { path: string; purpose: string }[];
  /** Only the notes that change location, as absolute paths. */
  moves: Move[];
}

export interface ReorgReport {
  moved: number;
  /** Notes whose links were rewritten to follow the moves. */
  relinked: number;
  removed_folders: number;
}

/** Ask the AI for a folder per note, leaving out `exclude` (hidden notes). Read-only. */
export function proposeReorganization(vault: string, exclude: string[] = []): Promise<ReorgProposal> {
  return viaPaw(invoke("propose_reorganization", { vault, exclude }));
}

/** Move notes, keeping their links working. Reverse the moves to undo. */
export function applyReorganization(vault: string, moves: Move[]): Promise<ReorgReport> {
  return invoke("apply_reorganization", { vault, moves });
}

// --- Labels ---

/** The frontmatter (between the `---` fences) of every note that has one. */
export function readFrontmatters(vault: string): Promise<Record<string, string>> {
  return invoke("read_frontmatters", { vault });
}

/** Label colours chosen for this vault, from `.reevik/labels.json`. */
export function readLabelColors(vault: string): Promise<Record<string, string>> {
  return invoke("read_label_colors", { vault });
}

export function writeLabelColors(vault: string, colors: Record<string, string>): Promise<void> {
  return invoke("write_label_colors", { vault, colors });
}

/** Put missing accents back into `text` (⌘⇧D). */
export function restoreDiacritics(text: string): Promise<string> {
  return viaPaw(invoke("restore_diacritics", { text }));
}

/** Translate `text` into `language` (⌘⇧T). */
export function translate(text: string, language: string): Promise<string> {
  return viaPaw(invoke("translate", { text, language }));
}

// --- Hidden notes ---

/** Notes hidden in this vault (absolute paths), from `.reevik/hidden.json`. */
export function readHidden(vault: string): Promise<string[]> {
  return invoke("read_hidden", { vault });
}

export function writeHidden(vault: string, paths: string[]): Promise<void> {
  return invoke("write_hidden", { vault, paths });
}
