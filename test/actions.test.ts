import test from "node:test";
import assert from "node:assert/strict";
import {
  ActionParseError,
  ActionStreamParser,
  parseActionLine,
  redactAction,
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

test("stream parser ignores chatty prose and fences while extracting actions", () => {
  const parser = new ActionStreamParser();
  const stream = [
    "I'll open the browser and search for the episode.\n",
    "```json\n",
    "{\n",
    '  "action": "move",\n',
    '  "x": 10,\n',
    '  "y": 20\n',
    "}\n",
    "```\n",
    'Next I will click the result: {"action":"click","id":"e2"} and finish.\n',
    "[\n",
    '  {"action":"say","text":"buldum"},\n',
    '  {"action":"done","message":"bitti"}\n',
    "]",
  ].join("");
  const actions = [];
  for (let index = 0; index < stream.length; index += 5) {
    actions.push(...parser.push(stream.slice(index, index + 5)));
  }
  actions.push(...parser.finish());
  assert.deepEqual(actions, [
    { action: "move", x: 10, y: 20 },
    { action: "click", target: { id: "e2" } },
    { action: "say", text: "buldum" },
    { action: "done", message: "bitti" },
  ]);
});

test("stream parser still rejects malformed action JSON", () => {
  assert.throws(
    () => new ActionStreamParser().push('{"action":"teleport"}\n'),
    ActionParseError,
  );
  assert.throws(() => new ActionStreamParser().push('{"action":"click","id":"e1","x":2,"y":3}\n'), ActionParseError);
  assert.throws(() => {
    const parser = new ActionStreamParser();
    parser.push('{"action":"move","x":1');
    parser.finish();
  }, ActionParseError);
});

test("parses OpenSky-parity JSON actions and DSL lines", () => {
  assert.deepEqual(parseActionLine('{"action":"middle_click","id":"e4"}'), {
    action: "middle_click",
    target: { id: "e4" },
  });
  assert.deepEqual(parseActionLine('{"action":"window","op":"maximize","title":"Notepad"}'), {
    action: "window",
    op: "maximize",
    title: "Notepad",
  });
  assert.deepEqual(parseActionLine('{"action":"window","op":"CLOSE","id":"0x1A"}'), {
    action: "window",
    op: "close",
    id: "0x1A",
  });
  assert.deepEqual(parseActionLine('{"action":"invoke","x":10,"y":20}'), {
    action: "invoke",
    target: { x: 10, y: 20 },
  });
  assert.deepEqual(parseActionLine('{"action":"set_value","id":"e5","text":""}'), {
    action: "set_value",
    target: { id: "e5" },
    text: "",
  });
  assert.deepEqual(parseActionLine('{"action":"clipboard_write","text":"hello"}'), {
    action: "clipboard_write",
    text: "hello",
  });
  assert.deepEqual(parseActionLine('{"action":"open","target":"https://example.com"}'), {
    action: "open",
    target: "https://example.com",
  });
  assert.deepEqual(parseActionLine("window restore #0x2B"), {
    action: "window",
    op: "restore",
    id: "0x2B",
  });
  assert.deepEqual(parseActionLine("middle_click #e1"), {
    action: "middle_click",
    target: { id: "e1" },
  });
  assert.deepEqual(parseActionLine("set_value #e5 hello world"), {
    action: "set_value",
    target: { id: "e5" },
    text: "hello world",
  });
  assert.deepEqual(parseActionLine("invoke 25,75"), {
    action: "invoke",
    target: { x: 25, y: 75 },
  });
  assert.deepEqual(parseActionLine("clipboard_write copied text"), {
    action: "clipboard_write",
    text: "copied text",
  });
  assert.deepEqual(parseActionLine("open https://example.com"), {
    action: "open",
    target: "https://example.com",
  });
  assert.deepEqual(parseActionLine("list_windows"), { action: "list_windows" });
  assert.deepEqual(parseActionLine("clipboard_read"), { action: "clipboard_read" });
});

test("rejects invalid new action payloads", () => {
  assert.throws(() => parseActionLine('{"action":"window","op":"explode","id":"0x1"}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"window","op":"close"}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"window","op":"close","id":"0x1","title":"x"}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"open","target":"bad\\u0007url"}'), ActionParseError);
  assert.throws(() => parseActionLine(`{"action":"open","target":"${"a".repeat(2050)}"}`), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"open"}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"invoke"}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"set_value","id":"e1"}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"set_value","id":"e1","text":5}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"clipboard_write"}'), ActionParseError);
  assert.throws(() => parseActionLine("window close"), ActionParseError);
  assert.throws(() => parseActionLine("open a\u0001b"), ActionParseError);
});

