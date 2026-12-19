import { invoke } from "@tauri-apps/api/core";
import type {
  AiStatus,
  ChatMessage,
  ContentIndexEntry,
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

// --- AI: Fuchs's built-in agent ---

/** No AI provider is set up yet (Settings › AI). */
export const AI_NO_PROVIDER = "ai-no-provider";

export type AiProblem = "no-provider";

/** Why an AI call couldn't run at all, if that's why it failed. */
export function aiProblem(error: unknown): AiProblem | null {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return text === AI_NO_PROVIDER ? "no-provider" : null;
}

/** Fired on `window` to open Settings on a tab (`detail`: the tab's id). */
export const OPEN_SETTINGS_EVENT = "fuchs:open-settings";

export function openSettings(tab: "ai" | "mcp" | "appearance" | "editor" = "ai") {
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: tab }));
}

/** The provider and model that will answer, or that none is set up. */
export function aiStatus(): Promise<AiStatus> {
  return invoke("ai_status");
}

/** Pick the provider Fuchs uses; "" for automatic (the first one set up). */
export function setAiProvider(provider: string): Promise<void> {
  return invoke("set_ai_provider", { provider });
}

/** Set a provider's model and base URL (empty → its default / none). Kept in settings.json. */
export function aiConfigure(provider: string, model: string | null, baseUrl: string | null): Promise<void> {
  return invoke("ai_configure", { provider, model, baseUrl });
}

/** How a provider is signed in to. */
export type ProviderKind = "oauth" | "device" | "oauth+key" | "key" | "url";

/** One of the agent's providers, as Settings shows it (never a secret). */
export interface AiProvider {
  id: string;
  label: string;
  kind: ProviderKind;
  /** Signed in, has a key, or (OpenAI-compatible) has an address. */
  ready: boolean;
  /** The account signed in (email or login), when known. */
  login: string | null;
  hasKey: boolean;
  /** The model in effect. */
  model: string;
  baseUrl: string | null;
}

export function aiProviders(): Promise<AiProvider[]> {
  return invoke("ai_providers");
}

export function aiSetKey(provider: string, key: string): Promise<void> {
  return invoke("ai_set_key", { provider, key });
}

export function aiDeleteKey(provider: string): Promise<void> {
  return invoke("ai_delete_key", { provider });
}

/** Model suggestions for a provider (any id can still be typed). */
export function aiModels(provider: string): Promise<string[]> {
  return invoke("ai_models", { provider });
}

/** Sign in in the browser, or with a device code (sent as `ai:device-code`).
 *  Resolves with the account signed in to ("" when unknown). */
export function aiSignIn(provider: string): Promise<string> {
  return invoke("ai_sign_in", { provider });
}

export function aiCancelSignIn(): Promise<void> {
  return invoke("ai_cancel_sign_in");
}

export function aiSignOut(provider: string): Promise<void> {
  return invoke("ai_sign_out", { provider });
}

/** Payload of the `ai:device-code` event. */
export interface DeviceCodeEvent {
  provider: string;
  uri: string;
  code: string;
}

// --- MCP servers (the agent's; kept in the app's mcp_servers.json) ---

export interface McpServerView {
  name: string;
  transport: "stdio" | "http" | "sse";
  command: string;
  args: string[];
  /** Names only: values never leave the backend. */
  envKeys: string[];
  url: string;
  headerKeys: string[];
  enabled: boolean;
  /** "idle": not started yet. */
  status: "connected" | "connecting" | "failed" | "idle" | "off";
  error: string | null;
  tools: string[];
  canSignIn: boolean;
  signedIn: boolean;
}

export interface McpReport {
  file: string;
  servers: McpServerView[];
  error: string | null;
}

export interface McpAddInput {
  name: string;
  transport: "stdio" | "http";
  commandLine: string;
  url: string;
  /** KEY=value lines. */
  env: string;
  /** Name: value lines. */
  headers: string;
}

export interface McpEditInput {
  commandLine?: string;
  url?: string;
  env?: string;
  headers?: string;
  removeEnv?: string[];
  removeHeaders?: string[];
}

