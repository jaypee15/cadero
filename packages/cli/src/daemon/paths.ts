import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface DaemonPaths {
  dir: string;
  socket: string;
  lock: string;
  log: string;
  /** Where Plan 5's shims live; always excluded when resolving agents. */
  shimDir: string;
}

export function daemonPaths(caderoDir: string): DaemonPaths {
  return {
    dir: caderoDir,
    socket: join(caderoDir, "daemon.sock"),
    lock: join(caderoDir, "daemon.lock"),
    log: join(caderoDir, "daemon.log"),
    shimDir: join(caderoDir, "bin"),
  };
}

/**
 * The socket's only access control: Node cannot read unix peer credentials,
 * so the dir (0700) and socket (0600) permissions keep other users out.
 */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}
