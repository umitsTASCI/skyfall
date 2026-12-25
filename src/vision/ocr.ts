import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type OcrBackend = "windows" | "tesseract" | "off";

export interface OcrFrameInput {
  data: Uint8Array;
  width: number;
  height: number;
}

export interface OcrLine {
  text: string;
  // Pixel coordinates relative to the recognized frame.
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrResult {
  backend: string;
  language?: string;
  width: number;
  height: number;
  text: string;
  lines: OcrLine[];
  elapsedMs: number;
}

export interface OcrEngine {
  readonly backend: string;
  recognize(frame: OcrFrameInput, options?: { timeoutMs?: number }): Promise<OcrResult>;
  dispose(): void;
}

export class OcrError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "OcrError";
    this.code = code;
  }
}

export interface OcrEngineOptions {
  scriptPath?: string;
  powershellPath?: string;
  timeoutMs?: number;
  maxChunkChars?: number;
}

const MAX_IMAGE_DIMENSION = 10000;
const MAX_FRAME_BYTES = 48 * 1024 * 1024;
const MAX_LINES = 256;
const MAX_LINE_TEXT = 200;
const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_CHUNK_CHARS = 200_000;

function defaultScriptPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "ocr-bridge.ps1");
}

function defaultPowerShellPath(): string {
  if (process.env.SKYFALL_POWERSHELL_PATH) return process.env.SKYFALL_POWERSHELL_PATH;
  const root = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  const full = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(full) ? full : "powershell.exe";
}

