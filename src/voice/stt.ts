import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import {
  VoiceError,
  bridgeEnv,
  defaultPowerShellPath,
  normalizeSpeechText,
  resolveVoiceScript,
} from "./common.ts";

export type SttMode = "local_whisper" | "provider" | "off";

export type SttStopReason = "recognized" | "rejected" | "no_speech" | "stopped" | "timeout";

export interface SttResult {
  backend: string;
  engine?: string;
  language?: string;
  text: string;
  confidence?: number;
  reason: SttStopReason;
  elapsedMs: number;
}

export interface SttListenOptions {
  // How long to wait for speech to begin (default 8000 ms).
  startTimeoutMs?: number;
  // Hard cap for the whole listen window, including the utterance (default 15000 ms).
  maxMs?: number;
}

export type SttStreamEventType = "speech" | "partial" | "final" | "rejected" | "stopped" | "error";

// Pushed by the continuous dictation stream (startStream) of engines that can
// listen without a separate audio upload (the Windows System.Speech bridge).
export interface SttStreamEvent {
  type: SttStreamEventType;
  text?: string;
  confidence?: number;
  reason?: string;
  message?: string;
  elapsedMs?: number;
}

export interface SttEngine {
  readonly backend: string;
  listen(options?: SttListenOptions): Promise<SttResult>;
  // Requests the bridge to finish the active listen early (returns any text
  // recognized before the stop; otherwise a result with reason "stopped").
  stop(): Promise<void>;
  // Optional continuous stream: the engine keeps listening until stopStream().
  startStream?(onEvent: (event: SttStreamEvent) => void): Promise<void>;
  stopStream?(): Promise<void>;
  dispose(): void;
}

export interface WindowsSpeechSttOptions {
  scriptPath?: string;
  powershellPath?: string;
  startTimeoutMs?: number;
  maxMs?: number;
  // Extra time on top of maxMs before Node declares the bridge hung.
  graceMs?: number;
}

const DEFAULT_START_TIMEOUT_MS = 8000;
const DEFAULT_MAX_MS = 15000;
const DEFAULT_GRACE_MS = 4000;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function errorFromRecord(record: Record<string, unknown>, fallbackCode: string, fallbackMessage: string): VoiceError {
  const error = record.error as { code?: unknown; message?: unknown } | undefined;
  return new VoiceError(
    typeof error?.code === "string" && error.code ? error.code : fallbackCode,
    typeof error?.message === "string" && error.message ? error.message : fallbackMessage,
  );
}

export function sanitizeSttResult(raw: unknown, elapsedFallbackMs: number): SttResult {
  if (typeof raw !== "object" || raw === null) {
    throw new VoiceError("stt_invalid_response", "Speech bridge returned an invalid result.");
  }
  const record = raw as Record<string, unknown>;
  const text = normalizeSpeechText(record.text, 1000);
  const rawReason = typeof record.reason === "string" ? record.reason : "";
  const reason: SttStopReason =
    rawReason === "recognized" ||
    rawReason === "rejected" ||
    rawReason === "no_speech" ||
    rawReason === "stopped" ||
    rawReason === "timeout"
      ? rawReason
      : text
        ? "recognized"
        : "stopped";
  const reported = finiteNumber(record.elapsedMs);
  const confidence = finiteNumber(record.confidence);
  return {
    backend:
      typeof record.backend === "string" && record.backend ? record.backend.slice(0, 32) : "windows-speech",
    ...(typeof record.engine === "string" && record.engine
      ? { engine: record.engine.slice(0, 48) }
      : {}),
    ...(typeof record.language === "string" && record.language
      ? { language: record.language.slice(0, 32) }
      : {}),
    text,
    ...(confidence === undefined ? {} : { confidence: Math.min(1, Math.max(0, confidence)) }),
    reason: text && reason !== "recognized" ? "recognized" : reason,
    elapsedMs: reported !== undefined && reported >= 0 ? reported : elapsedFallbackMs,
  };
}

