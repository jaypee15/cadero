// packages/mobile/src/app/CaderoApp.tsx
"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { parsePairingPayload, type ParsedPairing } from "@cadero/protocol";
import { decodeQrFromImageData } from "../pairing/scanQr";
import { createCameraScanner, type CameraScanner } from "../pairing/camera";
import {
  defaultSessionStore,
  type SessionStore,
} from "../state/sessionStore";
import { defaultMachineStore, refusedPromptText, type MachineStore, type MachineView } from "../state/machineStore";
import { TerminalView, type TerminalApi } from "../components/TerminalView";
import { InterceptOverlay } from "../components/InterceptOverlay";
import { interceptKey } from "../state/sessionState";
import { ApprovalCard } from "../components/ApprovalCard";
import { PromptInput } from "../components/PromptInput";
import { GapBanner } from "../components/GapBanner";
import { Wordmark } from "../components/Wordmark";
import { MachinesPanel } from "../components/MachinesPanel";
import { ConfirmMachinePairing } from "../components/ConfirmMachinePairing";
import {
  clearPairingStash,
  readOAuthTokenFromHash,
  readPairingFromHash,
  readPairingStash,
  readStoredToken,
  storeToken,
  loginUrl,
} from "./oauth";

/** The newest refusal on any session; refusal seqs only grow. */
function latestRefusalSeq(machines: readonly MachineView[]): number {
  let seq = 0;
  for (const m of machines) for (const s of m.sessions) seq = Math.max(seq, s.refusedPrompt?.seq ?? 0);
  return seq;
}

