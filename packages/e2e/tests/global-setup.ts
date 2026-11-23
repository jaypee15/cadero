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

/**
 * A hand-written Claude folder-trust menu, drawn at spawn. Not a capture: it is only used to check
 * that a menu with no card holds phone prompts back, a check that can only refuse, never approve.
 */
const TRUST_SCREEN = [
  "\u001b[2J\u001b[H",
  "─".repeat(80),
  " Do you trust the files in this folder?",
  "",
  " Claude Code may read, write, or execute files contained in this directory.",
  "",
  " ❯ 1. Yes, proceed",
  "   2. No, exit",
  "",
  " Enter to confirm · Esc to exit",
].join("\r\n");

/** Shows the trust menu at spawn and reports every byte it receives (none should arrive). */
function trustStub(screenFile: string): string {
  return `#!/bin/bash
stty raw -echo
cat "$(dirname "$0")/${screenFile}"
while true; do
  k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d ' \\n')"
  [[ -z "$k" ]] && exit 0
  printf "key=[%s]\\r\\n" "$k"
done
`;
}

/** Created by the late stub, next to itself, once its dialog is drawn. */
const LATE_DRAWN_MARKER = "dialog-drawn";

/**
 * Like stubAgent, but "danger-later" acknowledges at once and draws the real Claude Bash dialog
 * only after a few seconds, so the spec can close the phone first; the dialog's key is reported.
 * Once the dialog's bytes are written to the PTY it creates LATE_DRAWN_MARKER next to itself, so
 * the spec opens the late phone only after the CLI has the dialog on its screen.
 */
function lateStub(dialogFile: string): string {
  return `#!/bin/bash
printf "STUB-READY\\n"
while IFS= read -r line; do
  if [[ "$line" == *"danger-later"* ]]; then
    printf "LATER-ARMED\\n"
    sleep 4
    stty raw -echo
    cat "$(dirname "$0")/${dialogFile}"
    touch "$(dirname "$0")/${LATE_DRAWN_MARKER}"
    k="$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d ' \\n')"
    printf "\\033c"
    stty sane
    printf "key=[%s]\\n" "$k"
  elif [[ "$line" == "size "* ]]; then
    printf "SIZE[%s]:%s\\n" "\${line#size }" "$(stty size)"
  else
    printf "ECHO:%s\\n" "$line"
  fi
done
`;
}

interface StubSession {
  /** The --agent the CLI runs; the stub is installed under that name on this session's PATH. */
  agent: string;
  script: string;
  /** Files the stub reads, next to it. */
  files: Record<string, string>;
}

/** One legacy `cadero start --session` per entry, each with its own stub agent and pairing payload. */
const STUB_SESSIONS: Record<string, StubSession> = {
  // Approve keys (hex): Claude "1", opencode Enter on "Allow once", Codex "y".
  claude: { agent: "claude", script: stubAgent("claude-bash.dialog", "31"), files: { "claude-bash.dialog": dialogBytes("claude-bash") } },
  opencode: { agent: "opencode", script: stubAgent("opencode-bash.dialog", "0d"), files: { "opencode-bash.dialog": dialogBytes("opencode-bash") } },
  codex: { agent: "codex", script: stubAgent("codex-command.dialog", "79"), files: { "codex-command.dialog": dialogBytes("codex-command") } },
  trust: { agent: "claude", script: trustStub("trust.screen"), files: { "trust.screen": TRUST_SCREEN } },
  late: { agent: "claude", script: lateStub("claude-bash.dialog"), files: { "claude-bash.dialog": dialogBytes("claude-bash") } },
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
  mkdirSync(join(homeDir, ".cadero"), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(homeDir, ".cadero", "credentials.json"), JSON.stringify({ githubToken: token }));
  for (const [name, { agent, script, files }] of Object.entries(STUB_SESSIONS)) {
    const stubDir = join(tempBase, "bin", name);
    mkdirSync(stubDir, { recursive: true });
    for (const [file, bytes] of Object.entries(files)) writeFileSync(join(stubDir, file), bytes);
    writeFileSync(join(stubDir, agent), script, { mode: 0o755 });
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

    // One CLI session per stub; each pairs to its own room with its own
    // session key, so every agent's intercept flow is exercised E2E.
    const payloads: Record<string, string> = {};
    for (const [name, { agent }] of Object.entries(STUB_SESSIONS)) {
      cliLogBuffers[name] = cliLogBuffers[name] ?? [];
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
            PATH: `${join(tempBase, "bin", name)}:${process.env.PATH ?? ""}`,
            CADERO_GITHUB_CLIENT_ID: "unused",
          } as { [key: string]: string },
        },
      );
      cliPtys.push(cliPty);
      let payload: string | undefined;
      let cliExit: string | undefined;
      cliPty.onData((chunk) => {
        cliLogBuffers[name].push(chunk);
        if (!payload) {
          // Only accept the payload once its line is COMPLETE (the CLI prints
          // it with a trailing CRLF): a PTY chunk boundary can split the line,
          // and a truncated capture fails validation downstream.
          const hit = cliLogBuffers[name].join("").match(PAYLOAD_PATTERN);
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
              `${cliExit} before pairing payload.\n--- stream (redacted) ---\n${redact(cliLogBuffers[name].join(""))}`,
            );
          }
          return payload !== undefined;
        },
        `the ${name} pairing payload`,
        () => cliLogBuffers[name].join(""),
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
              `${cliExit} before agent session start.\n--- stream (redacted) ---\n${redact(cliLogBuffers[name].join(""))}`,
            );
          }
          return new RegExp(`agent '${agent}' running`).test(cliLogBuffers[name].join(""));
        },
        `the ${name} agent session start`,
        () => cliLogBuffers[name].join(""),
      );

      payloads[name] = payload as string;
    }

    if (process.env.CADERO_E2E_DEBUG) {
      const joined = Object.values(cliLogBuffers).map((b) => b.join("")).join("\n=== cli ===\n");
      console.log(`--- CLI PTY streams (redacted) ---\n${redact(joined)}`);
    }

    process.env.CADERO_E2E_TOKEN = token;
    process.env.CADERO_E2E_PAYLOAD = payloads.claude;
    process.env.CADERO_E2E_PAYLOAD_OPENCODE = payloads.opencode;
    process.env.CADERO_E2E_PAYLOAD_CODEX = payloads.codex;
    process.env.CADERO_E2E_PAYLOAD_TRUST = payloads.trust;
    process.env.CADERO_E2E_PAYLOAD_LATE = payloads.late;
    process.env.CADERO_E2E_LATE_DRAWN = join(tempBase, "bin", "late", LATE_DRAWN_MARKER);

    return teardown;
  } catch (err) {
    await teardown();
    throw err;
  }
}
