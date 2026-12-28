export const ACTION_KINDS = [
  "look",
  "zoom",
  "move",
  "click",
  "double_click",
  "triple_click",
  "right_click",
  "middle_click",
  "mouse_down",
  "mouse_up",
  "drag",
  "scroll",
  "type",
  "press",
  "key_down",
  "key_up",
  "hotkey",
  "wait",
  "wait_for",
  "focus_window",
  "window",
  "launch_app",
  "open",
  "clipboard_read",
  "clipboard_write",
  "invoke",
  "set_value",
  "uia_action",
  "list_windows",
  "run_shell",
  "list_dir",
  "read_file",
  "write_file",
  "file_ops",
  "search_files",
  "system_info",
  "volume",
  "say",
  "done",
] as const;

export type ActionKind = (typeof ACTION_KINDS)[number];
export type Point = { x: number; y: number };
export type TargetRef = { id: string } | Point;
export type ScrollDirection = "up" | "down" | "left" | "right";
export const SCROLL_UNITS = ["pixels", "lines", "notches", "pages"] as const;
export type ScrollUnit = (typeof SCROLL_UNITS)[number];
export type MouseButton = "left" | "right" | "middle" | "x1" | "x2";
export const WINDOW_OPS = [
  "minimize",
  "maximize",
  "restore",
  "close",
  "focus",
  "move",
  "resize",
  "snap_left",
  "snap_right",
  "snap_top_left",
  "snap_top_right",
  "snap_bottom_left",
  "snap_bottom_right",
  "always_on_top",
] as const;
export type WindowOp = (typeof WINDOW_OPS)[number];
export const UIA_ACTION_OPS = [
  "toggle",
  "select",
  "expand",
  "collapse",
  "focus",
  "scroll_into_view",
] as const;
export type UiaActionOp = (typeof UIA_ACTION_OPS)[number];
export const FILE_OPS = ["mkdir", "copy", "move", "rename", "recycle"] as const;
export type FileOp = (typeof FILE_OPS)[number];
export const VOLUME_OPS = ["get", "set", "step", "mute", "unmute"] as const;
export type VolumeOp = (typeof VOLUME_OPS)[number];
export const WAIT_FOR_KINDS = ["change", "window", "stable"] as const;
export type WaitForKind = (typeof WAIT_FOR_KINDS)[number];

export type Action =
  | { action: "look" }
  | { action: "zoom"; x: number; y: number; w: number; h: number }
  | { action: "move"; x: number; y: number }
  | {
      action: "click" | "double_click" | "triple_click" | "right_click" | "middle_click";
      target: TargetRef;
      button?: MouseButton;
      modifiers?: string[];
      holdMs?: number;
    }
  | { action: "mouse_down"; target?: TargetRef; button?: MouseButton }
  | { action: "mouse_up"; target?: TargetRef; button?: MouseButton }
  | {
      action: "drag";
      from: TargetRef;
      to: TargetRef;
      durationMs?: number;
      button?: "left" | "right" | "middle";
      modifiers?: string[];
      holdMs?: number;
      settleMs?: number;
      waypoints?: Point[];
    }
  | {
      action: "scroll";
      direction: ScrollDirection;
      amount: number;
      unit?: ScrollUnit;
      at?: Point;
      modifiers?: string[];
    }
  | { action: "type"; text: string; clear?: boolean; submit?: boolean; paste?: boolean }
  | { action: "press"; key: string }
  | { action: "key_down"; key: string }
  | { action: "key_up"; key: string }
  | { action: "hotkey"; keys: string[] }
  | { action: "wait"; ms: number }
  | {
      action: "wait_for";
      kind: WaitForKind;
      title?: string;
      timeoutMs?: number;
      threshold?: number;
      stableMs?: number;
    }
  | { action: "focus_window"; id?: string; title?: string }
  | {
      action: "window";
      op: WindowOp;
      id?: string;
      title?: string;
      x?: number;
      y?: number;
      w?: number;
      h?: number;
      on?: boolean;
    }
  | { action: "launch_app"; name: string }
  | { action: "open"; target: string }
  | { action: "clipboard_read" }
  | { action: "clipboard_write"; text: string }
  | { action: "invoke"; target: TargetRef }
  | { action: "set_value"; target: TargetRef; text: string }
  | { action: "uia_action"; op: UiaActionOp; target: TargetRef }
  | { action: "list_windows" }
  | { action: "run_shell"; command: string; timeoutMs?: number }
  | { action: "list_dir"; path: string }
  | { action: "read_file"; path: string; maxChars?: number }
  | { action: "write_file"; path: string; content: string; append?: boolean }
  | { action: "file_ops"; op: FileOp; path: string; dest?: string }
  | { action: "search_files"; path: string; query: string; maxResults?: number; maxMs?: number }
  | { action: "system_info" }
  | { action: "volume"; op: VolumeOp; level?: number; delta?: number }
  | { action: "say"; text: string }
  | { action: "done"; message?: string };

