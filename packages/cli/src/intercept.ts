export type AgentName = "claude" | "opencode" | "codex";

interface PatternDefinition {
  pattern: RegExp;
  /**
   * The keystrokes that accept this prompt, when it differs from the default
   * approval string. Selection dialogs accept the preselected option with
   * Enter; text prompts take "y\r".
   */
  approveInput?: string;
  /**
   * Extracts the actionable command from the matched dialog text (the match
   * may span multiple lines for multi-line dialogs). Without one, the line
   * before the match is used.
   */
  commandPattern?: RegExp;
  /**
   * True only for patterns whose structure pins the command region to exactly
   * one line of the dialog. Only exact hits may ever be auto-approved from a
   * safe list: anything looser could be hiding a second command line.
   */
  exact?: boolean;
}

const CLAUDE_PATTERNS: PatternDefinition[] = [
  {
    // The Bash dialog: header, ONE command line, ONE description line, the
    // question, then its "1. Yes" option. Any other shape (a multi-line or
    // wrapped command) fails to match here and falls to the loose pattern
    // below, which never auto-approves.
    pattern:
      /Bash command[ \t]*\n(?:[ \t]*\n)*[ \t]*\S[^\n]*\n[ \t]*\S[^\n]*\n(?:[ \t]*\n)*[ \t]*Do you want to proceed\?[^\n]*\n(?:[ \t]*\n)*[^\n]*\b1\.\s*Yes/i,
    commandPattern: /Bash command\s+([^\n]+)/i,
    approveInput: "1",
    exact: true,
  },
  // Bash and file dialogs ("Do you want to create a.txt?"). The option line is
  // required so prose with the same words is not mistaken for a dialog. "1"
  // selects option 1 "Yes" directly (spike 2026-10-12), unlike Enter, which
  // follows a highlight that could have moved.
  {
    pattern: /Do you want to (make|proceed|run|execute|create|edit|write|delete)[^\n?]*\?[^\n]*[\s\S]{0,300}?\b1\.\s*Yes/i,
    approveInput: "1",
  },
  // Text-style confirmations ("Do you want to proceed? [y/N]") take "y\r".
  { pattern: /Do you want to (make|proceed|run|execute|create|edit|write|delete)[^\n?]*\?[^\n]*\[(y\/N|Y\/n|yes\/no)\]\s*$/i },
  { pattern: /\[(y\/N|Y\/n|yes\/no)\]\s*$/i },
  { pattern: /Press Enter to continue[^\n]*/i },
  { pattern: /\bAllow[^\n?]*\?[^\n]*[\s\S]{0,300}?\b1\.\s*Yes/i, approveInput: "1" },
  {
    // Claude Code's first-run workspace trust dialog is a selection list with
    // "❯ No, exit" preselected. Approval is arrow-down (to "Yes, I trust this
    // folder") then Enter, written as two keystrokes — TUIs drop input that
    // arrives in the same buffer as the arrow they redraw after.
    pattern: /Quick safety check:[^\n]*/i,
    approveInput: "\u001b[B|\r",
  },
  {
    pattern: /Is this a project you created or one you trust\?[^\n]*/i,
    approveInput: "\u001b[B|\r",
  },
];

const OPENCODE_PATTERNS: PatternDefinition[] = [
  { pattern: /waiting for (your )?input[^\n]*/i },
  { pattern: /\[Y\/n\][^\n]*/i },
  {
    // opencode's permission dialog (probe-verified 1.18.31 with
    // "permission": {"bash": "ask"}): "Permission required · Shell command ·
    // $ <cmd>" with Allow once (preselected, white) / Allow always / Reject
    // and "enter = confirm" — Enter accepts "Allow once". The command is
    // extracted from the dialog's "$ <cmd>" line.
    pattern: /Permission required[\s\S]{0,400}Allow once/i,
    commandPattern: /\$\s+([^\n]+)/,
    approveInput: "\r",
  },
];

