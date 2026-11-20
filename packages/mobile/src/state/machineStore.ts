// packages/mobile/src/state/machineStore.ts
import { importSessionKey, type MachineSession, type PromptRefused, type WireEvent } from "@cadero/protocol";
import { MobileSocket } from "../realtime/socket";
import type { PairingInput, SocketFactory, SocketLike, TerminalSink } from "./sessionStore";
import { createIndexedDbMachineStorage, type MachineStorage, type StoredMachine } from "./machineStorage";

export type MachinePhase = "connecting" | "online" | "offline" | "rejected" | "signed-out";

/**
 * A dialog the agent is waiting on. MACHINE_STATE says whether one exists
 * (and its id); only APPROVAL_PENDING carries the whole on-screen dialog
 * (`prompt`), so a state-only approval has `prompt: null` until it arrives.
 */
export interface MachineApproval {
  id: string;
  agent: MachineSession["agent"];
  command: string;
  prompt: string | null;
  complete: boolean;
}

/**
 * The phone may approve only what the user can read in full: a dialog the
 * daemon marked complete whose whole text has been received.
 */
export function canApprove(approval: MachineApproval | null): boolean {
  return approval !== null && approval.complete && approval.prompt !== null;
}

export type PromptRefusalReason = PromptRefused["payload"]["reason"];

/**
 * A prompt this phone sent that the daemon did not type (a dialog was open or had just
 * closed, the screen was still catching up, or too many prompts were waiting). `seq` tells
 * one refusal from the next, even of the same text for the same reason.
 */
export interface RefusedPrompt {
  reason: PromptRefusalReason;
  prompt: string;
  seq: number;
}

/** The one-line notice shown under the prompt input for a refusal. */
export function refusedPromptText(reason: PromptRefusalReason): string {
  switch (reason) {
    case "approval-pending":
      return "Not sent — answer the dialog on the agent's screen first";
    case "queue-full":
      return "Not sent — too many prompts waiting";
    case "approval-just-cleared":
    case "screen-busy":
      return "Not sent — try again in a moment";
  }
}

export interface MachineSessionView {
  id: string;
  agent: MachineSession["agent"];
  cwd: string;
  title: string;
  startedAt: number;
  deskAttached: boolean;
  ended: boolean;
  endedReason?: string;
  terminal: string;
  approval: MachineApproval | null;
  refusedPrompt: RefusedPrompt | null;
}

export interface MachineView {
  roomId: string;
  relayUrl: string;
  label: string;
  phase: MachinePhase;
  reason?: string;
  sessions: readonly MachineSessionView[];
}

export interface ActiveTarget {
  roomId: string;
  sessionId: string;
}

export interface MachineSnapshot {
  machines: readonly MachineView[];
  active: ActiveTarget | null;
}

export interface MachineStoreOptions {
  socketFactory?: SocketFactory;
  storage?: MachineStorage;
  terminalLimit?: number;
  offlineAfterMs?: number;
  /** Retry delay after a failed first connect (relay unreachable). */
  reconnectMs?: number;
  /**
   * The daemon heartbeats every 20s; no frame from it for this long while
   * online means it is gone (closed lid, crash) even though the phone's relay
   * link is healthy and reports no gap.
   */
  daemonSilentAfterMs?: number;
}

export interface MachineStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): MachineSnapshot;
  restore(token: string | null): Promise<void>;
  addMachine(parsed: PairingInput, token: string): Promise<void>;
  removeMachine(roomId: string): Promise<void>;
  setActive(target: ActiveTarget | null): void;
  setTermDims(dims: { cols: number; rows: number } | undefined): void;
  setSink(sink: TerminalSink | null): void;
  sendResize(): void;
  sendPrompt(prompt: string): Promise<void>;
  /**
   * Answers the active session's pending approval, only when it is still the
   * card the user saw (`expectedId`) and no answer is already in flight.
   * APPROVE is refused unless canApprove(); DENY is always allowed while one
   * is pending.
   */
  answerApproval(decision: "APPROVE" | "DENY", expectedId: string): Promise<void>;
}

