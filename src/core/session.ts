import type { AgentMode } from "../config/schema.ts";
import {
  ActionParseError,
  ActionStreamParser,
  redactAction,
  type Action,
  type Point,
  type TargetRef,
} from "../protocol/actions.ts";
import { buildPlannerPrompt, type PlannerPromptContext } from "../providers/prompt.ts";
import { ProviderError, type PlannerProvider, type ProviderImage } from "../providers/types.ts";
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
  // Safe, short observation summary (never raw clipboard text or typed text).
  result?: string;
}

export type SessionEvent =
  | { type: "turn_started"; turn: number }
  | { type: "reflex"; rule: string; actions: number }
  | { type: "action"; record: ActionRecord }
  | { type: "blocked"; action: Action; reason: string }
  | { type: "approval_required"; action: Action }
  | { type: "say"; text: string }
  | { type: "notice"; message: string }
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
  // Latest screen image for vision-capable providers. Called at most once per
  // planner turn, never per capture frame, and only when policy allows egress.
  captureFrame?: () => Promise<ProviderImage | null> | ProviderImage | null;
  mode?: AgentMode;
  maxSteps?: number;
  maxTurns?: number;
  approve?: (action: Action) => Promise<boolean>;
  // Re-checks the focused control right before typing, key presses, hotkeys
  // or setting a field value so a password field focused mid-task blocks input.
  probeSecureField?: () => Promise<boolean> | boolean;
  // Tries the deterministic local reflex fast path before any provider call.
  reflex?: boolean;
  onEvent?: (event: SessionEvent) => void;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  // Local memory, persistent session transcript and pointer capability hints
  // supplied by the host for the planner prompt.
  getContext?: () => PlannerPromptContext | null;
}

type Outcome =
  | { kind: "continue" }
  | { kind: "done"; message?: string }
  | { kind: "look" }
  | { kind: "halt"; status: SessionStatus; error?: string; message?: string };

type TerminalOutcome = Exclude<Outcome, { kind: "continue" }>;

const MAX_HISTORY = 40;
const MAX_ACTION_FEEDBACK = 1800;

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

// A vision-capable model can still reject image input at runtime (provider
// screening outage, unsupported image, gateway quirk). Only auth/billing
// rejections and malformed model output are never worth retrying text-only.
function shouldRetryWithoutImages(error: unknown): boolean {
  if (error instanceof ActionParseError) return false;
  if (error instanceof ProviderError) {
    return error.status !== 401 && error.status !== 402 && error.status !== 403;
  }
  return true;
}

// Records are already redacted before they reach history; never redact twice
// or the placeholder length would change.
function describeAction(action: Action, target: Point | null): string {
  const base = JSON.stringify(action);
  return target ? `${base} @(${Math.round(target.x)},${Math.round(target.y)})` : base;
}

interface HandlerContext {
  task: string;
  records: ActionRecord[];
  nextStep: () => number;
  getWorld: () => WorldState | null;
  setWorld: (world: WorldState | null) => void;
  observations: string[];
}

