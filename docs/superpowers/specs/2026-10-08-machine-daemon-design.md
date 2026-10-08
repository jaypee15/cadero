# Cadero machine daemon: every agent session on your phone — design

Date: 2026-10-08 | Status: draft for review (Approach 1: owned PTY + native adapters)

## Intent

**Outcome.** For every Cadero user: any Claude Code, Codex or opencode
session they start from now on is visible on their phone and fully
controllable from it (read the timeline, send prompts, answer approvals,
interrupt), with a one-time install and no change to how they start agents.
Sessions started outside Cadero are visible read-only and can be taken over.

**Success scenario.** A user types plain `claude` at their desk as usual,
walks away, opens Cadero on the phone, sees the session under "MacBook",
approves its pending request, and sends a follow-up — having done nothing
beyond `cadero install` once.

**Decisions taken in brainstorming**

| Topic | Decision |
|---|---|
| Priority | Future sessions fully controllable; pre-existing ones watch + take over |
| Audience | All Cadero users (setup must be one-time and reversible) |
| Session entry | `cadero <agent>` always works; opt-in PATH shim, recommended at install |
| Pairing | Once per machine (one QR); phone lists machines → sessions |
| Take over | Stop the outside process (with confirm), resume under Cadero |
| Desk + phone | Desk-first: PTY at terminal size; phone gets a structured view |
| Data source | Approach 1: Cadero owns the PTY; per-agent native adapters |
| Agents in v1 | Claude Code, Codex, opencode |
| Notifications | v1, via Web Push; mobile app becomes an installable PWA |
| New session from phone | v1 |

## Non-negotiable: upgrade resilience

Cadero must never change how the agents behave on their own, so agent
updates cannot break users.

1. **Never modify agents or their config.** No binary patching, no edits to
   `~/.claude/settings.json`, `~/.codex/config.toml`, opencode config.
   Everything is passed per launch via official flags (`--settings`, `-c`,
   `--port`, `--session-id`) and disappears with the session.
2. **Read-only toward agent data.** Transcripts, rollouts and `opencode.db`
   are only read (SQLite opened read-only).
3. **Fail open.** If any Cadero part fails, the agent runs exactly as without
   Cadero: the shim execs the real binary, hooks exit silently, unknown
   transcript lines are skipped. This supersedes the "fail fast" rule of the
   2026-09-07 CLI plan for the shim, launcher and hook paths only; explicit
   commands (`cadero install`, `cadero pair`) still fail fast with clear errors.
4. **Capability probing, not version pinning.** On first launch of a new agent
   version the daemon probes each needed capability (flag present in
   `--help`, hook round-trip) and caches the result per version. A missing
   capability puts only that feature in basic mode; the phone shows a badge
   ("Codex 0.150: approvals in basic mode").
5. **Tolerant parsers.** Adapters extract the fields they need and ignore the
   rest; format drift degrades the view, never crashes it.
6. **Compatibility CI.** Nightly job installs the latest release of each
   agent and runs the adapter contract tests.

## Research basis (verified 2026-10-08 on Claude Code 2.1.294, Codex 0.148.0, opencode 1.18.34)

- **Claude Code:** `--settings <file-or-json>` (per-launch hooks),
  `--session-id <uuid>` (we choose the transcript id), `--resume <id>`.
  Hooks include `PermissionRequest`, `UserPromptSubmit`, `Stop`,
  `Notification`. Live session registry at `~/.claude/sessions/<pid>.json`
  (`pid`, `sessionId`, `cwd`, `status`, `procStart`, `version`, `kind`).
  Transcripts at `~/.claude/projects/<cwd-slug>/<sessionId>.jsonl`.
  The registry's `messagingSocketPath` is undocumented and is NOT used.
- **Codex:** `hooks` feature stable; hook events include `PermissionRequest`
  (blocking; no decision falls through to the interactive prompt),
  `UserPromptSubmit`, `Stop`, `SessionStart`. Inline hook config in
  `config.toml` exists; per-launch injection via `-c` overrides is
  **to be verified in the plan's first task** (fallback: basic mode for
  Codex approvals). `codex resume <id>`. Sessions/rollouts under
  `~/.codex/sessions`; `thread-writer-locks/` guards concurrent writers.
- **opencode:** the TUI embeds an HTTP server; `--port`/`--hostname` expose it
  (default port 0 = no TCP listener, confirmed on running processes).
  API: `GET /session`, `POST /session/:id/message`,
  `POST /session/:id/permissions/:permissionID`, SSE `GET /event`, OpenAPI at
  `/doc`. `opencode -s <id>` continues a session. `opencode.db` (SQLite) has
  `session`, `message`, `part`, `event`, `permission` tables — internal
  schema, no stability promise.

