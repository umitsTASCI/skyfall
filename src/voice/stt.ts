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

export interface SttEngine {
  readonly backend: string;
  listen(options?: SttListenOptions): Promise<SttResult>;
  // Requests the bridge to finish the active listen early (returns any text
  // recognized before the stop; otherwise a result with reason "stopped").
  stop(): Promise<void>;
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

interface PendingRequest {
  kind: "listen" | "stop";
  resolve: (value: SttResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  startedAt: number;
}

// Local-only speech recognition backed by the built-in Windows System.Speech
// recognizer. A single Windows PowerShell 5.1 child process is kept warm and
// exchanges one JSON request per line; microphone audio stays in memory and is
// never written to disk or sent to a cloud provider. Listens are serialized.
export class WindowsSpeechSttEngine implements SttEngine {
  readonly backend = "windows-speech";
  private readonly options: WindowsSpeechSttOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private activeListenId: string | null = null;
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
    const id = `s${this.nextId++}`;
    try {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          resolve();
        }, 1500);
        timer.unref?.();
        this.pending.set(id, {
          kind: "stop",
          resolve: () => resolve(),
          reject: () => resolve(),
          timer,
          startedAt: performance.now(),
        });
        try {
          child.stdin.write(`${JSON.stringify({ id, op: "stop" })}\n`, "utf8", () => resolve());
        } catch {
          clearTimeout(timer);
          this.pending.delete(id);
          resolve();
        }
      });
    } catch {
      // Stopping is best-effort; the listen promise still settles on its own.
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = null;
    this.activeListenId = null;
    this.rejectAll(new VoiceError("stt_disposed", "Speech engine has been disposed."));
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
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      // Diagnostics only; keep a short tail for exit errors, never log audio.
      this.stderrTail = (this.stderrTail + chunk).slice(-400);
    });
    child.once("error", (error) => {
      if (this.child !== child) return;
      this.child = null;
      this.activeListenId = null;
      this.rejectAll(
        new VoiceError("stt_bridge_failed", `Speech bridge failed to start: ${error.message}`),
      );
    });
    child.once("exit", (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.activeListenId = null;
      const detail = code === null ? "null" : String(code);
      const hint = this.stderrTail.trim().split(/\r?\n/).pop() ?? "";
      this.rejectAll(
        new VoiceError(
          "stt_bridge_exited",
          `Speech bridge exited (${detail})${hint ? `: ${hint.slice(0, 160)}` : "."}`,
        ),
      );
    });
    return child;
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
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (this.activeListenId === id) this.activeListenId = null;
        // A hung speech child cannot be reused safely; tear it down.
        if (this.child === child) {
          this.child = null;
          try {
            child.kill();
          } catch {
            // Ignore already exited process.
          }
        }
        entry.reject(new VoiceError("stt_timeout", "Speech recognition timed out."));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { kind: "listen", resolve, reject, timer, startedAt });
      this.activeListenId = id;
      const request = JSON.stringify({ id, op: "listen", startTimeoutMs, maxMs });
      child.stdin.write(`${request}\n`, "utf8", (error) => {
        if (!error) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        if (this.activeListenId === id) this.activeListenId = null;
        entry.reject(
          new VoiceError("stt_write_failed", `Speech request could not be sent: ${error.message}`),
        );
      });
    });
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
    if (typeof record.id !== "string") return;
    const entry = this.pending.get(record.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(record.id);
    if (entry.kind === "stop") {
      entry.resolve({
        backend: this.backend,
        text: "",
        reason: "stopped",
        elapsedMs: 0,
      });
      return;
    }
    if (this.activeListenId === record.id) this.activeListenId = null;
    const elapsed = Math.max(0, performance.now() - entry.startedAt);
    if (record.ok !== true) {
      const error = record.error as { code?: unknown; message?: unknown } | undefined;
      entry.reject(
        new VoiceError(
          typeof error?.code === "string" ? error.code : "stt_failed",
          typeof error?.message === "string" && error.message
            ? error.message
            : "Local speech recognition failed.",
        ),
      );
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

  private rejectAll(error: Error): void {
    for (const [id, entry] of [...this.pending]) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}

export const PROVIDER_STT_UNAVAILABLE_MESSAGE =
  "Sağlayıcı tabanlı konuşma tanıma bu sürümde bağlı değil; yerel Windows tanımayı seçin.";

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
