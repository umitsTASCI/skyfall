import {
  findOpenCodeBinary,
  requestOpenCodeServiceHttp,
  runOpenCodeCli,
  type OpenCodeHttpRunner,
  type OpenCodeRunner,
} from "./opencode-cli.ts";
import type { ProviderProfile, ReasoningEffort } from "../config/schema.ts";
import { TEXT_ACTION_FALLBACK_INSTRUCTIONS } from "./prompt.ts";
import {
  ProviderError,
  type PlannerProvider,
  type ProviderImage,
  type ProviderPrompt,
  type ProviderTurnRequest,
  type ProviderTurnResult,
} from "./types.ts";

// OpenCode addresses providers by their own ids; the built-in opencode-zen
// profile is the direct HTTP preset, whose gateway equivalent is `opencode`.
export function gatewayProviderId(profileId: string, profile: Pick<ProviderProfile, "preset">): string {
  if (profile.preset === "opencode-zen") return "opencode";
  return profileId;
}

// Gateway planner transport: routes planner calls through the locally
// installed OpenCode CLI (`opencode api ...`). OpenCode owns its own provider
// credentials for this transport; Skyfall never reads them. Text-only turns
// use the experimental generate/text endpoint and fall back to a private
// deny-by-default session. Vision turns always create a short-lived private
// session with the same deny-by-default policy, attach policy-approved frames
// as data URLs, poll the assistant message and delete the session afterwards.

export interface GatewayProviderOptions {
  id: string;
  model: string;
  supportsVision?: boolean;
  /** Overrides binary lookup in tests. */
  binary?: string | null;
  runner?: OpenCodeRunner;
  /** Sends large request bodies (vision frames) over loopback HTTP, never argv. */
  httpRunner?: OpenCodeHttpRunner;
  /** Budget for one complete gateway turn (prompt → final answer). */
  timeoutMs?: number;
  /** Budget for a single CLI invocation. */
  callTimeoutMs?: number;
  pollIntervalMs?: number;
  maxTokens?: number;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

// Cloud vision turns routinely take 20–40 s; keep a generous default budget so
// the planner does not abort mid-generation while the model is still working.
const DEFAULT_TURN_TIMEOUT_MS = 90000;
const DEFAULT_CALL_TIMEOUT_MS = 20000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DELETE_TIMEOUT_MS = 4000;
// Windows caps a process command line near 32K characters; keep CLI bodies
// well below that and send larger payloads (base64 frames) over loopback HTTP.
const MAX_CLI_BODY_CHARS = 8000;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
// OpenCode's free tier rejects a session whose policy is only deny-all with a
// misleading 429. Keep deny-by-default but allow read on a path that cannot
// exist on Windows, so the policy admits no real files while sessions run.
const GATEWAY_SESSION_PERMISSIONS = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "Z:\\__skyfall_no_files__\\*", effect: "allow" },
] as const;

interface RawAssistantMessage {
  type?: unknown;
  finish?: unknown;
  error?: unknown;
  content?: unknown;
  time?: { completed?: unknown };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function errorFromFailure(
  method: string,
  path: string,
  result: { stdout: string; stderr: string; exitCode: number | null },
): ProviderError {
  const statusMatch = /HTTP (\d{3})/.exec(result.stderr);
  const status = statusMatch ? Number(statusMatch[1]) : undefined;
  let detail = "";
  try {
    const parsed = JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()) as {
      message?: unknown;
      data?: { message?: unknown };
      error?: { message?: unknown };
    };
    const candidate =
      parsed.message ??
      parsed.data?.message ??
      (typeof parsed.error === "object" && parsed.error !== null
        ? parsed.error.message
        : undefined);
    if (typeof candidate === "string") detail = candidate;
  } catch {
    detail = "";
  }
  if (!detail) detail = result.stderr.trim() || result.stdout.trim();
  detail = detail.replace(/\s+/g, " ").slice(0, 400);
  const label = detail || (status ? `HTTP ${status}` : `çıkış kodu ${result.exitCode ?? "yok"}`);
  return new ProviderError(
    `OpenCode ağ geçidi (${method} ${path}): ${label}`,
    status === undefined ? {} : { status },
  );
}

function coerceImageList(images: ProviderImage[] | undefined, supportsVision: boolean): ProviderImage[] {
  if (!supportsVision || !Array.isArray(images)) return [];
  return images.filter(
    (image) =>
      image &&
      typeof image.dataBase64 === "string" &&
      image.dataBase64.length > 0 &&
      image.dataBase64.length <= 20 * 1024 * 1024 &&
      typeof image.mimeType === "string" &&
      ALLOWED_IMAGE_TYPES.has(image.mimeType),
  );
}

