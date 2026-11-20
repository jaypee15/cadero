import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/main.js";
import { DaemonConnection } from "../src/daemon/client.js";
import { DAEMON_PROTOCOL } from "../src/daemon/ipc.js";
import type { TerminalIO } from "../src/launcher.js";
import { CADERO_VERSION } from "../src/version.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

type FakeStdin = PassThrough & { isTTY: boolean; isRaw: boolean; rawModes: boolean[]; setRawMode(mode: boolean): void };

/** A terminal whose stdin the test types into (or closes), recording raw-mode switches. */
function fakeTerminal(errs: string[]): { io: TerminalIO; stdin: FakeStdin } {
  const stdin: FakeStdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    rawModes: [] as boolean[],
    setRawMode(mode: boolean) {
      stdin.isRaw = mode;
      stdin.rawModes.push(mode);
    },
  });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  return { io: { stdin, stdout, stderr: (line) => errs.push(line) }, stdin };
}

function fakeFetch(routes: Record<string, { status: number; body: unknown }>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const route = routes[String(input)];
    if (!route) throw new Error(`unexpected fetch: ${String(input)}`);
    return new Response(JSON.stringify(route.body), { status: route.status });
  }) as typeof fetch;
}

describe("runCli", () => {
  it("login runs the device flow and saves credentials", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    const lines: string[] = [];
    const code = await runCli(["login"], {
      caderoDir: dir,
      env: { CADERO_GITHUB_CLIENT_ID: "cid-test" },
      fetchImpl: fakeFetch({
        "https://github.com/login/device/code": {
          status: 200,
          body: {
            device_code: "dev",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            interval: 1,
            expires_in: 10,
          },
        },
        "https://github.com/login/oauth/access_token": {
          status: 200,
          body: { access_token: "tok123" },
        },
      }),
      stdout: (line) => lines.push(line),
      stderr: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain("ABCD-1234");
    const { loadCredentials } = await import("../src/credentials.js");
    expect(await loadCredentials(dir)).toEqual({ githubToken: "tok123" });
  });

  it("login without CADERO_GITHUB_CLIENT_ID exits 1 with guidance", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    const errs: string[] = [];
    const code = await runCli(["login"], {
      caderoDir: dir,
      env: {},
      stderr: (l) => errs.push(l),
    });
    expect(code).toBe(1);
    expect(errs.join("\n")).toContain("CADERO_GITHUB_CLIENT_ID");
  });

  it("login uses CADERO_GITHUB_CLIENT_ID from env", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    const lines: string[] = [];
    const code = await runCli(["login"], {
      caderoDir: dir,
      env: { CADERO_GITHUB_CLIENT_ID: "cid-env" },
      fetchImpl: fakeFetch({
        "https://github.com/login/device/code": {
          status: 200,
          body: {
            device_code: "dev",
            user_code: "ABCD-1234",
            verification_uri: "https://github.com/login/device",
            interval: 1,
            expires_in: 10,
          },
        },
        "https://github.com/login/oauth/access_token": {
          status: 200,
          body: { access_token: "tok123" },
        },
      }),
      stdout: (l) => lines.push(l),
      stderr: (l) => lines.push(l),
    });
    expect(code).toBe(0);
    expect(await (await import("../src/credentials.js")).loadCredentials(dir)).toEqual({
      githubToken: "tok123",
    });
  });

  it("start without credentials exits 1 with guidance", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    const errs: string[] = [];
    const code = await runCli(["start", "--session", "--relay-url", "https://r.example.com"], {
      caderoDir: dir,
      stderr: (line) => errs.push(line),
    });
    expect(code).toBe(1);
    expect(errs.join("\n")).toContain("cadero login");
  });

  it("start --session prints a one-line deprecation notice to stderr", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    const errs: string[] = [];
    const lines: string[] = [];
    await runCli(["start", "--session", "--relay-url", "https://r.example.com"], {
      caderoDir: dir,
      stdout: (line) => lines.push(line),
      stderr: (line) => errs.push(line),
    });
    expect(errs).toContain("cadero start --session is deprecated and will be removed; use cadero pair + cadero claude");
    expect(lines.join("\n")).not.toContain("deprecated");
  });

  it("start without --session prints no deprecation notice", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    const errs: string[] = [];
    await runCli(["start"], { caderoDir: dir, stderr: (line) => errs.push(line) });
    expect(errs.join("\n")).not.toContain("deprecated");
  });

  it("start defaults to the deployed relay when none is given", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "tok" }));
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      throw new Error("stop at pair");
    }) as unknown as typeof fetch;
    await expect(runCli(["start", "--session"], { caderoDir: dir, env: {}, fetchImpl })).rejects.toThrow(
      "stop at pair",
    );
    expect(urls[0]).toContain("https://cadero.dev/v1/pair");
  });

  it("start prefers CADERO_RELAY_URL over the default", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "tok" }));
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      throw new Error("stop");
    }) as unknown as typeof fetch;
    await expect(
      runCli(["start", "--session"], {
        caderoDir: dir,
        env: { CADERO_RELAY_URL: "https://relay.example.com" },
        fetchImpl,
      }),
    ).rejects.toThrow("stop");
    expect(urls[0]).toContain("https://relay.example.com/v1/pair");
  });

  it("start prefers --relay-url over everything", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "tok" }));
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      throw new Error("stop");
    }) as unknown as typeof fetch;
    await expect(
      runCli(["start", "--session", "--relay-url", "http://127.0.0.1:1"], {
        caderoDir: dir,
        env: { CADERO_RELAY_URL: "https://relay.example.com" },
        fetchImpl,
      }),
    ).rejects.toThrow("stop");
    expect(urls[0]).toContain("http://127.0.0.1:1/v1/pair");
  });

  it("start with an invalid CADERO_MIRROR_GRACE_MS exits 1 before pairing", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "tok" }));
    const errs: string[] = [];
    const code = await runCli(["start", "--session", "--relay-url", "https://r.example.com"], {
      caderoDir: dir,
      env: { CADERO_MIRROR_GRACE_MS: "banana" },
      stderr: (l) => errs.push(l),
    });
    expect(code).toBe(1);
    expect(errs.join("\n")).toContain("CADERO_MIRROR_GRACE_MS");
  });

  it("start pairs an unpaired machine, then runs the agent through the daemon", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ room_id: "mach_0000000000000001" }), { status: 200 });
    }) as typeof fetch;
    const lines: string[] = [];
    const errs: string[] = [];
    // What had been printed when each daemon connection was asked for.
    const connects: Array<{ stdout: string; stderr: string }> = [];
    const code = await runCli(["start"], {
      caderoDir: dir,
      env: { PATH: "/usr/bin:/bin" },
      fetchImpl,
      isTTY: true,
      stdout: (l) => lines.push(l),
      stderr: (l) => errs.push(l),
      connect: async () => {
        connects.push({ stdout: lines.join("\n"), stderr: errs.join("\n") });
        return null;
      },
      waitForEnter: async () => undefined,
    });
    // The daemon is told about the new machine once it is saved, before the agent starts.
    expect(connects.length).toBeGreaterThanOrEqual(1);
    expect(connects[0]!.stdout).toContain("You only need to do this once");
    expect(connects[0]!.stderr).not.toContain("cadero start now runs");
    expect(errs[0]).toBe("Could not reach the Cadero daemon — phone access starts the next time you run `cadero claude`.");
    expect(urls).toEqual(["https://cadero.dev/v1/machines"]);
    expect(JSON.parse(readFileSync(join(dir, "machine.json"), "utf8")).roomId).toBe("mach_0000000000000001");
    expect(lines.join("\n")).toContain("t=m");
    expect(lines.join("\n")).toContain("You only need to do this once");
    expect(errs.join("\n")).toContain("cadero start now runs claude through the Cadero daemon");
    expect(errs.join("\n")).toContain("'claude' not found on PATH");
    expect(code).toBe(127);
  });

  it("first-run start on a terminal waits for Enter after the QR before starting the agent", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ room_id: "mach_0000000000000001" }), { status: 200 })) as typeof fetch;
    const lines: string[] = [];
    const errs: string[] = [];
    let pressEnter!: () => void;
    let waited = 0;
    const run = runCli(["start"], {
      caderoDir: dir,
      env: { PATH: "/usr/bin:/bin" },
      fetchImpl,
      isTTY: true,
      stdout: (l) => lines.push(l),
      stderr: (l) => errs.push(l),
      connect: async () => null,
      waitForEnter: () => {
        waited += 1;
        return new Promise<void>((resolve) => (pressEnter = resolve));
      },
    });
    for (let i = 0; i < 100 && waited === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(waited).toBe(1);
    expect(lines.join("\n")).toContain("t=m");
    expect(lines.join("\n")).toContain("Press Enter once you've scanned the code");
    await new Promise((r) => setTimeout(r, 50));
    // The agent (whose screen would wipe the QR) has not been started.
    expect(errs.join("\n")).not.toContain("not found on PATH");
    pressEnter();
    expect(await run).toBe(127);
    expect(errs.join("\n")).toContain("'claude' not found on PATH");
  });

  it("first-run start without a terminal does not wait for Enter", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ room_id: "mach_0000000000000001" }), { status: 200 })) as typeof fetch;
    const lines: string[] = [];
    let waited = 0;
    const code = await runCli(["start"], {
      caderoDir: dir,
      env: { PATH: "/usr/bin:/bin" },
      fetchImpl,
      isTTY: false,
      stdout: (l) => lines.push(l),
      stderr: () => undefined,
      connect: async () => null,
      waitForEnter: async () => {
        waited += 1;
      },
    });
    expect(code).toBe(127);
    expect(waited).toBe(0);
    const text = lines.join("\n");
    expect(text).not.toContain("Press Enter");
    // Neither the QR nor the pairing payload (which carries the machine key) reaches a non-terminal.
    const key = JSON.parse(readFileSync(join(dir, "machine.json"), "utf8")).key as string;
    expect(text).toContain("Run this in a terminal to see the pairing QR code.");
    expect(text).not.toContain("cadero://");
    expect(text).not.toContain(key);
    expect(text).not.toMatch(/[▀▄█]/);
  });

  describe("first-run start reading the terminal", () => {
    async function firstRun(act: (stdin: FakeStdin) => void, expectedCode = 127) {
      dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
      writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ room_id: "mach_0000000000000001" }), { status: 200 })) as typeof fetch;
      const lines: string[] = [];
      const errs: string[] = [];
      const { io, stdin } = fakeTerminal(errs);
      let settled = false;
      const run = runCli(["start"], {
        caderoDir: dir,
        env: { PATH: "/usr/bin:/bin" },
        fetchImpl,
        isTTY: true,
        io,
        stdout: (l) => lines.push(l),
        stderr: (l) => errs.push(l),
        connect: async () => null,
      }).finally(() => (settled = true));
      for (let i = 0; i < 100 && !lines.join("\n").includes("Press Enter"); i += 1) await new Promise((r) => setTimeout(r, 10));
      expect(lines.join("\n")).toContain("Press Enter once you've scanned the code");
      await new Promise((r) => setTimeout(r, 50));
      expect(settled).toBe(false);
      // The wait reads keys raw: Ctrl-D and Ctrl-C arrive as bytes, never as end-of-input or SIGINT.
      expect(stdin.isRaw).toBe(true);
      act(stdin);
      expect(await run).toBe(expectedCode);
      return { stdin, errs, lines };
    }

    it("Enter on the terminal ends the wait and starts the agent", async () => {
      const { stdin, errs } = await firstRun((stdin) => stdin.write("\r"));
      expect(errs.join("\n")).toContain("'claude' not found on PATH");
      expect(stdin.rawModes).toEqual([true, false]);
    });

    it("Ctrl-D ends the wait without ending the terminal, and the agent starts", async () => {
      const { stdin, errs } = await firstRun((stdin) => stdin.write("\u0004"));
      expect(errs.join("\n")).toContain("'claude' not found on PATH");
      // Still usable by the agent's desk terminal.
      expect(stdin.readableEnded).toBe(false);
      expect(stdin.destroyed).toBe(false);
      expect(stdin.rawModes).toEqual([true, false]);
      expect(stdin.isPaused()).toBe(true);
    });

    it("Ctrl-C at the wait exits 130 without starting the agent", async () => {
      const { stdin, errs, lines } = await firstRun((stdin) => stdin.write("\u0003"), 130);
      // One line says how to get the QR back: the machine is already saved.
      expect(errs.filter((l) => l.includes("Cancelled"))).toHaveLength(1);
      expect(errs[errs.length - 1]).toBe("Cancelled. Run `cadero pair` to show the QR again.");
      expect(lines.join("\n")).not.toContain("Cancelled");
      expect(errs.join("\n")).not.toContain("not found on PATH");
      expect(errs.join("\n")).not.toContain("cadero start now runs");
      expect(stdin.rawModes).toEqual([true, false]);
    });

    it("other keys do not end the wait", async () => {
      const { stdin } = await firstRun((stdin) => {
        stdin.write("abc");
        setTimeout(() => stdin.write("\n"), 50);
      });
      expect(stdin.rawModes).toEqual([true, false]);
    });

    it("a genuine end of input (the terminal went away) still ends the wait", async () => {
      const { stdin, errs } = await firstRun((stdin) => stdin.end());
      expect(errs.join("\n")).toContain("'claude' not found on PATH");
      expect(stdin.rawModes).toEqual([true, false]);
    });
  });

  it("start on a paired machine shows no QR and goes straight to the agent", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
    const setup = await runCli(["pair", "--name", "Desk"], {
      caderoDir: dir,
      env: {},
      fetchImpl: (async () =>
        new Response(JSON.stringify({ room_id: "mach_0000000000000001" }), { status: 200 })) as typeof fetch,
      isTTY: false,
      stdout: () => undefined,
      connect: async () => null,
    });
    expect(setup).toBe(0);
    const fetchImpl = (async () => {
      throw new Error("fetch must not be called for a paired machine");
    }) as unknown as typeof fetch;
    const lines: string[] = [];
    const errs: string[] = [];
    const code = await runCli(["start", "--agent", "codex"], {
      caderoDir: dir,
      env: { PATH: "/usr/bin:/bin" },
      fetchImpl,
      isTTY: true,
      stdout: (l) => lines.push(l),
      stderr: (l) => errs.push(l),
      connect: async () => null,
    });
    expect(lines.join("\n")).not.toContain("cadero://");
    expect(errs.join("\n")).toContain("cadero start now runs codex through the Cadero daemon");
    expect(errs.join("\n")).toContain("'codex' not found on PATH");
    expect(code).toBe(127);
  });

  it("start exits 1 without running the agent when the machine cannot be created", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
    const errs: string[] = [];
    const code = await runCli(["start"], {
      caderoDir: dir,
      env: { PATH: "/usr/bin:/bin" },
      fetchImpl: (async () => new Response("{}", { status: 401 })) as typeof fetch,
      stderr: (l) => errs.push(l),
      connect: async () => null,
    });
    expect(code).toBe(1);
    expect(errs.join("\n")).toContain("run: cadero login");
    expect(errs.join("\n")).not.toContain("not found on PATH");
  });

  it("help exits 0 and prints usage", async () => {
    const out: string[] = [];
    const code = await runCli(["--help"], { stdout: (l) => out.push(l) });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("cadero login");
  });

  it("usage lists the daemon commands", async () => {
    const lines: string[] = [];
    expect(await runCli(["--help"], { stdout: (l) => lines.push(l) })).toBe(0);
    const usage = lines.join("\n");
    for (const cmd of ["cadero daemon", "cadero claude", "cadero attach", "cadero sessions"]) {
      expect(usage).toContain(cmd);
    }
  });

  it("sessions reports a missing daemon clearly", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    const errors: string[] = [];
    const code = await runCli(["sessions"], { caderoDir: dir, stderr: (l) => errors.push(l) });
    expect(code).toBe(1);
    expect(errors).toEqual(["cadero: no daemon running"]);
  });

  it("pair requires a login", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    const errors: string[] = [];
    expect(await runCli(["pair"], { caderoDir: dir, stderr: (l) => errors.push(l), connect: async () => null })).toBe(1);
    expect(errors).toEqual(["not logged in; run: cadero login"]);
  });

  it("pair rejects a blank --name and trims trailing slashes on --relay-url", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
    const errors: string[] = [];
    const base = { caderoDir: dir, env: {}, connect: async () => null, stderr: (l: string) => errors.push(l) };
    expect(await runCli(["pair", "--name", "   "], base)).toBe(1);
    expect(errors).toEqual(["cadero: --name needs a non-empty value"]);
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ room_id: "mach_0000000000000001" }), { status: 200 });
    }) as typeof fetch;
    const lines: string[] = [];
    expect(
      await runCli(["pair", "--name", " Desk ", "--relay-url", "https://r.example//"], {
        ...base,
        fetchImpl,
        stdout: (l) => lines.push(l),
      }),
    ).toBe(0);
    expect(urls).toEqual(["https://r.example/v1/machines"]);
    expect(lines.join("\n")).toContain('add "Desk". Relay: https://r.example');
  });

  it("pair creates the machine once, reuses it, and rotates on request", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
    let rooms = 0;
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ room_id: `mach_${String(++rooms).padStart(16, "0")}` }), { status: 200 })) as typeof fetch;
    const run = async (args: string[]) => {
      const lines: string[] = [];
      const code = await runCli(args, {
        caderoDir: dir,
        env: {},
        fetchImpl,
        isTTY: true,
        stdout: (l) => lines.push(l),
        connect: async () => null,
      });
      return { code, text: lines.join("\n") };
    };
    const first = await run(["pair", "--name", "Desk"]);
    expect(first.code).toBe(0);
    expect(first.text).toContain("t=m");
    expect(first.text).toContain("mach_0000000000000001");
    const again = await run(["pair"]);
    expect(again.text).toContain("mach_0000000000000001"); // same machine, another phone
    expect(rooms).toBe(1);
    const rotated = await run(["pair", "--rotate"]);
    expect(rotated.text).toContain("mach_0000000000000002");
    expect(rotated.text).toContain("Phones paired before must scan this new code");
  });

  it("pair does not print the QR or the key when stdout is not a terminal", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ room_id: "mach_0000000000000001" }), { status: 200 })) as typeof fetch;
    const lines: string[] = [];
    const code = await runCli(["pair", "--name", "Desk"], {
      caderoDir: dir,
      env: {},
      fetchImpl,
      isTTY: false,
      stdout: (l) => lines.push(l),
      connect: async () => null,
    });
    const text = lines.join("\n");
    const key = JSON.parse(readFileSync(join(dir, "machine.json"), "utf8")).key as string;
    expect(code).toBe(0);
    expect(text).toContain("Run this in a terminal to see the pairing QR code.");
    expect(text).not.toContain("cadero://");
    expect(text).not.toContain(key);
  });

  describe("pair tells the daemon", () => {
    const PAIR_BUSY = "Phone access will start after the Cadero daemon restarts (it is running an older version with live sessions).";
    const PAIR_UNREACHABLE = "Could not reach the Cadero daemon — phone access starts the next time you run `cadero claude`.";
    let servers: Server[] = [];
    afterEach(async () => {
      await Promise.all(servers.map((srv) => new Promise((resolve) => srv.close(resolve))));
      servers = [];
    });

    type Behaviour = {
      version: string;
      /** Hang up right after the hello reply (an idle daemon restarting to upgrade). */
      restartOnHello?: boolean;
      machineChanged?: "ok" | "error";
    };

    // A tiny stand-in daemon speaking the newline-JSON ipc protocol.
    async function fakeDaemon(path: string, behaviour: Behaviour, seen: string[]): Promise<void> {
      const srv = createNetServer((sock: Socket) => {
        let buf = "";
        sock.on("data", (chunk) => {
          buf += chunk.toString();
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buf.slice(0, nl)) as { t: string };
            buf = buf.slice(nl + 1);
            seen.push(msg.t);
            if (msg.t === "hello") {
              sock.write(`${JSON.stringify({ t: "hello", version: behaviour.version, protocol: DAEMON_PROTOCOL, pid: 1 })}\n`);
              if (behaviour.restartOnHello) {
                setImmediate(() => {
                  sock.destroy();
                  srv.close();
                });
              }
            } else if (msg.t === "machine-changed") {
              const reply = behaviour.machineChanged === "error" ? { t: "error", message: "nope" } : { t: "ok" };
              sock.write(`${JSON.stringify(reply)}\n`);
            }
          }
        });
        sock.on("error", () => undefined);
      });
      servers.push(srv);
      await new Promise<void>((resolve) => srv.listen(path, resolve));
    }

    async function runPair(connect: () => Promise<DaemonConnection | null>) {
      dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
      writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
      const errors: string[] = [];
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ room_id: "mach_0000000000000001" }), { status: 200 })) as typeof fetch;
      const code = await runCli(["pair"], {
        caderoDir: dir,
        env: {},
        fetchImpl,
        stdout: () => undefined,
        stderr: (l) => errors.push(l),
        connect,
      });
      return { code, errors };
    }

    function sockPath(): string {
      return join(mkdtempSync(join(tmpdir(), "cd-")), "d.sock");
    }

    it("a current daemon is told the machine changed, without warnings", async () => {
      const path = sockPath();
      const seen: string[] = [];
      await fakeDaemon(path, { version: CADERO_VERSION }, seen);
      const { code, errors } = await runPair(() => DaemonConnection.connect(path));
      expect(code).toBe(0);
      expect(seen).toEqual(["hello", "machine-changed"]);
      expect(errors).toEqual([]);
    });

    it("an older daemon that stays up (live sessions) gets a clear restart warning", async () => {
      const path = sockPath();
      const seen: string[] = [];
      await fakeDaemon(path, { version: "0.0.1-old" }, seen);
      const { code, errors } = await runPair(() => DaemonConnection.connect(path));
      expect(code).toBe(0);
      expect(seen[0]).toBe("hello");
      expect(errors).toEqual([PAIR_BUSY]);
    });

    it("an older idle daemon that restarts is reconnected and told, without warnings", async () => {
      const oldPath = sockPath();
      const newPath = sockPath();
      const seenOld: string[] = [];
      const seenNew: string[] = [];
      await fakeDaemon(oldPath, { version: "0.0.1-old", restartOnHello: true }, seenOld);
      await fakeDaemon(newPath, { version: CADERO_VERSION }, seenNew);
      let calls = 0;
      const { errors } = await runPair(() => DaemonConnection.connect(calls++ === 0 ? oldPath : newPath));
      expect(seenOld).toEqual(["hello"]);
      expect(seenNew).toEqual(["hello", "machine-changed"]);
      expect(errors).toEqual([]);
    });

    it("warns when the daemon refuses machine-changed or cannot be reached", async () => {
      const path = sockPath();
      await fakeDaemon(path, { version: CADERO_VERSION, machineChanged: "error" }, []);
      expect((await runPair(() => DaemonConnection.connect(path))).errors).toEqual([PAIR_UNREACHABLE]);
      expect((await runPair(async () => null)).errors).toEqual([PAIR_UNREACHABLE]);
      expect(
        (await runPair(async () => {
          throw new Error("spawn failed");
        })).errors,
      ).toEqual([PAIR_UNREACHABLE]);
    });
  });
});
