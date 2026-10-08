import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRealBinary } from "../src/resolveBinary.js";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function makeBin(dir: string, name: string, executable = true): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, executable ? 0o755 : 0o644);
  return file;
}

describe("resolveRealBinary", () => {
  it("returns the first executable match on PATH", () => {
    root = mkdtempSync(join(tmpdir(), "cadero-rb-"));
    const a = join(root, "a");
    const b = join(root, "b");
    const expected = makeBin(a, "claude");
    makeBin(b, "claude");
    expect(resolveRealBinary("claude", `${a}:${b}`, [])).toBe(expected);
  });

  it("skips excluded dirs so a shim never resolves to itself", () => {
    root = mkdtempSync(join(tmpdir(), "cadero-rb-"));
    const shim = join(root, "shim");
    const real = join(root, "real");
    makeBin(shim, "claude");
    const expected = makeBin(real, "claude");
    expect(resolveRealBinary("claude", `${shim}:${real}`, [shim])).toBe(expected);
    // trailing slash on the excluded dir still excludes it
    expect(resolveRealBinary("claude", `${shim}:${real}`, [`${shim}/`])).toBe(expected);
  });

  it("skips non-executable files and empty PATH entries", () => {
    root = mkdtempSync(join(tmpdir(), "cadero-rb-"));
    const a = join(root, "a");
    const b = join(root, "b");
    makeBin(a, "codex", false);
    const expected = makeBin(b, "codex");
    expect(resolveRealBinary("codex", `::${a}::${b}`, [])).toBe(expected);
  });

  it("returns null when nothing matches or PATH is unset", () => {
    expect(resolveRealBinary("definitely-not-an-agent-xyz", "/usr/bin:/bin", [])).toBeNull();
    expect(resolveRealBinary("claude", undefined, [])).toBeNull();
  });
});
