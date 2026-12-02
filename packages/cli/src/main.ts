#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadCredentials, saveCredentials, CADERO_DIR_DEFAULT } from "./credentials.js";
import { pollForAccessToken, requestDeviceCode } from "./ghDevice.js";
import { pairSession } from "./pairing.js";
import { printPairingQr } from "./pairingQr.js";
import { createPhoneAccess } from "./daemon/phoneAccess.js";
import { createMachine, defaultMachineLabel, loadMachine, machinePairingPayload, saveMachine } from "./machine.js";
import { CaderoSocket } from "./socket.js";
import { AgentSession, INTERCEPT_TIMEOUT_MS } from "./session.js";
import type { AgentName } from "./agents.js";
import { DaemonConnection, ensureDaemon, spawnDetachedDaemon } from "./daemon/client.js";
import { daemonPaths } from "./daemon/paths.js";
import { DaemonAlreadyRunningError, DaemonServer } from "./daemon/server.js";
import { closedWithin, formatSessions, hello, runAttach, runLauncher, type TerminalIO } from "./launcher.js";
import { MIRROR_HOUSEKEEPING, stripAll } from "./terminalSequences.js";
import { CADERO_VERSION } from "./version.js";

export interface RunOptions {
  /** Terminal for launcher/attach (default: process stdio). */
  io?: TerminalIO;
  /** Daemon connector override (tests). */
  connect?: () => Promise<DaemonConnection | null>;
  env?: NodeJS.ProcessEnv;
  caderoDir?: string;
  cwd?: string;
  fetchImpl?: typeof fetch;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Override for the process.stdout.isTTY check (tests). */
  isTTY?: boolean;
  /**
   * Resolves once the user presses Enter (default: reads the terminal's stdin); "cancel"
   * when they pressed Ctrl-C instead.
   */
  waitForEnter?: () => Promise<"continue" | "cancel" | void>;
}

/**
 * Waits for the user to finish scanning: Enter or Ctrl-D continues, Ctrl-C cancels. At once
 * ("continue") when stdin is not a terminal.
 *
 * The terminal is read raw for the wait. In cooked mode Ctrl-D makes Node end and destroy
 * stdin, and the agent's desk terminal would then never get a keystroke; raw, Ctrl-D and
 * Ctrl-C are plain bytes. The previous mode is restored and stdin paused afterwards, so the
 * launcher can take the terminal over. A real end of input (the terminal went away) also
 * continues.
 */
function waitForEnterOn(stdin: TerminalIO["stdin"]): Promise<"continue" | "cancel"> {
  if (!stdin.isTTY) return Promise.resolve("continue");
  const wasRaw = (stdin as { isRaw?: boolean }).isRaw ?? false;
  stdin.setRawMode?.(true);
  return new Promise((resolve) => {
    const finish = (outcome: "continue" | "cancel") => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
      resolve(outcome);
    };
    const onData = (data: Buffer | string) => {
      const text = typeof data === "string" ? data : data.toString("utf8");
      // The first decisive key wins: Ctrl-C cancels; Enter (CR or LF) or Ctrl-D continues.
      const key = /[\u0003\r\n\u0004]/.exec(text)?.[0];
      if (key === undefined) return;
      finish(key === "\u0003" ? "cancel" : "continue");
    };
    const onEnd = () => finish("continue");
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.resume();
  });
}

/** Spec: agent output stays hidden this long so the QR stays scannable. */
const MIRROR_GRACE_MS = 60000;

/** The public deployment — used when neither --relay-url nor the env is set. */
const DEFAULT_RELAY_URL = "https://cadero.dev";

