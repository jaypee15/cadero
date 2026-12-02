import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateSessionKey, type WireEvent } from "@cadero/protocol";
import { createServer } from "@cadero/relay/server.js";
import { createRoomStore } from "@cadero/relay/rooms.js";
import { DaemonConnection } from "../src/daemon/client.js";
import { MachineBridge } from "../src/daemon/machineBridge.js";
import { daemonPaths } from "../src/daemon/paths.js";
import { DaemonServer } from "../src/daemon/server.js";
import { CaderoSocket } from "../src/socket.js";
import { fixtureOutput } from "./fixtures/replay.js";

const redisUrl = "redis://127.0.0.1:6379";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function until(check: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

// The relay, the machine room and the key; the daemon and the phone join on demand
// so each test controls who is already on the wire when the other arrives.
async function stack() {
  const logins: Record<string, string> = { desk: "octocat", phone: "octocat", intruder: "mallory" };
  const relay = createServer({
    redisUrl,
    verifyUser: async (token) => {
      const login = logins[token];
      if (!login) throw new Error("unauthorized");
      return login;
    },
  });
  await relay.listen({ port: 0 });
  cleanups.push(() => relay.close());
  const relayUrl = `http://127.0.0.1:${(relay.server.address() as { port: number }).port}`;
  const rooms = createRoomStore(redisUrl);
  const roomId = await rooms.createMachineRoom("octocat");
  rooms.disconnect();
  const key = await generateSessionKey();

  async function startDaemon() {
    const dir = mkdtempSync(join(tmpdir(), "me-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const paths = daemonPaths(join(dir, "c"));
    let bridge: MachineBridge | undefined;
    const server = new DaemonServer({ paths, version: "0.1.0", onChange: (c) => bridge?.handleChange(c) });
    await server.listen();
    cleanups.push(() => server.close());
    const opens = { count: 0 };
    const daemonSocket = new CaderoSocket({
      relayUrl,
      roomId,
      token: "desk",
      sessionKey: key,
      sessionId: "machine",
      onOpen: () => {
        opens.count++;
        bridge?.sendState();
      },
    });
    bridge = new MachineBridge({ label: "MacBook", source: server, socket: daemonSocket });
    await bridge.start();
    cleanups.push(() => bridge!.stop());
    return { paths, server, daemonSocket, opens };
  }

  async function connectPhone() {
    const phoneEvents: WireEvent[] = [];
    const phone = new CaderoSocket({ relayUrl, roomId, token: "phone", sessionKey: key, sessionId: "phone" });
    phone.onEvent((e) => phoneEvents.push(e));
    await phone.connect();
    cleanups.push(() => phone.close());
    return { phone, phoneEvents };
  }

  return { relayUrl, roomId, key, startDaemon, connectPhone };
}

const BASH_ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

const lastState = (events: WireEvent[]) => [...events].reverse().find((e) => e.event === "MACHINE_STATE");
const terminal = (events: WireEvent[], id: string) =>
  events
    .filter((e) => e.event === "TERMINAL_DATA" && e.meta.session_id === id)
    .map((e) => (e.event === "TERMINAL_DATA" ? e.payload.chunk : ""))
    .join("");

const hasSession = (e: WireEvent | undefined, n = 1) => e?.event === "MACHINE_STATE" && e.payload.sessions.length === n;

async function createSleeper(paths: { socket: string }) {
  const desk = await DaemonConnection.connect(paths.socket);
  cleanups.push(() => desk.close());
  desk.send({
    t: "create",
    agent: "claude",
    command: "/bin/bash",
    args: ["-c", "sleep 30"],
    cwd: "/tmp",
    env: BASH_ENV,
    cols: 80,
    rows: 24,
  });
  return desk;
}

describe("machine pairing end to end", () => {
  it("phone sees daemon sessions, catches up, prompts, respects the desk, and sees the end", async () => {
    const { startDaemon, connectPhone } = await stack();
    const { paths, server } = await startDaemon();

    const desk = await DaemonConnection.connect(paths.socket);
    cleanups.push(() => desk.close());
    desk.send({
      t: "create",
      agent: "claude",
      command: "/bin/bash",
      // WINCH prints the pty size so the desk-first rule is observable. Linux bash restarts a
      // blocked read on SIGWINCH and runs the trap only once read returns, so read times out
      // every second to let a pending trap run.
      args: [
        "-c",
        `trap 'echo "size=$(stty size)"' WINCH; echo agent-ready; while true; do if read -r -t 1 l; then echo "phone-said=[$l]"; [ "$l" = bye ] && exit 6; fi; done`,
      ],
      cwd: "/tmp",
      env: BASH_ENV,
      cols: 100,
      rows: 30,
    });
    // The session is started and the desk bound in one tick, so the answer to the phone's
    // request lists it with the desk attached. If the daemon's relay join was still in flight,
    // the relay first flushes the pushes it queued (one of them lists the session before the
    // desk bound); frames arrive in order, so the latest state converges to the answer.
    await until(() => server.listSessions().length === 1, "daemon hosts the session");
    const { phone, phoneEvents } = await connectPhone();
    await phone.send({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} });
    await until(() => {
      const s = lastState(phoneEvents);
      return hasSession(s) && s?.event === "MACHINE_STATE" && s.payload.sessions[0]?.desk_attached === true;
    }, "state answering the request");
    const state = lastState(phoneEvents);
    if (state?.event !== "MACHINE_STATE") throw new Error("no state");
    const session = state.payload.sessions[0]!;
    expect(session).toMatchObject({ agent: "claude", cwd: "/tmp", title: "tmp", desk_attached: true });

    await phone.send({ event: "TERMINAL_CATCHUP_REQUEST", meta: { session_id: session.id }, payload: {} });
    await until(() => terminal(phoneEvents, session.id).includes("agent-ready"), "catch-up replay");

    // desk-first: the phone's resize is ignored while the desk is attached
    await phone.send({ event: "TERMINAL_RESIZE", meta: { session_id: session.id }, payload: { cols: 40, rows: 12 } });
    await phone.send({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: session.id }, payload: { prompt: "hello from phone" } });
    await until(() => terminal(phoneEvents, session.id).includes("phone-said=[hello from phone]"), "first prompt echoed");
    expect(terminal(phoneEvents, session.id)).not.toContain("size=12 40"); // the desk's size (30 100) holds

    desk.close(); // window closed → desk_attached flips to false in a pushed state
    await until(() => {
      const s = lastState(phoneEvents);
      return s?.event === "MACHINE_STATE" && s.payload.sessions[0]?.desk_attached === false;
    }, "desk_attached false");

    // with the desk gone the phone owns the size
    await phone.send({ event: "TERMINAL_RESIZE", meta: { session_id: session.id }, payload: { cols: 40, rows: 12 } });
    await until(() => terminal(phoneEvents, session.id).includes("size=12 40"), "phone resize applied");

    await phone.send({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: session.id }, payload: { prompt: "bye" } });
    await until(() => phoneEvents.some((e) => e.event === "SESSION_ENDED" && e.meta.session_id === session.id), "session ended");
    expect(phoneEvents.find((e) => e.event === "SESSION_ENDED")).toMatchObject({ payload: { code: 6 } });
    await until(() => hasSession(lastState(phoneEvents), 0), "empty state after end");
  }, 30000);

  it("a phone connected first converges when the daemon comes online, without asking", async () => {
    const { startDaemon, connectPhone } = await stack();
    const { phoneEvents } = await connectPhone();
    const { paths } = await startDaemon();
    await until(() => lastState(phoneEvents) !== undefined, "state pushed on daemon connect");
    await createSleeper(paths);
    await until(() => hasSession(lastState(phoneEvents)), "state pushed for the new session");
  }, 15000);

  it("re-pushes state to the phone after the daemon's relay connection drops and returns", async () => {
    const { startDaemon, connectPhone } = await stack();
    const { phoneEvents } = await connectPhone();
    const { paths, server, daemonSocket, opens } = await startDaemon();
    await until(() => opens.count === 1, "daemon socket open");
    await createSleeper(paths);
    await until(() => server.listSessions().length === 1, "daemon hosts the session");
    await until(() => hasSession(lastState(phoneEvents)), "initial state reaches the phone");

    // Closing the daemon socket's ws is the same path its staleness check takes: the
    // socket schedules its own reconnect and onOpen fires again.
    const before = phoneEvents.length;
    (daemonSocket as unknown as { ws: { close(): void } }).ws.close();
    await until(() => opens.count === 2, "daemon socket reopened");
    await until(() => hasSession(lastState(phoneEvents.slice(before))), "state re-pushed after reconnect");
  }, 20000);

  it("another account cannot join the machine room", async () => {
    const { relayUrl, roomId, key } = await stack();
    let closed: number | undefined;
    const intruder = new CaderoSocket({
      relayUrl,
      roomId,
      token: "intruder",
      sessionKey: key,
      sessionId: "x",
      onClose: (code) => {
        closed = code;
      },
    });
    cleanups.push(() => intruder.close());
    await intruder.connect().catch(() => undefined);
    await until(() => closed !== undefined, "intruder refused");
    expect(closed).toBe(4401);
  }, 15000);
});

