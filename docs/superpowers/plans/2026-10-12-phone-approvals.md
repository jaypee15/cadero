# Cadero Phone Approvals Implementation Plan (Plan 3 of 5)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When an agent running in the Cadero daemon (`cadero claude|codex|opencode`) shows a permission dialog, the paired phone shows an approval card for that session and can approve or deny it; `cadero start` becomes the daemon flow; and the hardening items deferred from Plan 2 land first.

**Architecture:** Each `HostedSession` gets an `ApprovalWatcher` that runs the existing, field-proven dialog detection (`intercept.ts`, the engine `cadero start` uses today) over the PTY output. A detected dialog becomes one pending approval with an id; the MachineBridge sends `APPROVAL_PENDING` and includes it in `MACHINE_STATE`; the phone answers with `ANSWER_APPROVAL`; the watcher writes the dialog's approve or deny keystrokes into the PTY and reports `APPROVAL_CLEARED`. A desk keypress while a dialog is open answers it locally and clears the card. Agents are never reconfigured: an agent set to approve on its own simply never shows a dialog.

**Tech Stack:** TypeScript strict, Node 20+, node-pty, zod, Fastify/Redis relay, Next.js/React mobile, vitest.

**Spec:** `docs/superpowers/specs/2026-10-08-machine-daemon-design.md`. This plan implements "Desk-first approvals" and "Phone intents → ANSWER_APPROVAL", "Basic mode", the `cadero start` alias, and the approval card on the phone. Decisions taken with the user on 2026-10-12 that refine the spec (recorded here as the authority for this plan):
- **Approvals use screen detection ("basic mode") for all three agents**, not hooks or opencode's HTTP API. Evidence: `docs/superpowers/notes/2026-10-12-approval-mechanics.md` — opencode's embedded API has no authentication (a `--port` would let any local process approve commands); Codex hooks require a trust prompt that writes `~/.codex/config.toml`; Claude's hook carries no id and fires nothing on deny. Hook/transcript enrichment moves to the structured-timeline plan.
- **Cadero never overrides an agent's own approval settings** (no `--permission-mode`, no `-c approvals_reviewer`). The phone sees an approval only when the agent itself asks.

**Roadmap after this plan:** Plan 3b structured timeline (transcripts/hooks), Plan 4 discovery/take over/resume/new session, Plan 5 install/shim/PWA/push/compat CI.

## Global Constraints

- Node 20+; TypeScript strict; after every task `npm run typecheck` and the touched packages' tests pass (build `@cadero/protocol` / `@cadero/relay` / `@cadero/cli` before dependants' tests when changed). Redis at `redis://127.0.0.1:6379`.
- No new runtime dependencies in any package.
- Never modify agents, their config, or their launch flags beyond the user's own arguments (spec "Upgrade resilience" 1). User args reach the agent verbatim.
- Intent isolation: from the phone the daemon accepts only state request, catch-up, desk-first resize, sanitized prompt text, and an approval answer for the currently pending approval of that session. An answer only ever writes that dialog's approve or deny keystrokes.
- Desk-first: a desk keypress while a dialog is pending answers it at the desk and clears the phone's card; a phone answer whose `approval_id` is not the current pending one is dropped.
- Approval keystrokes (spike-verified 2026-10-12): approve = the pattern's `approveInput` (default `"\r"`, Codex `"y"`); deny = `"\u001b"` (Esc) for all three agents.
- Zero-knowledge, owner-bound machine rooms, fail-open (Plan 1/2 rules) unchanged.
- Legacy per-session rooms keep working via `cadero start --session` (the old flow, unchanged); plain `cadero start` becomes the daemon flow.
- Repo conventions: ESM `.js` suffixes in cli/relay/protocol, extensionless imports in mobile, named exports, comments explain *why*.

## Review Focus

1. **A dialog that redraws** (TUI repaint, resize, catch-up) while its card is open — still exactly one pending approval, not a new card per repaint. Test in Task 4.
2. **Desk and phone answer the same dialog** — only one answer reaches the agent; the phone's late answer (stale id) writes nothing. Tests in Task 4 and Task 8.
3. **Phone opens after the dialog appeared** (or reconnects) — it still sees the card, because the pending approval is in `MACHINE_STATE`. Tests in Task 5 and Task 8.
4. **Phone prompt text containing newlines, Esc or other control bytes** — can never act as keystrokes on a dialog or menu; and no prompt is written while a dialog is pending. Tests in Task 1 and Task 5.
5. **`cadero start` users** — get the daemon flow with a one-time pairing QR when the machine is unpaired; `--session` keeps the old single-session QR (and the Playwright e2e keeps passing). Test in Task 7.

## File Structure

```
packages/cli/src/
  daemon/promptText.ts     (new)  phone prompt sanitizer
  daemon/approvals.ts      (new)  ApprovalWatcher: detection, pending, answers, desk clear
  intercept.ts             (mod)  Claude create/edit dialogs, Codex command dialog, explicit approve keys
  config.ts                (mod)  loadSafeCommandsSync
  daemon/hostedSession.ts  (mod)  watcher per session, deskWrite, pendingApproval, answerApproval
  daemon/server.ts         (mod)  safe commands, desk input via deskWrite, approval DaemonChange
  daemon/machineBridge.ts  (mod)  APPROVAL_* events, pending in state, ANSWER_APPROVAL, prompt guard
  daemon/phoneAccess.ts    (mod)  start() rejection, close timeout
  machine.ts               (mod)  atomic saveMachine
  pairingQr.ts             (mod)  QR only on a TTY
  main.ts                  (mod)  start = daemon flow (+ --session legacy), daemon shutdown via phone.stop
packages/protocol/src/{events.ts,pairing.ts}   (mod)  approval events, pending in state, kind↔room check
packages/relay/src/socket.ts                   (mod)  remove trace logging
packages/mobile/src/
  realtime/socket.ts, state/sessionStore.ts    (mod)  remove trace logging
  state/machineStore.ts    (mod)  serialized saves, approvals, answerApproval
  components/MachinesPanel.tsx, app/CaderoApp.tsx (mod)  approval badge and card
packages/e2e/tests/global-setup.ts             (mod)  `start --session`
```

---

### Task 1: Daemon hardening deferred from Plan 2

**Files:**
- Create: `packages/cli/src/daemon/promptText.ts`
- Modify: `packages/cli/src/daemon/machineBridge.ts`, `packages/cli/src/daemon/phoneAccess.ts`, `packages/cli/src/socket.ts`, `packages/cli/src/machine.ts`, `packages/cli/src/pairingQr.ts`, `packages/cli/src/main.ts`
- Test: `packages/cli/tests/promptText.test.ts`, `packages/cli/tests/machineBridge.test.ts`, `packages/cli/tests/phoneAccess.test.ts`, `packages/cli/tests/socket-liveness.test.ts`, `packages/cli/tests/machine.test.ts`, `packages/cli/tests/main.test.ts`

**Interfaces:**
- Produces: `sanitizePrompt(text: string): string` — CR/LF/CRLF and tabs become single spaces, every other C0 control and DEL is removed.
- Produces: `CaderoSocket.close()` resolves within `closeTimeoutMs` (option, default 3000) even if the server never completes the close handshake (it `terminate()`s).
- Produces: `printPairingQr(out, payload, isTTY)` prints the QR **and** the raw payload only when `isTTY`; otherwise prints `Run this in a terminal to see the pairing QR code.` (the QR encodes the key; it must not land in logs or pipes).
- Behaviour: `phoneAccess` never leaves an unhandled rejection from `bridge.start()`; the daemon's version-mismatch restart stops phone access before exiting; `saveMachine` writes atomically (temp file 0600 in the same dir, then rename).

