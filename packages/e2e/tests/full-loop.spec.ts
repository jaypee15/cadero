// packages/mobile/tests/e2e/full-loop.spec.ts
// The spec's contract test: pair → live terminal → prompt → intercept →
// approve → continuation, in a real browser against the real stack.
// The CLI sessions (and their line-oriented stub agents, which print real
// agent dialog captures) come from global setup; tests run serially and in
// order (workers: 1).
import { existsSync, rmSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const E2E_TOKEN = process.env.CADERO_E2E_TOKEN as string;
const PAYLOAD = process.env.CADERO_E2E_PAYLOAD as string;

async function pair(page: Page, payload: string = PAYLOAD, css?: string): Promise<void> {
  await page.goto(`/app?token-not-used#token=${E2E_TOKEN}`);
  // Applied before the terminal exists, so its very first fit (and the size it sends) obeys it.
  if (css) await page.addStyleTag({ content: css });
  // Manual paste lives behind the Advanced disclosure.
  await page.getByRole("button", { name: /advanced.*paste the pairing payload/i }).click();
  await page.getByPlaceholder(/paste the pairing payload/i).fill(payload);
  await page.getByRole("button", { name: /pair manually/i }).click();
  const prompt = page.getByPlaceholder(/prompt the agent/i);
  // The prompt input only enables once the session is live; fill and the
  // visibility assertion below auto-wait for that.
  await expect(prompt).toBeVisible({ timeout: 30000 });
}

// xterm's DOM renderer can split one row across per-character spans; assert
// on the concatenated user-visible text rather than any single span.
async function expectTerminalText(page: Page, marker: string, timeout: number): Promise<void> {
  await expect(async () => {
    const text = await page.evaluate(() => {
      const rows = document.querySelector(".xterm-rows");
      const value = rows ? (rows as HTMLElement).innerText : document.body.innerText;
      return value.replace(/\s+/g, " ");
    });
    expect(text).toContain(marker);
  }).toPass({ timeout });
}

async function sendPrompt(page: Page, text: string): Promise<void> {
  const prompt = page.getByPlaceholder(/prompt the agent/i);
  await prompt.fill(text);
  await prompt.press("Enter");
}

async function terminalText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const rows = document.querySelector(".xterm-rows");
    const value = rows ? (rows as HTMLElement).innerText : document.body.innerText;
    return value.replace(/\s+/g, " ");
  });
}

/** Asks the stub agent for its PTY size; each ask carries its own tag so an old answer never counts. */
let sizeAsks = 0;
async function ptySize(page: Page): Promise<{ rows: number; cols: number }> {
  const tag = ++sizeAsks;
  await sendPrompt(page, `size ${tag}`);
  const pattern = new RegExp(`SIZE\\[${tag}\\]:(\\d+) (\\d+)`);
  let match: RegExpMatchArray | null = null;
  await expect(async () => {
    match = (await terminalText(page)).match(pattern);
    expect(match).not.toBeNull();
  }).toPass({ timeout: 15000 });
  const [, rows, cols] = match as unknown as RegExpMatchArray;
  return { rows: Number(rows), cols: Number(cols) };
}

/**
 * The stubs draw real agent dialogs captured at 120x40, and the CLI reads dialogs from a screen
 * sized like the agent's PTY, which follows the phone's terminal. So size the phone's terminal to
 * 120x40: measure its cells from the size it fits now, then resize its container cell by cell
 * until the fit lands there (the fit addon floors whole pixels and reserves a scrollbar).
 */
