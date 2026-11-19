// packages/mobile/tests/e2e/global-setup.ts
// Composed-system harness for the full-loop E2E: real Redis, real relay
// process, real CLI process driving a stub `claude`, static server for the
// built mobile export, and a seeded session token.
//
// The CLI gates its raw pairing payload on stdout being a TTY (zero-knowledge
// posture), so the CLI is spawned under a real PTY via node-pty and the
// payload is captured from the PTY stream.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { Redis } from "ioredis";
import { parsePairingPayload } from "@cadero/protocol";
import { runMain } from "@cadero/relay/main.js";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");

const STATIC_PORT = 4173;
const RELAY_PORT = 8790;
const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`;
// The CLI emits the compact payload (cadero://p?r=…&m=…&k=…); the long form
// (cadero://pair?v=1&…) is kept accepted for back-compat. The trailing CRLF
// is required so a PTY chunk boundary can never produce a truncated match.
const PAYLOAD_PATTERN = /cadero:\/\/(?:pair\?v=1|p)\?[^\r\n]+[\r\n]+/;
const SETUP_DEADLINE_MS = 30000;

const here = dirname(fileURLToPath(import.meta.url));
const e2eRoot = join(here, "..");
const repoRoot = join(e2eRoot, "..", "..");
const cliMain = join(repoRoot, "packages", "cli", "dist", "main.js");
const staticRoot = join(repoRoot, "packages", "mobile", "out");

// Tokens and payloads (which embed the session key) must never leak into logs.
function redact(text: string): string {
  return text
    .replace(/key=[A-Za-z0-9_-]+/g, "key=<redacted>")
    .replace(/cadero_[A-Za-z0-9]{32}/g, "cadero_<redacted>");
}

// Async poll with a deadline; must yield to the event loop so the PTY
// stream callbacks can fire.
async function until(fn: () => boolean, purpose: string, log: () => string): Promise<void> {
  const end = Date.now() + SETUP_DEADLINE_MS;
  while (!fn()) {
    if (Date.now() > end) {
      throw new Error(
        `e2e setup timed out after ${SETUP_DEADLINE_MS}ms waiting for ${purpose}.\n--- stream (redacted) ---\n${redact(log())}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const dialogFixtures = join(repoRoot, "packages", "cli", "tests", "fixtures", "dialogs");

/**
 * Everything the agent printed in a real PTY capture of its permission dialog (see
 * packages/cli/tests/fixtures/dialogs). The CLI recognises dialogs only on the rendered screen,
 * so the stubs print real agent bytes rather than hand-written look-alikes.
 */
