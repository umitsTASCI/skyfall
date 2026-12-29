import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultConfig, mergeConfig } from "../src/config/schema.ts";
import type { CaptureResult, TargetScanResult } from "../src/native/helper-client.ts";
import {
  DEFAULT_PREVIEW_LONG_SIDE,
  PerceptionWorker,
  perceptionOptionsFromConfig,
  type PerceptionSource,
  type PerceptionStats,
} from "../src/perception/worker.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function frame(width: number, height: number, fill = 0): CaptureResult {
  const data = new Uint8Array(width * height * 4);
  if (fill !== 0) data.fill(fill);
  return {
    width,
    height,
    stride: width * 4,
    format: "bgra",
    timestampMs: Date.now(),
    dataBase64: "",
    data,
  };
}

// Emulates the native helper's scaling of a 1920x1080 display.
function virtualFrame(scale: number, fill = 0): CaptureResult {
  const width = Math.max(1, Math.round(1920 * scale));
  const height = Math.max(1, Math.round(1080 * scale));
  return frame(width, height, fill);
}

test("perception: options map from config and allow test overrides", () => {
  const config = mergeConfig(createDefaultConfig(), {
    capture: { targetFps: 45, frameBudgetMs: 12, diffThreshold: 0.05, ringBufferFrames: 4 },
    vision: { somEnabled: false, somMaxTargets: 12, analyzeHz: 0.5 },
  });
  const options = perceptionOptionsFromConfig(config);
  assert.equal(options.targetFps, 45);
  assert.equal(options.frameBudgetMs, 12);
  assert.equal(options.diffThreshold, 0.05);
  assert.equal(options.ringBufferFrames, 4);
  assert.equal(options.analyzeHz, 0.5);
  assert.equal(options.somEnabled, false);
  assert.equal(options.somMaxTargets, 12);
  assert.equal(options.staleScanMs, 2000);
  assert.equal(options.previewLongSide, DEFAULT_PREVIEW_LONG_SIDE);

  const customNow = () => 42;
  const overridden = perceptionOptionsFromConfig(config, {
    targetFps: 30,
    previewLongSide: 96,
    now: customNow,
  });
  assert.equal(overridden.targetFps, 30);
  assert.equal(overridden.previewLongSide, 96);
  assert.equal(overridden.now, customNow);
  assert.equal(overridden.ringBufferFrames, 4);
});