// Validates one incremental event from the continuous bridge stream.
export function sanitizeSttStreamEvent(raw: unknown): SttStreamEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const type = record.type;
  if (
    type !== "speech" &&
    type !== "partial" &&
    type !== "final" &&
    type !== "rejected" &&
    type !== "stopped" &&
    type !== "error"
  ) {
    return null;
  }
  if (type === "speech") return { type };
  if (type === "partial" || type === "final") {
    const text = normalizeSpeechText(record.text, 1000);
    if (!text) return null;
    const confidence = finiteNumber(record.confidence);
    const elapsedMs = finiteNumber(record.elapsedMs);
    return {
      type,
      text,
      ...(confidence === undefined ? {} : { confidence: Math.min(1, Math.max(0, confidence)) }),
      ...(elapsedMs === undefined || elapsedMs < 0 ? {} : { elapsedMs }),
    };
  }
  if (type === "rejected") return { type, reason: "rejected" };
  if (type === "stopped") {
    return {
      type,
      reason: typeof record.reason === "string" && record.reason ? record.reason.slice(0, 40) : "stopped",
    };
  }
  return {
    type: "error",
    reason:
      typeof record.reason === "string" && record.reason ? record.reason.slice(0, 60) : "stt_failed",
    message:
      typeof record.message === "string" && record.message
        ? record.message.slice(0, 300)
        : "Speech recognition stream ended.",
  };
}

interface PendingListen {
  resolve: (value: SttResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  startedAt: number;
}

interface PendingControl {
  resolve: (record: Record<string, unknown>) => void;
  timer: NodeJS.Timeout;
}

// Local-only speech recognition backed by the built-in Windows System.Speech
// recognizer. A single Windows PowerShell 5.1 child process is kept warm and
// exchanges one JSON request per line; microphone audio stays in memory and is
// never written to disk or sent to a cloud provider. Single-shot listens are
// serialized; the continuous stream (startStream) emits speech/partial/final
// events until stopStream().
export class WindowsSpeechSttEngine implements SttEngine {
  readonly backend = "windows-speech";
  private readonly options: WindowsSpeechSttOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly listenPending = new Map<string, PendingListen>();
  private readonly controlPending = new Map<string, PendingControl>();
  private activeListenId: string | null = null;
  private streamListener: ((event: SttStreamEvent) => void) | null = null;
  private streamSessionId: string | null = null;
  private stdoutBuffer = "";
  private stderrTail = "";
  private nextId = 1;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: WindowsSpeechSttOptions = {}) {
    this.options = options;
  }

