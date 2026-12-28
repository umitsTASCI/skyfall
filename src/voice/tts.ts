import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import {
  VoiceError,
  bridgeEnv,
  defaultPowerShellPath,
  normalizeSpeechText,
  resolveVoiceScript,
} from "./common.ts";
import { detectSpeechLanguage } from "./language-detect.ts";

export type TtsMode = "neural" | "system" | "local" | "off";

export interface TtsResult {
  backend: string;
  voice?: string;
  elapsedMs: number;
  skipped: boolean;
  textLength: number;
}

export interface TtsSpeakOptions {
  timeoutMs?: number;
  lang?: string;
}

export interface TtsVoiceInfo {
  name: string;
  culture: string;
  gender: string;
  enabled: boolean;
}

export interface TtsEngine {
  readonly backend: string;
  speak(text: string, options?: TtsSpeakOptions): Promise<TtsResult>;
  // Interrupts the current utterance and drops anything queued behind it.
  stop(): void;
  dispose(): void;
}

export interface SapiTtsOptions {
  scriptPath?: string;
  powershellPath?: string;
  timeoutMs?: number;
  volume?: number;
  rate?: number;
  voice?: string;
  maxChars?: number;
}

const MAX_SPEECH_CHARS = 1200;
const DEFAULT_TIMEOUT_MS = 30000;

function timeoutFor(textLength: number, configured?: number): number {
  if (configured !== undefined && Number.isFinite(configured) && configured > 0) {
    return Math.max(100, Math.round(configured));
  }
  // Speech is roughly 15 chars/second at normal rate; allow generous headroom.
  return Math.min(120000, Math.max(DEFAULT_TIMEOUT_MS, Math.round(textLength * 120)));
}

interface PendingRequest {
  resolve: (record: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  startedAt: number;
}

function errorFromRecord(record: Record<string, unknown>, fallbackCode: string, fallbackMessage: string): VoiceError {
  const error = record.error as { code?: unknown; message?: unknown } | undefined;
  return new VoiceError(
    typeof error?.code === "string" && error.code ? error.code : fallbackCode,
    typeof error?.message === "string" && error.message ? error.message : fallbackMessage,
  );
}

function sanitizeVoices(raw: unknown): TtsVoiceInfo[] {
  if (!Array.isArray(raw)) return [];
  const voices: TtsVoiceInfo[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || !record.name) continue;
    voices.push({
      name: record.name.slice(0, 160),
      culture: typeof record.culture === "string" ? record.culture.slice(0, 24) : "",
      gender: typeof record.gender === "string" ? record.gender.slice(0, 24) : "",
      enabled: record.enabled !== false,
    });
  }
  return voices;
}

// Local-only text-to-speech engine backed by the built-in Windows SAPI
// synthesizer (System.Speech). A single Windows PowerShell 5.1 child process is
// kept warm and receives one JSON request per line; text never leaves the
// machine. Requests are serialized because SAPI speaks one utterance at a time.
// The bridge speaks asynchronously, so stop() cancels the active utterance
// through the protocol without tearing the child down (barge-in keeps the
// next reply fast).
export class SapiTtsEngine implements TtsEngine {
  readonly backend = "sapi";
  private readonly options: SapiTtsOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private stdoutBuffer = "";
  private stderrTail = "";
  private nextId = 1;
  private queue: Promise<void> = Promise.resolve();
  private generation = 0;
  private disposed = false;

  constructor(options: SapiTtsOptions = {}) {
    this.options = options;
  }

