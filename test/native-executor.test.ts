import test from "node:test";
import assert from "node:assert/strict";
import { NativeExecutor } from "../src/native/executor.ts";
import type { HelperInput, NativeHelperClient } from "../src/native/helper-client.ts";
import type { Action } from "../src/protocol/actions.ts";

class FakeClient {
  readonly calls: HelperInput[] = [];
  async input(action: HelperInput): Promise<void> {
    this.calls.push(action);
  }
}

const context = { dryRun: false, world: null, task: "test" };
const dryContext = { dryRun: true, world: null, task: "test" };

test("NativeExecutor maps actions to helper payloads and rounds coordinates", async () => {
  const fake = new FakeClient();
  const executor = new NativeExecutor(fake as unknown as NativeHelperClient);

  await executor.execute({ action: "click", target: { id: "e1" } }, { x: 200.4, y: 150.6 }, context);
  await executor.execute({ action: "double_click", target: { id: "e1" } }, { x: -5, y: 1005 }, context);
  await executor.execute({ action: "right_click", target: { id: "e1" } }, { x: 0, y: 0 }, context);
  await executor.execute({ action: "move", x: 10.2, y: 20.8 }, null, context);
  await executor.execute(
    {
      action: "drag",
      from: { x: 1.4, y: 2.6 },
      to: { x: 99.5, y: 88.4 },
      durationMs: 250,
    },
    null,
    context,
  );
  await executor.execute(
    { action: "scroll", direction: "down", amount: 3, at: { x: 10.2, y: 20.7 } },
    { x: 10.2, y: 20.7 },
    context,
  );
  await executor.execute({ action: "type", text: "hello" }, null, context);
  await executor.execute({ action: "press", key: "enter" }, null, context);
  await executor.execute({ action: "hotkey", keys: ["ctrl", "s"] }, null, context);
  await executor.execute({ action: "focus_window", title: "Notepad" }, null, context);
  await executor.execute({ action: "launch_app", name: "notepad" }, null, context);

  assert.deepEqual(fake.calls, [
    { action: "click", x: 200, y: 151 },
    { action: "double_click", x: 0, y: 1000 },
    { action: "right_click", x: 0, y: 0 },
    { action: "move", x: 10, y: 21 },
    { action: "drag", from: { x: 1, y: 3 }, to: { x: 100, y: 88 }, durationMs: 250 },
    { action: "scroll", direction: "down", amount: 3, at: { x: 10, y: 21 } },
    { action: "type", text: "hello" },
    { action: "press", key: "enter" },
    { action: "hotkey", keys: ["ctrl", "s"] },
    { action: "focus_window", title: "Notepad" },
    { action: "launch_app", name: "notepad" },
  ]);
});

test("NativeExecutor never injects input in dry-run mode", async () => {
  const fake = new FakeClient();
  const executor = new NativeExecutor(fake as unknown as NativeHelperClient);
  await executor.execute({ action: "click", target: { id: "e1" } }, { x: 1, y: 2 }, dryContext);
  await executor.execute({ action: "type", text: "secret" }, null, dryContext);
  assert.equal(fake.calls.length, 0);
});

test("NativeExecutor rejects missing targets and session-only actions", async () => {
  const fake = new FakeClient();
  const executor = new NativeExecutor(fake as unknown as NativeHelperClient);
  await assert.rejects(() => executor.execute({ action: "click", target: { id: "e1" } }, null, context));
  await assert.rejects(() =>
    executor.execute({ action: "done" } as Action, null, context),
  );
});
