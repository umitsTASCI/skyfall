import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultHelperPath,
  HelperError,
  NativeHelperClient,
} from "../src/native/helper-client.ts";
import { createDefaultConfig } from "../src/config/schema.ts";
import {
  PerceptionWorker,
  perceptionOptionsFromConfig,
} from "../src/perception/worker.ts";

const helperPath = defaultHelperPath();
const hasHelper = existsSync(helperPath);

test("helper client pings and validates input in dry-run mode", { skip: !hasHelper }, async () => {
  const client = new NativeHelperClient({ dryRun: true, noHook: true });
  const events: string[] = [];
  const unsubscribe = client.onEvent((event) => events.push(event.type));
  try {
    const ping = await client.start();
    assert.equal(ping.pong, true);
    assert.equal(ping.dryRun, true);
    assert.equal(ping.hookActive, false);
    assert.equal(ping.mouseHookActive, false);
    assert.equal(ping.pointerLocked, false);
    assert.equal(ping.armed, true);
    // Dry-run mouse lock is always a no-op: it can never freeze the mouse.
    assert.deepEqual(await client.pointerLock(), {
      locked: false,
      dryRun: true,
      mouseHookActive: false,
    });
    assert.deepEqual(await client.pointerUnlock(), {
      locked: false,
      dryRun: true,
      mouseHookActive: false,
    });

    await client.input({ action: "move", x: 100, y: 200 });
    await client.input({ action: "click", x: 500, y: 500 });
    await client.input({ action: "drag", from: { x: 0, y: 0 }, to: { x: 100, y: 100 }, durationMs: 0 });
    await client.input({ action: "scroll", direction: "down", amount: 3, at: { x: 10, y: 10 } });
    await client.input({ action: "type", text: "Skyfall test\n" });
    await client.input({ action: "press", key: "enter" });
    await client.input({ action: "hotkey", keys: ["ctrl", "s"] });

    await assert.rejects(
      () => client.input({ action: "press", key: "definitely-not-a-key" }),
      (error: unknown) => error instanceof HelperError && error.code === "invalid_key",
    );
    await assert.rejects(
      () => client.input({ action: "click", x: 1001, y: 0 }),
      (error: unknown) => error instanceof HelperError && error.code === "invalid_action",
    );
    await assert.rejects(
      () => client.input({ action: "hotkey", keys: ["ctrl", "s", "a"] }),
      (error: unknown) => error instanceof HelperError && error.code === "invalid_action",
    );
    await client.arm();
    assert.ok(events.includes("hello"));
  } finally {
    unsubscribe();
    client.stop();
  }
});

test("helper dry-run accepts precision stroke and keyboard timing payloads", { skip: !hasHelper }, async () => {
  const client = new NativeHelperClient({ dryRun: true, noHook: true });
  try {
    await client.start();
    const stroke = await client.request<{
      performed: boolean;
      points: number;
      controlPoints: number;
      curve: string;
      durationMs: number;
      dryRun: boolean;
    }>(
      "pointer_stroke_smooth",
      {
        points: [
          { x: 10, y: 20 },
          { x: 60, y: 80 },
          { x: 140, y: 30 },
          { x: 220, y: 90 },
        ],
        curve: "smooth",
        durationMs: 350,
        holdMs: 15,
        settleMs: 10,
        button: "left",
      },
      5000,
    );
    assert.equal(stroke.performed, true);
    assert.equal(stroke.controlPoints, 4);
    assert.ok(stroke.points > 4);
    assert.equal(stroke.curve, "smooth");
    assert.equal(stroke.durationMs, 350);
    assert.equal(stroke.dryRun, true);

    const linear = await client.request<{ performed: boolean; controlPoints: number }>(
      "pointer_stroke_smooth",
      {
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
        ],
        curve: "linear",
        durationMs: 0,
      },
      5000,
    );
    assert.equal(linear.performed, true);

    await client.input({ action: "type", text: "Skyfall\n", delayMs: 25 });
    await client.input({ action: "press", key: "space", holdMs: 250 });
    await client.input({ action: "hotkey", keys: ["ctrl", "shift", "t"], holdMs: 300 });
    await assert.rejects(
      () =>
        client.request(
          "pointer_stroke_smooth",
          {
            points: [
              { x: 0, y: 0 },
              { x: 10, y: 10 },
            ],
            curve: "zigzag",
          },
          5000,
        ),
      (error: unknown) => error instanceof HelperError && error.code === "invalid_action",
    );
    await assert.rejects(
      () =>
        client.request("pointer_stroke_smooth", { points: [{ x: 0, y: 0 }] }, 5000),
      (error: unknown) => error instanceof HelperError && error.code === "invalid_action",
    );
  } finally {
    client.stop();
  }
});