function extensionFor(mimeType: string): string {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "png";
}

function assistantText(message: RawAssistantMessage): string {
  if (!Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const raw of message.content) {
    if (typeof raw !== "object" || raw === null) continue;
    const part = raw as { type?: unknown; text?: unknown };
    if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("");
}

function rawErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const data = (error as { data?: { message?: unknown }; message?: unknown }).data;
    if (data && typeof data.message === "string") return data.message;
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return "Bilinmeyen ağ geçidi hatası";
}

function isFinished(message: RawAssistantMessage): boolean {
  if (typeof message.finish === "string" && message.finish.length > 0) return true;
  const completed = message.time?.completed;
  return typeof completed === "number" || typeof completed === "string";
}

export class GatewayPlannerProvider implements PlannerProvider {
  readonly id: string;
  readonly model: string;
  readonly supportsVision: boolean;
  private readonly options: GatewayProviderOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: GatewayProviderOptions) {
    if (!options.model.trim()) throw new ProviderError("Provider model is required.");
    this.options = options;
    this.id = options.id;
    this.model = options.model;
    this.supportsVision = options.supportsVision === true;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? abortableSleep;
  }

  async *stream(prompt: ProviderPrompt): AsyncIterable<string> {
    if (prompt.signal?.aborted) return;
    const binary = this.options.binary === undefined ? findOpenCodeBinary() : this.options.binary;
    if (!binary) {
      throw new ProviderError(
        "OpenCode CLI bulunamadı; ağ geçidi aktarımı için OpenCode kurulu olmalı.",
      );
    }
    const images = coerceImageList(prompt.images, this.supportsVision);
    if (images.length > 0) {
      yield* this.streamSession(binary, prompt, images);
      return;
    }
    try {
      yield* this.streamGeneratedText(binary, prompt);
    } catch (error) {
      if (prompt.signal?.aborted) return;
      // Older or restricted OpenCode servers may not expose the experimental
      // text endpoint; the regular permission-denied session is the fallback.
      if (error instanceof ProviderError && error.status === 401) throw error;
      yield* this.streamSession(binary, prompt, []);
    }
  }

  private async api<T>(
    binary: string,
    method: string,
    path: string,
    body: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const timeout = Math.max(250, Math.round(timeoutMs));
    const bodyText = body === undefined ? undefined : JSON.stringify(body);
    let result;
    if (bodyText !== undefined && bodyText.length > MAX_CLI_BODY_CHARS) {
      const httpRunner = this.options.httpRunner ?? requestOpenCodeServiceHttp;
      result = await httpRunner(
        { method, path, body },
        { timeoutMs: timeout, ...(signal ? { signal } : {}) },
      );
    } else {
      const args = ["api", method, path];
      if (bodyText !== undefined) args.push("--data", bodyText);
      const runner = this.options.runner ?? runOpenCodeCli;
      result = await runner(binary, args, {
        timeoutMs: timeout,
        ...(signal ? { signal } : {}),
      });
    }
    if (result.exitCode !== 0) {
      throw errorFromFailure(method, path, result);
    }
    const text = result.stdout.replace(/^\uFEFF/, "").trim();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ProviderError(`OpenCode ağ geçidi (${method} ${path}) geçersiz JSON döndürdü.`);
    }
  }

  private async *streamGeneratedText(
    binary: string,
    prompt: ProviderPrompt,
  ): AsyncIterable<string> {
    const callTimeout = this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    const payload = await this.api<{ data?: { text?: unknown } }>(
      binary,
      "POST",
      "/api/experimental/generate/text",
      {
        prompt: `${prompt.system}\n\n${prompt.user}`,
        model: { providerID: this.id, id: this.model },
      },
      callTimeout,
      prompt.signal,
    );
    if (prompt.signal?.aborted) return;
    const text = payload?.data?.text;
    if (typeof text !== "string" || text.length === 0) {
      throw new ProviderError("OpenCode ağ geçidi boş metin yanıtı döndürdü.");
    }
    yield* chunkText(text);
  }

  private async *streamSession(
    binary: string,
    prompt: ProviderPrompt,
    images: ProviderImage[],
  ): AsyncIterable<string> {
    const startedAt = this.now();
    const turnBudget = Math.max(1000, this.options.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS);
    const callTimeout = this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    const pollInterval = Math.max(20, this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    const deadline = startedAt + turnBudget;
    const remaining = (): number => Math.max(250, Math.min(callTimeout, deadline - this.now()));
    const outOfTime = (): boolean => this.now() >= deadline;

    const created = await this.api<{ data?: { id?: unknown } }>(
      binary,
      "POST",
      "/api/session",
      {
        title: "Skyfall gateway turn",
        permissions: GATEWAY_SESSION_PERMISSIONS,
        model: { providerID: this.id, id: this.model },
      },
      remaining(),
      prompt.signal,
    );
    if (prompt.signal?.aborted) return;
    const sessionId = created?.data?.id;
    if (typeof sessionId !== "string" || !sessionId.startsWith("ses")) {
      throw new ProviderError("OpenCode ağ geçidi oturum kimliği döndürmedi.");
    }
    const sessionPath = `/api/session/${encodeURIComponent(sessionId)}`;
    try {
      const promptText = `${prompt.system}\n\n${prompt.user}`;
      const body: Record<string, unknown> = { text: promptText };
      if (images.length > 0) {
        body.files = images.map((image, index) => ({
          uri: `data:${image.mimeType};base64,${image.dataBase64}`,
          name: `skyfall-frame-${index + 1}.${extensionFor(image.mimeType)}`,
        }));
      }
      await this.api<unknown>(
        binary,
        "POST",
        `${sessionPath}/prompt`,
        body,
        remaining(),
        prompt.signal,
      );

      let emitted = "";
      let finalAssistant: RawAssistantMessage | null = null;
      while (!prompt.signal?.aborted) {
        if (outOfTime()) {
          throw new ProviderError("OpenCode ağ geçidi yanıtı zaman aşımına uğradı.");
        }
        const messages = await this.api<{ data?: unknown }>(
          binary,
          "GET",
          `${sessionPath}/message`,
          undefined,
          remaining(),
          prompt.signal,
        );
        if (prompt.signal?.aborted) return;
        const data = Array.isArray(messages?.data) ? messages.data : [];
        const errorEntry = data.find(
          (entry) => typeof entry === "object" && entry !== null && (entry as RawAssistantMessage).type === "error",
        ) as RawAssistantMessage | undefined;
        if (errorEntry) {
          throw new ProviderError(`OpenCode ağ geçidi hatası: ${rawErrorMessage(errorEntry.error)}`);
        }
        let assistant: RawAssistantMessage | null = null;
        for (let index = data.length - 1; index >= 0; index--) {
          const entry = data[index];
          if (typeof entry === "object" && entry !== null && (entry as RawAssistantMessage).type === "assistant") {
            assistant = entry as RawAssistantMessage;
            break;
          }
        }
        if (assistant) {
          finalAssistant = assistant;
          if (assistant.error !== undefined && assistant.error !== null) {
            throw new ProviderError(`OpenCode ağ geçidi hatası: ${rawErrorMessage(assistant.error)}`);
          }
          const text = assistantText(assistant);
          if (text.startsWith(emitted) && text.length > emitted.length) {
            const delta = text.slice(emitted.length);
            emitted = text;
            yield* chunkText(delta);
          }
          if (isFinished(assistant)) break;
        }
        await this.sleep(Math.min(pollInterval, Math.max(10, deadline - this.now())), prompt.signal);
      }
      if (!prompt.signal?.aborted && emitted.length === 0) {
        if (finalAssistant && typeof finalAssistant.finish === "string" && finalAssistant.finish !== "stop") {
          throw new ProviderError(`OpenCode ağ geçidi yanıtı tamamlanamadı (${finalAssistant.finish}).`);
        }
        if (!finalAssistant) {
          throw new ProviderError("OpenCode ağ geçidi yanıt tamamlanmadan sona erdi.");
        }
      }
    } finally {
      // Always clean up the private session; cleanup is not tied to the run
      // signal so cancellation and timeouts cannot leak sessions.
      try {
        await this.api<unknown>(binary, "DELETE", sessionPath, undefined, DELETE_TIMEOUT_MS);
      } catch {
        // Best-effort cleanup; the turn result/error is already determined.
      }
    }
  }
}

