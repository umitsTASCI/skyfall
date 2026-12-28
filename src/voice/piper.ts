import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { VoiceError, defaultPowerShellPath, normalizeSpeechText } from "./common.ts";
import {
  PIPER_LANGUAGE_VOICES,
  detectSpeechLanguage,
  piperModelUrls,
  resolvePiperVoiceForText,
  type PiperVoiceSpec,
} from "./language-detect.ts";
import {
  SapiTtsEngine,
  type SapiTtsOptions,
  type TtsEngine,
  type TtsResult,
  type TtsSpeakOptions,
  type TtsVoiceInfo,
} from "./tts.ts";

export const PIPER_WINDOWS_ZIP_URL =
  "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip";

export interface PiperTtsOptions extends SapiTtsOptions {
  dataDir?: string;
  piperBinaryPath?: string;
  fallbackLanguage?: string;
  allowDownload?: boolean;
  waitForDownload?: boolean;
  fetchImpl?: typeof fetch;
  playWav?: (wavBuffer: Buffer, voiceName: string, timeoutMs?: number) => Promise<{ elapsedMs: number }>;
  fallbackEngine?: TtsEngine;
}

function defaultPiperDataDir(): string {
  const base = process.env.LOCALAPPDATA ?? join(homedir(), ".skyfall");
  return join(base, "Skyfall", "tts", "piper");
}

function findPiperExe(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const direct = join(dir, "piper.exe");
  if (existsSync(direct)) return direct;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const nested = findPiperExe(join(dir, entry.name));
        if (nested) return nested;
      }
    }
  } catch {
    return null;
  }
  return null;
}

// Official piper.exe (2023.11.14-2) crashes with exit code 3221226505 on 22+
// HuggingFace voice configs whose phoneme_id_map contains multi-codepoint keys
// such as "aɪ", "aʊ", "ɔɪ", "eɪ", "oʊ". Strip non-single-codepoint entries in
// place atomically so every multilingual model loads cleanly.
export function sanitizePiperModelJson(jsonPath: string): number {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(jsonPath, "utf8")) as Record<string, unknown>;
  } catch {
    return 0;
  }
  const map = raw.phoneme_id_map;
  if (typeof map !== "object" || map === null || Array.isArray(map)) return 0;
  const record = map as Record<string, unknown>;
  let stripped = 0;
  for (const key of Object.keys(record)) {
    if ([...key].length !== 1) {
      delete record[key];
      stripped++;
    }
  }
  if (stripped === 0) return 0;
  const temp = `${jsonPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, JSON.stringify(raw), "utf8");
  try {
    renameSync(temp, jsonPath);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Ignore cleanup error.
    }
    throw error;
  }
  return stripped;
}

export function rateToLengthScale(rate: number | undefined): number {
  const clamped = Math.max(-10, Math.min(10, Math.round(rate ?? 0)));
  return Math.round(Math.max(0.6, Math.min(1.6, 1.0 - clamped * 0.04)) * 100) / 100;
}

export function buildWavBuffer(pcm16: Buffer, sampleRate: number, volumePercent = 100): Buffer {
  const evenLen = pcm16.length & ~1;
  const out = Buffer.alloc(44 + evenLen);
  const safeRate = Number.isFinite(sampleRate) && sampleRate >= 8000 ? Math.round(sampleRate) : 22050;
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + evenLen, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // mono
  out.writeUInt32LE(safeRate, 24);
  out.writeUInt32LE(safeRate * 2, 28); // byte rate
  out.writeUInt16LE(2, 32); // block align
  out.writeUInt16LE(16, 34); // bits per sample
  out.write("data", 36, "ascii");
  out.writeUInt32LE(evenLen, 40);

  const clampedVol = Math.max(0, Math.min(100, volumePercent));
  if (clampedVol >= 100) {
    pcm16.copy(out, 44, 0, evenLen);
  } else if (clampedVol > 0) {
    const gain = clampedVol / 100;
    for (let i = 0; i < evenLen; i += 2) {
      const sample = pcm16.readInt16LE(i);
      const scaled = Math.max(-32768, Math.min(32767, Math.round(sample * gain)));
      out.writeInt16LE(scaled, 44 + i);
    }
  }
  return out;
}

function readSampleRate(jsonPath: string): number {
  try {
    const raw = JSON.parse(readFileSync(jsonPath, "utf8")) as { audio?: { sample_rate?: unknown } };
    const sr = raw.audio?.sample_rate;
    if (typeof sr === "number" && Number.isFinite(sr) && sr >= 8000 && sr <= 48000) return sr;
  } catch {
    // Default Piper sample rate.
  }
  return 22050;
}

function extractArchive(zipPath: string, destDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ps = defaultPowerShellPath();
    const cmd = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
    const child = spawn(ps, ["-NoProfile", "-NonInteractive", "-Command", cmd], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (chunk: Buffer) => {
      err = (err + chunk.toString("utf8")).slice(-400);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Expand-Archive failed (${code ?? "null"}): ${err.trim()}`));
    });
  });
}

