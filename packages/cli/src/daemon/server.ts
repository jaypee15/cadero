import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { HostedSession, type HostedClient, type HostedSessionOptions } from "./hostedSession.js";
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

export interface DaemonServerOptions {
  paths: DaemonPaths;
  version: string;
  spawn?: HostedSessionOptions["spawn"];
  newId?: () => string;
  /** A newer launcher connected while nothing is running: restart to upgrade. */
  onVersionMismatch?: () => void;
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

  async listen(): Promise<void> {
    const { paths } = this.opts;
    ensurePrivateDir(paths.dir);
    this.acquireLock();
    // We hold the lock, so any socket file left behind belongs to a dead daemon.
    unlinkQuiet(paths.socket);
    const server = createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(paths.socket, () => {
        server.off("error", reject);
        resolve();
      });
    });
    chmodSync(paths.socket, 0o600);
    this.server = server;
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
    if (this.ownsLock) {
      unlinkQuiet(this.opts.paths.lock);
      this.ownsLock = false;
    }
  }

  /**
   * O_EXCL lock file holding our pid: of two daemons racing to start, only
   * one can create it. A lock whose pid is dead is stale and is replaced once.
   */
  private acquireLock(): void {
    const { lock } = this.opts.paths;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(lock, "wx", 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        this.ownsLock = true;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        let pid = NaN;
        try {
          pid = Number(readFileSync(lock, "utf8").trim());
        } catch {
          // unreadable lock: treat as stale
        }
        if (isProcessAlive(pid)) throw new DaemonAlreadyRunningError();
        unlinkQuiet(lock);
      }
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
      bound?.detach(client);
      bound = session;
      session.attach(client, cols, rows);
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
      bound?.detach(client); // window closed: the agent keeps running
      bound = undefined;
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
          this.opts.onVersionMismatch?.();
        }
        return;
      }
      case "create": {
        const id = this.opts.newId?.() ?? `s_${randomBytes(3).toString("hex")}`;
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
          onExit: (code) => {
            this.sessions.delete(id);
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
      case "input":
        bound()?.write(msg.data);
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
