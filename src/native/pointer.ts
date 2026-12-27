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
  calibration?: PointerCorrection | null;
  restoreCursor?: boolean;
  guardUserDrag?: boolean;
  takeoverDistancePx?: number;
  wheelRestMs?: number;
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

export interface MoveOptions {
  durationMs?: number;
  signal?: AbortSignal;
  /** Drag trajectories already hold our own button; skip the user-drag guard. */
  allowPressed?: boolean;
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
  restoreCursor: true,
  guardUserDrag: true,
  takeoverDistancePx: 200,
  wheelRestMs: 100,
};

const MAX_MOVE_DURATION_MS = 10000;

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

  constructor(client: PointerClient, options: SkyfallPointerOptions = {}) {
    this.client = client;
    this.isUserInputLocked = options.isUserInputLocked ?? (() => false);
    this.onPressChange = options.onPressChange;
    this.options = {
      smoothMove: options.smoothMove ?? DEFAULT_OPTIONS.smoothMove,
      moveDurationMs: Math.max(20, Math.min(3000, options.moveDurationMs ?? DEFAULT_OPTIONS.moveDurationMs)),
      slowMode: options.slowMode ?? DEFAULT_OPTIONS.slowMode,
      slowFactor: Math.max(1, Math.min(10, options.slowFactor ?? DEFAULT_OPTIONS.slowFactor)),
      calibration: options.calibration ?? null,
      restoreCursor: options.restoreCursor ?? DEFAULT_OPTIONS.restoreCursor,
      guardUserDrag: options.guardUserDrag ?? DEFAULT_OPTIONS.guardUserDrag,
      takeoverDistancePx: Math.max(
        20,
        Math.min(2000, options.takeoverDistancePx ?? DEFAULT_OPTIONS.takeoverDistancePx),
      ),
      wheelRestMs: Math.max(0, Math.min(2000, options.wheelRestMs ?? DEFAULT_OPTIONS.wheelRestMs)),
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
    const target = normalizedToPixel(
      applyPointerCorrection(point, initial.primary, this.options.calibration),
      initial.primary,
    );
    const signal = options.signal;
    if (signal?.aborted) throw new PointerError("pointer_cancelled", "Pointer action cancelled.");

    const requested =
      options.durationMs !== undefined
        ? Math.max(0, Math.min(MAX_MOVE_DURATION_MS, options.durationMs))
        : this.options.moveDurationMs;
    const duration = this.stretched(requested);
    const canSmooth = this.options.smoothMove && duration > 0 && initial.dryRun !== true;
    const distanceToTarget = distance(initial, target);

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
    button: PointerButtonName = "left",
    count = 1,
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
      landing = await this.moveTo(point);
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

  async doubleClick(point: PointerPoint, button: PointerButtonName = "left"): Promise<void> {
    await this.click(point, button, 2);
  }

  async drag(from: PointerPoint, to: PointerPoint, durationMs = 300): Promise<void> {
    const initial = await this.state();
    this.assertState(initial);
    await this.assertNotUserDragging(initial);
    await this.moveTo(from, { durationMs: Math.min(this.options.moveDurationMs, 160) });
    if (this.options.guardUserDrag && !this.inputLocked()) {
      const buttons = await this.pressing();
      if (buttons.any) {
        throw new PointerError("user_takeover", "User input detected; Skyfall yielded the pointer.");
      }
    }
    let down = false;
    try {
      this.notifyPress(true);
      await this.call("pointer_button", { button: "left", op: "down" }, 3000);
      down = true;
      await this.moveTo(to, { durationMs, allowPressed: true });
    } finally {
      this.notifyPress(false);
      if (down) {
        try {
          await this.call("pointer_button", { button: "left", op: "up" }, 3000);
        } catch {
          // Best effort: if the helper is gone, the kill switch path also
          // releases buttons. Never mask the original movement error.
        }
      }
    }
  }

  async scroll(
    direction: "up" | "down" | "left" | "right",
    amount: number,
    at?: PointerPoint,
  ): Promise<void> {
    if (at) {
      const origin = this.options.restoreCursor ? await this.state() : null;
      let restore = origin !== null;
      try {
        await this.moveTo(at);
        await this.wheel(direction, amount);
      } catch (error) {
        if (error instanceof PointerError && error.code === "user_takeover") restore = false;
        throw error;
      } finally {
        if (restore && origin) await this.restoreOrigin(origin);
      }
      return;
    }
    await this.wheel(direction, amount);
  }

  async wheel(direction: "up" | "down" | "left" | "right", amount: number): Promise<void> {
    const count = Math.max(1, Math.min(10000, Math.round(amount)));
    await this.call("pointer_wheel", { direction, amount: count }, 3000);
    if (this.options.wheelRestMs > 0) await this.sleep(this.stretched(this.options.wheelRestMs));
  }

  // Slow mouse stretches durations by slowFactor; with slow mode off the
  // requested duration passes through untouched.
  private stretched(ms: number): number {
    if (!this.options.slowMode) return ms;
    return Math.min(MAX_MOVE_DURATION_MS, Math.round(ms * this.options.slowFactor));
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
