/** Light modules each side; the spec minimum is 4, 2 is enough on a dark terminal. */
const QUIET_ZONE = 2;
/** Lines printed after the QR (payload + "Scan with…"): keep them on screen too. */
const TRAILING_LINES = 3;

export interface TerminalSize {
  columns?: number;
  rows?: number;
}

/**
 * The QR and the raw payload carry the machine key: show them only on an
 * interactive terminal, never in a pipe or a log file.
 */
export async function printPairingQr(
  out: (line: string) => void,
  payload: string,
  isTTY: boolean,
  size: TerminalSize = { columns: process.stdout.columns, rows: process.stdout.rows },
): Promise<void> {
  if (!isTTY) {
    out("Run this in a terminal to see the pairing QR code.");
    return;
  }
  const qr = await import("qrcode");
  const full = renderFullSizeQr(qr.create(payload, { errorCorrectionLevel: "low" }).modules);
  if (fits(full, size)) {
    out(full.join("\n"));
  } else {
    // Half-block glyphs pack two rows per line but leave gaps in terminals
    // with extra line spacing, so they are the fallback, not the default.
    out(await qr.toString(payload, { type: "terminal", small: true, errorCorrectionLevel: "low" }));
    out("(Enlarge this window and run `cadero pair` again for a bigger, easier-to-scan QR.)");
  }
  out(payload);
}

/**
 * Two background-coloured spaces per module: each cell is filled edge to edge,
 * so line spacing and fonts cannot break the pattern up as glyphs can.
 */
export function renderFullSizeQr(modules: { size: number; get(row: number, col: number): number | boolean }): string[] {
  const light = "\u001b[107m  ";
  const dark = "\u001b[40m  ";
  const lines: string[] = [];
  for (let row = -QUIET_ZONE; row < modules.size + QUIET_ZONE; row += 1) {
    let line = "";
    for (let col = -QUIET_ZONE; col < modules.size + QUIET_ZONE; col += 1) {
      const inside = row >= 0 && row < modules.size && col >= 0 && col < modules.size;
      line += inside && modules.get(row, col) ? dark : light;
    }
    lines.push(`${line}\u001b[0m`);
  }
  return lines;
}

function fits(lines: string[], size: TerminalSize): boolean {
  // Unknown size (some terminals don't report it): the compact QR always fits.
  if (!size.columns || !size.rows) return false;
  // Square: as many modules wide as lines tall, two columns each.
  return lines.length * 2 <= size.columns && lines.length + TRAILING_LINES <= size.rows;
}
