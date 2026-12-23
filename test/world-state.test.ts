import test from "node:test";
import assert from "node:assert/strict";
import { resolveTarget, TargetError, type WorldState } from "../src/core/world.ts";
import { StateTracker, TargetTracker, frameChangeRatio, hashFrame } from "../src/core/state.ts";

function makeWorld(overrides: Partial<WorldState> = {}): WorldState {
  return {
    frameHash: "abc",
    timestamp: 1,
    displayVersion: 1,
    targets: [{ id: "e1", label: "Button", x: 100, y: 200, width: 200, height: 100 }],
    ...overrides,
  };
}

test("resolveTarget returns coordinates or the target center", () => {
  const world = makeWorld();
  assert.deepEqual(resolveTarget({ x: 12.5, y: 99 }, world), { x: 12.5, y: 99 });
  assert.deepEqual(resolveTarget({ id: "e1" }, world), { x: 200, y: 250 });
  assert.throws(() => resolveTarget({ id: "missing" }, world), TargetError);
  assert.throws(() => resolveTarget({ id: "e1" }, null), TargetError);
});

test("resolveTarget clamps valid targets into the display range", () => {
  const world = makeWorld({
    targets: [{ id: "e1", x: 950, y: 900, width: 200, height: 300 }],
  });
  assert.deepEqual(resolveTarget({ id: "e1" }, world), { x: 1000, y: 1000 });
});

test("resolveTarget rejects invalid bounds", () => {
  const world = makeWorld({
    targets: [{ id: "e1", x: 0, y: 0, width: 0, height: 10 }],
  });
  assert.throws(() => resolveTarget({ id: "e1" }, world), TargetError);
});

test("frame hashing and change ratio detect pixel changes", () => {
  const first = new Uint8Array(4 * 16).fill(10);
  const same = new Uint8Array(first);
  const second = new Uint8Array(first);
  second[0] = 250;
  assert.equal(hashFrame(first), hashFrame(same));
  assert.notEqual(hashFrame(first), hashFrame(second));
  assert.equal(frameChangeRatio(first, same), 0);
  assert.equal(frameChangeRatio(first, second), 1 / 16);
  assert.equal(frameChangeRatio(first, new Uint8Array(8)), 1);
});

test("StateTracker reports changed frames against threshold", () => {
  const tracker = new StateTracker();
  const frame = new Uint8Array(400).fill(1);
  const first = tracker.ingest(frame, 10, 10, 1000, 0.02);
  assert.equal(first.changed, true);
  const repeat = tracker.ingest(frame, 10, 10, 1016, 0.02);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.changeRatio, 0);
  const changed = new Uint8Array(frame);
  for (let i = 0; i < 4; i++) changed[i * 4] = 200;
  const fourth = tracker.ingest(changed, 10, 10, 1032, 0.02);
  assert.equal(fourth.changed, true);
  assert.ok(fourth.changeRatio > 0);
});

test("TargetTracker keeps ids stable and assigns new ids to new targets", () => {
  const tracker = new TargetTracker();
  const first = tracker.update([
    { label: "Tile 2", x: 0, y: 0, width: 100, height: 100 },
    { label: "Tile 4", x: 200, y: 0, width: 100, height: 100 },
  ]);
  assert.deepEqual(first.map((target) => target.id), ["e1", "e2"]);

  const second = tracker.update([
    { label: "Tile 4", x: 204, y: 2, width: 100, height: 100 },
    { label: "Tile 8", x: 400, y: 100, width: 100, height: 100 },
  ]);
  assert.deepEqual(second.map((target) => target.id), ["e2", "e3"]);

  tracker.reset();
  const reset = tracker.update([{ x: 0, y: 0, width: 50, height: 50 }]);
  assert.equal(reset[0]?.id, "e1");
});
