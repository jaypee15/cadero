import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { generateSessionKey, type WireEvent } from "@cadero/protocol";
import { CaderoSocket } from "../src/socket.js";
import { HostedSession } from "../src/daemon/hostedSession.js";
import { MachineBridge, type BridgeSocket } from "../src/daemon/machineBridge.js";
import type { PtySession } from "../src/pty.js";
import { fixtureOutput } from "./fixtures/replay.js";
import { BLOCKING_SCREENS, IDLE_WITH_LIST } from "./fixtures/selectionScreens.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

/** The real claude-bash capture (a Bash permission dialog drawn at 120x40), for fake agents to `cat`. */
let dialogDir = "";
let claudeBash = "";
beforeAll(() => {
  dialogDir = mkdtempSync(join(tmpdir(), "cadero-dialog-"));
  claudeBash = join(dialogDir, "claude-bash.out");
  writeFileSync(claudeBash, fixtureOutput("claude-bash"));
});
afterAll(() => rmSync(dialogDir, { recursive: true, force: true }));

/** Drawn below the dialog after the capture: every byte of it has been delivered. */
const READY = "#fixture-done";
const MARK_READY = `printf "\\033[38;1H${READY}"`;

/**
 * Waits until the whole capture is delivered and parsed and a card matching `want` is the
 * latest one: an answer then sees the dialog the desk shows, not a screen with bytes still queued.
 */
async function dialogReady(socket: FakeSocket, session: HostedSession, want: (e: WireEvent) => boolean = () => true) {
  const cards = () => socket.sent.filter((e) => e.event === "APPROVAL_PENDING" && want(e));
  await until(() => socket.terminal(session.id).includes(READY) && session.settled && cards().length > 0 && session.pendingApproval?.id === (cards().at(-1) as { payload: { approval_id: string } }).payload.approval_id);
  const pending = cards().at(-1)!;
  if (pending.event !== "APPROVAL_PENDING") throw new Error("unreachable");
  return pending;
}

