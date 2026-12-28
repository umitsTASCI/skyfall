// Executes a Gemini Live `desktop` tool batch through the same local safety
// gate, approval flow and NativeExecutor used by planner sessions. Coordinates
// stay normalized 0-1000; screenshots and results are handled by the host.

import type { SafetyDecision, SafetyGate } from "../core/safety.ts";
import type { ActionExecutor } from "../core/executor.ts";
import { redactAction, type Action, type Point, type TargetRef } from "../protocol/actions.ts";

export interface GeminiActionRecord {
  action: Action;
  decision: SafetyDecision;
  executed: boolean;
  target?: Point;
  note?: string;
}

export interface GeminiActionRunOptions {
  safety: SafetyGate;
  executor: ActionExecutor;
  task: string;
  dryRun: boolean;
  signal: AbortSignal;
  probeSecureField?: () => Promise<boolean> | boolean;
  approve?: (action: Action) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

export interface GeminiActionRunResult {
  status: "completed" | "blocked" | "failed" | "cancelled";
  /** Model-safe feedback text returned as the tool response output. */
  output: string;
  records: GeminiActionRecord[];
  executed: number;
}

const MAX_FEEDBACK_CHARS = 6000;
const SECURE_DENIED = new Set([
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

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function pointOf(ref: TargetRef, name: string): Point {
  if ("x" in ref && "y" in ref && typeof ref.x === "number" && typeof ref.y === "number") {
    return { x: ref.x, y: ref.y };
  }
  throw new Error(`${name} için x,y koordinatı gerekli.`);
}

function describe(action: Action, target: Point | null): string {
  const base =
    action.action === "type"
      ? `type (${action.text.length} karakter)`
      : action.action === "set_value"
        ? `set_value (${action.text.length} karakter)`
        : action.action === "stroke"
          ? `stroke (${action.points.length} nokta, ${action.curve ?? "smooth"})`
          : JSON.stringify(redactAction(action));
  return target ? `${base} @(${Math.round(target.x)},${Math.round(target.y)})` : base;
}

export async function runGeminiActions(
  actions: readonly Action[],
  options: GeminiActionRunOptions,
): Promise<GeminiActionRunResult> {
  const records: GeminiActionRecord[] = [];
  const lines: string[] = [];
  let executed = 0;
  let status: GeminiActionRunResult["status"] = "completed";

  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms))));

  const finish = (): GeminiActionRunResult => {
    const raw = lines.join("\n").trim();
    const output = raw.length > MAX_FEEDBACK_CHARS ? `${raw.slice(0, MAX_FEEDBACK_CHARS)}…` : raw;
    return {
      status,
      output: output || (status === "completed" ? (executed > 0 ? "Executed" : "No action executed.") : status),
      records,
      executed,
    };
  };

  for (const action of actions) {
    if (options.signal.aborted) {
      status = "cancelled";
      lines.push("İşlem kullanıcı tarafından iptal edildi.");
      break;
    }
    if (action.action === "say" || action.action === "done" || action.action === "look") continue;
    if (action.action === "wait") {
      await sleep(action.ms);
      records.push({ action, decision: "allow", executed: true });
      lines.push(`wait ${action.ms}ms: tamam`);
      continue;
    }

    let secureField = false;
    if (options.probeSecureField && SECURE_DENIED.has(action.action)) {
      try {
        secureField = (await options.probeSecureField()) === true;
      } catch {
        if (!options.dryRun) secureField = true;
      }
    }

    const decision = options.safety.evaluate(action, { secureField });
    const record: GeminiActionRecord = {
      action: redactAction(action),
      decision,
      executed: false,
    };

    if (decision === "deny") {
      record.note = "safety_denied";
      records.push(record);
      status = "blocked";
      lines.push(`Engellendi: ${action.action} güvenlik politikasıyla yasak.`);
      break;
    }
    if (decision === "ask") {
      let approved = false;
      if (options.approve) {
        try {
          approved = (await options.approve(action)) === true;
        } catch {
          approved = false;
        }
      }
      if (!approved || options.signal.aborted) {
        record.note = "approval_declined";
        records.push(record);
        status = options.signal.aborted ? "cancelled" : "blocked";
        lines.push(
          options.signal.aborted
            ? "İşlem iptal edildi."
            : `Kullanıcı ${action.action} işlemini onaylamadı.`,
        );
        break;
      }
    }

    let target: Point | null = null;
    let execAction: Action = action;
    try {
      switch (action.action) {
        case "move":
          target = { x: action.x, y: action.y };
          break;
        case "click":
        case "double_click":
        case "triple_click":
        case "right_click":
        case "middle_click":
        case "invoke":
        case "set_value":
          target = pointOf(action.target, action.action);
          break;
        case "drag": {
          const from = pointOf(action.from, "drag.from");
          const to = pointOf(action.to, "drag.to");
          execAction = {
            action: "drag",
            from,
            to,
            ...(action.durationMs === undefined ? {} : { durationMs: action.durationMs }),
            ...(action.button === undefined ? {} : { button: action.button }),
            ...(action.modifiers === undefined ? {} : { modifiers: action.modifiers }),
            ...(action.holdMs === undefined ? {} : { holdMs: action.holdMs }),
            ...(action.settleMs === undefined ? {} : { settleMs: action.settleMs }),
            ...(action.waypoints === undefined ? {} : { waypoints: action.waypoints }),
            ...(action.space === "px" ? { space: "px" as const } : {}),
          };
          break;
        }
        case "mouse_down":
        case "mouse_up":
          if (action.target && "x" in action.target && "y" in action.target) {
            target = { x: action.target.x, y: action.target.y };
          }
          break;
        case "stroke":
          break;
        case "scroll":
          if (action.at) target = { x: action.at.x, y: action.at.y };
          break;
        default:
          break;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Hedef çözümlenemedi.";
      record.note = message;
      records.push(record);
      status = "failed";
      lines.push(`Hata: ${clip(message, 240)}`);
      break;
    }

    try {
      const observation = await options.executor.execute(execAction, target, {
        dryRun: options.dryRun,
        world: null,
        task: options.task,
      });
      record.executed = true;
      if (target) record.target = target;
      const label = describe(execAction, target);
      const note = options.dryRun
        ? "deneme modu (çalıştırılmadı)"
        : observation?.feedback
          ? clip(observation.feedback, 1200)
          : "tamam";
      record.note = note;
      lines.push(`${label}: ${note}`);
      records.push(record);
      if (!options.dryRun) executed++;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Eylem yürütülemedi.";
      record.note = clip(message, 300);
      records.push(record);
      status = "failed";
      lines.push(`${describe(execAction, target)}: Hata: ${clip(message, 300)}`);
      break;
    }
  }

  return finish();
}
