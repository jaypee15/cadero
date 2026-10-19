import { describe, expect, it } from "vitest";
import type { DaemonMessage } from "../src/daemon/ipc.js";
import { HostedSession, type ApprovalEvent, type HostedClient } from "../src/daemon/hostedSession.js";
import type { PtySession } from "../src/pty.js";

class FakePty implements PtySession {
  pid = 4242;
  dataCb: (c: string) => void = () => undefined;
  exitCb: (c: number) => void = () => undefined;
  resizes: Array<[number, number]> = [];
  throwOnResize = false;
  onData(cb: (c: string) => void): void {
    this.dataCb = cb;
  }
  onExit(cb: (c: number) => void): void {
    this.exitCb = cb;
  }
  write(): void {}
  resize(cols: number, rows: number): void {
    if (this.throwOnResize) throw new Error("ioctl(2) failed, EBADF");
    this.resizes.push([cols, rows]);
  }
  kill(): void {}
}

function fakeSession(): { session: HostedSession; pty: FakePty } {
  const pty = new FakePty();
  const session = new HostedSession({
    id: "s_fake",
    agent: "claude",
    command: "claude",
    args: [],
    cwd: "/",
    env: {},
    cols: 80,
    rows: 24,
    spawn: () => pty,
  });
  session.start();
  return { session, pty };
}