const USAGE = `cadero — control local AI agents from your phone

Usage:
  cadero login                          Authenticate with GitHub
  cadero start [options]                Run an agent through the daemon (pairs this machine on first use)
    --agent <claude|opencode|codex>          Agent binary to spawn (default: claude)
    --session                                Old single-session QR flow
    --relay-url <url>                        Relay base URL (default: https://cadero.dev; or set CADERO_RELAY_URL)
  cadero pair [options]                 Pair your phone with this machine (once; shows every daemon session)
    --name <label>                           Machine name shown on the phone (default: hostname)
    --rotate                                 New machine key and room; phones must pair again
    --large                                  Print a bigger QR (for cameras that can't read the normal one)
    --relay-url <url>                        Relay base URL (default: https://cadero.dev; or set CADERO_RELAY_URL)
  cadero claude|codex|opencode [args…]  Run the agent through the Cadero daemon (args passed through)
  cadero attach [id]                    Reattach this terminal to a running session
  cadero sessions                       List sessions running in the daemon
  cadero daemon                         Run the daemon in the foreground (started automatically)
  cadero --help                         Show this help
`;

const PAIR_DAEMON_BUSY =
  "Phone access will start after the Cadero daemon restarts (it is running an older version with live sessions).";
const PAIR_DAEMON_UNREACHABLE =
  "Could not reach the Cadero daemon — phone access starts the next time you run `cadero claude`.";

/**
 * Tells the daemon the machine identity changed. An older daemon restarts
 * itself on hello only when idle; one hosting live sessions keeps running its
 * old code, which may not serve the new machine at all — so that case is
 * reported rather than assumed to have worked.
 */
async function notifyDaemonOfMachine(
  connect: () => Promise<DaemonConnection | null>,
): Promise<"ok" | "busy-older" | "unreachable"> {
  let conn = await connect().catch(() => null);
  if (!conn) return "unreachable";
  let reply = await hello(conn);
  if (reply && reply.version !== CADERO_VERSION) {
    if (!(await closedWithin(conn, 1000))) {
      // Still up: an older daemon with live sessions. Ask it anyway (it may
      // already understand machine.json), but do not promise phone access.
      await conn.request({ t: "machine-changed" }, "ok").catch(() => undefined);
      conn.close();
      return "busy-older";
    }
    conn = await connect().catch(() => null);
    if (!conn) return "unreachable";
    reply = await hello(conn);
  }
  if (!reply) return "unreachable";
  try {
    await conn.request({ t: "machine-changed" }, "ok");
    return "ok";
  } catch {
    return "unreachable";
  } finally {
    conn.close();
  }
}

