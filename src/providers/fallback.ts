import {
  ProviderError,
  type PlannerProvider,
  type ProviderPrompt,
  type ProviderTurnRequest,
  type ProviderTurnResult,
} from "./types.ts";

// Wraps a primary provider with an ordered list of policy-approved fallback
// profiles. A fallback is only attempted when the current provider fails
// before emitting any output; once text has streamed to the session a failure
// is surfaced instead of silently replaying the turn on another model.

export interface FallbackEntry {
  id: string;
  model?: string;
  // The primary provider is created by the host before the wrapper so its
  // construction errors keep their existing admission behavior.
  provider?: PlannerProvider;
  create?: () => PlannerProvider;
}

export interface FallbackNotice {
  from: string;
  to: string;
  model: string;
  error: string;
  status?: number;
}

export interface FallbackProviderOptions {
  entries: FallbackEntry[];
  onFallback?: (notice: FallbackNotice) => void;
}

export class FallbackPlannerProvider implements PlannerProvider {
  private readonly entries: FallbackEntry[];
  private readonly onFallback: ((notice: FallbackNotice) => void) | undefined;
  private readonly instances: Array<PlannerProvider | null>;
  private activeIndex = 0;
  readonly turn?: (request: ProviderTurnRequest) => Promise<ProviderTurnResult>;

  constructor(options: FallbackProviderOptions) {
    if (options.entries.length === 0) {
      throw new ProviderError("At least one provider is required.");
    }
    this.entries = options.entries;
    this.onFallback = options.onFallback;
    this.instances = options.entries.map((entry) => entry.provider ?? null);
    // Only expose native tool-calling turns when the primary provider supports
    // them; stream-only primaries keep the exact streaming fallback path.
    const primary = this.instances[0];
    if (primary && typeof primary.turn === "function") {
      this.turn = (request) => this.runTurn(request);
    }
  }

  get activeEntryId(): string {
    return this.entries[this.activeIndex]?.id ?? this.entries[0]!.id;
  }

  get id(): string {
    return this.currentProvider()?.id ?? this.activeEntryId;
  }

  get model(): string {
    return (
      this.currentProvider()?.model ?? this.entries[this.activeIndex]?.model ?? ""
    );
  }

  get supportsVision(): boolean {
    return this.currentProvider()?.supportsVision === true;
  }

  // Metadata getters must never instantiate a fallback provider as a side
  // effect; fallback factories run lazily inside stream().
  private currentProvider(): PlannerProvider | null {
    return this.instances[this.activeIndex] ?? null;
  }

  private instanceAt(index: number): PlannerProvider {
    const existing = this.instances[index];
    if (existing) return existing;
    const entry = this.entries[index];
    if (!entry) throw new ProviderError("Fallback provider entry is missing.");
    if (!entry.create) throw new ProviderError(`Provider ${entry.id} has no factory.`);
    const created = entry.create();
    this.instances[index] = created;
    return created;
  }

  async *stream(prompt: ProviderPrompt): AsyncIterable<string> {
    for (let index = this.activeIndex; index < this.entries.length; index++) {
      const entry = this.entries[index];
      if (!entry) continue;
      const next = this.entries[index + 1];
      let provider: PlannerProvider;
      try {
        provider = this.instanceAt(index);
      } catch (error) {
        if (prompt.signal?.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        if (!next) throw error instanceof Error ? error : new ProviderError(message);
        this.activeIndex = index + 1;
        this.notify({
          from: entry.id,
          to: next.id,
          model: next.model ?? next.provider?.model ?? "",
          error: message,
        });
        continue;
      }

      let yielded = false;
      try {
        for await (const chunk of provider.stream(prompt)) {
          if (!yielded) {
            yielded = true;
            this.activeIndex = index;
          }
          yield chunk;
        }
        this.activeIndex = index;
        return;
      } catch (error) {
        if (prompt.signal?.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        // Output already reached the session: never replay the turn on another
        // provider, because earlier lines may already have been executed.
        if (yielded) throw error;
        if (!next) {
          if (error instanceof ProviderError) throw error;
          throw new ProviderError(message, { cause: error });
        }
        this.activeIndex = index + 1;
        this.notify({
          from: entry.id,
          to: next.id,
          model: next.model ?? next.provider?.model ?? "",
          error: message,
          ...(error instanceof ProviderError && error.status !== undefined
            ? { status: error.status }
            : {}),
        });
      }
    }
    // Unreachable unless the entry list was mutated concurrently.
    throw new ProviderError("All providers failed.");
  }

  private async runTurn(request: ProviderTurnRequest): Promise<ProviderTurnResult> {
    for (let index = this.activeIndex; index < this.entries.length; index++) {
      const entry = this.entries[index];
      if (!entry) continue;
      const next = this.entries[index + 1];
      let provider: PlannerProvider;
      try {
        provider = this.instanceAt(index);
      } catch (error) {
        if (request.signal?.aborted) return { text: "", toolCalls: [], finishReason: "aborted" };
        const message = error instanceof Error ? error.message : String(error);
        if (!next) throw error instanceof Error ? error : new ProviderError(message);
        this.activeIndex = index + 1;
        this.notify({
          from: entry.id,
          to: next.id,
          model: next.model ?? next.provider?.model ?? "",
          error: message,
        });
        continue;
      }

      if (typeof provider.turn !== "function") {
        // Backup is stream-only: run it through stream() and return text for
        // the session's parser instead of skipping it silently.
        const systemMsg = request.messages.find((m) => m.role === "system")?.content ?? "";
        const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
        const lastImages = [...request.messages]
          .reverse()
          .find((m) => m.images && m.images.length > 0)?.images;
        try {
          let text = "";
          for await (const chunk of provider.stream({
            system: systemMsg,
            user: lastUser?.content ?? "",
            ...(lastImages ? { images: lastImages } : {}),
            ...(request.signal ? { signal: request.signal } : {}),
          })) {
            text += chunk;
          }
          this.activeIndex = index;
          return { text, toolCalls: [], finishReason: "stop" };
        } catch (error) {
          if (request.signal?.aborted) return { text: "", toolCalls: [], finishReason: "aborted" };
          const message = error instanceof Error ? error.message : String(error);
          if (!next) {
            if (error instanceof ProviderError) throw error;
            throw new ProviderError(message, { cause: error });
          }
          this.activeIndex = index + 1;
          this.notify({
            from: entry.id,
            to: next.id,
            model: next.model ?? next.provider?.model ?? "",
            error: message,
            ...(error instanceof ProviderError && error.status !== undefined
              ? { status: error.status }
              : {}),
          });
          continue;
        }
      }

      try {
        const result = await provider.turn(request);
        this.activeIndex = index;
        return result;
      } catch (error) {
        if (request.signal?.aborted) return { text: "", toolCalls: [], finishReason: "aborted" };
        const message = error instanceof Error ? error.message : String(error);
        if (!next) {
          if (error instanceof ProviderError) throw error;
          throw new ProviderError(message, { cause: error });
        }
        this.activeIndex = index + 1;
        this.notify({
          from: entry.id,
          to: next.id,
          model: next.model ?? next.provider?.model ?? "",
          error: message,
          ...(error instanceof ProviderError && error.status !== undefined
            ? { status: error.status }
            : {}),
        });
      }
    }
    throw new ProviderError("All providers failed.");
  }

  private notify(notice: FallbackNotice): void {
    if (!this.onFallback) return;
    try {
      this.onFallback(notice);
    } catch {
      // UI/event listeners must never break provider fallback.
    }
  }
}