test("perception: capture loop paces, detects changes and bounds the ring buffer", async () => {
  const captureTimes: { scale: number; at: number }[] = [];
  let captures = 0;
  let fill = 0;
  const source: PerceptionSource = {
    async capture(options = {}) {
      const scale = options.scale ?? 0.5;
      captures += 1;
      captureTimes.push({ scale, at: performance.now() });
      if (captures === 1) return virtualFrame(0.05, 0); // resolution probe
      return virtualFrame(scale, fill);
    },
  };
  const options = perceptionOptionsFromConfig(createDefaultConfig(), {
    targetFps: 50,
    ringBufferFrames: 3,
    updateIntervalMs: 0,
    somEnabled: false,
  });
  const worker = new PerceptionWorker(source, options);
  const updates: PerceptionStats[] = [];
  worker.onUpdate((stats) => updates.push(stats));
  try {
    worker.start();
    assert.equal(worker.isRunning, true);
    await waitFor(() => worker.getStats().frames >= 2);

    let stats = worker.getStats();
    assert.equal(stats.running, true);
    assert.ok(stats.previewScale !== null && Math.abs(stats.previewScale - 320 / 1920) < 1e-9);
    assert.equal(stats.lastFrame?.width, 320);
    assert.equal(stats.lastFrame?.height, 180);
    assert.equal(stats.lastFrame?.hash.length, 16);
    assert.equal(stats.changedFrames, 1);
    assert.equal(stats.displayVersion, 1);
    assert.equal(stats.lastFrame?.changed, false);
    assert.equal(stats.ring.size, Math.min(stats.frames, 3));
    assert.equal(stats.ring.capacity, 3);

    fill = 200;
    await waitFor(() => worker.getStats().displayVersion >= 2);
    await waitFor(() => worker.getStats().frames >= 6);
    stats = worker.getStats();
    assert.ok(stats.frames >= 6);
    assert.equal(stats.changedFrames, 2);
    assert.equal(stats.displayVersion, 2);
    assert.equal(stats.ring.size, 3);
    assert.equal(stats.overBudgetFrames, 0);
    assert.ok(stats.frameMs.count >= 6);
    assert.ok(stats.achievedFps > 20 && stats.achievedFps < 100, `fps ${stats.achievedFps}`);

    const world = await worker.getWorld({ fresh: true });
    assert.ok(world);
    assert.equal(world.frameHash, stats.lastFrame?.hash);
    assert.equal(world.displayVersion, 2);
    assert.deepEqual(world.targets, []);
    assert.equal(world.activeWindow, undefined);
    assert.equal(worker.latestFrame()?.width, 320);
    assert.equal(worker.latestFrame()?.timestamp, stats.lastFrame?.timestamp);

    // Pacing: preview captures are spaced by the target interval, not burst.
    const previewTimes = captureTimes.slice(1).map((entry) => entry.at);
    assert.ok(previewTimes.length >= 6);
    const spacings: number[] = [];
    for (let index = 1; index < previewTimes.length; index++) {
      spacings.push(previewTimes[index]! - previewTimes[index - 1]!);
    }
    const averageSpacing = spacings.reduce((total, value) => total + value, 0) / spacings.length;
    assert.ok(averageSpacing >= 12, `average spacing ${averageSpacing.toFixed(1)}ms`);
    assert.ok(averageSpacing <= 60, `average spacing ${averageSpacing.toFixed(1)}ms`);
    assert.ok(captureTimes.slice(1).every((entry) => Math.abs(entry.scale - 320 / 1920) < 1e-9));

    assert.ok(updates.some((update) => update.running && update.frames > 0));

    const framesBeforeStop = stats.frames;
    worker.stop();
    assert.equal(worker.isRunning, false);
    const callsAfterStop = captureTimes.length;
    await sleep(80);
    assert.equal(captureTimes.length, callsAfterStop);
    assert.equal(worker.getStats().frames, framesBeforeStop);
    assert.equal(await worker.getWorld({ fresh: true }), null);
    assert.equal(await worker.getWorld({ fresh: false }), null);
  } finally {
    worker.stop();
  }
});

test("perception: capture failures and invalid frames surface errors and recover", async () => {
  let captures = 0;
  const source: PerceptionSource = {
    async capture(options = {}) {
      const scale = options.scale ?? 0.5;
      captures += 1;
      if (captures === 1) return virtualFrame(0.05, 0);
      if (captures === 2) throw new Error("capture backend offline");
      if (captures === 3) return { ...frame(96, 54, 0), data: new Uint8Array(16) };
      return virtualFrame(scale, 64);
    },
  };
  const options = perceptionOptionsFromConfig(createDefaultConfig(), {
    targetFps: 60,
    previewLongSide: 96,
    retryDelayMs: 5,
    updateIntervalMs: 0,
    somEnabled: false,
    firstFrameWaitMs: 400,
  });
  const worker = new PerceptionWorker(source, options);
  const errors: string[] = [];
  worker.onUpdate((stats) => {
    if (stats.captureError) errors.push(stats.captureError);
  });
  try {
    worker.start();
    await waitFor(() => worker.getStats().frames >= 2);
    const stats = worker.getStats();
    assert.equal(stats.running, true);
    assert.equal(stats.captureError, undefined);
    assert.ok(errors.includes("capture backend offline"));
    assert.ok(errors.includes("Screen capture returned an invalid frame."));
    assert.equal(stats.frames, captures - 3);
    assert.equal(stats.changedFrames, 1);
    assert.equal(stats.displayVersion, 1);
    assert.ok(stats.previewScale !== null && Math.abs(stats.previewScale - 0.05) < 1e-9);
    assert.equal(stats.lastFrame?.width, 96);
    assert.equal(stats.lastFrame?.height, 54);
    assert.equal(stats.ring.capacity, 8);
    assert.equal(stats.ring.size, Math.min(stats.frames, 8));
    assert.ok(stats.ring.size >= 2);
  } finally {
    worker.stop();
  }
});

