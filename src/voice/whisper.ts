import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  cpSync,
  type Dirent,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VoiceError, defaultPowerShellPath, normalizeSpeechText } from "./common.ts";

// Pinned, hash-verified whisper.cpp engine build and model files. The download
// is resumable (HTTP Range) and verified against the pinned SHA-256 before
// anything is extracted or executed. Audio never leaves 127.0.0.1.
export const WHISPER_ENGINE = {
  version: "1.8.3",
  file: "whisper-blas-bin-x64.zip",
  url: "https://github.com/ggerganov/whisper.cpp/releases/download/v1.8.3/whisper-blas-bin-x64.zip",
  bytes: 16535503,
  sha256: "2c9e6b95d9b679120553631d07b97d4bb1a56668a592052838dc9e7e24769c04",
} as const;

export interface WhisperModelSpec {
  id: string;
  label: string;
  file: string;
  url: string;
  bytes: number;
  sha256: string;
}

export const WHISPER_MODELS: Record<string, WhisperModelSpec> = {
  base: {
    id: "base",
    label: "Base · çok dilli · ~60 MB",
    file: "ggml-base-q5_1.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin",
    bytes: 59707625,
    sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898",
  },
};

export function resolveWhisperModel(model?: string): WhisperModelSpec {
  if (model && Object.hasOwn(WHISPER_MODELS, model)) {
    return WHISPER_MODELS[model] as WhisperModelSpec;
  }
  return WHISPER_MODELS.base as WhisperModelSpec;
}

export type WhisperPhase =
  | "idle"
  | "downloading"
  | "verifying"
  | "extracting"
  | "starting"
  | "ready"
  | "error";

export type WhisperStep = "engine" | "model";

export interface WhisperProgress {
  phase: WhisperPhase;
  percent: number;
  receivedBytes: number;
  totalBytes: number;
  step?: WhisperStep;
  error?: string;
}

export interface WhisperStatus extends WhisperProgress {
  installed: boolean;
  ready: boolean;
  model: string;
  engine: string;
}

export interface WhisperPaths {
  dir: string;
  binDir: string;
  serverPath: string;
  modelsDir: string;
  modelPath: string;
  zipPath: string;
  extractDir: string;
}

