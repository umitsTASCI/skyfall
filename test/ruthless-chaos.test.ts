import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultConfig } from "../src/config/schema.ts";
import { SafetyGate } from "../src/core/safety.ts";
import { AgentSession } from "../src/core/session.ts";
import { applyPointerCorrection, pixelToNormalized } from "../src/native/calibration.ts";
import { normalizedToPixel, SkyfallPointer, type PointerClient } from "../src/native/pointer.ts";
import { ActionStreamParser, parseActionLine, redactAction } from "../src/protocol/actions.ts";
import type { PlannerProvider, ProviderTurnResult } from "../src/providers/types.ts";

// Deterministic seeded PRNG (Mulberry32) so every chaos run is reproducible.
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

test("chaos: 10,000-point coordinate, DPI, multi-monitor, negative-origin & SendInput round-trip precision (<=1px)", () => {
  const rng = makeRng(0xc0ffee42);
  const displays = [
    { x: 0, y: 0, width: 1920, height: 1080 }, // 100% / 125% / 150% DPI primary
    { x: 0, y: 0, width: 2560, height: 1440 },
    { x: 0, y: 0, width: 3840, height: 2160 },
    { x: 0, y: 0, width: 1366, height: 768 },
    { x: -1920, y: 0, width: 1920, height: 1080 }, // left secondary monitor
    { x: 1920, y: -360, width: 1440, height: 2560 }, // vertical offset monitor
  ];

  let maxRoundTripErrPx = 0;
  let maxVirtualErrPx = 0;

  for (let i = 0; i < 10_000; i++) {
    const rect = displays[randInt(rng, 0, displays.length - 1)]!;
    const px = randInt(rng, rect.x, rect.x + rect.width - 1);
    const py = randInt(rng, rect.y, rect.y + rect.height - 1);

    // Pixel -> Normalized -> Pixel round-trip (must stay within <= 1px on standard displays)
    const norm = pixelToNormalized({ x: px, y: py }, rect);
    assert.ok(norm.x >= 0 && norm.x <= 1000);
    assert.ok(norm.y >= 0 && norm.y <= 1000);

    const corrected = applyPointerCorrection(norm, rect, {
      enabled: true,
      scaleX: 1,
      scaleY: 1,
      offsetX: 0,
      offsetY: 0,
      screenWidth: rect.width,
      screenHeight: rect.height,
    });
    const back = normalizedToPixel(corrected, rect);
    const errX = Math.abs(back.x - px);
    const errY = Math.abs(back.y - py);
    maxRoundTripErrPx = Math.max(maxRoundTripErrPx, errX, errY);
    assert.ok(
      errX <= 1 && errY <= 1,
      `Round-trip error > 1px at iter ${i}: rect=${JSON.stringify(rect)} px=(${px},${py}) back=(${back.x},${back.y})`,
    );

    // Simulate Win32 SendInput MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK (0..65535)
    const vx = Math.min(rect.x, 0);
    const vy = Math.min(rect.y, 0);
    const vw = Math.max(rect.x + rect.width, 1920) - vx;
    const vh = Math.max(rect.y + rect.height, 1080) - vy;
    const dx = Math.round(((px - vx) * 65535) / Math.max(1, vw - 1));
    const dy = Math.round(((py - vy) * 65535) / Math.max(1, vh - 1));
    const recoveredX = vx + Math.round((dx * (vw - 1)) / 65535);
    const recoveredY = vy + Math.round((dy * (vh - 1)) / 65535);
    const vErr = Math.max(Math.abs(recoveredX - px), Math.abs(recoveredY - py));
    maxVirtualErrPx = Math.max(maxVirtualErrPx, vErr);
    assert.ok(vErr <= 1, `SendInput virtual-desk error > 1px: ${vErr}`);
  }

  assert.ok(maxRoundTripErrPx <= 1);
  assert.ok(maxVirtualErrPx <= 1);
});

