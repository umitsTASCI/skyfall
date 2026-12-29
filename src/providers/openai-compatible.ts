import {
  candidateOpenAIChatUrls,
  describeNetworkError,
  isAzureOpenAIUrl,
  openAIChatCompletionsUrl,
  openAIModelsUrl,
} from "./http.ts";
import { type ReasoningEffort } from "../config/schema.ts";
import {
  mergeIdentityHeaders,
  resolveClientIdentity,
  type ClientIdentitySession,
} from "./client-identity.ts";
import { TEXT_ACTION_FALLBACK_INSTRUCTIONS } from "./prompt.ts";
import {
  ProviderError,
  type PlannerProvider,
  type ProviderImage,
  type ProviderMessage,
  type ProviderPrompt,
  type ProviderToolCall,
  type ProviderToolSpec,
  type ProviderTurnRequest,
  type ProviderTurnResult,
} from "./types.ts";

export interface OpenAICompatibleOptions {
  id?: string;
  preset?: string;
  clientIdentity?: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  supportsVision?: boolean;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  // Abort a request/stream when no bytes arrive for this long. Defaults to
  // min(20s, timeoutMs) so dead or silently-buffering models fail fast.
  idleTimeoutMs?: number;
  // Abort when a model only streams reasoning without content/tool calls for
  // this long (auto/off reasoning only), then retry with thinking disabled.
  reasoningTimeoutMs?: number;
}

// Tracks three independent deadlines for one request/stream:
//  - total: overall wall clock (options.timeoutMs)
//  - idle: no bytes arrived for too long (dead or silently buffering models)
//  - reasoning: only reasoning streamed, no answer/tool call yet (auto/off)
interface StreamWatchdog {
  armIdle(): void;
  armReasoning(): void;
  clearReasoning(): void;
  kind(): "total" | "idle" | "reasoning" | null;
  dispose(): void;
}

export function resolveWatchdogLimits(
  timeoutMs: number | undefined,
  idleTimeoutMs: number | undefined,
  reasoningTimeoutMs: number | undefined,
): { totalMs: number | undefined; idleMs: number; reasoningMs: number } {
  const totalMs = timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : undefined;
  const fallback = Math.min(45_000, totalMs ?? 45_000);
  const idleMs = idleTimeoutMs === undefined ? fallback : Math.max(0, idleTimeoutMs);
  const reasoningMs = reasoningTimeoutMs === undefined ? fallback : Math.max(0, reasoningTimeoutMs);
  return { totalMs, idleMs, reasoningMs };
}

function createWatchdog(options: {
  controller: AbortController;
  totalMs?: number;
  idleMs: number;
  reasoningMs: number;
}): StreamWatchdog {
  const { controller, totalMs, idleMs, reasoningMs } = options;
  let abortKind: "total" | "idle" | "reasoning" | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let reasoningTimer: ReturnType<typeof setTimeout> | undefined;
  const totalTimer =
    totalMs !== undefined
      ? setTimeout(() => {
          if (abortKind === null) abortKind = "total";
          controller.abort(new Error("Provider timeout"));
        }, totalMs)
      : undefined;
  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleMs <= 0 || abortKind !== null) return;
    idleTimer = setTimeout(() => {
      if (abortKind === null) abortKind = "idle";
      controller.abort(new Error("Provider idle timeout"));
    }, idleMs);
  };
  const clearReasoning = (): void => {
    if (reasoningTimer) {
      clearTimeout(reasoningTimer);
      reasoningTimer = undefined;
    }
  };
  const armReasoning = (): void => {
    if (reasoningTimer || abortKind !== null || reasoningMs <= 0) return;
    reasoningTimer = setTimeout(() => {
      if (abortKind === null) abortKind = "reasoning";
      controller.abort(new Error("Provider reasoning stall"));
    }, reasoningMs);
  };
  return {
    armIdle,
    armReasoning,
    clearReasoning,
    kind: () => abortKind,
    dispose: () => {
      if (totalTimer) clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (reasoningTimer) clearTimeout(reasoningTimer);
    },
  };
}

function extractReasoningText(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) return "";
  const choices = (payload as StreamPayload).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0];
  if (!first) return "";
  const delta = first.delta ?? first.message;
  return contentText(delta?.reasoning_content ?? delta?.reasoning);
}

interface StreamToolCallDelta {
  index?: unknown;
  id?: unknown;
  type?: unknown;
  function?: {
    name?: unknown;
    arguments?: unknown;
  };
  extra_content?: unknown;
}

interface StreamFunctionCallDelta {
  name?: unknown;
  arguments?: unknown;
}

interface StreamDelta {
  content?: unknown;
  reasoning_content?: unknown;
  reasoning?: unknown;
  tool_calls?: unknown;
  function_call?: StreamFunctionCallDelta;
}

interface StreamChoice {
  delta?: StreamDelta;
  message?: StreamDelta;
  text?: unknown;
  finish_reason?: unknown;
}

interface StreamPayload {
  choices?: StreamChoice[];
  error?: unknown;
}

// Users paste either the API root (`https://host/v1`) or the full chat
// completions endpoint (`https://host/v1/chat/completions`). Both must reach
// the same endpoint instead of doubling the path.
export function chatCompletionsUrl(baseUrl: string): string {
  return openAIChatCompletionsUrl(baseUrl);
}

export function modelsUrl(baseUrl: string): string {
  return openAIModelsUrl(baseUrl);
}

// Backoff between transport-level retries; resolves early when the turn aborts.
function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function retryableTransportError(error: unknown, signal?: AbortSignal): boolean {
  return (
    !signal?.aborted &&
    error instanceof ProviderError &&
    error.transport &&
    !/timeout/i.test(error.message)
  );
}

// Rate limits and gateway/availability errors are often short-lived (for
// example NVIDIA's temporary content-screening 503). Retry once before
// surfacing the real status so a transient outage does not fail the task.
const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);

function retryableHttpError(error: unknown, signal?: AbortSignal): boolean {
  return (
    !signal?.aborted &&
    error instanceof ProviderError &&
    !error.transport &&
    error.status !== undefined &&
    TRANSIENT_HTTP_STATUSES.has(error.status)
  );
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        if (typeof part === "object" && part !== null) {
          const text = (part as { text?: unknown }).text;
          if (typeof text === "string") return text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

function extractText(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) return "";
  const choices = (payload as StreamPayload).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0];
  if (!first) return "";
  const content = first.delta?.content ?? first.message?.content ?? first.text;
  return contentText(content);
}

function extractError(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const error = (payload as StreamPayload).error;
  if (!error) return null;
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) return message;
    try {
      return JSON.stringify(error).slice(0, 300);
    } catch {
      return "provider error";
    }
  }
  return "provider error";
}

function redactKey(text: string, apiKey: string | undefined): string {
  if (!apiKey) return text;
  return text.split(apiKey).join("[redacted]");
}

const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

// Vision payloads follow the OpenAI chat-completions content-parts shape. The
// image is only attached when the provider is vision-capable; text-only
// providers never receive pixel data.
export function buildUserContent(
  prompt: ProviderPrompt,
  supportsVision: boolean,
): string | Array<Record<string, unknown>> {
  const images = supportsVision && Array.isArray(prompt.images) ? prompt.images : [];
  const usable = images.filter(
    (image) =>
      image &&
      typeof image.dataBase64 === "string" &&
      image.dataBase64.length > 0 &&
      typeof image.mimeType === "string" &&
      ALLOWED_IMAGE_TYPES.has(image.mimeType),
  );
  if (usable.length === 0) return prompt.user;
  return [
    { type: "text", text: prompt.user },
    ...usable.map((image) => ({
      type: "image_url",
      image_url: { url: `data:${image.mimeType};base64,${image.dataBase64}` },
    })),
  ];
}

