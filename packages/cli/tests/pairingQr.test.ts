import { describe, expect, it } from "vitest";
import QRCode from "qrcode";
import { printPairingQr, renderCompactQr, renderFullSizeQr } from "../src/pairingQr.js";

const PAYLOAD = "cadero://p?r=cadero.dev&m=mach_0123456789abcdef&k=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&l=test-host&t=m";
const modules = QRCode.create(PAYLOAD, { errorCorrectionLevel: "low" }).modules;

/** Dark/light per module from the source matrix, quiet zone (2) included. */
function expected(row: number, col: number): boolean {
  const r = row - 2;
  const c = col - 2;
  return r >= 0 && r < modules.size && c >= 0 && c < modules.size && Boolean(modules.get(r, c));
}

function cellsOf(line: string): string[] {
  return line.replace(/\u001b\[0m$/, "").split(/(?=\u001b\[)/);
}

async function print(opts: { large?: boolean }, isTTY = true): Promise<string[]> {
  const lines: string[] = [];
  await printPairingQr((line) => lines.push(line), PAYLOAD, isTTY, opts);
  return lines;
}

describe("renderCompactQr", () => {
  it("packs two module rows per line with both colours set on every cell", () => {
    const span = modules.size + 4;
    const lines = renderCompactQr(modules);
    expect(lines).toHaveLength(Math.ceil(span / 2));
    for (const [l, line] of lines.entries()) {
      const cells = cellsOf(line);
      expect(cells).toHaveLength(span);
      for (const [c, cell] of cells.entries()) {
        const top = expected(l * 2, c) ? 30 : 97;
        const bottom = expected(l * 2 + 1, c) ? 40 : 107;
        expect(cell).toBe(`\u001b[${top};${bottom}m▀`);
      }
    }
  });
});

describe("renderFullSizeQr", () => {
  it("draws every module as two filled cells inside a light quiet zone", () => {
    const lines = renderFullSizeQr(modules);
    expect(lines).toHaveLength(modules.size + 4);
    for (const [r, line] of lines.entries()) {
      const cells = cellsOf(line);
      expect(cells).toHaveLength(modules.size + 4);
      for (const [c, cell] of cells.entries()) {
        expect(cell).toBe(expected(r, c) ? "\u001b[40m  " : "\u001b[107m  ");
      }
    }
  });
});

describe("printPairingQr", () => {
  it("prints the compact QR by default, then the payload", async () => {
    const lines = await print({});
    expect(lines[0]).toBe(renderCompactQr(modules).join("\n"));
    expect(lines.at(-1)).toBe(PAYLOAD);
  });

  it("prints the full-size QR when asked", async () => {
    const lines = await print({ large: true });
    expect(lines[0]).toBe(renderFullSizeQr(modules).join("\n"));
    expect(lines.at(-1)).toBe(PAYLOAD);
  });

  it("never prints the QR or payload outside a terminal", async () => {
    const lines = await print({ large: true }, false);
    expect(lines).toEqual(["Run this in a terminal to see the pairing QR code."]);
  });
});
