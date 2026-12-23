import test from "node:test";
import assert from "node:assert/strict";
import {
  ActionParseError,
  ActionStreamParser,
  parseActionLine,
} from "../src/protocol/actions.ts";

test("parses JSON action lines", () => {
  assert.deepEqual(parseActionLine('{"action":"click","id":"e3"}'), {
    action: "click",
    target: { id: "e3" },
  });
  assert.deepEqual(parseActionLine('{"action":"click","x":500,"y":250}'), {
    action: "click",
    target: { x: 500, y: 250 },
  });
  assert.deepEqual(parseActionLine('{"action":"scroll","direction":"down"}'), {
    action: "scroll",
    direction: "down",
    amount: 3,
  });
  assert.deepEqual(parseActionLine('{"action":"hotkey","keys":"ctrl+s"}'), {
    action: "hotkey",
    keys: ["ctrl", "s"],
  });
  assert.deepEqual(parseActionLine('{"action":"drag","from":{"x":1,"y":2},"to":{"x":3,"y":4}}'), {
    action: "drag",
    from: { x: 1, y: 2 },
    to: { x: 3, y: 4 },
  });
});

test("parses text DSL actions", () => {
  assert.deepEqual(parseActionLine("click #e2"), { action: "click", target: { id: "e2" } });
  assert.deepEqual(parseActionLine("click 10,20.5"), {
    action: "click",
    target: { x: 10, y: 20.5 },
  });
  assert.deepEqual(parseActionLine('type "hello\\nworld"'), {
    action: "type",
    text: "hello\nworld",
  });
  assert.deepEqual(parseActionLine("scroll up 5"), { action: "scroll", direction: "up", amount: 5 });
  assert.deepEqual(parseActionLine("press enter"), { action: "press", key: "enter" });
  assert.deepEqual(parseActionLine("done Finished"), { action: "done", message: "Finished" });
  assert.deepEqual(parseActionLine("done"), { action: "done" });
});

test("rejects malformed, dangerous and unknown actions", () => {
  assert.throws(() => parseActionLine('{"action":"click","x":2000,"y":0}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"click","id":"e1","x":10,"y":10}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"teleport"}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"move"}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"hotkey","keys":[]}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"type","text":""}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"done","message":5}'), ActionParseError);
  assert.throws(() => parseActionLine("fly 10"), ActionParseError);
  assert.throws(() => parseActionLine(""), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"move"'), ActionParseError);
});

test("stream parser handles actions split across chunks", () => {
  const parser = new ActionStreamParser();
  assert.equal(parser.push('{"act').length, 0);
  const second = parser.push('ion":"move","x":10,"y":20}\nclick #e2\n');
  assert.deepEqual(second, [
    { action: "move", x: 10, y: 20 },
    { action: "click", target: { id: "e2" } },
  ]);
  const third = parser.push('type "hi there"\n');
  assert.deepEqual(third, [{ action: "type", text: "hi there" }]);
  assert.deepEqual(parser.finish(), []);
});

test("stream parser flushes trailing line and skips fences", () => {
  const parser = new ActionStreamParser();
  const actions = [...parser.push("```\nwait 100\n"), ...parser.finish()];
  assert.deepEqual(actions, [{ action: "wait", ms: 100 }]);

  const parser2 = new ActionStreamParser();
  assert.deepEqual(parser2.push('{"action":"done","message":"ok"}'), []);
  assert.deepEqual(parser2.finish(), [{ action: "done", message: "ok" }]);
});
