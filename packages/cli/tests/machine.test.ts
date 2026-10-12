import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePairingPayload } from "@cadero/protocol";
import {
  createMachine,
  defaultMachineLabel,
  loadMachine,
  machinePairingPayload,
  saveMachine,
  type MachineRecord,
} from "../src/machine.js";
import { buildPairingPayload } from "../src/pairing.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const record: MachineRecord = {
  version: 1,
  relayUrl: "https://cadero.dev",
  roomId: "mach_0123456789abcdef",
  key: "A".repeat(43),
  label: "MacBook",
  createdAt: 1,
};

describe("machine identity", () => {
  it("saves privately and loads back; invalid files load as null", async () => {
    dir = mkdtempSync(join(tmpdir(), "cm-"));
    const caderoDir = join(dir, "cadero");
    expect(await loadMachine(caderoDir)).toBeNull();
    await saveMachine(caderoDir, record);
    expect(await loadMachine(caderoDir)).toEqual(record);
    expect(statSync(join(caderoDir, "machine.json")).mode & 0o777).toBe(0o600);
    expect(statSync(caderoDir).mode & 0o777).toBe(0o700);
    writeFileSync(join(caderoDir, "machine.json"), "{not json");
    expect(await loadMachine(caderoDir)).toBeNull();
  });

  it("registers a machine room and generates a fresh key", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ room_id: "mach_00112233445566ff" }), { status: 200 });
    }) as typeof fetch;
    const made = await createMachine({ relayUrl: "https://cadero.dev", token: "gho_x", label: "MacBook", fetchImpl, now: () => 7 });
    expect(calls).toEqual([{ url: "https://cadero.dev/v1/machines", auth: "Bearer gho_x" }]);
    expect(made).toMatchObject({ version: 1, roomId: "mach_00112233445566ff", label: "MacBook", createdAt: 7 });
    expect(made.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("explains a rejected login", async () => {
    const fetchImpl = (async () => new Response("{}", { status: 401 })) as typeof fetch;
    await expect(createMachine({ relayUrl: "https://cadero.dev", token: "bad", label: "M", fetchImpl })).rejects.toThrow(
      "saved login was rejected (HTTP 401) — run: cadero login",
    );
  });

  it("builds a machine payload the phone parses as a machine", () => {
    expect(parsePairingPayload(machinePairingPayload(record))).toEqual({
      relay: "https://cadero.dev",
      room: "mach_0123456789abcdef",
      key: "A".repeat(43),
      label: "MacBook",
      kind: "machine",
    });
    expect(buildPairingPayload({ relayUrl: "http://localhost:8787", roomId: "room_1", key: "k" })).toBe(
      "cadero://p?r=http%3A%2F%2Flocalhost%3A8787&m=room_1&k=k",
    );
  });

  it("derives a short machine label", () => {
    const label = defaultMachineLabel();
    expect(label.length).toBeGreaterThan(0);
    expect(label.length).toBeLessThanOrEqual(64);
    expect(label.endsWith(".local")).toBe(false);
  });

  it("concurrent saves each complete, leave one whole record and no temp files", async () => {
    dir = mkdtempSync(join(tmpdir(), "cm-"));
    const caderoDir = join(dir, "cadero");
    await Promise.all([saveMachine(caderoDir, { ...record, label: "One" }), saveMachine(caderoDir, { ...record, label: "Two" })]);
    expect(["One", "Two"]).toContain((await loadMachine(caderoDir))?.label);
    expect(readdirSync(caderoDir).filter((f) => f !== "machine.json")).toEqual([]);
  });

  it("a failing save rejects and leaves no temp file with the key", async () => {
    dir = mkdtempSync(join(tmpdir(), "cm-"));
    const caderoDir = join(dir, "cadero");
    // A directory named machine.json makes the final rename fail.
    mkdirSync(join(caderoDir, "machine.json"), { recursive: true });
    await expect(saveMachine(caderoDir, record)).rejects.toThrow();
    expect(readdirSync(caderoDir)).toEqual(["machine.json"]);
  });

  it("saves atomically: no temp file is left behind and an existing file is replaced whole", async () => {
    dir = mkdtempSync(join(tmpdir(), "cm-"));
    const caderoDir = join(dir, "cadero");
    await saveMachine(caderoDir, record);
    await saveMachine(caderoDir, { ...record, label: "Renamed" });
    expect((await loadMachine(caderoDir))?.label).toBe("Renamed");
    expect(readdirSync(caderoDir).filter((f) => f.startsWith("machine.json") && f !== "machine.json")).toEqual([]);
    expect(statSync(join(caderoDir, "machine.json")).mode & 0o777).toBe(0o600);
  });
});
