// packages/mobile/src/components/MachinesPanel.tsx
"use client";

import type { ActiveTarget, MachineView } from "../state/machineStore";
import { loginUrl } from "../app/oauth";

const STATUS: Record<MachineView["phase"], string> = {
  online: "Online",
  offline: "Computer offline",
  connecting: "Connecting…",
  "signed-out": "Sign in to connect",
  rejected: "Needs re-pairing",
};

export function MachinesPanel({
  machines,
  active,
  onOpen,
  onRemove,
  onPair,
  onClose,
}: {
  machines: readonly MachineView[];
  active: ActiveTarget | null;
  onOpen(target: ActiveTarget): void;
  onRemove(roomId: string): void;
  onPair(): void;
  onClose?(): void;
}) {
  return (
    <main className="fixed inset-0 z-20 flex min-h-dvh flex-col gap-4 overflow-y-auto bg-surface-0 px-4 py-6">
      <div className="mx-auto flex w-full max-w-md items-center justify-between">
        <h1 className="text-lg font-semibold text-ink">Machines</h1>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onPair}
            className="rounded-xl bg-surface-3 px-3 py-2 text-xs font-semibold text-accent ring-1 ring-line"
          >
            Pair a computer
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl bg-surface-3 px-3 py-2 text-xs font-medium text-ink-muted ring-1 ring-line"
            >
              Close
            </button>
          )}
        </div>
      </div>
      {machines.map((machine) => (
        <section key={machine.roomId} className="mx-auto w-full max-w-md rounded-2xl border border-line bg-surface-1 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-ink">{machine.label}</p>
              {machine.phase === "signed-out" ? (
                // The token must come from the relay this machine's room lives on.
                <a href={loginUrl(machine.relayUrl)} className="text-xs font-medium text-accent underline underline-offset-4">
                  {STATUS[machine.phase]}
                </a>
              ) : (
                <p className={"text-xs " + (machine.phase === "online" ? "text-accent" : "text-ink-faint")}>
                  {STATUS[machine.phase]}
                </p>
              )}
              {machine.phase === "rejected" && machine.reason && (
                <p className="mt-1 text-xs text-rose-400">{machine.reason}</p>
              )}
            </div>
            <button
              type="button"
              aria-label={`Remove ${machine.label}`}
              onClick={() => onRemove(machine.roomId)}
              className="rounded-lg px-2 py-1 text-xs text-ink-faint"
            >
              Remove
            </button>
          </div>
          {machine.phase === "online" && machine.sessions.length === 0 && (
            <p className="mt-3 text-xs text-ink-muted">
              No agents running — start one with <code>cadero claude</code> on this computer.
            </p>
          )}
          <ul className="mt-3 space-y-2">
            {machine.sessions.map((session) => {
              const isActive = active?.roomId === machine.roomId && active.sessionId === session.id;
              return (
                <li key={session.id}>
                  <button
                    type="button"
                    onClick={() => onOpen({ roomId: machine.roomId, sessionId: session.id })}
                    className={
                      "flex w-full items-center justify-between rounded-xl px-3 py-2 text-left ring-1 ring-line " +
                      (isActive ? "bg-surface-3" : "bg-surface-0")
                    }
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-ink">{session.title}</span>
                      <span className="block text-[11px] text-ink-faint">{session.agent}</span>
                    </span>
                    <span className="flex shrink-0 gap-1 text-[10px]">
                      {session.approval && (
                        <span className="rounded bg-amber-400 px-1.5 py-0.5 text-surface-0">needs approval</span>
                      )}
                      {session.deskAttached && !session.ended && (
                        <span className="rounded bg-surface-3 px-1.5 py-0.5 text-ink-muted">at desk</span>
                      )}
                      {session.ended && <span className="rounded bg-surface-3 px-1.5 py-0.5 text-ink-faint">ended</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </main>
  );
}