test("perception: scheduled scans are rate limited, serialized and keep target ids stable", async () => {
  let captures = 0;
  let scanCalls = 0;
  let activeScans = 0;
  let maxActiveScans = 0;
  let version = 1;
  const scanStarts: number[] = [];
  const scanOptions: Array<Record<string, unknown> | undefined> = [];
  const source: PerceptionSource = {
    async capture(options = {}) {
      captures += 1;
      if (captures === 1) return virtualFrame(0.05, 0);
      return virtualFrame(options.scale ?? 0.5, 0);
    },
    async scanTargets(options) {
      scanCalls += 1;
      scanOptions.push(options);
      scanStarts.push(performance.now());
      activeScans += 1;
      maxActiveScans = Math.max(maxActiveScans, activeScans);
      const current = version;
      await sleep(25);
      activeScans -= 1;
      if (current === 1) {
        return {
          targets: [
            { label: "Save", role: "Button", x: 100, y: 200, width: 100, height: 50 },
            { label: "Cancel", role: "Button", x: 300, y: 200, width: 100, height: 50 },
          ],
          activeWindow: "  Notepad\n- doc.txt  ",
          truncated: false,
          elapsedMs: 25,
        };
      }
      if (current === 2) {
        return {
          targets: [
            { label: "Save", role: "Button", x: 105, y: 200, width: 100, height: 50 },
            { label: "Cancel", role: "Button", x: 300, y: 200, width: 100, height: 50 },
          ],
          activeWindow: "Notepad - doc.txt",
          truncated: true,
          elapsedMs: 25,
        };
      }
      return {
        targets: [
          { label: "Save", role: "Button", x: 105, y: 200, width: 100, height: 50 },
          { label: "OK", role: "Button", x: 500, y: 200, width: 80, height: 40 },
        ],
        activeWindow: "Notepad - doc.txt",
        truncated: false,
        elapsedMs: 25,
      };
    },
  };
  const options = perceptionOptionsFromConfig(createDefaultConfig(), {
    targetFps: 60,
    analyzeHz: 5,
    somEnabled: true,
    somMaxTargets: 4,
    scanMaxNodes: 77,
    scanTimeoutMs: 1234,
    previewLongSide: 96,
    scanWaitMs: 1000,
    staleScanMs: 1000,
    updateIntervalMs: 0,
  });
  const worker = new PerceptionWorker(source, options);
  try {
    worker.start();
    await waitFor(() => worker.getStats().scan.scans >= 1);
    assert.equal(scanCalls, 1);
    assert.deepEqual(scanOptions[0], { maxTargets: 4, maxNodes: 77, timeoutMs: 1234 });

    const world1 = await worker.getWorld({ fresh: true });
    assert.ok(world1);
    assert.equal(world1.activeWindow, "Notepad - doc.txt");
    assert.equal(world1.displayVersion, 2);
    assert.deepEqual(
      world1.targets.map((target) => ({
        id: target.id,
        label: target.label,
        role: target.role,
        x: target.x,
        width: target.width,
      })),
      [
        { id: "e1", label: "Save", role: "Button", x: 100, width: 100 },
        { id: "e2", label: "Cancel", role: "Button", x: 300, width: 100 },
      ],
    );
    let stats = worker.getStats();
    assert.equal(stats.scan.lastScanMs !== undefined && stats.scan.lastScanMs >= 15, true);
    assert.equal(stats.scan.truncated, false);
    assert.equal(stats.world?.targets, 2);

    version = 2;
    await waitFor(() => worker.getStats().scan.scans >= 2);
    const world2 = await worker.getWorld({ fresh: true });
    assert.ok(world2);
    assert.equal(world2.displayVersion, 3);
    assert.deepEqual(world2.targets.map((target) => [target.id, target.x]), [
      ["e1", 105],
      ["e2", 300],
    ]);
    assert.equal(worker.getStats().scan.truncated, true);

    version = 3;
    await waitFor(() => worker.getStats().scan.scans >= 3);
    const world3 = await worker.getWorld({ fresh: true });
    assert.ok(world3);
    assert.equal(world3.displayVersion, 4);
    assert.deepEqual(world3.targets.map((target) => [target.id, target.label]), [
      ["e1", "Save"],
      ["e3", "OK"],
    ]);
    stats = worker.getStats();
    assert.equal(stats.scan.truncated, false);
    assert.equal(stats.scan.scans, 3);
    assert.ok(stats.frames >= 10);

    const spacing = scanStarts[1]! - scanStarts[0]!;
    assert.ok(spacing >= 150, `scan spacing ${spacing.toFixed(1)}ms`);
    assert.equal(maxActiveScans, 1);
    assert.equal(scanCalls, 3);
  } finally {
    worker.stop();
  }
});

