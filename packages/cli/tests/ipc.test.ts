import { describe, expect, it } from "vitest";
import {
  encodeMessage,
  IpcOverflowError,
  LineDecoder,
  MAX_LINE_BYTES,
  parseClientMessage,
  parseDaemonMessage,
} from "../src/daemon/ipc.js";

describe("LineDecoder", () => {
  it("decodes a message split across chunks and several in one chunk", () => {
    const decoder = new LineDecoder();
    const a = encodeMessage({ t: "input", data: "hello\nworld" });
    const b = encodeMessage({ t: "list" });
    expect(decoder.push(a.slice(0, 5))).toEqual([]);
    expect(decoder.push(a.slice(5) + b)).toEqual([
      { t: "input", data: "hello\nworld" },
      { t: "list" },
    ]);
  });

  it("keeps a multibyte character split across Buffer chunks intact", () => {
    const decoder = new LineDecoder();
    const bytes = Buffer.from(encodeMessage({ t: "input", data: "héllo 🚀" }), "utf8");
    const cut = bytes.indexOf(0xf0) + 2; // middle of the 4-byte emoji
    expect(decoder.push(bytes.subarray(0, cut))).toEqual([]);
    expect(decoder.push(bytes.subarray(cut))).toEqual([{ t: "input", data: "héllo 🚀" }]);
  });

  it("skips blank lines and invalid JSON without losing the next message", () => {
    const decoder = new LineDecoder();
    expect(decoder.push("\n{not json\n" + encodeMessage({ t: "list" }))).toEqual([{ t: "list" }]);
  });

  it("throws on an unterminated line larger than the limit", () => {
    const decoder = new LineDecoder();
    expect(() => decoder.push("x".repeat(MAX_LINE_BYTES + 1))).toThrow(IpcOverflowError);
  });
});

describe("message schemas", () => {
  it("accepts a create request with verbatim args and env", () => {
    const msg = parseClientMessage({
      t: "create",
      agent: "claude",
      command: "/usr/local/bin/claude",
      args: ["--resume", "a b", "it's $HOME"],
      cwd: "/tmp",
      env: { PATH: "/usr/bin" },
      cols: 120,
      rows: 40,
    });
    expect(msg?.t).toBe("create");
  });

  it("rejects unknown types, unknown agents and out-of-range sizes", () => {
    expect(parseClientMessage({ t: "exec", command: "rm -rf /" })).toBeNull();
    expect(
      parseClientMessage({ t: "create", agent: "bash", command: "/bin/bash", args: [], cwd: "/", env: {}, cols: 80, rows: 24 }),
    ).toBeNull();
    expect(parseClientMessage({ t: "resize", cols: 5, rows: 24 })).toBeNull();
    expect(parseDaemonMessage({ t: "output" })).toBeNull();
  });

  it("parses daemon session listings", () => {
    const msg = parseDaemonMessage({
      t: "sessions",
      sessions: [{ id: "s_abc123", agent: "codex", cwd: "/w", pid: 42, startedAt: 1, attachedClients: 0 }],
    });
    expect(msg).toEqual({
      t: "sessions",
      sessions: [{ id: "s_abc123", agent: "codex", cwd: "/w", pid: 42, startedAt: 1, attachedClients: 0 }],
    });
  });
});

it("parses machine-changed and ok", () => {
  expect(parseClientMessage({ t: "machine-changed" })).toEqual({ t: "machine-changed" });
  expect(parseDaemonMessage({ t: "ok" })).toEqual({ t: "ok" });
});
