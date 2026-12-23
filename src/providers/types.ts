export interface ProviderPrompt {
  system: string;
  user: string;
  signal?: AbortSignal;
}

export interface PlannerProvider {
  readonly id: string;
  readonly model: string;
  readonly supportsVision: boolean;
  stream(prompt: ProviderPrompt): AsyncIterable<string>;
}

export class ProviderError extends Error {
  readonly status?: number;

  constructor(message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message);
    this.name = "ProviderError";
    if (options.status !== undefined) this.status = options.status;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}
