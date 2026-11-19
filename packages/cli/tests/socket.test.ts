import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  exportSessionKey,
  generateSessionKey,
  importSessionKey,
  type WireEvent,
} from "@cadero/protocol";
import { createServer } from "@cadero/relay/server.js";
import { createRoomStore } from "@cadero/relay/rooms.js";
import { CaderoSocket, HEARTBEAT_INTERVAL_MS, STALE_AFTER_MS } from "../src/socket.js";
import { AgentSession } from "../src/session.js";
import { fixtureOutput } from "./fixtures/replay.js";

const redisUrl = "redis://127.0.0.1:6379";

function onceEvent(socket: CaderoSocket): Promise<unknown> {
  return new Promise((resolve) => {
    socket.onEvent((event) => resolve(event));
  });
}

describe("CaderoSocket against the real relay", () => {
  it("sends and receives decrypted wire events and reconnects after drop", async () => {
    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    store.disconnect();

    const app = createServer({ redisUrl, verifyUser: async () => "cli" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${port}`;

    const sessionKey = await generateSessionKey();
    const cli = new CaderoSocket({
      relayUrl,
      roomId,
      token: "t",
      sessionKey,
      sessionId: "sess_cli",
    });
    await cli.connect();

    // A peer (the "phone" role) joins with its own import of the same key.
    const rawKey = await importSessionKey(await exportSessionKey(sessionKey));
    const phone = new CaderoSocket({
      relayUrl,
      roomId,
      token: "t",
      sessionKey: rawKey,
      sessionId: "sess_phone",
    });
    const received = onceEvent(phone);
    await phone.connect();

    await cli.send({
      event: "TERMINAL_DATA",
      meta: { session_id: "sess_cli" },
      payload: { chunk: "hello phone" },
    });
    expect(await received).toEqual({
      event: "TERMINAL_DATA",
      meta: { session_id: "sess_cli", timestamp: expect.any(Number) },
      payload: { chunk: "hello phone" },
    });

    // Phone -> CLI direction.
    const cliReceived = onceEvent(cli);
    await phone.send({
      event: "RESOLVE_INTERCEPT",
      meta: { session_id: "sess_cli" },
      payload: { decision: "APPROVE", input_payload: null },
    });
    expect(await cliReceived).toEqual({
      event: "RESOLVE_INTERCEPT",
      meta: { session_id: "sess_cli", timestamp: expect.any(Number) },
      payload: { decision: "APPROVE", input_payload: null },
    });

    // Reconnect: closing the relay kills sockets; CaderoSocket retries
    // with backoff and rejoins a restarted relay on the same port.
    await app.close();
    const app2 = createServer({ redisUrl, verifyUser: async () => "cli" });
    await app2.listen({ port });
    const back = onceEvent(cli);
    await new Promise((r) => setTimeout(r, 2500));
    await phone.send({
      event: "TERMINAL_DATA",
      meta: { session_id: "sess_phone" },
      payload: { chunk: "after reconnect" },
    });
    expect(await back).toEqual({
      event: "TERMINAL_DATA",
      meta: { session_id: "sess_phone", timestamp: expect.any(Number) },
      payload: { chunk: "after reconnect" },
    });

    await cli.close();
    await phone.close();
    await app2.close();
  }, 30000);

  it("sends heartbeats and reconnects when the peer goes silent", async () => {
    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    store.disconnect();

    const app = createServer({ redisUrl, verifyUser: async () => "cli" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${port}`;

    const sessionKey = await generateSessionKey();
    const cli = new CaderoSocket({
      relayUrl,
      roomId,
      token: "t",
      sessionKey,
      sessionId: "sess_cli",
    });
    await cli.connect();

    // The relay echoes nothing back to the sender (no-echo), so CLI receives
    // nothing by default; heartbeats flow every HEARTBEAT_INTERVAL_MS and the
    // staleness timer must NOT fire while heartbeats are received.
    // Force staleness by closing the relay without restarting it: the socket
    // should reconnect on its own schedule regardless.
    await app.close();
    // Without a restarted relay, connection attempts fail; the socket keeps
    // retrying. Assert it survives 3 seconds without crashing (heartbeat
    // timers cleared while closed; no unhandled rejections).
    await new Promise((r) => setTimeout(r, 3000));
    const app2 = createServer({ redisUrl, verifyUser: async () => "cli" });
    await app2.listen({ port });
    // The CLI reconnects on its own backoff schedule and the relay has no
    // replay, so wait for it to be back on the wire before the phone sends.
    const cliSocket = cli as unknown as { ws?: { readyState: number } };
    // Internal deadline: a poll that never lands must fail fast, not hang
    // until the suite timeout.
    const reconnectDeadline = Date.now() + 20000;
    while (cliSocket.ws?.readyState !== 1) {
      if (Date.now() > reconnectDeadline) {
        throw new Error("socket never reconnected (internal deadline)");
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const back = onceEvent(cli);
    const phone = new CaderoSocket({
      relayUrl,
      roomId,
      token: "t",
      sessionKey,
      sessionId: "sess_phone",
    });
    await phone.connect();
    // A HEARTBEAT from the phone arrives as a decrypted event.
    await phone.send({
      event: "HEARTBEAT",
      meta: { session_id: "sess_phone" },
      payload: {},
    });
    expect(await back).toEqual({
      event: "HEARTBEAT",
      meta: { session_id: "sess_phone", timestamp: expect.any(Number) },
      payload: {},
    });

    await cli.close();
    await phone.close();
    await app2.close();
  }, 30000);
});

describe("onFatal wrong-key close path", () => {
  it("fires onFatal, closes, and never reconnects when paired with the wrong key", async () => {
    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    store.disconnect();

    const app = createServer({ redisUrl, verifyUser: async () => "cli" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${port}`;

    const sessionKey = await generateSessionKey();
    const peer = new CaderoSocket({
      relayUrl,
      roomId,
      token: "t",
      sessionKey,
      sessionId: "sess_peer",
    });
    await peer.connect();

    const cli = new CaderoSocket({
      relayUrl,
      roomId,
      token: "t",
      sessionKey: await generateSessionKey(),
      sessionId: "sess_cli",
      onFatal: () => {
        fatalCount += 1;
      },
    });
    const events: unknown[] = [];
    let fatalCount = 0;
    cli.onEvent((event) => {
      events.push(event);
    });
    await cli.connect();

    await peer.send({
      event: "TERMINAL_DATA",
      meta: { session_id: "sess_peer" },
      payload: { chunk: "hello" },
    });

    const deadline = Date.now() + 5000;
    while (fatalCount === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(fatalCount).toBe(1);
    expect(events).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 2500));
    const ws = (cli as unknown as { ws?: { readyState: number } }).ws;
    expect(ws === undefined || ws.readyState === 3).toBe(true);

    await peer.close();
    await app.close();
  }, 30000);
});

describe("deny path through the relay", () => {
  it("writes the ESC keystroke into the pty when the phone denies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadero-deny-"));
    const agent = join(dir, "stub-agent.sh");
    // A real Claude Bash dialog (captured at 120x40), then the key the agent reads, in hex.
    writeFileSync(join(dir, "dialog"), fixtureOutput("claude-bash"));
    writeFileSync(
      agent,
      `stty raw -echo; cat "${join(dir, "dialog")}"; printf '\\033]0;dialog-drawn\\007'; ` +
        `printf "<%s>" "$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d ' \\n')"; sleep 5`,
    );
    chmodSync(agent, 0o755);

    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    store.disconnect();

    const app = createServer({ redisUrl, verifyUser: async () => "cli" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${port}`;

    const sessionKey = await generateSessionKey();
    const cli = new CaderoSocket({
      relayUrl,
      roomId,
      token: "t",
      sessionKey,
      sessionId: "sess_cli",
    });
    const phone = new CaderoSocket({
      relayUrl,
      roomId,
      token: "t",
      sessionKey,
      sessionId: "sess_phone",
    });
    const received: WireEvent[] = [];
    phone.onEvent((event) => received.push(event));
    await phone.connect();
    await cli.connect();

    const cliErrs: string[] = [];
    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      cols: 120,
      rows: 40,
      socket: cli,
      sessionId: "sess_cli",
      interceptTimeoutMs: 15000,
      onError: (m) => cliErrs.push(m),
    });
    const cliSent: string[] = [];
    const origSend = cli.send.bind(cli);
    (cli as unknown as { send: (e: WireEvent) => Promise<void> }).send = async (e: WireEvent) => {
      cliSent.push(e.event);
      return origSend(e);
    };
    session.start();

    const waitUntil = async (pred: () => boolean, timeoutMs: number) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
    };

    // The intercept reaches the phone through the real relay; the phone
    // denies through it, and the ESC keystroke lands in the pty (byte 1b).
    const drawn = () => received.some((e) => String((e.payload as { chunk?: string }).chunk).includes("dialog-drawn"));
    await waitUntil(() => drawn() && received.some((e) => e.event === "INTERCEPT_REQUIRED"), 10000);
    expect(received.some((e) => e.event === "INTERCEPT_REQUIRED")).toBe(true);
    // The whole dialog is on the session's screen before the answer re-reads it.
    await new Promise((r) => setTimeout(r, 200));
    await phone.send({
      event: "RESOLVE_INTERCEPT",
      meta: { session_id: "sess_cli" },
      payload: { decision: "DENY", input_payload: null },
    });
    await waitUntil(
      () =>
        received.some(
          (e) =>
            e.event === "TERMINAL_DATA" &&
            String((e.payload as { chunk?: string }).chunk).includes("<1b>"),
        ),
      10000,
    );
    const escEcho = received.find(
      (e) => e.event === "TERMINAL_DATA" && String((e.payload as { chunk?: string }).chunk).includes("<1b>"),
    );
    expect(escEcho).toBeDefined();

    session.stop();
    await cli.close();
    await phone.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }, 20000);
});

describe("catch-up through the real relay", () => {
  it("replays recent scrollback to a late-joining phone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadero-catchup-"));
    const agent = join(dir, "stub-agent.sh");
    writeFileSync(agent, 'printf "scrollback-one\\nscrollback-two\\n"; sleep 60\n');
    chmodSync(agent, 0o755);

    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    store.disconnect();

    const app = createServer({ redisUrl, verifyUser: async () => "cli" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const relayUrl = `http://127.0.0.1:${port}`;

    const sessionKey = await generateSessionKey();
    const cli = new CaderoSocket({
      relayUrl,
      roomId,
      token: "t",
      sessionKey,
      sessionId: "sess_cli",
    });
    const phone = new CaderoSocket({
      relayUrl,
      roomId,
      token: "t",
      sessionKey,
      sessionId: "sess_phone",
    });
    const received: WireEvent[] = [];
    phone.onEvent((event) => received.push(event));
    await cli.connect();

    const session = new AgentSession({
      agent: "claude",
      command: "bash",
      args: [agent],
      cwd: dir,
      socket: cli,
      sessionId: "sess_cli",
    });
    session.start();
    // The agent emitted while nobody was watching; the frames are forwarded
    // but the phone only joins now.
    await new Promise((r) => setTimeout(r, 800));
    await phone.connect();
    await phone.send({
      event: "TERMINAL_RESIZE",
      meta: { session_id: "mobile" },
      payload: { cols: 80, rows: 24 },
    });
    await phone.send({
      event: "TERMINAL_CATCHUP_REQUEST",
      meta: { session_id: "mobile" },
      payload: {},
    });

    const deadline = Date.now() + 8000;
    while (
      Date.now() < deadline &&
      !received.some(
        (e) =>
          e.event === "TERMINAL_DATA" &&
          String((e.payload as { chunk?: string }).chunk).includes("scrollback-two"),
      )
    ) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const replay = received.find(
      (e) =>
        e.event === "TERMINAL_DATA" &&
        String((e.payload as { chunk?: string }).chunk).includes("scrollback-two"),
    );
    expect(replay).toBeDefined();
    expect(String((replay!.payload as { chunk?: string }).chunk)).toContain("scrollback-one");

    session.stop();
    await cli.close();
    await phone.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }, 20000);
});

describe("envelope header stamping", () => {
  it("stamps a stable per-instance sender and a monotonic seq on every frame", async () => {
    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    store.disconnect();

    const app = createServer({ redisUrl, verifyUser: async () => "cli" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as { port: number }).port;

    const sessionKey = await generateSessionKey();
    const cli = new CaderoSocket({
      relayUrl: `http://127.0.0.1:${port}`,
      roomId,
      token: "t",
      sessionKey,
      sessionId: "sess_cli",
    });
    await cli.connect();

    const { default: WebSocket } = await import("ws");
    const sent: string[] = [];
    const phone = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=t2`);
    await new Promise((resolve) => phone.once("open", resolve));
    phone.on("message", (data) => sent.push(data.toString()));

    await cli.send({
      event: "TERMINAL_DATA",
      meta: { session_id: "sess_cli" },
      payload: { chunk: "one" },
    });
    await cli.send({
      event: "TERMINAL_DATA",
      meta: { session_id: "sess_cli" },
      payload: { chunk: "two" },
    });
    const envelopes = await new Promise<string[]>((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const poll = () => {
        if (sent.length >= 2) return resolve(sent.splice(0));
        if (Date.now() > deadline) return reject(new Error("no frames received"));
        setTimeout(poll, 50);
      };
      poll();
    });
    expect(envelopes).toHaveLength(2);
    const first = JSON.parse(envelopes[0]);
    const second = JSON.parse(envelopes[1]);
    expect(first.sender).toBeTruthy();
    expect(second.sender).toBe(first.sender);
    expect(first.seq).toBe(0);
    expect(second.seq).toBe(1);

    await cli.close();
    phone.close();
    await app.close();
  }, 15000);
});

describe("staleness detection", () => {
  it("exports the documented heartbeat cadero", () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(20000);
    expect(STALE_AFTER_MS).toBe(45000);
  });

  function makeTestSocket(): {
    socket: CaderoSocket;
    internals: {
      ws: { readyState: number; close: () => void } | undefined;
      lastReceivedAt: number;
      closedByUser: boolean;
      maybeForceReconnect?: () => void;
    };
    closes: number[];
  } {
    const socket = new CaderoSocket({
      relayUrl: "http://127.0.0.1:1",
      roomId: "room_test",
      token: "t",
      sessionKey: null as unknown as CryptoKey,
      sessionId: "sess_test",
    });
    const closes: number[] = [];
    const internals = socket as unknown as {
      ws: { readyState: number; close: () => void } | undefined;
      lastReceivedAt: number;
      closedByUser: boolean;
      maybeForceReconnect?: () => void;
    };
    internals.ws = {
      readyState: 1,
      close: () => {
        closes.push(1);
      },
    };
    return { socket, internals, closes };
  }

  it("force-closes a silent-but-open socket so the reconnect path takes over", () => {
    const { internals, closes } = makeTestSocket();
    expect(typeof internals.maybeForceReconnect).toBe("function");
    internals.lastReceivedAt = Date.now() - STALE_AFTER_MS - 1;
    internals.maybeForceReconnect!();
    expect(closes).toHaveLength(1);
  });

  it("leaves fresh, not-open, or user-closed sockets alone", () => {
    const { internals, closes } = makeTestSocket();
    internals.lastReceivedAt = Date.now();
    internals.maybeForceReconnect!();
    expect(closes).toHaveLength(0);

    internals.lastReceivedAt = Date.now() - STALE_AFTER_MS - 1;
    internals.ws = undefined;
    internals.maybeForceReconnect!();
    expect(closes).toHaveLength(0);

    internals.ws = { readyState: 1, close: () => closes.push(1) };
    internals.closedByUser = true;
    internals.maybeForceReconnect!();
    expect(closes).toHaveLength(0);
  });
});
