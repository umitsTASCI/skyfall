import type { AgentMode } from "../config/schema.ts";
import {
  ActionParseError,
  ActionStreamParser,
  parseActionLine,
  redactAction,
  type Action,
  type Point,
  type TargetRef,
} from "../protocol/actions.ts";
import {
  DESKTOP_TOOL_SPEC,
  TOOL_SYSTEM_PROMPT,
  buildPlannerPrompt,
  buildToolTaskMessage,
  buildWorldSummaryText,
  type PlannerPromptContext,
} from "../providers/prompt.ts";
import {
  ProviderError,
  type PlannerProvider,
  type ProviderImage,
  type ProviderMessage,
  type ProviderToolCall,
  type ProviderTurnResult,
} from "../providers/types.ts";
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

export interface CaptureFrameRequest {
  crop?: { x: number; y: number; w: number; h: number };
  /** Exact WorldState snapshot already scanned for this turn so SoM badges match 1:1. */
  world?: WorldState | null;
}

export interface SessionOptions {
  provider: PlannerProvider;
  executor: ActionExecutor;
  safetyGate?: SafetyGate;
  getWorld?: (options: { fresh: boolean }) => Promise<WorldState | null> | WorldState | null;
  // Latest screen image for vision-capable providers. Optional `crop` produces
  // a native-resolution close-up for `zoom` actions.
  captureFrame?: (
    options?: CaptureFrameRequest,
  ) => Promise<ProviderImage | null> | ProviderImage | null;
  mode?: AgentMode;
  maxSteps?: number;
  maxTurns?: number;
  approve?: (action: Action) => Promise<boolean>;
  probeSecureField?: () => Promise<boolean> | boolean;
  reflex?: boolean;
  onEvent?: (event: SessionEvent) => void;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  getContext?: () => PlannerPromptContext | null;
}

type ZoomRegion = { x: number; y: number; w: number; h: number };

type Outcome =
  | { kind: "continue" }
  | { kind: "done"; message?: string }
  | { kind: "look" }
  | { kind: "zoom"; region: ZoomRegion }
  | { kind: "halt"; status: SessionStatus; error?: string; message?: string };

type TerminalOutcome = Exclude<Outcome, { kind: "continue" }>;

const MAX_HISTORY = 40;
const MAX_ACTION_FEEDBACK = 1800;
const MAX_CONSECUTIVE_ERROR_TURNS = 4;
const MAX_ZOOM_PER_SESSION = 6;

const FATAL_ERROR_RE =
  /(kill_switch|user.?takeover|pointer_cancelled|pointer did not follow|helper_not_running|helper_stopped|helper_exited|helper_missing|mouse lock)/i;

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function shouldRetryWithoutImages(error: unknown): boolean {
  if (error instanceof ActionParseError) return false;
  if (error instanceof ProviderError) {
    return error.status !== 401 && error.status !== 402 && error.status !== 403;
  }
  return true;
}

function describeAction(action: Action, target: Point | null): string {
  const base = JSON.stringify(action);
  return target ? `${base} @(${Math.round(target.x)},${Math.round(target.y)})` : base;
}

function translateZoomPoint(point: Point, zoom: ZoomRegion): Point {
  return {
    x: Math.min(1000, Math.max(0, zoom.x + (point.x * zoom.w) / 1000)),
    y: Math.min(1000, Math.max(0, zoom.y + (point.y * zoom.h) / 1000)),
  };
}

function pruneOldImages(messages: ProviderMessage[]): void {
  for (const msg of messages) {
    if (msg.role === "user" && msg.images && msg.images.length > 0) {
      delete msg.images;
    }
  }
}

function actionSignature(action: Action, target: Point | null): string {
  const p = target ? `${Math.round(target.x)},${Math.round(target.y)}` : "";
  const id =
    "target" in action && typeof action.target === "object" && action.target !== null && "id" in action.target
      ? String(action.target.id)
      : "";
  if (action.action === "scroll") {
    return `scroll:${action.direction}:${p}`;
  }
  if (action.action === "press") {
    return `press:${action.key.toLowerCase()}`;
  }
  if (action.action === "hotkey") {
    return `hotkey:${action.keys.map((k) => k.toLowerCase()).join("+")}`;
  }
  return `${action.action}:${p}:${id}`;
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match ? (match[1] ?? "").trim() : trimmed;
}

