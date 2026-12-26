export const ACTION_KINDS = [
  "look",
  "move",
  "click",
  "double_click",
  "right_click",
  "middle_click",
  "drag",
  "scroll",
  "type",
  "press",
  "hotkey",
  "wait",
  "focus_window",
  "window",
  "launch_app",
  "open",
  "clipboard_read",
  "clipboard_write",
  "invoke",
  "set_value",
  "list_windows",
  "say",
  "done",
] as const;

export type ActionKind = (typeof ACTION_KINDS)[number];
export type Point = { x: number; y: number };
export type TargetRef = { id: string } | Point;
export type ScrollDirection = "up" | "down" | "left" | "right";
export const WINDOW_OPS = ["minimize", "maximize", "restore", "close", "focus"] as const;
export type WindowOp = (typeof WINDOW_OPS)[number];

export type Action =
  | { action: "look" }
  | { action: "move"; x: number; y: number }
  | {
      action: "click" | "double_click" | "right_click" | "middle_click";
      target: TargetRef;
    }
  | { action: "drag"; from: TargetRef; to: TargetRef; durationMs?: number }
  | {
      action: "scroll";
      direction: ScrollDirection;
      amount: number;
      at?: Point;
    }
  | { action: "type"; text: string }
  | { action: "press"; key: string }
  | { action: "hotkey"; keys: string[] }
  | { action: "wait"; ms: number }
  | { action: "focus_window"; id?: string; title?: string }
  | { action: "window"; op: WindowOp; id?: string; title?: string }
  | { action: "launch_app"; name: string }
  | { action: "open"; target: string }
  | { action: "clipboard_read" }
  | { action: "clipboard_write"; text: string }
  | { action: "invoke"; target: TargetRef }
  | { action: "set_value"; target: TargetRef; text: string }
  | { action: "list_windows" }
  | { action: "say"; text: string }
  | { action: "done"; message?: string };

// Sensitive payloads are only represented by length in records, events and logs.
export function redactAction(action: Action): Action {
  switch (action.action) {
    case "type":
      return { action: "type", text: `[redacted:${action.text.length} chars]` };
    case "set_value":
      return { action: "set_value", target: action.target, text: `[redacted:${action.text.length} chars]` };
    case "clipboard_write":
      return { action: "clipboard_write", text: `[redacted:${action.text.length} chars]` };
    default:
      return action;
  }
}

export class ActionParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionParseError";
  }
}

function fail(message: string): never {
  throw new ActionParseError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) fail("Action must be a JSON object.");
  return value;
}

function nonEmptyText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0)
    fail(`${name} must be a non-empty string.`);
  return value.trim();
}

function rawText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0)
    fail(`${name} must be a non-empty string.`);
  return value;
}

function boundedText(value: unknown, name: string, allowEmpty: boolean, maxLength: number): string {
  if (typeof value !== "string") fail(`${name} must be a string.`);
  if (!allowEmpty && value.length === 0) fail(`${name} must be a non-empty string.`);
  if (value.length > maxLength) fail(`${name} exceeds ${maxLength} characters.`);
  return value;
}

function integerInRange(
  value: unknown,
  name: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  )
    fail(`${name} must be an integer between ${min} and ${max}.`);
  return value;
}

function coordinate(value: unknown, name: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1000
  )
    fail(`${name} must be a number between 0 and 1000.`);
  return value;
}

function parsePointObject(value: unknown, name: string): Point {
  const obj = asRecord(value);
  return {
    x: coordinate(obj.x, `${name}.x`),
    y: coordinate(obj.y, `${name}.y`),
  };
}

function parseTarget(value: unknown, name = "target"): TargetRef {
  if (!isRecord(value)) fail(`${name} must be an object with id or x/y.`);
  const obj = value;
  const hasId = obj.id !== undefined;
  const hasX = obj.x !== undefined;
  const hasY = obj.y !== undefined;
  if (hasId && (hasX || hasY))
    fail("Target must use either id or x/y, not both.");
  if (hasId) return { id: nonEmptyText(obj.id, "id") };
  if (hasX || hasY)
    return {
      x: coordinate(obj.x, "x"),
      y: coordinate(obj.y, "y"),
    };
  fail(`${name} needs an id or x/y coordinates.`);
}

