import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import * as pty from "node-pty";

export interface PtySession {
  /** OS pid of the agent process (take over and status need it). */
  readonly pid: number;
  onData(cb: (chunk: string) => void): void;
  onExit(cb: (code: number) => void): void;
  write(input: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface PtyOptions {
  command: string;
  args?: string[];
  cwd: string;
  cols?: number;
  rows?: number;
  /**
   * Base environment (default: this process's). The daemon passes the
   * launcher's env so agents see the user's PATH, not the service's.
   */
  env?: NodeJS.ProcessEnv;
  /** Added on top of the base env (e.g. CADERO_SESSION). */
  extraEnv?: Record<string, string>;
}

function resolveOnPath(command: string, pathEnv: string | undefined): string | null {
  if (command.includes("/")) {
    try {
      accessSync(command, constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  for (const dir of (pathEnv ?? "").split(":")) {
    if (!dir) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export function createPtySession(opts: PtyOptions): PtySession {
  const baseEnv = opts.env ?? process.env;
  if (!resolveOnPath(opts.command, baseEnv.PATH)) {
    throw new Error(
      `agent '${opts.command}' failed to start; is it installed and on PATH?`,
    );
  }

  let proc: pty.IPty;
  try {
    proc = pty.spawn(opts.command, opts.args ?? [], {
      // A direct run hands the agent the user's own TERM; node-pty would
      // otherwise overwrite it with this name.
      name: opts.env ? (opts.env.TERM ?? "xterm-256color") : "xterm-256color",
      cols: opts.cols ?? 80,
      rows: opts.rows ?? 24,
      cwd: opts.cwd,
      // Daemon path (env given): the agent must see exactly the launcher's
      // environment plus extraEnv. Legacy `cadero start` keeps its injections.
      env: {
        ...baseEnv,
        ...(opts.env ? {} : { FORCE_COLOR: "3", CADERO_ACTIVE: "true" }),
        ...(opts.extraEnv ?? {}),
      } as { [key: string]: string },
    });
  } catch {
    throw new Error(
      `agent '${opts.command}' failed to start; is it installed and on PATH?`,
    );
  }

  const dataCbs: Array<(chunk: string) => void> = [];
  const exitCbs: Array<(code: number) => void> = [];
  proc.onData((chunk) => {
    for (const cb of dataCbs) cb(chunk);
  });
  proc.onExit(({ exitCode, signal }) => {
    // node-pty reports {exitCode: 0, signal: N} for signal deaths; use the
    // shell convention so a killed agent is not mistaken for a clean exit.
    const code = signal ? 128 + signal : exitCode;
    for (const cb of exitCbs) cb(code);
  });

  return {
    pid: proc.pid,
    onData(cb) {
      dataCbs.push(cb);
    },
    onExit(cb) {
      exitCbs.push(cb);
    },
    write(input) {
      proc.write(input);
    },
    resize(cols, rows) {
      // node-pty closes the master fd on EIO before it emits exit; resizing in
      // that window throws EBADF synchronously. The agent is already gone, so
      // ignoring is correct (and an uncaught throw would kill the daemon).
      try {
        proc.resize(cols, rows);
      } catch {
        // pty already closed
      }
    },
    kill() {
      proc.kill();
    },
  };
}
