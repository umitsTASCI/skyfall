import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  defaultHelperPath,
  HelperError,
  NativeHelperClient,
} from "../src/native/helper-client.ts";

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
    assert.equal(ping.armed, true);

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