function parseKeys(value: unknown): string[] {
  const list =
    typeof value === "string"
      ? value.split("+").map((key) => key.trim())
      : Array.isArray(value)
        ? value.map((key) => nonEmptyText(key, "keys[]"))
        : fail("keys must be an array or a + separated string.");
  const keys = list.filter((key) => key.length > 0);
  if (keys.length === 0 || keys.length > 6)
    fail("hotkey must contain between 1 and 6 keys.");
  if (keys.some((key) => /[\r\n\t]/.test(key)))
    fail("hotkey keys cannot contain control characters.");
  return keys;
}

function parseWindowTarget(
  obj: Record<string, unknown>,
  allowTitle: boolean,
): { id?: string; title?: string } {
  const id = obj.id === undefined ? undefined : nonEmptyText(obj.id, "id");
  const title =
    allowTitle && obj.title !== undefined ? nonEmptyText(obj.title, "title") : undefined;
  if (obj.title !== undefined && !allowTitle)
    fail("window uses id or title, not both.");
  if (id && title) fail("window uses id or title, not both.");
  if (!id && !title) fail("Window action needs an id or title.");
  return {
    ...(id === undefined ? {} : { id }),
    ...(title === undefined ? {} : { title }),
  };
}

function normalizeJsonAction(input: unknown): Action {
  const obj = asRecord(input);
  const kind = nonEmptyText(obj.action, "action");
  switch (kind) {
    case "look":
      return { action: "look" };
    case "move":
      return {
        action: "move",
        x: coordinate(obj.x, "x"),
        y: coordinate(obj.y, "y"),
      };
    case "click":
    case "double_click":
    case "right_click":
    case "middle_click":
      return { action: kind, target: parseTarget(obj) };
    case "drag": {
      const durationMs =
        obj.durationMs === undefined
          ? undefined
          : integerInRange(obj.durationMs, "durationMs", 0, 60000);
      return {
        action: "drag",
        from: parseTarget(obj.from, "from"),
        to: parseTarget(obj.to, "to"),
        ...(durationMs === undefined ? {} : { durationMs }),
      };
    }
    case "scroll": {
      const direction = nonEmptyText(obj.direction, "direction");
      if (!["up", "down", "left", "right"].includes(direction))
        fail("direction must be up, down, left or right.");
      const amount =
        obj.amount === undefined
          ? 3
          : integerInRange(obj.amount, "amount", 1, 10000);
      const at =
        obj.at === undefined ? undefined : parsePointObject(obj.at, "at");
      return {
        action: "scroll",
        direction: direction as ScrollDirection,
        amount,
        ...(at === undefined ? {} : { at }),
      };
    }
    case "type":
      return {
        action: "type",
        text: boundedText(obj.text, "text", false, 100000),
      };
    case "press":
      return { action: "press", key: nonEmptyText(obj.key, "key") };
    case "hotkey":
      return { action: "hotkey", keys: parseKeys(obj.keys) };
    case "wait":
      return {
        action: "wait",
        ms: integerInRange(obj.ms, "ms", 0, 60000),
      };
    case "focus_window":
      return { action: "focus_window", ...parseWindowTarget(obj, true) };
    case "window": {
      const op = nonEmptyText(obj.op, "op").toLowerCase();
      if (!(WINDOW_OPS as readonly string[]).includes(op))
        fail("op must be minimize, maximize, restore, close or focus.");
      return {
        action: "window",
        op: op as WindowOp,
        ...parseWindowTarget(obj, true),
      };
    }
    case "launch_app":
      return { action: "launch_app", name: nonEmptyText(obj.name, "name") };
    case "open": {
      const target = nonEmptyText(obj.target, "target");
      if (/[\u0000-\u001f\u007f]/.test(target))
        fail("open target cannot contain control characters.");
      if (target.length > 2048) fail("open target exceeds 2048 characters.");
      return { action: "open", target };
    }
    case "clipboard_read":
      return { action: "clipboard_read" };
    case "clipboard_write":
      return {
        action: "clipboard_write",
        text: boundedText(obj.text, "text", true, 100000),
      };
    case "invoke":
      return { action: "invoke", target: parseTarget(obj) };
    case "set_value":
      return {
        action: "set_value",
        target: parseTarget(obj),
        text: boundedText(obj.text, "text", true, 100000),
      };
    case "list_windows":
      return { action: "list_windows" };
    case "say":
      return { action: "say", text: rawText(obj.text, "text") };
    case "done": {
      if (obj.message !== undefined && typeof obj.message !== "string")
        fail("message must be a string.");
      const message =
        typeof obj.message === "string" && obj.message.trim().length > 0
          ? obj.message.trim()
          : undefined;
      return { action: "done", ...(message === undefined ? {} : { message }) };
    }
    default:
      fail(`Unknown action: ${kind}`);
  }
}

