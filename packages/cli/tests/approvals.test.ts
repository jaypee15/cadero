import { describe, expect, it } from "vitest";
import { ApprovalWatcher, type ApprovalOutcome, type PendingApproval } from "../src/daemon/approvals.js";
import { ScreenModel } from "../src/daemon/screen.js";
import { analyzeScreen } from "../src/daemon/screenDialogs.js";
import { fixtureOutput, loadFixture, replay, type FixtureEvent } from "./fixtures/replay.js";

type Agent = "claude" | "codex" | "opencode";

/** The watcher fed the way HostedSession feeds it, over a screen the test can swap. */
function harness(agent: Agent) {
  const written: string[] = [];
  const pending: PendingApproval[] = [];
  const cleared: Array<[string, ApprovalOutcome]> = [];
  /** analyzeScreen's `complete` for the screen at the moment each card was raised. */
  const screenComplete: boolean[] = [];
  let model: ScreenModel | undefined;
  let n = 0;
  const watcher = new ApprovalWatcher({
    agent,
    screen: () => model!.snapshot(),
    write: (d) => written.push(d),
    onPending: (a) => {
      pending.push(a);
      screenComplete.push(analyzeScreen(agent, model!.snapshot())?.complete ?? false);
    },
    onCleared: (id, outcome) => cleared.push([id, outcome]),
    settled: () => model!.idle() && !model!.inSyncUpdate(),
    newId: () => `a_${++n}`,
  });
  /** One frame per parsed write and none inside a synchronized update, as HostedSession does. */
  const onFrame = (screen: ScreenModel, ev: FixtureEvent) => {
    model = screen;
    if ("data" in ev && !screen.inSyncUpdate()) watcher.frame();
  };
  return {
    watcher,
    written,
    pending,
    cleared,
    screenComplete,
    onFrame,
    setScreen: (screen: ScreenModel) => {
      model = screen;
    },
  };
}

async function play(name: string, agent: Agent) {
  const h = harness(agent);
  const screen = await replay(name, h.onFrame);
  return { ...h, screen };
}

const HEADER: Record<Agent, RegExp> = {
  claude: /^(?:Bash command|Create file|Edit file)$/,
  codex: /^Would you like to run the following command\?$/,
  opencode: /^△ Permission required$/,
};

const FIXTURES: Array<[string, Agent]> = [
  ["claude-bash", "claude"],
  ["claude-bash-multiline", "claude"],
  ["claude-bash-resize", "claude"],
  ["claude-edit", "claude"],
  ["claude-write", "claude"],
  ["codex-command", "codex"],
  ["codex-command-resize", "codex"],
  ["opencode-bash", "opencode"],
  ["opencode-bash-leftwrap", "opencode"],
  ["opencode-edit", "opencode"],
];

