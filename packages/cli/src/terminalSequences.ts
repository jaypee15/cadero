/**
 * Terminal escape sequences that need special handling when agent output is
 * shown to a terminal other than the one the agent was started in.
 */

/**
 * Queries the agent sends expecting the live terminal to answer on stdin
 * (XTVERSION, kitty keyboard, CPR, DA1/DA2, DECRQM). Replaying one to a fresh
 * terminal would make it answer into the agent's prompt as junk input.
 */
export const TERMINAL_QUERIES: RegExp[] = [
  /\x1b\[\?u/g,
  /\x1b\[>0q/g,
  /\x1b\[>q/g,
  /\x1b\[6n/g,
  /\x1b\[c/g,
  /\x1b\[>c/g,
];

/** Passive-mirror housekeeping: mode enables that make the viewer's terminal start reporting. */
export const MIRROR_MODE_ENABLES: RegExp[] = [
  /\x1b\[\?1004h/g,
  /\x1b\[\?100[0-6]h/g,
  /\x1b\[\?2004h/g,
];

/** DECRQM mode-state requests. */
export const MODE_REQUESTS: RegExp = /\x1b\[\?[0-9;]*\$p/g;

/** Everything the `cadero start` mirror drops (order preserved from its original list). */
export const MIRROR_HOUSEKEEPING: RegExp[] = [...TERMINAL_QUERIES, ...MIRROR_MODE_ENABLES, MODE_REQUESTS];

export function stripAll(text: string, patterns: RegExp[]): string {
  let out = text;
  for (const pattern of patterns) out = out.replace(pattern, "");
  return out;
}

/**
 * Mouse button-code bits for motion (32) and the wheel (64). Reports with either bit arrive on
 * their own when the pointer moves or scrolls; a press or release is a person clicking (a click
 * can move opencode's highlight), so only those count as desk input.
 */
const MOUSE_PASSIVE_BITS = 32 | 64;

/** SGR mouse report: CSI < button ; x ; y M|m. */
const SGR_MOUSE = /\x1b\[<(\d+);\d+;\d+[Mm]/g;
/** X10 mouse report: CSI M then three bytes, the first being 32 + button code. */
const X10_MOUSE = /\x1b\[M([\s\S])[\s\S]{2}/g;

/**
 * Automatic replies and reports the desk terminal sends on its own (focus, answers to the agent's
 * queries). They are not a person at the keyboard.
 */
const TERMINAL_REPORTS: RegExp[] = [
  /\x1b\[[IO]/g, // focus in/out
  /\x1b\[\d+;\d+R/g, // cursor position report
  /\x1b\[[?>][\d;]*c/g, // DA1/DA2 replies
  /\x1b\[\?\d+;\d+\$y/g, // DECRPM
  /\x1b\[\?\d+u/g, // kitty keyboard query reply
  /\x1bP[\s\S]*?\x1b\\/g, // DCS replies (XTVERSION)
  /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, // OSC replies
];

/** Desk input with the terminal's own reports (focus, mouse motion and wheel, query replies) removed. */
export function stripTerminalReports(data: string): string {
  const passive = (whole: string, code: number) => ((code & MOUSE_PASSIVE_BITS) !== 0 ? "" : whole);
  const out = data
    .replace(SGR_MOUSE, (whole, button: string) => passive(whole, Number(button)))
    .replace(X10_MOUSE, (whole, byte: string) => passive(whole, byte.charCodeAt(0) - 32));
  return stripAll(out, TERMINAL_REPORTS);
}

/** DEC private modes an agent sets once at startup and that a reattach must restore. */
const TRACKED_MODES = [2004, 1004, 1000, 1002, 1003, 1006, 1049, 25] as const;
const DEFAULT_ON = new Set<number>([25]);

const DEC_MODE = /\x1b\[\?([0-9;]+)([hl])/g;
// kitty keyboard protocol: push `CSI > flags u`, pop `CSI < n u`, set `CSI = flags ; mode u`
const KITTY_ANY = /\x1b\[(?:>[0-9]*|<[0-9]*|=[0-9;]*)u/g;
/** An escape sequence cut off at the end of a chunk. */
const TRAILING_PARTIAL = /\x1b(?:\[[0-?]*[ -/]*)?$/;
/** A complete escape sequence starting at index 0 (CSI, OSC, or two-byte). */
const COMPLETE_SEQUENCE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[^[\]])/;

/**
 * Follows the terminal state the agent has set, so a late-attaching terminal
 * can be put in the same state even after the setting scrolled out of the
 * kept output.
 */
export class TerminalModeTracker {
  private readonly modes = new Map<number, boolean>();
  private kittyStack: string[] = [];
  private carry = "";

  /** Feed live output in order; sequences split across chunks are handled. */
  push(chunk: string): void {
    let text = this.carry + chunk;
    const partial = TRAILING_PARTIAL.exec(text);
    this.carry = partial ? partial[0] : "";
    if (partial) text = text.slice(0, partial.index);
    for (const m of text.matchAll(DEC_MODE)) {
      const on = m[2] === "h";
      for (const p of m[1]!.split(";")) {
        const mode = Number(p);
        if ((TRACKED_MODES as readonly number[]).includes(mode)) this.modes.set(mode, on);
      }
    }
    // Kitty sequences interleave; apply in stream order.
    for (const m of text.matchAll(KITTY_ANY)) {
      const seq = m[0];
      if (seq[2] === ">") this.kittyStack.push(seq.slice(3, -1) || "0");
      else if (seq[2] === "<") {
        const n = Number(seq.slice(3, -1) || "1");
        this.kittyStack.splice(Math.max(0, this.kittyStack.length - n), n);
      }
    }
  }

  /** Sequences that put a fresh terminal into the currently-set state. */
  restoreSequence(): string {
    let out = "";
    for (const mode of TRACKED_MODES) {
      const state = this.modes.get(mode);
      if (state === undefined) continue;
      if (state === DEFAULT_ON.has(mode)) continue;
      out += `\x1b[?${mode}${state ? "h" : "l"}`;
    }
    for (const flags of this.kittyStack) out += `\x1b[>${flags}u`;
    return out;
  }

  /**
   * Makes kept output safe to replay: drops queries (the new terminal would
   * answer them into the agent's stdin) and the mode/kitty sequences that
   * restoreSequence() re-establishes once, in their final state.
   */
  sanitizeReplay(text: string): string {
    let out = stripAll(text, [...TERMINAL_QUERIES, MODE_REQUESTS, KITTY_ANY]);
    out = out.replace(DEC_MODE, (whole, params: string, final: string) => {
      const keep = params.split(";").filter((p) => !(TRACKED_MODES as readonly number[]).includes(Number(p)));
      return keep.length === 0 ? "" : `\x1b[?${keep.join(";")}${final}`;
    });
    return out;
  }
}

/**
 * Where to cut `text` so that keeping its last `limit` characters does not
 * start in the middle of an escape sequence.
 */
export function safeTruncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let cut = text.length - limit;
  const esc = text.lastIndexOf("\x1b", cut - 1);
  if (esc >= 0 && cut - esc <= 128) {
    const m = COMPLETE_SEQUENCE.exec(text.slice(esc, esc + 256));
    if (m && esc + m[0].length > cut) cut = esc + m[0].length;
  }
  return text.slice(cut);
}