## Architecture

```
 phone PWA ──E2E──► relay (blind) ◄──E2E── cadero daemon (1 per machine)
                                              │ ~/.cadero/daemon.sock (0600, uid-checked)
              ┌───────────────────────────────┼───────────────────────────┐
        launcher: `claude`            `cadero opencode`            `cadero attach`
        (shim) / `cadero claude`      (terminal ⇄ session PTY)     (reattach a live session)
                                              │
                        Session = PTY + AgentAdapter(claude|codex|opencode)
                                              │
                      Discovery (read-only): Claude registry, opencode.db, ~/.codex
```

### Units

- **Daemon** (`packages/cli`, new entry `cadero daemon`): machine identity
  and key, the single relay connection to the machine room, the session
  table, discovery, push dispatch. Only component that talks to the relay.
- **Launcher** (`cadero <agent> [args…]`, also what the shims exec): asks the
  daemon to create a session with the user's args passed through untouched,
  then bridges the user's terminal (raw mode, stdin → PTY, PTY → stdout,
  SIGWINCH → resize). Starts the daemon if absent (≤2 s); if the daemon
  cannot start, execs the real agent directly with a one-line notice.
- **Session**: one PTY owned by the daemon, so the agent survives the
  terminal window closing. Closing the window **detaches**; Ctrl+C / `/exit`
  inside the agent still end it normally.
- **AgentAdapter** (one per agent, one interface):
  - `probe(version) → Capabilities`
  - `launchArgs(userArgs, sessionCtx) → { args, env }`
  - `events(sessionCtx) → AsyncIterable<SessionEvent | ApprovalEvent>`
  - `sendPrompt(text)`, `answerApproval(approvalId, option)`, `interrupt()`
  - `resumeCommand(agentSessionId, cwd)`
- **Discovery**: read-only scanners that list sessions Cadero does not own
  and tail them into the same event model.
- **Protocol** (`packages/protocol`): machine-room events (below).

## Install, pairing, daemon lifecycle

`cadero install` (interactive, one time):

1. GitHub login if needed (existing device flow).
2. Install the daemon as a user service: launchd agent
   `~/Library/LaunchAgents/dev.cadero.daemon.plist` (macOS) or systemd
   `--user` unit (Linux). Starts at login, restarts on crash, no sudo.
3. Pair the machine: one QR in the existing payload format with the room
   being a long-lived **machine room** and the key a long-lived **machine
   key**, both stored in `~/.cadero/`. Label = machine name (editable).
4. Offer the shim (recommended, default yes): wrappers for installed agents
   in `~/.cadero/bin`, PATH prepended through one marked block in the user's
   shell rc (zsh, bash, fish), shown before writing. Each wrapper resolves the
   real binary by searching PATH with `~/.cadero/bin` excluded.
   `CADERO_BYPASS=1 <agent>` skips Cadero for one run.

Other commands: `cadero pair` (add a phone), `cadero status`,
`cadero attach [id]`, `cadero unpair <phone>` (rotates the machine key;
other phones re-pair), `cadero uninstall` (removes service, shims, rc block;
asks before deleting `~/.cadero`). `cadero start` becomes an alias for
`cadero claude`; per-session QR rooms are no longer created.

Lifecycle:

- Daemon restart ends live PTY sessions (accepted for v1). Discovery then
  lists them as Recent with Resume.
- Launcher and daemon exchange versions on connect; after an upgrade the
  daemon restarts itself once no sessions are live.

## Session data flow

Launch: the daemon spawns the agent in a PTY in the requested cwd with
adapter `launchArgs` and env `CADERO_SESSION=<id>`.

| | Claude | Codex | opencode |
|---|---|---|---|
| Launch extras | `--session-id <uuid>`, `--settings '<hooks json>'` | `-c` hook overrides (verify) | `--port 0`, port read back after start |
| Timeline | tail transcript `.jsonl` | tail rollout file | SSE `/event` |
| Status | hooks `UserPromptSubmit`, `Stop`, `Notification` | hooks `UserPromptSubmit`, `Stop` | SSE |
| Approval detected | `PermissionRequest` hook | `PermissionRequest` hook | SSE permission event |
| Approval answered (phone) | keystrokes into PTY | keystrokes into PTY | `POST /session/:id/permissions/:pid` |
| Prompt (phone) | bracketed paste + Enter into PTY | bracketed paste + Enter into PTY | `POST /session/:id/message` |

