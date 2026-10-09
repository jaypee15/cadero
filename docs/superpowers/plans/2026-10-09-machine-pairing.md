# Cadero Machine Pairing Implementation Plan (Plan 2 of 5)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pair a phone once per machine (`cadero pair`), and from then on see every agent session running in that machine's Cadero daemon on the phone — live terminal, catch-up, and prompts — without a QR per session.

**Architecture:** The relay gains long-lived **machine rooms** (`mach_…`, bound to the owner's GitHub login, 90-day TTL). `cadero pair` creates the machine identity (`~/.cadero/machine.json`: relay, room, AES key, label) and shows one QR. The daemon (Plan 1) runs a **MachineBridge**: one encrypted relay connection that observes every hosted session and multiplexes them over the machine room by `meta.session_id` (`MACHINE_STATE`, `TERMINAL_DATA`, `SESSION_ENDED` out; `MACHINE_STATE_REQUEST`, `TERMINAL_CATCHUP_REQUEST`, `TERMINAL_RESIZE`, `EXECUTE_AGENT_PROMPT` in). The phone gains a **machine store** (machines persisted in IndexedDB) and a Machines panel listing machines → sessions; selecting a session shows it in the existing terminal view.

**Tech Stack:** TypeScript strict, Node 20+, zod, ws, node-pty, Fastify + Redis (relay), Next.js + React 19 + xterm (mobile), vitest (+ `fake-indexeddb` dev dependency in mobile).

**Spec:** `docs/superpowers/specs/2026-10-08-machine-daemon-design.md` — this plan covers "Install, pairing" (pair-once-per-machine, `cadero pair`, machine room/key, rotate), "Relay → Machine rooms", the machine-room events needed for a live terminal (`MACHINE_STATE`, terminal data, catch-up, resize, prompt), "Storage: machine pairings move to IndexedDB", and the phone's Machines → Sessions home in its raw-terminal form. Structured timeline, approvals and adapters are Plan 3; discovery/take over/resume/new session Plan 4; install/shim/PWA/push Plan 5.

**Builds on:** Plan 1 (merged): `packages/cli/src/daemon/{ipc,paths,hostedSession,server,client}.ts`, `launcher.ts`, `terminalSequences.ts`.

## Global Constraints

- Node 20 or newer; TypeScript strict; after every task `npm run typecheck` and the touched packages' tests pass. Protocol changes need `npm run build --workspace=@cadero/protocol` before cli/mobile tests; relay changes need `npm run build --workspace=@cadero/relay` before cli/mobile tests that import it.
- No new runtime dependencies in any package. One new **dev** dependency allowed: `fake-indexeddb` in `@cadero/mobile`.
- Zero-knowledge holds: the machine AES key travels only via the QR; at rest it lives only in `~/.cadero/machine.json` (mode `0600`, dir `0700`) and the phone's IndexedDB. The relay sees room ids, owner logins and ciphertext only.
- Machine room ids are `mach_` + 16 lowercase hex chars; TTL `MACHINE_ROOM_TTL_SECONDS = 7776000` (90 days), refreshed on every join and every relayed frame. Legacy session rooms (`room_…`, 4 h TTL) are unchanged.
- A machine room may be joined only by a token whose GitHub login equals the room's owner; anything else closes with `4401 unauthorized`.
- Desk-first (spec): a phone `TERMINAL_RESIZE` is applied to a session only while no desk terminal is attached to it.
- Intent isolation (PRD): from the phone the daemon accepts only: state request, catch-up request, resize, and prompt text (written to the PTY followed by `\r`, exactly as `cadero start` does today). Nothing else reaches a PTY.
- Fail open (Plan 1 rule): relay, bridge or pairing problems never affect local sessions, launchers or `cadero attach`. The daemon runs local-only when there is no machine identity or no login.
- `cadero start`, legacy session rooms, and the phone's existing per-session tabs keep working unchanged. **Ruling:** `cadero start` does not become an alias in this plan — daemon sessions have no phone approvals until Plan 3, so aliasing now would regress `cadero start`; the alias moves to Plan 3.
- The phone's OAuth token storage is unchanged (`sessionStorage`); machines persist across tab closes, sign-in may be needed again. Changing token persistence is out of scope.
- Repo conventions: ESM `.js` suffixes in cli/relay/protocol (mobile uses extensionless imports like its existing files), named exports, comments explain *why*, tests under each package's `tests/`.

## Review Focus

1. **Either side connects or reconnects first** — phone opens before the daemon is online, or the daemon restarts while the phone is open: the phone must converge to the current session list and terminal (state request on every connect/gap; daemon pushes state on every connect). Tests in Task 4, Task 6 and Task 8.
2. **Someone else's GitHub account learns a machine room id** — it must be refused at join (4401), never routed. Tests in Task 2 and Task 8.
3. **A machine left unused for days** — its room must still exist (90-day TTL, refreshed on join). Test in Task 2.
4. **Desk terminal attached while the phone sends a resize** — the PTY keeps the desk size; once the desk detaches the phone may size it. Tests in Task 3 and Task 8.
5. **Daemon idle with no phone connected** — must not reconnect to the relay every ~45 s (relay pings count as liveness). Test in Task 4.

## File Structure

```
packages/protocol/src/
  pairing.ts             (modify) machine payload kind (t=m / kind=machine)
  events.ts              (modify) MACHINE_STATE, MACHINE_STATE_REQUEST
packages/relay/src/
  rooms.ts               (modify) machine rooms: create, owner, 90-day TTL
  server.ts              (modify) POST /v1/machines
  socket.ts              (modify) owner check on join, TTL refresh on join
packages/cli/src/
  daemon/ipc.ts          (modify) machine-changed request, ok reply
  daemon/hostedSession.ts (modify) observers, remote replay, desk-first remote resize
  daemon/server.ts       (modify) onChange lifecycle hook, listSessions/getSession, machine-changed
  daemon/machineBridge.ts  daemon sessions ⇄ encrypted machine room
  socket.ts              (modify) relay ping counts as liveness; injectable stale timings
  machine.ts             machine identity file + relay registration + payload
  pairing.ts             (modify) shared payload builder
  pairingQr.ts           terminal QR printing shared by start and pair
  main.ts                (modify) `cadero pair`, daemon starts/reloads the bridge
packages/mobile/src/
  state/machineStorage.ts  IndexedDB (and in-memory) persistence of paired machines
  state/machineStore.ts    machine runtimes: socket, sessions, buffers, active target
  components/MachinesPanel.tsx  machines → sessions list
  app/CaderoApp.tsx      (modify) machine pairing, panel, sink/prompt routing
```

---

### Task 1: Protocol — machine pairing payloads and machine-state events

**Files:**
- Modify: `packages/protocol/src/pairing.ts`
- Modify: `packages/protocol/src/events.ts`
- Test: `packages/protocol/tests/pairing.test.ts`, `packages/protocol/tests/events.test.ts` (append; create the file if it does not exist — check `ls packages/protocol/tests` first and follow the existing file's imports)

**Interfaces:**
- Produces: `ParsedPairing.kind?: "machine"` (absent = legacy session room); compact param `t=m`, long-form param `kind=machine`.
- Produces: `MachineSessionSchema` / `MachineSession` `{ id, agent: "claude"|"opencode"|"codex", cwd, title, started_at, desk_attached }`; events `MACHINE_STATE { machine: { label }, sessions: MachineSession[] }` and `MACHINE_STATE_REQUEST {}` in `WireEventSchema`; types `MachineState`, `MachineStateRequest`.

- [ ] **Step 1: Write the failing tests**

Append to the pairing test file:

```ts
describe("machine pairing payloads", () => {
  const key = "A".repeat(43);

  it("parses the compact machine form", () => {
    expect(parsePairingPayload(`cadero://p?r=cadero.dev&m=mach_0123456789abcdef&k=${key}&l=MacBook&t=m`)).toEqual({
      relay: "https://cadero.dev",
      room: "mach_0123456789abcdef",
      key,
      label: "MacBook",
      kind: "machine",
    });
  });

  it("parses the long machine form", () => {
    const parsed = parsePairingPayload(
      `cadero://pair?v=1&relay=https%3A%2F%2Fcadero.dev&room=mach_0123456789abcdef&key=${key}&kind=machine`,
    );
    expect(parsed.kind).toBe("machine");
  });

  it("keeps legacy payloads kind-less and rejects unknown kinds", () => {
    expect(parsePairingPayload(`cadero://p?r=cadero.dev&m=room_1&k=${key}`)).not.toHaveProperty("kind");
    expect(() => parsePairingPayload(`cadero://p?r=cadero.dev&m=room_1&k=${key}&t=x`)).toThrow(
      "not a cadero pairing payload",
    );
  });
});
```

Append to the events test file:

```ts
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/protocol`
Expected: FAIL — `kind` missing from parsed results; `MACHINE_STATE` not in the union.

- [ ] **Step 3: Implement**

`packages/protocol/src/pairing.ts` — add `kind` to the interface and both parse branches:

```ts
export interface ParsedPairing {
  relay: string;
  room: string;
  key: string;
  /** Human label (e.g. "claude · cadence"); absent for legacy payloads. */
  label?: string;
  /** "machine" for a machine room (`cadero pair`); absent for a single session room. */
  kind?: "machine";
}

function parseKind(raw: string | null): "machine" | undefined {
  if (raw === null) return undefined;
  if (raw === "m" || raw === "machine") return "machine";
  throw new Error("not a cadero pairing payload");
}

