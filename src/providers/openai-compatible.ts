import { type ReasoningEffort } from "../config/schema.ts";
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
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function modelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const root = trimmed.replace(/\/chat\/completions$/i, "");
  return `${root}/models`;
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
  /(tools?|function.?call|tool_choice|tool.?use).*(not supported|unsupported|unknown field|unrecognized|not allowed|does not support|invalid parameter|minItems|maxItems|minimum|maximum|schema)|(not supported|unsupported|does not support).*(tools?|function.?call|tool_choice|tool.?use)|no endpoints found that support tool|tool_use_failed|failed to call a function|failed_generation|does not support tools/i;

const MAX_TOKENS_PARAM_RE =
  /(max_tokens|max_completion_tokens).*(not supported|unsupported|use ['"`]?max_completion_tokens|invalid|unknown)/i;

const TEMPERATURE_UNSUPPORTED_RE =
  /temperature.*(not supported|unsupported|does not support|only the default|must be 1|invalid)/i;

const TOOL_CHOICE_UNSUPPORTED_RE =
  /tool_choice.*(not supported|unsupported|invalid|unknown)/i;

const SYSTEM_ROLE_UNSUPPORTED_RE =
  /(system|developer).*(role|message).*(not supported|not allowed|unsupported|invalid|must be)|conversation roles must alternate/i;

const STREAM_UNSUPPORTED_RE =
  /stream.*(not supported|unsupported|must be false|not allowed)/i;

const REASONING_PARAM_UNSUPPORTED_RE =
  /(reasoning_effort|reasoning|thinking|enable_thinking|chat_template_kwargs|thinking_config|thinking_budget).*(not supported|unsupported|unknown|unrecognized|invalid|not allowed|unexpected|extra_forbidden|does not support|must be|expected|valid values?|literal_error|enum)|(not supported|unsupported|unknown|unrecognized|invalid|unexpected).*(reasoning_effort|reasoning|thinking|enable_thinking|chat_template_kwargs)/i;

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
        if (msg.reasoning && msg.reasoning.length > 0) {
          entry.reasoning_content = msg.reasoning;
        }
        raw.push(entry);
        continue;
      }
      const entry: Record<string, unknown> = {
        role: "assistant",
        content: msg.content ?? "",
      };
      if (msg.reasoning && msg.reasoning.length > 0) {
        entry.reasoning_content = msg.reasoning;
      }
      if (withTools && msg.toolCalls && msg.toolCalls.length > 0) {
        entry.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.argumentsJson },
          ...(tc.extraContent !== undefined ? { extra_content: tc.extraContent } : {}),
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

function serializeTools(tools: readonly ProviderToolSpec[] | undefined): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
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
  private useMaxCompletionTokens: boolean;
  private omitTemperature: boolean;
  private omitToolChoice = false;
  private mergeSystemIntoUser = false;
  private disableStream = false;
  private effectiveReasoningEffort: ReasoningEffort;
  private omitReasoning = false;
  private omitReasoningEffortKeepTemplate = false;
  private useTemplateKwargsForOff = false;

  constructor(options: OpenAICompatibleOptions) {
    if (!options.baseUrl.trim()) throw new ProviderError("Provider baseUrl is required.");
    if (!options.model.trim()) throw new ProviderError("Provider model is required.");
    this.options = options;
    this.id = options.id ?? "openai-compatible";
    this.model = options.model;
    this.supportsVision = options.supportsVision === true;
    const isReasoningSeries = OPENAI_COMPLETION_TOKENS_MODEL_RE.test(options.model);
    this.useMaxCompletionTokens = isReasoningSeries;
    this.omitTemperature = isReasoningSeries;
    this.effectiveReasoningEffort = options.reasoningEffort ?? "auto";
  }

  async turn(request: ProviderTurnRequest): Promise<ProviderTurnResult> {
    const hadTools = Boolean(request.tools && request.tools.length > 0);
    let transportRetries = 0;
    for (let attempt = 0; attempt < 8; attempt++) {
      const useTools = !this.toolsUnsupported && hadTools;
      try {
        return await this.executeTurn(request, useTools, hadTools && !useTools);
      } catch (error) {
        if (request.signal?.aborted || !(error instanceof ProviderError)) throw error;
        if (retryableTransportError(error, request.signal) && transportRetries < 1) {
          transportRetries++;
          await waitForRetry(350, request.signal);
          continue;
        }
        const status = error.status;
        if (useTools && (status === 400 || status === 404 || status === 422)) {
          if (!this.omitToolChoice && TOOL_CHOICE_UNSUPPORTED_RE.test(error.message)) {
            this.omitToolChoice = true;
            continue;
          }
          if (TOOLS_UNSUPPORTED_RE.test(error.message)) {
            this.toolsUnsupported = true;
            continue;
          }
        }
        if (status === 400 || status === 422) {
          if (
            !this.omitReasoning &&
            this.effectiveReasoningEffort !== "auto" &&
            REASONING_PARAM_UNSUPPORTED_RE.test(error.message)
          ) {
            if (this.effectiveReasoningEffort === "xhigh") {
              this.effectiveReasoningEffort = "high";
              continue;
            }
            if (this.effectiveReasoningEffort === "minimal") {
              this.effectiveReasoningEffort = "low";
              continue;
            }
            if (
              isNvidiaNimUrl(this.options.baseUrl) &&
              this.effectiveReasoningEffort !== "off" &&
              !this.omitReasoningEffortKeepTemplate
            ) {
              this.omitReasoningEffortKeepTemplate = true;
              continue;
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
              continue;
            }
            this.omitReasoning = true;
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
        }
        throw error;
      }
    }
    const useTools = !this.toolsUnsupported && hadTools;
    return await this.executeTurn(request, useTools, hadTools && !useTools);
  }

  private async executeTurn(
    request: ProviderTurnRequest,
    withTools: boolean,
    injectTextFallback: boolean,
  ): Promise<ProviderTurnResult> {
    const { baseUrl, model, apiKey, temperature, maxTokens, headers, timeoutMs } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const url = chatCompletionsUrl(baseUrl);
    const messages = serializeMessages(
      request.messages,
      this.supportsVision,
      withTools,
      injectTextFallback,
      this.mergeSystemIntoUser,
    );
    const tools = withTools ? serializeTools(request.tools) : undefined;
    const body: Record<string, unknown> = {
      model,
      stream: !this.disableStream,
      messages,
      ...(tools ? (this.omitToolChoice ? { tools } : { tools, tool_choice: "auto" }) : {}),
    };
    if (temperature !== undefined && !this.omitTemperature) body.temperature = temperature;
    if (maxTokens !== undefined) {
      body[this.useMaxCompletionTokens ? "max_completion_tokens" : "max_tokens"] = maxTokens;
    }
    if (!this.omitReasoning && this.effectiveReasoningEffort !== "auto") {
      const effort = this.effectiveReasoningEffort;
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

    const requestController = new AbortController();
    const onAbort = () => requestController.abort(request.signal?.reason);
    if (request.signal) {
      if (request.signal.aborted) requestController.abort(request.signal.reason);
      else request.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timeout = timeoutMs
      ? setTimeout(() => requestController.abort(new Error("Provider timeout")), timeoutMs)
      : undefined;

    try {
      const requestHeaders: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...defaultHeadersFor(baseUrl, headers),
      };
      if (apiKey) requestHeaders.authorization = `Bearer ${apiKey}`;

      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify(body),
          signal: requestController.signal,
        });
      } catch (error) {
        if (request.signal?.aborted) return { text: "", toolCalls: [], finishReason: "aborted" };
        const raw = error instanceof Error ? error.message : "network error";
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
          throw new ProviderError(
            "Model yanıtı düşünme aşamasında token sınırına (max_tokens) takıldı; Ayarlar → Sağlayıcılar'dan max_tokens değerini artırın.",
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
            raw += decoder.decode(value, { stream: true });
          }
          raw += decoder.decode();
          return parseJsonResult(raw);
        }

        let buffer = "";
        let rawBody = "";
        let sawDataLine = false;
        let doneSeen = false;

        const consumeLine = (rawLine: string): boolean => {
          const line = rawLine.replace(/\r$/, "");
          if (!line.startsWith("data:")) return false;
          sawDataLine = true;
          const data = line.slice(5).trim();
          if (!data) return false;
          if (data === "[DONE]") {
            doneSeen = true;
            return true;
          }
          let payload: unknown;
          try {
            payload = JSON.parse(data);
          } catch {
            return false;
          }
          const errorText = extractError(payload);
          if (errorText !== null) {
            throw new ProviderError(redactKey(`Provider error: ${errorText}`, apiKey));
          }
          const choices = (payload as StreamPayload).choices;
          const first = Array.isArray(choices) ? choices[0] : undefined;
          if (!first) return false;
          if (typeof first.finish_reason === "string" && first.finish_reason) {
            finishReason = first.finish_reason;
          }
          const delta = first.delta ?? first.message;
          if (delta) {
            const chunk = contentText(delta.content ?? first.text);
            if (chunk) {
              text += chunk;
              request.onTextDelta?.(chunk);
            }
            const rChunk = contentText(delta.reasoning_content ?? delta.reasoning);
            if (rChunk) reasoning += rChunk;
            if (delta.tool_calls) mergeToolCalls(toolAcc, delta.tool_calls);
            if (delta.function_call) mergeLegacyFunctionCall(toolAcc, delta.function_call);
          }
          return false;
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const decoded = decoder.decode(value, { stream: true });
          rawBody += decoded;
          buffer += decoded;
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (consumeLine(line)) return this.finishTurn(text, reasoning, toolAcc, finishReason);
            newline = buffer.indexOf("\n");
          }
        }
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
        if (error instanceof ProviderError) throw error;
        const raw = error instanceof Error ? error.message : "stream error";
        const message = redactKey(raw, apiKey);
        throw new ProviderError(`Provider stream failed: ${message}`, {
          ...(message === raw ? { cause: error } : {}),
        });
      } finally {
        reader.releaseLock();
      }
    } finally {
      if (timeout) clearTimeout(timeout);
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
      throw new ProviderError(
        "Model yanıtı düşünme aşamasında token sınırına (max_tokens) takıldı; Ayarlar → Sağlayıcılar'dan max_tokens değerini artırın.",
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
    let transportRetries = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      let yielded = false;
      try {
        for await (const chunk of this.executeStream(prompt)) {
          yielded = true;
          yield chunk;
        }
        return;
      } catch (error) {
        if (yielded || prompt.signal?.aborted || !(error instanceof ProviderError)) throw error;
        if (retryableTransportError(error, prompt.signal) && transportRetries < 1) {
          transportRetries++;
          await waitForRetry(350, prompt.signal);
          continue;
        }
        if (error.status === 400 || error.status === 422) {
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
    yield* this.executeStream(prompt);
  }

  private async *executeStream(prompt: ProviderPrompt): AsyncIterable<string> {
    const { baseUrl, model, apiKey, temperature, maxTokens, headers, timeoutMs } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const url = chatCompletionsUrl(baseUrl);
    const messages = this.mergeSystemIntoUser
      ? [
          {
            role: "user",
            content: mergeUserContent(prompt.system, buildUserContent(prompt, this.supportsVision)),
          },
        ]
      : [
          { role: "system", content: prompt.system },
          { role: "user", content: buildUserContent(prompt, this.supportsVision) },
        ];
    const body: Record<string, unknown> = {
      model,
      stream: !this.disableStream,
      messages,
    };
    if (temperature !== undefined && !this.omitTemperature) body.temperature = temperature;
    if (maxTokens !== undefined) {
      body[this.useMaxCompletionTokens ? "max_completion_tokens" : "max_tokens"] = maxTokens;
    }
    if (!this.omitReasoning && this.effectiveReasoningEffort !== "auto") {
      const effort = this.effectiveReasoningEffort;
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

    const requestController = new AbortController();
    const onAbort = () => requestController.abort(prompt.signal?.reason);
    if (prompt.signal) {
      if (prompt.signal.aborted) requestController.abort(prompt.signal.reason);
      else prompt.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timeout = timeoutMs
      ? setTimeout(() => requestController.abort(new Error("Provider timeout")), timeoutMs)
      : undefined;

    try {
      const requestHeaders: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...defaultHeadersFor(baseUrl, headers),
      };
      if (apiKey) requestHeaders.authorization = `Bearer ${apiKey}`;

      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers: requestHeaders,
          body: JSON.stringify(body),
          signal: requestController.signal,
        });
      } catch (error) {
        if (prompt.signal?.aborted) return;
        const raw = error instanceof Error ? error.message : "network error";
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
        if (!text) throw new ProviderError("Provider returned an empty response.");
        return text;
      };

      const reader = response.body.getReader();
      const decoder = new TextDecoder();

      try {
        // A provider that ignores `stream: true` answers with a single JSON
        // document instead of SSE. Handle it instead of silently yielding
        // nothing and ending the session with "stream ended without done".
        if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
          let raw = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            raw += decoder.decode(value, { stream: true });
          }
          raw += decoder.decode();
          yield parseJsonBody(raw);
          return;
        }

        let buffer = "";
        let rawBody = "";
        let sawDataLine = false;
        let doneSeen = false;

        const parseLine = (rawLine: string): { text?: string; done?: boolean; error?: string } => {
          const line = rawLine.replace(/\r$/, "");
          if (!line.startsWith("data:")) return {};
          const data = line.slice(5).trim();
          if (!data) return {};
          if (data === "[DONE]") return { done: true };
          try {
            const payload: unknown = JSON.parse(data);
            const errorText = extractError(payload);
            if (errorText !== null) return { error: errorText };
            return { text: extractText(payload) };
          } catch {
            return {};
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const decoded = decoder.decode(value, { stream: true });
          rawBody += decoded;
          buffer += decoded;
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.startsWith("data:")) sawDataLine = true;
            const parsed = parseLine(line);
            if (parsed.error) {
              throw new ProviderError(redactKey(`Provider error: ${parsed.error}`, apiKey));
            }
            if (parsed.done) {
              doneSeen = true;
              return;
            }
            if (parsed.text) yield parsed.text;
            newline = buffer.indexOf("\n");
          }
        }
        const tail = decoder.decode();
        rawBody += tail;
        buffer += tail;
        if (buffer.trim()) {
          if (buffer.startsWith("data:")) sawDataLine = true;
          const parsed = parseLine(buffer);
          if (parsed.error) {
            throw new ProviderError(redactKey(`Provider error: ${parsed.error}`, apiKey));
          }
          if (parsed.done) doneSeen = true;
          else if (parsed.text) yield parsed.text;
        }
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
        if (error instanceof ProviderError) throw error;
        const raw = error instanceof Error ? error.message : "stream error";
        const message = redactKey(raw, apiKey);
        throw new ProviderError(`Provider stream failed: ${message}`, {
          ...(message === raw ? { cause: error } : {}),
        });
      } finally {
        reader.releaseLock();
      }
    } finally {
      if (timeout) clearTimeout(timeout);
      prompt.signal?.removeEventListener("abort", onAbort);
    }
  }
}
