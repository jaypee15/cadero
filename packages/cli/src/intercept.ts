export type AgentName = "claude" | "opencode" | "codex";

/** Prompts that are not one of the agents' permission dialogs. */
interface PatternDefinition {
  pattern: RegExp;
  /**
   * The keystrokes that accept this prompt, when it differs from the default
   * approval string. Selection dialogs accept the preselected option with
   * Enter; text prompts take "y\r".
   */
  approveInput?: string;
}

const CLAUDE_PATTERNS: PatternDefinition[] = [
  // Text-style confirmations ("Do you want to proceed? [y/N]") take "y\r".
  { pattern: /Do you want to (make|proceed|run|execute|create|edit|write|delete)[^\n?]*\?[^\n]*\[(y\/N|Y\/n|yes\/no)\]\s*$/i },
  { pattern: /\[(y\/N|Y\/n|yes\/no)\]\s*$/i },
  { pattern: /Press Enter to continue[^\n]*/i },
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
];

const CODEX_PATTERNS: PatternDefinition[] = [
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

/**
 * The shape of each agent's permission dialog (spike 2026-10-12). Every regex
 * is tested against ONE screen line, so text the model prints cannot stand in
 * for a dialog part from the middle of a line.
 */
interface DialogShape {
  /** The dialog's first line. */
  header: RegExp;
  /** The line asking the question (for some dialogs, the header itself). */
  question: RegExp;
  /** The preselected approve option; the dialog ends at its last occurrence. */
  option: RegExp;
  /** Any text that looks like a header, even mid-line: counted, never trusted. */
  headerLike: RegExp;
  /** Writes option 1: Claude "1", Codex "y", opencode Enter on "Allow once". */
  approveInput: string;
  /** Without a header, a line ending in "?" must sit this close above the option. */
  questionWithin?: number;
  /**
   * The only header whose dialog may be complete (approvable from the phone),
   * or null when none may be. A region must show everything Approve accepts:
   * Claude's file dialogs draw the path, content and diff above the "Do you
   * want to create/edit…?" line, outside the region; opencode's Approve is
   * Enter on whichever option is highlighted, and the highlight is colour
   * only. Both stay Deny-only until a real capture proves otherwise.
   */
  approvableHeader: RegExp | null;
}

const DIALOGS: Record<AgentName, DialogShape> = {
  claude: {
    header: /^\s*(?:⏺\s*)?Bash command\s*$|^\s*Do you want to (?:create|edit|write|delete|make)\b.*\?\s*$/,
    question: /^\s*Do you want to (?:proceed|create|edit|write|delete|make)\b.*\?\s*$/,
    option: /^\s*[❯›]?\s*1\.\s*Yes/,
    headerLike: /Bash\s*command|Do\s+you\s+want\s+to\s+(?:create|edit|write|delete|make)\b/i,
    approveInput: "1",
    questionWithin: 6,
    approvableHeader: /^\s*(?:⏺\s*)?Bash command\s*$/,
  },
  codex: {
    header: /^\s*Would you like to run the following command\?/,
    question: /^\s*Would you like to run the following command\?/,
    option: /^\s*[❯›]?\s*1\.\s*Yes, proceed/,
    headerLike: /Would\s+you\s+like\s+to\s+run\s+the\s+following\s+command/i,
    approveInput: "y",
    approvableHeader: /^\s*Would you like to run the following command\?/,
  },
  opencode: {
    header: /^\s*(?:△\s*)?Permission required/,
    question: /^\s*(?:△\s*)?Permission required/,
    option: /^\s*Allow once/,
    headerLike: /Permission\s+required/i,
    approveInput: "\r",
    approvableHeader: null,
  },
};

export interface InterceptHit {
  prompt: string;
  /** Best-effort headline of the command. Never authoritative: show `dialog`. */
  command: string;
  /**
   * The on-screen dialog, header through its last option line. When it is
   * not provably whole, it is the best region found, with any cut marked.
   */
  dialog: string;
  /**
   * True only when the whole dialog is provably on the card: its header was
   * found at a line start, the region holds exactly one header, question and
   * option line, nothing header-like sits elsewhere in the text (apart from
   * exact redraws), it fits the card, and its header is one whose dialog
   * shows everything Approve accepts (DialogShape.approvableHeader: Claude's
   * Bash dialog, Codex's command dialog). Only a complete dialog may be
   * approved remotely.
   */
  complete: boolean;
  /** Keystrokes that accept this prompt (defaults to the approval string). */
  approveInput?: string;
}

export const DIALOG_CAP = 2000;
const COMMAND_CAP = 500;

function cutMarker(hidden: number): string {
  return `\n… [${hidden} more characters not shown — check your desk or the Terminal tab]`;
}

/** Fits `text` into `cap` characters; a cut always says how much is missing. */
function capWithMarker(text: string, cap: number): string {
  if (text.length <= cap) return text;
  // The marker's length depends on the count it reports.
  let keep = cap - cutMarker(text.length).length;
  keep = cap - cutMarker(text.length - keep).length;
  return text.slice(0, keep) + cutMarker(text.length - keep);
}

const START_NOT_VISIBLE = "… [start of the dialog not visible — check your desk or the Terminal tab]\n";

function cardText(value: string): string {
  const text = value
    .split("\n")
    // Runs of blanks collapse so padding cannot push the tail out of view.
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  if (text.length <= COMMAND_CAP) return text;
  const marker = (n: number) => `… [${n} more characters]`;
  let keep = COMMAND_CAP - marker(text.length).length;
  keep = COMMAND_CAP - marker(text.length - keep).length;
  return text.slice(0, keep) + marker(text.length - keep);
}

/**
 * TUIs (claude uses Ink) position every word with absolute cursor moves
 * ("Quick\x1b[8Gsafety\x1b[15Gcheck:…"), so detection runs on a normalized
 * view: cursor positioning starts a new screen row, other cursor movements
 * become the spaces they visually imply, other escapes are dropped.
 */
export function normalizeScreen(text: string): string {
  return (
    text
      .replace(/\x1b\[[0-9;]*[Hf]/g, "\n")
      .replace(/\x1b\[[0-9;]*[ABCDG]/g, " ")
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
      .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
      .replace(/\r\n/g, "\n")
      // Invisible and look-alike blanks must not hide or reshape text.
      .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
      .replace(/[\u2028\u2029]/g, "\n")
      .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ")
  );
}

/** Lines with blank runs collapsed, trailing spaces trimmed, blank lines dropped. */
function regionText(lines: string[]): string {
  return lines
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** Comparison form for redraw copies: indentation and blank lines ignored. */
function compareText(lines: string[]): string {
  return lines
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/** Separators a TUI draws between frames (box rules); nothing shell-meaningful. */
const FRAME_FILLER = /^[\s\u2500-\u257F]*$/;

export type HeaderKind = "region" | "copy" | "inside" | "before" | "after";

/** A line holding header-like text, by where it sits relative to the dialog. */
export interface HeaderLine {
  /** Offset of the line's start in the normalized text. */
  offset: number;
  /**
   * "region": the dialog's own header. "copy": the start of an exact earlier
   * redraw of the dialog. "inside": another header-like line within the
   * dialog. "before": an unexplained one earlier. "after": one after the
   * dialog's option line (or anywhere, when there is no option line).
   */
  kind: HeaderKind;
}

export interface DialogAnalysis {
  /** Undefined when no dialog option line is on screen. */
  dialog?: {
    text: string;
    command: string;
    complete: boolean;
    approveInput: string;
    /** Normalized offset just past the option line. */
    end: number;
  };
  headers: HeaderLine[];
}

/**
 * Finds the agent's permission dialog: the LAST option line, then back to the
 * nearest header at a line start. `trimmed` says older text was cut off the
 * front, so a header on the first line may itself be a fragment.
 */
export function analyzeDialog(agent: AgentName, normalized: string, trimmed = false): DialogAnalysis {
  const shape = DIALOGS[agent];
  const rawLines = normalized.split("\n");
  const lines = rawLines.map((line) => line.replace(/[ \t]+/g, " "));
  const offsets: number[] = [];
  let at = 0;
  for (const line of rawLines) {
    offsets.push(at);
    at += line.length + 1;
  }
  const headerLike = (i: number) => shape.header.test(lines[i]!) || shape.headerLike.test(lines[i]!);
  const looseHeaders: number[] = [];
  for (let i = 0; i < lines.length; i += 1) if (headerLike(i)) looseHeaders.push(i);

  let option = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (shape.option.test(lines[i]!)) {
      option = i;
      break;
    }
  }
  if (option < 0) return { headers: looseHeaders.map((i) => ({ offset: offsets[i]!, kind: "after" as const })) };

  let header = -1;
  for (let i = option - 1; i >= 0; i -= 1) {
    if (shape.header.test(lines[i]!)) {
      header = i;
      break;
    }
  }

  const end = offsets[option]! + rawLines[option]!.length;
  if (header < 0) {
    // No header: a dialog whose start is gone (or prose with an option-like
    // line). Claude's generic "1. Yes" needs a question right above it.
    if (shape.questionWithin !== undefined) {
      const from = Math.max(0, option - shape.questionWithin);
      if (!lines.slice(from, option).some((line) => /\?\s*$/.test(line))) {
        return { headers: looseHeaders.map((i) => ({ offset: offsets[i]!, kind: "after" as const })) };
      }
    }
    const from = Math.max(0, option - 15);
    const region = rawLines.slice(from, option + 1);
    // The start is already missing, so keep the end (question and options).
    const body = regionText(region).slice(-(DIALOG_CAP - START_NOT_VISIBLE.length));
    return {
      dialog: {
        text: START_NOT_VISIBLE + body,
        command: commandOf(agent, lines.slice(from, option + 1), -1),
        complete: false,
        approveInput: shape.approveInput,
        end,
      },
      headers: looseHeaders.map((i) => ({ offset: offsets[i]!, kind: i > option ? ("after" as const) : ("before" as const) })),
    };
  }

  const region = rawLines.slice(header, option + 1);
  const text = regionText(region);
  const frame = compareText(rawLines.slice(header));
  const headers: HeaderLine[] = looseHeaders.map((i, n) => {
    if (i === header) return { offset: offsets[i]!, kind: "region" };
    if (i > option) return { offset: offsets[i]!, kind: "after" };
    if (i > header) return { offset: offsets[i]!, kind: "inside" };
    // An exact earlier redraw of the whole frame (separated only by box
    // rules) hides nothing: everything in it is also on the card.
    const next = looseHeaders[n + 1]!;
    const segment = compareText(rawLines.slice(i, next));
    const isCopy = segment.startsWith(frame) && FRAME_FILLER.test(segment.slice(frame.length));
    return { offset: offsets[i]!, kind: isCopy ? "copy" : "before" };
  });

  const count = (re: RegExp) => region.filter((line) => re.test(line.replace(/[ \t]+/g, " "))).length;
  const complete =
    shape.approvableHeader !== null &&
    shape.approvableHeader.test(lines[header]!) &&
    // A first line of a trimmed window may be the tail of a longer line.
    !(trimmed && header === 0) &&
    count(shape.header) + headers.filter((h) => h.kind === "inside").length === 1 &&
    count(shape.question) === 1 &&
    count(shape.option) === 1 &&
    headers.every((h) => h.kind === "region" || h.kind === "copy") &&
    text.length <= DIALOG_CAP;

  return {
    dialog: {
      text: complete ? text : capWithMarker(text, DIALOG_CAP),
      command: commandOf(agent, lines.slice(header, option + 1), 0),
      complete,
      approveInput: shape.approveInput,
      end,
    },
    headers,
  };
}

/**
 * A headline for the card, from the dialog region only. `header` is the
 * header's index in `region` (-1 when the header is not visible).
 */
function commandOf(agent: AgentName, region: string[], header: number): string {
  const body = region.slice(header + 1, -1);
  if (agent === "claude") {
    if (header >= 0 && !/Bash command/.test(region[header]!)) return cardText(region[header]!);
    // The Bash dialog: every line between the header and the LAST question,
    // so a planted question cannot end the headline early.
    let question = -1;
    body.forEach((line, i) => {
      if (DIALOGS.claude.question.test(line)) question = i;
    });
    const text = cardText((question >= 0 ? body.slice(0, question) : body).join("\n"));
    return text || cardText(region[Math.max(header, 0)]!);
  }
  // Codex and opencode print the command on a "$ " line (an Environment line
  // may sit before it); wrapped lines follow it.
  const dollar = body.findIndex((line) => /^\s*\$\s/.test(line));
  const lines = dollar >= 0 ? [body[dollar]!.replace(/^\s*\$\s+/, ""), ...body.slice(dollar + 1)] : body;
  return cardText(lines.join("\n")) || cardText(region[Math.max(header, 0)]!);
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
  /** Index just past the matched prompt within the normalized text. */
  end: number;
}

export interface InterceptOptions {
  /** Older text was cut off the front of `text`. */
  trimmed?: boolean;
}

export function findIntercept(agent: AgentName, text: string, options: InterceptOptions = {}): InterceptMatch | null {
  const normalized = normalizeScreen(text);
  const { dialog } = analyzeDialog(agent, normalized, options.trimmed ?? false);
  if (dialog) {
    return {
      prompt: trim500(dialog.text),
      command: dialog.command,
      dialog: dialog.text,
      complete: dialog.complete,
      approveInput: dialog.approveInput,
      end: dialog.end,
    };
  }
  // Other prompts (trust dialogs, text confirmations): the first matching
  // pattern in list order, at its last match. Never approvable remotely.
  for (const def of AGENT_PATTERNS[agent]) {
    const global = new RegExp(def.pattern.source, def.pattern.flags.replace("g", "") + "g");
    let last: RegExpMatchArray | undefined;
    for (const m of normalized.matchAll(global)) last = m;
    if (!last || last.index === undefined) continue;
    const prompt = trim500(last[0]);
    const command = extractCommand(normalized, last.index) || prompt;
    return { prompt, command, dialog: prompt, complete: false, approveInput: def.approveInput, end: last.index + last[0].length };
  }
  return null;
}

export function detectIntercept(agent: AgentName, chunk: string): InterceptHit | null {
  const hit = findIntercept(agent, chunk);
  if (!hit) return null;
  return { prompt: hit.prompt, command: hit.command, dialog: hit.dialog, complete: hit.complete, approveInput: hit.approveInput };
}

export function isSafeCommand(command: string, safeCommands: string[]): boolean {
  const normalized = command.replace(/\s+/g, " ").trim();
  return safeCommands.some((safe) => safe.replace(/\s+/g, " ").trim() === normalized);
}
