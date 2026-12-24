import test from "node:test";
import assert from "node:assert/strict";
import {
  PointerError,
  SkyfallPointer,
  clampNormalized,
  easeInOutCubic,
  normalizedToPixel,
  trajectoryPoints,
  type PointerClient,
} from "../src/native/pointer.ts";
import { NativeExecutor } from "../src/native/executor.ts";
import type { HelperInput, NativeHelperClient } from "../src/native/helper-client.ts";
import type { PointerRect } from "../src/native/helper-client.ts";

interface FakeState {
  x: number;
  y: number;
  primary: PointerRect;
  virtual: PointerRect;
  buttons: { left: boolean; right: boolean; middle: boolean; any: boolean };
  dryRun: boolean;
}

class FakePointerClient implements PointerClient {
  cursor = { x: 50, y: 40 };
  rect: PointerRect = { x: 0, y: 0, width: 1920, height: 1080 };
  pressingState = { left: false, right: false, middle: false, any: false };
  readonly calls: Array<{ cmd: string; payload?: Record<string, unknown> }> = [];
  readonly failures = new Map<string, string>();
  readonly inputCalls: HelperInput[] = [];
  drift: { dx: number; dy: number } | null = null;
  driftOnCall: number | null = null;
  private moveCount = 0;

  async input(payload: HelperInput): Promise<void> {
    this.inputCalls.push(payload);
  }

  async request<T>(
    cmd: string,
    payload?: Record<string, unknown>,
    _timeoutMs?: number,
  ): Promise<T> {
    this.calls.push({ cmd, ...(payload === undefined ? {} : { payload }) });
    const failure = this.failures.get(cmd);
    if (failure) {
      throw Object.assign(new Error(`helper ${cmd} failed`), { code: failure });
    }
    switch (cmd) {
      case "pointer_state":
        return {
          x: this.cursor.x,
          y: this.cursor.y,
          primary: this.rect,
          virtual: this.rect,
          buttons: this.pressingState,
          dryRun: false,
        } as T;
      case "pointer_move_px": {
        const x = Number(payload?.x);
        const y = Number(payload?.y);
        this.moveCount++;
        if (this.drift && (this.driftOnCall === null || this.driftOnCall === this.moveCount)) {
          this.cursor = { x: x + this.drift.dx, y: y + this.drift.dy };
        } else {
          this.cursor = { x, y };
        }
        return { moved: true, x: this.cursor.x, y: this.cursor.y } as T;
      }
      case "pointer_pressing":
        return { ...this.pressingState } as T;
      case "pointer_button": {
        const op = String(payload?.op ?? "click");
        return {
          button: payload?.button ?? "left",
          op,
          x: this.cursor.x,
          y: this.cursor.y,
          pressed: op === "down",
        } as T;
      }
      case "pointer_release_all":
        this.pressingState = { left: false, right: false, middle: false, any: false };
        return { released: 0 } as T;
      case "pointer_wheel":
        return { direction: payload?.direction, amount: payload?.amount } as T;
      default:
        throw Object.assign(new Error("unknown command"), { code: "unknown_command" });
    }
  }
}

function makePointer(
  client: FakePointerClient,
  options: ConstructorParameters<typeof SkyfallPointer>[1] = {},
): { pointer: SkyfallPointer; sleeps: number[] } {
  const sleeps: number[] = [];
  const pointer = new SkyfallPointer(client, {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...options,
  });
  return { pointer, sleeps };
}

