import type { AgentMode } from "../config/schema.ts";
import { ActionStreamParser, type Action, type Point } from "../protocol/actions.ts";
import { buildPlannerPrompt } from "../providers/prompt.ts";
import type { PlannerProvider } from "../providers/types.ts";
import { planReflex } from "../reflex/reflex.ts";
import type { ActionExecutor } from "./executor.ts";
import { SafetyGate, type SafetyDecision } from "./safety.ts";
import { resolveTarget, TargetError, type WorldState } from "./world.ts";

export type SessionStatus =
  | "done"
  | "blocked"
  | "failed"
  | "incomplete"
  | "max_steps"
  | "aborted";

export interface ActionRecord {
  action: Action;
  decision: SafetyDecision;
  executed: boolean;
  target?: Point;
  note?: string;
}

export type SessionEvent =
  | { type: "turn_started"; turn: number }
  | { type: "reflex"; rule: string; actions: number }
  | { type: "action"; record: ActionRecord }
  | { type: "blocked"; action: Action; reason: string }
  | { type: "approval_required"; action: Action }
  | { type: "say"; text: string }
  | { type: "done"; message?: string }
  | { type: "error"; message: string };

export interface SessionResult {
  status: SessionStatus;
  records: ActionRecord[];
  turns: number;
  message?: string;
  error?: string;
  // "reflex" means the local deterministic fast path handled the task.
  source?: "provider" | "reflex";
}

export interface SessionOptions {
  provider: PlannerProvider;
  executor: ActionExecutor;
  safetyGate?: SafetyGate;
  getWorld?: (options: { fresh: boolean }) => Promise<WorldState | null> | WorldState | null;
  mode?: AgentMode;
  maxSteps?: number;
  maxTurns?: number;
  approve?: (action: Action) => Promise<boolean>;
  // Re-checks the focused control right before typing, key presses or
  // hotkeys so a password field focused mid-task still blocks input.
  probeSecureField?: () => Promise<boolean> | boolean;
  // Tries the deterministic local reflex fast path before any provider call.
  reflex?: boolean;
  onEvent?: (event: SessionEvent) => void;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

type Outcome =
  | { kind: "continue" }
  | { kind: "done"; message?: string }
  | { kind: "look" }
  | { kind: "halt"; status: SessionStatus; error?: string; message?: string };

type TerminalOutcome = Exclude<Outcome, { kind: "continue" }>;

// Typed text is only represented by length in records, events and logs.
function redactAction(action: Action): Action {
  if (action.action === "type") {
    return { action: "type", text: `[redacted:${action.text.length} chars]` };
  }
  return action;
}

interface HandlerContext {
  task: string;
  records: ActionRecord[];
  nextStep: () => number;
  getWorld: () => WorldState | null;
  setWorld: (world: WorldState | null) => void;
}

// Observe -> decide -> safety gate -> resolve target -> execute -> verify.
// A provider response is streamed line by line; each completed action runs
// before the next line is consumed.
export class AgentSession {
  private readonly options: SessionOptions;
  private readonly safety: SafetyGate;

  constructor(options: SessionOptions) {
    this.options = options;
    this.safety = options.safetyGate ?? new SafetyGate();
  }

