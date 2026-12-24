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

class FakeRequestClient {
  readonly inputs: HelperInput[] = [];
  readonly requests: Array<{ cmd: string; payload?: Record<string, unknown>; timeoutMs?: number }> = [];
  private readonly responses: Record<string, unknown>;
  constructor(responses: Record<string, unknown> = {}) {
    this.responses = responses;
  }
  async input(action: HelperInput): Promise<void> {
    this.inputs.push(action);
  }
  async request<T>(cmd: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    this.requests.push({
      cmd,
      ...(payload === undefined ? {} : { payload }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    return (this.responses[cmd] ?? {}) as T;
  }
}

test("NativeExecutor maps middle click and helper request actions with observations", async () => {
  const fake = new FakeRequestClient({
    window_control: { performed: true, op: "maximize", handle: "0x2A", title: "Notepad" },
    open_target: { opened: true, pid: 1234 },
    clipboard_read: { text: "pano metni" },
    clipboard_write: { written: true },
    uia_invoke: { performed: true, name: "Kaydet" },
    uia_set_value: { performed: true, name: "Ad" },
    list_windows: {
      windows: [
        { id: "0x2A", title: "Notepad", active: true },
        { id: "0x2B", title: "Chrome" },
      ],
      activeWindow: "Notepad",
      count: 2,
    },
  });
  const executor = new NativeExecutor(fake);

  await executor.execute({ action: "middle_click", target: { id: "e1" } }, { x: 10.4, y: 20.6 }, context);
  const win = await executor.execute({ action: "window", op: "maximize", title: "Notepad" }, null, context);
  assert.match(win && "feedback" in win ? String(win.feedback) : "", /window maximize: Notepad \(0x2A\)/);
  const opened = await executor.execute({ action: "open", target: "https://example.com" }, null, context);
  assert.match(opened && "feedback" in opened ? String(opened.feedback) : "", /opened https:\/\/example\.com \(pid 1234\)/);
  const read = await executor.execute({ action: "clipboard_read" }, null, context);
  assert.match(read && "feedback" in read ? String(read.feedback) : "", /pano metni/);
  assert.equal(read && "summary" in read ? read.summary : "", "[clipboard:10 chars]");
  const wrote = await executor.execute({ action: "clipboard_write", text: "yeni" }, null, context);
  assert.equal(wrote, undefined);
  const invoked = await executor.execute({ action: "invoke", target: { id: "e1" } }, { x: 10, y: 20 }, context);
  assert.match(invoked && "feedback" in invoked ? String(invoked.feedback) : "", /invoked Kaydet/);
  const set = await executor.execute({ action: "set_value", target: { id: "e1" }, text: "Ali" }, { x: 30, y: 40 }, context);
  assert.match(set && "feedback" in set ? String(set.feedback) : "", /value set on Ad \(3 chars\)/);
  const list = await executor.execute({ action: "list_windows" }, null, context);
  assert.match(list && "feedback" in list ? String(list.feedback) : "", /Windows \(2\):\n0x2A "Notepad" \[active\]\n0x2B "Chrome"/);

  assert.deepEqual(fake.inputs, [{ action: "middle_click", x: 10, y: 21 }]);
  assert.deepEqual(fake.requests, [
    { cmd: "window_control", payload: { op: "maximize", title: "Notepad" } },
    { cmd: "open_target", payload: { target: "https://example.com" } },
    { cmd: "clipboard_read" },
    { cmd: "clipboard_write", payload: { text: "yeni" } },
    { cmd: "uia_invoke", payload: { x: 10, y: 20 }, timeoutMs: 5000 },
    { cmd: "uia_set_value", payload: { x: 30, y: 40, text: "Ali" }, timeoutMs: 5000 },
    { cmd: "list_windows" },
  ]);
});

test("NativeExecutor bounds clipboard observations and never calls helper in dry-run", async () => {
  const big = "a".repeat(5000);
  const fake = new FakeRequestClient({ clipboard_read: { text: big } });
  const executor = new NativeExecutor(fake);
  const read = await executor.execute({ action: "clipboard_read" }, null, context);
  const feedback = read && "feedback" in read ? String(read.feedback) : "";
  assert.ok(feedback.includes("[truncated]"));
  assert.ok(feedback.length < 4200);
  assert.equal(read && "summary" in read ? read.summary : "", "[clipboard:5000 chars]");

  const dry = new FakeRequestClient();
  const dryExecutor = new NativeExecutor(dry);
  await dryExecutor.execute({ action: "list_windows" }, null, dryContext);
  await dryExecutor.execute({ action: "open", target: "https://example.com" }, null, dryContext);
  await dryExecutor.execute({ action: "clipboard_read" }, null, dryContext);
  await dryExecutor.execute({ action: "clipboard_write", text: "x" }, null, dryContext);
  await dryExecutor.execute({ action: "invoke", target: { id: "e1" } }, { x: 1, y: 1 }, dryContext);
  await dryExecutor.execute({ action: "set_value", target: { id: "e1" }, text: "x" }, { x: 1, y: 1 }, dryContext);
  assert.equal(dry.inputs.length, 0);
  assert.equal(dry.requests.length, 0);
});

test("NativeExecutor requires resolved targets for invoke and set_value", async () => {
  const fake = new FakeRequestClient();
  const executor = new NativeExecutor(fake);
  await assert.rejects(() => executor.execute({ action: "invoke", target: { id: "e1" } }, null, context));
  await assert.rejects(() =>
    executor.execute({ action: "set_value", target: { id: "e1" }, text: "x" }, null, context),
  );
  await assert.rejects(() =>
    executor.execute(
      { action: "drag", from: { id: "a" }, to: { id: "b" } } as Action,
      null,
      context,
    ),
  );
  assert.equal(fake.requests.length, 0);
});