/** A Claude session at the capture's size, printing what `script` prints; $DIALOG is the capture. */
function claudeSession(id: string, script: string, onApproval: ConstructorParameters<typeof HostedSession>[0]["onApproval"]): HostedSession {
  return new HostedSession({
    id, agent: "claude", command: "/bin/bash", args: ["-c", script], cwd: "/tmp",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", DIALOG: claudeBash }, cols: 120, rows: 40, onApproval,
  });
}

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
  refusalIds(sessionId: string): Array<string | undefined> {
    return this.sent.flatMap((e) => (e.event === "PROMPT_REFUSED" && e.meta.session_id === sessionId ? [e.payload.prompt_id] : []));
  }
  refusals(sessionId: string): string[] {
    return this.sent.flatMap((e) => (e.event === "PROMPT_REFUSED" && e.meta.session_id === sessionId ? [e.payload.reason] : []));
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
      // Linux bash runs a WINCH trap only once a blocked read returns, so read times out often.
      `trap 'echo "size=$(stty size)"' WINCH; echo ready; while true; do if read -r -t 1 l; then echo "got=[$l]"; fi; done`,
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
  const complete = `cat "$DIALOG"; ${MARK_READY}`;
  // Text the model printed below the dialog that imitates its question makes the dialog unprovable.
  const incomplete = `cat "$DIALOG"; printf "\\033[28;1H Do you want to proceed?"; ${MARK_READY}`;
  const agent = (print: string) =>
    `stty raw -echo; ${print}; k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " \\n")"; printf "\\033[2J\\033[Hkey=[%s]\\r\\n" "$k"; sleep 5`;

  async function setup(script: string, wantComplete = true) {
    const sessions = new Map<string, HostedSession>();
    const socket = new FakeSocket();
    let bridge!: MachineBridge;
    const id = "s_appr00";
    const session = claudeSession(id, script, (event) => bridge.handleChange({ type: "approval", id, event }));
    session.start();
    cleanups.push(() => session.kill());
    sessions.set(id, session);
    bridge = new MachineBridge({ label: "M", socket, source: { listSessions: () => [...sessions.values()], getSession: (i) => sessions.get(i) } });
    await bridge.start();
    // The planted text can arrive in a later chunk than the dialog, superseding a first complete card.
    const pending = await dialogReady(socket, session, (e) => e.event === "APPROVAL_PENDING" && e.payload.complete === wantComplete);
    return { bridge, socket, session, id, pending };
  }

  it("carries approvals to the phone and answers only the pending one", async () => {
    const { bridge, socket, session, id, pending } = await setup(agent(complete));
    expect(pending.meta.session_id).toBe(id);
    expect(pending.payload).toMatchObject({ agent: "claude", command: "touch spike.txt", complete: true });
    expect(pending.payload.prompt).toContain("Do you want to proceed?");
    const approvalId = pending.payload.approval_id;

    socket.receive({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "machine" }, payload: {} });
    const state = socket.states().at(-1)!;
    if (state.event !== "MACHINE_STATE") throw new Error("unreachable");
    expect(state.payload.sessions[0]?.pending_approval).toMatchObject({ approval_id: approvalId, complete: true });

    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: id }, payload: { prompt: "sneaky" } });
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: "a_wrong", decision: "APPROVE" } });
    await until(() => socket.refusals(id).length > 0);
    expect(socket.refusals(id)).toEqual(["approval-pending"]);
    expect(socket.terminal(id)).not.toContain("key=[");
    expect(session.pendingApproval?.id).toBe(approvalId);

    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: approvalId, decision: "DENY" } });
    await until(() => socket.terminal(id).includes("key=[1b]"));
    expect(socket.sent.filter((e) => e.event === "APPROVAL_CLEARED").at(-1)).toMatchObject({ payload: { approval_id: approvalId, outcome: "denied" } });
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
    const { bridge, socket, session, id, pending } = await setup(agent(incomplete), false);
    expect(pending.payload.complete).toBe(false);
    expect(pending.payload.prompt.split("\n")[0]).toBe("Bash command");
    const approvalId = pending.payload.approval_id;
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: approvalId, decision: "APPROVE" } });
    await new Promise((r) => setTimeout(r, 300));
    expect(socket.terminal(id)).not.toContain("key=[");
    expect(session.pendingApproval?.id).toBe(approvalId);
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: approvalId, decision: "DENY" } });
    await until(() => socket.terminal(id).includes("key=[1b]"));
    await bridge.stop();
  });

  // The phone hides its card as soon as it answers; a refused answer must bring it back.
  it("re-sends the pending card at once when the phone's answer is refused", async () => {
    const { bridge, socket, session, id, pending } = await setup(agent(incomplete), false);
    const approvalId = pending.payload.approval_id;
    const cards = () => socket.sent.filter((e) => e.event === "APPROVAL_PENDING" && e.meta.session_id === id);
    const before = cards().length;
    // Approve on an incomplete card, then an answer naming a dialog that is gone.
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: approvalId, decision: "APPROVE" } });
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: "a_stale0", decision: "DENY" } });
    await new Promise((r) => setTimeout(r, 0));
    expect(cards().slice(before)).toEqual([pending, pending]);
    expect(socket.terminal(id)).not.toContain("key=[");
    expect(session.pendingApproval?.id).toBe(approvalId);
    await bridge.stop();
  });

  it("re-sends nothing for a refused answer when no card is pending", async () => {
    const socket = new FakeSocket();
    const sessions = new Map<string, HostedSession>();
    const s = bash("s_nocard", "sleep 5");
    sessions.set(s.id, s);
    const bridge = new MachineBridge({ label: "M", socket, source: { listSessions: () => [...sessions.values()], getSession: (i) => sessions.get(i) } });
    await bridge.start();
    const sent = socket.sent.length;
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: s.id }, payload: { approval_id: "a_stale0", decision: "APPROVE" } });
    await new Promise((r) => setTimeout(r, 0));
    expect(socket.sent.slice(sent)).toEqual([]);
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
  // The first key answers the dialog, which then leaves the screen; the second is what follows it.
  const byte = 'dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " \\n"';
  const script = `stty raw -echo; cat "$DIALOG"; ${MARK_READY}; a="$(${byte})"; printf "\\033[2J\\033[H"; b="$(${byte})"; printf "got=[%s%s]\\r\\n" "$a" "$b"; sleep 5`;

  async function setup(now: () => number) {
    const sessions = new Map<string, HostedSession>();
    const socket = new FakeSocket();
    let bridge!: MachineBridge;
    const id = "s_appr01";
    const session = claudeSession(id, script, (event) => bridge.handleChange({ type: "approval", id, event }));
    session.start();
    cleanups.push(() => session.kill());
    sessions.set(id, session);
    bridge = new MachineBridge({ label: "M", socket, now, source: { listSessions: () => [...sessions.values()], getSession: (i) => sessions.get(i) } });
    await bridge.start();
    const pending = await dialogReady(socket, session);
    return { bridge, socket, session, id, pending };
  }

  it("holds phone prompts for 2000 ms after an approval clears", async () => {
    let t = 1000;
    const { bridge, socket, session, id, pending } = await setup(() => t);
    session.deskWrite("\u001b"); // answered at the desk: first byte of the agent's read
    await until(() => socket.sent.some((e) => e.event === "APPROVAL_CLEARED"));
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: id }, payload: { prompt: "" } });
    await until(() => socket.refusals(id).length > 0);
    expect(socket.refusals(id)).toEqual(["approval-just-cleared"]);
    expect(socket.terminal(id)).not.toContain("got=[");
    t += 2000;
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: id }, payload: { prompt: "" } });
    await until(() => socket.terminal(id).includes("got=[1b0d]"));
    expect(socket.refusals(id)).toEqual(["approval-just-cleared"]);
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

  it("an answered dialog the agent leaves drawn blocks phone prompts, though no card is pending", async () => {
    // This agent takes the key but never repaints: the dialog stays on screen. Its report goes
    // below the dialog so the dialog itself is untouched.
    const stays = `stty raw -echo; cat "$DIALOG"; ${MARK_READY}; while :; do k="$(${byte})"; [ -n "$k" ] || break; printf "\\033[36;1Hkey=[%s]" "$k"; done`;
    let t = 1000;
    const sessions = new Map<string, HostedSession>();
    const socket = new FakeSocket();
    let bridge!: MachineBridge;
    const id = "s_appr02";
    const session = claudeSession(id, stays, (event) => bridge.handleChange({ type: "approval", id, event }));
    session.start();
    cleanups.push(() => session.kill());
    sessions.set(id, session);
    bridge = new MachineBridge({ label: "M", socket, now: () => t, source: { listSessions: () => [...sessions.values()], getSession: (i) => sessions.get(i) } });
    await bridge.start();
    const pending = await dialogReady(socket, session);
    socket.receive({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id: pending.payload.approval_id, decision: "APPROVE" } });
    await until(() => socket.terminal(id).includes("key=[31]"));
    expect(session.pendingApproval).toBeUndefined();
    t += 5000; // well past the hold
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: id }, payload: { prompt: "x" } });
    await until(() => socket.refusals(id).length > 0);
    expect(socket.refusals(id)).toEqual(["approval-pending"]);
    expect(socket.terminal(id)).not.toContain("key=[78]");
    expect(session.dialogOnScreen).toBe(true);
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

