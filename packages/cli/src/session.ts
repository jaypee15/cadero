import type { WireEvent } from "@cadero/protocol";
import { createPtySession, type PtySession } from "./pty.js";
import type { AgentName } from "./agents.js";
import { ApprovalWatcher } from "./daemon/approvals.js";
import { sanitizePrompt } from "./daemon/promptText.js";
import { ScreenModel } from "./daemon/screen.js";

/** Spec §6: an intercept with no mobile response is denied after 15 minutes. */
export const INTERCEPT_TIMEOUT_MS = 900000;

/**
 * A pending INTERCEPT_REQUIRED raised before any phone joins the room is
 * unrecoverable otherwise (the relay replays nothing), so it is re-sent
 * periodically until resolved.
 */
export const INTERCEPT_REEMIT_MS = 3000;

/** How long a phone prompt waits for the screen to catch up with the agent's output. */
const PROMPT_SETTLE_MS = 1000;

export interface AgentSessionOptions {
  agent: AgentName;
  command: string;
  args?: string[];
  cwd: string;
  /** Initial PTY dimensions (default 80x24, until a phone sends its size). */
  cols?: number;
  rows?: number;
  socket: Pick<import("./socket.js").CaderoSocket, "send" | "close"> & {
    onEvent(handler: (event: WireEvent) => void): void;
  };
  sessionId: string;
  interceptTimeoutMs?: number;
  interceptReEmitMs?: number;
  onError?: (message: string) => void;
  /** Mirror every PTY chunk to the operator's terminal. */
  onLocalOutput?: (chunk: string) => void;
  /** Fired on the first TERMINAL_RESIZE: a phone has joined the room. */
  onPhoneJoined?: () => void;
  /** Called once after the agent exits and the final frames are sent. */
  onEnd?: (code: number) => void;
}

/**
 * The legacy single-session flow (`cadero start --session`). Approvals follow the same screen
 * rules as the daemon: the PTY output is rendered on a ScreenModel sized like the PTY, the
 * pending intercept is the permission dialog on that screen, and an answer is written only if
 * the screen still shows it.
 */
export class AgentSession {
  // Bounded scrollback kept for catch-up: when a phone joins (or rejoins
  // after a reconnect gap), the session replays this window so the phone
  // converges to the terminal's current state. Frames emitted while the
  // phone was gone are otherwise lost forever (the relay replays nothing).
  private static readonly SCROLLBACK_LIMIT = 8192;
  private readonly opts: AgentSessionOptions;
  private pty: PtySession | undefined;
  private screen: ScreenModel | undefined;
  private watcher: ApprovalWatcher | undefined;
  /** The dialog on screen that the phone was told about (INTERCEPT_REQUIRED carries no id). */
  private pending: { id: string; command: string } | undefined;
  private exited = false;
  private timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  private reemitTimer: ReturnType<typeof setInterval> | undefined;
  private scrollback = "";
  /** The last phone prompt in line: prompts are delivered one at a time, in arrival order. */
  private promptQueue: Promise<void> = Promise.resolve();

  constructor(opts: AgentSessionOptions) {
    this.opts = opts;
  }

  start(): void {
    const cols = this.opts.cols ?? 80;
    const rows = this.opts.rows ?? 24;
    this.pty = createPtySession({
      command: this.opts.command,
      args: this.opts.args,
      cwd: this.opts.cwd,
      cols,
      rows,
    });
    const screen = new ScreenModel(cols, rows);
    this.screen = screen;
    this.watcher = new ApprovalWatcher({
      agent: this.opts.agent,
      screen: () => screen.snapshot(),
      settled: () => screen.settled(),
      write: (data) => this.pty?.write(data),
      onPending: (approval) => this.raiseIntercept(approval.id, approval.command),
      onCleared: (id) => this.clearIntercept(id),
    });
    this.pty.onData((chunk) => {
      if (this.exited) return;
      // The operator at the terminal sees exactly what the phone sees.
      this.opts.onLocalOutput?.(chunk);
      this.sendTerminal(chunk);
      // After forwarding: a detection bug must never drop output or throw out of node-pty.
      this.feedScreen(screen, chunk);
    });
    this.pty.onExit((code) => void this.handleExit(code));
    this.opts.socket.onEvent((event) => this.handleRemote(event));
  }

