import { randomBytes } from "node:crypto";
import { analyzeDialog, findIntercept, normalizeScreen, type AgentName, type HeaderLine } from "../intercept.js";

export interface PendingApproval {
  id: string;
  agent: AgentName;
  command: string;
  prompt: string;
  /**
   * The whole dialog is provably on the card. Only then may the phone
   * approve; an incomplete card can only be denied.
   */
  complete: boolean;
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
 * Detection looks at the last 16000 raw characters, recomputed from scratch
 * on every chunk: dialogs span several chunks, ANSI-heavy redraws are several
 * times longer than their visible text, and a dialog is only provable when
 * its whole text (and what came before it since the last answer) is in view.
 */
const WINDOW_CHARS = 16000;

/**
 * Normalizing a cut can shift offsets by a split escape sequence; a header
 * this close to the cut counts as cut.
 */
const CUT_SLACK = 64;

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
 * keys, only for the approval that is pending right now, and approval only
 * when the card provably shows the whole dialog.
 */
export class ApprovalWatcher {
  private readonly opts: ApprovalWatcherOptions;
  /** Raw output since the last answer (at most WINDOW_CHARS of it). */
  private window = "";
  /** Output since the last answer was cut off the front of the window. */
  private trimmed = false;
  /**
   * Header-like text was dropped unseen (cut off the window or cleared with
   * it): a dialog's real header may be gone, so no dialog is provable until
   * the user answers one.
   */
  private tainted = false;
  /** A dropped header had no option line after it yet: its dialog is still coming. */
  private openLoss = false;
  private pending: (PendingApproval & { approveInput: string }) | undefined;
  // The dialog that last closed: its repaint within quietMs is not a new dialog.
  private lastKey = "";
  private quietUntil = 0;

  constructor(opts: ApprovalWatcherOptions) {
    this.opts = opts;
  }

  get current(): PendingApproval | undefined {
    if (!this.pending) return undefined;
    const { id, agent, command, prompt, complete } = this.pending;
    return { id, agent, command, prompt, complete };
  }

  observe(chunk: string): void {
    // Always accumulate: a new dialog can arrive while a card is open or right
    // after an answer (parallel tool calls).
    const text = this.window + chunk;
    if (text.length > WINDOW_CHARS) {
      const cut = text.length - WINDOW_CHARS;
      const boundary = normalizeScreen(text.slice(0, cut)).length + CUT_SLACK;
      this.noteDropped(this.headers(text).filter((h) => h.offset < boundary));
      this.window = text.slice(cut);
      this.trimmed = true;
    } else {
      this.window = text;
    }
    this.detect();
  }

  private headers(text: string): HeaderLine[] {
    return analyzeDialog(this.opts.agent, normalizeScreen(text)).headers;
  }

  /** Exact redraws of the dialog on screen hide nothing; any other header might. */
  private noteDropped(dropped: HeaderLine[]): void {
    for (const header of dropped) {
      if (header.kind === "copy") continue;
      this.tainted = true;
      if (header.kind === "after") this.openLoss = true;
    }
  }

  private detect(): void {
    const now = (this.opts.now ?? Date.now)();
    const hit = findIntercept(this.opts.agent, this.window, { trimmed: this.trimmed });
    if (!hit) {
      // The pending dialog scrolled out with something unseen: it is no
      // longer provable.
      if (this.pending?.complete && this.tainted) this.raise({ ...this.pending, complete: false });
      return;
    }
    // An option line in the window follows anything cut off before it.
    this.openLoss = false;
    const complete = hit.complete && !this.tainted;
    if (this.pending) {
      // Exact text: a dialog that merely ends like the pending one is another
      // dialog, and the pending card would send its keys to it.
      if (hit.dialog === this.pending.prompt && complete === this.pending.complete) return;
      // Otherwise a different dialog (or the same text no longer provable)
      // supersedes the card: answering it would answer what is on screen now.
    } else if (sameDialog(hit.dialog, this.lastKey) && now < this.quietUntil) {
      // Anything header-like besides the repaint is dropped unseen with it.
      this.noteDropped(this.headers(this.window).filter((h) => h.kind !== "region"));
      this.trimmed = false;
      this.window = ""; // or it would be re-detected once the quiet period ends
      return; // repaint of the dialog that just closed
    }
    // No auto-approval: screen-scraped command text cannot be trusted to equal
    // what the agent will run, so every dialog is shown to the user.
    this.raise({ agent: this.opts.agent, command: hit.command, prompt: hit.dialog, complete, approveInput: hit.approveInput ?? "\r" });
  }

  private raise(approval: Omit<PendingApproval, "id"> & { approveInput: string }): void {
    if (this.pending) this.clear("ended", false);
    const id = this.opts.newId?.() ?? `a_${randomBytes(4).toString("hex")}`;
    this.pending = { ...approval, id };
    this.opts.onPending(this.current!);
  }

  /** A keypress at the desk while a dialog is open answers it there. */
  deskInput(): void {
    if (this.pending) this.clear("desk", true);
  }

  /**
   * Returns false (and writes nothing) unless `id` is the approval pending
   * now; APPROVE also needs a complete card. Deny is always allowed.
   */
  answer(id: string, decision: "APPROVE" | "DENY"): boolean {
    if (!this.pending || this.pending.id !== id) return false;
    if (decision === "APPROVE" && !this.pending.complete) return false;
    const keys = decision === "APPROVE" ? this.pending.approveInput : DENY_INPUT[this.opts.agent];
    this.clear(decision === "APPROVE" ? "approved" : "denied", true);
    void writeKeys(this.opts.write, keys);
    return true;
  }

  end(): void {
    if (this.pending) this.clear("ended", true);
  }

  /**
   * `answered`: the dialog on screen was answered, so the next one starts
   * after this point and the window restarts. A header-like line after the
   * answered dialog's options belongs to a dialog that is still coming.
   */
  private clear(outcome: ApprovalOutcome, answered: boolean): void {
    const { id, prompt } = this.pending!;
    this.pending = undefined;
    this.lastKey = prompt;
    if (answered) {
      for (const header of this.headers(this.window)) if (header.kind === "after") this.openLoss = true;
      this.tainted = this.openLoss;
      this.window = "";
      this.trimmed = false;
    }
    this.quietUntil = (this.opts.now ?? Date.now)() + (this.opts.quietMs ?? 1000);
    this.opts.onCleared(id, outcome);
  }
}
