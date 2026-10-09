import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonConnection } from "../src/daemon/client.js";
import { encodeMessage, LineDecoder, type ClientMessage, type DaemonMessage } from "../src/daemon/ipc.js";
import { daemonPaths, type DaemonPaths } from "../src/daemon/paths.js";
import { DaemonServer } from "../src/daemon/server.js";
import { runAttach, runLauncher, type TerminalIO } from "../src/launcher.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

// A fake agent: echoes its argv exactly, then one line of input, exits 7.
const FAKE_AGENT = `#!/bin/bash
printf 'argc=%d\\n' "$#"
for a in "$@"; do printf 'arg=[%s]\\n' "$a"; done
printf 'session=%s\\n' "$CADERO_SESSION"
printf 'ready\\n'
read line
printf 'got=[%s]\\n' "$line"
exit 7
`;

function setup(): { paths: DaemonPaths; binDir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "cl-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, "agents");
  mkdirSync(binDir);
  for (const name of ["claude", "codex", "opencode"]) {
    writeFileSync(join(binDir, name), FAKE_AGENT);
    chmodSync(join(binDir, name), 0o755);
  }
  const paths = daemonPaths(join(dir, "cadero"));
  return { paths, binDir, env: { PATH: `${binDir}:/usr/bin:/bin` } };
}

