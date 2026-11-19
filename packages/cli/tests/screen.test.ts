import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ScreenModel } from "../src/daemon/screen.js";
import { FIXTURE_DIR, replay } from "./fixtures/replay.js";

const CLAUDE_BASH_ROWS = ["Bash command", "touch spike.txt", "Do you want to proceed?", "❯ 1. Yes"];

function trimmedLines(screen: ScreenModel): string[] {
  return screen.snapshot().lines.map((line) => line.trim());
}

describe("ScreenModel on real captures", () => {
  it("renders the claude-bash dialog rows", async () => {
    const screen = await replay("claude-bash", () => {});
    const lines = trimmedLines(screen);
    for (const row of CLAUDE_BASH_ROWS) expect(lines).toContain(row);
    screen.dispose();
  });

  it("follows a resize and still shows the claude dialog at 120 columns", async () => {
    const screen = await replay("claude-bash-resize", () => {});
    const snap = screen.snapshot();
    expect(snap.cols).toBe(120);
    expect(snap.rows).toBe(40);
    expect(snap.lines).toHaveLength(40);
    const lines = trimmedLines(screen);
    for (const row of CLAUDE_BASH_ROWS) expect(lines).toContain(row);
    screen.dispose();
  });

  it("reads opencode's highlighted option from the cell background", async () => {
    const screen = await replay("opencode-bash", () => {});
    const snap = screen.snapshot();
    const row = snap.lines.findIndex((line) => line.includes("Allow once") && line.includes("Reject"));
    expect(row).toBeGreaterThanOrEqual(0);
    // The option row is ASCII after the gutter glyph, which is one cell wide, so string index = column.
    const line = snap.lines[row];
    const allowCol = line.indexOf("Allow once");
    const rejectCol = line.indexOf("Reject");
    for (let c = allowCol; c < allowCol + "Allow once".length; c++) expect(snap.bgAt(row, c)).toBe(0xf5a742);
    for (let c = rejectCol; c < rejectCol + "Reject".length; c++) expect(snap.bgAt(row, c)).toBe(0x1e1e1e);
    screen.dispose();
  });

  it("is outside a synchronized update at the end of every fixture", async () => {
    const names = readdirSync(FIXTURE_DIR)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => f.slice(0, -".jsonl".length));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const screen = await replay(name, () => {});
      expect(screen.inSyncUpdate(), name).toBe(false);
      screen.dispose();
    }
  });
});

