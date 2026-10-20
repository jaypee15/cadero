# Real PTY captures of agent permission dialogs, replayed through the detector (2026-10-20)

Findings and fixtures only. No product code changed.

Versions: `claude` 2.1.304 (Opus 5.5, `--permission-mode default`), `codex-cli` 0.148.0 (`-a untrusted`, model `gpt-5.6-luna`, effort low), `opencode` 1.18.35 (`-m opencode-go/claude-haiku-5-5`).

Fixtures: `packages/cli/tests/fixtures/dialogs/<name>.jsonl`. Each line is one of:
- `{"t": ms, "data": "..."}`: one node-pty `onData` chunk, so chunk boundaries are kept.
- `{"t": ms, "input": "..."}`: keys the driver wrote, such as the prompt, `\r`, arrows, or the desk answer `1`.
- `{"t": ms, "resize": [cols, rows]}`: a PTY resize.

The PTY started at 120x40. Each file records from agent launch until the dialog was fully drawn plus its idle tail. After that the driver stopped recording, pressed Esc and quit. No dialog was approved except the `b.txt` create in `claude-edit`, which was answered with `1` at the desk.

## How the captures were made

- **Driver:** a scratch node-pty script fed every chunk to `@xterm/headless` 5.5.0, which was installed in a scratch dir, not in the repo. Its wait steps matched the rendered screen. The environment was cleaned of the parent session's `CLAUDE*` variables.
- **Isolation:**
  - Claude ran in a scratch `git init` dir under `/tmp/cadero-capture/`.
  - Codex ran with `CODEX_HOME=/tmp/cadero-capture/codex-home`, which held a copy of `auth.json` and a two-line `config.toml`.
  - opencode ran with `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` set to scratch dirs, with only `auth.json` copied in. The project had an `opencode.json` containing `{"permission":{"bash":"ask","edit":"ask"}}`.
  - The scratch auth copies were deleted afterwards.
  - `~/.claude/settings.json`, `~/.codex/config.toml` and `~/.config/opencode/` were checked against copies made before the run and are byte-identical. `~/.codex/hooks.json` does not exist.
  - Claude itself recorded the scratch dir's trust answer in `~/.claude.json` and wrote a transcript under `~/.claude/projects/`. Neither is a settings file.
- **Model notes:**
  - Codex rejected `gpt-5.5` and `gpt-5.6-sol` with "not supported when using Codex with a ChatGPT account". `gpt-5.6-luna`, which is listed in the models cache, worked.
  - opencode's `opencode` provider key has expired, so the `opencode-go` provider was used.
- **Analysis:** a scratch script bundled `ApprovalWatcher` and `intercept.ts` from HEAD with esbuild and replayed each fixture into a fresh watcher. Data chunks were sent to `observe` and inputs to `deskInput()`, and `now` was the capture timestamp. Three detectors were compared:
  - **actual:** the HEAD code.
  - **patched:** a spike-only copy whose `normalizeScreen` also turns `ESC[nB`/`ESC[nE` and a bare `\r` into a row break. It is used only to see what the later checks would decide.
  - **screen:** `analyzeDialog` run on the text of the final screen as rendered by xterm-headless.

## Headline findings

1. **Claude 2.1.304 dialogs raise no card at all.** That covers Bash, multi-line Bash, Write, Edit and resize, and it is a stronger failure than Deny-only.
   - **Cause:** Claude now draws every frame with relative moves, `\r ESC[1C ESC[1B` (CR, right 1, down 1). Each frame is wrapped in a synchronized update (`ESC[?2026h … ESC[?2026l`), and mouse tracking (`?1000h/?1002h/?1003h/?1006h`) is on.
   - `normalizeScreen` maps `ESC[1B` to a space and keeps the bare `\r`. The whole dialog therefore becomes one "line", `"Bash command\r  Tip: …\r  touch spike.txt\r … Do you want to proceed?\r  ❯ 1. Yes\r  2. …"`.
   - The option regex `^\s*[❯›]?\s*1\.\s*Yes` never matches at a line start. `analyzeDialog` returns no dialog, and the header-like text is classed `after`.
   - The previous spike (2.1.296) was not affected the same way, so the renderer changed between versions.
2. **With rows split correctly, Claude's Bash dialog is provably complete.** In both patched and screen mode, `claude-bash` and `claude-bash-multiline` pass every check:
   - one header (`Bash command`)
   - one question
   - one option line
   - no stray headers
   - text of 413 or 506 characters