describe("phone approvals end to end", () => {
  // Prints a real capture (claude-bash or codex-command: a complete dialog drawn at 120x40), so the approval
  // is answerable from the phone. Keys are read as hex bytes: bash's read would turn a CR into LF.
  // Reports every byte it receives, so a key that leaked to the agent cannot hide unread in the pty,
  // and clears the screen on each, as the real agent removes its dialog once answered.
  // READY, drawn below the dialog, marks that every byte of the capture has been delivered.
  const READY = "#fixture-done";
  const FAKE_AGENT = `stty raw -echo; cat "$DIALOG"; printf "\\033[38;1H${READY}"; while :; do k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " \\n")"; [ -n "$k" ] || break; printf "\\033[2J\\033[Hkey=[%s]\\r\\n" "$k"; done`;
  const keyCount = (events: WireEvent[], id: string) => terminal(events, id).split("key=[").length - 1;

  async function dialogSession(fixture: "claude-bash" | "codex-command" = "claude-bash") {
    const agent = fixture === "claude-bash" ? "claude" : "codex";
    const s = await stack();
    const daemon = await s.startDaemon();
    const desk = await DaemonConnection.connect(daemon.paths.socket);
    cleanups.push(() => desk.close());
    const dir = mkdtempSync(join(tmpdir(), "me-dialog-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dialog = join(dir, `${fixture}.out`);
    writeFileSync(dialog, fixtureOutput(fixture));
    desk.send({ t: "create", agent, command: "/bin/bash", args: ["-c", FAKE_AGENT], cwd: "/tmp", env: { ...BASH_ENV, DIALOG: dialog }, cols: 120, rows: 40 });
    await until(() => daemon.server.listSessions().length === 1, "daemon hosts the session");
    const id = daemon.server.listSessions()[0]!.id;
    await until(() => daemon.server.getSession(id)?.pendingApproval !== undefined, "dialog pending on the daemon");
    // An answer is refused while delivered output is unparsed, so let the whole capture land first.
    const hosted = daemon.server.getSession(id)!;
    await until(() => hosted.settled && hosted.remoteReplay().includes(READY), "capture parsed on the daemon");
    const { phone, phoneEvents } = await s.connectPhone();
    // The daemon's relay join can still be in flight here; the relay then flushes the
    // pushes it queued (states from before the dialog, the dialog's own APPROVAL_PENDING)
    // to this phone ahead of the answer to its request. Any of those may be what arrives
    // first, so nothing received before the card is read as the state.
    await phone.send({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} });
    await until(() => phoneEvents.some((e) => e.event === "APPROVAL_PENDING"), "approval reaches the late phone");
    const pending = phoneEvents.find((e) => e.event === "APPROVAL_PENDING");
    if (pending?.event !== "APPROVAL_PENDING") throw new Error("unreachable");
    expect(pending.meta.session_id).toBe(id);
    expect(pending.payload).toMatchObject({ agent, complete: true });
    expect(pending.payload.command).toBe("touch spike.txt");
    expect(pending.payload.prompt).toContain("touch spike.txt");
    // Asked after the card arrived, the answer is causally after the approval existed:
    // its state must list it and the card must be re-sent with it.
    const afterCard = phoneEvents.length;
    await phone.send({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} });
    await until(() => lastState(phoneEvents.slice(afterCard)) !== undefined, "state answering the request after the card");
    const state = lastState(phoneEvents.slice(afterCard));
    if (state?.event !== "MACHINE_STATE") throw new Error("no state");
    expect(state.payload.sessions[0]?.pending_approval).toMatchObject({ approval_id: pending.payload.approval_id, complete: true });
    await until(
      () => phoneEvents.slice(afterCard).some((e) => e.event === "APPROVAL_PENDING" && e.payload.approval_id === pending.payload.approval_id),
      "card re-sent with the requested state",
    );
    const sync = async () => {
      const states = () => phoneEvents.filter((e) => e.event === "MACHINE_STATE").length;
      const before = states();
      await phone.send({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} });
      await until(() => states() > before, "state round trip");
    };
    return { desk, phone, phoneEvents, id, approvalId: pending.payload.approval_id, sync };
  }

  const answer = (phone: CaderoSocket, id: string, approval_id: string, decision: "APPROVE" | "DENY") =>
    phone.send({ event: "ANSWER_APPROVAL", meta: { session_id: id }, payload: { approval_id, decision } });
  const cleared = (events: WireEvent[], outcome: string) =>
    events.some((e) => e.event === "APPROVAL_CLEARED" && e.payload.outcome === outcome);

  it("phone approves a dialog", async () => {
    const { phone, phoneEvents, id, approvalId, sync } = await dialogSession();
    await answer(phone, id, approvalId, "APPROVE");
    await until(() => terminal(phoneEvents, id).includes("key=[31]"), "agent received 1");
    await until(() => cleared(phoneEvents, "approved"), "approval cleared as approved");
    await sync();
    const state = lastState(phoneEvents);
    if (state?.event !== "MACHINE_STATE") throw new Error("no state");
    expect(state.payload.sessions[0]?.pending_approval).toBeUndefined();
  }, 30000);

  it("phone denies, and a stale answer writes nothing", async () => {
    const { phone, phoneEvents, id, approvalId, sync } = await dialogSession();
    await answer(phone, id, "not-the-pending-approval", "APPROVE");
    await sync();
    expect(keyCount(phoneEvents, id)).toBe(0);
    await answer(phone, id, approvalId, "DENY");
    await until(() => terminal(phoneEvents, id).includes("key=[1b]"), "agent received Esc");
    await until(() => cleared(phoneEvents, "denied"), "approval cleared as denied");
  }, 30000);

  it("the desk answers first; the phone's late answer is dropped", async () => {
    const { desk, phone, phoneEvents, id, approvalId, sync } = await dialogSession();
    desk.send({ t: "input", data: "1" });
    await until(() => cleared(phoneEvents, "desk"), "approval cleared by the desk");
    await until(() => terminal(phoneEvents, id).includes("key=[31]"), "agent received the desk's key");
    await answer(phone, id, approvalId, "DENY");
    await sync();
    expect(keyCount(phoneEvents, id)).toBe(1);
    expect(terminal(phoneEvents, id)).not.toContain("key=[1b]");
  }, 30000);

  it("phone approves a Codex command dialog with y", async () => {
    const { phone, phoneEvents, id, approvalId } = await dialogSession("codex-command");
    await answer(phone, id, approvalId, "APPROVE");
    await until(() => terminal(phoneEvents, id).includes("key=[79]"), "agent received y");
    await until(() => cleared(phoneEvents, "approved"), "approval cleared as approved");
    expect(keyCount(phoneEvents, id)).toBe(1);
  }, 30000);
});
