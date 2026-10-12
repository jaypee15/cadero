import { importSessionKey } from "@cadero/protocol";
import { loadCredentials } from "../credentials.js";
import { loadMachine } from "../machine.js";
import { CaderoSocket, type CaderoSocketOptions } from "../socket.js";
import { MachineBridge, type BridgeSocket, type SessionSource } from "./machineBridge.js";
import type { DaemonChange } from "./server.js";

export interface PhoneAccessOptions {
  caderoDir: string;
  source: SessionSource;
  log: (line: string) => void;
  makeSocket?: (opts: CaderoSocketOptions) => BridgeSocket;
}

export interface PhoneAccess {
  reload(): Promise<void>;
  stop(): Promise<void>;
  handleChange(change: DaemonChange): void;
}

/**
 * Owns the daemon's phone bridge. Reloads are serialized so overlapping
 * `machine-changed` signals can never leave two live sockets (which would
 * deliver every phone frame twice).
 */
export function createPhoneAccess(opts: PhoneAccessOptions): PhoneAccess {
  const makeSocket = opts.makeSocket ?? ((o: CaderoSocketOptions) => new CaderoSocket(o));
  let bridge: MachineBridge | undefined;
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;

  const doReload = async (): Promise<void> => {
    if (stopped) return;
    const previous = bridge;
    bridge = undefined;
    await previous?.stop();
    const machine = await loadMachine(opts.caderoDir);
    const creds = await loadCredentials(opts.caderoDir);
    if (!machine || !creds) {
      opts.log("phone access off — run `cadero pair` to pair this machine");
      return;
    }
    const sessionKey = await importSessionKey(machine.key);
    if (stopped) return;
    let next: MachineBridge | undefined;
    const socket = makeSocket({
      relayUrl: machine.relayUrl,
      roomId: machine.roomId,
      token: creds.githubToken,
      sessionKey,
      sessionId: "machine",
      onOpen: () => next?.sendState(),
      onClose: (code, reason) => opts.log(`relay refused the machine room (${code} ${reason}) — run \`cadero pair\``),
      onFatal: () => opts.log("a phone used the wrong key — run `cadero pair --rotate` if this persists"),
    });
    next = new MachineBridge({ label: machine.label, source: opts.source, socket, log: opts.log });
    bridge = next;
    void next.start().catch((err) => opts.log(`phone bridge failed to start: ${err instanceof Error ? err.message : String(err)}`));
    opts.log(`phone access on: "${machine.label}" via ${machine.relayUrl}`);
  };

  return {
    reload() {
      const run = chain.then(doReload);
      chain = run.catch(() => undefined);
      return run;
    },
    async stop() {
      stopped = true;
      await chain;
      const current = bridge;
      bridge = undefined;
      await current?.stop();
    },
    handleChange(change) {
      bridge?.handleChange(change);
    },
  };
}