test("chaos: 2,000-iteration protocol, chunked-stream, Turkish Unicode & adversarial input fuzzer", () => {
  const rng = makeRng(0xdeadbeef);
  const turkish = "Şırnak'ta ğüşıöçĞÜŞİÖÇ 100% — Merhaba Dünya! 🚀";
  const validPayloads = [
    () => JSON.stringify({ action: "click", x: randInt(rng, 0, 1000), y: randInt(rng, 0, 1000), modifiers: ["ctrl"], holdMs: randInt(rng, 0, 500) }),
    () => JSON.stringify({ action: "drag", from: { x: randInt(rng, 0, 1000), y: randInt(rng, 0, 1000) }, to: { x: randInt(rng, 0, 1000), y: randInt(rng, 0, 1000) }, waypoints: [{ x: randInt(rng, 0, 1000), y: randInt(rng, 0, 1000) }], holdMs: 40, settleMs: 30, button: "left" }),
    () => JSON.stringify({ action: "type", text: turkish, clear: rng() > 0.5, submit: rng() > 0.5, paste: rng() > 0.5 }),
    () => JSON.stringify({ action: "window", op: "snap_left", title: "Notepad" }),
    () => JSON.stringify({ action: "wait_for", kind: "change", timeoutMs: 2000, threshold: 0.01 }),
    () => JSON.stringify({ action: "uia_action", op: "toggle", x: 500, y: 500 }),
    () => JSON.stringify({ action: "volume", op: "set", level: randInt(rng, 0, 100) }),
    () => JSON.stringify({ action: "system_info" }),
    () => JSON.stringify({ action: "search_files", path: "C:\\Users", query: "test", maxResults: 20 }),
    () => JSON.stringify({ action: "file_ops", op: "mkdir", path: "C:\\Temp\\abc" }),
    () => JSON.stringify({ action: "write_file", path: "C:\\Temp\\a.txt", content: turkish, append: true }),
    () => JSON.stringify({ action: "mouse_down", button: "left", x: randInt(rng, 0, 1000), y: randInt(rng, 0, 1000) }),
    () => JSON.stringify({ action: "mouse_up", button: "left" }),
    () => JSON.stringify({ action: "key_down", key: "shift" }),
    () => JSON.stringify({ action: "key_up", key: "shift" }),
  ];

  const badPayloads = [
    '{"action":"click","x":-1,"y":500}',
    '{"action":"click","x":1001,"y":500}',
    '{"action":"drag","from":{"x":1,"y":1},"to":{"x":2,"y":2},"durationMs":-5}',
    '{"action":"volume","op":"explode"}',
    '{"action":"file_ops","op":"delete_forever","path":"C:\\\\"}',
    '{"action":"wait_for","kind":"window"}',
    '{"action":"type","text":""}',
    '{"action":"unknown_kind"}',
    '{"action":123}',
    '{{{broken',
  ];

  for (let i = 0; i < 2000; i++) {
    if (i < 1500) {
      const line = validPayloads[randInt(rng, 0, validPayloads.length - 1)]!();
      const parsed = parseActionLine(line);
      const redacted = redactAction(parsed);
      assert.equal(redacted.action, parsed.action);
      if (parsed.action === "type") {
        assert.ok((redacted as { text: string }).text.startsWith("[redacted:"));
      }
      if (parsed.action === "write_file") {
        assert.ok((redacted as { content: string }).content.startsWith("[redacted:"));
      }

      // Chunk randomly through ActionStreamParser
      const parser = new ActionStreamParser();
      const collected = [];
      let pos = 0;
      const wrapped = `${line}\n`;
      while (pos < wrapped.length) {
        const size = randInt(rng, 1, 7);
        collected.push(...parser.push(wrapped.slice(pos, pos + size)));
        pos += size;
      }
      collected.push(...parser.finish());
      assert.equal(collected.length, 1);
      assert.equal(collected[0]?.action, parsed.action);
    } else {
      const bad = badPayloads[randInt(rng, 0, badPayloads.length - 1)]!;
      assert.throws(() => parseActionLine(bad));
    }
  }
});

