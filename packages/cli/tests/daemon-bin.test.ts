import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as pty from "node-pty";
import { afterEach, describe, expect, it } from "vitest";

const distMain = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "main.js");
let root: string | undefined;

afterEach(() => {
  if (!root) return;
  const lock = join(root, "cadero", "daemon.lock");
  if (existsSync(lock)) {
    try {
      process.kill(Number(readFileSync(lock, "utf8")), "SIGTERM");
    } catch {
      // already gone
    }
  }
  rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("cadero daemon (built binary)", () => {
  it("auto-starts the daemon, runs the agent, survives the terminal closing, and lists the session", async () => {
    expect(existsSync(distMain)).toBe(true); // `npm run build` must run first
    root = mkdtempSync(join(tmpdir(), "cb-"));
    const agents = join(root, "agents");
    mkdirSync(agents);
    writeFileSync(join(agents, "claude"), "#!/bin/bash\nprintf 'fake-claude:%s\\n' \"$*\"\nsleep 30\n");
    chmodSync(join(agents, "claude"), 0o755);
    const env = { ...process.env, PATH: `${agents}:${process.env.PATH}`, CADERO_DIR: join(root, "cadero") };

    const term = pty.spawn(process.execPath, [distMain, "claude", "--resume", "x y"], {
      cols: 100,
      rows: 30,
      cwd: root,
      env: env as Record<string, string>,
    });
    let text = "";
    term.onData((d) => (text += d));
    const start = Date.now();
    while (!text.includes("fake-claude:--resume x y")) {
      if (Date.now() - start > 10000) throw new Error(`timeout; got ${JSON.stringify(text)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    term.kill(); // close the terminal window

    await new Promise((r) => setTimeout(r, 300));
    const listing = execFileSync(process.execPath, [distMain, "sessions"], { env, encoding: "utf8" });
    expect(listing).toMatch(/s_[0-9a-f]{6}\s+claude/);
  }, 20000);
});
