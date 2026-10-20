import WebSocket from "ws";
import { randomBytes } from "node:crypto";
import {
  decryptEnvelope,
  encryptEnvelope,
  EnvelopeError,
  type EncryptedEnvelope,
  type WireEvent,
} from "@cadero/protocol";

const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;

export const HEARTBEAT_INTERVAL_MS = 20000;
export const STALE_AFTER_MS = 45000;

export interface CaderoSocketOptions {
  relayUrl: string;
  roomId: string;
  token: string;
  sessionKey: CryptoKey;
  sessionId: string;
  onClose?: (code: number, reason: string) => void;
  onFatal?: (error: EnvelopeError) => void;
  /** No frame (or relay ping) for this long forces a reconnect. */
  staleAfterMs?: number;
  /** How often staleness is checked. */
  staleCheckMs?: number;
  /** Called after every successful (re)connect. */
  onOpen?: () => void;
  /** close() stops waiting for the relay's close handshake after this long (default 3000). */
  closeTimeoutMs?: number;
}

export class CaderoSocket {
  private readonly opts: CaderoSocketOptions;
  private ws: WebSocket | undefined;
  private backoffMs = BASE_BACKOFF_MS;
  private closedByUser = false;
  private reconnectDisabled = false;
  private eventHandler: ((event: WireEvent) => void) | undefined;
  private connecting: Promise<void> | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private staleTimer: ReturnType<typeof setInterval> | undefined;
  private lastReceivedAt = Date.now();
  // Plaintext replay header: stable per instance, monotonic per send.
  private readonly sender = randomBytes(8).toString("hex");
  private nextSeq = 0;
  /** Settles once every earlier send() has written (or failed). */
  private sendChain: Promise<void> = Promise.resolve();
  /** Settles once every earlier received frame has been handled (or dropped). */
  private receiveChain: Promise<void> = Promise.resolve();

  constructor(opts: CaderoSocketOptions) {
    this.opts = opts;
  }

  onEvent(handler: (event: WireEvent) => void): void {
    this.eventHandler = handler;
  }

