# Approval mechanics spike: Claude Code, opencode, Codex (2026-10-12)

Research only, no product code. Versions actually tested: `claude` 2.1.296 (brief said 2.1.294), `opencode` 1.18.35 (brief said 1.18.34), `codex-cli` 0.148.0.
Method: scripted node-pty drivers (120x40), raw output captured and rendered with a small screen emulator, scratch dirs under `/tmp/cadero-approval-spike/` (each `git init`ed). Home paths redacted to `~`.

Isolation notes (relevant to how Cadero launches agents):
- Claude: user `~/.claude/settings.json` has `permissions.defaultMode = "auto"`, which suppresses all dialogs. Tests used `--permission-mode default`. Cadero must do the same (or the phone never sees a prompt).
- opencode: ran with `XDG_CONFIG_HOME` pointed at an empty scratch dir plus `--pure` so user plugins/config were not loaded or touched.
- Codex: ran with `CODEX_HOME` pointed at a scratch dir (copy of auth + 2-line config) so trust decisions were not written to the real `~/.codex/config.toml`.

## A. Claude Code

### A1. `--settings` inline JSON hooks
- Works. Command: `claude --permission-mode default --settings '{"hooks":{"PermissionRequest":[{"hooks":[{"type":"command","command":"/tmp/.../hook.sh PermissionRequest"}]}], "PreToolUse":[...], "PostToolUse":[...], "Stop":[...], "UserPromptSubmit":[...], "Notification":[...]}}'` (matcher omitted = all tools).
- No hook-trust or approval prompt for `--settings` hooks; they ran on the first prompt. A silent hook (exit 0, no stdout) leaves the normal dialog in place.
- Hook script: `echo "$1 $(cat | tr '\n' ' ')" >> $CADERO_LOG; exit 0`. Env vars (`CADERO_LOG`) pass through to hook processes.

### A2. First-run workspace trust dialog
Appears for a new dir (persisted in `~/.claude.json`, not settings.json). Screen text:
```
Accessing workspace:  /private/tmp/.../c1
Quick safety check: Is this a project you created or one you trust? ...
 ❯ No, exit
   Yes, I trust this folder
Enter to confirm · Esc to cancel
```
Preselected is **"No, exit"**. Handled with Down (`\x1b[B`) then Enter. Hooks configured via `--settings` did not fire before trust.

Prompt "run the shell command: touch spike.txt" (permission_mode default). Hook order: `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `Notification`, then (on approve) `PostToolUse`, `Stop`.

PermissionRequest stdin JSON (Bash), complete field list:
```json
{"session_id":"<uuid>","transcript_path":"~/.claude/projects/<slug>/<session>.jsonl","cwd":"/private/tmp/.../c1",
 "prompt_id":"<uuid>","permission_mode":"default","effort":{"level":"medium"},
 "hook_event_name":"PermissionRequest","tool_name":"Bash",
 "tool_input":{"command":"touch spike.txt","description":"Create empty spike.txt file"},
 "permission_suggestions":[{"type":"addDirectories","directories":["/private/tmp/.../c1"],"destination":"session"},
                           {"type":"setMode","mode":"acceptEdits","destination":"session"}]}
```
- **No `tool_use_id` in PermissionRequest.** `PreToolUse` and `PostToolUse` carry `tool_use_id` (`toolu_...`). Correlate PermissionRequest to them by `session_id` + `prompt_id` + identical `tool_name`/`tool_input`, with PreToolUse firing immediately before PermissionRequest.
- Notification fires right after: `{"hook_event_name":"Notification","message":"Claude needs your permission","notification_type":"permission_prompt","cwd":...,"prompt_id":...}` (no tool info; fires on every permission dialog).
- PostToolUse (approve): has `tool_use_id`, `tool_response`, `duration_ms`. Stop: `last_assistant_message`, `stop_hook_active:false`.

Dialog (Bash), exact text:
```
Bash command
  touch spike.txt
  Create empty spike.txt file
