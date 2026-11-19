// packages/protocol/src/events.ts
import { z } from "zod";

const metaSchema = z.object({
  session_id: z.string().min(1),
  timestamp: z.number().int().nonnegative().optional(),
});

const AgentEnum = z.enum(["claude", "opencode", "codex"]);
const approvalId = z.string().min(1).max(64);
const promptId = z.string().min(1).max(64);

export const TerminalDataSchema = z.object({
  event: z.literal("TERMINAL_DATA"),
  meta: metaSchema,
  payload: z.object({ chunk: z.string() }),
});

export const InterceptRequiredSchema = z.object({
  event: z.literal("INTERCEPT_REQUIRED"),
  meta: metaSchema,
  payload: z.object({
    agent: z.enum(["claude", "opencode", "codex"]),
    reason: z.string().min(1),
    command: z.string(),
    // Optional so older peers still parse. The id names the dialog this card shows; an answer
    // echoing it can never land on a dialog that replaced it. complete=false: Deny only.
    approval_id: approvalId.optional(),
    complete: z.boolean().optional(),
  }),
});

export const ResolveInterceptSchema = z.object({
  event: z.literal("RESOLVE_INTERCEPT"),
  meta: metaSchema,
  payload: z.object({
    decision: z.enum(["APPROVE", "DENY"]),
    input_payload: z.string().nullable(),
    /** The INTERCEPT_REQUIRED this answers. Absent from older phones. */
    approval_id: approvalId.optional(),
  }),
});

export const ExecuteAgentPromptSchema = z.object({
  event: z.literal("EXECUTE_AGENT_PROMPT"),
  meta: metaSchema,
  payload: z.object({
    prompt: z.string().min(1).max(20000),
    // Names this prompt so a PROMPT_REFUSED can say which one it was. Optional for older phones.
    prompt_id: promptId.optional(),
  }),
});

export const HeartbeatSchema = z.object({
  event: z.literal("HEARTBEAT"),
  meta: metaSchema,
  payload: z.object({}).strict(),
});

export const SessionEndedSchema = z.object({
  event: z.literal("SESSION_ENDED"),
  meta: metaSchema,
  payload: z.object({
    code: z.number().int(),
    reason: z.string().min(1),
  }),
});

export const TerminalResizeSchema = z.object({
  event: z.literal("TERMINAL_RESIZE"),
  meta: metaSchema,
  payload: z.object({
    cols: z.number().int().min(10).max(500),
    rows: z.number().int().min(5).max(300),
  }),
});

// The phone asks the daemon to replay its recent scrollback (the CLI holds
// the plaintext; the relay sees only ciphertext, so zero-knowledge holds).
// Sent on every join and after a reconnect gap; the phone resets its local
// buffer and redraws from the replay — reconnects become self-healing.
export const TerminalCatchupRequestSchema = z.object({
  event: z.literal("TERMINAL_CATCHUP_REQUEST"),
  meta: metaSchema,
  payload: z.object({}).strict(),
});

// The daemon saw an agent's permission dialog on screen; the phone shows a card.
export const ApprovalPendingSchema = z.object({
  event: z.literal("APPROVAL_PENDING"),
  meta: metaSchema,
  payload: z.object({
    approval_id: approvalId,
    agent: AgentEnum,
    command: z.string().max(500),
    prompt: z.string().max(2000),
    // Only a dialog provably whole on the card may be approved from the phone;
    // an incomplete card is Deny-only.
    complete: z.boolean(),
  }),
});

export const ApprovalClearedSchema = z.object({
  event: z.literal("APPROVAL_CLEARED"),
  meta: metaSchema,
  payload: z.object({
    approval_id: approvalId,
    outcome: z.enum(["approved", "denied", "desk", "ended"]),
  }),
});

// The only phone input that touches a dialog: approve or deny THE pending one.
export const AnswerApprovalSchema = z.object({
  event: z.literal("ANSWER_APPROVAL"),
  meta: metaSchema,
  payload: z.object({
    approval_id: approvalId,
    decision: z.enum(["APPROVE", "DENY"]),
  }),
});

// The daemon dropped a phone prompt instead of typing it (an open or just-closed dialog, a
// screen still catching up, or too many prompts waiting); the phone keeps the text and says why.
export const PromptRefusedSchema = z.object({
  event: z.literal("PROMPT_REFUSED"),
  meta: metaSchema,
  payload: z.object({
    reason: z.enum(["approval-pending", "approval-just-cleared", "screen-busy", "queue-full"]),
    /** The refused EXECUTE_AGENT_PROMPT's prompt_id; absent when it carried none. */
    prompt_id: promptId.optional(),
  }),
});

// A machine room multiplexes every daemon session; the phone learns which
// sessions exist (and which have a desk terminal attached) from this list.
export const MachineSessionSchema = z.object({
  id: z.string().min(1),
  agent: AgentEnum,
  cwd: z.string(),
  title: z.string(),
  started_at: z.number().int().nonnegative(),
  desk_attached: z.boolean(),
  pending_approval: z
    .object({ approval_id: approvalId, agent: AgentEnum, command: z.string().max(500), complete: z.boolean() })
    .optional(),
});

export const MachineStateSchema = z.object({
  event: z.literal("MACHINE_STATE"),
  meta: metaSchema,
  payload: z.object({
    machine: z.object({ label: z.string().min(1).max(64) }),
    sessions: z.array(MachineSessionSchema).max(200),
  }),
});

// The relay replays nothing, so the phone asks for the list whenever it
// (re)connects; the daemon also pushes it on every change and connect.
export const MachineStateRequestSchema = z.object({
  event: z.literal("MACHINE_STATE_REQUEST"),
  meta: metaSchema,
  payload: z.object({}).strict(),
});

export const WireEventSchema = z.discriminatedUnion("event", [
  TerminalDataSchema,
  InterceptRequiredSchema,
  ResolveInterceptSchema,
  ExecuteAgentPromptSchema,
  HeartbeatSchema,
  SessionEndedSchema,
  TerminalResizeSchema,
  TerminalCatchupRequestSchema,
  MachineStateSchema,
  MachineStateRequestSchema,
  ApprovalPendingSchema,
  ApprovalClearedSchema,
  AnswerApprovalSchema,
  PromptRefusedSchema,
]);

export type TerminalData = z.infer<typeof TerminalDataSchema>;
export type ApprovalPending = z.infer<typeof ApprovalPendingSchema>;
export type ApprovalCleared = z.infer<typeof ApprovalClearedSchema>;
export type AnswerApproval = z.infer<typeof AnswerApprovalSchema>;
export type PromptRefused = z.infer<typeof PromptRefusedSchema>;
export type InterceptRequired = z.infer<typeof InterceptRequiredSchema>;
export type ResolveIntercept = z.infer<typeof ResolveInterceptSchema>;
export type ExecuteAgentPrompt = z.infer<typeof ExecuteAgentPromptSchema>;
export type Heartbeat = z.infer<typeof HeartbeatSchema>;
export type SessionEnded = z.infer<typeof SessionEndedSchema>;
export type TerminalResize = z.infer<typeof TerminalResizeSchema>;
export type MachineSession = z.infer<typeof MachineSessionSchema>;
export type MachineState = z.infer<typeof MachineStateSchema>;
export type MachineStateRequest = z.infer<typeof MachineStateRequestSchema>;
export type WireEvent = z.infer<typeof WireEventSchema>;
