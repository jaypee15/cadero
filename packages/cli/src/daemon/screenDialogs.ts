import type { AgentName } from "../agents.js";
import type { ScreenSnapshot } from "./screen.js";

/** The card text's cap (APPROVAL_PENDING.prompt). A longer dialog is never approvable. */
export const DIALOG_CAP = 2000;
/** APPROVAL_PENDING.command's cap. */
const HEADLINE_CAP = 500;

export type ScreenDialogKind = "claude-bash" | "claude-file" | "codex-command" | "opencode-permission";

/** A permission dialog as it is rendered on the session's screen right now. */
export interface ScreenDialog {
  agent: AgentName;
  kind: ScreenDialogKind;
  /** The dialog's rows from its header through the approve option row, as the user sees them. */
  card: string;
  /** Best-effort summary (the command or file). Never authoritative: the card is. */
  headline: string;
  /** Keys that choose the dialog's approve option. */
  approveKey: string;
  /** True only when every rule for this dialog holds: the phone may offer Approve. */
  complete: boolean;
  /** Why the dialog is not complete; empty when it is. */
  reasons: string[];
}

const REASON = {
  headerHidden: "dialog header not on screen",
  shape: "dialog does not have its expected shape",
  headers: "more than one dialog header on screen",
  questions: "more than one question on screen",
  options: "more than one approve option on screen",
  optionBelow: "unexpected option row below the dialog",
  selectionMoved: "selection moved",
  notAllowOnce: "selection not on Allow once",
  unknownKind: "unrecognised permission kind",
  highlightUnreadable: "highlight not readable",
  unknownWidth: "option row has characters of unknown width",
  scrolls: "panel scrolls; content may be hidden",
  truncated: "content truncated on screen",
  tooLong: "dialog too long for the card",
} as const;

const START_NOT_VISIBLE = "… [start of the dialog not visible — check your desk or the Terminal tab]";
const CUT = "… [start of the dialog cut — check your desk or the Terminal tab]";

/**
 * A scrollbar is drawn as block glyphs in a panel's right column. The thumb can sit right after
 * text that runs up to it, so any block glyph ending a row counts, whatever precedes it.
 */
const SCROLLBAR_TAIL = /[█▀▄▐▌]+$/;
/** opencode draws its panels behind a `┃` gutter; Claude draws multi-line commands behind `│`. */
const LEADING_GUTTER = /^(\s*)[┃│]/;
const RULE = /^[─╌━]+$/;
/**
 * Content the agent did not draw: Claude collapses long output as "… +N lines (ctrl+o to expand)",
 * and claude-edit shows its file dialog for a frame with a bare "…" where the diff will go.
 */
const TRUNCATION_MARKER = /^…|…\s*\+\d+\s+lines?\b|ctrl\+o to expand/i;
/** Any "1. Yes…" row, whatever bullet or highlight precedes it. Counted, never trusted. */
const OPTION_ONE_LIKE = /^[^\p{L}\p{N}]*1\.\s*yes\b/iu;

interface Row {
  /** The row as rendered, right-trimmed. */
  raw: string;
  /** For the card: gutter glyph blanked, trailing scrollbar removed, rules emptied. Indentation kept. */
  card: string;
  /** For matching: `card` trimmed. */
  text: string;
  /** A box rule (─ ╌ ━), drawn by the agent as a separator. */
  rule: boolean;
  scrollbar: boolean;
}

function readRow(raw: string): Row {
  let body = raw;
  const bar = SCROLLBAR_TAIL.exec(body);
  if (bar) body = body.slice(0, bar.index);
  // Blank the gutter glyph instead of deleting it so the rows behind it keep their alignment.
  body = body.replace(LEADING_GUTTER, (_m, ws: string) => `${ws} `).trimEnd();
  const rule = RULE.test(body.trim());
  const card = rule ? "" : body;
  return { raw, card, text: card.trim(), rule, scrollbar: bar !== null };
}

function rowsMatching(rows: Row[], re: RegExp): number[] {
  const hits: number[] = [];
  rows.forEach((row, i) => {
    if (re.test(row.text)) hits.push(i);
  });
  return hits;
}

