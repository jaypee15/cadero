// packages/mobile/tests/machineStore.test.ts
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocketImpl from "ws";
import { exportSessionKey, generateSessionKey, type WireEvent } from "@cadero/protocol";
import { createServer } from "@cadero/relay/server.js";
import { createRoomStore } from "@cadero/relay/rooms.js";
import { MobileSocket, type MobileSocketOptions } from "../src/realtime/socket";
import { createMachineStore, type MachineStore } from "../src/state/machineStore";
import { createMemoryMachineStorage } from "../src/state/machineStorage";
import type { SocketLike } from "../src/state/sessionStore";

const redisUrl = "redis://127.0.0.1:6379";
const SESSION = "s_ab12cd";

const WS = WebSocketImpl as unknown as typeof WebSocket;

function realFactory() {
  return (opts: MobileSocketOptions): SocketLike => new MobileSocket({ ...opts, WebSocketImpl: WS });
}

async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function spinRelay(): Promise<string> {
  // The machine room admits only its owner's login; "intruder" is someone else.
  const app = createServer({
    redisUrl,
    verifyUser: async (token: string) => (token === "intruder" ? "mallory" : "phone"),
  });
  await app.listen({ port: 0 });
  cleanups.push(() => app.close());
  return `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
}

async function machineRoom(): Promise<string> {
  const rooms = createRoomStore(redisUrl);
  const roomId = await rooms.createMachineRoom("phone");
  rooms.disconnect();
  return roomId;
}

// A MobileSocket in the same room plays the daemon: it records what the phone
// sends and publishes encrypted frames the store must decrypt.
function daemonPeer(relayUrl: string, roomId: string, sessionKey: CryptoKey) {
  const received: WireEvent[] = [];
  const socket = new MobileSocket({
    relayUrl,
    roomId,
    token: "daemon",
    sessionKey,
    WebSocketImpl: WS,
    onEvent: (event) => {
      received.push(event);
    },
    onGap: () => {},
    onClosed: () => {},
  });
  cleanups.push(() => socket.close());
  return {
    received,
    connect: () => socket.connect(),
    send: (event: WireEvent) => socket.send(event),
    sent: (name: string) => received.filter((e) => e.event === name),
  };
}

function stateEvent(ids: string[], label = "MacBook"): WireEvent {
  return {
    event: "MACHINE_STATE",
    meta: { session_id: "daemon" },
    payload: {
      machine: { label },
      sessions: ids.map((id) => ({
        id,
        agent: "claude" as const,
        cwd: "/work/cadence",
        title: id === SESSION ? "cadence" : id,
        started_at: 1000,
        desk_attached: false,
      })),
    },
  };
}

function termData(sessionId: string, chunk: string): WireEvent {
  return { event: "TERMINAL_DATA", meta: { session_id: sessionId }, payload: { chunk } };
}

async function setup(extra: { offlineAfterMs?: number; reconnectMs?: number } = {}) {
  const relayUrl = await spinRelay();
  const roomId = await machineRoom();
  const key = await generateSessionKey();
  const rawKey = await exportSessionKey(key);
  const peer = daemonPeer(relayUrl, roomId, key);
  const storage = createMemoryMachineStorage();
  const store = createMachineStore({
    socketFactory: realFactory(),
    storage,
    offlineAfterMs: 300,
    ...extra,
  });
  const pairing = { relay: relayUrl, room: roomId, key: rawKey, label: "MacBook" };
  return { relayUrl, roomId, key, rawKey, peer, storage, store, pairing };
}

function machine(store: MachineStore, roomId: string) {
  return store.getSnapshot().machines.find((m) => m.roomId === roomId)!;
}

async function online(env: Awaited<ReturnType<typeof setup>>, ids: string[] = [SESSION]) {
  await env.peer.connect();
  await env.store.addMachine(env.pairing, "token");
  await until(() => env.peer.sent("MACHINE_STATE_REQUEST").length > 0, "state request");
  await env.peer.send(stateEvent(ids));
  await until(() => machine(env.store, env.roomId).phase === "online", "online");
  cleanups.push(() => env.store.removeMachine(env.roomId));
}

describe("createMachineStore (real relay, machine room)", () => {
  it("connects, requests state, and goes online with the daemon's sessions", async () => {
    const env = await setup();
    await online(env);
    expect(machine(env.store, env.roomId)).toMatchObject({
      label: "MacBook",
      phase: "online",
      sessions: [{ id: SESSION, title: "cadence", ended: false }],
    });
  });

  it("goes offline when no daemon answers, and online when it does", async () => {
    const env = await setup();
    await env.store.addMachine(env.pairing, "token");
    cleanups.push(() => env.store.removeMachine(env.roomId));
    await until(() => machine(env.store, env.roomId).phase === "offline", "offline");
    await env.peer.connect();
    await env.peer.send(stateEvent([SESSION]));
    await until(() => machine(env.store, env.roomId).phase === "online", "online");
    expect(machine(env.store, env.roomId).sessions).toHaveLength(1);
  });

  it("activating a session clears its view and asks for resize and catch-up", async () => {
    const env = await setup();
    await online(env, [SESSION, "s_other1"]);
    const written: string[] = [];
    let cleared = 0;
    env.store.setSink({ write: (chunk) => written.push(chunk), clear: () => (cleared += 1) });
    env.store.setTermDims({ cols: 40, rows: 20 });
    env.store.setActive({ roomId: env.roomId, sessionId: SESSION });

    await until(() => env.peer.sent("TERMINAL_CATCHUP_REQUEST").length > 0, "catch-up request");
    expect(cleared).toBe(1);
    const resize = env.peer.sent("TERMINAL_RESIZE")[0]!;
    expect(resize.payload).toEqual({ cols: 40, rows: 20 });
    expect(resize.meta.session_id).toBe(SESSION);
    expect(env.peer.sent("TERMINAL_CATCHUP_REQUEST")[0]!.meta.session_id).toBe(SESSION);

    await env.peer.send(termData("s_other1", "elsewhere"));
    await env.peer.send(termData(SESSION, "hello"));
    await until(() => written.includes("hello"), "terminal data on the sink");
    expect(written).toEqual(["hello"]);
    const sessions = machine(env.store, env.roomId).sessions;
    expect(sessions.find((s) => s.id === SESSION)!.terminal).toBe("hello");
    // Background sessions still buffer, but never reach the sink.
    expect(sessions.find((s) => s.id === "s_other1")!.terminal).toBe("elsewhere");
  });

  it("routes prompts to the active session only", async () => {
    const env = await setup();
    await online(env);
    env.store.setActive({ roomId: env.roomId, sessionId: SESSION });
    await env.store.sendPrompt("fix it");
    await until(() => env.peer.sent("EXECUTE_AGENT_PROMPT").length > 0, "prompt");
    const prompt = env.peer.sent("EXECUTE_AGENT_PROMPT")[0]!;
    expect(prompt.payload).toEqual({ prompt: "fix it" });
    expect(prompt.meta.session_id).toBe(SESSION);

    await env.peer.send({
      event: "SESSION_ENDED",
      meta: { session_id: SESSION },
      payload: { code: 0, reason: "agent exited" },
    });
    await until(() => machine(env.store, env.roomId).sessions[0]!.ended, "session ended");
    expect(machine(env.store, env.roomId).sessions[0]!.endedReason).toBe("agent exited");
    await env.store.sendPrompt("too late");
    // Give a wrongly-sent prompt time to cross the relay before asserting none did.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(env.peer.sent("EXECUTE_AGENT_PROMPT")).toHaveLength(1);
  });

  it("marks sessions missing from a newer state as ended", async () => {
    const env = await setup();
    await online(env, ["s_1", "s_2"]);
    await env.peer.send(stateEvent(["s_2"]));
    await until(() => machine(env.store, env.roomId).sessions.find((s) => s.id === "s_1")!.ended, "s_1 ended");
    const sessions = machine(env.store, env.roomId).sessions;
    expect(sessions.find((s) => s.id === "s_1")).toMatchObject({ ended: true, endedReason: "session ended" });
    expect(sessions.find((s) => s.id === "s_2")).toMatchObject({ ended: false });
  });

  it("persists machines, restores them, and lists them signed-out without a token", async () => {
    const env = await setup();
    await online(env);
    expect(await env.storage.load()).toMatchObject([{ roomId: env.roomId, label: "MacBook", key: env.rawKey }]);

    const spy = vi.fn(realFactory());
    const signedOut = createMachineStore({ socketFactory: spy, storage: env.storage, offlineAfterMs: 300 });
    await signedOut.restore(null);
    expect(signedOut.getSnapshot().machines).toMatchObject([{ roomId: env.roomId, phase: "signed-out" }]);
    expect(spy).not.toHaveBeenCalled();

    const signedIn = createMachineStore({ socketFactory: realFactory(), storage: env.storage, offlineAfterMs: 300 });
    cleanups.push(() => signedIn.removeMachine(env.roomId));
    const before = env.peer.sent("MACHINE_STATE_REQUEST").length;
    await signedIn.restore("token");
    await until(() => env.peer.sent("MACHINE_STATE_REQUEST").length > before, "restored store's state request");
    await env.peer.send(stateEvent([SESSION]));
    await until(() => machine(signedIn, env.roomId).phase === "online", "restored store online");

    await env.store.removeMachine(env.roomId);
    expect(env.store.getSnapshot().machines).toEqual([]);
    expect(await env.storage.load()).toEqual([]);
  });

  it("retries with a fresh socket when the relay is unreachable at first", async () => {
    const env = await setup({ reconnectMs: 100 });
    const real = realFactory();
    let created = 0;
    const factory = (opts: MobileSocketOptions): SocketLike => {
      created += 1;
      if (created === 1) {
        return {
          connect: () => Promise.reject(new Error("relay connection failed")),
          send: () => Promise.resolve(),
          close: () => Promise.resolve(),
        };
      }
      return real(opts);
    };
    const store = createMachineStore({ socketFactory: factory, storage: env.storage, offlineAfterMs: 300, reconnectMs: 100 });
    cleanups.push(() => store.removeMachine(env.roomId));
    await env.peer.connect();
    await store.addMachine(env.pairing, "token");
    expect(machine(store, env.roomId).phase).toBe("offline");

    await until(() => env.peer.sent("MACHINE_STATE_REQUEST").length > 0, "state request from the fresh socket");
    expect(created).toBe(2);
    await env.peer.send(stateEvent([SESSION]));
    await until(() => machine(store, env.roomId).phase === "online", "online");
  });

  // Wraps the real socket so a test can count sockets that were never closed.
  function trackingFactory() {
    const real = realFactory();
    const sockets: Array<{ closed: boolean }> = [];
    const factory = (opts: MobileSocketOptions): SocketLike => {
      const inner = real(opts);
      const record = { closed: false };
      sockets.push(record);
      return {
        connect: () => inner.connect(),
        send: (event) => inner.send(event),
        close: () => {
          record.closed = true;
          return inner.close();
        },
      };
    };
    return { factory, openCount: () => sockets.filter((s) => !s.closed).length };
  }

  it("re-adding a machine while its first connect is in flight leaves exactly one live socket", async () => {
    const env = await setup();
    const tracked = trackingFactory();
    const store = createMachineStore({ socketFactory: tracked.factory, storage: env.storage, offlineAfterMs: 300 });
    cleanups.push(() => store.removeMachine(env.roomId));
    await env.peer.connect();
    await Promise.all([store.addMachine(env.pairing, "token"), store.addMachine(env.pairing, "token")]);
    await until(() => env.peer.sent("MACHINE_STATE_REQUEST").length > 0, "state request");
    await env.peer.send(stateEvent([SESSION]));
    await until(() => machine(store, env.roomId).phase === "online", "online");
    expect(tracked.openCount()).toBe(1);

    // A single live socket means output is applied once, not once per socket.
    store.setActive({ roomId: env.roomId, sessionId: SESSION });
    await env.peer.send(termData(SESSION, "once"));
    await until(() => machine(store, env.roomId).sessions[0]!.terminal.includes("once"), "terminal data");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(machine(store, env.roomId).sessions[0]!.terminal).toBe("once");
  });

  it("removing a machine while its first connect is in flight leaves no socket behind", async () => {
    const env = await setup();
    const tracked = trackingFactory();
    const store = createMachineStore({ socketFactory: tracked.factory, storage: env.storage, offlineAfterMs: 300 });
    const adding = store.addMachine(env.pairing, "token");
    const removing = store.removeMachine(env.roomId);
    await Promise.all([adding, removing]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(tracked.openCount()).toBe(0);
    expect(store.getSnapshot().machines).toEqual([]);
  });

  it("a machine room the relay refuses is marked rejected", async () => {
    const env = await setup();
    await env.store.addMachine(env.pairing, "intruder");
    cleanups.push(() => env.store.removeMachine(env.roomId));
    await until(() => machine(env.store, env.roomId).phase === "rejected", "rejected");
    expect(machine(env.store, env.roomId).reason).toBe(
      "This machine's pairing is no longer valid — run `cadero pair` on it and scan again.",
    );
  });
});

describe("createMachineStore restore/pair races (fake socket)", () => {
  const fakeSocket = (): SocketLike => ({
    connect: () => Promise.resolve(),
    send: () => Promise.resolve(),
    close: () => Promise.resolve(),
  });
  const A = { roomId: "mach_aaaaaaaaaaaaaaaa", relayUrl: "http://r", key: "A".repeat(43), label: "A", addedAt: 1 };
  const B = { relay: "http://r", room: "mach_bbbbbbbbbbbbbbbb", key: "B".repeat(43), label: "B" };

  it("a pairing started before restore resolves keeps the stored machines", async () => {
    const storage = createMemoryMachineStorage([A]);
    const store = createMachineStore({ socketFactory: fakeSocket, storage });
    const restoring = store.restore("token");
    await store.addMachine(B, "token");
    await restoring;
    expect((await storage.load()).map((m) => m.roomId).sort()).toEqual([A.roomId, B.room]);
    expect(store.getSnapshot().machines.map((m) => m.roomId).sort()).toEqual([A.roomId, B.room]);
  });

  it("a pairing before any restore keeps the stored machines, and a later restore connects them", async () => {
    const storage = createMemoryMachineStorage([A]);
    const connected: string[] = [];
    const store = createMachineStore({
      socketFactory: (opts) => {
        connected.push(opts.roomId);
        return fakeSocket();
      },
      storage,
    });
    await store.addMachine(B, "token");
    expect((await storage.load()).map((m) => m.roomId).sort()).toEqual([A.roomId, B.room]);
    expect(connected).toEqual([B.room]); // A was loaded signed-out, not connected
    await store.restore("token");
    await until(() => connected.includes(A.roomId), "stored machine connects on restore");
    expect((await storage.load()).map((m) => m.roomId).sort()).toEqual([A.roomId, B.room]);
  });

  it("a removal during restore is not undone by the restore", async () => {
    const storage = createMemoryMachineStorage([A]);
    const store = createMachineStore({ socketFactory: fakeSocket, storage });
    void store.restore("token");
    await store.removeMachine(A.roomId);
    expect(await storage.load()).toEqual([]);
    expect(store.getSnapshot().machines).toEqual([]);
  });
});
