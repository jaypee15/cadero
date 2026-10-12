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

/** Detection looks at the last ~800 characters: multi-line dialogs span several chunks. */
const WINDOW_CHARS = 800;

async function writeKeys(write: (data: string) => void, input: string): Promise<void> {
  // TUIs drop input that arrives in the same buffer as the redraw it causes,
  // so multi-key answers ("down|enter") are written with a gap.
  const parts = input.split("|");
  for (const [index, part] of parts.entries()) {
    write(part);
    if (index < parts.length - 1) await new Promise((resolve) => setTimeout(resolve, 250));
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
  private pending: (PendingApproval & { approveInput: string }) | undefined;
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
    if (this.pending) return; // the open dialog keeps redrawing: one card per dialog
    const now = (this.opts.now ?? Date.now)();
    if (now < this.quietUntil) return;
    this.window = (this.window + chunk).slice(-WINDOW_CHARS);
    const hit = findIntercept(this.opts.agent, this.window);
    if (!hit) return;
    this.window = "";
    const approveInput = hit.approveInput ?? "\r";
    if (isSafeCommand(hit.command, this.opts.safeCommands ?? [])) {
      this.quietUntil = now + (this.opts.quietMs ?? 1000);
      void writeKeys(this.opts.write, approveInput);
      return;
    }
    const id = this.opts.newId?.() ?? `a_${randomBytes(4).toString("hex")}`;
    this.pending = { id, agent: this.opts.agent, command: hit.command, prompt: hit.prompt, approveInput };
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
    const id = this.pending!.id;
    this.pending = undefined;
    this.window = "";
    this.quietUntil = (this.opts.now ?? Date.now)() + (this.opts.quietMs ?? 1000);
    this.opts.onCleared(id, outcome);
  }
}
