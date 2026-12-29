import { FrameRingBuffer, LatencyTracker, type LatencySummary } from "../capture/ring-buffer.ts";
import type { SkyfallConfig } from "../config/schema.ts";
import {
  StateTracker,
  TargetTracker,
  type FrameSample,
  type RawTarget,
} from "../core/state.ts";
import type { Target, WorldState } from "../core/world.ts";
import type { CaptureResult, TargetScanResult } from "../native/helper-client.ts";
import type { OcrResult } from "../vision/ocr.ts";

// The perception loop only needs a downscaled frame to detect changes and keep
// the RAM ring buffer warm. Full-resolution frames are captured on demand.
export interface PerceptionSource {
  capture(options?: { scale?: number }): Promise<CaptureResult>;
  scanTargets?(options?: {
    maxTargets?: number;
    maxNodes?: number;
    timeoutMs?: number;
  }): Promise<TargetScanResult>;
  // Optional local OCR pass (worker triggers it at the analyze cadence).
  recognizeText?(options?: { timeoutMs?: number }): Promise<OcrResult>;
}

export interface PerceptionOptions {
  targetFps: number;
  frameBudgetMs: number;
  diffThreshold: number;
  ringBufferFrames: number;
  analyzeHz: number;
  somEnabled: boolean;
  somMaxTargets: number;
  scanMaxNodes: number;
  scanTimeoutMs: number;
  ocrEnabled: boolean;
  ocrIntervalMs: number;
  ocrTimeoutMs: number;
  ocrWaitMs: number;
  staleOcrMs: number;
  previewLongSide: number;
  firstFrameWaitMs: number;
  scanWaitMs: number;
  staleScanMs: number;
  updateIntervalMs: number;
  retryDelayMs: number;
  idleFps?: number;
  busyFps?: number;
  now: () => number;
}

export type PerceptionOverrides = Partial<PerceptionOptions>;

export const DEFAULT_PREVIEW_LONG_SIDE = 320;

const PROBE_SCALE = 0.05;
const MIN_SCALE = 0.05;
const MAX_SCALE = 0.5;
const MAX_LABEL_LENGTH = 80;
const MAX_ROLE_LENGTH = 32;
const MAX_WINDOW_TITLE_LENGTH = 120;

export interface PerceptionStats {
  running: boolean;
  targetFps: number;
  frames: number;
  achievedFps: number;
  changedFrames: number;
  overBudgetFrames: number;
  frameMs: LatencySummary;
  ring: { size: number; capacity: number };
  displayVersion: number;
  previewScale: number | null;
  lastFrame?: {
    width: number;
    height: number;
    timestamp: number;
    hash: string;
    changed: boolean;
    changeRatio: number;
  };
  scan: {
    enabled: boolean;
    scans: number;
    truncated: boolean;
    lastScanAt?: number;
    lastScanMs?: number;
    error?: string;
  };
  ocr: {
    enabled: boolean;
    runs: number;
    lines: number;
    textChars: number;
    lastAt?: number;
    lastMs?: number;
    backend?: string;
    error?: string;
  };
  captureError?: string;
  world?: {
    frameHash: string;
    timestamp: number;
    targets: number;
    activeWindow?: string;
  };
}