test("redactAction masks sensitive text payloads only", () => {
  assert.deepEqual(redactAction({ action: "clipboard_write", text: "secret!" }), {
    action: "clipboard_write",
    text: "[redacted:7 chars]",
  });
  assert.deepEqual(redactAction({ action: "set_value", target: { id: "e1" }, text: "hello" }), {
    action: "set_value",
    target: { id: "e1" },
    text: "[redacted:5 chars]",
  });
  assert.deepEqual(redactAction({ action: "type", text: "abcd" }), {
    action: "type",
    text: "[redacted:4 chars]",
  });
  // Read/observation actions are not payloads written by the model.
  assert.deepEqual(redactAction({ action: "open", target: "https://example.com" }), {
    action: "open",
    target: "https://example.com",
  });
  assert.deepEqual(redactAction({ action: "window", op: "close", title: "Notepad" }), {
    action: "window",
    op: "close",
    title: "Notepad",
  });
});

test("parses precision scroll units, fractional amounts and modifiers", () => {
  assert.deepEqual(
    parseActionLine('{"action":"scroll","direction":"down","amount":45,"unit":"pixels","at":{"x":500,"y":400}}'),
    {
      action: "scroll",
      direction: "down",
      amount: 45,
      unit: "pixels",
      at: { x: 500, y: 400 },
    },
  );
  assert.deepEqual(
    parseActionLine('{"action":"scroll","direction":"right","amount":0.5,"unit":"pages","modifiers":["shift"]}'),
    {
      action: "scroll",
      direction: "right",
      amount: 0.5,
      unit: "pages",
      modifiers: ["shift"],
    },
  );
  assert.deepEqual(
    parseActionLine('{"action":"scroll","direction":"up","amount":0.25}'),
    { action: "scroll", direction: "up", amount: 0.25 },
  );
  assert.deepEqual(parseActionLine("scroll down 40px"), {
    action: "scroll",
    direction: "down",
    amount: 40,
    unit: "pixels",
  });
  assert.deepEqual(parseActionLine("scroll right 2 lines"), {
    action: "scroll",
    direction: "right",
    amount: 2,
    unit: "lines",
  });
  assert.deepEqual(parseActionLine("scroll up 0.5 pages"), {
    action: "scroll",
    direction: "up",
    amount: 0.5,
    unit: "pages",
  });
  assert.throws(
    () => parseActionLine('{"action":"scroll","direction":"down","amount":10,"unit":"meters"}'),
    ActionParseError,
  );
  assert.throws(
    () => parseActionLine('{"action":"scroll","direction":"down","amount":0}'),
    ActionParseError,
  );
});

