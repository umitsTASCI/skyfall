import test from "node:test";
import assert from "node:assert/strict";
import { SafetyGate } from "../src/core/safety.ts";

test("default policy allows ordinary actions and asks for app launch", () => {
  const gate = new SafetyGate();
  assert.equal(gate.evaluate({ action: "move", x: 1, y: 2 }), "allow");
  assert.equal(gate.evaluate({ action: "click", target: { id: "e1" } }), "allow");
  assert.equal(gate.evaluate({ action: "launch_app", name: "notepad" }), "ask");
  assert.equal(gate.evaluate({ action: "hotkey", keys: ["ctrl", "s"] }), "allow");
  assert.equal(gate.evaluate({ action: "open", target: "https://example.com" }), "ask");
  assert.equal(gate.evaluate({ action: "clipboard_read" }), "ask");
  assert.equal(gate.evaluate({ action: "clipboard_write", text: "x" }), "allow");
  assert.equal(gate.evaluate({ action: "middle_click", target: { id: "e1" } }), "allow");
  assert.equal(gate.evaluate({ action: "invoke", target: { id: "e1" } }), "allow");
  assert.equal(gate.evaluate({ action: "set_value", target: { id: "e1" }, text: "x" }), "allow");
  assert.equal(gate.evaluate({ action: "list_windows" }), "allow");
  assert.equal(gate.evaluate({ action: "window", op: "maximize", title: "Notepad" }), "allow");
});

test("closing windows always asks for approval even if the rule allows", () => {
  const gate = new SafetyGate({ window: "allow" });
  assert.equal(gate.evaluate({ action: "window", op: "close", id: "0x1" }), "ask");
  const denied = new SafetyGate({ window: "deny" });
  assert.equal(denied.evaluate({ action: "window", op: "close", id: "0x1" }), "deny");
});

test("destructive shortcuts always ask or deny", () => {
  const gate = new SafetyGate();
  assert.equal(gate.evaluate({ action: "hotkey", keys: ["alt", "f4"] }), "ask");
  assert.equal(gate.evaluate({ action: "hotkey", keys: ["F4", "Alt"] }), "ask");
  assert.equal(gate.evaluate({ action: "hotkey", keys: ["windows", "l"] }), "ask");
  assert.equal(gate.evaluate({ action: "hotkey", keys: ["ctrl", "alt", "delete"] }), "ask");

  const strict = new SafetyGate({ hotkey: "deny" });
  assert.equal(strict.evaluate({ action: "hotkey", keys: ["alt", "f4"] }), "deny");
});

test("secure fields block typing, key presses and hotkeys", () => {
  const gate = new SafetyGate();
  assert.equal(gate.evaluate({ action: "type", text: "pw" }, { secureField: true }), "deny");
  assert.equal(gate.evaluate({ action: "press", key: "enter" }, { secureField: true }), "deny");
  assert.equal(gate.evaluate({ action: "hotkey", keys: ["ctrl", "v"] }, { secureField: true }), "deny");
  assert.equal(gate.evaluate({ action: "set_value", target: { id: "e1" }, text: "pw" }, { secureField: true }), "deny");
  assert.equal(gate.evaluate({ action: "clipboard_read" }, { secureField: true }), "deny");
  assert.equal(gate.evaluate({ action: "clipboard_write", text: "pw" }, { secureField: true }), "deny");
  assert.equal(gate.evaluate({ action: "list_windows" }, { secureField: true }), "allow");
  assert.equal(gate.evaluate({ action: "invoke", target: { id: "e1" } }, { secureField: true }), "allow");
  assert.equal(gate.evaluate({ action: "move", x: 10, y: 10 }, { secureField: true }), "allow");
  assert.equal(gate.evaluate({ action: "type", text: "ok" }, { secureField: false }), "allow");
});

test("per-action overrides are enforced", () => {
  const gate = new SafetyGate({ click: "deny", move: "ask" });
  assert.equal(gate.evaluate({ action: "click", target: { id: "e1" } }), "deny");
  assert.equal(gate.evaluate({ action: "move", x: 1, y: 1 }), "ask");
});
