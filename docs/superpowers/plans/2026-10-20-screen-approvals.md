# Cadero Screen-Based Approvals Implementation Plan (Plan 3b)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detect agent permission dialogs from a rendered virtual screen instead of the raw byte stream, so real Claude 2.1.30x, Codex and opencode dialogs reach the phone — approvable exactly when the whole dialog is on screen and on the card — and close out Plan 3's deferred items.

**Architecture:** Each hosted session (and the legacy `cadero start --session` session) feeds its PTY output into a `ScreenModel` backed by `@xterm/headless`, sized like the PTY. After every parsed frame a pure `analyzeScreen(agent, screen)` reads the visible rows (and, for opencode, cell colours) and returns the dialog on screen, its card text, headline, approve key and `complete` flag. The `ApprovalWatcher` keeps one pending approval equal to "the dialog currently on screen": it supersedes when the dialog changes, clears when it leaves the screen, and on an answer re-reads the screen and writes keys only if the same dialog is still there. The byte-stream window, taint state, quiet period and desk-input clearing are removed. The wire protocol and phone UI stay as in Plan 3.

**Tech Stack:** TypeScript strict, Node 20+, node-pty, `@xterm/headless` (new runtime dependency of `@cadero/cli`, MIT, xterm.js project — approved by the user 2026-10-20), zod, vitest.

**Spec:** `docs/superpowers/specs/2026-10-08-machine-daemon-design.md` ("Desk-first approvals", "Basic mode", "Upgrade resilience" 4–6). Evidence: `docs/superpowers/notes/2026-10-20-dialog-captures.md` and real PTY captures in `packages/cli/tests/fixtures/dialogs/*.jsonl` (each line `{t, data}` | `{t, input}` | `{t, resize: [cols, rows]}`, captured at 120x40). Decisions carried from Plan 3: screen detection only (no hooks, no opencode HTTP port), never override agent settings, no auto-approval, Approve only when provably complete.

## Global Constraints

- Node 20+; TypeScript strict; after every task `npm run typecheck` and touched packages' tests pass (build protocol/relay/cli before dependants). Redis at `redis://127.0.0.1:6379`.
- Exactly one new runtime dependency: `@xterm/headless` in `packages/cli`. No others.
- Never modify agents, their config, or their launch flags beyond the user's arguments.
- The card text (`APPROVAL_PENDING.prompt`) is the dialog's rows as rendered on screen, top row of the dialog through the approve option row, ≤ 2000 chars (`DIALOG_CAP`), box-drawing gutters/scrollbars stripped, trailing spaces trimmed. `complete` is true only when every rule for that agent's dialog holds on the current screen (Task 2). APPROVE writes the agent's approve key only if, at answer time, the screen still shows the same dialog with `complete === true`.
- Approve keys: Claude `"1"`; Codex `"y"`; opencode `"\r"` and only while the highlighted option is "Allow once" (verified from cell background colour). Deny: Esc for all.
- Intent isolation, desk-first sizing, owner-bound rooms, fail-open launcher: unchanged.
- Fixture tests are the source of truth for real-agent behaviour; hand-written dialog strings are allowed only for adversarial cases.
- Repo conventions as before (ESM `.js` suffixes in cli/relay/protocol, comments explain why). Never use `git stash`.

## Review Focus

1. **Real Claude 2.1.304 Bash, Write and Edit dialogs** (fixtures) raise a complete card whose text contains everything the user sees down to option 1 (command lines, file path, content/diff). Task 2.
2. **A dialog left open for minutes** (Codex/Claude idle refreshes, blinking title) stays one complete card. Task 3.
3. **opencode**: Approve only while "Allow once" is highlighted; moving the highlight at the desk makes the card Deny-only (or re-approvable when moved back), never a phantom card. Tasks 2–3.
4. **Text the model prints that imitates a dialog** (a second header, question or option row anywhere on screen) makes the card Deny-only. Task 2.
5. **The answer race**: if the dialog on screen changed between the card and the tap, nothing is written. Task 3.

