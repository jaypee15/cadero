import { describe, expect, it } from "vitest";
import QRCode from "qrcode";
import { printPairingQr, renderFullSizeQr } from "../src/pairingQr.js";

const PAYLOAD = "cadero://p?r=cadero.dev&m=mach_0123456789abcdef&k=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&l=test-host&t=m";
const DARK = "\u001b[40m  ";
const LIGHT = "\u001b[107m  ";

async function print(size: { columns?: number; rows?: number }, isTTY = true): Promise<string[]> {
  const lines: string[] = [];
  await printPairingQr((line) => lines.push(line), PAYLOAD, isTTY, size);
  return lines;
}

describe("renderFullSizeQr", () => {
  it("draws every module as two filled cells inside a light quiet zone", () => {
    const modules = QRCode.create(PAYLOAD, { errorCorrectionLevel: "low" }).modules;
    const lines = renderFullSizeQr(modules);
    expect(lines).toHaveLength(modules.size + 4);
    for (const [r, line] of lines.entries()) {
      const cells = line.replace(/\u001b\[0m$/, "").split(/(?=\u001b\[)/);
      expect(cells).toHaveLength(modules.size + 4);
      for (const [c, cell] of cells.entries()) {
        const row = r - 2;
        const col = c - 2;
        const inside = row >= 0 && row < modules.size && col >= 0 && col < modules.size;
        expect(cell).toBe(inside && modules.get(row, col) ? DARK : LIGHT);
      }
    }
  });
});

describe("printPairingQr", () => {
  it("prints the full-size QR when the terminal is big enough", async () => {
    const lines = await print({ columns: 200, rows: 80 });
    expect(lines[0]).toContain(DARK);
    expect(lines[0]).not.toMatch(/[▀▄█]/);
    expect(lines.at(-1)).toBe(PAYLOAD);
  });

  it("falls back to the compact QR with a hint when the terminal is too small", async () => {
    const lines = await print({ columns: 80, rows: 24 });
    expect(lines[0]).toMatch(/[▀▄█]/);
    expect(lines.join("\n")).toContain("Enlarge this window");
    expect(lines.at(-1)).toBe(PAYLOAD);
  });

  it("falls back to the compact QR when the terminal size is unknown", async () => {
    const lines = await print({});
    expect(lines[0]).toMatch(/[▀▄█]/);
  });

  it("never prints the QR or payload outside a terminal", async () => {
    const lines = await print({ columns: 200, rows: 80 }, false);
    expect(lines).toEqual(["Run this in a terminal to see the pairing QR code."]);
  });
});