test("parses stroke and pixel-exact pointer actions", () => {
  const points = [
    { x: 100, y: 200 },
    { x: 150, y: 250 },
    { x: 200, y: 200 },
  ];
  assert.deepEqual(
    parseActionLine(
      '{"action":"stroke","points":[{"x":100,"y":200},{"x":150,"y":250},{"x":200,"y":200}],"curve":"smooth","durationMs":450,"space":"px"}',
    ),
    {
      action: "stroke",
      points,
      space: "px",
      durationMs: 450,
      curve: "smooth",
    },
  );
  assert.deepEqual(
    parseActionLine("stroke 100,200 150,250 200,200 450"),
    { action: "stroke", points, durationMs: 450 },
  );
  assert.deepEqual(parseActionLine("stroke 100,200 150,250"), {
    action: "stroke",
    points: [
      { x: 100, y: 200 },
      { x: 150, y: 250 },
    ],
  });
  assert.equal(new ActionStreamParser().push("stroke 100,200 150,250\n").length, 1);

  assert.deepEqual(
    parseActionLine('{"action":"click","x":1234,"y":777,"space":"px","holdMs":40}'),
    {
      action: "click",
      target: { x: 1234, y: 777 },
      holdMs: 40,
      space: "px",
    },
  );
  assert.deepEqual(
    parseActionLine('{"action":"move","x":10,"y":20,"space":"pixel"}'),
    { action: "move", x: 10, y: 20, space: "px" },
  );
  assert.deepEqual(
    parseActionLine('{"action":"drag","from":{"x":10,"y":20},"to":{"x":3000,"y":2000},"space":"px","durationMs":500,"waypoints":[{"x":1000,"y":1000}]}'),
    {
      action: "drag",
      from: { x: 10, y: 20 },
      to: { x: 3000, y: 2000 },
      durationMs: 500,
      waypoints: [{ x: 1000, y: 1000 }],
      space: "px",
    },
  );
  assert.deepEqual(
    parseActionLine('{"action":"scroll","direction":"down","amount":3,"at":{"x":1920,"y":1080},"space":"px"}'),
    {
      action: "scroll",
      direction: "down",
      amount: 3,
      at: { x: 1920, y: 1080 },
      space: "px",
    },
  );

  // px targets cannot use ids, and normalized/pixel ranges are enforced.
  assert.throws(() => parseActionLine('{"action":"click","id":"e3","space":"px"}'), ActionParseError);
  assert.throws(
    () => parseActionLine('{"action":"drag","from":{"id":"e3"},"to":{"x":10,"y":10},"space":"px"}'),
    ActionParseError,
  );
  assert.throws(() => parseActionLine('{"action":"click","x":1001,"y":10}'), ActionParseError);
  assert.throws(
    () => parseActionLine('{"action":"click","x":100001,"y":10,"space":"px"}'),
    ActionParseError,
  );
  assert.throws(() => parseActionLine('{"action":"click","x":10,"y":10,"space":"cm"}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"stroke","points":[{"x":1,"y":2}]}'), ActionParseError);
  assert.throws(
    () => parseActionLine('{"action":"stroke","points":[{"x":1,"y":2},{"x":3,"y":4}],"curve":"zigzag"}'),
    ActionParseError,
  );
  assert.throws(
    () => parseActionLine('{"action":"stroke","points":[{"x":1,"y":2},{"x":3,"y":4}],"durationMs":120001}'),
    ActionParseError,
  );
  assert.throws(
    () =>
      parseActionLine(
        JSON.stringify({
          action: "stroke",
          points: Array.from({ length: 4097 }, () => ({ x: 1, y: 2 })),
        }),
      ),
    ActionParseError,
  );
});

test("parses high-resolution waypoints and keyboard timing", () => {
  const waypoints = Array.from({ length: 4096 }, (_, i) => ({ x: (i * 7) % 1000, y: (i * 11) % 1000 }));
  const parsed = parseActionLine(
    JSON.stringify({ action: "drag", from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, waypoints }),
  );
  assert.equal(parsed.action, "drag");
  assert.equal(parsed.action === "drag" ? parsed.waypoints?.length : 0, 4096);
  assert.throws(
    () =>
      parseActionLine(
        JSON.stringify({
          action: "drag",
          from: { x: 0, y: 0 },
          to: { x: 1, y: 1 },
          waypoints: [...waypoints, { x: 0, y: 0 }],
        }),
      ),
    ActionParseError,
  );

  assert.deepEqual(parseActionLine('{"action":"type","text":"hi","delayMs":75}'), {
    action: "type",
    text: "hi",
    delayMs: 75,
  });
  assert.deepEqual(parseActionLine('{"action":"press","key":"a","holdMs":250}'), {
    action: "press",
    key: "a",
    holdMs: 250,
  });
  assert.deepEqual(parseActionLine('{"action":"hotkey","keys":["ctrl","shift","t"],"holdMs":500}'), {
    action: "hotkey",
    keys: ["ctrl", "shift", "t"],
    holdMs: 500,
  });
  assert.deepEqual(redactAction({ action: "type", text: "secret", delayMs: 75 }), {
    action: "type",
    text: "[redacted:6 chars]",
    delayMs: 75,
  });
  assert.throws(() => parseActionLine('{"action":"type","text":"hi","delayMs":1001}'), ActionParseError);
  assert.throws(() => parseActionLine('{"action":"press","key":"a","holdMs":-1}'), ActionParseError);
  assert.throws(
    () => parseActionLine('{"action":"hotkey","keys":["ctrl","a"],"holdMs":5001}'),
    ActionParseError,
  );
});
