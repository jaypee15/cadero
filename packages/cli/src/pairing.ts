import {
  exportSessionKey,
  generateSessionKey,
  importSessionKey,
} from "@cadero/protocol";

export interface PairingInfo {
  roomId: string;
  sessionKey: CryptoKey;
  qrPayload: string;
}

export async function pairSession(
  relayUrl: string,
  githubToken: string,
  fetchImpl: typeof fetch = fetch,
  label?: string,
): Promise<PairingInfo> {
  const res = await fetchImpl(`${relayUrl}/v1/pair`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${githubToken}`,
      "User-Agent": "cadero",
    },
  });
  if (!res.ok) {
    if (res.status === 401) {
      throw new Error("saved login was rejected (HTTP 401) — run: cadero login");
    }
    throw new Error(`pairing failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { room_id?: unknown };
  if (typeof body.room_id !== "string" || body.room_id.length === 0) {
    throw new Error("pairing response missing room_id");
  }
  const roomId = body.room_id;
  const sessionKey = await generateSessionKey();
  const raw = await exportSessionKey(sessionKey);
  const qrPayload = buildPairingPayload({ relayUrl, roomId, key: raw, label });
  return { roomId, sessionKey, qrPayload };
}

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

export { parsePairingPayload, type ParsedPairing } from "@cadero/protocol";

// Re-export so mobile-side tooling and tests can import from one place.
export { importSessionKey };