function parseToolCallSteps(call: ProviderToolCall): { actions: Action[]; error?: string } {
  let parsed: unknown;
  try {
    const cleaned = call.argumentsJson ? stripCodeFences(call.argumentsJson) : "";
    parsed = cleaned ? JSON.parse(cleaned) : {};
  } catch {
    return { actions: [], error: `Invalid JSON arguments for tool ${call.name}.` };
  }
  const obj = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  if (!obj) return { actions: [], error: "Tool arguments must be a JSON object." };
  let rawSteps: unknown[] | null = null;
  if (Array.isArray(obj.steps)) {
    rawSteps = obj.steps;
  } else if (typeof obj.steps === "string") {
    try {
      const parsedSteps: unknown = JSON.parse(stripCodeFences(obj.steps));
      if (Array.isArray(parsedSteps)) rawSteps = parsedSteps;
    } catch {
      return { actions: [], error: "Tool steps string must be valid JSON array." };
    }
  } else if (Array.isArray(obj.actions)) {
    rawSteps = obj.actions;
  } else if ("action" in obj) {
    rawSteps = [obj];
  } else if (call.name && call.name.trim() && call.name.trim().toLowerCase() !== "desktop") {
    rawSteps = [{ action: call.name.trim(), ...obj }];
  }
  if (!rawSteps || rawSteps.length === 0) {
    return { actions: [], error: "desktop tool requires a non-empty steps array." };
  }
  const actions: Action[] = [];
  for (const item of rawSteps.slice(0, 8)) {
    try {
      actions.push(parseActionLine(JSON.stringify(item)));
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Invalid action step.";
      return { actions, error: msg };
    }
  }
  return { actions };
}