const CODEX_PATTERNS: PatternDefinition[] = [
  {
    // Codex's command approval (spike 2026-10-12, 0.148.0): "Would you like to
    // run the following command?" … "$ <cmd>" … "› 1. Yes, proceed (y)".
    // "y" approves once; Esc declines. Exact form: the "$ <cmd>" line is the
    // only line between the question (and an optional Environment line) and
    // the option, so a wrapped command is not exact.
    pattern:
      /Would you like to run the following command\?[^\n]*\n(?:[ \t]*(?:Environment:[^\n]*)?\n)*[ \t]*\$[ \t]+[^\n]+\n(?:[ \t]*\n)*[ \t]*[›>]?\s*1\.\s*Yes, proceed/i,
    commandPattern: /\$\s+([^\n]+)/,
    approveInput: "y",
    exact: true,
  },
  {
    pattern: /Would you like to run the following command\?[\s\S]{0,400}?Yes, proceed/i,
    commandPattern: /\$\s+([^\n]+)/,
    approveInput: "y",
  },
  {
    // Codex's first-run directory trust dialog (probe-verified 0.148.0):
    // "› 1. Yes, continue  2. No, quit  Press enter to continue" — Yes is
    // preselected, so a bare Enter accepts.
    pattern: /Do you trust the contents of this directory\?[^\n]*/i,
    approveInput: "\r",
  },
  { pattern: /Press enter to continue[^\n]*/i, approveInput: "\r" },
];

const AGENT_PATTERNS: Record<AgentName, PatternDefinition[]> = {
  claude: CLAUDE_PATTERNS,
  opencode: OPENCODE_PATTERNS,
  codex: CODEX_PATTERNS,
};

export interface InterceptHit {
  prompt: string;
  command: string;
  /** Keystrokes that accept this prompt (defaults to the approval string). */
  approveInput?: string;
  /** The command was pinned to a single dialog line: the only hits a safe list may auto-approve. */
  exact?: boolean;
}

function trim500(value: string): string {
  return value.trim().slice(0, 500);
}

function extractCommand(chunk: string, promptStartIndex: number): string {
  const before = chunk.slice(0, promptStartIndex);
  const lines = before.split("\n").map((line) => line.replace(/\u001b\[[0-9;]*m/g, "").trim());
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].length > 0) return trim500(lines[i]);
  }
  return "";
}

export interface InterceptMatch extends InterceptHit {
  /** Index just past the matched prompt within the scanned text. */
  end: number;
}

export function findIntercept(
  agent: AgentName,
  text: string,
): InterceptMatch | null {
  const patterns = AGENT_PATTERNS[agent];
  // TUIs (claude uses Ink) position every word with absolute cursor moves
  // ("Quick\x1b[8Gsafety\x1b[15Gcheck:…"), so detection runs on a normalized
  // view: cursor movements become the spaces they visually imply, other
  // escapes are dropped.
  const normalized = text
    .replace(/\x1b\[[0-9;]*[ABCDG]/g, " ")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\r\n/g, "\n");
  // Each pattern contributes its LAST match (the dialog on screen now, not an
  // earlier one still in the window). Patterns win in list order, except that
  // an exact pattern is skipped when another pattern matched later in the
  // text: that later text may be a newer, differently shaped dialog.
  const candidates: Array<{ def: PatternDefinition; match: RegExpMatchArray; end: number }> = [];
  for (const def of patterns) {
    const global = new RegExp(def.pattern.source, def.pattern.flags.replace("g", "") + "g");
    let last: RegExpMatchArray | undefined;
    for (const m of normalized.matchAll(global)) last = m;
    if (last && last.index !== undefined) candidates.push({ def, match: last, end: last.index + last[0].length });
  }
  const best = candidates.find((c) => !c.def.exact || !candidates.some((o) => o.end > c.end));
  if (!best) return null;
  const { def, match } = best;
  const prompt = trim500(match[0]);
  const extracted = def.commandPattern ? prompt.match(def.commandPattern)?.[1] : undefined;
  const fromPattern = trim500(extracted ?? "");
  const command = fromPattern || extractCommand(normalized, match.index!) || prompt;
  return {
    prompt,
    command,
    approveInput: def.approveInput,
    exact: def.exact === true && fromPattern.length > 0,
    end: best.end,
  };
}

export function detectIntercept(
  agent: AgentName,
  chunk: string,
): InterceptHit | null {
  const hit = findIntercept(agent, chunk);
  if (!hit) return null;
  return { prompt: hit.prompt, command: hit.command, approveInput: hit.approveInput, exact: hit.exact };
}

export function isSafeCommand(command: string, safeCommands: string[]): boolean {
  const normalized = command.replace(/\s+/g, " ").trim();
  return safeCommands.some((safe) => safe.replace(/\s+/g, " ").trim() === normalized);
}
