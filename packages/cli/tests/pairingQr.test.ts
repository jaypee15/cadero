import { describe, expect, it } from "vitest";
import QRCode from "qrcode";
import { printPairingQr, renderQr } from "../src/pairingQr.js";

const PAYLOAD = "cadero://p?r=cadero.dev&m=mach_0123456789abcdef&k=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&l=test-host&t=m";
const modules = QRCode.create(PAYLOAD, { errorCorrectionLevel: "low" }).modules;

describe("renderQr", () => {
  it("draws every module as two filled cells inside a light quiet zone", () => {
    const lines = renderQr(modules);
    expect(lines).toHaveLength(modules.size + 4);
    for (const [r, line] of lines.entries()) {
      const cells = line.replace(/\u001b\[0m$/, "").split(/(?=\u001b\[)/);
      expect(cells).toHaveLength(modules.size + 4);
      for (const [c, cell] of cells.entries()) {
        const row = r - 2;
        const col = c - 2;
        const dark = row >= 0 && row < modules.size && col >= 0 && col < modules.size && Boolean(modules.get(row, col));
        expect(cell).toBe(dark ? "\u001b[40m  " : "\u001b[107m  ");
      }
    }
  });

  it("uses no glyphs, which terminals draw with seams", () => {
    expect(renderQr(modules).join("")).not.toMatch(/[▀▄█]/);
  });
});

describe("printPairingQr", () => {
  it("prints the QR, then the payload", async () => {
    const lines: string[] = [];
    await printPairingQr((line) => lines.push(line), PAYLOAD, true);
    expect(lines[0]).toBe(renderQr(modules).join("\n"));
    expect(lines[1]).toBe(PAYLOAD);
  });

  it("never prints the QR or payload outside a terminal", async () => {
    const lines: string[] = [];
    await printPairingQr((line) => lines.push(line), PAYLOAD, false);
    expect(lines).toEqual(["Run this in a terminal to see the pairing QR code."]);
  });
});