/**
 * The bottom-most real (`strict`) approve option row, or -1, and whether a row that only looks
 * like one (`like`) sits below it. Such a row makes the dialog Deny-only rather than hiding it:
 * the desk still shows a dialog, and a wrapped option or model text can look like an option.
 * Rows above the chosen one are never the dialog's option; a look-alike there is a duplicate.
 * A look-alike that heads a highlighted selection menu is the agent's own menu (folder trust,
 * plan exit…) under model text imitating a dialog: no option is returned, so no card is raised,
 * and selectionOnScreen still holds phone prompts back.
 */
function bottomOption(rows: Row[], like: RegExp, strict: RegExp): { option: number; reasons: string[] } {
  const menuRows = rows.map((row) => selectionRow(row.raw));
  let below = false;
  for (let r = rows.length - 1; r >= 0; r--) {
    if (strict.test(rows[r].text)) return { option: r, reasons: below ? [REASON.optionBelow] : [] };
    if (like.test(rows[r].text)) {
      if (menuAt(menuRows, r)) return { option: -1, reasons: [] };
      below = true;
    }
  }
  return { option: -1, reasons: [] };
}

function nearestAbove(rows: Row[], from: number, re: RegExp): number | null {
  for (let r = from - 1; r >= 0; r--) if (re.test(rows[r].text)) return r;
  return null;
}

/**
 * Text the model prints can imitate any part of a dialog, and a duplicate makes it ambiguous
 * which rows are the agent's. The whole viewport is checked, not just the dialog's region.
 */
function duplicateReasons(rows: Row[], header: RegExp, question: RegExp | null, option: RegExp): string[] {
  const reasons: string[] = [];
  if (rowsMatching(rows, header).length > 1) reasons.push(REASON.headers);
  if (question && rowsMatching(rows, question).length > 1) reasons.push(REASON.questions);
  if (rowsMatching(rows, option).length > 1) reasons.push(REASON.options);
  return reasons;
}

function leadingSpaces(line: string): number {
  return line.length - line.trimStart().length;
}

/** Removes the indentation common to the non-empty lines, keeping their relative indentation. */
function dedent(lines: string[]): string[] {
  const filled = lines.filter((l) => l !== "");
  if (filled.length === 0) return lines;
  const indent = Math.min(...filled.map(leadingSpaces));
  return lines.map((l) => l.slice(indent));
}

