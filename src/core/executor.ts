import type { Action, Point } from "../protocol/actions.ts";
import type { WorldState } from "./world.ts";

export interface ExecutionContext {
  dryRun: boolean;
  world: WorldState | null;
  task: string;
}

// Optional observation produced by an action (for example clipboard or window
// lists). `feedback` goes back to the planner; `summary` is safe for UI records.
export interface ActionObservation {
  feedback?: string;
  summary?: string;
}

export interface ActionExecutor {
  execute(
    action: Action,
    target: Point | null,
    context: ExecutionContext,
  ): Promise<ActionObservation | void>;
}

export interface ExecutedAction {
  action: Action;
  target: Point | null;
  dryRun: boolean;
}

// Records validated actions without touching the user's mouse, keyboard or apps.
export class DryRunExecutor implements ActionExecutor {
  readonly executed: ExecutedAction[] = [];

  async execute(action: Action, target: Point | null, context: ExecutionContext): Promise<void> {
    this.executed.push({ action, target, dryRun: context.dryRun });
  }
}