const OPENAI_COMPLETION_TOKENS_MODEL_RE = /(?:^|\/)(?:o1|o3|o4|gpt-5)(?:[-.]|$)/i;

const TOOLS_UNSUPPORTED_RE =
  /(tools?|function.?call|tool_choice|tool.?use).*(not supported|unsupported|unknown field|unrecognized|not allowed|does not support|invalid parameter|minItems|maxItems|minimum|maximum|schema)|(not supported|unsupported|does not support).*(tools?|function.?call|tool_choice|tool.?use)|no endpoints found that support tool|tool_use_failed|failed to call a function|failed_generation|does not support tools|function calling is not|does not support function|tools is not supported|invalid_request_error.*tools|unsupported.*tool/i;

const VISION_REJECTED_RE =
  /(?:image|images|vision|visual|multimodal|multi-modal|image_url|content[-_ ]?type|inline_data|media_type|screenshot)[\s\S]{0,120}?(?:not support(?:ed)?|unsupported|not allowed|disabl(?:ed|es)|not enabled|reject(?:ed|s)?|invalid|unable|cannot|can't|only supports? text|text[- ]only|not available|too (?:large|big|small)|must be)|(?:not support(?:ed)?|unsupported|not allowed|disabl(?:ed|es)|not enabled|only supports? text|text[- ]only|cannot|can't|does not accept|doesn't accept|reject(?:ed|s)?)[\s\S]{0,80}?(?:image|images|vision|visual|multimodal|multi-modal|content[-_ ]?type|inline_data|screenshot)|(?:only supports? text|text[- ]only|enable[-_ ]?multimodal|no endpoints? found that support (?:image|vision|multimodal))|(?:content|messages?(?:\[\d+\])?\.content)[\s\S]{0,40}?(?:must|should|expected|needs? to|has to) be (?:a )?(?:plain )?string|expected (?:a )?string[\s\S]{0,40}?got (?:an? )?array|(?:array|multi-?part)[\s\S]{0,40}?(?:not supported|unsupported|not allowed)/i;

const EXTRA_HISTORY_FIELD_RE =
  /(reasoning_content|extra_content|extra_forbidden|unrecognized|unknown field|additional propert)/i;

const MAX_TOKENS_PARAM_RE =
  /(max_tokens|max_completion_tokens).*(not supported|unsupported|use ['"`]?max_completion_tokens|invalid|unknown)/i;

const MAX_TOKENS_TOO_LARGE_RE =
  /(max_tokens|max_completion_tokens|max_output_tokens).*(exceed|too large|too high|at most|maximum|must be <=|less than or equal|out of range|context length)/i;

const TOOL_SCHEMA_RE =
  /(minItems|maxItems|minimum|maximum|exclusiveMinimum|exclusiveMaximum|minLength|maxLength|pattern|schema|parameters?.*invalid|invalid.*schema|function\.parameters)/i;

const TEMPERATURE_UNSUPPORTED_RE =
  /temperature.*(not supported|unsupported|does not support|only the default|must be 1|invalid)/i;

const TOOL_CHOICE_UNSUPPORTED_RE =
  /tool_choice.*(not supported|unsupported|invalid|unknown)/i;

const SYSTEM_ROLE_UNSUPPORTED_RE =
  /(system|developer).*(role|message).*(not supported|not allowed|unsupported|invalid|must be)|conversation roles must alternate/i;

const STREAM_UNSUPPORTED_RE =
  /stream.*(not supported|unsupported|must be false|not allowed)/i;

const REASONING_PARAM_UNSUPPORTED_RE =
  /(reasoning_effort|reasoning|thinking|enable_thinking|chat_template_kwargs|thinking_config|thinking_budget).*(not supported|unsupported|unknown|unrecognized|invalid|not allowed|unexpected|extra_forbidden|does not support|must be|expected|valid values?|literal_error|enum)|(not supported|unsupported|unknown|unrecognized|invalid|unexpected).*(reasoning_effort|reasoning|thinking|enable_thinking|chat_template_kwargs)|invalid value.*none|none.*not.*valid|extra_forbidden|unrecognized request argument/i;

function splitInlineThinkTags(raw: string): { text: string; reasoning: string } {
  if (!raw || !/<think>/i.test(raw)) return { text: raw, reasoning: "" };
  const thoughts: string[] = [];
  let cleaned = raw.replace(/<think>([\s\S]*?)<\/think>/gi, (_match, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thoughts.push(trimmed);
    return "";
  });
  cleaned = cleaned.replace(/<think>([\s\S]*)$/i, (_match, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thoughts.push(trimmed);
    return "";
  });
  return {
    text: cleaned.trim(),
    reasoning: thoughts.join("\n\n"),
  };
}

function mergeUserContent(
  prev: unknown,
  next: unknown,
): string | Array<Record<string, unknown>> {
  const prevIsArr = Array.isArray(prev);
  const nextIsArr = Array.isArray(next);
  if (!prevIsArr && !nextIsArr) {
    const a = typeof prev === "string" ? prev : "";
    const b = typeof next === "string" ? next : "";
    if (!a) return b;
    if (!b) return a;
    return `${a}\n\n${b}`;
  }
  const toParts = (value: unknown): Array<Record<string, unknown>> => {
    if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
    if (typeof value === "string" && value.length > 0) return [{ type: "text", text: value }];
    return [];
  };
  return [...toParts(prev), ...toParts(next)];
}

function isOpenRouterUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

function isDeepSeekUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "api.deepseek.com" || host.endsWith(".deepseek.com");
  } catch {
    return false;
  }
}

function isNvidiaNimUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "integrate.api.nvidia.com" || host.endsWith(".nvidia.com");
  } catch {
    return false;
  }
}

function isGeminiOpenAIUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

function isOpenAIUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "api.openai.com";
  } catch {
    return false;
  }
}

function defaultHeadersFor(baseUrl: string, headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (isOpenRouterUrl(baseUrl)) {
    out["HTTP-Referer"] = "https://github.com/skyfall";
    out["X-Title"] = "Skyfall";
  }
  return { ...out, ...headers };
}

function serializeImages(images: ProviderImage[] | undefined, supportsVision: boolean): ProviderImage[] {
  if (!supportsVision || !Array.isArray(images)) return [];
  return images.filter(
    (image) =>
      image &&
      typeof image.dataBase64 === "string" &&
      image.dataBase64.length > 0 &&
      typeof image.mimeType === "string" &&
      ALLOWED_IMAGE_TYPES.has(image.mimeType),
  );
}