  async run(task: string): Promise<SessionResult> {
    const records: ActionRecord[] = [];
    const maxTurns = this.options.maxTurns ?? 5;
    const maxSteps = this.options.maxSteps ?? 40;
    const signal = this.options.signal;
    let turns = 0;
    let stepCount = 0;
    const nextStep = () => ++stepCount;

    // Deterministic local reflex path: handles direct single commands without
    // any provider round-trip. Every action still goes through the same safety
    // gate, approval flow, fresh target resolution and executor.
    if (this.options.reflex) {
      let reflexWorld: WorldState | null = null;
      if (this.options.getWorld) {
        try {
          reflexWorld = await this.options.getWorld({ fresh: true });
        } catch {
          reflexWorld = null;
        }
      }
      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };
      const plan = planReflex(task, reflexWorld);
      if (plan) {
        turns = 1;
        this.emit({ type: "turn_started", turn: 1 });
        this.emit({ type: "reflex", rule: plan.rule, actions: plan.actions.length });
        const context: HandlerContext = {
          task,
          records,
          nextStep,
          getWorld: () => reflexWorld,
          setWorld: (world) => {
            reflexWorld = world;
          },
        };
        let outcome: TerminalOutcome | null = null;
        for (const action of plan.actions) {
          if (stepCount >= maxSteps) {
            outcome = {
              kind: "halt",
              status: "max_steps",
              error: `Action limit reached (${maxSteps}).`,
            };
            break;
          }
          const result = await this.handleAction(action, context);
          if (result.kind !== "continue") {
            outcome = result;
            break;
          }
        }
        if (signal?.aborted) {
          return { status: "aborted", records, turns, error: "Aborted.", source: "reflex" };
        }
        if (outcome) {
          if (outcome.kind === "done" || outcome.kind === "look") {
            this.emit({ type: "done", message: plan.message });
            return { status: "done", records, turns, message: plan.message, source: "reflex" };
          }
          this.emit({ type: "error", message: outcome.error ?? outcome.status });
          return {
            status: outcome.status,
            records,
            turns,
            ...(outcome.error === undefined ? {} : { error: outcome.error }),
            ...(outcome.message === undefined ? {} : { message: outcome.message }),
            source: "reflex",
          };
        }
        this.emit({ type: "done", message: plan.message });
        return { status: "done", records, turns, message: plan.message, source: "reflex" };
      }
    }

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };
      turns = turn;
      this.emit({ type: "turn_started", turn });

      let currentWorld: WorldState | null = null;
      if (this.options.getWorld) {
        try {
          currentWorld = await this.options.getWorld({ fresh: true });
        } catch {
          currentWorld = null;
        }
      }

