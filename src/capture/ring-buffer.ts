export interface FramePacket {
  data: Uint8Array;
  width: number;
  height: number;
  timestamp: number;
  hash: string;
}

// Bounded in-memory frame history. Frames are never written to disk unless an
// explicit debug/save setting is enabled by the user.
export class FrameRingBuffer {
  private readonly capacity: number;
  private packets: FramePacket[] = [];

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("Ring buffer capacity must be a positive integer.");
    }
    this.capacity = capacity;
  }

  push(packet: FramePacket): FramePacket | undefined {
    this.packets.push(packet);
    if (this.packets.length > this.capacity) return this.packets.shift();
    return undefined;
  }

  latest(): FramePacket | undefined {
    return this.packets[this.packets.length - 1];
  }

  snapshot(): FramePacket[] {
    return [...this.packets];
  }

  get size(): number {
    return this.packets.length;
  }

  clear(): void {
    this.packets = [];
  }
}

export interface LatencySummary {
  count: number;
  avg: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.min(1, Math.max(0, p));
  const rank = (sorted.length - 1) * clamped;
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const lowValue = sorted[lower] ?? 0;
  const highValue = sorted[upper] ?? lowValue;
  if (lower === upper) return lowValue;
  return lowValue + (highValue - lowValue) * (rank - lower);
}

export class LatencyTracker {
  private readonly capacity: number;
  private samples: number[] = [];

  constructor(capacity = 240) {
    this.capacity = Math.max(1, capacity);
  }

  record(milliseconds: number): void {
    if (!Number.isFinite(milliseconds)) return;
    this.samples.push(Math.max(0, milliseconds));
    if (this.samples.length > this.capacity) this.samples.shift();
  }

  clear(): void {
    this.samples = [];
  }

  summary(): LatencySummary {
    if (this.samples.length === 0) {
      return { count: 0, avg: 0, p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
    }
    const sum = this.samples.reduce((total, value) => total + value, 0);
    return {
      count: this.samples.length,
      avg: sum / this.samples.length,
      p50: percentile(this.samples, 0.5),
      p90: percentile(this.samples, 0.9),
      p95: percentile(this.samples, 0.95),
      p99: percentile(this.samples, 0.99),
      max: Math.max(...this.samples),
    };
  }
}
