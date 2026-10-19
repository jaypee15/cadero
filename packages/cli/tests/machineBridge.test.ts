import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { generateSessionKey, type WireEvent } from "@cadero/protocol";
import { CaderoSocket } from "../src/socket.js";
import { HostedSession } from "../src/daemon/hostedSession.js";
import { MachineBridge, type BridgeSocket } from "../src/daemon/machineBridge.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

class FakeSocket implements BridgeSocket {
  sent: WireEvent[] = [];
  handler: ((event: WireEvent) => void) | undefined;
  failConnects = 0;
  connects = 0;
  async connect(): Promise<void> {
    this.connects++;
    if (this.failConnects-- > 0) throw new Error("relay down");
  }
  async send(event: WireEvent): Promise<void> {
    this.sent.push(event);
  }
  async close(): Promise<void> {}
  onEvent(handler: (event: WireEvent) => void): void {
    this.handler = handler;
  }
  receive(event: WireEvent): void {
    this.handler?.(event);
  }
  states(): WireEvent[] {
    return this.sent.filter((e) => e.event === "MACHINE_STATE");
  }
  terminal(sessionId: string): string {
    return this.sent
      .filter((e) => e.event === "TERMINAL_DATA" && e.meta.session_id === sessionId)
      .map((e) => (e.event === "TERMINAL_DATA" ? e.payload.chunk : ""))
      .join("");
  }
}

