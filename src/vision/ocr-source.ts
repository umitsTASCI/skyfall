import type { CaptureResult } from "../native/helper-client.ts";
import type { OcrEngine, OcrResult } from "./ocr.ts";

export interface OcrCaptureSource {
  capture(options?: { scale?: number }): Promise<CaptureResult>;
}

export interface OcrSourceOptions {
  maxLongSide?: number;
  initialScale?: number;
}

export interface OcrSourceHandle {
  recognizeText(options?: { timeoutMs?: number }): Promise<OcrResult>;
}

const MIN_SCALE = 0.05;
const MAX_SCALE = 1;
const DEFAULT_MAX_LONG_SIDE = 1280;
const DEFAULT_INITIAL_SCALE = 0.67;
const RESCALE_TOLERANCE = 0.15;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

// Captures a dedicated OCR-sized frame from the native helper (never written to
// disk), feeds it to the local OCR engine and keeps the capture scale near the
// requested long side so 1080p, 1440p and 4K displays behave the same.
export function createOcrSource(
  source: OcrCaptureSource,
  engine: OcrEngine,
  options: OcrSourceOptions = {},
): OcrSourceHandle {
  const maxLongSide = clamp(Math.round(options.maxLongSide ?? DEFAULT_MAX_LONG_SIDE), 320, 3840);
  let scale = clamp(options.initialScale ?? DEFAULT_INITIAL_SCALE, MIN_SCALE, MAX_SCALE);
  return {
    async recognizeText(request: { timeoutMs?: number } = {}): Promise<OcrResult> {
      const capture = await source.capture({ scale });
      if (!(capture.width > 0) || !(capture.height > 0)) {
        throw new Error("OCR capture returned an empty frame.");
      }
      const longSide = Math.max(capture.width, capture.height);
      const delta = Math.abs(longSide - maxLongSide) / maxLongSide;
      if (delta > RESCALE_TOLERANCE) {
        scale = clamp((scale * maxLongSide) / longSide, MIN_SCALE, MAX_SCALE);
      }
      return engine.recognize(
        { data: capture.data, width: capture.width, height: capture.height },
        request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs },
      );
    },
  };
}
