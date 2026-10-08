import { accessSync, constants, statSync } from "node:fs";
import { join, resolve } from "node:path";

function normalize(dir: string): string {
  return resolve(dir).replace(/\/+$/, "");
}

/**
 * Finds the agent binary the user would get from their shell, skipping
 * `excludeDirs` — Cadero's own shim dir must never resolve to itself, or
 * `claude` → shim → `claude` would loop.
 */
export function resolveRealBinary(
  command: string,
  pathEnv: string | undefined,
  excludeDirs: string[],
): string | null {
  if (!pathEnv) return null;
  const excluded = new Set(excludeDirs.map(normalize));
  for (const dir of pathEnv.split(":")) {
    if (!dir || excluded.has(normalize(dir))) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return null;
}
