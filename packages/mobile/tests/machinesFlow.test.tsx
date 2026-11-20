// packages/mobile/tests/machinesFlow.test.tsx
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { WireEvent } from "@cadero/protocol";
import { CaderoApp } from "../src/app/CaderoApp.js";
import type { MobileSocketOptions } from "../src/realtime/socket.js";
import { createSessionStore, type SocketLike } from "../src/state/sessionStore.js";
import { createMachineStore } from "../src/state/machineStore.js";
import { createMemoryMachineStorage, type StoredMachine } from "../src/state/machineStorage.js";

const writes: string[] = [];

// jsdom cannot run real xterm (no canvas/matchMedia): stub it and record what
// the app writes into the terminal.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    write(chunk: string) {
      writes.push(chunk);
    }
    loadAddon() {}
    open() {}
    reset() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
    dispose() {}
  },
}));

const ROOM = "mach_0123456789abcdef";
const SESSION = "s_ab12cd";
const STORED: StoredMachine = {
  roomId: ROOM,
  relayUrl: "http://relay.test",
  key: "A".repeat(43),
  label: "MacBook",
  addedAt: 1,
};

interface FakeSocket {
  opts: MobileSocketOptions;
  sent: WireEvent[];
}

function harness(stored: StoredMachine[] = [STORED]) {
  const machineSockets: FakeSocket[] = [];
  const legacySockets: FakeSocket[] = [];
  const fakeFactory = (list: FakeSocket[]) => (opts: MobileSocketOptions): SocketLike => {
    const fake: FakeSocket = { opts, sent: [] };
    list.push(fake);
    return {
      connect: () => Promise.resolve(),
      send: (event: WireEvent) => {
        fake.sent.push(event);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    };
  };
  const store = createSessionStore({ socketFactory: fakeFactory(legacySockets) });
  const storage = createMemoryMachineStorage(stored);
  const machineStore = createMachineStore({
    socketFactory: fakeFactory(machineSockets),
    storage,
  });
  return { store, machineStore, machineSockets, legacySockets, storage };
}

// Brings the stored machine online and opens its "cadence" session.
async function openMachineSession(machineSockets: FakeSocket[]): Promise<FakeSocket> {
  await waitFor(() => expect(machineSockets).toHaveLength(1));
  const socket = machineSockets[0];
  deliver(socket, STATE);
  fireEvent.click(await screen.findByRole("button", { name: /cadence/ }));
  await screen.findByText("cadence · MacBook");
  return socket;
}

function sentFor(socket: FakeSocket, name: string): WireEvent[] {
  return socket.sent.filter((e) => e.event === name && e.meta.session_id === SESSION);
}

function deliver(socket: FakeSocket, event: WireEvent): void {
  act(() => {
    void socket.opts.onEvent(event);
  });
}

const STATE: WireEvent = {
  event: "MACHINE_STATE",
  meta: { session_id: "daemon" },
  payload: {
    machine: { label: "MacBook" },
    sessions: [
      { id: SESSION, agent: "claude", cwd: "/w/cadence", title: "cadence", started_at: 1, desk_attached: true },
    ],
  },
};

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  window.location.hash = "";
  writes.length = 0;
});