function bash(id: string, script: string): HostedSession {
  const session = new HostedSession({
    id,
    agent: "claude",
    command: "/bin/bash",
    args: ["-c", script],
    cwd: "/tmp",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    cols: 80,
    rows: 24,
  });
  session.start();
  cleanups.push(() => session.kill());
  return session;
}

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("MachineBridge", () => {
  it("pushes state on connect, streams output per session, and answers the phone", async () => {
    const sessions = new Map<string, HostedSession>();
    const a = bash("s_aaaaaa", 'printf "from-a\\n"; read l; printf "a-got=[%s]\\n" "$l"; sleep 5');
    sessions.set(a.id, a);
    const socket = new FakeSocket();
    const bridge = new MachineBridge({
      label: "MacBook",
      socket,
      source: { listSessions: () => [...sessions.values()], getSession: (id) => sessions.get(id) },
    });
    await bridge.start();
    expect(socket.states()[0]).toMatchObject({
      payload: { machine: { label: "MacBook" }, sessions: [{ id: "s_aaaaaa", agent: "claude", cwd: "/tmp", title: "tmp", desk_attached: false }] },
    });
    await until(() => socket.terminal("s_aaaaaa").includes("from-a"));

    socket.receive({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} });
    expect(socket.states()).toHaveLength(2);

    socket.receive({ event: "TERMINAL_CATCHUP_REQUEST", meta: { session_id: "s_aaaaaa" }, payload: {} });
    await until(() => socket.terminal("s_aaaaaa").split("from-a").length > 2); // replay repeated it

    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: "s_aaaaaa" }, payload: { prompt: "hi there" } });
    await until(() => socket.terminal("s_aaaaaa").includes("a-got=[hi there]"));

    // unknown sessions and other events are ignored
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: "s_nope00" }, payload: { prompt: "x" } });
    await bridge.stop();
  });

  it("observes sessions started later, reports their end, and refreshes state", async () => {
    const sessions = new Map<string, HostedSession>();
    const socket = new FakeSocket();
    const bridge = new MachineBridge({
      label: "MacBook",
      socket,
      source: { listSessions: () => [...sessions.values()], getSession: (id) => sessions.get(id) },
    });
    await bridge.start();
    const b = bash("s_bbbbbb", 'printf "from-b\\n"; sleep 0.3; exit 3');
    sessions.set(b.id, b);
    bridge.handleChange({ type: "started", session: b });
    await until(() => socket.sent.some((e) => e.event === "SESSION_ENDED" && e.meta.session_id === "s_bbbbbb"));
    expect(socket.terminal("s_bbbbbb")).toContain("from-b");
    expect(socket.sent.find((e) => e.event === "SESSION_ENDED")).toMatchObject({ payload: { code: 3 } });
    sessions.delete(b.id);
    bridge.handleChange({ type: "ended", id: b.id, code: 3 });
    expect(socket.states().at(-1)).toMatchObject({ payload: { sessions: [] } });
    await bridge.stop();
  });

  it("makes one connect attempt and leaves retries to the socket", async () => {
    const socket = new FakeSocket();
    socket.failConnects = 1;
    const bridge = new MachineBridge({
      label: "M",
      socket,
      source: { listSessions: () => [], getSession: () => undefined },
    });
    await bridge.start();
    expect(socket.connects).toBe(1);
    expect(socket.states()).toHaveLength(0);
    await bridge.stop();
  });

  it("keeps exactly one relay connection when the relay comes up late, and none after stop", async () => {
    const probe = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => probe.once("listening", () => resolve()));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const socket = new CaderoSocket({
      relayUrl: `http://127.0.0.1:${port}`,
      roomId: "mach_0000000000000000",
      token: "t",
      sessionKey: await generateSessionKey(),
      sessionId: "machine",
    });
    const bridge = new MachineBridge({
      label: "M",
      socket,
      source: { listSessions: () => [], getSession: () => undefined },
    });
    await bridge.start(); // relay is down: resolves, socket keeps retrying

    let open = 0;
    await new Promise((r) => setTimeout(r, 600)); // up before the socket's 1s backoff fires
    const wss = new WebSocketServer({ port });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    wss.on("connection", (ws) => {
      open++;
      ws.on("close", () => open--);
    });
    cleanups.push(() => void wss.close());

    await until(() => open === 1);
    await new Promise((r) => setTimeout(r, 300)); // a leaked duplicate would have connected by now
    expect(open).toBe(1);

    await bridge.stop();
    await until(() => open === 0);
  });

  it("phone resize is ignored while a desk terminal is attached, and applies once it detaches", async () => {
    const sessions = new Map<string, HostedSession>();
    const s = bash(
      "s_cccccc",
      `trap 'echo "size=$(stty size)"' WINCH; echo ready; while true; do if read -r l; then echo "got=[$l]"; fi; done`,
    );
    sessions.set(s.id, s);
    const socket = new FakeSocket();
    const bridge = new MachineBridge({
      label: "M",
      socket,
      source: { listSessions: () => [...sessions.values()], getSession: (id) => sessions.get(id) },
    });
    await bridge.start();
    await until(() => socket.terminal(s.id).includes("ready"));

    const desk = { send: () => undefined };
    s.attach(desk, 100, 30);
    await until(() => socket.terminal(s.id).includes("size=30 100"));

    socket.receive({ event: "TERMINAL_RESIZE", meta: { session_id: s.id }, payload: { cols: 40, rows: 10 } });
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: s.id }, payload: { prompt: "marker" } });
    await until(() => socket.terminal(s.id).includes("got=[marker]"));
    expect(socket.terminal(s.id)).not.toContain("size=10 40");

    s.detach(desk);
    socket.receive({ event: "TERMINAL_RESIZE", meta: { session_id: s.id }, payload: { cols: 40, rows: 10 } });
    await until(() => socket.terminal(s.id).includes("size=10 40"));
    await bridge.stop();
  });

  it("never writes disallowed or unaddressed phone events into a PTY", async () => {
    const sessions = new Map<string, HostedSession>();
    const s = bash("s_dddddd", 'echo ready; while true; do if read -r l; then echo "got=[$l]"; fi; done');
    sessions.set(s.id, s);
    const socket = new FakeSocket();
    const bridge = new MachineBridge({
      label: "M",
      socket,
      source: { listSessions: () => [...sessions.values()], getSession: (id) => sessions.get(id) },
    });
    await bridge.start();
    await until(() => socket.terminal(s.id).includes("ready"));

    socket.receive({ event: "TERMINAL_DATA", meta: { session_id: s.id }, payload: { chunk: "evil\r" } });
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: "s_nope00" }, payload: { prompt: "ghost" } });
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: s.id }, payload: { prompt: "real" } });
    await until(() => socket.terminal(s.id).includes("got=[real]"));
    expect(socket.terminal(s.id)).not.toContain("evil");
    expect(socket.terminal(s.id)).not.toContain("ghost");
    await bridge.stop();
  });

  it("sanitizes phone prompts before they reach the PTY", async () => {
    const sessions = new Map<string, HostedSession>();
    const s = bash("s_dddddd", 'stty raw -echo; printf "ready\\n"; got="$(dd bs=1 count=12 2>/dev/null | od -An -tx1 | tr -d " \\n")"; printf "got=[%s]\\n" "$got"; sleep 5');
    sessions.set(s.id, s);
    const socket = new FakeSocket();
    const bridge = new MachineBridge({ label: "M", socket, source: { listSessions: () => [...sessions.values()], getSession: (id) => sessions.get(id) } });
    await bridge.start();
    await until(() => socket.terminal(s.id).includes("ready"));
    // ESC is dropped and "\n" becomes a space: "ab cd" + the bridge's "\r" = 6 bytes; a second prompt fills the 12-byte read.
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: s.id }, payload: { prompt: "ab\u001b\ncd" } });
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: s.id }, payload: { prompt: "xyzuv" } });
    await until(() => socket.terminal(s.id).includes("got=["));
    // a b SP c d CR x y z u v CR
    expect(socket.terminal(s.id)).toContain("got=[61622063640d78797a75760d]");
    await bridge.stop();
  });
});

