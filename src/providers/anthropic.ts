import type { ReasoningEffort } from "../config/schema.ts";
import {
  mergeIdentityHeaders,
  resolveClientIdentity,
  type ClientIdentitySession,
} from "./client-identity.ts";
import {
  describeNetworkError,
  resolveAnthropicMessagesUrl,
  resolveAnthropicModelsUrl,
} from "./http.ts";
import { ANTHROPIC_THINKING_BUDGETS } from "./reasoning.ts";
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

export interface AnthropicProviderOptions {
  id?: string;
  preset?: string;
  clientIdentity?: string;
  baseUrl?: string;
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

const ANTHROPIC_THINKING_UNSUPPORTED_RE =
  /(thinking|budget_tokens).*(not supported|unsupported|unknown|unrecognized|invalid|not allowed|does not support)|(not supported|unsupported|invalid).*(thinking|budget_tokens)/i;

const ANTHROPIC_VISION_REJECTED_RE =
  /(?:image|images|vision|visual|multimodal|media_type|base64)[\s\S]{0,120}?(?:not support(?:ed)?|unsupported|not allowed|invalid|unable|cannot|can't|only supports? text|text[- ]only)|(?:not support(?:ed)?|unsupported|not allowed|invalid)[\s\S]{0,80}?(?:image|images|vision|media_type)/i;

const ANTHROPIC_RETRYABLE_STATUSES = new Set([429, 502, 503, 504, 529]);

const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
const ANTHROPIC_VERSION = "2023-06-01";
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export function anthropicMessagesUrl(baseUrl: string): string {
  return resolveAnthropicMessagesUrl(baseUrl);
}

export function anthropicModelsUrl(baseUrl: string): string {
  return resolveAnthropicModelsUrl(baseUrl);
}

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

function redactKey(text: string, apiKey: string | undefined): string {
  if (!apiKey) return text;
  return text.split(apiKey).join("[redacted]");
}

function usableImages(images: ProviderImage[] | undefined, supportsVision: boolean): ProviderImage[] {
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

function convertMessages(
  input: readonly ProviderMessage[],
  supportsVision: boolean,
): { system: string; messages: Array<Record<string, unknown>> } {
  const systemParts: string[] = [];
  const raw: Array<{ role: "user" | "assistant"; blocks: Array<Record<string, unknown>> }> = [];

  for (const msg of input) {
    if (msg.role === "system") {
      if (msg.content && msg.content.trim()) systemParts.push(msg.content);
      continue;
    }
    if (msg.role === "user") {
      const blocks: Array<Record<string, unknown>> = [];
      for (const image of usableImages(msg.images, supportsVision)) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: image.mimeType,
            data: image.dataBase64,
          },
        });
      }
      if (msg.content && msg.content.length > 0) {
        blocks.push({ type: "text", text: msg.content });
      }
      if (blocks.length === 0) blocks.push({ type: "text", text: "Continue." });
      raw.push({ role: "user", blocks });
      continue;
    }
    if (msg.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      if (msg.content && msg.content.length > 0) {
        blocks.push({ type: "text", text: msg.content });
      }
      if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
          let parsedInput: unknown = {};
          try {
            parsedInput = call.argumentsJson ? JSON.parse(call.argumentsJson) : {};
          } catch {
            parsedInput = {};
          }
          blocks.push({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: typeof parsedInput === "object" && parsedInput !== null ? parsedInput : {},
          });
        }
      }
      if (blocks.length > 0) raw.push({ role: "assistant", blocks });
      continue;
    }
    if (msg.role === "tool") {
      raw.push({
        role: "user",
        blocks: [
          {
            type: "tool_result",
            tool_use_id: msg.toolCallId ?? "",
            content: msg.content && msg.content.length > 0 ? msg.content : "Executed.",
          },
        ],
      });
    }
  }

  // Anthropic requires strictly alternating user/assistant turns; merge consecutive same-role items.
  const merged: Array<Record<string, unknown>> = [];
  for (const item of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === item.role && Array.isArray(prev.content)) {
      prev.content.push(...item.blocks);
    } else {
      merged.push({ role: item.role, content: item.blocks });
    }
  }
  // Anthropic requires the conversation to begin with a user message.
  if (merged.length > 0 && merged[0]?.role !== "user") {
    merged.unshift({ role: "user", content: [{ type: "text", text: "Continue." }] });
  }
  return { system: systemParts.join("\n\n"), messages: merged };
}

function convertTools(tools: readonly ProviderToolSpec[] | undefined): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
}

function extractAnthropicError(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const err = (payload as { error?: unknown }).error;
  if (!err) return null;
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg;
  }
  return null;
}

export class AnthropicProvider implements PlannerProvider {
  readonly id: string;
  readonly model: string;
  readonly supportsVision: boolean;
  private readonly options: AnthropicProviderOptions;
  private readonly clientIdentity: ClientIdentitySession | null;
  private thinkingUnsupported = false;
  private stripVision = false;

