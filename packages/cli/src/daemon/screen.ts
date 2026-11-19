// @xterm/headless ships CommonJS only, and Node's ESM loader cannot see its named exports.
import xtermHeadless from "@xterm/headless";

const { Terminal } = xtermHeadless;
type HeadlessTerminal = InstanceType<typeof Terminal>;

/** Marks a cell without a 24-bit background; RGB values are 0..0xffffff, never negative. */
const NO_RGB = -1;

/** What the user would see in the session's terminal right now. */
export interface ScreenSnapshot {
  cols: number;
  rows: number;
  /** The visible viewport rows, top to bottom, right-trimmed. */
  lines: string[];
  /** 0xRRGGBB when the cell has a 24-bit background, null for default/palette colours or off-screen cells. */
  bgAt(row: number, col: number): number | null;
  altScreen: boolean;
}

/**
 * A headless terminal fed with a session's PTY output, sized like the PTY. Agents draw with
 * cursor moves and partial repaints, so a dialog is only readable from the rendered screen,
 * never from the byte stream.
 */
export class ScreenModel {
  private readonly term: HeadlessTerminal;

  constructor(cols: number, rows: number) {
    // Only the viewport matters for what the user can see, so keep no scrollback. The headless
    // build marks `buffer` (rows and cell colours) as proposed API, so it must be opted into.
    this.term = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  }

  /** Resolves once xterm has parsed the data, so a snapshot taken afterwards includes it. */
  write(data: string): Promise<void> {
    return new Promise((resolve) => this.term.write(data, resolve));
  }

  resize(cols: number, rows: number): void {
    this.term.resize(cols, rows);
  }

  snapshot(): ScreenSnapshot {
    const buffer = this.term.buffer.active;
    const { cols, rows } = this.term;
    const top = buffer.viewportY;
    const lines: string[] = [];
    // xterm's buffer is live, so copy the backgrounds now: a snapshot must not change when
    // later output arrives (an answer compares the screen at card time with the screen now).
    const bg = new Int32Array(cols * rows).fill(NO_RGB);
    const cell = buffer.getNullCell();
    for (let r = 0; r < rows; r++) {
      const line = buffer.getLine(top + r);
      // translateToString(true) trims only never-written cells; agents pad rows with real spaces.
      lines.push((line?.translateToString(true) ?? "").trimEnd());
      if (!line) continue;
      for (let c = 0; c < cols; c++) {
        if (line.getCell(c, cell)?.isBgRGB()) bg[r * cols + c] = cell.getBgColor();
      }
    }
    const bgAt = (row: number, col: number): number | null => {
      if (row < 0 || row >= rows || col < 0 || col >= cols) return null;
      const value = bg[row * cols + col];
      return value === NO_RGB ? null : value;
    };
    return { cols, rows, lines, bgAt, altScreen: buffer.type === "alternate" };
  }

  /** True while the agent is between DECSET 2026 and DECRST 2026, i.e. mid-frame. */
  inSyncUpdate(): boolean {
    return this.term.modes.synchronizedOutputMode;
  }

  dispose(): void {
    this.term.dispose();
  }
}