// Sensitive payloads are only represented by length in records, events and logs.
export function redactAction(action: Action): Action {
  switch (action.action) {
    case "type":
      return {
        action: "type",
        text: `[redacted:${action.text.length} chars]`,
        ...(action.clear === true ? { clear: true } : {}),
        ...(action.submit === true ? { submit: true } : {}),
        ...(action.paste === undefined ? {} : { paste: action.paste }),
      };
    case "write_file":
      return {
        action: "write_file",
        path: action.path,
        content: `[redacted:${action.content.length} chars]`,
        ...(action.append === true ? { append: true } : {}),
      };
    case "set_value":
      return { action: "set_value", target: action.target, text: `[redacted:${action.text.length} chars]` };
    case "clipboard_write":
      return { action: "clipboard_write", text: `[redacted:${action.text.length} chars]` };
    case "run_shell":
      return {
        action: "run_shell",
        command:
          action.command.length > 400
            ? `${action.command.slice(0, 400)}…`
            : action.command,
        ...(action.timeoutMs === undefined ? {} : { timeoutMs: action.timeoutMs }),
      };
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

function numberInRange(
  value: unknown,
  name: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  )
    fail(`${name} must be a number between ${min} and ${max}.`);
  return value;
}

function parseScrollUnit(value: string): ScrollUnit | null {
  switch (value.trim().toLowerCase()) {
    case "px":
    case "pixel":
    case "pixels":
      return "pixels";
    case "line":
    case "lines":
      return "lines";
    case "notch":
    case "notches":
      return "notches";
    case "page":
    case "pages":
      return "pages";
    default:
      return null;
  }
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
  if (hasId) {
    if (typeof obj.id === "number" && Number.isInteger(obj.id) && obj.id >= 1) {
      return { id: `e${obj.id}` };
    }
    const rawId = nonEmptyText(obj.id, "id");
    return { id: /^\d+$/.test(rawId) ? `e${rawId}` : rawId };
  }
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
    case "zoom": {
      const x = integerInRange(obj.x, "x", 0, 990);
      const y = integerInRange(obj.y, "y", 0, 990);
      const w = integerInRange(obj.w, "w", 10, 600);
      const h = integerInRange(obj.h, "h", 10, 600);
      if (x + w > 1000 || y + h > 1000) fail("zoom region must fit inside 0-1000.");
      return { action: "zoom", x, y, w, h };
    }
    case "move":
      return {
        action: "move",
        x: coordinate(obj.x, "x"),
        y: coordinate(obj.y, "y"),
      };
    case "click":
    case "double_click":
    case "triple_click":
    case "right_click":
    case "middle_click": {
      const target = parseTarget(obj);
      const modifiers =
        obj.modifiers === undefined
          ? undefined
          : Array.isArray(obj.modifiers)
            ? obj.modifiers.filter((m): m is string => typeof m === "string" && m.trim().length > 0).slice(0, 4)
            : fail("modifiers must be an array of strings.");
      const holdMs =
        obj.holdMs === undefined ? undefined : integerInRange(obj.holdMs, "holdMs", 0, 10000);
      const rawBtn = typeof obj.button === "string" ? obj.button.toLowerCase() : undefined;
      const button =
        kind === "click" && rawBtn && ["left", "right", "middle", "x1", "x2"].includes(rawBtn)
          ? (rawBtn as MouseButton)
          : undefined;
      return {
        action: kind,
        target,
        ...(button === undefined ? {} : { button }),
        ...(modifiers && modifiers.length > 0 ? { modifiers } : {}),
        ...(holdMs === undefined ? {} : { holdMs }),
      };
    }
    case "mouse_down":
    case "mouse_up": {
      const rawBtn = typeof obj.button === "string" ? obj.button.toLowerCase() : "left";
      if (!["left", "right", "middle", "x1", "x2"].includes(rawBtn))
        fail("button must be left, right, middle, x1 or x2.");
      const hasTarget = obj.id !== undefined || (obj.x !== undefined && obj.y !== undefined);
      const target = hasTarget ? parseTarget(obj) : undefined;
      return {
        action: kind,
        button: rawBtn as MouseButton,
        ...(target === undefined ? {} : { target }),
      };
    }
    case "drag": {
      const durationMs =
        obj.durationMs === undefined
          ? undefined
          : integerInRange(obj.durationMs, "durationMs", 0, 60000);
      const holdMs =
        obj.holdMs === undefined ? undefined : integerInRange(obj.holdMs, "holdMs", 0, 5000);
      const settleMs =
        obj.settleMs === undefined ? undefined : integerInRange(obj.settleMs, "settleMs", 0, 5000);
      const rawBtn = typeof obj.button === "string" ? obj.button.toLowerCase() : undefined;
      const button =
        rawBtn && ["left", "right", "middle"].includes(rawBtn)
          ? (rawBtn as "left" | "right" | "middle")
          : undefined;
      const modifiers =
        obj.modifiers === undefined
          ? undefined
          : Array.isArray(obj.modifiers)
            ? obj.modifiers.filter((m): m is string => typeof m === "string" && m.trim().length > 0).slice(0, 4)
            : fail("modifiers must be an array of strings.");
      const waypoints =
        obj.waypoints === undefined
          ? undefined
          : Array.isArray(obj.waypoints)
            ? obj.waypoints.slice(0, 64).map((wp, idx) => parsePointObject(wp, `waypoints[${idx}]`))
            : fail("waypoints must be an array of {x,y} points.");
      return {
        action: "drag",
        from: parseTarget(obj.from, "from"),
        to: parseTarget(obj.to, "to"),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(button === undefined ? {} : { button }),
        ...(modifiers && modifiers.length > 0 ? { modifiers } : {}),
        ...(holdMs === undefined ? {} : { holdMs }),
        ...(settleMs === undefined ? {} : { settleMs }),
        ...(waypoints && waypoints.length > 0 ? { waypoints } : {}),
      };
    }
    case "scroll": {
      const direction = nonEmptyText(obj.direction, "direction");
      if (!["up", "down", "left", "right"].includes(direction))
        fail("direction must be up, down, left or right.");
      const amount =
        obj.amount === undefined
          ? 3
          : numberInRange(obj.amount, "amount", 0.1, 10000);
      let unit: ScrollUnit | undefined;
      if (obj.unit !== undefined) {
        if (typeof obj.unit !== "string") fail("unit must be pixels, lines, notches or pages.");
        const normalized = obj.unit.trim().toLowerCase();
        if (!(SCROLL_UNITS as readonly string[]).includes(normalized)) {
          fail("unit must be pixels, lines, notches or pages.");
        }
        unit = normalized as ScrollUnit;
      }
      const modifiers =
        obj.modifiers === undefined
          ? undefined
          : Array.isArray(obj.modifiers)
            ? obj.modifiers.filter((m): m is string => typeof m === "string" && m.trim().length > 0).slice(0, 4)
            : fail("modifiers must be an array of strings.");
      const at =
        obj.at === undefined ? undefined : parsePointObject(obj.at, "at");
      return {
        action: "scroll",
        direction: direction as ScrollDirection,
        amount,
        ...(unit === undefined ? {} : { unit }),
        ...(at === undefined ? {} : { at }),
        ...(modifiers && modifiers.length > 0 ? { modifiers } : {}),
      };
    }
    case "type": {
      const clear = obj.clear === true;
      const submit = obj.submit === true;
      const paste = typeof obj.paste === "boolean" ? obj.paste : undefined;
      return {
        action: "type",
        text: boundedText(obj.text, "text", false, 100000),
        ...(clear ? { clear: true } : {}),
        ...(submit ? { submit: true } : {}),
        ...(paste === undefined ? {} : { paste }),
      };
    }
    case "press":
      return { action: "press", key: nonEmptyText(obj.key, "key") };
    case "key_down":
    case "key_up":
      return { action: kind, key: nonEmptyText(obj.key, "key") };
    case "hotkey":
      return { action: "hotkey", keys: parseKeys(obj.keys) };
    case "wait":
      return {
        action: "wait",
        ms: integerInRange(obj.ms, "ms", 0, 60000),
      };
    case "wait_for": {
      const wfKind = nonEmptyText(obj.kind, "kind").toLowerCase();
      if (!(WAIT_FOR_KINDS as readonly string[]).includes(wfKind))
        fail("wait_for kind must be change, window or stable.");
      const title =
        typeof obj.title === "string" && obj.title.trim().length > 0
          ? obj.title.trim().slice(0, 200)
          : undefined;
      if (wfKind === "window" && !title) fail("wait_for window requires title.");
      const timeoutMs =
        obj.timeoutMs === undefined ? undefined : integerInRange(obj.timeoutMs, "timeoutMs", 100, 30000);
      const stableMs =
        obj.stableMs === undefined ? undefined : integerInRange(obj.stableMs, "stableMs", 50, 5000);
      const threshold =
        obj.threshold === undefined
          ? undefined
          : typeof obj.threshold === "number" && Number.isFinite(obj.threshold)
            ? Math.min(0.5, Math.max(0.001, obj.threshold))
            : fail("threshold must be a finite number.");
      return {
        action: "wait_for",
        kind: wfKind as WaitForKind,
        ...(title === undefined ? {} : { title }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(threshold === undefined ? {} : { threshold }),
        ...(stableMs === undefined ? {} : { stableMs }),
      };
    }
    case "focus_window":
      return { action: "focus_window", ...parseWindowTarget(obj, true) };
    case "window": {
      const op = nonEmptyText(obj.op, "op").toLowerCase();
      if (!(WINDOW_OPS as readonly string[]).includes(op))
        fail(`Unsupported window op: ${op}`);
      const x = obj.x === undefined ? undefined : integerInRange(obj.x, "x", 0, 1000);
      const y = obj.y === undefined ? undefined : integerInRange(obj.y, "y", 0, 1000);
      const w = obj.w === undefined ? undefined : integerInRange(obj.w, "w", 50, 1000);
      const h = obj.h === undefined ? undefined : integerInRange(obj.h, "h", 50, 1000);
      const on = typeof obj.on === "boolean" ? obj.on : undefined;
      return {
        action: "window",
        op: op as WindowOp,
        ...parseWindowTarget(obj, true),
        ...(x === undefined ? {} : { x }),
        ...(y === undefined ? {} : { y }),
        ...(w === undefined ? {} : { w }),
        ...(h === undefined ? {} : { h }),
        ...(on === undefined ? {} : { on }),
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
    case "uia_action": {
      const op = nonEmptyText(obj.op, "op").toLowerCase();
      if (!(UIA_ACTION_OPS as readonly string[]).includes(op))
        fail("uia_action op must be toggle, select, expand, collapse, focus or scroll_into_view.");
      return { action: "uia_action", op: op as UiaActionOp, target: parseTarget(obj) };
    }
    case "list_windows":
      return { action: "list_windows" };
    case "write_file": {
      const path = boundedText(obj.path, "path", false, 2048).trim();
      if (!path || /[\u0000-\u001f\u007f]/.test(path)) fail("path is invalid.");
      const content = boundedText(obj.content, "content", true, 262144);
      return {
        action: "write_file",
        path,
        content,
        ...(obj.append === true ? { append: true } : {}),
      };
    }
    case "file_ops": {
      const op = nonEmptyText(obj.op, "op").toLowerCase();
      if (!(FILE_OPS as readonly string[]).includes(op))
        fail("file_ops op must be mkdir, copy, move, rename or recycle.");
      const path = boundedText(obj.path, "path", false, 2048).trim();
      if (!path || /[\u0000-\u001f\u007f]/.test(path)) fail("path is invalid.");
      const dest =
        typeof obj.dest === "string" && obj.dest.trim().length > 0
          ? obj.dest.trim().slice(0, 2048)
          : undefined;
      if ((op === "copy" || op === "move" || op === "rename") && !dest)
        fail(`file_ops ${op} requires dest.`);
      return {
        action: "file_ops",
        op: op as FileOp,
        path,
        ...(dest === undefined ? {} : { dest }),
      };
    }
    case "search_files": {
      const path = boundedText(obj.path, "path", false, 2048).trim();
      if (!path || /[\u0000-\u001f\u007f]/.test(path)) fail("path is invalid.");
      const query = boundedText(obj.query, "query", false, 256).trim();
      const maxResults =
        obj.maxResults === undefined
          ? undefined
          : integerInRange(obj.maxResults, "maxResults", 1, 200);
      const maxMs =
        obj.maxMs === undefined ? undefined : integerInRange(obj.maxMs, "maxMs", 100, 10000);
      return {
        action: "search_files",
        path,
        query,
        ...(maxResults === undefined ? {} : { maxResults }),
        ...(maxMs === undefined ? {} : { maxMs }),
      };
    }
    case "system_info":
      return { action: "system_info" };
    case "volume": {
      const op = typeof obj.op === "string" ? obj.op.trim().toLowerCase() : "get";
      if (!(VOLUME_OPS as readonly string[]).includes(op))
        fail("volume op must be get, set, step, mute or unmute.");
      const level =
        obj.level === undefined ? undefined : integerInRange(obj.level, "level", 0, 100);
      const delta =
        obj.delta === undefined ? undefined : integerInRange(obj.delta, "delta", -100, 100);
      return {
        action: "volume",
        op: op as VolumeOp,
        ...(level === undefined ? {} : { level }),
        ...(delta === undefined ? {} : { delta }),
      };
    }
    case "run_shell": {
      const command = boundedText(obj.command, "command", false, 8000).trim();
      if (!command) fail("command must be a non-empty string.");
      const timeoutMs =
        obj.timeoutMs === undefined
          ? undefined
          : integerInRange(obj.timeoutMs, "timeoutMs", 500, 60000);
      return {
        action: "run_shell",
        command,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      };
    }
    case "list_dir": {
      const path = boundedText(obj.path, "path", false, 2048).trim();
      if (!path || /[\u0000-\u001f\u007f]/.test(path)) fail("path is invalid.");
      return { action: "list_dir", path };
    }
    case "read_file": {
      const path = boundedText(obj.path, "path", false, 2048).trim();
      if (!path || /[\u0000-\u001f\u007f]/.test(path)) fail("path is invalid.");
      const maxChars =
        obj.maxChars === undefined
          ? undefined
          : integerInRange(obj.maxChars, "maxChars", 64, 16384);
      return {
        action: "read_file",
        path,
        ...(maxChars === undefined ? {} : { maxChars }),
      };
    }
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
    case "zoom": {
      const parts = rest.split(/[\s,]+/).filter(Boolean);
      if (parts.length !== 4) fail("zoom needs: x y w h (integers in 0-1000).");
      const x = integerInRange(Number(parts[0]), "x", 0, 990);
      const y = integerInRange(Number(parts[1]), "y", 0, 990);
      const w = integerInRange(Number(parts[2]), "w", 10, 600);
      const h = integerInRange(Number(parts[3]), "h", 10, 600);
      if (x + w > 1000 || y + h > 1000) fail("zoom region must fit inside 0-1000.");
      return { action: "zoom", x, y, w, h };
    }
    case "move": {
      const point = parseCoordinatePair(rest, "move");
      return { action: "move", x: point.x, y: point.y };
    }
    case "click":
    case "double_click":
    case "triple_click":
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
      if (parts.length > 3) fail("scroll takes direction, optional amount and optional unit.");
      let amount = 3;
      let unit: ScrollUnit | undefined;
      if (parts[1] !== undefined) {
        const suffixMatch = /^(-?\d+(?:\.\d+)?)([a-z]+)$/i.exec(parts[1]);
        if (suffixMatch) {
          amount = numberInRange(Number(suffixMatch[1]), "amount", 0.1, 10000);
          const parsedUnit = parseScrollUnit(suffixMatch[2] ?? "");
          if (!parsedUnit) fail("scroll unit must be pixels, lines, notches or pages.");
          unit = parsedUnit;
          if (parts[2] !== undefined) fail("scroll unit already specified.");
        } else {
          amount = numberInRange(Number(parts[1]), "amount", 0.1, 10000);
          if (parts[2] !== undefined) {
            const parsedUnit = parseScrollUnit(parts[2]);
            if (!parsedUnit) fail("scroll unit must be pixels, lines, notches or pages.");
            unit = parsedUnit;
          }
        }
      }
      return {
        action: "scroll",
        direction: direction as ScrollDirection,
        amount,
        ...(unit === undefined ? {} : { unit }),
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
    case "system_info":
      if (rest) fail("system_info takes no arguments.");
      return { action: "system_info" };
    case "volume": {
      const parts = rest.split(/\s+/).filter(Boolean);
      const op = (parts[0] ?? "get").toLowerCase();
      if (!(VOLUME_OPS as readonly string[]).includes(op))
        fail("volume op must be get, set, step, mute or unmute.");
      const num = parts[1] !== undefined ? Number(parts[1]) : undefined;
      return {
        action: "volume",
        op: op as VolumeOp,
        ...(op === "set" && num !== undefined && Number.isFinite(num)
          ? { level: Math.min(100, Math.max(0, Math.round(num))) }
          : {}),
        ...(op === "step" && num !== undefined && Number.isFinite(num)
          ? { delta: Math.min(100, Math.max(-100, Math.round(num))) }
          : {}),
      };
    }
    case "key_down":
    case "key_up":
      return { action: command, key: nonEmptyText(rest, "key") };
    case "run_shell":
      if (!rest) fail("run_shell needs a command.");
      return { action: "run_shell", command: rest };
    case "list_dir":
      if (!rest) fail("list_dir needs a path.");
      return { action: "list_dir", path: rest };
    case "read_file":
      if (!rest) fail("read_file needs a path.");
      return { action: "read_file", path: rest };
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
  /^(?:look|list_windows|clipboard_read|system_info)$/i,
  /^zoom\s+\d+[\s,]+\d+[\s,]+\d+[\s,]+\d+$/i,
  /^wait\s+\d+$/i,
  /^volume\s+(?:get|mute|unmute|set\s+\d+|step\s+-?\d+)$/i,
  new RegExp(`^move\\s+${POINT_TOKEN}$`, "i"),
  new RegExp(`^(?:click|double_click|triple_click|right_click|middle_click|invoke)\\s+${TARGET_TOKEN}$`, "i"),
  new RegExp(`^drag\\s+${TARGET_TOKEN}\\s+${TARGET_TOKEN}(?:\\s+\\d+)?$`, "i"),
  /^scroll\s+(?:up|down|left|right)(?:\s+\d+)?$/i,
  /^(?:press|key_down|key_up)\s+\S+$/i,
  /^hotkey\s+[a-z0-9+]+$/i,
  /^type\s+"/i,
  /^done(?:\s+[\s\S]+)?$/i,
  /^say\s+[\s\S]+$/i,
  /^open\s+\S+$/i,
  /^launch_app\s+\S+$/i,
  /^clipboard_write\s+[\s\S]+$/i,
  /^run_shell\s+[\s\S]+$/i,
  /^list_dir\s+[\s\S]+$/i,
  /^read_file\s+[\s\S]+$/i,
  new RegExp(`^set_value\\s+${TARGET_TOKEN}(?:\\s+[\\s\\S]*)?$`, "i"),
  /^focus_window\s+(?:#\S+|"[\s\S]+")$/i,
  /^window\s+(?:minimize|maximize|restore|close|focus|snap_left|snap_right|snap_top_left|snap_top_right|snap_bottom_left|snap_bottom_right)\s+(?:#\S+|"[\s\S]+"|[\s\S]+)$/i,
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
    if (!trimmed || trimmed.startsWith("```") || /^<\/?tool_call>$/i.test(trimmed)) return;
    // Strip inline <tool_call>...</tool_call> wrappers used by Qwen/DeepSeek-style models.
    const unwrapped = trimmed
      .replace(/^<tool_call>\s*/i, "")
      .replace(/\s*<\/tool_call>$/i, "")
      .trim();
    if (!unwrapped) return;
    if (looksLikeDslAction(unwrapped)) {
      actions.push(parseDslLine(unwrapped));
      return;
    }
    let rest = unwrapped;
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
    if (isRecord(parsed)) {
      if ("action" in parsed) {
        actions.push(normalizeJsonAction(parsed));
        return;
      }
      // Accept Qwen/DeepSeek text-emitted tool call envelopes:
      // {"name":"desktop","arguments":{"steps":[...]}} or {"steps":[...]}
      if (Array.isArray(parsed.steps)) {
        for (const item of parsed.steps) {
          if (isRecord(item) && "action" in item) actions.push(normalizeJsonAction(item));
        }
        return;
      }
      if (parsed.name === "desktop" && parsed.arguments !== undefined) {
        const args =
          typeof parsed.arguments === "string"
            ? (JSON.parse(parsed.arguments) as unknown)
            : parsed.arguments;
        if (isRecord(args) && Array.isArray(args.steps)) {
          for (const item of args.steps) {
            if (isRecord(item) && "action" in item) actions.push(normalizeJsonAction(item));
          }
        }
      }
    }
  }
}