export function CaderoApp({
  store = defaultSessionStore,
  machineStore = defaultMachineStore,
}: { store?: SessionStore; machineStore?: MachineStore } = {}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const machineSnap = useSyncExternalStore(machineStore.subscribe, machineStore.getSnapshot);
  const [machinesOpen, setMachinesOpen] = useState(false);
  const activeMachine = machineSnap.active
    ? machineSnap.machines.find((m) => m.roomId === machineSnap.active!.roomId) ?? null
    : null;
  const activeMachineSession =
    activeMachine?.sessions.find((s) => s.id === machineSnap.active!.sessionId) ?? null;
  const machineMode = activeMachineSession !== null;
  const machineApproval = activeMachineSession?.approval ?? null;
  const refusedPrompt = activeMachineSession?.refusedPrompt ?? null;
  // The input is shared by every session, so a refused prompt's text goes back into it only
  // when the refusal arrives while its session is the one shown: refusals seen (or missed)
  // before the user opened this session leave the input alone, though their notice shows.
  const activeKey = machineMode ? `${machineSnap.active!.roomId}/${activeMachineSession!.id}` : null;
  // The floor is the newest refusal seen when this session was opened, kept as state and reset
  // during render when the shown session changes (React's "adjust state on prop change" pattern).
  const [restoreFloor, setRestoreFloor] = useState(() => ({
    key: activeKey,
    seq: latestRefusalSeq(machineSnap.machines),
  }));
  const floorSeq = restoreFloor.key === activeKey ? restoreFloor.seq : latestRefusalSeq(machineSnap.machines);
  if (restoreFloor.key !== activeKey) setRestoreFloor({ key: activeKey, seq: floorSeq });
  const restorable = refusedPrompt && refusedPrompt.seq > floorSeq ? refusedPrompt : null;
  // The approval whose card the user minimized to look at the terminal. Per
  // id, so a new dialog always shows its card; minimizing never answers.
  const [minimizedApproval, setMinimizedApproval] = useState<string | null>(null);
  const active =
    snapshot.sessions.find((s) => s.roomId === snapshot.activeId) ?? null;
  const activePhase = active?.phase ?? "need-pairing";
  const [error, setError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [pairingOpen, setPairingOpen] = useState(false);
  const termRef = useRef<TerminalApi | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scannerRef = useRef<CameraScanner | undefined>(undefined);
  const startingRef = useRef(false);
  const [manualPayload, setManualPayload] = useState("");
  const [scanning, setScanning] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [pendingMachine, setPendingMachine] = useState<ParsedPairing | null>(null);
  const tokenRef = useRef<string | null>(null);

  // Exactly one store owns the shared terminal: the active machine session's
  // store, otherwise the legacy one. On every active change (and once the
  // xterm instance is ready — the dynamic import mounts asynchronously) the
  // owner gets the sink and the terminal is refilled from its buffer. This
  // also covers ENDED machine sessions, whose retained buffer the machine
  // store deliberately does not replay on setActive.
  const bindTerminal = useRef<() => void>(() => {});
  bindTerminal.current = () => {
    const api = termRef.current;
    if (!api) return;
    const sink = { write: (chunk: string) => api.write(chunk), clear: () => api.clear() };
    if (machineMode) {
      store.setSink(null);
      machineStore.setSink(sink);
      api.clear();
      api.write(activeMachineSession!.terminal);
    } else {
      machineStore.setSink(null);
      store.setSink(sink);
      if (active) {
        api.clear();
        api.write(active.terminal);
      }
    }
  };
  useEffect(() => {
    bindTerminal.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.activeId, machineSnap.active?.roomId, machineSnap.active?.sessionId, machineMode]);

  const handleTerminalReady = useCallback((api: TerminalApi) => {
    termRef.current = api;
    bindTerminal.current();
  }, []);

  // Latest phone terminal dimensions, sent to each room on join/gap and
  // whenever the viewport refits (rotation, keyboard). Trailing-debounced.
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const machineModeRef = useRef(machineMode);
  machineModeRef.current = machineMode;
  const handleTerminalResize = useCallback(
    (dims: { cols: number; rows: number }) => {
      store.setTermDims(dims);
      machineStore.setTermDims(dims);
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = setTimeout(() => {
        // Same predicate as the sink owner, so resizes follow what is shown.
        if (machineModeRef.current) machineStore.sendResize();
        else
          void store.sendResize().catch(() => {
            /* resize frames dropped during a reconnect gap are harmless */
          });
      }, 300);
    },
    [store, machineStore],
  );

  const startSession = useCallback(
    async (parsed: ParsedPairing) => {
      if (startingRef.current) return;
      startingRef.current = true;
      try {
        scannerRef.current?.stop();
        scannerRef.current = undefined;
        const token = tokenRef.current ?? readOAuthTokenFromHash() ?? readStoredToken();
        if (token) {
          tokenRef.current = token;
          storeToken(token);
          setSignedIn(true);
        }
        if (!token) {
          setError(
            `No session token. Open ${loginUrl(parsed.relay)} to sign in with GitHub first.`,
          );
          return;
        }
        if (parsed.kind === "machine") {
          await machineStore.addMachine(parsed, token);
          setError(null);
          setPairingOpen(false);
          setMachinesOpen(true);
          return;
        }
        // The new legacy room becomes active: leave any machine session so
        // the terminal and prompt follow it.
        machineStore.setActive(null);
        await store.addSession(parsed, token);
        setError(null);
        setPairingOpen(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : "pairing failed");
      } finally {
        startingRef.current = false;
      }
    },
    [store, machineStore],
  );

  const scanViaCamera = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    setScanning(true);
    const scanner = createCameraScanner(video);
    scannerRef.current = scanner;
    try {
      await scanner.start((imageData) => {
        try {
          const parsed = decodeQrFromImageData(imageData);
          scanner.stop();
          setScanning(false);
          void startSession(parsed);
        } catch {
          /* frame without a readable QR: keep scanning */
        }
      });
    } catch {
      setScanning(false);
      setError("camera unavailable");
    }
  }, [startSession]);

  const importManual = useCallback(() => {
    try {
      void startSession(parsePairingPayload(manualPayload.trim()));
    } catch {
      setError("invalid pairing payload");
    }
  }, [manualPayload, startSession]);

  const decide = useCallback(
    async (decision: "APPROVE" | "DENY", interceptId: string) => {
      if (!active?.intercept) return;
      setResolving(true);
      try {
        await store.resolve(decision, interceptId);
      } finally {
        setResolving(false);
      }
    },
    [active, store],
  );

  const decideMachine = useCallback(
    async (decision: "APPROVE" | "DENY", approvalId: string) => {
      setResolving(true);
      try {
        await machineStore.answerApproval(decision, approvalId);
      } finally {
        setResolving(false);
      }
    },
    [machineStore],
  );

  const sendPrompt = useCallback(
    async (prompt: string) => {
      if (machineMode) await machineStore.sendPrompt(prompt);
      else await store.sendPrompt(prompt);
    },
    [store, machineStore, machineMode],
  );

  useEffect(() => {
    // Consume the OAuth callback's token (if any) once on mount so the
    // pairing screen can show the signed-in state, then reconnect any
    // previously paired sessions.
    readPairingFromHash();
    const token = readOAuthTokenFromHash() ?? readStoredToken();
    if (token) {
      tokenRef.current = token;
      storeToken(token);
      setSignedIn(true);
    }
    // Deep-link pairing: a #pair= payload stashed on load auto-imports as
    // soon as a token is available (natively scanned QR → sign-in → live).
    // Paired machines persist in IndexedDB; without a token they show as
    // signed out instead of connecting.
    void machineStore.restore(tokenRef.current);
    const stashed = readPairingStash();
    if (stashed && tokenRef.current) {
      let parsed: ParsedPairing;
      try {
        parsed = parsePairingPayload(stashed);
      } catch {
        clearPairingStash();
        setError("invalid pairing payload in deep link");
        return;
      }
      if (parsed.kind === "machine") {
        // A link can come from anyone: a machine (long-lived access to the
        // phone's attention) is added only after the user confirms it. The
        // stash stays until they decide, so a reload asks again.
        setPendingMachine(parsed);
        void store.restore();
        return;
      }
      clearPairingStash();
      void startSession(parsed);
      return;
    }
    void store.restore();
  }, [store, machineStore, startSession]);

  useEffect(() => {
    return () => {
      scannerRef.current?.stop();
      scannerRef.current = undefined;
    };
  }, []);
  // The terminal layer is ALWAYS mounted: the phone's terminal dimensions
  // must be known before any socket joins, so the resize is the first frame
  // the CLI sees and the agent never draws at the wrong width. While pairing
  // or closed it is invisible but still sized to the real viewport.
  const machinePhase = machineMode
    ? activeMachineSession!.ended
      ? "closed"
      : activeMachine!.phase === "online"
        ? "live"
        : "connecting"
    : null;
  const viewPhase = machinePhase ?? activePhase;
  // An ended machine session keeps the terminal layer visible so its closed
  // overlay ("Back to machines") can actually be seen and tapped.
  const live = viewPhase === "live" || viewPhase === "connecting" || machinePhase === "closed";
  const showPairing = (snapshot.sessions.length === 0 && machineSnap.machines.length === 0) || pairingOpen;
  const showMachines =
    !showPairing &&
    (machinesOpen || (snapshot.sessions.length === 0 && machineSnap.machines.length > 0 && !machineMode));
  const debug = new URLSearchParams(window.location.search).has("debug");

  const [advancedOpen, setAdvancedOpen] = useState(false);

  const pairingPanel = (
    <main className="fixed inset-0 z-30 flex min-h-dvh flex-col items-center justify-center gap-5 bg-surface-0 px-6 py-10">
      <div className="flex w-full max-w-sm items-center justify-between">
        <Wordmark />
        {(snapshot.sessions.length > 0 || machineSnap.machines.length > 0) && (
          <button
            type="button"
            onClick={() => setPairingOpen(false)}
            className="rounded-xl bg-surface-3 px-3 py-2 text-xs font-medium text-ink-muted ring-1 ring-line"
          >
            Back to sessions
          </button>
        )}
      </div>

      <div className="w-full max-w-sm rounded-2xl border border-line bg-surface-1 p-6">
        <h1 className="text-lg font-semibold text-ink">Pair with your desktop</h1>
        <ol className="mt-4 space-y-3 text-sm">
          <li className="flex items-center gap-3">
            <span
              className={
                "grid h-6 w-6 shrink-0 place-items-center rounded-full font-mono text-xs " +
                (signedIn ? "bg-accent-dim text-surface-0" : "bg-surface-3 text-ink-muted")
              }
            >
              {signedIn ? "✓" : "1"}
            </span>
            {signedIn ? (
              <span className="text-sm font-medium text-accent">Signed in with GitHub</span>
            ) : (
              <a
                href={`${window.location.origin}/v1/oauth/login`}
                className="text-sm font-medium text-ink underline decoration-line underline-offset-4"
              >
                Sign in with GitHub
              </a>
            )}
          </li>
          <li className="flex items-start gap-3">
            <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-surface-3 font-mono text-xs text-ink-muted">
              2
            </span>
            <span className="pt-1 text-sm text-ink-muted">
              Scan the QR from <code>cadero pair</code> (or <code>cadero start</code>)
            </span>
          </li>
        </ol>
        {error && <p className="mt-3 text-sm text-rose-400">{error}</p>}

        <div className="mt-5 overflow-hidden rounded-2xl bg-surface-3 ring-1 ring-line">
          <video ref={videoRef} className="h-64 w-full bg-surface-0" muted playsInline />
          <div className="flex items-center justify-between px-4 py-3">
            <span className="text-xs text-ink-faint">
              {scanning ? "Looking for a QR…" : "Camera ready"}
            </span>
            <button
              type="button"
              onClick={() => void scanViaCamera()}
              disabled={scanning}
              className="rounded-xl bg-accent-dim px-4 py-2 text-sm font-semibold text-surface-0 disabled:opacity-40"
            >
              {scanning ? "Scanning…" : "Scan QR code"}
            </button>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setAdvancedOpen(!advancedOpen)}
          className="mt-4 text-xs font-medium text-ink-faint underline underline-offset-4"
        >
          {advancedOpen ? "Hide" : "Advanced"} — paste the pairing payload
        </button>
        {advancedOpen && (
          <div className="mt-2">
            <textarea
              value={manualPayload}
              onChange={(event) => setManualPayload(event.target.value)}
              placeholder="paste the pairing payload (cadero://p?r=…&m=…&k=…)"
              className="h-20 w-full rounded-xl bg-surface-0 p-3 font-mono text-xs text-ink-muted ring-1 ring-line"
            />
            <button
              type="button"
              onClick={importManual}
              className="mt-2 w-full rounded-xl bg-surface-3 px-4 py-2 text-sm font-medium text-ink ring-1 ring-line"
            >
              Pair manually
            </button>
          </div>
        )}
      </div>
    </main>
  );

  return (
    <>
      <div
        className={
          live
            ? "flex h-dvh flex-col bg-surface-0"
            : "fixed inset-0 opacity-0 pointer-events-none"
        }
      >
        {(snapshot.sessions.length > 0 || machineSnap.machines.length > 0) && (
          <div
            role="tablist"
            className="flex items-center gap-1 overflow-x-auto border-b border-line bg-surface-1 px-2 py-1.5"
          >
            <button
              type="button"
              aria-label="Machines"
              onClick={() => setMachinesOpen(true)}
              className="mr-1 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-semibold text-ink-muted ring-1 ring-line"
            >
              Machines
            </button>
            {machineMode && (
              <button
                type="button"
                data-testid="session-chip"
                // Brings a minimized approval card back.
                onClick={() => setMinimizedApproval(null)}
                className="whitespace-nowrap rounded-lg bg-surface-3 px-3 py-1.5 text-xs font-medium text-ink ring-1 ring-line"
              >
                {activeMachineSession!.title} · {activeMachine!.label}
                {machineApproval && (
                  <span
                    data-pending="true"
                    aria-label="pending approval"
                    className="ml-1.5 inline-block h-2 w-2 rounded-full bg-amber-400"
                  />
                )}
              </button>
            )}
            {snapshot.sessions.map((s) => (
              <div key={s.roomId} className="flex items-center">
                <button
                  type="button"
                  role="tab"
                  aria-selected={!machineMode && s.roomId === snapshot.activeId}
                  data-testid={`tab-${s.roomId}`}
                  onClick={() => {
                    machineStore.setActive(null);
                    store.setActive(s.roomId);
                  }}
                  className={
                    "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition " +
                    (!machineMode && s.roomId === snapshot.activeId
                      ? "bg-surface-3 text-ink ring-1 ring-line"
                      : "text-ink-faint")
                  }
                >
                  <span className="whitespace-nowrap">{s.label}</span>
                  {s.intercept && (
                    <span
                      data-pending="true"
                      aria-label="pending approval"
                      className="inline-block h-2 w-2 rounded-full bg-amber-400"
                    />
                  )}
                  {s.phase === "closed" && (
                    <span className="text-[10px] text-ink-faint">ended</span>
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`Close ${s.label}`}
                  onClick={() => store.removeSession(s.roomId)}
                  className="ml-0.5 rounded-lg px-1.5 py-1.5 text-xs text-ink-faint"
                >
                  ×
                </button>
              </div>
            ))}
            <button
              type="button"
              aria-label="Pair a new session"
              onClick={() => setPairingOpen(true)}
              className="ml-1 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-semibold text-accent"
            >
              + Pair
            </button>
          </div>
        )}
        <GapBanner visible={!machineMode && (active?.gapped ?? false)} />
        <div className="relative min-h-0 flex-1">
          <TerminalView onReady={handleTerminalReady} onResize={handleTerminalResize} />
          {viewPhase === "closed" && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-surface-0 p-6 text-center">
              <p className="text-lg font-semibold text-ink">Session closed</p>
              <p className="max-w-sm text-sm text-ink-muted">
                {machineMode
                  ? (activeMachineSession!.endedReason ?? "The session ended.")
                  : (active?.closedReason ?? "The session ended.")}
              </p>
              {machineMode ? (
                <button
                  type="button"
                  onClick={() => {
                    machineStore.setActive(null);
                    setMachinesOpen(true);
                  }}
                  className="rounded-xl bg-surface-3 px-5 py-2.5 text-sm font-semibold text-ink ring-1 ring-line"
                >
                  Back to machines
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setPairingOpen(true)}
                  className="rounded-xl bg-surface-3 px-5 py-2.5 text-sm font-semibold text-ink ring-1 ring-line"
                >
                  Pair another session
                </button>
              )}
            </div>
          )}
          {!machineMode && active?.intercept && (
            <InterceptOverlay
              key={interceptKey(active.intercept)}
              intercept={active.intercept}
              busy={resolving}
              onDecision={(d, id) => void decide(d, id)}
            />
          )}
          {machineMode && machineApproval && minimizedApproval !== machineApproval.id && (
            <ApprovalCard
              key={machineApproval.id}
              approval={machineApproval}
              // Offline the answer could not be delivered: keep the card visible but inert.
              busy={resolving || machinePhase !== "live"}
              onDecision={(d, id) => void decideMachine(d, id)}
              onMinimize={() => setMinimizedApproval(machineApproval.id)}
            />
          )}
        </div>
        <PromptInput
          disabled={machineMode ? viewPhase !== "live" || machineApproval !== null : active?.intercept !== null || activePhase !== "live"}
          onSend={(p) => void sendPrompt(p)}
          notice={refusedPrompt ? refusedPromptText(refusedPrompt.reason) : null}
          restore={restorable ? { text: restorable.prompt, seq: restorable.seq } : null}
        />
        {debug && (
          <div
            data-debug-status="true"
            className="border-t border-line bg-surface-1 px-3 py-1 text-center font-mono text-[10px] text-ink-faint"
          >
            frames: {active?.chunkCount ?? 0} · received: {active?.rxCount ?? 0} · phase:{" "}
            {activePhase} · gapped: {String(active?.gapped ?? false)}
            {active?.intercept ? " · intercept pending" : ""}
          </div>
        )}
      </div>
      {showMachines && (
        <MachinesPanel
          machines={machineSnap.machines}
          active={machineSnap.active}
          onOpen={(target) => {
            machineStore.setActive(target);
            setMachinesOpen(false);
            // Opening a session (e.g. from its "needs approval" badge) shows its card.
            setMinimizedApproval(null);
          }}
          onRemove={(roomId) => void machineStore.removeMachine(roomId)}
          onPair={() => setPairingOpen(true)}
          onClose={snapshot.sessions.length > 0 || machineMode ? () => setMachinesOpen(false) : undefined}
        />
      )}
      {showPairing && pairingPanel}
      {pendingMachine && (
        <ConfirmMachinePairing
          label={pendingMachine.label ?? "Computer"}
          relay={pendingMachine.relay}
          onAdd={() => {
            // Cleared before pairing: a machine payload carries its long-lived key.
            clearPairingStash();
            setPendingMachine(null);
            void startSession(pendingMachine);
          }}
          onCancel={() => {
            clearPairingStash();
            setPendingMachine(null);
          }}
        />
      )}
    </>
  );
}
