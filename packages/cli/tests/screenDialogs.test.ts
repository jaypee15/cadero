import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgentName } from "../src/agents.js";
import { ScreenModel } from "../src/daemon/screen.js";
import { analyzeScreen, DIALOG_CAP, selectionOnScreen, type ScreenDialog } from "../src/daemon/screenDialogs.js";
import { FIXTURE_DIR, loadFixture, replay } from "./fixtures/replay.js";
import { BLOCKING_SCREENS, IDLE_WITH_LIST } from "./fixtures/selectionScreens.js";

const CSI = "\u001b[";

/** One analysis of a settled frame (outside a synchronized update), as the watcher would see it. */
interface Settled {
  /** How many driver inputs (keys typed at the desk) precede this frame in the capture. */
  inputsBefore: number;
  cols: number;
  result: ScreenDialog | null;
}

function agentOf(name: string): AgentName {
  return name.split("-")[0] as AgentName;
}

async function settledFrames(name: string): Promise<{ frames: Settled[]; screen: ScreenModel }> {
  // replay() reports data and resize events in capture order, so the k-th callback is the
  // k-th non-input event; counting inputs ahead of it places each frame between desk keys.
  const inputsBefore: number[] = [];
  let inputs = 0;
  for (const ev of loadFixture(name)) {
    if ("input" in ev) inputs++;
    else inputsBefore.push(inputs);
  }
  const frames: Settled[] = [];
  let k = 0;
  const screen = await replay(name, (s) => {
    const before = inputsBefore[k++];
    if (s.inSyncUpdate()) return;
    const snap = s.snapshot();
    frames.push({ inputsBefore: before, cols: snap.cols, result: analyzeScreen(agentOf(name), snap) });
  });
  return { frames, screen };
}

/** The last settled analysis before the driver's input number `input` (0-based) was typed. */
function lastBefore(frames: Settled[], input: number): ScreenDialog | null {
  const before = frames.filter((f) => f.inputsBefore <= input);
  return before[before.length - 1].result;
}

async function finalDialog(name: string): Promise<{ dialog: ScreenDialog | null; screen: ScreenModel }> {
  const screen = await replay(name, () => {});
  return { dialog: analyzeScreen(agentOf(name), screen.snapshot()), screen };
}

async function finalWith(name: string, extra: string): Promise<ScreenDialog | null> {
  const screen = await replay(name, () => {});
  await screen.write(extra);
  const dialog = analyzeScreen(agentOf(name), screen.snapshot());
  screen.dispose();
  return dialog;
}

function expectComplete(dialog: ScreenDialog | null): ScreenDialog {
  expect(dialog).not.toBeNull();
  expect(dialog!.reasons).toEqual([]);
  expect(dialog!.complete).toBe(true);
  return dialog!;
}

function expectIncomplete(dialog: ScreenDialog | null, reason: string): ScreenDialog {
  expect(dialog).not.toBeNull();
  expect(dialog!.complete).toBe(false);
  expect(dialog!.reasons).toContain(reason);
  return dialog!;
}

