// packages/mobile/src/components/ConfirmMachinePairing.tsx
"use client";

function relayHost(relay: string): string {
  try {
    return new URL(relay).host;
  } catch {
    return relay;
  }
}

/**
 * A #pair= deep link is a URL anyone can send; adding a computer from one
 * must be the user's decision, made with the relay it would trust in view.
 */
export function ConfirmMachinePairing({
  label,
  relay,
  onAdd,
  onCancel,
}: {
  label: string;
  relay: string;
  onAdd(): void;
  onCancel(): void;
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-40 flex items-center justify-center bg-surface-0/90 px-6"
    >
      <div className="w-full max-w-sm rounded-2xl border border-line bg-surface-1 p-6">
        <p className="text-sm font-semibold text-ink">{`Add computer '${label}' via relay ${relayHost(relay)}?`}</p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-xl bg-surface-3 px-4 py-2 text-sm font-medium text-ink-muted ring-1 ring-line"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onAdd}
            className="rounded-xl bg-accent-dim px-4 py-2 text-sm font-semibold text-surface-0"
          >
            Add
          </button>
        </div>
      </div>
    </div>
  );
}
