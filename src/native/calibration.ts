import type { PointerRect } from "./helper-client.ts";

// Screen-relative pointer calibration. Actions and targets use normalized
// 0-1000 coordinates on the primary display; the helper maps those onto the
// physical pixel rectangle. A small affine correction per axis (scale and
// offset in normalized units) absorbs DPI / mapping bias measured by the
// click test. The correction is tied to the display size it was measured on
// and is ignored automatically after a resolution or monitor change.

export interface PointerCorrection {
  enabled: boolean;
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
  screenWidth: number;
  screenHeight: number;
}

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface CalibrationSample {
  /** Normalized coordinate actually sent to the pointer (after correction). */
  input: NormalizedPoint;
  /** Normalized coordinate where the click really landed. */
  actual: NormalizedPoint;
}

export const DEFAULT_POINTER_CORRECTION: PointerCorrection = {
  enabled: true,
  scaleX: 1,
  scaleY: 1,
  offsetX: 0,
  offsetY: 0,
  screenWidth: 0,
  screenHeight: 0,
};

export const CALIBRATION_SCALE_MIN = 0.9;
export const CALIBRATION_SCALE_MAX = 1.1;
export const CALIBRATION_OFFSET_LIMIT = 120;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function correctionMatchesRect(correction: PointerCorrection, rect: PointerRect): boolean {
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  return (
    correction.enabled &&
    Math.round(correction.screenWidth) === width &&
    Math.round(correction.screenHeight) === height
  );
}

// Picks the next calibration target at a uniformly random spot inside the
// board. Coordinates are CSS pixels from the board's top-left corner; edge
// margin keeps the whole dot (and its ring) on the board. Injecting `random`
// makes the placement deterministic for tests.
export function pickRandomCalibrationTarget(
  boardWidth: number,
  boardHeight: number,
  edgeMargin: number,
  random: () => number = Math.random,
): { x: number; y: number } {
  const margin = Math.max(0, Number.isFinite(edgeMargin) ? edgeMargin : 0);
  const draw = (): number => {
    const value = random();
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  };
  const axis = (size: number): number => {
    const safe = Number.isFinite(size) && size > 0 ? size : 1;
    const extent = safe - margin * 2;
    if (extent <= 1) return roundTo(safe / 2, 1);
    return roundTo(margin + draw() * extent, 1);
  };
  return { x: axis(boardWidth), y: axis(boardHeight) };
}

// Picks a fresh target for the next calibration click. When `previous` is
// given, redraws until the new spot is at least `minJump` CSS pixels away so
// the replacement dot visibly appears elsewhere; after a few tries it keeps
// the last uniform draw (a very small board must still advance).
export function pickNextCalibrationTarget(
  boardWidth: number,
  boardHeight: number,
  edgeMargin: number,
  previous: { x: number; y: number } | null,
  minJump: number,
  random: () => number = Math.random,
): { x: number; y: number } {
  const jump = Number.isFinite(minJump) && minJump > 0 ? minJump : 0;
  const maxAttempts = previous && jump > 0 ? 12 : 1;
  let target = pickRandomCalibrationTarget(boardWidth, boardHeight, edgeMargin, random);
  for (let attempt = 1; attempt < maxAttempts; attempt++) {
    if (!previous || Math.hypot(target.x - previous.x, target.y - previous.y) >= jump) break;
    target = pickRandomCalibrationTarget(boardWidth, boardHeight, edgeMargin, random);
  }
  return target;
}

export function applyPointerCorrection(
  point: NormalizedPoint,
  rect: PointerRect,
  correction?: PointerCorrection | null,
): NormalizedPoint {
  const x = clamp(point.x, 0, 1000);
  const y = clamp(point.y, 0, 1000);
  if (!correction || !correctionMatchesRect(correction, rect)) return { x, y };
  const scaleX = clamp(correction.scaleX, CALIBRATION_SCALE_MIN, CALIBRATION_SCALE_MAX);
  const scaleY = clamp(correction.scaleY, CALIBRATION_SCALE_MIN, CALIBRATION_SCALE_MAX);
  const offsetX = clamp(correction.offsetX, -CALIBRATION_OFFSET_LIMIT, CALIBRATION_OFFSET_LIMIT);
  const offsetY = clamp(correction.offsetY, -CALIBRATION_OFFSET_LIMIT, CALIBRATION_OFFSET_LIMIT);
  return {
    x: clamp(x * scaleX + offsetX, 0, 1000),
    y: clamp(y * scaleY + offsetY, 0, 1000),
  };
}