## File Structure

```
packages/cli/
  package.json                  (mod) + @xterm/headless
  src/daemon/screen.ts          (new) ScreenModel: headless terminal per session, snapshot rows + cell bg
  src/daemon/screenDialogs.ts   (new) analyzeScreen(agent, snapshot) → ScreenDialog | null (pure)
  src/daemon/approvals.ts       (rewrite) ApprovalWatcher on screen snapshots
  src/daemon/hostedSession.ts   (mod) feed ScreenModel; resize it with the PTY
  src/session.ts                (mod) legacy --session gates phone approvals on analyzeScreen
  src/intercept.ts              (shrink) keep only what legacy still needs, else delete
  tests/fixtures/replay.ts      (new) fixture replay helper for tests
  tests/screen.test.ts, tests/screenDialogs.test.ts, tests/approvals.test.ts (rewrite), machine-e2e.test.ts (mod)
packages/protocol/src/events.ts (mod) PROMPT_REFUSED
packages/mobile/src/state/machineStore.ts, src/app/CaderoApp.tsx (mod) show refused-prompt notice
```

---

### Task 1: ScreenModel and fixture replay

**Files:**
- Modify: `packages/cli/package.json` (`npm install @xterm/headless@^6 --workspace=@cadero/cli`; commit the root `package-lock.json` too)
- Create: `packages/cli/src/daemon/screen.ts`, `packages/cli/tests/fixtures/replay.ts`
- Test: `packages/cli/tests/screen.test.ts`

**Interfaces:**
- `interface ScreenSnapshot { cols: number; rows: number; lines: string[] /* visible viewport rows, right-trimmed */; bgAt(row: number, col: number): number | null /* 0xRRGGBB for an RGB background, null otherwise */; altScreen: boolean }`
- `class ScreenModel { constructor(cols: number, rows: number); write(data: string): Promise<void> /* resolves after xterm parsed it */; resize(cols: number, rows: number): void; snapshot(): ScreenSnapshot; inSyncUpdate(): boolean /* inside DECSET 2026 */; dispose(): void }`
- `tests/fixtures/replay.ts`: `loadFixture(name): FixtureEvent[]`; `replay(name, onFrame: (screen: ScreenModel, ev: FixtureEvent) => void | Promise<void>): Promise<ScreenModel>` feeding `data` events to a 120x40 ScreenModel and applying `resize` events (ignore `input`).
- Notes: check how `@xterm/headless` 6 is imported under NodeNext ESM (it ships CJS; use `import xtermHeadless from "@xterm/headless"; const { Terminal } = xtermHeadless;` if named imports fail) and whether it tracks synchronized-update mode (DECSET 2026); if not, track `\e[?2026h` / `\e[?2026l` yourself across chunks. Use `scrollback: 0` (only the viewport matters) and `allowProposedApi: true` if needed for cell colour access.

- [ ] **Step 1: Write failing tests** — after replaying `claude-bash`, `snapshot().lines` contains rows equal (after trim) to `Bash command`, `touch spike.txt`, `Do you want to proceed?`, `❯ 1. Yes`; after replaying `claude-bash-resize` the snapshot is 120 columns and still shows those rows; after `opencode-bash`, `bgAt` on the cells of "Allow once" returns `0xf5a742` and on "Reject" `0x1e1e1e`; `inSyncUpdate()` is false at the end of every fixture.
- [ ] **Step 2: Run, see them fail** (`npm test --workspace=@cadero/cli -- screen`).
- [ ] **Step 3: Implement** ScreenModel and the replay helper.
- [ ] **Step 4: Run tests, full cli suite, typecheck.**
- [ ] **Step 5: Commit** `cli: ScreenModel — headless terminal per session; fixture replay helper`.

---

