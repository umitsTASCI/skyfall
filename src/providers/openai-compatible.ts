import { ProviderError, type PlannerProvider, type ProviderPrompt } from "./types.ts";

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

interface StreamDelta {
  content?: unknown;
  reasoning_content?: unknown;
}

interface StreamChoice {
  delta?: StreamDelta;
  message?: StreamDelta;
  text?: unknown;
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

export class OpenAICompatibleProvider implements PlannerProvider {
  readonly id: string;
  readonly model: string;
  readonly supportsVision: boolean;
  private readonly options: OpenAICompatibleOptions;

  constructor(options: OpenAICompatibleOptions) {
    if (!options.baseUrl.trim()) throw new ProviderError("Provider baseUrl is required.");
    if (!options.model.trim()) throw new ProviderError("Provider model is required.");
    this.options = options;
    this.id = options.id ?? "openai-compatible";
    this.model = options.model;
    this.supportsVision = options.supportsVision === true;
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
