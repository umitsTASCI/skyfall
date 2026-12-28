import type {
  PointerButtonName,
  PointerButtons,
  PointerRect,
  PointerStateResult,
} from "./helper-client.ts";
import {
  applyPointerCorrection,
  type PointerCorrection,
} from "./calibration.ts";
import type { PointSpace, ScrollUnit, StrokeCurve } from "../protocol/actions.ts";

// Skyfall Pointer: a TS orchestration layer over the helper's physical-pixel
// pointer primitives. It borrows the real OS pointer for clicks and restores
// the user's cursor afterwards, moves along an eased trajectory, yields the
// pointer immediately when the user takes over, and keeps scroll events spaced
// so Chromium's double-scroll guard cannot drop a legitimate second notch.

export type PointerErrorCode =
  | "pointer_unavailable"
  | "user_takeover"
  | "pointer_cancelled"
  | "pointer_failed";

export class PointerError extends Error {
  readonly code: PointerErrorCode;

  constructor(code: PointerErrorCode, message: string) {
    super(message);
    this.name = "PointerError";
    this.code = code;
  }
}

export interface PointerClient {
  request<T>(cmd: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

export interface SkyfallPointerOptions {
  smoothMove?: boolean;
  moveDurationMs?: number;
  slowMode?: boolean;
  slowFactor?: number;
  /** Natural human curved motion (minimum-jerk + Bezier arc + settle/hold). */
  humanized?: boolean;
  /** Speed preset: fast (0.45x), human (1.0x), slow (2.2x). */
  speedProfile?: "fast" | "human" | "slow";
  calibration?: PointerCorrection | null;
  restoreCursor?: boolean;
  guardUserDrag?: boolean;
  takeoverDistancePx?: number;
  wheelRestMs?: number;
  /** High-resolution sub-notch wheel pulses for exact vertical/horizontal distances. */
  precisionScroll?: boolean;
  /** Vertical scroll multiplier (0.2x - 3.0x). */
  scrollSensitivity?: number;
  /** Horizontal scroll multiplier (0.2x - 3.0x). */
  horizontalScrollSensitivity?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * True while the helper holds the OS mouse lock. Physical mouse input is
   * then swallowed by the helper, so Skyfall's own input checks stay out of
   * the way and a missed target is a hard pointer failure, not a user yield.
   */
  isUserInputLocked?: () => boolean;
  /**
   * Notified right before/after Skyfall presses a mouse button so the desktop
   * ring cursor flashes blue even while physical input is locked.
   */
  onPressChange?: (pressed: boolean) => void;
}

export interface PointerPoint {
  x: number;
  y: number;
}

export interface PointerClickOptions {
  modifiers?: string[];
  holdMs?: number;
  settleMs?: number;
  clickHoldMs?: number;
  /** "px" treats the point as physical primary-display pixels, not 0-1000. */
  space?: PointSpace;
}

export interface PointerDragOptions {
  button?: "left" | "right" | "middle";
  modifiers?: string[];
  holdMs?: number;
  settleMs?: number;
  waypoints?: PointerPoint[];
  /** Applies to from/to/waypoints. */
  space?: PointSpace;
}

export interface PointerStrokeOptions {
  /** Applies to every point. Defaults to normalized 0-1000. */
  space?: PointSpace;
  /** smooth = Catmull-Rom spline through points, linear = dense polyline, raw = exact points. */
  curve?: StrokeCurve;
  durationMs?: number;
  button?: "left" | "right" | "middle";
  modifiers?: string[];
  holdMs?: number;
  settleMs?: number;
  signal?: AbortSignal;
}

export interface PointerStrokeResult {
  points: number;
  durationMs: number;
  lengthPx: number;
}

export interface PointerScrollOptions {
  unit?: ScrollUnit;
  modifiers?: string[];
  space?: PointSpace;
}

export type AnyPointerButton = PointerButtonName | "x1" | "x2";

export interface MoveOptions {
  durationMs?: number;
  signal?: AbortSignal;
  /** Drag trajectories already hold our own button; skip the user-drag guard. */
  allowPressed?: boolean;
  /** "px" treats the point as physical primary-display pixels, not 0-1000. */
  space?: PointSpace;
}

interface PointerMoveResult {
  moved: boolean;
  x: number;
  y: number;
}

const DEFAULT_OPTIONS: Required<
  Omit<SkyfallPointerOptions, "sleep" | "calibration" | "isUserInputLocked" | "onPressChange">
> = {
  smoothMove: true,
  moveDurationMs: 180,
  slowMode: false,
  slowFactor: 3,
  humanized: true,
  speedProfile: "human",
  restoreCursor: true,
  guardUserDrag: true,
  takeoverDistancePx: 200,
  wheelRestMs: 100,
  precisionScroll: true,
  scrollSensitivity: 1,
  horizontalScrollSensitivity: 1,
};

const SCROLL_UNIT_DELTA: Record<ScrollUnit, number> = {
  pixels: 1.2,
  lines: 40,
  notches: 120,
  pages: 720,
};

export function computeScrollDelta(
  amount: number,
  unit: ScrollUnit = "notches",
  sensitivity = 1,
): number {
  const clampedAmount = Number.isFinite(amount)
    ? Math.max(0.1, Math.min(10000, amount))
    : 1;
  const clampedSens = Number.isFinite(sensitivity)
    ? Math.max(0.2, Math.min(3, sensitivity))
    : 1;
  const factor = SCROLL_UNIT_DELTA[unit] ?? SCROLL_UNIT_DELTA.notches;
  return Math.max(10, Math.min(120000, Math.round(clampedAmount * factor * clampedSens)));
}

const MAX_MOVE_DURATION_MS = 10000;
const MAX_STROKE_DURATION_MS = 120000;

const UNAVAILABLE_HELPER_CODES = new Set([
  "unknown_command",
  "helper_not_running",
  "helper_stopped",
  "helper_timeout",
  "helper_start_failed",
  "helper_write_failed",
]);

export function easeInOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped < 0.5
    ? 4 * clamped * clamped * clamped
    : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}

export function clampNormalized(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1000, value));
}

