export const ACTION_KINDS = [
  "look",
  "move",
  "click",
  "double_click",
  "right_click",
  "drag",
  "scroll",
  "type",
  "press",
  "hotkey",
  "wait",
  "focus_window",
  "launch_app",
  "say",
  "done",
] as const;

export type ActionKind = (typeof ACTION_KINDS)[number];
export type Point = { x: number; y: number };
export type TargetRef = { id: string } | Point;
export type ScrollDirection = "up" | "down" | "left" | "right";

export type Action =
  | { action: "look" }
  | { action: "move"; x: number; y: number }
  | {
      action: "click" | "double_click" | "right_click";
      target: TargetRef;
    }
  | { action: "drag"; from: Point; to: Point; durationMs?: number }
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
  | { action: "launch_app"; name: string }
  | { action: "say"; text: string }
  | { action: "done"; message?: string };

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

function parseTarget(obj: Record<string, unknown>): TargetRef {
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
  fail("Target needs an id or x/y coordinates.");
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
      return { action: kind, target: parseTarget(obj) };
    case "drag": {
      const durationMs =
        obj.durationMs === undefined
          ? undefined
          : integerInRange(obj.durationMs, "durationMs", 0, 60000);
      return {
        action: "drag",
        from: parsePointObject(obj.from, "from"),
        to: parsePointObject(obj.to, "to"),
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
      return { action: "type", text: rawText(obj.text, "text") };
    case "press":
      return { action: "press", key: nonEmptyText(obj.key, "key") };
    case "hotkey":
      return { action: "hotkey", keys: parseKeys(obj.keys) };
    case "wait":
      return {
        action: "wait",
        ms: integerInRange(obj.ms, "ms", 0, 60000),
      };
    case "focus_window": {
      const id =
        obj.id === undefined ? undefined : nonEmptyText(obj.id, "id");
      const title =
        obj.title === undefined ? undefined : nonEmptyText(obj.title, "title");
      if (!id && !title) fail("focus_window needs an id or title.");
      return {
        action: "focus_window",
        ...(id === undefined ? {} : { id }),
        ...(title === undefined ? {} : { title }),
      };
    }
    case "launch_app":
      return { action: "launch_app", name: nonEmptyText(obj.name, "name") };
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

function parseDslTarget(token: string | undefined): TargetRef {
  if (!token) fail("Missing click target.");
  if (token.startsWith("#")) return { id: nonEmptyText(token.slice(1), "id") };
  return parseCoordinatePair(token, "target");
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
      return { action: command, target: parseDslTarget(rest) };
    case "drag": {
      const parts = rest.split(/\s+/).filter(Boolean);
      if (parts.length < 2 || parts.length > 3)
        fail("drag needs: x1,y1 x2,y2 [durationMs].");
      const from = parseCoordinatePair(parts[0] ?? "", "drag.from");
      const to = parseCoordinatePair(parts[1] ?? "", "drag.to");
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
    case "focus_window":
      if (!rest) fail("focus_window needs an id or title.");
      return rest.startsWith("#")
        ? { action: "focus_window", id: nonEmptyText(rest.slice(1), "id") }
        : { action: "focus_window", title: rest };
    case "launch_app":
      return { action: "launch_app", name: nonEmptyText(rest, "name") };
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

// One complete action per line, so each command can run while the model streams.
export class ActionStreamParser {
  private buffer = "";

  push(chunk: string): Action[] {
    this.buffer += chunk;
    return this.drain(false);
  }

  finish(): Action[] {
    const actions = this.drain(true);
    if (this.buffer.trim().length > 0) {
      const line = this.buffer.trim();
      this.buffer = "";
      actions.push(parseActionLine(line));
    }
    return actions;
  }

  private drain(final: boolean): Action[] {
    const actions: Action[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      this.consume(line, actions);
      newline = this.buffer.indexOf("\n");
    }
    if (final) {
      const line = this.buffer.replace(/\r$/, "");
      this.buffer = "";
      this.consume(line, actions);
    }
    return actions;
  }

  private consume(line: string, actions: Action[]): void {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("```")) return;
    actions.push(parseActionLine(trimmed));
  }
}
