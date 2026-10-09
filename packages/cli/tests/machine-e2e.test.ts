import { mkdtempSync, rmSync } from "node:fs";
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
      // WINCH prints the pty size so the desk-first rule is observable; the loop keeps read
      // from being cut short by the trapped signal.
      args: [
        "-c",
        `trap 'echo "size=$(stty size)"' WINCH; echo agent-ready; while true; do if read -r l; then echo "phone-said=[$l]"; [ "$l" = bye ] && exit 6; fi; done`,
      ],
      cwd: "/tmp",
      env: BASH_ENV,
      cols: 100,
      rows: 30,
    });
    // The daemon has the session and no change is pending, so only the phone's request can
    // produce the state it then receives.
    await until(() => server.listSessions().length === 1, "daemon hosts the session");
    const { phone, phoneEvents } = await connectPhone();
    const before = phoneEvents.length;
    await phone.send({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} });
    await until(() => hasSession(lastState(phoneEvents.slice(before))), "state answering the request");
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
