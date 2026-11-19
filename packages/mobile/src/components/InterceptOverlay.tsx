"use client";

import { useEffect, useState } from "react";
import { interceptKey, type InterceptState } from "../state/sessionState";
import { APPROVE_ARM_MS } from "./ApprovalCard";

const INCOMPLETE_WARNING = "Couldn't read the whole dialog — approve it at your desk, or deny it here.";

export function InterceptOverlay({
  intercept,
  busy,
  onDecision,
}: {
  intercept: InterceptState;
  busy: boolean;
  /** `interceptId` names the intercept this card showed when it was tapped. */
  onDecision(decision: "APPROVE" | "DENY", interceptId: string): void;
}) {
  // Same rule as the machine ApprovalCard: Approve only when the whole dialog was read. Older
  // CLIs send no completeness and keep their Approve button.
  const approvable = intercept.complete !== false;
  const cardId = interceptKey(intercept);
  // A tap aimed at the previous card must not land on the Approve of the dialog that replaced it.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    setArmed(false);
    if (!approvable) return;
    const timer = setTimeout(() => setArmed(true), APPROVE_ARM_MS);
    return () => clearTimeout(timer);
  }, [cardId, approvable]);
  return (
    <div className="fixed inset-0 z-50 flex items-end bg-slate-950/80 p-4 pb-8">
      <div className="w-full rounded-2xl bg-slate-800 p-5 shadow-2xl">
        <p className="text-sm font-semibold uppercase tracking-wide text-amber-400">
          Action required — {intercept.agent}
        </p>
        <pre className="mt-3 max-h-40 overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-sm text-slate-100">
          {intercept.command}
        </pre>
        {!approvable && <p className="mt-3 text-sm text-amber-400">{INCOMPLETE_WARNING}</p>}
        <div className={"mt-4 grid gap-3 " + (approvable ? "grid-cols-2" : "grid-cols-1")}>
          {approvable && (
            <button
              type="button"
              disabled={busy || !armed}
              onClick={() => onDecision("APPROVE", cardId)}
              className="rounded-xl bg-emerald-600 px-4 py-4 text-base font-semibold text-white disabled:opacity-40"
            >
              Approve
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => onDecision("DENY", cardId)}
            className="rounded-xl bg-rose-600 px-4 py-4 text-base font-semibold text-white disabled:opacity-40"
          >
            Deny
          </button>
        </div>
      </div>
    </div>
  );
}
