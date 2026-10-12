import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WireEvent } from "@cadero/protocol";
import { createPhoneAccess } from "../src/daemon/phoneAccess.js";
import { saveMachine } from "../src/machine.js";
import type { CaderoSocketOptions } from "../src/socket.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

class FakeSocket {
  closed = false;
  sent: WireEvent[] = [];
  constructor(readonly opts: CaderoSocketOptions) {}
  async connect(): Promise<void> {
    this.opts.onOpen?.();
  }
  async send(event: WireEvent): Promise<void> {
    this.sent.push(event);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  onEvent(): void {}
}

async function setup(withMachine = true) {
  dir = mkdtempSync(join(tmpdir(), "cadero-phone-"));
  if (withMachine) {
    await saveMachine(dir, {
      version: 1,
      relayUrl: "https://cadero.dev",
      roomId: "mach_0123456789abcdef",
      key: "A".repeat(43),
      label: "Desk",
      createdAt: 1,
    });
  }
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  const source = { listSessions: (): never[] => [], getSession: () => undefined };
  const phone = createPhoneAccess({
    caderoDir: dir,
    source,
    log: (l) => logs.push(l),
    makeSocket: (o) => {
      const s = new FakeSocket(o);
      sockets.push(s);
      return s;
    },
  });
  return { phone, sockets, logs, source };
}

describe("createPhoneAccess", () => {
  it("serializes overlapping reloads so only one socket stays live", async () => {
    const { phone, sockets } = await setup();
    await Promise.all([phone.reload(), phone.reload()]);
    expect(sockets.filter((s) => !s.closed)).toHaveLength(1);
    expect(sockets[sockets.length - 1]!.closed).toBe(false);
    await phone.stop();
    expect(sockets.filter((s) => !s.closed)).toHaveLength(0);
    await phone.reload(); // no-op after stop
    expect(sockets.filter((s) => !s.closed)).toHaveLength(0);
  });

  it("stays local-only without a machine", async () => {
    const { phone, sockets, logs } = await setup(false);
    await phone.reload();
    expect(sockets).toHaveLength(0);
    expect(logs).toContain("phone access off — run `cadero pair` to pair this machine");
  });

  it("pushes state on its own socket when that socket opens", async () => {
    const { phone, sockets } = await setup();
    await phone.reload();
    await new Promise((r) => setTimeout(r, 10));
    expect(sockets[0]!.sent.some((e) => e.event === "MACHINE_STATE")).toBe(true);
    await phone.stop();
  });

  it("never leaves an unhandled rejection when the bridge cannot start", async () => {
    const { phone, logs, source } = await setup();
    source.listSessions = () => {
      throw new Error("boom");
    };
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      await phone.reload();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      expect(rejections).toEqual([]);
      expect(logs.some((l) => l.includes("boom"))).toBe(true);
    } finally {
      process.off("unhandledRejection", onRejection);
      await phone.stop();
    }
  });
});
