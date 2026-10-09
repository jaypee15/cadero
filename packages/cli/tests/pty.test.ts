import { describe, expect, it } from "vitest";
import { createPtySession } from "../src/pty.js";

function untilContains(
  session: { onData(cb: (chunk: string) => void): void; kill(): void },
  needle: string,
  timeoutMs = 5000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      session.kill();
      reject(new Error(`timed out waiting for ${JSON.stringify(needle)}; got ${JSON.stringify(buffer)}`));
    }, timeoutMs);
    session.onData((chunk) => {
      buffer += chunk;
      if (buffer.includes(needle)) {
        clearTimeout(timer);
        resolve(buffer);
      }
    });
  });
}

describe("createPtySession", () => {
  it("streams output from a real process", async () => {
    const session = createPtySession({
      command: "bash",
      args: ["-c", "printf hello-pty; exit 0"],
      cwd: process.cwd(),
    });
    const buffer = await untilContains(session, "hello-pty");
    expect(buffer).toContain("hello-pty");
    session.kill();
  });

  it("writes input into the running process", async () => {
    const session = createPtySession({
      command: "bash",
      args: ["-c", 'read line; printf "got:%s" "$line"'],
      cwd: process.cwd(),
    });
    await new Promise((r) => setTimeout(r, 300));
    session.write("from-cadero\r");
    const buffer = await untilContains(session, "got:from-cadero");
    expect(buffer).toContain("got:from-cadero");
    session.kill();
  });

  it("throws a clear error for a missing binary", () => {
    expect(() =>
      createPtySession({ command: "definitely-not-a-real-agent-xyz", cwd: process.cwd() }),
    ).toThrow(/failed to start/);
  });

  it("uses the given base env plus extra env, and exposes the pid", async () => {
    const session = createPtySession({
      command: "/bin/bash",
      args: ["-c", 'printf "v=%s x=%s" "$CADERO_TEST_BASE" "$CADERO_SESSION"'],
      cwd: process.cwd(),
      env: { PATH: "/usr/bin:/bin", CADERO_TEST_BASE: "from-launcher" },
      extraEnv: { CADERO_SESSION: "s_abc123" },
    });
    expect(session.pid).toBeGreaterThan(0);
    const buffer = await untilContains(session, "x=s_abc123");
    expect(buffer).toContain("v=from-launcher x=s_abc123");
    session.kill();
  });
  it("daemon path: child sees the launcher's TERM and no injected FORCE_COLOR/CADERO_ACTIVE", async () => {
    const session = createPtySession({
      command: "/bin/bash",
      args: ["-c", 'printf "T=%s F=[%s] A=[%s] END" "$TERM" "$FORCE_COLOR" "$CADERO_ACTIVE"'],
      cwd: process.cwd(),
      env: { TERM: "xterm-kitty", PATH: "/usr/bin:/bin" },
    });
    const buffer = await untilContains(session, "END");
    expect(buffer).toContain("T=xterm-kitty F=[] A=[] END");
    session.kill();
  });

  it("legacy path (no env) keeps FORCE_COLOR and CADERO_ACTIVE", async () => {
    const session = createPtySession({
      command: "/bin/bash",
      args: ["-c", 'printf "F=[%s] A=[%s] END" "$FORCE_COLOR" "$CADERO_ACTIVE"'],
      cwd: process.cwd(),
    });
    const buffer = await untilContains(session, "END");
    expect(buffer).toContain("F=[3] A=[true] END");
    session.kill();
  });

  it("reports 128+signal when the child dies from a signal", async () => {
    const session = createPtySession({
      command: "/bin/bash",
      args: ["-c", "kill -TERM $$"],
      cwd: process.cwd(),
    });
    const code = await new Promise<number>((resolve) => session.onExit(resolve));
    expect(code).toBe(143);
  });

  it("resize after the child exited does not throw", async () => {
    const session = createPtySession({ command: "/bin/bash", args: ["-c", "exit 0"], cwd: process.cwd() });
    await new Promise<number>((resolve) => session.onExit(resolve));
    expect(() => session.resize(100, 30)).not.toThrow();
  });
});
