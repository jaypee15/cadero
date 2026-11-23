import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { WireEvent } from "@cadero/protocol";
import { AgentSession, LEGACY_APPROVE_DWELL_MS, type AgentSessionOptions } from "../src/session.js";
import { PROMPT_HOLD_MS } from "../src/daemon/promptText.js";
import { ScreenModel } from "../src/daemon/screen.js";
import { fixtureOutput } from "./fixtures/replay.js";
import { BLOCKING_SCREENS, IDLE_WITH_LIST } from "./fixtures/selectionScreens.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

class FakeSocket {
  sent: WireEvent[] = [];
  handler: ((event: WireEvent) => void) | undefined;
  onEvent(handler: (event: WireEvent) => void): void {
    this.handler = handler;
  }
  async send(event: WireEvent): Promise<void> {
    this.sent.push(event);
  }
  last(): WireEvent | undefined {
    return this.sent[this.sent.length - 1];
  }
  joined(): string {
    return this.sent
      .map((e) => (e.payload as { chunk?: string }).chunk ?? "")
      .join("");
  }
  async all(count: number, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (this.sent.length < count) {
      if (Date.now() - start > timeoutMs) throw new Error("timeout waiting for events");
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  async until(pred: (events: WireEvent[]) => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!pred(this.sent)) {
      if (Date.now() - start > timeoutMs) throw new Error("timeout waiting for events");
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  closeArgs: Array<{ code?: number; reason?: string }> = [];
  async close(code?: number, reason?: string): Promise<void> {
    this.closeArgs.push({ code, reason });
  }
}

class OfflineFirstSocket {
  sent: WireEvent[] = [];
  handler: ((event: WireEvent) => void) | undefined;
  offline = true;
  dropped: string[] = [];
  onEvent(handler: (event: WireEvent) => void): void {
    this.handler = handler;
  }
  async send(event: WireEvent): Promise<void> {
    if (this.offline) {
      this.dropped.push(event.event);
      throw new Error("socket is not open; frame dropped (no offline queue)");
    }
    this.sent.push(event);
  }
  joined(): string {
    return this.sent
      .map((e) => (e.payload as { chunk?: string }).chunk ?? "")
      .join("");
  }
  async until(pred: (socket: OfflineFirstSocket) => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!pred(this)) {
      if (Date.now() - start > timeoutMs) throw new Error("timeout waiting for events");
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

function stubAgent(dir: string, body: string): string {
  const path = join(dir, "stub-agent.sh");
  writeFileSync(path, `#!/bin/bash\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("AgentSession", () => {
  it("forwards ordinary output as TERMINAL_DATA", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-sess-"));
    const agent = stubAgent(dir, 'printf "working..."');
    const socket = new FakeSocket();
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
    });
    session.start();
    await socket.all(1);
    expect(socket.sent[0].event).toBe("TERMINAL_DATA");
    session.stop();
  });

  it("writes EXECUTE_AGENT_PROMPT input into the pty", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-sess-"));
    const agent = stubAgent(dir, 'read line; printf "prompted:%s" "$line"');
    const socket = new FakeSocket();
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
    });
    session.start();
    await new Promise((r) => setTimeout(r, 300));
    socket.handler!({
      event: "EXECUTE_AGENT_PROMPT",
      meta: { session_id: "sess_1" },
      payload: { prompt: "list the src dir" },
    } as WireEvent);
    await socket.all(1);
    const chunks = socket.sent
      .map((e) => (e.payload as { chunk: string }).chunk)
      .join("");
    expect(chunks).toContain("prompted:list the src dir");
    session.stop();
  });

  it("writes phone prompts as text only: newlines and control bytes never act as keystrokes", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-sess-"));
    const agent = stubAgent(dir, 'read -r line; printf "prompted:[%s]" "$line"');
    const socket = new FakeSocket();
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
    });
    session.start();
    await new Promise((r) => setTimeout(r, 300));
    socket.handler!({
      event: "EXECUTE_AGENT_PROMPT",
      meta: { session_id: "sess_1" },
      payload: { prompt: "first\nsecond\u001bthird\u0003" },
    } as WireEvent);
    await socket.until(() => socket.joined().includes("prompted:["));
    expect(socket.joined()).toContain("prompted:[first secondthird]");
    session.stop();
  });

  it("drops frames without crashing while the socket is reconnecting", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-sess-"));
    const agent = stubAgent(dir, 'printf "one\\n"; sleep 0.4; printf "two\\n"');
    const socket = new OfflineFirstSocket();
    const errors: string[] = [];
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
      onError: (message) => errors.push(message),
    });
    session.start();
    await socket.until((s) => s.dropped.includes("TERMINAL_DATA"));
    socket.offline = false;
    await socket.until((s) => s.joined().includes("two"));
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain("TERMINAL_DATA");
    expect(errors.join("\n")).not.toContain("one\\n"); // no frame bodies in errors
    session.stop();
  });

  it("ignores RESOLVE_INTERCEPT when no intercept is pending", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-sess-"));
    const agent = stubAgent(dir, 'stty raw -echo; dd bs=1 count=1 2>/dev/null | od -An -tx1; printf "APPROVED-MARKER"');
    const socket = new FakeSocket();
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
    });
    session.start();
    await new Promise((r) => setTimeout(r, 300));
    socket.handler!({
      event: "RESOLVE_INTERCEPT",
      meta: { session_id: "sess_1" },
      payload: { decision: "APPROVE", input_payload: null },
    } as WireEvent);
    await new Promise((r) => setTimeout(r, 300));
    const chunks = socket.sent
      .map((e) => (e.payload as { chunk: string }).chunk)
      .join("");
    expect(chunks).not.toContain("APPROVED-MARKER");
    session.stop();
  });

  it("mirrors agent output to the local operator", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadence-sess-"));
    const agent = stubAgent(dir, 'printf "operator-marker"');
    const socket = new FakeSocket();
    const local: string[] = [];
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
      onLocalOutput: (chunk) => local.push(chunk),
    });
    session.start();
    await socket.until((events) => events.some((e) => (e.payload as { chunk?: string }).chunk?.includes("operator-marker")));
    expect(local.join("")).toContain("operator-marker");
    session.stop();
  }, 10000);

  it("closes the session and notifies onEnd when the agent exits", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadence-sess-"));
    const agent = stubAgent(dir, 'printf "bye"; exit 7');
    const socket = new FakeSocket();
    const ended: number[] = [];
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
      onEnd: (code) => ended.push(code),
    });
    session.start();
    await socket.until((events) => events.some((e) => e.event === "SESSION_ENDED"));
    const endedEvent = socket.sent.find((e) => e.event === "SESSION_ENDED");
    expect((endedEvent!.payload as { code: number }).code).toBe(7);
    expect(ended).toEqual([7]);
    expect(socket.closeArgs.length).toBe(1);
    session.stop();
  }, 10000);

  it("resizes the pty to the dimensions the phone sends", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadence-sess-"));
    const agent = stubAgent(dir, "sleep 0.8; stty size; sleep 2");
    const socket = new FakeSocket();
    let phoneJoined = 0;
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
      interceptReEmitMs: 50,
      onPhoneJoined: () => {
        phoneJoined += 1;
      },
    });
    session.start();
    socket.handler!({
      event: "TERMINAL_RESIZE",
      meta: { session_id: "sess_1" },
      payload: { cols: 50, rows: 24 },
    } as WireEvent);
    // stty prints "rows cols"
    await socket.until((sent) => socket.joined().includes("24 50"));
    expect(phoneJoined).toBe(1);
    session.stop();
  }, 10000);

  it("replays recent scrollback on TERMINAL_CATCHUP_REQUEST", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadence-sess-"));
    const agent = stubAgent(dir, 'printf "line-one\\nline-two\\nline-three\\n"');
    const socket = new FakeSocket();
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
    });
    session.start();
    await socket.until((sent) => sent.some((e) => e.event === "TERMINAL_DATA"));
    const framesBefore = socket.sent.filter((e) => e.event === "TERMINAL_DATA").length;
    socket.handler!({
      event: "TERMINAL_CATCHUP_REQUEST",
      meta: { session_id: "sess_1" },
      payload: {},
    } as WireEvent);
    // A NEW frame must appear after the request — the replay is not the
    // original output passing through.
    await socket.until(
      (sent) =>
        sent.filter((e) => e.event === "TERMINAL_DATA").length > framesBefore &&
        sent
          .slice(framesBefore)
          .some(
            (e) =>
              e.event === "TERMINAL_DATA" &&
              String((e.payload as { chunk?: string }).chunk).includes("line-three"),
          ),
    );
    // The replay is a response to the request, never an echo of it.
    expect(
      socket.sent.filter((e) => e.event === "TERMINAL_CATCHUP_REQUEST"),
    ).toHaveLength(0);
    session.stop();
  }, 10000);

  it("flushes a trailing partial line after a bounded delay (no newline required)", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadence-sess-"));
    const agent = stubAgent(dir, 'printf "approved without newline"; sleep 30');
    const socket = new FakeSocket();
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
    });
    session.start();
    // No newline is ever emitted and the agent keeps running; the partial
    // line must still reach the phone within ~1s.
    await socket.until(
      (sent) =>
        sent.some(
          (e) =>
            e.event === "TERMINAL_DATA" &&
            String((e.payload as { chunk?: string }).chunk).includes("newline"),
        ),
      3000,
    );
    session.stop();
  }, 10000);

  it("bounds the catch-up replay to the recent window", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadence-sess-"));
    const agent = stubAgent(
      dir,
      "for i in $(seq 1 400); do printf '%s\\n' \"$i-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"; done",
    );
    const socket = new FakeSocket();
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: socket as never,
      sessionId: "sess_1",
    });
    session.start();
    await socket.until(
      (sent) => sent.some((e) => e.event === "TERMINAL_DATA"),
      10000,
    );
    socket.handler!({
      event: "TERMINAL_CATCHUP_REQUEST",
      meta: { session_id: "sess_1" },
      payload: {},
    } as WireEvent);
    await socket.until(
      (sent) =>
        sent.filter((e) => e.event === "TERMINAL_DATA").length >= 2,
      5000,
    );
    // Every replay frame is bounded; the total forwarded output across the
    // session is far larger than the replay cap.
    const dataFrames = socket.sent.filter((e) => e.event === "TERMINAL_DATA");
    const oversized = dataFrames.filter(
      (e) => String((e.payload as { chunk?: string }).chunk).length > 20000,
    );
    expect(oversized).toHaveLength(0);
    session.stop();
  }, 15000);
});

let dialogDir: string;
beforeAll(() => {
  dialogDir = mkdtempSync(join(tmpdir(), "cadero-sess-dialogs-"));
  writeFileSync(join(dialogDir, "claude-write"), fixtureOutput("claude-write"));
  writeFileSync(join(dialogDir, "claude-bash"), fixtureOutput("claude-bash"));
  // Inputs: 0 prompt, 1 Enter, 2 Left (wraps to Reject), 3 Left: the dialog with Reject highlighted.
  writeFileSync(join(dialogDir, "opencode-reject"), fixtureOutput("opencode-bash-leftwrap", 3));
  // opencode-bash inputs: 0 prompt, 1 Enter, 2 Right, 3 Left. Before input 2 the dialog shows
  // "Allow once" highlighted; the rest moves the highlight away and back, superseding the card
  // twice while the dialog never leaves the screen.
  const allowOnce = fixtureOutput("opencode-bash", 2);
  const movedAway = fixtureOutput("opencode-bash", 3);
  writeFileSync(join(dialogDir, "opencode-first"), allowOnce);
  writeFileSync(join(dialogDir, "opencode-away"), movedAway.slice(allowOnce.length));
  writeFileSync(join(dialogDir, "opencode-back"), fixtureOutput("opencode-bash").slice(movedAway.length));
  for (const [name, bytes] of Object.entries(BLOCKING_SCREENS)) writeFileSync(join(dialogDir, name), bytes);
  writeFileSync(join(dialogDir, "idle-with-list"), IDLE_WITH_LIST);
});
afterAll(() => rmSync(dialogDir, { recursive: true, force: true }));

/** An invisible title change after the capture: every byte of the dialog has been delivered. */
const READY = "\u001b]0;fixture-done\u0007";

/**
 * A fake agent that prints a real capture of its permission dialog (at 120x40), reads one key in
 * raw mode, then resets the screen as the real agent removes its dialog once answered.
 */
function fakeAgent(dialog: string, after = "sleep 5"): string {
  return (
    `stty raw -echo; cat "${join(dialogDir, dialog)}"; printf '\\033]0;fixture-done\\007'; ` +
    `k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d ' \\n')"; printf '\\033ckey=[%s]\\r\\n' "$k"; ${after}`
  );
}

/**
 * Like fakeAgent, but after `seconds` the opencode dialog is replaced twice: the highlight moves
 * away from "Allow once" and, a moment later, back. Each change is a new card.
 */
function swappingAgent(seconds: number): string {
  return (
    `stty raw -echo; cat "${join(dialogDir, "opencode-first")}"; sleep ${seconds}; ` +
    `cat "${join(dialogDir, "opencode-away")}"; sleep 0.3; cat "${join(dialogDir, "opencode-back")}"; ` +
    `printf '\\033]0;fixture-done\\007'; ` +
    `k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d ' \\n')"; printf '\\033ckey=[%s]\\r\\n' "$k"; sleep 5`
  );
}

/** The session's internals a test may look at or break. */
interface Internals {
  screen: ScreenModel;
  pty: { kill(): void };
}

function internals(session: AgentSession): Internals {
  return session as unknown as Internals;
}

function dialogSession(
  agent: AgentSessionOptions["agent"],
  script: string,
  socket: FakeSocket,
  extra: Partial<AgentSessionOptions> = {},
): AgentSession {
  return new AgentSession({
    agent,
    command: "/bin/bash",
    args: ["-c", script],
    cwd: process.cwd(),
    cols: 120,
    rows: 40,
    socket: socket as never,
    sessionId: "sess_1",
    ...extra,
  });
}

interface Intercept {
  agent: string;
  reason: string;
  command: string;
  approval_id?: string;
  complete?: boolean;
}

function intercepts(socket: FakeSocket): Intercept[] {
  return socket.sent.filter((e) => e.event === "INTERCEPT_REQUIRED").map((e) => e.payload as Intercept);
}

/**
 * The phone's answer. By default it names the last intercept it was sent, as current phones do;
 * `approval_id: undefined` is an older phone that names none.
 */
function resolve(
  socket: FakeSocket,
  decision: "APPROVE" | "DENY",
  opts: { input_payload?: string | null; approval_id?: string } = { approval_id: intercepts(socket).at(-1)?.approval_id },
): void {
  const { input_payload = null, approval_id } = opts;
  socket.handler!({
    event: "RESOLVE_INTERCEPT",
    meta: { session_id: "sess_1" },
    payload: { decision, input_payload, ...(approval_id === undefined ? {} : { approval_id }) },
  } as WireEvent);
}

function prompt(socket: FakeSocket, text: string): void {
  socket.handler!({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: "sess_1" }, payload: { prompt: text } } as WireEvent);
}

/** The whole capture is delivered and parsed, and the phone was told: an answer now sees the dialog the desk shows. */
async function dialogReady(session: AgentSession, socket: FakeSocket): Promise<void> {
  await socket.until(() => socket.joined().includes(READY) && internals(session).screen.settled() && intercepts(socket).length > 0);
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("AgentSession approvals from the rendered screen", () => {
  it("claude-write: raises INTERCEPT_REQUIRED with the dialog's headline; APPROVE writes its key, never input_payload", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent("claude-write"), socket);
    session.start();
    await dialogReady(session, socket);
    expect(intercepts(socket).at(-1)).toEqual({
      agent: "claude",
      reason: "EXECUTE_COMMAND",
      command: "Create a.txt",
      approval_id: expect.any(String),
      complete: true,
    });
    resolve(socket, "APPROVE", { input_payload: "n\r", approval_id: intercepts(socket).at(-1)!.approval_id });
    await socket.until(() => socket.joined().includes("key=["));
    expect(socket.joined()).toContain("key=[31]");
    session.stop();
  }, 10000);

  it("claude-bash: DENY writes Esc", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent("claude-bash"), socket);
    session.start();
    await dialogReady(session, socket);
    expect(intercepts(socket).at(-1)?.command).toBe("touch spike.txt");
    resolve(socket, "DENY");
    await socket.until(() => socket.joined().includes("key=["));
    expect(socket.joined()).toContain("key=[1b]");
    session.stop();
  }, 10000);

  it("opencode with Reject highlighted: APPROVE writes nothing; DENY still writes Esc", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("opencode", fakeAgent("opencode-reject"), socket);
    session.start();
    await dialogReady(session, socket);
    expect(intercepts(socket).at(-1)).toMatchObject({ agent: "opencode", command: "touch spike.txt" });
    resolve(socket, "APPROVE");
    await pause(300);
    expect(socket.joined()).not.toContain("key=[");
    resolve(socket, "DENY");
    await socket.until(() => socket.joined().includes("key=["));
    expect(socket.joined()).toContain("key=[1b]");
    session.stop();
  }, 10000);

