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

async function until(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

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

  const dir = mkdtempSync(join(tmpdir(), "me-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const paths = daemonPaths(join(dir, "c"));
  let bridge: MachineBridge | undefined;
  const server = new DaemonServer({ paths, version: "0.1.0", onChange: (c) => bridge?.handleChange(c) });
  await server.listen();
  cleanups.push(() => server.close());
  const daemonSocket = new CaderoSocket({
    relayUrl,
    roomId,
    token: "desk",
    sessionKey: key,
    sessionId: "machine",
    onOpen: () => bridge?.sendState(),
  });
  bridge = new MachineBridge({ label: "MacBook", source: server, socket: daemonSocket });
  await bridge.start();
  cleanups.push(() => bridge!.stop());

  const phoneEvents: WireEvent[] = [];
  const phone = new CaderoSocket({ relayUrl, roomId, token: "phone", sessionKey: key, sessionId: "phone" });
  phone.onEvent((e) => phoneEvents.push(e));
  await phone.connect();
  cleanups.push(() => phone.close());

  return { relayUrl, roomId, key, paths, server, phone, phoneEvents };
}

const lastState = (events: WireEvent[]) => [...events].reverse().find((e) => e.event === "MACHINE_STATE");
const terminal = (events: WireEvent[], id: string) =>
  events
    .filter((e) => e.event === "TERMINAL_DATA" && e.meta.session_id === id)
    .map((e) => (e.event === "TERMINAL_DATA" ? e.payload.chunk : ""))
    .join("");

describe("machine pairing end to end", () => {
  it("phone sees daemon sessions, catches up, prompts, respects the desk, and sees the end", async () => {
    const { paths, phone, phoneEvents } = await stack();

    const desk = await DaemonConnection.connect(paths.socket);
    cleanups.push(() => desk.close());
    desk.send({
      t: "create",
      agent: "claude",
      command: "/bin/bash",
      args: ["-c", 'printf "agent-ready\\n"; read l; printf "phone-said=[%s]\\n" "$l"; read l2; exit 6'],
      cwd: "/tmp",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      cols: 100,
      rows: 30,
    });

    await phone.send({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} });
    await until(() => {
      const state = lastState(phoneEvents);
      return state?.event === "MACHINE_STATE" && state.payload.sessions.length === 1;
    });
    const state = lastState(phoneEvents);
    if (state?.event !== "MACHINE_STATE") throw new Error("no state");
    const session = state.payload.sessions[0]!;
    expect(session).toMatchObject({ agent: "claude", cwd: "/tmp", title: "tmp", desk_attached: true });

    await phone.send({ event: "TERMINAL_CATCHUP_REQUEST", meta: { session_id: session.id }, payload: {} });
    await until(() => terminal(phoneEvents, session.id).includes("agent-ready"));

    // desk-first: the phone's resize is ignored while the desk is attached
    await phone.send({ event: "TERMINAL_RESIZE", meta: { session_id: session.id }, payload: { cols: 40, rows: 12 } });

    await phone.send({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: session.id }, payload: { prompt: "hello from phone" } });
    await until(() => terminal(phoneEvents, session.id).includes("phone-said=[hello from phone]"));

    desk.close(); // window closed → desk_attached flips to false in a pushed state
    await until(() => {
      const s = lastState(phoneEvents);
      return s?.event === "MACHINE_STATE" && s.payload.sessions[0]?.desk_attached === false;
    });

    await phone.send({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: session.id }, payload: { prompt: "bye" } });
    await until(() => phoneEvents.some((e) => e.event === "SESSION_ENDED" && e.meta.session_id === session.id));
    expect(phoneEvents.find((e) => e.event === "SESSION_ENDED")).toMatchObject({ payload: { code: 6 } });
    await until(() => {
      const s = lastState(phoneEvents);
      return s?.event === "MACHINE_STATE" && s.payload.sessions.length === 0;
    });
  }, 30000);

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
    await until(() => closed !== undefined);
    expect(closed).toBe(4401);
  }, 15000);
});