test("helper capture returns a valid BGRA frame with backend metadata", { skip: !hasHelper }, async () => {
  const client = new NativeHelperClient({ dryRun: true, noHook: true });
  try {
    await client.start();
    const frame = await client.capture({ scale: 0.25 });
    assert.equal(frame.format, "bgra");
    assert.ok(frame.width > 0 && frame.height > 0);
    assert.equal(frame.stride, frame.width * 4);
    assert.equal(frame.data.length, frame.width * frame.height * 4);
    assert.ok(frame.backend === "dxgi" || frame.backend === "gdi");
    assert.equal(typeof frame.fresh, "boolean");
    assert.ok(frame.timestampMs > 0);
    if (frame.backend === "gdi") assert.equal(frame.fresh, true);
  } finally {
    client.stop();
  }
});

test("helper bench_capture reports fresh/reused frames inside the frame budget", { skip: !hasHelper }, async () => {
  const client = new NativeHelperClient({ dryRun: true, noHook: true });
  try {
    await client.start();
    const bench = await client.benchCapture({ frames: 30, scale: 0.25, intervalMs: 1000 / 60 });
    assert.equal(bench.frames, 30);
    assert.ok(bench.width > 0 && bench.height > 0);
    assert.ok(bench.targetFps > 59 && bench.targetFps < 61);
    assert.ok(bench.achievedFps > 30);
    assert.equal((bench.freshFrames ?? 0) + (bench.reusedFrames ?? 0), 30);
    assert.ok(bench.backend === "dxgi" || bench.backend === "gdi");
    assert.equal(bench.hash.length, 8);
    if (bench.backend === "gdi") {
      assert.equal(bench.freshFrames, 30);
      assert.equal(bench.reusedFrames, 0);
    }
  } finally {
    client.stop();
  }
});

test("helper falls back to GDI capture when DXGI is disabled", { skip: !hasHelper }, async () => {
  const client = new NativeHelperClient({ dryRun: true, noHook: true, noDxgi: true });
  try {
    await client.start();
    const frame = await client.capture({ scale: 0.25 });
    assert.equal(frame.backend, "gdi");
    assert.equal(frame.fresh, true);
    assert.equal(frame.data.length, frame.width * frame.height * 4);
    const bench = await client.benchCapture({ frames: 8, scale: 0.25, intervalMs: 1000 / 60 });
    assert.equal(bench.backend, "gdi");
    assert.equal(bench.freshFrames, 8);
    assert.equal(bench.reusedFrames, 0);
  } finally {
    client.stop();
  }
});

test("helper probe_secure_field reports a structured read-only result", { skip: !hasHelper }, async () => {
  const client = new NativeHelperClient({ dryRun: true, noHook: true });
  try {
    await client.start();
    const probe = await client.probeSecureField();
    assert.equal(typeof probe.secure, "boolean");
    assert.equal(typeof probe.className, "string");
    assert.equal(typeof probe.hwnd, "string");
    assert.ok(
      ["win32", "win32+uia", "uia", "uia_timeout", "none"].includes(probe.method),
      `unexpected method ${probe.method}`,
    );
  } finally {
    client.stop();
  }
});

