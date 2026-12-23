import type { Action, Point } from "../protocol/actions.ts";
import type { WorldState } from "./world.ts";

export interface ExecutionContext {
  dryRun: boolean;
  world: WorldState | null;
  task: string;
}

export interface ActionExecutor {
  execute(action: Action, target: Point | null, context: ExecutionContext): Promise<void>;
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