function withOptional(
  base: { relay: string; room: string; key: string },
  label: string | undefined,
  kind: "machine" | undefined,
): ParsedPairing {
  return {
    ...base,
    ...(label !== undefined ? { label } : {}),
    ...(kind !== undefined ? { kind } : {}),
  };
}
```

In the long-form branch replace the return with `return withOptional({ relay, room, key }, parseLabel(url.searchParams.get("label")), parseKind(url.searchParams.get("kind")));` and in the compact branch `return withOptional({ relay, room, key }, parseLabel(url.searchParams.get("l")), parseKind(url.searchParams.get("t")));`.

`packages/protocol/src/events.ts` — before `WireEventSchema`:

```ts
// A machine room multiplexes every daemon session; the phone learns which
// sessions exist (and which have a desk terminal attached) from this list.
export const MachineSessionSchema = z.object({
  id: z.string().min(1),
  agent: z.enum(["claude", "opencode", "codex"]),
  cwd: z.string(),
  title: z.string(),
  started_at: z.number().int().nonnegative(),
  desk_attached: z.boolean(),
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
```

Add `MachineStateSchema` and `MachineStateRequestSchema` to the `z.discriminatedUnion("event", [...])` list, and export:

```ts
export type MachineSession = z.infer<typeof MachineSessionSchema>;
export type MachineState = z.infer<typeof MachineStateSchema>;
export type MachineStateRequest = z.infer<typeof MachineStateRequestSchema>;
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/protocol && npm run build --workspace=@cadero/protocol && npm run typecheck`
Expected: PASS (mobile/cli/relay typecheck unaffected — new union members only).

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/pairing.ts packages/protocol/src/events.ts packages/protocol/tests
git commit -m "protocol: machine pairing payload kind; MACHINE_STATE and MACHINE_STATE_REQUEST events"
```

---

### Task 2: Relay — owner-bound machine rooms

**Files:**
- Modify: `packages/relay/src/rooms.ts`
- Modify: `packages/relay/src/server.ts`
- Modify: `packages/relay/src/socket.ts`
- Test: `packages/relay/tests/rooms.test.ts`, `packages/relay/tests/pair.test.ts`, `packages/relay/tests/socket.test.ts` (append)

**Interfaces:**
- Produces: `MACHINE_ROOM_TTL_SECONDS = 7776000`; `RoomStore.createMachineRoom(owner: string): Promise<string>`; `RoomStore.roomOwner(roomId: string): Promise<string | null>` (null for legacy rooms); `roomExists`/`touchRoom` handle both kinds.
- Produces: `POST /v1/machines` → `200 { room_id }` | `401 { error: "unauthorized" }` | `503 { error: "relay unavailable" }`.
- Behaviour: `/v1/stream` joins a machine room only if `verifyUser(token) === owner`, else close `4401 unauthorized`; every successful join calls `touchRoom`.

Before editing, run `grep -rn "RoomStore" packages/relay packages/cli packages/mobile packages/e2e` and update any other implementer of the interface (e.g. test fakes) so typecheck passes.

- [ ] **Step 1: Write the failing tests**

Append to `packages/relay/tests/rooms.test.ts` (reuse its `redisUrl` constant):

```ts
describe("machine rooms", () => {
  it("creates an owner-bound machine room with a 90-day TTL", async () => {
    const store = createRoomStore(redisUrl);
    const id = await store.createMachineRoom("octocat");
    expect(id).toMatch(/^mach_[0-9a-f]{16}$/);
    expect(await store.roomExists(id)).toBe(true);
    expect(await store.roomOwner(id)).toBe("octocat");
    const redis = new Redis(redisUrl);
    const ttl = await redis.ttl(`cadero:machine:${id}`);
    expect(ttl).toBeGreaterThan(MACHINE_ROOM_TTL_SECONDS - 60);
    await redis.expire(`cadero:machine:${id}`, 10);
    await store.touchRoom(id); // refresh restores the long TTL
    expect(await redis.ttl(`cadero:machine:${id}`)).toBeGreaterThan(MACHINE_ROOM_TTL_SECONDS - 60);
    redis.disconnect();
    store.disconnect();
  });

  it("legacy rooms have no owner and keep the short TTL", async () => {
    const store = createRoomStore(redisUrl);
    const id = await store.createRoom();
    expect(await store.roomOwner(id)).toBeNull();
    expect(await store.roomExists("mach_0000000000000000")).toBe(false);
    store.disconnect();
  });
});
```

(Import `Redis` from `ioredis` and `MACHINE_ROOM_TTL_SECONDS` from `../src/rooms.js`.)

Append to `packages/relay/tests/pair.test.ts`:

```ts
describe("POST /v1/machines", () => {
  it("creates a machine room owned by the caller", async () => {
    const app = createServer({ redisUrl, verifyUser: async () => "octocat" });
    const res = await app.inject({ method: "POST", url: "/v1/machines", headers: { authorization: "Bearer good" } });
    expect(res.statusCode).toBe(200);
    const { room_id } = res.json() as { room_id: string };
    expect(room_id).toMatch(/^mach_[0-9a-f]{16}$/);
    const store = createRoomStore(redisUrl);
    expect(await store.roomOwner(room_id)).toBe("octocat");
    store.disconnect();
    await app.close();
  });

  it("rejects an unauthenticated caller", async () => {
    const app = createServer({ redisUrl, verifyUser: async () => { throw new Error("nope"); } });
    const res = await app.inject({ method: "POST", url: "/v1/machines", headers: { authorization: "Bearer bad" } });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
```

Append to `packages/relay/tests/socket.test.ts` a test that listens a server whose `verifyUser` maps tokens to logins (`{ owner: "octocat", intruder: "mallory" }`), creates a machine room owned by `octocat`, and asserts:
- a `ws` client connecting with `token=intruder` receives close code `4401`;
- a client with `token=owner` stays open (no close within 300 ms) and two owner clients can exchange a frame (reuse the file's existing envelope/frame helpers for the exchange).

```ts
it("refuses another account on a machine room and admits the owner", async () => {
  const logins: Record<string, string> = { owner: "octocat", intruder: "mallory" };
  const app = createServer({
    redisUrl,
    verifyUser: async (token) => {
      const login = logins[token];
      if (!login) throw new Error("unauthorized");
      return login;
    },
  });
  await app.listen({ port: 0 });
  const port = (app.server.address() as { port: number }).port;
  const store = createRoomStore(redisUrl);
  const roomId = await store.createMachineRoom("octocat");
  store.disconnect();
  const url = (token: string) => `ws://127.0.0.1:${port}/v1/stream?room_id=${roomId}&token=${token}`;

  const intruder = new WebSocket(url("intruder"));
  const code = await new Promise<number>((resolve) => intruder.on("close", (c) => resolve(c)));
  expect(code).toBe(4401);

  const owner = new WebSocket(url("owner"));
  await new Promise<void>((resolve, reject) => owner.once("open", () => resolve()).once("error", reject));
  const closedEarly = await new Promise<boolean>((resolve) => {
    owner.once("close", () => resolve(true));
    setTimeout(() => resolve(false), 300);
  });
  expect(closedEarly).toBe(false);
  owner.close();
  await app.close();
});
```

(Import `WebSocket` from `ws` if the file does not already.)

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/relay`
Expected: FAIL — `createMachineRoom` is not a function; `/v1/machines` 404; intruder not closed with 4401.

- [ ] **Step 3: Implement**

`packages/relay/src/rooms.ts`:

```ts
import { Redis } from "ioredis";
import { randomBytes } from "node:crypto";

export const ROOM_TTL_SECONDS = 14400;
/** A paired machine may sit unused for weeks; every join/frame refreshes this. */
export const MACHINE_ROOM_TTL_SECONDS = 7776000;

const MACHINE_PREFIX = "mach_";

function roomKey(roomId: string): string {
  return `cadero:room:${roomId}`;
}

function machineKey(roomId: string): string {
  return `cadero:machine:${roomId}`;
}

function isMachineRoom(roomId: string): boolean {
  return roomId.startsWith(MACHINE_PREFIX);
}

export interface RoomStore {
  createRoom(): Promise<string>;
  /** A long-lived room only `owner` (a GitHub login) may join. */
  createMachineRoom(owner: string): Promise<string>;
  roomExists(roomId: string): Promise<boolean>;
  /** The owning login for a machine room; null for legacy session rooms. */
  roomOwner(roomId: string): Promise<string | null>;
  touchRoom(roomId: string): Promise<void>;
  disconnect(): void;
}

export function createRoomStore(redisUrl: string): RoomStore {
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
  redis.on("error", () => {
    // Callers surface failures through rejected commands; connection errors
    // stay silent so redis-down does not spam stderr.
  });

  return {
    async createRoom(): Promise<string> {
      const roomId = `room_${randomBytes(8).toString("hex")}`;
      await redis.set(roomKey(roomId), "1", "EX", ROOM_TTL_SECONDS);
      return roomId;
    },

    async createMachineRoom(owner: string): Promise<string> {
      const roomId = `${MACHINE_PREFIX}${randomBytes(8).toString("hex")}`;
      await redis.set(machineKey(roomId), owner, "EX", MACHINE_ROOM_TTL_SECONDS);
      return roomId;
    },

    async roomExists(roomId: string): Promise<boolean> {
      const key = isMachineRoom(roomId) ? machineKey(roomId) : roomKey(roomId);
      return (await redis.exists(key)) === 1;
    },

    async roomOwner(roomId: string): Promise<string | null> {
      if (!isMachineRoom(roomId)) return null;
      return redis.get(machineKey(roomId));
    },

    async touchRoom(roomId: string): Promise<void> {
      if (isMachineRoom(roomId)) await redis.expire(machineKey(roomId), MACHINE_ROOM_TTL_SECONDS);
      else await redis.expire(roomKey(roomId), ROOM_TTL_SECONDS);
    },

    disconnect(): void {
      redis.disconnect();
    },
  };
}
```

`packages/relay/src/server.ts` — after the `/v1/pair` route:

```ts
  app.post("/v1/machines", async (request, reply) => {
    const auth = request.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    let login: string;
    try {
      login = await verifyUser(token);
    } catch {
      return reply.code(401).send({ error: "unauthorized" });
    }
    let room_id: string;
    try {
      const store = createRoomStore(options.redisUrl);
      try {
        room_id = await store.createMachineRoom(login);
      } finally {
        store.disconnect();
      }
    } catch {
      return reply.code(503).send({ error: "relay unavailable" });
    }
    return { room_id };
  });
```

`packages/relay/src/socket.ts` — capture the login and enforce ownership:

```ts
      let originId = "";
      let login: string;
      try {
        login = await verifyUser(token);
      } catch {
        socket.close(4401, "unauthorized");
        return;
      }

      try {
        if (!(await store.roomExists(roomId))) {
          socket.close(4404, "unknown room");
          return;
        }
        // Machine rooms are long-lived and found by id alone; only the
        // account that created one may ever join it.
        const owner = await store.roomOwner(roomId);
        if (owner !== null && owner !== login) {
          socket.close(4401, "unauthorized");
          return;
        }
        await store.touchRoom(roomId);
        // … existing subscriber/publisher setup continues unchanged …
```

(Keep the rest of the try block — `subscriber = new Redis(...)` onward — exactly as it is.)

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/relay && npm run build --workspace=@cadero/relay && npm run typecheck`
Expected: PASS (legacy pair/socket tests unchanged).

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src packages/relay/tests
git commit -m "relay: owner-bound 90-day machine rooms; POST /v1/machines; owner check on join"
```

---

### Task 3: Daemon — session observers, desk-first remote resize, lifecycle hooks

**Files:**
- Modify: `packages/cli/src/daemon/hostedSession.ts`
- Modify: `packages/cli/src/daemon/server.ts`
- Modify: `packages/cli/src/daemon/ipc.ts`
- Test: `packages/cli/tests/hostedSession.test.ts`, `packages/cli/tests/server.test.ts`, `packages/cli/tests/ipc.test.ts` (append)

**Interfaces:**
- Produces on `HostedSession`: `observe(client: HostedClient): void`, `unobserve(client): void`, `get deskAttached(): boolean`, `remoteReplay(): string`, `remoteResize(cols: number, rows: number): boolean` (false when a desk terminal is attached or the agent exited). Observers receive `output` and `exit` messages, never `attached`; they never change the PTY size; `info().attachedClients` counts desk terminals only.
- Produces in `server.ts`: `type DaemonChange = { type: "started"; session: HostedSession } | { type: "ended"; id: string; code: number } | { type: "desk"; id: string }`; `DaemonServerOptions.onChange?: (change: DaemonChange) => void`; `DaemonServerOptions.onMachineChanged?: () => void`; `DaemonServer.listSessions(): HostedSession[]`; `DaemonServer.getSession(id: string): HostedSession | undefined`.
- Produces in `ipc.ts`: client message `{ t: "machine-changed" }`; daemon message `{ t: "ok" }`. `DAEMON_PROTOCOL` stays `1` (additive).

- [ ] **Step 1: Write the failing tests**

Append to `packages/cli/tests/hostedSession.test.ts` (reuse its `RecordingClient` and `bashSession` helpers):

```ts
describe("HostedSession observers", () => {
  it("delivers output and exit to observers without attaching or resizing", async () => {
    const session = bashSession('printf "hello\\n"; read l; printf "got=[%s]\\n" "$l"; exit 4');
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until((c) => c.output().includes("hello"));
    expect(observer.messages.some((m) => m.t === "attached")).toBe(false);
    expect(session.info().attachedClients).toBe(0);
    expect(session.deskAttached).toBe(false);
    session.write("x\r");
    await observer.until((c) => c.messages.some((m) => m.t === "exit"));
    expect(observer.messages.find((m) => m.t === "exit")).toEqual({ t: "exit", code: 4 });
  });

  it("applies a remote resize only while no desk terminal is attached", async () => {
    const session = bashSession('f() { printf "size=%s\\n" "$(stty size)"; }; trap f WINCH; printf "armed\\n"; while true; do sleep 0.1; done');
    session.start();
    const desk = new RecordingClient();
    session.attach(desk, 100, 30);
    await desk.until((c) => c.output().includes("armed"));
    expect(session.remoteResize(50, 20)).toBe(false); // desk wins
    session.detach(desk);
    expect(session.deskAttached).toBe(false);
    const observer = new RecordingClient();
    session.observe(observer);
    expect(session.remoteResize(50, 20)).toBe(true);
    await observer.until((c) => c.output().includes("size=20 50"));
    session.kill();
  });

  it("gives remote viewers the sanitized replay", async () => {
    const session = bashSession('printf "\\033[c early\\n"; sleep 5');
    session.start();
    const observer = new RecordingClient();
    session.observe(observer);
    await observer.until((c) => c.output().includes("early"));
    expect(session.remoteReplay()).toContain("early");
    expect(session.remoteReplay()).not.toContain("\u001b[c");
    session.kill();
  });
});
```

Append to `packages/cli/tests/server.test.ts` (reuse `tempPaths`, `startServer`, `TestClient`, `bashCreate`):

```ts
describe("DaemonServer lifecycle hooks", () => {
  it("reports started, desk and ended changes and exposes sessions", async () => {
    const paths = tempPaths();
    const changes: string[] = [];
    const server = await startServer(paths, {
      onChange: (c) => changes.push(c.type === "started" ? `started:${c.session.id}` : `${c.type}:${c.id}`),
    });
    const client = await TestClient.open(paths);
    client.send(bashCreate('printf "ready\\n"; read l; exit 2'));
    await client.until((c) => c.output().includes("ready"));
    expect(server.listSessions().map((s) => s.id)).toEqual(["s_1"]);
    expect(server.getSession("s_1")?.deskAttached).toBe(true);
    client.close();
    const watcher = await TestClient.open(paths);
    watcher.send({ t: "list" });
    await watcher.until((c) => c.messages.some((m) => m.t === "sessions"));
    server.getSession("s_1")!.write("x\r");
    const start = Date.now();
    while (!changes.includes("ended:s_1") && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 20));
    expect(changes).toEqual(["started:s_1", "desk:s_1", "desk:s_1", "ended:s_1"]);
    expect(server.getSession("s_1")).toBeUndefined();
  });

  it("answers machine-changed with ok and calls the hook", async () => {
    const paths = tempPaths();
    let calls = 0;
    await startServer(paths, { onMachineChanged: () => calls++ });
    const client = await TestClient.open(paths);
    client.send({ t: "machine-changed" });
    await client.until((c) => c.messages.length > 0);
    expect(client.messages[0]).toEqual({ t: "ok" });
    expect(calls).toBe(1);
  });

  it("survives an onChange listener that throws", async () => {
    const paths = tempPaths();
    await startServer(paths, { onChange: () => { throw new Error("listener bug"); } });
    const client = await TestClient.open(paths);
    client.send(bashCreate('printf "still-fine\\n"; sleep 5'));
    await client.until((c) => c.output().includes("still-fine"));
  });
});
```

Append to `packages/cli/tests/ipc.test.ts`:

```ts
it("parses machine-changed and ok", () => {
  expect(parseClientMessage({ t: "machine-changed" })).toEqual({ t: "machine-changed" });
  expect(parseDaemonMessage({ t: "ok" })).toEqual({ t: "ok" });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/cli -- hostedSession server ipc`
Expected: FAIL — `observe` is not a function; `onChange` never called; `machine-changed` rejected.

- [ ] **Step 3: Implement `ipc.ts` additions**

In `ClientMessageSchema` add `z.object({ t: z.literal("machine-changed") }),`; in `DaemonMessageSchema` add `z.object({ t: z.literal("ok") }),`.

- [ ] **Step 4: Implement `HostedSession` observers**

Add the field and methods; route deliveries through the owning set:

```ts
  /** Remote viewers (the phone bridge): see output and exit, never size the PTY. */
  private readonly observers = new Set<HostedClient>();

  observe(client: HostedClient): void {
    if (!this.exited) this.observers.add(client);
  }

  unobserve(client: HostedClient): void {
    this.observers.delete(client);
  }

  get deskAttached(): boolean {
    return this.clients.size > 0;
  }

  /** The same sanitized replay a reattaching desk terminal gets. */
  remoteReplay(): string {
    return this.replay();
  }

  /** Desk-first (spec): a remote viewer may size the PTY only while no desk terminal is attached. */
  remoteResize(cols: number, rows: number): boolean {
    if (this.clients.size > 0 || this.exited) return false;
    this.resize(cols, rows);
    return true;
  }
```

Change `deliver` to drop the failing client from the set it came from:

```ts
  private deliver(client: HostedClient, msg: DaemonMessage, set: Set<HostedClient> = this.clients): boolean {
    try {
      client.send(msg);
      return true;
    } catch {
      set.delete(client);
      return false;
    }
  }
```

In `onData`, after the desk loop add `for (const observer of [...this.observers]) this.deliver(observer, { t: "output", data: chunk }, this.observers);`. In `onExit`, after the desk exit loop add `for (const observer of [...this.observers]) this.deliver(observer, { t: "exit", code }, this.observers);` and `this.observers.clear();` (before `this.opts.onExit?.(code)`).

- [ ] **Step 5: Implement `DaemonServer` hooks**

Add the type and options:

```ts
export type DaemonChange =
  | { type: "started"; session: HostedSession }
  | { type: "ended"; id: string; code: number }
  | { type: "desk"; id: string };
```

```ts
  /** Session lifecycle for the phone bridge (started, desk attach/detach, ended). */
  onChange?: (change: DaemonChange) => void;
  /** `cadero pair` changed the machine identity: reconnect the phone bridge. */
  onMachineChanged?: () => void;
```

Add to the class:

```ts
  listSessions(): HostedSession[] {
    return [...this.sessions.values()];
  }

  getSession(id: string): HostedSession | undefined {
    return this.sessions.get(id);
  }

  /** A listener bug must never take the daemon (and every agent) down. */
  private notify(change: DaemonChange): void {
    try {
      this.opts.onChange?.(change);
    } catch (err) {
      this.opts.log?.(`onChange listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
```

Wire it:
- In `create`'s `onExit`: after `this.sessions.delete(id);` add `this.notify({ type: "ended", id, code });`.
- After `this.sessions.set(id, session);` add `this.notify({ type: "started", session });` (before `bind`).
- In `handleConnection`'s `bind`: after detaching the previous session notify `desk` for it if it differs, and after `session.attach(...)` notify `desk` for the new one:

```ts
    const bind = (session: HostedSession, cols: number, rows: number) => {
      const previous = bound;
      previous?.detach(client);
      bound = session;
      session.attach(client, cols, rows);
      if (previous && previous !== session) this.notify({ type: "desk", id: previous.id });
      this.notify({ type: "desk", id: session.id });
    };
```

- In `cleanup`: capture `const was = bound;` then after detaching `if (was) this.notify({ type: "desk", id: was.id });`.
- New `case "machine-changed"` in `handleMessage`: `this.opts.onMachineChanged?.(); client.send({ t: "ok" }); return;` (wrap the hook call in try/catch like `notify`).

- [ ] **Step 6: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/cli -- hostedSession server ipc launcher` then the full cli suite and `npm run typecheck`.
Expected: PASS (Plan 1 tests unchanged).

- [ ] **Step 7: Commit**

```bash
git add packages/cli/src/daemon packages/cli/tests/hostedSession.test.ts packages/cli/tests/server.test.ts packages/cli/tests/ipc.test.ts
git commit -m "cli: daemon session observers, desk-first remote resize, lifecycle hooks, machine-changed ipc"
```

---

### Task 4: MachineBridge and relay-ping liveness

**Files:**
- Modify: `packages/cli/src/socket.ts`
- Create: `packages/cli/src/daemon/machineBridge.ts`
- Test: `packages/cli/tests/socket-liveness.test.ts`, `packages/cli/tests/machineBridge.test.ts`

**Interfaces:**
- Consumes: Task 3 (`HostedSession.observe/unobserve/deskAttached/remoteReplay/remoteResize/write`, `DaemonChange`), Task 1 events.
- Produces in `socket.ts`: `CaderoSocketOptions.staleAfterMs?: number` (default `STALE_AFTER_MS`), `staleCheckMs?: number` (default 5000), `onOpen?: () => void` (called on every successful (re)connect); a relay `ping` refreshes liveness.
- Produces in `machineBridge.ts`:
  - `interface BridgeSocket { connect(): Promise<void>; send(event: WireEvent): Promise<void>; close(): Promise<void>; onEvent(handler: (event: WireEvent) => void): void }`
  - `interface SessionSource { listSessions(): HostedSession[]; getSession(id: string): HostedSession | undefined }`
  - `interface MachineBridgeOptions { label: string; source: SessionSource; socket: BridgeSocket; log?: (line: string) => void; retryMinMs?: number; retryMaxMs?: number }`
  - `class MachineBridge { start(): Promise<void>; stop(): Promise<void>; handleChange(change: DaemonChange): void; sendState(): void }`

- [ ] **Step 1: Write the failing tests**

`packages/cli/tests/socket-liveness.test.ts`:

```ts
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { generateSessionKey } from "@cadero/protocol";
import { CaderoSocket } from "../src/socket.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function server(pingEveryMs: number | null): Promise<{ url: string; connections: () => number }> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  let count = 0;
  wss.on("connection", (ws) => {
    count++;
    if (pingEveryMs !== null) {
      const timer = setInterval(() => ws.ping(), pingEveryMs);
      ws.on("close", () => clearInterval(timer));
    }
  });
  cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
  const port = (wss.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, connections: () => count };
}

async function socketTo(url: string): Promise<CaderoSocket> {
  const socket = new CaderoSocket({
    relayUrl: url,
    roomId: "mach_0000000000000000",
    token: "t",
    sessionKey: await generateSessionKey(),
    sessionId: "machine",
    staleAfterMs: 200,
    staleCheckMs: 50,
  });
  await socket.connect();
  cleanups.push(() => socket.close());
  return socket;
}

describe("CaderoSocket liveness", () => {
  it("treats relay pings as liveness — no reconnect churn while idle", async () => {
    const relay = await server(40);
    await socketTo(relay.url);
    await new Promise((r) => setTimeout(r, 700));
    expect(relay.connections()).toBe(1);
  });

  it("still reconnects when the link goes silent", async () => {
    const relay = await server(null);
    await socketTo(relay.url);
    await new Promise((r) => setTimeout(r, 1500));
    expect(relay.connections()).toBeGreaterThanOrEqual(2);
  });
});
```

`packages/cli/tests/machineBridge.test.ts` — a fake `BridgeSocket` and real bash `HostedSession`s:

```ts
import { afterEach, describe, expect, it } from "vitest";
import type { WireEvent } from "@cadero/protocol";
import { HostedSession } from "../src/daemon/hostedSession.js";
import { MachineBridge, type BridgeSocket } from "../src/daemon/machineBridge.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

class FakeSocket implements BridgeSocket {
  sent: WireEvent[] = [];
  handler: ((event: WireEvent) => void) | undefined;
  failConnects = 0;
  connects = 0;
  async connect(): Promise<void> {
    this.connects++;
    if (this.failConnects-- > 0) throw new Error("relay down");
  }
  async send(event: WireEvent): Promise<void> {
    this.sent.push(event);
  }
  async close(): Promise<void> {}
  onEvent(handler: (event: WireEvent) => void): void {
    this.handler = handler;
  }
  receive(event: WireEvent): void {
    this.handler?.(event);
  }
  states(): WireEvent[] {
    return this.sent.filter((e) => e.event === "MACHINE_STATE");
  }
  terminal(sessionId: string): string {
    return this.sent
      .filter((e) => e.event === "TERMINAL_DATA" && e.meta.session_id === sessionId)
      .map((e) => (e.event === "TERMINAL_DATA" ? e.payload.chunk : ""))
      .join("");
  }
}

function bash(id: string, script: string): HostedSession {
  const session = new HostedSession({
    id,
    agent: "claude",
    command: "/bin/bash",
    args: ["-c", script],
    cwd: "/tmp",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    cols: 80,
    rows: 24,
  });
  session.start();
  cleanups.push(() => session.kill());
  return session;
}

async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("MachineBridge", () => {
  it("pushes state on connect, streams output per session, and answers the phone", async () => {
    const sessions = new Map<string, HostedSession>();
    const a = bash("s_aaaaaa", 'printf "from-a\\n"; read l; printf "a-got=[%s]\\n" "$l"; sleep 5');
    sessions.set(a.id, a);
    const socket = new FakeSocket();
    const bridge = new MachineBridge({
      label: "MacBook",
      socket,
      source: { listSessions: () => [...sessions.values()], getSession: (id) => sessions.get(id) },
    });
    await bridge.start();
    expect(socket.states()[0]).toMatchObject({
      payload: { machine: { label: "MacBook" }, sessions: [{ id: "s_aaaaaa", agent: "claude", cwd: "/tmp", title: "tmp", desk_attached: false }] },
    });
    await until(() => socket.terminal("s_aaaaaa").includes("from-a"));

    socket.receive({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} });
    expect(socket.states()).toHaveLength(2);

    socket.receive({ event: "TERMINAL_CATCHUP_REQUEST", meta: { session_id: "s_aaaaaa" }, payload: {} });
    await until(() => socket.terminal("s_aaaaaa").split("from-a").length > 2); // replay repeated it

    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: "s_aaaaaa" }, payload: { prompt: "hi there" } });
    await until(() => socket.terminal("s_aaaaaa").includes("a-got=[hi there]"));

    // unknown sessions and other events are ignored
    socket.receive({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: "s_nope00" }, payload: { prompt: "x" } });
    await bridge.stop();
  });

  it("observes sessions started later, reports their end, and refreshes state", async () => {
    const sessions = new Map<string, HostedSession>();
    const socket = new FakeSocket();
    const bridge = new MachineBridge({
      label: "MacBook",
      socket,
      source: { listSessions: () => [...sessions.values()], getSession: (id) => sessions.get(id) },
    });
    await bridge.start();
    const b = bash("s_bbbbbb", 'printf "from-b\\n"; sleep 0.3; exit 3');
    sessions.set(b.id, b);
    bridge.handleChange({ type: "started", session: b });
    await until(() => socket.sent.some((e) => e.event === "SESSION_ENDED" && e.meta.session_id === "s_bbbbbb"));
    expect(socket.terminal("s_bbbbbb")).toContain("from-b");
    expect(socket.sent.find((e) => e.event === "SESSION_ENDED")).toMatchObject({ payload: { code: 3 } });
    sessions.delete(b.id);
    bridge.handleChange({ type: "ended", id: b.id, code: 3 });
    expect(socket.states().at(-1)).toMatchObject({ payload: { sessions: [] } });
    await bridge.stop();
  });

  it("retries the first connect with backoff and stops cleanly", async () => {
    const socket = new FakeSocket();
    socket.failConnects = 2;
    const bridge = new MachineBridge({
      label: "M",
      socket,
      source: { listSessions: () => [], getSession: () => undefined },
      retryMinMs: 20,
      retryMaxMs: 40,
    });
    await bridge.start();
    expect(socket.connects).toBe(3);
    expect(socket.states()).toHaveLength(1);
    await bridge.stop();
  });

  it("phone resize is ignored while a desk terminal is attached", async () => {
    const sessions = new Map<string, HostedSession>();
    const s = bash("s_cccccc", 'printf "ready\\n"; sleep 5');
    sessions.set(s.id, s);
    const desk = { send: () => undefined };
    s.attach(desk, 100, 30);
    const socket = new FakeSocket();
    const bridge = new MachineBridge({
      label: "M",
      socket,
      source: { listSessions: () => [...sessions.values()], getSession: (id) => sessions.get(id) },
    });
    await bridge.start();
    expect(socket.states()[0]).toMatchObject({ payload: { sessions: [{ desk_attached: true }] } });
    socket.receive({ event: "TERMINAL_RESIZE", meta: { session_id: s.id }, payload: { cols: 40, rows: 10 } });
    expect(s.remoteResize(40, 10)).toBe(false); // still desk-sized
    await bridge.stop();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/cli -- socket-liveness machineBridge`
Expected: FAIL — unknown options `staleAfterMs`; `machineBridge.js` missing.

- [ ] **Step 3: Implement `socket.ts` changes**

Add to `CaderoSocketOptions`:

```ts
  /** No frame (or relay ping) for this long forces a reconnect. */
  staleAfterMs?: number;
  /** How often staleness is checked. */
  staleCheckMs?: number;
  /** Called after every successful (re)connect. */
  onOpen?: () => void;
```

In `connect()`'s `ws.on("open", …)`: replace `this.staleTimer = setInterval(() => this.maybeForceReconnect(), 5000);` with `this.staleTimer = setInterval(() => this.maybeForceReconnect(), this.opts.staleCheckMs ?? 5000);`, and call `this.opts.onOpen?.();` right before `resolve();`. Next to `ws.on("message", …)` add:

```ts
      // The relay pings every 20s. An idle daemon with no phone receives no
      // frames, so pings are its only proof the link is alive; without this
      // it would tear down a healthy connection every ~45s.
      ws.on("ping", () => {
        this.lastReceivedAt = Date.now();
      });
```

In `maybeForceReconnect`, use `this.opts.staleAfterMs ?? STALE_AFTER_MS` instead of `STALE_AFTER_MS`.

- [ ] **Step 4: Implement `machineBridge.ts`**

```ts
import { basename } from "node:path";
import type { WireEvent } from "@cadero/protocol";
import type { HostedClient, HostedSession } from "./hostedSession.js";
import type { DaemonChange } from "./server.js";

export interface BridgeSocket {
  connect(): Promise<void>;
  send(event: WireEvent): Promise<void>;
  close(): Promise<void>;
  onEvent(handler: (event: WireEvent) => void): void;
}

export interface SessionSource {
  listSessions(): HostedSession[];
  getSession(id: string): HostedSession | undefined;
}

export interface MachineBridgeOptions {
  label: string;
  source: SessionSource;
  socket: BridgeSocket;
  log?: (line: string) => void;
  retryMinMs?: number;
  retryMaxMs?: number;
}

/**
 * The daemon's one encrypted link to the phone: every hosted session is
 * multiplexed over the machine room by meta.session_id. The phone can only
 * ask for state and catch-up, resize (desk-first) and send prompt text.
 */
export class MachineBridge {
  private readonly opts: MachineBridgeOptions;
  private readonly observers = new Map<string, HostedClient>();
  private stopped = false;

  constructor(opts: MachineBridgeOptions) {
    this.opts = opts;
  }

  /** Resolves once connected (retrying with backoff), or when stopped. */
  async start(): Promise<void> {
    this.opts.socket.onEvent((event) => this.handleEvent(event));
    for (const session of this.opts.source.listSessions()) this.observe(session);
    let delay = this.opts.retryMinMs ?? 1000;
    while (!this.stopped) {
      try {
        await this.opts.socket.connect();
        this.sendState();
        return;
      } catch {
        this.opts.log?.(`relay unreachable; retrying in ${delay}ms`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, this.opts.retryMaxMs ?? 30000);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const [id, client] of this.observers) this.opts.source.getSession(id)?.unobserve(client);
    this.observers.clear();
    await this.opts.socket.close().catch(() => undefined);
  }

  handleChange(change: DaemonChange): void {
    if (this.stopped) return;
    if (change.type === "started") this.observe(change.session);
    if (change.type === "ended") this.observers.delete(change.id);
    this.sendState();
  }

  sendState(): void {
    this.trySend({
      event: "MACHINE_STATE",
      meta: { session_id: "machine" },
      payload: {
        machine: { label: this.opts.label },
        sessions: this.opts.source.listSessions().map((s) => ({
          id: s.id,
          agent: s.agent,
          cwd: s.cwd,
          title: basename(s.cwd) || s.cwd,
          started_at: s.startedAt,
          desk_attached: s.deskAttached,
        })),
      },
    });
  }

  private observe(session: HostedSession): void {
    if (this.observers.has(session.id)) return;
    const id = session.id;
    const client: HostedClient = {
      send: (msg) => {
        if (msg.t === "output") {
          this.trySend({ event: "TERMINAL_DATA", meta: { session_id: id }, payload: { chunk: msg.data } });
        } else if (msg.t === "exit") {
          this.trySend({
            event: "SESSION_ENDED",
            meta: { session_id: id },
            payload: { code: msg.code, reason: `agent exited with code ${msg.code}` },
          });
        }
      },
    };
    this.observers.set(id, client);
    session.observe(client);
  }

  private handleEvent(event: WireEvent): void {
    if (this.stopped) return;
    if (event.event === "MACHINE_STATE_REQUEST") {
      this.sendState();
      return;
    }
    const session = this.opts.source.getSession(event.meta.session_id);
    if (!session) return;
    switch (event.event) {
      case "TERMINAL_CATCHUP_REQUEST": {
        const replay = session.remoteReplay();
        if (replay.length > 0) {
          this.trySend({ event: "TERMINAL_DATA", meta: { session_id: session.id }, payload: { chunk: replay } });
        }
        return;
      }
      case "TERMINAL_RESIZE":
        session.remoteResize(event.payload.cols, event.payload.rows);
        return;
      case "EXECUTE_AGENT_PROMPT":
        // Same write as `cadero start`: prompt text into the agent's input, then Enter.
        session.write(`${event.payload.prompt}\r`);
        return;
      default:
        return;
    }
  }

  private trySend(event: WireEvent): void {
    void this.opts.socket.send(event).catch(() => {
      // Relay gap: the phone re-requests state and catch-up when it reconnects.
    });
  }
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/cli -- socket-liveness machineBridge socket`, then the full cli suite and `npm run typecheck`.
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/cli/src/socket.ts packages/cli/src/daemon/machineBridge.ts packages/cli/tests/socket-liveness.test.ts packages/cli/tests/machineBridge.test.ts
git commit -m "cli: MachineBridge multiplexes daemon sessions over the machine room; relay pings count as liveness"
```

---

### Task 5: `cadero pair`, machine identity, daemon wiring

**Files:**
- Create: `packages/cli/src/machine.ts`
- Create: `packages/cli/src/pairingQr.ts`
- Modify: `packages/cli/src/pairing.ts`
- Modify: `packages/cli/src/main.ts`
- Modify: `README.md`
- Test: `packages/cli/tests/machine.test.ts`, `packages/cli/tests/main.test.ts` (append), `packages/cli/tests/pairing.test.ts` (must still pass unchanged)

**Interfaces:**
- Consumes: Task 3 (`onChange`, `onMachineChanged`, `machine-changed`), Task 4 (`MachineBridge`, `CaderoSocket` options), Plan 1 (`ensureDaemon`, `spawnDetachedDaemon`, `daemonPaths`, `loadCredentials`).
- Produces in `pairing.ts`: `buildPairingPayload(opts: { relayUrl: string; roomId: string; key: string; label?: string; kind?: "machine" }): string` (used by `pairSession` — its output for session rooms must be byte-identical to today's).
- Produces in `machine.ts`:
  - `interface MachineRecord { version: 1; relayUrl: string; roomId: string; key: string; label: string; createdAt: number }`
  - `MACHINE_FILE = "machine.json"`; `loadMachine(caderoDir: string): Promise<MachineRecord | null>` (missing or invalid → null); `saveMachine(caderoDir: string, record: MachineRecord): Promise<void>` (dir 0700, file 0600)
  - `createMachine(opts: { relayUrl: string; token: string; label: string; fetchImpl?: typeof fetch; now?: () => number }): Promise<MachineRecord>` (POST `/v1/machines`, fresh AES-256 key)
  - `machinePairingPayload(record: MachineRecord): string`; `defaultMachineLabel(): string` (hostname without `.local`, ≤ 64 chars, fallback `"this machine"`)
- Produces in `pairingQr.ts`: `printPairingQr(out: (line: string) => void, payload: string, isTTY: boolean): Promise<void>` — prints the terminal QR, then the raw payload only when `isTTY` (today's `cadero start` behaviour).
- Produces CLI: `cadero pair [--rotate] [--name <label>] [--relay-url <url>]`.

- [ ] **Step 1: Write the failing tests**

`packages/cli/tests/machine.test.ts`:

```ts
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePairingPayload } from "@cadero/protocol";
import {
  createMachine,
  defaultMachineLabel,
  loadMachine,
  machinePairingPayload,
  saveMachine,
  type MachineRecord,
} from "../src/machine.js";
import { buildPairingPayload } from "../src/pairing.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const record: MachineRecord = {
  version: 1,
  relayUrl: "https://cadero.dev",
  roomId: "mach_0123456789abcdef",
  key: "A".repeat(43),
  label: "MacBook",
  createdAt: 1,
};