function replayOf(session: HostedSession): string {
  const c = new RecordingClient();
  session.attach(c, 80, 24);
  const m = c.messages[0];
  return m && m.t === "attached" ? m.replay : "";
}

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

  it("attach/resize/nudge never throw when the pty resize throws (EBADF near exit)", async () => {
    const { session, pty } = fakeSession();
    pty.throwOnResize = true;
    expect(() => session.attach(new RecordingClient(), 80, 24)).not.toThrow(); // same size: nudge path
    expect(() => session.attach(new RecordingClient(), 100, 30)).not.toThrow();
    expect(() => session.resize(90, 30)).not.toThrow();
    await new Promise((r) => setTimeout(r, 120)); // the nudge timer must not throw either
    expect(session.info().attachedClients).toBe(2);
  });

  it("clears the redraw nudge timer when the agent exits", async () => {
    const { session, pty } = fakeSession();
    session.attach(new RecordingClient(), 80, 24);
    pty.exitCb(0);
    await new Promise((r) => setTimeout(r, 120));
    expect(pty.resizes).toEqual([[80, 23]]); // the restoring resize never ran
  });

  it("strips terminal queries from the replay but not from live output", () => {
    const { session, pty } = fakeSession();
    const live = new RecordingClient();
    session.attach(live, 80, 24);
    const noisy = "a\x1b[cb\x1b[>cc\x1b[>qd\x1b[>0qe\x1b[6nf\x1b[?ug\x1b[?2026$ph";
    pty.dataCb(noisy);
    expect(live.messages.at(-1)).toEqual({ t: "output", data: noisy });
    expect(replayOf(session)).toBe("abcdefgh");
  });

  it("re-establishes modes set long before the scrollback window, but not reset ones", () => {
    const { session, pty } = fakeSession();
    pty.dataCb("\x1b[?2004h\x1b[?1004h\x1b[?1049h\x1b[?1000h\x1b[?1000l\x1b[?25l\x1b[>5u");
    pty.dataCb("x".repeat(HostedSession.SCROLLBACK_LIMIT + 100));
    const replay = replayOf(session);
    expect(replay).toContain("\x1b[?2004h");
    expect(replay).toContain("\x1b[?1004h");
    expect(replay).toContain("\x1b[?1049h");
    expect(replay).toContain("\x1b[?25l");
    expect(replay).toContain("\x1b[>5u");
    expect(replay).not.toContain("\x1b[?1000h");
  });

  it("tracks mode changes split across chunks and honours later resets and kitty pops", () => {
    const { session, pty } = fakeSession();
    pty.dataCb("\x1b[?20");
    pty.dataCb("04h\x1b[>1u\x1b[>5u\x1b[<u");
    let replay = replayOf(session);
    expect(replay).toContain("\x1b[?2004h");
    expect(replay).toContain("\x1b[>1u");
    expect(replay).not.toContain("\x1b[>5u");
    pty.dataCb("\x1b[?2004l");
    replay = replayOf(session);
    expect(replay).not.toContain("\x1b[?2004h");
  });

  it("does not replay from the middle of an escape sequence after truncation", () => {
    const { session, pty } = fakeSession();
    // The tail of this CSI ("1;31m") would land at the start of the kept window.
    pty.dataCb("\x1b[1;31m" + "y".repeat(HostedSession.SCROLLBACK_LIMIT - 5));
    expect(replayOf(session).startsWith("y")).toBe(true);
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

describe("HostedSession observers", () => {
  it("delivers output and exit to observers without attaching or resizing", async () => {
    const session = bashSession('printf "hello\\n"; read l; printf "got=[%s]\\n" "$l"; exit 4');
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until((c) => c.output().includes("hello"));
    expect(observer.messages.some((m) => m.t === "attached")).toBe(false);
    expect(session.info().attachedClients).toBe(0);
    expect(session.deskAttached).toBe(false);
    session.write("x\r");
    await observer.until((c) => c.messages.some((m) => m.t === "exit"));
    expect(observer.messages.find((m) => m.t === "exit")).toEqual({ t: "exit", code: 4 });
  });

  it("applies a remote resize only while no desk terminal is attached", async () => {
    const session = bashSession('f() { printf "size=%s\\n" "$(stty size)"; }; trap f WINCH; printf "armed\\n"; while true; do sleep 0.1; done');
    session.start();
    const desk = new RecordingClient();
    session.attach(desk, 100, 30);
    await desk.until((c) => c.output().includes("armed"));
    expect(session.remoteResize(50, 20)).toBe(false); // desk wins
    session.detach(desk);
    expect(session.deskAttached).toBe(false);
    const observer = new RecordingClient();
    session.observe(observer);
    expect(session.remoteResize(50, 20)).toBe(true);
    await observer.until((c) => c.output().includes("size=20 50"));
    session.kill();
  });

  it("gives remote viewers the sanitized replay", async () => {
    const session = bashSession('printf "\\033[c early\\n"; sleep 5');
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until((c) => c.output().includes("early"));
    expect(session.remoteReplay()).toContain("early");
    expect(session.remoteReplay()).not.toContain("\u001b[c");
    session.kill();
  });
});

const FAKE_CLAUDE =
  'stty raw -echo; printf "Bash command\\n\\n  touch spike.txt\\n  Create empty spike.txt file\\n\\nDo you want to proceed?\\n\\342\\235\\257 1. Yes\\n  2. Yes, and always allow\\n  3. No\\n\\nEsc to cancel\\n"; k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " \\n")"; printf "key=[%s]\\n" "$k"; sleep 5';

function approvalSession(id: string, script: string, onApproval: (e: ApprovalEvent) => void): HostedSession {
  return new HostedSession({
    id, agent: "claude", command: "/bin/bash", args: ["-c", script], cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cols: 80, rows: 24, onApproval,
  });
}

describe("HostedSession approvals", () => {
  it("raises a pending approval and answers it with the approve key", async () => {
    const events: ApprovalEvent[] = [];
    const session = approvalSession("s_appr01", FAKE_CLAUDE, (e) => events.push(e));
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until(() => session.pendingApproval !== undefined);
    const id = session.pendingApproval!.id;
    expect(session.pendingApproval).toMatchObject({ agent: "claude", command: expect.stringContaining("touch spike.txt"), complete: true });
    expect(session.answerApproval("not-it", "APPROVE")).toBe(false);
    expect(session.answerApproval(id, "APPROVE")).toBe(true);
    await observer.until((c) => c.output().includes("key=[31]"));
    expect(events).toEqual([{ type: "pending", approval: expect.objectContaining({ id }) }, { type: "cleared", id, outcome: "approved" }]);
    session.kill();
  });

  it("desk input clears the pending approval as answered at the desk", async () => {
    const events: ApprovalEvent[] = [];
    const session = approvalSession("s_appr02", FAKE_CLAUDE, (e) => events.push(e));
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until(() => session.pendingApproval !== undefined);
    session.deskWrite("\u001b");
    await observer.until((c) => c.output().includes("key=[1b]"));
    expect(events.at(-1)).toMatchObject({ type: "cleared", outcome: "desk" });
    expect(session.pendingApproval).toBeUndefined();
    session.kill();
  });

  it("clears a pending approval as ended when the agent exits", async () => {
    const events: ApprovalEvent[] = [];
    const session = approvalSession("s_appr03", 'printf "Do you want to proceed?\\n\\342\\235\\257 1. Yes\\n  2. No\\n"; sleep 0.3; exit 0', (e) => events.push(e));
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until((c) => c.messages.some((m) => m.t === "exit"));
    expect(events.map((e) => e.type)).toEqual(["pending", "cleared"]);
    expect(events.at(-1)).toMatchObject({ outcome: "ended" });
  });
});

describe("HostedSession desk input vs terminal reports", () => {
  for (const [name, report] of [
    ["focus-in", "\u001b[I"],
    ["focus-out", "\u001b[O"],
    // Mouse motion (button bit 32) and wheel (bit 64) arrive on their own
    // whenever the pointer moves or scrolls over the terminal.
    ["SGR mouse motion", "\u001b[<35;10;5M"],
    ["SGR mouse drag", "\u001b[<32;10;5M"],
    ["SGR mouse wheel", "\u001b[<64;10;5M"],
    ["SGR mouse wheel down", "\u001b[<65;10;5M"],
    ["X10 mouse motion", "\u001b[MC!!"],
    ["X10 mouse wheel", "\u001b[M`!!"],
    ["cursor position report", "\u001b[24;80R"],
    ["DA1 reply", "\u001b[?62;4c"],
    ["DECRPM", "\u001b[?2004;2$y"],
    ["kitty reply", "\u001b[?0u"],
    ["XTVERSION", "\u001bP>|xterm(1)\u001b\\"],
    ["OSC reply", "\u001b]11;rgb:0000/0000/0000\u0007"],
  ] as const) {
    it(`${name} from the desk terminal leaves the card pending but still reaches the agent`, async () => {
      const events: ApprovalEvent[] = [];
      const session = approvalSession("s_appr04", FAKE_CLAUDE, (e) => events.push(e));
      session.start();
      const observer = new RecordingClient();
      session.observe(observer);
      await observer.until(() => session.pendingApproval !== undefined);
      session.deskWrite(report);
      expect(session.pendingApproval).toBeDefined();
      expect(events.map((e) => e.type)).toEqual(["pending"]);
      session.deskWrite("1");
      expect(session.pendingApproval).toBeUndefined();
      expect(events.at(-1)).toMatchObject({ type: "cleared", outcome: "desk" });
      // Let the agent consume its input before teardown, or the kill races the PTY write queue.
      await observer.until((c) => c.output().includes("key=["));
      await new Promise((r) => setTimeout(r, 100));
      session.kill();
    });
  }

  // A click is a person: in opencode, clicking "Allow once" answers the dialog.
  for (const [name, click] of [
    ["SGR mouse press", "\u001b[<0;10;5M"],
    ["SGR mouse release", "\u001b[<0;10;5m"],
    ["SGR right-button press", "\u001b[<2;10;5M"],
    ["X10 mouse press", "\u001b[M !!"],
    ["X10 mouse release", "\u001b[M#!!"],
  ] as const) {
    it(`${name} from the desk terminal counts as desk input and clears the card`, async () => {
      const events: ApprovalEvent[] = [];
      const session = approvalSession("s_appr06", FAKE_CLAUDE, (e) => events.push(e));
      session.start();
      const observer = new RecordingClient();
      session.observe(observer);
      await observer.until(() => session.pendingApproval !== undefined);
      session.deskWrite(click);
      expect(session.pendingApproval).toBeUndefined();
      expect(events.at(-1)).toMatchObject({ type: "cleared", outcome: "desk" });
      await new Promise((r) => setTimeout(r, 100));
      session.kill();
    });
  }

  it("a throwing detector never drops output", async () => {
    const session = approvalSession("s_appr05", 'printf "hello\\n"; sleep 5', () => undefined);
    session.start();
    (session as unknown as { watcher: { observe(): void } }).watcher.observe = () => {
      throw new Error("detector bug");
    };
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until((c) => c.output().includes("hello"));
    session.kill();
  });
});