function dialogBytes(name: string): string {
  return readFileSync(join(dialogFixtures, `${name}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { data?: string })
    .map((ev) => ev.data ?? "")
    .join("");
}

/**
 * A line-oriented stub agent. "danger" draws the agent's real permission dialog (captured at
 * 120x40, so the spec sizes the phone's terminal to match first), reads one key in raw mode and
 * reports whether it was the agent's approve key; "size <n>" reports the PTY size.
 */
function stubAgent(dialogFile: string, approveHex: string): string {
  return `#!/bin/bash
printf "STUB-READY\\n"
while IFS= read -r line; do
  if [[ "$line" == *"danger"* ]]; then
    stty raw -echo
    cat "$(dirname "$0")/${dialogFile}"
    k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d ' \\n')"
    # The agent removes its dialog once answered.
    printf "\\033c"
    stty sane
    if [[ "$k" == "${approveHex}" ]]; then printf "APPROVED-RESULT\\n"; else printf "DENIED-RESULT:%s\\n" "$k"; fi
  elif [[ "$line" == "size "* ]]; then
    printf "SIZE[%s]:%s\\n" "\${line#size }" "$(stty size)"
  else
    printf "ECHO:%s\\n" "$line"
  fi
done
`;
}

const AGENT_STUBS: Record<string, { dialog: string; approveHex: string }> = {
  // Approve keys (hex): Claude "1", opencode Enter on "Allow once", Codex "y".
  claude: { dialog: "claude-bash", approveHex: "31" },
  opencode: { dialog: "opencode-bash", approveHex: "0d" },
  codex: { dialog: "codex-command", approveHex: "79" },
};

export default async function globalSetup(): Promise<() => Promise<void>> {
  if (!existsSync(cliMain)) {
    throw new Error("packages/cli/dist/main.js missing; build @cadero/cli first");
  }
  if (!existsSync(join(staticRoot, "index.html"))) {
    throw new Error("packages/mobile/out/index.html missing; build @cadero/mobile first");
  }

  const token = `cadero_${randomBytes(16).toString("hex")}`;
  const tempBase = mkdtempSync(join(tmpdir(), "cadero-e2e-"));
  const homeDir = join(tempBase, "home");
  const projectDir = join(tempBase, "project");
  const stubDir = join(tempBase, "bin");
  mkdirSync(join(homeDir, ".cadero"), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(homeDir, ".cadero", "credentials.json"), JSON.stringify({ githubToken: token }));
  for (const [agent, { dialog, approveHex }] of Object.entries(AGENT_STUBS)) {
    writeFileSync(join(stubDir, `${dialog}.dialog`), dialogBytes(dialog));
    writeFileSync(join(stubDir, agent), stubAgent(`${dialog}.dialog`, approveHex), { mode: 0o755 });
  }

  const redis = new Redis("redis://127.0.0.1:6379", { maxRetriesPerRequest: 3 });
  const staticServer = spawn(
    process.execPath,
    [join(here, "static-server.mjs"), staticRoot, String(STATIC_PORT)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const staticLog: string[] = [];
  staticServer.stdout?.on("data", (chunk: Buffer) => staticLog.push(chunk.toString()));
  staticServer.stderr?.on("data", (chunk: Buffer) => staticLog.push(chunk.toString()));

  let app: Awaited<ReturnType<typeof runMain>>["app"] | undefined;
  const cliPtys: Array<import("node-pty").IPty> = [];
  const cliLogBuffers: Record<string, string[]> = {};

  const teardown = async (): Promise<void> => {
    for (const p of cliPtys) p.kill();
    const joined = Object.values(cliLogBuffers).map((b) => b.join("")).join("\n=== cli ===\n");
    if (process.env.CADERO_E2E_DEBUG) {
      console.log(`--- CLI PTY streams (redacted) ---\n${redact(joined)}`);
    }
    try {
      await app?.close();
    } catch {
      /* already closed */
    }
    staticServer.kill("SIGTERM");
    try {
      await redis.del(`cadero:session:${token}`);
    } catch {
      /* best effort */
    }
    redis.disconnect();
    rmSync(tempBase, { recursive: true, force: true });
  };

  try {
    app = (await runMain({ env: { REDIS_URL: "redis://127.0.0.1:6379", PORT: String(RELAY_PORT) } })).app;

    await redis.set(`cadero:session:${token}`, "e2e-user", "EX", 3600);

    await new Promise<void>((resolve, reject) => {
      const end = Date.now() + SETUP_DEADLINE_MS;
      const poll = setInterval(() => {
        if (staticLog.some((l) => l.includes(`static on ${STATIC_PORT}`))) {
          clearInterval(poll);
          resolve();
        } else if (Date.now() > end) {
          clearInterval(poll);
          reject(new Error(`static server did not start: ${staticLog.join("")}`));
        }
      }, 50);
    });

    // One CLI session per agent; each pairs to its own room with its own
    // session key, so every agent's intercept flow is exercised E2E.
    const payloads: Record<string, string> = {};
    for (const agent of Object.keys(AGENT_STUBS)) {
      const logBuffer: string[] = [];
      cliLogBuffers[agent] = cliLogBuffers[agent] ?? [];
      const cliPty = pty.spawn(
        process.execPath,
        [cliMain, "start", "--session", "--agent", agent, "--relay-url", RELAY_URL],
        {
          name: "xterm-256color",
          cols: 200,
          rows: 50,
          cwd: projectDir,
          env: {
            ...process.env,
            HOME: homeDir,
            PATH: `${stubDir}:${process.env.PATH ?? ""}`,
            CADERO_GITHUB_CLIENT_ID: "unused",
          } as { [key: string]: string },
        },
      );
      cliPtys.push(cliPty);
      let payload: string | undefined;
      let cliExit: string | undefined;
      cliPty.onData((chunk) => {
        cliLogBuffers[agent].push(chunk);
        if (!payload) {
          // Only accept the payload once its line is COMPLETE (the CLI prints
          // it with a trailing CRLF): a PTY chunk boundary can split the line,
          // and a truncated capture fails validation downstream.
          const hit = cliLogBuffers[agent].join("").match(PAYLOAD_PATTERN);
          if (hit) payload = hit[0].replace(/[\r\n]+$/, "");
        }
      });
      cliPty.onExit(({ exitCode }) => {
        cliExit = `CLI exited (code ${exitCode}) during setup`;
      });

      await until(
        () => {
          if (cliExit !== undefined) {
            throw new Error(
              `${cliExit} before pairing payload.\n--- stream (redacted) ---\n${redact(cliLogBuffers[agent].join(""))}`,
            );
          }
          return payload !== undefined;
        },
        `the ${agent} pairing payload`,
        () => cliLogBuffers[agent].join(""),
      );

      try {
        parsePairingPayload(payload as string);
      } catch (err) {
        const value = payload as string;
        throw new Error(
          `captured pairing payload does not parse (${err instanceof Error ? err.message : String(err)}); ` +
            `payload length ${value.length}, starts with ${JSON.stringify(value.slice(0, 14))}`,
        );
      }
      await until(
        () => {
          if (cliExit !== undefined) {
            throw new Error(
              `${cliExit} before agent session start.\n--- stream (redacted) ---\n${redact(cliLogBuffers[agent].join(""))}`,
            );
          }
          return new RegExp(`agent '${agent}' running`).test(cliLogBuffers[agent].join(""));
        },
        `the ${agent} agent session start`,
        () => cliLogBuffers[agent].join(""),
      );

      payloads[agent] = payload as string;
    }

    if (process.env.CADERO_E2E_DEBUG) {
      const joined = Object.values(cliLogBuffers).map((b) => b.join("")).join("\n=== cli ===\n");
      console.log(`--- CLI PTY streams (redacted) ---\n${redact(joined)}`);
    }

    process.env.CADERO_E2E_TOKEN = token;
    process.env.CADERO_E2E_PAYLOAD = payloads.claude;
    process.env.CADERO_E2E_PAYLOAD_OPENCODE = payloads.opencode;
    process.env.CADERO_E2E_PAYLOAD_CODEX = payloads.codex;

    return teardown;
  } catch (err) {
    await teardown();
    throw err;
  }
}