test("perception: fresh worlds wait for an in-flight scan and stale worlds refresh targets", async () => {
  let scanVersion = 1;
  let scanCalls = 0;
  const source: PerceptionSource = {
    async capture(options = {}) {
      return virtualFrame(options.scale ?? 0.05, 0);
    },
    async scanTargets() {
      scanCalls += 1;
      const current = scanVersion;
      await sleep(150);
      if (current === 1) {
        return {
          targets: [{ label: "Open", role: "Button", x: 10, y: 20, width: 100, height: 40 }],
          activeWindow: "App",
          truncated: false,
          elapsedMs: 150,
        };
      }
      return {
        targets: [{ label: "Close", role: "Button", x: 400, y: 300, width: 100, height: 60 }],
        activeWindow: "App 2",
        truncated: false,
        elapsedMs: 150,
      };
    },
  };
  const options = perceptionOptionsFromConfig(createDefaultConfig(), {
    targetFps: 60,
    analyzeHz: 0.5,
    somEnabled: true,
    previewLongSide: 96,
    scanWaitMs: 1000,
    staleScanMs: 60,
    firstFrameWaitMs: 500,
    updateIntervalMs: 0,
  });
  const worker = new PerceptionWorker(source, options);
  try {
    worker.start();

    const quickStarted = performance.now();
    const quick = await worker.getWorld({ fresh: false });
    const quickMs = performance.now() - quickStarted;
    assert.ok(quick);
    assert.ok(quickMs < 100, `non-fresh getWorld took ${quickMs.toFixed(1)}ms`);
    assert.equal(quick.targets.length, 0);
    assert.equal(scanCalls, 1);
    assert.equal(worker.getStats().scan.scans, 0);

    const freshStarted = performance.now();
    const fresh = await worker.getWorld({ fresh: true });
    const freshMs = performance.now() - freshStarted;
    assert.ok(fresh);
    assert.ok(freshMs >= 50, `fresh getWorld returned too early (${freshMs.toFixed(1)}ms)`);
    assert.ok(freshMs < 700, `fresh getWorld took ${freshMs.toFixed(1)}ms`);
    assert.equal(fresh.activeWindow, "App");
    assert.equal(fresh.targets.length, 1);
    assert.deepEqual(fresh.targets[0], {
      id: "e1",
      label: "Open",
      role: "Button",
      source: "uia",
      x: 10,
      y: 20,
      width: 100,
      height: 40,
    });
    assert.equal(worker.getStats().scan.scans, 1);
    assert.equal(scanCalls, 1);

    // A scan finished moments ago is considered fresh: no extra scan or wait.
    const againStarted = performance.now();
    const again = await worker.getWorld({ fresh: true });
    const againMs = performance.now() - againStarted;
    assert.ok(again);
    assert.ok(againMs < 50, `cached fresh getWorld took ${againMs.toFixed(1)}ms`);
    assert.equal(scanCalls, 1);
    assert.equal(again.targets[0]?.id, "e1");

    // After the freshness window expires with no scan in flight, getWorld
    // triggers a new scan itself.
    scanVersion = 2;
    await sleep(80);
    const refreshed = await worker.getWorld({ fresh: true });
    assert.ok(refreshed);
    assert.equal(refreshed.activeWindow, "App 2");
    assert.equal(refreshed.targets.length, 1);
    assert.equal(refreshed.targets[0]?.id, "e2");
    assert.equal(refreshed.targets[0]?.label, "Close");
    assert.equal(refreshed.displayVersion, 3);
    assert.equal(scanCalls, 2);
    assert.equal(worker.getStats().scan.scans, 2);
  } finally {
    worker.stop();
  }
});

