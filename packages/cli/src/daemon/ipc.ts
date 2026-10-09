import { StringDecoder } from "node:string_decoder";
import { z } from "zod";

/** Bumped when launcher ↔ daemon messages change incompatibly. */
export const DAEMON_PROTOCOL = 1;

/** A single frame larger than this is a broken or hostile peer. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;

const AgentSchema = z.enum(["claude", "opencode", "codex"]);
const cols = z.number().int().min(10).max(500);
const rows = z.number().int().min(5).max(300);

export const SessionInfoSchema = z.object({
  id: z.string().min(1),
  agent: AgentSchema,
  cwd: z.string(),
  pid: z.number().int(),
  startedAt: z.number().int(),
  attachedClients: z.number().int().nonnegative(),
});

export const ClientMessageSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("machine-changed") }),
  z.object({ t: z.literal("hello"), version: z.string(), protocol: z.number().int() }),
  z.object({
    t: z.literal("create"),
    agent: AgentSchema,
    // Absolute path resolved by the launcher from the user's PATH.
    command: z.string().min(1),
    args: z.array(z.string()),
    cwd: z.string().min(1),
    env: z.record(z.string()),
    cols,
    rows,
  }),
  z.object({ t: z.literal("attach"), id: z.string().min(1), cols, rows }),
  z.object({ t: z.literal("input"), data: z.string() }),
  z.object({ t: z.literal("resize"), cols, rows }),
  z.object({ t: z.literal("list") }),
]);

export const DaemonMessageSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("hello"), version: z.string(), protocol: z.number().int(), pid: z.number().int() }),
  z.object({ t: z.literal("attached"), id: z.string(), replay: z.string() }),
  z.object({ t: z.literal("output"), data: z.string() }),
  z.object({ t: z.literal("exit"), code: z.number().int() }),
  z.object({ t: z.literal("sessions"), sessions: z.array(SessionInfoSchema) }),
  z.object({ t: z.literal("error"), message: z.string() }),
  z.object({ t: z.literal("ok") }),
]);

export type SessionInfo = z.infer<typeof SessionInfoSchema>;
export type ClientMessage = z.infer<typeof ClientMessageSchema>;
export type DaemonMessage = z.infer<typeof DaemonMessageSchema>;

export function parseClientMessage(raw: unknown): ClientMessage | null {
  const parsed = ClientMessageSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function parseDaemonMessage(raw: unknown): DaemonMessage | null {
  const parsed = DaemonMessageSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** JSON escapes "\n" inside strings, so a newline always ends a frame. */
export function encodeMessage(msg: ClientMessage | DaemonMessage): string {
  return `${JSON.stringify(msg)}\n`;
}

export class IpcOverflowError extends Error {
  constructor() {
    super(`ipc frame exceeds ${MAX_LINE_BYTES} bytes`);
  }
}

export class LineDecoder {
  // StringDecoder holds back a multibyte character split across chunks.
  private readonly utf8 = new StringDecoder("utf8");
  private buffer = "";

  push(chunk: Buffer | string): unknown[] {
    this.buffer += typeof chunk === "string" ? chunk : this.utf8.write(chunk);
    const out: unknown[] = [];
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim().length > 0) {
        try {
          out.push(JSON.parse(line));
        } catch {
          // A garbled frame is dropped; the next newline resynchronizes.
        }
      }
      nl = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > MAX_LINE_BYTES) throw new IpcOverflowError();
    return out;
  }
}