function parseCoordinatePair(token: string, name: string): Point {
  const match = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(token);
  if (!match) fail(`${name} must look like x,y (0-1000).`);
  return {
    x: coordinate(Number(match[1]), `${name}.x`),
    y: coordinate(Number(match[2]), `${name}.y`),
  };
}

function parseDslTarget(token: string | undefined, name = "target"): TargetRef {
  if (!token) fail(`Missing ${name}.`);
  if (token.startsWith("#")) return { id: nonEmptyText(token.slice(1), "id") };
  return parseCoordinatePair(token, name);
}

function parseDslLine(line: string): Action {
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(line.trim());
  if (!match) fail("Empty action.");
  const command = (match[1] ?? "").toLowerCase();
  const rest = (match[2] ?? "").trim();
  switch (command) {
    case "look":
      if (rest) fail("look takes no arguments.");
      return { action: "look" };
    case "move": {
      const point = parseCoordinatePair(rest, "move");
      return { action: "move", x: point.x, y: point.y };
    }
    case "click":
    case "double_click":
    case "right_click":
    case "middle_click":
      return { action: command, target: parseDslTarget(rest) };
    case "drag": {
      const parts = rest.split(/\s+/).filter(Boolean);
      if (parts.length < 2 || parts.length > 3)
        fail("drag needs: from to [durationMs] (each #id or x,y).");
      const from = parseDslTarget(parts[0], "drag.from");
      const to = parseDslTarget(parts[1], "drag.to");
      const durationMs =
        parts[2] === undefined
          ? undefined
          : integerInRange(Number(parts[2]), "durationMs", 0, 60000);
      return {
        action: "drag",
        from,
        to,
        ...(durationMs === undefined ? {} : { durationMs }),
      };
    }
    case "scroll": {
      const parts = rest.split(/\s+/).filter(Boolean);
      const direction = (parts[0] ?? "").toLowerCase();
      if (!["up", "down", "left", "right"].includes(direction))
        fail("scroll direction must be up, down, left or right.");
      const amount =
        parts[1] === undefined
          ? 3
          : integerInRange(Number(parts[1]), "amount", 1, 10000);
      if (parts.length > 2) fail("scroll takes direction and optional amount.");
      return {
        action: "scroll",
        direction: direction as ScrollDirection,
        amount,
      };
    }
    case "type": {
      if (!rest) fail("type needs text.");
      if (rest.startsWith('"')) {
        try {
          const parsed: unknown = JSON.parse(rest);
          if (typeof parsed !== "string") fail("type text must be a string.");
          return { action: "type", text: parsed.length ? parsed : "" };
        } catch (error) {
          if (error instanceof ActionParseError) throw error;
          fail("type has an invalid quoted string.");
        }
      }
      return { action: "type", text: rest };
    }
    case "press":
      return { action: "press", key: nonEmptyText(rest, "key") };
    case "hotkey":
      return { action: "hotkey", keys: parseKeys(rest) };
    case "wait":
      if (!rest) fail("wait needs milliseconds.");
      return { action: "wait", ms: integerInRange(Number(rest), "ms", 0, 60000) };
    case "focus_window": {
      if (!rest) fail("focus_window needs an id or title.");
      return rest.startsWith("#")
        ? { action: "focus_window", id: nonEmptyText(rest.slice(1), "id") }
        : { action: "focus_window", title: rest };
    }
    case "window": {
      const parts = /^(\S+)(?:\s+([\s\S]+))?$/.exec(rest);
      if (!parts) fail("window needs: op (#id | title).");
      const op = (parts[1] ?? "").toLowerCase();
      if (!(WINDOW_OPS as readonly string[]).includes(op))
        fail("window op must be minimize, maximize, restore, close or focus.");
      const target = (parts[2] ?? "").trim();
      if (!target) fail("window needs an id or title.");
      return target.startsWith("#")
        ? { action: "window", op: op as WindowOp, id: nonEmptyText(target.slice(1), "id") }
        : { action: "window", op: op as WindowOp, title: target };
    }
    case "launch_app":
      return { action: "launch_app", name: nonEmptyText(rest, "name") };
    case "open": {
      const target = nonEmptyText(rest, "target");
      if (/[\u0000-\u001f\u007f]/.test(target))
        fail("open target cannot contain control characters.");
      return { action: "open", target };
    }
    case "clipboard_read":
      if (rest) fail("clipboard_read takes no arguments.");
      return { action: "clipboard_read" };
    case "clipboard_write":
      if (!rest) fail("clipboard_write needs text.");
      return { action: "clipboard_write", text: rest };
    case "invoke":
      return { action: "invoke", target: parseDslTarget(rest) };
    case "set_value": {
      const parts = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
      if (!parts) fail("set_value needs: target text.");
      const target = parseDslTarget(parts[1], "set_value.target");
      const text = parts[2] ?? "";
      return { action: "set_value", target, text };
    }
    case "list_windows":
      if (rest) fail("list_windows takes no arguments.");
      return { action: "list_windows" };
    case "say":
      if (!rest) fail("say needs text.");
      return { action: "say", text: rest };
    case "done":
      return {
        action: "done",
        ...(rest ? { message: rest } : {}),
      };
    default:
      fail(`Unknown action: ${command}`);
  }
}