// Normalized 0-1000 coordinates map to the primary display's physical pixel
// rectangle returned by the DPI-aware helper. 1000 lands on the last pixel.
export function normalizedToPixel(point: PointerPoint, rect: PointerRect): PointerPoint {
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  return {
    x: Math.round(rect.x + (clampNormalized(point.x) / 1000) * (width - 1)),
    y: Math.round(rect.y + (clampNormalized(point.y) / 1000) * (height - 1)),
  };
}

// Converts one action point to physical pixels. "px" points bypass normalized
// scaling and calibration (they already name exact screen pixels) and clamp to
// the primary display rectangle.
export function pointToPixel(
  point: PointerPoint,
  rect: PointerRect,
  calibration: PointerCorrection | null,
  space: PointSpace | undefined,
): PointerPoint {
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const left = Math.round(rect.x);
  const top = Math.round(rect.y);
  if (space === "px") {
    const rawX = Number.isFinite(point.x) ? Math.round(point.x) : left;
    const rawY = Number.isFinite(point.y) ? Math.round(point.y) : top;
    return {
      x: Math.max(left, Math.min(left + width - 1, rawX)),
      y: Math.max(top, Math.min(top + height - 1, rawY)),
    };
  }
  return normalizedToPixel(applyPointerCorrection(point, rect, calibration), rect);
}

