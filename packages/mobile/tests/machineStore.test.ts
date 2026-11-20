// packages/mobile/tests/machineStore.test.ts
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocketImpl from "ws";
import { exportSessionKey, generateSessionKey, type WireEvent } from "@cadero/protocol";
import { createServer } from "@cadero/relay/server.js";
import { createRoomStore } from "@cadero/relay/rooms.js";
import { MobileSocket, type MobileSocketOptions } from "../src/realtime/socket";
import { createMachineStore, refusedPromptText, type MachineStore } from "../src/state/machineStore";
import { createMemoryMachineStorage, type MachineStorage } from "../src/state/machineStorage";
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
    expect(prompt.payload).toEqual({ prompt: "fix it", prompt_id: expect.stringMatching(/^p_[0-9a-f]{16}$/) });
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

describe("createMachineStore convergence and daemon presence (scripted socket)", () => {
  const M = { relay: "http://r", room: "mach_cccccccccccccccc", key: "C".repeat(43), label: "Desk" };

  function deskState(attached: boolean): WireEvent {
    const event = stateEvent([SESSION]);
    if (event.event === "MACHINE_STATE") event.payload.sessions[0]!.desk_attached = attached;
    return event;
  }

  // Drives the store's socket callbacks by hand and records what it sends.
  async function scripted(extra: { offlineAfterMs?: number; daemonSilentAfterMs?: number } = {}) {
    let opts: MobileSocketOptions | undefined;
    const sent: WireEvent[] = [];
    const store = createMachineStore({
      socketFactory: (o) => {
        opts = o;
        return {
          connect: () => Promise.resolve(),
          send: (event) => {
            sent.push(event);
            return Promise.resolve();
          },
          close: () => Promise.resolve(),
        };
      },
      storage: createMemoryMachineStorage(),
      offlineAfterMs: 30,
      ...extra,
    });
    cleanups.push(() => store.removeMachine(M.room));
    await store.addMachine(M, "token");
    let cleared = 0;
    store.setSink({ write: () => undefined, clear: () => (cleared += 1) });
    store.setTermDims({ cols: 40, rows: 20 });
    const daemon = (event: WireEvent) => opts!.onEvent(event);
    daemon(deskState(false));
    store.setActive({ roomId: M.room, sessionId: SESSION });
    return {
      store,
      daemon,
      gap: () => opts!.onGap(),
      phase: () => machine(store, M.room).phase,
      cleared: () => cleared,
      sentFor: (name: string) => sent.filter((e) => e.event === name && e.meta.session_id === SESSION),
      reset: () => sent.splice(0),
    };
  }

  it("re-syncs the viewed session when the daemon returns after the machine went offline", async () => {
    const env = await scripted();
    expect(env.phase()).toBe("online");
    env.gap(); // the daemon vanished; the phone's relay link blipped too
    await until(() => env.phase() === "offline", "offline");
    env.reset();
    const clearedBefore = env.cleared();

    env.daemon(stateEvent([SESSION])); // the daemon is back and pushes its state
    expect(env.phase()).toBe("online");
    expect(env.sentFor("TERMINAL_CATCHUP_REQUEST")).toHaveLength(1);
    expect(env.sentFor("TERMINAL_RESIZE")[0]!.payload).toEqual({ cols: 40, rows: 20 });
    expect(env.cleared()).toBe(clearedBefore + 1);
  });

  it("does not ask for catch-up twice when the phone reconnects while offline", async () => {
    const env = await scripted();
    env.gap();
    await until(() => env.phase() === "offline", "offline");
    env.reset();
    env.gap(); // phone reconnects; the daemon (alive) answers the state request
    env.daemon(stateEvent([SESSION]));
    expect(env.sentFor("TERMINAL_CATCHUP_REQUEST")).toHaveLength(1);
  });

  it("sizes the viewed session for the phone when the desk terminal detaches", async () => {
    const env = await scripted();
    env.daemon(deskState(true));
    env.reset();
    env.daemon(deskState(true)); // still attached: nothing to do
    expect(env.sentFor("TERMINAL_RESIZE")).toHaveLength(0);
    env.daemon(deskState(false));
    expect(env.sentFor("TERMINAL_RESIZE").map((e) => e.payload)).toEqual([{ cols: 40, rows: 20 }]);
    expect(env.sentFor("TERMINAL_CATCHUP_REQUEST")).toHaveLength(0);
  });

  it("marks a silent daemon offline, refuses prompts, and revives on its next frame", async () => {
    const env = await scripted({ daemonSilentAfterMs: 80 });
    // Heartbeats keep it online past the silence window.
    for (let i = 0; i < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      env.daemon({ event: "HEARTBEAT", meta: { session_id: "machine" }, payload: {} });
    }
    expect(env.phase()).toBe("online");

    await until(() => env.phase() === "offline", "offline after daemon silence");
    env.reset();
    await env.store.sendPrompt("anyone there?");
    expect(env.sentFor("EXECUTE_AGENT_PROMPT")).toHaveLength(0);

    env.daemon({ event: "HEARTBEAT", meta: { session_id: "machine" }, payload: {} });
    expect(env.phase()).toBe("online");
    expect(env.sentFor("TERMINAL_CATCHUP_REQUEST")).toHaveLength(1);
    await env.store.sendPrompt("back");
    expect(env.sentFor("EXECUTE_AGENT_PROMPT")).toHaveLength(1);
  });

  // Every paired phone shares the machine room and the relay fans each frame
  // to all other members, so this phone also hears other phones' traffic.
  function otherPhoneFrames(): WireEvent[] {
    const phone = `phone-${Math.random().toString(16).slice(2)}`;
    return [
      { event: "HEARTBEAT", meta: { session_id: phone }, payload: {} },
      { event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} },
      { event: "TERMINAL_RESIZE", meta: { session_id: SESSION }, payload: { cols: 80, rows: 24 } },
      { event: "TERMINAL_CATCHUP_REQUEST", meta: { session_id: SESSION }, payload: {} },
      { event: "EXECUTE_AGENT_PROMPT", meta: { session_id: SESSION }, payload: { prompt: "hi" } },
    ];
  }

  type Reason = "approval-pending" | "approval-just-cleared" | "screen-busy" | "queue-full";
  function refused(reason: Reason, promptId?: string): WireEvent {
    return {
      event: "PROMPT_REFUSED",
      meta: { session_id: SESSION },
      payload: { reason, ...(promptId !== undefined ? { prompt_id: promptId } : {}) },
    };
  }

  const session = (store: MachineStore) => machine(store, M.room).sessions.find((s) => s.id === SESSION)!;

  /** Sends a prompt and returns the prompt_id the store put on it. */
  async function send(env: Awaited<ReturnType<typeof scripted>>, text: string): Promise<string> {
    await env.store.sendPrompt(text);
    const sent = env.sentFor("EXECUTE_AGENT_PROMPT").at(-1)!;
    if (sent.event !== "EXECUTE_AGENT_PROMPT") throw new Error("unreachable");
    expect(sent.payload.prompt).toBe(text);
    return sent.payload.prompt_id!;
  }

  it("a refused prompt comes back with its text and reason until the next send", async () => {
    const env = await scripted();
    expect(session(env.store).refusedPrompt).toBeNull();
    const first = await send(env, "fix it");
    env.daemon(refused("screen-busy", first));
    expect(session(env.store).refusedPrompt).toMatchObject({ reason: "screen-busy", prompt: "fix it" });
    // A state refresh keeps it.
    env.daemon(stateEvent([SESSION]));
    expect(session(env.store).refusedPrompt).toMatchObject({ reason: "screen-busy", prompt: "fix it" });
    // Sending again clears it.
    const second = await send(env, "fix it");
    expect(second).not.toBe(first);
    expect(session(env.store).refusedPrompt).toBeNull();
    env.daemon(refused("queue-full", second));
    expect(session(env.store).refusedPrompt).toMatchObject({ reason: "queue-full", prompt: "fix it" });
  });

  it("puts back the text of the prompt the daemon refused, not the latest one", async () => {
    const env = await scripted();
    const first = await send(env, "first");
    await send(env, "second");
    env.daemon(refused("screen-busy", first));
    expect(session(env.store).refusedPrompt).toMatchObject({ reason: "screen-busy", prompt: "first" });
  });

  it("each refusal is a new notice, even for the same text and reason", async () => {
    const env = await scripted();
    env.daemon(refused("queue-full", await send(env, "same")));
    const first = session(env.store).refusedPrompt!;
    env.daemon(refused("queue-full", await send(env, "same")));
    const second = session(env.store).refusedPrompt!;
    expect(second.seq).not.toBe(first.seq);
  });

  it("ignores refusals of prompts this phone did not send, and refusals without an id", async () => {
    const env = await scripted();
    const mine = await send(env, "mine");
    env.daemon(refused("approval-pending", "p_someone_else")); // another phone's prompt
    env.daemon(refused("approval-pending")); // an older daemon: no id to match
    expect(session(env.store).refusedPrompt).toBeNull();
    // A prompt is reported back at most once.
    env.daemon(refused("approval-just-cleared", mine));
    const notice = session(env.store).refusedPrompt;
    expect(notice).toMatchObject({ prompt: "mine" });
    env.daemon(refused("screen-busy", mine));
    expect(session(env.store).refusedPrompt).toBe(notice);
  });

  it("remembers only the last 8 prompts per session", async () => {
    const env = await scripted();
    const ids: string[] = [];
    for (let i = 1; i <= 9; i += 1) ids.push(await send(env, `p${i}`));
    env.daemon(refused("screen-busy", ids[0]));
    expect(session(env.store).refusedPrompt).toBeNull();
    env.daemon(refused("screen-busy", ids[1]));
    expect(session(env.store).refusedPrompt).toMatchObject({ prompt: "p2" });
  });

  it("forgets a session's prompts when it vanishes from the state, as when it ends", async () => {
    const env = await scripted();
    const old = await send(env, "old");
    env.daemon(stateEvent([])); // the session is gone without a SESSION_ENDED
    expect(session(env.store).ended).toBe(true);
    // Listed again (a stale state), its old prompts are no longer this phone's to claim.
    env.daemon(stateEvent([SESSION]));
    expect(session(env.store).ended).toBe(false);
    env.daemon(refused("screen-busy", old));
    expect(session(env.store).refusedPrompt).toBeNull();
  });

  it("the answer-the-approval-first notice goes when that session's approval clears", async () => {
    const env = await scripted();
    env.daemon({
      event: "APPROVAL_PENDING",
      meta: { session_id: SESSION },
      payload: { approval_id: "a_1", agent: "claude", command: "ls", prompt: "Bash command", complete: true },
    });
    env.daemon(refused("approval-pending", await send(env, "go on")));
    expect(session(env.store).refusedPrompt).toMatchObject({ reason: "approval-pending" });
    env.daemon({ event: "APPROVAL_CLEARED", meta: { session_id: SESSION }, payload: { approval_id: "a_1", outcome: "desk" } });
    expect(session(env.store).approval).toBeNull();
    expect(session(env.store).refusedPrompt).toBeNull();
  });

  it("an approval clearing leaves other refusal notices alone", async () => {
    const env = await scripted();
    env.daemon(refused("screen-busy", await send(env, "go on")));
    env.daemon({ event: "APPROVAL_CLEARED", meta: { session_id: SESSION }, payload: { approval_id: "a_1", outcome: "desk" } });
    expect(session(env.store).refusedPrompt).toMatchObject({ reason: "screen-busy" });
  });

  it("names every refusal reason in words", () => {
    expect(refusedPromptText("approval-pending")).toBe("Not sent — answer the dialog on the agent's screen first");
    expect(refusedPromptText("approval-just-cleared")).toBe("Not sent — try again in a moment");
    expect(refusedPromptText("screen-busy")).toBe("Not sent — try again in a moment");
    expect(refusedPromptText("queue-full")).toBe("Not sent — too many prompts waiting");
  });

  it("another phone's frames do not keep a silent daemon online", async () => {
    const env = await scripted({ daemonSilentAfterMs: 80 });
    const deadline = Date.now() + 400;
    while (Date.now() < deadline && env.phase() === "online") {
      for (const frame of otherPhoneFrames()) env.daemon(frame);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(env.phase()).toBe("offline");
  });

  it("an offline machine is revived by the daemon's heartbeat, never by another phone's frames", async () => {
    const env = await scripted({ daemonSilentAfterMs: 80 });
    await until(() => env.phase() === "offline", "offline after daemon silence");
    env.reset();
    const clearedBefore = env.cleared();

    for (const frame of otherPhoneFrames()) env.daemon(frame);
    expect(env.phase()).toBe("offline");
    expect(env.sentFor("TERMINAL_CATCHUP_REQUEST")).toHaveLength(0);
    expect(env.cleared()).toBe(clearedBefore);

    env.daemon({ event: "HEARTBEAT", meta: { session_id: "machine" }, payload: {} });
    expect(env.phase()).toBe("online");
    expect(env.sentFor("TERMINAL_CATCHUP_REQUEST")).toHaveLength(1);
  });

  it("serializes storage writes so an older list never lands last", async () => {
    const KEY = "A".repeat(43);
    const completed: number[] = [];
    let lastStored: string[] = [];
    let calls = 0;
    const storage: MachineStorage = {
      load: async () => [],
      save: async (list) => {
        const call = (calls += 1);
        // The first save is slow and the second immediate: unserialized, the
        // older (one-machine) list would finish last and overwrite the newer.
        if (call === 1) await new Promise((resolve) => setTimeout(resolve, 50));
        lastStored = list.map((m) => m.roomId);
        completed.push(call);
      },
    };
    const factory = (): SocketLike => ({
      connect: () => Promise.resolve(),
      send: () => Promise.resolve(),
      close: () => Promise.resolve(),
    });
    const store = createMachineStore({ socketFactory: factory, storage, offlineAfterMs: 60_000 });
    const a = { relay: "http://relay.test", room: "mach_0123456789abcdef", key: KEY, label: "A" };
    const b = { relay: "http://relay.test", room: "mach_fedcba9876543210", key: KEY, label: "B" };
    cleanups.push(async () => {
      await store.removeMachine(a.room);
      await store.removeMachine(b.room);
    });
    await Promise.all([store.addMachine(a, "token"), store.addMachine(b, "token")]);
    await until(() => completed.length === 2, "both saves");

    expect(completed).toEqual([1, 2]);
    expect(lastStored).toEqual([a.room, b.room]);
  });
});