interface HandlerContext {
  task: string;
  records: ActionRecord[];
  nextStep: () => number;
  getWorld: () => WorldState | null;
  setWorld: (world: WorldState | null) => void;
  observations: string[];
  activeZoom: ZoomRegion | null;
  recoverableErrors: boolean;
}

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

    // 1. Deterministic local reflex fast path (zero LLM latency).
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
          activeZoom: null,
          recoverableErrors: false,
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
          if (outcome.kind === "done" || outcome.kind === "look" || outcome.kind === "zoom") {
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

    let promptContext: PlannerPromptContext | null = null;
    if (this.options.getContext) {
      try {
        promptContext = this.options.getContext() ?? null;
      } catch {
        promptContext = null;
      }
    }

    // 2. Native multi-turn tool-calling path (OpenAI-compatible & Anthropic).
    if (typeof this.options.provider.turn === "function") {
      return await this.runToolLoop(task, records, maxTurns, maxSteps, nextStep, promptContext);
    }

    // 3. Streaming JSONL/DSL fallback path (ScriptedProvider & GatewayPlannerProvider).
    return await this.runStreamLoop(task, records, maxTurns, maxSteps, nextStep, promptContext);
  }

  private async captureWorldAndFrame(
    attachFrames: boolean,
    crop?: ZoomRegion,
  ): Promise<{ world: WorldState | null; frame: ProviderImage | null }> {
    const getWorld = this.options.getWorld;
    const captureFrame = this.options.captureFrame;
    // Scan UIA targets FIRST so the screenshot SoM badges use the EXACT same
    // target list and IDs sent to the model (eliminates Turn-1 / mid-turn race).
    let world: WorldState | null = null;
    if (getWorld) {
      try {
        world = await getWorld({ fresh: true });
      } catch {
        world = null;
      }
    }
    let frame: ProviderImage | null = null;
    if (captureFrame && attachFrames) {
      try {
        frame = await captureFrame({
          ...(crop ? { crop } : {}),
          world,
        });
      } catch {
        frame = null;
      }
    }
    return { world, frame };
  }

  private async runToolLoop(
    task: string,
    records: ActionRecord[],
    maxTurns: number,
    maxSteps: number,
    nextStep: () => number,
    promptContext: PlannerPromptContext | null,
  ): Promise<SessionResult> {
    const signal = this.options.signal;
    const turnFn = this.options.provider.turn!.bind(this.options.provider);
    const messages: ProviderMessage[] = [{ role: "system", content: TOOL_SYSTEM_PROMPT }];
    let attachFrames = true;
    let screenshotRejected = false;
    let activeZoom: ZoomRegion | null = null;
    let zoomCount = 0;
    let consecutiveErrors = 0;
    let emptyReplies = 0;
    let pendingUserFeedback: string[] = [];
    let lastSig = "";
    let lastHash = "";
    let repeatedCount = 0;
    let lastTurnScroll: { direction: string; preHash: string } | null = null;
    let turns = 0;

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };
      turns = turn;
      this.emit({ type: "turn_started", turn });

      const { world, frame } = await this.captureWorldAndFrame(
        attachFrames,
        activeZoom ?? undefined,
      );
      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };

      // Prune prior screenshots so only the single freshest image stays in context.
      pruneOldImages(messages);
      if (turn === 1) {
        messages.push({
          role: "user",
          content: buildToolTaskMessage(
            task,
            world,
            promptContext,
            screenshotRejected ? { screenshotUnavailable: true } : null,
          ),
          ...(attachFrames && frame ? { images: [frame] } : {}),
        });
      } else {
        let note = activeZoom
          ? `Close-up of region (${activeZoom.x},${activeZoom.y},${activeZoom.w},${activeZoom.h}). Coordinates 0-1000 now map inside THIS close-up image. Send ONE action inside it, or call look to return to full screen.`
          : `Updated screen state (turn ${turn}):\n${buildWorldSummaryText(
              world,
              screenshotRejected ? { screenshotUnavailable: true } : null,
            )}`;
        if (lastTurnScroll && world?.frameHash && world.frameHash === lastTurnScroll.preHash) {
          note += `\nNOTE: Previous scroll (${lastTurnScroll.direction}) produced no visible screen change — you likely reached the scroll boundary or 'at' was outside the scrollable container. Try moving 'at' inside the scrollable pane, scrolling the opposite direction, or using a different route.`;
        }
        lastTurnScroll = null;
        if (pendingUserFeedback.length > 0) {
          note = `${pendingUserFeedback.join("\n\n")}\n\n${note}`;
          pendingUserFeedback = [];
        }
        messages.push({
          role: "user",
          content: note,
          ...(attachFrames && frame ? { images: [frame] } : {}),
        });
      }

      const callTurn = async (): Promise<{ result: ProviderTurnResult | null; error: unknown }> => {
        try {
          const result = await turnFn({
            messages,
            tools: [DESKTOP_TOOL_SPEC],
            ...(signal ? { signal } : {}),
          });
          return { result, error: null };
        } catch (error) {
          return { result: null, error };
        }
      };

      let attempt = await callTurn();
      const canRetryNoImage =
        attempt.error !== null &&
        attachFrames &&
        frame !== null &&
        !signal?.aborted &&
        shouldRetryWithoutImages(attempt.error);

      if (canRetryNoImage) {
        attachFrames = false;
        screenshotRejected = true;
        activeZoom = null;
        this.emit({
          type: "notice",
          message:
            "Sağlayıcı ekran görüntüsünü kabul etmedi; görev metin hedefleriyle sürdürülüyor. Görüntülü tam performans için Google Gemini / OpenAI / Anthropic / OpenRouter gibi çalışan bir görsel model seçin.",
        });
        pruneOldImages(messages);
        const lastMsg = messages[messages.length - 1];
        if (lastMsg && lastMsg.role === "user") {
          lastMsg.content = `${lastMsg.content ?? ""}\n\nScreenshot: UNAVAILABLE (provider rejected image input). Rely on targets and screenText.`;
        }
        attempt = await callTurn();
      }

      if (attempt.error !== null) {
        if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };
        const message =
          attempt.error instanceof Error ? attempt.error.message : String(attempt.error);
        this.emit({ type: "error", message });
        return { status: "failed", records, turns, error: message };
      }

      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };
      const reply = attempt.result!;
      const recordsAtStart = records.length;
      const observations: string[] = [];
      const context: HandlerContext = {
        task,
        records,
        nextStep,
        getWorld: () => world,
        setWorld: () => {},
        observations,
        activeZoom,
        recoverableErrors: true,
      };

      let nextZoom: ZoomRegion | null = null;
      let turnHadError = false;
      let terminalOutcome: TerminalOutcome | null = null;

      if (reply.toolCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: reply.text || null,
          ...(reply.reasoning ? { reasoning: reply.reasoning } : {}),
          toolCalls: reply.toolCalls,
        });

        for (const call of reply.toolCalls) {
          const parsed = parseToolCallSteps(call);
          const feedbackLines: string[] = [];
          if (parsed.error) {
            turnHadError = true;
            feedbackLines.push(`Tool error: ${parsed.error}`);
          }
          for (const action of parsed.actions) {
            if (signal?.aborted) break;
            if (records.length >= maxSteps) {
              terminalOutcome = {
                kind: "halt",
                status: "max_steps",
                error: `Action limit reached (${maxSteps}).`,
              };
              break;
            }
            const stepResult = await this.handleAction(action, context);
            const lastRec = records[records.length - 1];
            if (lastRec) {
              const statusText = lastRec.executed ? "ok" : (lastRec.note ?? "failed");
              if (!lastRec.executed && stepResult.kind === "continue") turnHadError = true;
              feedbackLines.push(
                `${describeAction(lastRec.action, lastRec.target ?? null)}: ${statusText}${
                  lastRec.result ? ` -> ${clip(lastRec.result, 400)}` : ""
                }`,
              );
              const sig = actionSignature(lastRec.action, lastRec.target ?? null);
              const hash = world?.frameHash ?? "";
              if (sig === lastSig && hash && hash === lastHash) {
                repeatedCount++;
              } else {
                repeatedCount = 0;
                lastSig = sig;
                lastHash = hash;
              }
              if (lastRec.executed && lastRec.action.action === "scroll") {
                lastTurnScroll = { direction: lastRec.action.direction, preHash: hash };
              } else if (lastRec.executed) {
                lastTurnScroll = null;
              }
            }
            if (stepResult.kind === "zoom") {
              if (zoomCount < MAX_ZOOM_PER_SESSION) {
                nextZoom = stepResult.region;
                zoomCount++;
                feedbackLines.push(
                  `Zoom scheduled for region (${stepResult.region.x},${stepResult.region.y},${stepResult.region.w},${stepResult.region.h}).`,
                );
              } else {
                feedbackLines.push("Zoom limit reached for this session; use full-screen coordinates.");
              }
              break;
            }
            if (stepResult.kind === "look") {
              nextZoom = null;
              break;
            }
            if (stepResult.kind !== "continue") {
              terminalOutcome = stepResult;
              break;
            }
          }
          if (observations.length > 0) {
            feedbackLines.push(...observations.map((obs) => clip(obs, MAX_ACTION_FEEDBACK)));
            observations.length = 0;
          }
          if (repeatedCount >= 1) {
            feedbackLines.push(
              "WARNING: Screen did not change after repeating this action. Do NOT repeat it — try different coordinates, zoom, a keyboard shortcut, scrolling, or open a URL directly.",
            );
          }
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: feedbackLines.join("\n") || "Executed.",
          });
          if (terminalOutcome) break;
        }
      } else if (reply.text && reply.text.trim()) {
        // Text-only reply: try extracting JSON/DSL/<tool_call> actions first.
        const parser = new ActionStreamParser();
        let extracted: Action[] = [];
        let parseFailed = false;
        let parseErrorMsg = "";
        try {
          extracted = [...parser.push(reply.text), ...parser.finish()];
        } catch (error) {
          parseFailed = true;
          parseErrorMsg = error instanceof Error ? error.message : "invalid JSON action";
        }
        messages.push({
          role: "assistant",
          content: reply.text,
          ...(reply.reasoning ? { reasoning: reply.reasoning } : {}),
        });

        const looksLikeMalformedAction =
          parseFailed ||
          (extracted.length === 0 &&
            /"action"\s*:|<tool_call>|"steps"\s*:\s*\[/i.test(reply.text));

        if (looksLikeMalformedAction) {
          turnHadError = true;
          pendingUserFeedback.push(
            `Action format error: ${parseErrorMsg || "invalid JSON action"}. Call the desktop tool or output one valid JSON action object per line.`,
          );
        } else if (extracted.length > 0) {
          const feedbackLines: string[] = [];
          for (const action of extracted) {
            if (records.length >= maxSteps) {
              terminalOutcome = {
                kind: "halt",
                status: "max_steps",
                error: `Action limit reached (${maxSteps}).`,
              };
              break;
            }
            const stepResult = await this.handleAction(action, context);
            const lastRec = records[records.length - 1];
            if (lastRec) {
              if (!lastRec.executed && stepResult.kind === "continue") turnHadError = true;
              feedbackLines.push(
                `${describeAction(lastRec.action, lastRec.target ?? null)}: ${
                  lastRec.executed ? "ok" : (lastRec.note ?? "failed")
                }${lastRec.result ? ` -> ${clip(lastRec.result, 400)}` : ""}`,
              );
            }
            if (stepResult.kind === "zoom") {
              if (zoomCount < MAX_ZOOM_PER_SESSION) {
                nextZoom = stepResult.region;
                zoomCount++;
              }
              break;
            }
            if (stepResult.kind === "look") {
              nextZoom = null;
              break;
            }
            if (stepResult.kind !== "continue") {
              terminalOutcome = stepResult;
              break;
            }
          }
          if (observations.length > 0) feedbackLines.push(...observations.map((o) => clip(o, MAX_ACTION_FEEDBACK)));
          if (feedbackLines.length > 0 && !terminalOutcome) {
            pendingUserFeedback.push(`Action results:\n${feedbackLines.join("\n")}`);
          }
        } else {
          // Model answered directly in natural language without any tool call.
          const finalText = reply.text.trim();
          this.emit({ type: "done", message: finalText });
          return { status: "done", records, turns, message: finalText };
        }
      } else {
        // Empty visible reply: try extracting actions from reasoning text first.
        let reasoningActions: Action[] = [];
        if (reply.reasoning && reply.reasoning.trim()) {
          const rParser = new ActionStreamParser();
          try {
            reasoningActions = [...rParser.push(reply.reasoning), ...rParser.finish()];
          } catch {
            reasoningActions = [];
          }
        }
        if (reasoningActions.length > 0) {
          messages.push({
            role: "assistant",
            content: reply.reasoning ?? "",
            ...(reply.reasoning ? { reasoning: reply.reasoning } : {}),
          });
          const feedbackLines: string[] = [];
          for (const action of reasoningActions) {
            if (records.length >= maxSteps) {
              terminalOutcome = {
                kind: "halt",
                status: "max_steps",
                error: `Action limit reached (${maxSteps}).`,
              };
              break;
            }
            const stepResult = await this.handleAction(action, context);
            const lastRec = records[records.length - 1];
            if (lastRec) {
              if (!lastRec.executed && stepResult.kind === "continue") turnHadError = true;
              feedbackLines.push(
                `${describeAction(lastRec.action, lastRec.target ?? null)}: ${
                  lastRec.executed ? "ok" : (lastRec.note ?? "failed")
                }${lastRec.result ? ` -> ${clip(lastRec.result, 400)}` : ""}`,
              );
            }
            if (stepResult.kind === "zoom") {
              if (zoomCount < MAX_ZOOM_PER_SESSION) {
                nextZoom = stepResult.region;
                zoomCount++;
              }
              break;
            }
            if (stepResult.kind === "look") {
              nextZoom = null;
              break;
            }
            if (stepResult.kind !== "continue") {
              terminalOutcome = stepResult;
              break;
            }
          }
          if (observations.length > 0) feedbackLines.push(...observations.map((o) => clip(o, MAX_ACTION_FEEDBACK)));
          if (feedbackLines.length > 0 && !terminalOutcome) {
            pendingUserFeedback.push(`Action results:\n${feedbackLines.join("\n")}`);
          }
        } else if (emptyReplies < 1 && turn < maxTurns) {
          emptyReplies++;
          turnHadError = true;
          pendingUserFeedback.push(
            "Your previous response was empty. Call the desktop tool now or output one valid JSON action per line (or done with your answer).",
          );
        } else {
          return {
            status: "incomplete",
            records,
            turns,
            error: "Provider stream ended without done.",
          };
        }
      }

      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };

      // Clear zoom after a non-zoom turn so the next observation is full screen.
      activeZoom = nextZoom;

      if (terminalOutcome?.kind === "done") {
        this.emit({
          type: "done",
          ...(terminalOutcome.message === undefined ? {} : { message: terminalOutcome.message }),
        });
        return {
          status: "done",
          records,
          turns,
          ...(terminalOutcome.message === undefined ? {} : { message: terminalOutcome.message }),
        };
      }
      if (terminalOutcome && terminalOutcome.kind === "halt") {
        this.emit({ type: "error", message: terminalOutcome.error ?? terminalOutcome.status });
        return {
          status: terminalOutcome.status,
          records,
          turns,
          ...(terminalOutcome.error === undefined ? {} : { error: terminalOutcome.error }),
          ...(terminalOutcome.message === undefined ? {} : { message: terminalOutcome.message }),
        };
      }

      const executedThisTurn = records.slice(recordsAtStart).some((r) => r.executed);
      if (turnHadError && !executedThisTurn) {
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_CONSECUTIVE_ERROR_TURNS) {
          const msg = "Üst üste çok fazla başarısız adım oluştu; görev durduruldu.";
          this.emit({ type: "error", message: msg });
          return { status: "failed", records, turns, error: msg };
        }
      } else {
        consecutiveErrors = 0;
      }

      if (turn === maxTurns) {
        return { status: "incomplete", records, turns, error: "Turn limit reached." };
      }
    }

    return { status: "incomplete", records, turns, error: "Turn limit reached." };
  }

  private async runStreamLoop(
    task: string,
    records: ActionRecord[],
    maxTurns: number,
    maxSteps: number,
    nextStep: () => number,
    promptContext: PlannerPromptContext | null,
  ): Promise<SessionResult> {
    const signal = this.options.signal;
    const history: string[] = [];
    let attachFrames = true;
    let screenshotRejected = false;
    let turns = 0;

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (signal?.aborted) return { status: "aborted", records, turns, error: "Aborted." };
      turns = turn;
      this.emit({ type: "turn_started", turn });

      const captured = await this.captureWorldAndFrame(attachFrames);
      let currentWorld = captured.world;
      const frame = captured.frame;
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
        activeZoom: null,
        recoverableErrors: false,
      };

      const handleActions = async (actions: Action[]): Promise<TerminalOutcome | null> => {
        for (const action of actions) {
          if (records.length >= maxSteps) {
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
      if (outcome?.kind === "look" || outcome?.kind === "zoom") {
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
        action.action === "set_value" ||
        action.action === "run_shell")
    ) {
      try {
        if ((await this.options.probeSecureField()) === true) secureField = true;
      } catch {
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

    if (action.action === "zoom") {
      record.executed = true;
      context.records.push(record);
      this.emit({ type: "action", record });
      return { kind: "zoom", region: { x: action.x, y: action.y, w: action.w, h: action.h } };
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
        // Safety invariant: always revalidate ID targets against a fresh frame
        // before clicking so vanished/shifted controls fail closed.
        const fresh = await fetchFreshWorld();
        return resolveTarget(ref, fresh);
      }
      const raw = resolveTarget(ref, context.getWorld());
      return context.activeZoom ? translateZoomPoint(raw, context.activeZoom) : raw;
    };
    try {
      if (action.action === "move") {
        const pt = { x: action.x, y: action.y };
        target = context.activeZoom ? translateZoomPoint(pt, context.activeZoom) : pt;
      } else if (
        action.action === "click" ||
        action.action === "double_click" ||
        action.action === "triple_click" ||
        action.action === "right_click" ||
        action.action === "middle_click" ||
        action.action === "invoke" ||
        action.action === "set_value" ||
        action.action === "uia_action"
      ) {
        target = await resolveRef(action.target);
      } else if (
        (action.action === "mouse_down" || action.action === "mouse_up") &&
        action.target
      ) {
        target = await resolveRef(action.target);
      } else if (action.action === "drag") {
        const from = await resolveRef(action.from);
        const to = await resolveRef(action.to);
        const waypoints = action.waypoints
          ? action.waypoints.map((wp) =>
              context.activeZoom ? translateZoomPoint(wp, context.activeZoom) : wp,
            )
          : undefined;
        execAction = {
          ...action,
          from,
          to,
          ...(waypoints === undefined ? {} : { waypoints }),
        };
      } else if (action.action === "scroll" && action.at) {
        target = context.activeZoom ? translateZoomPoint(action.at, context.activeZoom) : action.at;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Target resolution failed.";
      record.note = message;
      context.records.push(record);
      this.emit({ type: "error", message });
      if (context.recoverableErrors && !FATAL_ERROR_RE.test(message)) {
        return { kind: "continue" };
      }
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
      if (context.recoverableErrors && !FATAL_ERROR_RE.test(message)) {
        return { kind: "continue" };
      }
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
