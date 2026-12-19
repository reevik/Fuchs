/**
 * Notes: comments on passages of the note, as in Confluence. Select text and
 * press ⌘⌥M (or "Add note" here) to leave one; the AI reads each comment and
 * answers those that are tasks for it — a question, a request to rewrite —
 * offering a new version of the passage when one is asked for. Comments the
 * author leaves for themselves it leaves alone.
 */
import { useEffect, useRef, useState } from "react";
import { InlineMarkdown } from "./Markdown";
import { commentReply, type CommentReply } from "../lib/api";
import type { AgentEdit, EditOutcome } from "../lib/agentEdits";
import {
  ADD_COMMENT_EVENT,
  claimDraft,
  type CommentDraft,
  type CommentMessage,
  FOCUS_COMMENT_EVENT,
  locate,
  NEW_COMMENT_EVENT,
  newId,
  type NoteComment,
  REVEAL_COMMENT_EVENT,
  updateComments,
  useComments,
} from "../lib/comments";

interface Props {
  path: string | null;
  content: string;
  noBackend: boolean;
  onApply: (next: string) => void;
  onApplyEdits: (notePath: string, edits: AgentEdit[]) => EditOutcome;
}

export default function NotesPanel({ path, content, noBackend, onApply, onApplyEdits }: Props) {
  const comments = useComments(path);
  const [draft, setDraft] = useState<CommentDraft | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  /** Comments the AI is reading now. */
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [showResolved, setShowResolved] = useState(false);

  const contentRef = useRef(content);
  contentRef.current = content;

  // A passage to comment on, from the editor (now, or before the panel mounted).
  useEffect(() => {
    const take = () => {
      const d = claimDraft();
      if (d) setDraft(d);
    };
    take();
    const focus = (e: Event) => {
      const { path: p, id } = (e as CustomEvent<{ path: string; id: string }>).detail;
      if (p !== path) return;
      setFocused(id);
      requestAnimationFrame(() =>
        document.getElementById(`note-comment-${id}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
      );
    };
    window.addEventListener(NEW_COMMENT_EVENT, take);
    window.addEventListener(FOCUS_COMMENT_EVENT, focus);
    return () => {
      window.removeEventListener(NEW_COMMENT_EVENT, take);
      window.removeEventListener(FOCUS_COMMENT_EVENT, focus);
    };
  }, [path]);

  // A draft belongs to the note it was started in.
  const draftHere = draft && draft.path === path ? draft : null;

  /** Ask the AI about the comment's latest message; `force`: answer even if
   *  it reads like a note to self. */
  async function askAi(notePath: string, c: NoteComment, force = false) {
    if (noBackend) return;
    setPending((s) => new Set(s).add(c.id));
    setErrors(({ [c.id]: _, ...rest }) => rest);
    const thread = c.thread.map((m, i) => ({
      role: m.role,
      content:
        force && i === c.thread.length - 1 ? `${m.text}\n\n(The author asks you to answer this.)` : m.text,
    }));
    try {
      const r: CommentReply = await commentReply(notePath, contentRef.current, c.quote, thread);
      updateComments(notePath, (all) =>
        all.map((x) => {
          if (x.id !== c.id) return x;
          const t = [...x.thread];
          const last = t.length - 1;
          if (!r.task) {
            if (last >= 0) t[last] = { ...t[last], skipped: true };
            return { ...x, thread: t };
          }
          if (last >= 0) t[last] = { ...t[last], skipped: false };
          t.push({ role: "assistant", text: r.reply, at: Date.now(), replacement: r.replacement ?? undefined });
          return { ...x, thread: t };
        }),
      );
    } catch (e) {
      setErrors((m) => ({ ...m, [c.id]: e instanceof Error ? e.message : String(e) }));
    } finally {
      setPending((s) => {
        const n = new Set(s);
        n.delete(c.id);
        return n;
      });
    }
  }

  function addComment(text: string) {
    if (!draftHere || !path) return;
    const c: NoteComment = {
      id: newId(),
      quote: draftHere.quote,
      prefix: draftHere.prefix,
      suffix: draftHere.suffix,
      created: Date.now(),
      thread: [{ role: "user", text, at: Date.now() }],
    };
    updateComments(path, (all) => [...all, c]);
    setDraft(null);
    setFocused(c.id);
    void askAi(path, c);
  }

  function reply(c: NoteComment, text: string) {
    if (!path) return;
    const msg: CommentMessage = { role: "user", text, at: Date.now() };
    const next = { ...c, resolved: false, thread: [...c.thread, msg] };
    updateComments(path, (all) => all.map((x) => (x.id === c.id ? next : x)));
    void askAi(path, next);
  }

  function setResolved(c: NoteComment, resolved: boolean) {
    if (!path) return;
    updateComments(path, (all) => all.map((x) => (x.id === c.id ? { ...x, resolved } : x)));
  }

  function remove(c: NoteComment) {
    if (!path) return;
    updateComments(path, (all) => all.filter((x) => x.id !== c.id));
  }

  /** Put an AI reply's new passage into the note, and keep the comment on it. */
  function applyReplacement(c: NoteComment, index: number) {
    const m = c.thread[index];
    if (!path || !m?.replacement) return;
    const doc = contentRef.current;
    const at = locate(doc, c);
    if (!at) return;
    const replacement = m.replacement;
    const unique = doc.indexOf(c.quote) === at.from && doc.indexOf(c.quote, at.from + 1) === -1;
    // Through the live editor when the passage is unambiguous, so ⌘Z takes it back.
    const live = unique ? onApplyEdits(path, [{ kind: "replace", find: c.quote, replace: replacement }]) : null;
    if (!live || live.applied === 0) onApply(doc.slice(0, at.from) + replacement + doc.slice(at.to));
    updateComments(path, (all) =>
      all.map((x) =>
        x.id === c.id
          ? {
              ...x,
              quote: replacement,
              thread: x.thread.map((t, i) => (i === index ? { ...t, applied: true } : t)),
            }
          : x,
      ),
    );
  }

  const open = comments.filter((c) => !c.resolved);
  const resolved = comments.filter((c) => c.resolved);
  // In the order their passages appear in the note; detached ones last.
  const order = (c: NoteComment) => locate(content, c)?.from ?? Number.MAX_SAFE_INTEGER;
  open.sort((a, b) => order(a) - order(b) || a.created - b.created);

  if (!path) {
    return <p className="px-4 text-[12px] text-[var(--text-tertiary)]">Open a note to see its notes.</p>;
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto px-4 pb-4">
      {draftHere ? (
        <Composer
          quote={draftHere.quote}
          placeholder={noBackend ? "Your note…" : "Your note — or ask the AI something about this passage…"}
          submitLabel="Add note"
          autoFocus
          onSubmit={addComment}
          onCancel={() => setDraft(null)}
        />
      ) : (
        <button
          onClick={() => window.dispatchEvent(new Event(ADD_COMMENT_EVENT))}
          className="btn-bezel mb-3 w-full py-1.5 text-[12px]"
          title="Add a note to the selected text (⌘⌥M)"
        >
          Add note to selection
        </button>
      )}

      {comments.length === 0 && !draftHere && (
        <div className="mb-3 rounded-lg bg-black/[0.035] px-3 py-2.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
          <p className="font-medium text-[var(--text-primary)]">Notes on passages</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 marker:text-[var(--text-tertiary)]">
            <li>Select text and press ⌘⌥M to leave a note on it, as in Confluence.</li>
            <li>The AI reads each note. When it's a task for it — a question, "shorten this", "check this" — it replies, and offers a new version of the passage to apply.</li>
            <li>Notes you leave for yourself it leaves alone; reply to bring it in.</li>
          </ul>
          {noBackend && <p className="mt-1.5 text-[var(--text-tertiary)]">Set up an AI provider in Settings › AI for replies.</p>}
        </div>
      )}

      <div className="flex flex-col gap-2.5">
        {open.map((c) => (
          <CommentCard
            key={c.id}
            c={c}
            path={path}
            detached={!locate(content, c)}
            focused={focused === c.id}
            pending={pending.has(c.id)}
            error={errors[c.id]}
            noBackend={noBackend}
            onFocus={() => setFocused(c.id)}
            onReply={(t) => reply(c, t)}
            onAskAi={() => void askAi(path, c, true)}
            onResolve={() => setResolved(c, true)}
            onDelete={() => remove(c)}
            onApply={(i) => applyReplacement(c, i)}
          />
        ))}
      </div>

      {resolved.length > 0 && (
        <div className="mt-4">
          <button
            onClick={() => setShowResolved((v) => !v)}
            className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]"
          >
            {showResolved ? "▾" : "▸"} Resolved ({resolved.length})
          </button>
          {showResolved && (
            <div className="mt-2 flex flex-col gap-2.5 opacity-70">
              {resolved.map((c) => (
                <CommentCard
                  key={c.id}
                  c={c}
                  path={path}
                  detached={!locate(content, c)}
                  focused={false}
                  pending={false}
                  noBackend={noBackend}
                  onFocus={() => {}}
                  onReply={(t) => reply(c, t)}
                  onAskAi={() => {}}
                  onResolve={() => setResolved(c, false)}
                  onDelete={() => remove(c)}
                  onApply={() => {}}
                  resolved
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CommentCard({
  c,
  path,
  detached,
  focused,
  pending,
  error,
  noBackend,
  resolved,
  onFocus,
  onReply,
  onAskAi,
  onResolve,
  onDelete,
  onApply,
}: {
  c: NoteComment;
  path: string;
  detached: boolean;
  focused: boolean;
  pending: boolean;
  error?: string;
  noBackend: boolean;
  resolved?: boolean;
  onFocus: () => void;
  onReply: (text: string) => void;
  onAskAi: () => void;
  onResolve: () => void;
  onDelete: () => void;
  onApply: (index: number) => void;
}) {
  const [replying, setReplying] = useState(false);
  const last = c.thread[c.thread.length - 1];

  function reveal() {
    onFocus();
    window.dispatchEvent(new CustomEvent(REVEAL_COMMENT_EVENT, { detail: { path, id: c.id } }));
  }

  return (
    <div
      id={`note-comment-${c.id}`}
      className={`card p-2.5 transition-colors ${focused ? "border-[#f5b400]" : ""}`}
      onClick={onFocus}
    >
      <div className="flex items-start gap-2">
        <button
          onClick={(e) => {
            e.stopPropagation();
            reveal();
          }}
          disabled={detached}
          title={detached ? "This passage is no longer in the note" : "Show in the note"}
          className="min-w-0 flex-1 border-l-2 border-[#f5b400] pl-2 text-left text-[11px] italic leading-snug text-[var(--text-secondary)] enabled:hover:text-[var(--text-primary)]"
        >
          <span className="line-clamp-3">{c.quote}</span>
          {detached && <span className="mt-0.5 block not-italic text-[10px] text-[var(--text-tertiary)]">Passage no longer in the note</span>}
        </button>
        <div className="flex shrink-0 gap-0.5">
          <IconButton title={resolved ? "Reopen" : "Resolve"} onClick={onResolve}>
            {resolved ? "↺" : "✓"}
          </IconButton>
          <IconButton title="Delete" onClick={onDelete} danger>
            ×
          </IconButton>
        </div>
      </div>

      <div className="mt-2 flex flex-col gap-2">
        {c.thread.map((m, i) => (
          <div key={i} className="text-[12px] leading-relaxed">
            <p className="mb-0.5 flex items-baseline gap-1.5 text-[10px] text-[var(--text-tertiary)]">
              <span className={`font-semibold ${m.role === "assistant" ? "text-[var(--accent)]" : "text-[var(--text-secondary)]"}`}>
                {m.role === "assistant" ? "AI" : "You"}
              </span>
              <span>{when(m.at)}</span>
            </p>
            <div className="md-inline whitespace-pre-wrap text-[var(--text-primary)]">
              <InlineMarkdown text={m.text} />
            </div>
            {m.replacement && (
              <div className="mt-1.5 rounded-md border border-black/10 bg-black/[0.03] p-2">
                <p className="whitespace-pre-wrap text-[11.5px] leading-relaxed text-[var(--text-primary)]">{m.replacement}</p>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onApply(i);
                  }}
                  disabled={m.applied || detached || resolved}
                  className="mt-1.5 text-[11px] font-semibold text-[var(--accent)] enabled:hover:underline disabled:text-[var(--text-tertiary)]"
                >
                  {m.applied ? "Applied ✓" : detached ? "Passage gone" : "Apply to note →"}
                </button>
              </div>
            )}
          </div>
        ))}
      </div>

      {pending && <p className="mt-2 text-[11px] text-[var(--accent)]">AI is reading the note…</p>}
      {error && <p className="mt-2 text-[11px] leading-relaxed text-red-700">{error}</p>}
      {!pending && !resolved && last?.role === "user" && last.skipped && !noBackend && (
        <p className="mt-2 text-[10.5px] text-[var(--text-tertiary)]">
          Left for you, not a task for the AI.{" "}
          <button onClick={(e) => (e.stopPropagation(), onAskAi())} className="text-[var(--accent)] hover:underline">
            Ask AI anyway
          </button>
        </p>
      )}

      {!resolved &&
        (replying ? (
          <div className="mt-2" onClick={(e) => e.stopPropagation()}>
            <Composer
              placeholder="Reply…"
              submitLabel="Reply"
              autoFocus
              onSubmit={(t) => {
                onReply(t);
                setReplying(false);
              }}
              onCancel={() => setReplying(false)}
            />
          </div>
        ) : (
          <button
            onClick={(e) => {
              e.stopPropagation();
              setReplying(true);
            }}
            disabled={pending}
            className="mt-2 text-[11px] text-[var(--text-tertiary)] enabled:hover:text-[var(--text-primary)]"
          >
            Reply
          </button>
        ))}
    </div>
  );
}

function Composer({
  quote,
  placeholder,
  submitLabel,
  autoFocus,
  onSubmit,
  onCancel,
}: {
  quote?: string;
  placeholder: string;
  submitLabel: string;
  autoFocus?: boolean;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const submit = () => {
    const t = text.trim();
    if (t) onSubmit(t);
  };
  return (
    <div className="mb-3 rounded-xl border border-black/12 bg-white/60 focus-within:border-[var(--accent)]">
      {quote && (
        <p className="mx-3 mt-2 line-clamp-3 border-l-2 border-[#f5b400] pl-2 text-[11px] italic leading-snug text-[var(--text-secondary)]">
          {quote}
        </p>
      )}
      <textarea
        value={text}
        autoFocus={autoFocus}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submit();
          } else if (e.key === "Escape") {
            onCancel();
          }
        }}
        rows={2}
        placeholder={placeholder}
        className="max-h-40 w-full resize-none bg-transparent px-3 pt-2 text-[12px] leading-relaxed text-[var(--text-primary)] outline-none placeholder:text-[var(--text-tertiary)]"
      />
      <div className="flex justify-end gap-1.5 px-1.5 pb-1.5">
        <button onClick={onCancel} className="rounded-md px-2 py-1 text-[11px] text-[var(--text-tertiary)] hover:bg-black/[0.06]">
          Cancel
        </button>
        <button onClick={submit} disabled={!text.trim()} className="btn-accent px-2.5 py-1 text-[11px]">
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

function IconButton({
  title,
  onClick,
  danger,
  children,
}: {
  title: string;
  onClick: () => void;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      title={title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`flex h-6 w-6 items-center justify-center rounded-md text-[13px] text-[var(--text-tertiary)] transition-colors hover:bg-black/[0.06] ${
        danger ? "hover:text-red-600" : "hover:text-[var(--text-primary)]"
      }`}
    >
      {children}
    </button>
  );
}

function when(at: number): string {
  const d = new Date(at);
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
}