test("helper scanTargets returns normalized UI Automation targets", { skip: !hasHelper }, async () => {
  const client = new NativeHelperClient({ dryRun: true, noHook: true });
  try {
    await client.start();
    const scan = await client.scanTargets({ maxTargets: 12, maxNodes: 160 });
    assert.ok(Array.isArray(scan.targets));
    assert.ok(scan.targets.length <= 12);
    assert.equal(typeof scan.activeWindow, "string");
    assert.equal(typeof scan.truncated, "boolean");
    assert.equal(typeof scan.elapsedMs, "number");
    assert.ok(scan.elapsedMs >= 0);
    for (const target of scan.targets) {
      assert.equal(typeof target.label, "string");
      assert.ok(target.label.length > 0 && target.label.length <= 80);
      assert.equal(typeof target.role, "string");
      assert.ok(target.role.length > 0);
      for (const value of [target.x, target.y, target.width, target.height]) {
        assert.equal(typeof value, "number");
        assert.ok(Number.isFinite(value));
      }
      assert.ok(target.x >= 0 && target.x <= 1000 && target.y >= 0 && target.y <= 1000);
      assert.ok(target.width >= 2 && target.height >= 2);
      assert.ok(target.x + target.width <= 1000.1 && target.y + target.height <= 1000.1);
    }
    const capped = await client.scanTargets({ maxTargets: 1, maxNodes: 80 });
    assert.ok(capped.targets.length <= 1);
  } finally {
    client.stop();
  }
});

test("helper OpenSky-parity commands are dry-run safe and capture_image returns JPEG", { skip: !hasHelper }, async () => {
  const client = new NativeHelperClient({ dryRun: true, noHook: true });
  try {
    await client.start();

    const list = await client.listWindows();
    assert.ok(Array.isArray(list.windows));
    assert.equal(list.count, list.windows.length);
    assert.ok(list.count <= 60);
    assert.equal(typeof list.activeWindow, "string");
    for (const item of list.windows) {
      assert.match(item.id, /^0x[0-9A-F]+$/);
      assert.ok(item.title.length > 0 && item.title.length <= 160);
    }

    if (list.windows.length > 0) {
      const control = await client.windowControl({ op: "minimize", id: list.windows[0]!.id });
      assert.equal(control.performed, false);
      assert.equal(control.dryRun, true);
      assert.equal(control.op, "minimize");
    }
    await assert.rejects(
      () => client.windowControl({ op: "explode", id: "0x1" }),
      (error: unknown) => error instanceof HelperError && error.code === "invalid_action",
    );
    await assert.rejects(
      () => client.windowControl({ op: "close", id: "0xDEADBEEF" }),
      (error: unknown) => error instanceof HelperError && error.code === "window_not_found",
    );

    const opened = await client.request<{ opened: boolean; dryRun?: boolean }>("open_target", {
      target: "https://example.com",
    });
    assert.equal(opened.opened, false);
    assert.equal(opened.dryRun, true);
    await assert.rejects(
      () => client.request("open_target", { target: "bad\u0001target" }),
      (error: unknown) => error instanceof HelperError && error.code === "invalid_action",
    );

    const read = await client.clipboardRead();
    assert.equal(read.text, "");
    const write = await client.request<{ written: boolean; dryRun?: boolean }>("clipboard_write", {
      text: "dry run",
    });
    assert.equal(write.written, false);
    assert.equal(write.dryRun, true);
    await assert.rejects(
      () => client.clipboardWrite("x".repeat(100001)),
      (error: unknown) => error instanceof HelperError && error.code === "text_too_long",
    );

    const invoke = await client.request<{ performed: boolean; dryRun?: boolean }>("uia_invoke", {
      x: 500,
      y: 500,
    });
    assert.equal(invoke.performed, false);
    assert.equal(invoke.dryRun, true);
    const setValue = await client.request<{ performed: boolean; dryRun?: boolean }>("uia_set_value", {
      x: 500,
      y: 500,
      text: "hello",
    });
    assert.equal(setValue.performed, false);
    assert.equal(setValue.dryRun, true);

    await client.input({ action: "middle_click", x: 500, y: 500 });

    // Desktop ring-cursor commands are hard no-ops in dry-run: they must
    // never touch the user's real system cursors.
    const hidden = await client.cursorHide();
    assert.equal(hidden.dryRun, true);
    assert.equal(hidden.hidden, false);
    assert.equal(hidden.active, false);
    const restored = await client.cursorRestore();
    assert.equal(restored.dryRun, true);
    assert.equal(restored.active, false);

    // Core Audio ducking commands are dry-run no-ops as well: they must never
    // touch the user's real render volume in dry-run mode.
    const audio = await client.audioStatus();
    assert.equal(audio.dryRun, true);
    assert.equal(audio.available, false);
    assert.equal(audio.ducked, false);
    const ducked = await client.duckAudio(0.25, 250);
    assert.equal(ducked.dryRun, true);
    assert.equal(ducked.ducked, true);
    assert.equal(ducked.target, 0.125);
    const volumeBack = await client.restoreAudio(250);
    assert.equal(volumeBack.dryRun, true);
    assert.equal(volumeBack.ducked, false);

    const image = await client.captureImage({ scale: 0.25, quality: 70 });
    assert.equal(image.mimeType, "image/jpeg");
    assert.ok(image.width > 0 && image.height > 0);
    assert.ok(image.dataBase64.length > 100);
    assert.ok(image.dataBase64.startsWith("/9j/"));
  } finally {
    client.stop();
  }
});

