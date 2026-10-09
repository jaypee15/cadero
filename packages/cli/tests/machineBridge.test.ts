import { afterEach, describe, expect, it } from "vitest";
import type { WireEvent } from "@cadero/protocol";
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

  it("retries the first connect with backoff and stops cleanly", async () => {
    const socket = new FakeSocket();
    socket.failConnects = 2;
    const bridge = new MachineBridge({
      label: "M",
      socket,
      source: { listSessions: () => [], getSession: () => undefined },
      retryMinMs: 20,
      retryMaxMs: 40,
    });
    await bridge.start();
    expect(socket.connects).toBe(3);
    expect(socket.states()).toHaveLength(1);
    await bridge.stop();
  });

  it("phone resize is ignored while a desk terminal is attached", async () => {
    const sessions = new Map<string, HostedSession>();
    const s = bash("s_cccccc", 'printf "ready\\n"; sleep 5');
    sessions.set(s.id, s);
    const desk = { send: () => undefined };
    s.attach(desk, 100, 30);
    const socket = new FakeSocket();
    const bridge = new MachineBridge({
      label: "M",
      socket,
      source: { listSessions: () => [...sessions.values()], getSession: (id) => sessions.get(id) },
    });
    await bridge.start();
    expect(socket.states()[0]).toMatchObject({ payload: { sessions: [{ desk_attached: true }] } });
    socket.receive({ event: "TERMINAL_RESIZE", meta: { session_id: s.id }, payload: { cols: 40, rows: 10 } });
    expect(s.remoteResize(40, 10)).toBe(false); // still desk-sized
    await bridge.stop();
  });
});
