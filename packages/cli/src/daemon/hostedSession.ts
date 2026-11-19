import type { AgentName } from "../intercept.js";
import { ApprovalWatcher, type ApprovalOutcome, type PendingApproval } from "./approvals.js";
import { ScreenModel } from "./screen.js";
import { createPtySession, type PtyOptions, type PtySession } from "../pty.js";
import { safeTruncate, TerminalModeTracker } from "../terminalSequences.js";
import type { DaemonMessage, SessionInfo } from "./ipc.js";

export interface HostedClient {
  send(msg: DaemonMessage): void;
}

export type ApprovalEvent =
  | { type: "pending"; approval: PendingApproval }
  | { type: "cleared"; id: string; outcome: ApprovalOutcome };

export interface HostedSessionOptions {
  id: string;
  agent: AgentName;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  spawn?: (opts: PtyOptions) => PtySession;
  onExit?: (code: number) => void;
  onApproval?: (event: ApprovalEvent) => void;
  now?: () => number;
}

/**
 * One agent PTY owned by the daemon. Terminals come and go (attach/detach);
 * the agent keeps running until it exits. The PTY follows the size of the
 * most recent desk terminal (spec: desk-first sizing).
 */
export class HostedSession {
  /** Enough for a reattach to show context; full TUIs redraw anyway. */
  static readonly SCROLLBACK_LIMIT = 65536;
  private static readonly REDRAW_NUDGE_MS = 50;
  private static readonly SETTLE_POLL_MS = 10;
  readonly id: string;
  readonly agent: AgentName;
  readonly cwd: string;
  readonly startedAt: number;
  private readonly opts: HostedSessionOptions;
  private readonly clients = new Set<HostedClient>();
  /** Remote viewers (the phone bridge): see output and exit, never size the PTY. */
  private readonly observers = new Set<HostedClient>();
  private pty: PtySession | undefined;
  private scrollback = "";
  private readonly modes = new TerminalModeTracker();
  private nudgeTimer: NodeJS.Timeout | undefined;
  private cols: number;
  private rows: number;
  private exited = false;
  /** What the desk terminal shows, sized like the PTY: approvals are read from it. */
  private screen: ScreenModel | undefined;
  private watcher: ApprovalWatcher | undefined;

  constructor(opts: HostedSessionOptions) {
    this.opts = opts;
    this.id = opts.id;
    this.agent = opts.agent;
    this.cwd = opts.cwd;
    this.cols = opts.cols;
    this.rows = opts.rows;
    this.startedAt = (opts.now ?? Date.now)();
  }

  get pid(): number {
    return this.pty?.pid ?? -1;
  }

  /** Throws (from createPtySession) if the agent cannot start. */
  start(): void {
    const spawn = this.opts.spawn ?? createPtySession;
    this.pty = spawn({
      command: this.opts.command,
      args: this.opts.args,
      cwd: this.opts.cwd,
      cols: this.cols,
      rows: this.rows,
      env: this.opts.env,
      extraEnv: { CADERO_SESSION: this.id },
    });
    const screen = new ScreenModel(this.cols, this.rows);
    this.screen = screen;
    this.watcher = new ApprovalWatcher({
      agent: this.agent,
      screen: () => screen.snapshot(),
      settled: () => screen.idle() && !screen.inSyncUpdate(),
      write: (data) => this.pty?.write(data),
      onPending: (approval) => this.emitApproval({ type: "pending", approval }),
      onCleared: (id, outcome) => this.emitApproval({ type: "cleared", id, outcome }),
    });
    this.pty.onData((chunk) => {
      if (this.exited) return;
      this.scrollback = safeTruncate(this.scrollback + chunk, HostedSession.SCROLLBACK_LIMIT);
      this.modes.push(chunk);
      for (const client of [...this.clients]) this.deliver(client, { t: "output", data: chunk });
      for (const observer of [...this.observers]) this.deliver(observer, { t: "output", data: chunk }, this.observers);
      // After delivery: a detection bug must never drop output or throw out of node-pty.
      this.feedScreen(screen, chunk);
    });
    this.pty.onExit((code) => {
      if (this.exited) return;
      this.exited = true;
      this.clearNudge();
      for (const client of [...this.clients]) this.deliver(client, { t: "exit", code });
      for (const observer of [...this.observers]) this.deliver(observer, { t: "exit", code }, this.observers);
      this.clients.clear();
      this.observers.clear();
      this.pty = undefined;
      this.watcher?.end();
      // Settles writes still being parsed; their frame handlers see `exited` and do nothing.
      screen.dispose();
      this.opts.onExit?.(code);
    });
  }

  /**
   * Renders a chunk, then analyses the screen once it is parsed. xterm parses writes in order and
   * resolves them in order, so frames run in output order. A frame that ends inside a
   * synchronized update is skipped: the agent is mid-repaint and the screen is not what the user
   * will see. Nothing here may throw or reject: output has already been delivered.
   */
  private feedScreen(screen: ScreenModel, chunk: string): void {
    let parsed: Promise<void>;
    try {
      parsed = screen.write(chunk);
    } catch {
      return; // no card; the dialog is still on the desk screen
    }
    parsed.then(
      () => {
        if (this.exited) return;
        try {
          if (!screen.inSyncUpdate()) this.watcher?.frame();
        } catch {
          // no card is raised; the dialog is still on the desk screen
        }
      },
      () => undefined,
    );
  }

