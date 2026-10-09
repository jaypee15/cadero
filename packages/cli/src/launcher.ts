import { spawnSync } from "node:child_process";
import type { DaemonConnection } from "./daemon/client.js";
import { DAEMON_PROTOCOL, type SessionInfo } from "./daemon/ipc.js";
import type { DaemonPaths } from "./daemon/paths.js";
import type { AgentName } from "./intercept.js";
import { resolveRealBinary } from "./resolveBinary.js";
import { CADERO_VERSION } from "./version.js";

export interface TerminalIO {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(mode: boolean): unknown };
  stdout: NodeJS.WritableStream & {
    isTTY?: boolean;
    columns?: number;
    rows?: number;
    on(event: "resize", cb: () => void): unknown;
    off(event: "resize", cb: () => void): unknown;
  };
  stderr: (line: string) => void;
}

export type ExecDirect = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => number;

export interface LauncherOptions {
  agent: AgentName;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  paths: DaemonPaths;
  io: TerminalIO;
  connect: () => Promise<DaemonConnection | null>;
  execDirect?: ExecDirect;
}

/** Runs the agent exactly as if Cadero were not installed. */
export const defaultExecDirect: ExecDirect = (command, args, cwd, env) => {
  const result = spawnSync(command, args, { stdio: "inherit", cwd, env });
  if (result.signal) return 128 + 1; // killed by a signal: conventional non-zero
  return result.status ?? 1;
};

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  return out;
}

function size(io: TerminalIO): { cols: number; rows: number } {
  const clamp = (n: number | undefined, lo: number, hi: number, fallback: number) =>
    Math.min(hi, Math.max(lo, n && n > 0 ? n : fallback));
  return { cols: clamp(io.stdout.columns, 10, 500, 80), rows: clamp(io.stdout.rows, 5, 300, 24) };
}

export async function runLauncher(opts: LauncherOptions): Promise<number> {
  const { io } = opts;
  const command = resolveRealBinary(opts.agent, opts.env.PATH, [opts.paths.shimDir]);
  if (!command) {
    io.stderr(`cadero: '${opts.agent}' not found on PATH`);
    return 127;
  }
  const execDirect = opts.execDirect ?? defaultExecDirect;
  // Pipes and scripts (`claude -p … | jq`) need plain stdio, not a PTY.
  if (!io.stdin.isTTY || !io.stdout.isTTY) return execDirect(command, opts.args, opts.cwd, opts.env);

  const fallback = () => {
    io.stderr(`cadero: daemon unavailable — running ${opts.agent} without Cadero`);
    return execDirect(command, opts.args, opts.cwd, opts.env);
  };
  const conn = await opts.connect();
  if (!conn) return fallback();
  try {
    await conn.request({ t: "hello", version: CADERO_VERSION, protocol: DAEMON_PROTOCOL }, "hello", 1000);
  } catch {
    conn.close();
    return fallback();
  }
  return bridge(conn, io, () =>
    conn.send({
      t: "create",
      agent: opts.agent,
      command,
      args: opts.args,
      cwd: opts.cwd,
      env: stringEnv(opts.env),
      ...size(io),
    }),
  );
}

function formatSessions(sessions: SessionInfo[]): string[] {
  return sessions.map((s) => `  ${s.id}  ${s.agent.padEnd(8)}  ${s.cwd}  ${s.attachedClients > 0 ? "attached" : "detached"}`);
}

export async function runAttach(opts: {
  id?: string;
  io: TerminalIO;
  connect: () => Promise<DaemonConnection | null>;
}): Promise<number> {
  const { io } = opts;
  const conn = await opts.connect();
  if (!conn) {
    io.stderr("cadero: no daemon running");
    return 1;
  }
  let id = opts.id;
  if (!id) {
    const { sessions } = await conn.request({ t: "list" }, "sessions");
    if (sessions.length === 0) {
      conn.close();
      io.stderr("cadero: no live sessions");
      return 1;
    }
    if (sessions.length > 1) {
      conn.close();
      io.stderr("cadero: several live sessions — pass one: cadero attach <id>");
      for (const line of formatSessions(sessions)) io.stderr(line);
      return 1;
    }
    id = sessions[0].id;
  }
  const target = id;
  return bridge(conn, io, () => conn.send({ t: "attach", id: target, ...size(io) }));
}

export { formatSessions };

/**
 * Wires a terminal to a daemon session: raw keystrokes in, PTY bytes out,
 * window size follows the terminal. Resolves with the agent's exit code,
 * or 0 when the terminal detaches (the agent keeps running in the daemon).
 */
function bridge(conn: DaemonConnection, io: TerminalIO, open: () => void): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    let raw = false;
    const onInput = (chunk: Buffer | string) =>
      conn.send({ t: "input", data: typeof chunk === "string" ? chunk : chunk.toString("utf8") });
    const onResize = () => conn.send({ t: "resize", ...size(io) });
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      io.stdin.off("data", onInput);
      io.stdout.off("resize", onResize);
      if (raw) io.stdin.setRawMode?.(false);
      io.stdin.pause();
      off();
      conn.close();
      resolve(code);
    };
    const off = conn.onMessage((msg) => {
      switch (msg.t) {
        case "attached":
          io.stdout.write(msg.replay);
          if (!raw) {
            raw = true;
            io.stdin.setRawMode?.(true);
            io.stdin.on("data", onInput);
            io.stdin.resume();
            io.stdout.on("resize", onResize);
          }
          return;
        case "output":
          io.stdout.write(msg.data);
          return;
        case "exit":
          finish(msg.code);
          return;
        case "error":
          io.stderr(`cadero: ${msg.message}`);
          finish(1);
          return;
      }
    });
    conn.onClose(() => finish(0)); // window closed or daemon gone: detach
    open();
  });
}
