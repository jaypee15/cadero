import { describe, expect, it } from "vitest";
import { PromptGate, type PromptRefusalReason, type PromptTarget } from "../src/daemon/promptGate.js";
import { PROMPT_HOLD_MS } from "../src/daemon/promptText.js";

const NOW = 1_000_000;

/** A session whose every gate condition the test sets directly. */
function target(over: Partial<{ ended: boolean; settledWait: boolean; settled: boolean; dialog: boolean | "throws"; clearedAt: number }> = {}) {
  const state = { ended: false, settledWait: true, settled: true, dialog: false as boolean | "throws", clearedAt: -Infinity, ...over };
  const writes: string[] = [];
  const t: PromptTarget = {
    ended: () => state.ended,
    whenSettled: async () => state.settledWait,
    settled: () => state.settled,
    dialogOrPending: () => {
      if (state.dialog === "throws") throw new Error("analysis failed");
      return state.dialog;
    },
    clearedAt: () => state.clearedAt,
    write: (data) => writes.push(data),
  };
  return { t, writes };
}

async function outcome(over: Parameters<typeof target>[0]): Promise<{ writes: string[]; refusals: PromptRefusalReason[] }> {
  const { t, writes } = target(over);
  const refusals: PromptRefusalReason[] = [];
  new PromptGate(t, { now: () => NOW }).submit("hi\nthere", (r) => refusals.push(r));
  await new Promise((r) => setTimeout(r, 10));
  return { writes, refusals };
}

describe("PromptGate", () => {
  it("writes sanitized text and Enter when every check passes", async () => {
    expect(await outcome({})).toEqual({ writes: ["hi there\r"], refusals: [] });
  });

  it("checks in a fixed order: ended, then settled, then dialog, then the hold", async () => {
    const recent = NOW - PROMPT_HOLD_MS + 1;
    expect(await outcome({ ended: true, settled: false, dialog: true, clearedAt: recent })).toEqual({ writes: [], refusals: [] });
    expect(await outcome({ settledWait: false, dialog: true, clearedAt: recent })).toEqual({ writes: [], refusals: ["screen-busy"] });
    expect(await outcome({ settled: false, dialog: true, clearedAt: recent })).toEqual({ writes: [], refusals: ["screen-busy"] });
    expect(await outcome({ dialog: true, clearedAt: recent })).toEqual({ writes: [], refusals: ["approval-pending"] });
    expect(await outcome({ clearedAt: recent })).toEqual({ writes: [], refusals: ["approval-just-cleared"] });
    expect(await outcome({ clearedAt: NOW - PROMPT_HOLD_MS })).toEqual({ writes: ["hi there\r"], refusals: [] });
  });

  it("counts an analysis failure as a dialog", async () => {
    expect(await outcome({ dialog: "throws" })).toEqual({ writes: [], refusals: ["approval-pending"] });
  });

  it("drops prompts still waiting once closed, and ignores new ones, without a refusal", async () => {
    const { t, writes } = target();
    let release!: (v: boolean) => void;
    t.whenSettled = () => new Promise((r) => (release = r));
    const refusals: PromptRefusalReason[] = [];
    const gate = new PromptGate(t);
    gate.submit("waiting", (r) => refusals.push(r));
    await new Promise((r) => setTimeout(r, 0));
    gate.close();
    gate.submit("after", (r) => refusals.push(r));
    release(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(writes).toEqual([]);
    expect(refusals).toEqual([]);
  });
});
