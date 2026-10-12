import { randomBytes } from "node:crypto";
import { chmodSync, renameSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { exportSessionKey, generateSessionKey } from "@cadero/protocol";
import { ensurePrivateDir } from "./daemon/paths.js";
import { buildPairingPayload } from "./pairing.js";

export const MACHINE_FILE = "machine.json";

const MachineRecordSchema = z.object({
  version: z.literal(1),
  relayUrl: z.string().url(),
  roomId: z.string().regex(/^mach_[0-9a-f]{16}$/),
  key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  label: z.string().min(1).max(64),
  createdAt: z.number().int().nonnegative(),
});

export type MachineRecord = z.infer<typeof MachineRecordSchema>;

export async function loadMachine(caderoDir: string): Promise<MachineRecord | null> {
  try {
    const parsed = MachineRecordSchema.safeParse(JSON.parse(await readFile(join(caderoDir, MACHINE_FILE), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The machine key lives here and in the phone only — never on the relay. */
export async function saveMachine(caderoDir: string, record: MachineRecord): Promise<void> {
  ensurePrivateDir(caderoDir);
  const file = join(caderoDir, MACHINE_FILE);
  // Write a private temp file and rename it over the old one: readers never
  // see a half-written key, and the key is never in a world-readable file.
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } catch (error) {
    // A failed save must not leave the key behind in a stray temp file.
    rmSync(temp, { force: true });
    throw error;
  }
}

export async function createMachine(opts: {
  relayUrl: string;
  token: string;
  label: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<MachineRecord> {
  const res = await (opts.fetchImpl ?? fetch)(`${opts.relayUrl}/v1/machines`, {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.token}`, "User-Agent": "cadero" },
  });
  if (!res.ok) {
    if (res.status === 401) throw new Error("saved login was rejected (HTTP 401) — run: cadero login");
    throw new Error(`machine registration failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { room_id?: unknown };
  if (typeof body.room_id !== "string" || !/^mach_[0-9a-f]{16}$/.test(body.room_id)) {
    throw new Error("machine registration response missing room_id");
  }
  return {
    version: 1,
    relayUrl: opts.relayUrl,
    roomId: body.room_id,
    key: await exportSessionKey(await generateSessionKey()),
    label: opts.label.slice(0, 64),
    createdAt: (opts.now ?? Date.now)(),
  };
}

export function machinePairingPayload(record: MachineRecord): string {
  return buildPairingPayload({
    relayUrl: record.relayUrl,
    roomId: record.roomId,
    key: record.key,
    label: record.label,
    kind: "machine",
  });
}

export function defaultMachineLabel(): string {
  const name = hostname().replace(/\.local$/i, "").slice(0, 64).trim();
  return name.length > 0 ? name : "this machine";
}
