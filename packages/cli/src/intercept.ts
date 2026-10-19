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
   * Dialog patterns (anchored on the dialog's own option line) compete by
   * position: the one ending last in the text wins, so a printed fake or an
   * earlier dialog never shadows the one on screen now.
   */
  dialog?: boolean;
}

const CLAUDE_PATTERNS: PatternDefinition[] = [
  {
    // The Bash dialog: header, command lines, description, the question, then
    // its "1. Yes" option. The command shown on the card is everything between
    // the header and the question, so nothing is silently dropped. The tempered
    // dot keeps the match on the LAST header before the question.
    pattern:
      /Bash command[ \t]*\n(?:(?!Bash command)[\s\S]){0,2000}?Do you want to proceed\?[^\n]*\n(?:(?!Bash command)[\s\S]){0,300}?^[ \t]*[❯›>]?[ \t]*1\.[ \t]*Yes/im,
    commandPattern: /Bash command[ \t]*\n([\s\S]*?)\n[ \t]*Do you want to proceed\?/i,
    approveInput: "1",
    dialog: true,
  },
  // File dialogs ("Do you want to create a.txt?"). The option line must start
  // a line so prose with the same words is not mistaken for a dialog. "1"
  // selects option 1 "Yes" directly (spike 2026-10-12), unlike Enter, which
  // follows a highlight that could have moved.
  {
    pattern: /Do you want to (make|proceed|run|execute|create|edit|write|delete)[^\n?]*\?[^\n]*\n[\s\S]{0,300}?^[ \t]*[❯›>]?[ \t]*1\.[ \t]*Yes/im,
    approveInput: "1",
    dialog: true,
  },
  // Text-style confirmations ("Do you want to proceed? [y/N]") take "y\r".
  { pattern: /Do you want to (make|proceed|run|execute|create|edit|write|delete)[^\n?]*\?[^\n]*\[(y\/N|Y\/n|yes\/no)\]\s*$/i },
  { pattern: /\[(y\/N|Y\/n|yes\/no)\]\s*$/i },
  { pattern: /Press Enter to continue[^\n]*/i },
  { pattern: /\bAllow[^\n?]*\?[^\n]*\n[\s\S]{0,300}?^[ \t]*[❯›>]?[ \t]*1\.[ \t]*Yes/im, approveInput: "1", dialog: true },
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
    pattern: /Permission required(?:(?!Permission required)[\s\S]){0,400}?^[ \t]*[^\w\s]?[ \t]*Allow once/im,
    commandPattern: /^[ \t]*\$[ \t]+([^\n]+)/m,
    approveInput: "\r",
    dialog: true,
  },
];

