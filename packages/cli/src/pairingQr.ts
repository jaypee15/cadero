/**
 * The QR and the raw payload carry the machine key: show them only on an
 * interactive terminal, never in a pipe or a log file.
 */
export async function printPairingQr(out: (line: string) => void, payload: string, isTTY: boolean): Promise<void> {
  if (!isTTY) {
    out("Run this in a terminal to see the pairing QR code.");
    return;
  }
  const qr = await import("qrcode");
  out(await qr.toString(payload, { type: "terminal", small: true, errorCorrectionLevel: "low" }));
  out(payload);
}
