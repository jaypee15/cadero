import { describe, expect, it } from "vitest";
import type { DaemonMessage } from "../src/daemon/ipc.js";
import { HostedSession, type HostedClient } from "../src/daemon/hostedSession.js";

class RecordingClient implements HostedClient {
  messages: DaemonMessage[] = [];
  send(msg: DaemonMessage): void {
    this.messages.push(msg);
  }
  output(): string {
    return this.messages.map((m) => (m.t === "output" ? m.data : m.t === "attached" ? m.replay : "")).join("");
  }
  async until(predicate: (c: RecordingClient) => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!predicate(this)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout; got ${JSON.stringify(this.output())}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

function bashSession(script: string, onExit?: (code: number) => void): HostedSession {
  return new HostedSession({
    id: "s_test01",
    agent: "claude",
    command: "/bin/bash",
    args: ["-c", script],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    cols: 80,
    rows: 24,
    onExit,
  });
}

describe("HostedSession", () => {
  it("streams output to attached clients and accepts input", async () => {
    const session = bashSession('printf "ready\\n"; read line; printf "got=[%s]\\n" "$line"; sleep 5');
    session.start();
    const client = new RecordingClient();
    session.attach(client, 80, 24);
    await client.until((c) => c.output().includes("ready"));
    session.write("hi there\r");
    await client.until((c) => c.output().includes("got=[hi there]"));
    expect(session.info()).toMatchObject({ id: "s_test01", agent: "claude", attachedClients: 1 });
    expect(session.pid).toBeGreaterThan(0);
    session.kill();
  });

  it("replays recent output to a client that attaches later", async () => {
    const session = bashSession('printf "early-output\\n"; sleep 5');
    session.start();
    const first = new RecordingClient();
    session.attach(first, 80, 24);
    await first.until((c) => c.output().includes("early-output"));
    const late = new RecordingClient();
    session.attach(late, 80, 24);
    expect(late.messages[0]).toMatchObject({ t: "attached", id: "s_test01" });
    expect(late.output()).toContain("early-output");
    session.kill();
  });

  it("keeps the agent running after every client detaches", async () => {
    const session = bashSession('printf "one\\n"; sleep 0.5; printf "two\\n"; sleep 5');
    session.start();
    const client = new RecordingClient();
    session.attach(client, 80, 24);
    await client.until((c) => c.output().includes("one"));
    session.detach(client);
    expect(session.info().attachedClients).toBe(0);
    await new Promise((r) => setTimeout(r, 900));
    expect(client.output()).not.toContain("two"); // detached clients get nothing
    const back = new RecordingClient();
    session.attach(back, 80, 24);
    expect(back.output()).toContain("two"); // …but the output was kept
    session.kill();
  });

  it("tells clients the exit code and calls onExit once", async () => {
    const codes: number[] = [];
    const session = bashSession("exit 7", (code) => codes.push(code));
    const client = new RecordingClient();
    session.start();
    session.attach(client, 80, 24);
    await client.until((c) => c.messages.some((m) => m.t === "exit"));
    expect(client.messages.find((m) => m.t === "exit")).toEqual({ t: "exit", code: 7 });
    expect(codes).toEqual([7]);
  });

  it("forces a redraw (SIGWINCH) when a client attaches at the current size", async () => {
    const session = bashSession('trap "printf winch\\\\n" WINCH; printf "armed\\n"; while true; do sleep 0.1; done');
    session.start();
    const first = new RecordingClient();
    session.attach(first, 80, 24);
    await first.until((c) => c.output().includes("armed"));
    const second = new RecordingClient();
    session.attach(second, 80, 24); // same size → nudge
    await second.until((c) => c.output().includes("winch"));
    session.kill();
  });

  it("drops a client whose send throws without affecting the others or the exit path", async () => {
    const codes: number[] = [];
    const session = bashSession('printf "hello\\n"; sleep 0.5; exit 3', (code) => codes.push(code));
    session.start();
    const bad: HostedClient = {
      send() {
        throw new Error("EPIPE");
      },
    };
    const good = new RecordingClient();
    try {
      session.attach(bad, 80, 24);
      expect(session.info().attachedClients).toBe(0); // throwing on attach is never registered
      // Registered while healthy, then starts failing, as a socket closing mid-session would.
      let broken = false;
      const flaky: HostedClient = {
        send() {
          if (broken) throw new Error("EPIPE");
        },
      };
      session.attach(flaky, 80, 24);
      session.attach(good, 80, 24);
      broken = true;
      await good.until((c) => c.output().includes("hello"));
      expect(session.info().attachedClients).toBe(1);
      await good.until((c) => c.messages.some((m) => m.t === "exit"));
      expect(good.messages.find((m) => m.t === "exit")).toEqual({ t: "exit", code: 3 });
      expect(codes).toEqual([3]);
    } finally {
      session.kill();
    }
  });
});
