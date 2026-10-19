import { randomBytes } from "node:crypto";
import { findIntercept, type AgentName } from "../intercept.js";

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

/** Redraws repeat a dialog, so a longer text ending in the same dialog is the same dialog. */
function sameDialog(a: string, b: string): boolean {
  return b.length > 0 && (a === b || a.endsWith(b));
}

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
  private held = "";
  private recheck: NodeJS.Timeout | undefined;

  constructor(opts: ApprovalWatcherOptions) {
    this.opts = opts;
  }

  get current(): PendingApproval | undefined {
    if (!this.pending) return undefined;
    const { id, agent, command, prompt } = this.pending;
    return { id, agent, command, prompt };
  }

  observe(chunk: string): void {
    // Always accumulate: a new dialog can arrive while a card is open or right
    // after an answer (parallel tool calls).
    this.window = (this.window + chunk).slice(-WINDOW_CHARS);
    this.detect();
  }

  private detect(): void {
    const now = (this.opts.now ?? Date.now)();
    const hit = findIntercept(this.opts.agent, this.window);
    if (!hit) return;
    const key = hit.dialog;
    if (this.pending) {
      if (sameDialog(key, this.pending.key)) {
        // The open dialog keeps redrawing: one card per dialog. Dropping the
        // copies keeps the next dialog's text from starting at an old redraw.
        this.window = "";
        return;
      }
      // A different dialog is on screen: answering the old card would send
      // its keys to the new dialog.
      this.clear("ended");
    } else if (sameDialog(key, this.lastKey) && now < this.quietUntil) {
      // Repaint of the dialog that just closed. Hold it: if it was in fact a
      // new identical dialog, the re-check at the end of the quiet period
      // raises it.
      this.held = this.window;
      this.window = "";
      return;
    }
    this.window = "";
    const approveInput = hit.approveInput ?? "\r";
    // No auto-approval: screen-scraped command text cannot be trusted to equal
    // what the agent will run, so every dialog is shown to the user.
    const id = this.opts.newId?.() ?? `a_${randomBytes(4).toString("hex")}`;
    this.cancelRecheck();
    this.pending = { id, agent: this.opts.agent, command: hit.command, prompt: hit.dialog, approveInput, key };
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
    this.cancelRecheck();
    if (this.pending) this.clear("ended");
  }

  private cancelRecheck(): void {
    if (this.recheck) clearTimeout(this.recheck);
    this.recheck = undefined;
  }

  private clear(outcome: ApprovalOutcome): void {
    const { id, key } = this.pending!;
    this.pending = undefined;
    this.lastKey = key;
    this.window = "";
    this.held = "";
    this.quietUntil = (this.opts.now ?? Date.now)() + (this.opts.quietMs ?? 1000);
    // A dialog drawn once inside the quiet window may never be redrawn, so
    // look at what accumulated when the window ends.
    this.cancelRecheck();
    this.recheck = setTimeout(() => {
      this.recheck = undefined;
      this.quietUntil = 0;
      this.window = this.held + this.window;
      this.held = "";
      if (!this.pending) this.detect();
    }, this.opts.quietMs ?? 1000);
    this.recheck.unref();
    this.opts.onCleared(id, outcome);
  }
}
