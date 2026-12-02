import { readQrText } from "./scanQr";

export interface CameraScanner {
  /** onText gets every QR text seen; returning true stops the scan. */
  start(onText: (text: string) => boolean): Promise<void>;
  stop(): void;
}

/** Pause between scans; each scan starts only after the last one finished. */
const SCAN_INTERVAL_MS = 150;

interface NativeDetector {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue: string }>>;
}

/**
 * The platform's QR detector (Chrome on Android, among others) is far
 * better than jsQR at small or slightly blurred codes; Safari has none.
 */
async function nativeDetector(): Promise<NativeDetector | undefined> {
  const Ctor = (globalThis as { BarcodeDetector?: { new (o: { formats: string[] }): NativeDetector; getSupportedFormats?(): Promise<string[]> } }).BarcodeDetector;
  if (!Ctor) return undefined;
  try {
    const formats = (await Ctor.getSupportedFormats?.()) ?? [];
    return formats.includes("qr_code") ? new Ctor({ formats: ["qr_code"] }) : undefined;
  } catch {
    return undefined;
  }
}

export function createCameraScanner(video: HTMLVideoElement): CameraScanner {
  let stream: MediaStream | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  return {
    async start(onText) {
      stopped = false;
      // Without a size the browser picks 640x480, where each module of a
      // terminal QR is a few blurry pixels: ask for the camera's full HD.
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } },
      });
      const [track] = stream.getVideoTracks();
      // Keep refocusing as the phone moves toward the screen, where supported.
      await track
        ?.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] })
        .catch(() => undefined);
      video.srcObject = stream;
      await video.play();
      const detector = await nativeDetector();

      const scan = async (): Promise<boolean> => {
        if (video.videoWidth === 0) return false;
        if (detector) {
          const codes = await detector.detect(video).catch(() => []);
          return codes.some((code) => onText(code.rawValue));
        }
        if (!ctx) return false;
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0);
        const text = readQrText(ctx.getImageData(0, 0, canvas.width, canvas.height));
        return text !== null && onText(text);
      };
      const loop = async (): Promise<void> => {
        if (stopped) return;
        if (await scan()) return;
        if (!stopped) timer = setTimeout(() => void loop(), SCAN_INTERVAL_MS);
      };
      void loop();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      stream?.getTracks().forEach((track) => track.stop());
      stream = undefined;
    },
  };
}