function serializeMessages(
  messages: readonly ProviderMessage[],
  supportsVision: boolean,
  withTools: boolean,
  injectTextFallback: boolean,
  mergeSystemIntoUser: boolean,
  includeAssistantReasoning: boolean,
  includeToolExtraContent: boolean,
): Array<Record<string, unknown>> {
  const raw: Array<Record<string, unknown>> = [];
  let injectedSystem = false;
  const pendingSystem: string[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      let content = msg.content ?? "";
      if (!withTools && injectTextFallback && !injectedSystem) {
        content = `${content}${content ? "\n\n" : ""}${TEXT_ACTION_FALLBACK_INSTRUCTIONS}`;
        injectedSystem = true;
      }
      if (mergeSystemIntoUser) {
        if (content) pendingSystem.push(content);
      } else {
        raw.push({ role: "system", content });
      }
      continue;
    }
    if (msg.role === "user") {
      const usable = serializeImages(msg.images, supportsVision);
      if (usable.length === 0) {
        raw.push({ role: "user", content: msg.content ?? "" });
      } else {
        raw.push({
          role: "user",
          content: [
            { type: "text", text: msg.content ?? "" },
            ...usable.map((image) => ({
              type: "image_url",
              image_url: { url: `data:${image.mimeType};base64,${image.dataBase64}` },
            })),
          ],
        });
      }
      continue;
    }
    if (msg.role === "assistant") {
      if (!withTools && msg.toolCalls && msg.toolCalls.length > 0) {
        const callSummary = msg.toolCalls
          .map((tc) => `${tc.name}(${tc.argumentsJson})`)
          .join("\n");
        const content = msg.content ? `${msg.content}\n${callSummary}` : callSummary;
        const entry: Record<string, unknown> = { role: "assistant", content };
        if (includeAssistantReasoning && msg.reasoning && msg.reasoning.length > 0) {
          entry.reasoning_content = msg.reasoning;
        }
        raw.push(entry);
        continue;
      }
      const entry: Record<string, unknown> = {
        role: "assistant",
        content: msg.content ?? "",
      };
      if (includeAssistantReasoning && msg.reasoning && msg.reasoning.length > 0) {
        entry.reasoning_content = msg.reasoning;
      }
      if (withTools && msg.toolCalls && msg.toolCalls.length > 0) {
        entry.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.argumentsJson },
          ...(includeToolExtraContent && tc.extraContent !== undefined
            ? { extra_content: tc.extraContent }
            : {}),
        }));
      }
      raw.push(entry);
      continue;
    }
    if (msg.role === "tool") {
      if (!withTools) {
        raw.push({
          role: "user",
          content: `Action result:\n${msg.content ?? ""}`,
        });
        continue;
      }
      raw.push({
        role: "tool",
        tool_call_id: msg.toolCallId ?? "",
        content: msg.content ?? "",
      });
    }
  }
  if (!withTools && injectTextFallback && !injectedSystem) {
    if (mergeSystemIntoUser) {
      pendingSystem.unshift(TEXT_ACTION_FALLBACK_INSTRUCTIONS);
    } else {
      raw.unshift({ role: "system", content: TEXT_ACTION_FALLBACK_INSTRUCTIONS });
    }
  }
  if (mergeSystemIntoUser && pendingSystem.length > 0) {
    const prefix = pendingSystem.join("\n\n");
    const firstUserIdx = raw.findIndex((m) => m.role === "user");
    if (firstUserIdx >= 0) {
      const target = raw[firstUserIdx]!;
      target.content = mergeUserContent(prefix, target.content);
    } else {
      raw.unshift({ role: "user", content: prefix });
    }
  }
  // Coalesce consecutive user messages so strict role-alternating servers
  // (NVIDIA NIM, vLLM, Mistral, Gemma, DeepSeek, Llama, Qwen) never reject them.
  const out: Array<Record<string, unknown>> = [];
  for (const entry of raw) {
    const prev = out[out.length - 1];
    if (prev && prev.role === "user" && entry.role === "user") {
      prev.content = mergeUserContent(prev.content, entry.content);
    } else {
      out.push(entry);
    }
  }
  return out;
}

const STRICT_SCHEMA_KEYWORDS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
]);

function stripSchemaConstraints(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripSchemaConstraints(item));
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (STRICT_SCHEMA_KEYWORDS.has(key)) continue;
    out[key] = stripSchemaConstraints(entry);
  }
  return out;
}

function serializeTools(
  tools: readonly ProviderToolSpec[] | undefined,
  simplified = false,
): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: simplified ? stripSchemaConstraints(tool.parameters) : tool.parameters,
    },
  }));
}

function mergeToolCalls(
  acc: Map<number, { id: string; name: string; argumentsJson: string; extraContent?: unknown }>,
  rawList: unknown,
): void {
  if (!Array.isArray(rawList)) return;
  for (let fallbackIndex = 0; fallbackIndex < rawList.length; fallbackIndex++) {
    const raw = rawList[fallbackIndex];
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as StreamToolCallDelta;
    const idx =
      typeof item.index === "number" && Number.isInteger(item.index) && item.index >= 0
        ? item.index
        : fallbackIndex;
    let slot = acc.get(idx);
    if (!slot) {
      slot = { id: "", name: "", argumentsJson: "" };
      acc.set(idx, slot);
    }
    if (typeof item.id === "string" && item.id) slot.id = item.id;
    if (item.function && typeof item.function === "object") {
      if (typeof item.function.name === "string" && item.function.name) {
        slot.name += item.function.name;
      }
      if (typeof item.function.arguments === "string") {
        slot.argumentsJson += item.function.arguments;
      }
    }
    if (item.extra_content !== undefined) slot.extraContent = item.extra_content;
  }
}

function mergeLegacyFunctionCall(
  acc: Map<number, { id: string; name: string; argumentsJson: string; extraContent?: unknown }>,
  rawCall: StreamFunctionCallDelta | undefined,
): void {
  if (!rawCall || typeof rawCall !== "object") return;
  let slot = acc.get(0);
  if (!slot) {
    slot = { id: "call_1", name: "", argumentsJson: "" };
    acc.set(0, slot);
  }
  if (typeof rawCall.name === "string" && rawCall.name) slot.name += rawCall.name;
  if (typeof rawCall.arguments === "string") slot.argumentsJson += rawCall.arguments;
}

function finalizeToolCalls(
  acc: Map<number, { id: string; name: string; argumentsJson: string; extraContent?: unknown }>,
): ProviderToolCall[] {
  const keys = [...acc.keys()].sort((a, b) => a - b);
  const out: ProviderToolCall[] = [];
  for (const key of keys) {
    const slot = acc.get(key);
    if (!slot || !slot.name.trim()) continue;
    out.push({
      id: slot.id || `call_${key + 1}`,
      name: slot.name.trim(),
      argumentsJson: slot.argumentsJson || "{}",
      ...(slot.extraContent !== undefined ? { extraContent: slot.extraContent } : {}),
    });
  }
  return out;
}

export class OpenAICompatibleProvider implements PlannerProvider {
  readonly id: string;
  readonly model: string;
  readonly supportsVision: boolean;
  private readonly options: OpenAICompatibleOptions;
  private toolsUnsupported = false;
  private simplifiedTools: boolean;
  private effectiveMaxTokens: number | undefined;
  private useMaxCompletionTokens: boolean;
  private omitTemperature: boolean;
  private omitToolChoice = false;
  private mergeSystemIntoUser = false;
  private disableStream = false;
  private stripVision = false;
  private includeAssistantReasoning: boolean;
  private includeToolExtraContent: boolean;
  private resolvedChatUrl: string | null = null;
  private effectiveReasoningEffort: ReasoningEffort;
  private omitReasoning = false;
  private omitReasoningEffortKeepTemplate = false;
  private useTemplateKwargsForOff = false;
  // Thinking models on NVIDIA NIM (Nemotron/Qwen/GLM/etc.) default to emitting
  // reasoning_content when no template flag is sent, which can starve tool
  // calls and hang agent turns. Default thinking to off for "auto"; explicit
  // user efforts still win and a 400 on the parameter falls back cleanly.
  private autoThinkingOff: boolean;
  private forceThinkingOff = false;
  private forceThinkingOffSent = false;
  private thinkingRecoveryDisabled = false;
  private readonly clientIdentity: ClientIdentitySession | null;

