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

interface StreamDelta {
  content?: unknown;
  reasoning_content?: unknown;
  reasoning?: unknown;
  tool_calls?: unknown;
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

const TOOLS_UNSUPPORTED_RE =
  /(tools?|function.?call|tool_choice|tool.?use).*(not supported|unsupported|unknown field|unrecognized|not allowed|does not support|invalid parameter)|(not supported|unsupported|does not support).*(tools?|function.?call|tool_choice|tool.?use)/i;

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
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      out.push({ role: "system", content: msg.content ?? "" });
      continue;
    }
    if (msg.role === "user") {
      const usable = serializeImages(msg.images, supportsVision);
      if (usable.length === 0) {
        out.push({ role: "user", content: msg.content ?? "" });
      } else {
        out.push({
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
      const entry: Record<string, unknown> = {
        role: "assistant",
        content: msg.content ?? (msg.toolCalls && msg.toolCalls.length > 0 ? null : ""),
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        entry.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.argumentsJson },
          ...(tc.extraContent !== undefined ? { extra_content: tc.extraContent } : {}),
        }));
      }
      out.push(entry);
      continue;
    }
    if (msg.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId ?? "",
        content: msg.content ?? "",
      });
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

  constructor(options: OpenAICompatibleOptions) {
    if (!options.baseUrl.trim()) throw new ProviderError("Provider baseUrl is required.");
    if (!options.model.trim()) throw new ProviderError("Provider model is required.");
    this.options = options;
    this.id = options.id ?? "openai-compatible";
    this.model = options.model;
    this.supportsVision = options.supportsVision === true;
  }

  async turn(request: ProviderTurnRequest): Promise<ProviderTurnResult> {
    const useTools = !this.toolsUnsupported && Boolean(request.tools && request.tools.length > 0);
    try {
      return await this.executeTurn(request, useTools);
    } catch (error) {
      if (
        useTools &&
        !request.signal?.aborted &&
        error instanceof ProviderError &&
        (error.status === 400 || error.status === 422) &&
        TOOLS_UNSUPPORTED_RE.test(error.message)
      ) {
        this.toolsUnsupported = true;
        return await this.executeTurn(request, false);
      }
      throw error;
    }
  }

  private async executeTurn(
    request: ProviderTurnRequest,
    withTools: boolean,
  ): Promise<ProviderTurnResult> {
    const { baseUrl, model, apiKey, temperature, maxTokens, headers, timeoutMs } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const url = chatCompletionsUrl(baseUrl);
    const messages = serializeMessages(request.messages, this.supportsVision);
    const tools = withTools ? serializeTools(request.tools) : undefined;
    const body: Record<string, unknown> = {
      model,
      stream: true,
      messages,
      ...(tools ? { tools, tool_choice: "auto" } : {}),
    };
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;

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
        ...headers,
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
        const outText = contentText(msg?.content ?? first?.text);
        const outReasoning = contentText(msg?.reasoning_content ?? msg?.reasoning);
        if (msg?.tool_calls) mergeToolCalls(toolAcc, msg.tool_calls);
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
    const toolCalls = finalizeToolCalls(toolAcc);
    if (!text && toolCalls.length === 0 && finishReason === "length") {
      throw new ProviderError(
        "Model yanıtı düşünme aşamasında token sınırına (max_tokens) takıldı; Ayarlar → Sağlayıcılar'dan max_tokens değerini artırın.",
      );
    }
    return {
      text,
      ...(reasoning ? { reasoning } : {}),
      toolCalls,
      finishReason,
    };
  }

  async *stream(prompt: ProviderPrompt): AsyncIterable<string> {
    const { baseUrl, model, apiKey, temperature, maxTokens, headers, timeoutMs } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const url = chatCompletionsUrl(baseUrl);
    const body: Record<string, unknown> = {
      model,
      stream: true,
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: buildUserContent(prompt, this.supportsVision) },
      ],
    };
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;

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
        ...headers,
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