Do you want to proceed?
❯ 1. Yes
  2. Yes, and always allow access to /private/tmp/.../c1 from this project
  3. Yes, and switch to auto mode · auto mode handles these prompts for you
  4. No
Esc to cancel · Tab to amend
```
Preselected: option 1 "Yes". Option set varies with context (the "switch to auto mode" line is user-setting dependent, so the "No" index moved from 4 to 3 between dialog types).

### A3. Keystrokes and follow-on hooks
- Approve once: `1` (single keypress, no Enter needed) or Enter (option 1 preselected). Verified `1` (Write dialog) and Enter (Bash). After approve: PostToolUse then Stop fire; file created.
- Deny: `Esc` and `4` (the "No" option) both tested. Screen: `Interrupted · What should Claude do instead?`, prompt box returns. **No hook fires after deny** (no PostToolUse, no Stop, no PostToolUseFailure, no PermissionDenied, no SessionEnd; only the preceding PreToolUse/PermissionRequest/Notification). Command not run. So deny completion must be detected from the PTY screen (or timeout), not hooks.
- "Don't ask again": option 2 ("Yes, and always allow access to <dir> from this project", Bash) / for Write: option 2 is "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)". Not exercised (would persist state). Digit meaning is positional and varies by dialog, so do not hardcode `2`/`3`/`4`; Enter (approve) and Esc (deny) are stable.

### A4. Other dialog types
Prompt "create a file named a.txt containing hi": Write tool. PermissionRequest fires with `tool_name:"Write"`, `tool_input:{"file_path":".../a.txt","content":"hi\n"}`, `permission_suggestions:[{"type":"setMode","mode":"acceptEdits","destination":"session"}]`; PreToolUse before, Notification after. Dialog:
```
Do you want to create a.txt?
❯ 1. Yes
  2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)
  3. No
Esc to cancel · Tab to amend
```
Side effect seen: with an IDE integration env, the diff was also opened in Cursor ("Opened changes in Cursor / Save file to continue…"); the dialog still answered to `1`. After `1`: PostToolUse (with `tool_use_id` matching PreToolUse), Stop. So PermissionRequest fires for Bash and Write/Edit alike.

**Use in Plan 3:** Claude: detect with a `PermissionRequest` hook injected via `--settings` (launch with `--permission-mode default`; correlate to PreToolUse by session_id+prompt_id+tool_input since it has no tool_use_id); answer by writing Enter (approve once) or Esc (deny) to the PTY; confirm outcome from PostToolUse (approve) or from the screen/timeout (deny emits no hook).

## B. opencode

### B1. Launch and port discovery
Project config `opencode.json` in the scratch project: `{"permission":{"bash":"ask"}}`. Launch: `opencode --pure --port 47311 -m opencode/deepseek-v4-flash-free` (the TUI still used the last-used free model from state; irrelevant).
- `--port 47311`: listens on `127.0.0.1:47311` (`lsof -nP -iTCP -sTCP:LISTEN`).
- No `--port` flag (default 0): **TUI opens no TCP listener at all** (lsof showed none).
- `--port 0` explicitly: listens on **4096 if free, otherwise a random free port** (observed 4096, then 57078 for a second instance). Port is not printed on screen and not written to a project file; discoverable only via `lsof -nP -a -p <opencode pid> -iTCP -sTCP:LISTEN`. Recommendation: Cadero should pick a free port itself and pass `--port N`.
- One server serves all directories; scope with `?directory=<abs path>` on requests (the SSE and `/permission` honour it; `/session` without it lists every project's sessions, including unrelated user sessions).

### B2. API (from `GET /doc`, OpenAPI 3.1)
- Permission reply (current): `POST /permission/{requestID}/reply[?directory=]`, body `{"reply":"once"|"always"|"reject","message"?:string}`; returns `true`.
- Deprecated older route: `POST /session/{sessionID}/permissions/{permissionID}` with body `{"response":"once"|"always"|"reject"}`.
- Pending list: `GET /permission` returns array of requests. Also v2 routes under `/api/permission/...` (`reply` enum same; events `permission.v2.asked/replied` with `action`/`resources`/`save` fields) which the TUI did not use here.
- SSE: `GET /event[?directory=]` (also `/global/event`), first event `server.connected`, `server.heartbeat` periodically. Events: `permission.asked`, `permission.replied`, plus `session.status` (`busy`/`idle`), `session.idle`, `message.part.updated`, etc.
- `permission.asked` payload (real):
```json
{"id":"evt_...","type":"permission.asked","properties":{"id":"per_...","sessionID":"ses_...","permission":"bash",
 "patterns":["touch spike.txt"],"metadata":{"command":"touch spike.txt"},"always":["touch *"],
 "tool":{"messageID":"msg_...","callID":"call_..."}}}
