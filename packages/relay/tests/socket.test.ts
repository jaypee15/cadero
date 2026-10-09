import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Redis } from "ioredis";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { generateSessionKey, encryptEnvelope } from "@cadero/protocol";
import { createServer } from "../src/server.js";
import { createRoomStore } from "../src/rooms.js";
import { AuthUnavailableError } from "../src/auth.js";
import { awaitMembersReady, joinRoom, leaveRoom, pruneStaleConnections } from "../src/socket.js";

const pruned: number[] = [];

describe("relay hardening helpers", () => {
  it("bounds the publish-readiness wait so a wedged member cannot stall a room", async () => {
    const never: Promise<void> = new Promise(() => {});
    const members = new Set([
      { ready: never, resolveReady: () => {}, socket: null as never, lastPong: 0 },
    ]);
    const start = Date.now();
    await awaitMembersReady(members, 100);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("prunes members that stopped answering pings (half-open ghosts)", () => {
    const socket = { terminate: () => pruned.push(1) } as never;
    const member = { ready: Promise.resolve(), resolveReady: () => {}, socket, lastPong: Date.now() };
    joinRoom("room_prune", member as never);
    // A fresh member survives; a member silent past the deadline is pruned.
    pruneStaleConnections(Date.now());
    expect(pruned).toHaveLength(0);
    const ghost = {
      ready: Promise.resolve(),
      resolveReady: () => {},
      socket,
      lastPong: Date.now() - 120000,
    };
    joinRoom("room_prune2", ghost as never);
    pruneStaleConnections(Date.now());
    expect(pruned).toHaveLength(1);
    leaveRoom("room_prune", member as never);
    leaveRoom("room_prune2", ghost as never);
  });
});

const redisUrl = "redis://127.0.0.1:6379";

function once(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    ws.once("message", (data) => resolve(data.toString()));
    ws.once("error", reject);
  });
}

