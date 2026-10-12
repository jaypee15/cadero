import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { generateSessionKey } from "@cadero/protocol";
import { CaderoSocket } from "../src/socket.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function server(pingEveryMs: number | null): Promise<{ url: string; connections: () => number; closes: () => number }> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  let count = 0;
  let closes = 0;
  wss.on("connection", (ws) => {
    count++;
    ws.on("close", () => closes++);
    if (pingEveryMs !== null) {
      const timer = setInterval(() => ws.ping(), pingEveryMs);
      ws.on("close", () => clearInterval(timer));
    }
  });
  cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
  const port = (wss.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, connections: () => count, closes: () => closes };
}

async function socketTo(url: string): Promise<CaderoSocket> {
  const socket = new CaderoSocket({
    relayUrl: url,
    roomId: "mach_0000000000000000",
    token: "t",
    sessionKey: await generateSessionKey(),
    sessionId: "machine",
    staleAfterMs: 200,
    staleCheckMs: 50,
  });
  await socket.connect();
  cleanups.push(() => socket.close());
  return socket;
}

describe("CaderoSocket liveness", () => {
  it("treats relay pings as liveness — no reconnect churn while idle", async () => {
    const relay = await server(40);
    await socketTo(relay.url);
    // longer than staleAfterMs (200) + the 1000ms reconnect backoff, so a
    // missed-ping stale close would show up as a second connection
    await new Promise((r) => setTimeout(r, 1600));
    expect(relay.closes()).toBe(0);
    expect(relay.connections()).toBe(1);
  });

  it("still reconnects when the link goes silent", async () => {
    const relay = await server(null);
    await socketTo(relay.url);
    await new Promise((r) => setTimeout(r, 1500));
    expect(relay.connections()).toBeGreaterThanOrEqual(2);
  });

  it("close() resolves even when the server never completes the close handshake", async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    // Pausing the raw socket means the client's close frame is never read, so never answered.
    wss.on("connection", (ws) => {
      (ws as unknown as { _socket: import("node:net").Socket })._socket.pause();
    });
    cleanups.push(() => {
      for (const client of wss.clients) client.terminate();
      return new Promise<void>((resolve) => wss.close(() => resolve()));
    });
    const port = (wss.address() as { port: number }).port;
    const socket = new CaderoSocket({
      relayUrl: `http://127.0.0.1:${port}`,
      roomId: "mach_0000000000000000",
      token: "t",
      sessionKey: await generateSessionKey(),
      sessionId: "machine",
      closeTimeoutMs: 200,
    });
    await socket.connect();
    const started = Date.now();
    await socket.close();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