### Task 2: analyzeScreen — per-agent dialog rules on the rendered screen

**Files:**
- Create: `packages/cli/src/daemon/screenDialogs.ts`
- Test: `packages/cli/tests/screenDialogs.test.ts`

**Interfaces:**
- `interface ScreenDialog { agent: AgentName; kind: "claude-bash" | "claude-file" | "codex-command" | "opencode-permission"; card: string; headline: string; approveKey: string; complete: boolean; reasons: string[] /* why not complete; empty when complete */ }`
- `analyzeScreen(agent: AgentName, screen: ScreenSnapshot): ScreenDialog | null` — pure; `null` when no dialog of that agent is on screen.
- `DIALOG_CAP = 2000`.

**Rules (derived from the captures — read the notes file and the fixtures; adjust only with evidence and say so in the report):**
- Common: strip leading gutter glyphs (`┃ │`), box rules (`─ ╌ ━`), and scrollbar glyphs (`█ ▀ ▄ ▐ ▌`) for matching and card text; the dialog is located by its approve option row; `complete` requires: exactly ONE header row, ONE question row and ONE approve-option row of that agent's dialog anywhere in the viewport (any duplicate — e.g. model output imitating a dialog — → incomplete with a reason); the dialog's header row is inside the viewport; card ≤ `DIALOG_CAP`.
- **Claude Bash**: header row `Bash command`; question `Do you want to proceed?`; option row `❯ 1. Yes` (`❯` may be absent if the highlight moved → then incomplete: "selection moved"); card = header row through option row; headline = rows between the two `╌` rules (the command), joined with `\n`; approve `"1"`.
- **Claude file** (Write/Edit): header row `Create file` | `Edit file` (also accept `Delete file` if present in Claude's renderer — only with evidence, else leave out); question `Do you want to (create|make this edit to|delete) …?`; option `❯ 1. Yes`; card includes the path row and every content/diff row between the `╌` rules; headline = `Create <path>` / `Edit <path>`; approve `"1"`. Complete only if the content region is fully visible (no truncation marker Claude may print such as "… +N lines" — if seen, incomplete: "content truncated on screen").
- **Codex command**: question row `Would you like to run the following command?` (this is the header); `$ <cmd>` rows (multi-row allowed, all on the card); option row `› 1. Yes, proceed (y)`; headline = the command; approve `"y"`. A wrapped option row (narrow terminal) still counts if its first row starts with `› 1. Yes, proceed`.
- **opencode permission**: header row `△ Permission required` (after gutter strip); body rows (`# Shell command`, `$ <cmd>`, `→ Edit <file>`, diff rows) through the options row containing `Allow once   Allow always   Reject`; approve `"\r"` and `complete` only if the cells of "Allow once" have the selected background (the background differing from the "Reject" label's background, and equal to the background of the label the snapshot marks as selected — compare the three labels: exactly one label has a background different from the other two, and it must be "Allow once"); a panel with scrollbar glyphs → incomplete ("panel scrolls; content may be hidden"); headline = the `$ <cmd>` or `→ Edit <file>` row.
- Anything else on screen (Claude trust dialog, `Allow…?` prompts, Codex trust) → `null` or incomplete per evidence; document which.

- [ ] **Step 1: Write failing tests** — one test per fixture asserting the final-frame result: `claude-bash` complete, card contains `touch spike.txt`, headline `touch spike.txt`; `claude-bash-multiline` complete, card contains both loop lines and the "can't be checked" warning; `claude-write` complete, card contains `Create file`, `a.txt`, `1 hi`; `claude-edit` (final dialog) complete, card contains `Edit file`, `b.txt`, `-x=1`, `+x=2`; `claude-bash-resize` complete; `codex-command` complete, headline `touch spike.txt`; `codex-command-resize` complete; `opencode-bash` complete (Allow once highlighted), and after replaying its Right-arrow redraw → incomplete ("selection not on Allow once"), after Left → complete again (use the fixture's recorded frames around those inputs); `opencode-bash-leftwrap` incomplete while Reject/Allow always is selected; `opencode-edit` incomplete (scrollbar) unless the evidence shows otherwise. Adversarial (hand-written onto a real fixture's final screen by writing extra text into the ScreenModel): a second `Bash command` row in the transcript → incomplete; a fake `❯ 1. Yes` row → incomplete; card cap exceeded → incomplete.
- [ ] **Step 2: Run, see them fail.**
- [ ] **Step 3: Implement** `analyzeScreen`.
- [ ] **Step 4: Run tests, suite, typecheck.**
- [ ] **Step 5: Commit** `cli: analyzeScreen — real-agent dialog rules on the rendered screen`.

---

### Task 3: ApprovalWatcher on screen snapshots; wire into HostedSession

**Files:**
- Rewrite: `packages/cli/src/daemon/approvals.ts`
- Modify: `packages/cli/src/daemon/hostedSession.ts`
- Test: `packages/cli/tests/approvals.test.ts` (rewrite), `packages/cli/tests/hostedSession.test.ts`, `packages/cli/tests/machineBridge.test.ts` (fixture updates)

**Interfaces (keep the names the bridge/server already use):**
- `PendingApproval { id; agent; command /* headline */; prompt /* card */; complete }` (unchanged shape).
- `class ApprovalWatcher { constructor({ agent, screen: () => ScreenSnapshot, write(data): void, onPending, onCleared, newId? }); frame(): void /* call after each parsed, non-sync-update frame */; answer(id, decision): boolean; end(): void; get current() }`.
- Behaviour:
  - `frame()`: `d = analyzeScreen(agent, screen())`. Key = `card + "\u0000" + complete`. No dialog and a pending → clear `"desk"` (the dialog left the screen: answered at the desk or by the agent). Different key → clear `"ended"` then raise new. Same key → nothing.
  - `answer(id, decision)`: refuse unless `id` is current; re-run `analyzeScreen` now; refuse unless its key equals the pending key; DENY writes Esc; APPROVE requires `complete` and writes `approveKey`. Then clear with `"approved"` / `"denied"`. All writes are single strings (no multi-key sequences remain).
  - Removed: rolling window, taint, quiet period, `deskInput`, `stripTerminalReports` use for approvals (keep `stripTerminalReports` only if other code still uses it; otherwise delete it and its tests).
- `HostedSession`: owns a `ScreenModel(cols, rows)`; PTY output → deliver to clients first, then `screen.write(chunk).then(() => { if (!screen.inSyncUpdate()) watcher.frame() })` inside try/catch; `resize()` also resizes the screen; `deskWrite` just forwards (no approval side effect); `dispose` on exit.

- [ ] **Step 1: Write failing tests** — replay fixtures through a HostedSession-free harness (ScreenModel + watcher): `claude-bash` → one pending, complete; replaying `codex-command`'s idle tail 30 times (simulating ~90 s) → still exactly one pending, complete, no supersede (Review Focus 2); `claude-bash-resize` → the card may be superseded on resize but every card is complete and the final one is current; `opencode-bash` Right → pending superseded by an incomplete card, Left → superseded by a complete card; never a card whose prompt lacks the header row (no phantom); `claude-edit` desk `1` → the create dialog leaves the screen → cleared `"desk"`, then the edit dialog raises. Answer race (Review Focus 5): pending complete card A; change the screen to a different dialog without calling `frame()`; `answer(A.id, "APPROVE")` → false, nothing written. Approve on a complete card writes exactly the agent key; DENY writes Esc; stale id writes nothing.
- [ ] **Step 2: Run, see them fail.**
- [ ] **Step 3: Implement** the watcher and HostedSession wiring; update hostedSession/machineBridge tests whose fake agents print dialogs to print a real fixture's bytes instead (e.g. `cat` a file containing the concatenated `data` of `claude-bash`, then read keys with `dd` as before).
- [ ] **Step 4: Run cli suite + typecheck.**
- [ ] **Step 5: Commit** `cli: approvals follow the dialog on the rendered screen; answers re-verify the screen`.

---

### Task 4: Legacy `cadero start --session` uses the same screen rules

**Files:**
- Modify: `packages/cli/src/session.ts`, `packages/cli/src/intercept.ts`
- Test: `packages/cli/tests/session.test.ts`

**Behaviour:** `AgentSession` keeps a `ScreenModel` sized like its PTY; it raises `INTERCEPT_REQUIRED` from `analyzeScreen` (command = headline) instead of `findIntercept`; a phone `RESOLVE_INTERCEPT` APPROVE writes the approve key only if the current screen still shows the same dialog with `complete === true`, else it is ignored (no write); DENY writes Esc. The intercept timeout behaviour stays. After this, delete from `intercept.ts` everything no longer imported (`findIntercept`, patterns, `isSafeCommand`, `detectIntercept`); keep `AgentName` (move it to a small `agents.ts` if `intercept.ts` empties). Remove `AgentSessionOptions.config.safeCommands` / `autoApproveText`.

- [ ] Steps: failing tests (fixture-driven: `claude-write` via `--session` → INTERCEPT_REQUIRED, APPROVE writes `1`; opencode with Reject highlighted → APPROVE writes nothing), implement, suite + typecheck, commit `cli: legacy --session gates phone approvals on the rendered screen; drop the byte-stream detector`.

---

### Task 5: Plan 3 deferred items

**Files:** `packages/protocol/src/events.ts`, `packages/cli/src/daemon/machineBridge.ts`, `packages/cli/src/main.ts`, `packages/mobile/src/state/machineStore.ts`, `packages/mobile/src/app/CaderoApp.tsx`, tests in each package.

- **Refused prompt feedback:** new event `PROMPT_REFUSED { reason: "approval-pending" | "approval-just-cleared" }` (daemon→phone, meta.session_id). The bridge sends it whenever it drops an `EXECUTE_AGENT_PROMPT`; the phone shows a one-line notice under the prompt input for that session ("Not sent — answer the approval first" / "Not sent — try again in a moment") and keeps the typed text.
- **Ctrl-D at the post-QR Enter wait:** `end` on stdin resolves the wait (and the agent still starts); test with an injected stream.
- **Start tests:** assert the daemon was notified of a new machine (spy `connect`) and that a non-TTY run prints no QR/payload.
- [ ] Steps: tests first per item, implement, suites + typecheck, commit per package.

---

### Task 6: End to end with real dialog bytes; README

**Files:** `packages/cli/tests/machine-e2e.test.ts`, `README.md`

- The phone-approval e2e tests' fake agent replays `claude-bash`'s recorded output (write the concatenated `data` events to a temp file and `cat` it), then reads keys in a loop with `dd`. Keep the three scenarios (approve → `key=[31]`; stale then deny → `key=[1b]`; desk answers first → dialog leaves the screen → `APPROVAL_CLEARED desk`, late phone answer writes nothing). Add a Codex scenario from `codex-command` (approve → `key=[79]`).
- README "Approvals from the phone": approvable today — Claude Bash, Write and Edit dialogs; Codex command dialogs; opencode permission dialogs while "Allow once" is highlighted. Still Deny-only: opencode panels that scroll, trust dialogs, anything the screen rules don't recognise. Still true: agents set to approve on their own never show a card.
- [ ] Steps: update tests, run machine-e2e ×5 and the full root suite ×2, typecheck; commit `test+docs: approvals end to end on real dialog bytes; README lists what is approvable`.

- [ ] **Manual check (human):** `cadero claude` in a project where Claude asks; approve a Bash and a file edit from the phone; deny one; answer one at the desk. Repeat once with `cadero codex` and `cadero opencode`.