const CODEX_PATTERNS: PatternDefinition[] = [
  {
    // Codex's command approval (spike 2026-10-12, 0.148.0): "Would you like to
    // run the following command?" … "$ <cmd>" … "› 1. Yes, proceed (y)".
    // "y" approves once; Esc declines. The command is the "$" line right after
    // the question (an Environment line may sit between), with any wrapped
    // continuation lines up to the blank line or the option.
    pattern:
      /Would you like to run the following command\?(?:(?!Would you like to run)[\s\S]){0,1500}?^[ \t]*[›>]?[ \t]*1\.[ \t]*Yes, proceed/im,
    commandPattern:
      /\?[^\n]*\n(?:[ \t]*Environment:[^\n]*\n|[ \t]*\n)*[ \t]*\$[ \t]+([\s\S]*?)\n(?:[ \t]*\n|[ \t]*[›>]?[ \t]*1\.)/,
    approveInput: "y",
    dialog: true,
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
  /** Best-effort headline of the command. Never authoritative: show `dialog`. */
  command: string;
  /**
   * The whole on-screen dialog (header through the last option line), so text
   * planted inside a command cannot make the card say something else.
   */
  dialog: string;
  /** Keystrokes that accept this prompt (defaults to the approval string). */
  approveInput?: string;
}

function trim500(value: string): string {
  return value.trim().slice(0, 500);
}

const DIALOG_CAP = 2000;

/** Where each agent's dialog starts and which line ends it. */
const DIALOG_REGION: Record<AgentName, { header: RegExp; option: RegExp }> = {
  claude: {
    header: /Bash command|Do you want to (?:make|proceed|run|execute|create|edit|write|delete)|\bAllow[^\n?]*\?/i,
    option: /^[ \t]*[❯›>]?[ \t]*1\.[ \t]*Yes[^\n]*/im,
  },
  codex: {
    header: /Would you like to run the following command\?/i,
    option: /^[ \t]*[›>]?[ \t]*1\.[ \t]*Yes, proceed[^\n]*/im,
  },
  opencode: {
    header: /Permission required/i,
    option: /^[ \t]*[^\w\s]?[ \t]*Allow once[^\n]*/im,
  },
};

/** The text from the earliest dialog header through the last option line. */
function dialogText(agent: AgentName, normalized: string, from: number): string | undefined {
  const { header, option } = DIALOG_REGION[agent];
  let lastEnd = -1;
  for (const m of normalized.matchAll(new RegExp(option.source, "gim"))) {
    lastEnd = m.index! + m[0].length;
  }
  if (lastEnd < from) return undefined;
  const head = normalized.slice(0, lastEnd);
  const start = head.search(header);
  if (start < 0) return undefined;
  const text = head
    .slice(start)
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return text.length > DIALOG_CAP ? `${text.slice(0, DIALOG_CAP - 1)}…` : text;
}

/** Lines trimmed; beyond 500 characters the cut is visible, never silent. */
function cardText(value: string): string {
  const text = value
    .split("\n")
    // Runs of blanks collapse so padding cannot push the tail out of view.
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return text.length > 500 ? `${text.slice(0, 497)}…` : text;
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
    // Absolute cursor positioning starts a new screen row.
    .replace(/\x1b\[[0-9;]*[Hf]/g, "\n")
    .replace(/\x1b\[[0-9;]*[ABCDG]/g, " ")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\r\n/g, "\n")
    // Invisible and look-alike blanks must not hide or reshape text.
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/[\u2028\u2029]/g, "\n")
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  // Each pattern contributes its LAST match. Option-anchored dialog patterns
  // compete by where they end (the newest wins; ties go to list order);
  // otherwise the first matching pattern in list order is used.
  const candidates: Array<{ def: PatternDefinition; match: RegExpMatchArray; end: number }> = [];
  for (const def of patterns) {
    const global = new RegExp(def.pattern.source, def.pattern.flags.replace("g", "") + "g");
    let last: RegExpMatchArray | undefined;
    for (const m of normalized.matchAll(global)) last = m;
    if (last && last.index !== undefined) candidates.push({ def, match: last, end: last.index + last[0].length });
  }
  let best: (typeof candidates)[number] | undefined;
  for (const c of candidates.filter((c) => c.def.dialog)) {
    if (!best || c.end > best.end) best = c;
  }
  best ??= candidates[0];
  if (!best) return null;
  const { def, match } = best;
  const prompt = trim500(match[0]);
  // Extract from the UNTRUNCATED match so a long command cannot hide its tail.
  const extracted = def.commandPattern ? match[0].match(def.commandPattern)?.[1] : undefined;
  const fromPattern = extracted ? cardText(extracted) : "";
  const command = fromPattern || extractCommand(normalized, match.index!) || prompt;
  const dialog = (def.dialog ? dialogText(agent, normalized, match.index!) : undefined) ?? prompt;
  return { prompt, command, dialog, approveInput: def.approveInput, end: best.end };
}

export function detectIntercept(
  agent: AgentName,
  chunk: string,
): InterceptHit | null {
  const hit = findIntercept(agent, chunk);
  if (!hit) return null;
  return { prompt: hit.prompt, command: hit.command, dialog: hit.dialog, approveInput: hit.approveInput };
}

export function isSafeCommand(command: string, safeCommands: string[]): boolean {
  const normalized = command.replace(/\s+/g, " ").trim();
  return safeCommands.some((safe) => safe.replace(/\s+/g, " ").trim() === normalized);
}