test("pointer math clamps normalized coordinates and lands on the target", () => {
  assert.equal(clampNormalized(-5), 0);
  assert.equal(clampNormalized(2000), 1000);
  assert.equal(clampNormalized(Number.NaN), 0);
  assert.equal(easeInOutCubic(0), 0);
  assert.equal(easeInOutCubic(1), 1);
  assert.ok(easeInOutCubic(0.25) < 0.25);
  assert.ok(easeInOutCubic(0.75) > 0.75);

  const rect = { x: 100, y: 50, width: 1920, height: 1080 };
  assert.deepEqual(normalizedToPixel({ x: 0, y: 0 }, rect), { x: 100, y: 50 });
  assert.deepEqual(normalizedToPixel({ x: 1000, y: 1000 }, rect), { x: 2019, y: 1129 });
  assert.deepEqual(normalizedToPixel({ x: 500, y: 500 }, rect), { x: 1060, y: 590 });

  const points = trajectoryPoints({ x: 0, y: 0 }, { x: 100, y: 50 }, 8);
  assert.equal(points.length, 8);
  assert.deepEqual(points[points.length - 1], { x: 100, y: 50 });
  for (let i = 1; i < points.length; i++) {
    assert.ok(points[i]!.x >= points[i - 1]!.x);
    assert.ok(points[i]!.y >= points[i - 1]!.y);
  }
});

test("SkyfallPointer moves smoothly to the mapped physical pixel", async () => {
  const client = new FakePointerClient();
  const { pointer, sleeps } = makePointer(client);
  const final = await pointer.moveTo({ x: 500, y: 500 });
  assert.deepEqual(final, { x: 960, y: 540 });
  const moves = client.calls.filter((call) => call.cmd === "pointer_move_px");
  assert.equal(moves.length, 15);
  assert.deepEqual(moves[moves.length - 1]!.payload, { x: 960, y: 540 });
  assert.equal(sleeps.length, 14);
  assert.ok(sleeps.every((ms) => ms === 12));
});

test("SkyfallPointer can skip the eased trajectory when smoothing is disabled", async () => {
  const client = new FakePointerClient();
  const { pointer, sleeps } = makePointer(client, { smoothMove: false });
  await pointer.moveTo({ x: 500, y: 500 });
  const moves = client.calls.filter((call) => call.cmd === "pointer_move_px");
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0]!.payload, { x: 960, y: 540 });
  assert.equal(sleeps.length, 0);
});

test("SkyfallPointer click borrows the cursor and restores it afterwards", async () => {
  const client = new FakePointerClient();
  const { pointer } = makePointer(client);
  await pointer.click({ x: 500, y: 500 }, "right", 1);
  assert.equal(client.cursor.x, 50);
  assert.equal(client.cursor.y, 40);
  const buttonCalls = client.calls.filter((call) => call.cmd === "pointer_button");
  assert.equal(buttonCalls.length, 1);
  assert.deepEqual(buttonCalls[0]!.payload, { button: "right", op: "click" });
  // The click happened at the target, before the cursor was restored.
  const clickIndex = client.calls.findIndex((call) => call.cmd === "pointer_button");
  const restoreIndex = client.calls.findLastIndex(
    (call) => call.cmd === "pointer_move_px" && call.payload?.x === 50 && call.payload?.y === 40,
  );
  assert.ok(clickIndex >= 0 && restoreIndex > clickIndex);
});

test("SkyfallPointer click leaves the cursor at the target when restoreCursor is off", async () => {
  const client = new FakePointerClient();
  const { pointer } = makePointer(client, { restoreCursor: false });
  await pointer.click({ x: 500, y: 500 });
  assert.equal(client.cursor.x, 960);
  assert.equal(client.cursor.y, 540);
});

test("SkyfallPointer double click sends two button clicks with a short pause", async () => {
  const client = new FakePointerClient();
  const { pointer, sleeps } = makePointer(client, { smoothMove: false });
  await pointer.doubleClick({ x: 250, y: 250 });
  const buttonCalls = client.calls.filter((call) => call.cmd === "pointer_button");
  assert.equal(buttonCalls.length, 2);
  assert.ok(sleeps.includes(45));
  assert.equal(client.cursor.x, 50);
});