  constructor(options: OpenAICompatibleOptions) {
    if (!options.baseUrl.trim()) throw new ProviderError("Provider baseUrl is required.");
    if (!options.model.trim()) throw new ProviderError("Provider model is required.");
    this.options = options;
    this.id = options.id ?? "openai-compatible";
    this.model = options.model;
    this.clientIdentity = resolveClientIdentity({
      providerId: options.id,
      preset: options.preset,
      baseUrl: options.baseUrl,
      model: options.model,
      override: options.clientIdentity,
    });
    this.supportsVision = options.supportsVision === true;
    const isReasoningSeries = OPENAI_COMPLETION_TOKENS_MODEL_RE.test(options.model);
    this.useMaxCompletionTokens = isReasoningSeries;
    this.omitTemperature = isReasoningSeries;
    this.effectiveReasoningEffort = options.reasoningEffort ?? "auto";
    this.autoThinkingOff = isNvidiaNimUrl(options.baseUrl);
    this.includeAssistantReasoning =
      isDeepSeekUrl(options.baseUrl) || isOpenRouterUrl(options.baseUrl);
    this.includeToolExtraContent = isGeminiOpenAIUrl(options.baseUrl);
    this.simplifiedTools = isGeminiOpenAIUrl(options.baseUrl);
    this.effectiveMaxTokens = options.maxTokens;
  }

  private get effectiveVision(): boolean {
    return this.supportsVision && !this.stripVision;
  }

  private activeChatUrl(): string {
    return this.resolvedChatUrl ?? chatCompletionsUrl(this.options.baseUrl);
  }

  private buildRequestHeaders(
    baseUrl: string,
    model: string,
    apiKey: string | undefined,
    streaming: boolean,
    headers: Record<string, string> | undefined,
  ): Record<string, string> {
    const identityHeaders = this.clientIdentity ? this.clientIdentity.headers({ model }) : {};
    const effectiveKey = this.clientIdentity
      ? this.clientIdentity.resolveApiKey(apiKey, model)
      : apiKey;
    const merged = mergeIdentityHeaders(
      { ...defaultHeadersFor(baseUrl, undefined), ...identityHeaders },
      headers,
    );
    const requestHeaders: Record<string, string> = {
      "content-type": "application/json",
      accept: streaming ? "text/event-stream" : "application/json",
      ...merged,
    };
    if (effectiveKey) {
      requestHeaders.authorization = `Bearer ${effectiveKey}`;
      if (isAzureOpenAIUrl(baseUrl)) requestHeaders["api-key"] = effectiveKey;
    }
    return requestHeaders;
  }

  private tryFallbackChatUrl(status: number | undefined): boolean {
    if (status !== 404) return false;
    const candidates = candidateOpenAIChatUrls(this.options.baseUrl);
    const current = this.activeChatUrl();
    const next = candidates.find((candidate) => candidate !== current);
    if (!next || this.resolvedChatUrl === next) return false;
    this.resolvedChatUrl = next;
    return true;
  }

  // Builds the provider-specific reasoning controls for one request body.
  private applyReasoningParams(body: Record<string, unknown>, baseUrl: string): void {
    if (this.omitReasoning) return;
    const configured = this.effectiveReasoningEffort;
    let effort: ReasoningEffort | null = configured === "auto" ? null : configured;
    if (configured === "auto") {
      if (this.forceThinkingOff) effort = "off";
      else if (isNvidiaNimUrl(baseUrl) && this.autoThinkingOff) effort = "off";
    }
    this.forceThinkingOffSent = configured === "auto" && this.forceThinkingOff && effort === "off";
    if (effort === null) return;
    if (isOpenRouterUrl(baseUrl)) {
      body.reasoning = effort === "off" ? { enabled: false } : { effort };
    } else if (isNvidiaNimUrl(baseUrl)) {
      if (effort === "off") {
        body.chat_template_kwargs = { enable_thinking: false };
      } else {
        body.chat_template_kwargs = { enable_thinking: true };
        if (!this.omitReasoningEffortKeepTemplate) {
          body.reasoning_effort = effort;
        }
      }
    } else if (isGeminiOpenAIUrl(baseUrl)) {
      body.reasoning_effort = effort === "off" ? "none" : effort;
    } else if (effort === "off") {
      if (this.useTemplateKwargsForOff) {
        body.chat_template_kwargs = { enable_thinking: false };
      } else {
        body.reasoning_effort = "none";
      }
    } else {
      body.reasoning_effort = effort;
    }
  }

  // One automatic recovery per turn: if an "auto" request stalls or only
  // returns reasoning, retry with thinking explicitly disabled.
  private enableThinkingOffRecovery(baseUrl: string): boolean {
    if (this.thinkingRecoveryDisabled) return false;
    if (this.effectiveReasoningEffort !== "auto") return false;
    if (this.omitReasoning || this.forceThinkingOff) return false;
    if (isNvidiaNimUrl(baseUrl) && this.autoThinkingOff) return false;
    this.forceThinkingOff = true;
    return true;
  }

  // Watchdog aborts happen after the connection is established, so they are
  // typed provider failures rather than transport errors (no gateway detour).
  private watchdogError(kind: "total" | "idle" | "reasoning", limitMs: number): ProviderError {
    if (kind === "reasoning") {
      return new ProviderError(
        "Model yalnızca düşünme üretiyor, yanıt vermiyor (düşünme zaman aşımı).",
        { code: "reasoning_stall" },
      );
    }
    const seconds = Math.max(0.1, Math.round(limitMs / 100) / 10);
    if (kind === "idle") {
      return new ProviderError(
        `Sağlayıcı ${seconds} saniye boyunca yeni veri göndermedi; akış durdu.`,
        { code: "stall" },
      );
    }
    return new ProviderError(
      `Sağlayıcı ${seconds} saniye içinde yanıtı tamamlamadı; zaman aşımı.`,
      { code: "timeout" },
    );
  }

  // Adapts provider state after an HTTP 400/422 reasoning-parameter rejection.
  // Returns true when a retry with a reduced parameter shape should happen.
  private adaptReasoningParamError(error: ProviderError): boolean {
    if (error.status !== 400 && error.status !== 422) return false;
    if (this.forceThinkingOffSent && this.effectiveReasoningEffort === "auto" && this.forceThinkingOff) {
      // Roll back speculative thinking-off recovery on ANY 400/422 (even terse ones).
      this.forceThinkingOff = false;
      this.forceThinkingOffSent = false;
      this.thinkingRecoveryDisabled = true;
      return true;
    }
    if (!REASONING_PARAM_UNSUPPORTED_RE.test(error.message)) return false;
    if (this.effectiveReasoningEffort === "auto") {
      if (isNvidiaNimUrl(this.options.baseUrl) && this.autoThinkingOff) {
        // Server/model rejects the default thinking-off template kwarg:
        // omit reasoning params from now on.
        this.autoThinkingOff = false;
        this.thinkingRecoveryDisabled = true;
        return true;
      }
      if (this.forceThinkingOff) {
        this.forceThinkingOff = false;
        this.thinkingRecoveryDisabled = true;
        return true;
      }
      return false;
    }
    if (this.omitReasoning) return false;
    if (this.effectiveReasoningEffort === "xhigh") {
      this.effectiveReasoningEffort = "high";
      return true;
    }
    if (this.effectiveReasoningEffort === "minimal") {
      this.effectiveReasoningEffort = "low";
      return true;
    }
    if (
      isNvidiaNimUrl(this.options.baseUrl) &&
      this.effectiveReasoningEffort !== "off" &&
      !this.omitReasoningEffortKeepTemplate
    ) {
      this.omitReasoningEffortKeepTemplate = true;
      return true;
    }
    if (
      this.effectiveReasoningEffort === "off" &&
      !isOpenRouterUrl(this.options.baseUrl) &&
      !isNvidiaNimUrl(this.options.baseUrl) &&
      !isOpenAIUrl(this.options.baseUrl) &&
      !isGeminiOpenAIUrl(this.options.baseUrl) &&
      !this.useTemplateKwargsForOff
    ) {
      this.useTemplateKwargsForOff = true;
      return true;
    }
    this.omitReasoning = true;
    return true;
  }