export function resolveWhisperPaths(dataDir: string, model?: string): WhisperPaths {
  const spec = resolveWhisperModel(model);
  const dir = join(dataDir, "whisper");
  const binDir = join(dir, "bin");
  return {
    dir,
    binDir,
    serverPath: join(binDir, "whisper-server.exe"),
    modelsDir: join(dir, "models"),
    modelPath: join(dir, "models", spec.file),
    zipPath: join(dir, "engine", WHISPER_ENGINE.file),
    extractDir: join(dir, "extract"),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toError(error: unknown, fallbackCode: string, fallbackMessage: string): VoiceError {
  if (error instanceof VoiceError) return error;
  const detail = error instanceof Error && error.message ? ` (${error.message.slice(0, 160)})` : "";
  return new VoiceError(fallbackCode, `${fallbackMessage}${detail}`);
}

export async function sha256File(path: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function verifyFile(path: string, sha256: string, bytes?: number): Promise<boolean> {
  try {
    if (!existsSync(path)) return false;
    const info = statSync(path);
    if (!info.isFile()) return false;
    if (bytes !== undefined && info.size !== bytes) return false;
    const actual = await sha256File(path);
    return actual.toLowerCase() === sha256.toLowerCase();
  } catch {
    return false;
  }
}

export interface DownloadOptions {
  url: string;
  dest: string;
  bytes?: number;
  sha256: string;
  onProgress?: (receivedBytes: number) => void;
  fetchImpl?: typeof fetch;
  maxAttempts?: number;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
}

// Resumable, retry-safe verified download. Keeps a `.part` file next to the
// destination and resumes it with an HTTP Range request after a dropped
// connection; only a complete file whose SHA-256 matches is promoted.
export async function downloadVerifiedFile(options: DownloadOptions): Promise<void> {
  const {
    url,
    dest,
    bytes,
    sha256,
    onProgress,
    maxAttempts = 5,
    signal,
    idleTimeoutMs = 30000,
  } = options;
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  if (await verifyFile(dest, sha256, bytes)) {
    if (bytes !== undefined) onProgress?.(bytes);
    return;
  }
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(dest)) rmSync(dest, { force: true });
  const part = `${dest}.part`;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw new VoiceError("whisper_cancelled", "İndirme iptal edildi.");
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let writeStream: ReturnType<typeof createWriteStream> | null = null;
    try {
      let existing = existsSync(part) ? statSync(part).size : 0;
      if (bytes !== undefined && existing > bytes) {
        rmSync(part, { force: true });
        existing = 0;
      }
      if (bytes !== undefined && existing === bytes) {
        if (await verifyFile(part, sha256, bytes)) {
          rmSync(dest, { force: true });
          renameSync(part, dest);
          onProgress?.(bytes);
          return;
        }
        rmSync(part, { force: true });
        existing = 0;
      }
      const requestUrl = url;
      if (requestUrl.startsWith("file://")) {
        const source = fileURLToPath(requestUrl);
        const total = statSync(source).size;
        if (existing > total) {
          rmSync(part, { force: true });
          existing = 0;
        }
        onProgress?.(existing);
        await new Promise<void>((resolve, reject) => {
          const rs = createReadStream(source, { start: existing });
          const ws = createWriteStream(part, { flags: "a" });
          ws.on("error", reject);
          ws.on("finish", () => resolve());
          rs.on("error", reject);
          let received = existing;
          let lastReport = 0;
          rs.on("data", (chunk) => {
            received += chunk.length;
            if (received - lastReport >= 512 * 1024 || received === total) {
              lastReport = received;
              onProgress?.(received);
            }
          });
          rs.pipe(ws);
        });
        if (!(await verifyFile(part, sha256, bytes))) {
          rmSync(part, { force: true });
          throw new Error("hash_mismatch");
        }
        rmSync(dest, { force: true });
        renameSync(part, dest);
        return;
      }

      const headers: Record<string, string> = {};
      if (existing > 0) headers.Range = `bytes=${existing}-`;
      const res = await fetchImpl(url, {
        headers,
        redirect: "follow",
        ...(signal ? { signal } : {}),
      });
      if (res.status === 416) {
        // The partial file no longer matches the remote size; restart cleanly.
        rmSync(part, { force: true });
        throw new Error("range_not_satisfiable");
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const append = existing > 0 && res.status === 206;
      if (!append) existing = 0;
      const body = res.body;
      if (!body) throw new Error("empty_body");
      reader = body.getReader();
      writeStream = createWriteStream(part, { flags: append ? "a" : "w" });
      let received = existing;
      let lastReport = existing;
      let lastWrite: Promise<void> = Promise.resolve();
      onProgress?.(received);
      while (true) {
        const readPromise = reader.read();
        const timeout = new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error("stream_stalled")), idleTimeoutMs);
          timer.unref?.();
          readPromise.then(
            () => clearTimeout(timer),
            () => clearTimeout(timer),
          );
        });
        const { done, value } = await Promise.race([readPromise, timeout]);
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const chunk = Buffer.from(value);
        lastWrite = new Promise<void>((resolve, reject) => {
          writeStream!.write(chunk, (error) => (error ? reject(error) : resolve()));
        });
        await lastWrite;
        received += chunk.byteLength;
        if (received - lastReport >= 256 * 1024) {
          lastReport = received;
          onProgress?.(received);
        }
      }
      await new Promise<void>((resolve, reject) => {
        writeStream!.once("error", reject);
        writeStream!.end(() => resolve());
      });
      writeStream = null;
      try {
        reader.releaseLock();
      } catch {
        // Lock already released.
      }
      reader = null;
      onProgress?.(received);
      if (bytes !== undefined && received < bytes) {
        throw new Error(`incomplete:${received}/${bytes}`);
      }
      const actual = await sha256File(part);
      if (actual.toLowerCase() !== sha256.toLowerCase()) {
        rmSync(part, { force: true });
        throw new Error("hash_mismatch");
      }
      rmSync(dest, { force: true });
      renameSync(part, dest);
      return;
    } catch (error) {
      lastError = error;
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel failure on a broken stream.
        }
      }
      if (writeStream) {
        const stream = writeStream;
        writeStream = null;
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          stream.once("close", done);
          stream.once("error", done);
          const fallback = setTimeout(done, 250);
          fallback.unref?.();
          try {
            stream.destroy();
          } catch {
            done();
          }
        });
      }
      if (signal?.aborted) throw new VoiceError("whisper_cancelled", "İndirme iptal edildi.");
      if (attempt >= maxAttempts) break;
      await sleep(Math.min(4000, 350 * attempt * attempt));
    }
  }
  throw toError(
    lastError,
    "whisper_download_failed",
    "Yerel Whisper bileşenleri indirilemedi",
  );
}