      const prompt = buildPlannerPrompt(task, currentWorld);
      const parser = new ActionStreamParser();
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", onExternalAbort, { once: true });
      }

      const context: HandlerContext = {
        task,
        records,
        nextStep,
        getWorld: () => currentWorld,
        setWorld: (world) => {
          currentWorld = world;
        },
      };

      let outcome: TerminalOutcome | null = null;
      const handleActions = async (actions: Action[]): Promise<TerminalOutcome | null> => {
        for (const action of actions) {
          if (stepCount >= maxSteps) {
            return { kind: "halt", status: "max_steps", error: `Action limit reached (${maxSteps}).` };
          }
          const result = await this.handleAction(action, context);
          if (result.kind !== "continue") return result;
        }
        return null;
      };

      try {
        stream: for await (const chunk of this.options.provider.stream({
          ...prompt,
          signal: controller.signal,
        })) {
          if (signal?.aborted) break;
          outcome = await handleActions(parser.push(chunk));
          if (outcome) break stream;
        }
        if (!outcome && !signal?.aborted) {
          outcome = await handleActions(parser.finish());
        }
      } catch (error) {
        if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };
        const message = error instanceof Error ? error.message : String(error);
        this.emit({ type: "error", message });
        return { status: "failed", records, turns, error: message };
      } finally {
        signal?.removeEventListener("abort", onExternalAbort);
      }

      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };
      if (!outcome) {
        return {
          status: "incomplete",
          records,
          turns,
          error: "Provider stream ended without done.",
        };
      }
      if (outcome.kind === "done") {
        this.emit({
          type: "done",
          ...(outcome.message === undefined ? {} : { message: outcome.message }),
        });
        return {
          status: "done",
          records,
          turns,
          ...(outcome.message === undefined ? {} : { message: outcome.message }),
        };
      }
      if (outcome.kind === "look") {
        if (turn === maxTurns) {
          return { status: "incomplete", records, turns, error: "Turn limit reached." };
        }
        continue;
      }
      this.emit({ type: "error", message: outcome.error ?? outcome.status });
      return {
        status: outcome.status,
        records,
        turns,
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        ...(outcome.message === undefined ? {} : { message: outcome.message }),
      };
    }

    return { status: "incomplete", records, turns, error: "Turn limit reached." };
  }

  private get dryRun(): boolean {
    const mode = this.options.mode ?? "dry_run";
    return mode === "dry_run" || mode === "guide";
  }

  private async handleAction(action: Action, context: HandlerContext): Promise<Outcome> {
    context.nextStep();
    const world = context.getWorld();
    let secureField = world?.secureField === true;
    if (
      this.options.probeSecureField &&
      (action.action === "type" || action.action === "press" || action.action === "hotkey")
    ) {
      try {
        if ((await this.options.probeSecureField()) === true) secureField = true;
      } catch {
        // Fail closed for input-injecting modes; dry-run never touches the desktop.
        if (!this.dryRun) secureField = true;
      }
    }
    const decision = this.safety.evaluate(action, { secureField });
    const record: ActionRecord = { action: redactAction(action), decision, executed: false };

    if (decision === "deny") {
      record.note = "safety_denied";
      context.records.push(record);
      this.emit({ type: "blocked", action: record.action, reason: "safety_denied" });
      return { kind: "halt", status: "blocked", error: "Action denied by safety policy." };
    }

    if (decision === "ask") {
      this.emit({ type: "approval_required", action: record.action });
      let approved = false;
      if (this.options.approve) {
        try {
          approved = (await this.options.approve(action)) === true;
        } catch {
          approved = false;
        }
      }
      if (!approved) {
        record.note = "approval_declined";
        context.records.push(record);
        this.emit({ type: "blocked", action: record.action, reason: "approval_declined" });
        return {
          kind: "halt",
          status: "blocked",
          error: "Action requires approval and was not approved.",
        };
      }
    }

    if (action.action === "say") {
      record.executed = true;
      context.records.push(record);
      this.emit({ type: "action", record });
      this.emit({ type: "say", text: action.text });
      return { kind: "continue" };
    }

    if (action.action === "wait") {
      await this.sleep(action.ms);
      record.executed = true;
      context.records.push(record);
      this.emit({ type: "action", record });
      return { kind: "continue" };
    }

    if (action.action === "look") {
      record.executed = true;
      context.records.push(record);
      this.emit({ type: "action", record });
      return { kind: "look" };
    }

    if (action.action === "done") {
      record.executed = true;
      context.records.push(record);
      this.emit({ type: "action", record });
      return {
        kind: "done",
        ...(action.message === undefined ? {} : { message: action.message }),
      };
    }

    let target: Point | null = null;
    try {
      if (action.action === "move") {
        target = { x: action.x, y: action.y };
      } else if (
        action.action === "click" ||
        action.action === "double_click" ||
        action.action === "right_click"
      ) {
        if ("id" in action.target) {
          // Target ids must be revalidated against a fresh frame before any click.
          let fresh: WorldState | null = null;
          if (this.options.getWorld) {
            try {
              fresh = await this.options.getWorld({ fresh: true });
            } catch (error) {
              throw new TargetError(
                error instanceof Error ? `Fresh frame failed: ${error.message}` : "Fresh frame failed.",
              );
            }
          }
          context.setWorld(fresh);
          target = resolveTarget(action.target, fresh);
        } else {
          target = resolveTarget(action.target, context.getWorld());
        }
      } else if (action.action === "scroll" && action.at) {
        target = action.at;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Target resolution failed.";
      record.note = message;
      context.records.push(record);
      this.emit({ type: "error", message });
      return { kind: "halt", status: "failed", error: message };
    }

    try {
      await this.options.executor.execute(action, target, {
        dryRun: this.dryRun,
        world: context.getWorld(),
        task: context.task,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Action execution failed.";
      record.note = message;
      context.records.push(record);
      this.emit({ type: "error", message });
      return { kind: "halt", status: "failed", error: message };
    }

    record.executed = true;
    if (target) record.target = target;
    context.records.push(record);
    this.emit({ type: "action", record });
    return { kind: "continue" };
  }

  private sleep(ms: number): Promise<void> {
    if (this.options.sleep) return this.options.sleep(ms);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private emit(event: SessionEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      // UI callbacks must never break the safety loop.
    }
  }
}