describe("machine identity", () => {
  it("saves privately and loads back; invalid files load as null", async () => {
    dir = mkdtempSync(join(tmpdir(), "cm-"));
    const caderoDir = join(dir, "cadero");
    expect(await loadMachine(caderoDir)).toBeNull();
    await saveMachine(caderoDir, record);
    expect(await loadMachine(caderoDir)).toEqual(record);
    expect(statSync(join(caderoDir, "machine.json")).mode & 0o777).toBe(0o600);
    expect(statSync(caderoDir).mode & 0o777).toBe(0o700);
    writeFileSync(join(caderoDir, "machine.json"), "{not json");
    expect(await loadMachine(caderoDir)).toBeNull();
  });

  it("registers a machine room and generates a fresh key", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ room_id: "mach_00112233445566ff" }), { status: 200 });
    }) as typeof fetch;
    const made = await createMachine({ relayUrl: "https://cadero.dev", token: "gho_x", label: "MacBook", fetchImpl, now: () => 7 });
    expect(calls).toEqual([{ url: "https://cadero.dev/v1/machines", auth: "Bearer gho_x" }]);
    expect(made).toMatchObject({ version: 1, roomId: "mach_00112233445566ff", label: "MacBook", createdAt: 7 });
    expect(made.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("explains a rejected login", async () => {
    const fetchImpl = (async () => new Response("{}", { status: 401 })) as typeof fetch;
    await expect(createMachine({ relayUrl: "https://cadero.dev", token: "bad", label: "M", fetchImpl })).rejects.toThrow(
      "saved login was rejected (HTTP 401) — run: cadero login",
    );
  });

  it("builds a machine payload the phone parses as a machine", () => {
    expect(parsePairingPayload(machinePairingPayload(record))).toEqual({
      relay: "https://cadero.dev",
      room: "mach_0123456789abcdef",
      key: "A".repeat(43),
      label: "MacBook",
      kind: "machine",
    });
    expect(buildPairingPayload({ relayUrl: "http://localhost:8787", roomId: "room_1", key: "k" })).toBe(
      "cadero://p?r=http%3A%2F%2Flocalhost%3A8787&m=room_1&k=k",
    );
  });

  it("derives a short machine label", () => {
    const label = defaultMachineLabel();
    expect(label.length).toBeGreaterThan(0);
    expect(label.length).toBeLessThanOrEqual(64);
    expect(label.endsWith(".local")).toBe(false);
  });
});
```

Append to `packages/cli/tests/main.test.ts` inside `describe("runCli", …)` (reuse its `fakeFetch` and `dir` helpers):

```ts
  it("pair requires a login", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    const errors: string[] = [];
    expect(await runCli(["pair"], { caderoDir: dir, stderr: (l) => errors.push(l), connect: async () => null })).toBe(1);
    expect(errors).toEqual(["not logged in; run: cadero login"]);
  });

  it("pair creates the machine once, reuses it, and rotates on request", async () => {
    dir = mkdtempSync(join(tmpdir(), "cadero-main-"));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ githubToken: "gho_x" }));
    let rooms = 0;
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ room_id: `mach_${String(++rooms).padStart(16, "0")}` }), { status: 200 })) as typeof fetch;
    const run = async (args: string[]) => {
      const lines: string[] = [];
      const code = await runCli(args, {
        caderoDir: dir,
        env: {},
        fetchImpl,
        isTTY: true,
        stdout: (l) => lines.push(l),
        connect: async () => null,
      });
      return { code, text: lines.join("\n") };
    };
    const first = await run(["pair", "--name", "Desk"]);
    expect(first.code).toBe(0);
    expect(first.text).toContain("t=m");
    expect(first.text).toContain("mach_0000000000000001");
    const again = await run(["pair"]);
    expect(again.text).toContain("mach_0000000000000001"); // same machine, another phone
    expect(rooms).toBe(1);
    const rotated = await run(["pair", "--rotate"]);
    expect(rotated.text).toContain("mach_0000000000000002");
    expect(rotated.text).toContain("Phones paired before must scan this new code");
  });