  it("ignores APPROVE while delivered output is not yet on the screen; the dialog stays answerable", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent("claude-bash"), socket);
    session.start();
    await dialogReady(session, socket);
    const screen = internals(session).screen;
    const idle = screen.idle.bind(screen);
    screen.idle = () => false;
    resolve(socket, "APPROVE");
    await pause(300);
    expect(socket.joined()).not.toContain("key=[");
    screen.idle = idle;
    resolve(socket, "APPROVE");
    await socket.until(() => socket.joined().includes("key=["));
    expect(socket.joined()).toContain("key=[31]");
    session.stop();
  }, 10000);

  it("ignores APPROVE when the screen no longer shows the dialog the phone was sent", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent("claude-bash"), socket);
    session.start();
    await dialogReady(session, socket);
    const blank = new ScreenModel(120, 40);
    internals(session).screen.snapshot = () => blank.snapshot();
    resolve(socket, "APPROVE");
    await pause(300);
    expect(socket.joined()).not.toContain("key=[");
    blank.dispose();
    session.stop();
  }, 10000);

  it("a hand-written prompt is not an agent dialog", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", 'printf "rm -rf ./dist\\nDo you want to proceed? [y/N]"; sleep 5', socket);
    session.start();
    await socket.until(() => socket.joined().includes("[y/N]"));
    await pause(300);
    expect(intercepts(socket)).toEqual([]);
    session.stop();
  }, 10000);

  it("stops re-emitting and lets the timeout lapse once the dialog leaves the screen", async () => {
    const socket = new FakeSocket();
    (socket as { close?: () => void }).close = vi.fn();
    const session = dialogSession(
      "claude",
      `cat "${join(dialogDir, "claude-bash")}"; sleep 0.5; printf '\\033cagent-moved-on\\r\\n'; sleep 5`,
      socket,
      { interceptReEmitMs: 50, interceptTimeoutMs: 1200 },
    );
    session.start();
    await socket.until(() => intercepts(socket).length >= 2);
    await socket.until(() => socket.joined().includes("agent-moved-on"));
    await pause(100);
    const count = intercepts(socket).length;
    await pause(1500);
    expect(intercepts(socket).length).toBe(count);
    expect(socket.joined()).not.toContain("timed out");
    session.stop();
  }, 10000);

  it("denies and tears down when the intercept times out", async () => {
    const socket = new FakeSocket();
    (socket as { close?: () => void }).close = vi.fn();
    const session = dialogSession("claude", fakeAgent("claude-bash"), socket, { interceptTimeoutMs: 400 });
    session.start();
    await socket.until(() => socket.joined().includes("intercept timed out"));
    expect(intercepts(socket).length).toBeGreaterThan(0);
    const notice = socket.sent.find((e) => (e.payload as { chunk?: string }).chunk?.includes("timed out"));
    expect(notice!.event).toBe("TERMINAL_DATA");
    expect((socket as unknown as { close: ReturnType<typeof vi.fn> }).close).toHaveBeenCalled();
    session.stop();
  }, 10000);

  it("does not time out an intercept that is resolved in time", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent("claude-bash"), socket, { interceptTimeoutMs: 1000 });
    session.start();
    await dialogReady(session, socket);
    resolve(socket, "APPROVE");
    await socket.until(() => socket.joined().includes("key=[31]"));
    await pause(1300);
    expect(socket.joined()).not.toContain("timed out");
    session.stop();
  }, 10000);

  it("re-emits INTERCEPT_REQUIRED while pending so a late-joining phone sees it, and stops once resolved", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent("claude-bash"), socket, { interceptReEmitMs: 50 });
    session.start();
    await dialogReady(session, socket);
    const first = intercepts(socket).length;
    await socket.until(() => intercepts(socket).length >= first + 2);
    expect(intercepts(socket).slice(first).every((p) => p.command === "touch spike.txt")).toBe(true);
    resolve(socket, "APPROVE");
    await socket.until(() => socket.joined().includes("key=[31]"));
    const count = intercepts(socket).length;
    await pause(300);
    expect(intercepts(socket).length).toBe(count);
    session.stop();
  }, 10000);
});