function runProcess(
  exe: string,
  args: string[],
  timeoutMs = 120000,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(exe, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    } catch (error) {
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // Ignore already exited process.
      }
      reject(new Error(`${exe} timed out`));
    }, timeoutMs);
    timer.unref?.();
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("error", () => {
      // Diagnostics only; a broken pipe during teardown must not crash the host.
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-800);
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stderr: stderr.trim() });
    });
  });
}

function findFileRecursive(root: string, fileName: string, maxDepth: number): string | null {
  if (maxDepth < 0) return null;
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true }) as Dirent[];
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.toLowerCase() === fileName.toLowerCase()) {
      return join(root, entry.name);
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findFileRecursive(join(root, entry.name), fileName, maxDepth - 1);
    if (found) return found;
  }
  return null;
}

async function extractEngineZip(
  zipPath: string,
  extractDir: string,
  binDir: string,
): Promise<void> {
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  let extracted = false;
  try {
    const tar = process.env.SystemRoot
      ? join(process.env.SystemRoot, "System32", "tar.exe")
      : "tar.exe";
    const result = await runProcess(tar, ["-xf", zipPath, "-C", extractDir]);
    extracted = result.code === 0;
  } catch {
    extracted = false;
  }
  if (!extracted) {
    const ps = defaultPowerShellPath();
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    const command = `Expand-Archive -LiteralPath ${quote(zipPath)} -DestinationPath ${quote(extractDir)} -Force`;
    const result = await runProcess(ps, [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      command,
    ]);
    if (result.code !== 0) {
      throw new VoiceError(
        "whisper_extract_failed",
        `Whisper arşivi açılamadı${result.stderr ? `: ${result.stderr.slice(-160)}` : "."}`,
      );
    }
  }
  const serverExe = findFileRecursive(extractDir, "whisper-server.exe", 4);
  if (!serverExe) {
    throw new VoiceError("whisper_extract_failed", "Whisper arşivinde whisper-server.exe bulunamadı.");
  }
  const sourceDir = dirname(serverExe);
  const staging = `${binDir}.tmp`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(dirname(binDir), { recursive: true });
  cpSync(sourceDir, staging, { recursive: true });
  if (!existsSync(join(staging, "whisper-server.exe"))) {
    rmSync(staging, { recursive: true, force: true });
    throw new VoiceError("whisper_extract_failed", "Whisper motoru kopyalanamadı.");
  }
  if (existsSync(binDir)) rmSync(binDir, { recursive: true, force: true });
  renameSync(staging, binDir);
  rmSync(extractDir, { recursive: true, force: true });
}

function normalizeLanguage(language: string | undefined): string {
  const raw = (language ?? "auto").trim().toLowerCase();
  if (!raw || raw === "auto") return "auto";
  if (!/^[a-z]{2,3}(-[a-z]{2,4})?$/.test(raw)) return "auto";
  return raw.split("-")[0] ?? "auto";
}

export interface WhisperTranscribeOptions {
  language?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WhisperTranscribeResult {
  backend: "whisper.cpp";
  text: string;
  elapsedMs: number;
}

export type WhisperSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: ["ignore", "pipe", "pipe"]; windowsHide: boolean },
) => ChildProcess;

export interface WhisperServerOptions {
  serverPath: string;
  modelPath: string;
  threads?: number;
  startupTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  spawnImpl?: WhisperSpawn;
}

// Loopback-only whisper.cpp HTTP server child. One transcription runs at a
// time; callers are serialized so interim partials never pile up behind a
// final utterance.
export class WhisperServer {
  private readonly options: WhisperServerOptions;
  private child: ChildProcess | null = null;
  private port: number | null = null;
  private starting: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private stderrTail = "";
  private disposed = false;

  constructor(options: WhisperServerOptions) {
    this.options = { ...options };
  }

  get running(): boolean {
    return this.child !== null && this.port !== null;
  }

  get threads(): number {
    return this.options.threads ?? 4;
  }