function* chunkText(text: string): Iterable<string> {
  const size = 48;
  for (let index = 0; index < text.length; index += size) {
    yield text.slice(index, index + size);
  }
}

// Auto transport: tries the provider's direct OpenAI-compatible endpoint with
// the user's API key first; when the request never reaches an HTTP response
// (DNS, connect, TLS, socket or timeout), the same turn is routed through the
// OpenCode gateway so keyless/unreachable endpoints stay usable. HTTP errors
// from the provider (auth, media rejection, rate limit, server error) are
// surfaced immediately: the gateway reaches the same model, hides the real
// status and turns a fast failure into a slow, misleading detour. Once output
// has been emitted a failure is surfaced instead of replaying the turn.
export function shouldFallbackToGateway(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (error instanceof ProviderError) {
    return error.transport;
  }
  return true;
}

const MISSING_GATEWAY_CLI_RE = /OpenCode CLI bulunamadı/i;

export class AutoTransportPlannerProvider implements PlannerProvider {
  readonly id: string;
  readonly model: string;
  readonly supportsVision: boolean;
  private readonly primary: PlannerProvider;
  private readonly fallback: () => PlannerProvider;
  private readonly hasGateway: (() => boolean) | undefined;

  constructor(
    primary: PlannerProvider,
    fallback: () => PlannerProvider,
    options?: { hasGateway?: () => boolean },
  ) {
    this.id = primary.id;
    this.model = primary.model;
    this.supportsVision = primary.supportsVision;
    this.primary = primary;
    this.fallback = fallback;
    this.hasGateway = options?.hasGateway;
  }

