import type { Action, Point } from "../protocol/actions.ts";
import type { ActionExecutor, ExecutionContext } from "../core/executor.ts";
import type { HelperInput, NativeHelperClient } from "./helper-client.ts";

function roundPoint(point: Point): { x: number; y: number } {
  return {
    x: Math.min(1000, Math.max(0, Math.round(point.x))),
    y: Math.min(1000, Math.max(0, Math.round(point.y))),
  };
}

// Sends validated, policy-approved actions to the native helper. Never injects
// input when context.dryRun is true.
export type InputSink = Pick<NativeHelperClient, "input">;

export class NativeExecutor implements ActionExecutor {
  private readonly client: InputSink;

  constructor(client: InputSink) {
    this.client = client;
  }

  async execute(action: Action, target: Point | null, context: ExecutionContext): Promise<void> {
    if (context.dryRun) return;
    let payload: HelperInput;
    switch (action.action) {
      case "move": {
        const point = roundPoint(target ?? { x: action.x, y: action.y });
        payload = { action: "move", ...point };
        break;
      }
      case "click":
      case "double_click":
      case "right_click": {
        if (!target) throw new Error(`Missing target for ${action.action}.`);
        payload = { action: action.action, ...roundPoint(target) };
        break;
      }
      case "drag":
        payload = {
          action: "drag",
          from: roundPoint(action.from),
          to: roundPoint(action.to),
          ...(action.durationMs === undefined ? {} : { durationMs: action.durationMs }),
        };
        break;
      case "scroll":
        payload = {
          action: "scroll",
          direction: action.direction,
          amount: action.amount,
          ...(action.at ? { at: roundPoint(action.at) } : {}),
        };
        break;
      case "type":
        payload = { action: "type", text: action.text };
        break;
      case "press":
        payload = { action: "press", key: action.key };
        break;
      case "hotkey":
        payload = { action: "hotkey", keys: action.keys };
        break;
      case "focus_window":
        payload = {
          action: "focus_window",
          ...(action.id === undefined ? {} : { id: action.id }),
          ...(action.title === undefined ? {} : { title: action.title }),
        };
        break;
      case "launch_app":
        payload = { action: "launch_app", name: action.name };
        break;
      default:
        throw new Error(`Action ${action.action} is handled by the session core, not the native helper.`);
    }
    await this.client.input(payload);
  }
}
