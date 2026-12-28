import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSeededRng,
  generateStratifiedCalibrationTargets,
  summarizeCalibrationStats,
} from "../src/native/calibration.ts";
import { AgentHost } from "../src/desktop/host.ts";
import type { NativeHelperClient } from "../src/native/helper-client.ts";

function tempConfigPath(): string {
  return join(mkdtempSync(join(tmpdir(), "skyfall-cal-test-")), "config.json");
}

function makeFakeHelper(opts: { dryRun?: boolean; armed?: boolean; initialClip?: string } = {}) {
  let running = false;
  let armed = opts.armed ?? true;
  let clip = opts.initialClip ?? "PRIVATE_USER_CLIPBOARD_SECRET";
  const listeners = new Set<(ev: unknown) => void>();
  const helper = {
    get running() {
      return running;
    },
    onEvent(cb: (ev: unknown) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async start() {
      running = true;
      return {
        pong: true,
        pid: 42,
        version: "0.9.0",
        dryRun: opts.dryRun ?? false,
        hookActive: true,
        armed,
        mouseHookActive: true,
        pointerLocked: false,
      };
    },
    stop() {
      running = false;
    },
    async arm() {
      armed = true;
    },
    async clipboardRead() {
      return { text: clip };
    },
    async clipboardWrite(text: string) {
      clip = text;
      return { written: true };
    },
    async pointerReleaseAll() {
      return { released: ["left", "right", "middle"], emitted: true, buttons: { left: false, right: false, middle: false, any: false } };
    },
    async pointerUnlock() {
      return { locked: false };
    },
    async probeSecureField() {
      return { secure: true, method: "uia", className: "Chrome_RenderWidgetHostHWND", hwnd: "0x10" };
    },
    async request() {
      return {};
    },
    readClip() {
      return clip;
    },
  };
  return { helper: helper as unknown as NativeHelperClient, readClip: () => clip };
}

test("createSeededRng is deterministic and bounded in [0, 1)", () => {
  const a = createSeededRng(0x12345678);
  const b = createSeededRng(0x12345678);
  const c = createSeededRng(0x87654321);
  const seqA = Array.from({ length: 25 }, () => a());
  const seqB = Array.from({ length: 25 }, () => b());
  const seqC = Array.from({ length: 25 }, () => c());
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);
  for (const v of seqA) {
    assert.ok(Number.isFinite(v) && v >= 0 && v < 1, `out of range: ${v}`);
  }
});

test("generateStratifiedCalibrationTargets covers all quadrants and respects bounds", () => {
  const w = 800;
  const h = 268;
  const margin = 24;
  const t1 = generateStratifiedCalibrationTargets(w, h, margin, 12, 40, createSeededRng(101), 18);
  const t2 = generateStratifiedCalibrationTargets(w, h, margin, 12, 40, createSeededRng(202), 18);
  assert.equal(t1.length, 12);
  assert.notDeepEqual(t1, t2);
  const zones = new Set(t1.map((t) => t.zone));
  for (const z of ["top-left", "top-right", "bottom-left", "bottom-right", "center"]) {
    assert.ok(zones.has(z), `missing zone ${z}`);
  }
  for (const t of t1) {
    assert.ok(t.x >= margin && t.x <= w - margin, `x out of bounds: ${t.x}`);
    assert.ok(t.y >= margin && t.y <= h - margin, `y out of bounds: ${t.y}`);
    assert.equal(t.sizePx, 18);
  }
});

test("summarizeCalibrationStats computes exact min/mean/p95/max", () => {
  const rect = { x: 0, y: 0, width: 1001, height: 1001 };
  const samples = [0, 1, 2, 3, 10].map((err) => ({
    target: { x: 500, y: 500 },
    actual: { x: 500 + err, y: 500 },
  }));
  const stats = summarizeCalibrationStats(samples, rect);
  assert.equal(stats.minPx, 0);
  assert.equal(stats.maxPx, 10);
  assert.equal(stats.meanPx, 3.2);
  assert.equal(stats.p95Px, 10);
  assert.deepEqual(summarizeCalibrationStats([], rect), { meanPx: 0, maxPx: 0, p95Px: 0, minPx: 0 });
});

test("host: calibrationProbe enforces safety gates and keeps clipboard private", async () => {
  // Missing helper
  {
    const host = new AgentHost({ configPath: tempConfigPath(), helper: null });
    const res = await host.calibrationProbe({ op: "reset_calibration" });
    assert.equal(res.ok, false);
    assert.equal(res.ok === false && res.code, "helper_not_running");
    host.dispose();
  }
  // Dry-run helper
  {
    const fake = makeFakeHelper({ dryRun: true });
    const host = new AgentHost({ configPath: tempConfigPath(), helper: fake.helper });
    await host.start();
    const res = await host.calibrationProbe({ op: "reset_calibration" });
    assert.equal(res.ok, false);
    assert.equal(res.ok === false && res.code, "dry_run");
    host.dispose();
  }
  // Disarmed kill switch
  {
    const fake = makeFakeHelper({ dryRun: false, armed: false });
    const host = new AgentHost({ configPath: tempConfigPath(), helper: fake.helper });
    await host.start();
    const res = await host.calibrationProbe({ op: "reset_calibration" });
    assert.equal(res.ok, false);
    assert.equal(res.ok === false && res.code, "kill_switch_active");
    host.dispose();
  }
  // Privacy-safe clipboard backup & restore + invalid op + secure field probe
  {
    const secret = "TOP_SECRET_USER_CLIP_999";
    const fake = makeFakeHelper({ dryRun: false, armed: true, initialClip: secret });
    const host = new AgentHost({ configPath: tempConfigPath(), helper: fake.helper });
    await host.start();
    const bad = await host.calibrationProbe({ op: "nope" });
    assert.equal(bad.ok, false);
    assert.equal(bad.ok === false && bad.code, "invalid_request");

    const beg = await host.calibrationProbe({ op: "clipboard_begin", sentinel: "SENT_1" });
    assert.equal(beg.ok, true);
    assert.ok(!JSON.stringify(beg).includes(secret), "original clipboard must never leak to renderer");
    assert.equal(beg.ok && beg.data.matched, true);

    const ver = await host.calibrationProbe({ op: "clipboard_verify_restore", sentinel: "SENT_1" });
    assert.equal(ver.ok, true);
    assert.ok(!JSON.stringify(ver).includes(secret), "original clipboard must never leak to renderer");
    assert.equal(ver.ok && ver.data.preserved, true);
    assert.equal(fake.readClip(), secret, "original clipboard must be restored verbatim");

    const sec = await host.calibrationProbe({ op: "probe_secure_field" });
    assert.equal(sec.ok, true);
    assert.equal(sec.ok && sec.data.secure, true);
    assert.equal(sec.ok && sec.data.gateBlockedAll, true);
    host.dispose();
  }
});