describe("ScreenModel", () => {
  it("resolves write after the data is on screen and right-trims rows", async () => {
    const screen = new ScreenModel(20, 3);
    await screen.write("hello   \r\nworld");
    const snap = screen.snapshot();
    expect(snap.lines).toEqual(["hello", "world", ""]);
    expect(snap.altScreen).toBe(false);
    screen.dispose();
  });

  it("reports the alternate screen", async () => {
    const screen = new ScreenModel(20, 3);
    await screen.write("\u001b[?1049h");
    expect(screen.snapshot().altScreen).toBe(true);
    screen.dispose();
  });

  it("returns null for non-RGB backgrounds and out-of-range cells", async () => {
    const screen = new ScreenModel(20, 3);
    await screen.write("\u001b[41mred\u001b[0m \u001b[48;2;1;2;3mrgb\u001b[0m");
    const snap = screen.snapshot();
    expect(snap.bgAt(0, 0)).toBeNull();
    expect(snap.bgAt(0, 3)).toBeNull();
    expect(snap.bgAt(0, 4)).toBe(0x010203);
    expect(snap.bgAt(5, 0)).toBeNull();
    expect(snap.bgAt(0, 25)).toBeNull();
    screen.dispose();
  });

  it("keeps a snapshot unchanged when later output arrives", async () => {
    const screen = new ScreenModel(20, 3);
    await screen.write("\u001b[48;2;1;2;3mold\u001b[0m");
    const before = screen.snapshot();
    await screen.write("\u001b[H\u001b[48;2;9;9;9mnew\u001b[0m");
    expect(before.lines[0]).toBe("old");
    expect(before.bgAt(0, 0)).toBe(0x010203);
    expect(screen.snapshot().bgAt(0, 0)).toBe(0x090909);
    screen.dispose();
  });

  it("tracks a synchronized update split across writes", async () => {
    const screen = new ScreenModel(20, 3);
    await screen.write("\u001b[?20");
    await screen.write("26hframe");
    expect(screen.inSyncUpdate()).toBe(true);
    await screen.write("\u001b[?2026l");
    expect(screen.inSyncUpdate()).toBe(false);
    screen.dispose();
  });

  it("is idle only when every write has been parsed", async () => {
    const screen = new ScreenModel(20, 3);
    expect(screen.idle()).toBe(true);
    const parsing = screen.write("hello");
    expect(screen.idle()).toBe(false);
    await parsing;
    expect(screen.idle()).toBe(true);
    screen.dispose();
  });

  it("resolves writes in the order they were made", async () => {
    const screen = new ScreenModel(20, 3);
    const order: number[] = [];
    await Promise.all(Array.from({ length: 50 }, (_, i) => screen.write(`${i} `).then(() => order.push(i))));
    expect(order).toEqual(Array.from({ length: 50 }, (_, i) => i));
    screen.dispose();
  });

  it("settles writes still queued when it is disposed, and later writes too", async () => {
    const screen = new ScreenModel(20, 3);
    // xterm parses on a timer, so these are still queued when dispose runs.
    const queued = [screen.write("a".repeat(10000)), screen.write("b")];
    screen.dispose();
    await expect(Promise.all(queued)).resolves.toEqual([undefined, undefined]);
    await expect(screen.write("c")).resolves.toBeUndefined();
  });

  it("settles a write xterm never calls back for once it is disposed", async () => {
    const screen = new ScreenModel(20, 3);
    (screen as unknown as { term: { write(data: string, cb: () => void): void } }).term.write = () => undefined;
    const lost = screen.write("x");
    screen.dispose();
    await expect(lost).resolves.toBeUndefined();
  });

  it("settles a write xterm refuses (its 50 MB backlog limit) instead of throwing, after earlier writes", async () => {
    const screen = new ScreenModel(20, 3);
    const order: string[] = [];
    const accepted = screen.write("a".repeat(10000)).then(() => order.push("accepted"));
    (screen as unknown as { term: { write(): void } }).term.write = () => {
      throw new Error("write data discarded, use flow control to avoid losing data");
    };
    const refused = screen.write("x").then(() => order.push("refused"));
    await expect(Promise.all([accepted, refused])).resolves.toBeDefined();
    expect(order).toEqual(["accepted", "refused"]);
    screen.dispose();
  });

  it("ignores a resize to a size that is not a whole number of cells, at least one", async () => {
    const screen = new ScreenModel(20, 3);
    for (const [cols, rows] of [[0, 3], [20, 0], [-1, -1], [Number.NaN, 3], [20.5, 3]]) {
      expect(() => screen.resize(cols, rows)).not.toThrow();
    }
    const snap = screen.snapshot();
    expect([snap.cols, snap.rows]).toEqual([20, 3]);
    screen.dispose();
    for (const [cols, rows] of [[0, 0], [Number.NaN, Number.NaN], [1.5, 2.5]]) {
      const odd = new ScreenModel(cols, rows);
      expect(odd.snapshot().rows).toBeGreaterThanOrEqual(1);
      odd.dispose();
    }
  });

  it("resizes the viewport", async () => {
    const screen = new ScreenModel(20, 3);
    screen.resize(30, 5);
    const snap = screen.snapshot();
    expect(snap.cols).toBe(30);
    expect(snap.rows).toBe(5);
    expect(snap.lines).toHaveLength(5);
    screen.dispose();
  });
});