  async turn(request: ProviderTurnRequest): Promise<ProviderTurnResult> {
    const hadTools = Boolean(request.tools && request.tools.length > 0);
    const hadImages = request.messages.some(
      (msg) => Array.isArray(msg.images) && msg.images.length > 0,
    );
    let transportRetries = 0;
    let httpRetries = 0;
    let thinkingRecoveries = 0;
    let stallRetries = 0;
    for (let attempt = 0; attempt < 18; attempt++) {
      const useTools = !this.toolsUnsupported && hadTools;
      try {
        const result = await this.executeTurn(request, useTools, hadTools && !useTools);
        const emptyOutput = result.text.trim().length === 0 && result.toolCalls.length === 0;
        if (emptyOutput && result.finishReason !== "aborted" && !request.signal?.aborted) {
          const reasoningOnly =
            typeof result.reasoning === "string" && result.reasoning.trim().length > 0;
          if (
            reasoningOnly &&
            thinkingRecoveries < 1 &&
            this.enableThinkingOffRecovery(this.options.baseUrl)
          ) {
            thinkingRecoveries++;
            continue;
          }
          if (result.finishReason === "length") {
            throw new ProviderError(
              reasoningOnly
                ? "Model yanıtı düşünme aşamasında token sınırına (max_tokens) takıldı; Ayarlar → Sağlayıcılar'dan max_tokens değerini artırın."
                : "Model yanıtı token sınırına (max_tokens) takıldı; Ayarlar → Sağlayıcılar'dan max_tokens değerini artırın.",
              reasoningOnly ? { code: "reasoning_only" } : {},
            );
          }
          if (reasoningOnly) {
            throw new ProviderError(
              "Model yalnızca düşünme üretti ve yanıt vermedi; düşünme ayarını Kapat yapın veya farklı bir model seçin.",
              { code: "reasoning_only" },
            );
          }
        }
        return result;
      } catch (error) {
        if (request.signal?.aborted || !(error instanceof ProviderError)) throw error;
        // Reasoning-only output or a stalled stream under "auto" means the
        // model spent its budget/turn thinking; retry once with it disabled.
        if (
          (error.code === "reasoning_stall" ||
            error.code === "stall" ||
            error.code === "reasoning_only") &&
          thinkingRecoveries < 1 &&
          this.enableThinkingOffRecovery(this.options.baseUrl)
        ) {
          thinkingRecoveries++;
          continue;
        }
        // A stream that stalls after HTTP 200 is often transient; give it one
        // more try before surfacing a failure.
        if ((error.code === "stall" || error.code === "reasoning_stall") && stallRetries < 1) {
          stallRetries++;
          await waitForRetry(350, request.signal);
          continue;
        }
        if (retryableTransportError(error, request.signal) && transportRetries < 1) {
          transportRetries++;
          await waitForRetry(350, request.signal);
          continue;
        }
        if (retryableHttpError(error, request.signal) && httpRetries < 1) {
          httpRetries++;
          await waitForRetry(350, request.signal);
          continue;
        }
        const status = error.status;
        if (this.tryFallbackChatUrl(status)) {
          continue;
        }
        if (
          hadImages &&
          this.effectiveVision &&
          (status === 415 ||
            ((status === 400 || status === 404 || status === 413 || status === 422) &&
              VISION_REJECTED_RE.test(error.message)))
        ) {
          this.stripVision = true;
          continue;
        }
        if (useTools && (status === 400 || status === 404 || status === 422)) {
          if (!this.omitToolChoice && TOOL_CHOICE_UNSUPPORTED_RE.test(error.message)) {
            this.omitToolChoice = true;
            continue;
          }
          if (!this.simplifiedTools && TOOL_SCHEMA_RE.test(error.message)) {
            this.simplifiedTools = true;
            continue;
          }
          if (TOOLS_UNSUPPORTED_RE.test(error.message)) {
            this.toolsUnsupported = true;
            continue;
          }
        }
        if (status === 400 || status === 422) {
          if (
            this.effectiveMaxTokens !== undefined &&
            this.effectiveMaxTokens > 512 &&
            MAX_TOKENS_TOO_LARGE_RE.test(error.message)
          ) {
            this.effectiveMaxTokens = Math.max(512, Math.floor(this.effectiveMaxTokens / 2));
            continue;
          }
          if (this.adaptReasoningParamError(error)) continue;
          if (
            this.includeAssistantReasoning &&
            EXTRA_HISTORY_FIELD_RE.test(error.message) &&
            /reasoning_content|extra_forbidden|unrecognized|unknown field|additional/i.test(error.message)
          ) {
            this.includeAssistantReasoning = false;
            continue;
          }
          if (
            this.includeToolExtraContent &&
            EXTRA_HISTORY_FIELD_RE.test(error.message) &&
            /extra_content|extra_forbidden|unrecognized|unknown field|additional/i.test(error.message)
          ) {
            this.includeToolExtraContent = false;
            continue;
          }
          if (!this.useMaxCompletionTokens && MAX_TOKENS_PARAM_RE.test(error.message)) {
            this.useMaxCompletionTokens = true;
            continue;
          }
          if (!this.omitTemperature && TEMPERATURE_UNSUPPORTED_RE.test(error.message)) {
            this.omitTemperature = true;
            continue;
          }
          if (!this.mergeSystemIntoUser && SYSTEM_ROLE_UNSUPPORTED_RE.test(error.message)) {
            this.mergeSystemIntoUser = true;
            continue;
          }
          if (!this.disableStream && STREAM_UNSUPPORTED_RE.test(error.message)) {
            this.disableStream = true;
            continue;
          }
          // Last-resort fallback: if the server rejected a tool-bearing request
          // with a terse 400/422, retry once without native tools.
          if (useTools && !this.toolsUnsupported) {
            this.toolsUnsupported = true;
            continue;
          }
        }
        throw error;
      }
    }
    throw new ProviderError(
      "Sağlayıcı isteği birden çok uyarlama denemesinden sonra tamamlanamadı.",
      { code: "stall" },
    );
  }