describe("createMachineStore approvals (real relay, machine room)", () => {
  const DIALOG = "Bash command\n\n  touch x\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No";

  function pending(id: string, extra: { complete?: boolean; prompt?: string } = {}): WireEvent {
    return {
      event: "APPROVAL_PENDING",
      meta: { session_id: SESSION },
      payload: {
        approval_id: id,
        agent: "claude",
        command: "touch x",
        prompt: extra.prompt ?? DIALOG,
        complete: extra.complete ?? true,
      },
    };
  }

  function clearedEvent(id: string): WireEvent {
    return { event: "APPROVAL_CLEARED", meta: { session_id: SESSION }, payload: { approval_id: id, outcome: "desk" } };
  }

  function stateWithApproval(id: string | null, complete = true): WireEvent {
    const event = stateEvent([SESSION]);
    if (event.event === "MACHINE_STATE" && id !== null) {
      event.payload.sessions[0]!.pending_approval = { approval_id: id, agent: "claude", command: "touch x", complete };
    }
    return event;
  }

  function approvalOf(store: MachineStore, roomId: string) {
    return machine(store, roomId).sessions.find((s) => s.id === SESSION)!.approval;
  }

  // Lets a wrongly-sent frame cross the relay before asserting none did.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

  it("APPROVAL_PENDING sets the session's approval with its full dialog", async () => {
    const env = await setup();
    await online(env);
    expect(approvalOf(env.store, env.roomId)).toBeNull();
    await env.peer.send(pending("a_1"));
    await until(() => approvalOf(env.store, env.roomId) !== null, "approval");
    expect(approvalOf(env.store, env.roomId)).toEqual({
      id: "a_1",
      agent: "claude",
      command: "touch x",
      prompt: DIALOG,
      complete: true,
    });
  });

  it("answerApproval APPROVE sends ANSWER_APPROVAL for the session's approval and clears it locally", async () => {
    const env = await setup();
    await online(env);
    env.store.setActive({ roomId: env.roomId, sessionId: SESSION });
    await env.peer.send(pending("a_1"));
    await until(() => approvalOf(env.store, env.roomId) !== null, "approval");
    await env.store.answerApproval("APPROVE", "a_1");
    expect(approvalOf(env.store, env.roomId)).toBeNull();
    await until(() => env.peer.sent("ANSWER_APPROVAL").length > 0, "answer");
    const answer = env.peer.sent("ANSWER_APPROVAL")[0]!;
    expect(answer.meta.session_id).toBe(SESSION);
    expect(answer.payload).toEqual({ approval_id: "a_1", decision: "APPROVE" });
  });

  it("an APPROVAL_CLEARED for another id does not clear a newer approval; a matching one does", async () => {
    const env = await setup();
    await online(env);
    await env.peer.send(pending("a_2"));
    await until(() => approvalOf(env.store, env.roomId)?.id === "a_2", "approval a_2");
    await env.peer.send(clearedEvent("a_1"));
    // A frame after the stale clear proves the clear was processed (relay order).
    await env.peer.send(termData(SESSION, "after"));
    await until(() => machine(env.store, env.roomId).sessions[0]!.terminal === "after", "later frame");
    expect(approvalOf(env.store, env.roomId)?.id).toBe("a_2");
    await env.peer.send(clearedEvent("a_2"));
    await until(() => approvalOf(env.store, env.roomId) === null, "approval cleared");
  });

  it("MACHINE_STATE is authoritative: pending_approval sets it (Deny-only, no prompt yet); its absence clears it", async () => {
    const env = await setup();
    await online(env);
    await env.peer.send(stateWithApproval("a_3"));
    await until(() => approvalOf(env.store, env.roomId) !== null, "approval from state");
    // `complete` comes only with the dialog it describes (APPROVAL_PENDING).
    expect(approvalOf(env.store, env.roomId)).toEqual({
      id: "a_3",
      agent: "claude",
      command: "touch x",
      prompt: null,
      complete: false,
    });

    // State-only: Approve is refused until the full prompt arrives.
    env.store.setActive({ roomId: env.roomId, sessionId: SESSION });
    await env.store.answerApproval("APPROVE", "a_3");
    await settle();
    expect(env.peer.sent("ANSWER_APPROVAL")).toHaveLength(0);
    expect(approvalOf(env.store, env.roomId)?.id).toBe("a_3");

    // The daemon re-sends APPROVAL_PENDING after its state: the prompt lands.
    await env.peer.send(pending("a_3"));
    await until(() => approvalOf(env.store, env.roomId)?.prompt === DIALOG, "prompt received");
    expect(approvalOf(env.store, env.roomId)?.complete).toBe(true);
    // A later state for the same id keeps the prompt already received.
    await env.peer.send(stateWithApproval("a_3"));
    await env.peer.send(termData(SESSION, "after-state"));
    await until(() => machine(env.store, env.roomId).sessions[0]!.terminal.endsWith("after-state"), "later frame");
    expect(approvalOf(env.store, env.roomId)?.prompt).toBe(DIALOG);

    // A state for a different id replaces it and drops the old prompt.
    await env.peer.send(stateWithApproval("a_4"));
    await until(() => approvalOf(env.store, env.roomId)?.id === "a_4", "approval a_4");
    expect(approvalOf(env.store, env.roomId)?.prompt).toBeNull();

    await env.peer.send(stateWithApproval(null));
    await until(() => approvalOf(env.store, env.roomId) === null, "approval cleared by state");
  });

  it("answerApproval with no pending approval sends nothing", async () => {
    const env = await setup();
    await online(env);
    env.store.setActive({ roomId: env.roomId, sessionId: SESSION });
    await env.store.answerApproval("APPROVE", "a_1");
    await env.store.answerApproval("DENY", "a_1");
    await settle();
    expect(env.peer.sent("ANSWER_APPROVAL")).toHaveLength(0);
  });

  it("an incomplete dialog is Deny-only: APPROVE sends nothing, DENY is sent", async () => {
    const env = await setup();
    await online(env);
    env.store.setActive({ roomId: env.roomId, sessionId: SESSION });
    await env.peer.send(pending("a_5", { complete: false }));
    await until(() => approvalOf(env.store, env.roomId) !== null, "approval");
    expect(approvalOf(env.store, env.roomId)?.complete).toBe(false);
    await env.store.answerApproval("APPROVE", "a_5");
    await settle();
    expect(env.peer.sent("ANSWER_APPROVAL")).toHaveLength(0);
    expect(approvalOf(env.store, env.roomId)?.id).toBe("a_5");

    await env.store.answerApproval("DENY", "a_5");
    await until(() => env.peer.sent("ANSWER_APPROVAL").length > 0, "deny");
    expect(env.peer.sent("ANSWER_APPROVAL")[0]!.payload).toEqual({ approval_id: "a_5", decision: "DENY" });
    expect(approvalOf(env.store, env.roomId)).toBeNull();
  });

  it("a session that ends drops its approval, and answers for it send nothing", async () => {
    const env = await setup();
    await online(env);
    env.store.setActive({ roomId: env.roomId, sessionId: SESSION });
    await env.peer.send(pending("a_6"));
    await until(() => approvalOf(env.store, env.roomId) !== null, "approval");
    await env.peer.send({ event: "SESSION_ENDED", meta: { session_id: SESSION }, payload: { code: 0, reason: "bye" } });
    await until(() => machine(env.store, env.roomId).sessions[0]!.ended, "ended");
    expect(approvalOf(env.store, env.roomId)).toBeNull();
    // A late APPROVAL_PENDING for an ended session is ignored.
    await env.peer.send(pending("a_7"));
    await env.store.answerApproval("DENY", "a_6");
    await env.store.answerApproval("DENY", "a_7");
    await settle();
    expect(approvalOf(env.store, env.roomId)).toBeNull();
    expect(env.peer.sent("ANSWER_APPROVAL")).toHaveLength(0);
  });

  it("a repeated identical APPROVAL_PENDING is a no-op (no new snapshot); new data for the id updates it", async () => {
    let opts: MobileSocketOptions | undefined;
    const M = { relay: "http://r", room: "mach_dddddddddddddddd", key: "D".repeat(43), label: "Desk" };
    const store = createMachineStore({
      socketFactory: (o) => {
        opts = o;
        return { connect: () => Promise.resolve(), send: () => Promise.resolve(), close: () => Promise.resolve() };
      },
      storage: createMemoryMachineStorage(),
      offlineAfterMs: 30,
    });
    cleanups.push(() => store.removeMachine(M.room));
    await store.addMachine(M, "token");
    opts!.onEvent(stateEvent([SESSION]));
    opts!.onEvent(pending("a_8", { complete: false, prompt: "partial" }));
    const before = store.getSnapshot();
    let notified = 0;
    const unsubscribe = store.subscribe(() => (notified += 1));
    opts!.onEvent(pending("a_8", { complete: false, prompt: "partial" }));
    expect(notified).toBe(0);
    expect(store.getSnapshot()).toBe(before);

    opts!.onEvent(pending("a_8"));
    unsubscribe();
    expect(approvalOf(store, M.room)).toMatchObject({ id: "a_8", prompt: DIALOG, complete: true });
  });
});