test("perception: fresh world waits are bounded and late scan results are ignored after stop", async () => {
  let scanCalls = 0;
  let releaseScan!: (result: TargetScanResult) => void;
  const hanging = new Promise<TargetScanResult>((resolve) => {
    releaseScan = resolve;
  });
  const source: PerceptionSource = {
    async capture(options = {}) {
      return virtualFrame(options.scale ?? 0.05, 0);
    },
    async scanTargets() {
      scanCalls += 1;
      return hanging;
    },
  };
  const options = perceptionOptionsFromConfig(createDefaultConfig(), {
    targetFps: 60,
    analyzeHz: 2,
    somEnabled: true,
    previewLongSide: 96,
    scanWaitMs: 30,
    firstFrameWaitMs: 500,
    staleScanMs: 1000,
    updateIntervalMs: 0,
  });
  const worker = new PerceptionWorker(source, options);
  try {
    worker.start();
    const started = performance.now();
    const world = await worker.getWorld({ fresh: true });
    const elapsed = performance.now() - started;
    assert.ok(world);
    assert.deepEqual(world.targets, []);
    assert.equal(scanCalls, 1);
    assert.ok(elapsed >= 15 && elapsed < 250, `elapsed ${elapsed.toFixed(1)}ms`);

    // The capture loop keeps running while the scan is still blocked.
    const framesAtReturn = worker.getStats().frames;
    await waitFor(() => worker.getStats().frames >= framesAtReturn + 3);
    assert.equal(worker.getStats().scan.scans, 0);

    worker.stop();
    releaseScan({
      targets: [{ label: "Late", role: "Button", x: 10, y: 10, width: 20, height: 20 }],
      activeWindow: "Late",
      truncated: false,
      elapsedMs: 1,
    });
    await sleep(20);
    const stats = worker.getStats();
    assert.equal(stats.scan.scans, 0);
    assert.equal(stats.world?.targets ?? 0, 0);
    assert.equal(await worker.getWorld({ fresh: true }), null);
  } finally {
    worker.stop();
  }
});

test("perception: scan errors keep the capture loop alive and fresh requests bounded", async () => {
  let scanCalls = 0;
  const source: PerceptionSource = {
    async capture(options = {}) {
      return virtualFrame(options.scale ?? 0.05, 0);
    },
    async scanTargets() {
      scanCalls += 1;
      const call = scanCalls;
      await sleep(8);
      if (call <= 2) throw new Error("uia_failed: access denied");
      return {
        targets: [{ label: "Later", role: "Button", x: 50, y: 60, width: 70, height: 30 }],
        activeWindow: "Recovered",
        truncated: false,
        elapsedMs: 8,
      };
    },
  };
  const options = perceptionOptionsFromConfig(createDefaultConfig(), {
    targetFps: 60,
    analyzeHz: 10,
    somEnabled: true,
    previewLongSide: 96,
    scanWaitMs: 1000,
    staleScanMs: 1000,
    updateIntervalMs: 0,
  });
  const worker = new PerceptionWorker(source, options);
  const errors: string[] = [];
  worker.onUpdate((stats) => {
    if (stats.scan.error) errors.push(stats.scan.error);
  });
  try {
    worker.start();

    const firstStarted = performance.now();
    const first = await worker.getWorld({ fresh: true });
    const firstMs = performance.now() - firstStarted;
    assert.ok(first);
    assert.ok(firstMs < 300, `failed fresh getWorld took ${firstMs.toFixed(1)}ms`);
    assert.equal(first.targets.length, 0);
    let stats = worker.getStats();
    assert.equal(stats.scan.scans, 0);
    assert.equal(stats.scan.error, "uia_failed: access denied");
    assert.equal(stats.world?.targets ?? 0, 0);

    // A recent failure counts as fresh, so fresh requests do not pile up on
    // the failing scanner; the scheduled scan retries on its own.
    const secondStarted = performance.now();
    const second = await worker.getWorld({ fresh: true });
    const secondMs = performance.now() - secondStarted;
    assert.ok(second);
    assert.ok(secondMs < 60, `post-failure fresh getWorld took ${secondMs.toFixed(1)}ms`);
    assert.equal(second.targets.length, 0);

    await waitFor(() => worker.getStats().scan.scans >= 1);
    stats = worker.getStats();
    assert.equal(stats.scan.error, undefined);
    assert.ok(errors.includes("uia_failed: access denied"));
    assert.ok(stats.frames >= 6, `frames ${stats.frames}`);
    const world = await worker.getWorld({ fresh: true });
    assert.ok(world);
    assert.equal(world.activeWindow, "Recovered");
    assert.equal(world.targets.length, 1);
    assert.equal(world.targets[0]?.id, "e1");
    assert.equal(world.targets[0]?.label, "Later");
  } finally {
    worker.stop();
  }
});

