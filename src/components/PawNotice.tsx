import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { openExternal, openPaw, PAW_PROBLEM_EVENT, pawStatus, type PawProblem } from "../lib/api";

const PAW_URL = "https://github.com/reevik/Paw/releases/latest";

/**
 * The app's notice that Paw isn't available: at launch when Paw isn't
 * running (or is too old), and again whenever an AI action fails for that
 * reason. Goes away once Paw answers, or when dismissed.
 */
export default function PawNotice() {
  const qc = useQueryClient();
  const { data: paw } = useQuery({ queryKey: ["paw-status"], queryFn: () => pawStatus() });
  const [problem, setProblem] = useState<PawProblem | null>(null);
  const [seenAtLaunch, setSeenAtLaunch] = useState(false);

  // At launch: once.
  useEffect(() => {
    if (!paw || seenAtLaunch) return;
    setSeenAtLaunch(true);
    if (paw.status === "missing" || paw.status === "outdated") setProblem(paw.status);
  }, [paw, seenAtLaunch]);

  // Paw came up: nothing to say any more.
  useEffect(() => {
    if (paw?.status === "ready") setProblem(null);
  }, [paw?.status]);

  // An AI action failed because of Paw.
  useEffect(() => {
    const onProblem = (e: Event) => {
      const p = (e as CustomEvent<PawProblem>).detail;
      setProblem(p);
      qc.invalidateQueries({ queryKey: ["paw-status"] });
    };
    window.addEventListener(PAW_PROBLEM_EVENT, onProblem);
    return () => window.removeEventListener(PAW_PROBLEM_EVENT, onProblem);
  }, [qc]);

  if (!problem) return null;
  const url = paw?.url || PAW_URL;
  const title =
    problem === "outdated" ? "Paw needs an update" : problem === "no-model" ? "Paw has no model yet" : "Paw isn't running";
  const body =
    problem === "outdated"
      ? "This version of Paw is too old for Fuchs's AI features."
      : problem === "no-model"
        ? "Connect a provider in Paw's Settings › Agents to use Fuchs's AI features."
        : "Fuchs's AI features — the Editorial chat, Analyze, rephrasing, accents and translation — run in Paw.";
  const canOpen = problem === "missing" && paw?.installed;

  return (
    <div
      role="status"
      className="card rise fixed bottom-10 right-4 z-40 w-[300px] p-3 text-[11.5px] leading-relaxed text-[var(--text-secondary)] shadow-lg"
      style={{ background: "var(--surface-solid)" }}
    >
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1">
          <span className="block text-[12px] font-semibold text-[var(--text-primary)]">{title}</span>
          {body}
        </p>
        <button
          onClick={() => setProblem(null)}
          aria-label="Dismiss"
          className="-mr-1 -mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-black/[0.06]"
        >
          ×
        </button>
      </div>
      <div className="mt-2 flex gap-1.5">
        {canOpen && (
          <button onClick={() => void openPaw().catch(() => openExternal(url))} className="btn-accent flex-1 py-1 text-[11.5px]">
            Open Paw
          </button>
        )}
        {problem !== "no-model" && (
          <button onClick={() => void openExternal(url)} className={`${canOpen ? "btn-bezel" : "btn-accent"} flex-1 py-1 text-[11.5px]`}>
            {problem === "outdated" ? "Update Paw" : "Get Paw"}
          </button>
        )}
      </div>
    </div>
  );
}
