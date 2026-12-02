/** Light modules each side; the spec minimum is 4, 2 is enough on a dark terminal. */
const QUIET_ZONE = 2;

const BLACK = 30;
const WHITE = 97;

type Modules = { size: number; get(row: number, col: number): number | boolean };

/**
 * The QR and the raw payload carry the machine key: show them only on an
 * interactive terminal, never in a pipe or a log file.
 */
export async function printPairingQr(
  out: (line: string) => void,
  payload: string,
  isTTY: boolean,
  opts: { large?: boolean } = {},
): Promise<void> {
  if (!isTTY) {
    out("Run this in a terminal to see the pairing QR code.");
    return;
  }
  const qr = await import("qrcode");
  const modules = qr.create(payload, { errorCorrectionLevel: "low" }).modules;
  out((opts.large ? renderFullSizeQr(modules) : renderCompactQr(modules)).join("\n"));
  out(payload);
}

/** True when the module at (row, col), quiet zone included, is dark. */
function darkAt(modules: Modules, row: number, col: number): boolean {
  const inside = row >= 0 && row < modules.size && col >= 0 && col < modules.size;
  return inside && Boolean(modules.get(row, col));
}

/**
 * Two QR rows per line: "▀" draws the top module in the foreground colour and
 * the cell background is the bottom module. Both colours are always set, so
 * where a terminal's line spacing leaves the glyph short, the gap shows the
 * background, never the terminal's own colour: solid areas cannot stripe.
 */
export function renderCompactQr(modules: Modules): string[] {
  const lines: string[] = [];
  for (let row = -QUIET_ZONE; row < modules.size + QUIET_ZONE; row += 2) {
    let line = "";
    for (let col = -QUIET_ZONE; col < modules.size + QUIET_ZONE; col += 1) {
      const top = darkAt(modules, row, col) ? BLACK : WHITE;
      // An odd row count leaves the last line's bottom half in the quiet zone.
      const bottom = darkAt(modules, row + 1, col) ? BLACK : WHITE;
      line += `\u001b[${top};${bottom + 10}m▀`;
    }
    lines.push(`${line}\u001b[0m`);
  }
  return lines;
}

/**
 * Two background-coloured spaces per module: each cell is filled edge to edge,
 * so line spacing and fonts cannot break the pattern up as glyphs can.
 */
export function renderFullSizeQr(modules: Modules): string[] {
  const lines: string[] = [];
  for (let row = -QUIET_ZONE; row < modules.size + QUIET_ZONE; row += 1) {
    let line = "";
    for (let col = -QUIET_ZONE; col < modules.size + QUIET_ZONE; col += 1) {
      line += `\u001b[${(darkAt(modules, row, col) ? BLACK : WHITE) + 10}m  `;
    }
    lines.push(`${line}\u001b[0m`);
  }
  return lines;
}
