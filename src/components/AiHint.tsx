import { openSettings, type AiProblem } from "../lib/api";

const WHAT: Record<AiProblem, { title: string; body: string }> = {
  "no-provider": {
    title: "No AI provider yet.",
    body: "Sign in to Claude, ChatGPT, GitHub Copilot or OpenRouter, or add an API key, in Settings › AI.",
  },
};

/** Shown wherever an AI feature can't run yet: what's missing, and the way to Settings › AI. */
export default function AiHint({ problem, className = "" }: { problem: AiProblem; className?: string }) {
  const what = WHAT[problem];
  return (
    <div
      className={`rounded-lg border border-yellow-500/30 bg-yellow-500/10 p-2.5 text-[11px] leading-relaxed text-yellow-900 ${className}`}
    >
      <p>
        <span className="font-semibold">{what.title}</span> {what.body}
      </p>
      <div className="mt-2 flex gap-1.5">
        <button onClick={() => openSettings("ai")} className="btn-bezel flex-1 py-1 text-[11px]">
          Set up AI…
        </button>
      </div>
    </div>
  );
}

/** The panels' view of the AI: the problem stopping AI features, if any. */
export function problemOf(status: string | undefined): AiProblem | null {
  return status === "no-provider" ? "no-provider" : null;
}
