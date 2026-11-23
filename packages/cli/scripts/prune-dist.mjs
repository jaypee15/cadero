// Removes compiled files in dist/ whose source in src/ no longer exists. The build compiles over
// the previous dist instead of deleting it first, so a daemon running from dist never finds a
// module missing mid-build; this prune then drops what a deleted or renamed source left behind.
// Usage: node scripts/prune-dist.mjs [packageDir] (default: the current directory).
import { existsSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.argv[2] ?? process.cwd();
const dist = join(root, "dist");
const src = join(root, "src");
/** tsc's outputs for one `.ts` source, longest suffix first so `.d.ts.map` is not read as `.map`. */
const OUTPUTS = [".d.ts.map", ".js.map", ".d.ts", ".js"];

function prune(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      prune(path);
      // A directory emptied by the prune existed only for removed sources.
      if (readdirSync(path).length === 0) rmdirSync(path);
      continue;
    }
    const suffix = OUTPUTS.find((s) => entry.name.endsWith(s));
    if (!suffix) continue;
    const base = relative(dist, path).slice(0, -suffix.length);
    if (!existsSync(join(src, `${base}.ts`))) unlinkSync(path);
  }
}

if (existsSync(dist)) prune(dist);