  private async executeTurn(
    request: ProviderTurnRequest,
    withTools: boolean,
    injectTextFallback: boolean,
  ): Promise<ProviderTurnResult> {
    const { baseUrl, model, apiKey, temperature, headers, timeoutMs } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const url = this.activeChatUrl();
    const messages = serializeMessages(
      request.messages,
      this.effectiveVision,
      withTools,
      injectTextFallback,
      this.mergeSystemIntoUser,
      this.includeAssistantReasoning,
      this.includeToolExtraContent,
    );
    const tools = withTools ? serializeTools(request.tools, this.simplifiedTools) : undefined;
    const body: Record<string, unknown> = {
      model,
      stream: !this.disableStream,
      messages,
      ...(tools ? (this.omitToolChoice ? { tools } : { tools, tool_choice: "auto" }) : {}),
    };
    if (temperature !== undefined && !this.omitTemperature) body.temperature = temperature;
    if (this.effectiveMaxTokens !== undefined) {
      body[this.useMaxCompletionTokens ? "max_completion_tokens" : "max_tokens"] =
        this.effectiveMaxTokens;
    }
    this.applyReasoningParams(body, baseUrl);
    this.clientIdentity?.transformBody(body, {
      model,
      streaming: !this.disableStream,
      hasTools: tools !== undefined,
    });

    const requestController = new AbortController();
    const onAbort = () => requestController.abort(request.signal?.reason);
    if (request.signal) {
      if (request.signal.aborted) requestController.abort(request.signal.reason);
      else request.signal.addEventListener("abort", onAbort, { once: true });
    }
    const limits = resolveWatchdogLimits(
      timeoutMs,
      this.options.idleTimeoutMs,
      this.options.reasoningTimeoutMs,
    );
    const reasoningWatch =
      this.effectiveReasoningEffort === "auto" || this.effectiveReasoningEffort === "off";
    const watchdog = createWatchdog({
      controller: requestController,
      totalMs: limits.totalMs,
      idleMs: limits.idleMs,
      reasoningMs: reasoningWatch ? limits.reasoningMs : 0,
    });
    const watchdogFailure = (): ProviderError | null => {
      const kind = watchdog.kind();
      if (!kind) return null;
      const limit =
        kind === "idle"
          ? limits.idleMs
          : kind === "reasoning"
            ? limits.reasoningMs
            : (limits.totalMs ?? 0);
      return this.watchdogError(kind, limit);
    };

    try {
      const requestHeaders = this.buildRequestHeaders(
        baseUrl,
        model,
        apiKey,
        !this.disableStream,
        headers,
      );

      let response: Response;
      watchdog.armIdle();
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify(body),
          signal: requestController.signal,
        });
      } catch (error) {
        if (request.signal?.aborted) return { text: "", toolCalls: [], finishReason: "aborted" };
        const watchdogError = watchdogFailure();
        if (watchdogError) throw watchdogError;
        const raw = describeNetworkError(error, "network error");
        const message = redactKey(raw, apiKey);
        throw new ProviderError(`Provider request failed: ${message}`, {
          transport: true,
          ...(message === raw ? { cause: error } : {}),
        });
      }

      if (!response.ok) {
        let detail = "";
        try {
          detail = (await response.text()).slice(0, 600);
        } catch {
          detail = "";
        }
        try {
          const parsed: unknown = detail ? JSON.parse(detail) : null;
          const inner = extractError(parsed);
          if (inner) detail = inner;
        } catch {
          // Keep raw detail.
        }
        throw new ProviderError(
          redactKey(`Provider returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`, apiKey),
          { status: response.status },
        );
      }
      if (!response.body) throw new ProviderError("Provider returned an empty stream.");
      // Restart the idle window once the HTTP response is established.
      watchdog.armIdle();

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let reasoning = "";
      let finishReason: string | null = null;
      const toolAcc = new Map<number, { id: string; name: string; argumentsJson: string; extraContent?: unknown }>();

      const parseJsonResult = (raw: string): ProviderTurnResult => {
        const trimmed = raw.trim();
        if (!trimmed) throw new ProviderError("Provider returned an empty response.");
        let payload: unknown;
        try {
          payload = JSON.parse(trimmed);
        } catch {
          throw new ProviderError(
            `Provider returned an unreadable response: ${redactKey(trimmed.slice(0, 200), apiKey)}`,
          );
        }
        const errorText = extractError(payload);
        if (errorText !== null) {
          throw new ProviderError(redactKey(`Provider error: ${errorText}`, apiKey));
        }
        const choices = (payload as StreamPayload).choices;
        const first = Array.isArray(choices) ? choices[0] : undefined;
        const msg = first?.message ?? first?.delta;
        const rawText = contentText(msg?.content ?? first?.text);
        const split = splitInlineThinkTags(rawText);
        const outText = split.text;
        const baseReasoning = contentText(msg?.reasoning_content ?? msg?.reasoning);
        const outReasoning = [baseReasoning, split.reasoning].filter(Boolean).join("\n\n");
        if (msg?.tool_calls) mergeToolCalls(toolAcc, msg.tool_calls);
        if (msg?.function_call) mergeLegacyFunctionCall(toolAcc, msg.function_call);
        const finish = typeof first?.finish_reason === "string" ? first.finish_reason : null;
        const toolCalls = finalizeToolCalls(toolAcc);
        if (!outText && toolCalls.length === 0 && finish === "length") {
          const hasReasoning = outReasoning.trim().length > 0;
          throw new ProviderError(
            hasReasoning
              ? "Model yanıtı düşünme aşamasında token sınırına (max_tokens) takıldı; Ayarlar → Sağlayıcılar'dan max_tokens değerini artırın."
              : "Model yanıtı token sınırına (max_tokens) takıldı; Ayarlar → Sağlayıcılar'dan max_tokens değerini artırın.",
            hasReasoning ? { code: "reasoning_only" } : {},
          );
        }
        if (outText) request.onTextDelta?.(outText);
        return {
          text: outText,
          ...(outReasoning ? { reasoning: outReasoning } : {}),
          toolCalls,
          finishReason: finish,
        };
      };

      try {
        if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
          let raw = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            watchdog.armIdle();
            raw += decoder.decode(value, { stream: true });
          }
          raw += decoder.decode();
          const aborted = watchdogFailure();
          if (aborted) throw aborted;
          return parseJsonResult(raw);
        }

        let buffer = "";
        let rawBody = "";
        let sawDataLine = false;
        let doneSeen = false;
        let sawOutput = false;

        const consumeLine = (rawLine: string): boolean => {
          const line = rawLine.replace(/\r$/, "").trim();
          if (!line) return false;
          let data: string;
          if (line.startsWith("data:")) {
            sawDataLine = true;
            data = line.slice(5).trim();
            if (!data) return false;
            if (data === "[DONE]") {
              doneSeen = true;
              return true;
            }
          } else if (line.startsWith("{")) {
            data = line;
          } else {
            return false;
          }
          let payload: unknown;
          try {
            payload = JSON.parse(data);
          } catch {
            return false;
          }
          if (!line.startsWith("data:")) sawDataLine = true;
          const errorText = extractError(payload);
          if (errorText !== null) {
            throw new ProviderError(redactKey(`Provider error: ${errorText}`, apiKey));
          }
          const payloadObj = payload as StreamPayload & {
            message?: StreamDelta;
            done?: unknown;
            done_reason?: unknown;
          };
          const choices = payloadObj.choices;
          const first = Array.isArray(choices) ? choices[0] : undefined;
          const delta = first ? (first.delta ?? first.message) : payloadObj.message;
          if (first) {
            if (typeof first.finish_reason === "string" && first.finish_reason) {
              finishReason = first.finish_reason;
            }
          } else if (typeof payloadObj.done_reason === "string" && payloadObj.done_reason) {
            finishReason = payloadObj.done_reason;
          }
          if (delta) {
            const chunk = contentText(delta.content ?? first?.text);
            if (chunk) {
              text += chunk;
              sawOutput = true;
              watchdog.clearReasoning();
              request.onTextDelta?.(chunk);
            }
            const rChunk = contentText(delta.reasoning_content ?? delta.reasoning);
            if (rChunk) {
              reasoning += rChunk;
              if (!sawOutput) watchdog.armReasoning();
            }
            if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
              mergeToolCalls(toolAcc, delta.tool_calls);
              sawOutput = true;
              watchdog.clearReasoning();
            }
            if (delta.function_call && typeof delta.function_call === "object") {
              mergeLegacyFunctionCall(toolAcc, delta.function_call);
              sawOutput = true;
              watchdog.clearReasoning();
            }
          }
          if (!first && payloadObj.done === true) {
            doneSeen = true;
            return true;
          }
          return false;
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          watchdog.armIdle();
          const decoded = decoder.decode(value, { stream: true });
          rawBody += decoded;
          buffer += decoded;
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (consumeLine(line)) {
              const aborted = watchdogFailure();
              if (aborted) throw aborted;
              return this.finishTurn(text, reasoning, toolAcc, finishReason);
            }
            newline = buffer.indexOf("\n");
          }
        }
        const abortedAfterLoop = watchdogFailure();
        if (abortedAfterLoop) throw abortedAfterLoop;
        const tail = decoder.decode();
        rawBody += tail;
        buffer += tail;
        if (buffer.trim()) consumeLine(buffer);
        if (!doneSeen && !sawDataLine) {
          if (rawBody.trim()) return parseJsonResult(rawBody);
          throw new ProviderError("Provider returned an empty response.");
        }
        return this.finishTurn(text, reasoning, toolAcc, finishReason);
      } catch (error) {
        if (request.signal?.aborted) return { text, toolCalls: finalizeToolCalls(toolAcc), finishReason: "aborted" };
        const watchdogError = watchdogFailure();
        if (watchdogError) throw watchdogError;
        if (error instanceof ProviderError) throw error;
        const raw = error instanceof Error ? error.message : "stream error";
        const message = redactKey(raw, apiKey);
        throw new ProviderError(`Provider stream failed: ${message}`, {
          ...(message === raw ? { cause: error } : {}),
        });
      } finally {
        watchdog.dispose();
        reader.releaseLock();
      }
    } finally {
      watchdog.dispose();
      request.signal?.removeEventListener("abort", onAbort);
    }
  }

  private finishTurn(
    text: string,
    reasoning: string,
    toolAcc: Map<number, { id: string; name: string; argumentsJson: string; extraContent?: unknown }>,
    finishReason: string | null,
  ): ProviderTurnResult {
    const split = splitInlineThinkTags(text);
    const cleanText = split.text;
    const mergedReasoning = [reasoning, split.reasoning].filter(Boolean).join("\n\n");
    const toolCalls = finalizeToolCalls(toolAcc);
    if (!cleanText && toolCalls.length === 0 && finishReason === "length") {
      const hasReasoning = mergedReasoning.trim().length > 0;
      throw new ProviderError(
        hasReasoning
          ? "Model yanıtı düşünme aşamasında token sınırına (max_tokens) takıldı; Ayarlar → Sağlayıcılar'dan max_tokens değerini artırın."
          : "Model yanıtı token sınırına (max_tokens) takıldı; Ayarlar → Sağlayıcılar'dan max_tokens değerini artırın.",
        hasReasoning ? { code: "reasoning_only" } : {},
      );
    }
    return {
      text: cleanText,
      ...(mergedReasoning ? { reasoning: mergedReasoning } : {}),
      toolCalls,
      finishReason,
    };
  }

  async *stream(prompt: ProviderPrompt): AsyncIterable<string> {
    const hadImages = Array.isArray(prompt.images) && prompt.images.length > 0;
    let transportRetries = 0;
    let httpRetries = 0;
    let stallRetries = 0;
    for (let attempt = 0; attempt < 14; attempt++) {
      let yielded = false;
      try {
        for await (const chunk of this.executeStream(prompt)) {
          yielded = true;
          yield chunk;
        }
        return;
      } catch (error) {
        if (yielded || prompt.signal?.aborted || !(error instanceof ProviderError)) throw error;
        if (
          (error.code === "reasoning_stall" ||
            error.code === "stall" ||
            error.code === "reasoning_only") &&
          this.enableThinkingOffRecovery(this.options.baseUrl)
        ) {
          continue;
        }
        if ((error.code === "stall" || error.code === "reasoning_stall") && stallRetries < 1) {
          stallRetries++;
          await waitForRetry(350, prompt.signal);
          continue;
        }
        if (retryableTransportError(error, prompt.signal) && transportRetries < 1) {
          transportRetries++;
          await waitForRetry(350, prompt.signal);
          continue;
        }
        if (retryableHttpError(error, prompt.signal) && httpRetries < 1) {
          httpRetries++;
          await waitForRetry(350, prompt.signal);
          continue;
        }
        if (this.tryFallbackChatUrl(error.status)) {
          continue;
        }
        if (
          hadImages &&
          this.effectiveVision &&
          (error.status === 415 ||
            ((error.status === 400 ||
              error.status === 404 ||
              error.status === 413 ||
              error.status === 422) &&
              VISION_REJECTED_RE.test(error.message)))
        ) {
          this.stripVision = true;
          continue;
        }
        if (error.status === 400 || error.status === 422) {
          if (
            this.effectiveMaxTokens !== undefined &&
            this.effectiveMaxTokens > 512 &&
            MAX_TOKENS_TOO_LARGE_RE.test(error.message)
          ) {
            this.effectiveMaxTokens = Math.max(512, Math.floor(this.effectiveMaxTokens / 2));
            continue;
          }
          if (this.adaptReasoningParamError(error)) continue;
          if (!this.useMaxCompletionTokens && MAX_TOKENS_PARAM_RE.test(error.message)) {
            this.useMaxCompletionTokens = true;
            continue;
          }
          if (!this.omitTemperature && TEMPERATURE_UNSUPPORTED_RE.test(error.message)) {
            this.omitTemperature = true;
            continue;
          }
          if (!this.mergeSystemIntoUser && SYSTEM_ROLE_UNSUPPORTED_RE.test(error.message)) {
            this.mergeSystemIntoUser = true;
            continue;
          }
          if (!this.disableStream && STREAM_UNSUPPORTED_RE.test(error.message)) {
            this.disableStream = true;
            continue;
          }
        }
        throw error;
      }
    }
    throw new ProviderError(
      "Sağlayıcı isteği birden çok uyarlama denemesinden sonra tamamlanamadı.",
      { code: "stall" },
    );
  }

  private async *executeStream(prompt: ProviderPrompt): AsyncIterable<string> {
    const { baseUrl, model, apiKey, temperature, headers, timeoutMs } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const url = this.activeChatUrl();
    const messages = this.mergeSystemIntoUser
      ? [
          {
            role: "user",
            content: mergeUserContent(prompt.system, buildUserContent(prompt, this.effectiveVision)),
          },
        ]
      : [
          { role: "system", content: prompt.system },
          { role: "user", content: buildUserContent(prompt, this.effectiveVision) },
        ];
    const body: Record<string, unknown> = {
      model,
      stream: !this.disableStream,
      messages,
    };
    if (temperature !== undefined && !this.omitTemperature) body.temperature = temperature;
    if (this.effectiveMaxTokens !== undefined) {
      body[this.useMaxCompletionTokens ? "max_completion_tokens" : "max_tokens"] =
        this.effectiveMaxTokens;
    }
    this.applyReasoningParams(body, baseUrl);
    this.clientIdentity?.transformBody(body, {
      model,
      streaming: !this.disableStream,
      hasTools: false,
    });

    const requestController = new AbortController();
    const onAbort = () => requestController.abort(prompt.signal?.reason);
    if (prompt.signal) {
      if (prompt.signal.aborted) requestController.abort(prompt.signal.reason);
      else prompt.signal.addEventListener("abort", onAbort, { once: true });
    }
    const limits = resolveWatchdogLimits(
      timeoutMs,
      this.options.idleTimeoutMs,
      this.options.reasoningTimeoutMs,
    );
    const reasoningWatch =
      this.effectiveReasoningEffort === "auto" || this.effectiveReasoningEffort === "off";
    const watchdog = createWatchdog({
      controller: requestController,
      totalMs: limits.totalMs,
      idleMs: limits.idleMs,
      reasoningMs: reasoningWatch ? limits.reasoningMs : 0,
    });
    const watchdogFailure = (): ProviderError | null => {
      const kind = watchdog.kind();
      if (!kind) return null;
      const limit =
        kind === "idle"
          ? limits.idleMs
          : kind === "reasoning"
            ? limits.reasoningMs
            : (limits.totalMs ?? 0);
      return this.watchdogError(kind, limit);
    };

    try {
      const requestHeaders = this.buildRequestHeaders(
        baseUrl,
        model,
        apiKey,
        !this.disableStream,
        headers,
      );

      let response: Response;
      watchdog.armIdle();
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify(body),
          signal: requestController.signal,
        });
      } catch (error) {
        if (prompt.signal?.aborted) return;
        const watchdogError = watchdogFailure();
        if (watchdogError) throw watchdogError;
        const raw = describeNetworkError(error, "network error");
        const message = redactKey(raw, apiKey);
        // Keep the original error as a cause only when it carries no secret.
        throw new ProviderError(`Provider request failed: ${message}`, {
          transport: true,
          ...(message === raw ? { cause: error } : {}),
        });
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!response.ok) {
        let detail = "";
        try {
          detail = (await response.text()).slice(0, 500);
        } catch {
          detail = "";
        }
        // Many providers wrap the real reason in a JSON error envelope even on
        // HTTP errors; surface the inner message instead of raw JSON.
        try {
          const parsed: unknown = detail ? JSON.parse(detail) : null;
          const inner = extractError(parsed);
          if (inner) detail = inner;
        } catch {
          // Keep the raw detail when it is not JSON.
        }
        throw new ProviderError(
          redactKey(`Provider returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`, apiKey),
          { status: response.status },
        );
      }
      if (!response.body) {
        throw new ProviderError("Provider returned an empty stream.");
      }
      watchdog.armIdle();

      const parseJsonBody = (raw: string): string => {
        const trimmed = raw.trim();
        if (!trimmed) throw new ProviderError("Provider returned an empty response.");
        let payload: unknown;
        try {
          payload = JSON.parse(trimmed);
        } catch {
          const snippet = redactKey(trimmed.slice(0, 200), apiKey);
          throw new ProviderError(`Provider returned an unreadable response: ${snippet}`);
        }
        const errorText = extractError(payload);
        if (errorText !== null) {
          throw new ProviderError(redactKey(`Provider error: ${errorText}`, apiKey));
        }
        const text = extractText(payload);
        if (!text) {
          if (extractReasoningText(payload).trim()) {
            throw new ProviderError(
              "Model yalnızca düşünme üretti ve yanıt vermedi; düşünme ayarını Kapat yapın veya farklı bir model seçin.",
              { code: "reasoning_only" },
            );
          }
          throw new ProviderError("Provider returned an empty response.");
        }
        return text;
      };

      const reader = response.body.getReader();
      const decoder = new TextDecoder();

      let sawText = false;
      let sawReasoning = false;
      let sawOutput = false;

      const finishStreamCheck = (): void => {
        const watchdogError = watchdogFailure();
        if (watchdogError) throw watchdogError;
      };
      const reasoningOnlyError = (): ProviderError =>
        new ProviderError(
          "Model yalnızca düşünme üretti ve yanıt vermedi; düşünme ayarını Kapat yapın veya farklı bir model seçin.",
          { code: "reasoning_only" },
        );

      try {
        // A provider that ignores `stream: true` answers with a single JSON
        // document instead of SSE. Handle it instead of silently yielding
        // nothing and ending the session with "stream ended without done".
        if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
          let raw = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            watchdog.armIdle();
            raw += decoder.decode(value, { stream: true });
          }
          raw += decoder.decode();
          finishStreamCheck();
          yield parseJsonBody(raw);
          return;
        }

        let buffer = "";
        let rawBody = "";
        let sawDataLine = false;
        let doneSeen = false;

        const parseLine = (
          rawLine: string,
        ): { text?: string; reasoning?: string; done?: boolean; error?: string } => {
          const line = rawLine.replace(/\r$/, "").trim();
          if (!line) return {};
          let data: string;
          if (line.startsWith("data:")) {
            data = line.slice(5).trim();
            if (!data) return {};
            if (data === "[DONE]") return { done: true };
          } else if (line.startsWith("{")) {
            data = line;
          } else {
            return {};
          }
          try {
            const payload: unknown = JSON.parse(data);
            const errorText = extractError(payload);
            if (errorText !== null) return { error: errorText };
            const obj = payload as StreamPayload & { message?: StreamDelta; done?: unknown };
            if (!Array.isArray(obj.choices) && obj.message) {
              return {
                text: contentText(obj.message.content),
                reasoning: contentText(obj.message.reasoning_content ?? obj.message.reasoning),
                ...(obj.done === true ? { done: true } : {}),
              };
            }
            return { text: extractText(payload), reasoning: extractReasoningText(payload) };
          } catch {
            return {};
          }
        };

        const handleParsed = (parsed: {
          text?: string;
          reasoning?: string;
          done?: boolean;
          error?: string;
        }): boolean => {
          if (parsed.error) {
            throw new ProviderError(redactKey(`Provider error: ${parsed.error}`, apiKey));
          }
          if (parsed.text) {
            sawText = true;
            sawOutput = true;
            watchdog.clearReasoning();
          }
          if (parsed.reasoning && !sawOutput) {
            sawReasoning = true;
            watchdog.armReasoning();
          }
          if (parsed.done) {
            doneSeen = true;
            return true;
          }
          return false;
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          watchdog.armIdle();
          const decoded = decoder.decode(value, { stream: true });
          rawBody += decoded;
          buffer += decoded;
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            const trimmedLine = line.trim();
            if (trimmedLine.startsWith("data:") || trimmedLine.startsWith("{")) sawDataLine = true;
            const parsed = parseLine(line);
            const ended = handleParsed(parsed);
            if (parsed.text) yield parsed.text;
            if (ended) {
              finishStreamCheck();
              if (!sawText && sawReasoning) throw reasoningOnlyError();
              return;
            }
            newline = buffer.indexOf("\n");
          }
        }
        finishStreamCheck();
        const tail = decoder.decode();
        rawBody += tail;
        buffer += tail;
        if (buffer.trim()) {
          const trimmedTail = buffer.trim();
          if (trimmedTail.startsWith("data:") || trimmedTail.startsWith("{")) sawDataLine = true;
          const parsed = parseLine(buffer);
          handleParsed(parsed);
          if (parsed.text) yield parsed.text;
        }
        if (!sawText && sawReasoning) throw reasoningOnlyError();
        if (doneSeen) return;
        if (!sawDataLine) {
          if (rawBody.trim()) {
            yield parseJsonBody(rawBody);
            return;
          }
          throw new ProviderError("Provider returned an empty response.");
        }
      } catch (error) {
        if (prompt.signal?.aborted) return;
        const watchdogError = watchdogFailure();
        if (watchdogError) throw watchdogError;
        if (error instanceof ProviderError) throw error;
        const raw = error instanceof Error ? error.message : "stream error";
        const message = redactKey(raw, apiKey);
        throw new ProviderError(`Provider stream failed: ${message}`, {
          ...(message === raw ? { cause: error } : {}),
        });
      } finally {
        watchdog.dispose();
        reader.releaseLock();
      }
    } finally {
      watchdog.dispose();
      prompt.signal?.removeEventListener("abort", onAbort);
    }
  }
}
