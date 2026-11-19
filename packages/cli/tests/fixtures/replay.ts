import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ScreenModel } from "../../src/daemon/screen.js";

/** One line of a dialog capture: a PTY output chunk, keys the driver typed, or a PTY resize. */
export type FixtureEvent =
  | { t: number; data: string }
  | { t: number; input: string }
  | { t: number; resize: [number, number] };

export const FIXTURE_DIR = fileURLToPath(new URL("./dialogs/", import.meta.url));

/** The captures all started at this size (see docs/superpowers/notes/2026-10-20-dialog-captures.md). */
const CAPTURE_COLS = 120;
const CAPTURE_ROWS = 40;

export function loadFixture(name: string): FixtureEvent[] {
  return readFileSync(`${FIXTURE_DIR}${name}.jsonl`, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as FixtureEvent);
}

/**
 * Plays a capture into a fresh ScreenModel and calls onFrame after each data chunk is parsed
 * and after each resize. Inputs are skipped: the screen only changes when the agent's output does.
 */
export async function replay(
  name: string,
  onFrame: (screen: ScreenModel, ev: FixtureEvent) => void | Promise<void>,
): Promise<ScreenModel> {
  const screen = new ScreenModel(CAPTURE_COLS, CAPTURE_ROWS);
  for (const ev of loadFixture(name)) {
    if ("data" in ev) {
      await screen.write(ev.data);
    } else if ("resize" in ev) {
      screen.resize(ev.resize[0], ev.resize[1]);
    } else {
      continue;
    }
    await onFrame(screen, ev);
  }
  return screen;
}

/**
 * Everything the agent printed in a capture, for a fake agent to print into a real PTY. With
 * `beforeInput`, only what it printed before the driver's input of that number (0-based) was typed.
 */
export function fixtureOutput(name: string, beforeInput = Infinity): string {
  let inputs = 0;
  let out = "";
  for (const ev of loadFixture(name)) {
    if ("input" in ev && inputs++ === beforeInput) break;
    if ("data" in ev) out += ev.data;
  }
  return out;
}