test("perception worker sustains the preview loop with the real helper", { skip: !hasHelper }, async () => {
  const client = new NativeHelperClient({ dryRun: true, noHook: true });
  try {
    await client.start();
    const worker = new PerceptionWorker(
      client,
      perceptionOptionsFromConfig(createDefaultConfig(), {
        targetFps: 60,
        previewLongSide: 320,
        analyzeHz: 2,
        scanMaxNodes: 120,
        scanTimeoutMs: 3000,
        scanWaitMs: 1500,
        updateIntervalMs: 0,
      }),
    );
    try {
      worker.start();
      await new Promise((resolve) => setTimeout(resolve, 1300));
      const stats = worker.getStats();
      assert.equal(stats.running, true);
      assert.ok(stats.frames >= 30, `frames ${stats.frames}`);
      assert.ok(stats.achievedFps >= 45, `fps ${stats.achievedFps.toFixed(1)}`);
      assert.ok(stats.previewScale !== null && stats.previewScale > 0.05 && stats.previewScale < 0.5);
      assert.equal(stats.ring.size, stats.ring.capacity);
      assert.ok(stats.scan.scans >= 1, `scans ${stats.scan.scans}`);
      assert.equal(stats.scan.error, undefined);
      assert.ok(stats.frameMs.p95 <= 25, `p95 ${stats.frameMs.p95.toFixed(1)}ms`);

      const world = await worker.getWorld({ fresh: true });
      assert.ok(world);
      assert.equal(world.frameHash.length, 16);
      assert.ok(world.timestamp > 0);
      assert.ok(world.targets.length <= 64);
      for (const target of world.targets) {
        assert.ok(target.id.startsWith("e"));
        assert.equal(typeof target.x, "number");
        assert.ok(target.x >= 0 && target.x <= 1000);
      }
      const latest = worker.latestFrame();
      assert.ok(latest && latest.data.length === latest.width * latest.height * 4);
    } finally {
      worker.stop();
    }
  } finally {
    client.stop();
  }
});

// Fake helper that answers ping, then exits while a large request is still
// being written. Before the stream error listeners existed this surfaced as an
// uncaught "write EOF"/EPIPE exception in the host process.
// Fake helper that answers ping and then emits unsolicited helper events.
const FAKE_EVENT_HELPER = String.raw`
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    if (request.cmd === "ping") {
      process.stdout.write(JSON.stringify({
        id: request.id,
        ok: true,
        result: { pong: true, pid: process.pid, version: "fake", dryRun: false, hookActive: true, armed: true },
      }) + "\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ event: "pointer_unlock", ts: 4321 }) + "\n");
        process.stdout.write(JSON.stringify({ event: "kill_switch", ts: 9876 }) + "\n");
      }, 20);
    }
  }
});
process.stdin.on("error", () => {});
setInterval(() => {}, 1000);
`;