function bridgeEnv(): NodeJS.ProcessEnv {
  const allow = [
    "SystemRoot",
    "WINDIR",
    "PATH",
    "PATHEXT",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "PSModulePath",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allow) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function normalizeOcrText(value: unknown, maxLength = MAX_LINE_TEXT): string {
  if (typeof value !== "string") return "";
  let out = "";
  let pendingSpace = false;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 32 || /\s/.test(ch)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += ch;
    if (out.length >= maxLength) break;
  }
  return out.trim().slice(0, maxLength);
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function sanitizeOcrResult(
  raw: unknown,
  frame: { width: number; height: number },
  elapsedFallbackMs: number,
): OcrResult {
  if (typeof raw !== "object" || raw === null) {
    throw new OcrError("ocr_invalid_response", "OCR bridge returned an invalid result.");
  }
  const record = raw as Record<string, unknown>;
  const rawLines = Array.isArray(record.lines) ? record.lines : [];
  const lines: OcrLine[] = [];
  for (const item of rawLines) {
    if (lines.length >= MAX_LINES) break;
    if (typeof item !== "object" || item === null) continue;
    const line = item as Record<string, unknown>;
    const text = normalizeOcrText(line.text);
    const x = finite(line.x);
    const y = finite(line.y);
    const width = finite(line.width);
    const height = finite(line.height);
    if (!text || x === null || y === null || width === null || height === null) continue;
    const left = Math.min(frame.width, Math.max(0, x));
    const top = Math.min(frame.height, Math.max(0, y));
    const right = Math.min(frame.width, Math.max(0, x + width));
    const bottom = Math.min(frame.height, Math.max(0, y + height));
    if (right - left < 1 || bottom - top < 1) continue;
    lines.push({ text, x: left, y: top, width: right - left, height: bottom - top });
  }
  const joined = lines
    .map((line) => line.text)
    .join("\n")
    .slice(0, 4000);
  const declared = normalizeOcrText(record.text, 4000).replace(/ /g, " ");
  const text = joined.length > 0 ? joined : declared;
  const reported = finite(record.elapsedMs);
  return {
    backend:
      typeof record.engine === "string"
        ? record.engine
        : typeof record.backend === "string"
          ? record.backend
          : "windows-ocr",
    ...(typeof record.language === "string" && record.language
      ? { language: record.language.slice(0, 32) }
      : {}),
    width: frame.width,
    height: frame.height,
    text,
    lines,
    elapsedMs: reported !== null && reported >= 0 ? reported : elapsedFallbackMs,
  };
}

function validateFrame(frame: OcrFrameInput): void {
  if (
    !frame ||
    !Number.isInteger(frame.width) ||
    !Number.isInteger(frame.height) ||
    frame.width <= 0 ||
    frame.height <= 0 ||
    frame.width > MAX_IMAGE_DIMENSION ||
    frame.height > MAX_IMAGE_DIMENSION
  ) {
    throw new OcrError("ocr_invalid_frame", "OCR frame dimensions are out of range.");
  }
  if (!(frame.data instanceof Uint8Array)) {
    throw new OcrError("ocr_invalid_frame", "OCR frame data must be bytes.");
  }
  const expected = frame.width * frame.height * 4;
  if (expected > MAX_FRAME_BYTES || frame.data.length !== expected) {
    throw new OcrError(
      "ocr_invalid_frame",
      "OCR frame must contain width * height * 4 BGRA bytes.",
    );
  }
}

interface PendingOcr {
  resolve: (value: OcrResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  frame: { width: number; height: number };
  startedAt: number;
  child: ChildProcessWithoutNullStreams;
}

// Local-only OCR engine backed by the built-in Windows.Media.Ocr recognizer.
// A single Windows PowerShell 5.1 child process is kept warm and receives
// base64-chunked BGRA frames over stdin; frames stay in memory and are never
// written to disk. Requests are serialized so one frame is recognized at a time.
export class WindowsOcrEngine implements OcrEngine {
  readonly backend = "windows-ocr";
  private readonly options: OcrEngineOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, PendingOcr>();
  private stdoutBuffer = "";
  private stderrTail = "";
  private nextId = 1;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: OcrEngineOptions = {}) {
    this.options = options;
  }

  recognize(frame: OcrFrameInput, options: { timeoutMs?: number } = {}): Promise<OcrResult> {
    if (this.disposed) {
      return Promise.reject(new OcrError("ocr_disposed", "OCR engine has been disposed."));
    }
    try {
      validateFrame(frame);
    } catch (error) {
      return Promise.reject(error);
    }
    const copy: OcrFrameInput = {
      width: frame.width,
      height: frame.height,
      data: frame.data,
    };
    const timeoutMs = Math.max(500, options.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const run = this.queue.then(() => this.send(copy, timeoutMs));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = null;
    this.rejectAll(new OcrError("ocr_disposed", "OCR engine has been disposed."));
    if (child) {
      try {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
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
    const scriptPath = this.options.scriptPath ?? defaultScriptPath();
    if (!existsSync(scriptPath)) {
      throw new OcrError("ocr_unavailable", `OCR bridge script not found at ${scriptPath}.`);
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
    // Writes racing a bridge exit must never become uncaught stream errors in
    // the host process; reject the affected request instead.
    child.stdin.on("error", (error: Error) => this.handleStdinError(child, error));
    child.stdout.on("error", (error: Error) => this.handleOutputError(child, error));
    child.stderr.on("error", () => {
      // Diagnostics only; a broken diagnostic pipe is ignored.
    });
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      // Diagnostics only; keep a short tail for exit errors, never log secrets.
      this.stderrTail = (this.stderrTail + chunk).slice(-400);
    });
    child.once("error", (error) => {
      if (this.child === child) this.child = null;
      this.rejectAll(new OcrError("ocr_bridge_failed", `OCR bridge failed to start: ${error.message}`), child);
    });
    child.once("exit", (code) => {
      if (this.child === child) this.child = null;
      const detail = code === null ? "null" : String(code);
      const hint = this.stderrTail.trim().split(/\r?\n/).pop() ?? "";
      this.rejectAll(
        new OcrError("ocr_bridge_exited", `OCR bridge exited (${detail})${hint ? `: ${hint.slice(0, 160)}` : "."}`),
        child,
      );
    });
    return child;
  }

  private handleStdinError(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child !== child) return;
    this.child = null;
    this.rejectAll(new OcrError("ocr_write_failed", `OCR request could not be sent: ${error.message}`), child);
    try {
      child.kill();
    } catch {
      // Process may already be gone.
    }
  }

  private handleOutputError(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child !== child) return;
    this.child = null;
    this.rejectAll(
      new OcrError("ocr_bridge_failed", `OCR bridge output stream failed: ${error.message}`),
      child,
    );
    try {
      child.kill();
    } catch {
      // Process may already be gone.
    }
  }

  private send(frame: OcrFrameInput, timeoutMs: number): Promise<OcrResult> {
    if (this.disposed) {
      return Promise.reject(new OcrError("ocr_disposed", "OCR engine has been disposed."));
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensureChild();
    } catch (error) {
      return Promise.reject(error);
    }
    const stdin = child.stdin;
    if (stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(new OcrError("ocr_bridge_exited", "OCR bridge input is closed."));
    }
    const id = String(this.nextId++);
    const base64 = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.length).toString(
      "base64",
    );
    const chunkChars = Math.max(16_000, this.options.maxChunkChars ?? DEFAULT_CHUNK_CHARS);
    const chunks: string[] = [];
    for (let offset = 0; offset < base64.length; offset += chunkChars) {
      chunks.push(base64.slice(offset, offset + chunkChars));
    }
    if (chunks.length === 0) chunks.push("");
    const startedAt = performance.now();

    return new Promise<OcrResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.reject(new OcrError("ocr_timeout", "OCR request timed out."));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        frame: { width: frame.width, height: frame.height },
        startedAt,
        child,
      });
      const header = JSON.stringify({
        id,
        width: frame.width,
        height: frame.height,
        chunks: chunks.length,
      });
      const writeFailed = (error?: Error | null) => {
        if (!error) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new OcrError("ocr_write_failed", `OCR request could not be sent: ${error.message}`));
      };
      const writeChunk = (text: string, callback: (error?: Error | null) => void): void => {
        try {
          stdin.write(text, "utf8", callback);
        } catch (error) {
          callback(error instanceof Error ? error : new Error("OCR write failed."));
        }
      };
      writeChunk(`${header}\n`, (error) => {
        if (error) {
          writeFailed(error);
          return;
        }
        writeChunk(`${chunks.join("\n")}\n`, writeFailed);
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
    const elapsed = Math.max(0, performance.now() - entry.startedAt);
    if (record.ok !== true) {
      const error = record.error as { code?: unknown; message?: unknown } | undefined;
      entry.reject(
        new OcrError(
          typeof error?.code === "string" ? error.code : "ocr_failed",
          typeof error?.message === "string" && error.message
            ? error.message
            : "Windows OCR failed.",
        ),
      );
      return;
    }
    try {
      entry.resolve(sanitizeOcrResult(record.result, entry.frame, elapsed));
    } catch (error) {
      entry.reject(error instanceof Error ? error : new OcrError("ocr_invalid_response", "Invalid OCR result."));
    }
  }

  private rejectAll(error: Error, child?: ChildProcessWithoutNullStreams): void {
    for (const [id, entry] of [...this.pending]) {
      if (child && entry.child !== child) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}

// Placeholder for the optional external Tesseract backend: it fails clearly
// instead of pretending to work when the binary is not wired in this build.
export class UnavailableOcrEngine implements OcrEngine {
  readonly backend: string;
  private readonly reason: string;

  constructor(backend: string, message: string) {
    this.backend = backend;
    this.reason = message;
  }

  recognize(): Promise<OcrResult> {
    return Promise.reject(new OcrError("ocr_backend_unavailable", this.reason));
  }

  dispose(): void {}
}

export function createOcrEngine(backend: OcrBackend | string, options: OcrEngineOptions = {}): OcrEngine | null {
  if (backend === "windows") return new WindowsOcrEngine(options);
  if (backend === "tesseract") {
    return new UnavailableOcrEngine(
      "tesseract",
      "Tesseract arka ucu bu sürümde bağlı değil; OCR için Windows OCR seçin.",
    );
  }
  return null;
}