describe("room routing", () => {
  it("fans an envelope from one member to another and drops malformed frames", async () => {
    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    store.disconnect();

    const app = createServer({
      redisUrl,
      verifyUser: async () => "test-user",
    });
    await app.listen({ port: 0 });
    const port = (app.server.address() as AddressInfo).port;

    const cli = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=t1`);
    const phone = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=t2`);
    await Promise.all([
      new Promise((resolve) => cli.once("open", resolve)),
      new Promise((resolve) => phone.once("open", resolve)),
    ]);

    cli.send("this is not json");
    const key = await generateSessionKey();
    const envelope = await encryptEnvelope(
      roomId,
      key,
      {
        event: "TERMINAL_DATA",
        meta: { session_id: "sess_1" },
        payload: { chunk: "hello phone" },
      },
      { sender: "cli", seq: 0 },
    );
    const received = once(phone);
    cli.send(JSON.stringify(envelope));
    expect(JSON.parse(await received)).toEqual(envelope);

    let cliEcho: string | null = null;
    cli.once("message", (data) => {
      cliEcho = data.toString();
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(cliEcho).toBeNull();

    cli.close();
    phone.close();
    await app.close();
  }, 15000);

  it("drops an envelope addressed to a different room (routing integrity)", async () => {
    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    const otherRoom = await store.createRoom();
    store.disconnect();

    const app = createServer({ redisUrl, verifyUser: async () => "test-user" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as AddressInfo).port;

    const sender = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=t1`);
    const phone = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=t2`);
    await Promise.all([
      new Promise((resolve) => sender.once("open", resolve)),
      new Promise((resolve) => phone.once("open", resolve)),
    ]);
    const key = await generateSessionKey();

    // Schema-valid, stamped, but addressed to the OTHER room: the relay must
    // drop it rather than fan it out to room roomId.
    const misaddressed = await encryptEnvelope(
      otherRoom,
      key,
      {
        event: "TERMINAL_DATA",
        meta: { session_id: "sess_1" },
        payload: { chunk: "cross-room leak" },
      },
      { sender: "cli", seq: 0 },
    );
    const received: string[] = [];
    phone.on("message", (data) => received.push(data.toString()));
    sender.send(JSON.stringify(misaddressed));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(received).toHaveLength(0);

    // Sanity: a correctly-addressed frame still gets through on the same
    // socket (new seq).
    const onTarget = await encryptEnvelope(
      roomId,
      key,
      {
        event: "TERMINAL_DATA",
        meta: { session_id: "sess_1" },
        payload: { chunk: "in room" },
      },
      { sender: "cli", seq: 1 },
    );
    const got = new Promise<string>((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const poll = () => {
        if (received.length > 0) return resolve(received[0]);
        if (Date.now() > deadline) return reject(new Error("no frame received"));
        setTimeout(poll, 50);
      };
      poll();
    });
    sender.send(JSON.stringify(onTarget));
    expect(JSON.parse(await got)).toMatchObject({ room_id: roomId });

    sender.close();
    phone.close();
    await app.close();
  }, 15000);

  it("closes the socket with 4403 when redis is unreachable during join", async () => {
    const app = createServer({
      redisUrl: "redis://127.0.0.1:6390",
      verifyUser: async () => "test-user",
    });
    await app.listen({ port: 0 });
    const port = (app.server.address() as AddressInfo).port;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=room_x&token=t1`);
    const closed = new Promise<[number, string]>((resolve, reject) => {
      ws.once("close", (code, reason) => resolve([code, reason.toString()]));
      ws.once("error", reject);
    });
    expect(await closed).toEqual([4403, "redis unavailable"]);

    await app.close();
  }, 30000);
});

describe("replay protection", () => {
  it("requires a monotonic per-sender seq header and drops regressions", async () => {
    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    store.disconnect();

    const app = createServer({ redisUrl, verifyUser: async () => "test-user" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as AddressInfo).port;

    const cli = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=t1`);
    const phone = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=t2`);
    await Promise.all([
      new Promise((resolve) => cli.once("open", resolve)),
      new Promise((resolve) => phone.once("open", resolve)),
    ]);
    const key = await generateSessionKey();

    const stamped = async (seq: number, sender: string) =>
      JSON.stringify({
        ...(await encryptEnvelope(roomId, key, {
          event: "TERMINAL_DATA",
          meta: { session_id: "sess_1" },
          payload: { chunk: `chunk-${seq}` },
        })),
        sender,
        seq,
      });

    // Unstamped frames are dropped outright.
    const unstamped = await encryptEnvelope(roomId, key, {
      event: "TERMINAL_DATA",
      meta: { session_id: "sess_1" },
      payload: { chunk: "unstamped" },
    });
    cli.send(JSON.stringify(unstamped));

    // seq 5 arrives.
    const got5 = once(phone);
    cli.send(await stamped(5, "sender-a"));
    expect(JSON.parse(await got5)).toMatchObject({ seq: 5 });

    // Replay of seq 5 and regression to 4 are both dropped.
    cli.send(await stamped(5, "sender-a"));
    cli.send(await stamped(4, "sender-a"));
    await new Promise((resolve) => setTimeout(resolve, 400));

    // A new seq advances and is delivered again.
    const got6 = once(phone);
    cli.send(await stamped(6, "sender-a"));
    expect(JSON.parse(await got6)).toMatchObject({ seq: 6 });

    // A different sender is tracked independently.
    const gotB = once(phone);
    cli.send(await stamped(0, "sender-b"));
    expect(JSON.parse(await gotB)).toMatchObject({ sender: "sender-b" });

    cli.close();
    phone.close();
    await app.close();
  }, 15000);
});

describe("close-code contract", () => {
  // Connect-refused races could otherwise hang until the suite timeout:
  // every close promise carries an error handler and an explicit deadline.
  const CLOSE_DEADLINE_MS = 10000;

  function expectClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error("socket never closed (deadline)")),
        CLOSE_DEADLINE_MS,
      );
      ws.on("error", (err) => {
        clearTimeout(deadline);
        reject(err);
      });
      ws.on("close", (code, reason) => {
        clearTimeout(deadline);
        resolve({ code, reason: reason.toString() });
      });
    });
  }

  it("closes with 4401 when verifyUser rejects", async () => {
    const app = createServer({
      redisUrl,
      verifyUser: async () => {
        throw new Error("GitHub auth failed");
      },
    });
    await app.listen({ port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=room_x&token=t`);
    const result = await expectClose(ws);
    expect(result.code).toBe(4401);
    await app.close();
  });

  it("closes with retryable 4403 (not 4401) when GitHub verification is unavailable", async () => {
    const app = createServer({
      redisUrl,
      verifyUser: async () => {
        throw new AuthUnavailableError("GitHub unavailable");
      },
    });
    await app.listen({ port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=room_x&token=t`);
    const result = await expectClose(ws);
    expect(result).toEqual({ code: 4403, reason: "auth unavailable" });
    await app.close();
  });

  it("closes with 4404 for an unknown room", async () => {
    const app = createServer({ redisUrl, verifyUser: async () => "octocat" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/v1/stream?room_id=room_0000000000000000&token=t`,
    );
    const result = await expectClose(ws);
    expect(result.code).toBe(4404);
    await app.close();
  });
});

