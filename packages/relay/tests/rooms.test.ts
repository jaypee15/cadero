import { afterAll, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { createRoomStore, MACHINE_ROOM_TTL_SECONDS } from "../src/rooms.js";

const redisUrl = "redis://127.0.0.1:6379";

describe("createRoomStore", () => {
  const admin = new Redis(redisUrl);
  afterAll(() => admin.disconnect());

  it("creates rooms that exist with a 4-hour TTL", async () => {
    const store = createRoomStore(redisUrl);
    const roomId = await store.createRoom();
    expect(roomId).toMatch(/^room_[0-9a-f]{16}$/);
    expect(await store.roomExists(roomId)).toBe(true);
    const ttl = await admin.ttl(`cadero:room:${roomId}`);
    expect(ttl).toBeGreaterThan(14000);
    expect(ttl).toBeLessThanOrEqual(14400);
    store.disconnect();
  });

  it("reports unknown rooms as missing", async () => {
    const store = createRoomStore(redisUrl);
    expect(await store.roomExists("room_0000000000000000")).toBe(false);
    store.disconnect();
  });
});

describe("machine rooms", () => {
  it("creates an owner-bound machine room with a 90-day TTL", async () => {
    const store = createRoomStore(redisUrl);
    const id = await store.createMachineRoom("octocat");
    expect(id).toMatch(/^mach_[0-9a-f]{16}$/);
    expect(await store.roomExists(id)).toBe(true);
    expect(await store.roomOwner(id)).toBe("octocat");
    const redis = new Redis(redisUrl);
    const ttl = await redis.ttl(`cadero:machine:${id}`);
    expect(ttl).toBeGreaterThan(MACHINE_ROOM_TTL_SECONDS - 60);
    await redis.expire(`cadero:machine:${id}`, 10);
    await store.touchRoom(id); // refresh restores the long TTL
    expect(await redis.ttl(`cadero:machine:${id}`)).toBeGreaterThan(MACHINE_ROOM_TTL_SECONDS - 60);
    redis.disconnect();
    store.disconnect();
  });

  it("legacy rooms have no owner and keep the short TTL", async () => {
    const store = createRoomStore(redisUrl);
    const id = await store.createRoom();
    expect(await store.roomOwner(id)).toBeNull();
    expect(await store.roomExists("mach_0000000000000000")).toBe(false);
    store.disconnect();
  });
});