  private streamUrl(): string {
    const url = new URL(this.opts.relayUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/v1/stream";
    url.searchParams.set("room_id", this.opts.roomId);
    url.searchParams.set("token", this.opts.token);
    return url.toString();
  }

  async connect(): Promise<void> {
    if (this.connecting) return this.connecting;
    // A caller's connect() and the close handler's scheduled reconnect can
    // race; a second socket would make this daemon two room members.
    if (this.ws?.readyState === WebSocket.OPEN) return;
    if (this.ws && this.ws.readyState !== WebSocket.CLOSED) {
      this.clearTimers();
      this.ws.removeAllListeners();
      this.ws.on("error", () => undefined);
      this.ws.terminate();
    }
    this.connecting = new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.streamUrl());
      this.ws = ws;
      ws.on("open", () => {
        settled = true;
        this.backoffMs = BASE_BACKOFF_MS;
        this.lastReceivedAt = Date.now();
        this.heartbeatTimer = setInterval(() => {
          void this.send({
            event: "HEARTBEAT",
            meta: { session_id: this.opts.sessionId },
            payload: {},
          }).catch(() => {
            /* send failure on a dying socket: staleness/close path owns recovery */
          });
        }, HEARTBEAT_INTERVAL_MS);
        this.staleTimer = setInterval(() => this.maybeForceReconnect(), this.opts.staleCheckMs ?? 5000);
        try {
          this.opts.onOpen?.();
        } catch {
          // a throwing callback must not leave connect() unsettled
        }
        resolve();
      });
      ws.on("message", (data) => this.handleRaw(data.toString()));
      // The relay pings every 20s. An idle daemon with no phone receives no
      // frames, so pings are its only proof the link is alive; without this
      // it would tear down a healthy connection every ~45s.
      ws.on("ping", () => {
        this.lastReceivedAt = Date.now();
      });
      ws.on("close", (code, reason) => this.handleClose(code, reason.toString()));
      ws.on("error", () => {
        if (!settled) {
          settled = true;
          reject(new Error("relay connection failed"));
        }
        // open sockets: the close event follows; reconnect lives in handleClose
      });
    });
    try {
      await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  private handleRaw(raw: string): void {
    this.lastReceivedAt = Date.now();
    let envelope: unknown;
    try {
      envelope = JSON.parse(raw);
    } catch {
      return; // transport garbage: drop silently
    }
    // Decryption is async and its completion order is not arrival order: a
    // later MACHINE_STATE overtaken by an earlier one would leave the stale
    // one standing. Decrypt concurrently, deliver in arrival order.
    const decrypted = decryptEnvelope(this.opts.sessionKey, envelope as EncryptedEnvelope);
    decrypted.catch(() => undefined); // handled below, in order
    this.receiveChain = this.receiveChain
      .then(() => decrypted)
      .then((event) => {
        // A wrong key is terminal: frames queued behind it are dropped.
        if (!this.reconnectDisabled) this.eventHandler?.(event);
      })
      .catch((err: unknown) => {
        if (this.reconnectDisabled) return; // fatal already surfaced (or the relay refused us)
        if (err instanceof EnvelopeError && err.reason === "decryption_failed") {
          // Wrong key is fatal: the pairing is broken. Surface, never hide.
          this.reconnectDisabled = true;
          this.opts.onFatal?.(err);
          this.ws?.close();
          return;
        }
        // invalid_event / malformed_envelope: drop the frame
      });
  }

  private maybeForceReconnect(): void {
    if (this.closedByUser || this.reconnectDisabled) return;
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    if (Date.now() - this.lastReceivedAt <= (this.opts.staleAfterMs ?? STALE_AFTER_MS)) return;
    ws.close(); // handleClose schedules the reconnect with backoff
  }

  private handleClose(code: number, reason: string): void {
    this.clearTimers();
    if (code === 4401 || code === 4404) {
      this.reconnectDisabled = true;
      this.opts.onClose?.(code, reason);
      return;
    }
    if (this.closedByUser || this.reconnectDisabled) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    setTimeout(() => {
      if (this.closedByUser || this.reconnectDisabled) return;
      void this.connect().catch(() => {
        // connection refused: the close handler already scheduled the next retry
      });
    }, delay);
  }

  async send(event: WireEvent): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("socket is not open; frame dropped (no offline queue)");
    }
    const stamped: WireEvent = {
      ...event,
      meta: {
        ...event.meta,
        session_id: event.meta.session_id ?? this.opts.sessionId,
        timestamp: event.meta.timestamp ?? Math.floor(Date.now() / 1000),
      },
    };
    // Encryption is async and finishes in any order; frames go on the wire in
    // send() call order, or a state pushed earlier could overtake (and on the
    // phone, outlive) a later one. The replay header is assigned at write
    // time, so seq order == wire order.
    const encrypted = encryptEnvelope(this.opts.roomId, this.opts.sessionKey, stamped);
    // Rejects to the caller through `written`; until the chain reaches it,
    // nothing else listens, and an unhandled rejection can kill the process.
    encrypted.catch(() => undefined);
    const written = this.sendChain.then(async () => {
      const envelope = await encrypted;
      ws.send(
        JSON.stringify({ ...envelope, sender: this.sender, seq: this.nextSeq++ }),
      );
    });
    // A failed frame must not hold back the ones after it.
    this.sendChain = written.catch(() => undefined);
    return written;
  }

  async close(): Promise<void> {
    this.closedByUser = true;
    this.clearTimers();
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      // A relay that never answers the close frame must not hang shutdown.
      const timer = setTimeout(() => {
        ws.terminate();
        resolve();
      }, this.opts.closeTimeoutMs ?? 3000);
      ws.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.close();
    });
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    if (this.staleTimer) clearInterval(this.staleTimer);
    this.staleTimer = undefined;
  }
}
