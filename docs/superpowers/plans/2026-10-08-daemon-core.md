# Cadero Daemon Core Implementation Plan (Plan 1 of 5)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A per-machine `cadero daemon` that owns agent PTYs, plus launchers (`cadero claude|codex|opencode [args…]`), `cadero attach [id]` and `cadero sessions`, so an agent survives its terminal window closing and can be reattached — all local, no relay yet.

**Architecture:** The daemon listens on `~/.cadero/daemon.sock` (newline-delimited JSON, private dir). Each agent runs in a `HostedSession` (one PTY + bounded scrollback + attached terminal clients, PTY sized to the most recent desk terminal). The launcher resolves the real agent binary from the user's PATH, ensures the daemon is up (spawning it detached if needed), asks it to create a session with the user's args and env passed through verbatim, then bridges the terminal in raw mode. Every failure on the launcher path falls open to running the agent directly.

**Tech Stack:** TypeScript strict, Node 20+, node-pty, zod, `node:net` unix sockets, vitest. Real PTYs (bash scripts as fake agents) and real unix sockets in tests.

**Spec:** `docs/superpowers/specs/2026-10-08-machine-daemon-design.md` (this plan covers "Units: Daemon, Launcher, Session", "Install, pairing, daemon lifecycle → Lifecycle", the fail-open rules, `cadero attach`, and build-order step 1's Codex verification). Relay/machine rooms (Plan 2), adapters (Plan 3), discovery/take over/new session (Plan 4), install/shim/PWA/push (Plan 5) are out of scope.

**Roadmap:** Plan 2 machine pairing + phone sessions list · Plan 3 agent adapters + structured view · Plan 4 discovery, take over, resume, new session · Plan 5 install, shim, service files, PWA, Web Push, compat CI.

## Global Constraints

- Node 20 or newer; TypeScript strict; `npm run typecheck` and `npm test --workspace=@cadero/cli` must pass after every task.
- No new runtime dependencies (use `node:net`, `node:fs`, `node:child_process`, `node:string_decoder`, existing `zod` and `node-pty`).
- Never modify agents or their config; never write agent data (spec "Upgrade resilience" 1–2).
- Fail open on the launcher path: if any Cadero part fails, the agent runs exactly as without Cadero (spec rule 3). This supersedes the 2026-09-07 plan's fail-fast rule for the launcher only; `cadero daemon`, `cadero attach`, `cadero sessions` fail with clear errors.
- User arguments are passed to the agent verbatim, never through a shell.
- `cadero start` (the per-session relay flow) stays unchanged in this plan; it becomes an alias in Plan 2.
- Daemon state lives in the Cadero dir (default `~/.cadero`, overridable by `CADERO_DIR` env or the existing `RunOptions.caderoDir`); the dir is mode `0700`, the socket `0600`.
- Repo conventions: ESM `.js` import suffixes, named exports, comments explain *why*, tests in `packages/cli/tests/*.test.ts`.
- Spec deviation (documented): Node has no API for unix-socket peer credentials, so "peer uid checked" is enforced by the `0700` dir + `0600` socket permissions instead.

## Review Focus

1. **Stale socket after a daemon crash** — a leftover `daemon.sock`/`daemon.lock` must not block a new daemon, and the launcher must not hang on it (test in Task 5).
2. **Two terminals start agents at the same moment** — exactly one daemon ends up listening and both launchers get sessions (test in Task 5 + Task 6).
3. **Arguments with spaces, quotes, `$`, unicode** — reach the agent byte-for-byte (test in Task 7).
4. **Terminal window closed mid-session** — the agent keeps running and `cadero attach` gets it back with recent output (test in Task 5 and Task 7).
5. **Non-interactive use** (`claude -p "…" | jq`, stdin or stdout not a TTY) — runs the agent directly with normal stdio, no raw mode, no daemon (test in Task 7).

## File Structure

```
packages/cli/src/
  resolveBinary.ts         real agent binary lookup on a PATH, with excluded dirs (shim-safe)
  pty.ts                   (modify) env base override, extra env, expose pid
  daemon/
    ipc.ts                 client/daemon message schemas + newline-JSON framing
    paths.ts               daemon file paths + private dir creation
    hostedSession.ts       one PTY + scrollback + attached clients + desk-first sizing
    server.ts              DaemonServer: socket, single instance, session table, request handling
    client.ts              DaemonConnection + ensureDaemon + spawnDetachedDaemon
  launcher.ts              runLauncher / runAttach / terminal bridge / direct-exec fallback
  main.ts                  (modify) daemon, claude|codex|opencode, attach, sessions commands
packages/cli/tests/
  resolveBinary.test.ts  ipc.test.ts  hostedSession.test.ts  server.test.ts
  client.test.ts  launcher.test.ts  main.test.ts (modify)  daemon-bin.test.ts
docs/superpowers/notes/2026-10-08-codex-hook-injection.md   (Task 1 findings)
```

---

### Task 1: Verify Codex per-launch hook injection (spike — findings only)

The spec's Codex adapter assumes hooks can be injected per launch with `-c` overrides, without touching `~/.codex/config.toml` or `hooks.json`. Prove or disprove it before Plan 3 depends on it. **No product code in this task.**

**Files:**
- Create: `docs/superpowers/notes/2026-10-08-codex-hook-injection.md`

- [ ] **Step 1: Read the hook config format**

Fetch `https://developers.openai.com/codex/hooks` and note: the inline `[hooks]` TOML shape in `config.toml`, the `PermissionRequest` stdin JSON fields, the "no decision" response, and any **trust verification** requirement for hooks (v0.133+ added hook trust; injected hooks may need approval).

- [ ] **Step 2: Write a logging hook in a scratch dir (outside the repo)**

```bash
mkdir -p /tmp/cadero-codex-spike && cd /tmp/cadero-codex-spike
cat > hook.sh <<'EOF'
#!/bin/bash
# Append the hook payload, return no decision (fall through to the TUI prompt).
{ printf '=== %s %s\n' "$(date +%s)" "$1"; cat; printf '\n'; } >> /tmp/cadero-codex-spike/hook.log
exit 0
EOF
chmod +x hook.sh
git init -q . 2>/dev/null || true
```

- [ ] **Step 3: Launch Codex with the hook injected only via `-c`**

Translate the inline TOML from Step 1 into `-c` overrides (dotted path, TOML value). Start with:

```bash
cd /tmp/cadero-codex-spike
codex -a untrusted \
  -c 'hooks.PermissionRequest=[{hooks=[{type="command",command="/tmp/cadero-codex-spike/hook.sh PermissionRequest",timeout=5}]}]' \
  -c 'hooks.UserPromptSubmit=[{hooks=[{type="command",command="/tmp/cadero-codex-spike/hook.sh UserPromptSubmit",timeout=5}]}]' \
  -c 'hooks.Stop=[{hooks=[{type="command",command="/tmp/cadero-codex-spike/hook.sh Stop",timeout=5}]}]'
```

Adjust keys to match the documented shape if Codex rejects them. In the TUI, ask: `create a file named spike.txt containing hi` (forces an approval under `-a untrusted`).

- [ ] **Step 4: Check results**

```bash
cat /tmp/cadero-codex-spike/hook.log
```

Expected if supported: entries for `UserPromptSubmit`, `PermissionRequest` (with tool/command fields), `Stop`, and the TUI still showed its own approval prompt. Also note whether Codex asked to trust the hooks, and whether `~/.codex/config.toml` / `~/.codex/hooks.json` changed (`git diff --no-index` against a copy taken before Step 3 — it must not change).

- [ ] **Step 5: Write findings**

`docs/superpowers/notes/2026-10-08-codex-hook-injection.md` with: Codex version, the exact working `-c` arguments (or every attempt and its error), payload samples for each event (redact paths under `$HOME` to `~`), trust-prompt behaviour, config untouched (yes/no), and a one-line verdict: `SUPPORTED`, `SUPPORTED WITH TRUST PROMPT`, or `NOT SUPPORTED → Codex approvals use basic mode in Plan 3`.

- [ ] **Step 6: Commit**

```bash
git add docs/superpowers/notes/2026-10-08-codex-hook-injection.md
git commit -m "docs: codex per-launch hook injection findings"
```

---

### Task 2: Real-binary resolution and PTY env passthrough

The launcher must run the user's real `claude` even when Plan 5's shim (`~/.cadero/bin/claude`) is first on PATH, and the daemon (started by launchd later, with a minimal env) must spawn agents with the *launcher's* env.

**Files:**
- Create: `packages/cli/src/resolveBinary.ts`
- Modify: `packages/cli/src/pty.ts`
- Test: `packages/cli/tests/resolveBinary.test.ts`, `packages/cli/tests/pty.test.ts`

**Interfaces:**
- Produces: `resolveRealBinary(command: string, pathEnv: string | undefined, excludeDirs: string[]): string | null`
- Produces: `PtyOptions.env?: NodeJS.ProcessEnv` (base env, default `process.env`), `PtyOptions.extraEnv?: Record<string, string>`, `PtySession.pid: number`

- [ ] **Step 1: Write the failing tests**

`packages/cli/tests/resolveBinary.test.ts`:

```ts
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRealBinary } from "../src/resolveBinary.js";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function makeBin(dir: string, name: string, executable = true): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, executable ? 0o755 : 0o644);
  return file;
}

describe("resolveRealBinary", () => {
  it("returns the first executable match on PATH", () => {
    root = mkdtempSync(join(tmpdir(), "cadero-rb-"));
    const a = join(root, "a");
    const b = join(root, "b");
    const expected = makeBin(a, "claude");
    makeBin(b, "claude");
    expect(resolveRealBinary("claude", `${a}:${b}`, [])).toBe(expected);
  });

  it("skips excluded dirs so a shim never resolves to itself", () => {
    root = mkdtempSync(join(tmpdir(), "cadero-rb-"));
    const shim = join(root, "shim");
    const real = join(root, "real");
    makeBin(shim, "claude");
    const expected = makeBin(real, "claude");
    expect(resolveRealBinary("claude", `${shim}:${real}`, [shim])).toBe(expected);
    // trailing slash on the excluded dir still excludes it
    expect(resolveRealBinary("claude", `${shim}:${real}`, [`${shim}/`])).toBe(expected);
  });

  it("skips non-executable files and empty PATH entries", () => {
    root = mkdtempSync(join(tmpdir(), "cadero-rb-"));
    const a = join(root, "a");
    const b = join(root, "b");
    makeBin(a, "codex", false);
    const expected = makeBin(b, "codex");
    expect(resolveRealBinary("codex", `::${a}::${b}`, [])).toBe(expected);
  });

  it("returns null when nothing matches or PATH is unset", () => {
    expect(resolveRealBinary("definitely-not-an-agent-xyz", "/usr/bin:/bin", [])).toBeNull();
    expect(resolveRealBinary("claude", undefined, [])).toBeNull();
  });
});
```

Append to `packages/cli/tests/pty.test.ts` inside the `describe("createPtySession", …)` block:

```ts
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/cli -- resolveBinary pty`
Expected: FAIL — `Cannot find module '../src/resolveBinary.js'`; pty test fails on `session.pid` undefined / env not applied.

- [ ] **Step 3: Implement**

`packages/cli/src/resolveBinary.ts`:

```ts
import { accessSync, constants, statSync } from "node:fs";
import { join, resolve } from "node:path";

function normalize(dir: string): string {
  return resolve(dir).replace(/\/+$/, "");
}

/**
 * Finds the agent binary the user would get from their shell, skipping
 * `excludeDirs` — Cadero's own shim dir must never resolve to itself, or
 * `claude` → shim → `claude` would loop.
 */
export function resolveRealBinary(
  command: string,
  pathEnv: string | undefined,
  excludeDirs: string[],
): string | null {
  if (!pathEnv) return null;
  const excluded = new Set(excludeDirs.map(normalize));
  for (const dir of pathEnv.split(":")) {
    if (!dir || excluded.has(normalize(dir))) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return null;
}
```

`packages/cli/src/pty.ts` — extend the interfaces and the spawn env (keep the rest unchanged):

```ts
export interface PtySession {
  /** OS pid of the agent process (take over and status need it). */
  readonly pid: number;
  onData(cb: (chunk: string) => void): void;
  onExit(cb: (code: number) => void): void;
  write(input: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface PtyOptions {
  command: string;
  args?: string[];
  cwd: string;
  cols?: number;
  rows?: number;
  /**
   * Base environment (default: this process's). The daemon passes the
   * launcher's env so agents see the user's PATH, not the service's.
   */
  env?: NodeJS.ProcessEnv;
  /** Added on top of the base env (e.g. CADERO_SESSION). */
  extraEnv?: Record<string, string>;
}
```

In `createPtySession`, resolve the binary against the base env's PATH and build the env from it:

```ts
export function createPtySession(opts: PtyOptions): PtySession {
  const baseEnv = opts.env ?? process.env;
  if (!resolveOnPath(opts.command, baseEnv.PATH)) {
    throw new Error(
      `agent '${opts.command}' failed to start; is it installed and on PATH?`,
    );
  }
  // … pty.spawn as before, with:
      env: {
        ...baseEnv,
        FORCE_COLOR: "3",
        CADERO_ACTIVE: "true",
        ...(opts.extraEnv ?? {}),
      } as { [key: string]: string },
  // … and in the returned object:
    pid: proc.pid,
```

and change `resolveOnPath(command: string)` to `resolveOnPath(command: string, pathEnv: string | undefined)` reading `(pathEnv ?? "").split(":")` instead of `process.env.PATH`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/cli -- resolveBinary pty session` and `npm run typecheck`
Expected: PASS (existing `session.test.ts` still passes — `AgentSession` uses the defaults).

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/resolveBinary.ts packages/cli/src/pty.ts packages/cli/tests/resolveBinary.test.ts packages/cli/tests/pty.test.ts
git commit -m "cli: resolve real agent binaries past excluded dirs; pty env passthrough + pid"
```

---

### Task 3: Daemon IPC messages and framing

**Files:**
- Create: `packages/cli/src/daemon/ipc.ts`
- Test: `packages/cli/tests/ipc.test.ts`

**Interfaces:**
- Produces:
  - `DAEMON_PROTOCOL = 1`
  - `ClientMessage` (union, discriminant `t`): `hello {version, protocol}`, `create {agent, command, args, cwd, env, cols, rows}`, `attach {id, cols, rows}`, `input {data}`, `resize {cols, rows}`, `list {}`
  - `DaemonMessage`: `hello {version, protocol, pid}`, `attached {id, replay}`, `output {data}`, `exit {code}`, `sessions {sessions: SessionInfo[]}`, `error {message}`
  - `SessionInfo {id, agent, cwd, pid, startedAt, attachedClients}`
  - `parseClientMessage(raw: unknown): ClientMessage | null`, `parseDaemonMessage(raw: unknown): DaemonMessage | null`
  - `encodeMessage(msg: ClientMessage | DaemonMessage): string`
  - `class LineDecoder { push(chunk: Buffer | string): unknown[] }` (throws `IpcOverflowError` past `MAX_LINE_BYTES = 4 * 1024 * 1024`)

- [ ] **Step 1: Write the failing test**

`packages/cli/tests/ipc.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  encodeMessage,
  IpcOverflowError,
  LineDecoder,
  MAX_LINE_BYTES,
  parseClientMessage,
  parseDaemonMessage,
} from "../src/daemon/ipc.js";

describe("LineDecoder", () => {
  it("decodes a message split across chunks and several in one chunk", () => {
    const decoder = new LineDecoder();
    const a = encodeMessage({ t: "input", data: "hello\nworld" });
    const b = encodeMessage({ t: "list" });
    expect(decoder.push(a.slice(0, 5))).toEqual([]);
    expect(decoder.push(a.slice(5) + b)).toEqual([
      { t: "input", data: "hello\nworld" },
      { t: "list" },
    ]);
  });

  it("keeps a multibyte character split across Buffer chunks intact", () => {
    const decoder = new LineDecoder();
    const bytes = Buffer.from(encodeMessage({ t: "input", data: "héllo 🚀" }), "utf8");
    const cut = bytes.indexOf(0xf0) + 2; // middle of the 4-byte emoji
    expect(decoder.push(bytes.subarray(0, cut))).toEqual([]);
    expect(decoder.push(bytes.subarray(cut))).toEqual([{ t: "input", data: "héllo 🚀" }]);
  });

  it("skips blank lines and invalid JSON without losing the next message", () => {
    const decoder = new LineDecoder();
    expect(decoder.push("\n{not json\n" + encodeMessage({ t: "list" }))).toEqual([{ t: "list" }]);
  });

  it("throws on an unterminated line larger than the limit", () => {
    const decoder = new LineDecoder();
    expect(() => decoder.push("x".repeat(MAX_LINE_BYTES + 1))).toThrow(IpcOverflowError);
  });
});

describe("message schemas", () => {
  it("accepts a create request with verbatim args and env", () => {
    const msg = parseClientMessage({
      t: "create",
      agent: "claude",
      command: "/usr/local/bin/claude",
      args: ["--resume", "a b", "it's $HOME"],
      cwd: "/tmp",
      env: { PATH: "/usr/bin" },
      cols: 120,
      rows: 40,
    });
    expect(msg?.t).toBe("create");
  });

  it("rejects unknown types, unknown agents and out-of-range sizes", () => {
    expect(parseClientMessage({ t: "exec", command: "rm -rf /" })).toBeNull();
    expect(
      parseClientMessage({ t: "create", agent: "bash", command: "/bin/bash", args: [], cwd: "/", env: {}, cols: 80, rows: 24 }),
    ).toBeNull();
    expect(parseClientMessage({ t: "resize", cols: 5, rows: 24 })).toBeNull();
    expect(parseDaemonMessage({ t: "output" })).toBeNull();
  });

  it("parses daemon session listings", () => {
    const msg = parseDaemonMessage({
      t: "sessions",
      sessions: [{ id: "s_abc123", agent: "codex", cwd: "/w", pid: 42, startedAt: 1, attachedClients: 0 }],
    });
    expect(msg).toEqual({
      t: "sessions",
      sessions: [{ id: "s_abc123", agent: "codex", cwd: "/w", pid: 42, startedAt: 1, attachedClients: 0 }],
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=@cadero/cli -- ipc`
Expected: FAIL — `Cannot find module '../src/daemon/ipc.js'`.

- [ ] **Step 3: Implement**

`packages/cli/src/daemon/ipc.ts`:

```ts
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";

/** Bumped when launcher ↔ daemon messages change incompatibly. */
export const DAEMON_PROTOCOL = 1;

/** A single frame larger than this is a broken or hostile peer. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;

const AgentSchema = z.enum(["claude", "opencode", "codex"]);
const cols = z.number().int().min(10).max(500);
const rows = z.number().int().min(5).max(300);

export const SessionInfoSchema = z.object({
  id: z.string().min(1),
  agent: AgentSchema,
  cwd: z.string(),
  pid: z.number().int(),
  startedAt: z.number().int(),
  attachedClients: z.number().int().nonnegative(),
});

export const ClientMessageSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("hello"), version: z.string(), protocol: z.number().int() }),
  z.object({
    t: z.literal("create"),
    agent: AgentSchema,
    // Absolute path resolved by the launcher from the user's PATH.
    command: z.string().min(1),
    args: z.array(z.string()),
    cwd: z.string().min(1),
    env: z.record(z.string()),
    cols,
    rows,
  }),
  z.object({ t: z.literal("attach"), id: z.string().min(1), cols, rows }),
  z.object({ t: z.literal("input"), data: z.string() }),
  z.object({ t: z.literal("resize"), cols, rows }),
  z.object({ t: z.literal("list") }),
]);

export const DaemonMessageSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("hello"), version: z.string(), protocol: z.number().int(), pid: z.number().int() }),
  z.object({ t: z.literal("attached"), id: z.string(), replay: z.string() }),
  z.object({ t: z.literal("output"), data: z.string() }),
  z.object({ t: z.literal("exit"), code: z.number().int() }),
  z.object({ t: z.literal("sessions"), sessions: z.array(SessionInfoSchema) }),
  z.object({ t: z.literal("error"), message: z.string() }),
]);

export type SessionInfo = z.infer<typeof SessionInfoSchema>;
export type ClientMessage = z.infer<typeof ClientMessageSchema>;
export type DaemonMessage = z.infer<typeof DaemonMessageSchema>;

export function parseClientMessage(raw: unknown): ClientMessage | null {
  const parsed = ClientMessageSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function parseDaemonMessage(raw: unknown): DaemonMessage | null {
  const parsed = DaemonMessageSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** JSON escapes "\n" inside strings, so a newline always ends a frame. */
export function encodeMessage(msg: ClientMessage | DaemonMessage): string {
  return `${JSON.stringify(msg)}\n`;
}

export class IpcOverflowError extends Error {
  constructor() {
    super(`ipc frame exceeds ${MAX_LINE_BYTES} bytes`);
  }
}

export class LineDecoder {
  // StringDecoder holds back a multibyte character split across chunks.
  private readonly utf8 = new StringDecoder("utf8");
  private buffer = "";

  push(chunk: Buffer | string): unknown[] {
    this.buffer += typeof chunk === "string" ? chunk : this.utf8.write(chunk);
    const out: unknown[] = [];
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim().length > 0) {
        try {
          out.push(JSON.parse(line));
        } catch {
          // A garbled frame is dropped; the next newline resynchronizes.
        }
      }
      nl = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > MAX_LINE_BYTES) throw new IpcOverflowError();
    return out;
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/cli -- ipc` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/daemon/ipc.ts packages/cli/tests/ipc.test.ts
git commit -m "cli: daemon ipc message schemas and newline-json framing"
```

---

### Task 4: HostedSession — PTY owner with scrollback, clients and desk-first sizing

**Files:**
- Create: `packages/cli/src/daemon/hostedSession.ts`
- Test: `packages/cli/tests/hostedSession.test.ts`

**Interfaces:**
- Consumes: `createPtySession`, `PtyOptions`, `PtySession` (Task 2); `DaemonMessage`, `SessionInfo` (Task 3); `AgentName` from `../intercept.js`
- Produces:
  - `interface HostedClient { send(msg: DaemonMessage): void }`
  - `interface HostedSessionOptions { id: string; agent: AgentName; command: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number; spawn?: (opts: PtyOptions) => PtySession; onExit?: (code: number) => void; now?: () => number }`
  - `class HostedSession { static SCROLLBACK_LIMIT = 65536; readonly id; readonly agent; readonly cwd; readonly startedAt; get pid(): number; start(): void; attach(client, cols, rows): void; detach(client): void; write(data: string): void; resize(cols, rows): void; kill(): void; info(): SessionInfo }`

- [ ] **Step 1: Write the failing test**

`packages/cli/tests/hostedSession.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { DaemonMessage } from "../src/daemon/ipc.js";
import { HostedSession, type HostedClient } from "../src/daemon/hostedSession.js";

class RecordingClient implements HostedClient {
  messages: DaemonMessage[] = [];
  send(msg: DaemonMessage): void {
    this.messages.push(msg);
  }
  output(): string {
    return this.messages.map((m) => (m.t === "output" ? m.data : m.t === "attached" ? m.replay : "")).join("");
  }
  async until(predicate: (c: RecordingClient) => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!predicate(this)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout; got ${JSON.stringify(this.output())}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

function bashSession(script: string, onExit?: (code: number) => void): HostedSession {
  return new HostedSession({
    id: "s_test01",
    agent: "claude",
    command: "/bin/bash",
    args: ["-c", script],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    cols: 80,
    rows: 24,
    onExit,
  });
}

describe("HostedSession", () => {
  it("streams output to attached clients and accepts input", async () => {
    const session = bashSession('printf "ready\\n"; read line; printf "got=[%s]\\n" "$line"; sleep 5');
    session.start();
    const client = new RecordingClient();
    session.attach(client, 80, 24);
    await client.until((c) => c.output().includes("ready"));
    session.write("hi there\r");
    await client.until((c) => c.output().includes("got=[hi there]"));
    expect(session.info()).toMatchObject({ id: "s_test01", agent: "claude", attachedClients: 1 });
    expect(session.pid).toBeGreaterThan(0);
    session.kill();
  });

  it("replays recent output to a client that attaches later", async () => {
    const session = bashSession('printf "early-output\\n"; sleep 5');
    session.start();
    const first = new RecordingClient();
    session.attach(first, 80, 24);
    await first.until((c) => c.output().includes("early-output"));
    const late = new RecordingClient();
    session.attach(late, 80, 24);
    expect(late.messages[0]).toMatchObject({ t: "attached", id: "s_test01" });
    expect(late.output()).toContain("early-output");
    session.kill();
  });

  it("keeps the agent running after every client detaches", async () => {
    const session = bashSession('printf "one\\n"; sleep 0.5; printf "two\\n"; sleep 5');
    session.start();
    const client = new RecordingClient();
    session.attach(client, 80, 24);
    await client.until((c) => c.output().includes("one"));
    session.detach(client);
    expect(session.info().attachedClients).toBe(0);
    await new Promise((r) => setTimeout(r, 900));
    expect(client.output()).not.toContain("two"); // detached clients get nothing
    const back = new RecordingClient();
    session.attach(back, 80, 24);
    expect(back.output()).toContain("two"); // …but the output was kept
    session.kill();
  });

  it("tells clients the exit code and calls onExit once", async () => {
    const codes: number[] = [];
    const session = bashSession("exit 7", (code) => codes.push(code));
    const client = new RecordingClient();
    session.start();
    session.attach(client, 80, 24);
    await client.until((c) => c.messages.some((m) => m.t === "exit"));
    expect(client.messages.find((m) => m.t === "exit")).toEqual({ t: "exit", code: 7 });
    expect(codes).toEqual([7]);
  });

  it("forces a redraw (SIGWINCH) when a client attaches at the current size", async () => {
    const session = bashSession('trap "printf winch\\\\n" WINCH; printf "armed\\n"; while true; do sleep 0.1; done');
    session.start();
    const first = new RecordingClient();
    session.attach(first, 80, 24);
    await first.until((c) => c.output().includes("armed"));
    const second = new RecordingClient();
    session.attach(second, 80, 24); // same size → nudge
    await second.until((c) => c.output().includes("winch"));
    session.kill();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=@cadero/cli -- hostedSession`
Expected: FAIL — `Cannot find module '../src/daemon/hostedSession.js'`.

- [ ] **Step 3: Implement**

`packages/cli/src/daemon/hostedSession.ts`:

```ts
import type { AgentName } from "../intercept.js";
import { createPtySession, type PtyOptions, type PtySession } from "../pty.js";
import type { DaemonMessage, SessionInfo } from "./ipc.js";

export interface HostedClient {
  send(msg: DaemonMessage): void;
}

export interface HostedSessionOptions {
  id: string;
  agent: AgentName;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  spawn?: (opts: PtyOptions) => PtySession;
  onExit?: (code: number) => void;
  now?: () => number;
}

/**
 * One agent PTY owned by the daemon. Terminals come and go (attach/detach);
 * the agent keeps running until it exits. The PTY follows the size of the
 * most recent desk terminal (spec: desk-first sizing).
 */
export class HostedSession {
  /** Enough for a reattach to show context; full TUIs redraw anyway. */
  static readonly SCROLLBACK_LIMIT = 65536;
  private static readonly REDRAW_NUDGE_MS = 50;
  readonly id: string;
  readonly agent: AgentName;
  readonly cwd: string;
  readonly startedAt: number;
  private readonly opts: HostedSessionOptions;
  private readonly clients = new Set<HostedClient>();
  private pty: PtySession | undefined;
  private scrollback = "";
  private cols: number;
  private rows: number;
  private exited = false;

  constructor(opts: HostedSessionOptions) {
    this.opts = opts;
    this.id = opts.id;
    this.agent = opts.agent;
    this.cwd = opts.cwd;
    this.cols = opts.cols;
    this.rows = opts.rows;
    this.startedAt = (opts.now ?? Date.now)();
  }

  get pid(): number {
    return this.pty?.pid ?? -1;
  }

  /** Throws (from createPtySession) if the agent cannot start. */
  start(): void {
    const spawn = this.opts.spawn ?? createPtySession;
    this.pty = spawn({
      command: this.opts.command,
      args: this.opts.args,
      cwd: this.opts.cwd,
      cols: this.cols,
      rows: this.rows,
      env: this.opts.env,
      extraEnv: { CADERO_SESSION: this.id },
    });
    this.pty.onData((chunk) => {
      this.scrollback = (this.scrollback + chunk).slice(-HostedSession.SCROLLBACK_LIMIT);
      for (const client of this.clients) client.send({ t: "output", data: chunk });
    });
    this.pty.onExit((code) => {
      if (this.exited) return;
      this.exited = true;
      for (const client of this.clients) client.send({ t: "exit", code });
      this.clients.clear();
      this.pty = undefined;
      this.opts.onExit?.(code);
    });
  }

  attach(client: HostedClient, cols: number, rows: number): void {
    this.clients.add(client);
    client.send({ t: "attached", id: this.id, replay: this.scrollback });
    if (cols === this.cols && rows === this.rows) {
      // Same size means no SIGWINCH, so a full-screen TUI would not redraw
      // for the new terminal. Wiggle the height to force one.
      this.pty?.resize(cols, Math.max(5, rows - 1));
      setTimeout(() => this.pty?.resize(this.cols, this.rows), HostedSession.REDRAW_NUDGE_MS);
      return;
    }
    this.resize(cols, rows);
  }

  detach(client: HostedClient): void {
    this.clients.delete(client);
  }

  write(data: string): void {
    this.pty?.write(data);
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.pty?.resize(cols, rows);
  }

  kill(): void {
    this.pty?.kill();
  }

  info(): SessionInfo {
    return {
      id: this.id,
      agent: this.agent,
      cwd: this.cwd,
      pid: this.pid,
      startedAt: this.startedAt,
      attachedClients: this.clients.size,
    };
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/cli -- hostedSession` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/daemon/hostedSession.ts packages/cli/tests/hostedSession.test.ts
git commit -m "cli: HostedSession — daemon-owned agent PTY with scrollback, attach/detach, desk-first sizing"
```

---

### Task 5: DaemonServer — socket, single instance, session table

**Files:**
- Create: `packages/cli/src/daemon/paths.ts`
- Create: `packages/cli/src/daemon/server.ts`
- Test: `packages/cli/tests/server.test.ts`

**Interfaces:**
- Consumes: Task 3 (`LineDecoder`, `encodeMessage`, `parseClientMessage`, `DAEMON_PROTOCOL`, `ClientMessage`), Task 4 (`HostedSession`, `HostedClient`)
- Produces:
  - `interface DaemonPaths { dir: string; socket: string; lock: string; log: string; shimDir: string }`
  - `daemonPaths(caderoDir: string): DaemonPaths` → `dir/daemon.sock`, `dir/daemon.lock`, `dir/daemon.log`, `dir/bin`
  - `ensurePrivateDir(dir: string): void`
  - `class DaemonAlreadyRunningError extends Error`
  - `interface DaemonServerOptions { paths: DaemonPaths; version: string; spawn?: HostedSessionOptions["spawn"]; newId?: () => string; onVersionMismatch?: () => void; log?: (line: string) => void }`
  - `class DaemonServer { listen(): Promise<void>; close(): Promise<void>; sessionCount(): number }`
  - Behaviour: a `create` or `attach` binds the connection to that session; `input`/`resize` go to the bound session; connection close detaches it. Unknown/invalid messages get `{t:"error"}` and are ignored.

- [ ] **Step 1: Write the failing test**

`packages/cli/tests/server.test.ts`:

```ts
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeMessage, LineDecoder, type ClientMessage, type DaemonMessage } from "../src/daemon/ipc.js";
import { daemonPaths, type DaemonPaths } from "../src/daemon/paths.js";
import { DaemonAlreadyRunningError, DaemonServer } from "../src/daemon/server.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tempPaths(): DaemonPaths {
  const dir = mkdtempSync(join(tmpdir(), "cd-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return daemonPaths(dir);
}

async function startServer(paths: DaemonPaths, extra: Partial<ConstructorParameters<typeof DaemonServer>[0]> = {}) {
  let n = 0;
  const server = new DaemonServer({ paths, version: "9.9.9", newId: () => `s_${++n}`, ...extra });
  await server.listen();
  cleanups.push(() => server.close());
  return server;
}

class TestClient {
  messages: DaemonMessage[] = [];
  private constructor(private readonly socket: Socket) {
    const decoder = new LineDecoder();
    socket.on("data", (chunk) => {
      for (const raw of decoder.push(chunk)) this.messages.push(raw as DaemonMessage);
    });
  }
  static async open(paths: DaemonPaths): Promise<TestClient> {
    const socket = connect(paths.socket);
    await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
    const client = new TestClient(socket);
    cleanups.push(() => client.close());
    return client;
  }
  send(msg: ClientMessage | Record<string, unknown>): void {
    this.socket.write(encodeMessage(msg as ClientMessage));
  }
  output(): string {
    return this.messages.map((m) => (m.t === "output" ? m.data : m.t === "attached" ? m.replay : "")).join("");
  }
  async until(predicate: (c: TestClient) => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!predicate(this)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout; got ${JSON.stringify(this.messages)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  close(): void {
    this.socket.destroy();
  }
}

const bashCreate = (script: string): ClientMessage => ({
  t: "create",
  agent: "claude",
  command: "/bin/bash",
  args: ["-c", script],
  cwd: process.cwd(),
  env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  cols: 80,
  rows: 24,
});

describe("DaemonServer", () => {
  it("answers hello with version, protocol and pid; socket is private", async () => {
    const paths = tempPaths();
    await startServer(paths);
    expect(statSync(paths.socket).mode & 0o777).toBe(0o600);
    expect(statSync(paths.dir).mode & 0o777).toBe(0o700);
    const client = await TestClient.open(paths);
    client.send({ t: "hello", version: "9.9.9", protocol: 1 });
    await client.until((c) => c.messages.length > 0);
    expect(client.messages[0]).toEqual({ t: "hello", version: "9.9.9", protocol: 1, pid: process.pid });
  });

  it("creates a session, streams output, and keeps it alive after the creator disconnects", async () => {
    const paths = tempPaths();
    const server = await startServer(paths);
    const creator = await TestClient.open(paths);
    creator.send(bashCreate('printf "ready\\n"; read l; printf "got=[%s]\\n" "$l"; sleep 5'));
    await creator.until((c) => c.output().includes("ready"));
    expect(creator.messages[0]).toMatchObject({ t: "attached", id: "s_1" });
    creator.close(); // terminal window closed

    const lister = await TestClient.open(paths);
    lister.send({ t: "list" });
    await lister.until((c) => c.messages.some((m) => m.t === "sessions"));
    const listing = lister.messages.find((m) => m.t === "sessions");
    expect(listing).toMatchObject({ sessions: [{ id: "s_1", agent: "claude", attachedClients: 0 }] });

    const back = await TestClient.open(paths);
    back.send({ t: "attach", id: "s_1", cols: 100, rows: 30 });
    await back.until((c) => c.output().includes("ready")); // replayed
    back.send({ t: "input", data: "again\r" });
    await back.until((c) => c.output().includes("got=[again]"));
    expect(server.sessionCount()).toBe(1);
  });

  it("removes a session when the agent exits", async () => {
    const paths = tempPaths();
    const server = await startServer(paths);
    const client = await TestClient.open(paths);
    client.send(bashCreate("exit 3"));
    await client.until((c) => c.messages.some((m) => m.t === "exit"));
    expect(client.messages.find((m) => m.t === "exit")).toEqual({ t: "exit", code: 3 });
    expect(server.sessionCount()).toBe(0);
  });

  it("returns errors for unknown sessions, bad agents and garbage, without dropping the connection", async () => {
    const paths = tempPaths();
    await startServer(paths);
    const client = await TestClient.open(paths);
    client.send({ t: "attach", id: "s_nope", cols: 80, rows: 24 });
    client.send({ t: "exec", command: "rm -rf /" });
    client.send({ ...bashCreate("true"), command: "/definitely/not/here" });
    client.send({ t: "list" });
    await client.until((c) => c.messages.some((m) => m.t === "sessions"));
    const errors = client.messages.filter((m) => m.t === "error");
    expect(errors).toHaveLength(3);
    expect(errors[0]).toEqual({ t: "error", message: "no live session s_nope" });
  });

  it("starts cleanly over a stale socket and lock left by a crashed daemon", async () => {
    const paths = tempPaths();
    writeFileSync(paths.socket, ""); // stale socket path
    writeFileSync(paths.lock, "999999"); // pid that is not running
    await startServer(paths);
    const client = await TestClient.open(paths);
    client.send({ t: "list" });
    await client.until((c) => c.messages.some((m) => m.t === "sessions"));
  });

  it("refuses to start a second daemon on the same dir", async () => {
    const paths = tempPaths();
    await startServer(paths);
    const second = new DaemonServer({ paths, version: "9.9.9" });
    await expect(second.listen()).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
  });

  it("only one of two daemons racing to start wins", async () => {
    const paths = tempPaths();
    const a = new DaemonServer({ paths, version: "9.9.9" });
    const b = new DaemonServer({ paths, version: "9.9.9" });
    const results = await Promise.allSettled([a.listen(), b.listen()]);
    cleanups.push(() => a.close(), () => b.close());
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: expect.any(DaemonAlreadyRunningError) });
  });

  it("asks to restart on a version mismatch only when no sessions are live", async () => {
    const paths = tempPaths();
    let mismatches = 0;
    await startServer(paths, { onVersionMismatch: () => mismatches++ });
    const holder = await TestClient.open(paths);
    holder.send(bashCreate("sleep 5"));
    await holder.until((c) => c.messages.some((m) => m.t === "attached"));
    const newer = await TestClient.open(paths);
    newer.send({ t: "hello", version: "10.0.0", protocol: 1 });
    await newer.until((c) => c.messages.length > 0);
    expect(mismatches).toBe(0);

    const paths2 = tempPaths();
    await startServer(paths2, { onVersionMismatch: () => mismatches++ });
    const lone = await TestClient.open(paths2);
    lone.send({ t: "hello", version: "10.0.0", protocol: 1 });
    await lone.until((c) => c.messages.length > 0);
    expect(mismatches).toBe(1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=@cadero/cli -- server`
Expected: FAIL — `Cannot find module '../src/daemon/paths.js'`.

- [ ] **Step 3: Implement paths**

`packages/cli/src/daemon/paths.ts`:

```ts
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface DaemonPaths {
  dir: string;
  socket: string;
  lock: string;
  log: string;
  /** Where Plan 5's shims live; always excluded when resolving agents. */
  shimDir: string;
}

export function daemonPaths(caderoDir: string): DaemonPaths {
  return {
    dir: caderoDir,
    socket: join(caderoDir, "daemon.sock"),
    lock: join(caderoDir, "daemon.lock"),
    log: join(caderoDir, "daemon.log"),
    shimDir: join(caderoDir, "bin"),
  };
}

/**
 * The socket's only access control: Node cannot read unix peer credentials,
 * so the dir (0700) and socket (0600) permissions keep other users out.
 */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}
```

- [ ] **Step 4: Implement the server**

`packages/cli/src/daemon/server.ts`:

```ts
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { HostedSession, type HostedClient, type HostedSessionOptions } from "./hostedSession.js";
import {
  DAEMON_PROTOCOL,
  encodeMessage,
  LineDecoder,
  parseClientMessage,
  type ClientMessage,
  type DaemonMessage,
} from "./ipc.js";
import { ensurePrivateDir, type DaemonPaths } from "./paths.js";

export class DaemonAlreadyRunningError extends Error {
  constructor() {
    super("a cadero daemon is already running");
  }
}

export interface DaemonServerOptions {
  paths: DaemonPaths;
  version: string;
  spawn?: HostedSessionOptions["spawn"];
  newId?: () => string;
  /** A newer launcher connected while nothing is running: restart to upgrade. */
  onVersionMismatch?: () => void;
  log?: (line: string) => void;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: alive but owned by someone else — still "running".
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

export class DaemonServer {
  private readonly opts: DaemonServerOptions;
  private readonly sessions = new Map<string, HostedSession>();
  private readonly sockets = new Set<Socket>();
  private server: Server | undefined;
  private ownsLock = false;

  constructor(opts: DaemonServerOptions) {
    this.opts = opts;
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  async listen(): Promise<void> {
    const { paths } = this.opts;
    ensurePrivateDir(paths.dir);
    this.acquireLock();
    // We hold the lock, so any socket file left behind belongs to a dead daemon.
    unlinkQuiet(paths.socket);
    const server = createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(paths.socket, () => {
        server.off("error", reject);
        resolve();
      });
    });
    chmodSync(paths.socket, 0o600);
    this.server = server;
  }

  async close(): Promise<void> {
    for (const session of this.sessions.values()) session.kill();
    this.sessions.clear();
    for (const socket of this.sockets) socket.destroy();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
      unlinkQuiet(this.opts.paths.socket);
    }
    if (this.ownsLock) {
      unlinkQuiet(this.opts.paths.lock);
      this.ownsLock = false;
    }
  }

  /**
   * O_EXCL lock file holding our pid: of two daemons racing to start, only
   * one can create it. A lock whose pid is dead is stale and is replaced once.
   */
  private acquireLock(): void {
    const { lock } = this.opts.paths;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(lock, "wx", 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        this.ownsLock = true;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        let pid = NaN;
        try {
          pid = Number(readFileSync(lock, "utf8").trim());
        } catch {
          // unreadable lock: treat as stale
        }
        if (isProcessAlive(pid)) throw new DaemonAlreadyRunningError();
        unlinkQuiet(lock);
      }
    }
    throw new DaemonAlreadyRunningError();
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    const decoder = new LineDecoder();
    let bound: HostedSession | undefined;
    const client: HostedClient = {
      send: (msg: DaemonMessage) => {
        if (!socket.destroyed) socket.write(encodeMessage(msg));
      },
    };
    const bind = (session: HostedSession, cols: number, rows: number) => {
      bound?.detach(client);
      bound = session;
      session.attach(client, cols, rows);
    };

    socket.on("data", (chunk) => {
      let frames: unknown[];
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy(); // oversized frame: broken peer
        return;
      }
      for (const raw of frames) {
        const msg = parseClientMessage(raw);
        if (!msg) {
          client.send({ t: "error", message: "invalid message" });
          continue;
        }
        this.handleMessage(msg, client, () => bound, bind);
      }
    });
    const cleanup = () => {
      this.sockets.delete(socket);
      bound?.detach(client); // window closed: the agent keeps running
      bound = undefined;
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  private handleMessage(
    msg: ClientMessage,
    client: HostedClient,
    bound: () => HostedSession | undefined,
    bind: (session: HostedSession, cols: number, rows: number) => void,
  ): void {
    switch (msg.t) {
      case "hello": {
        client.send({ t: "hello", version: this.opts.version, protocol: DAEMON_PROTOCOL, pid: process.pid });
        if (msg.version !== this.opts.version && this.sessions.size === 0) {
          this.opts.log?.(`launcher ${msg.version} != daemon ${this.opts.version}; restarting`);
          this.opts.onVersionMismatch?.();
        }
        return;
      }
      case "create": {
        const id = this.opts.newId?.() ?? `s_${randomBytes(3).toString("hex")}`;
        const session = new HostedSession({
          id,
          agent: msg.agent,
          command: msg.command,
          args: msg.args,
          cwd: msg.cwd,
          env: msg.env,
          cols: msg.cols,
          rows: msg.rows,
          spawn: this.opts.spawn,
          onExit: (code) => {
            this.sessions.delete(id);
            this.opts.log?.(`session ${id} exited with code ${code}`);
          },
        });
        try {
          session.start();
        } catch (err) {
          client.send({ t: "error", message: err instanceof Error ? err.message : String(err) });
          return;
        }
        this.sessions.set(id, session);
        this.opts.log?.(`session ${id} started: ${msg.agent} in ${msg.cwd}`);
        bind(session, msg.cols, msg.rows);
        return;
      }
      case "attach": {
        const session = this.sessions.get(msg.id);
        if (!session) {
          client.send({ t: "error", message: `no live session ${msg.id}` });
          return;
        }
        bind(session, msg.cols, msg.rows);
        return;
      }
      case "input":
        bound()?.write(msg.data);
        return;
      case "resize":
        bound()?.resize(msg.cols, msg.rows);
        return;
      case "list":
        client.send({ t: "sessions", sessions: [...this.sessions.values()].map((s) => s.info()) });
        return;
    }
  }
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/cli -- server` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/daemon/paths.ts packages/cli/src/daemon/server.ts packages/cli/tests/server.test.ts
git commit -m "cli: DaemonServer — private unix socket, single-instance lock, session table, detach on disconnect"
```

---

### Task 6: Daemon client — connection, requests, ensureDaemon

**Files:**
- Create: `packages/cli/src/daemon/client.ts`
- Test: `packages/cli/tests/client.test.ts`

**Interfaces:**
- Consumes: Task 3 (`encodeMessage`, `LineDecoder`, `parseDaemonMessage`, `ClientMessage`, `DaemonMessage`), Task 5 (`DaemonPaths`, `DaemonServer` in tests)
- Produces:
  - `class DaemonConnection { static connect(socketPath: string, timeoutMs?: number): Promise<DaemonConnection>; send(msg: ClientMessage): void; onMessage(cb: (msg: DaemonMessage) => void): () => void; onClose(cb: () => void): void; request<T extends DaemonMessage["t"]>(msg: ClientMessage, expect: T, timeoutMs?: number): Promise<Extract<DaemonMessage, { t: T }>>; close(): void }`
  - `request` rejects with the daemon's message on `{t:"error"}`, and with `"daemon did not answer"` on timeout.
  - `ensureDaemon(opts: { paths: DaemonPaths; spawnDaemon: () => void; timeoutMs?: number; pollMs?: number }): Promise<DaemonConnection | null>`
  - `spawnDetachedDaemon(paths: DaemonPaths, entryScript: string, env: NodeJS.ProcessEnv): void`

- [ ] **Step 1: Write the failing test**

`packages/cli/tests/client.test.ts`:

```ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonConnection, ensureDaemon } from "../src/daemon/client.js";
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=@cadero/cli -- client`
Expected: FAIL — `Cannot find module '../src/daemon/client.js'`.

- [ ] **Step 3: Implement**

`packages/cli/src/daemon/client.ts`:

```ts
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { encodeMessage, LineDecoder, parseDaemonMessage, type ClientMessage, type DaemonMessage } from "./ipc.js";
import { ensurePrivateDir, type DaemonPaths } from "./paths.js";

export class DaemonConnection {
  private readonly listeners = new Set<(msg: DaemonMessage) => void>();
  private readonly closeListeners: Array<() => void> = [];

  private constructor(private readonly socket: Socket) {
    const decoder = new LineDecoder();
    socket.on("data", (chunk) => {
      let frames: unknown[];
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const raw of frames) {
        const msg = parseDaemonMessage(raw);
        if (msg) for (const listener of [...this.listeners]) listener(msg);
      }
    });
    socket.on("close", () => {
      for (const cb of this.closeListeners.splice(0)) cb();
    });
    socket.on("error", () => socket.destroy());
  }

  static connect(socketPath: string, timeoutMs = 1000): Promise<DaemonConnection> {
    return new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("daemon connect timed out"));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(new DaemonConnection(socket));
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  send(msg: ClientMessage): void {
    if (!this.socket.destroyed) this.socket.write(encodeMessage(msg));
  }

  /** Returns an unsubscribe function. */
  onMessage(cb: (msg: DaemonMessage) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onClose(cb: () => void): void {
    if (this.socket.destroyed) cb();
    else this.closeListeners.push(cb);
  }

  request<T extends DaemonMessage["t"]>(
    msg: ClientMessage,
    expect: T,
    timeoutMs = 2000,
  ): Promise<Extract<DaemonMessage, { t: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error("daemon did not answer"));
      }, timeoutMs);
      const off = this.onMessage((reply) => {
        if (reply.t === expect) {
          clearTimeout(timer);
          off();
          resolve(reply as Extract<DaemonMessage, { t: T }>);
        } else if (reply.t === "error") {
          clearTimeout(timer);
          off();
          reject(new Error(reply.message));
        }
      });
      this.send(msg);
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

/**
 * Connects to the daemon, starting it if absent. Returns null instead of
 * throwing: the launcher's answer to "no daemon" is to run the agent
 * directly (fail open), never to fail the user's command.
 */
export async function ensureDaemon(opts: {
  paths: DaemonPaths;
  spawnDaemon: () => void;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<DaemonConnection | null> {
  try {
    return await DaemonConnection.connect(opts.paths.socket, 500);
  } catch {
    // not running (or stale socket) — start it below
  }
  try {
    opts.spawnDaemon();
  } catch {
    return null;
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 2000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 100));
    try {
      return await DaemonConnection.connect(opts.paths.socket, 500);
    } catch {
      // still booting
    }
  }
  return null;
}

/** Starts `cadero daemon` fully detached, logging to daemon.log. */
export function spawnDetachedDaemon(paths: DaemonPaths, entryScript: string, env: NodeJS.ProcessEnv): void {
  ensurePrivateDir(paths.dir);
  const logFd = openSync(paths.log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [entryScript, "daemon"], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...env, CADERO_DIR: paths.dir },
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/cli -- client` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/daemon/client.ts packages/cli/tests/client.test.ts
git commit -m "cli: daemon client — request/response connection, ensureDaemon with detached spawn"
```

---

### Task 7: Launcher — run agents through the daemon, attach, fail open

**Files:**
- Create: `packages/cli/src/launcher.ts`
- Test: `packages/cli/tests/launcher.test.ts`

**Interfaces:**
- Consumes: `resolveRealBinary` (Task 2), `DaemonConnection` (Task 6), `DaemonPaths` (Task 5), `CADERO_VERSION` (`./version.js`), `DAEMON_PROTOCOL` (Task 3), `AgentName`
- Produces:
  - `interface TerminalIO { stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(mode: boolean): unknown }; stdout: NodeJS.WritableStream & { isTTY?: boolean; columns?: number; rows?: number; on(event: "resize", cb: () => void): unknown; off(event: "resize", cb: () => void): unknown }; stderr: (line: string) => void }`
  - `type ExecDirect = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => number`
  - `interface LauncherOptions { agent: AgentName; args: string[]; cwd: string; env: NodeJS.ProcessEnv; paths: DaemonPaths; io: TerminalIO; connect: () => Promise<DaemonConnection | null>; execDirect?: ExecDirect }`
  - `runLauncher(opts: LauncherOptions): Promise<number>` — agent exit code; `127` if the agent is not on PATH
  - `runAttach(opts: { id?: string; io: TerminalIO; connect: () => Promise<DaemonConnection | null> }): Promise<number>`
  - `defaultExecDirect: ExecDirect`

- [ ] **Step 1: Write the failing test**

`packages/cli/tests/launcher.test.ts`:

```ts
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonConnection } from "../src/daemon/client.js";
import { daemonPaths, type DaemonPaths } from "../src/daemon/paths.js";
import { DaemonServer } from "../src/daemon/server.js";
import { runAttach, runLauncher, type TerminalIO } from "../src/launcher.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

// A fake agent: echoes its argv exactly, then one line of input, exits 7.
const FAKE_AGENT = `#!/bin/bash
printf 'argc=%d\\n' "$#"
for a in "$@"; do printf 'arg=[%s]\\n' "$a"; done
printf 'session=%s\\n' "$CADERO_SESSION"
printf 'ready\\n'
read line
printf 'got=[%s]\\n' "$line"
exit 7
`;

function setup(): { paths: DaemonPaths; binDir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "cl-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, "agents");
  mkdirSync(binDir);
  for (const name of ["claude", "codex", "opencode"]) {
    writeFileSync(join(binDir, name), FAKE_AGENT);
    chmodSync(join(binDir, name), 0o755);
  }
  const paths = daemonPaths(join(dir, "cadero"));
  return { paths, binDir, env: { PATH: `${binDir}:/usr/bin:/bin` } };
}

class FakeTerminal {
  stdin = Object.assign(new PassThrough(), { isTTY: true, rawModes: [] as boolean[], setRawMode(mode: boolean) { this.rawModes.push(mode); } });
  stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
  errors: string[] = [];
  text = "";
  constructor() {
    this.stdout.on("data", (chunk) => (this.text += chunk.toString("utf8")));
  }
  io(): TerminalIO {
    return { stdin: this.stdin, stdout: this.stdout, stderr: (line) => this.errors.push(line) };
  }
  async until(needle: string, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!this.text.includes(needle)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${needle}; got ${JSON.stringify(this.text)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

async function serve(paths: DaemonPaths): Promise<DaemonServer> {
  const server = new DaemonServer({ paths, version: "0.1.0" });
  await server.listen();
  cleanups.push(() => server.close());
  return server;
}

const connectTo = (paths: DaemonPaths) => () => DaemonConnection.connect(paths.socket).catch(() => null);

describe("runLauncher", () => {
  it("runs the agent in the daemon with args byte-for-byte and bridges input, output and exit code", async () => {
    const { paths, env } = setup();
    await serve(paths);
    const term = new FakeTerminal();
    const tricky = ["--resume", "two words", `it's "quoted" $HOME`, "ünïcødé 🚀", ""];
    const done = runLauncher({ agent: "claude", args: tricky, cwd: process.cwd(), env, paths, io: term.io(), connect: connectTo(paths) });
    await term.until("ready");
    expect(term.text).toContain("argc=5");
    for (const arg of tricky) expect(term.text).toContain(`arg=[${arg}]`);
    expect(term.text).toMatch(/session=s_[0-9a-f]{6}/);
    term.stdin.write("hello\r");
    expect(await done).toBe(7);
    expect(term.text).toContain("got=[hello]");
    expect(term.stdin.rawModes).toEqual([true, false]); // raw mode restored
  });

  it("detaches without killing the agent when the terminal goes away, and attach gets it back", async () => {
    const { paths, env } = setup();
    const server = await serve(paths);
    const term = new FakeTerminal();
    let conn: DaemonConnection | null = null;
    const done = runLauncher({
      agent: "codex",
      args: [],
      cwd: process.cwd(),
      env,
      paths,
      io: term.io(),
      connect: async () => (conn = await DaemonConnection.connect(paths.socket)),
    });
    await term.until("ready");
    conn!.close(); // window closed
    expect(await done).toBe(0);
    expect(server.sessionCount()).toBe(1);

    const back = new FakeTerminal();
    const attached = runAttach({ io: back.io(), connect: connectTo(paths) });
    await back.until("ready"); // replayed scrollback
    back.stdin.write("later\r");
    expect(await attached).toBe(7);
    expect(back.text).toContain("got=[later]");
  });

  it("runs the agent directly when stdin or stdout is not a TTY", async () => {
    const { paths, env, binDir } = setup();
    const term = new FakeTerminal();
    term.stdout.isTTY = false;
    const calls: Array<[string, string[]]> = [];
    let connected = 0;
    const code = await runLauncher({
      agent: "claude",
      args: ["-p", "hi"],
      cwd: process.cwd(),
      env,
      paths,
      io: term.io(),
      connect: async () => {
        connected++;
        return null;
      },
      execDirect: (command, args) => {
        calls.push([command, args]);
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(calls).toEqual([[join(binDir, "claude"), ["-p", "hi"]]]);
    expect(connected).toBe(0);
  });

  it("falls open to a direct run with a one-line notice when the daemon is unavailable", async () => {
    const { paths, env, binDir } = setup();
    const term = new FakeTerminal();
    const calls: string[] = [];
    const code = await runLauncher({
      agent: "opencode",
      args: [],
      cwd: process.cwd(),
      env,
      paths,
      io: term.io(),
      connect: async () => null,
      execDirect: (command) => {
        calls.push(command);
        return 3;
      },
    });
    expect(code).toBe(3);
    expect(calls).toEqual([join(binDir, "opencode")]);
    expect(term.errors).toEqual(["cadero: daemon unavailable — running opencode without Cadero"]);
  });

  it("never resolves the agent to Cadero's own shim dir", async () => {
    const { paths, env, binDir } = setup();
    mkdirSync(paths.shimDir, { recursive: true });
    writeFileSync(join(paths.shimDir, "claude"), "#!/bin/sh\nexit 99\n");
    chmodSync(join(paths.shimDir, "claude"), 0o755);
    const calls: string[] = [];
    await runLauncher({
      agent: "claude",
      args: [],
      cwd: process.cwd(),
      env: { PATH: `${paths.shimDir}:${env.PATH}` },
      paths,
      io: new FakeTerminal().io(),
      connect: async () => null,
      execDirect: (command) => {
        calls.push(command);
        return 0;
      },
    });
    expect(calls).toEqual([join(binDir, "claude")]);
  });

  it("returns 127 with a clear message when the agent is not installed", async () => {
    const { paths } = setup();
    const term = new FakeTerminal();
    const code = await runLauncher({ agent: "claude", args: [], cwd: process.cwd(), env: { PATH: "/usr/bin:/bin" }, paths, io: term.io(), connect: async () => null });
    expect(code).toBe(127);
    expect(term.errors).toEqual(["cadero: 'claude' not found on PATH"]);
  });
});

describe("runAttach", () => {
  it("fails clearly with no daemon, with no sessions, and with several sessions but no id", async () => {
    const { paths, env } = setup();
    const term = new FakeTerminal();
    expect(await runAttach({ io: term.io(), connect: async () => null })).toBe(1);
    expect(term.errors).toEqual(["cadero: no daemon running"]);

    await serve(paths);
    const empty = new FakeTerminal();
    expect(await runAttach({ io: empty.io(), connect: connectTo(paths) })).toBe(1);
    expect(empty.errors).toEqual(["cadero: no live sessions"]);

    for (const agent of ["claude", "codex"] as const) {
      const t = new FakeTerminal();
      void runLauncher({ agent, args: [], cwd: process.cwd(), env, paths, io: t.io(), connect: connectTo(paths) });
      await t.until("ready");
    }
    const many = new FakeTerminal();
    expect(await runAttach({ io: many.io(), connect: connectTo(paths) })).toBe(1);
    expect(many.errors[0]).toBe("cadero: several live sessions — pass one: cadero attach <id>");
    expect(many.errors.slice(1).join("\n")).toMatch(/s_[0-9a-f]{6}\s+claude/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=@cadero/cli -- launcher`
Expected: FAIL — `Cannot find module '../src/launcher.js'`.

- [ ] **Step 3: Implement**

`packages/cli/src/launcher.ts`:

```ts
import { spawnSync } from "node:child_process";
import type { DaemonConnection } from "./daemon/client.js";
import { DAEMON_PROTOCOL, type SessionInfo } from "./daemon/ipc.js";
import type { DaemonPaths } from "./daemon/paths.js";
import type { AgentName } from "./intercept.js";
import { resolveRealBinary } from "./resolveBinary.js";
import { CADERO_VERSION } from "./version.js";

export interface TerminalIO {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(mode: boolean): unknown };
  stdout: NodeJS.WritableStream & {
    isTTY?: boolean;
    columns?: number;
    rows?: number;
    on(event: "resize", cb: () => void): unknown;
    off(event: "resize", cb: () => void): unknown;
  };
  stderr: (line: string) => void;
}

export type ExecDirect = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => number;

export interface LauncherOptions {
  agent: AgentName;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  paths: DaemonPaths;
  io: TerminalIO;
  connect: () => Promise<DaemonConnection | null>;
  execDirect?: ExecDirect;
}

/** Runs the agent exactly as if Cadero were not installed. */
export const defaultExecDirect: ExecDirect = (command, args, cwd, env) => {
  const result = spawnSync(command, args, { stdio: "inherit", cwd, env });
  if (result.signal) return 128 + 1; // killed by a signal: conventional non-zero
  return result.status ?? 1;
};

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  return out;
}

function size(io: TerminalIO): { cols: number; rows: number } {
  const clamp = (n: number | undefined, lo: number, hi: number, fallback: number) =>
    Math.min(hi, Math.max(lo, n && n > 0 ? n : fallback));
  return { cols: clamp(io.stdout.columns, 10, 500, 80), rows: clamp(io.stdout.rows, 5, 300, 24) };
}

export async function runLauncher(opts: LauncherOptions): Promise<number> {
  const { io } = opts;
  const command = resolveRealBinary(opts.agent, opts.env.PATH, [opts.paths.shimDir]);
  if (!command) {
    io.stderr(`cadero: '${opts.agent}' not found on PATH`);
    return 127;
  }
  const execDirect = opts.execDirect ?? defaultExecDirect;
  // Pipes and scripts (`claude -p … | jq`) need plain stdio, not a PTY.
  if (!io.stdin.isTTY || !io.stdout.isTTY) return execDirect(command, opts.args, opts.cwd, opts.env);

  const fallback = () => {
    io.stderr(`cadero: daemon unavailable — running ${opts.agent} without Cadero`);
    return execDirect(command, opts.args, opts.cwd, opts.env);
  };
  const conn = await opts.connect();
  if (!conn) return fallback();
  try {
    await conn.request({ t: "hello", version: CADERO_VERSION, protocol: DAEMON_PROTOCOL }, "hello", 1000);
  } catch {
    conn.close();
    return fallback();
  }
  return bridge(conn, io, () =>
    conn.send({
      t: "create",
      agent: opts.agent,
      command,
      args: opts.args,
      cwd: opts.cwd,
      env: stringEnv(opts.env),
      ...size(io),
    }),
  );
}

function formatSessions(sessions: SessionInfo[]): string[] {
  return sessions.map((s) => `  ${s.id}  ${s.agent.padEnd(8)}  ${s.cwd}  ${s.attachedClients > 0 ? "attached" : "detached"}`);
}

export async function runAttach(opts: {
  id?: string;
  io: TerminalIO;
  connect: () => Promise<DaemonConnection | null>;
}): Promise<number> {
  const { io } = opts;
  const conn = await opts.connect();
  if (!conn) {
    io.stderr("cadero: no daemon running");
    return 1;
  }
  let id = opts.id;
  if (!id) {
    const { sessions } = await conn.request({ t: "list" }, "sessions");
    if (sessions.length === 0) {
      conn.close();
      io.stderr("cadero: no live sessions");
      return 1;
    }
    if (sessions.length > 1) {
      conn.close();
      io.stderr("cadero: several live sessions — pass one: cadero attach <id>");
      for (const line of formatSessions(sessions)) io.stderr(line);
      return 1;
    }
    id = sessions[0].id;
  }
  const target = id;
  return bridge(conn, io, () => conn.send({ t: "attach", id: target, ...size(io) }));
}

export { formatSessions };

/**
 * Wires a terminal to a daemon session: raw keystrokes in, PTY bytes out,
 * window size follows the terminal. Resolves with the agent's exit code,
 * or 0 when the terminal detaches (the agent keeps running in the daemon).
 */
function bridge(conn: DaemonConnection, io: TerminalIO, open: () => void): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    let raw = false;
    const onInput = (chunk: Buffer | string) =>
      conn.send({ t: "input", data: typeof chunk === "string" ? chunk : chunk.toString("utf8") });
    const onResize = () => conn.send({ t: "resize", ...size(io) });
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      io.stdin.off("data", onInput);
      io.stdout.off("resize", onResize);
      if (raw) io.stdin.setRawMode?.(false);
      io.stdin.pause();
      off();
      conn.close();
      resolve(code);
    };
    const off = conn.onMessage((msg) => {
      switch (msg.t) {
        case "attached":
          io.stdout.write(msg.replay);
          if (!raw) {
            raw = true;
            io.stdin.setRawMode?.(true);
            io.stdin.on("data", onInput);
            io.stdin.resume();
            io.stdout.on("resize", onResize);
          }
          return;
        case "output":
          io.stdout.write(msg.data);
          return;
        case "exit":
          finish(msg.code);
          return;
        case "error":
          io.stderr(`cadero: ${msg.message}`);
          finish(1);
          return;
      }
    });
    conn.onClose(() => finish(0)); // window closed or daemon gone: detach
    open();
  });
}
```

Note: `stdin.setEncoding` is deliberately not used — a `Buffer` chunk is decoded per write; keystroke chunks from a TTY are whole characters.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/cli -- launcher` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/launcher.ts packages/cli/tests/launcher.test.ts
git commit -m "cli: launcher — agents run in the daemon with verbatim args; attach; fail open to direct run"
```

---

### Task 8: CLI commands, real-process integration test, README

**Files:**
- Modify: `packages/cli/src/main.ts`
- Modify: `packages/cli/tests/main.test.ts`
- Create: `packages/cli/tests/daemon-bin.test.ts`
- Modify: `README.md` (new "Daemon (preview)" section after "Multi-session")

**Interfaces:**
- Consumes: everything above.
- Produces: commands `cadero daemon`, `cadero claude|codex|opencode [args…]`, `cadero attach [id]`, `cadero sessions`; `RunOptions.io?: TerminalIO`, `RunOptions.connect?: () => Promise<DaemonConnection | null>`; caderoDir resolution `opts.caderoDir ?? env.CADERO_DIR ?? CADERO_DIR_DEFAULT`.

- [ ] **Step 1: Write the failing tests**

Append to `packages/cli/tests/main.test.ts` inside `describe("runCli", …)`:

```ts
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
```

`packages/cli/tests/daemon-bin.test.ts` (real built binary, real detached daemon, real PTY):

```ts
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build --workspace=@cadero/cli && npm test --workspace=@cadero/cli -- main daemon-bin`
Expected: FAIL — usage lacks the commands; `sessions` prints usage; the bin test times out.

- [ ] **Step 3: Implement the commands in `main.ts`**

Add imports:

```ts
import { DaemonConnection, ensureDaemon, spawnDetachedDaemon } from "./daemon/client.js";
import { daemonPaths } from "./daemon/paths.js";
import { DaemonAlreadyRunningError, DaemonServer } from "./daemon/server.js";
import { formatSessions, runAttach, runLauncher, type TerminalIO } from "./launcher.js";
import { CADERO_VERSION } from "./version.js";
```

Extend `RunOptions`:

```ts
  /** Terminal for launcher/attach (default: process stdio). */
  io?: TerminalIO;
  /** Daemon connector override (tests). */
  connect?: () => Promise<DaemonConnection | null>;
```

Replace `USAGE` with:

```ts
const USAGE = `cadero — control local AI agents from your phone

Usage:
  cadero login                          Authenticate with GitHub
  cadero start [options]                Pair a session and start the agent
    --agent <claude|opencode|codex>          Agent binary to spawn (default: claude)
    --relay-url <url>                        Relay base URL (default: https://cadero.dev; or set CADERO_RELAY_URL)
  cadero claude|codex|opencode [args…]  Run the agent through the Cadero daemon (args passed through)
  cadero attach [id]                    Reattach this terminal to a running session
  cadero sessions                       List sessions running in the daemon
  cadero daemon                         Run the daemon in the foreground (started automatically)
  cadero --help                         Show this help
`;
```

Change the caderoDir line to:

```ts
  const caderoDir = opts.caderoDir ?? env.CADERO_DIR ?? CADERO_DIR_DEFAULT;
```

Before the `if (command === "start")` block, add:

```ts
  const paths = daemonPaths(caderoDir);
  const io: TerminalIO = opts.io ?? {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: (line) => err(line),
  };
  const connectOnly = opts.connect ?? (() => DaemonConnection.connect(paths.socket, 500).catch(() => null));

  if (command === "claude" || command === "codex" || command === "opencode") {
    const connect =
      opts.connect ??
      (() =>
        ensureDaemon({
          paths,
          spawnDaemon: () => spawnDetachedDaemon(paths, fileURLToPath(import.meta.url), env),
        }));
    return runLauncher({ agent: command, args: rest, cwd, env, paths, io, connect });
  }

  if (command === "attach") {
    return runAttach({ id: rest[0], io, connect: connectOnly });
  }

  if (command === "sessions") {
    const conn = await connectOnly();
    if (!conn) {
      err("cadero: no daemon running");
      return 1;
    }
    try {
      const { sessions } = await conn.request({ t: "list" }, "sessions");
      if (sessions.length === 0) out("no live sessions");
      for (const line of formatSessions(sessions)) out(line);
      return 0;
    } finally {
      conn.close();
    }
  }

  if (command === "daemon") {
    const server = new DaemonServer({
      paths,
      version: CADERO_VERSION,
      log: (line) => out(`[${new Date().toISOString()}] ${line}`),
      // Exit so the next launcher starts the upgraded daemon.
      onVersionMismatch: () => void server.close().then(() => process.exit(0)),
    });
    try {
      await server.listen();
    } catch (error) {
      if (error instanceof DaemonAlreadyRunningError) {
        out("cadero daemon already running");
        return 0;
      }
      throw error;
    }
    out(`cadero daemon ${CADERO_VERSION} listening on ${paths.socket}`);
    const shutdown = () => void server.close().then(() => process.exit(0));
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    process.on("SIGHUP", () => undefined); // detached: ignore terminal hangups
    return 0; // the server handle keeps the process alive
  }
```

`AgentName` narrowing: `command` is a `string`; the `===` checks narrow it to the literal union, which matches `AgentName`.

- [ ] **Step 4: Add the README section**

After the "Multi-session" section in `README.md`:

```markdown
## Daemon (preview)

`cadero claude` (or `codex`, `opencode`) runs the agent through a background
Cadero daemon — any arguments are passed straight through
(`cadero claude --resume <id>`). The daemon starts automatically on first
use. Closing the terminal window detaches instead of killing the agent:
`cadero sessions` lists what is running and `cadero attach [id]` brings it
back. If the daemon cannot start, the agent simply runs as it normally
would. Phone access to daemon sessions arrives with machine pairing.
```

- [ ] **Step 5: Run the whole suite**

Run: `npm run build --workspace=@cadero/cli && npm test --workspace=@cadero/cli && npm run typecheck`
Expected: PASS (all existing tests unchanged, including `bin.test.ts` and `cadero start` tests).

- [ ] **Step 6: Manual smoke test**

```bash
CADERO_DIR=$(mktemp -d) sh -c 'node packages/cli/dist/main.js claude --version; echo "exit=$?"'
```

Expected: Claude's version printed via the daemon path, `exit=0`. Then run `node packages/cli/dist/main.js claude` in a real terminal, close the window, open a new one, run `node packages/cli/dist/main.js attach` — the Claude session returns. Stop the daemon afterwards: `kill $(cat ~/.cadero/daemon.lock)`.

- [ ] **Step 7: Commit**

```bash
git add packages/cli/src/main.ts packages/cli/tests/main.test.ts packages/cli/tests/daemon-bin.test.ts README.md
git commit -m "cli: daemon, agent launcher, attach and sessions commands"
```