test("perception: scanned targets are sanitized, clamped and capped", async () => {
  const longLabel = "L".repeat(120);
  const source: PerceptionSource = {
    async capture(options = {}) {
      return virtualFrame(options.scale ?? 0.05, 0);
    },
    async scanTargets() {
      return {
        targets: [
          { label: "  OK\n Button ", role: "  Button  ", x: -20, y: 100, width: 120, height: 50 },
          { label: "   ", role: "Button", x: 0, y: 0, width: 20, height: 20 },
          { label: "Nan", role: "Button", x: Number.NaN, y: 0, width: 20, height: 20 },
          { label: "Tiny", role: "Button", x: 10, y: 10, width: 1, height: 20 },
          { label: "Clamp", role: "Button", x: 950, y: 900, width: 200, height: 200 },
          { label: "A\u0000B\tC", role: "Edit", x: 100, y: 100, width: 50, height: 20 },
          { label: longLabel, role: "Button", x: 300, y: 300, width: 50, height: 20 },
          { label: "WrongRole", role: 42, x: 310, y: 310, width: 50, height: 20 },
          { label: "Third", role: "   ", x: 400, y: 400, width: 30, height: 30 },
          null,
          "text",
          { label: "NoRect" },
          { label: "NegSize", x: 500, y: 500, width: -5, height: 20 },
        ],
        activeWindow: "  My\tWindow\n" + "W".repeat(200),
        truncated: true,
        elapsedMs: 3,
      } as TargetScanResult;
    },
  };
  const options = perceptionOptionsFromConfig(createDefaultConfig(), {
    targetFps: 60,
    analyzeHz: 2,
    somEnabled: true,
    somMaxTargets: 5,
    previewLongSide: 96,
    scanWaitMs: 500,
    updateIntervalMs: 0,
  });
  const worker = new PerceptionWorker(source, options);
  try {
    worker.start();
    const world = await worker.getWorld({ fresh: true });
    assert.ok(world);
    assert.equal(world.targets.length, 5);
    assert.deepEqual(world.targets.map((target) => target.id), ["e1", "e2", "e3", "e4", "e5"]);

    assert.deepEqual(world.targets[0], {
      id: "e1",
      label: "OK Button",
      role: "Button",
      source: "uia",
      x: 0,
      y: 100,
      width: 100,
      height: 50,
    });
    assert.deepEqual(world.targets[1], {
      id: "e2",
      label: "Clamp",
      role: "Button",
      source: "uia",
      x: 950,
      y: 900,
      width: 50,
      height: 100,
    });
    assert.equal(world.targets[2]?.label, "A B C");
    assert.equal(world.targets[2]?.role, "Edit");
    assert.equal(world.targets[3]?.label, "L".repeat(80));
    assert.equal(world.targets[4]?.label, "WrongRole");
    assert.equal(world.targets[4] && "role" in world.targets[4], false);

    assert.ok(world.activeWindow !== undefined);
    assert.equal(world.activeWindow.length, 120);
    assert.ok(world.activeWindow.startsWith("My Window "));
    assert.equal(worker.getStats().scan.truncated, true);
  } finally {
    worker.stop();
  }
});