  constructor(options: AnthropicProviderOptions) {
    if (!options.model.trim()) throw new ProviderError("Anthropic model is required.");
    this.options = options;
    this.id = options.id ?? "anthropic";
    this.model = options.model;
    this.clientIdentity = resolveClientIdentity({
      providerId: options.id,
      preset: options.preset,
      baseUrl: options.baseUrl ?? DEFAULT_ANTHROPIC_BASE_URL,
      apiFormat: "anthropic",
      model: options.model,
      override: options.clientIdentity,
    });
    this.supportsVision = options.supportsVision !== false;
  }

  private get effectiveVision(): boolean {
    return this.supportsVision && !this.stripVision;
  }

  async *stream(prompt: ProviderPrompt): AsyncIterable<string> {
    const result = await this.turn({
      messages: [
        { role: "system", content: prompt.system },
        {
          role: "user",
          content: prompt.user,
          ...(prompt.images ? { images: prompt.images } : {}),
        },
      ],
      ...(prompt.signal ? { signal: prompt.signal } : {}),
    });
    if (result.text) yield result.text;
  }

  async turn(request: ProviderTurnRequest): Promise<ProviderTurnResult> {
    const effort = this.options.reasoningEffort ?? "auto";
    const hadImages = request.messages.some(
      (msg) => Array.isArray(msg.images) && msg.images.length > 0,
    );
    let transportRetries = 0;
    let httpRetries = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      const useThinking =
        effort !== "auto" && effort !== "off" && !this.thinkingUnsupported;
      try {
        return await this.executeTurn(request, useThinking);
      } catch (error) {
        if (request.signal?.aborted || !(error instanceof ProviderError)) throw error;
        if (
          error.transport &&
          !/timeout/i.test(error.message) &&
          transportRetries < 1
        ) {
          transportRetries++;
          await waitForRetry(350, request.signal);
          continue;
        }
        if (
          !error.transport &&
          error.status !== undefined &&
          ANTHROPIC_RETRYABLE_STATUSES.has(error.status) &&
          httpRetries < 1
        ) {
          httpRetries++;
          await waitForRetry(350, request.signal);
          continue;
        }
        if (
          hadImages &&
          this.effectiveVision &&
          (error.status === 415 ||
            ((error.status === 400 || error.status === 422) &&
              ANTHROPIC_VISION_REJECTED_RE.test(error.message)))
        ) {
          this.stripVision = true;
          continue;
        }
        if (
          useThinking &&
          (error.status === 400 || error.status === 422) &&
          ANTHROPIC_THINKING_UNSUPPORTED_RE.test(error.message)
        ) {
          this.thinkingUnsupported = true;
          continue;
        }
        throw error;
      }
    }
    return await this.executeTurn(request, false);
  }

  private async executeTurn(
    request: ProviderTurnRequest,
    useThinking: boolean,
  ): Promise<ProviderTurnResult> {
    const {
      baseUrl = DEFAULT_ANTHROPIC_BASE_URL,
      model,
      apiKey,
      temperature,
      maxTokens = 4096,
      reasoningEffort = "auto",
      headers,
      timeoutMs,
    } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const url = anthropicMessagesUrl(baseUrl);
    const converted = convertMessages(request.messages, this.effectiveVision);
    const tools = convertTools(request.tools);

    const budgetTokens =
      useThinking && reasoningEffort !== "auto" && reasoningEffort !== "off"
        ? ANTHROPIC_THINKING_BUDGETS[reasoningEffort]
        : undefined;
    const body: Record<string, unknown> = {
      model,
      max_tokens: budgetTokens !== undefined ? Math.max(maxTokens, budgetTokens + 1024) : maxTokens,
      stream: true,
      messages: converted.messages,
      ...(converted.system ? { system: converted.system } : {}),
      ...(tools ? { tools } : {}),
      ...(budgetTokens !== undefined
        ? { thinking: { type: "enabled", budget_tokens: budgetTokens } }
        : {}),
    };
    if (budgetTokens === undefined && temperature !== undefined) {
      body.temperature = temperature;
    }

    const requestController = new AbortController();
    const onAbort = () => requestController.abort(request.signal?.reason);
    if (request.signal) {
      if (request.signal.aborted) requestController.abort(request.signal.reason);
      else request.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timeout = timeoutMs
      ? setTimeout(() => requestController.abort(new Error("Anthropic timeout")), timeoutMs)
      : undefined;

    try {
      const identityHeaders = this.clientIdentity ? this.clientIdentity.headers({ model }) : {};
      const requestHeaders: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...mergeIdentityHeaders(
          mergeIdentityHeaders(identityHeaders, { "anthropic-version": ANTHROPIC_VERSION }),
          headers,
        ),
      };
      const effectiveKey = this.clientIdentity
        ? this.clientIdentity.resolveApiKey(apiKey, model)
        : apiKey;
      if (effectiveKey) requestHeaders["x-api-key"] = effectiveKey;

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
        const raw = describeNetworkError(error, "network error");
        const message = redactKey(raw, apiKey);
        throw new ProviderError(`Anthropic request failed: ${message}`, {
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
          const inner = extractAnthropicError(detail ? JSON.parse(detail) : null);
          if (inner) detail = inner;
        } catch {
          // Keep raw text.
        }
        throw new ProviderError(
          redactKey(`Anthropic returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`, apiKey),
          { status: response.status },
        );
      }
      if (!response.body) throw new ProviderError("Anthropic returned an empty stream.");

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();

      try {
        if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
          let raw = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            raw += decoder.decode(value, { stream: true });
          }
          raw += decoder.decode();
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            throw new ProviderError("Anthropic returned an unreadable response.");
          }
          const err = extractAnthropicError(payload);
          if (err) throw new ProviderError(redactKey(`Anthropic error: ${err}`, apiKey));
          const blocks = Array.isArray(payload.content) ? payload.content : [];
          let text = "";
          let reasoning = "";
          const toolCalls: ProviderToolCall[] = [];
          for (const block of blocks) {
            if (typeof block !== "object" || block === null) continue;
            const b = block as Record<string, unknown>;
            if (b.type === "text" && typeof b.text === "string") text += b.text;
            else if (b.type === "thinking" && typeof b.thinking === "string") reasoning += b.thinking;
            else if (b.type === "tool_use" && typeof b.name === "string") {
              toolCalls.push({
                id: typeof b.id === "string" && b.id ? b.id : `tool_${toolCalls.length + 1}`,
                name: b.name,
                argumentsJson: JSON.stringify(b.input ?? {}),
              });
            }
          }
          if (text) request.onTextDelta?.(text);
          const stopReason = typeof payload.stop_reason === "string" ? payload.stop_reason : null;
          return {
            text,
            ...(reasoning ? { reasoning } : {}),
            toolCalls,
            finishReason: stopReason,
          };
        }

        let buffer = "";
        let text = "";
        let reasoning = "";
        let finishReason: string | null = null;
        const toolSlots = new Map<number, { id: string; name: string; json: string }>();

        const handleData = (rawData: string): void => {
          const data = rawData.trim();
          if (!data || data === "[DONE]") return;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (payload.type === "error") {
            const err = extractAnthropicError(payload) ?? "Anthropic stream error.";
            throw new ProviderError(redactKey(`Anthropic error: ${err}`, apiKey));
          }
          if (payload.type === "content_block_start") {
            const index = typeof payload.index === "number" ? payload.index : -1;
            const block = payload.content_block as Record<string, unknown> | undefined;
            if (index >= 0 && block && block.type === "tool_use") {
              toolSlots.set(index, {
                id: typeof block.id === "string" ? block.id : `tool_${index + 1}`,
                name: typeof block.name === "string" ? block.name : "",
                json: "",
              });
            }
            return;
          }
          if (payload.type === "content_block_delta") {
            const index = typeof payload.index === "number" ? payload.index : -1;
            const delta = payload.delta as Record<string, unknown> | undefined;
            if (!delta) return;
            if (delta.type === "text_delta" && typeof delta.text === "string") {
              text += delta.text;
              request.onTextDelta?.(delta.text);
            } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
              reasoning += delta.thinking;
            } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
              const slot = toolSlots.get(index);
              if (slot) slot.json += delta.partial_json;
            }
            return;
          }
          if (payload.type === "message_delta") {
            const delta = payload.delta as Record<string, unknown> | undefined;
            if (typeof delta?.stop_reason === "string") finishReason = delta.stop_reason;
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const line = buffer.slice(0, newline).replace(/\r$/, "");
            buffer = buffer.slice(newline + 1);
            if (line.startsWith("data:")) handleData(line.slice(5));
            newline = buffer.indexOf("\n");
          }
        }
        buffer += decoder.decode();
        if (buffer.trim().startsWith("data:")) handleData(buffer.trim().slice(5));

        const toolCalls: ProviderToolCall[] = [];
        for (const index of [...toolSlots.keys()].sort((a, b) => a - b)) {
          const slot = toolSlots.get(index);
          if (!slot || !slot.name) continue;
          toolCalls.push({
            id: slot.id,
            name: slot.name,
            argumentsJson: slot.json || "{}",
          });
        }
        return {
          text,
          ...(reasoning ? { reasoning } : {}),
          toolCalls,
          finishReason,
        };
      } catch (error) {
        if (request.signal?.aborted) return { text: "", toolCalls: [], finishReason: "aborted" };
        if (error instanceof ProviderError) throw error;
        const raw = error instanceof Error ? error.message : "stream error";
        throw new ProviderError(`Anthropic stream failed: ${redactKey(raw, apiKey)}`);
      } finally {
        reader.releaseLock();
      }
    } finally {
      if (timeout) clearTimeout(timeout);
      request.signal?.removeEventListener("abort", onAbort);
    }
  }
}
