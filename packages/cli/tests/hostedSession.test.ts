import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DaemonMessage } from "../src/daemon/ipc.js";
import { HostedSession, type ApprovalEvent, type HostedClient } from "../src/daemon/hostedSession.js";
import type { ScreenModel } from "../src/daemon/screen.js";
import type { PtySession } from "../src/pty.js";
import { fixtureOutput } from "./fixtures/replay.js";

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

let dialogDir = "";
let claudeBash = "";
beforeAll(() => {
  dialogDir = mkdtempSync(join(tmpdir(), "cadero-dialog-"));
  claudeBash = join(dialogDir, "claude-bash.out");
  writeFileSync(claudeBash, fixtureOutput("claude-bash"));
});
afterAll(() => rmSync(dialogDir, { recursive: true, force: true }));

/**
 * A fake Claude that prints the real claude-bash capture (a Bash permission dialog at 120x40),
 * reads one key, then clears the screen as the real agent removes its dialog once answered.
 * READY, drawn below the dialog, marks that every byte of the capture has been delivered.
 */
const READY = "#fixture-done";
const FAKE_CLAUDE = `stty raw -echo; cat "$DIALOG"; printf "\\033[38;1H${READY}"; k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " \\n")"; printf "\\033[2J\\033[Hkey=[%s]\\r\\n" "$k"; sleep 5`;

function approvalSession(id: string, script: string, onApproval: (e: ApprovalEvent) => void): HostedSession {
  return new HostedSession({
    id, agent: "claude", command: "/bin/bash", args: ["-c", script], cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", DIALOG: claudeBash }, cols: 120, rows: 40, onApproval,
  });
}

/** The session's internals a test may look at or break. */
interface Internals {
  screen: ScreenModel;
  watcher: { frame(): void };
}

function internals(session: HostedSession): Internals {
  return session as unknown as Internals;
}

/** The whole capture is delivered and parsed: an answer now sees the dialog the desk shows. */
async function dialogReady(session: HostedSession, observer: RecordingClient): Promise<void> {
  await observer.until((c) => c.output().includes(READY) && session.settled && session.pendingApproval !== undefined);
}

describe("HostedSession approvals", () => {
  it("raises a pending approval from the rendered screen and answers it with the approve key", async () => {
    const events: ApprovalEvent[] = [];
    const session = approvalSession("s_appr01", FAKE_CLAUDE, (e) => events.push(e));
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await dialogReady(session, observer);
    const id = session.pendingApproval!.id;
    expect(session.pendingApproval).toMatchObject({ agent: "claude", command: "touch spike.txt", complete: true });
    expect(session.pendingApproval!.prompt.split("\n")[0]).toBe("Bash command");
    expect(session.answerApproval("not-it", "APPROVE")).toBe(false);
    expect(session.answerApproval(id, "APPROVE")).toBe(true);
    await observer.until((c) => c.output().includes("key=[31]"));
    await new Promise((r) => setTimeout(r, 100)); // the agent's repaint is analysed too
    expect(events).toEqual([{ type: "pending", approval: expect.objectContaining({ id }) }, { type: "cleared", id, outcome: "approved" }]);
    session.kill();
  });

  it("desk keystrokes are no signal; the dialog leaving the screen clears the card as answered at the desk", async () => {
    const events: ApprovalEvent[] = [];
    const session = approvalSession("s_appr02", FAKE_CLAUDE, (e) => events.push(e));
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until(() => session.pendingApproval !== undefined);
    session.deskWrite("\u001b");
    expect(session.pendingApproval).toBeDefined(); // still drawn until the agent repaints
    await observer.until((c) => c.output().includes("key=[1b]"));
    await observer.until(() => session.pendingApproval === undefined);
    expect(events.map((e) => e.type)).toEqual(["pending", "cleared"]);
    expect(events.at(-1)).toMatchObject({ type: "cleared", outcome: "desk" });
    session.kill();
  });

  it("clears a pending approval as ended when the agent exits", async () => {
    const events: ApprovalEvent[] = [];
    const session = approvalSession("s_appr03", 'cat "$DIALOG"; sleep 0.3; exit 0', (e) => events.push(e));
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until((c) => c.messages.some((m) => m.t === "exit"));
    await new Promise((r) => setTimeout(r, 50));
    expect(events.map((e) => e.type)).toEqual(["pending", "cleared"]);
    expect(events.at(-1)).toMatchObject({ outcome: "ended" });
  });
});