/** A PTY the test drives by hand: output is delivered exactly when the test says. */
class ScriptedPty implements PtySession {
  pid = 4243;
  writes: string[] = [];
  private dataCb: (c: string) => void = () => undefined;
  private exitCb: (c: number) => void = () => undefined;
  onData(cb: (c: string) => void): void {
    this.dataCb = cb;
  }
  onExit(cb: (c: number) => void): void {
    this.exitCb = cb;
  }
  emit(chunk: string): void {
    this.dataCb(chunk);
  }
  exit(code: number): void {
    this.exitCb(code);
  }
  write(data: string): void {
    this.writes.push(data);
  }
  resize(): void {}
  kill(): void {
    this.exit(0);
  }
}

describe("MachineBridge phone prompts", () => {
  async function setup(agent: "claude" | "codex" = "claude") {
    const pty = new ScriptedPty();
    const sessions = new Map<string, HostedSession>();
    const socket = new FakeSocket();
    let bridge!: MachineBridge;
    const id = "s_prompt";
    const session = new HostedSession({
      id, agent, command: "fake", args: [], cwd: "/tmp", env: {}, cols: 120, rows: 40, spawn: () => pty,
      onApproval: (event) => bridge.handleChange({ type: "approval", id, event }),
    });
    session.start();
    cleanups.push(() => session.kill());
    sessions.set(id, session);
    bridge = new MachineBridge({ label: "M", socket, source: { listSessions: () => [...sessions.values()], getSession: (i) => sessions.get(i) } });
    await bridge.start();
    const prompt = (text: string, promptId?: string) =>
      socket.receive({
        event: "EXECUTE_AGENT_PROMPT",
        meta: { session_id: id },
        payload: { prompt: text, ...(promptId !== undefined ? { prompt_id: promptId } : {}) },
      });
    const refusals = () => socket.refusals(id);
    const refusalIds = () => socket.refusalIds(id);
    return { pty, session, bridge, prompt, refusals, refusalIds };
  }

  it("a prompt arriving while a dialog's bytes are delivered but not yet parsed is not written", async () => {
    const { pty, bridge, prompt, refusals } = await setup();
    pty.emit(fixtureOutput("claude-bash")); // the desk may show the dialog already
    prompt("1 then do something else"); // its "1" would answer the dialog
    await until(() => refusals().length > 0, 3000);
    expect(pty.writes).toEqual([]);
    expect(refusals()).toEqual(["approval-pending"]);
    await bridge.stop();
  });

  // Menus with no card (folder trust, plan mode, "Press enter to continue"): the prompt's Enter
  // would answer them, so they hold prompts back like a permission dialog.
  it.each(Object.entries(BLOCKING_SCREENS))("a menu with no card holds the prompt back: %s", async (_name, bytes) => {
    for (const agent of ["claude", "codex"] as const) {
      const { pty, session, bridge, prompt, refusals } = await setup(agent);
      pty.emit(bytes);
      prompt("do the next thing");
      await until(() => refusals().length > 0, 3000);
      expect(refusals()).toEqual(["approval-pending"]);
      expect(pty.writes).toEqual([]);
      expect(session.pendingApproval).toBeUndefined();
      await bridge.stop();
    }
  });

  it("an idle prompt under a numbered list in the model's prose takes the prompt", async () => {
    const { pty, bridge, prompt, refusals } = await setup();
    pty.emit(IDLE_WITH_LIST);
    prompt("do the next thing");
    await until(() => pty.writes.length > 0, 3000);
    expect(pty.writes).toEqual(["do the next thing\r"]);
    expect(refusals()).toEqual([]);
    await bridge.stop();
  });

  it("is written within the wait while the agent keeps redrawing a spinner", async () => {
    const { pty, bridge, prompt } = await setup();
    let n = 0;
    const frames = ["⠋", "⠙", "⠹", "⠸"];
    const spinner = setInterval(() => pty.emit(`\u001b[?2026h\r${frames[n++ % 4]} Working…\u001b[?2026l`), 15);
    try {
      await new Promise((r) => setTimeout(r, 100));
      prompt("next task");
      await until(() => pty.writes.length > 0, 1000);
      expect(pty.writes).toEqual(["next task\r"]);
    } finally {
      clearInterval(spinner);
    }
    await bridge.stop();
  });

  it("writes prompts in the order they arrived, even when a later one finds the screen settled first", async () => {
    const { pty, session, bridge, prompt } = await setup();
    // The first prompt's wait for a settled screen ends only when the test says so.
    let releaseFirst!: (settled: boolean) => void;
    const realWhenSettled = session.whenSettled.bind(session);
    let calls = 0;
    session.whenSettled = (timeoutMs: number) =>
      ++calls === 1 ? new Promise<boolean>((resolve) => (releaseFirst = resolve)) : realWhenSettled(timeoutMs);
    prompt("first");
    prompt("second"); // the screen is settled: nothing but the queue holds it back
    await new Promise((r) => setTimeout(r, 100));
    expect(pty.writes).toEqual([]);
    releaseFirst(true);
    await until(() => pty.writes.length === 2, 2000);
    expect(pty.writes).toEqual(["first\r", "second\r"]);
    await bridge.stop();
  });

  it("drops a prompt and tells the phone when the screen never settles within the wait", async () => {
    const { pty, bridge, prompt, refusals } = await setup();
    pty.emit("\u001b[?2026h\rWorking…"); // a synchronized update the agent never closes; no dialog
    prompt("next task");
    await until(() => refusals().length > 0, 3000);
    expect(pty.writes).toEqual([]);
    expect(refusals()).toEqual(["screen-busy"]);
    await bridge.stop();
  });

  it("keeps at most 4 prompts in line and refuses the rest with queue-full", async () => {
    const { pty, session, bridge, prompt, refusals } = await setup();
    // No prompt's wait ends until the test releases them all.
    const releases: Array<(settled: boolean) => void> = [];
    session.whenSettled = () => new Promise<boolean>((resolve) => releases.push(resolve));
    for (const text of ["p1", "p2", "p3", "p4", "p5", "p6"]) prompt(text);
    await new Promise((r) => setTimeout(r, 50));
    expect(refusals()).toEqual(["queue-full", "queue-full"]);
    expect(pty.writes).toEqual([]);
    while (pty.writes.length < 4) {
      await until(() => releases.length > 0, 1000);
      releases.shift()!(true);
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(pty.writes).toEqual(["p1\r", "p2\r", "p3\r", "p4\r"]);
    // The line drained: a new prompt is accepted again.
    prompt("p7");
    await until(() => releases.length > 0, 1000);
    releases.shift()!(true);
    await until(() => pty.writes.length === 5, 1000);
    expect(pty.writes.at(-1)).toBe("p7\r");
    expect(refusals()).toEqual(["queue-full", "queue-full"]);
    await bridge.stop();
  });

  it("echoes each refused prompt's id and never types the id", async () => {
    const { pty, session, bridge, prompt, refusals, refusalIds } = await setup();
    const releases: Array<(settled: boolean) => void> = [];
    session.whenSettled = () => new Promise<boolean>((resolve) => releases.push(resolve));
    for (const n of [1, 2, 3, 4, 5]) prompt(`p${n}`, `id_${n}`);
    prompt("p6"); // an older phone: no id
    await new Promise((r) => setTimeout(r, 50));
    expect(refusalIds()).toEqual(["id_5", undefined]);
    await until(() => releases.length > 0, 1000);
    releases.shift()!(false); // p1's wait times out
    while (pty.writes.length < 3) {
      await until(() => releases.length > 0, 1000);
      releases.shift()!(true);
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(refusals()).toEqual(["queue-full", "queue-full", "screen-busy"]);
    expect(refusalIds()).toEqual(["id_5", undefined, "id_1"]);
    expect(pty.writes).toEqual(["p2\r", "p3\r", "p4\r"]);
    expect(pty.writes.join("")).not.toContain("id_");
    await bridge.stop();
  });

  it("says nothing about a prompt whose session ended while it waited", async () => {
    const { pty, session, bridge, prompt, refusals } = await setup();
    let release!: (settled: boolean) => void;
    session.whenSettled = () => new Promise<boolean>((resolve) => (release = resolve));
    prompt("too late");
    await new Promise((r) => setTimeout(r, 20));
    bridge.handleChange({ type: "ended", id: session.id, code: 0 });
    release(false); // an exited session's screen never settles
    await new Promise((r) => setTimeout(r, 50));
    expect(refusals()).toEqual([]);
    expect(pty.writes).toEqual([]);
    await bridge.stop();
  });
});
