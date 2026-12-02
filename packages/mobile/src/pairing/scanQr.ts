import * as jsQRns from "jsqr";
import { parsePairingPayload, type ParsedPairing } from "@cadero/protocol";

type JsQR = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options?: { inversionAttempts?: "dontInvert" | "onlyInvert" | "attemptBoth" | "invertFirst" },
) => { data: string } | null;

const jsQR: JsQR =
  (jsQRns as unknown as { default?: JsQR }).default ??
  (jsQRns as unknown as JsQR);

/** The text of the QR in the frame, or null when none is readable. */
export function readQrText(imageData: ImageData): string | null {
  const result = jsQR(imageData.data, imageData.width, imageData.height);
  return result?.data ? result.data : null;
}

export function decodeQrFromImageData(imageData: ImageData): ParsedPairing {
  const text = readQrText(imageData);
  if (!text) {
    throw new Error("no QR code found");
  }
  return parsePairingPayload(text);
}