If the user passed their own `--settings`/`--session-id` (Claude) or
`--port` (opencode), the adapter does not override it: it merges hooks into
a temporary settings file only when the user gave none, and otherwise drops
that feature to basic mode for the session.

### Desk-first approvals

- Hooks **detect and describe** approvals only: `cadero hook <agent> <event>`
  reads hook JSON on stdin, forwards it to `daemon.sock`, and exits with no
  decision within ~100 ms. The agent's own prompt still appears at the desk.
  Daemon absent → exit 0 silently.
- First answer wins: the desk keypress, or the phone's `ANSWER_APPROVAL`
  turned into the dialog's keystrokes (mapping as in today's `intercept.ts`).
  For opencode both TUI and phone are clients of the same server.
- The card clears on the next hook/transcript/SSE event showing the tool ran
  or was denied. Each answer carries the approval id; stale ids are rejected.
- No confirming event within 3 s of a phone keystroke → the card shows
  "Couldn't confirm — check the Terminal tab".

### Basic mode (fallback)

Any adapter capability missing → that feature falls back to today's
behaviour: regex intercept on PTY output and the raw terminal view. Phone
shows a "basic mode" badge on the session.

### Phone intents

`SEND_PROMPT`, `ANSWER_APPROVAL { approval_id, option }`, `INTERRUPT`,
`END_SESSION`, `TAKE_OVER`, `RESUME`, `NEW_SESSION`. The phone never sends
raw keystrokes or shell text; prompt text only ever lands in the agent's
prompt box (PRD intent isolation).

### Sizing

The PTY follows the attached desk terminal's size. `TERMINAL_RESIZE` from the
phone is applied only while no desk terminal is attached.

## Discovery and take over

Discovery polls ~2 s plus file watches:

- **Claude:** `~/.claude/sessions/*.json`; live if the pid is alive and its
  start time matches `procStart` (pid-reuse guard). Timeline from the
  transcript.
- **opencode:** live from running `opencode` processes matched by cwd;
  session list and timeline from `opencode.db` (read-only).
- **Codex:** running `codex` processes plus rollouts under `~/.codex/sessions`.
- Cadero-owned sessions are excluded by id. Live status is reliable; pending
  approvals for watched sessions are best effort (Claude `status`; inferred
  for the others).

Take over (phone confirm; softer text if idle):

1. SIGINT the identified pid, wait up to 5 s, SIGINT again, then SIGTERM.
   Never SIGKILL. Still alive → phone shows "Couldn't stop it — close it at
   your desk". Only pids discovery identified as that agent and owned by the
   same user are eligible.
2. Resume via `resumeCommand(id, cwd)` (`claude --resume <id>`,
   `codex resume <id>`, `opencode -s <id>`) with normal launch extras.
3. The session moves Watching → Live and keeps its timeline.
4. At the desk, `cadero attach` lists live sessions and bridges the terminal.

Resume of a Recent session is step 2 alone.

## New session from the phone

- Phone "New session" sheet: agent (only installed ones), folder, optional
  first prompt.
- Folder choices are limited to **known project folders**: cwds seen in any
  agent's history on that machine (discovery), plus roots the user adds with
  `cadero roots add <path>` (subfolders of a root are allowed). The phone
  cannot type an arbitrary path. Guards against a compromised phone
  launching agents in sensitive directories.
- The daemon launches it detached (no desk terminal; the phone sets the
  size) and it appears as Live. `cadero attach` picks it up at the desk.

## Phone experience

- **Home:** machines (online dot) → sessions in three groups: Live (status:
  working / idle / needs approval; approvals sorted first with amber badge),
  Watching (eye icon, Take over), Recent (Resume). "New session" per machine.
- **Session screen:** structured timeline (prompts, markdown replies, tool
  calls collapsed to one line and expandable to diff/output), pinned approval
  card with the dialog's real options, prompt box, Interrupt while working,
  and a **Terminal** tab with today's raw PTY view.
- **Watched session:** same timeline, read-only, banner with Take over.
- **PWA:** web manifest, icons, service worker (push only, no offline
  caching — keeps the nginx no-cache HTML guarantee), Add to Home Screen
  prompt after the first pairing. Required for iOS Web Push (16.4+,
  home-screen apps only).
- **Storage:** machine pairings move from per-tab `sessionStorage` to
  IndexedDB.
- **Notifications:** needs approval, turn finished, error.

## Protocol and relay

### Relay