describe("analyzeScreen on real Claude 2.1.304 captures", () => {
  it("claude-bash: complete, header through option 1, headline is the command", async () => {
    const { dialog, screen } = await finalDialog("claude-bash");
    const d = expectComplete(dialog);
    expect(d.agent).toBe("claude");
    expect(d.kind).toBe("claude-bash");
    expect(d.approveKey).toBe("1");
    expect(d.headline).toBe("touch spike.txt");
    expect(d.card).toBe(
      [
        "Bash command",
        'Tip: auto mode handles these prompts for you — choose "switch to auto mode" below',
        "Create empty spike.txt file",
        "touch spike.txt",
        "Do you want to proceed?",
        "❯ 1. Yes",
      ].join("\n"),
    );
    screen.dispose();
  });

  it("claude-bash-multiline: complete, both loop lines and the warning on the card", async () => {
    const { dialog, screen } = await finalDialog("claude-bash-multiline");
    const d = expectComplete(dialog);
    expect(d.kind).toBe("claude-bash");
    expect(d.card).toContain("for i in 1 2; do");
    expect(d.card).toContain('echo "$i"; done');
    expect(d.card).toContain("A variable in this command can't be checked before it runs");
    expect(d.headline).toBe('for i in 1 2; do\necho "$i"; done');
    screen.dispose();
  });

  it("claude-write: complete, title, path and content on the card", async () => {
    const { dialog, screen } = await finalDialog("claude-write");
    const d = expectComplete(dialog);
    expect(d.kind).toBe("claude-file");
    expect(d.approveKey).toBe("1");
    expect(d.headline).toBe("Create a.txt");
    expect(d.card).toContain("Create file");
    expect(d.card).toContain("a.txt");
    expect(d.card).toContain("1 hi");
    expect(d.card.startsWith("Create file\n")).toBe(true);
    expect(d.card.endsWith("Do you want to create a.txt?\n❯ 1. Yes")).toBe(true);
    screen.dispose();
  });

  it("claude-edit: the create dialog and then the edit dialog are each complete", async () => {
    const { frames, screen } = await settledFrames("claude-edit");
    // Input 2 is the desk's "1" answering the create dialog.
    const create = expectComplete(lastBefore(frames, 2));
    expect(create.headline).toBe("Create b.txt");
    const d = expectComplete(frames[frames.length - 1].result);
    expect(d.kind).toBe("claude-file");
    expect(d.headline).toBe("Edit b.txt");
    for (const text of ["Edit file", "b.txt", "-x=1", "+x=2"]) expect(d.card).toContain(text);
    expect(d.card.endsWith("Do you want to make this edit to b.txt?\n❯ 1. Yes")).toBe(true);
    screen.dispose();
  });

  it("claude-edit: the frame with a bare … where the diff will go is Deny-only", async () => {
    const { frames, screen } = await settledFrames("claude-edit");
    // Input 4 submits the edit request; Claude's first frame of the edit dialog has "…" for the diff.
    const edit = frames.filter((f) => f.inputsBefore === 5 && f.result !== null);
    const first = expectIncomplete(edit[0].result, "content truncated on screen");
    // The "…" row starts at column 0, one left of the dialog's margin, so the rest keep one space.
    expect(first.card).toMatch(/^ Edit file\n b\.txt\n…\n Do you want to make this edit to b\.txt\?\n❯ 1\. Yes$/);
    screen.dispose();
  });

  it("claude-bash-resize: complete at 80 columns and again back at 120", async () => {
    const { frames, screen } = await settledFrames("claude-bash-resize");
    const last = expectComplete(frames[frames.length - 1].result);
    expect(last.headline).toBe("touch spike.txt");
    const narrow = frames.filter((f) => f.cols === 80);
    expect(narrow.length).toBeGreaterThan(0);
    const redrawn = expectComplete(narrow[narrow.length - 1].result);
    expect(redrawn.headline).toBe("touch spike.txt");
    // Between a resize and Claude's redraw the screen keeps rules of the old width; those few
    // frames fail the frame check and are Deny-only, never complete with a stale layout.
    for (const f of frames) {
      if (f.result && !f.result.complete) expect(f.result.reasons).toEqual(["dialog does not have its expected shape"]);
    }
    expect(frames.filter((f) => f.result && !f.result.complete).length).toBeLessThanOrEqual(4);
    screen.dispose();
  });
});

describe("analyzeScreen on real Codex 0.148.0 captures", () => {
  it("codex-command: complete, approve y, headline is the command", async () => {
    const { dialog, screen } = await finalDialog("codex-command");
    const d = expectComplete(dialog);
    expect(d.kind).toBe("codex-command");
    expect(d.approveKey).toBe("y");
    expect(d.headline).toBe("touch spike.txt");
    expect(d.card).toBe(
      [
        "Would you like to run the following command?",
        "",
        "Environment: local",
        "",
        "$ touch spike.txt",
        "",
        "› 1. Yes, proceed (y)",
      ].join("\n"),
    );
    screen.dispose();
  });

  it("codex-command-resize: every settled dialog frame, at 80 and 120 columns, is complete", async () => {
    const { frames, screen } = await settledFrames("codex-command-resize");
    expectComplete(frames[frames.length - 1].result);
    const shown = frames.map((f) => f.result).filter((r): r is ScreenDialog => r !== null);
    expect(shown.length).toBeGreaterThan(0);
    for (const r of shown) {
      expect(r.complete).toBe(true);
      expect(r.headline).toBe("touch spike.txt");
    }
    screen.dispose();
  });
});

