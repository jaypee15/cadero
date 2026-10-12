import { randomBytes } from "node:crypto";
import { findIntercept, isSafeCommand, type AgentName } from "../intercept.js";

export interface PendingApproval {
  id: string;
  agent: AgentName;
  command: string;
  prompt: string;
}

export type ApprovalOutcome = "approved" | "denied" | "desk" | "ended";

/** Esc declines the permission dialog of all three agents (spike 2026-10-12). */
export const DENY_INPUT: Record<AgentName, string> = { claude: "\u001b", opencode: "\u001b", codex: "\u001b" };

export interface ApprovalWatcherOptions {
  agent: AgentName;
  write(data: string): void;
  safeCommands?: string[];
  onPending(approval: PendingApproval): void;
  onCleared(id: string, outcome: ApprovalOutcome): void;
  newId?: () => string;
  now?: () => number;
  /** After a dialog closes, its repaint must not raise a second card. */
  quietMs?: number;
}

/**
 * Detection looks at the last ~4000 raw characters: multi-line dialogs span
 * several chunks and ANSI-heavy redraws are several times longer than their
 * visible text.
 */
const WINDOW_CHARS = 4000;

async function writeKeys(write: (data: string) => void, input: string): Promise<void> {
  // TUIs drop input that arrives in the same buffer as the redraw it causes,
  // so multi-key answers ("down|enter") are written with a gap.
  const parts = input.split("|");
  try {
    for (const [index, part] of parts.entries()) {
      write(part);
      if (index < parts.length - 1) await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } catch {
    // A closed PTY must not become an unhandled rejection.
  }
}

/**
 * Turns an agent's on-screen permission dialog into one pending approval the
 * phone can answer. Answers are only ever the dialog's own approve or deny
 * keys, and only for the approval that is pending right now.
 */
export class ApprovalWatcher {
  private readonly opts: ApprovalWatcherOptions;
  private window = "";
  private pending: (PendingApproval & { approveInput: string; key: string }) | undefined;
  // The dialog that last closed: its repaint within quietMs is not a new dialog.
  private lastKey = "";
  private quietUntil = 0;

  constructor(opts: ApprovalWatcherOptions) {
    this.opts = opts;
  }

  get current(): PendingApproval | undefined {
    if (!this.pending) return undefined;
    const { id, agent, command, prompt } = this.pending;
    return { id, agent, command, prompt };
  }

  observe(chunk: string): void {
    const now = (this.opts.now ?? Date.now)();
    // Always accumulate: a new dialog can arrive while a card is open or right
    // after an answer (parallel tool calls).
    this.window = (this.window + chunk).slice(-WINDOW_CHARS);
    const hit = findIntercept(this.opts.agent, this.window);
    if (!hit) return;
    const key = `${hit.prompt}\u0000${hit.command}`;
    if (this.pending) {
      if (this.pending.key === key) return; // the open dialog keeps redrawing: one card per dialog
      // A different dialog is on screen: answering the old card would send
      // its keys to the new dialog.
      this.clear("ended");
    } else if (key === this.lastKey && now < this.quietUntil) {
      this.window = ""; // or it would be re-detected once the quiet period ends
      return; // repaint of the dialog that just closed
    }
    this.window = "";
    const approveInput = hit.approveInput ?? "\r";
    // Only a command pinned to a single dialog line may skip the phone.
    if (hit.exact && isSafeCommand(hit.command, this.opts.safeCommands ?? [])) {
      this.lastKey = key;
      this.quietUntil = now + (this.opts.quietMs ?? 1000);
      void writeKeys(this.opts.write, approveInput);
      return;
    }
    const id = this.opts.newId?.() ?? `a_${randomBytes(4).toString("hex")}`;
    this.pending = { id, agent: this.opts.agent, command: hit.command, prompt: hit.prompt, approveInput, key };
    this.opts.onPending(this.current!);
  }

  /** A keypress at the desk while a dialog is open answers it there. */
  deskInput(): void {
    if (this.pending) this.clear("desk");
  }

  /** Returns false (and writes nothing) unless `id` is the approval pending now. */
  answer(id: string, decision: "APPROVE" | "DENY"): boolean {
    if (!this.pending || this.pending.id !== id) return false;
    const keys = decision === "APPROVE" ? this.pending.approveInput : DENY_INPUT[this.opts.agent];
    this.clear(decision === "APPROVE" ? "approved" : "denied");
    void writeKeys(this.opts.write, keys);
    return true;
  }

  end(): void {
    if (this.pending) this.clear("ended");
  }

  private clear(outcome: ApprovalOutcome): void {
    const { id, key } = this.pending!;
    this.pending = undefined;
    this.lastKey = key;
    this.window = "";
    this.quietUntil = (this.opts.now ?? Date.now)() + (this.opts.quietMs ?? 1000);
    this.opts.onCleared(id, outcome);
  }
}
