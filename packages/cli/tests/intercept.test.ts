import { describe, expect, it } from "vitest";
import { detectIntercept, findIntercept, isSafeCommand } from "../src/intercept.js";

describe("detectIntercept", () => {
  it("catches claude tool-confirmation prompts and extracts the command", () => {
    const chunk =
      "\u001b[36mClaude wants to run:\u001b[0m\nnpm run build\nDo you want to proceed? [y/N]";
    const hit = detectIntercept("claude", chunk);
    expect(hit).not.toBeNull();
    expect(hit!.prompt).toContain("Do you want to proceed? [y/N]");
    expect(hit!.command).toBe("npm run build");
  });

  it("falls back to the prompt text when no command line precedes it", () => {
    const chunk = "Press Enter to continue";
    const hit = detectIntercept("claude", chunk);
    expect(hit).not.toBeNull();
    expect(hit!.command).toBe("Press Enter to continue");
  });

  it("catches opencode waiting-for-input markers", () => {
    const chunk = "…waiting for your input ›";
    expect(detectIntercept("opencode", chunk)).not.toBeNull();
  });

  it("passes ordinary output through", () => {
    expect(detectIntercept("claude", "I scanned the directory and found 3 files.")).toBeNull();
  });

  it("catches claude's workspace trust dialog with arrow-down + Enter approval", () => {
    const chunk =
      "Accessing workspace:\n /Users/x/cadence\n\n Quick safety check: Is this a project you created or one you trust?";
    const hit = detectIntercept("claude", chunk);
    expect(hit).not.toBeNull();
    expect(hit!.approveInput).toBe("\u001b[B|\r");
    expect(hit!.prompt).toContain("trust");
  });

  it("catches the trust dialog even when claude litters it with cursor moves", () => {
    // Real claude output positions every word: "Quick\x1b[8Gsafety\x1b[15Gcheck:…"
    const chunk =
      "\u001b[2GQuick\u001b[8Gsafety\u001b[15Gcheck:\u001b[22GIs\u001b[25Gthis\u001b[30Ga\u001b[32Gproject\u001b[40Gyou\u001b[44Gcreated\u001b[52Gor\u001b[55Gone\u001b[59Gyou\u001b[63Gtrust?\u001b[70G(Like\u001b[76Gyour";
    const hit = detectIntercept("claude", chunk);
    expect(hit).not.toBeNull();
    expect(hit!.approveInput).toBe("\u001b[B|\r");
    expect(hit!.prompt).toContain("trust");
  });
});

describe("opencode interception (probed 1.18.31)", () => {
  it("catches the permission dialog, extracting the command from the dialog body", () => {
    const chunk =
      "STUB-READY\n△ Permission required\n Shell command\n $ echo cadero-probe-marker\n Allow once  Allow always  Reject\n ⇆ select enter confirm";
    const hit = detectIntercept("opencode", chunk);
    expect(hit).not.toBeNull();
    expect(hit!.approveInput).toBe("\r");
    expect(hit!.prompt).toContain("Permission required");
    expect(hit!.command).toBe("echo cadero-probe-marker");
  });
});

describe("codex (probed 0.148.0)", () => {
  it("catches the directory trust dialog; Enter confirms preselected Yes", () => {
    const chunk =
      "You are in /tmp/work\n Do you trust the contents of this directory? Working with untrusted contents comes with higher risk of prompt injection.\n › 1. Yes, continue  2. No, quit Press enter to continue";
    const hit = detectIntercept("codex", chunk);
    expect(hit).not.toBeNull();
    expect(hit!.approveInput).toBe("\r");
    expect(hit!.prompt).toContain("trust the contents");
  });

  it("catches the trust dialog through cursor-positioned output", () => {
    const chunk =
      "\u001b[2GYou are in\u001b[12G/tmp/work Do you\u001b[30Gtrust the contents of this directory?";
    const hit = detectIntercept("codex", chunk);
    expect(hit).not.toBeNull();
    expect(hit!.approveInput).toBe("\r");
  });
});

describe("isSafeCommand", () => {
  it("matches after whitespace collapsing", () => {
    expect(isSafeCommand("npm  test", ["npm test"])).toBe(true);
    expect(isSafeCommand("npm run build", ["npm test"])).toBe(false);
  });
});

it("detects Claude's file dialogs and Codex's command dialog with explicit approve keys", () => {
  expect(findIntercept("claude", "Do you want to create a.txt?\n❯ 1. Yes\n")?.approveInput).toBe("1");
  const codex = findIntercept("codex", "Would you like to run the following command?\n\n  $ ls -la\n\n› 1. Yes, proceed (y)\n");
  expect(codex).toMatchObject({ command: "ls -la", approveInput: "y" });
});

describe("exact (one-line) command detection", () => {
  const bash = (body: string) => `Bash command\n\n${body}\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n`;

  it("marks a one-command-line Bash dialog exact", () => {
    const hit = findIntercept("claude", bash("  ls\n  List files"));
    expect(hit).toMatchObject({ command: "ls", exact: true, approveInput: "1" });
  });

  it("does not mark a multi-line command exact", () => {
    const hit = findIntercept("claude", bash("  ls\n  rm -rf ~/x\n  List files"));
    expect(hit?.exact).toBeFalsy();
  });

  it("does not mark a dialog with a long gap exact, even if the description is safe-looking", () => {
    const hit = findIntercept("claude", bash(`  ls\n${"  x".repeat(1)}\n${"y".repeat(450)}\n  git status`));
    expect(hit?.exact).toBeFalsy();
  });

  it("is not fooled by an earlier printed dialog", () => {
    const earlier = bash("  ls\n  List files");
    const later = bash("  ls\n  rm -rf ~/x\n  List files");
    expect(findIntercept("claude", earlier + later)?.exact).toBeFalsy();
    const codexEarlier = "Would you like to run the following command?\n\n  $ ls\n\n› 1. Yes, proceed (y)\n";
    const codexLater = "Would you like to run the following command?\n\n  $ rm -rf ~/x &&\n    ls\n\n› 1. Yes, proceed (y)\n";
    expect(findIntercept("codex", codexEarlier)?.exact).toBe(true);
    expect(findIntercept("codex", codexEarlier + codexLater)?.exact).toBeFalsy();
  });

  it("does not mark the generic line-before fallback exact", () => {
    expect(detectIntercept("claude", "git status\nDo you want to proceed? [y/N]")?.exact).toBeFalsy();
  });
});

describe("dialogs need their option lines", () => {
  it("ignores prose that merely resembles a dialog", () => {
    expect(findIntercept("claude", "Do you want to create a PR?")).toBeNull();
    expect(findIntercept("claude", "Should I allow this?\n")).toBeNull();
    expect(findIntercept("claude", "Allow me to explain?\n")).toBeNull();
    expect(findIntercept("codex", "Would you like to run the following command?")).toBeNull();
  });
});
