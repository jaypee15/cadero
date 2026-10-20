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
      if (chunkOf(event) === "enc-fail") throw new Error("enc fail");
      return { tag: chunkOf(event) };
    },
    decryptEnvelope: async (_key: CryptoKey, envelope: { tag: string }) => {
      await gates.get(envelope.tag);
      if (envelope.tag === "garbage") throw new actual.EnvelopeError("invalid_event", "bad frame");
      if (envelope.tag.startsWith("wrong-key")) throw new actual.EnvelopeError("decryption_failed", "wrong key");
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
  const fatals: string[] = [];
  const socket = new MobileSocket({
    relayUrl: "http://127.0.0.1:1",
    roomId: "room_test",
    token: "t",
    sessionKey: null as unknown as CryptoKey,
    onEvent: (event) => handled.push(chunkOf(event)),
    onGap: () => undefined,
    onClosed: () => undefined,
    onFatal: (err) => fatals.push(err.reason),
  });
  const wire: Array<{ tag: string; seq: number }> = [];
  (socket as unknown as { ws: unknown }).ws = {
    readyState: 1,
    send: (raw: string) => wire.push(JSON.parse(raw)),
    close: () => undefined,
  };
  return { socket, wire, handled, fatals };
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

  // A frame whose encryption fails while an earlier one is still queued: its
  // caller sees the rejection, nothing is left unhandled (Vitest fails the run
  // on an unhandled rejection), and the frames around it still go out in order.
  it("rejects only the failed send and keeps later frames in order, with no unhandled rejection", async () => {
    gates.clear();
    const release = gate("first");
    const { socket, wire } = openSocket();
    const first = socket.send(frame("first"));
    const failed = socket.send(frame("enc-fail"));
    const failure = failed.then(
      () => "resolved",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    // Let the failed encryption reject while "first" still holds the chain.
    await flush();
    await flush();
    await flush();
    const third = socket.send(frame("third"));
    release();
    await first;
    await third;
    expect(await failure).toBe("enc fail");
    expect(wire.map(({ tag, seq }) => ({ tag, seq }))).toEqual([
      { tag: "first", seq: 0 },
      { tag: "third", seq: 1 },
    ]);
  });

  it("a wrong-key frame is terminal: onFatal fires once and no later frame is handled", async () => {
    gates.clear();
    const { socket, handled, fatals } = openSocket();
    const raw = (socket as unknown as { handleRaw(raw: string): void }).handleRaw.bind(socket);
    raw(JSON.stringify({ tag: "before" }));
    raw(JSON.stringify({ tag: "wrong-key-1" }));
    raw(JSON.stringify({ tag: "wrong-key-2" }));
    raw(JSON.stringify({ tag: "after" }));
    await vi.waitFor(() => expect(fatals.length).toBeGreaterThan(0));
    for (let i = 0; i < 5; i++) await flush();
    expect(fatals).toEqual(["decryption_failed"]);
    expect(handled).toEqual(["before"]);
  });
});
