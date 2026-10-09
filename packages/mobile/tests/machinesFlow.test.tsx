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
  const machineStore = createMachineStore({
    socketFactory: fakeFactory(machineSockets),
    storage: createMemoryMachineStorage(stored),
  });
  return { store, machineStore, machineSockets, legacySockets };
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
    expect(signIn.getAttribute("href")).toContain("/v1/oauth/login");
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

  it("consumes a machine #pair= deep link and clears its stash", async () => {
    sessionStorage.setItem("cadero_oauth_token", "cadero_abc");
    const { store, machineStore, machineSockets, legacySockets } = harness([]);
    const payload = `cadero://p?r=http%3A%2F%2Frelay.test&m=${ROOM}&k=${"A".repeat(43)}&t=m`;
    window.location.hash = `#pair=${encodeURIComponent(payload)}`;
    render(<CaderoApp store={store} machineStore={machineStore} />);

    await waitFor(() => expect(machineSockets).toHaveLength(1));
    expect(legacySockets).toHaveLength(0);
    expect(sessionStorage.getItem("cadero_pairing_stash")).toBeNull();
  });
});