- [ ] **Step 1: Write the failing tests**

`packages/cli/tests/promptText.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { sanitizePrompt } from "../src/daemon/promptText.js";

describe("sanitizePrompt", () => {
  it("keeps ordinary text, unicode and spaces", () => {
    expect(sanitizePrompt("fix the bug in ünïcødé 🚀 please")).toBe("fix the bug in ünïcødé 🚀 please");
  });

  it("turns line breaks and tabs into spaces so they cannot submit or autocomplete", () => {
    expect(sanitizePrompt("line one\r\nline two\nthree\rfour\tfive")).toBe("line one line two three four five");
  });

  it("removes escape sequences and other control bytes", () => {
    expect(sanitizePrompt("a\u001b[Bb\u0003c\u0004d\u007fe\u0000f")).toBe("a[Bbcdef");
  });
});
```

Append to `packages/cli/tests/machineBridge.test.ts` (reuse its `FakeSocket`, `bash`, `until` helpers):

```ts
it("sanitizes phone prompts before they reach the PTY", async () => {
  const sessions = new Map<string, HostedSession>();
  const s = bash("s_dddddd", 'stty raw -echo; printf "ready\\n"; IFS= read -r -d "" -n 12 got; printf "got=[%s]\\n" "$(printf %s "$got" | od -An -tx1 | tr -d " \\n")"; sleep 5');
  sessions.set(s.id, s);
  const socket = new FakeSocket();
  const bridge = new MachineBridge({ label: "M", socket, source: { listSessions: () => [...sessions.values()], getSession: (id) => sessions.get(id) } });
  await bridge.start();
  await until(() => socket.terminal(s.id).includes("ready"));
  // ESC is dropped and "\n" becomes a space: "ab cd" + the bridge's "\r" = 6 bytes; a second prompt fills the 12-byte read.
  socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: s.id }, payload: { prompt: "ab\u001b\ncd" } });
  socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: s.id }, payload: { prompt: "xyzuv" } });
  await until(() => socket.terminal(s.id).includes("got=["));
  // a b SP c d CR x y z u v CR
  expect(socket.terminal(s.id)).toContain("got=[61622063640d78797a75760d]");
  await bridge.stop();
});
```

Append to `packages/cli/tests/phoneAccess.test.ts`:

```ts
it("never leaves an unhandled rejection when the bridge cannot start", async () => {
  // Arrange a valid machine + credentials (reuse the file's helpers) and a source whose listSessions throws.
  // Collect process 'unhandledRejection' events during reload(); assert none fire and the error is logged.
});
```

Write that test concretely with the file's existing helpers: register a temporary `process.on("unhandledRejection", …)` listener, call `reload()` with `source.listSessions = () => { throw new Error("boom"); }`, wait two macrotasks, assert the listener saw nothing and `log` received a line containing `boom`, then remove the listener.

Append to `packages/cli/tests/socket-liveness.test.ts`:

```ts
it("close() resolves even when the server never completes the close handshake", async () => {
  // A ws server whose connection handler swallows close frames: override `ws.close` on the server side to a no-op
  // (or pause the raw socket) so no close frame is ever answered.
  // Create a CaderoSocket with closeTimeoutMs: 200, connect, then `await socket.close()` and assert it resolved in < 1000 ms.
});
```

Write it concretely: in the server's `connection` handler do `(ws as unknown as { _socket: import("node:net").Socket })._socket.pause();` so the close frame is never read; measure `Date.now()` around `await socket.close()`.

Append to `packages/cli/tests/machine.test.ts`:

```ts
it("saves atomically: no temp file is left behind and an existing file is replaced whole", async () => {
  dir = mkdtempSync(join(tmpdir(), "cm-"));
  const caderoDir = join(dir, "cadero");
  await saveMachine(caderoDir, record);
  await saveMachine(caderoDir, { ...record, label: "Renamed" });
  expect((await loadMachine(caderoDir))?.label).toBe("Renamed");
  expect(readdirSync(caderoDir).filter((f) => f.startsWith("machine.json") && f !== "machine.json")).toEqual([]);
  expect(statSync(join(caderoDir, "machine.json")).mode & 0o777).toBe(0o600);
});
```

Append to `packages/cli/tests/main.test.ts` (inside `describe("runCli", …)`, reuse the pair test's helpers):

```ts
it("pair does not print the QR or the key when stdout is not a terminal", async () => {
  // Same setup as the existing pair test but isTTY: false.
  // Assert output contains "Run this in a terminal to see the pairing QR code." and does NOT contain "cadero://" nor the room id's key.
});
```

Write it concretely using the existing pair test's credentials/fetch setup.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/cli -- promptText machineBridge phoneAccess socket-liveness machine main`
Expected: FAIL — `promptText.js` missing; raw ESC/newline reach the PTY; unhandled rejection observed; close() hangs past 1 s; QR printed on non-TTY.

- [ ] **Step 3: Implement**

`packages/cli/src/daemon/promptText.ts`:

```ts
/**
 * Phone prompts are text for the agent's prompt box, never keystrokes: a
 * newline would submit early, Esc or Ctrl-C would drive the agent's menus.
 * Line breaks and tabs become spaces; every other control byte is dropped.
 */
export function sanitizePrompt(text: string): string {
  return text.replace(/\r\n|[\r\n\t]/g, " ").replace(/[\u0000-\u001f\u007f]/g, "");
}
```

`machineBridge.ts` `EXECUTE_AGENT_PROMPT` case: `session.write(\`${sanitizePrompt(event.payload.prompt)}\r\`);` (import it).

`phoneAccess.ts`: replace `void next.start();` with `void next.start().catch((err) => opts.log(\`phone bridge failed to start: ${err instanceof Error ? err.message : String(err)}\`));`.

`socket.ts`: add `closeTimeoutMs?: number` to `CaderoSocketOptions`; in `close()`:

```ts
    await new Promise<void>((resolve) => {
      // A relay that never answers the close frame must not hang shutdown.
      const timer = setTimeout(() => {
        ws.terminate();
        resolve();
      }, this.opts.closeTimeoutMs ?? 3000);
      ws.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.close();
    });
```

`machine.ts` `saveMachine`:

```ts
export async function saveMachine(caderoDir: string, record: MachineRecord): Promise<void> {
  ensurePrivateDir(caderoDir);
  const file = join(caderoDir, MACHINE_FILE);
  // Write a private temp file and rename it over the old one: readers never
  // see a half-written key, and the key is never in a world-readable file.
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
}
```

(import `renameSync` from `node:fs`).

`pairingQr.ts`:

```ts
/**
 * The QR and the raw payload carry the machine key: show them only on an
 * interactive terminal, never in a pipe or a log file.
 */
export async function printPairingQr(out: (line: string) => void, payload: string, isTTY: boolean): Promise<void> {
  if (!isTTY) {
    out("Run this in a terminal to see the pairing QR code.");
    return;
  }
  const qr = await import("qrcode");
  out(await qr.toString(payload, { type: "terminal", small: true, errorCorrectionLevel: "low" }));
  out(payload);
}
```

`main.ts` daemon command: make `onVersionMismatch` stop phone access first — `onVersionMismatch: () => void (async () => { await phone.stop().catch(() => undefined); await server.close(); process.exit(0); })()`. If `cadero start`'s existing tests assert the QR on a non-TTY run, update them to pass `isTTY: true` (the start flow's own QR keeps the same TTY rule).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build --workspace=@cadero/cli && npm test --workspace=@cadero/cli && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src packages/cli/tests
git commit -m "cli: sanitize phone prompts; bounded socket close; atomic machine.json; QR only on a TTY; no unhandled bridge start"
```

---

### Task 2: Protocol, relay and phone hardening deferred from Plan 2

**Files:**
- Modify: `packages/protocol/src/pairing.ts`, `packages/relay/src/socket.ts`, `packages/mobile/src/realtime/socket.ts`, `packages/mobile/src/state/sessionStore.ts`, `packages/mobile/src/state/machineStore.ts`
- Test: `packages/protocol/tests/pairing.test.ts`, `packages/mobile/tests/machineStore.test.ts`

**Interfaces:**
- Behaviour: a pairing payload whose kind is `machine` must have a `mach_…` room and a non-machine payload must not have one, else `parsePairingPayload` throws `not a cadero pairing payload`.
- Behaviour: no `[relay-trace]` or `[e2e-trace]` console output remains in relay or mobile source (prompt text must never be logged). Before removing the mobile lines, `grep -rn "e2e-trace" packages/e2e` — if a Playwright spec relies on them, keep that spec working by asserting on DOM instead and say so in the report.
- Behaviour: the machine store's storage writes are serialized: each `persist()` chains onto the previous save, so saves land in call order.

- [ ] **Step 1: Write the failing tests**

Append to `packages/protocol/tests/pairing.test.ts`:

```ts
it("rejects a machine kind on a session room and a machine room without the kind", () => {
  const key = "A".repeat(43);
  expect(() => parsePairingPayload(`cadero://p?r=cadero.dev&m=room_1&k=${key}&t=m`)).toThrow("not a cadero pairing payload");
  expect(() => parsePairingPayload(`cadero://p?r=cadero.dev&m=mach_0123456789abcdef&k=${key}`)).toThrow("not a cadero pairing payload");
});
```

Append to `packages/mobile/tests/machineStore.test.ts` a test with a custom `MachineStorage` whose `save` resolves in reverse order of calls (first call delayed 50 ms, second immediate): `addMachine(A)` then `addMachine(B)` (awaiting both, peers not needed — use a socketFactory whose `connect` resolves without a relay), then assert the last list written to storage contains both A and B and the order of completed writes matches the order of calls.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/protocol -- pairing && npm test --workspace=@cadero/mobile -- machineStore`
Expected: FAIL — mismatches accepted; out-of-order save overwrites the newer list.

