import type { Action, ActionKind } from "../protocol/actions.ts";

export type SafetyDecision = "allow" | "ask" | "deny";

export const DEFAULT_SAFETY_RULES: Record<ActionKind, SafetyDecision> = {
  look: "allow",
  zoom: "allow",
  move: "allow",
  click: "allow",
  double_click: "allow",
  triple_click: "allow",
  right_click: "allow",
  middle_click: "allow",
  mouse_down: "allow",
  mouse_up: "allow",
  drag: "allow",
  scroll: "allow",
  type: "allow",
  press: "allow",
  key_down: "allow",
  key_up: "allow",
  hotkey: "allow",
  wait: "allow",
  wait_for: "allow",
  focus_window: "allow",
  window: "allow",
  launch_app: "ask",
  open: "ask",
  clipboard_read: "ask",
  clipboard_write: "allow",
  invoke: "allow",
  set_value: "allow",
  uia_action: "allow",
  list_windows: "allow",
  run_shell: "ask",
  list_dir: "ask",
  read_file: "ask",
  write_file: "ask",
  file_ops: "ask",
  search_files: "ask",
  system_info: "allow",
  volume: "allow",
  say: "allow",
  done: "allow",
};

export interface SafetyContext {
  secureField?: boolean;
}

// Input-like actions are blocked while a password field has focus.
const SECURE_FIELD_DENIED: ReadonlySet<ActionKind> = new Set<ActionKind>([
  "type",
  "press",
  "key_down",
  "key_up",
  "hotkey",
  "set_value",
  "uia_action",
  "clipboard_read",
  "clipboard_write",
  "run_shell",
  "write_file",
  "file_ops",
]);

// Local policy, not model output, decides whether an action may run.
export class SafetyGate {
  private readonly rules: Record<ActionKind, SafetyDecision>;

  constructor(overrides: Partial<Record<ActionKind, SafetyDecision>> = {}) {
    this.rules = { ...DEFAULT_SAFETY_RULES, ...overrides };
  }

  evaluate(action: Action, context: SafetyContext = {}): SafetyDecision {
    const rule = this.rules[action.action];
    if (rule === "deny") return "deny";
    if (context.secureField && SECURE_FIELD_DENIED.has(action.action)) return "deny";
    // Even an allowed policy asks for known destructive combinations/actions.
    if (action.action === "hotkey" && isDestructiveHotkey(action.keys)) return "ask";
    if (action.action === "window" && action.op === "close") return "ask";
    return rule;
  }
}

const DESTRUCTIVE_HOTKEYS = new Set([
  "alt+f4",
  "alt+ctrl+delete",
  "ctrl+esc+shift",
  "l+win",
]);

function isDestructiveHotkey(keys: string[]): boolean {
  const normalized = keys
    .map((key) => key.trim().toLowerCase().replace(/^windows$/, "win"))
    .sort()
    .join("+");
  return DESTRUCTIVE_HOTKEYS.has(normalized);
}