// Observe -> decide -> safety gate -> resolve target -> execute -> verify.
// A provider response is streamed line by line; each completed action runs
// before the next line is consumed. When a turn ends without `done` the session
// automatically observes the result and calls the planner again with redacted
// action history and observations until `done` or a budget limit.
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
          observations: [],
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

    const history: string[] = [];
    let promptContext: PlannerPromptContext | null = null;
    if (this.options.getContext) {
      try {
        promptContext = this.options.getContext() ?? null;
      } catch {
        promptContext = null;
      }
    }

    // A runtime image rejection disables screenshots for the rest of this run
    // so later turns keep working from text targets instead of failing again.
    let attachFrames = true;
    let screenshotRejected = false;

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };
      turns = turn;
      this.emit({ type: "turn_started", turn });

      // A fresh world snapshot and the latest frame are independent; fetch
      // them together so the planner turn starts as soon as both are ready.
      let currentWorld: WorldState | null = null;
      let frame: ProviderImage | null = null;
      {
        const getWorld = this.options.getWorld;
        const captureFrame = this.options.captureFrame;
        const [world, captured] = await Promise.all([
          getWorld
            ? (async () => {
                try {
                  return await getWorld({ fresh: true });
                } catch {
                  return null;
                }
              })()
            : Promise.resolve(null),
          captureFrame && attachFrames
            ? (async () => {
                try {
                  return await captureFrame();
                } catch {
                  return null;
                }
              })()
            : Promise.resolve(null),
        ]);
        currentWorld = world;
        frame = captured;
      }
      let prompt = buildPlannerPrompt(
        task,
        currentWorld,
        history,
        promptContext,
        screenshotRejected ? { screenshotUnavailable: true } : null,
      );
      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", onExternalAbort, { once: true });
      }

      const recordsAtStart = records.length;
      const observations: string[] = [];
      const context: HandlerContext = {
        task,
        records,
        nextStep,
        getWorld: () => currentWorld,
        setWorld: (world) => {
          currentWorld = world;
        },
        observations,
      };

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
      const runTurnStream = async (
        activePrompt: { system: string; user: string },
        withFrame: boolean,
      ): Promise<{ outcome: TerminalOutcome | null; error: unknown }> => {
        const parser = new ActionStreamParser();
        let turnOutcome: TerminalOutcome | null = null;
        try {
          const request = {
            ...activePrompt,
            signal: controller.signal,
            ...(withFrame && frame ? { images: [frame] } : {}),
          };
          stream: for await (const chunk of this.options.provider.stream(request)) {
            if (signal?.aborted) break;
            turnOutcome = await handleActions(parser.push(chunk));
            if (turnOutcome) break stream;
          }
          if (!turnOutcome && !signal?.aborted) {
            turnOutcome = await handleActions(parser.finish());
          }
          return { outcome: turnOutcome, error: null };
        } catch (error) {
          return { outcome: turnOutcome, error };
        }
      };

      let outcome: TerminalOutcome | null = null;
      try {
        let attempt = await runTurnStream(prompt, attachFrames);
        const mayRetryWithoutImage =
          attempt.error !== null &&
          attempt.outcome === null &&
          attachFrames &&
          frame !== null &&
          records.length === recordsAtStart &&
          !signal?.aborted &&
          shouldRetryWithoutImages(attempt.error);
        if (mayRetryWithoutImage) {
          // Vision-capable endpoints can still reject images at runtime
          // (screening outage, unsupported image, gateway quirk). Keep the
          // task moving with text state (targets, OCR, active window) instead
          // of failing the whole run on the screenshot.
          attachFrames = false;
          screenshotRejected = true;
          this.emit({
            type: "notice",
            message:
              "Sağlayıcı ekran görüntüsünü kabul etmedi; görev metin hedefleriyle sürdürülüyor.",
          });
          prompt = buildPlannerPrompt(task, currentWorld, history, promptContext, {
            screenshotUnavailable: true,
          });
          attempt = await runTurnStream(prompt, false);
        }
        if (attempt.error !== null) {
          if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };
          const message =
            attempt.error instanceof Error ? attempt.error.message : String(attempt.error);
          this.emit({ type: "error", message });
          return { status: "failed", records, turns, error: message };
        }
        outcome = attempt.outcome;
      } finally {
        signal?.removeEventListener("abort", onExternalAbort);
      }

      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };

      // Feed the next turn with redacted actions, outcomes and observations.
      const turnRecords = records.slice(recordsAtStart);
      for (const record of turnRecords) {
        const shown = describeAction(record.action, record.target ?? null);
        const outcomeText = record.executed ? "ok" : (record.note ?? "not executed");
        const result = record.result ? ` -> ${clip(record.result, 200)}` : "";
        history.push(`T${turn} ${shown}: ${outcomeText}${result}`);
      }
      for (const observation of observations) {
        history.push(`T${turn} result: ${clip(observation, MAX_ACTION_FEEDBACK)}`);
      }
      if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);

      if (outcome?.kind === "done") {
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
      if (outcome?.kind === "look") {
        if (turn === maxTurns) {
          return { status: "incomplete", records, turns, error: "Turn limit reached." };
        }
        history.push(`T${turn} note: fresh observation requested.`);
        continue;
      }
      if (outcome) {
        this.emit({ type: "error", message: outcome.error ?? outcome.status });
        return {
          status: outcome.status,
          records,
          turns,
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
          ...(outcome.message === undefined ? {} : { message: outcome.message }),
        };
      }

      // The provider stream ended without a terminal action. An empty response
      // is reported as incomplete; otherwise the autonomous loop observes the
      // result and asks the planner to continue, bounded by maxTurns.
      if (turnRecords.length === 0) {
        return {
          status: "incomplete",
          records,
          turns,
          error: "Provider stream ended without done.",
        };
      }
      if (turn === maxTurns) {
        return { status: "incomplete", records, turns, error: "Turn limit reached." };
      }
      history.push(`T${turn} note: response ended without done; observe the result and continue.`);
      continue;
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
      (action.action === "type" ||
        action.action === "press" ||
        action.action === "hotkey" ||
        action.action === "set_value")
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
    let execAction: Action = action;
    // One fresh observation per action even when several refs (drag from/to)
    // must be revalidated.
    let freshWorld: WorldState | null | undefined;
    const fetchFreshWorld = async (): Promise<WorldState | null> => {
      if (!this.options.getWorld) return null;
      try {
        if (freshWorld === undefined) {
          freshWorld = await this.options.getWorld({ fresh: true });
          context.setWorld(freshWorld);
        }
        return freshWorld;
      } catch (error) {
        throw new TargetError(
          error instanceof Error ? `Fresh frame failed: ${error.message}` : "Fresh frame failed.",
        );
      }
    };
    const resolveRef = async (ref: TargetRef): Promise<Point> => {
      if ("id" in ref) {
        // Target ids must be revalidated against a fresh frame before use.
        const fresh = await fetchFreshWorld();
        return resolveTarget(ref, fresh);
      }
      return resolveTarget(ref, context.getWorld());
    };
    try {
      if (action.action === "move") {
        target = { x: action.x, y: action.y };
      } else if (
        action.action === "click" ||
        action.action === "double_click" ||
        action.action === "right_click" ||
        action.action === "middle_click" ||
        action.action === "invoke" ||
        action.action === "set_value"
      ) {
        target = await resolveRef(action.target);
      } else if (action.action === "drag") {
        const from = await resolveRef(action.from);
        const to = await resolveRef(action.to);
        execAction = {
          action: "drag",
          from,
          to,
          ...(action.durationMs === undefined ? {} : { durationMs: action.durationMs }),
        };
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
      const observation = await this.options.executor.execute(execAction, target, {
        dryRun: this.dryRun,
        world: context.getWorld(),
        task: context.task,
      });
      if (observation?.summary) record.result = observation.summary;
      if (observation?.feedback) context.observations.push(observation.feedback);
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
