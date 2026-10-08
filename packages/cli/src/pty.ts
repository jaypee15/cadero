import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import * as pty from "node-pty";
import { resolveRealBinary } from "./resolveBinary.js";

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
      name: "xterm-256color",
      cols: opts.cols ?? 80,
      rows: opts.rows ?? 24,
      cwd: opts.cwd,
      env: {
        ...baseEnv,
        FORCE_COLOR: "3",
        CADERO_ACTIVE: "true",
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
  proc.onExit(({ exitCode }) => {
    for (const cb of exitCbs) cb(exitCode);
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
      proc.resize(cols, rows);
    },
    kill() {
      proc.kill();
    },
  };
}
