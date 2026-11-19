import type { WireEvent } from "@cadero/protocol";

export type SessionPhase = "need-pairing" | "connecting" | "live" | "closed";

export const GAP_MARKER = "\n[connection lost — output during the gap was not captured]\n";

/**
 * The name an answer gives the intercept it is for: the CLI's approval id, or for an older CLI
 * that sends none, the phone's own key.
 */
export function interceptKey(intercept: InterceptState): string {
  return intercept.approvalId ?? intercept.id;
}

export interface InterceptState {
  /** The phone's own key for this intercept (UI only). */
  id: string;
  agent: string;
  command: string;
  /** The CLI's name for the dialog; echoed in the answer so it can never land on a newer one. */
  approvalId?: string;
  /** false: the CLI could not read the whole dialog, so the card is Deny-only. Older CLIs omit it. */
  complete?: boolean;
}

export interface SessionState {
  phase: SessionPhase;
  intercept: InterceptState | null;
  gapped: boolean;
  chunkCount: number;
  closedReason?: string;
}

export type SessionAction =
  | { type: "PAIR_SCANNED" }
  | { type: "CONNECTED" }
  | { type: "EVENT"; event: WireEvent }
  | { type: "GAP" }
  | { type: "RESOLVED" }
  | { type: "CLOSED"; code: number; reason: string }
  | { type: "FATAL"; message: string };

export const initialSessionState: SessionState = {
  phase: "need-pairing",
  intercept: null,
  gapped: false,
  chunkCount: 0,
};

export function reduceSession(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case "PAIR_SCANNED":
      return { ...state, phase: "connecting" };
    case "CONNECTED":
      return { ...state, phase: "live" };
    case "GAP":
      return { ...state, gapped: true };
    case "RESOLVED":
      return { ...state, intercept: null };
    case "CLOSED":
      return {
        ...state,
        phase: "closed",
        closedReason: `relay closed the session (${action.code} ${action.reason})`,
      };
    case "FATAL":
      return { ...state, phase: "closed", closedReason: action.message };
    case "EVENT": {
      const event = action.event;
      if (event.event === "TERMINAL_DATA") {
        // Data flowing again clears the gap banner; the loss itself is
        // recorded in the terminal feed (Task 9 writes the gap marker text).
        return { ...state, chunkCount: state.chunkCount + 1, gapped: false };
      }
      if (event.event === "INTERCEPT_REQUIRED") {
        return {
          ...state,
          intercept: {
            id: `${event.meta.session_id}:${event.meta.timestamp ?? 0}`,
            agent: event.payload.agent,
            command: event.payload.command,
            ...(event.payload.approval_id !== undefined ? { approvalId: event.payload.approval_id } : {}),
            ...(event.payload.complete !== undefined ? { complete: event.payload.complete } : {}),
          },
        };
      }
      if (event.event === "SESSION_ENDED") {
        return { ...state, phase: "closed", closedReason: event.payload.reason };
      }
      return state; // mobile-direction events never arrive here
    }
  }
}