test("SkyfallPointer yields when the user already holds a mouse button", async () => {
  const client = new FakePointerClient();
  client.pressingState = { left: true, right: false, middle: false, any: true };
  const { pointer } = makePointer(client);
  await assert.rejects(
    () => pointer.moveTo({ x: 500, y: 500 }),
    (error: unknown) => error instanceof PointerError && error.code === "user_takeover",
  );
  await assert.rejects(
    () => pointer.click({ x: 500, y: 500 }),
    (error: unknown) => error instanceof PointerError && error.code === "user_takeover",
  );
  assert.equal(client.calls.filter((call) => call.cmd === "pointer_move_px").length, 0);
  assert.equal(client.calls.filter((call) => call.cmd === "pointer_button").length, 0);
});

test("SkyfallPointer yields when the pointer does not follow the requested move", async () => {
  const client = new FakePointerClient();
  client.drift = { dx: 260, dy: 0 };
  client.driftOnCall = 2;
  const { pointer } = makePointer(client);
  await assert.rejects(
    () => pointer.moveTo({ x: 500, y: 500 }),
    (error: unknown) => error instanceof PointerError && error.code === "user_takeover",
  );
});

test("SkyfallPointer does not fight the user by restoring the cursor after takeover", async () => {
  const client = new FakePointerClient();
  client.drift = { dx: 400, dy: 0 };
  client.driftOnCall = 2;
  const { pointer } = makePointer(client);
  await assert.rejects(
    () => pointer.click({ x: 500, y: 500 }),
    (error: unknown) => error instanceof PointerError && error.code === "user_takeover",
  );
  const moves = client.calls.filter((call) => call.cmd === "pointer_move_px");
  // No synthetic move back to the borrowed origin (50,40) after takeover.
  assert.ok(!moves.some((call) => call.payload?.x === 50 && call.payload?.y === 40));
});

test("SkyfallPointer drag presses, moves while pressed and always releases", async () => {
  const client = new FakePointerClient();
  const { pointer } = makePointer(client, { smoothMove: false });
  await pointer.drag({ x: 100, y: 100 }, { x: 800, y: 800 }, 200);
  const ops = client.calls
    .filter((call) => call.cmd === "pointer_button")
    .map((call) => call.payload?.op);
  assert.deepEqual(ops, ["down", "up"]);

  const failing = new FakePointerClient();
  let down = false;
  const originalRequest = failing.request.bind(failing);
  failing.request = async <T,>(
    cmd: string,
    payload?: Record<string, unknown>,
    timeout?: number,
  ): Promise<T> => {
    if (cmd === "pointer_button" && payload?.op === "down") down = true;
    if (cmd === "pointer_move_px" && down) {
      throw Object.assign(new Error("move failed"), { code: "helper_error" });
    }
    return originalRequest<T>(cmd, payload, timeout);
  };
  const failingPointer = makePointer(failing, { smoothMove: false }).pointer;
  await assert.rejects(
    () => failingPointer.drag({ x: 100, y: 100 }, { x: 800, y: 800 }, 200),
    (error: unknown) => error instanceof PointerError && error.code === "pointer_failed",
  );
  const up = failing.calls.find(
    (call) => call.cmd === "pointer_button" && call.payload?.op === "up",
  );
  assert.ok(up, "drag must release the mouse button even when moving fails");
});

test("SkyfallPointer scroll restores the cursor and waits after each wheel notch", async () => {
  const client = new FakePointerClient();
  const { pointer, sleeps } = makePointer(client, { wheelRestMs: 120 });
  await pointer.scroll("down", 3, { x: 500, y: 500 });
  assert.equal(client.cursor.x, 50);
  assert.equal(client.cursor.y, 40);
  const wheel = client.calls.find((call) => call.cmd === "pointer_wheel");
  assert.deepEqual(wheel?.payload, { direction: "down", amount: 3 });
  assert.ok(sleeps.includes(120));
});

test("SkyfallPointer wheel clamps amounts and omits cursor moves when no point is given", async () => {
  const client = new FakePointerClient();
  const { pointer, sleeps } = makePointer(client, { wheelRestMs: 0 });
  await pointer.wheel("up", 0);
  const wheel = client.calls.find((call) => call.cmd === "pointer_wheel");
  assert.deepEqual(wheel?.payload, { direction: "up", amount: 1 });
  assert.equal(client.calls.filter((call) => call.cmd === "pointer_state").length, 0);
  assert.equal(sleeps.length, 0);
});