- **Machine rooms:** `cadero:machine:<id>`, bound to the owner's GitHub login
  (only that account's daemon may join as daemon), 90-day TTL refreshed on
  every daemon connect. Session rooms (`ROOM_TTL_SECONDS = 14400`) remain for
  legacy clients until removed.
- **Push:** phone registers a Web Push subscription per machine room
  (`POST /v1/push/subscribe`, VAPID keys in relay env). The daemon sends a
  `PUSH` frame whose body is already encrypted with the machine key; the
  relay forwards it opaque to every subscription. The service worker
  decrypts with the key from IndexedDB and shows the real text; on failure
  it shows "Cadero: action needed".
- Envelope, replay protection, ws ping/prune unchanged.

### Events (machine room; every event carries `meta.session_id`)

Daemon → phone:

- `MACHINE_STATE`: full session list (id, agent, cwd, title, group
  live/watching/recent, status, mode full/basic, pending approval count);
  on join and on change.
- `SESSION_EVENT`: one timeline item (message, tool_call, tool_result,
  status) with per-session `seq`.
- `APPROVAL_PENDING { approval_id, tool, detail, reason, options[] }` /
  `APPROVAL_CLEARED { approval_id, outcome }`.
- Kept: `TERMINAL_DATA`, `SESSION_ENDED`, `HEARTBEAT`.

Phone → daemon:

- `SEND_PROMPT` (replaces `EXECUTE_AGENT_PROMPT`), `ANSWER_APPROVAL`
  (replaces `RESOLVE_INTERCEPT`), `INTERRUPT`, `END_SESSION`, `TAKE_OVER`,
  `RESUME`, `NEW_SESSION { agent, cwd, prompt? }`,
  `SESSION_CATCHUP_REQUEST { since_seq }`. Kept: `TERMINAL_RESIZE`,
  `TERMINAL_CATCHUP_REQUEST`, `HEARTBEAT`.

Catch-up: the daemon keeps the last 500 timeline items per session and
replays from `since_seq` on join or after a gap.

## Security

Unchanged: E2E encryption, blind relay, keys only via QR, intent isolation,
local final veto.

New surface and mitigations:

- `daemon.sock`: mode 0600 in `~/.cadero`, peer uid checked.
- Hooks only send to the daemon and never take decisions from it, so a
  compromised daemon cannot auto-approve through hooks.
- Take over kills only discovery-identified agent pids of the same user.
- New session only in known folders or user-added roots.
- Unpairing one phone rotates the machine key (per-phone keys out of scope).

## Failure handling

| Failure | Behaviour |
|---|---|
| Daemon absent on launch | Launcher starts it; failing that, execs the real agent with a notice |
| Daemon crash/restart | Live sessions end; shown as Recent with Resume |
| Relay unreachable | Sessions continue locally; phone shows machine offline; catch-up on reconnect |
| Capability missing | That feature in basic mode; phone badge |
| Approval answered on both sides | First wins; stale approval id rejected |
| Phone keystroke not confirmed in 3 s | Card: "Couldn't confirm — check the Terminal tab" |
| Take-over target won't exit | No SIGKILL; phone: close it at your desk |
| Discovery parse error | Skip the item/session; never affects live sessions |

## Testing

- **Adapter contract tests** per agent from recorded fixtures (transcript
  `.jsonl`, rollouts, `opencode.db` snapshots, SSE streams, hook payloads)
  → identical `SESSION_EVENT` / `APPROVAL_*` streams. Fixtures refreshed per
  new agent version.
- **Unit:** discovery (pid-reuse guard, read-only DB), shim resolution (real
  binary, self-exclusion, `CADERO_BYPASS`), take-over signal sequence, hook
  fail-open, install/uninstall leave shell rc clean, known-folder check for
  `NEW_SESSION`, user-arg passthrough without override.
- **E2E** (`packages/e2e`): install → pair machine → launch via shim →
  approve from phone → prompt → take over a watched session → resume → new
  session from phone; real agents where credentials allow.
- **Nightly compatibility CI** against latest agent releases.
- **Manual:** iOS PWA install + push.

## Out of scope (v1)

Per-phone keys; sessions surviving a daemon restart (separate PTY-holder
process); Windows; multi-user machines; attaching to Claude's undocumented
messaging socket; using Claude Remote Control.

## Suggested build order (for the plan)

1. Verify Codex per-launch hook injection; record adapter fixtures.
2. Daemon + launcher + `daemon.sock` + `cadero attach` (Claude, PTY only).
3. Machine room, machine pairing, IndexedDB storage, `MACHINE_STATE`.
4. Claude adapter (hooks, transcript, approvals) + phone structured view.
5. opencode and Codex adapters.
6. Discovery, take over, resume, new session.
7. Install/shim/uninstall + service files.
8. PWA + Web Push.
9. Compatibility CI.