export function parseActionLine(line: string): Action {
  const cleaned = line.replace(/^\uFEFF/, "").trim();
  if (!cleaned) fail("Empty action line.");
  if (!cleaned.startsWith("{")) return parseDslLine(cleaned);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    fail("Invalid JSON action line.");
  }
  return normalizeJsonAction(parsed);
}

const POINT_TOKEN = "-?\\d+(?:\\.\\d+)?,-?\\d+(?:\\.\\d+)?";
const TARGET_TOKEN = `(?:#\\S+|${POINT_TOKEN})`;
// Deliberately conservative shapes for text-DSL actions in streamed model
// output so ordinary prose ("Open the browser and search.") is ignored instead
// of being executed as a command. Anything that matches is still parsed and
// range-checked by parseDslLine.
const DSL_STREAM_PATTERNS: readonly RegExp[] = [
  /^(?:look|list_windows|clipboard_read)$/i,
  /^wait\s+\d+$/i,
  new RegExp(`^move\\s+${POINT_TOKEN}$`, "i"),
  new RegExp(`^(?:click|double_click|right_click|middle_click|invoke)\\s+${TARGET_TOKEN}$`, "i"),
  new RegExp(`^drag\\s+${TARGET_TOKEN}\\s+${TARGET_TOKEN}(?:\\s+\\d+)?$`, "i"),
  /^scroll\s+(?:up|down|left|right)(?:\s+\d+)?$/i,
  /^press\s+\S+$/i,
  /^hotkey\s+[a-z0-9+]+$/i,
  /^type\s+"/i,
  /^done(?:\s+[\s\S]+)?$/i,
  /^say\s+[\s\S]+$/i,
  /^open\s+\S+$/i,
  /^launch_app\s+\S+$/i,
  /^clipboard_write\s+[\s\S]+$/i,
  new RegExp(`^set_value\\s+${TARGET_TOKEN}(?:\\s+[\\s\\S]*)?$`, "i"),
  /^focus_window\s+(?:#\S+|"[\s\S]+")$/i,
  /^window\s+(?:minimize|maximize|restore|close|focus)\s+(?:#\S+|"[\s\S]+"|[\s\S]+)$/i,
];

function looksLikeDslAction(line: string): boolean {
  return DSL_STREAM_PATTERNS.some((pattern) => pattern.test(line));
}

function isJsonStart(ch: string | undefined): boolean {
  return ch === "{" || ch === "[";
}

// Returns the index just past the balanced JSON value starting at `start`, or
// -1 while the value is still open or mismatched. Braces inside JSON strings
// and escaped quotes are ignored so a `type` action may carry any text.
function scanJsonValue(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? "}" : "]");
      continue;
    }
    if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) return -1;
      if (stack.length === 0) return index + 1;
    }
  }
  return -1;
}

