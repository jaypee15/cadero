/**
 * Hand-written screens of menus Cadero raises no card for. They are not captures: the check they
 * exercise can only refuse a phone prompt, never approve, so an approximate layout is enough.
 * Rows end in CRLF because the fake agents print them with the PTY in raw mode.
 */
const screen = (rows: string[]): string => `\u001b[2J\u001b[H${rows.join("\r\n")}\r\n`;

export const BLOCKING_SCREENS: Record<string, string> = {
  "claude folder trust": screen([
    "─".repeat(120),
    " Do you trust the files in this folder?",
    "",
    " /Users/me/proj",
    "",
    " Claude Code may read, write, or execute files contained in this directory.",
    "",
    " ❯ 1. Yes, proceed",
    "   2. No, exit",
    "",
    " Enter to confirm · Esc to exit",
  ]),
  "codex directory trust": screen([
    "> You are running Codex in /Users/me/proj",
    "",
    "  Since this folder is version controlled, you may wish to allow Codex to work in this folder without asking for",
    "  approval.",
    "",
    "› 1. Yes, allow Codex to work in this folder without asking for approval",
    "  2. No, ask me to approve edits and commands",
    "",
    "  Press enter to continue",
  ]),
  // No footer: the highlighted option followed by another is enough.
  "plan-mode exit menu": screen([
    " Ready to code?",
    "",
    " Would you like to proceed?",
    "",
    " ❯ 1. Yes, and auto-accept edits",
    "   2. Yes, and manually approve edits",
    "   3. No, keep planning",
  ]),
  "press enter to continue": screen(["  Update installed.", "", "  Press Enter to continue…"]),
};

/** An idle prompt under model prose that holds a numbered list: no menu, so a prompt is typed. */
export const IDLE_WITH_LIST = screen([
  "⏺ Here is the plan:",
  "  1. Read the config",
  "  2. Fix the bug",
  "  3. Add a test",
  "",
  "─".repeat(120),
  "❯ ",
  "─".repeat(120),
  "  ? for shortcuts",
]);
