import { mkdtempSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeMessage, LineDecoder, type ClientMessage, type DaemonMessage } from "../src/daemon/ipc.js";
import { daemonPaths, type DaemonPaths } from "../src/daemon/paths.js";
import { DaemonAlreadyRunningError, DaemonServer } from "../src/daemon/server.js";
import { fixtureOutput } from "./fixtures/replay.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tempPaths(): DaemonPaths {
  const dir = mkdtempSync(join(tmpdir(), "cd-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return daemonPaths(dir);
}

async function startServer(paths: DaemonPaths, extra: Partial<ConstructorParameters<typeof DaemonServer>[0]> = {}) {
  let n = 0;
  const server = new DaemonServer({ paths, version: "9.9.9", newId: () => `s_${++n}`, ...extra });
  await server.listen();
  cleanups.push(() => server.close());
  return server;
}

class TestClient {
  messages: DaemonMessage[] = [];
  private constructor(private readonly socket: Socket) {
    const decoder = new LineDecoder();
    socket.on("data", (chunk) => {
      for (const raw of decoder.push(chunk)) this.messages.push(raw as DaemonMessage);
    });
  }
  static async open(paths: DaemonPaths): Promise<TestClient> {
    const socket = connect(paths.socket);
    await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
    const client = new TestClient(socket);
    cleanups.push(() => client.close());
    return client;
  }
  send(msg: ClientMessage | Record<string, unknown>): void {
    this.socket.write(encodeMessage(msg as ClientMessage));
  }
  output(): string {
    return this.messages.map((m) => (m.t === "output" ? m.data : m.t === "attached" ? m.replay : "")).join("");
  }
  async until(predicate: (c: TestClient) => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!predicate(this)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout; got ${JSON.stringify(this.messages)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  close(): void {
    this.socket.destroy();
  }
}

const bashCreate = (script: string): ClientMessage => ({
  t: "create",
  agent: "claude",
  command: "/bin/bash",
  args: ["-c", script],
  cwd: process.cwd(),
  env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  cols: 80,
  rows: 24,
});

describe("DaemonServer", () => {
  it("answers hello with version, protocol and pid; socket is private", async () => {
    const paths = tempPaths();
    await startServer(paths);
    expect(statSync(paths.socket).mode & 0o777).toBe(0o600);
    expect(statSync(paths.dir).mode & 0o777).toBe(0o700);
    const client = await TestClient.open(paths);
    client.send({ t: "hello", version: "9.9.9", protocol: 1 });
    await client.until((c) => c.messages.length > 0);
    expect(client.messages[0]).toEqual({ t: "hello", version: "9.9.9", protocol: 1, pid: process.pid });
  });

  it("creates a session, streams output, and keeps it alive after the creator disconnects", async () => {
    const paths = tempPaths();
    const server = await startServer(paths);
    const creator = await TestClient.open(paths);
    creator.send(bashCreate('printf "ready\\n"; read l; printf "got=[%s]\\n" "$l"; sleep 5'));
    await creator.until((c) => c.output().includes("ready"));
    expect(creator.messages[0]).toMatchObject({ t: "attached", id: "s_1" });
    creator.close(); // terminal window closed

    const lister = await TestClient.open(paths);
    lister.send({ t: "list" });
    await lister.until((c) => c.messages.some((m) => m.t === "sessions"));
    const listing = lister.messages.find((m) => m.t === "sessions");
    expect(listing).toMatchObject({ sessions: [{ id: "s_1", agent: "claude", attachedClients: 0 }] });

    const back = await TestClient.open(paths);
    back.send({ t: "attach", id: "s_1", cols: 100, rows: 30 });
    await back.until((c) => c.output().includes("ready")); // replayed
    back.send({ t: "input", data: "again\r" });
    await back.until((c) => c.output().includes("got=[again]"));
    expect(server.sessionCount()).toBe(1);
  });

  it("removes a session when the agent exits", async () => {
    const paths = tempPaths();
    const server = await startServer(paths);
    const client = await TestClient.open(paths);
    client.send(bashCreate("exit 3"));
    await client.until((c) => c.messages.some((m) => m.t === "exit"));
    expect(client.messages.find((m) => m.t === "exit")).toEqual({ t: "exit", code: 3 });
    expect(server.sessionCount()).toBe(0);
  });

  it("returns errors for unknown sessions, bad agents and garbage, without dropping the connection", async () => {
    const paths = tempPaths();
    await startServer(paths);
    const client = await TestClient.open(paths);
    client.send({ t: "attach", id: "s_nope", cols: 80, rows: 24 });
    client.send({ t: "exec", command: "rm -rf /" });
    client.send({ ...bashCreate("true"), command: "/definitely/not/here" });
    client.send({ t: "list" });
    await client.until((c) => c.messages.some((m) => m.t === "sessions"));
    const errors = client.messages.filter((m) => m.t === "error");
    expect(errors).toHaveLength(3);
    expect(errors[0]).toEqual({ t: "error", message: "no live session s_nope" });
  });

  it("starts cleanly over a stale socket and lock left by a crashed daemon", async () => {
    const paths = tempPaths();
    writeFileSync(paths.socket, ""); // stale socket path
    writeFileSync(paths.lock, "999999"); // pid that is not running
    await startServer(paths);
    const client = await TestClient.open(paths);
    client.send({ t: "list" });
    await client.until((c) => c.messages.some((m) => m.t === "sessions"));
  });

  it("refuses to start a second daemon on the same dir", async () => {
    const paths = tempPaths();
    await startServer(paths);
    const second = new DaemonServer({ paths, version: "9.9.9" });
    await expect(second.listen()).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
  });

  it("treats an empty fresh lock with no socket as a daemon mid-startup", async () => {
    const paths = tempPaths();
    writeFileSync(paths.lock, "");
    await expect(new DaemonServer({ paths, version: "9.9.9" }).listen()).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
  });

  it("replaces an old lock whose pid was recycled by a live process", async () => {
    const paths = tempPaths();
    writeFileSync(paths.lock, String(process.ppid));
    const old = new Date(Date.now() - 60_000);
    utimesSync(paths.lock, old, old);
    await startServer(paths);
  });

  it("replaces a fresh lock holding a dead pid", async () => {
    const paths = tempPaths();
    writeFileSync(paths.lock, "999999");
    await startServer(paths);
  });

  it("lets the socket probe win when the lock file was deleted under a running daemon", async () => {
    const paths = tempPaths();
    await startServer(paths);
    unlinkSync(paths.lock);
    await expect(new DaemonServer({ paths, version: "9.9.9" }).listen()).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
    const client = await TestClient.open(paths);
    client.send({ t: "list" });
    await client.until((c) => c.messages.some((m) => m.t === "sessions"));
  });

  it("asks to restart on a version mismatch only when no sessions are live", async () => {
    const paths = tempPaths();
    let mismatches = 0;
    await startServer(paths, { onVersionMismatch: () => mismatches++ });
    const holder = await TestClient.open(paths);
    holder.send(bashCreate("sleep 5"));
    await holder.until((c) => c.messages.some((m) => m.t === "attached"));
    const newer = await TestClient.open(paths);
    newer.send({ t: "hello", version: "10.0.0", protocol: 1 });
    await newer.until((c) => c.messages.length > 0);
    expect(mismatches).toBe(0);

    const paths2 = tempPaths();
    await startServer(paths2, { onVersionMismatch: () => mismatches++ });
    const lone = await TestClient.open(paths2);
    lone.send({ t: "hello", version: "10.0.0", protocol: 1 });
    await lone.until((c) => c.messages.length > 0);
    expect(mismatches).toBe(1);
  });

  it("runs onVersionMismatch only after the hello reply was written", async () => {
    const paths = tempPaths();
    let fired = false;
    await startServer(paths, { onVersionMismatch: () => (fired = true) });
    const client = await TestClient.open(paths);
    client.send({ t: "hello", version: "10.0.0", protocol: 1 });
    expect(fired).toBe(false);
    await client.until((c) => c.messages.length > 0);
    await client.until(() => fired);
  });

  it("survives a pty whose resize throws (agent exiting)", async () => {
    const paths = tempPaths();
    const fake = {
      pid: 1,
      onData() {},
      onExit() {},
      write() {},
      resize() {
        throw new Error("ioctl(2) failed, EBADF");
      },
      kill() {},
    };
    await startServer(paths, { spawn: () => fake });
    const a = await TestClient.open(paths);
    a.send(bashCreate("ignored"));
    await a.until((c) => c.messages.some((m) => m.t === "attached"));
    a.send({ t: "resize", cols: 100, rows: 30 });
    const b = await TestClient.open(paths);
    b.send({ t: "attach", id: "s_1", cols: 80, rows: 24 });
    await b.until((c) => c.messages.some((m) => m.t === "attached"));
    b.send({ t: "list" });
    await b.until((c) => c.messages.some((m) => m.t === "sessions"));
  });
});

describe("DaemonServer lifecycle hooks", () => {
  it("reports started, desk and ended changes and exposes sessions", async () => {
    const paths = tempPaths();
    const changes: string[] = [];
    const server = await startServer(paths, {
      onChange: (c) => changes.push(c.type === "started" ? `started:${c.session.id}` : `${c.type}:${c.id}`),
    });
    const client = await TestClient.open(paths);
    client.send(bashCreate('printf "ready\\n"; read l; exit 2'));
    await client.until((c) => c.output().includes("ready"));
    expect(server.listSessions().map((s) => s.id)).toEqual(["s_1"]);
    expect(server.getSession("s_1")?.deskAttached).toBe(true);
    client.close();
    const watcher = await TestClient.open(paths);
    watcher.send({ t: "list" });
    await watcher.until((c) => c.messages.some((m) => m.t === "sessions"));
    server.getSession("s_1")!.write("x\r");
    const start = Date.now();
    while (!changes.includes("ended:s_1") && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 20));
    expect(changes).toEqual(["started:s_1", "desk:s_1", "desk:s_1", "ended:s_1"]);
    expect(server.getSession("s_1")).toBeUndefined();
  });

  it("answers machine-changed with ok and calls the hook", async () => {
    const paths = tempPaths();
    let calls = 0;
    await startServer(paths, { onMachineChanged: () => calls++ });
    const client = await TestClient.open(paths);
    client.send({ t: "machine-changed" });
    await client.until((c) => c.messages.length > 0);
    expect(client.messages[0]).toEqual({ t: "ok" });
    expect(calls).toBe(1);
  });

  it("survives an onChange listener that throws", async () => {
    const paths = tempPaths();
    await startServer(paths, { onChange: () => { throw new Error("listener bug"); } });
    const client = await TestClient.open(paths);
    client.send(bashCreate('printf "still-fine\\n"; sleep 5'));
    await client.until((c) => c.output().includes("still-fine"));
  });
});

describe("DaemonServer approvals", () => {
  /**
   * A fake Claude that prints the real claude-bash capture (a Bash permission dialog at 120x40),
   * reads one key, then clears the screen as the real agent removes its dialog once answered.
   */
  function fakeClaude(): ClientMessage {
    const dir = mkdtempSync(join(tmpdir(), "cd-dialog-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dialog = join(dir, "claude-bash.out");
    writeFileSync(dialog, fixtureOutput("claude-bash"));
    const script = `stty raw -echo; cat "$DIALOG"; k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " \\n")"; printf "\\033[2J\\033[Hkey=[%s]\\r\\n" "$k"; sleep 5`;
    const create = bashCreate(script);
    if (create.t !== "create") throw new Error("unreachable");
    return { ...create, env: { ...create.env, DIALOG: dialog }, cols: 120, rows: 40 };
  }

  it("reports approval changes; the dialog leaving the screen after desk input clears it as answered at the desk", async () => {
    const paths = tempPaths();
    const approvals: Array<{ id: string; event: { type: string; outcome?: string } }> = [];
    await startServer(paths, {
      onChange: (c) => {
        if (c.type === "approval") approvals.push({ id: c.id, event: c.event });
      },
    });
    const client = await TestClient.open(paths);
    client.send(fakeClaude());
    await client.until(() => approvals.length > 0);
    expect(approvals[0]).toMatchObject({ id: "s_1", event: { type: "pending" } });
    client.send({ t: "input", data: "\u001b" });
    await client.until((c) => c.output().includes("key=[1b]"));
    await client.until(() => approvals.length > 1);
    expect(approvals).toHaveLength(2);
    expect(approvals[1]).toMatchObject({ id: "s_1", event: { type: "cleared", outcome: "desk" } });
  });

  it("raises a pending approval even for a command listed as safe in .caderorc (no auto-approval)", async () => {
    const paths = tempPaths();
    const cwd = mkdtempSync(join(tmpdir(), "cd-rc-"));
    cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, ".caderorc"), JSON.stringify({ safeCommands: ["touch spike.txt"] }));
    const approvals: Array<{ type: string }> = [];
    const server = await startServer(paths, {
      onChange: (c) => {
        if (c.type === "approval") approvals.push(c.event);
      },
    });
    const client = await TestClient.open(paths);
    client.send({ ...(fakeClaude() as object), cwd });
    await client.until(() => approvals.length > 0);
    expect(approvals[0]).toMatchObject({ type: "pending" });
    expect(server.getSession("s_1")?.pendingApproval).toBeDefined();
    expect(client.output()).not.toContain("key=[");
  });
});
