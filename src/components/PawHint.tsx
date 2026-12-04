import { useQuery, useQueryClient } from "@tanstack/react-query";
import { openExternal, openPaw, pawStatus, type PawProblem } from "../lib/api";

const PAW_URL = "https://github.com/reevik/Paw/releases/latest";

const WHAT: Record<PawProblem, { title: string; body: string }> = {
  missing: {
    title: "Paw isn't running.",
    body: "Fuchs's AI features run in Paw, which keeps your model sign-ins. Start Paw, or get it if it isn't installed.",
  },
  outdated: {
    title: "Paw needs an update.",
    body: "This version of Paw is too old for Fuchs. Update Paw, then check again.",
  },
  "no-model": {
    title: "Paw has no model yet.",
    body: "Connect a provider (Anthropic, GitHub Copilot, ChatGPT, OpenRouter or Ollama) in Paw's Settings › Agents.",
  },
};

/**
 * Shown wherever an AI feature can't run because of Paw: what's wrong, a way
 * to Paw, and a re-check once it's fixed (Paw's state is otherwise only asked
 * again when the window regains focus).
 */
export default function PawHint({ problem, className = "" }: { problem: PawProblem; className?: string }) {
  const qc = useQueryClient();
  const { data: paw } = useQuery({ queryKey: ["paw-status"], queryFn: () => pawStatus() });
  const what = WHAT[problem];
  const url = paw?.url || PAW_URL;
  const canOpen = problem !== "outdated" && paw?.installed;

  return (
    <div
      className={`rounded-lg border border-yellow-500/30 bg-yellow-500/10 p-2.5 text-[11px] leading-relaxed text-yellow-900 ${className}`}
    >
      <p>
        <span className="font-semibold">{what.title}</span> {what.body}
      </p>
      <div className="mt-2 flex gap-1.5">
        {canOpen ? (
          <button onClick={() => void openPaw().catch(() => openExternal(url))} className="btn-bezel flex-1 py-1 text-[11px]">
            Open Paw
          </button>
        ) : (
          <button onClick={() => void openExternal(url)} className="btn-bezel flex-1 py-1 text-[11px]">
            {problem === "outdated" ? "Update Paw" : "Get Paw"}
          </button>
        )}
        <button
          // Paw checks its providers again too: a sign-in may be new.
          onClick={() =>
            void pawStatus(true)
              .then((s) => qc.setQueryData(["paw-status"], s))
              .catch(() => qc.invalidateQueries({ queryKey: ["paw-status"] }))
          }
          className="btn-bezel flex-1 py-1 text-[11px]"
        >
          Check again
        </button>
      </div>
    </div>
  );
}

/** The panels' view of Paw: the problem stopping AI features, if any. */
export function problemOf(status: string | undefined): PawProblem | null {
  if (status === "missing" || status === "outdated" || status === "no-model") return status;
  return null;
}
