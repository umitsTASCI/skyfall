// OpenAI Realtime API WebSocket client for Skyfall.
// Provides native full-duplex audio (24 kHz PCM16), server VAD, barge-in,
// live screenshot context, and `desktop` tool calling using the user's OpenAI
// API key from the DPAPI vault.

import { parseActionLine, type Action } from "../protocol/actions.ts";
import { DESKTOP_TOOL_SPEC } from "../providers/prompt.ts";

export const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime";
export const OPENAI_REALTIME_DEFAULT_MODEL = "gpt-realtime";
export const OPENAI_REALTIME_DEFAULT_VOICE = "alloy";

export class OpenAIRealtimeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "OpenAIRealtimeError";
    this.code = code;
  }
}

export interface OpenAIRealtimeSocket {
  readyState?: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type OpenAIRealtimeSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => OpenAIRealtimeSocket;

export interface OpenAIRealtimeIncoming {
  audio: string[];
  inputTranscript: string;
  outputTranscript: string;
  speechStarted: boolean;
  speechEnded: boolean;
  toolCalls: Array<{ id: string; name: string; args: unknown }>;
  turnComplete: boolean;
  error?: string;
}

export interface OpenAIRealtimeClientOptions {
  apiKey: string;
  model?: string;
  voice?: string;
  systemInstruction: string;
  socketFactory?: OpenAIRealtimeSocketFactory;
  connectTimeoutMs?: number;
  silenceDurationMs?: number;
  onReady?: () => void;
  onMessage?: (event: OpenAIRealtimeIncoming) => void;
  onError?: (message: string, code: string) => void;
  onClose?: () => void;
}

function emptyIncoming(): OpenAIRealtimeIncoming {
  return {
    audio: [],
    inputTranscript: "",
    outputTranscript: "",
    speechStarted: false,
    speechEnded: false,
    toolCalls: [],
    turnComplete: false,
  };
}

function defaultSocketFactory(url: string, headers: Record<string, string>): OpenAIRealtimeSocket {
  // Node / Electron global WebSocket supports subprotocols for browser auth.
  const ctor = (globalThis as { WebSocket?: new (target: string, protocols?: string | string[]) => unknown }).WebSocket;
  if (typeof ctor !== "function") {
    throw new OpenAIRealtimeError("websocket_unavailable", "WebSocket kullanılamıyor.");
  }
  const auth = headers.authorization ?? "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const protocols = token
    ? ["realtime", `openai-insecure-api-key.${token}`, "openai-beta.realtime-v1"]
    : ["realtime", "openai-beta.realtime-v1"];
  return new ctor(url, protocols) as OpenAIRealtimeSocket;
}

export function buildOpenAIRealtimeUrl(model = OPENAI_REALTIME_DEFAULT_MODEL): string {
  return `${OPENAI_REALTIME_URL}?model=${encodeURIComponent(model.trim() || OPENAI_REALTIME_DEFAULT_MODEL)}`;
}

export function parseOpenAIRealtimeSteps(args: unknown, maxSteps = 8): Action[] {
  const record = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : null;
  const rawSteps = record && Array.isArray(record.steps) ? record.steps : record && "action" in record ? [record] : null;
  if (!rawSteps || rawSteps.length === 0) {
    throw new OpenAIRealtimeError("invalid_tool_call", "Geçersiz masaüstü çağrısı: steps dizisi gerekli.");
  }
  if (rawSteps.length > maxSteps) {
    throw new OpenAIRealtimeError("invalid_tool_call", `Tek çağrıda en fazla ${maxSteps} adım kullanılabilir.`);
  }
  const actions: Action[] = [];
  for (const step of rawSteps) {
    try {
      actions.push(parseActionLine(JSON.stringify(step)));
    } catch (error) {
      const msg = error instanceof Error ? error.message : "doğrulanamadı";
      throw new OpenAIRealtimeError("invalid_tool_call", `Geçersiz adım: ${msg.slice(0, 200)}`);
    }
  }
  return actions;
}

export class OpenAIRealtimeClient {
  private readonly options: OpenAIRealtimeClientOptions;
  private socket: OpenAIRealtimeSocket | null = null;
  private ready = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private connectResolve: (() => void) | null = null;
  private connectReject: ((error: Error) => void) | null = null;
  private connectPromise: Promise<void> | null = null;
  private lastImageSentAt = 0;

  constructor(options: OpenAIRealtimeClientOptions) {
    this.options = options;
  }

  get isReady(): boolean {
    return this.ready && !this.closed;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  connect(): Promise<void> {
    if (this.closed) {
      return Promise.reject(new OpenAIRealtimeError("realtime_closed", "OpenAI Realtime bağlantısı kapalı."));
    }
    if (this.ready) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;

    let resolveConnect!: () => void;
    let rejectConnect!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveConnect = resolve;
      rejectConnect = reject;
    });
    this.connectResolve = resolveConnect;
    this.connectReject = rejectConnect;
    this.connectPromise = promise;

    const timeoutMs = Math.max(1000, Math.round(this.options.connectTimeoutMs ?? 8000));
    this.timer = setTimeout(
      () => this.fail("OpenAI Realtime bağlantısı zaman aşımına uğradı.", "connection_timeout"),
      timeoutMs,
    );
    this.timer.unref?.();