3. **Codex's command dialog is complete (actual HEAD) until anything redraws it.** Two things turn the card Deny-only:
   - **A resize.** It produces 4 `before` headers and the card is superseded once, by an incomplete one.
   - **Waiting.** While the dialog is open, Codex keeps sending partial row redraws and a blinking OSC title (`[ ! ] Action Required` / `[ . ] Action Required`), about 1 KB every 3 s. After about 42 s, the 16000-character window evicts the dialog's own header. The window becomes tainted and the card is superseded as Deny-only (simulated by looping the captured steady-state tail).
   - Claude would hit the same thing (patched) after about 140 s: its `⏺` blink is about 63 bytes every 0.6 s. After that the card churns into a new "start of the dialog not visible" card every 0.6 s for several seconds.
4. **opencode's selected option is visible in the bytes and in the rendered cells.** Detail is in the opencode section below.

## Per capture

The card text is the `prompt` of the pending approval. "Card ⊇ dialog" compares each non-empty line of the rendered dialog (box glyphs and spaces ignored) against the card text.

### 1. claude-bash: "run the shell command: touch spike.txt"

Screen (dialog part):
```
────────────────────────────────────────────────────────────────────────────── (full width)
 Bash command
 Tip: auto mode handles these prompts for you — choose "switch to auto mode" below
 Create empty spike.txt file
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌ (full width)
 touch spike.txt
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌ (full width)
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to /private/tmp/cadero-capture/proj-claude from this project
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No

 Esc to cancel · Tab to amend
```
Above the dialog, the transcript shows `⏺ Creating empty spike.txt file / ⎿ $ touch spike.txt`.

- **actual:** no card. No option line was found at a line start (finding 1).
- **patched:** one pending, `complete: true`, no supersede or clear. The card is `Bash command … touch spike.txt … Do you want to proceed? ❯ 1. Yes`.
- **Command headline (patched):** not the command. It is every line between the header and the question: the Tip line, the description, both `╌` rules and `touch spike.txt`.
- **Card ⊇ dialog (patched):** yes, through option 1. Options 2 to 4 and the footer are not on the card, by design.
- **Screen mode:** complete.

### 2. claude-bash-multiline: a two-line `for` loop

```
 Bash command
 Tip: auto mode handles these prompts for you — choose "switch to auto mode" below
 Run a two-line for loop printing 1 and 2
╌╌╌…
 │ for i in 1 2; do
 │ echo "$i"; done
╌╌╌…
 A variable in this command can't be checked before it runs
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and switch to auto mode · auto mode handles these prompts for you
   3. No
```
- **actual:** no card (finding 1).
- **patched:** one pending, `complete: true`. The card holds both command lines, the `│` gutter and the "can't be checked" warning.
- **Card ⊇ dialog:** yes, through option 1.
- **Screen mode:** complete.

### 3. claude-write: "create a file named a.txt containing hi"

```
 Create file
 a.txt
╌╌╌…
  1 hi
╌╌╌…
 Do you want to create a.txt?
 ❯ 1. Yes
   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)
   3. No
```
- **actual:** no card.
- **patched:** one pending, `complete: false`.
  - The card is only `Do you want to create a.txt?` / `❯ 1. Yes`, and the headline is the same text.
  - The check that fails is `approvableHeader`: the header is the question line, because `Create file` is not a `header` alternative. Every other check passes.
- **Card ⊇ dialog:** no. The card is missing `Create file` and the content `1 hi`. The path appears only inside the question.
- **Screen mode:** same result.

### 4. claude-edit: "change x=1 to x=2 in b.txt", after creating b.txt and answering `1` at the desk

```
 Edit file
 b.txt
╌╌╌…
 1 -x=1
 1 +x=2
╌╌╌…
 Do you want to make this edit to b.txt?
 ❯ 1. Yes
   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)
   3. No
```
The `-` and `+` lines are coloured by background (red and green).

- **actual:** no card for either dialog.
- **patched:**
  - A pending card for `Do you want to create b.txt?`, Deny-only.
  - It was cleared `desk` by the `1` keypress.
  - A second pending for the edit, `complete: false`, again failing `approvableHeader`.
- **Card ⊇ dialog:** no. The card is missing `Edit file` and both diff lines.

### 5. claude-bash-resize: claude-bash, then 80x30, wait, then back to 120x40

Each resize makes Claude send `ESC[?2026h ESC[2J ESC[H` and redraw the whole screen, banner and transcript included, split across 3 chunks of about 500 to 800 bytes. At 80 columns the Tip line wraps.

- **actual:** no card.
- **patched:** 4 pendings and 3 clears (`ended`, meaning superseded). The cards are complete, incomplete, incomplete, incomplete.
  - The final card fails the "every header is region or copy" check: two `before` headers.
  - The 80-column redraw is not an exact copy because of the wrapping.
  - The original 120-column draw is not a `copy` because the text between it and the next header is the cleared-and-redrawn banner and transcript, not only box rules.