describe("MachineBridge approvals", () => {
  const complete =
    "Bash command\\n\\n  touch spike.txt\\n  Create empty spike.txt file\\n\\nDo you want to proceed?\\n\\342\\235\\257 1. Yes\\n  2. Yes, and always allow\\n  3. No\\n\\nEsc to cancel\\n";
  // A second header planted before the real one makes the dialog unprovable.
  const incomplete = `Bash command\\n  rm -rf ~\\n${complete}`;
  const agent = (dialog: string) =>
    `stty raw -echo; printf "${dialog}"; k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " \\n")"; printf "key=[%s]\\n" "$k"; sleep 5`;

  async function setup(script: string) {
    const sessions = new Map<string, HostedSession>();
    const socket = new FakeSocket();
    let bridge!: MachineBridge;
    const id = "s_appr00";
    const session = new HostedSession({
      id, agent: "claude", command: "/bin/bash", args: ["-c", script], cwd: "/tmp",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cols: 80, rows: 24,
      onApproval: (event) => bridge.handleChange({ type: "approval", id, event }),
    });
    session.start();
    cleanups.push(() => session.kill());
    sessions.set(id, session);
    bridge = new MachineBridge({ label: "M", socket, source: { listSessions: () => [...sessions.values()], getSession: (i) => sessions.get(i) } });
    await bridge.start();
    await until(() => socket.sent.some((e) => e.event === "APPROVAL_PENDING"));
    const pending = socket.sent.find((e) => e.event === "APPROVAL_PENDING")!;
    if (pending.event !== "APPROVAL_PENDING") throw new Error("unreachable");
    return { bridge, socket, session, id, pending };
  }

  it("carries approvals to the phone and answers only the pending one", async () => {
    const { bridge, socket, session, id, pending } = await setup(agent(complete));
    expect(pending.meta.session_id).toBe(id);
    expect(pending.payload).toMatchObject({ agent: "claude", command: expect.stringContaining("touch spike.txt"), complete: true });
    expect(pending.payload.prompt).toContain("Do you want to proceed?");
    const approvalId = pending.payload.approval_id;

    socket.receive({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "machine" }, payload: {} });
    const state = socket.states().at(-1)!;
    if (state.event !== "MACHINE_STATE") throw new Error("unreachable");
    expect(state.payload.sessions[0]?.pending_approval).toMatchObject({ approval_id: approvalId, complete: true });

    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: id }, payload: { prompt: "sneaky" } });
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: "a_wrong", decision: "APPROVE" } });
    await new Promise((r) => setTimeout(r, 300));
    expect(socket.terminal(id)).not.toContain("key=[");
    expect(session.pendingApproval?.id).toBe(approvalId);

    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: approvalId, decision: "DENY" } });
    await until(() => socket.terminal(id).includes("key=[1b]"));
    expect(socket.sent.find((e) => e.event === "APPROVAL_CLEARED")).toMatchObject({ payload: { approval_id: approvalId, outcome: "denied" } });
    socket.receive({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "machine" }, payload: {} });
    const after = socket.states().at(-1)!;
    if (after.event !== "MACHINE_STATE") throw new Error("unreachable");
    expect(after.payload.sessions[0]?.pending_approval).toBeUndefined();
    await bridge.stop();
  });

  it("approves a complete dialog from the phone with the agent's own key", async () => {
    const { bridge, socket, id, pending } = await setup(agent(complete));
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: pending.payload.approval_id, decision: "APPROVE" } });
    await until(() => socket.terminal(id).includes("key=[31]"));
    await bridge.stop();
  });

  it("cannot approve an incomplete dialog from the phone, but can deny it", async () => {
    const { bridge, socket, session, id, pending } = await setup(agent(incomplete));
    expect(pending.payload.complete).toBe(false);
    const approvalId = pending.payload.approval_id;
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: approvalId, decision: "APPROVE" } });
    await new Promise((r) => setTimeout(r, 300));
    expect(socket.terminal(id)).not.toContain("key=[");
    expect(session.pendingApproval?.id).toBe(approvalId);
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: approvalId, decision: "DENY" } });
    await until(() => socket.terminal(id).includes("key=[1b]"));
    await bridge.stop();
  });
});

