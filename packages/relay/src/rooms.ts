import { Redis } from "ioredis";
import { randomBytes } from "node:crypto";

export const ROOM_TTL_SECONDS = 14400;
/** A paired machine may sit unused for weeks; every join/frame refreshes this. */
export const MACHINE_ROOM_TTL_SECONDS = 7776000;

const MACHINE_PREFIX = "mach_";

function roomKey(roomId: string): string {
  return `cadero:room:${roomId}`;
}

function machineKey(roomId: string): string {
  return `cadero:machine:${roomId}`;
}

export function isMachineRoom(roomId: string): boolean {
  return roomId.startsWith(MACHINE_PREFIX);
}

export interface RoomStore {
  createRoom(): Promise<string>;
  /** A long-lived room only `owner` (a GitHub login) may join. */
  createMachineRoom(owner: string): Promise<string>;
  roomExists(roomId: string): Promise<boolean>;
  /** The owning login for a machine room; null for legacy session rooms. */
  roomOwner(roomId: string): Promise<string | null>;
  touchRoom(roomId: string): Promise<void>;
  disconnect(): void;
}

export function createRoomStore(redisUrl: string): RoomStore {
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
  redis.on("error", () => {
    // Callers surface failures through rejected commands; connection errors
    // stay silent so redis-down does not spam stderr.
  });

  return {
    async createRoom(): Promise<string> {
      const roomId = `room_${randomBytes(8).toString("hex")}`;
      await redis.set(roomKey(roomId), "1", "EX", ROOM_TTL_SECONDS);
      return roomId;
    },

    async createMachineRoom(owner: string): Promise<string> {
      const roomId = `${MACHINE_PREFIX}${randomBytes(8).toString("hex")}`;
      await redis.set(machineKey(roomId), owner, "EX", MACHINE_ROOM_TTL_SECONDS);
      return roomId;
    },

    async roomExists(roomId: string): Promise<boolean> {
      const key = isMachineRoom(roomId) ? machineKey(roomId) : roomKey(roomId);
      return (await redis.exists(key)) === 1;
    },

    async roomOwner(roomId: string): Promise<string | null> {
      if (!isMachineRoom(roomId)) return null;
      return redis.get(machineKey(roomId));
    },

    async touchRoom(roomId: string): Promise<void> {
      if (isMachineRoom(roomId)) await redis.expire(machineKey(roomId), MACHINE_ROOM_TTL_SECONDS);
      else await redis.expire(roomKey(roomId), ROOM_TTL_SECONDS);
    },

    disconnect(): void {
      redis.disconnect();
    },
  };
}