test("perception: restart resets state and drops stale scan results from the previous run", async () => {
  let scanCalls = 0;
  let releaseFirst!: (result: TargetScanResult) => void;
  const firstScan = new Promise<TargetScanResult>((resolve) => {
    releaseFirst = resolve;
  });
  const source: PerceptionSource = {
    async capture(options = {}) {
      return virtualFrame(options.scale ?? 0.05, 0);
    },
    async scanTargets() {
      scanCalls += 1;
      if (scanCalls === 1) return firstScan;
      return {
        targets: [{ label: "Second", role: "Button", x: 10, y: 10, width: 40, height: 20 }],
        activeWindow: "Run 2",
        truncated: false,
        elapsedMs: 1,
      };
    },
  };
  const options = perceptionOptionsFromConfig(createDefaultConfig(), {
    targetFps: 60,
    analyzeHz: 2,
    somEnabled: true,
    previewLongSide: 96,
    scanWaitMs: 200,
    firstFrameWaitMs: 500,
    staleScanMs: 1000,
    updateIntervalMs: 0,
  });
  const worker = new PerceptionWorker(source, options);
  try {
    worker.start();
    await waitFor(() => worker.getStats().frames >= 2);
    const firstWorld = await worker.getWorld({ fresh: false });
    assert.ok(firstWorld);
    assert.equal(firstWorld.targets.length, 0);
    assert.equal(firstWorld.activeWindow, undefined);
    assert.ok(worker.getStats().frames >= 2);
    worker.stop();
    assert.equal(worker.isRunning, false);

    worker.start();
    await waitFor(() => worker.getStats().running && worker.getStats().frames >= 1);
    await waitFor(() => worker.getStats().scan.scans >= 1);
    const secondWorld = await worker.getWorld({ fresh: true });
    assert.ok(secondWorld);
    assert.equal(secondWorld.activeWindow, "Run 2");
    assert.equal(secondWorld.targets.length, 1);
    assert.equal(secondWorld.targets[0]?.id, "e1");
    assert.equal(secondWorld.targets[0]?.label, "Second");
    assert.equal(worker.getStats().scan.scans, 1);
    assert.equal(scanCalls, 2);

    // The abandoned first-run scan resolves late and must be ignored.
    releaseFirst({
      targets: [{ label: "Stale", role: "Button", x: 600, y: 600, width: 100, height: 100 }],
      activeWindow: "Stale",
      truncated: false,
      elapsedMs: 1,
    });
    await sleep(20);
    const stats = worker.getStats();
    assert.equal(stats.scan.scans, 1);
    assert.equal(stats.world?.activeWindow, "Run 2");
    assert.equal(stats.world?.targets, 1);
    const latest = await worker.getWorld({ fresh: false });
    assert.ok(latest);
    assert.equal(latest.activeWindow, "Run 2");
    assert.deepEqual(latest.targets.map((target) => target.label), ["Second"]);
  } finally {
    worker.stop();
  }
});

