import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

// Delegates to the real spawn unless a test installs a fake child.
const fakeSpawn = vi.hoisted(() => ({ child: null as unknown }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => fakeSpawn.child ?? actual.spawn(...args) };
});

import { DaemonConnection, ensureDaemon, spawnDetachedDaemon } from "../src/daemon/client.js";
import { daemonPaths, type DaemonPaths } from "../src/daemon/paths.js";
import { DaemonServer } from "../src/daemon/server.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tempPaths(): DaemonPaths {
  const dir = mkdtempSync(join(tmpdir(), "cc-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return daemonPaths(dir);
}

async function serve(paths: DaemonPaths): Promise<DaemonServer> {
  const server = new DaemonServer({ paths, version: "9.9.9" });
  await server.listen();
  cleanups.push(() => server.close());
  return server;
}

describe("DaemonConnection", () => {
  it("performs request/response and surfaces daemon errors", async () => {
    const paths = tempPaths();
    await serve(paths);
    const conn = await DaemonConnection.connect(paths.socket);
    cleanups.push(() => conn.close());
    const hello = await conn.request({ t: "hello", version: "9.9.9", protocol: 1 }, "hello");
    expect(hello.version).toBe("9.9.9");
    const list = await conn.request({ t: "list" }, "sessions");
    expect(list.sessions).toEqual([]);
    await expect(conn.request({ t: "attach", id: "s_nope", cols: 80, rows: 24 }, "attached")).rejects.toThrow(
      "no live session s_nope",
    );
  });

  it("rejects connect when nothing is listening", async () => {
    const paths = tempPaths();
    await expect(DaemonConnection.connect(paths.socket, 300)).rejects.toThrow();
  });

  it("fires onClose when the daemon goes away", async () => {
    const paths = tempPaths();
    const server = await serve(paths);
    const conn = await DaemonConnection.connect(paths.socket);
    const closed = new Promise<void>((resolve) => conn.onClose(resolve));
    await server.close();
    await closed;
  });
});

describe("ensureDaemon", () => {
  it("connects to a running daemon without spawning", async () => {
    const paths = tempPaths();
    await serve(paths);
    let spawned = 0;
    const conn = await ensureDaemon({ paths, spawnDaemon: () => spawned++ });
    cleanups.push(() => conn?.close());
    expect(conn).not.toBeNull();
    expect(spawned).toBe(0);
  });

  it("spawns the daemon when absent and waits for it to listen", async () => {
    const paths = tempPaths();
    let spawned = 0;
    const conn = await ensureDaemon({
      paths,
      spawnDaemon: () => {
        spawned++;
        setTimeout(() => void serve(paths), 300); // daemon takes a moment to boot
      },
    });
    cleanups.push(() => conn?.close());
    expect(spawned).toBe(1);
    expect(conn).not.toBeNull();
  });

  it("two launchers racing both end up connected to one daemon", async () => {
    const paths = tempPaths();
    const spawn = () => {
      setTimeout(() => {
        const server = new DaemonServer({ paths, version: "9.9.9" });
        server.listen().then(
          () => cleanups.push(() => server.close()),
          () => undefined, // the loser of the race
        );
      }, 100);
    };
    const [a, b] = await Promise.all([
      ensureDaemon({ paths, spawnDaemon: spawn }),
      ensureDaemon({ paths, spawnDaemon: spawn }),
    ]);
    cleanups.push(() => a?.close(), () => b?.close());
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
  });

  it("returns null when the daemon never comes up", async () => {
    const paths = tempPaths();
    const conn = await ensureDaemon({ paths, spawnDaemon: () => undefined, timeoutMs: 400 });
    expect(conn).toBeNull();
  });
});

describe("spawnDetachedDaemon", () => {
  it("swallows asynchronous spawn errors instead of crashing the launcher", () => {
    const child = Object.assign(new EventEmitter(), { unref: () => undefined });
    fakeSpawn.child = child;
    cleanups.push(() => {
      fakeSpawn.child = null;
    });
    spawnDetachedDaemon(tempPaths(), "/nonexistent/entry.js", {});
    // An EventEmitter throws on 'error' with no listener, as an unhandled child error would.
    expect(() => child.emit("error", new Error("spawn EAGAIN"))).not.toThrow();
  });
});
