import { createHash } from "node:crypto";
import type { Target } from "./world.ts";

export interface FrameSample {
  width: number;
  height: number;
  timestamp: number;
  hash: string;
  changed: boolean;
  changeRatio: number;
}

export type RawTarget = Omit<Target, "id">;

export function hashFrame(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex").slice(0, 16);
}

// Fraction of sampled pixels whose color moved by more than channelThreshold.
// Works on 4-byte BGRA/RGBA frames and caps work per frame for 60 FPS budgets.
export function frameChangeRatio(
  previous: Uint8Array,
  next: Uint8Array,
  channelThreshold = 24,
): number {
  if (previous.length !== next.length) return 1;
  const pixels = Math.floor(next.length / 4);
  if (pixels === 0) return previous.length === next.length ? 0 : 1;
  const stride = Math.max(1, Math.floor(pixels / 50000));
  let sampled = 0;
  let changed = 0;
  for (let pixel = 0; pixel < pixels; pixel += stride) {
    const offset = pixel * 4;
    sampled++;
    if (
      Math.abs((previous[offset] ?? 0) - (next[offset] ?? 0)) > channelThreshold ||
      Math.abs((previous[offset + 1] ?? 0) - (next[offset + 1] ?? 0)) > channelThreshold ||
      Math.abs((previous[offset + 2] ?? 0) - (next[offset + 2] ?? 0)) > channelThreshold
    ) {
      changed++;
    }
  }
  return sampled === 0 ? 0 : changed / sampled;
}

export class StateTracker {
  private previous: { data: Uint8Array; hash: string } | null = null;

  ingest(
    data: Uint8Array,
    width: number,
    height: number,
    timestamp = Date.now(),
    diffThreshold = 0,
  ): FrameSample {
    const hash = hashFrame(data);
    let changed = true;
    let changeRatio = 1;
    if (this.previous) {
      changeRatio = this.previous.hash === hash ? 0 : frameChangeRatio(this.previous.data, data);
      changed = this.previous.hash !== hash && changeRatio > diffThreshold;
    }
    this.previous = { data, hash };
    return { width, height, timestamp, hash, changed, changeRatio };
  }

  reset(): void {
    this.previous = null;
  }
}

function intersectionOverUnion(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  if (intersection === 0) return 0;
  const union = a.width * a.height + b.width * b.height - intersection;
  return union <= 0 ? 0 : intersection / union;
}

// Assigns Set-of-Mark style stable ids (e1, e2, ...) across consecutive frames.
export class TargetTracker {
  private nextId = 1;
  private previous: Target[] = [];

  update(rawTargets: RawTarget[]): Target[] {
    const used = new Set<number>();
    const result: Target[] = [];
    for (const item of rawTargets) {
      let bestIndex = -1;
      let bestIou = 0;
      for (let index = 0; index < this.previous.length; index++) {
        if (used.has(index)) continue;
        const candidate = this.previous[index];
        if (!candidate) continue;
        const iou = intersectionOverUnion(item, candidate);
        if (iou > bestIou) {
          bestIou = iou;
          bestIndex = index;
        }
      }
      const previous = bestIndex >= 0 ? this.previous[bestIndex] : undefined;
      const sameLabel =
        item.label !== undefined && previous?.label !== undefined && item.label === previous.label;
      let id: string;
      if (bestIndex >= 0 && previous && (bestIou >= 0.3 || (sameLabel && bestIou > 0.05))) {
        used.add(bestIndex);
        id = previous.id;
      } else {
        id = `e${this.nextId++}`;
      }
      result.push({
        id,
        ...(item.label === undefined ? {} : { label: item.label }),
        ...(item.role === undefined ? {} : { role: item.role }),
        ...(item.source === undefined ? {} : { source: item.source }),
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
      });
    }
    this.previous = result;
    return result;
  }

  reset(): void {
    this.previous = [];
    this.nextId = 1;
  }
}