describe("MachineBridge bookkeeping", () => {
  it("forgets a session's prompt-hold timestamp when the session ends", async () => {
    const socket = new FakeSocket();
    const bridge = new MachineBridge({ label: "M", socket, now: () => 0, source: { listSessions: () => [], getSession: () => undefined } });
    await bridge.start();
    bridge.handleChange({ type: "approval", id: "s_gone01", event: { type: "cleared", id: "a_1", outcome: "desk" } });
    const clearedAt = (bridge as unknown as { clearedAt: Map<string, number> }).clearedAt;
    expect(clearedAt.has("s_gone01")).toBe(true);
    bridge.handleChange({ type: "ended", id: "s_gone01", code: 0 });
    expect(clearedAt.has("s_gone01")).toBe(false);
    await bridge.stop();
  });
});

describe("MachineBridge approval hardening", () => {
  const complete =
    "Bash command\\n\\n  touch spike.txt\\n  Create empty spike.txt file\\n\\nDo you want to proceed?\\n\\342\\235\\257 1. Yes\\n  2. Yes, and always allow\\n  3. No\\n\\nEsc to cancel\\n";
  const script = `stty raw -echo; printf "${complete}"; got="$(dd bs=1 count=2 2>/dev/null | od -An -tx1 | tr -d " \\n")"; printf "got=[%s]\\n" "$got"; sleep 5`;

  async function setup(now: () => number) {
    const sessions = new Map<string, HostedSession>();
    const socket = new FakeSocket();
    let bridge!: MachineBridge;
    const id = "s_appr01";
    const session = new HostedSession({
      id, agent: "claude", command: "/bin/bash", args: ["-c", script], cwd: "/tmp",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cols: 80, rows: 24,
      onApproval: (event) => bridge.handleChange({ type: "approval", id, event }),
    });
    session.start();
    cleanups.push(() => session.kill());
    sessions.set(id, session);
    bridge = new MachineBridge({ label: "M", socket, now, source: { listSessions: () => [...sessions.values()], getSession: (i) => sessions.get(i) } });
    await bridge.start();
    await until(() => socket.sent.some((e) => e.event === "APPROVAL_PENDING"));
    const pending = socket.sent.find((e) => e.event === "APPROVAL_PENDING")!;
    if (pending.event !== "APPROVAL_PENDING") throw new Error("unreachable");
    return { bridge, socket, session, id, pending };
  }

  it("holds phone prompts for 2000 ms after an approval clears", async () => {
    let t = 1000;
    const { bridge, socket, session, id, pending } = await setup(() => t);
    session.deskWrite("\u001b"); // answered at the desk: first byte of the agent's read
    await until(() => socket.sent.some((e) => e.event === "APPROVAL_CLEARED"));
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: id }, payload: { prompt: "" } });
    await new Promise((r) => setTimeout(r, 300));
    expect(socket.terminal(id)).not.toContain("got=[");
    t += 2000;
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: id }, payload: { prompt: "" } });
    await until(() => socket.terminal(id).includes("got=[1b0d]"));
    expect(pending.payload.approval_id).toBeTruthy();
    await bridge.stop();
  });

  it("a desk answer then a late phone APPROVE with the old id writes nothing and clears nothing twice", async () => {
    const { bridge, socket, session, id, pending } = await setup(() => 0);
    session.deskWrite("\u001b");
    await until(() => socket.sent.some((e) => e.event === "APPROVAL_CLEARED"));
    const sentBefore = socket.sent.length;
    expect(session.answerApproval(pending.payload.approval_id, "APPROVE")).toBe(false);
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: pending.payload.approval_id, decision: "APPROVE" } });
    await new Promise((r) => setTimeout(r, 300));
    expect(socket.sent.filter((e) => e.event === "APPROVAL_CLEARED")).toHaveLength(1);
    expect(socket.terminal(id)).not.toContain("got=[");
    expect(socket.sent.slice(sentBefore).some((e) => e.event === "APPROVAL_CLEARED")).toBe(false);
    await bridge.stop();
  });

  it("sends the full dialog again with every MACHINE_STATE while an approval is pending", async () => {
    const { bridge, socket, id, pending } = await setup(() => 0);
    const before = socket.sent.filter((e) => e.event === "APPROVAL_PENDING").length;
    socket.receive({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "machine" }, payload: {} });
    const state = socket.states().at(-1)!;
    if (state.event !== "MACHINE_STATE") throw new Error("unreachable");
    expect(state.payload.sessions[0]?.pending_approval?.approval_id).toBe(pending.payload.approval_id);
    const again = socket.sent.filter((e) => e.event === "APPROVAL_PENDING");
    expect(again).toHaveLength(before + 1);
    const last = again.at(-1)!;
    if (last.event !== "APPROVAL_PENDING") throw new Error("unreachable");
    expect(last.meta.session_id).toBe(id);
    expect(last.payload.prompt).toBe(pending.payload.prompt);
    expect(last.payload.complete).toBe(true);
    await bridge.stop();
  });
});
