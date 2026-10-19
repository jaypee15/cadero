import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { HostedSession, type ApprovalEvent, type HostedClient, type HostedSessionOptions } from "./hostedSession.js";
import {
  DAEMON_PROTOCOL,
  encodeMessage,
  LineDecoder,
  parseClientMessage,
  type ClientMessage,
  type DaemonMessage,
} from "./ipc.js";
import { ensurePrivateDir, type DaemonPaths } from "./paths.js";

export class DaemonAlreadyRunningError extends Error {
  constructor() {
    super("a cadero daemon is already running");
  }
}

export type DaemonChange =
  | { type: "started"; session: HostedSession }
  | { type: "ended"; id: string; code: number }
  | { type: "desk"; id: string }
  | { type: "approval"; id: string; event: ApprovalEvent };

export interface DaemonServerOptions {
  paths: DaemonPaths;
  version: string;
  spawn?: HostedSessionOptions["spawn"];
  newId?: () => string;
  /** A newer launcher connected while nothing is running: restart to upgrade. */
  onVersionMismatch?: () => void;
  /** Session lifecycle for the phone bridge (started, desk attach/detach, ended). */
  onChange?: (change: DaemonChange) => void;
  /** `cadero pair` changed the machine identity: reconnect the phone bridge. */
  onMachineChanged?: () => void;
  log?: (line: string) => void;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: alive but owned by someone else — still "running".
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

/** A lock younger than this with a live pid is a daemon still starting up. */
const LOCK_STARTUP_GRACE_MS = 5000;

/** The socket is the authority on liveness: only a running daemon accepts. */
function probeSocket(path: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(path);
    const done = (live: boolean) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(live);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

export class DaemonServer {
  private readonly opts: DaemonServerOptions;
  private readonly sessions = new Map<string, HostedSession>();
  private readonly sockets = new Set<Socket>();
  private server: Server | undefined;
  private ownsLock = false;

  constructor(opts: DaemonServerOptions) {
    this.opts = opts;
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  listSessions(): HostedSession[] {
    return [...this.sessions.values()];
  }

  getSession(id: string): HostedSession | undefined {
    return this.sessions.get(id);
  }

  /** A listener bug must never take the daemon (and every agent) down. */
  private notify(change: DaemonChange): void {
    try {
      this.opts.onChange?.(change);
    } catch (err) {
      this.opts.log?.(`onChange listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async listen(): Promise<void> {
    const { paths } = this.opts;
    ensurePrivateDir(paths.dir);
    await this.acquireLock();
    let server: Server | undefined;
    try {
      // Residual window: a racer probing between this unlink and our bind sees
      // no socket; the lock (held by us) is what covers that case.
      if (await probeSocket(paths.socket, 300)) throw new DaemonAlreadyRunningError();
      unlinkQuiet(paths.socket);
      const created = createServer((socket) => this.handleConnection(socket));
      server = created;
      await new Promise<void>((resolve, reject) => {
        created.once("error", reject);
        created.listen(paths.socket, () => {
          created.off("error", reject);
          resolve();
        });
      });
      chmodSync(paths.socket, 0o600);
      created.on("error", (err) => this.opts.log?.(`server error: ${err.message}`));
      this.server = created;
    } catch (err) {
      if (server?.listening) await new Promise<void>((r) => server!.close(() => r()));
      this.releaseLock();
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") throw new DaemonAlreadyRunningError();
      throw err;
    }
  }

  async close(): Promise<void> {
    for (const session of this.sessions.values()) session.kill();
    this.sessions.clear();
    for (const socket of this.sockets) socket.destroy();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
      unlinkQuiet(this.opts.paths.socket);
    }
    this.releaseLock();
  }

  /** Only removes the lock if it still holds our pid. */
  private releaseLock(): void {
    if (!this.ownsLock) return;
    this.ownsLock = false;
    try {
      if (Number(readFileSync(this.opts.paths.lock, "utf8").trim()) === process.pid) unlinkQuiet(this.opts.paths.lock);
    } catch {
      // already gone
    }
  }

  /**
   * The pid is written to a temp file and hard-linked into place, so the lock
   * never exists empty. On conflict the socket decides: a live daemon wins; a
   * dead one leaves a stale lock (dead pid, or old enough that the pid was
   * probably recycled) which is replaced once.
   */
  private async acquireLock(): Promise<void> {
    const { lock, socket } = this.opts.paths;
    const tmp = `${lock}.${process.pid}.tmp`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        writeFileSync(tmp, String(process.pid), { mode: 0o600 });
        linkSync(tmp, lock);
        this.ownsLock = true;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      } finally {
        unlinkQuiet(tmp);
      }
      if (await probeSocket(socket, 300)) throw new DaemonAlreadyRunningError();
      let pid = NaN;
      let ageMs = 0;
      try {
        pid = Number(readFileSync(lock, "utf8").trim());
        ageMs = Date.now() - statSync(lock).mtimeMs;
      } catch {
        // vanished or unreadable: retry / treat as stale
      }
      // An unreadable/empty lock is only stale once old (it is never written empty by us).
      const holderMaybeAlive = Number.isInteger(pid) && pid > 0 ? isProcessAlive(pid) : true;
      if (holderMaybeAlive && ageMs < LOCK_STARTUP_GRACE_MS) throw new DaemonAlreadyRunningError();
      unlinkQuiet(lock);
    }
    throw new DaemonAlreadyRunningError();
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    const decoder = new LineDecoder();
    let bound: HostedSession | undefined;
    const client: HostedClient = {
      send: (msg: DaemonMessage) => {
        if (!socket.destroyed) socket.write(encodeMessage(msg));
      },
    };
    const bind = (session: HostedSession, cols: number, rows: number) => {
      const previous = bound;
      previous?.detach(client);
      bound = session;
      session.attach(client, cols, rows);
      if (previous && previous !== session) this.notify({ type: "desk", id: previous.id });
      this.notify({ type: "desk", id: session.id });
    };

    socket.on("data", (chunk) => {
      let frames: unknown[];
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy(); // oversized frame: broken peer
        return;
      }
      for (const raw of frames) {
        const msg = parseClientMessage(raw);
        if (!msg) {
          client.send({ t: "error", message: "invalid message" });
          continue;
        }
        this.handleMessage(msg, client, () => bound, bind);
      }
    });
    const cleanup = () => {
      this.sockets.delete(socket);
      const was = bound;
      was?.detach(client); // window closed: the agent keeps running
      bound = undefined;
      if (was) this.notify({ type: "desk", id: was.id });
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  private handleMessage(
    msg: ClientMessage,
    client: HostedClient,
    bound: () => HostedSession | undefined,
    bind: (session: HostedSession, cols: number, rows: number) => void,
  ): void {
    switch (msg.t) {
      case "hello": {
        client.send({ t: "hello", version: this.opts.version, protocol: DAEMON_PROTOCOL, pid: process.pid });
        if (msg.version !== this.opts.version && this.sessions.size === 0) {
          this.opts.log?.(`launcher ${msg.version} != daemon ${this.opts.version}; restarting`);
          // Defer so the hello reply flushes before close destroys sockets.
          setImmediate(() => this.opts.onVersionMismatch?.());
        }
        return;
      }
      case "create": {
        let id = this.opts.newId?.() ?? `s_${randomBytes(3).toString("hex")}`;
        while (this.sessions.has(id)) id = `s_${randomBytes(3).toString("hex")}`;
        const session = new HostedSession({
          id,
          agent: msg.agent,
          command: msg.command,
          args: msg.args,
          cwd: msg.cwd,
          env: msg.env,
          cols: msg.cols,
          rows: msg.rows,
          spawn: this.opts.spawn,
          onApproval: (event) => this.notify({ type: "approval", id, event }),
          onExit: (code) => {
            this.sessions.delete(id);
            this.notify({ type: "ended", id, code });
            this.opts.log?.(`session ${id} exited with code ${code}`);
          },
        });
        try {
          session.start();
        } catch (err) {
          client.send({ t: "error", message: err instanceof Error ? err.message : String(err) });
          return;
        }
        this.sessions.set(id, session);
        this.notify({ type: "started", session });
        this.opts.log?.(`session ${id} started: ${msg.agent} in ${msg.cwd}`);
        bind(session, msg.cols, msg.rows);
        return;
      }
      case "attach": {
        const session = this.sessions.get(msg.id);
        if (!session) {
          client.send({ t: "error", message: `no live session ${msg.id}` });
          return;
        }
        bind(session, msg.cols, msg.rows);
        return;
      }
      case "machine-changed": {
        try {
          this.opts.onMachineChanged?.();
        } catch (err) {
          this.opts.log?.(`onMachineChanged failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        client.send({ t: "ok" });
        return;
      }
      case "input":
        bound()?.deskWrite(msg.data);
        return;
      case "resize":
        bound()?.resize(msg.cols, msg.rows);
        return;
      case "list":
        client.send({ t: "sessions", sessions: [...this.sessions.values()].map((s) => s.info()) });
        return;
    }
  }
}