  stop(): void {
    this.watcher?.end();
    this.clearInterceptTimers();
    this.pending = undefined;
    this.pty?.kill();
    this.pty = undefined;
  }

  /**
   * Renders a chunk, then analyses the screen once it is parsed (in output order). A frame that
   * ends inside a synchronized update is skipped: the agent is mid-repaint. Never throws.
   */
  private feedScreen(screen: ScreenModel, chunk: string): void {
    let parsed: Promise<void>;
    try {
      parsed = screen.write(chunk);
    } catch {
      return; // no intercept; the dialog is still on the operator's screen
    }
    parsed.then(
      () => {
        if (this.exited) return;
        try {
          if (!screen.inSyncUpdate()) this.watcher?.frame();
        } catch {
          // no intercept is raised; the dialog is still on the operator's screen
        }
      },
      () => undefined,
    );
  }

  /** A dialog appeared on screen, or the one on screen changed and supersedes the last. */
  private raiseIntercept(id: string, command: string): void {
    // Never auto-approve: every dialog goes to the phone.
    this.pending = { id, command };
    this.armInterceptTimers();
    this.sendIntercept(command);
  }

  /** The dialog was answered, superseded, or left the screen (answered at the desk or by the agent). */
  private clearIntercept(id: string): void {
    if (this.pending?.id !== id) return;
    this.pending = undefined;
    this.clearInterceptTimers();
  }

  private sendIntercept(command: string): void {
    this.trySend({
      event: "INTERCEPT_REQUIRED",
      meta: { session_id: this.opts.sessionId },
      payload: { agent: this.opts.agent, reason: "EXECUTE_COMMAND", command: command.slice(0, 500) },
    });
  }

  private handleRemote(event: WireEvent): void {
    if (event.event === "TERMINAL_CATCHUP_REQUEST") {
      // A phone joined or rejoined after a gap: replay the bounded scrollback
      // so its view converges to the terminal's current state. The phone
      // clears its own buffer before requesting, so no dedupe is needed.
      if (this.scrollback.length > 0) {
        this.trySend({
          event: "TERMINAL_DATA",
          meta: { session_id: this.opts.sessionId },
          payload: { chunk: `${this.scrollback}\n[catch-up — recent output above, live output follows]\n` },
        });
      }
      return;
    }
    if (event.event === "RESOLVE_INTERCEPT") {
      if (!this.pending) return; // stray resolution: nothing to resolve
      // The watcher writes only the dialog's own keys (a phone-supplied input_payload would be
      // arbitrary keystrokes), and only if the settled screen still shows that dialog, complete
      // for APPROVE. A refused answer leaves the intercept pending and re-emitted.
      try {
        this.watcher?.answer(this.pending.id, event.payload.decision);
      } catch {
        // an analysis failure refuses the answer: nothing is written
      }
      return;
    }
    if (event.event === "TERMINAL_RESIZE") {
      // The phone's terminal is now the authoritative viewport: the agent
      // gets SIGWINCH and redraws its TUI to fit the phone. The first of
      // these is also the reliable "a phone joined" signal.
      this.opts.onPhoneJoined?.();
      this.pty?.resize(event.payload.cols, event.payload.rows);
      // The screen renders the agent's output exactly as a terminal of the PTY's size would.
      try {
        if (!this.exited) this.screen?.resize(event.payload.cols, event.payload.rows);
      } catch {
        // the next frame is analysed at the old size
      }
      return;
    }
    if (event.event === "EXECUTE_AGENT_PROMPT") {
      // Prompt text, never keystrokes (newlines, Esc, Ctrl-C are dropped).
      const text = sanitizePrompt(event.payload.prompt);
      this.promptQueue = this.promptQueue.then(() => this.deliverPrompt(text));
    }
  }