describe("machines flow", () => {
  it("lists a paired machine's sessions, opens one, routes prompts, and shows its end", async () => {
    sessionStorage.setItem("cadero_oauth_token", "cadero_abc");
    const { store, machineStore, machineSockets, legacySockets } = harness();
    render(<CaderoApp store={store} machineStore={machineStore} />);

    // 1. The stored machine reconnects and asks its daemon for state.
    await waitFor(() => expect(machineSockets).toHaveLength(1));
    const socket = machineSockets[0];
    expect(socket.opts.roomId).toBe(ROOM);
    expect(socket.opts.token).toBe("cadero_abc");
    await waitFor(() =>
      expect(socket.sent.some((e) => e.event === "MACHINE_STATE_REQUEST")).toBe(true),
    );

    // 2. The daemon answers: the Machines panel lists the machine and its session.
    deliver(socket, STATE);
    expect(await screen.findByText("MacBook")).toBeDefined();
    expect(screen.getByText("Online")).toBeDefined();
    expect(screen.getByText("at desk")).toBeDefined();
    const sessionButton = screen.getByRole("button", { name: /cadence/ });

    // 3. Opening the session closes the panel and catches its terminal up.
    fireEvent.click(sessionButton);
    await waitFor(() => expect(screen.queryByText("Online")).toBeNull());
    await waitFor(() => expect(sentFor(socket, "TERMINAL_CATCHUP_REQUEST")).toHaveLength(1));
    expect(screen.getByText("cadence · MacBook")).toBeDefined();
    deliver(socket, { event: "TERMINAL_DATA", meta: { session_id: SESSION }, payload: { chunk: "agent says hi" } });
    await waitFor(() => expect(writes.some((w) => w.includes("agent says hi"))).toBe(true));

    // 4. Prompts go to the machine room, addressed to that session.
    const input = screen.getByPlaceholderText(/prompt the agent/i);
    expect((input as HTMLInputElement).disabled).toBe(false);
    fireEvent.change(input, { target: { value: "fix the bug" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => {
      const prompts = sentFor(socket, "EXECUTE_AGENT_PROMPT");
      expect(prompts).toHaveLength(1);
      expect((prompts[0].payload as { prompt: string }).prompt).toBe("fix the bug");
    });
    expect(legacySockets).toHaveLength(0);

    // 5. The session ends: the closed overlay offers a way back to the panel.
    deliver(socket, {
      event: "SESSION_ENDED",
      meta: { session_id: SESSION },
      payload: { code: 0, reason: "agent exited" },
    });
    expect(await screen.findByText("Session closed")).toBeDefined();
    expect(screen.getByText("agent exited")).toBeDefined();
    expect((screen.getByPlaceholderText(/prompt the agent/i) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Back to machines" }));
    expect(await screen.findByText("ended")).toBeDefined();
    expect(screen.getByText("MacBook")).toBeDefined();
    expect(machineStore.getSnapshot().active).toBeNull();

    // Re-opening the ended session refills the terminal from its retained buffer.
    writes.length = 0;
    fireEvent.click(screen.getByRole("button", { name: /cadence/ }));
    await waitFor(() => expect(writes.some((w) => w.includes("agent says hi"))).toBe(true));
    expect(screen.getByText("Session closed")).toBeDefined();
  });

  it("shows a stored machine as signed out without a token and never connects", async () => {
    const { store, machineStore, machineSockets } = harness();
    render(<CaderoApp store={store} machineStore={machineStore} />);

    const signIn = await screen.findByRole("link", { name: "Sign in to connect" });
    // The machine's own relay signs the user in, not whatever origin served the app.
    expect(signIn.getAttribute("href")).toBe("http://relay.test/v1/oauth/login");
    expect(screen.getByText("MacBook")).toBeDefined();
    expect(machineSockets).toHaveLength(0);
  });

  it("routes a pasted machine QR payload to the machine store and opens the Machines panel", async () => {
    sessionStorage.setItem("cadero_oauth_token", "cadero_abc");
    const { store, machineStore, machineSockets, legacySockets } = harness([]);
    render(<CaderoApp store={store} machineStore={machineStore} />);

    fireEvent.click(screen.getByRole("button", { name: /advanced/i }));
    fireEvent.change(screen.getByPlaceholderText(/paste the pairing payload/i), {
      target: {
        value: `cadero://p?r=http%3A%2F%2Frelay.test&m=${ROOM}&k=${"A".repeat(43)}&l=Studio&t=m`,
      },
    });
    fireEvent.click(screen.getByRole("button", { name: /pair manually/i }));

    await waitFor(() => expect(machineSockets).toHaveLength(1));
    expect(machineSockets[0].opts.roomId).toBe(ROOM);
    expect(legacySockets).toHaveLength(0);
    expect(store.getSnapshot().sessions).toHaveLength(0);
    expect(await screen.findByText("Studio")).toBeDefined();
    expect(screen.queryByText(/pair with your desktop/i)).toBeNull();
    // The machine key never lands in sessionStorage (only IndexedDB holds it).
    for (let i = 0; i < sessionStorage.length; i += 1) {
      expect(sessionStorage.getItem(sessionStorage.key(i)!)).not.toContain("A".repeat(43));
    }
  });

  it("asks before adding a machine from a #pair= deep link, then adds it and clears its stash", async () => {
    sessionStorage.setItem("cadero_oauth_token", "cadero_abc");
    const { store, machineStore, machineSockets, legacySockets, storage } = harness([]);
    const payload = `cadero://p?r=http%3A%2F%2Frelay.test&m=${ROOM}&k=${"A".repeat(43)}&l=Studio&t=m`;
    window.location.hash = `#pair=${encodeURIComponent(payload)}`;
    render(<CaderoApp store={store} machineStore={machineStore} />);

    // A link anyone could send must not silently pair a computer.
    expect(await screen.findByText("Add computer 'Studio' via relay relay.test?")).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(machineSockets).toHaveLength(0);
    expect(await storage.load()).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(machineSockets).toHaveLength(1));
    expect(machineSockets[0].opts.roomId).toBe(ROOM);
    expect(legacySockets).toHaveLength(0);
    expect(sessionStorage.getItem("cadero_pairing_stash")).toBeNull();
    expect(screen.queryByText(/Add computer/)).toBeNull();
  });

  it("cancelling a machine deep link discards it: nothing stored, no socket, stash cleared", async () => {
    sessionStorage.setItem("cadero_oauth_token", "cadero_abc");
    const { store, machineStore, machineSockets, storage } = harness([]);
    const payload = `cadero://p?r=http%3A%2F%2Frelay.test&m=${ROOM}&k=${"A".repeat(43)}&t=m`;
    window.location.hash = `#pair=${encodeURIComponent(payload)}`;
    render(<CaderoApp store={store} machineStore={machineStore} />);

    expect(await screen.findByText("Add computer 'Computer' via relay relay.test?")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/Add computer/)).toBeNull();
    expect(sessionStorage.getItem("cadero_pairing_stash")).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(machineSockets).toHaveLength(0);
    expect(await storage.load()).toEqual([]);
  });

  it("keeps already-paired machines in storage when a deep link pairs another during restore", async () => {
    sessionStorage.setItem("cadero_oauth_token", "cadero_abc");
    const { store, machineStore, machineSockets, storage } = harness([STORED]);
    const second = "mach_fedcba9876543210";
    const payload = `cadero://p?r=http%3A%2F%2Frelay.test&m=${second}&k=${"B".repeat(43)}&l=Studio&t=m`;
    window.location.hash = `#pair=${encodeURIComponent(payload)}`;
    render(<CaderoApp store={store} machineStore={machineStore} />);

    fireEvent.click(await screen.findByRole("button", { name: "Add" }));
    await waitFor(() => expect(machineSockets).toHaveLength(2));
    await waitFor(async () => {
      const saved = await storage.load();
      expect(saved.map((m) => m.roomId).sort()).toEqual([ROOM, second]);
    });
    expect(await screen.findByText("Studio")).toBeDefined();
    expect(screen.getByText("MacBook")).toBeDefined();
  });

  it("pairing a legacy session from a machine session switches the view to the new session", async () => {
    sessionStorage.setItem("cadero_oauth_token", "cadero_abc");
    const { store, machineStore, machineSockets, legacySockets } = harness();
    render(<CaderoApp store={store} machineStore={machineStore} />);
    await openMachineSession(machineSockets);

    fireEvent.click(screen.getByRole("button", { name: "Machines" }));
    fireEvent.click(await screen.findByRole("button", { name: "Pair a computer" }));
    fireEvent.click(await screen.findByRole("button", { name: /advanced/i }));
    fireEvent.change(screen.getByPlaceholderText(/paste the pairing payload/i), {
      target: { value: `cadero://p?r=http%3A%2F%2Frelay.test&m=room_legacy01&k=${"C".repeat(43)}` },
    });
    fireEvent.click(screen.getByRole("button", { name: /pair manually/i }));

    await waitFor(() => expect(legacySockets).toHaveLength(1));
    await waitFor(() => expect(machineStore.getSnapshot().active).toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId("tab-room_legacy01").getAttribute("aria-selected")).toBe("true"),
    );
    expect(screen.queryByText("cadence · MacBook")).toBeNull();
  });

  it("streams reach the terminal only while their view is active (legacy → machine → legacy)", async () => {
    sessionStorage.setItem("cadero_oauth_token", "cadero_abc");
    const { store, machineStore, machineSockets, legacySockets } = harness();
    await store.addSession({ relay: "http://relay.test", room: "room_legacy01", key: "C".repeat(43) }, "cadero_abc");
    const legacy = legacySockets[0];
    const legacyData = (chunk: string) =>
      deliver(legacy, { event: "TERMINAL_DATA", meta: { session_id: "s" }, payload: { chunk } });
    const machineData = (socket: FakeSocket, chunk: string) =>
      deliver(socket, { event: "TERMINAL_DATA", meta: { session_id: SESSION }, payload: { chunk } });
    const shown = (marker: string) => writes.some((w) => w.includes(marker));

    render(<CaderoApp store={store} machineStore={machineStore} />);
    // Legacy tab active: its stream is shown.
    legacyData("LEGACY-1");
    await waitFor(() => expect(shown("LEGACY-1")).toBe(true));

    // Machine session active: only the machine stream reaches the terminal.
    fireEvent.click(screen.getByRole("button", { name: "Machines" }));
    const socket = await openMachineSession(machineSockets);
    writes.length = 0;
    legacyData("LEGACY-2");
    machineData(socket, "MACH-1");
    await waitFor(() => expect(shown("MACH-1")).toBe(true));
    expect(shown("LEGACY-2")).toBe(false);

    // Back on the legacy tab: the machine stream stops, the legacy one resumes.
    fireEvent.click(screen.getByTestId("tab-room_legacy01"));
    await waitFor(() => expect(screen.queryByText("cadence · MacBook")).toBeNull());
    writes.length = 0;
    machineData(socket, "MACH-2");
    legacyData("LEGACY-3");
    await waitFor(() => expect(shown("LEGACY-3")).toBe(true));
    expect(shown("MACH-2")).toBe(false);
  });
});

describe("machine approval cards", () => {
  const DIALOG = "Bash command\n\n  rm -rf build && touch x\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No";
  const WARNING = "Couldn't read the whole dialog — tap View terminal or check your desk.";

  function pendingEvent(id: string, complete = true): WireEvent {
    return {
      event: "APPROVAL_PENDING",
      meta: { session_id: SESSION },
      payload: { approval_id: id, agent: "claude", command: "rm -rf build", prompt: DIALOG, complete },
    };
  }

  function stateWithApproval(id: string): WireEvent {
    if (STATE.event !== "MACHINE_STATE") throw new Error("unreachable");
    return {
      ...STATE,
      payload: {
        ...STATE.payload,
        sessions: [
          {
            ...STATE.payload.sessions[0]!,
            pending_approval: { approval_id: id, agent: "claude", command: "rm -rf build", complete: true },
          },
        ],
      },
    };
  }

  const card = () => screen.queryByTestId("approval-card");

  /** The prompt_id the phone put on its n-th prompt to the session. */
  function promptIdOf(socket: FakeSocket, n: number): string {
    const sent = sentFor(socket, "EXECUTE_AGENT_PROMPT")[n]!;
    if (sent.event !== "EXECUTE_AGENT_PROMPT" || !sent.payload.prompt_id) throw new Error("no prompt_id");
    return sent.payload.prompt_id;
  }

  function refusal(reason: "approval-pending" | "approval-just-cleared" | "screen-busy" | "queue-full", promptId: string): WireEvent {
    return { event: "PROMPT_REFUSED", meta: { session_id: SESSION }, payload: { reason, prompt_id: promptId } };
  }
  const promptInput = () => screen.getByPlaceholderText(/prompt the agent/i) as HTMLInputElement;

  function renderApp() {
    sessionStorage.setItem("cadero_oauth_token", "cadero_abc");
    const h = harness();
    render(<CaderoApp store={h.store} machineStore={h.machineStore} />);
    return h;
  }

  it("shows the badge, the dot and the full dialog; disables the prompt; Deny answers and clears the card", async () => {
    const { machineSockets } = renderApp();
    const socket = await openMachineSession(machineSockets);
    expect(promptInput().disabled).toBe(false);

    deliver(socket, pendingEvent("a_1"));
    const shownCard = await screen.findByTestId("approval-card");
    // The whole on-screen dialog is what the user approves on, verbatim.
    expect(shownCard.querySelector("pre")!.textContent).toBe(DIALOG);
    expect(screen.getByText("rm -rf build")).toBeDefined();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDefined();
    expect(screen.queryByText(WARNING)).toBeNull();
    expect(promptInput().disabled).toBe(true);
    expect(screen.getByLabelText("pending approval").getAttribute("data-pending")).toBe("true");

    // The Machines panel marks the session too.
    fireEvent.click(screen.getByRole("button", { name: "Machines" }));
    expect(await screen.findByText("needs approval")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByText("needs approval")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => expect(sentFor(socket, "ANSWER_APPROVAL")).toHaveLength(1));
    expect(sentFor(socket, "ANSWER_APPROVAL")[0]!.payload).toEqual({ approval_id: "a_1", decision: "DENY" });
    await waitFor(() => expect(card()).toBeNull());
    expect(screen.queryByLabelText("pending approval")).toBeNull();
    expect(promptInput().disabled).toBe(false);
  });

  it("an incomplete dialog is Deny-only and says so", async () => {
    const { machineSockets } = renderApp();
    const socket = await openMachineSession(machineSockets);
    deliver(socket, pendingEvent("a_2", false));
    await screen.findByTestId("approval-card");
    expect(screen.getByText(WARNING)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(sentFor(socket, "ANSWER_APPROVAL").map((e) => e.payload)).toEqual([
        { approval_id: "a_2", decision: "DENY" },
      ]),
    );
  });

  it("a state-only approval is Deny-only until APPROVAL_PENDING brings the full dialog", async () => {
    const { machineSockets } = renderApp();
    const socket = await openMachineSession(machineSockets);
    deliver(socket, stateWithApproval("a_3"));
    await screen.findByTestId("approval-card");
    expect(screen.getByText(WARNING)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDefined();
    expect(promptInput().disabled).toBe(true);

    deliver(socket, pendingEvent("a_3"));
    const approve = (await screen.findByRole("button", { name: "Approve" })) as HTMLButtonElement;
    // Approve arms only after a short delay, so a tap meant for Deny cannot land on it.
    await waitFor(() => expect(approve.disabled).toBe(false), { timeout: 2000 });
    fireEvent.click(approve);
    expect(screen.queryByText(WARNING)).toBeNull();
    await waitFor(() =>
      expect(sentFor(socket, "ANSWER_APPROVAL").map((e) => e.payload)).toEqual([
        { approval_id: "a_3", decision: "APPROVE" },
      ]),
    );
    await waitFor(() => expect(card()).toBeNull());
  });

  it("View terminal minimizes the card without answering; the session chip reopens it", async () => {
    const { machineSockets } = renderApp();
    const socket = await openMachineSession(machineSockets);
    deliver(socket, pendingEvent("a_5"));
    await screen.findByTestId("approval-card");
    fireEvent.click(screen.getByRole("button", { name: "View terminal" }));
    await waitFor(() => expect(card()).toBeNull());
    // Still pending: the dot stays, prompts stay blocked, nothing was answered.
    expect(screen.getByLabelText("pending approval")).toBeDefined();
    expect(promptInput().disabled).toBe(true);
    expect(sentFor(socket, "ANSWER_APPROVAL")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("session-chip"));
    expect(await screen.findByTestId("approval-card")).toBeDefined();
    expect(sentFor(socket, "ANSWER_APPROVAL")).toHaveLength(0);
  });

  it("opening the session from the Machines panel reopens a minimized card", async () => {
    const { machineSockets } = renderApp();
    const socket = await openMachineSession(machineSockets);
    deliver(socket, pendingEvent("a_6"));
    await screen.findByTestId("approval-card");
    fireEvent.click(screen.getByRole("button", { name: "View terminal" }));
    await waitFor(() => expect(card()).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Machines" }));
    fireEvent.click(await screen.findByText("needs approval"));
    expect(await screen.findByTestId("approval-card")).toBeDefined();
    expect(sentFor(socket, "ANSWER_APPROVAL")).toHaveLength(0);
  });

  it("a new dialog shows its card even while the previous one was minimized", async () => {
    const { machineSockets } = renderApp();
    const socket = await openMachineSession(machineSockets);
    deliver(socket, pendingEvent("a_7"));
    await screen.findByTestId("approval-card");
    fireEvent.click(screen.getByRole("button", { name: "View terminal" }));
    await waitFor(() => expect(card()).toBeNull());
    deliver(socket, pendingEvent("a_8"));
    expect(await screen.findByTestId("approval-card")).toBeDefined();
  });

  it("an answer names the card the user tapped: a replaced card's tap sends nothing", async () => {
    const h = renderApp();
    const socket = await openMachineSession(h.machineSockets);
    deliver(socket, pendingEvent("a_9", false));
    await screen.findByTestId("approval-card");
    const deny = screen.getByRole("button", { name: "Deny" });
    // The daemon's newer dialog reaches the store before React re-renders the card.
    act(() => {
      void socket.opts.onEvent(pendingEvent("a_10", false));
      fireEvent.click(deny);
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(sentFor(socket, "ANSWER_APPROVAL").map((e) => e.payload)).not.toContainEqual({
      approval_id: "a_10",
      decision: "DENY",
    });
  });

  it("a refused prompt shows why under the input and puts the text back", async () => {
    const { machineSockets } = renderApp();
    const socket = await openMachineSession(machineSockets);
    fireEvent.change(promptInput(), { target: { value: "1 and carry on" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => expect(sentFor(socket, "EXECUTE_AGENT_PROMPT")).toHaveLength(1));
    expect(promptInput().value).toBe("");

    deliver(socket, pendingEvent("a_9"));
    deliver(socket, refusal("approval-pending", promptIdOf(socket, 0)));
    expect(await screen.findByText("Not sent — answer the dialog on the agent's screen first")).toBeDefined();
    expect(promptInput().value).toBe("1 and carry on");

    // Answered: the notice goes, the text stays, and the user sends it again.
    deliver(socket, { event: "APPROVAL_CLEARED", meta: { session_id: SESSION }, payload: { approval_id: "a_9", outcome: "desk" } });
    await waitFor(() => expect(screen.queryByText("Not sent — answer the dialog on the agent's screen first")).toBeNull());
    expect(promptInput().disabled).toBe(false);
    expect(promptInput().value).toBe("1 and carry on");
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => expect(sentFor(socket, "EXECUTE_AGENT_PROMPT")).toHaveLength(2));
    expect((sentFor(socket, "EXECUTE_AGENT_PROMPT")[1]!.payload as { prompt: string }).prompt).toBe("1 and carry on");

    deliver(socket, refusal("screen-busy", promptIdOf(socket, 1)));
    expect(await screen.findByText("Not sent — try again in a moment")).toBeDefined();
    expect(promptInput().value).toBe("1 and carry on");
  });

  it("a refusal never overwrites text the user has typed since", async () => {
    const { machineSockets } = renderApp();
    const socket = await openMachineSession(machineSockets);
    fireEvent.change(promptInput(), { target: { value: "first" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => expect(sentFor(socket, "EXECUTE_AGENT_PROMPT")).toHaveLength(1));
    fireEvent.change(promptInput(), { target: { value: "second, half typed" } });
    deliver(socket, refusal("queue-full", promptIdOf(socket, 0)));
    expect(await screen.findByText("Not sent — too many prompts waiting")).toBeDefined();
    expect(promptInput().value).toBe("second, half typed");
  });

  it("switching sessions never refills the input from a refusal of another session or an old one", async () => {
    const OTHER = "s_ef34gh";
    const { machineSockets } = renderApp();
    await waitFor(() => expect(machineSockets).toHaveLength(1));
    const socket = machineSockets[0]!;
    if (STATE.event !== "MACHINE_STATE") throw new Error("unreachable");
    const base = STATE.payload.sessions[0]!;
    deliver(socket, {
      ...STATE,
      payload: { ...STATE.payload, sessions: [base, { ...base, id: OTHER, cwd: "/w/backend", title: "backend" }] },
    });
    const open = async (title: RegExp, header: string) => {
      if (!screen.queryByRole("button", { name: title })) fireEvent.click(screen.getByRole("button", { name: "Machines" }));
      fireEvent.click(await screen.findByRole("button", { name: title }));
      await screen.findByText(header);
    };
    await open(/cadence/, "cadence · MacBook");

    // Refused while shown: the text comes back.
    fireEvent.change(promptInput(), { target: { value: "for cadence" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => expect(sentFor(socket, "EXECUTE_AGENT_PROMPT")).toHaveLength(1));
    deliver(socket, refusal("screen-busy", promptIdOf(socket, 0)));
    await waitFor(() => expect(promptInput().value).toBe("for cadence"));
    fireEvent.change(promptInput(), { target: { value: "" } });

    await open(/backend/, "backend · MacBook");
    expect(promptInput().value).toBe("");
    expect(screen.queryByText("Not sent — try again in a moment")).toBeNull();
    // Back on cadence: its old notice shows, but the input is not refilled.
    await open(/cadence/, "cadence · MacBook");
    expect(screen.getByText("Not sent — try again in a moment")).toBeDefined();
    expect(promptInput().value).toBe("");

    // Sent from cadence, refused after the user moved to backend: backend's input is untouched,
    // and cadence shows the notice without refilling.
    fireEvent.change(promptInput(), { target: { value: "late one" } });
    fireEvent.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => expect(sentFor(socket, "EXECUTE_AGENT_PROMPT")).toHaveLength(2));
    await open(/backend/, "backend · MacBook");
    deliver(socket, refusal("queue-full", promptIdOf(socket, 1)));
    await new Promise((r) => setTimeout(r, 20));
    expect(promptInput().value).toBe("");
    expect(screen.queryByText("Not sent — too many prompts waiting")).toBeNull();
    await open(/cadence/, "cadence · MacBook");
    expect(screen.getByText("Not sent — too many prompts waiting")).toBeDefined();
    expect(promptInput().value).toBe("");
  });

  it("a repeated identical APPROVAL_PENDING keeps the same card (no reset)", async () => {
    const { machineSockets } = renderApp();
    const socket = await openMachineSession(machineSockets);
    deliver(socket, pendingEvent("a_4"));
    const first = await screen.findByTestId("approval-card");
    // Same DOM nodes afterwards: a user scrolled down the dialog keeps their place.
    const firstDialog = first.querySelector("pre")!;
    deliver(socket, pendingEvent("a_4"));
    deliver(socket, stateWithApproval("a_4"));
    deliver(socket, pendingEvent("a_4"));
    expect(card()).toBe(first);
    expect(card()!.querySelector("pre")).toBe(firstDialog);
    expect(screen.getByRole("button", { name: "Approve" })).toBeDefined();
    expect(sentFor(socket, "ANSWER_APPROVAL")).toHaveLength(0);
  });
});