class FakeTerminal {
  stdin = Object.assign(new PassThrough(), { isTTY: true, rawModes: [] as boolean[], setRawMode(mode: boolean) { this.rawModes.push(mode); } });
  stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
  errors: string[] = [];
  text = "";
  constructor() {
    this.stdout.on("data", (chunk) => (this.text += chunk.toString("utf8")));
  }
  io(): TerminalIO {
    return { stdin: this.stdin, stdout: this.stdout, stderr: (line) => this.errors.push(line) };
  }
  async until(needle: string, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!this.text.includes(needle)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${needle}; got ${JSON.stringify(this.text)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

async function serve(paths: DaemonPaths): Promise<DaemonServer> {
  const server = new DaemonServer({ paths, version: "0.1.0" });
  await server.listen();
  cleanups.push(() => server.close());
  return server;
}

const connectTo = (paths: DaemonPaths) => () => DaemonConnection.connect(paths.socket).catch(() => null);

describe("runLauncher", () => {
  it("runs the agent in the daemon with args byte-for-byte and bridges input, output and exit code", async () => {
    const { paths, env } = setup();
    await serve(paths);
    const term = new FakeTerminal();
    const tricky = ["--resume", "two words", `it's "quoted" $HOME`, "ünïcødé 🚀", ""];
    const done = runLauncher({ agent: "claude", args: tricky, cwd: process.cwd(), env, paths, io: term.io(), connect: connectTo(paths) });
    await term.until("ready");
    expect(term.text).toContain("argc=5");
    for (const arg of tricky) expect(term.text).toContain(`arg=[${arg}]`);
    expect(term.text).toMatch(/session=s_[0-9a-f]{6}/);
    term.stdin.write("hello\r");
    expect(await done).toBe(7);
    expect(term.text).toContain("got=[hello]");
    expect(term.stdin.rawModes).toEqual([true, false]); // raw mode restored
  });

  it("detaches without killing the agent when the terminal goes away, and attach gets it back", async () => {
    const { paths, env } = setup();
    const server = await serve(paths);
    const term = new FakeTerminal();
    let conn: DaemonConnection | null = null;
    const done = runLauncher({
      agent: "codex",
      args: [],
      cwd: process.cwd(),
      env,
      paths,
      io: term.io(),
      connect: async () => (conn = await DaemonConnection.connect(paths.socket)),
    });
    await term.until("ready");
    conn!.close(); // window closed
    expect(await done).toBe(1); // lost connection, not an agent exit
    expect(term.text).toContain("\x1b[?1049l\x1b[?25h"); // terminal reset
    expect(term.errors).toEqual(["cadero: lost connection to the daemon"]);
    expect(server.sessionCount()).toBe(1);

    const back = new FakeTerminal();
    const attached = runAttach({ io: back.io(), connect: connectTo(paths) });
    await back.until("ready"); // replayed scrollback
    back.stdin.write("later\r");
    expect(await attached).toBe(7);
    expect(back.text).toContain("got=[later]");
  });

  it("runs the agent directly when stdin or stdout is not a TTY", async () => {
    const { paths, env, binDir } = setup();
    const term = new FakeTerminal();
    term.stdout.isTTY = false;
    const calls: Array<[string, string[]]> = [];
    let connected = 0;
    const code = await runLauncher({
      agent: "claude",
      args: ["-p", "hi"],
      cwd: process.cwd(),
      env,
      paths,
      io: term.io(),
      connect: async () => {
        connected++;
        return null;
      },
      execDirect: (command, args) => {
        calls.push([command, args]);
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(calls).toEqual([[join(binDir, "claude"), ["-p", "hi"]]]);
    expect(connected).toBe(0);
  });

  it("falls open to a direct run with a one-line notice when the daemon is unavailable", async () => {
    const { paths, env, binDir } = setup();
    const term = new FakeTerminal();
    const calls: string[] = [];
    const code = await runLauncher({
      agent: "opencode",
      args: [],
      cwd: process.cwd(),
      env,
      paths,
      io: term.io(),
      connect: async () => null,
      execDirect: (command) => {
        calls.push(command);
        return 3;
      },
    });
    expect(code).toBe(3);
    expect(calls).toEqual([join(binDir, "opencode")]);
    expect(term.errors).toEqual(["cadero: daemon unavailable — running opencode without Cadero"]);
  });

  it("never resolves the agent to Cadero's own shim dir", async () => {
    const { paths, env, binDir } = setup();
    mkdirSync(paths.shimDir, { recursive: true });
    writeFileSync(join(paths.shimDir, "claude"), "#!/bin/sh\nexit 99\n");
    chmodSync(join(paths.shimDir, "claude"), 0o755);
    const calls: string[] = [];
    await runLauncher({
      agent: "claude",
      args: [],
      cwd: process.cwd(),
      env: { PATH: `${paths.shimDir}:${env.PATH}` },
      paths,
      io: new FakeTerminal().io(),
      connect: async () => null,
      execDirect: (command) => {
        calls.push(command);
        return 0;
      },
    });
    expect(calls).toEqual([join(binDir, "claude")]);
  });

  it("returns 127 with a clear message when the agent is not installed", async () => {
    const { paths } = setup();
    const term = new FakeTerminal();
    const code = await runLauncher({ agent: "claude", args: [], cwd: process.cwd(), env: { PATH: "/usr/bin:/bin" }, paths, io: term.io(), connect: async () => null });
    expect(code).toBe(127);
    expect(term.errors).toEqual(["cadero: 'claude' not found on PATH"]);
  });
});

describe("runAttach", () => {
  it("fails clearly with no daemon, with no sessions, and with several sessions but no id", async () => {
    const { paths, env } = setup();
    const term = new FakeTerminal();
    expect(await runAttach({ io: term.io(), connect: async () => null })).toBe(1);
    expect(term.errors).toEqual(["cadero: no daemon running"]);

    await serve(paths);
    const empty = new FakeTerminal();
    expect(await runAttach({ io: empty.io(), connect: connectTo(paths) })).toBe(1);
    expect(empty.errors).toEqual(["cadero: no live sessions"]);

    for (const agent of ["claude", "codex"] as const) {
      const t = new FakeTerminal();
      void runLauncher({ agent, args: [], cwd: process.cwd(), env, paths, io: t.io(), connect: connectTo(paths) });
      await t.until("ready");
    }
    const many = new FakeTerminal();
    expect(await runAttach({ io: many.io(), connect: connectTo(paths) })).toBe(1);
    expect(many.errors[0]).toBe("cadero: several live sessions — pass one: cadero attach <id>");
    expect(many.errors.slice(1).join("\n")).toMatch(/s_[0-9a-f]{6}\s+claude/);
  });
});

/** A scripted daemon: answers hello (overridable), then lets the test script everything else. */
async function fakeDaemon(
  onMessage: (msg: ClientMessage, socket: Socket, reply: (m: DaemonMessage) => void) => void,
  helloReply: Partial<Extract<DaemonMessage, { t: "hello" }>> = {},
): Promise<() => Promise<DaemonConnection>> {
  const dir = mkdtempSync(join(tmpdir(), "cl-"));
  const socketPath = join(dir, "s");
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    const decoder = new LineDecoder();
    const reply = (m: DaemonMessage) => socket.write(encodeMessage(m));
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      for (const raw of decoder.push(chunk)) {
        const msg = raw as ClientMessage;
        if (msg.t === "hello") reply({ t: "hello", version: "0.1.0", protocol: 1, pid: 1, ...helloReply });
        else onMessage(msg, socket, reply);
      }
    });
  });
  await new Promise<void>((r) => server.listen(socketPath, r));
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });
  return () => DaemonConnection.connect(socketPath);
}