describe("AgentSession answers name the dialog they answer", () => {
  it("an answer naming another dialog writes nothing; naming the one on screen writes its key", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent("claude-bash"), socket);
    session.start();
    await dialogReady(session, socket);
    resolve(socket, "APPROVE", { approval_id: "a_stale" });
    resolve(socket, "DENY", { approval_id: "a_stale" });
    await pause(300);
    expect(socket.joined()).not.toContain("key=[");
    resolve(socket, "APPROVE");
    await socket.until(() => socket.joined().includes("key=["));
    expect(socket.joined()).toContain("key=[31]");
    session.stop();
  }, 10000);

  it("an older phone's APPROVE is refused right after the dialog was replaced, and written once it has been shown long enough", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("opencode", swappingAgent(0.5), socket);
    session.start();
    await socket.until(() => intercepts(socket).length > 0);
    const first = intercepts(socket)[0].approval_id;
    await dialogReady(session, socket);
    const current = intercepts(socket).at(-1)!;
    expect(current.approval_id).not.toBe(first);
    expect(current.complete).toBe(true);
    const shownAt = Date.now();
    // The tap was aimed at the dialog that was just replaced.
    resolve(socket, "APPROVE", { approval_id: undefined });
    await pause(300);
    expect(socket.joined()).not.toContain("key=[");
    await pause(Math.max(0, LEGACY_APPROVE_DWELL_MS + 100 - (Date.now() - shownAt)));
    resolve(socket, "APPROVE", { approval_id: undefined });
    await socket.until(() => socket.joined().includes("key=["));
    expect(socket.joined()).toContain("key=[0d]");
    session.stop();
  }, 10000);

  it("an older phone may always deny", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent("claude-bash"), socket);
    session.start();
    await dialogReady(session, socket);
    resolve(socket, "DENY", { approval_id: undefined });
    await socket.until(() => socket.joined().includes("key=["));
    expect(socket.joined()).toContain("key=[1b]");
    session.stop();
  }, 10000);

  it("a superseding dialog keeps the original denial deadline", async () => {
    const socket = new FakeSocket();
    (socket as { close?: () => void }).close = vi.fn();
    const session = dialogSession("opencode", swappingAgent(1.2), socket, { interceptTimeoutMs: 2000 });
    session.start();
    await socket.until(() => intercepts(socket).length > 0);
    const raisedAt = Date.now();
    const first = intercepts(socket)[0].approval_id;
    await socket.until(() => socket.joined().includes("intercept timed out"), 6000);
    const elapsed = Date.now() - raisedAt;
    // Superseded about 1.2 s and 1.5 s in; a reset deadline would have fired about 3.5 s after the first.
    expect(intercepts(socket).some((i) => i.approval_id !== first)).toBe(true);
    // The deadline fires about 2 s in; a reset one about 3.5 s in. The bound leaves room for a slow machine.
    expect(elapsed).toBeLessThan(3200);
    session.stop();
  }, 10000);
});