describe("HostedSession desk race (opencode)", () => {
  /** opencode answers whichever label is highlighted, and a desk arrow moves it before the repaint is parsed. */
  it("refuses a phone APPROVE within 250 ms of a desk keystroke; Deny and later Approves go through", async () => {
    const writes: string[] = [];
    let dataCb: (c: string) => void = () => undefined;
    const pty: PtySession = {
      pid: 4244,
      onData: (cb) => (dataCb = cb),
      onExit: () => undefined,
      write: (d) => writes.push(d),
      resize: () => undefined,
      kill: () => undefined,
    };
    let t = 1000;
    const session = new HostedSession({
      id: "s_race01", agent: "opencode", command: "opencode", args: [], cwd: "/", env: {}, cols: 120, rows: 40,
      spawn: () => pty, now: () => t,
    });
    session.start();
    // opencode-bash inputs: 0 prompt, 1 Enter, 2 Right. Before input 2, "Allow once" is highlighted.
    dataCb(fixtureOutput("opencode-bash", 2));
    await internals(session).screen.whenSettled(2000);
    const id = session.pendingApproval!.id;
    expect(session.pendingApproval!.complete).toBe(true);
    session.deskWrite("\u001b[C"); // Right: opencode moves the highlight; its repaint is not here yet
    expect(writes).toEqual(["\u001b[C"]);
    t += 249;
    expect(session.answerApproval(id, "APPROVE")).toBe(false);
    expect(writes).toEqual(["\u001b[C"]);
    t += 1;
    expect(session.answerApproval(id, "APPROVE")).toBe(true);
    expect(writes).toEqual(["\u001b[C", "\r"]);
    session.kill();
  });

  it("Deny is never held back by a desk keystroke: Esc means the same on every option", async () => {
    const writes: string[] = [];
    let dataCb: (c: string) => void = () => undefined;
    const pty: PtySession = {
      pid: 4245,
      onData: (cb) => (dataCb = cb),
      onExit: () => undefined,
      write: (d) => writes.push(d),
      resize: () => undefined,
      kill: () => undefined,
    };
    const session = new HostedSession({
      id: "s_race02", agent: "opencode", command: "opencode", args: [], cwd: "/", env: {}, cols: 120, rows: 40,
      spawn: () => pty, now: () => 1000,
    });
    session.start();
    dataCb(fixtureOutput("opencode-bash", 2));
    await internals(session).screen.whenSettled(2000);
    session.deskWrite("\u001b[C");
    expect(session.answerApproval(session.pendingApproval!.id, "DENY")).toBe(true);
    expect(writes).toEqual(["\u001b[C", "\u001b"]);
    session.kill();
  });

  /** An opencode session showing its dialog with "Allow once" highlighted, at a fixed clock. */
  async function allowOnceSession(id: string) {
    const writes: string[] = [];
    let dataCb: (c: string) => void = () => undefined;
    const pty: PtySession = {
      pid: 4246,
      onData: (cb) => (dataCb = cb),
      onExit: () => undefined,
      write: (d) => writes.push(d),
      resize: () => undefined,
      kill: () => undefined,
    };
    const session = new HostedSession({
      id, agent: "opencode", command: "opencode", args: [], cwd: "/", env: {}, cols: 120, rows: 40,
      spawn: () => pty, now: () => 1000,
    });
    session.start();
    dataCb(fixtureOutput("opencode-bash", 2));
    await internals(session).screen.whenSettled(2000);
    expect(session.pendingApproval!.complete).toBe(true);
    return { session, writes };
  }

  // What the desk terminal sends on its own while opencode has mouse tracking and focus reports on.
  it.each([
    ["focus in and out", "\u001b[I\u001b[O"],
    ["SGR mouse motion", "\u001b[<35;40;12M\u001b[<35;41;12M"],
    ["SGR wheel", "\u001b[<64;40;12M\u001b[<65;40;12M"],
    ["X10 mouse motion", "\u001b[MC(,"],
    ["a cursor position report", "\u001b[12;40R"],
    ["a DA1 reply", "\u001b[?62;22c"],
  ])("a desk chunk of only terminal reports (%s) does not hold back a phone APPROVE", async (_name, chunk) => {
    const { session, writes } = await allowOnceSession("s_race03");
    session.deskWrite(chunk);
    expect(session.answerApproval(session.pendingApproval!.id, "APPROVE")).toBe(true);
    expect(writes).toEqual([chunk, "\r"]);
    session.kill();
  });

  it.each([
    ["an arrow key", "\u001b[C"],
    ["an SGR mouse click", "\u001b[<0;40;12M\u001b[<0;40;12m"],
    ["an X10 mouse click", "\u001b[M (,"],
    ["a key after a focus report", "\u001b[Ia"],
  ])("a desk chunk with real input (%s) holds back a phone APPROVE", async (_name, chunk) => {
    const { session, writes } = await allowOnceSession("s_race04");
    session.deskWrite(chunk);
    expect(session.answerApproval(session.pendingApproval!.id, "APPROVE")).toBe(false);
    expect(writes).toEqual([chunk]);
    session.kill();
  });
});

