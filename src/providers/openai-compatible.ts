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
  content?: string;
}

interface StreamChoice {
  delta?: StreamDelta;
  message?: StreamDelta;
}

interface StreamPayload {
  choices?: StreamChoice[];
}

function extractText(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) return "";
  const choices = (payload as StreamPayload).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0];
  if (!first) return "";
  const content = first.delta?.content ?? first.message?.content;
  return typeof content === "string" ? content : "";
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
    const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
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

      if (!response.ok) {
        let detail = "";
        try {
          detail = (await response.text()).slice(0, 500);
        } catch {
          detail = "";
        }
        throw new ProviderError(
          redactKey(`Provider returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`, apiKey),
          { status: response.status },
        );
      }
      if (!response.body) {
        throw new ProviderError("Provider returned an empty stream.");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const parseLine = (rawLine: string): { text?: string; done?: boolean } => {
        const line = rawLine.replace(/\r$/, "");
        if (!line.startsWith("data:")) return {};
        const data = line.slice(5).trim();
        if (!data) return {};
        if (data === "[DONE]") return { done: true };
        try {
          return { text: extractText(JSON.parse(data)) };
        } catch {
          return {};
        }
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            const parsed = parseLine(line);
            if (parsed.done) return;
            if (parsed.text) yield parsed.text;
            newline = buffer.indexOf("\n");
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          const parsed = parseLine(buffer);
          if (!parsed.done && parsed.text) yield parsed.text;
        }
      } catch (error) {
        if (prompt.signal?.aborted) return;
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