- **Screen mode** (the final 120x40 screen): complete.
- **Second counterfactual:** dropping the window before the last `ESC[2J` (an erased screen hides nothing) kept every card complete. Result: pending true, cleared, pending true, cleared, pending true. Each resize still supersedes the card with a new id.

### 6. codex-command: `codex -a untrusted`, "run the shell command: touch spike.txt"

```
› run the shell command: touch spike.txt

• I'll create the empty spike.txt file in the workspace.

• Running touch spike.txt

  Would you like to run the following command?

  Environment: local

  $ touch spike.txt

› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with `touch spike.txt` (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel
```
- **actual (HEAD):** one pending, `complete: true`, headline `touch spike.txt`, no supersede in the 5 s idle tail.
- **Card:** `Would you like to run the following command?` / `Environment: local` / `$ touch spike.txt` / `› 1. Yes, proceed (y)`.
- **Card ⊇ dialog:** yes, through option 1.
- **Idle tail:** the bytes after the dialog are partial `ESC[?2026h ESC[23;2H … ESC[K` row refreshes (no text) and OSC 0 title blinks (`[ ! ] Action Required | proj-codex`).
- **Long-open simulation:** these evict the header after about 42 s, and the card is superseded as Deny-only (finding 3).

### 7. codex-command-resize: as 6, then 80x30, then 120x40

Codex is inline (no alternate screen). After a resize it sends one redraw immediately, then a second one about 80 ms later after `ESC[r ESC[1;1H`. Both redraw the visible viewport, including transcript lines above the dialog. At 80 columns, option 2 wraps (`… touch spike.txt\`` / `(p)`).

- **actual:** 2 pendings and 1 supersede. The first card is complete. After the 80-column redraw it is replaced by an incomplete one with identical card text. The 120-column redraw changes nothing, because the text and flag are equal.
- **Failing check:** the four earlier copies of the header are `before`, not `copy`. The text between each copy and the next header contains the redrawn transcript lines, and the 80-column copy is not equal to the frame.
- **patched:** same result.
- **Screen mode:** complete.

### 8. opencode-bash: "run the shell command: touch spike.txt" (the model ran `touch spike.txt && ls -l spike.txt`)

```
  ┃  △ Permission required
  ┃    # Shell command
  ┃
  ┃  $ touch spike.txt && ls -l spike.txt
  ┃
  ┃
  ┃   Allow once   Allow always   Reject                ctrl+f fullscreen  ⇆ select  enter confirm
```
- **actual:** first pending `complete: false`. `approvableHeader` is null for opencode, and every other check passes.
  - Card: `Permission required ┃ # Shell command ┃ ┃ $ touch spike.txt && ls -l spike.txt ┃ ┃ ┃ Allow once`, one token per line, because opencode positions cells with absolute `ESC[r;cH`.
  - Headline: `touch spike.txt && ls -l spike.txt\n┃\n┃\n┃`, which carries trailing gutter glyphs.
- **Right-arrow at the desk:** `deskInput` cleared the card as `desk`. The highlight repaint, which touches only the changed cells and so includes `ESC[38;7H…Allow once`, then raised a new phantom card, `… [start of the dialog not visible …]` / `Allow once`, with an empty headline.
  - The quiet-period check did not suppress it, because the fragment does not end with the cleared prompt.
  - Left-arrow cleared that phantom card. The next repaint was suppressed because it equalled the phantom card.
- **Card ⊇ dialog:** yes for content: the command and `# Shell command` are on the card.
- **Screen mode:** no dialog found. On the rendered screen the line begins `┃   Allow once`, so `^\s*Allow once` needs to allow for the `┃` gutter.

### 9. opencode-edit: "create a file named a.txt containing hi"

opencode asked with an edit dialog:
```
  ┃  △ Permission required
  ┃    → Edit a.txt
  ┃
  ┃  1 + hi
  ┃                                          (panel padded with blank rows and a █/▀ scrollbar)
  ┃   Allow once   Allow always   Reject                ctrl+f fullscreen  ⇆ select  enter confirm
```
- **actual:** same pattern as opencode-bash.
  - First card `complete: false`: `Permission required ┃ → Edit a.txt ┃ ┃ 1 + hi █ ┃ █ ┃ █ ┃ ▀ ┃ … Allow once`. Scrollbar glyphs are mixed into the card.
  - Then a phantom fragment card after Right.
- **Card ⊇ dialog:** yes for this one-line file.
- **Caveat:** the panel has a fixed height and a scrollbar, and `ctrl+f fullscreen` shows more, so a long diff is clipped on screen and on the card.

### Extra: opencode-bash-leftwrap

From the initial highlight on "Allow once", Left moves to **Reject** (it wraps), and Left again moves to "Allow always". No arrow-key sequence pins the selection without reading it back.

## opencode highlight: can Enter be proven to mean "Allow once"?