describe("machine room ownership", () => {
  it("refuses another account on a machine room and admits the owner", async () => {
    const logins: Record<string, string> = { owner: "octocat", intruder: "mallory" };
    const app = createServer({
      redisUrl,
      verifyUser: async (token) => {
        const login = logins[token];
        if (!login) throw new Error("unauthorized");
        return login;
      },
    });
    await app.listen({ port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const store = createRoomStore(redisUrl);
    const roomId = await store.createMachineRoom("octocat");
    store.disconnect();
    const url = (token: string) => `ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=${token}`;

    const intruder = new WebSocket(url("intruder"));
    const code = await new Promise<number>((resolve) => intruder.on("close", (c) => resolve(c)));
    expect(code).toBe(4401);

    const owner = new WebSocket(url("owner"));
    await new Promise<void>((resolve, reject) => owner.once("open", () => resolve()).once("error", reject));
    const closedEarly = await new Promise<boolean>((resolve) => {
      owner.once("close", () => resolve(true));
      setTimeout(() => resolve(false), 300);
    });
    expect(closedEarly).toBe(false);
    owner.close();
    await app.close();
  });
});

describe("machine room fail-closed", () => {
  it("does not admit a non-owner to a machine room whose key is gone, and still admits legacy rooms", async () => {
    const app = createServer({ redisUrl, verifyUser: async () => "mallory" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as { port: number }).port;
    const store = createRoomStore(redisUrl);
    const machineId = await store.createMachineRoom("octocat");
    const legacyId = await store.createRoom();
    store.disconnect();
    const admin = new Redis(redisUrl);
    await admin.del(`cadero:machine:${machineId}`);
    admin.disconnect();
    const url = (id: string) => `ws://127.0.0.1:${port}/v1/stream?room_id=${id}&token=any`;

    const gone = new WebSocket(url(machineId));
    const code = await new Promise<number>((resolve) => gone.on("close", (c) => resolve(c)));
    expect(code).toBe(4404);

    const legacy = new WebSocket(url(legacyId));
    await new Promise<void>((resolve, reject) => legacy.once("open", () => resolve()).once("error", reject));
    const closedEarly = await new Promise<boolean>((resolve) => {
      legacy.once("close", () => resolve(true));
      setTimeout(() => resolve(false), 300);
    });
    expect(closedEarly).toBe(false);
    legacy.close();
    await app.close();
  });
});

// A raw TCP client that completes the WebSocket upgrade but never answers the
// server's close frame: the relay's "close" event for it only fires after the
// ws close timeout (30s), so anything the route still holds for it lingers.
function halfOpenClient(port: number, roomId: string, token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(port, "127.0.0.1", () => {
      sock.write(
        `GET /v1/stream?room_id=${roomId}&token=${token} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const headerEnd = buf.indexOf("\r\n\r\n");
      // 0x88 = FIN + close opcode: the relay has refused this member.
      if (headerEnd >= 0 && buf.length > headerEnd + 4 && buf[headerEnd + 4] === 0x88) {
        resolve(sock);
      }
    });
    sock.on("error", reject);
  });
}

describe("refused joins release the room", () => {
  async function openPair(port: number, roomId: string): Promise<[WebSocket, WebSocket]> {
    const a = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=good`);
    const b = new WebSocket(`ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=good`);
    await Promise.all([
      new Promise((resolve) => a.once("open", resolve)),
      new Promise((resolve) => b.once("open", resolve)),
    ]);
    // Let both joins finish their Redis subscription before publishing.
    await new Promise((resolve) => setTimeout(resolve, 200));
    return [a, b];
  }

  async function timeFrame(roomId: string, from: WebSocket, to: WebSocket): Promise<number> {
    const key = await generateSessionKey();
    const envelope = await encryptEnvelope(
      roomId,
      key,
      { event: "TERMINAL_DATA", meta: { session_id: "sess_1" }, payload: { chunk: "x" } },
      { sender: `s-${Math.random()}`, seq: 0 },
    );
    const received = once(to);
    const start = Date.now();
    from.send(JSON.stringify(envelope));
    await received;
    return Date.now() - start;
  }

  it("a 4401-refused socket that has not finished closing does not delay fanout", async () => {
    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    store.disconnect();
    const app = createServer({
      redisUrl,
      verifyUser: async (token) => {
        if (token !== "good") throw new Error("GitHub auth failed");
        return "octocat";
      },
    });
    await app.listen({ port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const [a, b] = await openPair(port, roomId);
    const refused = await halfOpenClient(port, roomId, "bad");

    expect(await timeFrame(roomId, a, b)).toBeLessThan(500);

    refused.destroy();
    a.close();
    b.close();
    await app.close();
  }, 15000);

  it("a 4404-refused socket that has not finished closing does not delay fanout", async () => {
    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    store.disconnect();
    const app = createServer({ redisUrl, verifyUser: async () => "octocat" });
    await app.listen({ port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const [a, b] = await openPair(port, roomId);
    // The room expires under the live members; a late joiner is refused 4404.
    const admin = new Redis(redisUrl);
    await admin.del(`cadero:room:${roomId}`);
    admin.disconnect();
    const refused = await halfOpenClient(port, roomId, "good");

    expect(await timeFrame(roomId, a, b)).toBeLessThan(500);

    refused.destroy();
    a.close();
    b.close();
    await app.close();
  }, 15000);
});
