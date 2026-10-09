import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { encodeMessage, LineDecoder, parseDaemonMessage, type ClientMessage, type DaemonMessage } from "./ipc.js";
import { ensurePrivateDir, type DaemonPaths } from "./paths.js";

export class DaemonConnection {
  private readonly listeners = new Set<(msg: DaemonMessage) => void>();
  private readonly closeListeners: Array<() => void> = [];

  private constructor(private readonly socket: Socket) {
    const decoder = new LineDecoder();
    socket.on("data", (chunk) => {
      let frames: unknown[];
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const raw of frames) {
        const msg = parseDaemonMessage(raw);
        if (msg) for (const listener of [...this.listeners]) listener(msg);
      }
    });
    socket.on("close", () => {
      for (const cb of this.closeListeners.splice(0)) cb();
    });
    socket.on("error", () => socket.destroy());
  }

  static connect(socketPath: string, timeoutMs = 1000): Promise<DaemonConnection> {
    return new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("daemon connect timed out"));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(new DaemonConnection(socket));
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  send(msg: ClientMessage): void {
    if (!this.socket.destroyed) this.socket.write(encodeMessage(msg));
  }

  /** Returns an unsubscribe function. */
  onMessage(cb: (msg: DaemonMessage) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onClose(cb: () => void): void {
    if (this.socket.destroyed) cb();
    else this.closeListeners.push(cb);
  }

  request<T extends DaemonMessage["t"]>(
    msg: ClientMessage,
    expect: T,
    timeoutMs = 2000,
  ): Promise<Extract<DaemonMessage, { t: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error("daemon did not answer"));
      }, timeoutMs);
      const off = this.onMessage((reply) => {
        if (reply.t === expect) {
          clearTimeout(timer);
          off();
          resolve(reply as Extract<DaemonMessage, { t: T }>);
        } else if (reply.t === "error") {
          clearTimeout(timer);
          off();
          reject(new Error(reply.message));
        }
      });
      this.send(msg);
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

/**
 * Connects to the daemon, starting it if absent. Returns null instead of
 * throwing: the launcher's answer to "no daemon" is to run the agent
 * directly (fail open), never to fail the user's command.
 */
export async function ensureDaemon(opts: {
  paths: DaemonPaths;
  spawnDaemon: () => void;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<DaemonConnection | null> {
  try {
    return await DaemonConnection.connect(opts.paths.socket, 500);
  } catch {
    // not running (or stale socket) — start it below
  }
  try {
    opts.spawnDaemon();
  } catch {
    return null;
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 2000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 100));
    try {
      return await DaemonConnection.connect(opts.paths.socket, 500);
    } catch {
      // still booting
    }
  }
  return null;
}

/** Starts `cadero daemon` fully detached, logging to daemon.log. */
export function spawnDetachedDaemon(paths: DaemonPaths, entryScript: string, env: NodeJS.ProcessEnv): void {
  ensurePrivateDir(paths.dir);
  const logFd = openSync(paths.log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [entryScript, "daemon"], {
      detached: true,
      // Never pin the launching terminal's directory (unmounts, deletions).
      cwd: homedir(),
      stdio: ["ignore", logFd, logFd],
      env: { ...env, CADERO_DIR: paths.dir },
    });
    // Async spawn failures (EAGAIN, EMFILE, vanished execPath) arrive as 'error' events; without a
    // listener they crash the launcher. Swallow: ensureDaemon just times out and the caller fails open.
    child.on("error", () => undefined);
    child.unref();
  } finally {
    closeSync(logFd);
  }
}