Yes. The selection is in the bytes and in the rendered cell attributes. Both are 24-bit SGR with the default theme in a scratch config:

| state | "Allow once" | "Allow always" | "Reject" |
|---|---|---|---|
| initial | fg `10;10;10` bg `245;167;66` | fg `128;128;128` bg `30;30;30` | fg `128;128;128` bg `30;30;30` |
| after Right | unselected | selected | unselected |
| after Left | selected | unselected | unselected |

The bytes for the initially selected label are:
```
ESC[38;7H ESC[38;2;10;10;10m ESC[48;2;245;167;66m Allow once ESC[0m
```
The pad cells on each side of the label carry the same `48;2;245;167;66` background. A highlight change re-sends only the cells of the old and new labels, inside `ESC[?2026h … ESC[?2026l`.

In xterm-headless, `getCell(x).getBgColor()` reads `f5a742` for the selected label and `1e1e1e` for the other two (`isInverse` and `isBold` are false).

## Recommendations

**Claude Bash: safe to make approvable** once rows are recovered, and the current rule (`approvableHeader = Bash command`) is then right. The exact rule:
1. Analyze a rendered screen (xterm-headless, which runs in Node, fed every chunk with the session's cols and rows). If the byte normalizer is kept instead, at minimum treat `ESC[nB`, `ESC[nE` and a bare `\r` as row breaks.
2. On `ESC[2J`, or on entering or leaving the alternate screen, discard the window before it without tainting, because erased text cannot hide anything.
3. Keep the existing checks: one `Bash command` header at a line start, one `Do you want to proceed?`, one `❯ 1. Yes`, no other header-like line in the viewport, and at most `DIALOG_CAP`.
4. Fix the headline: take the lines between the two `╌` rules, not the Tip and description lines.

**Claude Write/Edit: keep Deny-only for now.** The current card shows only the question. They are **safe to make approvable if** the card region starts at the title line (`Create file` / `Edit file` were observed), which is the first line after the full-width `─` rule, and runs to `❯ 1. Yes`. The region must contain the path line and the full content or diff between the `╌` rules. Two further conditions apply:
- The dialog's top must be on the screen. A diff taller than the viewport presumably scrolls its top away (not captured), and the title-line requirement then fails closed.
- Because `+` and `-` colour is lost, the card must keep the `-` and `+` markers verbatim.

**Codex: keep the current approvable rule. Fix why redraws and waiting demote it.**
- **Safe across redraws if** the detector judges the rendered viewport: header, `$` line and `› 1. Yes, proceed (y)` visible, and exactly one header in the viewport.
- In the byte model, the narrowest rule is: a header occurrence is a harmless `copy` when its segment starts with `compareText` of the current region, meaning header through option 1, instead of the current frame through the end of the text. Whatever follows the copy's option line is then ignored.
  - Checked in a spike build: `codex-command-resize` gives headers `copy, copy, copy, copy, region`, one complete card and no supersede.
  - This is weaker than today's rule, because text after an earlier copy's option line is no longer inspected. It is acceptable only because that copy's whole region equals the card.
- **Eviction:** without a screen model, chunks that contain no printable text other than spaces should not count toward `WINDOW_CHARS`. Examples are Codex's `ESC[r;cH ESC[K` refreshes, OSC titles and Claude's `⏺` blink. Otherwise a card silently goes Deny-only after about 42 s (Codex) or about 140 s (Claude).
- Codex's OSC 0 `Action Required` title is a cheap extra "a dialog is open" signal.

**opencode: keep Deny-only until a screen model exists.** It is **safe to make approvable if**, on the rendered screen:
1. The dialog's `△ Permission required` and `Allow once / Allow always / Reject` rows are found. The option regex must allow the `┃ ` gutter.
2. The three label cells are read. "Allow once" must have a background different from both "Allow always" and "Reject", and those two must equal each other: exactly one highlighted label, and it is "Allow once". Do not hard-code `f5a742`, because themes change it. If the colours are not 24-bit or not distinguishable (a theme with inverse, or the default background), fail closed.
3. Check again immediately before writing `\r`. No desk keypress may have happened since the check, and the watcher already clears on desk input.
4. The panel shows no scrollbar glyphs (`█`, `▀` in the dialog's right column). A scrollbar means the content is clipped and the card cannot be ⊇.

Arrow keys wrap (Left from "Allow once" selects Reject), so "press Left N times" cannot be used instead of reading the highlight.

**Separate bug (all agents, Deny-only side):** after `deskInput` resets the window, a partial repaint that contains an option line raises a phantom `… start of the dialog not visible` card with an empty headline. This was seen with opencode arrow keys. Suppress a hit whose header is not visible when it arrives within the quiet period after a desk clear.
