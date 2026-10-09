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