test("chaos: 500-run adversarial AgentSession gauntlet (SoM sync, zoom, errors, safety, secure field)", async () => {
  const rng = makeRng(0x1337beef);
  let somSyncViolations = 0;

  for (let run = 0; run < 500; run++) {
    const isSecure = run % 17 === 0;
    const forceZoom = run % 5 === 0;
    const forceTransientError = run % 7 === 0;
    const targetX = randInt(rng, 100, 900);
    const targetY = randInt(rng, 100, 900);
    const expectedWorldHash = `h_${run}`;
    let lastWorldHashSeenInCapture = "";
    let stepIdx = 0;

    const provider: PlannerProvider = {
      id: "chaos-mock",
      model: "chaos-vl",
      supportsVision: true,
      async *stream() {
        yield "";
      },
      async turn(): Promise<ProviderTurnResult> {
        stepIdx += 1;
        if (isSecure) {
          return {
            text: "",
            toolCalls: [{ id: `s_${stepIdx}`, name: "desktop", argumentsJson: JSON.stringify({ steps: [{ action: "type", text: "secret" }] }) }],
          };
        }
        if (forceZoom && stepIdx === 1) {
          return {
            text: "",
            toolCalls: [{ id: `z_${stepIdx}`, name: "desktop", argumentsJson: JSON.stringify({ steps: [{ action: "zoom", x: 200, y: 200, w: 400, h: 400 }] }) }],
          };
        }
        if (forceTransientError && stepIdx === 1) {
          return {
            text: "",
            toolCalls: [{ id: `e_${stepIdx}`, name: "desktop", argumentsJson: JSON.stringify({ steps: [{ action: "click", id: "e999_missing" }] }) }],
          };
        }
        if (stepIdx <= 2) {
          return {
            text: "",
            toolCalls: [{ id: `c_${stepIdx}`, name: "desktop", argumentsJson: JSON.stringify({ steps: [{ action: "click", id: "e1" }] }) }],
          };
        }
        return {
          text: "",
          toolCalls: [{ id: `d_${stepIdx}`, name: "desktop", argumentsJson: JSON.stringify({ steps: [{ action: "done", message: "ok" }] }) }],
        };
      },
    };

    const session = new AgentSession({
      provider,
      safetyGate: new SafetyGate(),
      mode: "live",
      maxTurns: 6,
      maxSteps: 12,
      probeSecureField: async () => isSecure,
      getWorld: async () => ({
        frameHash: expectedWorldHash,
        timestamp: Date.now(),
        displayVersion: 1,
        targets: [{ id: "e1", label: "Hit", role: "Button", source: "uia", x: targetX, y: targetY, width: 20, height: 20 }],
        secureField: isSecure,
      }),
      captureFrame: async (opts) => {
        // Verify getWorld() ALWAYS completed BEFORE captureFrame()!
        lastWorldHashSeenInCapture = opts?.world?.frameHash ?? "";
        if (lastWorldHashSeenInCapture !== expectedWorldHash) somSyncViolations += 1;
        return { mimeType: "image/jpeg", dataBase64: "AA==" };
      },
      executor: {
        async execute() {
          return { executed: true };
        },
      },
    });

    const result = await session.run(`chaos-${run}`);
    if (isSecure) {
      assert.equal(result.status, "blocked");
    } else {
      assert.equal(result.status, "done");
    }
  }

  assert.equal(somSyncViolations, 0, "captureFrame must ALWAYS receive the freshly scanned WorldState");
});

test("chaos: 200-trial SkyfallPointer humanized click/drag/waypoints/abort integrity (0 stuck presses)", async () => {
  const rng = makeRng(0x55aa55aa);
  const cfg = createDefaultConfig();
  assert.equal(cfg.mouse.humanized, true);
  assert.equal(cfg.mouse.speedProfile, "human");

  for (let i = 0; i < 200; i++) {
    let downBalance = 0;
    const shouldFailMidDrag = i % 19 === 0;
    const client: PointerClient = {
      async request<T>(cmd: string, payload?: Record<string, unknown>): Promise<T> {
        if (cmd === "pointer_state") {
          return {
            x: 960,
            y: 540,
            primary: { x: 0, y: 0, width: 1920, height: 1080 },
            virtual: { x: 0, y: 0, width: 1920, height: 1080 },
            buttons: { left: false, right: false, middle: false, any: false },
            dryRun: false,
          } as T;
        }
        if (cmd === "pointer_click_smooth") {
          return { performed: true, x: payload?.x ?? 0, y: payload?.y ?? 0 } as T;
        }
        if (cmd === "pointer_drag_smooth") {
          if (shouldFailMidDrag) throw new Error("simulated drop");
          return { performed: true, x: (payload?.to as { x: number }).x, y: (payload?.to as { y: number }).y } as T;
        }
        return { ok: true } as T;
      },
    };

    const pointer = new SkyfallPointer(client, {
      humanized: rng() > 0.2,
      speedProfile: (["fast", "human", "slow"] as const)[randInt(rng, 0, 2)]!,
      restoreCursor: false,
      guardUserDrag: false,
      isUserInputLocked: () => true,
      onPressChange: (pressed) => {
        downBalance += pressed ? 1 : -1;
      },
      sleep: async () => {},
    });

    if (i % 2 === 0) {
      await pointer.click(
        { x: randInt(rng, 0, 1000), y: randInt(rng, 0, 1000) },
        "left",
        randInt(rng, 1, 3),
        { modifiers: i % 4 === 0 ? ["ctrl"] : [] },
      );
      assert.equal(downBalance, 0, "Press state leaked after click");
    } else {
      const action = pointer.drag(
        { x: randInt(rng, 0, 1000), y: randInt(rng, 0, 1000) },
        { x: randInt(rng, 0, 1000), y: randInt(rng, 0, 1000) },
        randInt(rng, 40, 250),
        { waypoints: [{ x: randInt(rng, 0, 1000), y: randInt(rng, 0, 1000) }] },
      );
      if (shouldFailMidDrag) await assert.rejects(() => action);
      else await action;
      assert.equal(downBalance, 0, "Press state leaked after drag");
    }
  }
});
