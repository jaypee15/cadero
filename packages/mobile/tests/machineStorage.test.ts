import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { createIndexedDbMachineStorage, createMemoryMachineStorage, type StoredMachine } from "../src/state/machineStorage";

const machine: StoredMachine = {
  roomId: "mach_0123456789abcdef",
  relayUrl: "https://cadero.dev",
  key: "A".repeat(43),
  label: "MacBook",
  addedAt: 1,
};

describe("machine storage", () => {
  it("persists machines across storage instances on the same IndexedDB", async () => {
    const factory = new IDBFactory();
    await createIndexedDbMachineStorage(factory).save([machine]);
    expect(await createIndexedDbMachineStorage(factory).load()).toEqual([machine]);
  });

  it("drops malformed entries and survives a missing IndexedDB", async () => {
    const factory = new IDBFactory();
    const storage = createIndexedDbMachineStorage(factory);
    await storage.save([machine, { ...machine, key: "short" } as StoredMachine]);
    expect(await storage.load()).toEqual([machine]);
    const none = createIndexedDbMachineStorage(undefined);
    expect(await none.load()).toEqual([]);
    await none.save([machine]); // no throw
  });

  it("memory storage round-trips", async () => {
    const storage = createMemoryMachineStorage();
    await storage.save([machine]);
    expect(await storage.load()).toEqual([machine]);
  });
});