describe("createMachineStore answers only the card the user saw (fake socket)", () => {
  const DIALOG = "Bash command\n\n  touch x\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No";
  const M = { relay: "http://r", room: "mach_eeeeeeeeeeeeeeee", key: "E".repeat(43), label: "Desk" };

  function pending(id: string, complete = true, prompt = DIALOG): WireEvent {
    return {
      event: "APPROVAL_PENDING",
      meta: { session_id: SESSION },
      payload: { approval_id: id, agent: "claude", command: "touch x", prompt, complete },
    };
  }

  function stateWith(id: string, complete: boolean): WireEvent {
    const event = stateEvent([SESSION]);
    if (event.event === "MACHINE_STATE") {
      event.payload.sessions[0]!.pending_approval = { approval_id: id, agent: "claude", command: "touch x", complete };
    }
    return event;
  }

  async function setupFake(send: (event: WireEvent) => Promise<void> = () => Promise.resolve()) {
    let opts: MobileSocketOptions | undefined;
    const sent: WireEvent[] = [];
    const store = createMachineStore({
      socketFactory: (o) => {
        opts = o;
        return {
          connect: () => Promise.resolve(),
          send: (event: WireEvent) => {
            sent.push(event);
            return send(event);
          },
          close: () => Promise.resolve(),
        };
      },
      storage: createMemoryMachineStorage(),
      offlineAfterMs: 1000,
    });
    cleanups.push(() => store.removeMachine(M.room));
    await store.addMachine(M, "token");
    opts!.onEvent(stateEvent([SESSION]));
    store.setActive({ roomId: M.room, sessionId: SESSION });
    const answers = () => sent.filter((e) => e.event === "ANSWER_APPROVAL").map((e) => e.payload);
    const approval = () => machine(store, M.room).sessions.find((s) => s.id === SESSION)!.approval;
    return { store, onEvent: (e: WireEvent) => opts!.onEvent(e), answers, approval };
  }

  it("refuses an answer whose expected id is not the card pending now", async () => {
    const env = await setupFake();
    env.onEvent(pending("a_1"));
    // The card the user tapped was replaced by another dialog before the tap landed.
    env.onEvent(pending("a_2"));
    await env.store.answerApproval("APPROVE", "a_1");
    await env.store.answerApproval("DENY", "a_1");
    expect(env.answers()).toEqual([]);
    expect(env.approval()?.id).toBe("a_2");
    await env.store.answerApproval("APPROVE", "a_2");
    expect(env.answers()).toEqual([{ approval_id: "a_2", decision: "APPROVE" }]);
  });

  it("sends at most one answer while one is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const env = await setupFake((event) => (event.event === "ANSWER_APPROVAL" ? gate : Promise.resolve()));
    env.onEvent(pending("a_1"));
    const first = env.store.answerApproval("DENY", "a_1");
    const second = env.store.answerApproval("APPROVE", "a_1");
    const third = env.store.answerApproval("DENY", "a_1");
    release();
    await Promise.all([first, second, third]);
    expect(env.answers()).toEqual([{ approval_id: "a_1", decision: "DENY" }]);
  });

  it("a failed send releases the in-flight guard so the user can retry", async () => {
    let fail = true;
    const env = await setupFake((event) =>
      event.event === "ANSWER_APPROVAL" && fail ? Promise.reject(new Error("gap")) : Promise.resolve(),
    );
    env.onEvent(pending("a_1"));
    await expect(env.store.answerApproval("DENY", "a_1")).rejects.toThrow("gap");
    fail = false;
    await env.store.answerApproval("DENY", "a_1");
    expect(env.answers()).toHaveLength(2);
  });

  it("complete is bound to the APPROVAL_PENDING that carried the dialog; MACHINE_STATE can only lower it", async () => {
    const env = await setupFake();
    // An incomplete dialog's text, then a state claiming the id is complete.
    env.onEvent(pending("a_1", false, "partial dialog"));
    env.onEvent(stateWith("a_1", true));
    expect(env.approval()).toMatchObject({ id: "a_1", prompt: "partial dialog", complete: false });
    await env.store.answerApproval("APPROVE", "a_1");
    expect(env.answers()).toEqual([]);

    // A complete dialog stays complete under a matching state, and a state
    // saying it is not complete lowers it for good.
    env.onEvent(pending("a_2"));
    env.onEvent(stateWith("a_2", true));
    expect(env.approval()).toMatchObject({ id: "a_2", complete: true });
    env.onEvent(stateWith("a_2", false));
    expect(env.approval()).toMatchObject({ id: "a_2", complete: false });
    env.onEvent(stateWith("a_2", true));
    expect(env.approval()).toMatchObject({ id: "a_2", complete: false });
  });
});