function catmullRom(
  p0: PointerPoint,
  p1: PointerPoint,
  p2: PointerPoint,
  p3: PointerPoint,
  t: number,
): PointerPoint {
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x:
      0.5 *
      (2 * p1.x +
        (-p0.x + p2.x) * t +
        (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
        (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
    y:
      0.5 *
      (2 * p1.y +
        (-p0.y + p2.y) * t +
        (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
        (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
  };
}

// Expands stroke control points into deduplicated integer pixel samples.
// smooth follows a Catmull-Rom spline through every point, linear subdivides
// each straight segment, raw keeps the exact supplied points.
export function densifyStroke(
  points: readonly PointerPoint[],
  curve: StrokeCurve,
  stepPx: number,
  maxStepsPerSegment = 512,
): PointerPoint[] {
  if (points.length === 0) return [];
  const step = Math.max(0.25, stepPx);
  const output: PointerPoint[] = [];
  const push = (x: number, y: number) => {
    const px = { x: Math.round(x), y: Math.round(y) };
    const last = output[output.length - 1];
    if (!last || last.x !== px.x || last.y !== px.y) output.push(px);
  };
  if (curve === "raw") {
    for (const point of points) push(point.x, point.y);
    return output;
  }
  const lastIndex = points.length - 1;
  const first = points[0]!;
  push(first.x, first.y);
  for (let i = 0; i < lastIndex; i++) {
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    if (curve === "smooth") {
      const p0 = points[Math.max(0, i - 1)]!;
      const p3 = points[Math.min(lastIndex, i + 2)]!;
      const est = distance(p0, p1) + distance(p1, p2) + distance(p2, p3);
      const steps = Math.max(2, Math.min(maxStepsPerSegment, Math.ceil(est / step)));
      for (let k = 1; k <= steps; k++) {
        const sample = catmullRom(p0, p1, p2, p3, k / steps);
        if (k === steps) push(p2.x, p2.y);
        else push(sample.x, sample.y);
      }
    } else {
      const len = distance(p1, p2);
      const steps = Math.max(1, Math.min(maxStepsPerSegment, Math.ceil(len / step)));
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        if (k === steps) push(p2.x, p2.y);
        else push(p1.x + (p2.x - p1.x) * t, p1.y + (p2.y - p1.y) * t);
      }
    }
  }
  return output;
}

export function strokePathLength(points: readonly PointerPoint[], curve: StrokeCurve): number {
  if (points.length < 2) return 0;
  const dense = densifyStroke(points, curve, 4, 64);
  let total = 0;
  for (let i = 1; i < dense.length; i++) total += distance(dense[i - 1]!, dense[i]!);
  return total;
}

export function trajectoryPoints(
  from: PointerPoint,
  to: PointerPoint,
  steps: number,
): PointerPoint[] {
  const count = Math.max(1, Math.round(steps));
  const points: PointerPoint[] = [];
  for (let step = 1; step <= count; step++) {
    const eased = easeInOutCubic(step / count);
    points.push({
      x: Math.round(from.x + (to.x - from.x) * eased),
      y: Math.round(from.y + (to.y - from.y) * eased),
    });
  }
  // The final point must land exactly on target regardless of rounding.
  points[points.length - 1] = { x: Math.round(to.x), y: Math.round(to.y) };
  return points;
}

function distance(a: PointerPoint, b: PointerPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export class SkyfallPointer {
  private readonly client: PointerClient;
  private readonly options: Required<
    Omit<SkyfallPointerOptions, "sleep" | "calibration" | "isUserInputLocked" | "onPressChange">
  > & {
    calibration: PointerCorrection | null;
  };
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly isUserInputLocked: () => boolean;
  private readonly onPressChange: ((pressed: boolean) => void) | undefined;
  private nativeSmoothSupported: boolean | null = null;

  constructor(client: PointerClient, options: SkyfallPointerOptions = {}) {
    this.client = client;
    this.isUserInputLocked = options.isUserInputLocked ?? (() => false);
    this.onPressChange = options.onPressChange;
    this.options = {
      smoothMove: options.smoothMove ?? DEFAULT_OPTIONS.smoothMove,
      moveDurationMs: Math.max(20, Math.min(3000, options.moveDurationMs ?? DEFAULT_OPTIONS.moveDurationMs)),
      slowMode: options.slowMode ?? DEFAULT_OPTIONS.slowMode,
      slowFactor: Math.max(1, Math.min(10, options.slowFactor ?? DEFAULT_OPTIONS.slowFactor)),
      humanized: options.humanized ?? true,
      speedProfile: options.speedProfile ?? "human",
      calibration: options.calibration ?? null,
      restoreCursor: options.restoreCursor ?? DEFAULT_OPTIONS.restoreCursor,
      guardUserDrag: options.guardUserDrag ?? DEFAULT_OPTIONS.guardUserDrag,
      takeoverDistancePx: Math.max(
        20,
        Math.min(2000, options.takeoverDistancePx ?? DEFAULT_OPTIONS.takeoverDistancePx),
      ),
      wheelRestMs: Math.max(0, Math.min(2000, options.wheelRestMs ?? DEFAULT_OPTIONS.wheelRestMs)),
      precisionScroll: options.precisionScroll ?? DEFAULT_OPTIONS.precisionScroll,
      scrollSensitivity: Math.max(0.2, Math.min(3, options.scrollSensitivity ?? DEFAULT_OPTIONS.scrollSensitivity)),
      horizontalScrollSensitivity: Math.max(
        0.2,
        Math.min(3, options.horizontalScrollSensitivity ?? DEFAULT_OPTIONS.horizontalScrollSensitivity),
      ),
    };
    this.sleep =
      options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  async state(): Promise<PointerStateResult> {
    return this.call<PointerStateResult>("pointer_state", undefined, 3000);
  }

  async isAvailable(): Promise<boolean> {
    try {
      const state = await this.state();
      return (
        typeof state?.x === "number" &&
        typeof state?.y === "number" &&
        typeof state?.primary?.width === "number" &&
        typeof state?.primary?.height === "number"
      );
    } catch {
      return false;
    }
  }

  async pressing(): Promise<PointerButtons> {
    const buttons = await this.call<PointerButtons>("pointer_pressing", undefined, 2000);
    return {
      left: buttons?.left === true,
      right: buttons?.right === true,
      middle: buttons?.middle === true,
      any: buttons?.any === true,
    };
  }

  async releaseAll(): Promise<void> {
    await this.call("pointer_release_all", undefined, 3000);
  }

  async moveTo(point: PointerPoint, options: MoveOptions = {}): Promise<PointerPoint> {
    const initial = await this.state();
    this.assertState(initial);
    const target = pointToPixel(point, initial.primary, this.options.calibration, options.space);
    const signal = options.signal;
    if (signal?.aborted) throw new PointerError("pointer_cancelled", "Pointer action cancelled.");

    const requested =
      options.durationMs !== undefined
        ? Math.max(0, Math.min(MAX_MOVE_DURATION_MS, options.durationMs))
        : this.options.moveDurationMs;
    const duration = this.stretched(requested);
    const canSmooth = this.options.smoothMove && duration > 0 && initial.dryRun !== true;
    const distanceToTarget = distance(initial, target);

    // Single-IPC native smooth humanized motion (~250 Hz Bezier + minimum-jerk).
    if (canSmooth && this.nativeSmoothSupported !== false && distanceToTarget >= 3 && !options.allowPressed) {
      await this.assertNotUserDragging(initial);
      try {
        const res = await this.call<PointerMoveResult>(
          "pointer_move_smooth",
          {
            x: target.x,
            y: target.y,
            durationMs: duration,
            humanized: this.options.humanized,
          },
          Math.max(4000, duration + 3000),
        );
        this.nativeSmoothSupported = true;
        if (typeof res?.x === "number" && typeof res?.y === "number") {
          return { x: res.x, y: res.y };
        }
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        if (code === "unknown_command" || code === "invalid_action" || code === "pointer_unavailable") {
          this.nativeSmoothSupported = false;
        } else {
          throw error;
        }
      }
    }

    if (!canSmooth || distanceToTarget < 3) {
      if (!options.allowPressed) await this.assertNotUserDragging(initial);
      const moved = await this.moveRaw(target.x, target.y);
      return { x: moved.x, y: moved.y };
    }

    if (!options.allowPressed) await this.assertNotUserDragging(initial);
    const maxSteps = this.options.slowMode ? 96 : 48;
    const steps = Math.max(4, Math.min(maxSteps, Math.round(duration / 12)));
    const points = trajectoryPoints({ x: initial.x, y: initial.y }, target, steps);
    const stepDelay = Math.max(1, Math.round(duration / steps));
    let last: PointerPoint = { x: initial.x, y: initial.y };
    for (let index = 0; index < points.length; index++) {
      if (signal?.aborted) throw new PointerError("pointer_cancelled", "Pointer action cancelled.");
      if (!options.allowPressed && this.options.guardUserDrag && !this.inputLocked() && index > 0 && index % 4 === 0) {
        const buttons = await this.pressing();
        if (buttons.any) {
          throw new PointerError("user_takeover", "User input detected; Skyfall yielded the pointer.");
        }
      }
      const wanted = points[index]!;
      const moved = await this.moveRaw(wanted.x, wanted.y);
      const actual = { x: moved.x, y: moved.y };
      // If the real cursor did not end up where we put it (another input
      // device or the user moved it), hand control back instead of fighting.
      // While the helper holds the OS mouse lock no user input can do that, so
      // a mismatch is a real pointer failure and must not be mistaken for a
      // user takeover.
      if (distance(actual, wanted) > this.options.takeoverDistancePx) {
        if (this.inputLocked()) {
          throw new PointerError("pointer_failed", "Pointer did not follow the locked target.");
        }
        throw new PointerError("user_takeover", "User moved the pointer; Skyfall yielded control.");
      }
      last = actual;
      if (index < points.length - 1) await this.sleep(stepDelay);
    }
    return last;
  }

  // Performs the click and returns the physical pixel the pointer actually
  // reached before pressing, even when the borrowed cursor is restored after.
  async click(
    point: PointerPoint,
    button: AnyPointerButton = "left",
    count = 1,
    extra: PointerClickOptions = {},
  ): Promise<PointerPoint> {
    const clicks = count >= 3 ? 3 : count === 2 ? 2 : 1;
    const borrow = this.options.restoreCursor;
    let origin: PointerStateResult | null = null;
    if (borrow) {
      origin = await this.state();
      this.assertState(origin);
      await this.assertNotUserDragging(origin);
    }
    let restore = borrow;
    let landing: PointerPoint = { x: point.x, y: point.y };
    try {
      const hasExtra =
        Boolean(extra.modifiers && extra.modifiers.length > 0) ||
        (extra.holdMs !== undefined && extra.holdMs > 0) ||
        button === "x1" ||
        button === "x2";
      // Fast single-IPC native humanized click path.
      if (this.nativeSmoothSupported !== false && this.options.smoothMove) {
        const st = origin ?? (await this.state());
        this.assertState(st);
        if (st.dryRun !== true) {
          await this.assertNotUserDragging(st);
          const targetPx = pointToPixel(point, st.primary, this.options.calibration, extra.space);
          const dur = this.stretched(this.options.moveDurationMs);
          this.notifyPress(true);
          try {
            const res = await this.call<PointerMoveResult>(
              "pointer_click_smooth",
              {
                x: targetPx.x,
                y: targetPx.y,
                button,
                count: clicks,
                durationMs: dur,
                humanized: this.options.humanized,
                ...(extra.modifiers && extra.modifiers.length > 0 ? { modifiers: extra.modifiers } : {}),
                ...(extra.holdMs !== undefined ? { holdMs: extra.holdMs } : {}),
                ...(extra.settleMs !== undefined ? { settleMs: extra.settleMs } : {}),
                ...(extra.clickHoldMs !== undefined ? { clickHoldMs: extra.clickHoldMs } : {}),
              },
              Math.max(5000, dur + (extra.holdMs ?? 0) + 4000),
            );
            this.nativeSmoothSupported = true;
            if (typeof res?.x === "number" && typeof res?.y === "number") {
              return { x: res.x, y: res.y };
            }
            return targetPx;
          } catch (error) {
            const code = (error as { code?: unknown })?.code;
            if (code === "unknown_command" || code === "invalid_action" || code === "pointer_unavailable") {
              this.nativeSmoothSupported = false;
              if (hasExtra) throw error;
            } else {
              throw error;
            }
          } finally {
            this.notifyPress(false);
          }
        }
      }

      landing = await this.moveTo(point, { space: extra.space });
      if (this.options.slowMode) {
        // Slow mode: let the pointer settle on the target before pressing so
        // hover states and hit-testing catch up with the eased approach.
        await this.sleep(Math.min(600, Math.round(60 * this.options.slowFactor)));
      }
      if (this.options.guardUserDrag && !this.inputLocked()) {
        const buttons = await this.pressing();
        if (buttons.any) {
          throw new PointerError("user_takeover", "User input detected; Skyfall yielded the pointer.");
        }
      }
      this.notifyPress(true);
      try {
        for (let index = 0; index < clicks; index++) {
          if (index > 0) {
            if (this.options.guardUserDrag && !this.inputLocked()) {
              const buttons = await this.pressing();
              if (buttons.any) {
                throw new PointerError("user_takeover", "User input detected; Skyfall yielded the pointer.");
              }
            }
            await this.sleep(this.stretched(45));
          }
          await this.call("pointer_button", { button, op: "click" }, 3000);
        }
      } finally {
        this.notifyPress(false);
      }
    } catch (error) {
      if (error instanceof PointerError && error.code === "user_takeover") restore = false;
      throw error;
    } finally {
      if (restore && origin) await this.restoreOrigin(origin);
    }
    return landing;
  }

  async doubleClick(point: PointerPoint, button: AnyPointerButton = "left"): Promise<void> {
    await this.click(point, button, 2);
  }

  async mouseDown(
    point?: PointerPoint,
    button: AnyPointerButton = "left",
    space?: PointSpace,
  ): Promise<void> {
    if (point) await this.moveTo(point, { space });
    this.notifyPress(true);
    await this.call("pointer_button", { button, op: "down" }, 3000);
  }

  async mouseUp(
    point?: PointerPoint,
    button: AnyPointerButton = "left",
    space?: PointSpace,
  ): Promise<void> {
    try {
      if (point) await this.moveTo(point, { allowPressed: true, space });
      await this.call("pointer_button", { button, op: "up" }, 3000);
    } finally {
      this.notifyPress(false);
    }
  }

  async drag(
    from: PointerPoint,
    to: PointerPoint,
    durationMs = 240,
    extra: PointerDragOptions = {},
  ): Promise<void> {
    const initial = await this.state();
    this.assertState(initial);
    await this.assertNotUserDragging(initial);
    const button = extra.button ?? "left";

    // Single-IPC native humanized drag path (SendInput VIRTUALDESK + hold + settle + waypoints).
    if (this.nativeSmoothSupported !== false && initial.dryRun !== true) {
      const fromPx = pointToPixel(from, initial.primary, this.options.calibration, extra.space);
      const toPx = pointToPixel(to, initial.primary, this.options.calibration, extra.space);
      const waypointsPx = extra.waypoints?.map((wp) =>
        pointToPixel(wp, initial.primary, this.options.calibration, extra.space),
      );
      const dur = this.stretched(Math.max(40, durationMs));
      this.notifyPress(true);
      try {
        await this.call(
          "pointer_drag_smooth",
          {
            from: fromPx,
            to: toPx,
            ...(waypointsPx && waypointsPx.length > 0 ? { waypoints: waypointsPx } : {}),
            button,
            durationMs: dur,
            holdMs: extra.holdMs ?? (this.options.humanized ? 55 : 25),
            settleMs: extra.settleMs ?? (this.options.humanized ? 45 : 20),
            humanized: this.options.humanized,
            ...(extra.modifiers && extra.modifiers.length > 0 ? { modifiers: extra.modifiers } : {}),
          },
          Math.max(
            6000,
            Math.max(dur, ((waypointsPx?.length ?? 0) + 1) * 16) +
              (extra.holdMs ?? 55) +
              (extra.settleMs ?? 45) +
              5000,
          ),
        );
        this.nativeSmoothSupported = true;
        return;
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        if (code === "unknown_command" || code === "invalid_action" || code === "pointer_unavailable") {
          this.nativeSmoothSupported = false;
        } else {
          throw error;
        }
      } finally {
        this.notifyPress(false);
      }
    }

    await this.moveTo(from, {
      durationMs: Math.min(this.options.moveDurationMs, 160),
      space: extra.space,
    });
    if (this.options.guardUserDrag && !this.inputLocked()) {
      const buttons = await this.pressing();
      if (buttons.any) {
        throw new PointerError("user_takeover", "User input detected; Skyfall yielded the pointer.");
      }
    }
    let down = false;
    try {
      this.notifyPress(true);
      await this.call("pointer_button", { button, op: "down" }, 3000);
      down = true;
      if (extra.waypoints && extra.waypoints.length > 0) {
        const seg = Math.max(12, Math.round(durationMs / (extra.waypoints.length + 1)));
        for (const wp of extra.waypoints) {
          await this.moveTo(wp, { durationMs: seg, allowPressed: true, space: extra.space });
        }
        await this.moveTo(to, { durationMs: seg, allowPressed: true, space: extra.space });
      } else {
        await this.moveTo(to, { durationMs, allowPressed: true, space: extra.space });
      }
    } finally {
      this.notifyPress(false);
      if (down) {
        try {
          await this.call("pointer_button", { button, op: "up" }, 3000);
        } catch {
          // Best effort: if the helper is gone, the kill switch path also
          // releases buttons. Never mask the original movement error.
        }
      }
    }
  }

  // Freehand drawing: moves to the first point, presses the button and traces
  // the whole path (many points supported), then releases the button. Smooth
  // uses a Catmull-Rom spline through every point; linear densifies straight
  // segments; raw visits exactly the supplied points. No humanize jitter is
  // added to the path itself so strokes stay pixel-exact.
  async stroke(
    points: PointerPoint[],
    extra: PointerStrokeOptions = {},
  ): Promise<PointerStrokeResult> {
    if (!Array.isArray(points) || points.length < 2) {
      throw new PointerError("pointer_failed", "Stroke needs at least 2 points.");
    }
    if (extra.signal?.aborted) throw new PointerError("pointer_cancelled", "Pointer action cancelled.");
    const initial = await this.state();
    this.assertState(initial);
    await this.assertNotUserDragging(initial);
    const button = extra.button ?? "left";
    const curve: StrokeCurve = extra.curve ?? "smooth";
    const pixels = points.map((point) =>
      pointToPixel(point, initial.primary, this.options.calibration, extra.space),
    );
    const lengthPx = strokePathLength(pixels, curve);
    const autoDuration = Math.max(150, Math.min(60000, Math.round(lengthPx * 1.5)));
    const requestedDuration =
      extra.durationMs === undefined || extra.durationMs <= 0
        ? autoDuration
        : Math.max(0, Math.min(120000, Math.round(extra.durationMs)));
    const duration = this.speedScaled(requestedDuration, MAX_STROKE_DURATION_MS);
    const holdMs = Math.max(0, Math.min(5000, Math.round(extra.holdMs ?? (this.options.humanized ? 35 : 15))));
    const settleMs = Math.max(0, Math.min(5000, Math.round(extra.settleMs ?? (this.options.humanized ? 35 : 15))));
    const modifiers = extra.modifiers?.length ? extra.modifiers : undefined;

    if (initial.dryRun === true) {
      return { points: pixels.length, durationMs: duration, lengthPx: Math.round(lengthPx) };
    }

    if (this.nativeSmoothSupported !== false) {
      this.notifyPress(true);
      try {
        const res = await this.call<{ points?: number; durationMs?: number }>(
          "pointer_stroke_smooth",
          {
            points: pixels,
            curve,
            button,
            durationMs: duration,
            holdMs,
            settleMs,
            humanized: false,
            ...(modifiers ? { modifiers } : {}),
          },
          Math.max(10000, duration + holdMs + settleMs + 8000),
        );
        this.nativeSmoothSupported = true;
        if (extra.signal?.aborted) throw new PointerError("pointer_cancelled", "Pointer action cancelled.");
        return {
          points: pixels.length,
          durationMs: typeof res?.durationMs === "number" ? res.durationMs : duration,
          lengthPx: Math.round(lengthPx),
        };
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        if (code === "unknown_command" || code === "invalid_action" || code === "pointer_unavailable") {
          this.nativeSmoothSupported = false;
        } else {
          throw error;
        }
      } finally {
        this.notifyPress(false);
      }
    }

    // Legacy helper without pointer_stroke_smooth: trace the dense path with
    // single pixel moves and a native button hold so drawing still works.
    await this.moveTo({ x: pixels[0]!.x, y: pixels[0]!.y }, {
      durationMs: Math.min(this.options.moveDurationMs, 160),
      space: "px",
      signal: extra.signal,
    });
    let down = false;
    try {
      this.notifyPress(true);
      await this.call("pointer_button", { button, op: "down" }, 3000);
      down = true;
      if (holdMs > 0) await this.sleep(holdMs);
      const dense = densifyStroke(pixels, curve, 1.5);
      const stepDelay = duration / Math.max(1, dense.length);
      for (let index = 1; index < dense.length; index++) {
        if (extra.signal?.aborted) throw new PointerError("pointer_cancelled", "Pointer action cancelled.");
        const wanted = dense[index]!;
        const moved = await this.moveRaw(wanted.x, wanted.y);
        if (distance(moved, wanted) > this.options.takeoverDistancePx) {
          if (this.inputLocked()) throw new PointerError("pointer_failed", "Pointer did not follow the locked target.");
          throw new PointerError("user_takeover", "User input detected; Skyfall yielded the pointer.");
        }
        if (stepDelay >= 2 && index % 8 === 0) await this.sleep(stepDelay * 8);
      }
      if (settleMs > 0) await this.sleep(settleMs);
    } finally {
      this.notifyPress(false);
      if (down) {
        try {
          await this.call("pointer_button", { button, op: "up" }, 3000);
        } catch {
          // Best effort: the helper's release path also frees held buttons.
        }
      }
    }
    return { points: pixels.length, durationMs: duration, lengthPx: Math.round(lengthPx) };
  }

  async scroll(
    direction: "up" | "down" | "left" | "right",
    amount: number,
    at?: PointerPoint,
    options?: PointerScrollOptions,
  ): Promise<{ totalDelta: number }> {
    if (at) {
      const origin = this.options.restoreCursor ? await this.state() : null;
      let restore = origin !== null;
      try {
        await this.moveTo(at, { space: options?.space });
        return await this.wheel(direction, amount, options);
      } catch (error) {
        if (error instanceof PointerError && error.code === "user_takeover") restore = false;
        throw error;
      } finally {
        if (restore && origin) await this.restoreOrigin(origin);
      }
    }
    return await this.wheel(direction, amount, options);
  }

  async wheel(
    direction: "up" | "down" | "left" | "right",
    amount: number,
    options?: PointerScrollOptions,
  ): Promise<{ totalDelta: number }> {
    const count = Math.max(1, Math.min(10000, Math.round(amount)));
    const horizontal = direction === "left" || direction === "right";
    const sensitivity = horizontal
      ? this.options.horizontalScrollSensitivity
      : this.options.scrollSensitivity;
    const unit: ScrollUnit = options?.unit ?? "notches";
    const totalDelta = computeScrollDelta(amount, unit, sensitivity);
    const modifiers = options?.modifiers?.length ? options.modifiers : undefined;
    if (this.nativeSmoothSupported !== false && (this.options.precisionScroll || this.options.humanized)) {
      try {
        await this.call(
          "pointer_wheel_smooth",
          {
            direction,
            amount: Math.min(100, count),
            totalDelta,
            humanized: this.options.humanized,
            stepDelayMs: this.options.speedProfile === "slow" ? 36 : this.options.speedProfile === "fast" ? 10 : 18,
            ...(modifiers ? { modifiers } : {}),
          },
          Math.max(5000, Math.min(15000, totalDelta * 2)),
        );
        this.nativeSmoothSupported = true;
        if (this.options.wheelRestMs > 0) await this.sleep(this.stretched(this.options.wheelRestMs));
        return { totalDelta };
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        if (code === "unknown_command" || code === "invalid_action" || code === "pointer_unavailable") {
          this.nativeSmoothSupported = false;
        } else {
          throw error;
        }
      }
    }
    const customScroll = options?.unit !== undefined || !Number.isInteger(amount) || sensitivity !== 1;
    await this.call(
      "pointer_wheel",
      {
        direction,
        amount: count,
        ...(customScroll ? { totalDelta } : {}),
        ...(modifiers ? { modifiers } : {}),
      },
      3000,
    );
    if (this.options.wheelRestMs > 0) await this.sleep(this.stretched(this.options.wheelRestMs));
    return { totalDelta };
  }

  // Speed profile scales durations automatically so users can pick fast/human/slow
  // without touching raw milliseconds. slowMode stacks on top when enabled.
  private stretched(ms: number): number {
    return this.speedScaled(ms, MAX_MOVE_DURATION_MS);
  }

  private speedScaled(ms: number, cap: number): number {
    const profileMul =
      this.options.speedProfile === "fast" ? 0.45 : this.options.speedProfile === "slow" ? 2.2 : 1.0;
    const slowMul = this.options.slowMode ? this.options.slowFactor : 1.0;
    return Math.min(cap, Math.round(ms * profileMul * slowMul));
  }

  private inputLocked(): boolean {
    try {
      return this.isUserInputLocked() === true;
    } catch {
      return false;
    }
  }

  private notifyPress(pressed: boolean): void {
    if (!this.onPressChange) return;
    try {
      this.onPressChange(pressed);
    } catch {
      // Visual cursor feedback must never break input execution.
    }
  }

  private async assertNotUserDragging(state: PointerStateResult): Promise<void> {
    if (!this.options.guardUserDrag || this.inputLocked()) return;
    if (state.buttons?.any === true) {
      throw new PointerError("user_takeover", "User is using the mouse; Skyfall yielded the pointer.");
    }
    const buttons = await this.pressing();
    if (buttons.any) {
      throw new PointerError("user_takeover", "User is using the mouse; Skyfall yielded the pointer.");
    }
  }

  private async restoreOrigin(origin: PointerStateResult): Promise<void> {
    try {
      if (this.options.guardUserDrag && !this.inputLocked()) {
        const buttons = await this.pressing();
        if (buttons.any) return;
      }
      await this.moveRaw(origin.x, origin.y);
    } catch {
      // Restoring the cursor is best effort and never fails a completed click.
    }
  }

  private async moveRaw(x: number, y: number): Promise<PointerMoveResult> {
    const moved = await this.call<PointerMoveResult>("pointer_move_px", { x, y }, 3000);
    if (
      !moved ||
      typeof moved.x !== "number" ||
      typeof moved.y !== "number" ||
      !Number.isFinite(moved.x) ||
      !Number.isFinite(moved.y)
    ) {
      throw new PointerError("pointer_failed", "Pointer helper returned an invalid position.");
    }
    return moved;
  }

  private assertState(state: PointerStateResult): void {
    if (
      !state ||
      typeof state.x !== "number" ||
      typeof state.y !== "number" ||
      !state.primary ||
      typeof state.primary.width !== "number" ||
      typeof state.primary.height !== "number" ||
      state.primary.width < 1 ||
      state.primary.height < 1
    ) {
      throw new PointerError("pointer_failed", "Pointer state is invalid.");
    }
  }

  private async call<T>(cmd: string, payload?: Record<string, unknown>, timeoutMs = 3000): Promise<T> {
    if (typeof this.client.request !== "function") {
      throw new PointerError("pointer_unavailable", "Skyfall pointer helper is unavailable.");
    }
    try {
      return await this.client.request<T>(cmd, payload, timeoutMs);
    } catch (error) {
      if (error instanceof PointerError) throw error;
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code ?? "")
          : "";
      if (UNAVAILABLE_HELPER_CODES.has(code)) {
        throw new PointerError(
          "pointer_unavailable",
          error instanceof Error ? error.message : "Skyfall pointer helper is unavailable.",
        );
      }
      if (code === "kill_switch_active") {
        throw new PointerError("pointer_cancelled", "Kill switch is active.");
      }
      throw new PointerError(
        "pointer_failed",
        error instanceof Error ? error.message : "Pointer action failed.",
      );
    }
  }
}