describe("AgentSession phone prompts", () => {
  it("holds back a phone prompt right after a dialog closes", async () => {
    const socket = new FakeSocket();
    const reader = `stty sane; while read -r line; do printf 'prompted:[%s]\\n' "$line"; done`;
    const session = dialogSession("claude", fakeAgent("claude-bash", reader), socket);
    session.start();
    await dialogReady(session, socket);
    resolve(socket, "APPROVE");
    await socket.until(() => socket.joined().includes("key=[31]"));
    prompt(socket, "too-soon");
    await pause(PROMPT_HOLD_MS + 200);
    expect(socket.joined()).not.toContain("prompted:[too-soon]");
    prompt(socket, "later");
    await socket.until(() => socket.joined().includes("prompted:[later]"));
    expect(socket.joined()).not.toContain("prompted:[too-soon]");
    session.stop();
  }, 10000);

  it("refuses a phone prompt while a dialog is on screen", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent("claude-bash"), socket);
    session.start();
    await dialogReady(session, socket);
    prompt(socket, "yes");
    await pause(400);
    expect(socket.joined()).not.toContain("key=[");
    session.stop();
  }, 10000);

  // Menus with no card (folder trust, plan mode, "Press enter to continue"): the prompt's Enter
  // would answer them, so they hold prompts back like a permission dialog.
  it.each(Object.keys(BLOCKING_SCREENS))("drops a phone prompt while a menu with no card is on screen: %s", async (name) => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent(name), socket);
    session.start();
    await socket.until(() => socket.joined().includes(READY) && internals(session).screen.settled());
    prompt(socket, "do the next thing");
    await pause(600);
    expect(socket.joined()).not.toContain("key=[");
    expect(intercepts(socket)).toEqual([]);
    session.stop();
  }, 10000);

  it("types a phone prompt at an idle prompt under a numbered list in the model's prose", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", fakeAgent("idle-with-list"), socket);
    session.start();
    await socket.until(() => socket.joined().includes(READY) && internals(session).screen.settled());
    prompt(socket, "do the next thing");
    await socket.until(() => socket.joined().includes("key=["));
    expect(socket.joined()).toContain("key=[64]"); // "d", the prompt's first byte
    session.stop();
  }, 10000);

  it("drops a phone prompt when the screen does not settle", async () => {
    const socket = new FakeSocket();
    // The agent opens a synchronized update and never closes it: the screen is mid-frame.
    const session = dialogSession("claude", `printf '\\033[?2026hrepainting'; read -r line; printf 'prompted:[%s]' "$line"; sleep 5`, socket);
    session.start();
    await socket.until(() => socket.joined().includes("repainting"));
    prompt(socket, "hello");
    await pause(1500);
    expect(socket.joined()).not.toContain("prompted:");
    session.stop();
  }, 10000);

  it("delivers phone prompts one at a time, in arrival order", async () => {
    const socket = new FakeSocket();
    const session = dialogSession("claude", `read -r a; read -r b; printf 'got:[%s][%s]' "$a" "$b"; sleep 5`, socket);
    session.start();
    await pause(300);
    prompt(socket, "first");
    prompt(socket, "second");
    await socket.until(() => socket.joined().includes("got:["));
    expect(socket.joined()).toContain("got:[first][second]");
    session.stop();
  }, 10000);

  it("keeps at most 4 prompts in line and drops the rest without a word", async () => {
    const socket = new FakeSocket();
    const reader = `stty sane; while read -r line; do printf 'prompted:[%s]\\n' "$line"; done`;
    const session = dialogSession("claude", reader, socket);
    session.start();
    await pause(300);
    const screen = internals(session).screen;
    // No prompt's wait ends until the test releases it.
    const releases: Array<(settled: boolean) => void> = [];
    screen.whenSettled = () => new Promise<boolean>((resolve) => releases.push(resolve));
    const sentBefore = socket.sent.length;
    for (const text of ["p1", "p2", "p3", "p4", "p5", "p6"]) prompt(socket, text);
    for (const n of [1, 2, 3, 4]) {
      await socket.until(() => releases.length > 0);
      await socket.until(() => screen.settled());
      releases.shift()!(true);
      await socket.until(() => socket.joined().includes(`prompted:[p${n}]`));
    }
    await pause(100);
    expect(releases).toEqual([]);
    expect(socket.joined()).not.toContain("prompted:[p5]");
    expect(socket.joined()).not.toContain("prompted:[p6]");
    // The legacy protocol has no refusal event: only terminal output went to the phone.
    expect(socket.sent.slice(sentBefore).every((e) => e.event === "TERMINAL_DATA")).toBe(true);
    // The line drained: a new prompt is accepted again.
    prompt(socket, "p7");
    await socket.until(() => releases.length > 0);
    await socket.until(() => screen.settled());
    releases.shift()!(true);
    await socket.until(() => socket.joined().includes("prompted:[p7]"));
    session.stop();
  }, 10000);

  it.each(["stop", "exit"] as const)("drops prompts waiting behind an unsettled screen once the session ends (%s)", async (end) => {
    const socket = new FakeSocket();
    const reader = `stty sane; while read -r line; do printf 'prompted:[%s]\\n' "$line"; done`;
    const session = dialogSession("claude", reader, socket);
    session.start();
    await pause(300);
    const screen = internals(session).screen;
    // Every prompt's wait for the screen to settle is held until the test releases it.
    const releases: Array<(settled: boolean) => void> = [];
    screen.whenSettled = () => new Promise<boolean>((resolve) => releases.push(resolve));
    for (const text of ["p1", "p2", "p3", "p4"]) prompt(socket, text);
    await socket.until(() => releases.length === 1);
    if (end === "stop") {
      session.stop();
    } else {
      // The agent exits on its own: no line reaches it, its EOF ends the reader loop.
      internals(session).pty.kill();
      await socket.until((sent) => sent.some((e) => e.event === "SESSION_ENDED"));
    }
    // The prompt being delivered finds the session gone; the ones behind it never wait at all.
    releases.shift()!(true);
    await pause(200);
    expect(releases).toEqual([]);
    // A prompt arriving afterwards is ignored outright.
    prompt(socket, "p5");
    await pause(100);
    expect(releases).toEqual([]);
    expect(socket.joined()).not.toContain("prompted:");
  }, 10000);
});
