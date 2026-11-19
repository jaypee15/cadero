import { basename } from "node:path";
import type { PromptRefused, WireEvent } from "@cadero/protocol";
import type { HostedClient, HostedSession } from "./hostedSession.js";
import type { PendingApproval } from "./approvals.js";
import { PROMPT_HOLD_MS, PROMPT_QUEUE_MAX, PROMPT_SETTLE_MS, sanitizePrompt } from "./promptText.js";
import type { DaemonChange } from "./server.js";

export interface BridgeSocket {
  connect(): Promise<void>;
  send(event: WireEvent): Promise<void>;
  close(): Promise<void>;
  onEvent(handler: (event: WireEvent) => void): void;
}

type RefusalReason = PromptRefused["payload"]["reason"];

export interface SessionSource {
  listSessions(): HostedSession[];
  getSession(id: string): HostedSession | undefined;
}

export interface MachineBridgeOptions {
  label: string;
  source: SessionSource;
  socket: BridgeSocket;
  log?: (line: string) => void;
  now?: () => number;
}

/**
 * The daemon's one encrypted link to the phone: every hosted session is
 * multiplexed over the machine room by meta.session_id. The phone can only
 * ask for state and catch-up, resize (desk-first) and send prompt text.
 */
export class MachineBridge {
  private readonly opts: MachineBridgeOptions;
  private readonly observers = new Map<string, HostedClient>();
  private stopped = false;
  private readonly clearedAt = new Map<string, number>();
  /** Per session, the last prompt in line: prompts are delivered one at a time, in arrival order. */
  private readonly promptQueue = new Map<string, Promise<void>>();
  /** Per session, how many prompts are in line, the one being delivered included. */
  private readonly promptsInLine = new Map<string, number>();

  constructor(opts: MachineBridgeOptions) {
    this.opts = opts;
  }

  /** One connect attempt; resolves either way (reconnects belong to the socket). */
  async start(): Promise<void> {
    this.opts.socket.onEvent((event) => this.handleEvent(event));
    for (const session of this.opts.source.listSessions()) this.observe(session);
    try {
      await this.opts.socket.connect();
      this.sendState();
    } catch {
      // The socket's own reconnect owns retries; the daemon pushes state on
      // every (re)open via onOpen.
      this.opts.log?.("relay unreachable; reconnecting in the background");
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const [id, client] of this.observers) this.opts.source.getSession(id)?.unobserve(client);
    this.observers.clear();
    await this.opts.socket.close().catch(() => undefined);
  }

  handleChange(change: DaemonChange): void {
    if (this.stopped) return;
    if (change.type === "approval") {
      const e = change.event;
      if (e.type === "pending") {
        this.sendPending(change.id, e.approval);
      } else {
        this.clearedAt.set(change.id, (this.opts.now ?? Date.now)());
        this.trySend({ event: "APPROVAL_CLEARED", meta: { session_id: change.id }, payload: { approval_id: e.id, outcome: e.outcome } });
      }
      return;
    }
    if (change.type === "started") this.observe(change.session);
    if (change.type === "ended") {
      this.observers.delete(change.id);
      // Session ids are never reused; the hold timestamp would only pile up.
      this.clearedAt.delete(change.id);
      this.promptQueue.delete(change.id);
      this.promptsInLine.delete(change.id);
    }
    this.sendState();
  }

  private sendPending(sessionId: string, approval: PendingApproval): void {
    this.trySend({
      event: "APPROVAL_PENDING",
      meta: { session_id: sessionId },
      payload: {
        approval_id: approval.id,
        agent: approval.agent,
        command: approval.command.slice(0, 500),
        prompt: approval.prompt,
        complete: approval.complete,
      },
    });
  }

  sendState(): void {
    this.trySend({
      event: "MACHINE_STATE",
      meta: { session_id: "machine" },
      payload: {
        machine: { label: this.opts.label },
        sessions: this.opts.source.listSessions().map((s) => ({
          id: s.id,
          agent: s.agent,
          cwd: s.cwd,
          title: basename(s.cwd) || s.cwd,
          started_at: s.startedAt,
          desk_attached: s.deskAttached,
          ...(s.pendingApproval
            ? {
                pending_approval: {
                  approval_id: s.pendingApproval.id,
                  agent: s.pendingApproval.agent,
                  command: s.pendingApproval.command.slice(0, 500),
                  complete: s.pendingApproval.complete,
                },
              }
            : {}),
        })),
      },
    });
    // A phone that (re)connects gets the full dialog, not just the summary.
    for (const s of this.opts.source.listSessions()) {
      if (s.pendingApproval) this.sendPending(s.id, s.pendingApproval);
    }
  }