// Inverse of the pointer mapping: the normalized coordinate that lands on a
// given physical pixel of the display rectangle.
export function pixelToNormalized(point: { x: number; y: number }, rect: PointerRect): NormalizedPoint {
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  return {
    x: clamp(((point.x - rect.x) / (width - 1)) * 1000, 0, 1000),
    y: clamp(((point.y - rect.y) / (height - 1)) * 1000, 0, 1000),
  };
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

interface AxisFit {
  scale: number;
  offset: number;
}

// Fits the inverse of actual = slope * input + intercept. A pure translation
// (scale 1 + mean offset) is the honest default: five clicks with a couple of
// pixels of noise can otherwise invent a bogus scale that throws the pointer
// far off target near the screen edges. A scale is trusted only when it is
// statistically strong, explains most of the translation residual, and
// survives leave-one-out prediction.
function fitAxis(pairs: Array<{ input: number; actual: number }>): AxisFit {
  const n = pairs.length;
  if (n === 0) return { scale: 1, offset: 0 };
  let meanX = 0;
  let meanY = 0;
  let meanDiff = 0;
  for (const pair of pairs) {
    meanX += pair.input;
    meanY += pair.actual;
    meanDiff += pair.actual - pair.input;
  }
  meanX /= n;
  meanY /= n;
  meanDiff /= n;
  const translation = (): AxisFit => ({
    scale: 1,
    offset: roundTo(clamp(-meanDiff, -CALIBRATION_OFFSET_LIMIT, CALIBRATION_OFFSET_LIMIT), 4),
  });
  if (n < 2) return translation();

  let variance = 0;
  let covariance = 0;
  for (const pair of pairs) {
    const dx = pair.input - meanX;
    variance += dx * dx;
    covariance += dx * (pair.actual - meanY);
  }
  if (variance <= 25) return translation();

  const slope = covariance / variance;
  const intercept = meanY - slope * meanX;
  if (
    !Number.isFinite(slope) ||
    !Number.isFinite(intercept) ||
    slope < 0.8 ||
    slope > 1.25
  ) {
    return translation();
  }

  let sse = 0;
  let shiftSse = 0;
  for (const pair of pairs) {
    const linear = pair.actual - (slope * pair.input + intercept);
    const shifted = pair.actual - pair.input - meanDiff;
    sse += linear * linear;
    shiftSse += shifted * shifted;
  }
  const deviation = slope - 1;
  if (Math.abs(deviation) < 0.0005 || sse > shiftSse * 0.25) return translation();

  // t >= 4 against the translation-only model (noise must not look like a
  // real axis scale).
  const dof = n - 2;
  if (dof > 0) {
    const mse = sse / dof;
    if (deviation * deviation * variance <= 16 * mse) return translation();
  }

  // Leave-one-out cross check: the fitted scale must predict held-out clicks
  // better than a pure shift. Extrapolating a noisy slope onto a held-out
  // cluster fails this hard.
  if (n >= 3) {
    let looAffine = 0;
    let looShift = 0;
    for (let skip = 0; skip < n; skip++) {
      let mx = 0;
      let my = 0;
      let md = 0;
      for (let index = 0; index < n; index++) {
        if (index === skip) continue;
        const pair = pairs[index]!;
        mx += pair.input;
        my += pair.actual;
        md += pair.actual - pair.input;
      }
      mx /= n - 1;
      my /= n - 1;
      md /= n - 1;
      let subVariance = 0;
      let subCovariance = 0;
      for (let index = 0; index < n; index++) {
        if (index === skip) continue;
        const pair = pairs[index]!;
        const dx = pair.input - mx;
        subVariance += dx * dx;
        subCovariance += dx * (pair.actual - my);
      }
      const held = pairs[skip]!;
      const subSlope = subVariance > 25 ? subCovariance / subVariance : 1;
      const predicted =
        Number.isFinite(subSlope) && subSlope >= 0.8 && subSlope <= 1.25
          ? subSlope * held.input + (my - subSlope * mx)
          : held.input + md;
      const predictedShift = held.input + md;
      looAffine += (held.actual - predicted) ** 2;
      looShift += (held.actual - predictedShift) ** 2;
    }
    if (!(looAffine < looShift)) return translation();
  }

  // Invert it so feeding correction(input) into the pointer lands on input.
  const rawScale = 1 / slope;
  const rawOffset = -intercept / slope;
  let scale = clamp(rawScale, CALIBRATION_SCALE_MIN, CALIBRATION_SCALE_MAX);
  let offset = clamp(rawOffset, -CALIBRATION_OFFSET_LIMIT, CALIBRATION_OFFSET_LIMIT);
  if (Math.abs(scale - 1) < 0.0005) return translation();
  if (Math.abs(offset) < 0.05) offset = 0;
  return { scale: roundTo(scale, 4), offset: roundTo(offset, 4) };
}

// Fits the correction to store from calibration clicks. `input` is the
// normalized coordinate the pointer actually received (including any previous
// correction); `actual` is where the click landed in normalized units.
export function fitPointerCorrection(
  samples: CalibrationSample[],
  screenWidth: number,
  screenHeight: number,
): PointerCorrection {
  const width = Math.max(1, Math.round(screenWidth));
  const height = Math.max(1, Math.round(screenHeight));
  const x = fitAxis(samples.map((sample) => ({ input: sample.input.x, actual: sample.actual.x })));
  const y = fitAxis(samples.map((sample) => ({ input: sample.input.y, actual: sample.actual.y })));
  return {
    enabled: true,
    scaleX: x.scale,
    scaleY: y.scale,
    offsetX: x.offset,
    offsetY: y.offset,
    screenWidth: width,
    screenHeight: height,
  };
}

export function calibrationErrorPx(
  target: NormalizedPoint,
  actual: NormalizedPoint,
  rect: PointerRect,
): number {
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const dx = ((actual.x - target.x) / 1000) * (width - 1);
  const dy = ((actual.y - target.y) / 1000) * (height - 1);
  return Math.hypot(dx, dy);
}

export function summarizeCalibrationErrors(
  samples: Array<{ target: NormalizedPoint; actual: NormalizedPoint }>,
  rect: PointerRect,
): { meanPx: number; maxPx: number } {
  if (samples.length === 0) return { meanPx: 0, maxPx: 0 };
  const errors = samples.map((sample) => calibrationErrorPx(sample.target, sample.actual, rect));
  const mean = errors.reduce((sum, error) => sum + error, 0) / errors.length;
  return {
    meanPx: Math.round(mean * 10) / 10,
    maxPx: Math.round(Math.max(...errors) * 10) / 10,
  };
}

// Deterministic Mulberry32 PRNG for reproducible randomized calibration suites.
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface StratifiedCalibrationTarget {
  x: number;
  y: number;
  zone: string;
  sizePx: number;
}

const SPATIAL_ZONES: Array<{ name: string; col: number; row: number }> = [
  { name: "top-left", col: 0, row: 0 },
  { name: "top", col: 1, row: 0 },
  { name: "top-right", col: 2, row: 0 },
  { name: "left", col: 0, row: 1 },
  { name: "center", col: 1, row: 1 },
  { name: "right", col: 2, row: 1 },
  { name: "bottom-left", col: 0, row: 2 },
  { name: "bottom", col: 1, row: 2 },
  { name: "bottom-right", col: 2, row: 2 },
];

export function generateStratifiedCalibrationTargets(
  boardWidth: number,
  boardHeight: number,
  edgeMargin: number,
  count: number,
  minJump: number,
  random: () => number = Math.random,
  sizePx = 18,
): StratifiedCalibrationTarget[] {
  const safeCount = Math.max(0, Math.floor(count));
  if (safeCount === 0) return [];
  const safeW = Number.isFinite(boardWidth) && boardWidth > 0 ? boardWidth : 1;
  const safeH = Number.isFinite(boardHeight) && boardHeight > 0 ? boardHeight : 1;
  const marginX = Math.min(Math.max(0, edgeMargin), Math.max(0, (safeW - 2) / 2));
  const marginY = Math.min(Math.max(0, edgeMargin), Math.max(0, (safeH - 2) / 2));
  const innerW = Math.max(1, safeW - marginX * 2);
  const innerH = Math.max(1, safeH - marginY * 2);
  const jump = Number.isFinite(minJump) && minJump > 0 ? minJump : 0;
  const draw = (): number => {
    const v = random();
    return Number.isFinite(v) ? Math.min(0.999999, Math.max(0, v)) : 0;
  };

  // Build shuffled 9-zone schedule plus extra random zones when count > 9.
  const zones: Array<{ name: string; col: number; row: number }> = [];
  const base = [...SPATIAL_ZONES];
  for (let i = base.length - 1; i > 0; i--) {
    const j = Math.floor(draw() * (i + 1));
    const tmp = base[i]!;
    base[i] = base[j]!;
    base[j] = tmp;
  }
  while (zones.length < safeCount) {
    if (zones.length < base.length) {
      zones.push(base[zones.length]!);
    } else {
      zones.push(SPATIAL_ZONES[Math.floor(draw() * SPATIAL_ZONES.length)]!);
    }
  }

  const out: StratifiedCalibrationTarget[] = [];
  for (let i = 0; i < safeCount; i++) {
    const zone = zones[i]!;
    const cellW = innerW / 3;
    const cellH = innerH / 3;
    const minX = marginX + zone.col * cellW;
    const minY = marginY + zone.row * cellH;
    const prev = out.length > 0 ? out[out.length - 1]! : null;
    let chosenX = roundTo(minX + draw() * cellW, 1);
    let chosenY = roundTo(minY + draw() * cellH, 1);
    if (prev && jump > 0) {
      for (let attempt = 1; attempt < 12; attempt++) {
        if (Math.hypot(chosenX - prev.x, chosenY - prev.y) >= jump) break;
        chosenX = roundTo(minX + draw() * cellW, 1);
        chosenY = roundTo(minY + draw() * cellH, 1);
      }
      // If zone itself is close to prev, allow one fallback uniform draw across full board.
      if (Math.hypot(chosenX - prev.x, chosenY - prev.y) < jump) {
        const fbX = roundTo(marginX + draw() * innerW, 1);
        const fbY = roundTo(marginY + draw() * innerH, 1);
        if (Math.hypot(fbX - prev.x, fbY - prev.y) >= jump) {
          chosenX = fbX;
          chosenY = fbY;
        }
      }
    }
    out.push({
      x: clamp(chosenX, marginX, safeW - marginX),
      y: clamp(chosenY, marginY, safeH - marginY),
      zone: zone.name,
      sizePx,
    });
  }
  return out;
}

export function summarizeCalibrationStats(
  samples: Array<{ target: NormalizedPoint; actual: NormalizedPoint }>,
  rect: PointerRect,
): { meanPx: number; maxPx: number; p95Px: number; minPx: number } {
  if (samples.length === 0) return { meanPx: 0, maxPx: 0, p95Px: 0, minPx: 0 };
  const errors = samples
    .map((sample) => calibrationErrorPx(sample.target, sample.actual, rect))
    .sort((a, b) => a - b);
  const sum = errors.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(errors.length - 1, Math.max(0, Math.ceil(errors.length * 0.95) - 1));
  return {
    meanPx: roundTo(sum / errors.length, 2),
    maxPx: roundTo(errors[errors.length - 1]!, 2),
    p95Px: roundTo(errors[p95Idx]!, 2),
    minPx: roundTo(errors[0]!, 2),
  };
}