export function mcpList(root: string | null): Promise<McpReport> {
  return invoke("mcp_list", { root });
}
export function mcpAdd(server: McpAddInput): Promise<void> {
  return invoke("mcp_add", { server });
}
export function mcpUpdate(name: string, edit: McpEditInput): Promise<void> {
  return invoke("mcp_update", { name, edit });
}
export function mcpRemove(name: string): Promise<void> {
  return invoke("mcp_remove", { name });
}
export function mcpSetEnabled(name: string, enabled: boolean): Promise<void> {
  return invoke("mcp_set_enabled", { name, enabled });
}
/** Connect to one server now (afresh); the new report. */
export function mcpConnect(name: string, root: string | null): Promise<McpReport> {
  return invoke("mcp_connect", { name, root });
}
/** mcp_servers.json's path (created when missing). */
export function mcpConfigFile(): Promise<string> {
  return invoke("mcp_config_file");
}
export function mcpSignIn(name: string, url: string): Promise<void> {
  return invoke("mcp_sign_in", { name, url });
}
export function mcpSignOut(name: string, url: string): Promise<void> {
  return invoke("mcp_sign_out", { name, url });
}
export function mcpNeedsSignIn(url: string): Promise<boolean> {
  return invoke("mcp_needs_sign_in", { url });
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
  return invoke("suggest_improvements", { text });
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
  return invoke("rephrase", { text });
}

/**
 * One turn of a note's Editorial chat. `history` is the conversation so far;
 * the note's current text goes along so the agent never answers against a
 * stale copy. `context`: what came of the last reply's edits. The reply
 * streams as `ai:chat-progress` events `{ note, text }`, what the agent is
 * doing (reading notes, using an MCP server) as `ai:chat-status` `{ note, status }`.
 */
export function chat(
  notePath: string,
  noteText: string,
  message: string,
  history: { role: string; content: string }[],
  context?: string,
): Promise<string> {
  return invoke("chat", { notePath, noteText, message, context, history });
}

/** A note's chat, as the panel shows it. */
export function chatThread(notePath: string): Promise<ChatMessage[]> {
  return invoke("chat_thread", { notePath });
}

export function saveChatThread(notePath: string, messages: ChatMessage[]): Promise<void> {
  return invoke("save_chat_thread", { notePath, messages });
}

/** Clear a note's chat. */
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
  return invoke("rate_notes", { paths });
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
  return invoke("propose_reorganization", { vault, exclude });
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
  return invoke("restore_diacritics", { text });
}

/** Translate `text` into `language` (⌘⇧T). */
export function translate(text: string, language: string): Promise<string> {
  return invoke("translate", { text, language });
}

// --- Hidden notes ---

/** Notes hidden in this vault (absolute paths), from `.reevik/hidden.json`. */
export function readHidden(vault: string): Promise<string[]> {
  return invoke("read_hidden", { vault });
}

export function writeHidden(vault: string, paths: string[]): Promise<void> {
  return invoke("write_hidden", { vault, paths });
}

/** Open mcp_servers.json in the default text editor. */
export function openMcpConfig(): Promise<void> {
  return invoke("open_mcp_config");
}

// --- Notes: comments on passages ---

/** A note's comments, as the Notes panel keeps them. */
export function noteComments(notePath: string): Promise<unknown[]> {
  return invoke("note_comments", { notePath });
}

export function saveNoteComments(notePath: string, comments: unknown[]): Promise<void> {
  return invoke("save_note_comments", { notePath, comments });
}

/** What the AI makes of a comment: whether it's a task for it, its reply, and
 *  a new version of the passage when the comment asks for one. */
export interface CommentReply {
  task: boolean;
  reply: string;
  replacement: string | null;
}

export function commentReply(
  notePath: string,
  noteText: string,
  quote: string,
  thread: { role: string; content: string }[],
): Promise<CommentReply> {
  return invoke("comment_reply", { notePath, noteText, quote, thread });
}

/** The font families installed on this computer, sorted by name. */
export function systemFonts(): Promise<import("./editorFont").SystemFont[]> {
  return invoke("system_fonts");
}
