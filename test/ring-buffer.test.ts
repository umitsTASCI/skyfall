import test from "node:test";
import assert from "node:assert/strict";
import {
  FrameRingBuffer,
  LatencyTracker,
  percentile,
  type FramePacket,
} from "../src/capture/ring-buffer.ts";

function packet(index: number): FramePacket {
  return {
    data: new Uint8Array([index]),
    width: 1,
    height: 1,
    timestamp: index,
    hash: `h${index}`,
  };
}

test("ring buffer keeps only the latest frames", () => {
  const ring = new FrameRingBuffer(3);
  for (let i = 0; i < 5; i++) ring.push(packet(i));
  assert.equal(ring.size, 3);
  assert.equal(ring.latest()?.timestamp, 4);
  assert.deepEqual(ring.snapshot().map((item) => item.timestamp), [2, 3, 4]);
  ring.clear();
  assert.equal(ring.size, 0);
  assert.equal(ring.latest(), undefined);
  assert.throws(() => new FrameRingBuffer(0), RangeError);
});

test("percentile and latency tracker summary", () => {
  assert.equal(percentile([], 0.5), 0);
  assert.equal(percentile([10, 20, 30, 40], 0.5), 25);
  assert.equal(percentile([10, 20, 30, 40], 0.95), 38.5);
  const tracker = new LatencyTracker(3);
  tracker.record(10);
  tracker.record(20);
  tracker.record(30);
  tracker.record(40);
  const summary = tracker.summary();
  assert.equal(summary.count, 3);
  assert.equal(summary.avg, 30);
  assert.equal(summary.p50, 30);
  assert.equal(summary.p95, 39);
  assert.equal(summary.max, 40);
  tracker.clear();
  assert.equal(tracker.summary().count, 0);
});
