import { randomBytes } from "node:crypto";
import type { AgentName } from "../agents.js";
import type { ScreenSnapshot } from "./screen.js";
import { analyzeScreen, selectionOnScreen, type ScreenDialog } from "./screenDialogs.js";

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
  /** The session's screen as it is rendered right now. */
  screen(): ScreenSnapshot;
  write(data: string): void;
  onPending(approval: PendingApproval): void;
  onCleared(id: string, outcome: ApprovalOutcome): void;
  /**
   * False while output is delivered but not yet parsed, or mid synchronized update: the screen
   * may then lag behind what the desk shows. Answers are refused until it is true. Default: true.
   */
  settled?: () => boolean;
  newId?: () => string;
}

/**
 * Two analyses show the same dialog only if the card text and its approvability are identical:
 * a card's Approve button must mean exactly what the screen shows.
 */
function dialogKey(dialog: ScreenDialog): string {
  return `${dialog.card}\u0000${dialog.complete}`;
}

/**
 * Keeps one pending approval equal to the permission dialog on the session's screen: raised when
 * a dialog appears, superseded when it changes, cleared when it leaves. An answer is written only
 * for the approval pending now, and only if the screen still shows that same dialog, so a tap
 * can never answer a dialog the user has not seen.
 */
export class ApprovalWatcher {
  private readonly opts: ApprovalWatcherOptions;
  private pending: (PendingApproval & { key: string }) | undefined;
  /**
   * The dialog the phone just answered. It stays drawn until the agent reads the key and repaints,
   * and a frame in between must not raise it again as a new card.
   */
  private answeredKey: string | undefined;
  private ended = false;

  constructor(opts: ApprovalWatcherOptions) {
    this.opts = opts;
  }

  get current(): PendingApproval | undefined {
    if (!this.pending) return undefined;
    const { id, agent, command, prompt, complete } = this.pending;
    return { id, agent, command, prompt, complete };
  }

  /** Call after each parsed write that does not end inside a synchronized update. */
  frame(): void {
    if (this.ended) return;
    const dialog = analyzeScreen(this.opts.agent, this.opts.screen());
    if (!dialog) {
      this.answeredKey = undefined;
      // The dialog left the screen without a phone answer: answered at the desk or by the agent.
      if (this.pending) this.clear("desk");
      return;
    }
    const key = dialogKey(dialog);
    if (this.pending?.key === key) return;
    if (!this.pending && key === this.answeredKey) return;
    this.answeredKey = undefined;
    // A changed dialog supersedes the card: answering it would answer what is on screen now.
    if (this.pending) this.clear("ended");
    // No auto-approval: every dialog is shown to the user.
    const id = this.opts.newId?.() ?? `a_${randomBytes(4).toString("hex")}`;
    this.pending = { id, agent: this.opts.agent, command: dialog.headline, prompt: dialog.card, complete: dialog.complete, key };
    this.opts.onPending(this.current!);
  }

  /**
   * Returns false (and writes nothing) unless `id` is the approval pending now and the screen
   * still shows its dialog unchanged; APPROVE also needs that dialog complete. Deny is allowed
   * on an incomplete card.
   */
  answer(id: string, decision: "APPROVE" | "DENY"): boolean {
    if (this.ended || !this.pending || this.pending.id !== id) return false;
    // A newer dialog's bytes may be on the desk already but not on this screen yet.
    if (!(this.opts.settled?.() ?? true)) return false;
    // The screen may have changed since the last analysed frame; re-read it now.
    const dialog = analyzeScreen(this.opts.agent, this.opts.screen());
    if (!dialog || dialogKey(dialog) !== this.pending.key) return false;
    if (decision === "APPROVE" && !dialog.complete) return false;
    const keys = decision === "APPROVE" ? dialog.approveKey : DENY_INPUT[this.opts.agent];
    this.answeredKey = this.pending.key;
    this.clear(decision === "APPROVE" ? "approved" : "denied");
    try {
      this.opts.write(keys);
    } catch {
      // A closed PTY: the agent is gone and its exit clears everything.
    }
    return true;
  }

  /**
   * Whether any dialog of this agent is drawn now, pending or not, including menus Cadero raises
   * no card for (folder trust, plan mode, "Press enter to continue"). A dialog can be on screen
   * with no card (already answered, or redrawn identically without an analysed gap), and text
   * typed into it would answer it.
   */
  dialogOnScreen(): boolean {
    if (this.ended) return false;
    const screen = this.opts.screen();
    return analyzeScreen(this.opts.agent, screen) !== null || selectionOnScreen(screen);
  }

  /** The agent exited: nothing on its screen can be answered any more. */
  end(): void {
    this.ended = true;
    if (this.pending) this.clear("ended");
  }

  private clear(outcome: ApprovalOutcome): void {
    const { id } = this.pending!;
    this.pending = undefined;
    this.opts.onCleared(id, outcome);
  }
}
