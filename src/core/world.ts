import type { Point, TargetRef } from "../protocol/actions.ts";

export interface Target {
  id: string;
  label?: string;
  // UI Automation control role when the target came from the native scan.
  role?: string;
  // Where the target came from: native UIA scan or local OCR text line.
  source?: "uia" | "ocr";
  // Normalized 0-1000 rectangle, matching action coordinates.
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorldState {
  frameHash: string;
  timestamp: number;
  displayVersion: number;
  targets: Target[];
  activeWindow?: string;
  // Local OCR text snapshot (never sent to cloud providers without consent).
  ocrText?: string;
  secureField?: boolean;
}

export class TargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetError";
  }
}

function clamp(value: number): number {
  return Math.min(1000, Math.max(0, value));
}

export function resolveTarget(
  ref: TargetRef,
  state: WorldState | null,
): Point {
  if ("x" in ref && "y" in ref) return { x: ref.x, y: ref.y };
  const id = (ref as { id: string }).id;
  if (!state) throw new TargetError(`No current screen state for target ${id}.`);
  const target = state.targets.find((item) => item.id === id);
  if (!target) throw new TargetError(`Unknown screen target: ${id}`);
  if (
    target.width <= 0 ||
    target.height <= 0 ||
    !Number.isFinite(target.x) ||
    !Number.isFinite(target.y) ||
    !Number.isFinite(target.width) ||
    !Number.isFinite(target.height)
  )
    throw new TargetError(`Invalid bounds for screen target: ${id}`);
  return {
    x: clamp(target.x + target.width / 2),
    y: clamp(target.y + target.height / 2),
  };
}