  speak(text: string, options: TtsSpeakOptions = {}): Promise<TtsResult> {
    if (this.disposed) {
      return Promise.reject(new VoiceError("tts_disposed", "TTS engine has been disposed."));
    }
    const clean = normalizeSpeechText(text, this.options.maxChars ?? MAX_SPEECH_CHARS);
    if (!clean) {
      return Promise.resolve({
        backend: this.backend,
        elapsedMs: 0,
        skipped: true,
        textLength: 0,
      });
    }
    const generation = this.generation;
    const timeoutMs = timeoutFor(clean.length, options.timeoutMs ?? this.options.timeoutMs);
    const textLength = clean.length;
    const run = this.queue.then(async () => {
      if (this.disposed) {
        throw new VoiceError("tts_disposed", "TTS engine has been disposed.");
      }
      if (generation !== this.generation) {
        throw new VoiceError("tts_stopped", "Speech was interrupted.");
      }
      const lang = (options.lang ?? detectSpeechLanguage(clean, "en")).trim();
      const request: Record<string, unknown> = { id: "", op: "speak", text: clean };
      if (this.options.voice) request.voice = this.options.voice;
      if (lang) request.lang = lang;
      if (this.options.volume !== undefined) request.volume = this.options.volume;
      if (this.options.rate !== undefined) request.rate = this.options.rate;
      const record = await this.send(request, timeoutMs, generation);
      if (generation !== this.generation) {
        throw new VoiceError("tts_stopped", "Speech was interrupted.");
      }
      const result =
        typeof record.result === "object" && record.result !== null
          ? (record.result as Record<string, unknown>)
          : {};
      const reported =
        typeof result.elapsedMs === "number" && Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0
          ? result.elapsedMs
          : 0;
      return {
        backend: "sapi",
        ...(typeof result.voice === "string" && result.voice ? { voice: result.voice } : {}),
        elapsedMs: Math.round(reported * 100) / 100,
        skipped: result.skipped === true,
        textLength,
      } satisfies TtsResult;
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  playWav(
    wavBuffer: Buffer,
    voiceName = "",
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<{ elapsedMs: number }> {
    if (this.disposed) {
      return Promise.reject(new VoiceError("tts_disposed", "TTS engine has been disposed."));
    }
    if (!wavBuffer || wavBuffer.length < 44) {
      return Promise.reject(new VoiceError("tts_invalid_wav", "Invalid WAV audio buffer."));
    }
    const generation = this.generation;
    let estimatedMs = 0;
    try {
      const byteRate = wavBuffer.readUInt32LE(28);
      const dataLen = wavBuffer.readUInt32LE(40);
      if (byteRate > 0 && dataLen > 0) estimatedMs = Math.ceil((dataLen * 1000) / byteRate);
    } catch {
      estimatedMs = 0;
    }
    const effectiveTimeoutMs = Math.min(180000, Math.max(timeoutMs, estimatedMs + 15000));
    const run = this.queue.then(async () => {
      if (this.disposed) {
        throw new VoiceError("tts_disposed", "TTS engine has been disposed.");
      }
      if (generation !== this.generation) {
        throw new VoiceError("tts_stopped", "Speech was interrupted.");
      }
      const record = await this.send(
        { id: "", op: "play_wav", wavBase64: wavBuffer.toString("base64"), voice: voiceName },
        effectiveTimeoutMs,
        generation,
      );
      if (generation !== this.generation) {
        throw new VoiceError("tts_stopped", "Speech was interrupted.");
      }
      const result =
        typeof record.result === "object" && record.result !== null
          ? (record.result as Record<string, unknown>)
          : {};
      const reported =
        typeof result.elapsedMs === "number" && Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0
          ? result.elapsedMs
          : 0;
      return { elapsedMs: Math.round(reported * 100) / 100 };
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // Lists installed SAPI voices (for the settings voice picker). Never spawns
  // the bridge just to answer: if no bridge is warm, a short-lived one is
  // started through the normal request path.
  listVoices(timeoutMs = 8000): Promise<TtsVoiceInfo[]> {
    if (this.disposed) {
      return Promise.reject(new VoiceError("tts_disposed", "TTS engine has been disposed."));
    }
    const generation = this.generation;
    const run = this.queue.then(async () => {
      if (this.disposed) {
        throw new VoiceError("tts_disposed", "TTS engine has been disposed.");
      }
      const request: Record<string, unknown> = { id: "", op: "voices" };
      const record = await this.send(request, timeoutMs, generation);
      const result =
        typeof record.result === "object" && record.result !== null
          ? (record.result as Record<string, unknown>)
          : {};
      return sanitizeVoices(result.voices);
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  stop(): void {
    if (this.disposed) return;
    this.generation++;
    const child = this.child;
    const hadPending = this.pending.size > 0;
    this.rejectAll(new VoiceError("tts_stopped", "Speech was interrupted."));
    if (!child || !hadPending) return;
    // Ask the bridge to cancel the active SpeakAsync; the child stays warm so
    // the next utterance starts immediately. Response is ignored (no pending
    // entry): the caller's promise was already rejected above.
    const id = `stop-${this.nextId++}`;
    try {
      child.stdin.write(`${JSON.stringify({ id, op: "stop" })}\n`, "utf8", () => undefined);
    } catch {
      // The bridge may have exited; the next speak() spawns a fresh child.
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    const child = this.child;
    this.child = null;
    this.rejectAll(new VoiceError("tts_disposed", "TTS engine has been disposed."));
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
    const scriptPath = this.options.scriptPath ?? resolveVoiceScript("tts-bridge.ps1");
    if (!existsSync(scriptPath)) {
      throw new VoiceError("tts_unavailable", `TTS bridge script not found at ${scriptPath}.`);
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
    // Writes racing a bridge exit surface as EPIPE in the request callback;
    // swallow the stream-level error so it can never crash the host process.
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      // Diagnostics only; keep a short tail for exit errors, never log secrets.
      this.stderrTail = (this.stderrTail + chunk).slice(-400);
    });
    child.once("error", (error) => {
      if (this.child !== child) return;
      this.child = null;
      this.rejectAll(
        new VoiceError("tts_bridge_failed", `TTS bridge failed to start: ${error.message}`),
      );
    });
    child.once("exit", (code) => {
      if (this.child !== child) return;
      this.child = null;
      const detail = code === null ? "null" : String(code);
      const hint = this.stderrTail.trim().split(/\r?\n/).pop() ?? "";
      this.rejectAll(
        new VoiceError(
          "tts_bridge_exited",
          `TTS bridge exited (${detail})${hint ? `: ${hint.slice(0, 160)}` : "."}`,
        ),
      );
    });
    return child;
  }

  private send(
    payload: Record<string, unknown>,
    timeoutMs: number,
    generation: number,
  ): Promise<Record<string, unknown>> {
    if (this.disposed) {
      return Promise.reject(new VoiceError("tts_disposed", "TTS engine has been disposed."));
    }
    if (payload.op === "speak" && generation !== this.generation) {
      return Promise.reject(new VoiceError("tts_stopped", "Speech was interrupted."));
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensureChild();
    } catch (error) {
      return Promise.reject(error);
    }
    const id = String(this.nextId++);
    const startedAt = performance.now();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        // A hung SAPI child cannot be reused safely; tear it down.
        if (this.child === child) {
          this.child = null;
          try {
            child.kill();
          } catch {
            // Ignore already exited process.
          }
        }
        entry.reject(new VoiceError("tts_timeout", "TTS request timed out."));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, startedAt });
      const request = { ...payload, id };
      const writeFailed = (error?: Error | null) => {
        if (!error) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(
          new VoiceError("tts_write_failed", `TTS request could not be sent: ${error.message}`),
        );
      };
      child.stdin.write(`${JSON.stringify(request)}\n`, "utf8", writeFailed);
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
    if (record.ok !== true) {
      entry.reject(errorFromRecord(record, "tts_failed", "Local speech synthesis failed."));
      return;
    }
    entry.resolve(record);
  }

  private rejectAll(error: Error): void {
    for (const [id, entry] of [...this.pending]) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}

import { PiperTtsEngine, type PiperTtsOptions } from "./piper.ts";

export { PiperTtsEngine, type PiperTtsOptions };

export function createTtsEngine(mode: string, options: PiperTtsOptions = {}): TtsEngine | null {
  if (mode === "neural") return new PiperTtsEngine(options);
  if (mode === "system" || mode === "local") return new SapiTtsEngine(options);
  return null;
}
