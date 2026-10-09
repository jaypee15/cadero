/** Terminal QR for a pairing payload; the raw payload (a manual fallback) only on an interactive TTY. */
export async function printPairingQr(out: (line: string) => void, payload: string, isTTY: boolean): Promise<void> {
  const qr = await import("qrcode");
  out(await qr.toString(payload, { type: "terminal", small: true, errorCorrectionLevel: "low" }));
  // Zero-knowledge: the raw key stays on the visible terminal; never expose
  // it to redirects or logs.
  if (isTTY) out(payload);
}
