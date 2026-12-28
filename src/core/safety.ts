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
  stroke: "allow",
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

// Protected credential files: blocked even if the user generally allows file/shell tools.
const SENSITIVE_PATH_RE =
  /(?:^|[\\/])(?:vault\.bin|memory\.bin)(?:\.[^\\/]*)?$|[\\/]\.ssh[\\/]id_|[\\/]\.aws[\\/]credentials|[\\/]\.gnupg(?:[\\/]|$)|[\\/]windows[\\/]system32[\\/]config[\\/]sam$|[\\/]ntds\.dit$/i;

// Catastrophic disk wipes, Skyfall vault/memory tampering, or obfuscated download-exec chains.
const SHELL_DENY_RE =
  /\b(?:vault\.bin|memory\.bin|format-volume|clear-disk|bcdedit|vssadmin\s+delete\s+shadows|cipher\s+\/w)\b|remove-item\b[^\r\n]*\s+['"]?[a-z]:\\['"]?(?:\s|$)|rm\s+-rf\s+\/(?:\s|$)|(?:^|\s)-(?:enc|encodedcommand)\s+[A-Za-z0-9+/=]{12,}/i;

const SHELL_DOWNLOAD_EXEC_RE =
  /(?:\b(?:iex|invoke-expression)\b[\s\S]*\b(?:irm|iwr|invoke-webrequest|invoke-restmethod|curl|wget)\b|\b(?:irm|iwr|invoke-webrequest|invoke-restmethod|curl|wget)\b[\s\S]*\b(?:iex|invoke-expression)\b)/i;

// High-risk system mutations that must always prompt the user even if run_shell is set to "allow".
const SHELL_ASK_RE =
  /\b(?:reg\s+delete|set-mppreference|net\s+user|net\s+localgroup|stop-service|disable-windowsoptionalfeature)\b|remove-item\b[^\r\n]*-recurse\b/i;

// Dangerous URI schemes or UNC SMB paths (potential code execution or NTLM hash leak).
const DANGEROUS_OPEN_RE =
  /^\s*(?:javascript:|vbscript:|data:|ms-msdt:|search-ms:|\\\\|\/\/|file:\/\/(?:\\|\/{2})[^/])/i;

function isSensitiveCredentialPath(raw: string | undefined): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  return SENSITIVE_PATH_RE.test(raw.trim());
}

// Local policy, not model output, decides whether an action may run.
export class SafetyGate {
  private readonly rules: Record<ActionKind, SafetyDecision>;

  constructor(overrides: Partial<Record<ActionKind, SafetyDecision>> = {}) {
    this.rules = { ...DEFAULT_SAFETY_RULES, ...overrides };
  }

  evaluate(action: Action, context: SafetyContext = {}): SafetyDecision {
    // Hard credential & prompt-injection guards run before user rules so an
    // untrusted screen/document cannot read Skyfall's vault or wipe the PC.
    if (
      action.action === "read_file" ||
      action.action === "write_file" ||
      action.action === "list_dir" ||
      action.action === "search_files"
    ) {
      if (isSensitiveCredentialPath(action.path)) return "deny";
    }
    if (action.action === "file_ops") {
      if (isSensitiveCredentialPath(action.path) || isSensitiveCredentialPath(action.dest)) {
        return "deny";
      }
    }
    if (action.action === "open" && DANGEROUS_OPEN_RE.test(action.target)) {
      return "deny";
    }
    if (action.action === "run_shell") {
      const cmd = action.command;
      if (SHELL_DENY_RE.test(cmd) || SHELL_DOWNLOAD_EXEC_RE.test(cmd)) return "deny";
    }

    const rule = this.rules[action.action];
    if (rule === "deny") return "deny";
    if (context.secureField && SECURE_FIELD_DENIED.has(action.action)) return "deny";
    // Even an allowed policy asks for known destructive combinations/actions.
    if (action.action === "hotkey" && isDestructiveHotkey(action.keys)) return "ask";
    if (action.action === "window" && action.op === "close") return "ask";
    if (action.action === "run_shell" && SHELL_ASK_RE.test(action.command)) return "ask";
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