  listen(options: SttListenOptions = {}): Promise<SttResult> {
    if (this.disposed) {
      return Promise.reject(new VoiceError("stt_disposed", "Speech engine has been disposed."));
    }
    const startTimeoutMs = clamp(
      options.startTimeoutMs ?? this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS,
      500,
      60000,
    );
    const maxMs = clamp(options.maxMs ?? this.options.maxMs ?? DEFAULT_MAX_MS, 500, 120000);
    const timeoutMs = maxMs + Math.max(0, this.options.graceMs ?? DEFAULT_GRACE_MS);
    const run = this.queue.then(() => this.sendListen(startTimeoutMs, maxMs, timeoutMs));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async stop(): Promise<void> {
    if (this.disposed) return;
    const child = this.child;
    const listenId = this.activeListenId;
    if (!child || !listenId) return;
    // Fire-and-forget: the bridge acknowledges on its own timeline and any
    // active listen settles from its own bridge response or the Node timeout.
    await this.sendStop(child);
  }

  // Starts a continuous dictation session. Events are delivered on the
  // supplied callback until stopStream() or a bridge error.
  async startStream(onEvent: (event: SttStreamEvent) => void): Promise<void> {
    if (this.disposed) {
      throw new VoiceError("stt_disposed", "Speech engine has been disposed.");
    }
    if (typeof onEvent !== "function") {
      throw new VoiceError("stt_invalid_request", "A stream listener is required.");
    }
    if (this.streamSessionId !== null) {
      await this.stopStream();
    }
    if (this.activeListenId !== null) {
      throw new VoiceError("stt_busy", "Speech recognition is already listening.");
    }
    this.ensureChild();
    const id = `stream-${this.nextId++}`;
    // Register before sending so events that arrive in the same stdout chunk
    // as the start acknowledgement are attributed to this session.
    this.streamSessionId = id;
    this.streamListener = onEvent;
    try {
      await this.requestControl({ op: "start", id }, 8000);
    } catch (error) {
      if (this.streamSessionId === id) {
        this.streamSessionId = null;
        if (this.streamListener === onEvent) this.streamListener = null;
      }
      throw error;
    }
    if (this.disposed || this.streamSessionId !== id || this.streamListener !== onEvent) {
      // dispose() or stopStream() raced the acknowledgement.
      throw new VoiceError("stt_stopped", "Speech stream was stopped before it started.");
    }
  }

  async stopStream(): Promise<void> {
    const hadStream = this.streamSessionId !== null;
    this.streamSessionId = null;
    this.streamListener = null;
    if (this.disposed || !hadStream) return;
    const child = this.child;
    if (!child) return;
    // Best effort: the bridge ignores a stop without an active session.
    await this.sendStop(child);
  }

  private sendStop(child: ChildProcessWithoutNullStreams): Promise<void> {
    const id = `stop-${this.nextId++}`;
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(finish, 250);
      timer.unref?.();
      try {
        child.stdin.write(`${JSON.stringify({ id, op: "stop" })}\n`, "utf8", () => {
          clearTimeout(timer);
          finish();
        });
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = null;
    this.activeListenId = null;
    this.streamSessionId = null;
    this.streamListener = null;
    const error = new VoiceError("stt_disposed", "Speech engine has been disposed.");
    this.rejectAll(error);
    if (child) {
      try {
        child.stdin.end();
      } catch {
        // Ignore closed pipe.
      }
      try {
        child.kill();
      } catch {
        // Ignore already exited process.
      }
    }
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const scriptPath = this.options.scriptPath ?? resolveVoiceScript("stt-bridge.ps1");
    if (!existsSync(scriptPath)) {
      throw new VoiceError("stt_unavailable", `Speech bridge script not found at ${scriptPath}.`);
    }
    const exe = this.options.powershellPath ?? defaultPowerShellPath();
    const child = spawn(
      exe,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: bridgeEnv() },
    );
    this.child = child;
    this.stdoutBuffer = "";
    this.stderrTail = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // Writes racing a bridge exit surface as EPIPE in request callbacks; swallow
    // the stream-level error so bridge teardown can never crash the host.
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      // Diagnostics only; keep a short tail for exit errors, never log audio.
      this.stderrTail = (this.stderrTail + chunk).slice(-400);
    });
    child.once("error", (error) => {
      if (this.child !== child) return;
      this.child = null;
      this.activeListenId = null;
      this.failSession(
        new VoiceError("stt_bridge_failed", `Speech bridge failed to start: ${error.message}`),
      );
    });
    child.once("exit", (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.activeListenId = null;
      const detail = code === null ? "null" : String(code);
      const hint = this.stderrTail.trim().split(/\r?\n/).pop() ?? "";
      this.failSession(
        new VoiceError(
          "stt_bridge_exited",
          `Speech bridge exited (${detail})${hint ? `: ${hint.slice(0, 160)}` : "."}`,
        ),
      );
    });
    return child;
  }

  private failSession(error: Error): void {
    this.rejectAll(error);
    this.resolveControls();
    const listener = this.streamListener;
    this.streamSessionId = null;
    this.streamListener = null;
    if (listener) {
      try {
        listener({
          type: "error",
          reason: error instanceof VoiceError ? error.code : "stt_bridge_failed",
          message: error.message.slice(0, 300),
        });
      } catch {
        // A listener error must never break bridge teardown.
      }
    }
  }

  private requestControl(
    payload: { op: "start"; id: string } | { op: "stop" },
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    if (this.disposed) {
      return Promise.reject(new VoiceError("stt_disposed", "Speech engine has been disposed."));
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensureChild();
    } catch (error) {
      return Promise.reject(error);
    }
    const id =
      payload.op === "start" && typeof payload.id === "string" ? payload.id : `c${this.nextId++}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.controlPending.delete(id)) return;
        if (payload.op === "start") {
          reject(new VoiceError("stt_timeout", "Speech stream could not be started."));
        } else {
          // A slow/ignored stop is not fatal: the bridge replies on its own
          // timeline and the session was already detached by the caller.
          resolve({ ok: false, timeout: true });
        }
      }, timeoutMs);
      timer.unref?.();
      this.controlPending.set(id, {
        resolve: (record) => {
          if (record.ok === true) {
            resolve(record);
            return;
          }
          reject(errorFromRecord(record, "stt_failed", "Local speech recognition failed."));
        },
        timer,
      });
      const request =
        payload.op === "start"
          ? { id, op: "start" }
          : { id, op: "stop" };
      child.stdin.write(`${JSON.stringify(request)}\n`, "utf8", (error) => {
        if (!error) return;
        const entry = this.controlPending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.controlPending.delete(id);
        if (payload.op === "start") {
          reject(
            new VoiceError("stt_write_failed", `Speech request could not be sent: ${error.message}`),
          );
        } else {
          resolve({ ok: false, writeFailed: true });
        }
      });
    });
  }

  private sendListen(startTimeoutMs: number, maxMs: number, timeoutMs: number): Promise<SttResult> {
    if (this.disposed) {
      return Promise.reject(new VoiceError("stt_disposed", "Speech engine has been disposed."));
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensureChild();
    } catch (error) {
      return Promise.reject(error);
    }
    const id = String(this.nextId++);
    const startedAt = performance.now();
    return new Promise<SttResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.listenPending.get(id);
        if (!entry) return;
        this.listenPending.delete(id);
        if (this.activeListenId === id) this.activeListenId = null;
        // A hung speech child cannot be reused safely; tear it down.
        this.tearDownChild(child);
        entry.reject(new VoiceError("stt_timeout", "Speech recognition timed out."));
      }, timeoutMs);
      timer.unref?.();
      this.listenPending.set(id, { resolve, reject, timer, startedAt });
      this.activeListenId = id;
      const request = JSON.stringify({ id, op: "listen", startTimeoutMs, maxMs });
      child.stdin.write(`${request}\n`, "utf8", (error) => {
        if (!error) return;
        const entry = this.listenPending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.listenPending.delete(id);
        if (this.activeListenId === id) this.activeListenId = null;
        entry.reject(
          new VoiceError("stt_write_failed", `Speech request could not be sent: ${error.message}`),
        );
      });
    });
  }

  private tearDownChild(child: ChildProcessWithoutNullStreams): void {
    if (this.child === child) {
      this.child = null;
      try {
        child.kill();
      } catch {
        // Ignore already exited process.
      }
    }
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line) this.handleLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const record = parsed as Record<string, unknown>;
    if (record.event === "stt") {
      this.handleStreamEvent(record);
      return;
    }
    if (typeof record.id !== "string") return;
    const control = this.controlPending.get(record.id);
    if (control) {
      clearTimeout(control.timer);
      this.controlPending.delete(record.id);
      control.resolve(record);
      return;
    }
    const entry = this.listenPending.get(record.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.listenPending.delete(record.id);
    if (this.activeListenId === record.id) this.activeListenId = null;
    const elapsed = Math.max(0, performance.now() - entry.startedAt);
    if (record.ok !== true) {
      entry.reject(errorFromRecord(record, "stt_failed", "Local speech recognition failed."));
      return;
    }
    try {
      entry.resolve(sanitizeSttResult(record.result, elapsed));
    } catch (error) {
      entry.reject(
        error instanceof Error ? error : new VoiceError("stt_invalid_response", "Invalid speech result."),
      );
    }
  }

  private handleStreamEvent(record: Record<string, unknown>): void {
    const session = typeof record.session === "string" ? record.session : "";
    if (!session || session !== this.streamSessionId) return;
    const event = sanitizeSttStreamEvent(record);
    if (!event) return;
    const listener = this.streamListener;
    if (event.type === "error" || event.type === "stopped") {
      // The bridge session has ended; late events for it are ignored.
      this.streamSessionId = null;
      this.streamListener = null;
    }
    if (!listener) return;
    try {
      listener(event);
    } catch {
      // Listener failures must never break parsing of the bridge stream.
    }
  }

  private resolveControls(): void {
    for (const [id, entry] of [...this.controlPending]) {
      clearTimeout(entry.timer);
      this.controlPending.delete(id);
      entry.resolve({ ok: false, closed: true });
    }
  }

  private rejectAll(error: Error): void {
    for (const [id, entry] of [...this.listenPending]) {
      clearTimeout(entry.timer);
      this.listenPending.delete(id);
      entry.reject(error);
    }
  }
}

export const PROVIDER_STT_UNAVAILABLE_MESSAGE =
  "Sağlayıcı tabanlı konuşma tanıma bu sürümde bağlı değil; yerel Whisper'ı seçin.";

// Cloud/provider STT is intentionally not wired: it fails clearly instead of
// pretending to work or silently sending audio off the machine.
export class UnavailableSttEngine implements SttEngine {
  readonly backend = "provider";
  private readonly reason: string;

  constructor(reason = PROVIDER_STT_UNAVAILABLE_MESSAGE) {
    this.reason = reason;
  }

  listen(): Promise<SttResult> {
    return Promise.reject(new VoiceError("stt_backend_unavailable", this.reason));
  }

  async stop(): Promise<void> {}

  dispose(): void {}
}

export function createSttEngine(
  mode: string,
  options: WindowsSpeechSttOptions = {},
): SttEngine | null {
  if (mode === "local_whisper") return new WindowsSpeechSttEngine(options);
  if (mode === "provider") return new UnavailableSttEngine();
  return null;
}