```
- `permission.replied` payload: `{"sessionID":"ses_...","requestID":"per_...","reply":"once"|"always"|"reject"}`. Request id is `properties.id` of the asked event (`per_` prefix); `tool.callID` ties it to the `message.part.updated` tool part.
- Sessions: `GET /session?directory=...` returns array of Session; id field is `id` (`ses_...`), also `slug`, `projectID`, `directory`, `path`, `cost`, `tokens`. `GET /session/status` returns a map of busy sessions (empty `{}` when idle).

### B3. Approve, reject, TUI behaviour
TUI dialog text:
```
△ Permission required
# Shell command
$ touch spike.txt
  Allow once   Allow always   Reject
⇆ select   enter confirm   ctrl+f fullscreen
```
Preselected: "Allow once".
- API approve: `POST /permission/<id>/reply {"reply":"once"}` -> 200 `true`; the TUI dialog closed by itself, command ran (spike.txt created), `permission.replied` event (reply once) then `session.status busy` ... `session.idle`.
- API reject: `{"reply":"reject"}` -> dialog closed, spike2.txt NOT created, `permission.replied` (reject) then immediate `session.idle`.
- TUI answer: Enter = Allow once; `permission.replied {reply:"once"}` event is emitted on the SSE stream (so API listeners see TUI-side answers too). Esc = reject (`reply:"reject"`, command not run).
- Note: timing is slow (10-20 s model latency), so poll `/permission` or watch SSE rather than sleeping.

### B4. Security finding
The embedded server has **no authentication**: unauthenticated `curl localhost:47311/permission` and `POST .../reply` worked; any local process (any user on a shared machine, malware, a browser tab via DNS rebinding) can approve a pending command, create sessions, and run prompts/shell (`/session/{id}/shell`). Bound to 127.0.0.1 by default. A cross-origin request with `Origin: https://evil.example` got a 200 with no `Access-Control-Allow-Origin` header (browser would block reading the response, but simple POSTs may still execute; not tested). The binary contains `OPENCODE_SERVER_PASSWORD` / `OPENCODE_SERVER_USERNAME` env vars (presumably HTTP basic auth); not tested, worth setting from Cadero with a random password per launch.

**Use in Plan 3:** opencode: launch with a Cadero-chosen `--port` (and `OPENCODE_SERVER_PASSWORD` if it works), subscribe `GET /event?directory=...` for `permission.asked`, answer with `POST /permission/{id}/reply {"reply":"once"|"reject"}` (TUI updates itself; `permission.replied` confirms, also for TUI-side answers).

## C. Codex 0.148.0 (interactive TUI)

Flags: `-a, --ask-for-approval <untrusted|on-request|never|...>`; `-a untrusted` asks for anything not a known-safe read. User config has `approvals_reviewer = "auto_review"` (routes prompts to a reviewer model); tests used a scratch `CODEX_HOME` so this was off; Cadero should pass `-c approvals_reviewer=user` to be safe. Default model `gpt-5.6-sol` from user config is rejected for the ChatGPT account (`400 ... model is not supported when using Codex with a ChatGPT account`); used `-m gpt-5.5`.

