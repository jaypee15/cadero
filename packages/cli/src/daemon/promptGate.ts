import type { PromptRefused } from "@cadero/protocol";
import { PROMPT_HOLD_MS, PROMPT_QUEUE_MAX, PROMPT_SETTLE_MS, sanitizePrompt } from "./promptText.js";

export type PromptRefusalReason = PromptRefused["payload"]["reason"];

/** The session a gate writes phone prompts into, read at the moment each prompt is decided. */
export interface PromptTarget {
  /** The session is over (agent exited, or its link stopped): a waiting prompt is dropped without a refusal. */
  ended(): boolean;
  /** Resolves true once the screen shows every delivered byte, false on timeout. */
  whenSettled(timeoutMs: number): Promise<boolean>;
  settled(): boolean;
  /**
   * Any dialog of the agent is drawn now, card or not (selection menus included), or a card is
   * pending. A throw counts as a dialog.
   */
  dialogOrPending(): boolean;
  /** When the last dialog left the screen (-Infinity if none has). */
  clearedAt(): number;
  write(data: string): void;
}

export interface PromptGateOptions {
  now?: () => number;
}

/**
 * The one way a phone prompt reaches an agent, for daemon and legacy sessions alike. Prompts are
 * delivered one at a time in arrival order, at most PROMPT_QUEUE_MAX in line (the one being
 * delivered included). Each waits for the screen to settle (delivered but unparsed output may be
 * a dialog the desk already shows), then, in the same turn as the write, is checked in a fixed
 * order: session ended (dropped silently), screen not settled, dialog on screen or pending, a
 * dialog closed too recently. A prompt's first character could answer a dialog (Claude "1",
 * Codex "y"), and its Enter could answer the next one right after a dialog closes.
 */
export class PromptGate {
  private readonly target: PromptTarget;
  private readonly opts: PromptGateOptions;
  /** The last prompt in line. */
  private line: Promise<void> = Promise.resolve();
  private inLine = 0;
  private closed = false;

  constructor(target: PromptTarget, opts: PromptGateOptions = {}) {
    this.target = target;
    this.opts = opts;
  }

  /**
   * Queues prompt text (sanitized here: text, never keystrokes). `onRefused` hears why a prompt
   * was not written; a prompt dropped because the session ended is never reported.
   */
  submit(text: string, onRefused: (reason: PromptRefusalReason) => void = () => undefined): void {
    if (this.closed) return;
    // Each prompt in line can wait up to the settle timeout: a longer line would type prompts
    // long after the user sent them.
    if (this.inLine >= PROMPT_QUEUE_MAX) {
      onRefused("queue-full");
      return;
    }
    this.inLine++;
    const clean = sanitizePrompt(text);
    this.line = this.line
      .then(() => this.deliver(clean, onRefused))
      .finally(() => {
        this.inLine--;
      });
  }

  /** The session is gone: prompts still waiting are dropped without a refusal, new ones ignored. */
  close(): void {
    this.closed = true;
  }

  /** Never rejects. */
  private async deliver(text: string, onRefused: (reason: PromptRefusalReason) => void): Promise<void> {
    // Closed while this prompt was in line: drop it without waiting for the screen.
    if (this.closed) return;
    try {
      const settled = await this.target.whenSettled(PROMPT_SETTLE_MS);
      // Re-checked in the same turn as the write: nothing can arrive in between.
      const refusal = this.refusal(settled);
      if (refusal === "ended") return;
      if (refusal) {
        onRefused(refusal);
        return;
      }
      // Same write as `cadero start`: prompt text into the agent's input, then Enter.
      this.target.write(`${text}\r`);
    } catch {
      // A closed PTY: the agent is gone.
    }
  }

  /** Why the prompt may not be written now, in the gate's fixed order, or undefined when it may. */
  private refusal(settled: boolean): PromptRefusalReason | "ended" | undefined {
    if (this.closed || this.target.ended()) return "ended";
    if (!settled || !this.target.settled()) return "screen-busy";
    // The screen is the primary gate: a dialog can be drawn with no card (answered but not yet
    // repainted, a menu Cadero raises no card for). An analysis failure counts as a dialog.
    let dialog: boolean;
    try {
      dialog = this.target.dialogOrPending();
    } catch {
      dialog = true;
    }
    if (dialog) return "approval-pending";
    const sinceCleared = (this.opts.now ?? Date.now)() - this.target.clearedAt();
    return sinceCleared >= PROMPT_HOLD_MS ? undefined : "approval-just-cleared";
  }
}