test("perception: local OCR text and lines join the world without blocking the capture loop", async () => {
  let ocrCalls = 0;
  let failNext = false;
  let releaseOcr: (() => void) | null = null;
  const source: PerceptionSource = {
    async capture(options = {}) {
      return virtualFrame(options.scale ?? 0.05, 0);
    },
    async recognizeText() {
      ocrCalls += 1;
      if (releaseOcr) {
        await new Promise<void>((resolve) => {
          const previous = releaseOcr;
          releaseOcr = () => {
            previous?.();
            resolve();
          };
        });
      }
      if (failNext) {
        failNext = false;
        throw new Error("ocr bridge offline");
      }
      return {
        backend: "windows-ocr",
        language: "tr",
        width: 640,
        height: 320,
        text: "Kaydet\n  İptal  ",
        lines: [
          { text: " Kaydet ", x: 64, y: 32, width: 128, height: 32 },
          { text: "İptal", x: 480, y: 160, width: 120, height: 30 },
          { text: "", x: 0, y: 0, width: 10, height: 10 },
        ],
        elapsedMs: 12,
      };
    },
  };
  const options = perceptionOptionsFromConfig(createDefaultConfig(), {
    targetFps: 60,
    analyzeHz: 2,
    somEnabled: true,
    somMaxTargets: 8,
    ocrEnabled: true,
    ocrIntervalMs: 30,
    // Negative staleness means every fresh world request waits for a new pass,
    // even when a scheduled pass finished in the same millisecond.
    staleOcrMs: -1,
    previewLongSide: 96,
    firstFrameWaitMs: 500,
    scanWaitMs: 500,
    updateIntervalMs: 0,
  });
  const worker = new PerceptionWorker(source, options);
  try {
    worker.start();
    await waitFor(() => worker.getStats().ocr.runs >= 1);
    const world = await worker.getWorld({ fresh: false });
    assert.ok(world);
    assert.equal(world.ocrText, "Kaydet\nİptal");
    assert.deepEqual(
      world.targets.map((target) => ({
        label: target.label,
        role: target.role,
        source: target.source,
        x: target.x,
        y: target.y,
        width: target.width,
        height: target.height,
      })),
      [
        { label: "Kaydet", role: "OcrText", source: "ocr", x: 100, y: 100, width: 200, height: 100 },
        { label: "İptal", role: "OcrText", source: "ocr", x: 750, y: 500, width: 187.5, height: 93.75 },
      ],
    );
    let stats = worker.getStats();
    assert.equal(stats.ocr.enabled, true);
    assert.equal(stats.ocr.runs >= 1, true);
    assert.equal(stats.ocr.lines, 2);
    assert.equal(stats.ocr.textChars, "Kaydet\nİptal".length);
    assert.equal(stats.ocr.backend, "windows-ocr");
    assert.equal(stats.ocr.error, undefined);
    assert.equal(stats.world?.targets, 2);
    await waitFor(() => worker.getStats().frames >= 2);
    assert.ok(worker.getStats().frames >= 2, "capture loop keeps running during OCR");

    // A failed OCR pass keeps the previous text/targets and reports the error.
    failNext = true;
    await waitFor(() => worker.getStats().ocr.error === "ocr bridge offline");
    const kept = await worker.getWorld({ fresh: false });
    assert.ok(kept);
    assert.equal(kept.ocrText, "Kaydet\nİptal");
    assert.equal(kept.targets.length, 2);

    // A stale world asks the worker for a fresh OCR pass before returning.
    const runsBefore = worker.getStats().ocr.runs;
    const fresh = await worker.getWorld({ fresh: true });
    assert.ok(fresh);
    assert.equal(fresh.ocrText, "Kaydet\nİptal");
    stats = worker.getStats();
    assert.ok(stats.ocr.runs > runsBefore, "fresh world should wait for a completed OCR pass");
    assert.equal(stats.ocr.error, undefined);

    // OCR is serialized: a slow recognition never overlaps a second one.
    let active = 0;
    let maxActive = 0;
    const slowSource: PerceptionSource = {
      capture: source.capture,
      async recognizeText() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(60);
        active -= 1;
        return {
          backend: "windows-ocr",
          width: 100,
          height: 100,
          text: "yavaş",
          lines: [{ text: "yavaş", x: 10, y: 10, width: 40, height: 20 }],
          elapsedMs: 60,
        };
      },
    };
    const slow = new PerceptionWorker(
      slowSource,
      perceptionOptionsFromConfig(createDefaultConfig(), {
        targetFps: 60,
        analyzeHz: 10,
        ocrEnabled: true,
        ocrIntervalMs: 10,
        previewLongSide: 96,
        updateIntervalMs: 0,
        firstFrameWaitMs: 500,
      }),
    );
    try {
      slow.start();
      await waitFor(() => slow.getStats().ocr.runs >= 2, 2000);
      assert.equal(maxActive, 1);
    } finally {
      slow.stop();
    }
  } finally {
    worker.stop();
  }
});

test("perception: idleFps slows polling and setActivityMode('active') wakes immediately", async () => {
  const times: number[] = [];
  const source: PerceptionSource = {
    async capture(options = {}) {
      times.push(performance.now());
      return virtualFrame(options.scale ?? 0.05, 0);
    },
  };
  const worker = new PerceptionWorker(
    source,
    perceptionOptionsFromConfig(createDefaultConfig(), {
      targetFps: 50,
      idleFps: 4,
      busyFps: 10,
      previewLongSide: 96,
      updateIntervalMs: 0,
      somEnabled: false,
      ocrEnabled: false,
    }),
  );
  try {
    worker.start();
    await waitFor(() => times.length >= 3, 2000);
    const idleGap = times[2]! - times[1]!;
    assert.ok(idleGap >= 150, `expected slow idle cadence, got ${idleGap.toFixed(1)}ms`);

    const countBeforeActive = times.length;
    const wokeAt = performance.now();
    worker.setActivityMode("active");
    await waitFor(() => times.length >= countBeforeActive + 3, 1000);
    const activeElapsed = performance.now() - wokeAt;
    assert.ok(activeElapsed < 300, `expected fast active wake, took ${activeElapsed.toFixed(1)}ms`);
  } finally {
    worker.stop();
  }
});