Hooks injected per launch, no `--dangerously-bypass-hook-trust`:
`codex -a untrusted -m gpt-5.5 -c 'hooks.PermissionRequest=[{hooks=[{type="command",command="/tmp/.../hook.sh PermissionRequest"}]}]' -c 'hooks.Stop=[{hooks=[{type="command",command="/tmp/.../hook.sh Stop"}]}]'` (the `-c` TOML syntax is accepted).

### C1. Trust prompts
Two sequential full-screen prompts on a new dir:
1. Directory trust: `You are in /private/tmp/.../x  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk of prompt injection. Trusting the directory allows project-local config, hooks, and exec policies to load.` `› 1. Yes, continue` / `2. No, quit` / `Press enter to continue`. (Accepting writes `[projects."<dir>"] trust_level = "trusted"` to config.toml.)
2. Hook trust (per-launch `-c` hooks are "new or changed"):
```
Hooks need review
2 hooks are new or changed.
Hooks can run outside the sandbox after you trust them.
› 1. Review hooks
  2. Trust all and continue
  3. Continue without trusting (hooks won't run)
Press enter to confirm or esc to go back
```
Digits `2`/`3` act immediately. Option 2 persists `[hooks.state."/<session-flags>/config.toml:permission_request:0:0"] trusted_hash=...` (and `stop:0:0`) in config.toml, so later launches with identical hooks skip the prompt; changed hook text re-prompts. Option 3 persists nothing and the hooks silently do not run (hook log stayed empty, dialog still appeared). So hooks are not silently run and not silently skipped: a TUI prompt must be answered, and Cadero could answer `2` itself, but that mutates the user's `~/.codex/config.toml` (`hooks.state`), which is a trust decision Cadero should not make for the user without consent.

PermissionRequest hook payload when trusted (Bash):
```json
{"session_id":"<uuid>","turn_id":"<uuid>","transcript_path":"<codex home>/sessions/YYYY/MM/DD/rollout-....jsonl","cwd":"/private/tmp/.../x4",
 "hook_event_name":"PermissionRequest","model":"gpt-5.5","permission_mode":"default",
 "tool_name":"Bash","tool_input":{"command":"touch spike.txt"}}
```
(no tool_use_id). Stop did NOT fire when the turn was interrupted by denying.

### C2. Approval dialog
Prompt "run the shell command: touch spike.txt". Exact screen:
```
• Running touch spike.txt
  Would you like to run the following command?
  Environment: local
  $ touch spike.txt
› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with `touch spike.txt` (p)
  3. No, and tell Codex what to do differently (esc)
  Press enter to confirm or esc to cancel
```
Preselected: option 1 (`›`). Approve once: `y` (or Enter); result line `✔ You approved codex to run touch spike.txt this time`, then `• Ran touch spike.txt`, file created. Deny: `Esc` -> `✗ You canceled the request to run touch spike.txt`, then `■ Conversation interrupted - tell the model what to do differently.`; file not created. "Don't ask again": `p`.

**Use in Plan 3:** Codex: hooks need an explicit trust prompt (option 3 = no hooks; option 2 persists hash in `~/.codex/config.toml`), so default to basic mode: detect the dialog by regex on `Would you like to run the following command?` plus option lines `Yes, proceed (y)`, answer `y` / `Esc`; offer hooks (`-c hooks.PermissionRequest=...` + answering `2` at "Hooks need review") only as an opt-in.

## Config integrity
Backups in `/tmp/cadero-approval-spike/backup/`. `~/.claude/settings.json` byte-identical (`cmp`). `~/.config/opencode/` byte-identical (`diff -r`). `~/.codex/hooks.json` does not exist. `~/.codex/config.toml` is NOT byte-identical: only `[marketplaces.claude-plugins-official] last_updated` / `last_revision` changed (auto-refresh at 15:13 local). Most likely caused by one early probe that launched codex against the real `CODEX_HOME` (quit at the directory-trust prompt without accepting); no trust or hook state was written there. All later Codex runs used a scratch `CODEX_HOME` (deleted afterwards, auth copy removed).