- [ ] **Step 3: Implement**

`pairing.ts` `withOptional` (or right before returning in both branches): if `kind === "machine"` and `!room.startsWith("mach_")`, or `kind === undefined` and `room.startsWith("mach_")`, throw `new Error("not a cadero pairing payload")`.

`relay/src/socket.ts`: delete the four `console.log("[relay-trace] …")` lines (and any variables only they used).

`mobile/src/realtime/socket.ts` and `mobile/src/state/sessionStore.ts`: delete every `console.log("[e2e-trace] …")` line.

`machineStore.ts`:

```ts
  let saving: Promise<void> = Promise.resolve();

  function persist(): void {
    const list = [...runtimes.values()].map((rt) => rt.stored);
    // Saves run one after another so an older list can never land last.
    saving = saving.then(() => storage.save(list)).catch(() => undefined);
  }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build --workspace=@cadero/protocol && npm run build --workspace=@cadero/relay && npm test && npm run typecheck`
Expected: PASS across all packages.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol packages/relay/src packages/mobile/src packages/mobile/tests
git commit -m "protocol/relay/mobile: machine payloads must name machine rooms; drop trace logging; serialized machine saves"
```

---

### Task 3: Protocol — approval events

**Files:**
- Modify: `packages/protocol/src/events.ts`
- Test: `packages/protocol/tests/events.test.ts`

**Interfaces:**
- Produces: `APPROVAL_PENDING { approval_id: string (1..64), agent: "claude"|"opencode"|"codex", command: string (≤500), prompt: string (≤500) }` daemon→phone; `APPROVAL_CLEARED { approval_id, outcome: "approved"|"denied"|"desk"|"ended" }` daemon→phone; `ANSWER_APPROVAL { approval_id, decision: "APPROVE"|"DENY" }` phone→daemon. All carry `meta.session_id` = the daemon session id.
- Produces: `MachineSession.pending_approval?: { approval_id, agent, command }` (optional, additive).
- Types: `ApprovalPending`, `ApprovalCleared`, `AnswerApproval`.

- [ ] **Step 1: Write the failing test**

Append to `packages/protocol/tests/events.test.ts`:

```ts
describe("approval events", () => {
  const meta = { session_id: "s_ab12cd" };
  it("accepts pending, cleared and answer", () => {
    for (const event of [
      { event: "APPROVAL_PENDING", meta, payload: { approval_id: "a_1", agent: "claude", command: "touch x", prompt: "Do you want to proceed?" } },
      { event: "APPROVAL_CLEARED", meta, payload: { approval_id: "a_1", outcome: "desk" } },
      { event: "ANSWER_APPROVAL", meta, payload: { approval_id: "a_1", decision: "DENY" } },
    ]) {
      expect(WireEventSchema.safeParse(event).success).toBe(true);
    }
  });

  it("rejects unknown outcomes and decisions", () => {
    expect(WireEventSchema.safeParse({ event: "APPROVAL_CLEARED", meta, payload: { approval_id: "a", outcome: "maybe" } }).success).toBe(false);
    expect(WireEventSchema.safeParse({ event: "ANSWER_APPROVAL", meta, payload: { approval_id: "a", decision: "ALWAYS" } }).success).toBe(false);
  });

  it("machine sessions may carry a pending approval", () => {
    const parsed = WireEventSchema.safeParse({
      event: "MACHINE_STATE",
      meta: { session_id: "machine" },
      payload: {
        machine: { label: "M" },
        sessions: [{ id: "s_1", agent: "codex", cwd: "/", title: "/", started_at: 1, desk_attached: false, pending_approval: { approval_id: "a_1", agent: "codex", command: "ls" } }],
      },
    });
    expect(parsed.success).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=@cadero/protocol -- events`
Expected: FAIL — events not in the union.

- [ ] **Step 3: Implement**

In `events.ts`:

```ts
const AgentEnum = z.enum(["claude", "opencode", "codex"]);
const approvalId = z.string().min(1).max(64);

// The daemon saw an agent's permission dialog on screen; the phone shows a card.
export const ApprovalPendingSchema = z.object({
  event: z.literal("APPROVAL_PENDING"),
  meta: metaSchema,
  payload: z.object({ approval_id: approvalId, agent: AgentEnum, command: z.string().max(500), prompt: z.string().max(500) }),
});

export const ApprovalClearedSchema = z.object({
  event: z.literal("APPROVAL_CLEARED"),
  meta: metaSchema,
  payload: z.object({ approval_id: approvalId, outcome: z.enum(["approved", "denied", "desk", "ended"]) }),
});

// The only phone input that touches a dialog: approve or deny THE pending one.
export const AnswerApprovalSchema = z.object({
  event: z.literal("ANSWER_APPROVAL"),
  meta: metaSchema,
  payload: z.object({ approval_id: approvalId, decision: z.enum(["APPROVE", "DENY"]) }),
});
```

Add `pending_approval: z.object({ approval_id: approvalId, agent: AgentEnum, command: z.string().max(500) }).optional()` to `MachineSessionSchema` (reuse `AgentEnum` for its `agent` too), add the three schemas to the union, and export `ApprovalPending`, `ApprovalCleared`, `AnswerApproval` types.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/protocol && npm run build --workspace=@cadero/protocol && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/events.ts packages/protocol/tests/events.test.ts
git commit -m "protocol: APPROVAL_PENDING, APPROVAL_CLEARED, ANSWER_APPROVAL; pending approval in machine state"
```

---

### Task 4: ApprovalWatcher and dialog patterns

**Files:**
- Create: `packages/cli/src/daemon/approvals.ts`
- Modify: `packages/cli/src/intercept.ts`
- Test: `packages/cli/tests/approvals.test.ts`, `packages/cli/tests/intercept.test.ts` (append)

**Interfaces:**
- Consumes: `findIntercept`, `isSafeCommand`, `AgentName` from `intercept.ts`.
- Produces in `approvals.ts`:
  - `interface PendingApproval { id: string; agent: AgentName; command: string; prompt: string }`
  - `type ApprovalOutcome = "approved" | "denied" | "desk" | "ended"`
  - `DENY_INPUT: Record<AgentName, string>` (all `"\u001b"`)
  - `interface ApprovalWatcherOptions { agent: AgentName; write(data: string): void; safeCommands?: string[]; onPending(approval: PendingApproval): void; onCleared(id: string, outcome: ApprovalOutcome): void; newId?: () => string; now?: () => number; quietMs?: number }`
  - `class ApprovalWatcher { get current(): PendingApproval | undefined; observe(chunk: string): void; deskInput(): void; answer(id: string, decision: "APPROVE" | "DENY"): boolean; end(): void }`
- Behaviour: one pending approval at a time; while pending, output is ignored (the open dialog redraws); after any clear, detection is suppressed for `quietMs` (default 1000) so the closing dialog's repaint is not re-detected; safe-listed commands are approved immediately with no card; multi-key inputs (`"a|b"`) are written with a 250 ms gap (as `AgentSession` does).
- Pattern changes in `intercept.ts`: Claude's question pattern also matches `create|edit|write|delete` and approves with `"\r"`; Claude's `Allow …?` pattern approves with `"\r"`; Codex gains the command-approval dialog (first in its list): `pattern: /Would you like to run the following command\?[\s\S]{0,400}?Yes, proceed/i`, `commandPattern: /\$\s+([^\n]+)/`, `approveInput: "y"`.

- [ ] **Step 1: Write the failing tests**

`packages/cli/tests/approvals.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { ApprovalWatcher, type ApprovalOutcome, type PendingApproval } from "../src/daemon/approvals.js";

function harness(agent: "claude" | "codex" | "opencode", safeCommands: string[] = []) {
  const written: string[] = [];
  const pending: PendingApproval[] = [];
  const cleared: Array<[string, ApprovalOutcome]> = [];
  let clock = 0;
  let n = 0;
  const watcher = new ApprovalWatcher({
    agent,
    write: (d) => written.push(d),
    safeCommands,
    onPending: (a) => pending.push(a),
    onCleared: (id, outcome) => cleared.push([id, outcome]),
    newId: () => `a_${++n}`,
    now: () => clock,
  });
  return { watcher, written, pending, cleared, tick: (ms: number) => (clock += ms) };
}

const CLAUDE_DIALOG = "Bash command\n\n  touch spike.txt\n  Create empty spike.txt file\n\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and always allow\n  3. No\n\nEsc to cancel";
const CODEX_DIALOG = "  Would you like to run the following command?\n\n  $ touch spike.txt\n\n› 1. Yes, proceed (y)\n  2. Yes, and don't ask again (p)\n  3. No, and tell Codex what to do differently (esc)\n";

describe("ApprovalWatcher", () => {
  it("raises one pending approval for a dialog, even when it redraws", () => {
    const h = harness("claude");
    h.watcher.observe(CLAUDE_DIALOG);
    h.watcher.observe(CLAUDE_DIALOG);
    h.watcher.observe("\u001b[2J" + CLAUDE_DIALOG);
    expect(h.pending).toEqual([{ id: "a_1", agent: "claude", command: expect.stringContaining("touch spike.txt"), prompt: expect.stringContaining("Do you want to proceed?") }]);
    expect(h.watcher.current?.id).toBe("a_1");
  });

  it("detects a dialog split across chunks", () => {
    const h = harness("claude");
    h.watcher.observe(CLAUDE_DIALOG.slice(0, 40));
    h.watcher.observe(CLAUDE_DIALOG.slice(40));
    expect(h.pending).toHaveLength(1);
  });

  it("approves with the dialog's key and denies with Esc", async () => {
    const h = harness("claude");
    h.watcher.observe(CLAUDE_DIALOG);
    expect(h.watcher.answer("a_1", "APPROVE")).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.written).toEqual(["\r"]);
    expect(h.cleared).toEqual([["a_1", "approved"]]);
    h.tick(2000);
    h.watcher.observe(CLAUDE_DIALOG);
    expect(h.watcher.answer("a_2", "DENY")).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.written).toEqual(["\r", "\u001b"]);
    expect(h.cleared.at(-1)).toEqual(["a_2", "denied"]);
  });

  it("Codex approves with y and extracts the command", async () => {
    const h = harness("codex");
    h.watcher.observe(CODEX_DIALOG);
    expect(h.pending[0]?.command).toBe("touch spike.txt");
    h.watcher.answer("a_1", "APPROVE");
    await new Promise((r) => setTimeout(r, 0));
    expect(h.written).toEqual(["y"]);
  });

  it("drops a stale or unknown answer without writing", () => {
    const h = harness("claude");
    expect(h.watcher.answer("a_9", "APPROVE")).toBe(false);
    h.watcher.observe(CLAUDE_DIALOG);
    h.watcher.deskInput(); // the desk answered first
    expect(h.cleared).toEqual([["a_1", "desk"]]);
    expect(h.watcher.answer("a_1", "APPROVE")).toBe(false);
    expect(h.written).toEqual([]);
  });

  it("ignores the closing repaint for the quiet period, then detects the next dialog", () => {
    const h = harness("claude");
    h.watcher.observe(CLAUDE_DIALOG);
    h.watcher.deskInput();
    h.tick(300);
    h.watcher.observe(CLAUDE_DIALOG); // repaint of the closing dialog
    expect(h.pending).toHaveLength(1);
    h.tick(1000);
    h.watcher.observe(CLAUDE_DIALOG); // a genuinely new dialog
    expect(h.pending).toHaveLength(2);
  });

  it("auto-approves safe-listed commands with no card", async () => {
    const h = harness("codex", ["touch spike.txt"]);
    h.watcher.observe(CODEX_DIALOG);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.pending).toEqual([]);
    expect(h.written).toEqual(["y"]);
  });

  it("clears with 'ended' when the agent exits", () => {
    const h = harness("opencode");
    h.watcher.observe("△ Permission required\n  $ rm -rf build\n\n  Allow once   Allow always   Reject\n");
    h.watcher.end();
    expect(h.cleared).toEqual([["a_1", "ended"]]);
  });
});
```

Append to `packages/cli/tests/intercept.test.ts`:

```ts
it("detects Claude's file dialogs and Codex's command dialog with explicit approve keys", () => {
  expect(findIntercept("claude", "Do you want to create a.txt?\n❯ 1. Yes\n")?.approveInput).toBe("\r");
  const codex = findIntercept("codex", "Would you like to run the following command?\n\n  $ ls -la\n\n› 1. Yes, proceed (y)\n");
  expect(codex).toMatchObject({ command: "ls -la", approveInput: "y" });
});
```

(Use the file's existing import of `findIntercept`.)

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/cli -- approvals intercept`
Expected: FAIL — module missing; patterns don't match.

- [ ] **Step 3: Update `intercept.ts` patterns**

```ts
const CLAUDE_PATTERNS: PatternDefinition[] = [
  // Bash ("Do you want to proceed?") and file dialogs ("Do you want to create a.txt?"):
  // option 1 "Yes" is preselected, so Enter approves (spike 2026-10-12).
  { pattern: /Do you want to (make|proceed|run|execute|create|edit|write|delete)[^\n?]*\?[^\n]*/i, approveInput: "\r" },
  { pattern: /\[(y\/N|Y\/n|yes\/no)\]\s*$/i },
  { pattern: /Press Enter to continue[^\n]*/i },
  { pattern: /Allow[^\n?]*\?[^\n]*/i, approveInput: "\r" },
  // … the two trust-dialog entries stay unchanged …
];
```

and prepend to `CODEX_PATTERNS`:

```ts
  {
    // Codex's command approval (spike 2026-10-12, 0.148.0): "Would you like to
    // run the following command?" … "$ <cmd>" … "› 1. Yes, proceed (y)".
    // "y" approves once; Esc declines.
    pattern: /Would you like to run the following command\?[\s\S]{0,400}?Yes, proceed/i,
    commandPattern: /\$\s+([^\n]+)/,
    approveInput: "y",
  },
```

(`AgentSession` keeps working: it already uses `hit.approveInput ?? …`.)

- [ ] **Step 4: Implement `approvals.ts`**

```ts
import { randomBytes } from "node:crypto";
import { findIntercept, isSafeCommand, type AgentName } from "../intercept.js";

export interface PendingApproval {
  id: string;
  agent: AgentName;
  command: string;
  prompt: string;
}

export type ApprovalOutcome = "approved" | "denied" | "desk" | "ended";

/** Esc declines the permission dialog of all three agents (spike 2026-10-12). */
export const DENY_INPUT: Record<AgentName, string> = { claude: "\u001b", opencode: "\u001b", codex: "\u001b" };

export interface ApprovalWatcherOptions {
  agent: AgentName;
  write(data: string): void;
  safeCommands?: string[];
  onPending(approval: PendingApproval): void;
  onCleared(id: string, outcome: ApprovalOutcome): void;
  newId?: () => string;
  now?: () => number;
  /** After a dialog closes, its repaint must not raise a second card. */
  quietMs?: number;
}

/** Detection looks at the last ~800 characters: multi-line dialogs span several chunks. */
const WINDOW_CHARS = 800;

async function writeKeys(write: (data: string) => void, input: string): Promise<void> {
  // TUIs drop input that arrives in the same buffer as the redraw it causes,
  // so multi-key answers ("down|enter") are written with a gap.
  const parts = input.split("|");
  for (const [index, part] of parts.entries()) {
    write(part);
    if (index < parts.length - 1) await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * Turns an agent's on-screen permission dialog into one pending approval the
 * phone can answer. Answers are only ever the dialog's own approve or deny
 * keys, and only for the approval that is pending right now.
 */
export class ApprovalWatcher {
  private readonly opts: ApprovalWatcherOptions;
  private window = "";
  private pending: (PendingApproval & { approveInput: string }) | undefined;
  private quietUntil = 0;

  constructor(opts: ApprovalWatcherOptions) {
    this.opts = opts;
  }

  get current(): PendingApproval | undefined {
    if (!this.pending) return undefined;
    const { id, agent, command, prompt } = this.pending;
    return { id, agent, command, prompt };
  }

  observe(chunk: string): void {
    if (this.pending) return; // the open dialog keeps redrawing: one card per dialog
    const now = (this.opts.now ?? Date.now)();
    if (now < this.quietUntil) return;
    this.window = (this.window + chunk).slice(-WINDOW_CHARS);
    const hit = findIntercept(this.opts.agent, this.window);
    if (!hit) return;
    this.window = "";
    const approveInput = hit.approveInput ?? "\r";
    if (isSafeCommand(hit.command, this.opts.safeCommands ?? [])) {
      this.quietUntil = now + (this.opts.quietMs ?? 1000);
      void writeKeys(this.opts.write, approveInput);
      return;
    }
    const id = this.opts.newId?.() ?? `a_${randomBytes(4).toString("hex")}`;
    this.pending = { id, agent: this.opts.agent, command: hit.command, prompt: hit.prompt, approveInput };
    this.opts.onPending(this.current!);
  }

  /** A keypress at the desk while a dialog is open answers it there. */
  deskInput(): void {
    if (this.pending) this.clear("desk");
  }

  /** Returns false (and writes nothing) unless `id` is the approval pending now. */
  answer(id: string, decision: "APPROVE" | "DENY"): boolean {
    if (!this.pending || this.pending.id !== id) return false;
    const keys = decision === "APPROVE" ? this.pending.approveInput : DENY_INPUT[this.opts.agent];
    this.clear(decision === "APPROVE" ? "approved" : "denied");
    void writeKeys(this.opts.write, keys);
    return true;
  }

  end(): void {
    if (this.pending) this.clear("ended");
  }

  private clear(outcome: ApprovalOutcome): void {
    const id = this.pending!.id;
    this.pending = undefined;
    this.window = "";
    this.quietUntil = (this.opts.now ?? Date.now)() + (this.opts.quietMs ?? 1000);
    this.opts.onCleared(id, outcome);
  }
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/cli -- approvals intercept session` then the full cli suite and `npm run typecheck`.
Expected: PASS (`session.test.ts` for `cadero start --session` still passes).

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/daemon/approvals.ts packages/cli/src/intercept.ts packages/cli/tests/approvals.test.ts packages/cli/tests/intercept.test.ts
git commit -m "cli: ApprovalWatcher — one pending approval per on-screen dialog; Codex command dialog; explicit approve keys"
```

---

### Task 5: Daemon wiring — sessions, server and bridge carry approvals

**Files:**
- Modify: `packages/cli/src/config.ts`, `packages/cli/src/daemon/hostedSession.ts`, `packages/cli/src/daemon/server.ts`, `packages/cli/src/daemon/machineBridge.ts`
- Test: `packages/cli/tests/config.test.ts`, `packages/cli/tests/hostedSession.test.ts`, `packages/cli/tests/server.test.ts`, `packages/cli/tests/machineBridge.test.ts` (append)

**Interfaces:**
- Consumes: Task 3 events, Task 4 `ApprovalWatcher`, `PendingApproval`, `ApprovalOutcome`.
- Produces in `config.ts`: `loadSafeCommandsSync(cwd: string): string[]` — reads `.caderorc` synchronously; missing or invalid file → `[]` (never throws: a bad rc file must not stop the agent).
- Produces on `HostedSession`: options `safeCommands?: string[]`, `onApproval?: (event: { type: "pending"; approval: PendingApproval } | { type: "cleared"; id: string; outcome: ApprovalOutcome }) => void`; `get pendingApproval(): PendingApproval | undefined`; `answerApproval(id: string, decision: "APPROVE" | "DENY"): boolean`; `deskWrite(data: string): void` (desk input: clears a pending approval as "desk", then writes).
- Produces in `server.ts`: `DaemonChange` gains `{ type: "approval"; id: string; event: HostedSession approval event }`; `create` passes `safeCommands: loadSafeCommandsSync(msg.cwd)` and `onApproval` → `notify({ type: "approval", id, event })`; the `input` message uses `deskWrite`.
- Produces in `machineBridge.ts`: on `approval` change → `APPROVAL_PENDING` / `APPROVAL_CLEARED` for that session; `MACHINE_STATE` sessions include `pending_approval` when set; `ANSWER_APPROVAL` → `session.answerApproval(...)` (a false return is simply ignored); `EXECUTE_AGENT_PROMPT` is ignored while that session has a pending approval.

- [ ] **Step 1: Write the failing tests**

Append to `packages/cli/tests/config.test.ts`:

```ts
it("loadSafeCommandsSync reads .caderorc and never throws", () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-"));
  try {
    expect(loadSafeCommandsSync(dir)).toEqual([]);
    writeFileSync(join(dir, ".caderorc"), JSON.stringify({ safeCommands: ["npm test"] }));
    expect(loadSafeCommandsSync(dir)).toEqual(["npm test"]);
    writeFileSync(join(dir, ".caderorc"), "{nope");
    expect(loadSafeCommandsSync(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

Append to `packages/cli/tests/hostedSession.test.ts` (reuse `RecordingClient`; a fake "agent" is a bash script):

```ts
const FAKE_CLAUDE = 'stty raw -echo; printf "Bash command\\n\\n  touch spike.txt\\n\\nDo you want to proceed?\\n\\342\\235\\257 1. Yes\\n  3. No\\n"; IFS= read -r -d "" -n 1 k; printf "key=[%s]\\n" "$(printf %s "$k" | od -An -tx1 | tr -d " \\n")"; sleep 5';

describe("HostedSession approvals", () => {
  it("raises a pending approval and answers it with the approve key", async () => {
    const events: unknown[] = [];
    const session = new HostedSession({
      id: "s_appr01", agent: "claude", command: "/bin/bash", args: ["-c", FAKE_CLAUDE], cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cols: 80, rows: 24,
      onApproval: (e) => events.push(e),
    });
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until(() => session.pendingApproval !== undefined);
    const id = session.pendingApproval!.id;
    expect(session.pendingApproval).toMatchObject({ agent: "claude", command: "touch spike.txt" });
    expect(session.answerApproval("not-it", "APPROVE")).toBe(false);
    expect(session.answerApproval(id, "APPROVE")).toBe(true);
    await observer.until((c) => c.output().includes("key=[0d]"));
    expect(events).toEqual([{ type: "pending", approval: expect.objectContaining({ id }) }, { type: "cleared", id, outcome: "approved" }]);
    session.kill();
  });

  it("desk input clears the pending approval as answered at the desk", async () => {
    const events: Array<{ type: string; outcome?: string }> = [];
    const session = new HostedSession({
      id: "s_appr02", agent: "claude", command: "/bin/bash", args: ["-c", FAKE_CLAUDE], cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cols: 80, rows: 24,
      onApproval: (e) => events.push(e as { type: string; outcome?: string }),
    });
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until(() => session.pendingApproval !== undefined);
    session.deskWrite("\u001b");
    await observer.until((c) => c.output().includes("key=[1b]"));
    expect(events.at(-1)).toMatchObject({ type: "cleared", outcome: "desk" });
    expect(session.pendingApproval).toBeUndefined();
    session.kill();
  });

  it("clears a pending approval as ended when the agent exits", async () => {
    const events: Array<{ type: string; outcome?: string }> = [];
    const session = new HostedSession({
      id: "s_appr03", agent: "claude", command: "/bin/bash",
      args: ["-c", 'printf "Do you want to proceed?\\n"; sleep 0.3; exit 0'], cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, cols: 80, rows: 24,
      onApproval: (e) => events.push(e as { type: string; outcome?: string }),
    });
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until((c) => c.messages.some((m) => m.t === "exit"));
    expect(events.map((e) => e.type)).toEqual(["pending", "cleared"]);
    expect(events.at(-1)).toMatchObject({ outcome: "ended" });
  });
});
```

Append to `packages/cli/tests/server.test.ts` a test that creates the `FAKE_CLAUDE`-style bash session through a `TestClient`, captures `onChange` approval changes, asserts a `{ type: "approval", id: "s_1", event: { type: "pending" } }` change, then sends `{ t: "input", data: "\r" }` from the desk client and asserts the next approval change is `cleared` with outcome `desk`. Also assert that a `.caderorc` in the session cwd with `safeCommands: ["touch spike.txt"]` makes the same dialog auto-approve (no pending change, desk output shows `key=[0d]`) — create the session with `cwd` set to a temp dir holding that file.

Append to `packages/cli/tests/machineBridge.test.ts`:

```ts
it("carries approvals to the phone and answers only the pending one", async () => {
  // A bash session printing a Claude-style dialog (as in hostedSession.test.ts), wired so the bridge
  // receives approval changes: create the HostedSession with onApproval: (e) => bridge.handleChange({ type: "approval", id, event: e }).
  // Assert: socket.sent has APPROVAL_PENDING with the session id and command "touch spike.txt";
  //         a MACHINE_STATE request now returns sessions[0].pending_approval with the same approval_id;
  //         EXECUTE_AGENT_PROMPT while pending is not written (the read still waits);
  //         ANSWER_APPROVAL with a wrong approval_id writes nothing;
  //         ANSWER_APPROVAL DENY with the right id → PTY receives 1b, APPROVAL_CLEARED outcome "denied",
  //         and a new MACHINE_STATE has no pending_approval.
});
```

Write it concretely (no placeholder comments): create the bridge first (`let bridge!: MachineBridge`), then the session with the `onApproval` closure, `session.start()`, add to the map, `await bridge.start()`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/cli -- config hostedSession server machineBridge`
Expected: FAIL — missing `loadSafeCommandsSync`, `onApproval`, `deskWrite`, approval events.

- [ ] **Step 3: Implement `config.ts`**

```ts
/** Sync and forgiving: the daemon reads this while creating a session, and a bad rc file must not stop the agent. */
export function loadSafeCommandsSync(cwd: string): string[] {
  try {
    const parsed = CaderoRcSchema.safeParse(JSON.parse(readFileSync(join(cwd, ".caderorc"), "utf8")));
    return parsed.success ? parsed.data.safeCommands : [];
  } catch {
    return [];
  }
}
```

(import `readFileSync` from `node:fs`).

- [ ] **Step 4: Implement `HostedSession` approvals**

Add to the options interface:

```ts
  safeCommands?: string[];
  onApproval?: (event: ApprovalEvent) => void;
```

with `export type ApprovalEvent = { type: "pending"; approval: PendingApproval } | { type: "cleared"; id: string; outcome: ApprovalOutcome };`.

In the class: `private watcher: ApprovalWatcher | undefined;`. In `start()`, after creating the PTY:

```ts
    this.watcher = new ApprovalWatcher({
      agent: this.agent,
      write: (data) => this.pty?.write(data),
      safeCommands: this.opts.safeCommands,
      onPending: (approval) => this.emitApproval({ type: "pending", approval }),
      onCleared: (id, outcome) => this.emitApproval({ type: "cleared", id, outcome }),
    });
```

In `onData` (after scrollback/modes): `this.watcher?.observe(chunk);`. In `onExit`, before `this.opts.onExit?.(code)`: `this.watcher?.end();`.

```ts
  get pendingApproval(): PendingApproval | undefined {
    return this.watcher?.current;
  }

  answerApproval(id: string, decision: "APPROVE" | "DENY"): boolean {
    return this.watcher?.answer(id, decision) ?? false;
  }

  /** Desk keystrokes: while a dialog is open they answer it at the desk. */
  deskWrite(data: string): void {
    this.watcher?.deskInput();
    this.write(data);
  }

  /** A listener bug must not escape into the node-pty callback. */
  private emitApproval(event: ApprovalEvent): void {
    try {
      this.opts.onApproval?.(event);
    } catch {
      // the daemon logs listener failures at the server level
    }
  }
```

- [ ] **Step 5: Implement server and bridge wiring**

`server.ts`: extend `DaemonChange` with `| { type: "approval"; id: string; event: ApprovalEvent }`; in `create` pass `safeCommands: loadSafeCommandsSync(msg.cwd)` and `onApproval: (event) => this.notify({ type: "approval", id, event })`; `case "input": bound()?.deskWrite(msg.data); return;`.

`machineBridge.ts`:
- `handleChange`: for `approval` changes send the event and return (no full state push needed):

```ts
    if (change.type === "approval") {
      const e = change.event;
      if (e.type === "pending") {
        this.trySend({
          event: "APPROVAL_PENDING",
          meta: { session_id: change.id },
          payload: { approval_id: e.approval.id, agent: e.approval.agent, command: e.approval.command.slice(0, 500), prompt: e.approval.prompt.slice(0, 500) },
        });
      } else {
        this.trySend({ event: "APPROVAL_CLEARED", meta: { session_id: change.id }, payload: { approval_id: e.id, outcome: e.outcome } });
      }
      return;
    }
```

- `sendState`: each session adds `...(s.pendingApproval ? { pending_approval: { approval_id: s.pendingApproval.id, agent: s.pendingApproval.agent, command: s.pendingApproval.command.slice(0, 500) } } : {})`.
- `handleEvent`: `case "ANSWER_APPROVAL": session.answerApproval(event.payload.approval_id, event.payload.decision); return;` and in `EXECUTE_AGENT_PROMPT` return early when `session.pendingApproval` is set (a prompt typed into an open dialog would answer it).

- [ ] **Step 6: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/cli` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/cli/src packages/cli/tests
git commit -m "cli: daemon sessions raise approvals; bridge sends APPROVAL_* and answers the pending one; desk input answers at the desk"
```

---

### Task 6: Phone — approval cards for machine sessions

**Files:**
- Modify: `packages/mobile/src/state/machineStore.ts`, `packages/mobile/src/components/MachinesPanel.tsx`, `packages/mobile/src/app/CaderoApp.tsx`
- Test: `packages/mobile/tests/machineStore.test.ts`, `packages/mobile/tests/machinesFlow.test.tsx` (append)

**Interfaces:**
- Consumes: Task 3 events.
- Produces: `MachineSessionView.approval: { id: string; agent: string; command: string } | null`; `MachineStore.answerApproval(decision: "APPROVE" | "DENY"): Promise<void>` — sends `ANSWER_APPROVAL` for the active session's current approval (no-op if none, if the session ended, or if the machine is not online); after a successful send the card is cleared locally (the daemon's `APPROVAL_CLEARED` confirms).
- Behaviour: `fromDaemon` accepts `APPROVAL_PENDING` and `APPROVAL_CLEARED`; `APPROVAL_PENDING` sets the session's approval; `APPROVAL_CLEARED` clears it only if the id matches; `MACHINE_STATE` is authoritative (sets the approval from `pending_approval` or clears it); an ended session's approval is cleared.
- UI: `MachinesPanel` shows an amber "needs approval" badge on a session with an approval; when the active view is a machine session with an approval, `CaderoApp` shows the existing `InterceptOverlay` (agent + command) and routes Approve/Deny to `machineStore.answerApproval`; the prompt input is disabled while an approval is pending; the machine session tab chip shows the amber dot.

- [ ] **Step 1: Write the failing tests**

Append to `packages/mobile/tests/machineStore.test.ts` (real relay + daemon peer, as the file's other tests):

```ts
// 1. peer sends MACHINE_STATE with s_ab12cd, then APPROVAL_PENDING {approval_id:"a_1", agent:"claude", command:"touch x", prompt:"Do you want to proceed?"}
//    → session.approval == {id:"a_1", agent:"claude", command:"touch x"}
// 2. setActive(s_ab12cd); answerApproval("APPROVE") → peer receives ANSWER_APPROVAL {approval_id:"a_1", decision:"APPROVE"} with meta.session_id "s_ab12cd"; approval cleared locally
// 3. APPROVAL_CLEARED with a different id does not clear a newer approval
// 4. a MACHINE_STATE with pending_approval sets it (late phone); one without clears it
// 5. answerApproval with no pending approval sends nothing
```

Write each concretely, no placeholder comments.

Append to `packages/mobile/tests/machinesFlow.test.tsx`:

```ts
// deliver MACHINE_STATE with one session, open it, deliver APPROVAL_PENDING → the panel/tab shows the amber
// "needs approval" indicator and the overlay shows the command with Approve/Deny; the prompt input is disabled;
// clicking Deny sends ANSWER_APPROVAL {decision:"DENY"} for that session and the overlay disappears.
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/mobile -- machineStore machinesFlow`
Expected: FAIL — approvals ignored.

- [ ] **Step 3: Implement the store**

- `MachineSessionView` gains `approval: { id: string; agent: string; command: string } | null` (initialise `null`; `applyState` sets it from `s.pending_approval` → `{ id: approval_id, agent, command }` or `null`).
- `fromDaemon`: add `case "APPROVAL_PENDING": case "APPROVAL_CLEARED": return true;`.
- `handleEvent` switch:

```ts
      case "APPROVAL_PENDING": {
        const session = rt.sessions.get(event.meta.session_id);
        if (!session || session.ended) return;
        session.approval = { id: event.payload.approval_id, agent: event.payload.agent, command: event.payload.command };
        break;
      }
      case "APPROVAL_CLEARED": {
        const session = rt.sessions.get(event.meta.session_id);
        if (!session || session.approval?.id !== event.payload.approval_id) return;
        session.approval = null;
        break;
      }
```

- On `SESSION_ENDED` and when `applyState` marks a session ended, set `approval = null`.
- `answerApproval`:

```ts
    async answerApproval(decision) {
      if (!active) return;
      const rt = runtimes.get(active.roomId);
      const session = rt?.sessions.get(active.sessionId);
      if (!rt || !session || session.ended || !session.approval || rt.phase !== "online" || !rt.socket) return;
      const approvalId = session.approval.id;
      await rt.socket.send({
        event: "ANSWER_APPROVAL",
        meta: { session_id: session.id },
        payload: { approval_id: approvalId, decision },
      });
      if (session.approval?.id === approvalId) {
        session.approval = null;
        commit();
      }
    },
```

- [ ] **Step 4: Implement the UI**

- `MachinesPanel.tsx`: next to the "at desk"/"ended" badges, when `session.approval` render `<span className="rounded bg-amber-400 px-1.5 py-0.5 text-surface-0">needs approval</span>`.
- `CaderoApp.tsx`:
  - `const machineApproval = machineMode ? activeMachineSession!.approval : null;`
  - Render `InterceptOverlay` when `machineApproval` (machine mode) with `intercept={{ id: machineApproval.id, agent: machineApproval.agent, command: machineApproval.command }}`, `busy={resolving}`, and `onDecision={(d) => void decideMachine(d)}` where `decideMachine` sets `resolving`, awaits `machineStore.answerApproval(d)`, then clears `resolving`. The legacy overlay stays legacy-only.
  - Prompt `disabled` in machine mode also when `machineApproval !== null`.
  - The machine session chip shows the same amber dot (`data-pending="true"`, `aria-label="pending approval"`) as legacy tabs when `machineApproval`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/mobile && npm run typecheck && npm run build --workspace=@cadero/mobile`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/mobile/src packages/mobile/tests
git commit -m "mobile: approval cards for machine sessions — badge, overlay, answer the pending approval"
```

---

### Task 7: `cadero start` becomes the daemon flow

**Files:**
- Modify: `packages/cli/src/main.ts`, `packages/cli/tests/main.test.ts`, `packages/e2e/tests/global-setup.ts`, `README.md`

**Interfaces:**
- Consumes: Plan 2 `loadMachine/createMachine/saveMachine/machinePairingPayload/defaultMachineLabel`, `printPairingQr`, the existing `notifyDaemonOfMachine` helper in `main.ts`, Plan 1 `runLauncher`.
- Behaviour:
  - `cadero start --session [--agent …] [--relay-url …]` runs exactly today's per-session flow (all existing start behaviour and tests, now with `--session`).
  - `cadero start [--agent claude|codex|opencode] [--relay-url url]` (no `--session`): requires login (same message); if the machine is not paired, creates the machine (relay from `--relay-url` > env > default), saves it, prints the pairing QR via `printPairingQr` and `Scan with the Cadero app to add "<label>". You only need to do this once per computer.`, and tells the daemon (`notifyDaemonOfMachine`); then prints `cadero start now runs <agent> through the Cadero daemon — every session on this computer shows on your paired phone. (One-off session QR: cadero start --session)` to stderr and returns `runLauncher({ agent, args: [], … })` (same launcher wiring as `cadero claude`).
  - An unknown `--agent` value still exits 1 with the existing message.
- USAGE: `cadero start` line becomes `Run an agent through the daemon (pairs this machine on first use)`, plus `--session  Old single-session QR flow`.
- `packages/e2e/tests/global-setup.ts` passes `--session` (the Playwright suite exercises the per-session flow).
- README: replace the old `cadero start` quick-start step with `cadero pair` + `cadero claude` (or `cadero start`), and mention `--session`.

- [ ] **Step 1: Write the failing tests**

In `packages/cli/tests/main.test.ts`:
- Change every existing `runCli(["start", …])` call to `runCli(["start", "--session", …])` (their assertions stay as they are).
- Add:

```ts
it("start pairs an unpaired machine, then runs the agent through the daemon", async () => {
  // credentials present, no machine.json, fetch returns {room_id:"mach_0000000000000001"} for /v1/machines,
  // isTTY true, connect: async () => null (no daemon) and a PATH with no `claude` (so runLauncher returns 127 quickly).
  // Expect: machine.json created; stdout contains "t=m" and "You only need to do this once"; stderr contains
  // "cadero start now runs claude through the Cadero daemon"; exit code 127 with "'claude' not found on PATH".
});

it("start on a paired machine shows no QR and goes straight to the agent", async () => {
  // machine.json present; fetch must not be called (throw if it is); same PATH trick → 127; stdout has no "cadero://".
});
```

Write both concretely (env `{ PATH: "/usr/bin:/bin" }`, `io` from the launcher tests' pattern or the default with `isTTY`, as `main.test.ts` already does for the launcher commands).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/cli -- main`
Expected: FAIL — `start` still runs the per-session flow; `--session` unknown is ignored but new tests fail.

- [ ] **Step 3: Implement**

In `main.ts`, at the top of the `start` block parse `--session` along with the existing flags. If `--session` is present run the existing body unchanged. Otherwise:

```ts
    const creds = await loadCredentials(caderoDir);
    if (!creds) {
      err("not logged in; run: cadero login");
      return 1;
    }
    let machine = await loadMachine(caderoDir);
    if (!machine) {
      machine = await createMachine({ relayUrl, token: creds.githubToken, label: defaultMachineLabel(), fetchImpl });
      await saveMachine(caderoDir, machine);
      await printPairingQr(out, machinePairingPayload(machine), opts.isTTY ?? process.stdout.isTTY ?? false);
      out(`Scan with the Cadero app to add "${machine.label}". You only need to do this once per computer.`);
      await notifyDaemonOfMachine(/* the same arguments `pair` passes */);
    }
    err(
      `cadero start now runs ${agent} through the Cadero daemon — every session on this computer shows on your paired phone. ` +
        "(One-off session QR: cadero start --session)",
    );
    return runLauncher({ agent, args: [], cwd, env, paths, io, connect: launcherConnect });
```

where `launcherConnect` is the same `ensureDaemon` connector `cadero claude` uses (factor it into one local `const` used by both paths rather than duplicating it). Keep the `--agent` validation shared by both paths.

Update `USAGE`, `packages/e2e/tests/global-setup.ts` (`[cliMain, "start", "--session", "--agent", agent, "--relay-url", RELAY_URL]`) and `README.md`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build --workspace=@cadero/cli && npm test --workspace=@cadero/cli && npm run typecheck`
Expected: PASS. (The Playwright suite is not run in CI here; the global-setup change is mechanical — note in the report that `npm run e2e` was or was not run.)

- [ ] **Step 5: Commit**

```bash
git add packages/cli/src/main.ts packages/cli/tests/main.test.ts packages/e2e/tests/global-setup.ts README.md
git commit -m "cli: cadero start runs the daemon flow (pairs on first use); --session keeps the single-session QR"
```

---

### Task 8: End to end — approve and deny from the phone over a real machine room

**Files:**
- Modify: `packages/cli/tests/machine-e2e.test.ts`

**Interfaces:**
- Consumes: everything above; the file's existing `stack()` / `connectPhone` / `until(check, label)` helpers (read the file first and reuse them; wire the server's `onChange` to the bridge as the file already does).

- [ ] **Step 1: Write the tests**

Add three tests that create a session through the daemon socket (a desk `DaemonConnection` `create`, then optionally close the desk) running a fake agent:

```ts
const FAKE_AGENT = 'stty raw -echo; printf "Bash command\\n\\n  touch spike.txt\\n\\nDo you want to proceed?\\n\\342\\235\\257 1. Yes\\n  3. No\\n"; IFS= read -r -d "" -n 1 k; printf "key=[%s]\\n" "$(printf %s "$k" | od -An -tx1 | tr -d " \\n")"; sleep 5';
```

1. **"phone approves a dialog"**: phone requests state → sees `pending_approval` (connect the phone AFTER the dialog is pending — Review Focus 3) → sends `ANSWER_APPROVAL APPROVE` with that id → terminal shows `key=[0d]` → `APPROVAL_CLEARED approved` → a fresh state has no `pending_approval`.
2. **"phone denies, and a stale answer writes nothing"**: phone sends `ANSWER_APPROVAL APPROVE` with a wrong id first (no `key=` line appears before the real answer), then `DENY` with the right id → `key=[1b]`, `APPROVAL_CLEARED denied`.
3. **"the desk answers first; the phone's late answer is dropped"**: keep the desk connected; desk sends `{ t: "input", data: "\r" }` → `APPROVAL_CLEARED desk` → `key=[0d]`; phone then sends `ANSWER_APPROVAL DENY` with the old id → no second key reaches the agent (assert the terminal contains exactly one `key=[` occurrence after the phone's answer has had time to arrive — wait for a following `MACHINE_STATE_REQUEST` round trip as the synchronisation point rather than sleeping).

Event-based waits only.

- [ ] **Step 2: Run them**

Run: `npm run build && npm test --workspace=@cadero/cli -- machine-e2e` (3 times), then `npm test && npm run typecheck` from the root.
Expected: PASS consistently.

- [ ] **Step 3: Commit**

```bash
git add packages/cli/tests/machine-e2e.test.ts
git commit -m "test: approve and deny from the phone end to end; desk answer wins over a late phone answer"
```

- [ ] **Step 4: Manual check (human)**

With Claude set to ask (e.g. a project where it prompts), run `cadero claude`, ask it to run a shell command, approve it from the phone; repeat and deny; repeat and answer at the desk while the phone shows the card.