describe("analyzeScreen on real opencode 1.18.35 captures", () => {
  it("opencode-bash: approvable only while Allow once is highlighted", async () => {
    const { frames, screen } = await settledFrames("opencode-bash");
    // Inputs: 0 prompt, 1 Enter, 2 Right, 3 Left.
    const initial = expectComplete(lastBefore(frames, 2));
    expect(initial.kind).toBe("opencode-permission");
    expect(initial.approveKey).toBe("\r");
    expect(initial.headline).toBe("touch spike.txt && ls -l spike.txt");
    expect(initial.card.startsWith("△ Permission required\n")).toBe(true);
    expect(initial.card).toContain("# Shell command");
    expect(initial.card).toContain("$ touch spike.txt && ls -l spike.txt");
    expect(initial.card).toMatch(/Allow once {3}Allow always {3}Reject/);
    expect(initial.card).not.toMatch(/[┃█▀]/);

    const afterRight = expectIncomplete(lastBefore(frames, 3), "selection not on Allow once");
    expect(afterRight.card).toBe(initial.card);

    expectComplete(frames[frames.length - 1].result);
    screen.dispose();
  });

  it("opencode-bash-leftwrap: Deny-only while Reject or Allow always is highlighted", async () => {
    const { frames, screen } = await settledFrames("opencode-bash-leftwrap");
    // Inputs: 0 prompt, 1 Enter, 2 Left (wraps to Reject), 3 Left (Allow always).
    expectComplete(lastBefore(frames, 2));
    expectIncomplete(lastBefore(frames, 3), "selection not on Allow once");
    expectIncomplete(frames[frames.length - 1].result, "selection not on Allow once");
    screen.dispose();
  });

  it("opencode-edit: Deny-only while the first layout shows a scrollbar, complete once it settles", async () => {
    const { frames, screen } = await settledFrames("opencode-edit");
    const shown = frames.map((f) => f.result).filter((r): r is ScreenDialog => r !== null);
    // opencode's first full frame of the dialog draws the diff panel at 4 rows with a █/▀
    // scrollbar; 16 ms later it relayouts to full height without one (see the fixture at t=10007).
    const first = expectIncomplete(shown[0], "panel scrolls; content may be hidden");
    expect(first.card).not.toMatch(/[█▀]/);
    const d = expectComplete(frames[frames.length - 1].result);
    expect(d.headline).toBe("Edit a.txt");
    expect(d.card).toContain("→ Edit a.txt");
    expect(d.card).toContain("1 + hi");
    screen.dispose();
  });
});

describe("analyzeScreen across every capture", () => {
  const names = readdirSync(FIXTURE_DIR)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => f.slice(0, -".jsonl".length));

  it("finds nothing before the dialog is drawn, and nothing for another agent's dialog", async () => {
    for (const name of names) {
      const { frames, screen } = await settledFrames(name);
      // Inputs 0 and 1 type the prompt and submit it, so no dialog exists before input 1.
      for (const f of frames.filter((fr) => fr.inputsBefore < 1)) expect(f.result, name).toBeNull();
      for (const other of ["claude", "codex", "opencode"] as AgentName[]) {
        if (other === agentOf(name)) continue;
        expect(analyzeScreen(other, screen.snapshot()), `${other} on ${name}`).toBeNull();
      }
      screen.dispose();
    }
  });

  it("a complete card always runs from the dialog's header to its approve option", async () => {
    const shape: Record<AgentName, [RegExp, RegExp]> = {
      claude: [/^(Bash command|Create file|Edit file)\n/, /\n❯ 1\. Yes$/],
      codex: [/^Would you like to run the following command\?\n/, /\n› 1\. Yes, proceed \(y\)$/],
      opencode: [/^△ Permission required\n/, /\nAllow once {3}Allow always {3}Reject\b[^\n]*$/],
    };
    for (const name of names) {
      const { frames, screen } = await settledFrames(name);
      const [head, tail] = shape[agentOf(name)];
      for (const f of frames) {
        if (!f.result?.complete) continue;
        expect(f.result.card, name).toMatch(head);
        expect(f.result.card, name).toMatch(tail);
        expect(f.result.card.length).toBeLessThanOrEqual(DIALOG_CAP);
      }
      screen.dispose();
    }
  });
});

