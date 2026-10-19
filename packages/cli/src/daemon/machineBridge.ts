import { basename } from "node:path";
import type { WireEvent } from "@cadero/protocol";
import type { HostedClient, HostedSession } from "./hostedSession.js";
import { sanitizePrompt } from "./promptText.js";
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
        this.trySend({
          event: "APPROVAL_PENDING",
          meta: { session_id: change.id },
          payload: {
            approval_id: e.approval.id,
            agent: e.approval.agent,
            command: e.approval.command.slice(0, 500),
            prompt: e.approval.prompt,
            complete: e.approval.complete,
          },
        });
      } else {
        this.trySend({ event: "APPROVAL_CLEARED", meta: { session_id: change.id }, payload: { approval_id: e.id, outcome: e.outcome } });
      }
      return;
    }
    if (change.type === "started") this.observe(change.session);
    if (change.type === "ended") this.observers.delete(change.id);
    this.sendState();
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
      case "EXECUTE_AGENT_PROMPT":
        // A prompt typed into an open dialog would answer it.
        if (session.pendingApproval) return;
        // Same write as `cadero start`: prompt text into the agent's input, then Enter.
        session.write(`${sanitizePrompt(event.payload.prompt)}\r`);
        return;
      default:
        return;
    }
  }

  private trySend(event: WireEvent): void {
    void this.opts.socket.send(event).catch(() => {
      // Relay gap: the phone re-requests state and catch-up when it reconnects.
    });
  }
}
