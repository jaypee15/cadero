import { basename } from "node:path";
import type { WireEvent } from "@cadero/protocol";
import type { HostedClient, HostedSession } from "./hostedSession.js";
import type { PendingApproval } from "./approvals.js";
import { PromptGate, type PromptRefusalReason } from "./promptGate.js";
import type { DaemonChange } from "./server.js";

export interface BridgeSocket {
  connect(): Promise<void>;
  send(event: WireEvent): Promise<void>;
  close(): Promise<void>;
  onEvent(handler: (event: WireEvent) => void): void;
}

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
  /** Per session, the gate its phone prompts pass through. */
  private readonly promptGates = new Map<string, PromptGate>();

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
      // Prompts still waiting are dropped silently: SESSION_ENDED says it all.
      this.promptGates.get(change.id)?.close();
      this.promptGates.delete(change.id);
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
      case "ANSWER_APPROVAL": {
        // Refused (stale id, approve on an incomplete card, screen not settled, desk race): nothing
        // was written. The phone hid its card when it answered, so the dialog still pending is
        // sent again at once rather than at the next state push.
        if (session.answerApproval(event.payload.approval_id, event.payload.decision)) return;
        const pending = session.pendingApproval;
        if (pending) this.sendPending(session.id, pending);
        return;
      }
      case "EXECUTE_AGENT_PROMPT": {
        // Metadata for the refusal only: never part of what is typed.
        const promptId = event.payload.prompt_id;
        this.promptGate(session).submit(event.payload.prompt, (reason) => this.refusePrompt(session.id, reason, promptId));
        return;
      }
      default:
        return;
    }
  }

  private promptGate(session: HostedSession): PromptGate {
    let gate = this.promptGates.get(session.id);
    if (!gate) {
      gate = new PromptGate(
        {
          ended: () => this.stopped,
          whenSettled: (ms) => session.whenSettled(ms),
          settled: () => session.settled,
          // dialogOnScreen fails closed and includes menus with no card.
          dialogOrPending: () => session.dialogOnScreen || session.pendingApproval !== undefined,
          clearedAt: () => this.clearedAt.get(session.id) ?? -Infinity,
          write: (data) => session.write(data),
        },
        { now: this.opts.now },
      );
      this.promptGates.set(session.id, gate);
    }
    return gate;
  }

  /** Echoes the prompt's id so the phone that sent it, and only that one, puts its text back. */
  private refusePrompt(sessionId: string, reason: PromptRefusalReason, promptId: string | undefined): void {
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