  /**
   * Writes a phone prompt only onto a screen that shows everything the agent printed, and only if
   * no dialog is there: its first character could answer one (Claude "1", Codex "y"). Delivered
   * but unparsed output may be a dialog the operator already sees, so the prompt first waits for
   * the screen to settle; a prompt that cannot be delivered safely is dropped. Never rejects.
   */
  private async deliverPrompt(text: string): Promise<void> {
    try {
      const screen = this.screen;
      if (!screen || !(await screen.whenSettled(PROMPT_SETTLE_MS))) return;
      // Re-checked in the same turn as the write: nothing can arrive in between.
      if (this.exited || !screen.settled() || this.pending) return;
      // The screen is the primary gate: a dialog can be drawn with no intercept pending (answered
      // but not yet repainted). An analysis failure counts as a dialog.
      if (this.watcher?.dialogOnScreen() ?? true) return;
      this.pty?.write(`${text}\r`);
    } catch {
      // A closed PTY or a failed analysis: the prompt is dropped.
    }
  }

  private async handleExit(code: number): Promise<void> {
    if (this.exited) return;
    this.exited = true;
    // Nothing on the agent's screen can be answered any more.
    this.watcher?.end();
    this.clearInterceptTimers();
    this.pending = undefined;
    // Settles writes still being parsed; their frame handlers see `exited` and do nothing.
    this.screen?.dispose();
    await this.sendNow({ event: "TERMINAL_DATA", meta: { session_id: this.opts.sessionId }, payload: { chunk: `\n[session exited with code ${code}]\n` } });
    // Tell the phone the session is over (it reacts with a closed screen and
    // stops reconnecting). The sends are awaited BEFORE the close: socket
    // sends are async (encryption) and a synchronous close races them —
    // the transport silently discards frames queued after close.
    await this.sendNow({
      event: "SESSION_ENDED",
      meta: { session_id: this.opts.sessionId },
      payload: { code, reason: `agent exited with code ${code}` },
    });
    this.opts.onEnd?.(code);
    const socket = this.opts.socket as { close?: () => Promise<void> | void };
    if (typeof socket.close === "function") await socket.close();
    this.pty = undefined;
  }

  private armInterceptTimers(): void {
    this.clearInterceptTimers();
    // Denial deadline (spec §6)…
    const ms = this.opts.interceptTimeoutMs ?? INTERCEPT_TIMEOUT_MS;
    this.timeoutTimer = setTimeout(() => {
      void (async () => {
        if (!this.pending) return;
        this.clearInterceptTimers();
        this.pending = undefined;
        this.pty?.write("\u001b");
        const seconds = Math.round(ms / 1000);
        await this.trySend({
          event: "TERMINAL_DATA",
          meta: { session_id: this.opts.sessionId },
          payload: {
            chunk: `\n[intercept timed out after ${seconds}s; command denied — session ending]\n`,
          },
        });
        this.opts.onError?.("intercept timed out; command denied; session ending");
        const socket = this.opts.socket as { close?: () => void };
        if (typeof socket.close === "function") void socket.close();
        this.stop();
      })();
    }, ms);
    // …and the periodic re-send that lets a late-joining phone see the
    // pending intercept (the relay replays nothing).
    const reemit = this.opts.interceptReEmitMs ?? INTERCEPT_REEMIT_MS;
    this.reemitTimer = setInterval(() => {
      if (!this.pending) {
        this.clearReEmitTimer();
        return;
      }
      this.sendIntercept(this.pending.command);
    }, reemit);
  }

  private clearInterceptTimeout(): void {
    if (this.timeoutTimer) clearTimeout(this.timeoutTimer);
    this.timeoutTimer = undefined;
  }

  private clearReEmitTimer(): void {
    if (this.reemitTimer) clearInterval(this.reemitTimer);
    this.reemitTimer = undefined;
  }

  private clearInterceptTimers(): void {
    this.clearInterceptTimeout();
    this.clearReEmitTimer();
  }

  private trySend(event: WireEvent): void {
    void this.sendNow(event);
  }

  private async sendNow(event: WireEvent): Promise<void> {
    try {
      await this.opts.socket.send(event);
    } catch (err: unknown) {
      // Frames produced while the relay is reconnecting are dropped (spec §6).
      // The send failure must never crash the daemon or disturb the backoff.
      this.opts.onError?.(
        `dropped ${event.event} frame while relay reconnecting: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private sendTerminal(chunk: string): void {
    this.scrollback = (this.scrollback + chunk).slice(-AgentSession.SCROLLBACK_LIMIT);
    this.trySend({
      event: "TERMINAL_DATA",
      meta: { session_id: this.opts.sessionId },
      payload: { chunk },
    });
  }
}
