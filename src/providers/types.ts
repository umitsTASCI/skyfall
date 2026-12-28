export interface ProviderImage {
  mimeType: string;
  dataBase64: string;
}

export interface ProviderToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ProviderToolCall {
  id: string;
  name: string;
  argumentsJson: string;
  extraContent?: unknown;
}

export interface ProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  reasoning?: string;
  images?: ProviderImage[];
  toolCalls?: ProviderToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface ProviderTurnRequest {
  messages: ProviderMessage[];
  tools?: ProviderToolSpec[];
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface ProviderTurnResult {
  text: string;
  reasoning?: string;
  toolCalls: ProviderToolCall[];
  finishReason?: string | null;
}

export interface ProviderPrompt {
  system: string;
  user: string;
  signal?: AbortSignal;
  // Policy-approved screen frames; only sent by vision-capable providers.
  images?: ProviderImage[];
}

export interface PlannerProvider {
  readonly id: string;
  readonly model: string;
  readonly supportsVision: boolean;
  stream(prompt: ProviderPrompt): AsyncIterable<string>;
  // Optional native multi-turn + tool-calling transport used by AgentSession
  // when available (OpenAI-compatible & Anthropic native adapters).
  turn?(request: ProviderTurnRequest): Promise<ProviderTurnResult>;
}

export type ProviderErrorCode =
  | "timeout"
  | "stall"
  | "reasoning_stall"
  | "reasoning_only";

export class ProviderError extends Error {
  readonly status?: number;
  // True when the request never reached an HTTP response (DNS, connect, TLS,
  // socket or timeout). Distinguishes transport failures from provider replies.
  readonly transport: boolean;
  // Machine-readable failure class for adaptive retries in the provider layer.
  readonly code?: ProviderErrorCode;

  constructor(
    message: string,
    options: {
      status?: number;
      cause?: unknown;
      transport?: boolean;
      code?: ProviderErrorCode;
    } = {},
  ) {
    super(message);
    this.name = "ProviderError";
    if (options.status !== undefined) this.status = options.status;
    if (options.cause !== undefined) this.cause = options.cause;
    this.transport = options.transport === true;
    if (options.code !== undefined) this.code = options.code;
  }
}