export function perceptionOptionsFromConfig(
  config: SkyfallConfig,
  overrides: PerceptionOverrides = {},
): PerceptionOptions {
  const analyzeHz = clamp(config.vision.analyzeHz, 0.1, 30);
    const scanMaxNodes = 1200;
    const base: PerceptionOptions = {
      targetFps: clamp(Math.round(config.capture.targetFps), 1, 120),
      frameBudgetMs: config.capture.frameBudgetMs,
      diffThreshold: config.capture.diffThreshold,
      ringBufferFrames: config.capture.ringBufferFrames,
      analyzeHz,
      somEnabled: config.vision.somEnabled,
      somMaxTargets: config.vision.somMaxTargets,
      scanMaxNodes,
      scanTimeoutMs: 1200,
      ocrEnabled: config.vision.ocrEnabled && config.vision.ocrBackend !== "off",
      ocrIntervalMs: Math.max(150, Math.round(1000 / analyzeHz)),
      ocrTimeoutMs: 3500,
      ocrWaitMs: 350,
      staleOcrMs: Math.max(1000, Math.round(1500 / Math.max(0.1, analyzeHz))),
      previewLongSide: DEFAULT_PREVIEW_LONG_SIDE,
      firstFrameWaitMs: 500,
      scanWaitMs: 350,
      staleScanMs: Math.max(800, Math.round(1000 / analyzeHz)),
      updateIntervalMs: 1000,
      retryDelayMs: 120,
      now: () => Date.now(),
    };
  return { ...base, ...overrides };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

function normalizeText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  let out = "";
  let pendingSpace = false;
  for (const ch of value) {
    if (ch.charCodeAt(0) < 32 || /\s/.test(ch)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += ch;
    if (out.length >= maxLength) break;
  }
  return out.trim().slice(0, maxLength);
}

function sanitizeTargets(raw: unknown, maxTargets: number): RawTarget[] {
  if (!Array.isArray(raw)) return [];
  const out: RawTarget[] = [];
  for (const item of raw) {
    if (out.length >= maxTargets) break;
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const { x, y, width, height } = record;
    if (
      !isFiniteNumber(x) ||
      !isFiniteNumber(y) ||
      !isFiniteNumber(width) ||
      !isFiniteNumber(height)
    ) {
      continue;
    }
    const label = normalizeText(record.label, MAX_LABEL_LENGTH);
    if (!label) continue;
    const role = normalizeText(record.role, MAX_ROLE_LENGTH);
    const left = clamp(x, 0, 1000);
    const top = clamp(y, 0, 1000);
    const right = clamp(x + width, 0, 1000);
    const bottom = clamp(y + height, 0, 1000);
    const w = right - left;
    const h = bottom - top;
    if (w < 2 || h < 2) continue;
    out.push({
      label,
      ...(role ? { role } : {}),
      source: "uia",
      x: left,
      y: top,
      width: w,
      height: h,
    });
  }
  return out;
}

function sanitizeOcrText(value: unknown): string {
  if (typeof value !== "string") return "";
  const lines: string[] = [];
  let total = 0;
  for (const rawLine of value.split(/\r?\n/)) {
    const line = normalizeText(rawLine, MAX_LABEL_LENGTH);
    if (!line) continue;
    if (total + line.length > 4000) break;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join("\n");
}

function ocrTargetsFromResult(result: OcrResult, maxLines: number): RawTarget[] {
  if (
    !result ||
    !Array.isArray(result.lines) ||
    !isFiniteNumber(result.width) ||
    !isFiniteNumber(result.height) ||
    !(result.width > 0) ||
    !(result.height > 0)
  ) {
    return [];
  }
  const out: RawTarget[] = [];
  for (const line of result.lines) {
    if (out.length >= maxLines) break;
    if (!line || typeof line !== "object") continue;
    const label = normalizeText(line.text, MAX_LABEL_LENGTH);
    if (!label) continue;
    if (
      !isFiniteNumber(line.x) ||
      !isFiniteNumber(line.y) ||
      !isFiniteNumber(line.width) ||
      !isFiniteNumber(line.height)
    ) {
      continue;
    }
    const left = clamp((line.x / result.width) * 1000, 0, 1000);
    const top = clamp((line.y / result.height) * 1000, 0, 1000);
    const right = clamp(((line.x + line.width) / result.width) * 1000, 0, 1000);
    const bottom = clamp(((line.y + line.height) / result.height) * 1000, 0, 1000);
    const w = right - left;
    const h = bottom - top;
    if (w < 2 || h < 2) continue;
    out.push({ label, role: "OcrText", source: "ocr", x: left, y: top, width: w, height: h });
  }
  return out;
}

function sameTargets(previous: readonly Target[], next: readonly Target[]): boolean {
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index++) {
    const a = previous[index];
    const b = next[index];
    if (!a || !b) return false;
    if (
      a.id !== b.id ||
      a.label !== b.label ||
      a.role !== b.role ||
      a.x !== b.x ||
      a.y !== b.y ||
      a.width !== b.width ||
      a.height !== b.height
    ) {
      return false;
    }
  }
  return true;
}

// Local perception pipeline: captures frames at the configured target FPS into
// a bounded RAM ring buffer, tracks change/display versions and periodically
// refreshes Set-of-Mark targets from the native read-only UI Automation scan.
// Frames never leave memory here; nothing in this worker does network I/O.
export class PerceptionWorker {
  private readonly source: PerceptionSource;
  private readonly options: PerceptionOptions;
  private readonly ring: FrameRingBuffer;
  private readonly stateTracker = new StateTracker();
  private readonly targetTracker = new TargetTracker();
  private readonly frameLatency = new LatencyTracker(240);
  private readonly listeners = new Set<(stats: PerceptionStats) => void>();
  private readonly frameWaiters = new Set<() => void>();
  private readonly stopWaiters = new Set<() => void>();

  private running = false;
  private activityMode: "idle" | "busy" | "active" = "active";
  private runId = 0;
  private timer: NodeJS.Timeout | null = null;
  private nextFrameAt = 0;
  private startedAt = 0;
  private firstFrameAt = 0;
  private lastFrameAt = 0;
  private lastEmitAt = 0;
  private previewScale: number | null = null;
  private latest: FrameSample | null = null;
  private frameShape: { width: number; height: number } | null = null;
  private world: WorldState | null = null;
  private targets: Target[] = [];
  private uiaRaw: RawTarget[] = [];
  private ocrRaw: RawTarget[] = [];
  private ocrText: string | undefined;
  private ocrBackend: string | undefined;
  private activeWindow: string | undefined;
  private displayVersion = 0;
  private frames = 0;
  private changedFrames = 0;
  private overBudgetFrames = 0;
  private captureError: string | undefined;
  private nextScanAt = 0;
  private scanInFlight: Promise<void> | null = null;
  private scans = 0;
  private scanTruncated = false;
  private lastScanAt: number | undefined;
  private lastScanMs: number | undefined;
  private scanError: string | undefined;
  private nextOcrAt = 0;
  private ocrInFlight: Promise<void> | null = null;
  private ocrRuns = 0;
  private ocrLines = 0;
  private lastOcrAt: number | undefined;
  private lastOcrMs: number | undefined;
  private ocrError: string | undefined;

  constructor(source: PerceptionSource, options: PerceptionOptions) {
    this.source = source;
    this.options = options;
    this.activityMode = options.idleFps !== undefined ? "idle" : "active";
    this.ring = new FrameRingBuffer(Math.max(1, Math.round(options.ringBufferFrames)));
  }

  setActivityMode(mode: "idle" | "busy" | "active"): void {
    if (this.activityMode === mode) return;
    const prevFps = this.effectiveTargetFps();
    this.activityMode = mode;
    const nextFps = this.effectiveTargetFps();
    if (this.running && nextFps > prevFps && this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.nextFrameAt = this.options.now();
      this.scheduleNext(this.runId, 0);
    }
  }

  private effectiveTargetFps(): number {
    if (this.activityMode === "idle" && this.options.idleFps !== undefined) {
      return clamp(this.options.idleFps, 0.5, this.options.targetFps);
    }
    if (this.activityMode === "busy" && this.options.busyFps !== undefined) {
      return clamp(this.options.busyFps, 1, this.options.targetFps);
    }
    return this.options.targetFps;
  }

  onUpdate(listener: (stats: PerceptionStats) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get isRunning(): boolean {
    return this.running;
  }

  // Adjusts the capture loop cadence in-place without restarting DXGI or
  // resetting the ring buffer, preview scale, or Set-of-Mark target tracker.
  setTargetFps(fps: number): void {
    const next = clamp(Math.round(fps), 1, 120);
    if (this.options.targetFps === next) return;
    this.options.targetFps = next;
    this.nextFrameAt = this.options.now();
    if (this.running && this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.scheduleNext(this.runId, 0);
    }
  }

  setScanWaitMs(waitMs: number): void {
    this.options.scanWaitMs = clamp(Math.round(waitMs), 50, 2000);
  }

  setOcrWaitMs(waitMs: number): void {
    this.options.ocrWaitMs = clamp(Math.round(waitMs), 0, 2000);
  }

  start(): void {
    if (this.running) return;
    if (typeof this.source.capture !== "function") {
      this.captureError = "Perception capture is unavailable.";
      this.emitUpdate();
      return;
    }
    this.resetRunState();
    this.running = true;
    const runId = ++this.runId;
    this.startedAt = this.options.now();
    this.nextFrameAt = this.startedAt;
    this.nextScanAt = this.startedAt;
    this.nextOcrAt = this.startedAt;
    this.lastEmitAt = this.startedAt;
    this.emitUpdate();
    this.scheduleNext(runId, 0);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.runId += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scanInFlight = null;
    this.ocrInFlight = null;
    this.resolveFrameWaiters();
    for (const wake of [...this.stopWaiters]) wake();
    this.stopWaiters.clear();
    this.emitUpdate();
  }

  // Returns the latest world state. With `fresh: true` the call waits for the
  // first frame and a recent target scan (bounded) so planners never act on an
  // empty or stale snapshot when observation is still warming up.
  async getWorld(options: { fresh: boolean }): Promise<WorldState | null> {
    if (!this.running) return null;
    const runId = this.runId;
    if (!this.latest) {
      await this.waitForFirstFrame(runId);
    }
    if (!this.running || runId !== this.runId || !this.latest) return null;
    // UIA target scan and local OCR are independent; refreshing both together
    // cuts the worst-case wait before a planner turn in half.
    if (options.fresh) {
      const tasks: Array<Promise<void>> = [this.ensureFreshScan(runId)];
      if (this.options.ocrWaitMs > 0) tasks.push(this.ensureFreshOcr(runId));
      else this.maybeStartScheduledOcr(runId);
      await Promise.all(tasks);
    }
    if (!this.running || runId !== this.runId) return null;
    return this.world;
  }

  latestFrame(): ReturnType<FrameRingBuffer["latest"]> {
    return this.ring.latest();
  }

  latestWorld(): WorldState | null {
    return this.world;
  }

  getStats(): PerceptionStats {
    const frameMs = this.frameLatency.summary();
    const scanEnabled = this.canScan();
    return {
      running: this.running,
      targetFps: this.options.targetFps,
      frames: this.frames,
      // Measured between the first and last captured frame so one-time startup
      // work (resolution probe, capture backend warmup) does not skew the loop
      // rate shown to the user.
      achievedFps:
        this.frames > 1 && this.lastFrameAt > this.firstFrameAt
          ? ((this.frames - 1) * 1000) / (this.lastFrameAt - this.firstFrameAt)
          : 0,
      changedFrames: this.changedFrames,
      overBudgetFrames: this.overBudgetFrames,
      frameMs,
      ring: { size: this.ring.size, capacity: Math.max(1, Math.round(this.options.ringBufferFrames)) },
      displayVersion: this.displayVersion,
      previewScale: this.previewScale,
      ...(this.latest && this.frameShape
        ? {
            lastFrame: {
              width: this.frameShape.width,
              height: this.frameShape.height,
              timestamp: this.latest.timestamp,
              hash: this.latest.hash,
              changed: this.latest.changed,
              changeRatio: this.latest.changeRatio,
            },
          }
        : {}),
      scan: {
        enabled: scanEnabled,
        scans: this.scans,
        truncated: this.scanTruncated,
        ...(this.lastScanAt === undefined ? {} : { lastScanAt: this.lastScanAt }),
        ...(this.lastScanMs === undefined ? {} : { lastScanMs: this.lastScanMs }),
        ...(this.scanError === undefined ? {} : { error: this.scanError }),
      },
      ocr: {
        enabled: this.canOcr(),
        runs: this.ocrRuns,
        lines: this.ocrRaw.length,
        textChars: this.ocrText?.length ?? 0,
        ...(this.lastOcrAt === undefined ? {} : { lastAt: this.lastOcrAt }),
        ...(this.lastOcrMs === undefined ? {} : { lastMs: this.lastOcrMs }),
        ...(this.ocrBackend === undefined ? {} : { backend: this.ocrBackend }),
        ...(this.ocrError === undefined ? {} : { error: this.ocrError }),
      },
      ...(this.captureError === undefined ? {} : { captureError: this.captureError }),
      ...(this.world
        ? {
            world: {
              frameHash: this.world.frameHash,
              timestamp: this.world.timestamp,
              targets: this.world.targets.length,
              ...(this.world.activeWindow === undefined
                ? {}
                : { activeWindow: this.world.activeWindow }),
            },
          }
        : {}),
    };
  }

  private resetRunState(): void {
    this.ring.clear();
    this.stateTracker.reset();
    this.targetTracker.reset();
    this.frameLatency.clear();
    this.frameWaiters.clear();
    this.stopWaiters.clear();
    this.previewScale = null;
    this.latest = null;
    this.frameShape = null;
    this.world = null;
    this.targets = [];
    this.uiaRaw = [];
    this.ocrRaw = [];
    this.ocrText = undefined;
    this.ocrBackend = undefined;
    this.activeWindow = undefined;
    this.displayVersion = 0;
    this.frames = 0;
    this.changedFrames = 0;
    this.overBudgetFrames = 0;
    this.captureError = undefined;
    this.nextFrameAt = 0;
    this.startedAt = 0;
    this.firstFrameAt = 0;
    this.lastFrameAt = 0;
    this.lastEmitAt = 0;
    this.nextScanAt = 0;
    this.scanInFlight = null;
    this.scans = 0;
    this.scanTruncated = false;
    this.lastScanAt = undefined;
    this.lastScanMs = undefined;
    this.scanError = undefined;
    this.nextOcrAt = 0;
    this.ocrInFlight = null;
    this.ocrRuns = 0;
    this.ocrLines = 0;
    this.lastOcrAt = undefined;
    this.lastOcrMs = undefined;
    this.ocrError = undefined;
  }

  private scheduleNext(runId: number, delayMs: number): void {
    if (!this.running || runId !== this.runId) return;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.tick(runId);
      },
      Math.max(0, delayMs),
    );
    this.timer.unref?.();
  }

  private async tick(runId: number): Promise<void> {
    if (!this.running || runId !== this.runId) return;
    const attemptStart = performance.now();
    let scale: number;
    try {
      scale = this.previewScale ?? (await this.resolvePreviewScale());
    } catch (error) {
      if (!this.running || runId !== this.runId) return;
      this.failCapture(runId, error, attemptStart);
      return;
    }
    if (!this.running || runId !== this.runId) return;
    // Only the frame capture itself counts against the frame budget; the
    // one-time resolution probe is startup work, not a frame.
    const frameStart = performance.now();
    let frame: CaptureResult;
    try {
      frame = await this.source.capture({ scale });
    } catch (error) {
      if (!this.running || runId !== this.runId) return;
      this.failCapture(runId, error, attemptStart);
      return;
    }
    if (!this.running || runId !== this.runId) return;
    const elapsed = performance.now() - frameStart;
    this.ingestFrame(frame, elapsed);
    this.maybeStartScheduledScan(runId);
    this.maybeStartScheduledOcr(runId);
    this.emitUpdateIfDue();
    this.pace(runId);
  }

  private failCapture(runId: number, error: unknown, startedAt: number): void {
    this.captureError = errorMessage(error, "Screen capture failed.");
    this.emitUpdateIfDue();
    const retryMs = Math.max(1000 / this.options.targetFps, this.options.retryDelayMs);
    this.scheduleNext(runId, Math.max(0, retryMs - (performance.now() - startedAt)));
  }

  private async resolvePreviewScale(): Promise<number> {
    if (this.previewScale !== null) return this.previewScale;
    // A tiny probe reveals the source resolution so the preview keeps a fixed
    // long side regardless of display size (1080p, 1440p, 4K, ...).
    const probe = await this.source.capture({ scale: PROBE_SCALE });
    if (!(probe.width > 0) || !(probe.height > 0)) {
      throw new Error("Screen capture returned an empty frame.");
    }
    const sourceLongSide = Math.max(probe.width, probe.height) / PROBE_SCALE;
    const scale = clamp(this.options.previewLongSide / sourceLongSide, MIN_SCALE, MAX_SCALE);
    this.previewScale = scale;
    return scale;
  }

  private ingestFrame(frame: CaptureResult, elapsedMs: number): void {
    if (
      !frame ||
      !(frame.width > 0) ||
      !(frame.height > 0) ||
      !(frame.data instanceof Uint8Array) ||
      frame.data.length < frame.width * frame.height * 4
    ) {
      this.captureError = "Screen capture returned an invalid frame.";
      return;
    }
    const timestamp =
      isFiniteNumber(frame.timestampMs) && frame.timestampMs > 0
        ? frame.timestampMs
        : this.options.now();
    const sample = this.stateTracker.ingest(
      frame.data,
      frame.width,
      frame.height,
      timestamp,
      this.options.diffThreshold,
    );
    this.captureError = undefined;
    const capturedAt = this.options.now();
    if (this.frames === 0) this.firstFrameAt = capturedAt;
    this.frames += 1;
    this.lastFrameAt = capturedAt;
    this.frameLatency.record(elapsedMs);
    if (elapsedMs > this.options.frameBudgetMs) this.overBudgetFrames += 1;
    if (sample.changed) {
      this.changedFrames += 1;
      this.displayVersion += 1;
    }
    this.latest = sample;
    this.frameShape = { width: frame.width, height: frame.height };
    this.ring.push({
      data: frame.data,
      width: frame.width,
      height: frame.height,
      timestamp,
      hash: sample.hash,
    });
    this.rebuildWorld();
    this.resolveFrameWaiters();
  }

  private pace(runId: number): void {
    const interval = 1000 / this.effectiveTargetFps();
    const now = this.options.now();
    this.nextFrameAt += interval;
    // Fell far behind: skip missed slots instead of bursting captures.
    if (this.nextFrameAt < now - interval) this.nextFrameAt = now + interval;
    const wait = this.nextFrameAt - now;
    this.scheduleNext(runId, wait > 0 ? wait : 0);
  }

  private rebuildWorld(): void {
    if (!this.latest) {
      this.world = null;
      return;
    }
    this.world = {
      frameHash: this.latest.hash,
      timestamp: this.latest.timestamp,
      displayVersion: this.displayVersion,
      targets: this.targets,
      ...(this.activeWindow === undefined ? {} : { activeWindow: this.activeWindow }),
      ...(this.ocrText === undefined ? {} : { ocrText: this.ocrText }),
    };
  }

  private recomputeTargets(): boolean {
    const cap = Math.max(1, Math.round(this.options.somMaxTargets));
    const combined = [...this.uiaRaw, ...this.ocrRaw].slice(0, cap);
    const next = this.targetTracker.update(combined);
    const changed = !sameTargets(this.targets, next);
    this.targets = next;
    return changed;
  }

  private canScan(): boolean {
    return this.options.somEnabled && typeof this.source.scanTargets === "function";
  }

  private maybeStartScheduledScan(runId: number): void {
    if (!this.canScan() || this.scanInFlight !== null) return;
    if (this.options.now() < this.nextScanAt) return;
    this.launchScan(runId);
  }

  private launchScan(runId: number): Promise<void> | null {
    if (!this.canScan() || !this.running || runId !== this.runId) return null;
    if (this.scanInFlight) return this.scanInFlight;
    const scan = this.source.scanTargets;
    if (!scan) return null;
    const startedAt = this.options.now();
    this.nextScanAt = startedAt + 1000 / this.options.analyzeHz;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.scanInFlight = done;
    void (async () => {
      try {
        const result = await scan.call(this.source, {
          maxTargets: this.options.somMaxTargets,
          maxNodes: this.options.scanMaxNodes,
          timeoutMs: this.options.scanTimeoutMs,
        });
        if (!this.running || runId !== this.runId) return;
        this.applyScan(result, startedAt);
      } catch (error) {
        if (!this.running || runId !== this.runId) return;
        this.scanError = errorMessage(error, "Target scan failed.");
        // A broken scanner must not stall every fresh-world request; keep the
        // previous targets and retry at the normal analyze cadence.
        this.lastScanAt = this.options.now();
      } finally {
        if (this.scanInFlight === done) this.scanInFlight = null;
        resolveDone();
        if (this.running && runId === this.runId) this.emitUpdate();
      }
    })();
    return done;
  }

  private applyScan(result: TargetScanResult, startedAt: number): void {
    const finishedAt = this.options.now();
    this.uiaRaw = sanitizeTargets(result?.targets, this.options.somMaxTargets);
    const targetsChanged = this.recomputeTargets();
    const windowTitle = normalizeText(result?.activeWindow, MAX_WINDOW_TITLE_LENGTH);
    const nextWindow = windowTitle.length > 0 ? windowTitle : undefined;
    const windowChanged = this.activeWindow !== nextWindow;
    this.activeWindow = nextWindow;
    this.scans += 1;
    this.lastScanAt = finishedAt;
    this.lastScanMs = Math.max(0, Math.round(finishedAt - startedAt));
    this.scanTruncated = result?.truncated === true;
    this.scanError = undefined;
    if (targetsChanged || windowChanged) this.displayVersion += 1;
    this.rebuildWorld();
  }

  private canOcr(): boolean {
    return this.options.ocrEnabled && typeof this.source.recognizeText === "function";
  }

  private maybeStartScheduledOcr(runId: number): void {
    if (!this.canOcr() || this.ocrInFlight !== null) return;
    if (this.options.now() < this.nextOcrAt) return;
    this.launchOcr(runId);
  }

  private launchOcr(runId: number): Promise<void> | null {
    if (!this.canOcr() || !this.running || runId !== this.runId) return null;
    if (this.ocrInFlight) return this.ocrInFlight;
    const recognize = this.source.recognizeText;
    if (!recognize) return null;
    const startedAt = this.options.now();
    this.nextOcrAt = startedAt + this.options.ocrIntervalMs;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.ocrInFlight = done;
    void (async () => {
      try {
        const result = await recognize.call(this.source, { timeoutMs: this.options.ocrTimeoutMs });
        if (!this.running || runId !== this.runId) return;
        this.applyOcr(result, startedAt);
      } catch (error) {
        if (!this.running || runId !== this.runId) return;
        this.ocrError = errorMessage(error, "Local OCR failed.");
        // Keep the previous OCR text/targets and retry at the normal cadence.
        this.lastOcrAt = this.options.now();
      } finally {
        if (this.ocrInFlight === done) this.ocrInFlight = null;
        resolveDone();
        if (this.running && runId === this.runId) this.emitUpdate();
      }
    })();
    return done;
  }

  private applyOcr(result: OcrResult, startedAt: number): void {
    const finishedAt = this.options.now();
    const cap = Math.max(1, Math.round(this.options.somMaxTargets));
    this.ocrRaw = ocrTargetsFromResult(result, cap);
    const nextText = sanitizeOcrText(result?.text ?? result?.lines?.map((line) => line.text).join("\n"));
    this.ocrText = nextText.length > 0 ? nextText : undefined;
    if (typeof result?.backend === "string" && result.backend.length > 0) {
      this.ocrBackend = result.backend.slice(0, 40);
    }
    const targetsChanged = this.recomputeTargets();
    this.ocrRuns += 1;
    this.ocrLines = this.ocrRaw.length;
    this.lastOcrAt = finishedAt;
    this.lastOcrMs = Math.max(0, Math.round(finishedAt - startedAt));
    this.ocrError = undefined;
    if (targetsChanged) this.displayVersion += 1;
    this.rebuildWorld();
  }

  private async ensureFreshOcr(runId: number): Promise<void> {
    if (!this.canOcr()) return;
    const now = this.options.now();
    const fresh =
      this.lastOcrAt !== undefined && now - this.lastOcrAt <= this.options.staleOcrMs;
    if (fresh) return;
    const run = this.ocrInFlight ?? this.launchOcr(runId);
    if (run) await this.waitForScan(run, this.options.ocrWaitMs, runId);
  }

  private async ensureFreshScan(runId: number): Promise<void> {
    if (!this.canScan()) return;
    const now = this.options.now();
    const fresh =
      this.lastScanAt !== undefined && now - this.lastScanAt <= this.options.staleScanMs;
    if (fresh) return;
    const scan = this.scanInFlight ?? this.launchScan(runId);
    if (scan) await this.waitForScan(scan, this.options.scanWaitMs, runId);
  }

  private waitForFirstFrame(runId: number): Promise<void> {
    if (this.latest) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.frameWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, this.options.firstFrameWaitMs);
      timer.unref?.();
      this.frameWaiters.add(finish);
      if (!this.running || runId !== this.runId) finish();
    });
  }

  private waitForScan(scan: Promise<void>, ms: number, runId: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.stopWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, ms));
      timer.unref?.();
      this.stopWaiters.add(finish);
      scan.then(finish, finish);
      if (!this.running || runId !== this.runId) finish();
    });
  }

  private resolveFrameWaiters(): void {
    for (const wake of [...this.frameWaiters]) wake();
    this.frameWaiters.clear();
  }

  private emitUpdateIfDue(): void {
    const now = this.options.now();
    if (now - this.lastEmitAt < this.options.updateIntervalMs) return;
    this.lastEmitAt = now;
    this.emitUpdate();
  }

  private emitUpdate(): void {
    if (this.listeners.size === 0) return;
    const stats = this.getStats();
    for (const listener of [...this.listeners]) {
      try {
        listener(stats);
      } catch {
        // UI/telemetry listeners must never break the perception loop.
      }
    }
  }
}
