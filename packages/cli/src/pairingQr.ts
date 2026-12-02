/** Light modules each side; the spec minimum is 4, 2 is enough on a dark terminal. */
const QUIET_ZONE = 2;

type Modules = { size: number; get(row: number, col: number): number | boolean };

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
  out(renderQr(qr.create(payload, { errorCorrectionLevel: "low" }).modules).join("\n"));
  out(payload);
  out("(QR too big? Shrink the terminal text with Cmd/Ctrl − and it stays scannable.)");
}

/**
 * Two background-coloured spaces per module: square, and filled edge to edge.
 * Half-block glyphs (▀ ▄ █) would halve the size, but terminals draw them with
 * seams and line-spacing stripes that cameras cannot read, so none are used;
 * the font size sets how big this QR looks.
 */
export function renderQr(modules: Modules): string[] {
  const lines: string[] = [];
  for (let row = -QUIET_ZONE; row < modules.size + QUIET_ZONE; row += 1) {
    let line = "";
    for (let col = -QUIET_ZONE; col < modules.size + QUIET_ZONE; col += 1) {
      const inside = row >= 0 && row < modules.size && col >= 0 && col < modules.size;
      line += inside && modules.get(row, col) ? "\u001b[40m  " : "\u001b[107m  ";
    }
    lines.push(`${line}\u001b[0m`);
  }
  return lines;
}