export async function runCli(argv: string[], opts: RunOptions = {}): Promise<number> {
  const out = opts.stdout ?? ((line: string) => console.log(line));
  const err = opts.stderr ?? ((line: string) => console.error(line));
  const env = opts.env ?? process.env;
  const caderoDir = opts.caderoDir ?? env.CADERO_DIR ?? CADERO_DIR_DEFAULT;
  const cwd = opts.cwd ?? process.cwd();
  const fetchImpl = opts.fetchImpl ?? fetch;

  const [command, ...rest] = argv;
  if (command === "--help" || command === "-h" || command === undefined) {
    out(USAGE);
    return 0;
  }

  if (command === "login") {
    const clientId = env.CADERO_GITHUB_CLIENT_ID;
    if (!clientId) {
      err("CADERO_GITHUB_CLIENT_ID is not set; register a GitHub OAuth app and set it to enable login");
      return 1;
    }
    const device = await requestDeviceCode(fetchImpl, clientId);
    out(`Open ${device.verification_uri} and enter code: ${device.user_code}`);
    const token = await pollForAccessToken(
      fetchImpl,
      device.device_code,
      {
        interval: device.interval,
        expiresIn: device.expiresIn,
      },
      clientId,
    );
    await saveCredentials(caderoDir, { githubToken: token });
    out(`logged in; credentials saved to ${caderoDir}/credentials.json`);
    return 0;
  }

  const paths = daemonPaths(caderoDir);
  const io: TerminalIO = opts.io ?? {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: (line) => err(line),
  };
  const connectOnly = opts.connect ?? (() => DaemonConnection.connect(paths.socket, 500).catch(() => null));

  // Starts the daemon when it is not running; shared by every launcher path.
  const launcherConnect =
    opts.connect ??
    (() => ensureDaemon({ paths, spawnDaemon: () => spawnDetachedDaemon(paths, fileURLToPath(import.meta.url), env) }));

  if (command === "claude" || command === "codex" || command === "opencode") {
    return runLauncher({ agent: command, args: rest, cwd, env, paths, io, connect: launcherConnect });
  }

  if (command === "attach") {
    return runAttach({ id: rest[0], io, connect: connectOnly });
  }

  if (command === "sessions") {
    const conn = await connectOnly();
    if (!conn) {
      err("cadero: no daemon running");
      return 1;
    }
    try {
      const { sessions } = await conn.request({ t: "list" }, "sessions");
      if (sessions.length === 0) out("no live sessions");
      for (const line of formatSessions(sessions)) out(line);
      return 0;
    } finally {
      conn.close();
    }
  }

  if (command === "pair") {
    const creds = await loadCredentials(caderoDir);
    if (!creds) {
      err("not logged in; run: cadero login");
      return 1;
    }
    let rotate = false;
    let large = false;
    let name: string | undefined;
    let relayOverride: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "--rotate") rotate = true;
      else if (rest[i] === "--large") large = true;
      else if (rest[i] === "--name") name = rest[++i]?.trim();
      else if (rest[i] === "--relay-url") relayOverride = rest[++i]?.replace(/\/+$/, "");
    }
    if (name !== undefined && name.length === 0) {
      err("cadero: --name needs a non-empty value");
      return 1;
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
    await printPairingQr(out, machinePairingPayload(machine), opts.isTTY ?? process.stdout.isTTY ?? false, { large });
    out(`Scan with the Cadero app to add "${machine.label}". Relay: ${machine.relayUrl}`);
    if (!large) out("Camera can't read it? Run `cadero pair --large` for a bigger QR.");
    if (rotated) out("Phones paired before must scan this new code.");
    // Bring the daemon up (or tell the running one) so the phone sees this
    // machine right away. Pairing itself succeeded either way, but the user
    // must learn when the phone will not see this machine yet.
    const notified = await notifyDaemonOfMachine(launcherConnect);
    if (notified === "busy-older") err(PAIR_DAEMON_BUSY);
    else if (notified === "unreachable") err(PAIR_DAEMON_UNREACHABLE);
    return 0;
  }

  if (command === "daemon") {
    const log = (line: string) => out(`[${new Date().toISOString()}] ${line}`);
    const server = new DaemonServer({
      paths,
      version: CADERO_VERSION,
      log,
      // Exit so the next launcher starts the upgraded daemon.
      onVersionMismatch: () =>
        void (async () => {
          await phone.stop().catch(() => undefined);
          await server.close();
          process.exit(0);
        })(),
      onChange: (change) => phone.handleChange(change),
      onMachineChanged: () => void phone.reload().catch((e) => log(String(e))),
    });
    // Phone access is optional: without a paired machine or a login the
    // daemon runs local-only, and relay trouble never touches local sessions.
    const phone = createPhoneAccess({
      caderoDir,
      source: { listSessions: () => server.listSessions(), getSession: (id) => server.getSession(id) },
      log,
    });
    try {
      await server.listen();
    } catch (error) {
      if (error instanceof DaemonAlreadyRunningError) {
        out("cadero daemon already running");
        return 0;
      }
      throw error;
    }
    // A stray throw (e.g. from a node-pty callback) must never take the daemon, and every agent it hosts, down.
    process.on("uncaughtException", (error) => {
      log(`uncaught exception (continuing): ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    });
    out(`cadero daemon ${CADERO_VERSION} listening on ${paths.socket}`);
    void phone.reload().catch((e) => log(String(e)));
    const shutdown = () =>
      void (async () => {
        await phone.stop();
        await server.close();
        process.exit(0);
      })();
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    process.on("SIGHUP", () => undefined); // detached: ignore terminal hangups
    return 0; // the server handle keeps the process alive
  }

  if (command === "start") {
    let agent: AgentName = "claude";
    // Resolution order: --relay-url > CADERO_RELAY_URL > the deployed relay.
    let relayUrl = env.CADERO_RELAY_URL ?? DEFAULT_RELAY_URL;
    let sessionFlow = false;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "--session") {
        sessionFlow = true;
      } else if (rest[i] === "--agent") {
        agent = rest[i + 1] as AgentName;
        i += 1;
      } else if (rest[i] === "--relay-url") {
        relayUrl = rest[i + 1] ?? "";
        i += 1;
      }
    }
    if (sessionFlow) err("cadero start --session is deprecated and will be removed; use cadero pair + cadero claude");
    if (agent !== "claude" && agent !== "opencode" && agent !== "codex") {
      err(`unknown agent '${agent}' (use claude, opencode, or codex)`);
      return 1;
    }
    const creds = await loadCredentials(caderoDir);
    if (!creds) {
      err("not logged in; run: cadero login");
      return 1;
    }

    if (!sessionFlow) {
      let machine = await loadMachine(caderoDir);
      if (!machine) {
        // Never start the agent with a half-made machine: report and stop.
        try {
          machine = await createMachine({
            relayUrl,
            token: creds.githubToken,
            label: defaultMachineLabel(),
            fetchImpl,
          });
          await saveMachine(caderoDir, machine);
        } catch (error) {
          err(`cadero: could not pair this machine: ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
        const tty = opts.isTTY ?? process.stdout.isTTY ?? false;
        await printPairingQr(out, machinePairingPayload(machine), tty);
        out(`Scan with the Cadero app to add "${machine.label}". You only need to do this once per computer.`);
        const notified = await notifyDaemonOfMachine(launcherConnect);
        if (notified === "busy-older") err(PAIR_DAEMON_BUSY);
        else if (notified === "unreachable") err(PAIR_DAEMON_UNREACHABLE);
        if (tty) {
          // The agent's full-screen UI would wipe the QR before it is scanned.
          out("Press Enter once you've scanned the code…");
          const outcome = await (opts.waitForEnter ?? (() => waitForEnterOn(io.stdin)))();
          // Ctrl-C at the wait: what it would have done in cooked mode (128 + SIGINT).
          // The machine is already saved, so `cadero pair` shows this same QR again.
          if (outcome === "cancel") {
            err("Cancelled. Run `cadero pair` to show the QR again.");
            return 130;
          }
        }
      }
      err(
        `cadero start now runs ${agent} through the Cadero daemon — every session on this computer shows on your paired phone. ` +
          "(One-off session QR: cadero start --session)",
      );
      return runLauncher({ agent, args: [], cwd, env, paths, io, connect: launcherConnect });
    }

    // Validate the intercept timeout before pairing: an invalid value would
    // otherwise waste a relay connection and a pairing payload before exiting.
    const interceptTimeoutRaw = env.CADERO_INTERCEPT_TIMEOUT_MS;
    if (interceptTimeoutRaw !== undefined) {
      const parsed = Number(interceptTimeoutRaw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        err("CADERO_INTERCEPT_TIMEOUT_MS must be a positive integer (milliseconds)");
        return 1;
      }
    }
    const interceptTimeoutMs =
      interceptTimeoutRaw !== undefined ? Number(interceptTimeoutRaw) : INTERCEPT_TIMEOUT_MS;
    // How long the CLI holds agent output back so the pairing QR stays
    // readable (first-run phone pairing includes GitHub sign-in, which can
    // take a while — raise this if you pair slowly).
    const mirrorGraceRaw = env.CADERO_MIRROR_GRACE_MS;
    if (mirrorGraceRaw !== undefined) {
      const parsed = Number(mirrorGraceRaw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        err("CADERO_MIRROR_GRACE_MS must be a positive integer (milliseconds)");
        return 1;
      }
    }
    const mirrorGraceMs =
      mirrorGraceRaw !== undefined ? Number(mirrorGraceRaw) : MIRROR_GRACE_MS;

    const { roomId, sessionKey, qrPayload } = await pairSession(
      relayUrl,
      creds.githubToken,
      fetchImpl,
      `${agent} · ${basename(cwd)}`,
    );
    await printPairingQr(out, qrPayload, opts.isTTY ?? process.stdout.isTTY ?? false);
    out(`Scan with your phone (PWA). Relay: ${relayUrl}  Room: ${roomId}`);

    const sessionId = `sess_${randomBytes(8).toString("hex")}`;
    const socket = new CaderoSocket({
      relayUrl,
      roomId,
      token: creds.githubToken,
      sessionKey,
      sessionId,
      onClose: (code, reason) => {
        err(`relay closed the session (${code} ${reason}); exiting`);
        process.exit(1);
      },
      onFatal: () => {
        err(
          "session key rejected by peer (decryption_failed); pairing mismatch — rescan the QR",
        );
        process.exit(1);
      },
    });
    await socket.connect();

    // Hold the local mirror until the phone joins (its first resize frame) or
    // a grace period elapses — otherwise the agent's full-screen TUI floods
    // the terminal and destroys the QR the operator still needs to scan.
    let mirroring = false;
    const held: string[] = [];
    // The mirrored stream is a passive viewer: the agent's terminal queries
    // (XTVERSION, DA1, Kitty keyboard, focus-report enables) are housekeeping
    // with no responder attached — the operator's terminal would answer them
    // and the answers echo back as visible garbage.
    const stripHousekeeping = (chunk: string): string => stripAll(chunk, MIRROR_HOUSEKEEPING);
    const startMirroring = (reason: string) => {
      if (mirroring) return;
      mirroring = true;
      err(reason);
      for (const chunk of held.splice(0)) process.stdout.write(stripHousekeeping(chunk));
    };
    const graceSeconds = Math.round(mirrorGraceMs / 1000);
    err(
      `waiting for a phone to pair — agent output stays hidden for ${graceSeconds}s, ` +
        `then it appears here (the QR and pairing payload remain in the lines above)`,
    );
    const mirrorGrace = setTimeout(() => {
      startMirroring(
        `no phone paired after ${graceSeconds}s — showing agent output here; ` +
          `pairing still works (the QR and payload remain in the lines above)`,
      );
    }, mirrorGraceMs);

    const session = new AgentSession({
      agent,
      command: agent,
      cwd,
      socket,
      sessionId,
      interceptTimeoutMs,
      onError: (message) => err(message),
      onLocalOutput: (raw) => {
        const chunk = stripHousekeeping(raw);
        if (chunk.length === 0) return;
        if (mirroring) {
          process.stdout.write(chunk);
        } else {
          held.push(chunk);
          if (held.length > 400) held.shift();
        }
      },
      onPhoneJoined: () => {
        clearTimeout(mirrorGrace);
        startMirroring("phone connected — agent output mirrored here (sized to the phone's viewport)");
      },
      onEnd: (code) => {
        err(`agent exited with code ${code}; session closed`);
        process.exit(code === 0 ? 0 : 1);
      },
    });
    session.start();
    out(`agent '${agent}' running in ${cwd} (session ${sessionId})`);

    const shutdown = async () => {
      session.stop();
      await socket.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    return 0; // start keeps the process alive via the PTY + socket handles
  }

  err(USAGE);
  return 1;
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // npm bin symlinks: Node realpaths the module, so argv[1] must be
    // real pathed too before the comparison.
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    // argv[1] disappeared or is unresolvable: fall back to the URL comparison
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isDirectInvocation()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
