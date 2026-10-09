import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import type { DaemonConnection } from "./daemon/client.js";
import { DAEMON_PROTOCOL, type DaemonMessage, type SessionInfo } from "./daemon/ipc.js";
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
  attachTimeoutMs?: number;
}

/** How long the daemon gets to answer `create`/`attach` before we run the agent without it. */
export const ATTACH_TIMEOUT_MS = 5000;

/** Leaves the alt screen and turns off the modes a dead agent may have left on. */
const TERMINAL_RESET = "\x1b[?1049l\x1b[?25h\x1b[?2004l\x1b[?1004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[<u";

/** Runs the agent exactly as if Cadero were not installed. */
export const defaultExecDirect: ExecDirect = (command, args, cwd, env) => {
  // Ctrl-C reaches the whole foreground group; the agent handles it, we must outlive it to report its status.
  const ignore = () => undefined;
  process.on("SIGINT", ignore);
  process.on("SIGQUIT", ignore);
  try {
    const result = spawnSync(command, args, { stdio: "inherit", cwd, env });
    if (result.error) {
      console.error(`cadero: ${result.error.message}`);
      return (result.error as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 126;
    }
    if (result.signal) return 128 + (constants.signals[result.signal] ?? 1);
    return result.status ?? 1;
  } finally {
    process.off("SIGINT", ignore);
    process.off("SIGQUIT", ignore);
  }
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

async function safeConnect(connect: () => Promise<DaemonConnection | null>): Promise<DaemonConnection | null> {
  try {
    return await connect();
  } catch {
    return null;
  }
}

export async function hello(conn: DaemonConnection): Promise<Extract<DaemonMessage, { t: "hello" }> | null> {
  try {
    return await conn.request({ t: "hello", version: CADERO_VERSION, protocol: DAEMON_PROTOCOL }, "hello", 1000);
  } catch {
    conn.close();
    return null;
  }
}

export function closedWithin(conn: DaemonConnection, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    conn.onClose(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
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
  let conn = await safeConnect(opts.connect);
  if (!conn) return fallback();
  let reply = await hello(conn);
  if (reply && reply.protocol === DAEMON_PROTOCOL && reply.version !== CADERO_VERSION) {
    // An idle daemon restarts itself to upgrade; one with live sessions stays, and we talk to it as is.
    if (await closedWithin(conn, 1000)) {
      conn = await safeConnect(opts.connect);
      if (!conn) return fallback();
      reply = await hello(conn);
    }
  }
  if (!reply || reply.protocol !== DAEMON_PROTOCOL) {
    conn.close();
    return fallback();
  }
  const live = conn;
  const result = await bridge(
    live,
    io,
    () =>
      live.send({
        t: "create",
        agent: opts.agent,
        command,
        args: opts.args,
        cwd: opts.cwd,
        env: stringEnv(opts.env),
        ...size(io),
      }),
    opts.attachTimeoutMs ?? ATTACH_TIMEOUT_MS,
  );
  return result.ok ? result.code : fallback();
}

function formatSessions(sessions: SessionInfo[]): string[] {
  return sessions.map((s) => `  ${s.id}  ${s.agent.padEnd(8)}  ${s.cwd}  ${s.attachedClients > 0 ? "attached" : "detached"}`);
}

export async function runAttach(opts: {
  id?: string;
  io: TerminalIO;
  connect: () => Promise<DaemonConnection | null>;
  attachTimeoutMs?: number;
}): Promise<number> {
  const { io } = opts;
  const conn = await safeConnect(opts.connect);
  if (!conn) {
    io.stderr("cadero: no daemon running");
    return 1;
  }
  let id = opts.id;
  if (!id) {
    let sessions: SessionInfo[];
    try {
      ({ sessions } = await conn.request({ t: "list" }, "sessions"));
    } catch (err) {
      conn.close();
      io.stderr(`cadero: ${err instanceof Error ? err.message : "daemon did not answer"}`);
      return 1;
    }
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
  const result = await bridge(
    conn,
    io,
    () => conn.send({ t: "attach", id: target, ...size(io) }),
    opts.attachTimeoutMs ?? ATTACH_TIMEOUT_MS,
  );
  if (result.ok) return result.code;
  io.stderr(`cadero: ${result.reason}`);
  return 1;
}

export { formatSessions };

type BridgeResult = { ok: true; code: number } | { ok: false; reason: string };

/**
 * Wires a terminal to a daemon session: raw keystrokes in, PTY bytes out,
 * window size follows the terminal. Until the daemon confirms with `attached`
 * any failure is reported as `ok: false` so the caller can fail open; after it,
 * the result is the agent's exit code, or 1 (with a terminal reset) if the
 * daemon connection is lost.
 */
function bridge(conn: DaemonConnection, io: TerminalIO, open: () => void, attachTimeoutMs: number): Promise<BridgeResult> {
  return new Promise((resolve) => {
    let settled = false;
    let attached = false;
    let raw = false;
    // A multibyte character can be split across stdin chunks.
    const decoder = new StringDecoder("utf8");
    const onInput = (chunk: Buffer | string) => {
      const data = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (data) conn.send({ t: "input", data });
    };
    const onResize = () => conn.send({ t: "resize", ...size(io) });
    const setRaw = (mode: boolean) => {
      try {
        io.stdin.setRawMode?.(mode);
      } catch {
        // not a real TTY any more; nothing to restore
      }
    };
    const finish = (result: BridgeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      io.stdin.off("data", onInput);
      io.stdin.off("error", lost);
      io.stdout.off("error", lost);
      io.stdout.off("resize", onResize);
      if (raw) setRaw(false);
      if (attached) io.stdin.pause();
      off();
      conn.close();
      resolve(result);
    };
    // The connection or a terminal stream died without the agent exiting.
    const lost = () => {
      if (settled) return;
      if (!attached) return finish({ ok: false, reason: "daemon closed the connection" });
      try {
        io.stdout.write(TERMINAL_RESET);
      } catch {
        // stdout is the thing that broke
      }
      io.stderr("cadero: lost connection to the daemon");
      finish({ ok: true, code: 1 });
    };
    const timer = setTimeout(() => finish({ ok: false, reason: "daemon did not answer" }), attachTimeoutMs);
    const off = conn.onMessage((msg) => {
      switch (msg.t) {
        case "attached":
          if (attached || settled) return;
          attached = true;
          clearTimeout(timer);
          io.stdout.write(msg.replay);
          raw = true;
          setRaw(true);
          io.stdin.on("data", onInput);
          io.stdin.on("error", lost);
          io.stdout.on("error", lost);
          io.stdin.resume();
          io.stdout.on("resize", onResize);
          return;
        case "output":
          io.stdout.write(msg.data);
          return;
        case "exit":
          finish({ ok: true, code: msg.code });
          return;
        case "error":
          if (attached) io.stderr(`cadero: ${msg.message}`);
          else finish({ ok: false, reason: msg.message });
          return;
      }
    });
    conn.onClose(lost);
    open();
  });
}