async function downloadToFile(url: string, targetPath: string, fetchImpl: typeof fetch): Promise<void> {
  const response = await fetchImpl(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} downloading ${url}`);
  }
  const arrayBuf = await response.arrayBuffer();
  const data = Buffer.from(arrayBuf);
  if (data.length === 0) throw new Error(`Empty response downloading ${url}`);
  const temp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, data);
  try {
    renameSync(temp, targetPath);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Ignore cleanup error.
    }
    throw error;
  }
}

export class PiperTtsEngine implements TtsEngine {
  readonly backend = "piper_neural";
  private readonly options: PiperTtsOptions;
  private readonly dataDir: string;
  private readonly binDir: string;
  private readonly voicesDir: string;
  private readonly playbackEngine: SapiTtsEngine;
  private readonly fallbackEngine: TtsEngine;
  private readonly ownsFallback: boolean;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private activeChild: ChildProcessWithoutNullStreams | null = null;
  private generation = 0;
  private disposed = false;

  constructor(options: PiperTtsOptions = {}) {
    this.options = options;
    this.dataDir = options.dataDir ?? defaultPiperDataDir();
    this.binDir = join(this.dataDir, "bin");
    this.voicesDir = join(this.dataDir, "voices");
    this.playbackEngine = new SapiTtsEngine({
      ...(options.scriptPath ? { scriptPath: options.scriptPath } : {}),
      ...(options.powershellPath ? { powershellPath: options.powershellPath } : {}),
      volume: 100,
    });
    if (options.fallbackEngine) {
      this.fallbackEngine = options.fallbackEngine;
      this.ownsFallback = false;
    } else {
      this.fallbackEngine = new SapiTtsEngine(options);
      this.ownsFallback = true;
    }
  }

  private isLocallyReady(
    spec: PiperVoiceSpec,
  ): { exePath: string; onnxPath: string; jsonPath: string } | null {
    const exePath =
      this.options.piperBinaryPath && existsSync(this.options.piperBinaryPath)
        ? this.options.piperBinaryPath
        : findPiperExe(this.binDir);
    if (!exePath) return null;
    const onnxPath = join(this.voicesDir, `${spec.id}.onnx`);
    const jsonPath = `${onnxPath}.json`;
    if (!existsSync(onnxPath) || !existsSync(jsonPath)) return null;
    return { exePath, onnxPath, jsonPath };
  }

  prefetch(lang?: string): void {
    if (this.disposed || this.options.allowDownload === false) return;
    const spec = resolvePiperVoiceForText("", this.options.voice, lang ?? this.options.fallbackLanguage ?? "en");
    if (this.isLocallyReady(spec)) return;
    void this.warmUpVoice(spec);
  }

  private async warmUpVoice(spec: PiperVoiceSpec): Promise<void> {
    try {
      await this.ensureBinary();
      await this.ensureVoice(spec);
    } catch {
      // Best-effort background warm-up; fallback speaks immediately.
    }
  }

  private async speakFallback(
    clean: string,
    detectedLang: string,
    options: TtsSpeakOptions,
  ): Promise<TtsResult> {
    if (this.fallbackEngine instanceof SapiTtsEngine) {
      return await this.fallbackEngine.speak(clean, { ...options, lang: detectedLang });
    }
    return await this.fallbackEngine.speak(clean, options);
  }

  async speak(text: string, options: TtsSpeakOptions = {}): Promise<TtsResult> {
    if (this.disposed) {
      throw new VoiceError("tts_disposed", "TTS engine has been disposed.");
    }
    const clean = normalizeSpeechText(text, this.options.maxChars ?? 1200);
    if (!clean) {
      return {
        backend: this.backend,
        elapsedMs: 0,
        skipped: true,
        textLength: 0,
      };
    }
    const gen = this.generation;
    const startedAt = performance.now();
    const detectedLang = detectSpeechLanguage(clean, this.options.fallbackLanguage ?? "en");
    const spec = resolvePiperVoiceForText(
      clean,
      this.options.voice,
      this.options.fallbackLanguage ?? "en",
    );

    const ready = this.isLocallyReady(spec);
    if (!ready && !this.options.waitForDownload) {
      if (this.options.allowDownload !== false) {
        void this.warmUpVoice(spec);
      }
      return await this.speakFallback(clean, detectedLang, options);
    }

    try {
      const exePath = ready ? ready.exePath : await this.ensureBinary();
      const files = ready
        ? { onnxPath: ready.onnxPath, jsonPath: ready.jsonPath }
        : await this.ensureVoice(spec);
      if (gen !== this.generation || this.disposed) {
        throw new VoiceError("tts_stopped", "Speech was interrupted.");
      }

      // Heal already-cached .onnx.json files containing multi-codepoint keys.
      sanitizePiperModelJson(files.jsonPath);

      const pcm = await this.synthesizeRawPcm(exePath, files.onnxPath, clean, gen);
      if (gen !== this.generation || this.disposed) {
        throw new VoiceError("tts_stopped", "Speech was interrupted.");
      }
      if (pcm.length < 2) {
        throw new VoiceError("tts_failed", "Piper returned empty audio.");
      }

      const sampleRate = readSampleRate(files.jsonPath);
      const wav = buildWavBuffer(pcm, sampleRate, this.options.volume ?? 100);
      const timeoutMs = options.timeoutMs ?? this.options.timeoutMs;
      if (this.options.playWav) {
        await this.options.playWav(wav, spec.id, timeoutMs);
      } else {
        await this.playbackEngine.playWav(wav, spec.id, timeoutMs);
      }
      if (gen !== this.generation || this.disposed) {
        throw new VoiceError("tts_stopped", "Speech was interrupted.");
      }

      return {
        backend: this.backend,
        voice: spec.id,
        elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
        skipped: false,
        textLength: clean.length,
      };
    } catch (error) {
      const code = error instanceof VoiceError ? error.code : "";
      if (code === "tts_stopped" || code === "tts_disposed" || gen !== this.generation || this.disposed) {
        throw error instanceof Error ? error : new VoiceError("tts_stopped", "Speech was interrupted.");
      }
      // Always fall back to Windows OneCore / SAPI so voice replies never fail silently.
      return await this.speakFallback(clean, detectedLang, options);
    }
  }

  async listVoices(): Promise<TtsVoiceInfo[]> {
    const neural: TtsVoiceInfo[] = Object.values(PIPER_LANGUAGE_VOICES).map((spec) => ({
      name: spec.id,
      culture: spec.culture,
      gender: spec.gender,
      enabled: true,
    }));
    try {
      const localVoices =
        this.fallbackEngine instanceof SapiTtsEngine
          ? await this.fallbackEngine.listVoices()
          : await this.playbackEngine.listVoices();
      const seen = new Set(neural.map((v) => v.name.toLowerCase()));
      for (const v of localVoices) {
        if (!seen.has(v.name.toLowerCase())) neural.push(v);
      }
    } catch {
      // Neural catalog is still returned even if local voice query fails.
    }
    return neural;
  }

  stop(): void {
    this.generation++;
    const child = this.activeChild;
    this.activeChild = null;
    if (child) {
      try {
        child.kill();
      } catch {
        // Ignore already exited process.
      }
    }
    this.playbackEngine.stop();
    this.fallbackEngine.stop();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.playbackEngine.dispose();
    if (this.ownsFallback) this.fallbackEngine.dispose();
  }

  private async ensureBinary(): Promise<string> {
    if (this.options.piperBinaryPath && existsSync(this.options.piperBinaryPath)) {
      return this.options.piperBinaryPath;
    }
    const existing = findPiperExe(this.binDir);
    if (existing) return existing;
    if (this.options.allowDownload === false) {
      throw new VoiceError("tts_offline", "Local Piper binary not installed and downloads are disabled.");
    }
    const key = "bin";
    const pending = this.inFlight.get(key) as Promise<string> | undefined;
    if (pending) return await pending;
    const task = (async () => {
      mkdirSync(this.binDir, { recursive: true });
      const zipPath = join(this.dataDir, "piper_windows_amd64.zip");
      const fetchImpl = this.options.fetchImpl ?? fetch;
      try {
        await downloadToFile(PIPER_WINDOWS_ZIP_URL, zipPath, fetchImpl);
        await extractArchive(zipPath, this.binDir);
      } finally {
        try {
          if (existsSync(zipPath)) rmSync(zipPath, { force: true });
        } catch {
          // Ignore zip cleanup failure.
        }
      }
      const exe = findPiperExe(this.binDir);
      if (!exe) throw new Error("piper.exe not found inside downloaded archive.");
      return exe;
    })();
    this.inFlight.set(key, task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async ensureVoice(spec: PiperVoiceSpec): Promise<{ onnxPath: string; jsonPath: string }> {
    const onnxPath = join(this.voicesDir, `${spec.id}.onnx`);
    const jsonPath = `${onnxPath}.json`;
    if (existsSync(onnxPath) && existsSync(jsonPath)) {
      sanitizePiperModelJson(jsonPath);
      return { onnxPath, jsonPath };
    }
    if (this.options.allowDownload === false) {
      throw new VoiceError("tts_offline", `Piper voice ${spec.id} not installed and downloads are disabled.`);
    }
    const key = `voice:${spec.id}`;
    const pending = this.inFlight.get(key) as
      | Promise<{ onnxPath: string; jsonPath: string }>
      | undefined;
    if (pending) return await pending;
    const task = (async () => {
      mkdirSync(this.voicesDir, { recursive: true });
      const fetchImpl = this.options.fetchImpl ?? fetch;
      const urls = piperModelUrls(spec);
      if (!existsSync(jsonPath)) await downloadToFile(urls.jsonUrl, jsonPath, fetchImpl);
      sanitizePiperModelJson(jsonPath);
      if (!existsSync(onnxPath)) await downloadToFile(urls.onnxUrl, onnxPath, fetchImpl);
      return { onnxPath, jsonPath };
    })();
    this.inFlight.set(key, task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(key);
    }
  }

  private synthesizeRawPcm(
    exePath: string,
    modelPath: string,
    text: string,
    generation: number,
  ): Promise<Buffer> {
    const lengthScale = String(rateToLengthScale(this.options.rate));
    const exeDir = dirname(exePath);
    const espeakData = join(exeDir, "espeak-ng-data");
    const args = ["--model", modelPath, "--output_raw", "--length_scale", lengthScale];
    if (existsSync(espeakData)) args.push("--espeak_data", espeakData);
    return new Promise<Buffer>((resolve, reject) => {
      const child = spawn(exePath, args, {
        cwd: exeDir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.activeChild = child;
      const chunks: Buffer[] = [];
      let stderrTail = "";
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-300);
      });
      child.stdin.on("error", () => {});
      child.once("error", (error) => {
        if (this.activeChild === child) this.activeChild = null;
        reject(new VoiceError("tts_failed", `Piper failed to start: ${error.message}`));
      });
      child.once("exit", (code) => {
        if (this.activeChild === child) this.activeChild = null;
        if (generation !== this.generation || this.disposed) {
          reject(new VoiceError("tts_stopped", "Speech was interrupted."));
          return;
        }
        if (code !== 0) {
          reject(
            new VoiceError(
              "tts_failed",
              `Piper exited (${code ?? "null"})${stderrTail.trim() ? `: ${stderrTail.trim()}` : "."}`,
            ),
          );
          return;
        }
        resolve(Buffer.concat(chunks));
      });
      try {
        child.stdin.end(`${text}\n`, "utf8");
      } catch (error) {
        if (this.activeChild === child) this.activeChild = null;
        reject(new VoiceError("tts_failed", error instanceof Error ? error.message : String(error)));
      }
    });
  }
}
