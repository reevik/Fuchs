import type { EditOutcome } from "./agentEdits";

/** A folder registered as a vault (an Obsidian-style document root). */
export interface Vault {
  path: string;
  name: string;
}

/** A node in a vault's document tree: a Markdown file or a folder. */
export interface TreeNode {
  name: string;
  path: string;
  kind: "file" | "dir";
  children: TreeNode[] | null;
}

/** One row of a Content Index: a note, a folder heading above them, or a heading
 *  inside a note. `depth` is the indent level — folder nesting, plus a heading's
 *  own `#` count. */
export interface ContentIndexEntry {
  title: string;
  /** The note (or folder) this row points at — for a heading, its note. */
  path: string;
  kind: "file" | "dir" | "heading";
  depth: number;
  /** Slug of a heading row, so a link can jump to it; empty otherwise. */
  anchor: string;
}

/** One editorial suggestion from the AI agent — a concrete original→replacement edit. */
export interface Suggestion {
  title: string;
  detail: string;
  /** Exact span in the document to replace; empty if not individually applicable. */
  original: string;
  replacement: string;
}

/** How good the document is right now, 0-100 overall plus per-dimension scores. */
export interface Quality {
  score: number;
  verdict: string;
  clarity: number;
  structure: number;
  grammar: number;
  tone: number;
}

/** The AI agent's review of a note. */
export interface Review {
  /** null when the model omitted or malformed the rating. */
  quality: Quality | null;
  summary: string;
  /** Local, individually-applicable edits — the agent never rewrites the whole note. */
  suggestions: Suggestion[];
}

/** A source found by the research agent via web search. */
export interface Reference {
  title: string;
  url: string;
  source: string;
  year: string;
  /** "paper" | "article" | "docs" | "book" | "other" */
  kind: string;
  summary: string;
  relevance: string;
}

export interface ReferenceResult {
  query: string;
  references: Reference[];
}

/** One of Paw's model providers, as `paw_status` reports it. */
export interface PawProvider {
  id: string;
  name: string;
  kind: string;
  connected: boolean;
  /** One line from Paw, e.g. "signed in as octocat". */
  status: string;
  /** Plain ids, without the provider prefix. */
  models: string[];
}

/**
 * Where Fuchs's AI stands. `ready`: Paw runs and has a model. `missing`: Paw
 * isn't running (or isn't installed). `outdated`: Paw runs but is too old for
 * Fuchs. `no-model`: Paw runs but no provider is connected in it yet.
 */
export interface PawStatus {
  status: "ready" | "missing" | "outdated" | "no-model";
  providers: PawProvider[];
  /** Paw's own default model, `provider/model`. */
  default: string | null;
  /** The model picked in Fuchs's Settings; "" means Paw's default. */
  chosen: string;
  /** The model requests will use, `provider/model`. */
  using: string | null;
  /** Where to get Paw. */
  url: string;
  installed: boolean;
}

/** Mirrors the Rust `AiSettings`: the Paw model, `provider/model`, or "" for Paw's default. */
export interface AiSettings {
  model: string;
}

/** One message of a note's Editorial chat, as the panel shows it. Paw keeps
 *  the conversation itself; this is the thread the author reads. */
export interface ChatMessage {
  role: "user" | "assistant";
  /** For a reply, the text the author reads — any edit block is stripped. */
  content: string;
  /** For a reply that changed the note: what was applied, kept with the thread. */
  edit?: EditOutcome;
}