```

(If `credentials.json`'s on-disk shape differs, read `packages/cli/src/credentials.ts` and write what `loadCredentials` expects.)

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/cli -- machine main pairing`
Expected: FAIL — `machine.js` missing; `pair` prints usage.

- [ ] **Step 3: Implement `pairing.ts` builder**

Extract the payload string building from `pairSession` (behaviour identical for session rooms):

```ts
/** Compact payload: a shorter string means a smaller QR matrix. */
export function buildPairingPayload(opts: {
  relayUrl: string;
  roomId: string;
  key: string;
  label?: string;
  kind?: "machine";
}): string {
  // https relays emit a bare host (the parser assumes the scheme); explicit
  // schemes (e.g. http://localhost:8787 in dev) are carried in full.
  const relayField = opts.relayUrl.startsWith("https://") ? opts.relayUrl.slice("https://".length) : opts.relayUrl;
  const labelField = opts.label !== undefined ? `&l=${encodeURIComponent(opts.label)}` : "";
  const kindField = opts.kind === "machine" ? "&t=m" : "";
  return `cadero://p?r=${encodeURIComponent(relayField)}&m=${opts.roomId}&k=${opts.key}${labelField}${kindField}`;
}
```

and in `pairSession` replace the inline building with `const qrPayload = buildPairingPayload({ relayUrl, roomId, key: raw, label });`.

- [ ] **Step 4: Implement `machine.ts`**

```ts
import { chmodSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { exportSessionKey, generateSessionKey } from "@cadero/protocol";
import { ensurePrivateDir } from "./daemon/paths.js";
import { buildPairingPayload } from "./pairing.js";

export const MACHINE_FILE = "machine.json";

const MachineRecordSchema = z.object({
  version: z.literal(1),
  relayUrl: z.string().url(),
  roomId: z.string().regex(/^mach_[0-9a-f]{16}$/),
  key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  label: z.string().min(1).max(64),
  createdAt: z.number().int().nonnegative(),
});

export type MachineRecord = z.infer<typeof MachineRecordSchema>;

export async function loadMachine(caderoDir: string): Promise<MachineRecord | null> {
  try {
    const parsed = MachineRecordSchema.safeParse(JSON.parse(await readFile(join(caderoDir, MACHINE_FILE), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The machine key lives here and in the phone only — never on the relay. */
export async function saveMachine(caderoDir: string, record: MachineRecord): Promise<void> {
  ensurePrivateDir(caderoDir);
  const file = join(caderoDir, MACHINE_FILE);
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export async function createMachine(opts: {
  relayUrl: string;
  token: string;
  label: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<MachineRecord> {
  const res = await (opts.fetchImpl ?? fetch)(`${opts.relayUrl}/v1/machines`, {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.token}`, "User-Agent": "cadero" },
  });
  if (!res.ok) {
    if (res.status === 401) throw new Error("saved login was rejected (HTTP 401) — run: cadero login");
    throw new Error(`machine registration failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { room_id?: unknown };
  if (typeof body.room_id !== "string" || !/^mach_[0-9a-f]{16}$/.test(body.room_id)) {
    throw new Error("machine registration response missing room_id");
  }
  return {
    version: 1,
    relayUrl: opts.relayUrl,
    roomId: body.room_id,
    key: await exportSessionKey(await generateSessionKey()),
    label: opts.label.slice(0, 64),
    createdAt: (opts.now ?? Date.now)(),
  };
}

export function machinePairingPayload(record: MachineRecord): string {
  return buildPairingPayload({
    relayUrl: record.relayUrl,
    roomId: record.roomId,
    key: record.key,
    label: record.label,
    kind: "machine",
  });
}

export function defaultMachineLabel(): string {
  const name = hostname().replace(/\.local$/i, "").slice(0, 64).trim();
  return name.length > 0 ? name : "this machine";
}
```

- [ ] **Step 5: Implement `pairingQr.ts` and use it in `start`**

```ts
/** Terminal QR for a pairing payload; the raw payload (a manual fallback) only on an interactive TTY. */
export async function printPairingQr(out: (line: string) => void, payload: string, isTTY: boolean): Promise<void> {
  const qr = await import("qrcode");
  out(await qr.toString(payload, { type: "terminal", small: true, errorCorrectionLevel: "low" }));
  // Zero-knowledge: the raw key stays on the visible terminal; never expose
  // it to redirects or logs.
  if (isTTY) out(payload);
}
```

In `main.ts`'s `start` block replace the inline `qrcode` import + `out(await qr.toString(...))` + `if (opts.isTTY ?? process.stdout.isTTY) out(qrPayload)` with `await printPairingQr(out, qrPayload, opts.isTTY ?? process.stdout.isTTY ?? false);` — output must be unchanged (existing start tests prove it).

- [ ] **Step 6: Implement `cadero pair` and the daemon bridge wiring in `main.ts`**

Add imports: `importSessionKey` from `@cadero/protocol`; `MachineBridge` from `./daemon/machineBridge.js`; `createMachine, defaultMachineLabel, loadMachine, machinePairingPayload, saveMachine` from `./machine.js`; `printPairingQr` from `./pairingQr.js`.

Add to `USAGE` (after the `cadero start` lines):

```
  cadero pair [options]                 Pair your phone with this machine (once; shows every daemon session)
    --name <label>                           Machine name shown on the phone (default: hostname)
    --rotate                                 New machine key and room; phones must pair again
    --relay-url <url>                        Relay base URL (default: https://cadero.dev; or set CADERO_RELAY_URL)
```

Add the `pair` command (next to the other daemon commands):

```ts
  if (command === "pair") {
    const creds = await loadCredentials(caderoDir);
    if (!creds) {
      err("not logged in; run: cadero login");
      return 1;
    }
    let rotate = false;
    let name: string | undefined;
    let relayOverride: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "--rotate") rotate = true;
      else if (rest[i] === "--name") name = rest[++i];
      else if (rest[i] === "--relay-url") relayOverride = rest[++i];
    }
    const relayUrl = relayOverride ?? env.CADERO_RELAY_URL ?? DEFAULT_RELAY_URL;
    let machine = await loadMachine(caderoDir);
    const rotated = machine !== null && rotate;
    if (!machine || rotate || (relayOverride !== undefined && relayOverride !== machine.relayUrl)) {
      machine = await createMachine({
        relayUrl,
        token: creds.githubToken,
        label: name ?? machine?.label ?? defaultMachineLabel(),
        fetchImpl,
      });
      await saveMachine(caderoDir, machine);
    } else if (name !== undefined && name !== machine.label) {
      machine = { ...machine, label: name.slice(0, 64) };
      await saveMachine(caderoDir, machine);
    }
    await printPairingQr(out, machinePairingPayload(machine), opts.isTTY ?? process.stdout.isTTY ?? false);
    out(`Scan with the Cadero app to add "${machine.label}". Relay: ${machine.relayUrl}`);
    if (rotated) out("Phones paired before must scan this new code.");
    // Bring the daemon up (or tell the running one) so the phone sees this
    // machine right away. Failure is fine: the next `cadero claude` starts it.
    const connect =
      opts.connect ??
      (() => ensureDaemon({ paths, spawnDaemon: () => spawnDetachedDaemon(paths, fileURLToPath(import.meta.url), env) }));
    const conn = await connect().catch(() => null);
    if (conn) {
      await conn.request({ t: "machine-changed" }, "ok").catch(() => undefined);
      conn.close();
    }
    return 0;
  }
```

In the `daemon` command: define `const log = (line: string) => out(`[${new Date().toISOString()}] ${line}`);` (use it for the existing `log` option too) and add the bridge lifecycle:

```ts
    let bridge: MachineBridge | undefined;
    // Phone access is optional: without a paired machine or a login the
    // daemon runs local-only, and relay trouble never touches local sessions.
    const startBridge = async (): Promise<void> => {
      const previous = bridge;
      bridge = undefined;
      await previous?.stop();
      const machine = await loadMachine(caderoDir);
      const creds = await loadCredentials(caderoDir);
      if (!machine || !creds) {
        log("phone access off — run `cadero pair` to pair this machine");
        return;
      }
      const socket = new CaderoSocket({
        relayUrl: machine.relayUrl,
        roomId: machine.roomId,
        token: creds.githubToken,
        sessionKey: await importSessionKey(machine.key),
        sessionId: "machine",
        onOpen: () => bridge?.sendState(),
        onClose: (code, reason) => log(`relay refused the machine room (${code} ${reason}) — run \`cadero pair\``),
        onFatal: () => log("a phone used the wrong key — run `cadero pair --rotate` if this persists"),
      });
      const next = new MachineBridge({ label: machine.label, source: server, socket, log });
      bridge = next;
      void next.start();
      log(`phone access on: "${machine.label}" via ${machine.relayUrl}`);
    };
```

Pass `onChange: (change) => bridge?.handleChange(change)` and `onMachineChanged: () => void startBridge().catch((e) => log(String(e)))` in the `DaemonServer` options (declare `bridge`/`startBridge` before constructing the server, and reference `server` inside `startBridge` — it is only called after construction). After a successful `listen()`, call `void startBridge().catch((e) => log(String(e)));`. In the SIGTERM/SIGINT shutdown, `await bridge?.stop()` before `server.close()`.

- [ ] **Step 7: README**

Add after the "Daemon (preview)" section:

```markdown
## Phone access for every session

Run `cadero pair` once on each computer and scan the QR with the Cadero app.
The phone then lists that machine and every agent its daemon is running
(`cadero claude`, `cadero codex`, `cadero opencode`) — tap one to watch it
live and send prompts. Run `cadero pair` again to add another phone, and
`cadero pair --rotate` to revoke every phone (they must scan the new code).
Approvals from the phone for daemon sessions arrive in a later release;
`cadero start` keeps working as before in the meantime.
```

- [ ] **Step 8: Run tests to verify they pass**

Run: `npm run build --workspace=@cadero/cli && npm test --workspace=@cadero/cli && npm run typecheck`
Expected: PASS (start/pairing tests unchanged).

- [ ] **Step 9: Commit**

```bash
git add packages/cli/src/machine.ts packages/cli/src/pairingQr.ts packages/cli/src/pairing.ts packages/cli/src/main.ts packages/cli/tests/machine.test.ts packages/cli/tests/main.test.ts README.md
git commit -m "cli: cadero pair — machine identity and QR; daemon runs the phone bridge"
```

---

### Task 6: Mobile — machine storage and machine store

**Files:**
- Create: `packages/mobile/src/state/machineStorage.ts`
- Create: `packages/mobile/src/state/machineStore.ts`
- Modify: `packages/mobile/package.json` (devDependency `fake-indexeddb`)
- Test: `packages/mobile/tests/machineStorage.test.ts`, `packages/mobile/tests/machineStore.test.ts`

**Interfaces:**
- Consumes: Task 1 events; `MobileSocket`/`MobileSocketOptions` (`src/realtime/socket.ts`); `PairingInput`, `SocketLike`, `SocketFactory`, `TerminalSink` (exported from `src/state/sessionStore.ts`).
- Produces in `machineStorage.ts`: `StoredMachine { roomId; relayUrl; key; label; addedAt }`, `MachineStorage { load(): Promise<StoredMachine[]>; save(list: StoredMachine[]): Promise<void> }`, `createIndexedDbMachineStorage(factory?: IDBFactory): MachineStorage`, `createMemoryMachineStorage(initial?: StoredMachine[]): MachineStorage`.
- Produces in `machineStore.ts`:
  - `MachinePhase = "connecting" | "online" | "offline" | "rejected" | "signed-out"`
  - `MachineSessionView { id; agent; cwd; title; startedAt; deskAttached; ended: boolean; endedReason?: string; terminal: string }`
  - `MachineView { roomId; relayUrl; label; phase; reason?: string; sessions: readonly MachineSessionView[] }`
  - `ActiveTarget { roomId: string; sessionId: string }`; `MachineSnapshot { machines: readonly MachineView[]; active: ActiveTarget | null }`
  - `MachineStoreOptions { socketFactory?: SocketFactory; storage?: MachineStorage; terminalLimit?: number; offlineAfterMs?: number; reconnectMs?: number }`
  - `MachineStore { subscribe; getSnapshot; restore(token: string | null): Promise<void>; addMachine(parsed: PairingInput, token: string): Promise<void>; removeMachine(roomId: string): Promise<void>; setActive(target: ActiveTarget | null): void; setTermDims(dims: { cols: number; rows: number } | undefined): void; setSink(sink: TerminalSink | null): void; sendResize(): void; sendPrompt(prompt: string): Promise<void> }`
  - `createMachineStore(options?: MachineStoreOptions): MachineStore`; `defaultMachineStore`
- Behaviour:
  - On every connect and every gap: send `MACHINE_STATE_REQUEST`; if no `MACHINE_STATE` arrives within `offlineAfterMs` (default 5000) the phase becomes `offline`; a `MACHINE_STATE` sets `online`.
  - `MACHINE_STATE` merges: new ids added (empty terminal), known ids updated, ids no longer listed marked `ended` (reason "session ended") — ended sessions stay listed until the app reloads.
  - `TERMINAL_DATA` appends to that session's buffer (capped at `terminalLimit`, default 256000) and goes to the sink when it is the active session. `SESSION_ENDED` marks ended with its reason.
  - `setActive(target)`: clears that session's buffer and the sink, then (if the session is not ended) sends `TERMINAL_RESIZE` (when dims are known) and `TERMINAL_CATCHUP_REQUEST`, both with `meta.session_id = sessionId`. A gap on the active machine repeats resize + catch-up.
  - `sendPrompt` sends `EXECUTE_AGENT_PROMPT` to the active session only if it is not ended and its machine is `online`.
  - A failed first connect (relay unreachable) → `offline`, then a fresh connect attempt after `reconnectMs` (default 5000).
  - Close codes 4401/4404 → `rejected` with reason "This machine's pairing is no longer valid — run `cadero pair` on it and scan again."; a decryption failure → `rejected` with "Key mismatch — scan the machine's current QR again.".
  - Machines (not terminals) persist through `MachineStorage` on add/remove; `restore(null)` lists machines as `signed-out` without connecting.

- [ ] **Step 1: Add the dev dependency**

Run: `npm install --save-dev fake-indexeddb --workspace=@cadero/mobile`
Expected: `packages/mobile/package.json` devDependencies gains `fake-indexeddb`; root `package-lock.json` updates. (Commit both with this task.)

- [ ] **Step 2: Write the failing tests**

`packages/mobile/tests/machineStorage.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { createIndexedDbMachineStorage, createMemoryMachineStorage, type StoredMachine } from "../src/state/machineStorage";

const machine: StoredMachine = {
  roomId: "mach_0123456789abcdef",
  relayUrl: "https://cadero.dev",
  key: "A".repeat(43),
  label: "MacBook",
  addedAt: 1,
};

describe("machine storage", () => {
  it("persists machines across storage instances on the same IndexedDB", async () => {
    const factory = new IDBFactory();
    await createIndexedDbMachineStorage(factory).save([machine]);
    expect(await createIndexedDbMachineStorage(factory).load()).toEqual([machine]);
  });

  it("drops malformed entries and survives a missing IndexedDB", async () => {
    const factory = new IDBFactory();
    const storage = createIndexedDbMachineStorage(factory);
    await storage.save([machine, { ...machine, key: "short" } as StoredMachine]);
    expect(await storage.load()).toEqual([machine]);
    const none = createIndexedDbMachineStorage(undefined);
    expect(await none.load()).toEqual([]);
    await none.save([machine]); // no throw
  });

  it("memory storage round-trips", async () => {
    const storage = createMemoryMachineStorage();
    await storage.save([machine]);
    expect(await storage.load()).toEqual([machine]);
  });
});
```

`packages/mobile/tests/machineStore.test.ts` — real relay + a `MobileSocket` peer playing the daemon, following `tests/sessionStore.test.ts` (copy its `spinRelay`; create rooms with `createRoomStore(redisUrl).createMachineRoom("phone")`; relay `verifyUser` returns `"phone"`). Write these tests:

```ts
// Helpers (adapt from sessionStore.test.ts):
//   machineRoom(): creates a machine room owned by "phone"
//   daemonPeer(relayUrl, roomId, key): a MobileSocket that records received events
//     (onEvent pushes to an array) and can send events
//   until(check) polling helper
// Build the store with:
//   createMachineStore({
//     socketFactory: (opts) => new MobileSocket({ ...opts, WebSocketImpl: WebSocketImpl as unknown as typeof WebSocket }),
//     storage: createMemoryMachineStorage(),
//     offlineAfterMs: 300,
//   })

it("connects, requests state, and goes online with the daemon's sessions", async () => {
  // addMachine({ relay, room, key, label: "MacBook", kind: "machine" }, "token")
  // peer sees MACHINE_STATE_REQUEST; peer sends MACHINE_STATE with one session s_ab12cd (title "cadence")
  // expect snapshot.machines[0] to match { label: "MacBook", phase: "online", sessions: [{ id: "s_ab12cd", title: "cadence", ended: false }] }
});

it("goes offline when no daemon answers, and online when it does", async () => {
  // addMachine with no state reply → after ~300ms phase "offline"
  // peer then sends MACHINE_STATE → phase "online"
});

it("activating a session clears its view and asks for resize and catch-up", async () => {
  // after online: store.setTermDims({ cols: 40, rows: 20 }); sink records writes/clears
  // store.setActive({ roomId, sessionId: "s_ab12cd" })
  // peer receives TERMINAL_RESIZE { cols: 40, rows: 20 } and TERMINAL_CATCHUP_REQUEST, both meta.session_id "s_ab12cd"
  // peer sends TERMINAL_DATA for s_ab12cd "hello" → sink got "hello"; snapshot session terminal contains "hello"
  // TERMINAL_DATA for another session does not reach the sink
});

it("routes prompts to the active session only", async () => {
  // store.sendPrompt("fix it") → peer receives EXECUTE_AGENT_PROMPT { prompt: "fix it" } meta.session_id "s_ab12cd"
  // after peer sends SESSION_ENDED for s_ab12cd: session ended=true, endedReason set; sendPrompt sends nothing
});

it("marks sessions missing from a newer state as ended", async () => {
  // state with s_1 and s_2, then state with s_2 only → s_1 ended (reason "session ended"), s_2 live
});

it("persists machines, restores them, and lists them signed-out without a token", async () => {
  // storage = createMemoryMachineStorage(); store A addMachine → storage.load() has one machine
  // store B with the same storage: restore(null) → phase "signed-out", no socket created (socketFactory spy not called)
  // store C with the same storage: restore("token") → connects and goes online after peer state
  // removeMachine → storage empty, machines []
});

it("retries with a fresh socket when the relay is unreachable at first", async () => {
  // socketFactory wraps MobileSocket; the first created socket's connect() rejects (fake), later ones are real
  // → phase "offline", then after reconnectMs (set to 100 in this test) a new socket connects and the machine goes online after peer state
});

it("a machine room the relay refuses is marked rejected", async () => {
  // relay verifyUser maps "intruder" → "mallory"; addMachine with token "intruder" on a room owned by "phone"
  // → phase "rejected" with the pairing-no-longer-valid reason
});
```

Write each test body concretely (no placeholder comments left in the committed file) using the helpers above; every test closes its sockets and relay in `afterEach`.

- [ ] **Step 3: Run tests to verify they fail**

Run: `npm test --workspace=@cadero/mobile -- machine`
Expected: FAIL — modules missing.

- [ ] **Step 4: Implement `machineStorage.ts`**

```ts
// packages/mobile/src/state/machineStorage.ts
// Paired machines outlive the tab (pair once per machine). Keys stay on the
// device: IndexedDB is per-origin and never synced to the relay.

export interface StoredMachine {
  roomId: string;
  relayUrl: string;
  key: string;
  label: string;
  addedAt: number;
}

export interface MachineStorage {
  load(): Promise<StoredMachine[]>;
  save(list: StoredMachine[]): Promise<void>;
}

const DB_NAME = "cadero";
const STORE = "machines";
const LIST_KEY = "list";

function isStoredMachine(value: unknown): value is StoredMachine {
  const m = value as Partial<StoredMachine> | null;
  return (
    !!m &&
    typeof m.roomId === "string" &&
    /^mach_[0-9a-f]{16}$/.test(m.roomId) &&
    typeof m.relayUrl === "string" &&
    typeof m.key === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(m.key) &&
    typeof m.label === "string" &&
    typeof m.addedAt === "number"
  );
}

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function run<T>(db: IDBDatabase, mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = op(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export function createIndexedDbMachineStorage(
  factory: IDBFactory | undefined = typeof indexedDB === "undefined" ? undefined : indexedDB,
): MachineStorage {
  return {
    async load() {
      if (!factory) return [];
      try {
        const db = await openDb(factory);
        try {
          const raw = await run<unknown>(db, "readonly", (s) => s.get(LIST_KEY));
          return Array.isArray(raw) ? raw.filter(isStoredMachine) : [];
        } finally {
          db.close();
        }
      } catch {
        return []; // storage blocked (private mode): pairings stay memory-only
      }
    },
    async save(list) {
      if (!factory) return;
      try {
        const db = await openDb(factory);
        try {
          await run(db, "readwrite", (s) => s.put(list.filter(isStoredMachine), LIST_KEY));
        } finally {
          db.close();
        }
      } catch {
        /* storage blocked: the pairing lasts for this tab only */
      }
    },
  };
}

export function createMemoryMachineStorage(initial: StoredMachine[] = []): MachineStorage {
  let list = [...initial];
  return {
    async load() {
      return [...list];
    },
    async save(next) {
      list = next.filter(isStoredMachine);
    },
  };
}
```

- [ ] **Step 5: Implement `machineStore.ts`**

```ts
// packages/mobile/src/state/machineStore.ts
import { importSessionKey, type MachineSession, type WireEvent } from "@cadero/protocol";
import { MobileSocket } from "../realtime/socket";
import type { PairingInput, SocketFactory, SocketLike, TerminalSink } from "./sessionStore";
import { createIndexedDbMachineStorage, type MachineStorage, type StoredMachine } from "./machineStorage";

export type MachinePhase = "connecting" | "online" | "offline" | "rejected" | "signed-out";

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
}

const REJECTED_REASON = "This machine's pairing is no longer valid — run `cadero pair` on it and scan again.";
const KEY_REASON = "Key mismatch — scan the machine's current QR again.";

interface MachineRuntime {
  stored: StoredMachine;
  phase: MachinePhase;
  reason?: string;
  sessions: Map<string, MachineSessionView>;
  socket: SocketLike | null;
  offlineTimer?: ReturnType<typeof setTimeout>;
}

export function createMachineStore(options: MachineStoreOptions = {}): MachineStore {
  const socketFactory = options.socketFactory ?? ((opts) => new MobileSocket(opts));
  const storage = options.storage ?? createIndexedDbMachineStorage();
  const terminalLimit = options.terminalLimit ?? 256_000;
  const offlineAfterMs = options.offlineAfterMs ?? 5000;
  const reconnectMs = options.reconnectMs ?? 5000;

  const runtimes = new Map<string, MachineRuntime>();
  const listeners = new Set<() => void>();
  let active: ActiveTarget | null = null;
  let termDims: { cols: number; rows: number } | undefined;
  let sink: TerminalSink | null = null;
  let snapshot: MachineSnapshot = { machines: [], active: null };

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

  function persist(): void {
    void storage.save([...runtimes.values()].map((rt) => rt.stored)).catch(() => undefined);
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
    rt.phase = "online";
    rt.reason = undefined;
    if (label !== rt.stored.label) {
      rt.stored = { ...rt.stored, label };
      persist();
    }
    const listed = new Set(sessions.map((s) => s.id));
    for (const s of sessions) {
      const known = rt.sessions.get(s.id);
      rt.sessions.set(s.id, {
        id: s.id,
        agent: s.agent,
        cwd: s.cwd,
        title: s.title,
        startedAt: s.started_at,
        deskAttached: s.desk_attached,
        ended: false,
        terminal: known?.terminal ?? "",
      });
    }
    for (const session of rt.sessions.values()) {
      if (!listed.has(session.id) && !session.ended) {
        session.ended = true;
        session.endedReason = "session ended";
      }
    }
  }

  function handleEvent(roomId: string, event: WireEvent): void {
    const rt = runtimes.get(roomId);
    if (!rt) return;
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
    rt.socket = socketFactory({
      relayUrl: rt.stored.relayUrl,
      roomId,
      token,
      sessionKey: await importSessionKey(rt.stored.key),
      onEvent: (event) => handleEvent(roomId, event),
      onGap: () => {
        const current = runtimes.get(roomId);
        if (!current) return;
        requestState(current);
        resyncActive(current);
      },
      onClosed: () => {
        const current = runtimes.get(roomId);
        if (!current) return;
        current.phase = "rejected";
        current.reason = REJECTED_REASON;
        commit();
      },
      onFatal: () => {
        const current = runtimes.get(roomId);
        if (!current) return;
        current.phase = "rejected";
        current.reason = KEY_REASON;
        commit();
      },
    });
    commit();
    const socket = rt.socket;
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
    requestState(rt);
    resyncActive(rt);
  }

  const store: MachineStore = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot() {
      return snapshot;
    },
    async restore(token) {
      for (const stored of await storage.load()) {
        if (runtimes.has(stored.roomId)) continue;
        const rt: MachineRuntime = { stored, phase: "signed-out", sessions: new Map(), socket: null };
        runtimes.set(stored.roomId, rt);
        if (token) void connect(rt, token).catch(() => undefined);
      }
      commit();
    },
    async addMachine(parsed, token) {
      const existing = runtimes.get(parsed.room);
      if (existing) {
        // Re-scanning the same machine (e.g. after --rotate kept the room): refresh key/label.
        await existing.socket?.close();
        runtimes.delete(parsed.room);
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
      };
      runtimes.set(parsed.room, rt);
      persist();
      commit();
      await connect(rt, token);
    },
    async removeMachine(roomId) {
      const rt = runtimes.get(roomId);
      if (!rt) return;
      if (rt.offlineTimer) clearTimeout(rt.offlineTimer);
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
      await rt.socket.send({
        event: "EXECUTE_AGENT_PROMPT",
        meta: { session_id: session.id },
        payload: { prompt },
      });
    },
  };

  return store;
}

// App-level singleton, like defaultSessionStore. IndexedDB is probed lazily
// on restore(), so SSR module load stays side-effect free.
export const defaultMachineStore: MachineStore = createMachineStore();
```

Note: `MobileSocket`'s `onClosed` is only called for 4401/4404 (other closes reconnect), so mapping it to `rejected` is correct.

- [ ] **Step 6: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/mobile && npm run typecheck`
Expected: PASS (existing mobile tests unchanged).

- [ ] **Step 7: Commit**

```bash
git add packages/mobile/src/state/machineStorage.ts packages/mobile/src/state/machineStore.ts packages/mobile/tests/machineStorage.test.ts packages/mobile/tests/machineStore.test.ts packages/mobile/package.json package-lock.json
git commit -m "mobile: machine store — paired machines in IndexedDB, per-session terminals over the machine room"
```

---

### Task 7: Mobile UI — machine pairing, Machines panel, session view

**Files:**
- Create: `packages/mobile/src/components/MachinesPanel.tsx`
- Modify: `packages/mobile/src/app/CaderoApp.tsx`
- Test: `packages/mobile/tests/machinesFlow.test.tsx`

Read `packages/mobile/tests/appFlow.test.tsx` and `tests/sessionTabs.test.tsx` first and follow their render/mocking patterns (TerminalView/xterm handling, storage setup, token setup).

**Interfaces:**
- Consumes: Task 6 (`MachineStore`, `MachineSnapshot`, `MachineView`, `ActiveTarget`, `defaultMachineStore`), Task 1 (`ParsedPairing.kind`).
- Produces: `CaderoApp({ store?, machineStore? })` (both injectable for tests); `MachinesPanel` props `{ machines: readonly MachineView[]; active: ActiveTarget | null; onOpen(target: ActiveTarget): void; onRemove(roomId: string): void; onPair(): void; onClose?(): void; signInUrl: string }`.
- Behaviour:
  - Scanning or pasting a payload with `kind === "machine"` calls `machineStore.addMachine` (legacy payloads keep calling `store.addSession`), then opens the Machines panel.
  - On mount: `machineStore.restore(token)` alongside the existing `store.restore()`.
  - Machines panel: each machine shows its label and a status (`online` "Online", `offline` "Computer offline", `connecting` "Connecting…", `signed-out` "Sign in to connect" with a link to `signInUrl`, `rejected` the reason), and its sessions as buttons (`title`, agent, a "at desk" badge when `deskAttached`, "ended" when ended). Empty online machine: "No agents running — start one with `cadero claude` on this computer." A remove control per machine. A "Pair a computer" button.
  - Tab bar gains a leading "Machines" button (aria-label "Machines") that opens the panel; when a machine session is active, a tab chip shows `title · machine label`.
  - Exactly one store owns the terminal sink: when a machine session is active, `store.setSink(null)` and `machineStore.setSink(terminalSink)` and the terminal is refilled from that session's buffer; when a legacy tab is selected, `machineStore.setActive(null)`, `machineStore.setSink(null)` and the legacy sink is restored.
  - Prompts and resizes go to whichever store is active (`machineStore.sendPrompt/sendResize` or the existing ones); `setTermDims` is given to both stores.
  - Pairing panel shows when there are no legacy sessions and no machines, or when opened; the Machines panel shows when opened, or automatically when there are machines, no legacy sessions and no active machine session. Step 2 copy becomes "Scan the QR from `cadero pair` (or `cadero start`)".
  - A machine session that is ended shows the existing closed overlay with the session's reason and a "Back to machines" button.
  - The prompt input is enabled for a machine session only when it is not ended and its machine is online.

- [ ] **Step 1: Write the failing test**

`packages/mobile/tests/machinesFlow.test.tsx` — render `CaderoApp` with a legacy `createSessionStore` (fake socket factory, no sessions) and a `createMachineStore` whose `socketFactory` returns a fake `SocketLike` that records `send` calls and captures `onEvent`; storage `createMemoryMachineStorage([stored machine])`; put a token in `sessionStorage` the way `appFlow.test.tsx` does. Assert:

```ts
// 1. after mount the fake socket connected and sent MACHINE_STATE_REQUEST
// 2. deliver MACHINE_STATE { machine: { label: "MacBook" }, sessions: [{ id: "s_ab12cd", agent: "claude", cwd: "/w/cadence", title: "cadence", started_at: 1, desk_attached: true }] }
//    → screen shows "MacBook", "Online", a button with "cadence", and "at desk"
// 3. click the "cadence" session button → the panel closes; sends include TERMINAL_CATCHUP_REQUEST with meta.session_id "s_ab12cd"
// 4. type "fix the bug" in the prompt input (placeholder /prompt the agent/i) and submit → sends include EXECUTE_AGENT_PROMPT { prompt: "fix the bug" } with meta.session_id "s_ab12cd"
// 5. deliver SESSION_ENDED for s_ab12cd → "Session closed" overlay with "Back to machines"; clicking it reopens the panel showing "ended"
// 6. a second render with storage holding the machine but NO token → panel shows "Sign in to connect" and no socket is created
```

Write the assertions concretely with `@testing-library/react` (`screen.findByText`, `fireEvent.click`, `fireEvent.change`, `waitFor`).

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=@cadero/mobile -- machinesFlow`
Expected: FAIL — `machineStore` prop ignored / panel missing.

- [ ] **Step 3: Implement `MachinesPanel.tsx`**

```tsx
// packages/mobile/src/components/MachinesPanel.tsx
"use client";

import type { ActiveTarget, MachineView } from "../state/machineStore";

const STATUS: Record<MachineView["phase"], string> = {
  online: "Online",
  offline: "Computer offline",
  connecting: "Connecting…",
  "signed-out": "Sign in to connect",
  rejected: "Needs re-pairing",
};

export function MachinesPanel({
  machines,
  active,
  onOpen,
  onRemove,
  onPair,
  onClose,
  signInUrl,
}: {
  machines: readonly MachineView[];
  active: ActiveTarget | null;
  onOpen(target: ActiveTarget): void;
  onRemove(roomId: string): void;
  onPair(): void;
  onClose?(): void;
  signInUrl: string;
}) {
  return (
    <main className="fixed inset-0 z-20 flex min-h-dvh flex-col gap-4 overflow-y-auto bg-surface-0 px-4 py-6">
      <div className="mx-auto flex w-full max-w-md items-center justify-between">
        <h1 className="text-lg font-semibold text-ink">Machines</h1>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onPair}
            className="rounded-xl bg-surface-3 px-3 py-2 text-xs font-semibold text-accent ring-1 ring-line"
          >
            Pair a computer
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl bg-surface-3 px-3 py-2 text-xs font-medium text-ink-muted ring-1 ring-line"
            >
              Close
            </button>
          )}
        </div>
      </div>
      {machines.map((machine) => (
        <section key={machine.roomId} className="mx-auto w-full max-w-md rounded-2xl border border-line bg-surface-1 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-ink">{machine.label}</p>
              {machine.phase === "signed-out" ? (
                <a href={signInUrl} className="text-xs font-medium text-accent underline underline-offset-4">
                  {STATUS[machine.phase]}
                </a>
              ) : (
                <p className={"text-xs " + (machine.phase === "online" ? "text-accent" : "text-ink-faint")}>
                  {STATUS[machine.phase]}
                </p>
              )}
              {machine.phase === "rejected" && machine.reason && (
                <p className="mt-1 text-xs text-rose-400">{machine.reason}</p>
              )}
            </div>
            <button
              type="button"
              aria-label={`Remove ${machine.label}`}
              onClick={() => onRemove(machine.roomId)}
              className="rounded-lg px-2 py-1 text-xs text-ink-faint"
            >
              Remove
            </button>
          </div>
          {machine.phase === "online" && machine.sessions.length === 0 && (
            <p className="mt-3 text-xs text-ink-muted">
              No agents running — start one with <code>cadero claude</code> on this computer.
            </p>
          )}
          <ul className="mt-3 space-y-2">
            {machine.sessions.map((session) => {
              const isActive = active?.roomId === machine.roomId && active.sessionId === session.id;
              return (
                <li key={session.id}>
                  <button
                    type="button"
                    onClick={() => onOpen({ roomId: machine.roomId, sessionId: session.id })}
                    className={
                      "flex w-full items-center justify-between rounded-xl px-3 py-2 text-left ring-1 ring-line " +
                      (isActive ? "bg-surface-3" : "bg-surface-0")
                    }
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-ink">{session.title}</span>
                      <span className="block text-[11px] text-ink-faint">{session.agent}</span>
                    </span>
                    <span className="flex shrink-0 gap-1 text-[10px]">
                      {session.deskAttached && !session.ended && (
                        <span className="rounded bg-surface-3 px-1.5 py-0.5 text-ink-muted">at desk</span>
                      )}
                      {session.ended && <span className="rounded bg-surface-3 px-1.5 py-0.5 text-ink-faint">ended</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </main>
  );
}
```

- [ ] **Step 4: Integrate into `CaderoApp.tsx`**

Make these changes (keep every existing legacy behaviour intact):

1. Signature and snapshots:

```tsx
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
```

2. Sink ownership and refill (replace `refillRef`/`handleTerminalReady` logic):

```tsx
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
  }, [snapshot.activeId, machineSnap.active?.roomId, machineSnap.active?.sessionId]);

  const handleTerminalReady = useCallback((api: TerminalApi) => {
    termRef.current = api;
    bindTerminal.current();
  }, []);
```

3. Resize: in `handleTerminalResize` call `store.setTermDims(dims); machineStore.setTermDims(dims);` and in the debounced send: `if (machineStore.getSnapshot().active) machineStore.sendResize(); else void store.sendResize().catch(() => {});`.

4. Pairing route in `startSession` (its param type becomes `ParsedPairing`): after obtaining the token,

```tsx
        if (parsed.kind === "machine") {
          await machineStore.addMachine(parsed, token);
          setError(null);
          setPairingOpen(false);
          setMachinesOpen(true);
          return;
        }
        await store.addSession(parsed, token);
```

5. Mount effect: after the existing token handling, call `void machineStore.restore(tokenRef.current);` (also on the deep-link path, before `startSession`).

6. Prompt routing: `sendPrompt` → `if (machineMode) await machineStore.sendPrompt(prompt); else await store.sendPrompt(prompt);`.

7. Legacy tab click: `onClick={() => { machineStore.setActive(null); store.setActive(s.roomId); }}`; a legacy tab is shown as selected only when `!machineMode`.

8. Tab bar: render it when `snapshot.sessions.length > 0 || machineSnap.machines.length > 0`; first child:

```tsx
            <button
              type="button"
              aria-label="Machines"
              onClick={() => setMachinesOpen(true)}
              className="mr-1 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-semibold text-ink-muted ring-1 ring-line"
            >
              Machines
            </button>
```

and, when `machineMode`, a selected chip `{activeMachineSession.title} · {activeMachine.label}`.

9. Visibility and phases:

```tsx
  const machinePhase = machineMode
    ? activeMachineSession!.ended
      ? "closed"
      : activeMachine!.phase === "online"
        ? "live"
        : "connecting"
    : null;
  const viewPhase = machinePhase ?? activePhase;
  const live = viewPhase === "live" || viewPhase === "connecting";
  const showPairing = (snapshot.sessions.length === 0 && machineSnap.machines.length === 0) || pairingOpen;
  const showMachines =
    !showPairing &&
    (machinesOpen || (snapshot.sessions.length === 0 && machineSnap.machines.length > 0 && !machineMode));
```

Use `viewPhase` wherever the terminal area used `activePhase` (closed overlay, prompt `disabled`). The closed overlay in machine mode shows `activeMachineSession.endedReason ?? "The session ended."` and a "Back to machines" button (`onClick={() => { machineStore.setActive(null); setMachinesOpen(true); }}`) instead of "Pair another session". The intercept overlay renders only when `!machineMode`. Prompt `disabled` in machine mode: `viewPhase !== "live"`.

10. Render the panel before `{showPairing && pairingPanel}`:

```tsx
      {showMachines && (
        <MachinesPanel
          machines={machineSnap.machines}
          active={machineSnap.active}
          onOpen={(target) => {
            machineStore.setActive(target);
            setMachinesOpen(false);
          }}
          onRemove={(roomId) => void machineStore.removeMachine(roomId)}
          onPair={() => setPairingOpen(true)}
          onClose={snapshot.sessions.length > 0 || machineMode ? () => setMachinesOpen(false) : undefined}
          signInUrl={`${window.location.origin}/v1/oauth/login`}
        />
      )}
```

11. Pairing panel step 2 text: `Scan the QR from <code>cadero pair</code> (or <code>cadero start</code>)`; its "Back to sessions" button shows when `snapshot.sessions.length > 0 || machineSnap.machines.length > 0`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm test --workspace=@cadero/mobile && npm run typecheck && npm run build --workspace=@cadero/mobile`
Expected: PASS — all existing mobile tests (legacy tabs, app flow) unchanged; the Next build succeeds.

- [ ] **Step 6: Commit**

```bash
git add packages/mobile/src/components/MachinesPanel.tsx packages/mobile/src/app/CaderoApp.tsx packages/mobile/tests/machinesFlow.test.tsx
git commit -m "mobile: pair machines; Machines panel lists every daemon session; machine sessions in the terminal view"
```

---

### Task 8: End-to-end integration — daemon ⇄ relay ⇄ phone

**Files:**
- Create: `packages/cli/tests/machine-e2e.test.ts`

**Interfaces:**
- Consumes: relay `createServer`, `createRoomStore` (as `packages/cli/tests/socket.test.ts` imports them), `DaemonServer` + `onChange`, `MachineBridge`, `CaderoSocket`, `DaemonConnection`, `daemonPaths`, protocol `generateSessionKey`.

This test exercises the whole Plan 2 path with real processes and sockets: a real relay on Redis, a real `DaemonServer` with bash sessions created over its unix socket, the `MachineBridge` on a real `CaderoSocket`, and a second `CaderoSocket` playing the phone.

- [ ] **Step 1: Write the test**

```ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateSessionKey, type WireEvent } from "@cadero/protocol";
import { createServer } from "@cadero/relay/server.js";
import { createRoomStore } from "@cadero/relay/rooms.js";
import { DaemonConnection } from "../src/daemon/client.js";
import { MachineBridge } from "../src/daemon/machineBridge.js";
import { daemonPaths } from "../src/daemon/paths.js";
import { DaemonServer } from "../src/daemon/server.js";
import { CaderoSocket } from "../src/socket.js";

const redisUrl = "redis://127.0.0.1:6379";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function until(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function stack() {
  const logins: Record<string, string> = { desk: "octocat", phone: "octocat", intruder: "mallory" };
  const relay = createServer({
    redisUrl,
    verifyUser: async (token) => {
      const login = logins[token];
      if (!login) throw new Error("unauthorized");
      return login;
    },
  });
  await relay.listen({ port: 0 });
  cleanups.push(() => relay.close());
  const relayUrl = `http://127.0.0.1:${(relay.server.address() as { port: number }).port}`;
  const rooms = createRoomStore(redisUrl);
  const roomId = await rooms.createMachineRoom("octocat");
  rooms.disconnect();
  const key = await generateSessionKey();

  const dir = mkdtempSync(join(tmpdir(), "me-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const paths = daemonPaths(join(dir, "c"));
  let bridge: MachineBridge | undefined;
  const server = new DaemonServer({ paths, version: "0.1.0", onChange: (c) => bridge?.handleChange(c) });
  await server.listen();
  cleanups.push(() => server.close());
  const daemonSocket = new CaderoSocket({
    relayUrl,
    roomId,
    token: "desk",
    sessionKey: key,
    sessionId: "machine",
    onOpen: () => bridge?.sendState(),
  });
  bridge = new MachineBridge({ label: "MacBook", source: server, socket: daemonSocket });
  await bridge.start();
  cleanups.push(() => bridge!.stop());

  const phoneEvents: WireEvent[] = [];
  const phone = new CaderoSocket({ relayUrl, roomId, token: "phone", sessionKey: key, sessionId: "phone" });
  phone.onEvent((e) => phoneEvents.push(e));
  await phone.connect();
  cleanups.push(() => phone.close());

  return { relayUrl, roomId, key, paths, server, phone, phoneEvents };
}

const lastState = (events: WireEvent[]) => [...events].reverse().find((e) => e.event === "MACHINE_STATE");
const terminal = (events: WireEvent[], id: string) =>
  events
    .filter((e) => e.event === "TERMINAL_DATA" && e.meta.session_id === id)
    .map((e) => (e.event === "TERMINAL_DATA" ? e.payload.chunk : ""))
    .join("");

describe("machine pairing end to end", () => {
  it("phone sees daemon sessions, catches up, prompts, respects the desk, and sees the end", async () => {
    const { paths, phone, phoneEvents } = await stack();

    const desk = await DaemonConnection.connect(paths.socket);
    cleanups.push(() => desk.close());
    desk.send({
      t: "create",
      agent: "claude",
      command: "/bin/bash",
      args: ["-c", 'printf "agent-ready\\n"; read l; printf "phone-said=[%s]\\n" "$l"; read l2; exit 6'],
      cwd: "/tmp",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      cols: 100,
      rows: 30,
    });

    await phone.send({ event: "MACHINE_STATE_REQUEST", meta: { session_id: "phone" }, payload: {} });
    await until(() => {
      const state = lastState(phoneEvents);
      return state?.event === "MACHINE_STATE" && state.payload.sessions.length === 1;
    });
    const state = lastState(phoneEvents);
    if (state?.event !== "MACHINE_STATE") throw new Error("no state");
    const session = state.payload.sessions[0]!;
    expect(session).toMatchObject({ agent: "claude", cwd: "/tmp", title: "tmp", desk_attached: true });

    await phone.send({ event: "TERMINAL_CATCHUP_REQUEST", meta: { session_id: session.id }, payload: {} });
    await until(() => terminal(phoneEvents, session.id).includes("agent-ready"));

    // desk-first: the phone's resize is ignored while the desk is attached
    await phone.send({ event: "TERMINAL_RESIZE", meta: { session_id: session.id }, payload: { cols: 40, rows: 12 } });

    await phone.send({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: session.id }, payload: { prompt: "hello from phone" } });
    await until(() => terminal(phoneEvents, session.id).includes("phone-said=[hello from phone]"));

    desk.close(); // window closed → desk_attached flips to false in a pushed state
    await until(() => {
      const s = lastState(phoneEvents);
      return s?.event === "MACHINE_STATE" && s.payload.sessions[0]?.desk_attached === false;
    });

    await phone.send({ event: "EXECUTE_AGENT_PROMPT", meta: { session_id: session.id }, payload: { prompt: "bye" } });
    await until(() => phoneEvents.some((e) => e.event === "SESSION_ENDED" && e.meta.session_id === session.id));
    expect(phoneEvents.find((e) => e.event === "SESSION_ENDED")).toMatchObject({ payload: { code: 6 } });
    await until(() => {
      const s = lastState(phoneEvents);
      return s?.event === "MACHINE_STATE" && s.payload.sessions.length === 0;
    });
  }, 30000);

  it("another account cannot join the machine room", async () => {
    const { relayUrl, roomId, key } = await stack();
    let closed: number | undefined;
    const intruder = new CaderoSocket({
      relayUrl,
      roomId,
      token: "intruder",
      sessionKey: key,
      sessionId: "x",
      onClose: (code) => {
        closed = code;
      },
    });
    cleanups.push(() => intruder.close());
    await intruder.connect().catch(() => undefined);
    await until(() => closed !== undefined);
    expect(closed).toBe(4401);
  }, 15000);
});
```

- [ ] **Step 2: Run it**

Run: `npm run build --workspace=@cadero/protocol && npm run build --workspace=@cadero/relay && npm test --workspace=@cadero/cli -- machine-e2e`
Expected: PASS. If a timing assertion is flaky, fix the cause (wait for the right event), never add sleeps or retries.

- [ ] **Step 3: Run everything**

Run: `npm run build && npm test && npm run typecheck`
Expected: PASS across protocol, relay, cli, mobile.

- [ ] **Step 4: Commit**

```bash
git add packages/cli/tests/machine-e2e.test.ts
git commit -m "test: machine pairing end to end — daemon, relay and phone over a real machine room"
```

- [ ] **Step 5: Manual check (human)**

With the deployed relay or a local one: `cadero login`, `cadero pair`, scan with the phone, run `cadero claude` in a terminal — the session appears on the phone; open it, send a prompt, close the terminal window — it stays listed ("at desk" disappears); `/exit` — it shows ended.