describe("analyzeScreen against text imitating a dialog (written onto real final screens)", () => {
  // claude-bash's final screen: rows 4-5 (0-based) are blank transcript rows above the dialog,
  // the header is row 12, the command row 16, the option rows 19-20.
  it("a second Bash command header in the transcript makes the card Deny-only", async () => {
    expectIncomplete(await finalWith("claude-bash", `${CSI}5;1H Bash command`), "more than one dialog header on screen");
  });

  it("a header-like line the model prints with a bullet still counts", async () => {
    expectIncomplete(await finalWith("claude-bash", `${CSI}5;1H⏺ Edit file`), "more than one dialog header on screen");
  });

  it("a fake option row makes the card Deny-only", async () => {
    expectIncomplete(await finalWith("claude-bash", `${CSI}5;1H ❯ 1. Yes`), "more than one approve option on screen");
  });

  it("a fake question row makes the card Deny-only", async () => {
    expectIncomplete(
      await finalWith("claude-bash", `${CSI}5;1H  Do you want to proceed?`),
      "more than one question on screen",
    );
  });

  it("a moved selection makes the card Deny-only", async () => {
    expectIncomplete(await finalWith("claude-bash", `${CSI}20;2H ${CSI}21;2H❯`), "selection moved");
  });

  it("a dialog whose header is off screen is Deny-only and says so on the card", async () => {
    const d = expectIncomplete(await finalWith("claude-bash", `${CSI}13;1H${CSI}2K`), "dialog header not on screen");
    expect(d.card).toMatch(/^… \[start of the dialog not visible/);
    expect(d.card.endsWith("❯ 1. Yes")).toBe(true);
  });

  it("a header the full-width rule does not open is Deny-only", async () => {
    expectIncomplete(await finalWith("claude-bash", `${CSI}12;1H${CSI}2K`), "dialog does not have its expected shape");
  });

  it("Claude's truncation marker inside the dialog makes the card Deny-only", async () => {
    expectIncomplete(
      await finalWith("claude-write", `${CSI}15;1H${CSI}2K  … +12 lines (ctrl+o to expand)`),
      "content truncated on screen",
    );
  });

  it("a second Codex header in the transcript makes the card Deny-only", async () => {
    expectIncomplete(
      await finalWith("codex-command", `${CSI}20;1H  Would you like to run the following command?`),
      "more than one dialog header on screen",
    );
  });

  it("a second opencode header makes the card Deny-only", async () => {
    expectIncomplete(
      await finalWith("opencode-bash", `${CSI}10;1H  ┃  △ Permission required`),
      "more than one dialog header on screen",
    );
  });

  it("a wide character before opencode's option labels makes the card Deny-only", async () => {
    // 漢 takes cells 3-4 but one string index, so string indices no longer equal cell columns.
    const d = expectIncomplete(
      await finalWith("opencode-bash", `${CSI}38;4H漢`),
      "option row has characters of unknown width",
    );
    expect(d.approveKey).toBe("\r");
  });

  it("an unreadable opencode highlight makes the card Deny-only", async () => {
    expectIncomplete(
      await finalWith("opencode-bash", `${CSI}38;7H${CSI}0mAllow once`),
      "highlight not readable",
    );
  });

  it("a scrollbar thumb right after text running up to it makes the card Deny-only", async () => {
    // Stop at opencode-edit's first settled dialog frame, whose 4-row diff panel has a █/▀ thumb.
    const screen = new ScreenModel(120, 40);
    for (const ev of loadFixture("opencode-edit")) {
      if (!("data" in ev)) continue;
      await screen.write(ev.data);
      if (!screen.inSyncUpdate() && analyzeScreen("opencode", screen.snapshot())) break;
    }
    const before = screen.snapshot();
    const thumb = before.lines[28].search(/[█▀]/);
    expect(thumb).toBeGreaterThan(5);
    // Fill the diff rows from column 5 up to the thumb, so no space separates text and glyph.
    for (let r = 28; r <= 31; r++) await screen.write(`${CSI}${r + 1};6H${"x".repeat(thumb - 5)}`);
    const snap = screen.snapshot();
    expect(snap.lines[28]).toMatch(/x█$/);
    const d = expectIncomplete(analyzeScreen("opencode", snap), "panel scrolls; content may be hidden");
    expect(d.card).not.toMatch(/[█▀]/);
    screen.dispose();
  });

  it("a real option row without its question never lets an earlier fake dialog stand in", async () => {
    // Clear the real question (row 18) and print a fake question and option in the transcript.
    const fake = `${CSI}19;1H${CSI}2K${CSI}5;1H Do you want to proceed?${CSI}6;1H ❯ 1. Yes`;
    expect(await finalWith("claude-bash", fake)).toBeNull();
  });

  it("a fake Codex option above a changed real option is never approvable", async () => {
    // Real option row 32 no longer reads "Yes, proceed"; a fake one sits in the transcript. The
    // changed row heads the dialog's real menu (options 2 and 3 follow it), so it reads as an
    // unrecognised menu under model text: no card, and selectionOnScreen holds prompts back.
    const fake = `${CSI}33;1H${CSI}2K› 1. Yes, run it${CSI}20;1H› 1. Yes, proceed (y)`;
    expect(await finalWith("codex-command", fake)).toBeNull();
  });

  it("a look-alike option row below a real Codex dialog makes it Deny-only, not hidden", async () => {
    // Row 35 is blank, between option 3 and the footer.
    const d = expectIncomplete(
      await finalWith("codex-command", `${CSI}36;1H    1. Yes whatever`),
      "unexpected option row below the dialog",
    );
    expect(d.headline).toBe("touch spike.txt");
    expect(d.card).toMatch(/^Would you like to run the following command\?\n/);
    expect(d.card).toMatch(/\n› 1\. Yes, proceed \(y\)$/);
  });

  it("a look-alike option row below a real Claude dialog makes it Deny-only, not hidden", async () => {
    // Row 23 is blank, between option 4 and the footer.
    const d = expectIncomplete(
      await finalWith("claude-bash", `${CSI}24;1H    1. Yes whatever`),
      "unexpected option row below the dialog",
    );
    expect(d.headline).toBe("touch spike.txt");
    expect(d.card).toMatch(/^Bash command\n/);
    expect(d.card.endsWith("❯ 1. Yes")).toBe(true);
  });

  it.each([
    [
      "claude",
      [
        "─".repeat(120),
        " Bash command",
        "╌".repeat(120),
        "   touch spike.txt",
        "╌".repeat(120),
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
        "",
      ],
    ],
    [
      "codex",
      ["  Would you like to run the following command?", "", "  $ touch spike.txt", "", "› 1. Yes, proceed (y)", ""],
    ],
  ] as const)(
    "%s: model text imitating a dialog above a real selection menu raises no card, and still blocks prompts",
    async (agent, fake) => {
      // The trust menu's "❯ 1. Yes, proceed" is option-like but not this agent's option: the menu
      // is the agent's, the dialog above it is the model's.
      const trust = BLOCKING_SCREENS["claude folder trust"].replace(/^\u001b\[2J\u001b\[H/, "");
      const screen = new ScreenModel(120, 40);
      await screen.write(`\u001b[2J\u001b[H${fake.join("\r\n")}\r\n${trust}`);
      expect(analyzeScreen(agent, screen.snapshot())).toBeNull();
      expect(selectionOnScreen(screen.snapshot())).toBe(true);
      screen.dispose();
    },
  );

  it("an opencode permission kind without a capture is Deny-only", async () => {
    // Row 26 is "  ┃    → Edit a.txt"; the arrow is at column 7.
    expectIncomplete(await finalWith("opencode-edit", `${CSI}27;8H→ Fetch a.txt`), "unrecognised permission kind");
  });

  it("a card over DIALOG_CAP is Deny-only and capped", async () => {
    const screen = new ScreenModel(120, 60);
    const rule = (glyph: string) => glyph.repeat(120);
    const rows = [
      rule("─"),
      " Bash command",
      rule("╌"),
      ...Array.from({ length: 25 }, (_, i) => ` echo ${String(i).padStart(2, "0")} ${"x".repeat(100)}`),
      rule("╌"),
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
    ];
    await screen.write(rows.join("\r\n"));
    const d = expectIncomplete(analyzeScreen("claude", screen.snapshot()), "dialog too long for the card");
    expect(d.card.length).toBeLessThanOrEqual(DIALOG_CAP);
    expect(d.card.endsWith("❯ 1. Yes")).toBe(true);
    expect(d.headline.length).toBeLessThanOrEqual(500);
    screen.dispose();
  });
});

describe("selectionOnScreen (blocks phone prompts only)", () => {
  const captures = readdirSync(FIXTURE_DIR)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => f.replace(/\.jsonl$/, ""));

  it.each(captures)("%s: fires on exactly the settled frames that show a known dialog", async (name) => {
    let frames = 0;
    const mismatches: string[] = [];
    const screen = await replay(name, (s) => {
      if (s.inSyncUpdate()) return;
      frames++;
      const snap = s.snapshot();
      const dialog = analyzeScreen(agentOf(name), snap) !== null;
      if (selectionOnScreen(snap) !== dialog) mismatches.push(`frame ${frames}: dialog=${dialog}`);
    });
    expect(frames).toBeGreaterThan(0);
    expect(mismatches).toEqual([]);
    screen.dispose();
  });

  async function screenOf(bytes: string): Promise<ScreenModel> {
    const screen = new ScreenModel(120, 40);
    await screen.write(bytes);
    return screen;
  }

  it.each(Object.entries(BLOCKING_SCREENS))("%s: blocks, with no card for any agent", async (_name, bytes) => {
    const screen = await screenOf(bytes);
    expect(selectionOnScreen(screen.snapshot())).toBe(true);
    for (const agent of ["claude", "codex", "opencode"] as const) expect(analyzeScreen(agent, screen.snapshot())).toBeNull();
    screen.dispose();
  });

  it("an idle prompt under a numbered list in the model's prose does not block", async () => {
    const screen = await screenOf(IDLE_WITH_LIST);
    expect(selectionOnScreen(screen.snapshot())).toBe(false);
    screen.dispose();
  });
});