describe("ApprovalWatcher on real captures", () => {
  it("claude-bash: one complete card showing the dialog through option 1", async () => {
    const h = await play("claude-bash", "claude");
    expect(h.pending).toHaveLength(1);
    expect(h.pending[0]).toMatchObject({ id: "a_1", agent: "claude", command: "touch spike.txt", complete: true });
    expect(h.pending[0].prompt.split("\n")[0]).toBe("Bash command");
    expect(h.pending[0].prompt).toContain("Do you want to proceed?");
    expect(h.pending[0].prompt.endsWith("❯ 1. Yes")).toBe(true);
    expect(h.cleared).toEqual([]);
    expect(h.watcher.current?.id).toBe("a_1");
    h.screen.dispose();
  });

  it("codex-command: a dialog left open for minutes stays one complete card", async () => {
    const h = harness("codex");
    let raisedAt = Infinity;
    const screen = await replay("codex-command", (s, ev) => {
      h.onFrame(s, ev);
      if (h.pending.length > 0) raisedAt = Math.min(raisedAt, ev.t);
    });
    // Everything Codex printed after the card was raised is idle refreshing (about 5 s of it);
    // played 30 times over it stands for a dialog left open for minutes.
    const tail = loadFixture("codex-command").filter((ev) => ev.t > raisedAt && "data" in ev);
    expect(tail.length).toBeGreaterThan(10);
    for (let round = 0; round < 30; round++) {
      for (const ev of tail) {
        if (!("data" in ev)) continue;
        await screen.write(ev.data);
        h.onFrame(screen, ev);
      }
    }
    expect(h.pending).toHaveLength(1);
    expect(h.cleared).toEqual([]);
    expect(h.watcher.current).toMatchObject({ id: "a_1", complete: true, command: "touch spike.txt" });
    screen.dispose();
  });

  it("claude-bash-resize: cards follow the screen through a resize and the last one is complete and current", async () => {
    const h = await play("claude-bash-resize", "claude");
    // Each resize repaints the dialog through a frame of a different shape, so cards can be superseded.
    expect(h.pending.length).toBeGreaterThanOrEqual(1);
    expect(h.pending.map((p) => p.complete)).toEqual(h.screenComplete);
    expect(h.cleared.every(([, outcome]) => outcome === "ended")).toBe(true);
    expect(h.cleared.map(([id]) => id)).toEqual(h.pending.slice(0, -1).map((p) => p.id));
    const last = h.pending.at(-1)!;
    expect(last.complete).toBe(true);
    expect(h.watcher.current?.id).toBe(last.id);
    h.screen.dispose();
  });

  it("opencode-bash: moving the highlight off Allow once makes the card Deny-only, moving it back re-approvable", async () => {
    const h = await play("opencode-bash", "opencode");
    expect(h.pending.map((p) => p.complete)).toEqual([true, false, true]);
    expect(h.cleared).toEqual([
      ["a_1", "ended"],
      ["a_2", "ended"],
    ]);
    expect(h.watcher.current).toMatchObject({ id: "a_3", complete: true, command: "touch spike.txt && ls -l spike.txt" });
    h.screen.dispose();
  });

  it("claude-edit: answering at the desk clears the card as 'desk', then the edit dialog raises its own", async () => {
    const h = await play("claude-edit", "claude");
    expect(h.pending[0].prompt.split("\n")[0]).toBe("Create file");
    expect(h.cleared[0]).toEqual(["a_1", "desk"]);
    const rest = h.pending.slice(1);
    expect(rest.length).toBeGreaterThanOrEqual(1);
    for (const card of rest) expect(card.prompt).toContain("Edit file");
    expect(h.watcher.current).toMatchObject({ id: rest.at(-1)!.id, complete: true });
    h.screen.dispose();
  });

  for (const [name, agent] of FIXTURES) {
    it(`${name}: every card starts at the dialog's header row (no phantom cards)`, async () => {
      const h = await play(name, agent);
      expect(h.pending.length).toBeGreaterThan(0);
      for (const card of h.pending) expect(card.prompt.split("\n")[0].trim()).toMatch(HEADER[agent]);
      expect(h.pending.map((p) => p.complete)).toEqual(h.screenComplete);
      h.screen.dispose();
    });
  }
});