test("helper client forwards pointer_unlock and kill_switch events", async () => {
  const dir = join(tmpdir(), `skyfall-helper-events-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "fake-event-helper.mjs");
  writeFileSync(script, FAKE_EVENT_HELPER, "utf8");
  const client = new NativeHelperClient({
    token: "event-test-token",
    requestTimeoutMs: 3000,
    spawnProcess: (_command, _args, options) =>
      spawn(process.execPath, [script], {
        stdio: options.stdio,
        windowsHide: true,
        env: options.env,
      }),
  });
  const events: Array<{ type: string; ts?: number }> = [];
  client.onEvent((event) => events.push(event as { type: string; ts?: number }));
  try {
    const ping = await client.start();
    assert.equal(ping.pong, true);
    const deadline = Date.now() + 3000;
    while (!events.some((event) => event.type === "kill_switch") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const unlock = events.find((event) => event.type === "pointer_unlock");
    const kill = events.find((event) => event.type === "kill_switch");
    assert.deepEqual(unlock, { type: "pointer_unlock", ts: 4321 });
    assert.deepEqual(kill, { type: "kill_switch", ts: 9876 });
  } finally {
    client.stop();
  }
});

const FAKE_EXITING_HELPER = String.raw`
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    if (request.cmd === "ping") {
      process.stdout.write(JSON.stringify({
        id: request.id,
        ok: true,
        result: { pong: true, pid: process.pid, version: "fake", dryRun: true, hookActive: false, armed: true },
      }) + "\n");
      setTimeout(() => process.exit(0), 25);
    }
  }
});
process.stdin.on("error", () => {});
setInterval(() => {}, 1000);
`;

test("helper client rejects pending writes cleanly when the helper exits mid-request", async () => {
  const dir = join(tmpdir(), `skyfall-helper-write-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "fake-helper.mjs");
  writeFileSync(script, FAKE_EXITING_HELPER, "utf8");
  const client = new NativeHelperClient({
    token: "write-test-token",
    requestTimeoutMs: 3000,
    spawnProcess: (_command, _args, options) =>
      spawn(process.execPath, [script], {
        stdio: options.stdio,
        windowsHide: true,
        env: options.env,
      }),
  });
  try {
    const ping = await client.start();
    assert.equal(ping.pong, true);
    // The helper exits ~25 ms after answering ping, while this payload is
    // still draining into the stdin pipe.
    await assert.rejects(
      () =>
        client.request(
          "input",
          { action: "type", text: "x".repeat(4 * 1024 * 1024) },
          2500,
        ),
      (error: unknown) =>
        error instanceof HelperError &&
        ["helper_write_failed", "helper_exited", "helper_stopped"].includes(error.code),
    );
    const deadline = Date.now() + 3000;
    while (client.running && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(client.running, false);
    await assert.rejects(
      () => client.request("ping"),
      (error: unknown) => error instanceof HelperError && error.code === "helper_not_running",
    );
  } finally {
    client.stop();
  }
});

test("helper rejects requests with the wrong token", { skip: !hasHelper }, async () => {
  const child = spawn(helperPath, ["--dry-run", "--no-hook"], {
    env: { ...process.env, SKYFALL_HELPER_TOKEN: "correct-token" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("helper auth test timed out")), 5000);
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.ok === false) {
              clearTimeout(timer);
              resolve(parsed);
              return;
            }
          }
          newline = buffer.indexOf("\n");
        }
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.stdin.write(`${JSON.stringify({ id: "1", token: "wrong-token", cmd: "ping" })}\n`);
    });
    assert.equal(response.ok, false);
    const error = response.error as { code: string };
    assert.equal(error.code, "unauthorized");
  } finally {
    child.kill();
  }
});

test("helper rejects malformed JSON without crashing", { skip: !hasHelper }, async () => {
  const child = spawn(helperPath, ["--dry-run", "--no-hook"], {
    env: { ...process.env, SKYFALL_HELPER_TOKEN: "tok" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const errors = await new Promise<{ code: string }[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("helper malformed test timed out")), 5000);
      const found: { code: string }[] = [];
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) {
            const parsed = JSON.parse(line) as { ok?: boolean; error?: { code: string } };
            if (parsed.ok === false && parsed.error) {
              found.push(parsed.error);
              clearTimeout(timer);
              resolve(found);
              return;
            }
          }
          newline = buffer.indexOf("\n");
        }
      });
      child.stdin.write("not json at all\n");
      child.stdin.write(`${JSON.stringify({ id: "2", token: "tok", cmd: "ping" })}\n`);
    });
    assert.deepEqual(errors.map((item) => item.code), ["invalid_json"]);
    assert.equal(errors.length, 1);
  } finally {
    child.kill();
  }
});