test("SkyfallPointer maps helper availability and kill-switch errors", async () => {
  const unavailable = new FakePointerClient();
  unavailable.failures.set("pointer_state", "unknown_command");
  const pointerA = makePointer(unavailable).pointer;
  await assert.rejects(
    () => pointerA.moveTo({ x: 100, y: 100 }),
    (error: unknown) => error instanceof PointerError && error.code === "pointer_unavailable",
  );
  assert.equal(await pointerA.isAvailable(), false);

  const killed = new FakePointerClient();
  killed.failures.set("pointer_wheel", "kill_switch_active");
  const pointerB = makePointer(killed).pointer;
  await assert.rejects(
    () => pointerB.wheel("down", 1),
    (error: unknown) => error instanceof PointerError && error.code === "pointer_cancelled",
  );
});

test("SkyfallPointer aborts a move through the AbortSignal", async () => {
  const client = new FakePointerClient();
  const { pointer } = makePointer(client, {
    sleep: async () => {},
  });
  const controller = new AbortController();
  const originalRequest = client.request.bind(client);
  let moves = 0;
  client.request = async <T,>(
    cmd: string,
    payload?: Record<string, unknown>,
    timeout?: number,
  ): Promise<T> => {
    if (cmd === "pointer_move_px") {
      moves++;
      if (moves === 2) controller.abort();
    }
    return originalRequest<T>(cmd, payload, timeout);
  };
  await assert.rejects(
    () => pointer.moveTo({ x: 500, y: 500 }, { signal: controller.signal }),
    (error: unknown) => error instanceof PointerError && error.code === "pointer_cancelled",
  );
});

test("NativeExecutor routes mouse actions through Skyfall Pointer when supplied", async () => {
  const client = new FakePointerClient();
  const { pointer } = makePointer(client, { smoothMove: false, restoreCursor: true });
  const executor = new NativeExecutor(client as unknown as NativeHelperClient, { pointer });
  const context = { dryRun: false, world: null, task: "test" };
  await executor.execute({ action: "click", target: { id: "e1" } }, { x: 500, y: 500 }, context);
  await executor.execute({ action: "move", x: 250, y: 250 }, null, context);
  await executor.execute(
    { action: "scroll", direction: "down", amount: 2, at: { x: 500, y: 500 } },
    null,
    context,
  );
  assert.equal(client.inputCalls.length, 0);
  assert.equal(client.calls.filter((call) => call.cmd === "pointer_button").length, 1);
  assert.equal(client.calls.filter((call) => call.cmd === "pointer_wheel").length, 1);
});

test("NativeExecutor falls back to the legacy helper path when pointer primitives are missing", async () => {
  const client = new FakePointerClient();
  client.failures.set("pointer_state", "unknown_command");
  const { pointer } = makePointer(client);
  const executor = new NativeExecutor(client as unknown as NativeHelperClient, { pointer });
  const context = { dryRun: false, world: null, task: "test" };
  await executor.execute({ action: "click", target: { id: "e1" } }, { x: 200.4, y: 150.6 }, context);
  assert.deepEqual(client.inputCalls, [{ action: "click", x: 200, y: 151 }]);
});

test("NativeExecutor propagates user takeover instead of retrying through the legacy path", async () => {
  const client = new FakePointerClient();
  client.pressingState = { left: true, right: false, middle: false, any: true };
  const { pointer } = makePointer(client);
  const executor = new NativeExecutor(client as unknown as NativeHelperClient, { pointer });
  const context = { dryRun: false, world: null, task: "test" };
  await assert.rejects(
    () => executor.execute({ action: "click", target: { id: "e1" } }, { x: 500, y: 500 }, context),
    (error: unknown) => error instanceof PointerError && error.code === "user_takeover",
  );
  assert.equal(client.inputCalls.length, 0);
});
