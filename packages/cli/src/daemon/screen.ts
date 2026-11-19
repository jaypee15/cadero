// @xterm/headless ships CommonJS only, and Node's ESM loader cannot see its named exports.
import xtermHeadless from "@xterm/headless";

const { Terminal } = xtermHeadless;
type HeadlessTerminal = InstanceType<typeof Terminal>;

/** How often whenSettled looks again. */
const SETTLE_POLL_MS = 10;

/** Marks a cell without a 24-bit background; RGB values are 0..0xffffff, never negative. */
const NO_RGB = -1;

function isCellCount(n: number): boolean {
  return Number.isInteger(n) && n >= 1;
}

/** xterm throws on a fractional or NaN size; a PTY of such a size shows nothing useful anyway. */
function cellCount(n: number): number {
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1;
}

/**
 * Renders a chunk of PTY output, then calls `onFrame` once it is parsed. xterm parses writes in
 * order and resolves them in order, so frames run in output order. A frame that ends inside a
 * synchronized update is skipped: the agent is mid-repaint and the screen is not what the user
 * will see. Never throws or rejects: the output has already been delivered, and a detection bug
 * must not escape into the node-pty callback.
 */
export function feedScreen(screen: ScreenModel, chunk: string, onFrame: () => void): void {
  let parsed: Promise<void>;
  try {
    parsed = screen.write(chunk);
  } catch {
    return; // no card; the dialog is still on the desk screen
  }
  parsed.then(
    () => {
      try {
        if (!screen.inSyncUpdate()) onFrame();
      } catch {
        // no card is raised; the dialog is still on the desk screen
      }
    },
    () => undefined,
  );
}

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
  /** Writes xterm has not called back for yet; dispose settles them so no frame handler hangs. */
  private readonly queued = new Set<() => void>();
  /** The latest write; a refused write settles after it so writes still settle in order. */
  private last: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(cols: number, rows: number) {
    // Only the viewport matters for what the user can see, so keep no scrollback. The headless
    // build marks `buffer` (rows and cell colours) as proposed API, so it must be opted into.
    this.term = new Terminal({ cols: cellCount(cols), rows: cellCount(rows), scrollback: 0, allowProposedApi: true });
  }

  /**
   * Resolves once xterm has parsed the data, so a snapshot taken afterwards includes it. Writes
   * resolve in the order they were made. Never rejects: data xterm refuses (its backlog limit)
   * or that is still queued at dispose is simply not on the screen.
   */
  write(data: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const before = this.last;
    this.last = new Promise((resolve) => {
      const done = () => {
        this.queued.delete(done);
        resolve();
      };
      this.queued.add(done);
      try {
        this.term.write(data, done);
      } catch {
        void before.then(done);
      }
    });
    return this.last;
  }

  /** A size that is not a whole number of cells, at least one, is ignored: xterm would throw on it. */
  resize(cols: number, rows: number): void {
    if (this.disposed || !isCellCount(cols) || !isCellCount(rows)) return;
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

  /**
   * True when every write has been parsed. Until then the PTY output already delivered to the
   * desk may show more than the snapshot does.
   */
  idle(): boolean {
    return this.queued.size === 0;
  }

  /** True while the agent is between DECSET 2026 and DECRST 2026, i.e. mid-frame. */
  inSyncUpdate(): boolean {
    return this.term.modes.synchronizedOutputMode;
  }

  /**
   * Every delivered byte is parsed and the agent is not mid synchronized update: the screen is
   * what the desk shows. False once disposed, and on any error, so callers fail closed.
   */
  settled(): boolean {
    if (this.disposed) return false;
    try {
      return this.idle() && !this.inSyncUpdate();
    } catch {
      return false;
    }
  }

  /**
   * Resolves true as soon as the screen is settled, false on timeout or dispose. Working agents
   * repaint constantly, but parsing keeps up, so the screen is settled most of the time.
   */
  whenSettled(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve) => {
      const check = () => {
        if (this.disposed) return resolve(false);
        if (this.settled()) return resolve(true);
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(check, SETTLE_POLL_MS);
      };
      check();
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const done of [...this.queued]) done();
    this.term.dispose();
  }
}