async function sizeTerminalForDialogs(page: Page): Promise<void> {
  const current = await ptySize(page);
  const fitted = await page.evaluate(async ({ rows, cols }) => {
    const screen = document.querySelector<HTMLElement>(".xterm-screen")!;
    const host = document.querySelector<HTMLElement>(".xterm")!.parentElement!;
    const start = screen.getBoundingClientRect();
    const cellWidth = start.width / cols;
    const cellHeight = start.height / rows;
    const dims = () => ({
      cols: Math.round(screen.getBoundingClientRect().width / cellWidth),
      rows: document.querySelector(".xterm-rows")!.children.length,
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
    host.style.flex = "none";
    host.style.maxWidth = "none";
    host.style.maxHeight = "none";
    let width = host.getBoundingClientRect().width;
    let height = host.getBoundingClientRect().height;
    for (let attempt = 0; attempt < 8; attempt++) {
      const now = dims();
      if (now.cols === 120 && now.rows === 40) break;
      width += (120 - now.cols) * cellWidth;
      height += (40 - now.rows) * cellHeight;
      host.style.width = `${width}px`;
      host.style.height = `${height}px`;
      await settle();
    }
    return dims();
  }, current);
  expect(fitted).toEqual({ cols: 120, rows: 40 });
  // The phone sends its new size; the agent's PTY (and the CLI's screen) follow.
  await expect(async () => {
    expect(await ptySize(page)).toEqual({ rows: 40, cols: 120 });
  }).toPass({ timeout: 30000 });
}

test("pair, watch terminal, prompt the agent", async ({ page }) => {
  await pair(page);
  // Regression guard: the xterm stylesheet must be applied (the keyboard
  // helper textarea is moved off-screen and hidden by xterm.css). Missing
  // xterm.css renders it as a visible default textarea and breaks layout —
  // invisible output on a real device even though the DOM has the text.
  await expect(async () => {
    const styled = await page.evaluate(() => {
      const helper = document.querySelector<HTMLElement>(".xterm-helper-textarea");
      if (!helper) return false;
      const cs = getComputedStyle(helper);
      return cs.position === "absolute" && cs.opacity === "0";
    });
    expect(styled).toBe(true);
  }).toPass({ timeout: 15000 });
  const prompt = page.getByPlaceholder(/prompt the agent/i);
  await prompt.fill("say hi");
  await prompt.press("Enter");
  await expectTerminalText(page, "ECHO:say hi", 30000);
});

test("intercept overlay approves a real Claude Bash dialog", async ({ page }) => {
  await pair(page);
  await sizeTerminalForDialogs(page);
  await sendPrompt(page, "danger");
  await expect(page.getByRole("button", { name: /approve/i })).toBeVisible({ timeout: 30000 });
  // The card shows the dialog's headline: the command of the Bash dialog on screen.
  await expect(page.locator("pre").filter({ hasText: "touch spike.txt" })).toBeVisible();
  await page.getByRole("button", { name: /approve/i }).click();
  // The stub reports APPROVED-RESULT only for Claude's approve key "1".
  await expectTerminalText(page, "APPROVED-RESULT", 30000);
});

const PAYLOAD_OPENCODE = process.env.CADERO_E2E_PAYLOAD_OPENCODE as string;

test("opencode: a real permission dialog surfaces on the phone and approves", async ({ page }) => {
  await pair(page, PAYLOAD_OPENCODE);
  await sizeTerminalForDialogs(page);
  await sendPrompt(page, "danger");
  await expect(page.getByRole("button", { name: /approve/i })).toBeVisible({ timeout: 30000 });
  await expect(page.locator("pre").filter({ hasText: "touch spike.txt && ls -l spike.txt" })).toBeVisible();
  await page.getByRole("button", { name: /approve/i }).click();
  // "Allow once" is highlighted, so approval is a bare Enter.
  await expectTerminalText(page, "APPROVED-RESULT", 30000);
});

const PAYLOAD_CODEX = process.env.CADERO_E2E_PAYLOAD_CODEX as string;

test("codex: a real command dialog surfaces on the phone and approves", async ({ page }) => {
  await pair(page, PAYLOAD_CODEX);
  await sizeTerminalForDialogs(page);
  await sendPrompt(page, "danger");
  await expect(page.getByRole("button", { name: /approve/i })).toBeVisible({ timeout: 30000 });
  await expect(page.locator("pre").filter({ hasText: "touch spike.txt" })).toBeVisible();
  await page.getByRole("button", { name: /approve/i }).click();
  // Codex approves with "y".
  await expectTerminalText(page, "APPROVED-RESULT", 30000);
  // Once the dialog is gone, phone prompts reach the agent again, after the CLI's hold: a prompt
  // sent right as a dialog closes is dropped, since its Enter or digit could answer the next one.
  // Coupled to PROMPT_HOLD_MS (2000) in packages/cli/src/daemon/promptText.ts.
  await page.waitForTimeout(2500);
  await sendPrompt(page, "hello codex");
  await expectTerminalText(page, "ECHO:hello codex", 30000);
});

const PAYLOAD_TRUST = process.env.CADERO_E2E_PAYLOAD_TRUST as string;

test("a trust menu at agent spawn holds the phone's prompt back and raises no card", async ({ page }) => {
  await pair(page, PAYLOAD_TRUST);
  // The menu was drawn before the phone joined; catch-up shows it.
  await expectTerminalText(page, "Do you trust the files in this folder?", 30000);
  await sendPrompt(page, "hello");
  // The prompt waits up to 1s for the screen to settle, then is dropped; the stub prints
  // key=[..] for any byte that reaches it.
  await page.waitForTimeout(3500);
  expect(await terminalText(page)).not.toContain("key=[");
  await expect(page.getByRole("button", { name: /approve/i })).toHaveCount(0);
});

const PAYLOAD_LATE = process.env.CADERO_E2E_PAYLOAD_LATE as string;
/** Created by the late stub once the dialog's bytes are on its PTY. */
const LATE_DRAWN = process.env.CADERO_E2E_LATE_DRAWN as string;

test("a phone that joins after the dialog is up still gets the card and approves it", async ({ browser }) => {
  // First phone: size the agent's PTY to the capture's 120x40, then arm the dialog and leave.
  const first = await browser.newContext();
  const page = await first.newPage();
  await pair(page, PAYLOAD_LATE);
  await sizeTerminalForDialogs(page);
  const fitted = await page.evaluate(() => {
    const host = document.querySelector<HTMLElement>(".xterm")!.parentElement!;
    return { width: host.style.width, height: host.style.height, screen: document.querySelector(".xterm-screen")!.getBoundingClientRect().width };
  });
  // A retry runs against the same stub: only a marker from this attempt's dialog counts.
  rmSync(LATE_DRAWN, { force: true });
  await sendPrompt(page, "danger-later");
  await expectTerminalText(page, "LATER-ARMED", 30000);
  await first.close();
  // The stub draws the real Claude Bash dialog 4s after arming: the card is raised with no phone
  // in the room, and the relay replays nothing. Wait until the dialog is on the CLI's PTY, then
  // give the CLI a moment to render and raise it, so the late phone cannot be in the room when
  // the card is first sent: without the CLI's re-send it never sees one.
  await expect.poll(() => existsSync(LATE_DRAWN), { timeout: 30000 }).toBe(true);
  await new Promise((r) => setTimeout(r, 1000));

  // The late phone fits 120x40 from its first resize, so the dialog on the CLI's screen is
  // unchanged and only the CLI's periodic re-send can bring the card.
  const second = await browser.newContext();
  const late = await second.newPage();
  const css = `div:has(> .xterm) { flex: none !important; max-width: none !important; max-height: none !important; width: ${fitted.width} !important; height: ${fitted.height} !important; }`;
  await pair(late, PAYLOAD_LATE, css);
  await expect(async () => {
    const dims = await late.evaluate(() => ({
      rows: document.querySelector(".xterm-rows")?.children.length,
      screen: document.querySelector(".xterm-screen")?.getBoundingClientRect().width,
    }));
    expect(dims).toEqual({ rows: 40, screen: fitted.screen });
  }).toPass({ timeout: 15000 });
  await expect(late.getByRole("button", { name: /approve/i })).toBeVisible({ timeout: 30000 });
  await expect(late.locator("pre").filter({ hasText: "touch spike.txt" })).toBeVisible();
  await late.getByRole("button", { name: /approve/i }).click();
  // Claude's approve key "1".
  await expectTerminalText(late, "key=[31]", 30000);
  await second.close();
});