  async *stream(prompt: ProviderPrompt): AsyncIterable<string> {
    let emitted = false;
    let primaryError: unknown;
    try {
      for await (const chunk of this.primary.stream(prompt)) {
        emitted = true;
        yield chunk;
      }
      return;
    } catch (error) {
      if (emitted || !shouldFallbackToGateway(error, prompt.signal)) throw error;
      if (this.hasGateway && !this.hasGateway()) throw error;
      primaryError = error;
    }
    if (prompt.signal?.aborted) return;
    try {
      yield* this.fallback().stream(prompt);
    } catch (fallbackError) {
      const fallbackMessage =
        fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      // When OpenCode CLI isn't installed, never bury the real direct HTTP error.
      if (MISSING_GATEWAY_CLI_RE.test(fallbackMessage)) {
        throw primaryError;
      }
      const primaryMessage =
        primaryError instanceof Error ? primaryError.message : String(primaryError ?? "unknown error");
      if (!fallbackMessage) {
        throw fallbackError;
      }
      throw new ProviderError(`${fallbackMessage} · doğrudan istek: ${primaryMessage}`, {
        ...(fallbackError instanceof ProviderError && fallbackError.status !== undefined
          ? { status: fallbackError.status }
          : {}),
        cause: primaryError,
      });
    }
  }

  async turn(request: ProviderTurnRequest): Promise<ProviderTurnResult> {
    const rawSystem = request.messages.find((m) => m.role === "system")?.content ?? "";
    const systemMsg =
      request.tools && request.tools.length > 0
        ? `${rawSystem}${rawSystem ? "\n\n" : ""}${TEXT_ACTION_FALLBACK_INSTRUCTIONS}`
        : rawSystem;
    if (typeof this.primary.turn !== "function") {
      const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
      let text = "";
      for await (const chunk of this.stream({
        system: systemMsg,
        user: lastUser?.content ?? "",
        ...(lastUser?.images ? { images: lastUser.images } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      })) {
        text += chunk;
      }
      return { text, toolCalls: [], finishReason: "stop" };
    }
    let primaryError: unknown;
    try {
      return await this.primary.turn(request);
    } catch (error) {
      if (!shouldFallbackToGateway(error, request.signal)) throw error;
      if (this.hasGateway && !this.hasGateway()) throw error;
      primaryError = error;
    }
    if (request.signal?.aborted) return { text: "", toolCalls: [], finishReason: "stop" };
    const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
    const lastImages = [...request.messages]
      .reverse()
      .find((m) => m.images && m.images.length > 0)?.images;
    const summaryParts: string[] = [];
    for (const msg of request.messages.slice(-6)) {
      if (msg.role === "system") continue;
      if (msg.role === "tool" && msg.content) summaryParts.push(`Tool result: ${msg.content}`);
      else if (msg.role === "assistant" && msg.content) summaryParts.push(`Assistant: ${msg.content}`);
      else if (msg.role === "user" && msg.content) summaryParts.push(msg.content);
    }
    const prompt: ProviderPrompt = {
      system: systemMsg,
      user: summaryParts.join("\n\n") || lastUser?.content || "",
      ...(lastImages ? { images: lastImages } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    };
    try {
      let text = "";
      for await (const chunk of this.fallback().stream(prompt)) {
        text += chunk;
      }
      return { text, toolCalls: [], finishReason: "stop" };
    } catch (fallbackError) {
      const fallbackMessage =
        fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      if (MISSING_GATEWAY_CLI_RE.test(fallbackMessage)) {
        throw primaryError;
      }
      const primaryMessage =
        primaryError instanceof Error ? primaryError.message : String(primaryError ?? "unknown error");
      if (!fallbackMessage) throw fallbackError;
      throw new ProviderError(`${fallbackMessage} · doğrudan istek: ${primaryMessage}`, {
        ...(fallbackError instanceof ProviderError && fallbackError.status !== undefined
          ? { status: fallbackError.status }
          : {}),
        cause: primaryError,
      });
    }
  }
}
