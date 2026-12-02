# Cadero

Control your local AI coding agents (Claude Code, OpenCode, Codex) from your
phone. Cadero runs a daemon next to your agents, routes encrypted frames
through a thin relay, and renders the live terminal in a mobile PWA with
approve/deny controls for the agent's permission dialogs.

## Security model

- Zero-knowledge relay: the relay sees only room ids and ciphertext. A
  per-session AES-GCM-256 key is generated on your machine and delivered to
  your phone exclusively via the terminal QR code. The relay never sees any
  key material; phone-side keys rest in per-tab `sessionStorage` (cleared
  when the tab closes) so several paired sessions survive a reload. The
  OAuth session token also lives in `sessionStorage`.
- Local final veto: the daemon never executes shell commands from the
  network. Your phone sends high-level intents; the daemon validates
  everything and only ever feeds your existing agent's stdin.
- No auto-approval: every approval goes to your phone or your desk. The old
  `.caderorc` `safeCommands` list is no longer read.

## Quickstart (self-host)

1. `docker compose up -d` — starts Redis, the relay, and the PWA (port 8080,
   plain HTTP — TLS terminates at your edge). For the full VPS deployment with
   Dokploy (Traefik + Let's Encrypt) see
   [docs/deploy-contabo.md](docs/deploy-contabo.md).
2. Register the two GitHub OAuth apps and set the env vars (see
   [docs/setup-oauth.md](docs/setup-oauth.md) for the walkthrough), then restart.
3. On your dev machine, install the CLI from source (not yet published to npm):
   ```
   git clone https://github.com/jaypee15/cadero.git
   cd cadero
   npm install
   npm run build
   npm link ./packages/cli
   ```
4. `cadero login` (requires `CADERO_GITHUB_CLIENT_ID` in your env)
5. `cadero pair --relay-url https://cadero.dev`, then scan the terminal QR
   with the Cadero app (once per computer).
6. `cadero claude` (or `cadero start`, which pairs the machine on first use
   and then runs the agent the same way). Every session on this computer
   shows on your paired phone. For a one-off QR per session, use
   `cadero start --session`.

## Multi-session

Every `cadero start --session` runs one agent in its own room. The phone pairs to
as many rooms as you like and keeps them all connected: a tab bar switches
between them, pending approvals show an amber badge on their tab, and
sessions survive page reloads (per-tab `sessionStorage`, cleared when the
tab closes). To attach to an agent session that was started *outside*
Cadero (plain `claude` in a normal terminal): not supported — the daemon
must own the PTY from process start to intercept prompts, mirror output,
and keep the viewport in sync; there is no safe way to attach after the
fact.

## Daemon (preview)

`cadero claude` (or `codex`, `opencode`) runs the agent through a background
Cadero daemon — any arguments are passed straight through
(`cadero claude --resume <id>`). The daemon starts automatically on first
use. Closing the terminal window detaches instead of killing the agent:
`cadero sessions` lists what is running and `cadero attach [id]` brings it
back. If the daemon cannot start, the agent simply runs as it normally
would.

## Phone access for every session

Run `cadero pair` once on each computer and scan the QR with the Cadero app.
The phone then lists that machine and every agent its daemon is running
(`cadero claude`, `cadero codex`, `cadero opencode`) — tap one to watch it
live and send prompts. Run `cadero pair` again to add another phone, and
`cadero pair --rotate` to revoke every phone (they must scan the new code).
If the camera can't read the QR, `cadero pair --large` prints a bigger one.
`cadero start` does the same in one step: it pairs the machine on first use
(one QR; press Enter once you have scanned it) and runs the agent through the
daemon like `cadero claude`. `cadero start --session` keeps the old
single-session QR flow; it is deprecated and will be removed.

### Approvals from the phone

Cadero reads the agent's own permission dialog off its screen (a virtual
terminal the same size as yours) and shows it on the phone as a card: the
dialog's rows as you see them, from its header down to the approve option.

- Approvable from the phone today, when the whole dialog is on screen:
  - Claude Code: Bash command, Create file (Write) and Edit file dialogs.
  - Codex: "Would you like to run the following command?" dialogs.
  - opencode: shell and Edit permission dialogs, while "Allow once" is the
    highlighted option.
- Deny-only (the card shows, Approve does not): opencode panels that scroll,
  opencode permission kinds other than shell and Edit, content the agent
  collapsed or cut off, a highlight moved away from option 1 / "Allow
  once" at the desk, a dialog too long for the card, and any screen where
  other text imitates a dialog header, question or option.
- No card at all: any dialog the screen rules do not recognise, such as an
  agent's "do you trust this folder" screen or Claude's delete-file dialog.
  Answer those at your desk.
- Dialogs Cadero doesn't recognise still hold back phone prompts: a
  highlighted numbered menu, or a footer such as "Enter to confirm" or
  "Press enter to continue", keeps a prompt from being typed into it.
- Approve is checked again when you tap it: the key is written only if the
  same dialog is still on screen and still complete. If it changed or was
  answered at the desk, nothing is written.
- Agents set to approve on their own never show a card: Cadero only sees a
  dialog the agent draws. An agent configured to approve by itself (for
  example Claude Code with `defaultMode: "auto"`, or Codex with
  `approvals_reviewer = "auto_review"`) shows none. Cadero does not change
  those settings.
- In daemon sessions, phone prompts are not typed while a dialog is on
  screen, just after one closes, or while the agent's screen is still drawing:
  the first key of a prompt could answer a dialog. The phone says why and
  keeps your text.
- Nothing is approved automatically: `.caderorc` `safeCommands` is no longer
  read.
- `cadero start --session` (deprecated) still works for now and reads
  dialogs off the screen the same way; its cards are Deny-only on the phone
  whenever the dialog is not complete.

## Configuration

| Variable | Where | Purpose |
|---|---|---|
| `CADERO_GITHUB_CLIENT_ID` | CLI env | GitHub OAuth app client id for `cadero login` |
| `CADERO_RELAY_URL` | CLI flag/env | Relay base URL (default: `https://cadero.dev`; `--relay-url` overrides) |
| `CADERO_INTERCEPT_TIMEOUT_MS` | CLI env | Intercept timeout override (default 900000 = 15 min) |
| `CADERO_MIRROR_GRACE_MS` | CLI env | How long the terminal keeps agent output hidden so the QR stays scannable (default 60000 = 60s; raise it if your first-run phone pairing takes longer) |
| `--agent <claude\|opencode\|codex>` | CLI flag | Which agent harness to run (default `claude`; discoverable via `cadero --help`) |
| `REDIS_URL` | relay env | Redis connection string (compose sets it) |
| `PORT` | relay env | Relay listen port (default 8787) |
| `GITHUB_OAUTH_CLIENT_ID` / `GITHUB_OAUTH_CLIENT_SECRET` | relay env | OAuth portal (503 when unset) |
| `CADERO_RELAY_PUBLIC_URL` | relay env | Public base URL for OAuth redirects |
| `CADERO_APP_URL` | relay env | Where the OAuth callback redirects the browser |

## Development

```
npm install
npm run build && npm test && npm run typecheck
npm run e2e   # full-loop browser test (from packages/e2e; see that package for prerequisites)
```

## License

MIT — see [LICENSE](LICENSE).