describe("ApprovalWatcher answers", () => {
  for (const [name, agent, key] of [
    ["claude-bash", "claude", "1"],
    ["codex-command", "codex", "y"],
    ["opencode-bash", "opencode", "\r"],
  ] as const) {
    it(`${name}: APPROVE on a complete card writes exactly ${JSON.stringify(key)}`, async () => {
      const h = await play(name, agent);
      const id = h.watcher.current!.id;
      expect(h.watcher.answer(id, "APPROVE")).toBe(true);
      expect(h.written).toEqual([key]);
      expect(h.cleared.at(-1)).toEqual([id, "approved"]);
      expect(h.watcher.current).toBeUndefined();
      h.screen.dispose();
    });

    it(`${name}: DENY writes Esc`, async () => {
      const h = await play(name, agent);
      const id = h.watcher.current!.id;
      expect(h.watcher.answer(id, "DENY")).toBe(true);
      expect(h.written).toEqual(["\u001b"]);
      expect(h.cleared.at(-1)).toEqual([id, "denied"]);
      h.screen.dispose();
    });
  }

  it("a stale or unknown id writes nothing", async () => {
    const h = await play("opencode-bash", "opencode");
    expect(h.watcher.answer("a_1", "APPROVE")).toBe(false); // superseded
    expect(h.watcher.answer("a_1", "DENY")).toBe(false);
    expect(h.watcher.answer("a_nope", "DENY")).toBe(false);
    expect(h.written).toEqual([]);
    expect(h.watcher.current?.id).toBe("a_3");
    h.screen.dispose();
  });

  it("an incomplete card cannot be approved but can be denied", async () => {
    const h = await play("opencode-bash-leftwrap", "opencode");
    const card = h.watcher.current!;
    expect(card.complete).toBe(false);
    expect(h.watcher.answer(card.id, "APPROVE")).toBe(false);
    expect(h.written).toEqual([]);
    expect(h.watcher.current?.id).toBe(card.id);
    expect(h.watcher.answer(card.id, "DENY")).toBe(true);
    expect(h.written).toEqual(["\u001b"]);
    h.screen.dispose();
  });

  it("the answer race: a different dialog on screen at tap time writes nothing", async () => {
    const h = await play("claude-bash", "claude");
    const card = h.watcher.current!;
    expect(card.complete).toBe(true);
    // The screen changes to another dialog, and the tap arrives before any frame is analysed.
    const other = await replay("claude-write", () => {});
    h.setScreen(other);
    expect(h.watcher.answer(card.id, "APPROVE")).toBe(false);
    expect(h.watcher.answer(card.id, "DENY")).toBe(false);
    expect(h.written).toEqual([]);
    expect(h.cleared).toEqual([]);
    h.screen.dispose();
    other.dispose();
  });

  it("the answer race: a dialog that already left the screen writes nothing", async () => {
    const h = await play("codex-command", "codex");
    const card = h.watcher.current!;
    const blank = new ScreenModel(120, 40);
    h.setScreen(blank);
    expect(h.watcher.answer(card.id, "APPROVE")).toBe(false);
    expect(h.written).toEqual([]);
    h.screen.dispose();
    blank.dispose();
  });

  it("the answer race: bytes delivered but not yet parsed refuse the answer", async () => {
    const h = await play("claude-bash", "claude");
    const card = h.watcher.current!;
    // Dialog B's bytes are on the desk already; xterm parses them on a later timer.
    const parsing = h.screen.write(fixtureOutput("claude-write"));
    expect(h.watcher.answer(card.id, "APPROVE")).toBe(false);
    expect(h.watcher.answer(card.id, "DENY")).toBe(false);
    expect(h.written).toEqual([]);
    await parsing;
    h.screen.dispose();
  });

  it("the answer race: an answer mid synchronized update is refused until the frame ends", async () => {
    const h = await play("claude-bash", "claude");
    const card = h.watcher.current!;
    await h.screen.write("\u001b[?2026h");
    expect(h.watcher.answer(card.id, "APPROVE")).toBe(false);
    expect(h.written).toEqual([]);
    await h.screen.write("\u001b[?2026l");
    expect(h.watcher.answer(card.id, "APPROVE")).toBe(true);
    expect(h.written).toEqual(["1"]);
    h.screen.dispose();
  });

  it("dialogOnScreen follows the screen, whether or not a card is pending", async () => {
    const h = await play("claude-bash", "claude");
    expect(h.watcher.dialogOnScreen()).toBe(true);
    expect(h.watcher.answer("a_1", "APPROVE")).toBe(true);
    expect(h.watcher.current).toBeUndefined();
    expect(h.watcher.dialogOnScreen()).toBe(true); // answered, still drawn
    const blank = new ScreenModel(120, 40);
    h.setScreen(blank);
    expect(h.watcher.dialogOnScreen()).toBe(false);
    h.screen.dispose();
    blank.dispose();
  });

  it("trade-off: an identical dialog redrawn with no analysed gap raises no second card, but is still on screen", async () => {
    const h = await play("claude-bash", "claude");
    expect(h.watcher.answer("a_1", "APPROVE")).toBe(true);
    // The dialog-free frames in between were never analysed (same parse slice or a sync update).
    const again = await replay("claude-bash", () => {});
    h.setScreen(again);
    h.watcher.frame();
    expect(h.pending).toHaveLength(1);
    expect(h.watcher.current).toBeUndefined();
    // So phone prompts are gated on the screen, not on the card.
    expect(h.watcher.dialogOnScreen()).toBe(true);
    h.screen.dispose();
    again.dispose();
  });

  it("an answered dialog still on screen is not raised again; once it leaves, it can be", async () => {
    const h = await play("claude-bash", "claude");
    expect(h.watcher.answer("a_1", "APPROVE")).toBe(true);
    // The agent has not repainted yet: the answered dialog is still drawn.
    h.watcher.frame();
    expect(h.pending).toHaveLength(1);
    expect(h.watcher.current).toBeUndefined();
    const blank = new ScreenModel(120, 40);
    h.setScreen(blank);
    h.watcher.frame();
    expect(h.cleared).toEqual([["a_1", "approved"]]);
    h.setScreen(h.screen);
    h.watcher.frame();
    expect(h.pending.map((p) => p.id)).toEqual(["a_1", "a_2"]);
    h.screen.dispose();
    blank.dispose();
  });

  it("end() clears the card as 'ended' and later frames raise nothing", async () => {
    const h = await play("claude-bash", "claude");
    h.watcher.end();
    expect(h.cleared).toEqual([["a_1", "ended"]]);
    h.watcher.frame();
    expect(h.pending).toHaveLength(1);
    expect(h.watcher.current).toBeUndefined();
    h.screen.dispose();
  });
});
