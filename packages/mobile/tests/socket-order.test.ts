// packages/mobile/tests/socket-order.test.ts
import { describe, expect, it, vi } from "vitest";
import type { WireEvent } from "@cadero/protocol";

// Encryption and decryption are async (WebCrypto). The first frame's work is
// held on a gate so it finishes after the second's: frames must still reach
// the wire, and onEvent, in call/arrival order (a stale MACHINE_STATE handled
// last would drop a pending approval card).
const gates = new Map<string, Promise<void>>();
const chunkOf = (event: WireEvent) => (event.event === "TERMINAL_DATA" ? event.payload.chunk : "");

vi.mock("@cadero/protocol", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cadero/protocol")>();
  return {
    ...actual,
    encryptEnvelope: async (_roomId: string, _key: CryptoKey, event: WireEvent) => {
      await gates.get(chunkOf(event));
      return { tag: chunkOf(event) };
    },
    decryptEnvelope: async (_key: CryptoKey, envelope: { tag: string }) => {
      await gates.get(envelope.tag);
      if (envelope.tag === "garbage") throw new actual.EnvelopeError("invalid_event", "bad frame");
      return { event: "TERMINAL_DATA", meta: { session_id: "s" }, payload: { chunk: envelope.tag } };
    },
  };
});

const { MobileSocket } = await import("../src/realtime/socket.js");

function gate(name: string): () => void {
  let release!: () => void;
  gates.set(name, new Promise<void>((resolve) => (release = resolve)));
  return release;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function openSocket() {
  const handled: string[] = [];
  const socket = new MobileSocket({
    relayUrl: "http://127.0.0.1:1",
    roomId: "room_test",
    token: "t",
    sessionKey: null as unknown as CryptoKey,
    onEvent: (event) => handled.push(chunkOf(event)),
    onGap: () => undefined,
    onClosed: () => undefined,
  });
  const wire: Array<{ tag: string; seq: number }> = [];
  (socket as unknown as { ws: unknown }).ws = { readyState: 1, send: (raw: string) => wire.push(JSON.parse(raw)) };
  return { socket, wire, handled };
}

const frame = (chunk: string): WireEvent => ({ event: "TERMINAL_DATA", meta: { session_id: "s" }, payload: { chunk } });

describe("MobileSocket frame order", () => {
  it("puts frames on the wire in send order even when an earlier encryption finishes last", async () => {
    gates.clear();
    const release = gate("first");
    const { socket, wire } = openSocket();
    const sends = [socket.send(frame("first")), socket.send(frame("second"))];
    await flush();
    await flush();
    release();
    await Promise.all(sends);
    expect(wire.map(({ tag, seq }) => ({ tag, seq }))).toEqual([
      { tag: "first", seq: 0 },
      { tag: "second", seq: 1 },
    ]);
  });

  it("hands received frames to onEvent in arrival order even when an earlier decryption finishes last", async () => {
    gates.clear();
    const release = gate("first");
    const { socket, handled } = openSocket();
    const raw = (socket as unknown as { handleRaw(raw: string): void }).handleRaw.bind(socket);
    raw(JSON.stringify({ tag: "first" }));
    raw(JSON.stringify({ tag: "garbage" })); // a dropped frame must not stall the ones after it
    raw(JSON.stringify({ tag: "second" }));
    await flush();
    await flush();
    release();
    await vi.waitFor(() => expect(handled).toHaveLength(2));
    expect(handled).toEqual(["first", "second"]);
  });
});