  attach(client: HostedClient, cols: number, rows: number): void {
    if (!this.deliver(client, { t: "attached", id: this.id, replay: this.replay() })) return;
    this.clients.add(client);
    if (cols === this.cols && rows === this.rows) {
      // Same size means no SIGWINCH, so a full-screen TUI would not redraw
      // for the new terminal. Wiggle the height to force one.
      this.safeResize(cols, Math.max(5, rows - 1));
      this.clearNudge();
      this.nudgeTimer = setTimeout(() => {
        this.nudgeTimer = undefined;
        this.safeResize(this.cols, this.rows);
      }, HostedSession.REDRAW_NUDGE_MS);
      this.nudgeTimer.unref();
      return;
    }
    this.resize(cols, rows);
  }

  /**
   * What a newly attached terminal is shown: the modes the agent set (which
   * may have scrolled out of the kept output) followed by the kept output
   * minus the terminal queries, which the new terminal would answer into the
   * agent's stdin.
   */
  private replay(): string {
    return this.modes.restoreSequence() + this.modes.sanitizeReplay(this.scrollback);
  }

  private clearNudge(): void {
    if (this.nudgeTimer) clearTimeout(this.nudgeTimer);
    this.nudgeTimer = undefined;
  }

  /**
   * The pty can be closing (EBADF) while an exit is pending; an uncaught throw here would kill the
   * daemon. The screen follows every size the agent is given, the redraw nudge included, so it
   * renders the agent's output exactly as a terminal of that size would.
   */
  private safeResize(cols: number, rows: number): void {
    try {
      this.pty?.resize(cols, rows);
    } catch {
      // agent is exiting
    }
    try {
      if (!this.exited) this.screen?.resize(cols, rows);
    } catch {
      // the next frame is analysed at the old size
    }
  }

  /**
   * A client whose socket died must not break delivery to the others or throw
   * out of the node-pty callback (which would kill the daemon and every agent).
   */
  private deliver(client: HostedClient, msg: DaemonMessage, set: Set<HostedClient> = this.clients): boolean {
    try {
      client.send(msg);
      return true;
    } catch {
      set.delete(client);
      return false;
    }
  }

  detach(client: HostedClient): void {
    this.clients.delete(client);
  }

  observe(client: HostedClient): void {
    if (!this.exited) this.observers.add(client);
  }

  unobserve(client: HostedClient): void {
    this.observers.delete(client);
  }

  get deskAttached(): boolean {
    return this.clients.size > 0;
  }

  /** The same sanitized replay a reattaching desk terminal gets. */
  remoteReplay(): string {
    return this.replay();
  }

  /** Desk-first (spec): a remote viewer may size the PTY only while no desk terminal is attached. */
  remoteResize(cols: number, rows: number): boolean {
    if (this.clients.size > 0 || this.exited) return false;
    this.resize(cols, rows);
    return true;
  }

  get pendingApproval(): PendingApproval | undefined {
    return this.watcher?.current;
  }

  /**
   * Every delivered byte is on the screen model and the agent is not mid synchronized update:
   * the screen is what the desk shows. False once the agent has exited.
   */
  get settled(): boolean {
    if (this.exited || !this.screen) return false;
    try {
      return this.screen.idle() && !this.screen.inSyncUpdate();
    } catch {
      return false;
    }
  }

  /**
   * Resolves true as soon as the screen is settled, false on timeout or exit. Working agents
   * repaint constantly, but parsing keeps up, so the screen is settled most of the time.
   */
  whenSettled(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve) => {
      const check = () => {
        if (this.exited) return resolve(false);
        if (this.settled) return resolve(true);
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(check, HostedSession.SETTLE_POLL_MS);
      };
      check();
    });
  }

  /**
   * A dialog of the agent is drawn now, whether or not it has a card. Fails closed: an analysis
   * error counts as a dialog, so phone prompts are refused rather than typed into one.
   */
  get dialogOnScreen(): boolean {
    if (this.exited) return false;
    try {
      return this.watcher?.dialogOnScreen() ?? false;
    } catch {
      return true;
    }
  }

  /** An analysis failure refuses the answer: nothing is written to the agent. */
  answerApproval(id: string, decision: "APPROVE" | "DENY"): boolean {
    try {
      return this.watcher?.answer(id, decision) ?? false;
    } catch {
      return false;
    }
  }

  /**
   * Desk keystrokes go straight to the agent. They are no signal for approvals: a card clears
   * when its dialog leaves the screen, whoever answered it.
   */
  deskWrite(data: string): void {
    this.write(data);
  }

  /** A listener bug must not escape into the node-pty callback. */
  private emitApproval(event: ApprovalEvent): void {
    try {
      this.opts.onApproval?.(event);
    } catch {
      // the daemon logs listener failures at the server level
    }
  }

  write(data: string): void {
    this.pty?.write(data);
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.safeResize(cols, rows);
  }

  kill(): void {
    this.clearNudge();
    this.pty?.kill();
  }

  info(): SessionInfo {
    return {
      id: this.id,
      agent: this.agent,
      cwd: this.cwd,
      pid: this.pid,
      startedAt: this.startedAt,
      attachedClients: this.clients.size,
    };
  }
}