function firstJsonStart(text: string): number {
  const objectAt = text.indexOf("{");
  const arrayAt = text.indexOf("[");
  if (objectAt < 0) return arrayAt;
  if (arrayAt < 0) return objectAt;
  return Math.min(objectAt, arrayAt);
}

// One complete action per line, so each command can run while the model
// streams. The parser tolerates chatty model output (prose, markdown fences,
// pretty-printed JSON, top-level arrays, actions embedded in a sentence) while
// every object that carries an `action` is validated just as strictly as a
// single-line JSON action, so malformed actions still fail loudly.
export class ActionStreamParser {
  private buffer = "";
  private pendingJson = "";

  push(chunk: string): Action[] {
    this.buffer += chunk;
    return this.drain(false);
  }

  finish(): Action[] {
    const actions = this.drain(true);
    if (this.pendingJson) {
      const pending = this.pendingJson;
      this.pendingJson = "";
      this.emitJsonCandidate(pending, actions, true);
    }
    return actions;
  }

  private drain(final: boolean): Action[] {
    const actions: Action[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.consumeLine(line, actions);
      newline = this.buffer.indexOf("\n");
    }
    if (final) {
      const line = this.buffer;
      this.buffer = "";
      this.consumeLine(line, actions);
    }
    return actions;
  }

  private consumeLine(rawLine: string, actions: Action[]): void {
    const trimmed = rawLine.replace(/\r$/, "").trim();
    if (this.pendingJson) {
      const joined = `${this.pendingJson}\n${trimmed}`;
      const end = scanJsonValue(joined, 0);
      if (end > 0) {
        this.pendingJson = "";
        this.emitJsonCandidate(joined.slice(0, end), actions, true);
        const rest = joined.slice(end).trim();
        if (rest) this.consumeLine(rest, actions);
        return;
      }
      // A complete fresh action line means the earlier object fragment was
      // broken; drop it instead of swallowing the rest of the stream. Arrays
      // are exempt because a pretty-printed action object is a valid element.
      if (
        this.pendingJson.startsWith("{") &&
        trimmed &&
        (looksLikeDslAction(trimmed) || this.isWholeJsonValue(trimmed))
      ) {
        this.pendingJson = "";
        this.consumeLine(trimmed, actions);
        return;
      }
      this.pendingJson = joined;
      return;
    }
    if (!trimmed || trimmed.startsWith("```")) return;
    if (looksLikeDslAction(trimmed)) {
      actions.push(parseDslLine(trimmed));
      return;
    }
    let rest = trimmed;
    while (rest.length > 0) {
      const start = firstJsonStart(rest);
      if (start < 0) return;
      const end = scanJsonValue(rest, start);
      if (end < 0) {
        this.pendingJson = rest.slice(start);
        return;
      }
      this.emitJsonCandidate(rest.slice(start, end), actions, false);
      rest = rest.slice(end).trim();
    }
  }

  private isWholeJsonValue(text: string): boolean {
    if (!isJsonStart(text[0])) return false;
    if (scanJsonValue(text, 0) !== text.length) return false;
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  }

  private emitJsonCandidate(candidate: string, actions: Action[], strict: boolean): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      if (strict || /"action"\s*:/.test(candidate)) fail("Invalid JSON action line.");
      return;
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isRecord(item) && "action" in item) actions.push(normalizeJsonAction(item));
        else if (strict && !isRecord(item)) fail("Action must be a JSON object.");
      }
      return;
    }
    if (isRecord(parsed) && "action" in parsed) actions.push(normalizeJsonAction(parsed));
  }
}