describe("HostedSession screen", () => {
  it("analyses one frame per parsed write and none inside a synchronized update", async () => {
    const { session, pty } = fakeSession();
    let frames = 0;
    internals(session).watcher.frame = () => void frames++;
    const tick = () => new Promise((r) => setTimeout(r, 20));
    pty.dataCb("a");
    await tick();
    pty.dataCb("\u001b[?2026hb");
    await tick();
    pty.dataCb("c\u001b[?2026l");
    await tick();
    pty.dataCb("d");
    await tick();
    expect(frames).toBe(3);
  });

  it("whenSettled waits for parsed output outside a synchronized update, and gives up on timeout or exit", async () => {
    const { session, pty } = fakeSession();
    expect(session.settled).toBe(true);
    pty.dataCb("x".repeat(5000));
    expect(session.settled).toBe(false); // delivered, not parsed yet
    await expect(session.whenSettled(1000)).resolves.toBe(true);
    pty.dataCb("\u001b[?2026hspinner");
    await expect(session.whenSettled(100)).resolves.toBe(false);
    setTimeout(() => pty.dataCb("\u001b[?2026l"), 50);
    await expect(session.whenSettled(1000)).resolves.toBe(true);
    pty.dataCb("\u001b[?2026h");
    setTimeout(() => pty.exitCb(0), 50);
    await expect(session.whenSettled(1000)).resolves.toBe(false);
    expect(session.settled).toBe(false);
  });

  it("follows the PTY size and ignores sizes below one cell", () => {
    const { session } = fakeSession();
    session.resize(100, 30);
    expect(internals(session).screen.snapshot()).toMatchObject({ cols: 100, rows: 30 });
    expect(() => session.resize(0, 0)).not.toThrow();
    expect(internals(session).screen.snapshot()).toMatchObject({ cols: 100, rows: 30 });
    session.attach(new RecordingClient(), 90, 20);
    expect(internals(session).screen.snapshot()).toMatchObject({ cols: 90, rows: 20 });
  });

  it("analyses nothing after the agent exits, even output parsed late", async () => {
    const { session, pty } = fakeSession();
    let frames = 0;
    internals(session).watcher.frame = () => void frames++;
    pty.dataCb("x".repeat(5000));
    pty.exitCb(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(frames).toBe(0);
  });

  it("a throwing detector never drops output", async () => {
    const session = approvalSession("s_appr05", 'printf "hello\\n"; sleep 0.2; printf "world\\n"; sleep 5', () => undefined);
    session.start();
    internals(session).watcher.frame = () => {
      throw new Error("detector bug");
    };
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until((c) => c.output().includes("world"));
    session.kill();
  });

  it("a throwing screen never drops output", async () => {
    const session = approvalSession("s_appr06", 'printf "hello\\n"; sleep 0.2; printf "world\\n"; sleep 5', () => undefined);
    session.start();
    internals(session).screen.write = () => {
      throw new Error("screen bug");
    };
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until((c) => c.output().includes("world"));
    session.kill();
  });

  it("a throwing analysis at answer time refuses the answer instead of throwing", async () => {
    const session = approvalSession("s_appr07", FAKE_CLAUDE, () => undefined);
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await dialogReady(session, observer);
    internals(session).screen.snapshot = () => {
      throw new Error("screen bug");
    };
    expect(session.answerApproval(session.pendingApproval!.id, "APPROVE")).toBe(false);
    session.kill();
  });
});