    try {
      const factory = this.options.socketFactory ?? defaultSocketFactory;
      const url = buildOpenAIRealtimeUrl(this.options.model);
      const socket = factory(url, {
        authorization: `Bearer ${this.options.apiKey}`,
        "openai-beta": "realtime=v1",
      });
      this.socket = socket;
      socket.onopen = () => this.handleOpen();
      socket.onmessage = (event) => this.handleRawMessage(event?.data);
      socket.onerror = () =>
        this.fail("OpenAI Realtime bağlantısı başarısız oldu.", "connection_failed");
      socket.onclose = () => {
        if (this.closed) return;
        if (!this.ready) {
          this.fail("OpenAI Realtime bağlantısı kapandı.", "connection_closed");
          return;
        }
        this.closed = true;
        this.ready = false;
        this.clearTimer();
        this.options.onClose?.();
      };
      if (socket.readyState === 1) this.handleOpen();
    } catch {
      this.fail("OpenAI Realtime bağlantısı başlatılamadı.", "connection_failed");
    }
    return promise;
  }

  sendAudio(pcmBase64: string): boolean {
    if (!this.ready || this.closed || !pcmBase64) return false;
    return this.transmit({ type: "input_audio_buffer.append", audio: pcmBase64 });
  }

  sendImage(jpegBase64: string): boolean {
    if (!this.ready || this.closed || !jpegBase64) return false;
    const now = Date.now();
    // Rate-gate periodic live frames to max 1 FPS.
    if (now - this.lastImageSentAt < 950) return false;
    this.lastImageSentAt = now;
    return this.transmit({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_image",
            image_url: `data:image/jpeg;base64,${jpegBase64}`,
          },
        ],
      },
    });
  }

  sendToolOutput(callId: string, output: string, jpegBase64?: string | null): boolean {
    if (!this.ready || this.closed || !callId) return false;
    this.transmit({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: output.slice(0, 8000) || "Executed",
      },
    });
    if (jpegBase64) {
      this.lastImageSentAt = Date.now();
      this.transmit({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "Updated screenshot after tool execution." },
            { type: "input_image", image_url: `data:image/jpeg;base64,${jpegBase64}` },
          ],
        },
      });
    }
    return this.transmit({ type: "response.create" });
  }

  cancelResponse(): boolean {
    if (!this.ready || this.closed) return false;
    return this.transmit({ type: "response.cancel" });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.clearTimer();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close(1000);
      } catch {
        // Best effort close.
      }
    }
    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    this.connectPromise = null;
    if (reject) {
      reject(new OpenAIRealtimeError("realtime_closed", "OpenAI Realtime bağlantısı kapatıldı."));
    }
  }

  private handleOpen(): void {
    if (this.closed || this.ready) return;
    const silenceMs = Math.min(2000, Math.max(150, Math.round(this.options.silenceDurationMs ?? 300)));
    this.transmit({
      type: "session.update",
      session: {
        modalities: ["audio", "text"],
        instructions: this.options.systemInstruction,
        voice: this.options.voice?.trim() || OPENAI_REALTIME_DEFAULT_VOICE,
        input_audio_format: "pcm16",
        output_audio_format: "pcm16",
        input_audio_transcription: { model: "whisper-1" },
        turn_detection: {
          type: "server_vad",
          threshold: 0.5,
          prefix_padding_ms: 250,
          silence_duration_ms: silenceMs,
        },
        tools: [
          {
            type: "function",
            name: DESKTOP_TOOL_SPEC.name,
            description: DESKTOP_TOOL_SPEC.description,
            parameters: DESKTOP_TOOL_SPEC.parameters,
          },
        ],
        tool_choice: "auto",
      },
    });
    this.ready = true;
    this.clearTimer();
    const resolve = this.connectResolve;
    this.connectResolve = null;
    this.connectReject = null;
    this.connectPromise = null;
    resolve?.();
    this.options.onReady?.();
  }

  private handleRawMessage(data: unknown): void {
    if (this.closed || typeof data !== "string") return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof payload.type === "string" ? payload.type : "";
    const out = emptyIncoming();
    switch (type) {
      case "input_audio_buffer.speech_started":
        out.speechStarted = true;
        break;
      case "input_audio_buffer.speech_stopped":
        out.speechEnded = true;
        break;
      case "conversation.item.input_audio_transcription.completed":
        if (typeof payload.transcript === "string") out.inputTranscript = payload.transcript;
        break;
      case "response.audio.delta":
        if (typeof payload.delta === "string" && payload.delta.length >= 4) out.audio.push(payload.delta);
        break;
      case "response.audio_transcript.delta":
      case "response.text.delta":
        if (typeof payload.delta === "string") out.outputTranscript = payload.delta;
        break;
      case "response.function_call_arguments.done": {
        const callId = typeof payload.call_id === "string" ? payload.call_id : "";
        const name = typeof payload.name === "string" ? payload.name : DESKTOP_TOOL_SPEC.name;
        let args: unknown = payload.arguments;
        if (typeof args === "string") {
          try {
            args = JSON.parse(args);
          } catch {
            // Let parseOpenAIRealtimeSteps return a safe error.
          }
        }
        if (callId) out.toolCalls.push({ id: callId, name, args });
        break;
      }
      case "response.done":
        out.turnComplete = true;
        break;
      case "error":
        out.error = "OpenAI Realtime isteği başarısız oldu. API anahtarını ve model erişimini kontrol edin.";
        break;
      default:
        return;
    }
    this.options.onMessage?.(out);
  }

  private transmit(message: unknown): boolean {
    if (!this.socket || this.closed) return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private fail(message: string, code: string): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.clearTimer();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close(1000);
      } catch {
        // Best effort close.
      }
    }
    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    this.connectPromise = null;
    if (reject) reject(new OpenAIRealtimeError(code, message));
    this.options.onError?.(message, code);
  }
}