  async configure(threads: number): Promise<void> {
    const next = Math.min(32, Math.max(1, Math.round(threads)));
    if (next === this.threads) return;
    await this.stop();
    this.options.threads = next;
  }

  async ensureStarted(): Promise<void> {
    if (this.disposed) throw new VoiceError("whisper_disposed", "Whisper motoru kapatıldı.");
    if (this.child && this.port !== null) return;
    if (this.starting) return await this.starting;
    this.starting = this.startInternal().finally(() => {
      this.starting = null;
    });
    return await this.starting;
  }

  private async pickPort(): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
      const srv = createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const address = srv.address();
        const port = typeof address === "object" && address ? address.port : 0;
        srv.close((error) => {
          if (error) reject(error);
          else if (!port) reject(new Error("Could not allocate a loopback port."));
          else resolve(port);
        });
      });
    });
  }

  private async startInternal(): Promise<void> {
    if (!existsSync(this.options.serverPath)) {
      throw new VoiceError("whisper_unavailable", "Whisper motoru kurulu değil.");
    }
    if (!existsSync(this.options.modelPath)) {
      throw new VoiceError("whisper_unavailable", "Whisper modeli kurulu değil.");
    }
    const port = await this.pickPort();
    const threads = this.threads;
    const spawnImpl = this.options.spawnImpl ?? (spawn as unknown as WhisperSpawn);
    const child = spawnImpl(
      this.options.serverPath,
      [
        "-m",
        this.options.modelPath,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "-l",
        "auto",
        "-sns",
        "-t",
        String(threads),
      ],
      {
        cwd: dirname(this.options.serverPath),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    this.child = child;
    this.port = port;
    this.stderrTail = "";
    child.stdout?.on("data", () => {});
    child.stdout?.on("error", () => {
      // Server output is discarded; broken pipes during shutdown are ignored.
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("error", () => {
      // Server diagnostics only; a broken pipe during shutdown is ignored.
    });
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-600);
    });
    child.once("error", () => {
      if (this.child === child) {
        this.child = null;
        this.port = null;
      }
    });
    child.once("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.port = null;
      }
    });

    const timeoutMs = this.options.startupTimeoutMs ?? 15000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.child !== child || this.port === null) {
        throw new VoiceError(
          "whisper_start_failed",
          `Whisper sunucusu başlatılamadı${this.stderrTail ? `: ${this.stderrTail.trim().split(/\r?\n/).pop()?.slice(0, 160)}` : "."}`,
        );
      }
      try {
        const fetchImpl = this.options.fetchImpl ?? ((input, init) => fetch(input, init));
        const res = await fetchImpl(`http://127.0.0.1:${port}/`, {
          signal: AbortSignal.timeout(750),
        });
        if (res.status === 200) return;
      } catch {
        // Server is still loading the model; poll again.
      }
      await sleep(150);
    }
    await this.stop();
    throw new VoiceError("whisper_start_failed", "Whisper sunucusu zamanında hazır olmadı.");
  }

  transcribe(
    wav: Buffer,
    options: WhisperTranscribeOptions = {},
  ): Promise<WhisperTranscribeResult> {
    if (this.disposed) {
      return Promise.reject(new VoiceError("whisper_disposed", "Whisper motoru kapatıldı."));
    }
    if (!wav || wav.byteLength <= 44) {
      return Promise.resolve({ backend: "whisper.cpp", text: "", elapsedMs: 0 });
    }
    const run = this.queue.then(() => this.runTranscribe(wav, options));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runTranscribe(
    wav: Buffer,
    options: WhisperTranscribeOptions,
  ): Promise<WhisperTranscribeResult> {
    if (this.disposed) throw new VoiceError("whisper_disposed", "Whisper motoru kapatıldı.");
    if (options.signal?.aborted) throw new VoiceError("stt_stopped", "Konuşma tanıma durduruldu.");
    await this.ensureStarted();
    const port = this.port;
    if (port === null) throw new VoiceError("whisper_unavailable", "Whisper sunucusu çalışmıyor.");
    const startedAt = performance.now();
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
    form.append("response_format", "json");
    form.append("language", normalizeLanguage(options.language));
    form.append("temperature", "0.0");
    let res: Response;
    try {
      const fetchImpl = this.options.fetchImpl ?? ((input, init) => fetch(input, init));
      const signals: AbortSignal[] = [AbortSignal.timeout(options.timeoutMs ?? 30000)];
      if (options.signal) signals.push(options.signal);
      res = await fetchImpl(`http://127.0.0.1:${port}/inference`, {
        method: "POST",
        body: form,
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw new VoiceError("stt_stopped", "Konuşma tanıma durduruldu.");
      }
      throw new VoiceError(
        "whisper_failed",
        `Whisper isteği başarısız${error instanceof Error ? `: ${error.message.slice(0, 160)}` : "."}`,
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new VoiceError(
        "whisper_failed",
        `Whisper hata döndürdü (${res.status})${text ? `: ${text.slice(0, 140)}` : "."}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      throw new VoiceError("whisper_failed", "Whisper yanıtı okunamadı.");
    }
    const rawText =
      typeof parsed === "object" && parsed !== null && typeof (parsed as { text?: unknown }).text === "string"
        ? ((parsed as { text: string }).text)
        : "";
    const text = normalizeSpeechText(rawText, 1000);
    return {
      backend: "whisper.cpp",
      text,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.port = null;
    if (!child) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      child.once("exit", done);
      try {
        child.kill();
      } catch {
        done();
      }
      if (!settled) {
        timer = setTimeout(done, 800);
        timer.unref?.();
      }
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }
}

export interface WhisperServiceOptions {
  dataDir: string;
  model?: string;
  threads?: number;
  fetchImpl?: typeof fetch;
  zipUrl?: string;
  modelUrl?: string;
  onProgress?: (status: WhisperProgress) => void;
  // Self-test seam: production wiring always pins the release constants above.
  engineDigest?: { bytes: number; sha256: string };
  modelDigest?: { bytes: number; sha256: string };
  spawnImpl?: WhisperSpawn;
}

const ENGINE_STEP_WEIGHT = 0.22;

// Manages the local whisper.cpp installation under <dataDir>/whisper:
// on-demand resumable download, verification, extraction and the loopback
// server lifecycle. Nothing here touches the network unless install() runs.
export class WhisperService {
  private readonly options: WhisperServiceOptions;
  private readonly modelSpec: WhisperModelSpec;
  private readonly paths: WhisperPaths;
  private readonly engineBytes: number;
  private readonly engineSha256: string;
  private readonly modelBytes: number;
  private readonly modelSha256: string;
  private server: WhisperServer | null = null;
  private installPromise: Promise<void> | null = null;
  private state: WhisperProgress;
  private disposed = false;

  constructor(options: WhisperServiceOptions) {
    this.options = options;
    this.modelSpec = resolveWhisperModel(options.model);
    this.paths = resolveWhisperPaths(options.dataDir, this.modelSpec.id);
    this.engineBytes = options.engineDigest?.bytes ?? WHISPER_ENGINE.bytes;
    this.engineSha256 = options.engineDigest?.sha256 ?? WHISPER_ENGINE.sha256;
    this.modelBytes = options.modelDigest?.bytes ?? this.modelSpec.bytes;
    this.modelSha256 = options.modelDigest?.sha256 ?? this.modelSpec.sha256;
    this.state = {
      phase: "idle",
      percent: 0,
      receivedBytes: 0,
      totalBytes: this.engineBytes + this.modelBytes,
      step: "engine",
    };
  }

  get pathsInfo(): WhisperPaths {
    return this.paths;
  }

  isInstalled(): boolean {
    return existsSync(this.paths.serverPath) && existsSync(this.paths.modelPath);
  }

  status(): WhisperStatus {
    const ready = this.server?.running === true && this.isInstalled();
    return {
      ...this.state,
      installed: this.isInstalled(),
      ready,
      model: this.modelSpec.id,
      engine: "whisper.cpp",
    };
  }

  private emit(patch: Partial<WhisperProgress>): void {
    this.state = { ...this.state, ...patch };
    try {
      this.options.onProgress?.({ ...this.state });
    } catch {
      // Progress listeners must never break installation.
    }
  }

  async install(): Promise<void> {
    if (this.disposed) throw new VoiceError("whisper_disposed", "Whisper servisi kapatıldı.");
    if (this.installPromise) return await this.installPromise;
    this.installPromise = this.installInternal().finally(() => {
      this.installPromise = null;
    });
    return await this.installPromise;
  }

  private async installInternal(): Promise<void> {
    const engineBytes = this.engineBytes;
    const modelBytes = this.modelBytes;
    const total = engineBytes + modelBytes;
    const engineUrl = this.options.zipUrl ?? WHISPER_ENGINE.url;
    const modelUrl = this.options.modelUrl ?? this.modelSpec.url;
    const fetchImpl = this.options.fetchImpl;
    try {
      this.emit({
        phase: "downloading",
        step: "engine",
        percent: 0,
        receivedBytes: 0,
        totalBytes: total,
        error: undefined,
      });
      let lastEmit = 0;
      const reportEngine = (received: number) => {
        const now = Date.now();
        if (now - lastEmit < 180 && received < engineBytes) return;
        lastEmit = now;
        this.emit({
          phase: "downloading",
          step: "engine",
          receivedBytes: received,
          percent: Math.min(100, Math.round((received / total) * 100)),
        });
      };
      await downloadVerifiedFile({
        url: engineUrl,
        dest: this.paths.zipPath,
        bytes: engineBytes,
        sha256: this.engineSha256,
        onProgress: reportEngine,
        ...(fetchImpl ? { fetchImpl } : {}),
      });

      this.emit({
        phase: "downloading",
        step: "model",
        receivedBytes: engineBytes,
        percent: Math.round((engineBytes / total) * 100),
      });
      await downloadVerifiedFile({
        url: modelUrl,
        dest: this.paths.modelPath,
        bytes: modelBytes,
        sha256: this.modelSha256,
        onProgress: (received) => {
          const now = Date.now();
          if (now - lastEmit < 180 && received < modelBytes) return;
          lastEmit = now;
          this.emit({
            phase: "downloading",
            step: "model",
            receivedBytes: engineBytes + received,
            percent: Math.min(100, Math.round(((engineBytes + received) / total) * 100)),
          });
        },
        ...(fetchImpl ? { fetchImpl } : {}),
      });

      this.emit({ phase: "verifying", receivedBytes: total, percent: 100 });
      if (!existsSync(this.paths.serverPath)) {
        this.emit({ phase: "extracting", percent: 100 });
        await extractEngineZip(this.paths.zipPath, this.paths.extractDir, this.paths.binDir);
      }
      if (!this.isInstalled()) {
        throw new VoiceError("whisper_install_failed", "Whisper kurulumu tamamlanamadı.");
      }
      this.emit({ phase: "idle", percent: 100, receivedBytes: total, error: undefined });
    } catch (error) {
      const voiceError = toError(error, "whisper_install_failed", "Whisper kurulumu başarısız");
      this.emit({ phase: "error", error: voiceError.message });
      throw voiceError;
    }
  }

  async configure(options: { threads?: number; model?: string }): Promise<void> {
    if (options.threads !== undefined) {
      this.options.threads = options.threads;
      if (this.server) await this.server.configure(options.threads);
    }
  }

  async ensureReady(): Promise<WhisperServer> {
    if (this.disposed) throw new VoiceError("whisper_disposed", "Whisper servisi kapatıldı.");
    if (!existsSync(this.paths.serverPath) || !existsSync(this.paths.modelPath)) {
      throw new VoiceError("whisper_not_installed", "Yerel Whisper henüz kurulu değil.");
    }
    if (!this.server) {
      this.server = new WhisperServer({
        serverPath: this.paths.serverPath,
        modelPath: this.paths.modelPath,
        threads: this.options.threads ?? 4,
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.spawnImpl ? { spawnImpl: this.options.spawnImpl } : {}),
      });
    }
    try {
      await this.server.ensureStarted();
    } catch (error) {
      this.emit({ phase: "error", error: error instanceof Error ? error.message : "Whisper başlatılamadı." });
      throw toError(error, "whisper_start_failed", "Whisper sunucusu başlatılamadı");
    }
    this.emit({ phase: "ready", percent: 100, receivedBytes: this.state.totalBytes, error: undefined });
    return this.server;
  }

  async transcribe(
    wav: Buffer,
    options: WhisperTranscribeOptions = {},
  ): Promise<WhisperTranscribeResult> {
    const server = await this.ensureReady();
    return await server.transcribe(wav, options);
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    try {
      await server.dispose();
    } finally {
      if (this.server === server) this.server = null;
      if (this.state.phase === "ready") {
        this.emit({ phase: "idle" });
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }
}
