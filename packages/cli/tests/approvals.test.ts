import { describe, expect, it } from "vitest";
import { ApprovalWatcher, type ApprovalOutcome, type PendingApproval } from "../src/daemon/approvals.js";

function harness(agent: "claude" | "codex" | "opencode", safeCommands: string[] = []) {
  const written: string[] = [];
  const pending: PendingApproval[] = [];
  const cleared: Array<[string, ApprovalOutcome]> = [];
  let clock = 0;
  let n = 0;
  const watcher = new ApprovalWatcher({
    agent,
    write: (d) => written.push(d),
    safeCommands,
    onPending: (a) => pending.push(a),
    onCleared: (id, outcome) => cleared.push([id, outcome]),
    newId: () => `a_${++n}`,
    now: () => clock,
  });
  return { watcher, written, pending, cleared, tick: (ms: number) => (clock += ms) };
}

const CLAUDE_DIALOG = "Bash command\n\n  touch spike.txt\n  Create empty spike.txt file\n\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and always allow\n  3. No\n\nEsc to cancel";
const CODEX_DIALOG = "  Would you like to run the following command?\n\n  $ touch spike.txt\n\n› 1. Yes, proceed (y)\n  2. Yes, and don't ask again (p)\n  3. No, and tell Codex what to do differently (esc)\n";

describe("ApprovalWatcher", () => {
  it("raises one pending approval for a dialog, even when it redraws", () => {
    const h = harness("claude");
    h.watcher.observe(CLAUDE_DIALOG);
    h.watcher.observe(CLAUDE_DIALOG);
    h.watcher.observe("\u001b[2J" + CLAUDE_DIALOG);
    expect(h.pending).toEqual([{ id: "a_1", agent: "claude", command: expect.stringContaining("touch spike.txt"), prompt: expect.stringContaining("Do you want to proceed?") }]);
    expect(h.watcher.current?.id).toBe("a_1");
  });

  it("detects a dialog split across chunks", () => {
    const h = harness("claude");
    h.watcher.observe(CLAUDE_DIALOG.slice(0, 40));
    h.watcher.observe(CLAUDE_DIALOG.slice(40));
    expect(h.pending).toHaveLength(1);
  });

  it("approves with the dialog's key and denies with Esc", async () => {
    const h = harness("claude");
    h.watcher.observe(CLAUDE_DIALOG);
    expect(h.watcher.answer("a_1", "APPROVE")).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.written).toEqual(["\r"]);
    expect(h.cleared).toEqual([["a_1", "approved"]]);
    h.tick(2000);
    h.watcher.observe(CLAUDE_DIALOG);
    expect(h.watcher.answer("a_2", "DENY")).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.written).toEqual(["\r", "\u001b"]);
    expect(h.cleared.at(-1)).toEqual(["a_2", "denied"]);
  });

  it("Codex approves with y and extracts the command", async () => {
    const h = harness("codex");
    h.watcher.observe(CODEX_DIALOG);
    expect(h.pending[0]?.command).toBe("touch spike.txt");
    h.watcher.answer("a_1", "APPROVE");
    await new Promise((r) => setTimeout(r, 0));
    expect(h.written).toEqual(["y"]);
  });

  it("drops a stale or unknown answer without writing", () => {
    const h = harness("claude");
    expect(h.watcher.answer("a_9", "APPROVE")).toBe(false);
    h.watcher.observe(CLAUDE_DIALOG);
    h.watcher.deskInput(); // the desk answered first
    expect(h.cleared).toEqual([["a_1", "desk"]]);
    expect(h.watcher.answer("a_1", "APPROVE")).toBe(false);
    expect(h.written).toEqual([]);
  });

  it("ignores the closing repaint for the quiet period, then detects the next dialog", () => {
    const h = harness("claude");
    h.watcher.observe(CLAUDE_DIALOG);
    h.watcher.deskInput();
    h.tick(300);
    h.watcher.observe(CLAUDE_DIALOG); // repaint of the closing dialog
    expect(h.pending).toHaveLength(1);
    h.tick(1000);
    h.watcher.observe(CLAUDE_DIALOG); // a genuinely new dialog
    expect(h.pending).toHaveLength(2);
  });

  it("auto-approves safe-listed commands with no card", async () => {
    const h = harness("codex", ["touch spike.txt"]);
    h.watcher.observe(CODEX_DIALOG);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.pending).toEqual([]);
    expect(h.written).toEqual(["y"]);
  });

  it("clears with 'ended' when the agent exits", () => {
    const h = harness("opencode");
    h.watcher.observe("△ Permission required\n  $ rm -rf build\n\n  Allow once   Allow always   Reject\n");
    h.watcher.end();
    expect(h.cleared).toEqual([["a_1", "ended"]]);
  });
});