/** Drops leading and trailing blank lines and collapses blank runs: blank rows cannot hide anything. */
function tidy(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (line === "" && (out.length === 0 || out[out.length - 1] === "")) continue;
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

/** Rule rows are dropped; the body is dedented on its own because option rows sit at their own indent. */
function cardText(region: Row[]): string {
  const kept = region.filter((r, i) => i === region.length - 1 || !r.rule);
  const body = dedent(kept.slice(0, -1).map((r) => r.card));
  return tidy([...body, kept[kept.length - 1].text]).join("\n");
}

function tail(text: string, length: number): string {
  let cut = text.slice(-length);
  // Never start on the second half of a surrogate pair.
  if (/^[\udc00-\udfff]/.test(cut)) cut = cut.slice(1);
  return cut;
}

function capHeadline(headline: string): string {
  return headline.length > HEADLINE_CAP ? `${headline.slice(0, HEADLINE_CAP - 1)}…` : headline;
}

interface Found {
  agent: AgentName;
  kind: ScreenDialogKind;
  approveKey: string;
  header: number | null;
  option: number;
  headline: string;
  reasons: string[];
}

/** Applies the rules every agent shares and builds the card from the header through the option row. */
function finish(rows: Row[], found: Found): ScreenDialog {
  const reasons = [...found.reasons];
  if (found.header === null) reasons.push(REASON.headerHidden);
  const region = rows.slice(found.header ?? 0, found.option + 1);
  if (region.some((r) => r.scrollbar)) reasons.push(REASON.scrolls);
  if (region.some((r) => TRUNCATION_MARKER.test(r.text))) reasons.push(REASON.truncated);
  let card = cardText(region);
  if (found.header === null) card = `${START_NOT_VISIBLE}\n${card}`;
  if (card.length > DIALOG_CAP) {
    reasons.push(REASON.tooLong);
    card = `${CUT}\n${tail(card, DIALOG_CAP - CUT.length - 1)}`;
  }
  const unique = [...new Set(reasons)];
  return {
    agent: found.agent,
    kind: found.kind,
    card,
    headline: capHeadline(found.headline),
    approveKey: found.approveKey,
    complete: unique.length === 0,
    reasons: unique,
  };
}

// --- Claude Code (2.1.304) -----------------------------------------------------------------
//
// Bash:  ──── (full width)          Write/Edit:  ──── (full width)
//         Bash command                           Create file | Edit file
//         Tip: … / description                   <path>
//        ╌╌╌╌ (full width)                      ╌╌╌╌ (full width)
//         <command rows>                          <numbered content or diff rows>
//        ╌╌╌╌ (full width)                      ╌╌╌╌ (full width)
//         [warning] [blank]                       Do you want to create <path>? |
//         Do you want to proceed?                 Do you want to make this edit to <path>?
//         ❯ 1. Yes                                ❯ 1. Yes

const CLAUDE_OPTION = /^(?:❯\s*)?1\.\s*Yes$/;
const CLAUDE_QUESTION = /^Do you want to (.+)\?$/;
const CLAUDE_FILE_SUBJECT = /^(create|make this edit to) (.+)$/;
const CLAUDE_HEADER_LIKE = /^[^\p{L}\p{N}]*(?:bash command|create file|edit file|delete file|write file)\b/iu;
const CLAUDE_QUESTION_LIKE = /do you want to (?:proceed|create|make|edit|write|delete)\b/i;

function analyzeClaude(rows: Row[], cols: number): ScreenDialog | null {
  // Claude's option row is a bare "1. Yes": the bottom-most exact one starts a dialog only when it
  // sits directly under a "Do you want to …?" question.
  const { option, reasons: optionReasons } = bottomOption(rows, OPTION_ONE_LIKE, CLAUDE_OPTION);
  const asked = option > 0 ? CLAUDE_QUESTION.exec(rows[option - 1].text) : null;
  if (!asked) return null;
  const subject = asked[1];
  const file = CLAUDE_FILE_SUBJECT.exec(subject);
  // Only the questions seen in captures are recognised; "delete" has no capture, so it is left out.
  if (subject !== "proceed" && !file) return null;
  const kind: ScreenDialogKind = file ? "claude-file" : "claude-bash";
  const question = option - 1;

  const reasons = [...optionReasons, ...duplicateReasons(rows, CLAUDE_HEADER_LIKE, CLAUDE_QUESTION_LIKE, OPTION_ONE_LIKE)];
  // "1" picks option 1 whatever is highlighted, but a moved highlight means someone is at the desk.
  if (!rows[option].text.startsWith("❯")) reasons.push(REASON.selectionMoved);

  let headline = rows[question].text;
  const header = nearestAbove(rows, question, CLAUDE_HEADER_LIKE);
  if (header !== null) {
    const expected = !file ? "Bash command" : file[1] === "create" ? "Create file" : "Edit file";
    // The full-width rules are the dialog's frame: model output is indented and cannot draw them
    // from column 0, so a header they do not frame is not trusted.
    const opened = header > 0 && rows[header - 1].raw === "─".repeat(cols);
    const rules: number[] = [];
    for (let r = header + 1; r < question; r++) if (rows[r].raw === "╌".repeat(cols)) rules.push(r);
    const pathOk = !file || (header + 1 < (rules[0] ?? -1) && rows[header + 1].text === file[2]);
    if (rows[header].text !== expected || !opened || rules.length !== 2 || !pathOk) {
      reasons.push(REASON.shape);
    } else if (file) {
      headline = `${file[1] === "create" ? "Create" : "Edit"} ${file[2]}`;
    } else {
      headline = tidy(dedent(rows.slice(rules[0] + 1, rules[1]).map((r) => r.card))).join("\n");
    }
  }
  return finish(rows, { agent: "claude", kind, approveKey: "1", header, option, headline, reasons });
}

// --- Codex (0.148.0) -----------------------------------------------------------------------
//
//   Would you like to run the following command?
//
//   Environment: local
//
//   $ <command rows>
//
// › 1. Yes, proceed (y)

const CODEX_HEADER_ROW = "  Would you like to run the following command?";
const CODEX_HEADER_LIKE = /would you like to run the following command/i;
/** A narrow terminal wraps the option, so only its first row's start is matched. */
const CODEX_OPTION = /^(?:›\s*)?1\.\s*Yes, proceed\b/;

function analyzeCodex(rows: Row[]): ScreenDialog | null {
  const { option, reasons: optionReasons } = bottomOption(rows, OPTION_ONE_LIKE, CODEX_OPTION);
  if (option < 0) return null;

  // The header is the question, so there is no separate question row to count.
  const reasons = [...optionReasons, ...duplicateReasons(rows, CODEX_HEADER_LIKE, null, OPTION_ONE_LIKE)];
  if (!rows[option].text.startsWith("›")) reasons.push(REASON.selectionMoved);

  let headline = "";
  const header = nearestAbove(rows, option, CODEX_HEADER_LIKE);
  if (header !== null) {
    // Codex draws the header and the command at a two-space indent; model text that is not at
    // that indent, or a dialog without its "$" row, is not this dialog.
    let command = -1;
    for (let r = header + 1; r < option; r++) {
      if (rows[r].raw.startsWith("  $ ")) {
        command = r;
        break;
      }
    }
    if (rows[header].raw !== CODEX_HEADER_ROW || command < 0) {
      reasons.push(REASON.shape);
    } else {
      const lines = tidy(dedent(rows.slice(command, option).map((r) => r.card)));
      lines[0] = lines[0].replace(/^\$ /, "");
      headline = lines.join("\n");
    }
  }
  return finish(rows, { agent: "codex", kind: "codex-command", approveKey: "y", header, option, headline, reasons });
}

// --- opencode (1.18.35) --------------------------------------------------------------------
//
//   ┃  △ Permission required
//   ┃    # Shell command            ┃    → Edit <file>
//   ┃                               ┃
//   ┃  $ <command>                  ┃  <diff rows>          (scrollbar at the right when clipped)
//   ┃
//   ┃   Allow once   Allow always   Reject          ctrl+f fullscreen  ⇆ select  enter confirm
//
// Enter confirms whichever label is highlighted, and the highlight is only a background colour.

const OPENCODE_HEADER = "△ Permission required";
const OPENCODE_HEADER_LIKE = /permission\s+required/i;
/** Located anywhere in the row, so that text written before the labels makes it Deny-only, not invisible. */
const OPENCODE_OPTION = /Allow once\s+Allow always\s+Reject\b/;
const OPENCODE_OPTION_ROW = /^Allow once\s+Allow always\s+Reject\b/;
const OPENCODE_OPTION_LIKE = /allow\s+once/i;
const OPENCODE_LABELS = ["Allow once", "Allow always", "Reject"] as const;
/** Characters known to take exactly one cell, so that a string index is a cell column. */
const SINGLE_CELL = /^[\x20-\x7e┃│]*$/;

/** The one background shared by every cell of a label, or null when it has none or several. */
function labelBackground(screen: ScreenSnapshot, row: number, col: number, width: number): number | null {
  const first = screen.bgAt(row, col);
  if (first === null) return null;
  for (let c = col + 1; c < col + width; c++) if (screen.bgAt(row, c) !== first) return null;
  return first;
}

/** Why Enter would not mean "Allow once" on this option row, or null when it provably does. */
function highlightReason(screen: ScreenSnapshot, row: number, raw: string): string | null {
  const cols = OPENCODE_LABELS.map((label) => raw.indexOf(label));
  const end = cols[2] + "Reject".length;
  // translateToString writes a wide character once although it fills two cells, so a string
  // index is a cell column only while everything before it is known to be one cell wide.
  if (!SINGLE_CELL.test(raw.slice(0, end))) return REASON.unknownWidth;
  const [once, always, reject] = OPENCODE_LABELS.map((label, i) =>
    labelBackground(screen, row, cols[i], label.length),
  );
  if (once === null || always === null || reject === null) return REASON.highlightUnreadable;
  // Exactly one label differs from the other two, and it must be "Allow once". Colours are
  // compared, never fixed, because themes change them.
  if (once !== always && always === reject) return null;
  if ((always !== once && once === reject) || (reject !== once && once === always)) return REASON.notAllowOnce;
  return REASON.highlightUnreadable;
}

function analyzeOpencode(rows: Row[], screen: ScreenSnapshot): ScreenDialog | null {
  const { option, reasons: optionReasons } = bottomOption(rows, OPENCODE_OPTION_LIKE, OPENCODE_OPTION);
  if (option < 0) return null;

  // The header is the question, so there is no separate question row to count.
  const reasons = [...optionReasons, ...duplicateReasons(rows, OPENCODE_HEADER_LIKE, null, OPENCODE_OPTION_LIKE)];
  const highlight = highlightReason(screen, option, rows[option].raw);
  if (highlight) reasons.push(highlight);

  let headline = "";
  const header = nearestAbove(rows, option, OPENCODE_HEADER_LIKE);
  if (header !== null) {
    // Only the shell ("$ ") and edit ("→ Edit ") bodies have been captured; any other body is not trusted.
    const body = rows.slice(header + 1, option).find((r) => /^(?:\$|→) /.test(r.text));
    if (rows[header].text !== OPENCODE_HEADER || !body || !OPENCODE_OPTION_ROW.test(rows[option].text)) {
      reasons.push(REASON.shape);
    }
    if (body && body.text.startsWith("→ ") && !body.text.startsWith("→ Edit ")) reasons.push(REASON.unknownKind);
    if (body) headline = body.text.slice(2);
  }
  return finish(rows, {
    agent: "opencode",
    kind: "opencode-permission",
    approveKey: "\r",
    header,
    option,
    headline,
    reasons,
  });
}

// --- Any selection menu ---------------------------------------------------------------------
//
// Agents draw more menus than the permission dialogs above: folder trust (Claude, and Codex's,
// which writes the answer into its config), plan-mode exit, AskUserQuestion, "Press enter to
// continue". Cadero raises no card for them, but a phone prompt's trailing Enter would answer
// one. These rules only ever hold prompts back, so they may be broad.

/** A highlighted numbered option: "❯ 1. Yes" (Claude), "› 1. Yes" (Codex). */
const SELECTION_CURSOR = /^[❯›]\s*\d+\.\s+\S/;
/** The next option of the same menu, drawn without the cursor. */
const SELECTION_NEXT = /^\d+\.\s+\S/;
/** How far below the highlighted option the next one may sit (a wrapped option takes rows). */
const SELECTION_REACH = 3;
/** Footers that say Enter answers what is on screen. */
const ENTER_FOOTER = /\b(?:enter to (?:confirm|continue|select)|press enter|esc to cancel|enter confirm)\b/i;

/**
 * Whether the screen shows something a phone prompt's Enter would answer: a highlighted numbered
 * option followed by another option, or a footer naming Enter or Esc. It never raises a card and
 * never approves: it only blocks phone prompts. True on every frame of the captured dialogs.
 */
export function selectionOnScreen(screen: ScreenSnapshot): boolean {
  const rows = screen.lines.map(selectionRow);
  return rows.some((row, i) => ENTER_FOOTER.test(row) || menuAt(rows, i));
}

/** A screen line as the selection rules read it: gutters and indentation dropped. */
function selectionRow(line: string): string {
  return line.replace(/^[\s┃│]+/, "").trim();
}

/** Whether row `i` (of `selectionRow`s) is a highlighted option followed by another option. */
function menuAt(rows: string[], i: number): boolean {
  return SELECTION_CURSOR.test(rows[i]) && rows.slice(i + 1, i + 1 + SELECTION_REACH).some((next) => SELECTION_NEXT.test(next));
}

/**
 * The agent's permission dialog on this screen, or null when none is drawn. Pure: the same
 * snapshot always gives the same answer. When in doubt the dialog is incomplete (Deny-only),
 * never complete.
 */
export function analyzeScreen(agent: AgentName, screen: ScreenSnapshot): ScreenDialog | null {
  const rows = screen.lines.map(readRow);
  switch (agent) {
    case "claude":
      return analyzeClaude(rows, screen.cols);
    case "codex":
      return analyzeCodex(rows);
    case "opencode":
      return analyzeOpencode(rows, screen);
  }
}