/** More than the daemon keeps in line (4), so any prompt it can still refuse is known. */
const PROMPTS_TRACKED = 8;

function newPromptId(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `p_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const REJECTED_REASON = "This machine's pairing is no longer valid — run `cadero pair` on it and scan again.";
/** The session id the daemon's relay socket stamps on its heartbeats (cli phoneAccess.ts). */
const DAEMON_HEARTBEAT_ID = "machine";
const KEY_REASON ="Key mismatch — scan the machine's current QR again.";

interface MachineRuntime {
  stored: StoredMachine;
  phase: MachinePhase;
  reason?: string;
  sessions: Map<string, MachineSessionView>;
  socket: SocketLike | null;
  /**
   * Per session, this phone's recent prompts by prompt_id (oldest first, at most
   * PROMPTS_TRACKED). Every phone in the room hears every PROMPT_REFUSED; only the one whose
   * id it echoes claims it.
   */
  promptsOut: Map<string, Array<{ id: string; text: string }>>;
  offlineTimer?: ReturnType<typeof setTimeout>;
  silenceTimer?: ReturnType<typeof setTimeout>;
}

export function createMachineStore(options: MachineStoreOptions = {}): MachineStore {
  const socketFactory = options.socketFactory ?? ((opts) => new MobileSocket(opts));
  const storage = options.storage ?? createIndexedDbMachineStorage();
  const terminalLimit = options.terminalLimit ?? 256_000;
  const offlineAfterMs = options.offlineAfterMs ?? 5000;
  const reconnectMs = options.reconnectMs ?? 5000;
  const daemonSilentAfterMs = options.daemonSilentAfterMs ?? 45000;

  const runtimes = new Map<string, MachineRuntime>();
  const listeners = new Set<() => void>();
  let active: ActiveTarget | null = null;
  let termDims: { cols: number; rows: number } | undefined;
  let sink: TerminalSink | null = null;
  let snapshot: MachineSnapshot = { machines: [], active: null };
  let restoring: Promise<void> | null = null;
  // One answer at a time: a double tap must not send twice.
  let answering = false;
  let refusalSeq = 0;

  function commit(): void {
    snapshot = {
      machines: [...runtimes.values()].map((rt) => ({
        roomId: rt.stored.roomId,
        relayUrl: rt.stored.relayUrl,
        label: rt.stored.label,
        phase: rt.phase,
        ...(rt.reason !== undefined ? { reason: rt.reason } : {}),
        sessions: [...rt.sessions.values()].map((s) => ({ ...s })),
      })),
      active,
    };
    for (const listener of listeners) listener();
  }

  let saving: Promise<void> = Promise.resolve();

  function persist(): void {
    const list = [...runtimes.values()].map((rt) => rt.stored);
    // Saves run one after another so an older list can never land last.
    saving = saving.then(() => storage.save(list)).catch(() => undefined);
  }

  function isActive(roomId: string, sessionId: string): boolean {
    return active !== null && active.roomId === roomId && active.sessionId === sessionId;
  }

  function send(rt: MachineRuntime, event: WireEvent): void {
    void rt.socket?.send(event).catch(() => {
      /* dropped in a reconnect gap: the next gap re-requests state */
    });
  }

  function requestState(rt: MachineRuntime): void {
    send(rt, { event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} });
    if (rt.offlineTimer) clearTimeout(rt.offlineTimer);
    rt.offlineTimer = setTimeout(() => {
      rt.offlineTimer = undefined;
      // The relay link is up but no daemon answered: the computer is asleep,
      // offline, or not running `cadero`.
      if (rt.phase === "connecting" || rt.phase === "online") {
        rt.phase = "offline";
        commit();
      }
    }, offlineAfterMs);
  }

  function clearTimers(rt: MachineRuntime): void {
    if (rt.offlineTimer) clearTimeout(rt.offlineTimer);
    if (rt.silenceTimer) clearTimeout(rt.silenceTimer);
    rt.offlineTimer = undefined;
    rt.silenceTimer = undefined;
  }

  // Any frame from the daemon proves it is there; re-arm the silence window.
  function noteDaemonAlive(rt: MachineRuntime): void {
    if (rt.silenceTimer) clearTimeout(rt.silenceTimer);
    rt.silenceTimer = setTimeout(() => {
      rt.silenceTimer = undefined;
      if (runtimes.get(rt.stored.roomId) !== rt || rt.phase !== "online") return;
      rt.phase = "offline";
      commit();
    }, daemonSilentAfterMs);
  }

  function resyncActive(rt: MachineRuntime): void {
    if (!active || active.roomId !== rt.stored.roomId) return;
    const session = rt.sessions.get(active.sessionId);
    if (!session || session.ended) return;
    session.terminal = "";
    sink?.clear();
    if (termDims) {
      send(rt, { event: "TERMINAL_RESIZE", meta: { session_id: session.id }, payload: termDims });
    }
    send(rt, { event: "TERMINAL_CATCHUP_REQUEST", meta: { session_id: session.id }, payload: {} });
  }

  function applyState(rt: MachineRuntime, sessions: MachineSession[], label: string): void {
    if (rt.offlineTimer) clearTimeout(rt.offlineTimer);
    rt.offlineTimer = undefined;
    // Coming back from offline/connecting, whatever the phone asked for while
    // no daemon was listening (catch-up, resize) was lost: ask again below.
    const wasOnline = rt.phase === "online";
    rt.phase = "online";
    rt.reason = undefined;
    if (label !== rt.stored.label) {
      rt.stored = { ...rt.stored, label };
      persist();
    }
    const listed = new Set(sessions.map((s) => s.id));
    for (const s of sessions) {
      const known = rt.sessions.get(s.id);
      // Desk-first: the daemon ignored the phone's size while a desk terminal
      // was attached, so the phone re-sends it once the desk lets go.
      if (wasOnline && known?.deskAttached && !s.desk_attached && termDims && isActive(rt.stored.roomId, s.id)) {
        send(rt, { event: "TERMINAL_RESIZE", meta: { session_id: s.id }, payload: termDims });
      }
      const p = s.pending_approval;
      // Keep a dialog already received only while it is the same approval.
      // `complete` describes a dialog text, so only the APPROVAL_PENDING that
      // carried that text can set it; the state can only lower it.
      const same = p && known?.approval && known.approval.id === p.approval_id ? known.approval : null;
      const approval: MachineApproval | null = p
        ? {
            id: p.approval_id,
            agent: p.agent,
            command: p.command,
            prompt: same?.prompt ?? null,
            complete: (same?.complete ?? false) && p.complete,
          }
        : null;
      rt.sessions.set(s.id, {
        id: s.id,
        agent: s.agent,
        cwd: s.cwd,
        title: s.title,
        startedAt: s.started_at,
        deskAttached: s.desk_attached,
        ended: false,
        terminal: known?.terminal ?? "",
        approval,
        refusedPrompt: known?.refusedPrompt ?? null,
      });
    }
    for (const session of rt.sessions.values()) {
      if (!listed.has(session.id) && !session.ended) {
        session.ended = true;
        session.endedReason = "session ended";
        session.approval = null;
        // Gone without a SESSION_ENDED is still ended: its prompts are no longer this phone's to claim.
        rt.promptsOut.delete(session.id);
      }
    }
    if (!wasOnline) resyncActive(rt);
  }

  /** The approval-pending notice is moot once no approval is pending. True when it cleared one. */
  function dropApprovalNotice(session: MachineSessionView): boolean {
    if (session.approval || session.refusedPrompt?.reason !== "approval-pending") return false;
    session.refusedPrompt = null;
    return true;
  }

  function fromDaemon(event: WireEvent): boolean {
    switch (event.event) {
      case "MACHINE_STATE":
      case "TERMINAL_DATA":
      case "SESSION_ENDED":
      case "APPROVAL_PENDING":
      case "APPROVAL_CLEARED":
      case "PROMPT_REFUSED":
        return true;
      case "HEARTBEAT":
        // The daemon bridge's socket heartbeats as "machine"; phones use
        // their own per-tab session ids.
        return event.meta.session_id === DAEMON_HEARTBEAT_ID;
      default:
        return false;
    }
  }

  function handleEvent(rt: MachineRuntime, event: WireEvent): void {
    const roomId = rt.stored.roomId;
    if (runtimes.get(roomId) !== rt) return;
    // Every paired phone shares the machine room and the relay fans each
    // frame to all other members, so this socket also hears other phones'
    // heartbeats, state/catch-up requests, resizes and prompts. Only frames
    // the daemon sends prove it is there; the rest are ignored entirely.
    if (!fromDaemon(event)) return;
    noteDaemonAlive(rt);
    if (rt.phase === "offline" && event.event !== "MACHINE_STATE") {
      // The daemon spoke after going silent: it is back. Re-sync the view
      // and refresh the session list, which may have changed meanwhile.
      rt.phase = "online";
      resyncActive(rt);
      requestState(rt);
      commit();
    }
    switch (event.event) {
      case "MACHINE_STATE":
        applyState(rt, event.payload.sessions, event.payload.machine.label);
        break;
      case "TERMINAL_DATA": {
        const session = rt.sessions.get(event.meta.session_id);
        if (!session) return;
        session.terminal = (session.terminal + event.payload.chunk).slice(-terminalLimit);
        if (isActive(roomId, session.id)) sink?.write(event.payload.chunk);
        break;
      }
      case "SESSION_ENDED": {
        const session = rt.sessions.get(event.meta.session_id);
        if (!session) return;
        session.ended = true;
        session.endedReason = event.payload.reason;
        session.approval = null;
        rt.promptsOut.delete(session.id);
        break;
      }
      case "APPROVAL_PENDING": {
        const session = rt.sessions.get(event.meta.session_id);
        if (!session || session.ended) return;
        const { approval_id, agent, command, prompt, complete } = event.payload;
        const current = session.approval;
        // The daemon repeats APPROVAL_PENDING (after every MACHINE_STATE):
        // identical data must not produce a new snapshot or reset the card.
        if (
          current?.id === approval_id &&
          current.agent === agent &&
          current.command === command &&
          current.prompt === prompt &&
          current.complete === complete
        ) {
          return;
        }
        session.approval = { id: approval_id, agent, command, prompt, complete };
        break;
      }
      case "APPROVAL_CLEARED": {
        const session = rt.sessions.get(event.meta.session_id);
        if (!session) return;
        // A clear for an older dialog must not drop a newer one.
        const matches = session.approval?.id === event.payload.approval_id;
        if (matches) session.approval = null;
        const noticeCleared = dropApprovalNotice(session);
        if (!matches && !noticeCleared) return;
        break;
      }
      case "PROMPT_REFUSED": {
        const session = rt.sessions.get(event.meta.session_id);
        // A refusal without an id (an older daemon) cannot be matched to a prompt: never guess.
        const promptId = event.payload.prompt_id;
        if (!session || session.ended || promptId === undefined) return;
        const out = rt.promptsOut.get(session.id) ?? [];
        const index = out.findIndex((p) => p.id === promptId);
        if (index < 0) return; // another phone's prompt
        const [refused] = out.splice(index, 1);
        session.refusedPrompt = { reason: event.payload.reason, prompt: refused!.text, seq: (refusalSeq += 1) };
        break;
      }
      default:
        return;
    }
    commit();
  }

  async function connect(rt: MachineRuntime, token: string): Promise<void> {
    const roomId = rt.stored.roomId;
    rt.phase = "connecting";
    rt.reason = undefined;
    const sessionKey = await importSessionKey(rt.stored.key);
    // removeMachine / a re-add may have replaced this runtime while the key
    // was importing; its socket must never exist (nothing would close it).
    if (runtimes.get(roomId) !== rt) return;
    // Callbacks act only for the runtime that owns this socket (identity, not
    // a roomId lookup), so a superseded socket can never touch its successor.
    const current = (): MachineRuntime | undefined => (runtimes.get(roomId) === rt ? rt : undefined);
    const socket = socketFactory({
      relayUrl: rt.stored.relayUrl,
      roomId,
      token,
      sessionKey,
      onEvent: (event) => handleEvent(rt, event),
      onGap: () => {
        const live = current();
        if (!live) return;
        requestState(live);
        // While offline the state reply (when the daemon answers) re-syncs
        // the view; doing it here too would replay the terminal twice.
        if (live.phase === "online") resyncActive(live);
      },
      onClosed: () => {
        const live = current();
        if (!live) return;
        live.phase = "rejected";
        live.reason = REJECTED_REASON;
        commit();
      },
      onFatal: () => {
        const live = current();
        if (!live) return;
        live.phase = "rejected";
        live.reason = KEY_REASON;
        commit();
      },
    });
    rt.socket = socket;
    commit();
    try {
      await socket.connect();
    } catch {
      // First connect failed (relay unreachable). MobileSocket only reports
      // gaps after a first success, so start over with a fresh socket later
      // instead of waiting on one that would never ask for state.
      await socket.close().catch(() => undefined);
      if (runtimes.get(roomId) !== rt) return;
      rt.phase = "offline";
      commit();
      setTimeout(() => {
        if (runtimes.get(roomId) === rt && rt.socket === socket) void connect(rt, token).catch(() => undefined);
      }, reconnectMs);
      return;
    }
    if (runtimes.get(roomId) !== rt) {
      await socket.close().catch(() => undefined);
      return;
    }
    // The daemon's state reply re-syncs the active view (the phase is not
    // online yet), so nothing is requested twice.
    requestState(rt);
  }

  // Stored machines must be in memory before any write, or persist() would
  // overwrite storage with a partial list. Without a prior restore, load
  // them signed-out; a later restore(token) connects them.
  // Every caller awaits the one shared promise, so concurrent add/remove
  // calls resume in the order they were made.
  function ensureLoaded(): Promise<void> {
    if (!restoring) void store.restore(null).catch(() => undefined);
    return restoring!;
  }

  const store: MachineStore = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot() {
      return snapshot;
    },
    restore(token) {
      const run = (async () => {
        const loaded = await storage.load();
        const loadedIds = new Set(loaded.map((s) => s.roomId));
        // Machines already in memory (paired before the load finished) win
        // over their stored copy; the merged list is written back so a
        // concurrent pairing can never shrink storage to just itself.
        let changed = [...runtimes.keys()].some((id) => !loadedIds.has(id));
        for (const stored of loaded) {
          const known = runtimes.get(stored.roomId);
          if (known) {
            if (known.stored.key !== stored.key || known.stored.label !== stored.label) changed = true;
            // Loaded earlier without a token (see ensureLoaded): connect now.
            if (token && known.phase === "signed-out" && !known.socket) {
              void connect(known, token).catch(() => undefined);
            }
            continue;
          }
          const rt: MachineRuntime = { stored, phase: "signed-out", sessions: new Map(), socket: null, promptsOut: new Map() };
          runtimes.set(stored.roomId, rt);
          if (token) void connect(rt, token).catch(() => undefined);
        }
        if (changed) persist();
        commit();
      })();
      restoring = run.catch(() => undefined);
      return run;
    },
    async addMachine(parsed, token) {
      // Let the stored list land first (in-flight restore, or a load of our
      // own) so its machines are part of the list this pairing persists.
      await ensureLoaded();
      const existing = runtimes.get(parsed.room);
      if (existing) {
        // Re-scanning the same machine (e.g. a renamed machine's new QR): refresh key/label.
        clearTimers(existing);
        runtimes.delete(parsed.room);
        await existing.socket?.close();
      }
      const rt: MachineRuntime = {
        stored: {
          roomId: parsed.room,
          relayUrl: parsed.relay,
          key: parsed.key,
          label: parsed.label ?? "Computer",
          addedAt: Date.now(),
        },
        phase: "connecting",
        sessions: new Map(),
        socket: null,
        promptsOut: new Map(),
      };
      runtimes.set(parsed.room, rt);
      persist();
      commit();
      await connect(rt, token);
    },
    async removeMachine(roomId) {
      // A restore landing after the removal would bring the machine back.
      await ensureLoaded();
      const rt = runtimes.get(roomId);
      if (!rt) return;
      clearTimers(rt);
      runtimes.delete(roomId);
      if (active?.roomId === roomId) active = null;
      persist();
      commit();
      await rt.socket?.close();
    },
    setActive(target) {
      if (target === null) {
        if (active === null) return;
        active = null;
        commit();
        return;
      }
      if (active && active.roomId === target.roomId && active.sessionId === target.sessionId) return;
      const rt = runtimes.get(target.roomId);
      if (!rt || !rt.sessions.has(target.sessionId)) return;
      active = { ...target };
      resyncActive(rt);
      commit();
    },
    setTermDims(dims) {
      termDims = dims;
    },
    setSink(next) {
      sink = next;
    },
    sendResize() {
      if (!active || !termDims) return;
      const rt = runtimes.get(active.roomId);
      const session = rt?.sessions.get(active.sessionId);
      if (!rt || !session || session.ended) return;
      send(rt, { event: "TERMINAL_RESIZE", meta: { session_id: session.id }, payload: termDims });
    },
    async sendPrompt(prompt) {
      if (!active) return;
      const rt = runtimes.get(active.roomId);
      const session = rt?.sessions.get(active.sessionId);
      if (!rt || !session || session.ended || rt.phase !== "online" || !rt.socket) return;
      const promptId = newPromptId();
      const out = rt.promptsOut.get(session.id) ?? [];
      out.push({ id: promptId, text: prompt });
      rt.promptsOut.set(session.id, out.slice(-PROMPTS_TRACKED));
      // A new attempt: the previous refusal's notice no longer applies.
      if (session.refusedPrompt) {
        session.refusedPrompt = null;
        commit();
      }
      await rt.socket.send({
        event: "EXECUTE_AGENT_PROMPT",
        meta: { session_id: session.id },
        payload: { prompt, prompt_id: promptId },
      });
    },
    async answerApproval(decision, expectedId) {
      if (!active || answering) return;
      const rt = runtimes.get(active.roomId);
      const session = rt?.sessions.get(active.sessionId);
      if (!rt || !session || session.ended || !session.approval || rt.phase !== "online" || !rt.socket) return;
      // The card may have been replaced between the tap and now: answer only
      // the dialog the user was looking at.
      if (session.approval.id !== expectedId) return;
      // Never approve a dialog the user could not read in full (Deny is safe).
      if (decision === "APPROVE" && !canApprove(session.approval)) return;
      const approvalId = session.approval.id;
      answering = true;
      try {
        await rt.socket.send({
          event: "ANSWER_APPROVAL",
          meta: { session_id: session.id },
          payload: { approval_id: approvalId, decision },
        });
      } finally {
        answering = false;
      }
      // The daemon's APPROVAL_CLEARED confirms; clear now so the card goes
      // away at once, unless a newer approval replaced it meanwhile.
      if (session.approval?.id === approvalId) {
        session.approval = null;
        dropApprovalNotice(session);
        commit();
      }
    },
  };

  return store;
}

// App-level singleton, like defaultSessionStore. IndexedDB is probed lazily
// on restore(), so SSR module load stays side-effect free.
export const defaultMachineStore: MachineStore = createMachineStore();
