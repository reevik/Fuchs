/**
 * Notes in the editor: the passages that have comments are highlighted, a
 * click on one shows its thread in the Notes panel, and the selection becomes
 * a draft comment on request (⌘⌥M, the menu, the panel's button).
 */
import { StateEffect, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  ADD_COMMENT_EVENT,
  commentsOf,
  draftAt,
  FOCUS_COMMENT_EVENT,
  locate,
  onCommentsChanged,
  REVEAL_COMMENT_EVENT,
  startDraft,
} from "../lib/comments";
import { notify } from "./collab";

const refresh = StateEffect.define<null>();
/** The comment the panel is showing, highlighted more strongly. */
let active: { path: string; id: string } | null = null;

function build(view: EditorView, notePath: string): DecorationSet {
  const doc = view.state.doc.toString();
  const marks: Range<Decoration>[] = [];
  for (const c of commentsOf(notePath)) {
    if (c.resolved) continue;
    const at = locate(doc, c);
    if (!at || at.from === at.to) continue;
    const on = active?.path === notePath && active.id === c.id;
    marks.push(
      Decoration.mark({
        class: on ? "cm-note-comment cm-note-comment-active" : "cm-note-comment",
        attributes: { "data-comment": c.id, title: c.thread[0]?.text ?? "" },
      }).range(at.from, at.to),
    );
  }
  return Decoration.set(marks, true);
}

/** Comment on the selection: the panel gets the draft. */
export function commentOnSelection(view: EditorView, notePath: string) {
  const { from, to } = view.state.selection.main;
  if (from === to) {
    notify(view, from, "Select the text to add a note to");
    return;
  }
  startDraft(draftAt(notePath, view.state.doc.toString(), from, to));
}

export function commentMarks(notePath: string) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private offs: (() => void)[] = [];

      constructor(readonly view: EditorView) {
        this.decorations = build(view, notePath);
        const redraw = () =>
          // Not inside another update: the store may change during one.
          setTimeout(() => {
            if (this.view.dom.isConnected) this.view.dispatch({ effects: refresh.of(null) });
          }, 0);
        this.offs.push(onCommentsChanged(redraw));

        const reveal = (e: Event) => {
          const { path, id } = (e as CustomEvent<{ path: string; id: string }>).detail;
          if (path !== notePath) return;
          active = { path, id };
          const c = commentsOf(notePath).find((x) => x.id === id);
          const at = c && locate(this.view.state.doc.toString(), c);
          if (at) {
            this.view.dispatch({
              selection: { anchor: at.from },
              effects: [refresh.of(null), EditorView.scrollIntoView(at.from, { y: "center" })],
            });
          } else {
            redraw();
          }
        };
        const add = () => {
          this.view.focus();
          commentOnSelection(this.view, notePath);
        };
        window.addEventListener(REVEAL_COMMENT_EVENT, reveal);
        window.addEventListener(ADD_COMMENT_EVENT, add);
        this.offs.push(() => window.removeEventListener(REVEAL_COMMENT_EVENT, reveal));
        this.offs.push(() => window.removeEventListener(ADD_COMMENT_EVENT, add));
      }

      update(u: ViewUpdate) {
        if (u.docChanged || u.transactions.some((t) => t.effects.some((e) => e.is(refresh)))) {
          this.decorations = build(u.view, notePath);
        }
      }

      destroy() {
        this.offs.forEach((off) => off());
      }
    },
    {
      decorations: (v) => v.decorations,
      eventHandlers: {
        mousedown(e) {
          const el = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-comment]");
          const id = el?.dataset.comment;
          if (id) {
            active = { path: notePath, id };
            window.dispatchEvent(new CustomEvent(FOCUS_COMMENT_EVENT, { detail: { path: notePath, id } }));
          }
          return false;
        },
      },
    },
  );
}
