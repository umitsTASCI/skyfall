import type { Action, ActionKind } from "../protocol/actions.ts";

export type SafetyDecision = "allow" | "ask" | "deny";

export const DEFAULT_SAFETY_RULES: Record<ActionKind, SafetyDecision> = {
  look: "allow",
  move: "allow",
  click: "allow",
  double_click: "allow",
  right_click: "allow",
  drag: "allow",
  scroll: "allow",
  type: "allow",
  press: "allow",
  hotkey: "allow",
  wait: "allow",
  focus_window: "allow",
  launch_app: "ask",
  say: "allow",
  done: "allow",
};

export interface SafetyContext {
  secureField?: boolean;
}

// Local policy, not model output, decides whether an action may run.
export class SafetyGate {
  private readonly rules: Record<ActionKind, SafetyDecision>;

  constructor(overrides: Partial<Record<ActionKind, SafetyDecision>> = {}) {
    this.rules = { ...DEFAULT_SAFETY_RULES, ...overrides };
  }

  evaluate(action: Action, context: SafetyContext = {}): SafetyDecision {
    const rule = this.rules[action.action];
    if (rule === "deny") return "deny";
    if (context.secureField) {
      if (
        action.action === "type" ||
        action.action === "press" ||
        action.action === "hotkey"
      )
        return "deny";
    }
    // Even an allowed hotkey policy asks for known destructive combinations.
    if (action.action === "hotkey" && isDestructiveHotkey(action.keys)) return "ask";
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