describe("fail open before the session is attached", () => {
  async function launchAgainst(
    connect: () => Promise<DaemonConnection | null>,
    extra: { attachTimeoutMs?: number } = {},
  ): Promise<{ code: number; errors: string[]; calls: string[] }> {
    const { paths, env, binDir } = setup();
    const term = new FakeTerminal();
    const calls: string[] = [];
    const code = await runLauncher({
      agent: "claude",
      args: [],
      cwd: process.cwd(),
      env,
      paths,
      io: term.io(),
      connect,
      execDirect: (command) => {
        calls.push(command);
        return 4;
      },
      ...extra,
    });
    expect(calls).toEqual([join(binDir, "claude")]);
    expect(code).toBe(4);
    return { code, errors: term.errors, calls };
  }
  const notice = "cadero: daemon unavailable — running claude without Cadero";

  it("when the daemon rejects create", async () => {
    const { paths } = setup();
    const server = new DaemonServer({
      paths,
      version: "0.1.0",
      spawn: () => {
        throw new Error("no pty");
      },
    });
    await server.listen();
    cleanups.push(() => server.close());
    const { errors } = await launchAgainst(connectTo(paths));
    expect(errors).toEqual([notice]);
  });

  it("when the connection closes before attached", async () => {
    const connect = await fakeDaemon((msg, socket) => {
      if (msg.t === "create") socket.destroy();
    });
    const { errors } = await launchAgainst(connect);
    expect(errors).toEqual([notice]);
  });

  it("when no attached arrives in time", async () => {
    const connect = await fakeDaemon(() => undefined);
    const { errors } = await launchAgainst(connect, { attachTimeoutMs: 100 });
    expect(errors).toEqual([notice]);
  });

  it("on a protocol mismatch", async () => {
    let created = false;
    const connect = await fakeDaemon(() => (created = true), { protocol: 99 });
    const { errors } = await launchAgainst(connect);
    expect(errors).toEqual([notice]);
    expect(created).toBe(false);
  });

  it("when connect throws", async () => {
    const { errors } = await launchAgainst(async () => {
      throw new Error("boom");
    });
    expect(errors).toEqual([notice]);
  });
});

describe("after attached", () => {
  it("a stray error is printed but does not end the session", async () => {
    const connect = await fakeDaemon((msg, _socket, reply) => {
      if (msg.t !== "create") return;
      reply({ t: "attached", id: "s_000001", replay: "ready\n" });
      reply({ t: "error", message: "boom" });
      reply({ t: "output", data: "still here\n" });
      reply({ t: "exit", code: 5 });
    });
    const { paths, env } = setup();
    const term = new FakeTerminal();
    const code = await runLauncher({ agent: "claude", args: [], cwd: process.cwd(), env, paths, io: term.io(), connect });
    expect(code).toBe(5);
    expect(term.text).toContain("still here");
    expect(term.errors).toEqual(["cadero: boom"]);
  });
});

describe("runAttach list failure", () => {
  it("returns 1 with the daemon's message", async () => {
    const connect = await fakeDaemon((msg, _socket, reply) => {
      if (msg.t === "list") reply({ t: "error", message: "boom" });
    });
    const term = new FakeTerminal();
    expect(await runAttach({ io: term.io(), connect })).toBe(1);
    expect(term.errors).toEqual(["cadero: boom"]);
  });
});
