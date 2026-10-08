# Codex per-launch hook injection (spike findings)

Date: 2026-10-08. Codex version: `codex-cli 0.148.0`. Method: `codex exec` (non-interactive) in a scratch dir `/tmp/cadero-codex-spike/work`. The interactive TUI was NOT driven (see Caveats). Logging hook: `/tmp/cadero-codex-spike/hook.sh <Event>` appends stdin JSON to `hook.log`, exits 0 with empty stdout.

**Verdict: SUPPORTED WITH TRUST PROMPT** (hooks injected via `-c` are accepted and fire, but are skipped as untrusted unless `--dangerously-bypass-hook-trust` is passed; see Trust.)

Without `--dangerously-bypass-hook-trust` the injected hooks are silently skipped (no prompt observed under `exec`), so a launcher must either pass the flag or get no hooks; the interactive TUI trust prompt is unconfirmed.

**Invocation differs from Plan 3.** The tested invocation was `codex exec` with `-c approval_policy=...`, `-s`, `-m`, `--skip-git-repo-check`; Plan 3 will launch interactive `codex` with `-a`. Hook behaviour (firing, trust prompt, coexistence with the TUI approval prompt) must be re-verified in the TUI in Plan 3.

## Docs (https://developers.openai.com/codex/hooks, now redirects to learn.chatgpt.com/docs/hooks)

- Inline shape: `[[hooks.PermissionRequest]]` (optional `matcher = "^Bash$"`) with `[[hooks.PermissionRequest.hooks]]` handlers: `type="command"`, `command`, `timeout`, `statusMessage`.
- Docs say nothing about `-c` for hooks; it works anyway (below).
- "No decision": exit 0 with empty stdout worked; docs also show `{"hookSpecificOutput":{"hookEventName":"PermissionRequest"}}`.
- Trust: "Before a non-managed hook can run, Codex requires you to review and trust the exact hook definition." Trust is recorded against the hook hash (persisted as `hooks.state."<key>".trusted_hash` in config.toml, per binary strings); new/changed hooks are skipped until trusted. `/hooks` in the TUI reviews/trusts. Managed hooks (`requirements.toml`) bypass review. Automation flag: `--dangerously-bypass-hook-trust` ("run enabled hooks without requiring persisted hook trust for this invocation").

## Working `-c` arguments

Accepted verbatim, first attempt (no TOML errors); the brief's shape (array of `{hooks=[{type,command,timeout}]}` with no matcher) works:

```bash
codex exec --skip-git-repo-check --dangerously-bypass-hook-trust -m gpt-5.5 \
  -s read-only -c 'approval_policy="untrusted"' \
  -c 'hooks.PermissionRequest=[{hooks=[{type="command",command="/tmp/cadero-codex-spike/hook.sh PermissionRequest",timeout=5}]}]' \
  -c 'hooks.UserPromptSubmit=[{hooks=[{type="command",command="/tmp/cadero-codex-spike/hook.sh UserPromptSubmit",timeout=5}]}]' \
  -c 'hooks.Stop=[{hooks=[{type="command",command="/tmp/cadero-codex-spike/hook.sh Stop",timeout=5}]}]' \
  'create a file named spike.txt containing hi'
```

(`-m gpt-5.5` is account-specific and optional: it was needed only because the user's default `gpt-5.6-sol` is rejected for this ChatGPT account; unrelated to hooks. The flag `-a untrusted` from the brief is `-c approval_policy="untrusted"` under `exec`.)

## Attempts

1. Same command without `--dangerously-bypass-hook-trust` (twice: default model, then `-m gpt-5.5`): `-c` accepted, session ran, **no hook fired, no hook.log, no error or prompt in exec output** (hooks silently skipped as untrusted).
2. With `--dangerously-bypass-hook-trust`: all three events fired; output shows `hook: Stop` / `hook: Stop Completed`.
3. Second run with only PermissionRequest and prompt `run the shell command: touch spike2.txt`: fired with `tool_name":"Bash"`.

## Payload samples (stdin JSON; home paths redacted to `~`)

UserPromptSubmit:
```json
{"session_id":"01a11caf-1028-...","turn_id":"01a11caf-1149-...","transcript_path":"~/.codex/sessions/2026/10/08/rollout-...jsonl","cwd":"/private/tmp/cadero-codex-spike/work","hook_event_name":"UserPromptSubmit","model":"gpt-5.5","permission_mode":"default","prompt":"create a file named spike.txt containing hi"}
```
PermissionRequest (file edit):
```json
{"session_id":"...","turn_id":"...","transcript_path":"~/.codex/sessions/...jsonl","cwd":"/private/tmp/cadero-codex-spike/work","hook_event_name":"PermissionRequest","model":"gpt-5.5","permission_mode":"default","tool_name":"apply_patch","tool_input":{"command":"*** Begin Patch\n*** Add File: spike.txt\n+hi\n*** End Patch"}}
```
PermissionRequest (shell): same envelope with `"tool_name":"Bash","tool_input":{"command":"touch spike2.txt"}`.

Stop:
```json
{"session_id":"...","turn_id":"...","transcript_path":"~/.codex/sessions/...jsonl","cwd":"...","hook_event_name":"Stop","model":"gpt-5.5","permission_mode":"default","stop_hook_active":false,"last_assistant_message":"I couldn’t create `spike.txt` because ..."}
```

Notes for the adapter: `tool_name` is `Bash` or `apply_patch` (patch text in `tool_input.command`); there is no per-call id in the payload (only `turn_id`); `last_assistant_message` is on Stop.

## Fall-through on no decision

With the hook returning no decision, Codex proceeded to its normal approval path. In `exec` mode that path has no UI, so the request was rejected ("approval is not supported in exec mode"); that confirms fall-through but not the TUI prompt itself.

## Trust prompt behaviour

- Without the bypass flag, `-c`-injected hooks are skipped silently in `exec` (no prompt possible). Whether the interactive TUI shows a review/trust prompt for session-flag hooks was not observed.
- Persisting trust requires writing `hooks.state."<key>".trusted_hash` to config.toml, which violates the no-config-edit rule; the hash/key algorithm is undocumented, so pre-seeding it via `-c` was not attempted.
- Security scope of `--dangerously-bypass-hook-trust`: it persists nothing, but it auto-trusts EVERY enabled hook in that run, not just Cadero's: the user's own config hooks and any project/repo-level `.codex` hooks. Per the hooks docs (https://developers.openai.com/codex/hooks, redirecting to https://learn.chatgpt.com/docs/hooks), hook discovery covers `~/.codex/hooks.json`, `<repo>/.codex/hooks.json` and inline `[hooks]` tables in config layers at `~/.codex/` and `<repo>/.codex/`; project-local hooks load only when the `.codex/` layer is trusted, and the flag is documented as running "enabled hooks without requiring persisted hook trust". Whether the flag also overrides project-layer trust itself was not tested.
- **Controller ruling:** Cadero must NOT pass this flag by default, because launching in a malicious repo would run that repo's hooks unreviewed. Plan 3 must design a trust path (one-time user trust of Cadero's hook, or basic mode for Codex approvals).
- The flag is listed in `codex --help` but untested on interactive `codex`.

## Config untouched

`~/.codex/config.toml` byte-identical to the pre-run copy (`cmp` OK). `~/.codex/hooks.json` does not exist, and was not created.

## Caveats

- TUI not exercised (no hand-typing possible); PermissionRequest was triggered through `codex exec` approvals instead. TUI-specific behaviour (trust dialog, hook output vs. TUI approval prompt coexistence) remains to verify in Plan 3.
- Codex 0.148.0 only; hook-trust behaviour has changed across versions.