  private observe(session: HostedSession): void {
    if (this.observers.has(session.id)) return;
    const id = session.id;
    const client: HostedClient = {
      send: (msg) => {
        if (this.stopped) return;
        if (msg.t === "output") {
          this.trySend({ event: "TERMINAL_DATA", meta: { session_id: id }, payload: { chunk: msg.data } });
        } else if (msg.t === "exit") {
          this.trySend({
            event: "SESSION_ENDED",
            meta: { session_id: id },
            payload: { code: msg.code, reason: `agent exited with code ${msg.code}` },
          });
        }
      },
    };
    this.observers.set(id, client);
    session.observe(client);
  }

  private handleEvent(event: WireEvent): void {
    if (this.stopped) return;
    if (event.event === "MACHINE_STATE_REQUEST") {
      this.sendState();
      return;
    }
    const session = this.opts.source.getSession(event.meta.session_id);
    if (!session) return;
    switch (event.event) {
      case "TERMINAL_CATCHUP_REQUEST": {
        const replay = session.remoteReplay();
        if (replay.length > 0) {
          this.trySend({ event: "TERMINAL_DATA", meta: { session_id: session.id }, payload: { chunk: replay } });
        }
        return;
      }
      case "TERMINAL_RESIZE":
        session.remoteResize(event.payload.cols, event.payload.rows);
        return;
      case "ANSWER_APPROVAL":
        // A false return (stale id, or approve on an incomplete card) is ignored.
        session.answerApproval(event.payload.approval_id, event.payload.decision);
        return;
      case "EXECUTE_AGENT_PROMPT": {
        // Metadata for the refusal only: never part of what is typed.
        const promptId = event.payload.prompt_id;
        // At most PROMPT_QUEUE_MAX (4) in line, the one being delivered included: each can wait
        // up to the settle timeout, and an unbounded line would type prompts long after the
        // user stopped expecting them.
        const inLine = this.promptsInLine.get(session.id) ?? 0;
        if (inLine >= PROMPT_QUEUE_MAX) {
          this.refusePrompt(session.id, "queue-full", promptId);
          return;
        }
        this.promptsInLine.set(session.id, inLine + 1);
        const text = sanitizePrompt(event.payload.prompt);
        const previous = this.promptQueue.get(session.id) ?? Promise.resolve();
        const next = previous.then(() => this.deliverPrompt(session, text, promptId));
        this.promptQueue.set(session.id, next);
        void next.finally(() => {
          if (this.promptQueue.get(session.id) === next) this.promptQueue.delete(session.id);
          // An ended session's count is already gone; never recreate it.
          const count = this.promptsInLine.get(session.id);
          if (count === undefined) return;
          if (count <= 1) this.promptsInLine.delete(session.id);
          else this.promptsInLine.set(session.id, count - 1);
        });
        return;
      }
      default:
        return;
    }
  }

  /**
   * Writes a phone prompt only onto a screen that shows everything the agent printed, and only if
   * no dialog is there: its first character could answer one (Claude "1", Codex "y"). Delivered
   * but unparsed output may be a dialog the desk already shows, so the prompt first waits for
   * the screen to settle. A dropped prompt is reported to the phone, which keeps the text.
   * Never rejects.
   */
  private async deliverPrompt(session: HostedSession, text: string, promptId: string | undefined): Promise<void> {
    try {
      const settled = await session.whenSettled(PROMPT_SETTLE_MS);
      // The session ended while this prompt waited (its count is gone): SESSION_ENDED says it all.
      if (this.stopped || !this.promptsInLine.has(session.id)) return;
      // Re-checked in the same turn as the write: nothing can arrive in between.
      const refusal = settled ? this.promptRefusal(session) : "screen-busy";
      if (refusal) {
        this.refusePrompt(session.id, refusal, promptId);
        return;
      }
      // Same write as `cadero start`: prompt text into the agent's input, then Enter.
      session.write(`${text}\r`);
    } catch {
      // A closed PTY: the agent is gone.
    }
  }

  /** Why a prompt may not be written now, or undefined when it may. */
  private promptRefusal(session: HostedSession): RefusalReason | undefined {
    if (!session.settled) return "screen-busy";
    // A prompt typed into an open dialog would answer it. The screen is the primary gate: a
    // dialog can be drawn with no card (answered but not yet repainted, or redrawn unseen).
    if (session.dialogOnScreen || session.pendingApproval) return "approval-pending";
    // Right after a dialog closes, a prompt's Enter or digit could answer the next one.
    const sinceCleared = (this.opts.now ?? Date.now)() - (this.clearedAt.get(session.id) ?? -Infinity);
    return sinceCleared >= PROMPT_HOLD_MS ? undefined : "approval-just-cleared";
  }

  /** Echoes the prompt's id so the phone that sent it, and only that one, puts its text back. */
  private refusePrompt(sessionId: string, reason: RefusalReason, promptId: string | undefined): void {
    this.trySend({
      event: "PROMPT_REFUSED",
      meta: { session_id: sessionId },
      payload: { reason, ...(promptId !== undefined ? { prompt_id: promptId } : {}) },
    });
  }

  private trySend(event: WireEvent): void {
    void this.opts.socket.send(event).catch(() => {
      // Relay gap: the phone re-requests state and catch-up when it reconnects.
    });
  }
}
