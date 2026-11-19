// packages/protocol/tests/events.test.ts
import { describe, expect, it } from "vitest";
import { WireEventSchema } from "../src/events.js";

describe("wire event schema rejections", () => {
  it("rejects a bad agent enum in INTERCEPT_REQUIRED", () => {
    const result = WireEventSchema.safeParse({
      event: "INTERCEPT_REQUIRED",
      meta: { session_id: "s" },
      payload: { agent: "gemini", reason: "EXECUTE_COMMAND", command: "ls" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects an empty prompt in EXECUTE_AGENT_PROMPT", () => {
    const result = WireEventSchema.safeParse({
      event: "EXECUTE_AGENT_PROMPT",
      meta: { session_id: "s" },
      payload: { prompt: "" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects an empty reason in SESSION_ENDED", () => {
    const result = WireEventSchema.safeParse({
      event: "SESSION_ENDED",
      meta: { session_id: "s" },
      payload: { code: 0, reason: "" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a bad timestamp in meta", () => {
    const result = WireEventSchema.safeParse({
      event: "HEARTBEAT",
      meta: { session_id: "s", timestamp: -1 },
      payload: {},
    });
    expect(result.success).toBe(false);
    const fractional = WireEventSchema.safeParse({
      event: "HEARTBEAT",
      meta: { session_id: "s", timestamp: 1.5 },
      payload: {},
    });
    expect(fractional.success).toBe(false);
  });

  it("rejects an empty session_id in meta", () => {
    const result = WireEventSchema.safeParse({
      event: "HEARTBEAT",
      meta: { session_id: "" },
      payload: {},
    });
    expect(result.success).toBe(false);
  });

  it("rejects unknown event types", () => {
    const result = WireEventSchema.safeParse({
      event: "SOMETHING_ELSE",
      meta: { session_id: "s" },
      payload: {},
    });
    expect(result.success).toBe(false);
  });

  it("accepts TERMINAL_CATCHUP_REQUEST with an empty payload", () => {
    const result = WireEventSchema.safeParse({
      event: "TERMINAL_CATCHUP_REQUEST",
      meta: { session_id: "mobile" },
      payload: {},
    });
    expect(result.success).toBe(true);
  });

  it("rejects TERMINAL_CATCHUP_REQUEST with extra payload fields", () => {
    const result = WireEventSchema.safeParse({
      event: "TERMINAL_CATCHUP_REQUEST",
      meta: { session_id: "mobile" },
      payload: { extra: true },
    });
    expect(result.success).toBe(false);
  });
});

describe("machine events", () => {
  it("accepts a machine state with sessions", () => {
    const parsed = WireEventSchema.safeParse({
      event: "MACHINE_STATE",
      meta: { session_id: "machine" },
      payload: {
        machine: { label: "MacBook" },
        sessions: [
          { id: "s_ab12cd", agent: "claude", cwd: "/w/cadence", title: "cadence", started_at: 1, desk_attached: true },
        ],
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts a state request and rejects bad sessions", () => {
    expect(
      WireEventSchema.safeParse({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "x" }, payload: {} }).success,
    ).toBe(true);
    expect(
      WireEventSchema.safeParse({
        event: "MACHINE_STATE",
        meta: { session_id: "machine" },
        payload: { machine: { label: "M" }, sessions: [{ id: "s_1", agent: "bash", cwd: "/", title: "/", started_at: 1, desk_attached: false }] },
      }).success,
    ).toBe(false);
  });
});

describe("approval events", () => {
  const meta = { session_id: "s_ab12cd" };
  it("accepts pending, cleared and answer", () => {
    for (const event of [
      { event: "APPROVAL_PENDING", meta, payload: { approval_id: "a_1", agent: "claude", command: "touch x", prompt: "Do you want to proceed?", complete: true } },
      { event: "APPROVAL_CLEARED", meta, payload: { approval_id: "a_1", outcome: "desk" } },
      { event: "ANSWER_APPROVAL", meta, payload: { approval_id: "a_1", decision: "DENY" } },
    ]) {
      expect(WireEventSchema.safeParse(event).success).toBe(true);
    }
  });

  it("rejects unknown outcomes and decisions", () => {
    expect(WireEventSchema.safeParse({ event: "APPROVAL_CLEARED", meta, payload: { approval_id: "a", outcome: "maybe" } }).success).toBe(false);
    expect(WireEventSchema.safeParse({ event: "ANSWER_APPROVAL", meta, payload: { approval_id: "a", decision: "ALWAYS" } }).success).toBe(false);
  });

  it("machine sessions may carry a pending approval and keep its fields", () => {
    const parsed = WireEventSchema.safeParse(machineWithPending({ approval_id: "a_1", agent: "codex", command: "ls", complete: false }));
    expect(parsed.success).toBe(true);
    const sessions = parsed.success && parsed.data.event === "MACHINE_STATE" ? parsed.data.payload.sessions : [];
    expect(sessions[0]?.pending_approval).toEqual({ approval_id: "a_1", agent: "codex", command: "ls", complete: false });
  });

  it("rejects a pending approval with an unknown agent or empty id", () => {
    expect(WireEventSchema.safeParse(machineWithPending({ approval_id: "a_1", agent: "bash", command: "ls", complete: true })).success).toBe(false);
    expect(WireEventSchema.safeParse(machineWithPending({ approval_id: "", agent: "codex", command: "ls", complete: true })).success).toBe(false);
  });

  it("requires a boolean complete flag on pending approvals", () => {
    expect(WireEventSchema.safeParse(machineWithPending({ approval_id: "a_1", agent: "codex", command: "ls" })).success).toBe(false);
    expect(WireEventSchema.safeParse(machineWithPending({ approval_id: "a_1", agent: "codex", command: "ls", complete: "yes" })).success).toBe(false);
    const pendingEvent = (payload: Record<string, unknown>) => ({ event: "APPROVAL_PENDING", meta, payload: { approval_id: "a_1", agent: "claude", command: "x", prompt: "p", ...payload } });
    expect(WireEventSchema.safeParse(pendingEvent({})).success).toBe(false);
    expect(WireEventSchema.safeParse(pendingEvent({ complete: 1 })).success).toBe(false);
    expect(WireEventSchema.safeParse(pendingEvent({ complete: false })).success).toBe(true);
  });
});

describe("approval field bounds", () => {
  const meta = { session_id: "s_ab12cd" };
  const pending = (overrides: Record<string, unknown>) => ({
    event: "APPROVAL_PENDING",
    meta,
    payload: { approval_id: "a_1", agent: "claude", command: "touch x", prompt: "Do you want to proceed?", complete: true, ...overrides },
  });

  it("accepts command at 500 and prompt at 2000 chars, rejecting one more", () => {
    expect(WireEventSchema.safeParse(pending({ command: "c".repeat(500) })).success).toBe(true);
    expect(WireEventSchema.safeParse(pending({ command: "c".repeat(501) })).success).toBe(false);
    expect(WireEventSchema.safeParse(pending({ prompt: "p".repeat(2000) })).success).toBe(true);
    expect(WireEventSchema.safeParse(pending({ prompt: "p".repeat(2001) })).success).toBe(false);
  });

  it("accepts approval_id at 64 chars and rejects 65", () => {
    expect(WireEventSchema.safeParse(pending({ approval_id: "a".repeat(64) })).success).toBe(true);
    expect(WireEventSchema.safeParse(pending({ approval_id: "a".repeat(65) })).success).toBe(false);
  });
});

function machineWithPending(pending_approval: unknown) {
  return {
    event: "MACHINE_STATE",
    meta: { session_id: "machine" },
    payload: {
      machine: { label: "M" },
      sessions: [{ id: "s_1", agent: "codex", cwd: "/", title: "/", started_at: 1, desk_attached: false, pending_approval }],
    },
  };
}

describe("legacy intercept approval ids", () => {
  const meta = { session_id: "s" };
  const intercept = (extra: Record<string, unknown>) => ({
    event: "INTERCEPT_REQUIRED",
    meta,
    payload: { agent: "claude", reason: "EXECUTE_COMMAND", command: "touch x", ...extra },
  });
  const resolve = (extra: Record<string, unknown>) => ({
    event: "RESOLVE_INTERCEPT",
    meta,
    payload: { decision: "APPROVE", input_payload: null, ...extra },
  });

  it("carries approval_id and complete on INTERCEPT_REQUIRED and approval_id on RESOLVE_INTERCEPT", () => {
    const req = WireEventSchema.parse(intercept({ approval_id: "a_1", complete: false }));
    expect(req.payload).toMatchObject({ approval_id: "a_1", complete: false });
    const res = WireEventSchema.parse(resolve({ approval_id: "a_1" }));
    expect(res.payload).toMatchObject({ approval_id: "a_1" });
  });

  it("still parses frames from older peers that omit them", () => {
    expect(WireEventSchema.safeParse(intercept({})).success).toBe(true);
    expect(WireEventSchema.safeParse(resolve({})).success).toBe(true);
  });

  it("bounds approval_id and types complete", () => {
    expect(WireEventSchema.safeParse(intercept({ approval_id: "a".repeat(65) })).success).toBe(false);
    expect(WireEventSchema.safeParse(intercept({ approval_id: "" })).success).toBe(false);
    expect(WireEventSchema.safeParse(intercept({ complete: "yes" })).success).toBe(false);
    expect(WireEventSchema.safeParse(resolve({ approval_id: "a".repeat(65) })).success).toBe(false);
  });
});

describe("refused prompts", () => {
  const meta = { session_id: "s_1" };

  it("accepts every reason the daemon drops a prompt for", () => {
    for (const reason of ["approval-pending", "approval-just-cleared", "screen-busy", "queue-full"]) {
      expect(WireEventSchema.safeParse({ event: "PROMPT_REFUSED", meta, payload: { reason } }).success).toBe(true);
    }
  });

  it("rejects an unknown or missing reason", () => {
    expect(WireEventSchema.safeParse({ event: "PROMPT_REFUSED", meta, payload: { reason: "nope" } }).success).toBe(false);
    expect(WireEventSchema.safeParse({ event: "PROMPT_REFUSED", meta, payload: {} }).success).toBe(false);
  });

  it("carries an optional bounded prompt_id on prompts and their refusals", () => {
    const prompt = (prompt_id: unknown) =>
      WireEventSchema.safeParse({ event: "EXECUTE_AGENT_PROMPT", meta, payload: { prompt: "hi", prompt_id } }).success;
    const refusal = (prompt_id: unknown) =>
      WireEventSchema.safeParse({ event: "PROMPT_REFUSED", meta, payload: { reason: "screen-busy", prompt_id } }).success;
    for (const check of [prompt, refusal]) {
      expect(check(undefined)).toBe(true);
      expect(check("p_1")).toBe(true);
      expect(check("x".repeat(64))).toBe(true);
      expect(check("x".repeat(65))).toBe(false);
      expect(check("")).toBe(false);
      expect(check(7)).toBe(false);
    }
  });
});
