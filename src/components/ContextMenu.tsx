import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type MenuItem =
  | { label: string; disabled?: boolean; danger?: boolean; run: () => void }
  | "separator";

/** A right-click menu. Rendered in a portal so no scrolling parent can clip
 *  it, and nudged back inside the window near the right/bottom edge. Any
 *  click outside, Escape, or the window losing focus dismisses it. */
export default function ContextMenu({
  x,
  y,
  items,
  onDismiss,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      x: Math.max(4, Math.min(x, window.innerWidth - width - 4)),
      y: Math.max(4, Math.min(y, window.innerHeight - height - 4)),
    });
  }, [x, y]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDismiss();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onDismiss);
    window.addEventListener("resize", onDismiss);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("resize", onDismiss);
    };
  }, [onDismiss]);

  // No separator first, last, or twice in a row, whatever the caller left out.
  const shown = items.filter(
    (item, i) => item !== "separator" || (i > 0 && i < items.length - 1 && items[i - 1] !== "separator"),
  );

  return createPortal(
    // Full-screen catcher: any click outside (either button) dismisses.
    <div className="fixed inset-0 z-50" onMouseDown={onDismiss} onContextMenu={(e) => e.preventDefault()}>
      <div
        ref={ref}
        role="menu"
        style={{ left: pos.x, top: pos.y }}
        onMouseDown={(e) => e.stopPropagation()}
        // Solid, like the dialogs: the panes are see-through, and a menu over the
        // tree has to stay legible at any window opacity.
        className="dialog-surface fixed min-w-[180px] select-none overflow-hidden rounded-lg py-1 shadow-xl"
      >
        {shown.map((item, i) =>
          item === "separator" ? (
            <div key={`sep-${i}`} className="my-1 border-t border-[var(--separator)]" />
          ) : (
            <button
              key={item.label}
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                onDismiss();
                item.run();
              }}
              className={`flex w-full items-center px-3 py-1.5 text-left text-[13px] ${
                item.disabled
                  ? "text-[var(--text-tertiary)]"
                  : item.danger
                    ? "text-red-600 hover:bg-red-500/10"
                    : "text-[var(--text-primary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-strong)]"
              }`}
            >
              {item.label}
            </button>
          ),
        )}
      </div>
    </div>,
    document.body,
  );
}
