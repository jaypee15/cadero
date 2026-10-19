// packages/mobile/src/components/ApprovalCard.tsx
"use client";

import { canApprove, type MachineApproval } from "../state/machineStore";

const INCOMPLETE_WARNING = "Couldn't read the whole dialog — check your desk or the Terminal tab.";

// A machine session's pending dialog. The user decides on the whole dialog as
// the agent drew it (`prompt`); the command is only a best-effort headline.
// Approve exists only when that whole dialog is provably on the card.
export function ApprovalCard({
  approval,
  busy,
  onDecision,
}: {
  approval: MachineApproval;
  busy: boolean;
  onDecision(decision: "APPROVE" | "DENY"): void;
}) {
  const approvable = canApprove(approval);
  return (
    <div className="fixed inset-0 z-50 flex items-end bg-surface-0/80 p-4 pb-8">
      <div data-testid="approval-card" className="w-full rounded-2xl border border-line bg-surface-1 p-5 shadow-2xl">
        <p className="text-sm font-semibold uppercase tracking-wide text-amber-400">
          Action required — {approval.agent}
        </p>
        {approval.command && (
          <p className="mt-2 truncate font-mono text-xs text-ink-muted">{approval.command}</p>
        )}
        {approval.prompt !== null && (
          <pre className="mt-3 max-h-[50dvh] overflow-auto whitespace-pre rounded-lg bg-surface-0 p-3 font-mono text-xs text-ink ring-1 ring-line">
            {approval.prompt}
          </pre>
        )}
        {!approvable && <p className="mt-3 text-sm text-amber-400">{INCOMPLETE_WARNING}</p>}
        <div className={"mt-4 grid gap-3 " + (approvable ? "grid-cols-2" : "grid-cols-1")}>
          {approvable && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onDecision("APPROVE")}
              className="rounded-xl bg-emerald-600 px-4 py-4 text-base font-semibold text-white disabled:opacity-40"
            >
              Approve
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => onDecision("DENY")}
            className="rounded-xl bg-rose-600 px-4 py-4 text-base font-semibold text-white disabled:opacity-40"
          >
            Deny
          </button>
        </div>
      </div>
    </div>
  );
}
