// packages/mobile/src/components/ApprovalCard.tsx
"use client";

import { useEffect, useState } from "react";
import { canApprove, type MachineApproval } from "../state/machineStore";

const INCOMPLETE_WARNING = "Couldn't read the whole dialog — tap View terminal or check your desk.";

/**
 * A tap aimed at the previous card (or at Deny before the layout grew an
 * Approve button) must not land on a new Approve.
 */
export const APPROVE_ARM_MS = 500;

// A machine session's pending dialog. The user decides on the whole dialog as
// the agent drew it (`prompt`); the command is only a best-effort headline.
// Approve exists only when that whole dialog is provably on the card. Every
// answer names the approval this card rendered, so it can never answer a
// dialog that replaced it.
export function ApprovalCard({
  approval,
  busy,
  onDecision,
  onMinimize,
}: {
  approval: MachineApproval;
  busy: boolean;
  onDecision(decision: "APPROVE" | "DENY", approvalId: string): void;
  /** Hides the card to show the session's terminal; never answers. */
  onMinimize(): void;
}) {
  const approvable = canApprove(approval);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    setArmed(false);
    if (!approvable) return;
    const timer = setTimeout(() => setArmed(true), APPROVE_ARM_MS);
    return () => clearTimeout(timer);
  }, [approval.id, approvable]);
  return (
    <div className="fixed inset-0 z-50 flex items-end bg-surface-0/80 p-4 pb-8">
      <div data-testid="approval-card" className="w-full rounded-2xl border border-line bg-surface-1 p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <p className="text-sm font-semibold uppercase tracking-wide text-amber-400">
            Action required — {approval.agent}
          </p>
          <button
            type="button"
            onClick={onMinimize}
            className="shrink-0 rounded-lg bg-surface-3 px-3 py-1.5 text-xs font-medium text-ink ring-1 ring-line"
          >
            View terminal
          </button>
        </div>
        {approval.command && (
          <p data-testid="approval-headline" className="mt-2 whitespace-pre-wrap break-all font-mono text-xs text-ink-muted">
            {approval.command}
          </p>
        )}
        {approval.prompt !== null && (
          <pre className="mt-3 max-h-[50dvh] overflow-y-auto whitespace-pre-wrap break-all rounded-lg bg-surface-0 p-3 font-mono text-xs text-ink ring-1 ring-line">
            {approval.prompt}
          </pre>
        )}
        {!approvable && <p className="mt-3 text-sm text-amber-400">{INCOMPLETE_WARNING}</p>}
        <div className={"mt-4 grid gap-3 " + (approvable ? "grid-cols-2" : "grid-cols-1")}>
          {approvable && (
            <button
              type="button"
              disabled={busy || !armed}
              onClick={() => onDecision("APPROVE", approval.id)}
              className="rounded-xl bg-emerald-600 px-4 py-4 text-base font-semibold text-white disabled:opacity-40"
            >
              Approve
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => onDecision("DENY", approval.id)}
            className="rounded-xl bg-rose-600 px-4 py-4 text-base font-semibold text-white disabled:opacity-40"
          >
            Deny
          </button>
        </div>
      </div>
    </div>
  );
}
