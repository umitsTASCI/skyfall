import {
  AGENT_MODES,
  CLIENT_IDENTITY_CHOICES,
  ConfigError,
  REASONING_EFFORTS,
  createDefaultConfig,
  exportConfig,
  geminiOpenAIBaseUrl,
  mergeConfig,
  parseConfig,
  type AgentMode,
  type ProviderApiFormat,
  type ProviderProfile,
  type ProviderTransport,
  type ReasoningEffort,
  type SkyfallConfig,
} from "../config/schema.ts";
import {
  coerceConfig,
  defaultConfigPath,
  loadConfig,
  saveConfig,
} from "../config/store.ts";
import { VaultDecryptError, type SecretVault } from "../config/vault.ts";
import { activeAgentPreset, appendAgentPreset } from "../agents/presets.ts";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { SafetyGate, type SafetyDecision } from "../core/safety.ts";
import type { ActionKind } from "../protocol/actions.ts";
import {
  AgentSession,
  type ActionRecord,
  type CaptureFrameRequest,
  type SessionStatus,
} from "../core/session.ts";
import {
  buildMemoryPromptContext,
  extractPreference,
  formatMemorySummary,
  parseMemoryCommand,
  type MemoryCommand,
  type MemoryLimits,
  type MemoryStoreLike,
} from "../memory/store.ts";
import type { PlannerPromptContext } from "../providers/prompt.ts";
import {
  INTEGRATION_HOST,
  INTEGRATION_TOKEN_VAULT_KEY,
  LocalIntegrationServer,
  isValidIntegrationToken,
} from "../integrations/server.ts";
import type {
  IntegrationApi,
  IntegrationLastFinished,
  IntegrationStatusSnapshot,
} from "../integrations/mcp.ts";
import { NativeExecutor, type HelperSink } from "../native/executor.ts";
import { PointerError, SkyfallPointer } from "../native/pointer.ts";
import {
  DEFAULT_POINTER_CORRECTION,
  applyPointerCorrection,
  createSeededRng,
  pixelToNormalized,
} from "../native/calibration.ts";
import {
  NativeHelperClient,
  type HelperEvent,
  type HelperOptions,
  type HelperPing,
  type PointerRect,
} from "../native/helper-client.ts";
import { OpenAICompatibleProvider } from "../providers/openai-compatible.ts";
import { AnthropicProvider } from "../providers/anthropic.ts";
import { isAnthropicCompatible } from "../providers/http.ts";
import { findOpenCodeBinary, type OpenCodeRunner } from "../providers/opencode-cli.ts";
import {
  fetchProviderModels as fetchLiveProviderModels,
  type FetchedModel,
} from "../providers/model-fetcher.ts";
import {
  probeProviderCapabilities,
  type ProviderCapabilityResult,
} from "../providers/capabilities.ts";
import {
  discoverProviders,
  emptyCatalog,
  probeLoopbackProviders,
  type DiscoveredProvider,
  type ProviderCatalog,
} from "../providers/discovery.ts";
import {
  AutoTransportPlannerProvider,
  GatewayPlannerProvider,
  gatewayProviderId,
} from "../providers/gateway.ts";
import { FallbackPlannerProvider, type FallbackEntry } from "../providers/fallback.ts";
import type { PlannerProvider, ProviderImage } from "../providers/types.ts";
import { parseActionLine, redactAction, type Action } from "../protocol/actions.ts";
import {
  PerceptionWorker,
  perceptionOptionsFromConfig,
  type PerceptionOverrides,
  type PerceptionSource,
  type PerceptionStats,
} from "../perception/worker.ts";
import { createOcrSource } from "../vision/ocr-source.ts";
import { createOcrEngine, type OcrEngine } from "../vision/ocr.ts";
import {
  VoiceError,
  cleanTranscriptText,
  extractWakeCommand,
  normalizeSpeechText,
} from "../voice/common.ts";
import {
  SystemAudioDucker,
  defaultDuckSnapshot,
  type AudioDuckHelper,
  type DuckSettings,
} from "../voice/ducking.ts";
import {
  PROVIDER_STT_UNAVAILABLE_MESSAGE,
  createSttEngine,
  type SttEngine,
  type SttResult,
  type SttStopReason,
} from "../voice/stt.ts";
import {
  PiperTtsEngine,
  SapiTtsEngine,
  createTtsEngine,
  type PiperTtsOptions,
  type SapiTtsOptions,
  type TtsEngine,
  type TtsVoiceInfo,
} from "../voice/tts.ts";
import {
  WHISPER_ENGINE,
  WhisperService,
  resolveWhisperModel,
  type WhisperProgress,
  type WhisperStatus,
} from "../voice/whisper.ts";
import {
  GEMINI_DESKTOP_TOOL,
  GEMINI_LIVE_OUTPUT_MIME,
  GeminiLiveClient,
  GeminiLiveError,
  buildGeminiLiveSystemInstruction,
  parseGeminiSteps,
  type GeminiLiveClientOptions,
  type GeminiLiveIncoming,
  type GeminiLiveSocketFactory,
  type GeminiLiveToolCall,
  type GeminiToolResponseInput,
} from "../voice/gemini-live.ts";
import { runGeminiActions, type GeminiActionRecord } from "../voice/gemini-actions.ts";
import {
  OPENAI_REALTIME_DEFAULT_MODEL,
  OPENAI_REALTIME_DEFAULT_VOICE,
  OpenAIRealtimeClient,
  OpenAIRealtimeError,
  parseOpenAIRealtimeSteps,
  type OpenAIRealtimeIncoming,
  type OpenAIRealtimeSocketFactory,
} from "../voice/openai-realtime.ts";
import type {
  AgentEventView,
  CalibrationCheckResult,
  CalibrationProbeRequest,
  CalibrationProbeResponse,
  CatalogRefreshResult,
  ConfigUpdateResult,
  FetchModelsPreviewResponse,
  FetchModelsResponse,
  GeminiVoiceSummary,
  HelperSummary,
  HostChannel,
  HostState,
  IntegrationTokenResult,
  IntegrationsSummary,
  LiveAudioEvent,
  MemorySessionView,
  MemorySummary,
  OpenAIRealtimeVoiceSummary,
  PerceptionSummary,
  ProviderSummary,
  RunAccepted,
  TestProviderResult,
  VoiceActionResult,
  VoiceCaptureEvent,
  VoiceCaptureSettings,
  VoicePhase,
  VoiceSummary,
  WhisperSummary,
  WipeLocalDataResult,
} from "./bridge.ts";
import {
  runAudioSystemSafetySuite,
  runFsSuite,
  runOsSuite,
  runVisionSuite,
} from "./calibration-suite.ts";
import {
  autoTransportUsesGateway,
  canSendFramesToProvider,
  getProviderBlockers,
  getRunBlockers,
  hostAllowed,
  isLocalProfile,
  isLoopbackHost,
  parseEndpoint,
  providerRequiresKey,
  type RunBlocker,
} from "./policy.ts";

// Import cap shared by the host validator and the native file picker in main.
// A schema-valid config can carry a custom theme background image of up to
// CUSTOM_THEME_IMAGE_MAX_CHARS (2.5M chars, about 2.5 MB raw and up to ~5 MB
// once JSON-escaped), so the cap leaves room for that image plus the rest of
// the document instead of rejecting valid configs around 1 MB.
export const MAX_CONFIG_IMPORT_BYTES = 8 * 1024 * 1024;
export const CONFIG_IMPORT_TOO_LARGE_ERROR = `Config file is too large (maximum ${
  MAX_CONFIG_IMPORT_BYTES / (1024 * 1024)
} MB).`;

export interface ProviderFactoryInput {
  id: string;
  profile: ProviderProfile;
  config: SkyfallConfig;
  apiKey?: string;
}

export interface CalibrationProbeResult {
  ok: true;
  expected: { x: number; y: number };
  target: { x: number; y: number };
  input: { x: number; y: number };
  cursor: { x: number; y: number };
  primary: PointerRect;
}

export interface CalibrationProbeFailure {
  ok: false;
  code: string;
  message: string;
}

export type CalibrationProbeOutcome = CalibrationProbeResult | CalibrationProbeFailure;

// Main process -> renderer microphone capture bridge. The main window renderer
// owns the microphone; commands travel over authenticated IPC and nothing is
// recorded to disk.
export interface VoiceCaptureController {
  start(settings: VoiceCaptureSettings): void;
  update(settings: VoiceCaptureSettings): void;
  // Keeps the microphone stream alive while blocking outgoing audio.
  mute?(muted: boolean): void;
  stop(): void;
  ttsSpeaking(speaking: boolean): void;
}

// Minimal surface of the local whisper.cpp manager used by the live loop.
export interface WhisperLike {
  isInstalled(): boolean;
  status(): WhisperStatus;
  install(): Promise<void>;
  ensureReady(): Promise<unknown>;
  transcribe(
    wav: Buffer,
    options?: { language?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ text: string; elapsedMs?: number }>;
  configure?(options: { threads?: number; model?: string }): Promise<void>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}

export interface WhisperFactoryOptions {
  dataDir: string;
  model: string;
  threads: number;
  onProgress: (progress: WhisperProgress) => void;
}

export interface AgentHostVoiceFactories {
  createTts?: (
    mode: SkyfallConfig["voice"]["tts"],
    options?: SapiTtsOptions,
  ) => TtsEngine | null;
  createStt?: (mode: SkyfallConfig["voice"]["stt"]) => SttEngine | null;
  /** Present only when a renderer microphone capture owner is available. */
  createCapture?: () => VoiceCaptureController | null;
  createWhisper?: (options: WhisperFactoryOptions) => WhisperLike;
  /** Test seam for the Gemini Live WebSocket; omitted uses the global WebSocket. */
  geminiSocketFactory?: GeminiLiveSocketFactory;
  /** Test seam for the OpenAI Realtime WebSocket; omitted uses the global WebSocket. */
  openaiRealtimeSocketFactory?: OpenAIRealtimeSocketFactory;
}

// Desktop cursor overlay state. `active` means the OS cursor is hidden and
// the ring overlay should replace it; `pressed` drives the blue click flash.
export interface CursorOverlayState {
  active: boolean;
  pressed: boolean;
}

export interface AgentHostOptions {
  configPath?: string;
  vault?: SecretVault | null;
  /** Encrypted long-term memory and session transcript; omitted = memory off. */
  memoryStore?: MemoryStoreLike | null;
  helper?: NativeHelperClient | null;
  helperOptions?: HelperOptions;
  providerFactory?: (input: ProviderFactoryInput) => PlannerProvider;
  emit?: (channel: HostChannel, payload: unknown) => void;
  /**
   * Electron main-process hook that shows/hides the desktop ring cursor while
   * Skyfall is actually driving the real desktop. Omitted in headless tests.
   */
  cursorOverlay?: (state: CursorOverlayState) => void;
  appVersion?: string;
  now?: () => number;
  perceptionOptions?: PerceptionOverrides;
  providerFetchImpl?: typeof fetch;
  capabilityFetchImpl?: typeof fetch;
  capabilityTimeoutMs?: number;
  voice?: AgentHostVoiceFactories;
  /** Injectable provider catalog loader (defaults to OpenCode CLI discovery). */
  loadCatalog?: () => Promise<ProviderCatalog>;
  gatewayBinary?: string | null;
  gatewayRunner?: OpenCodeRunner;
  gatewaySleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type GatewaySleep = (ms: number, signal?: AbortSignal) => Promise<void>;

interface DefaultProviderFactoryOverrides {
  fetchImpl?: typeof fetch;
  gatewayBinary?: string | null;
  gatewayRunner?: OpenCodeRunner;
  gatewaySleep?: GatewaySleep;
}

interface PendingApproval {
  resolve: (approved: boolean) => void;
  cancel: () => void;
  timer: NodeJS.Timeout;
}

const GATEWAY_PROVIDER_IDS = new Set(["cloudflare-workers-ai"]);
const DIRECT_PROVIDER_IDS = new Set([
  "google",
  "anthropic",
  "openai",
  "openrouter",
  "nvidia",
  "groq",
  "deepseek",
  "mistral",
  "xai",
  "together",
  "fireworks",
  "cerebras",
  "sambanova",
  "huggingface",
  "perplexity",
]);

// Dedicated Gemini Live voice key lives in the same encrypted vault under a
// reserved id that is never a provider profile.
const VOICE_KEY_VAULT_ID = "gemini-voice";
const DEFAULT_GEMINI_MODEL = "gemini-4-live";
const DEFAULT_GEMINI_VOICE = "Zephyr";
const MAX_CAPTURE_WAV_BYTES = 4 * 1024 * 1024;
const MAX_GEMINI_TOOL_CALLS_PER_TURN = 40;
const MAX_GEMINI_SEEN_CALLS = 256;
const GEMINI_PLAYBACK_FALLBACK_MS = 30_000;

function clipGeminiText(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

// Validates base64 PCM16 WAV utterances arriving from the renderer capture
// owner. Rejects anything oversized or not a RIFF/WAVE container.
function decodeAudioPayload(raw: unknown): Buffer | null {
  if (typeof raw !== "string" || raw.length < 64 || raw.length > 8 * 1024 * 1024) return null;
  let buffer: Buffer;
  try {
    buffer = Buffer.from(raw, "base64");
  } catch {
    return null;
  }
  if (buffer.byteLength <= 44 || buffer.byteLength > MAX_CAPTURE_WAV_BYTES) return null;
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }
  return buffer;
}

function lowerTr(text: string): string {
  return text.toLocaleLowerCase("tr");
}

function findMemoryIndex(items: readonly string[], needleLower: string): number {
  if (!needleLower) return -1;
  const exact = items.findIndex((item) => lowerTr(item) === needleLower);
  if (exact >= 0) return exact;
  return items.findIndex((item) => {
    const value = lowerTr(item);
    return value.includes(needleLower) || needleLower.includes(value);
  });
}

function matchingMemoryIndexes(items: readonly string[], needleLower: string): number[] {
  if (!needleLower) return [];
  const exact = items.findIndex((item) => lowerTr(item) === needleLower);
  if (exact >= 0) return [exact];
  const matches: number[] = [];
  items.forEach((item, index) => {
    const value = lowerTr(item);
    if (value.includes(needleLower) || needleLower.includes(value)) matches.push(index);
  });
  return matches;
}

// Turns a non-done session outcome into a short, user-facing Turkish message
// that can be shown and spoken; technical details stay on the finished event.
function describeRunFailure(
  status: Exclude<SessionStatus, "done" | "aborted"> | "failed",
  error?: string,
  message?: string,
): string {
  if (status === "blocked") {
    return "Eylem güvenlik politikası tarafından engellendi veya onaylanmadı.";
  }
  if (status === "max_steps") return "Adım sınırına ulaşıldı; görev tamamlanamadı.";
  const raw = (error ?? message ?? "").trim();
  if (status === "incomplete") {
    if (!raw || /turn limit|step limit|action limit/i.test(raw)) {
      return "Tur sınırına ulaşıldı; görev tamamlanamadı.";
    }
    if (/without done|empty|stream ended/i.test(raw)) {
      return "Sağlayıcı yanıtı yarıda kaldı; görev tamamlanamadı.";
    }
    return raw.length > 220 ? `${raw.slice(0, 217)}…` : raw;
  }
  if (!raw) return "Görev başarısız oldu.";
  const codeMatch = /HTTP\s*(\d{3})/i.exec(raw);
  const code = codeMatch ? Number(codeMatch[1]) : undefined;
  const clipDetail = (text: string): string => {
    const cleaned = text.replace(/\s+/g, " ").trim();
    return cleaned.length > 160 ? `${cleaned.slice(0, 157)}…` : cleaned;
  };
  const detailAfterHttp = raw.replace(/^.*?HTTP\s*\d{3}\s*:?\s*/i, "").trim();
  if (code === 401 || code === 403) {
    return `Sağlayıcı API anahtarını reddetti (HTTP ${code}). Ayarlar → Sağlayıcılar'dan anahtarı kontrol edin.`;
  }
  if (code === 402) return "Sağlayıcı kredisi yetersiz (HTTP 402). Sağlayıcı hesabınızı kontrol edin.";
  if (code === 429) return "Sağlayıcı istek sınırına takıldı (HTTP 429). Biraz sonra tekrar deneyin.";
  if (code === 503) {
    if (/content safety screening/i.test(raw)) {
      return "Sağlayıcı ekran görüntüsünü şu anda kabul etmiyor ve görev tamamlanamadı. Görsel bir model seçin veya biraz sonra tekrar deneyin.";
    }
    return `Sağlayıcı şu anda yanıt vermiyor (HTTP 503).${detailAfterHttp ? ` ${clipDetail(detailAfterHttp)}` : " Biraz sonra tekrar deneyin."}`;
  }
  if (code !== undefined && code >= 500) {
    return `Sağlayıcı sunucu hatası verdi (HTTP ${code}).${detailAfterHttp ? ` ${clipDetail(detailAfterHttp)}` : " Biraz sonra tekrar deneyin."}`;
  }
  if (code !== undefined) {
    return `Sağlayıcı isteği reddetti (HTTP ${code})${detailAfterHttp ? `: ${clipDetail(detailAfterHttp)}` : "."}`;
  }
  if (/ECONNREFUSED/i.test(raw)) {
    return "Sunucuya bağlanılamadı (ECONNREFUSED) — yerel sunucu çalışıyor mu ve port doğru mu?";
  }
  if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED/i.test(raw)) {
    return "Sağlayıcı alan adı çözümlenemedi (DNS). İnternet veya Base URL adresini kontrol edin.";
  }
  if (/CERT_|ERR_TLS_|ERR_SSL_/i.test(raw)) {
    return `TLS/SSL sertifika hatası: ${clipDetail(raw)}`;
  }
  if (/ERR_PROXY|ERR_TUNNEL/i.test(raw)) {
    return "Proxy bağlantı hatası. Ayarlar → Ağ & Proxy bölümünü kontrol edin.";
  }
  if (/fetch failed|network|socket|ECONN|ETIMEDOUT|timeout|zaman aşım/i.test(raw)) {
    return `Sağlayıcıya ulaşılamadı (ağ hatası): ${clipDetail(raw)}`;
  }
  return raw.length > 220 ? `${raw.slice(0, 217)}…` : raw;
}

function normalizeProviderId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 40);
}

// Loopback providers are plain local OpenAI-compatible servers; known
// non-OpenAI-compatible providers and providers without a direct URL are
// routed through OpenCode's gateway; everything else tries direct first and
// falls back to the gateway on transport failures.
function transportForDiscovered(provider: DiscoveredProvider): ProviderTransport {
  if (provider.local === true) return "direct";
  if (DIRECT_PROVIDER_IDS.has(provider.id)) return "direct";
  if (provider.gatewayOnly === true || GATEWAY_PROVIDER_IDS.has(provider.id)) return "gateway";
  return "auto";
}

async function loadDefaultCatalog(fetchImpl?: typeof fetch): Promise<ProviderCatalog> {
  const catalog = await discoverProviders();
  if (catalog.error || catalog.providers.length === 0) return catalog;
  return await probeLoopbackProviders(
    catalog,
    fetchImpl ? { fetchImpl } : {},
  );
}

function defaultProviderFactory(
  input: ProviderFactoryInput,
  overrides: DefaultProviderFactoryOverrides = {},
): PlannerProvider {
  const { id, profile, config, apiKey } = input;
  const stepTimeoutMs = Math.max(1000, config.agent.stepTimeoutMs);
  const useAnthropic = isAnthropicCompatible({
    id,
    preset: profile.preset,
    baseUrl: profile.baseUrl,
    apiFormat: profile.apiFormat,
  });
  const createDirect = (): PlannerProvider => {
    if (useAnthropic) {
      return new AnthropicProvider({
        id,
        preset: profile.preset,
        ...(profile.clientIdentity === undefined ? {} : { clientIdentity: profile.clientIdentity }),
        baseUrl: profile.baseUrl,
        model: profile.model,
        ...(apiKey === undefined ? {} : { apiKey }),
        supportsVision: profile.vision,
        temperature: profile.temperature,
        maxTokens: profile.maxTokens,
        reasoningEffort: profile.reasoningEffort,
        ...(overrides.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}),
        timeoutMs: stepTimeoutMs,
      });
    }
    return new OpenAICompatibleProvider({
      id,
      preset: profile.preset,
      ...(profile.clientIdentity === undefined ? {} : { clientIdentity: profile.clientIdentity }),
      baseUrl: profile.baseUrl,
      model: profile.model,
      ...(apiKey === undefined ? {} : { apiKey }),
      supportsVision: profile.vision,
      temperature: profile.temperature,
      maxTokens: profile.maxTokens,
      reasoningEffort: profile.reasoningEffort,
      ...(overrides.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}),
      timeoutMs: stepTimeoutMs,
    });
  };
  const hasGateway = (): boolean => {
    if (overrides.gatewayBinary !== undefined) return Boolean(overrides.gatewayBinary);
    return findOpenCodeBinary() !== null;
  };
  const createGateway = (): PlannerProvider =>
    new GatewayPlannerProvider({
      id: gatewayProviderId(id, profile),
      model: profile.model,
      supportsVision: profile.vision,
      timeoutMs: stepTimeoutMs,
      maxTokens: profile.maxTokens,
      temperature: profile.temperature,
      reasoningEffort: profile.reasoningEffort,
      ...(overrides.gatewayBinary === undefined ? {} : { binary: overrides.gatewayBinary }),
      ...(overrides.gatewayRunner === undefined ? {} : { runner: overrides.gatewayRunner }),
      ...(overrides.gatewaySleep === undefined ? {} : { sleep: overrides.gatewaySleep }),
    });
  if (profile.transport === "gateway") {
    if (useAnthropic && apiKey && parseEndpoint(profile.baseUrl) !== null) {
      return new AutoTransportPlannerProvider(createDirect(), createGateway, { hasGateway });
    }
    return createGateway();
  }
  const direct = createDirect();
  if (profile.transport === "auto") {
    // Built-in/discovered profiles without a Skyfall key use OpenCode's own
    // credentials through the keyless gateway only when OpenCode CLI exists;
    // otherwise stay direct so missing-key/direct errors surface clearly.
    if (autoTransportUsesGateway(profile, apiKey !== undefined) && hasGateway()) {
      return createGateway();
    }
    return new AutoTransportPlannerProvider(direct, createGateway, { hasGateway });
  }
  return direct;
}

const NO_HELPER: HelperSink = {
  input: async () => {
    throw new Error("Native helper is not running.");
  },
  request: async () => {
    throw new Error("Native helper is not running.");
  },
};

function summarizePerception(
  stats: PerceptionStats | null,
  config: SkyfallConfig,
): PerceptionSummary {
  if (!stats) {
    return {
      active: false,
      frames: 0,
      targetFps: config.capture.targetFps,
      achievedFps: 0,
      avgFrameMs: 0,
      p95FrameMs: 0,
      overBudgetFrames: 0,
      ringSize: 0,
      ringCapacity: config.capture.ringBufferFrames,
      targets: 0,
      scans: 0,
      ocrActive: false,
      ocrRuns: 0,
      ocrLines: 0,
    };
  }
  return {
    active: stats.running,
    frames: stats.frames,
    targetFps: stats.targetFps,
    achievedFps: Math.round(stats.achievedFps * 10) / 10,
    avgFrameMs: Math.round(stats.frameMs.avg * 100) / 100,
    p95FrameMs: Math.round(stats.frameMs.p95 * 100) / 100,
    overBudgetFrames: stats.overBudgetFrames,
    ringSize: stats.ring.size,
    ringCapacity: stats.ring.capacity,
    targets: stats.world?.targets ?? 0,
    scans: stats.scan.scans,
    ...(stats.scan.lastScanMs === undefined ? {} : { lastScanMs: stats.scan.lastScanMs }),
    ...(stats.scan.error === undefined ? {} : { scanError: stats.scan.error }),
    ocrActive: stats.ocr.runs > 0 && stats.ocr.error === undefined,
    ocrRuns: stats.ocr.runs,
    ocrLines: stats.ocr.lines,
    ...(stats.ocr.lastMs === undefined ? {} : { ocrMs: stats.ocr.lastMs }),
    ...(stats.ocr.backend === undefined ? {} : { ocrBackend: stats.ocr.backend }),
    ...(stats.ocr.error === undefined ? {} : { ocrError: stats.ocr.error }),
    ...(stats.captureError === undefined ? {} : { captureError: stats.captureError }),
  };
}

// Process-level agent service shared by IPC and tests. It owns configuration,
// the encrypted API-key vault (when available), the native helper, approvals
// and kill-switch state.
export class AgentHost {
  private config: SkyfallConfig;
  private configLoadError: string | undefined;
  private readonly configPath: string;
  private readonly vault: SecretVault | null;
  private vaultError: string | undefined;
  private vaultLoaded = false;
  private vaultLoading: Promise<void> | null = null;
  private readonly apiKeys = new Map<string, string>();
  private readonly memoryStore: MemoryStoreLike | null;
  private memoryLoaded = false;
  private memoryLoading: Promise<void> | null = null;
  private memoryError: string | undefined;
  private memoryWrites: Promise<void> = Promise.resolve();
  private voiceKey: string | undefined;
  private geminiError: string | undefined;
  private readonly helper: NativeHelperClient | null;
  private audioDucker: SystemAudioDucker | null = null;
  private helperUnsubscribe: (() => void) | undefined;
  private helperInfo: HelperSummary = { running: false };
  private readonly providerFactory: (input: ProviderFactoryInput) => PlannerProvider;
  private readonly gatewayBinary: string | null | undefined;
  private readonly gatewayRunner: OpenCodeRunner | undefined;
  private readonly gatewaySleep: GatewaySleep | undefined;
  private readonly loadCatalog: () => Promise<ProviderCatalog>;
  private catalog: ProviderCatalog;
  private catalogLoading: Promise<CatalogRefreshResult> | null = null;
  private readonly emitFn: (channel: HostChannel, payload: unknown) => void;
  private readonly appVersion: string;
  private readonly now: () => number;
  private readonly perceptionOverrides: PerceptionOverrides;
  private readonly useAdaptivePerception: boolean;
  private readonly providerFetchImpl: typeof fetch | undefined;
  private readonly capabilityFetchImpl: typeof fetch | undefined;
  private readonly capabilityTimeoutMs: number | undefined;
  private helperStartPromise: Promise<void> | null = null;
  private readonly createTts: (
    mode: SkyfallConfig["voice"]["tts"],
    options?: SapiTtsOptions,
  ) => TtsEngine | null;
  private readonly createStt: (mode: SkyfallConfig["voice"]["stt"]) => SttEngine | null;
  private readonly createCaptureFactory: (() => VoiceCaptureController | null) | null;
  private readonly createWhisper: (options: WhisperFactoryOptions) => WhisperLike;
  private readonly geminiSocketFactory: GeminiLiveSocketFactory | undefined;
  private readonly openaiRealtimeSocketFactory: OpenAIRealtimeSocketFactory | undefined;
  private readonly fetchedModels = new Map<string, FetchedModel[]>();
  private readonly fetchedModelErrors = new Map<string, string>();
  private readonly hasCaptureFactory: boolean;
  private captureController: VoiceCaptureController | null = null;
  private whisperService: WhisperLike | null = null;
  private whisperKey: string | null = null;
  // Live voice loop state: always-listening capture + local whisper + TTS.
  private liveActive = false;
  private liveSessionToken = 0;
  private livePhase: VoicePhase = "off";
  private livePartial: string | undefined;
  // Mic mute for the live loop: capture stays open, outgoing audio is dropped.
  private voiceMuted = false;
  private liveFollowUpUntil = 0;
  private liveQueue: Promise<void> = Promise.resolve();
  private livePendingFinals = 0;
  private livePartialBusy = false;
  private livePartialAbort: AbortController | null = null;
  private liveFinalAborts = new Set<AbortController>();
  private liveBackend: "local" | "gemini" | "openai_realtime" | null = null;
  private geminiClient: GeminiLiveClient | null = null;
  private openaiRealtimeClient: OpenAIRealtimeClient | null = null;
  private openaiRealtimeError: string | undefined;
  private openaiRealtimePlayback: "idle" | "pending" | "playing" = "idle";
  private openaiRealtimePlaybackTimer: NodeJS.Timeout | null = null;
  private openaiRealtimeHeard = "";
  private openaiRealtimeTaskText = "";
  private openaiRealtimeReply = "";
  private openaiRealtimeSeenCalls = new Set<string>();
  private openaiRealtimeToolQueue: Promise<void> = Promise.resolve();
  private openaiRealtimeToolRun: { controller: AbortController } | null = null;
  private geminiResumptionHandle: string | undefined;
  private geminiHeard = "";
  private geminiHeardRecorded = false;
  private geminiTaskText = "";
  private geminiTurnHadAudio = false;
  private geminiReplyTranscript = "";
  private geminiReplyVisible = "";
  private geminiReplyEmitted = "";
  private geminiReplyRecorded = false;
  private geminiPlayback: "idle" | "pending" | "playing" = "idle";
  private geminiPlaybackTimer: NodeJS.Timeout | null = null;
  // True from the first model output of a turn until that turn completes or is
  // interrupted. While set, a pending goAway must not renew the socket: doing
  // that between chunks closed the connection mid-reply and cut the voice off.
  private geminiTurnActive = false;
  private geminiRenewRequested = false;
  private geminiRenewing = false;
  private geminiSeenCalls = new Set<string>();
  private geminiCancelledCalls = new Set<string>();
  private geminiActiveCallIds = new Set<string>();
  private geminiToolQueue: Promise<void> = Promise.resolve();
  private geminiToolRun: { controller: AbortController } | null = null;
  private geminiToolCallsThisTurn = 0;
  private runSaidTexts = new Set<string>();
  private pendingCaptureStart: {
    resolve: () => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private ttsEngine: TtsEngine | null = null;
  private ttsMode: SkyfallConfig["voice"]["tts"] | null = null;
  private sttEngine: SttEngine | null = null;
  private sttMode: SkyfallConfig["voice"]["stt"] | null = null;
  private ttsError: string | undefined;
  private sttError: string | undefined;
  private listening = false;
  private listenToken = 0;
  private pendingSpeaks = 0;
  private hotkeyRegistered = false;
  private hotkeyError: string | undefined;
  private micHotkeyRegistered = false;
  private micHotkeyError: string | undefined;
  private readonly capabilityResults = new Map<string, ProviderCapabilityResult>();
  private readonly capabilityTests = new Map<string, Promise<TestProviderResult>>();
  private perception: PerceptionWorker | null = null;
  private perceptionStats: PerceptionStats | null = null;
  private ocrEngine: OcrEngine | null = null;
  private ocrEngineBackend: SkyfallConfig["vision"]["ocrBackend"] | null = null;
  private running = false;
  private currentTask: string | undefined;
  private currentAbort: AbortController | null = null;
  private activePointer: SkyfallPointer | null = null;
  // Helper-side OS mouse lock: while Skyfall drives the desktop the helper
  // swallows physical mouse input, so the user cannot fight the pointer.
  // A single Esc releases the lock for the rest of the run; Esc x2 (kill
  // switch) always breaks the lock and stops the run immediately.
  private pointerLockWanted = false;
  private pointerLockPaused = false;
  private pointerLockCalibration = false;
  private pointerLockTransient = false;
  private pointerLockActive = false;
  // Set when the user pressed Esc once while locked. Keeps the rest of the
  // current run/calibration unlocked until a fresh lock scope begins.
  private pointerLockUserReleased = false;
  private pointerLockQueue: Promise<void> = Promise.resolve();
  private calibrationClickBusy = false;
  private calibrationClipboardBackup: string | null = null;
  private readonly cursorOverlaySink: ((state: CursorOverlayState) => void) | undefined;
  private cursorOverlayToken = 0;
  private cursorOverlayActive = false;
  private cursorOverlayPressed = false;
  private cursorOverlayTimer: NodeJS.Timeout | null = null;
  private cursorOverlayPolling = false;
  private pendingApprovals = new Map<string, PendingApproval>();
  private nextApprovalId = 1;
  private lastKillAt: number | undefined;
  private lastFinished: IntegrationLastFinished | undefined;
  private integrationServer: LocalIntegrationServer | null = null;
  private integrationSync: Promise<void> = Promise.resolve();
  private integrationToken: string | null = null;
  private integrationTokenPersisted = false;
  private integrationError: string | undefined;
  private disposed = false;

  /** Narrow, policy-gated surface exposed to the local MCP/CLI server. */
  private readonly integrationApi: IntegrationApi = {
    status: () => this.buildIntegrationStatus(),
    run: (task) => this.run(task),
    cancel: () => {
      const wasRunning = this.running;
      if (wasRunning) this.cancel();
      return { wasRunning };
    },
  };

  constructor(options: AgentHostOptions = {}) {
    this.configPath = options.configPath ?? defaultConfigPath();
    this.appVersion = options.appVersion ?? "0.0.1";
    const effectiveFetch = options.providerFetchImpl ?? options.capabilityFetchImpl;
    const factoryOverrides: DefaultProviderFactoryOverrides = {
      ...(effectiveFetch === undefined ? {} : { fetchImpl: effectiveFetch }),
      ...(options.gatewayBinary === undefined ? {} : { gatewayBinary: options.gatewayBinary }),
      ...(options.gatewayRunner === undefined ? {} : { gatewayRunner: options.gatewayRunner }),
      ...(options.gatewaySleep === undefined ? {} : { gatewaySleep: options.gatewaySleep }),
    };
    this.gatewayBinary = options.gatewayBinary;
    this.gatewayRunner = options.gatewayRunner;
    this.gatewaySleep = options.gatewaySleep;
    this.loadCatalog = options.loadCatalog ?? (() => loadDefaultCatalog(effectiveFetch));
    this.now = options.now ?? (() => Date.now());
    this.catalog = emptyCatalog(this.now);
    this.providerFactory =
      options.providerFactory ?? ((input) => defaultProviderFactory(input, factoryOverrides));
    this.emitFn = options.emit ?? (() => {});
    this.cursorOverlaySink = options.cursorOverlay;
    this.perceptionOverrides = options.perceptionOptions ?? {};
    this.useAdaptivePerception = options.perceptionOptions === undefined;
    this.providerFetchImpl = options.providerFetchImpl;
    this.capabilityFetchImpl = options.capabilityFetchImpl ?? options.providerFetchImpl;
    this.capabilityTimeoutMs = options.capabilityTimeoutMs;
    this.createTts =
      options.voice?.createTts ?? ((mode, ttsOptions) => createTtsEngine(mode, ttsOptions ?? {}));
    this.createStt = options.voice?.createStt ?? ((mode) => createSttEngine(mode));
    this.createCaptureFactory = options.voice?.createCapture ?? null;
    this.hasCaptureFactory = typeof this.createCaptureFactory === "function";
    this.createWhisper =
      options.voice?.createWhisper ?? ((whisperOptions) => new WhisperService(whisperOptions));
    this.geminiSocketFactory = options.voice?.geminiSocketFactory;
    this.openaiRealtimeSocketFactory = options.voice?.openaiRealtimeSocketFactory;

    try {
      this.config = loadConfig(this.configPath);
    } catch (error) {
      this.config = createDefaultConfig();
      this.configLoadError =
        error instanceof Error ? error.message : "Could not load config; using defaults.";
    }

    this.vault = options.vault ?? null;
    this.memoryStore = options.memoryStore ?? null;
    this.syncMemoryLimits();

    if (options.helper === null) {
      this.helper = null;
    } else {
      this.helper =
        options.helper ??
        new NativeHelperClient({
          killWindowMs: this.config.safety.killSwitch.windowMs,
          ...options.helperOptions,
        });
      this.helperUnsubscribe = this.helper.onEvent((event) => this.onHelperEvent(event));
    }
    const duckHelper =
      this.helper && typeof this.helper.audioStatus === "function"
        ? (this.helper as unknown as AudioDuckHelper)
        : null;
    this.audioDucker = new SystemAudioDucker({
      helper: duckHelper,
      settings: this.duckSettings(this.config.voice.duck),
      onChange: () => {
        if (!this.disposed) this.emitState();
      },
    });
  }

  private duckSettings(duck: SkyfallConfig["voice"]["duck"]): DuckSettings {
    return {
      enabled: duck.enabled,
      speaking: duck.speaking,
      listening: duck.listening,
      level: duck.level,
      threshold: duck.threshold,
      restoreDelayMs: duck.restoreDelayMs,
      fadeMs: duck.fadeMs,
      cooldownMs: duck.cooldownMs,
      quietReleaseMs: duck.quietReleaseMs,
    };
  }

  // Feeds the smart PC audio ducker from the current voice pipeline state.
  // Called from every place that flips listening / phase / playback, so the
  // duck holders always mirror what Skyfall is really doing.
  private syncAudioDuck(): void {
    const ducker = this.audioDucker;
    if (!ducker) return;
    const geminiSpeaking = this.liveActive && this.liveBackend === "gemini" && this.geminiPlayback !== "idle";
    const openaiSpeaking =
      this.liveActive && this.liveBackend === "openai_realtime" && this.openaiRealtimePlayback !== "idle";
    const speaking = this.pendingSpeaks > 0 || geminiSpeaking || openaiSpeaking;
    const liveListening =
      this.liveActive &&
      !this.voiceMuted &&
      this.livePhase !== "starting" &&
      this.livePhase !== "off";
    const legacyListening = this.listening && !this.liveActive;
    const turn =
      this.liveActive &&
      !this.voiceMuted &&
      (this.livePhase === "hearing" ||
        this.livePhase === "thinking" ||
        this.running ||
        this.geminiToolRun !== null ||
        this.openaiRealtimeToolRun !== null ||
        speaking);
    ducker.sync({
      listening: liveListening || legacyListening,
      turn,
      speaking,
    });
  }

  private startHelperAsync(): Promise<void> {
    if (!this.helper || this.helper.running) return Promise.resolve();
    if (this.helperStartPromise) return this.helperStartPromise;
    this.helperInfo = { running: false };
    const helper = this.helper;
    let run!: Promise<void>;
    run = (async () => {
      try {
        const ping = await helper.start();
        if (this.disposed) return;
        this.applyPing(ping);
      } catch (error) {
        if (this.disposed) return;
        this.helperInfo = {
          running: false,
          lastError: error instanceof Error ? error.message : "Native helper failed to start.",
        };
      } finally {
        if (this.helperStartPromise === run) this.helperStartPromise = null;
        if (!this.disposed) this.emitState();
      }
    })();
    this.helperStartPromise = run;
    return run;
  }

  async start(options: { waitForHelper?: boolean } = {}): Promise<void> {
    await Promise.all([this.ensureVaultLoaded(), this.ensureMemoryLoaded()]);
    const waitForHelper = options.waitForHelper !== false;
    if (this.helper && !this.helper.running) {
      const helperPromise = this.startHelperAsync();
      if (waitForHelper) await helperPromise;
    }
    const integrationsEnabled =
      this.config.integrations.mcp.enabled || this.config.integrations.cli.enabled;
    if (waitForHelper || integrationsEnabled) {
      await this.queueIntegrationSync();
    } else {
      void this.queueIntegrationSync();
    }
    this.emitState();
  }

  getState(): HostState {
    return this.buildState();
  }

  updateConfig(patch: unknown): ConfigUpdateResult {
    try {
      const previous = this.config;
      // Re-run the config normalizer so editable fields keep their canonical
      // form (for example Google profiles always target /v1beta/openai).
      const next = coerceConfig(mergeConfig(previous, patch));
      const patchObj =
        typeof patch === "object" && patch !== null && !Array.isArray(patch)
          ? (patch as Record<string, unknown>)
          : null;
      const patchNetwork =
        patchObj && typeof patchObj.network === "object" && patchObj.network !== null
          ? (patchObj.network as Record<string, unknown>)
          : null;
      const patchProviders =
        patchObj && typeof patchObj.providers === "object" && patchObj.providers !== null
          ? (patchObj.providers as Record<string, unknown>)
          : null;
      const explicitlyEditedAllowlist = Boolean(patchNetwork && "allowedHosts" in patchNetwork);
      const patchedProfiles =
        patchProviders &&
        typeof patchProviders.profiles === "object" &&
        patchProviders.profiles !== null &&
        !Array.isArray(patchProviders.profiles)
          ? (patchProviders.profiles as Record<string, unknown>)
          : null;
      this.ensureCustomProfileHosts(next, patchedProfiles, explicitlyEditedAllowlist);
      const state = this.persistConfig(previous, next);
      return { ok: true, state };
    } catch (error) {
      return this.configErrorResult(error, "Could not save config.");
    }
  }

  setMode(mode: unknown): ConfigUpdateResult {
    if (typeof mode !== "string" || !AGENT_MODES.includes(mode as AgentMode)) {
      return { ok: false, errors: ["Invalid agent mode."] };
    }
    return this.updateConfig({ agent: { mode: mode as AgentMode } });
  }

  // Custom base-URL profiles (and any profile whose baseUrl was explicitly
  // updated by the user when allowedHosts was not explicitly edited) stay
  // reachable under the network allowlist.
  private ensureCustomProfileHosts(
    config: SkyfallConfig,
    patchedProfiles: Record<string, unknown> | null = null,
    explicitlyEditedAllowlist = false,
  ): void {
    if (explicitlyEditedAllowlist) return;
    for (const [id, profile] of Object.entries(config.providers.profiles)) {
      const patchedEntry = patchedProfiles?.[id];
      const baseUrlExplicitlyPatched =
        typeof patchedEntry === "object" &&
        patchedEntry !== null &&
        !Array.isArray(patchedEntry) &&
        "baseUrl" in patchedEntry &&
        typeof (patchedEntry as { baseUrl?: unknown }).baseUrl === "string" &&
        Object.keys(patchedEntry).length <= 3;
      if (profile.preset !== "custom" && !baseUrlExplicitlyPatched) continue;
      const endpoint = parseEndpoint(profile.baseUrl);
      if (endpoint && !hostAllowed(endpoint.hostname, config.network.allowedHosts)) {
        config.network.allowedHosts.push(endpoint.hostname);
      }
    }
  }

  private configErrorResult(error: unknown, fallback: string): { ok: false; errors: string[] } {
    if (error instanceof ConfigError) return { ok: false, errors: error.errors };
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : fallback],
    };
  }

  private persistConfig(previous: SkyfallConfig, next: SkyfallConfig): HostState {
    saveConfig(next, this.configPath);
    this.config = next;
    if (previous.vision.ocrBackend !== next.vision.ocrBackend) {
      this.disposeOcrEngine();
    }
    this.invalidateChangedCapabilities(previous, next);
    this.syncVoiceOnConfigChange(previous, next);
    this.syncMemoryLimits();
    this.configLoadError = undefined;
    // Integration servers start/stop asynchronously; state events report the
    // bound port or a bind error once the transition settles.
    void this.queueIntegrationSync();
    const state = this.buildState();
    this.emit("skyfall:state", state);
    return state;
  }

  // Exported JSON is the validated config with proxy URL credentials masked.
  // API keys never live in config (they stay in the DPAPI vault or session).
  exportConfigText(): string {
    return `${JSON.stringify(exportConfig(this.config), null, 2)}\n`;
  }

  // Imports a complete config document atomically. Missing fields introduced
  // in newer versions are filled from defaults, and strict validation still
  // enforces zero telemetry and the secure-field write lock.
  importConfigText(text: unknown): ConfigUpdateResult {
    if (this.running) {
      return { ok: false, errors: ["Cannot import config while a task is running."] };
    }
    if (typeof text !== "string") {
      return { ok: false, errors: ["Config file must be text."] };
    }
    if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_IMPORT_BYTES) {
      return { ok: false, errors: [CONFIG_IMPORT_TOO_LARGE_ERROR] };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch {
      return { ok: false, errors: ["Config file is not valid JSON."] };
    }
    try {
      const previous = this.config;
      const next = coerceConfig(raw);
      const state = this.persistConfig(previous, next);
      return { ok: true, state };
    } catch (error) {
      return this.configErrorResult(error, "Could not import config.");
    }
  }

  // Keys live in memory while the host runs. When an encrypted vault is
  // configured they are also persisted there; they are never put into
  // config, state, events or logs.
  async setApiKey(providerId: unknown, key: unknown): Promise<ConfigUpdateResult> {
    if (
      typeof providerId !== "string" ||
      !Object.hasOwn(this.config.providers.profiles, providerId)
    ) {
      return { ok: false, errors: ["Unknown provider profile."] };
    }
    if (typeof key !== "string") return { ok: false, errors: ["API key must be text."] };
    const trimmed = key.trim();
    if (!trimmed) return { ok: false, errors: ["API key is empty."] };
    if (trimmed.length > 4096) return { ok: false, errors: ["API key is too long."] };
    await this.ensureVaultLoaded();
    if (this.vault) {
      try {
        await this.vault.set(providerId, trimmed);
        this.vaultError = undefined;
      } catch (error) {
        return {
          ok: false,
          errors: [
            error instanceof Error ? error.message : "API key could not be saved to the vault.",
          ],
        };
      }
    }
    this.apiKeys.set(providerId, trimmed);
    this.capabilityResults.delete(providerId);
    const state = this.buildState();
    this.emit("skyfall:state", state);
    return { ok: true, state };
  }

  async clearApiKey(providerId: unknown): Promise<ConfigUpdateResult> {
    if (
      typeof providerId !== "string" ||
      !Object.hasOwn(this.config.providers.profiles, providerId)
    ) {
      return { ok: false, errors: ["Unknown provider profile."] };
    }
    await this.ensureVaultLoaded();
    if (this.vault) {
      try {
        await this.vault.clear(providerId);
        this.vaultError = undefined;
      } catch (error) {
        return {
          ok: false,
          errors: [
            error instanceof Error ? error.message : "API key could not be removed from the vault.",
          ],
        };
      }
    }
    this.apiKeys.delete(providerId);
    this.capabilityResults.delete(providerId);
    this.fetchedModels.delete(providerId);
    this.fetchedModelErrors.delete(providerId);
    const state = this.buildState();
    this.emit("skyfall:state", state);
    return { ok: true, state };
  }

  // Permanently erases all local personal data (API/voice keys, bridge token,
  // encrypted memory & .bak backups), disables integrations, and revokes all
  // cloud sharing consents so users can exercise global erasure rights locally.
  async wipeLocalData(): Promise<WipeLocalDataResult> {
    if (this.running) {
      return {
        ok: false,
        code: "busy",
        message: "Cannot delete personal data while a task is running.",
      };
    }
    this.stopLiveSession("stopped");
    try {
      await this.memoryWrites.catch(() => {});
      await this.ensureVaultLoaded();
      if (this.vault) {
        if (typeof this.vault.clearAll === "function") {
          await this.vault.clearAll();
        } else {
          const keys = new Set<string>([
            ...this.apiKeys.keys(),
            ...Object.keys(this.config.providers.profiles),
            VOICE_KEY_VAULT_ID,
            INTEGRATION_TOKEN_VAULT_KEY,
          ]);
          for (const key of keys) {
            await this.vault.clear(key);
          }
        }
        this.vaultError = undefined;
      }
      this.apiKeys.clear();
      this.voiceKey = undefined;
      this.capabilityResults.clear();
      this.fetchedModels.clear();
      this.fetchedModelErrors.clear();
      this.geminiError = undefined;
      this.openaiRealtimeError = undefined;
      this.lastFinished = undefined;
      this.integrationToken = null;
      this.integrationTokenPersisted = false;

      if (this.memoryStore) {
        await this.memoryStore.clearAll();
        this.memoryError = undefined;
      }

      const previous = this.config;
      const next = structuredClone(previous);
      next.privacy.shareFramesWithCloud = false;
      next.privacy.shareAudioWithCloud = false;
      next.privacy.storeTypedText = false;
      next.privacy.storeScreenshots = false;
      for (const [id, profile] of Object.entries(next.providers.profiles)) {
        if (!isLocalProfile(profile)) {
          next.privacy.providerConsent[id] = false;
          profile.consentToSendFrames = false;
        }
      }
      next.integrations.mcp.enabled = false;
      next.integrations.cli.enabled = false;
      next.integrations.webhooks.enabled = false;

      this.persistConfig(previous, next);
      await this.integrationSync.catch(() => {});
      const finalState = this.buildState();
      this.emit("skyfall:state", finalState);
      return { ok: true, state: finalState };
    } catch (error) {
      return {
        ok: false,
        code: "wipe_failed",
        message: error instanceof Error ? error.message : "Could not delete personal data.",
      };
    }
  }

  // Adds a user-defined OpenAI-compatible provider profile from the UI
  // (explicit base URL, model and optional API key). The endpoint host is
  // added to the allowlist so the profile is reachable immediately, while
  // cloud and frame-sharing consent are only recorded when the caller
  // explicitly passes true.
  async addProvider(input: unknown): Promise<ConfigUpdateResult> {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return { ok: false, errors: ["Sağlayıcı bilgileri geçersiz."] };
    }
    const raw = input as Record<string, unknown>;
    if (typeof raw.id !== "string") {
      return { ok: false, errors: ["Sağlayıcı adı gerekli."] };
    }
    const id = normalizeProviderId(raw.id);
    if (!id) {
      return { ok: false, errors: ["Sağlayıcı adı gerekli (harf veya rakam)."] };
    }
    if (Object.hasOwn(this.config.providers.profiles, id)) {
      return { ok: false, errors: [`Bu kimlikle bir sağlayıcı zaten var: ${id}`] };
    }
    if (typeof raw.baseUrl !== "string" || raw.baseUrl.trim().length === 0) {
      return { ok: false, errors: ["Base URL gerekli."] };
    }
    const rawBaseUrl = raw.baseUrl.trim().replace(/\/+$/, "");
    const baseUrl = geminiOpenAIBaseUrl(rawBaseUrl);
    const endpoint = parseEndpoint(baseUrl);
    if (!endpoint) {
      return { ok: false, errors: ["Base URL geçerli bir http(s) adresi olmalı."] };
    }
    if (typeof raw.model !== "string" || raw.model.trim().length === 0) {
      return { ok: false, errors: ["Model adı gerekli."] };
    }
    const model = raw.model.trim();
    if (model.length > 200) return { ok: false, errors: ["Model adı çok uzun."] };
    let apiKey: string | undefined;
    if (raw.apiKey !== undefined && raw.apiKey !== null && raw.apiKey !== "") {
      if (typeof raw.apiKey !== "string") {
        return { ok: false, errors: ["API key must be text."] };
      }
      const trimmed = raw.apiKey.trim();
      if (trimmed.length > 4096) return { ok: false, errors: ["API key is too long."] };
      if (trimmed) apiKey = trimmed;
    }
    const transport: ProviderTransport =
      raw.transport === "auto" || raw.transport === "gateway" || raw.transport === "direct"
        ? raw.transport
        : "direct";
    const apiFormat: ProviderApiFormat | undefined =
      raw.apiFormat === "anthropic" || raw.apiFormat === "openai"
        ? raw.apiFormat
        : undefined;
    const local = isLoopbackHost(endpoint.hostname);
    const vision = raw.vision !== false;
    const consent = raw.consent === true;
    const consentToSendFrames = raw.consentToSendFrames === true;
    const reasoningEffort: ReasoningEffort =
      typeof raw.reasoningEffort === "string" &&
      REASONING_EFFORTS.includes(raw.reasoningEffort as ReasoningEffort)
        ? (raw.reasoningEffort as ReasoningEffort)
        : "auto";
    const clientIdentity =
      typeof raw.clientIdentity === "string" &&
      (CLIENT_IDENTITY_CHOICES as readonly string[]).includes(raw.clientIdentity)
        ? (raw.clientIdentity as ProviderProfile["clientIdentity"])
        : undefined;
    const profile: ProviderProfile = {
      preset: "custom",
      transport,
      ...(apiFormat === undefined ? {} : { apiFormat }),
      ...(clientIdentity === undefined ? {} : { clientIdentity }),
      baseUrl,
      model,
      local,
      vision,
      consentToSendFrames,
      maxTokens: 4096,
      temperature: 0.2,
      reasoningEffort,
    };

    await this.ensureVaultLoaded();
    if (apiKey !== undefined && this.vault) {
      try {
        await this.vault.set(id, apiKey);
        this.vaultError = undefined;
      } catch (error) {
        return {
          ok: false,
          errors: [
            error instanceof Error ? error.message : "API key could not be saved to the vault.",
          ],
        };
      }
    }

    const previous = this.config;
    let next: SkyfallConfig;
    try {
      const rawNext = structuredClone(previous);
      rawNext.providers.profiles[id] = profile;
      rawNext.providers.active = id;
      if (!local) {
        rawNext.privacy.providerConsent[id] = consent;
        // Explicit cloud provider consent plus explicit frame consent turns on
        // the global cloud frame switch; neither is enabled without both.
        if (consent && consentToSendFrames) rawNext.privacy.shareFramesWithCloud = true;
      }
      if (!hostAllowed(endpoint.hostname, rawNext.network.allowedHosts)) {
        rawNext.network.allowedHosts.push(endpoint.hostname);
      }
      next = parseConfig(rawNext);
    } catch (error) {
      if (apiKey !== undefined && this.vault) {
        try {
          await this.vault.clear(id);
        } catch {
          // Best-effort rollback of the vault entry for a rejected profile.
        }
      }
      return this.configErrorResult(error, "Could not add provider.");
    }
    if (apiKey !== undefined) this.apiKeys.set(id, apiKey);
    try {
      const state = this.persistConfig(previous, next);
      return { ok: true, state };
    } catch (error) {
      if (apiKey !== undefined) {
        this.apiKeys.delete(id);
        if (this.vault) {
          try {
            await this.vault.clear(id);
          } catch {
            // Ignore cleanup failure; the profile itself was not saved.
          }
        }
      }
      return this.configErrorResult(error, "Could not save config.");
    }
  }

  // Removes a user-added custom provider profile. Built-in/catalog profiles
  // are kept so discovery and preset defaults stay intact.
  async removeProvider(providerId: unknown): Promise<ConfigUpdateResult> {
    if (
      typeof providerId !== "string" ||
      !Object.hasOwn(this.config.providers.profiles, providerId)
    ) {
      return { ok: false, errors: ["Unknown provider profile."] };
    }
    const profile = this.config.providers.profiles[providerId];
    if (!profile || profile.preset !== "custom") {
      return { ok: false, errors: ["Yalnızca özel sağlayıcı profilleri silinebilir."] };
    }
    const remaining = Object.keys(this.config.providers.profiles).filter((id) => id !== providerId);
    if (remaining.length === 0) {
      return { ok: false, errors: ["Son sağlayıcı profili silinemez."] };
    }
    await this.ensureVaultLoaded();
    if (this.vault) {
      try {
        await this.vault.clear(providerId);
        this.vaultError = undefined;
      } catch (error) {
        return {
          ok: false,
          errors: [
            error instanceof Error ? error.message : "API key could not be removed from the vault.",
          ],
        };
      }
    }
    const previous = this.config;
    let next: SkyfallConfig;
    try {
      const rawNext = structuredClone(previous);
      delete rawNext.providers.profiles[providerId];
      rawNext.providers.fallback = rawNext.providers.fallback.filter((id) => id !== providerId);
      delete rawNext.privacy.providerConsent[providerId];
      if (rawNext.providers.active === providerId) {
        rawNext.providers.active = Object.hasOwn(rawNext.providers.profiles, "opencode-zen")
          ? "opencode-zen"
          : (remaining[0] ?? rawNext.providers.active);
      }
      next = parseConfig(rawNext);
    } catch (error) {
      return this.configErrorResult(error, "Could not remove provider.");
    }
    this.apiKeys.delete(providerId);
    this.capabilityResults.delete(providerId);
    this.fetchedModels.delete(providerId);
    this.fetchedModelErrors.delete(providerId);
    try {
      const state = this.persistConfig(previous, next);
      return { ok: true, state };
    } catch (error) {
      return this.configErrorResult(error, "Could not save config.");
    }
  }

  // Dedicated Gemini Live voice key. Same vault rules as provider keys: never
  // placed in config, state, events or logs.
  async setVoiceKey(key: unknown): Promise<ConfigUpdateResult> {
    if (this.disposed) return { ok: false, errors: ["Skyfall kapanıyor."] };
    if (typeof key !== "string") return { ok: false, errors: ["API anahtarı metin olmalı."] };
    const trimmed = key.trim();
    if (!trimmed) return { ok: false, errors: ["API anahtarı boş."] };
    if (trimmed.length > 4096) return { ok: false, errors: ["API anahtarı çok uzun."] };
    await this.ensureVaultLoaded();
    if (this.vault) {
      try {
        await this.vault.set(VOICE_KEY_VAULT_ID, trimmed);
        this.vaultError = undefined;
      } catch (error) {
        return {
          ok: false,
          errors: [
            error instanceof Error ? error.message : "API anahtarı kasaya kaydedilemedi.",
          ],
        };
      }
    }
    this.voiceKey = trimmed;
    this.geminiError = undefined;
    const state = this.buildState();
    this.emit("skyfall:state", state);
    return { ok: true, state };
  }

  async clearVoiceKey(): Promise<ConfigUpdateResult> {
    if (this.disposed) return { ok: false, errors: ["Skyfall kapanıyor."] };
    await this.ensureVaultLoaded();
    if (this.vault) {
      try {
        await this.vault.clear(VOICE_KEY_VAULT_ID);
        this.vaultError = undefined;
      } catch (error) {
        return {
          ok: false,
          errors: [
            error instanceof Error ? error.message : "API anahtarı kasadan silinemedi.",
          ],
        };
      }
    }
    this.voiceKey = undefined;
    this.geminiError = undefined;
    if (this.liveActive && this.liveBackend === "gemini" && this.resolveGeminiKey() === undefined) {
      this.sttError = "Gemini Live API anahtarı kaldırıldı.";
      this.stopLiveSession("stopped");
    }
    const state = this.buildState();
    this.emit("skyfall:state", state);
    return { ok: true, state };
  }

  /* ---------- Local memory ---------- */

  private syncMemoryLimits(): void {
    if (!this.memoryStore) return;
    const limits: MemoryLimits = {
      maxFacts: this.config.memory.maxFacts,
      maxPreferences: this.config.memory.maxPreferences,
    };
    try {
      this.memoryStore.setLimits(limits);
    } catch {
      // Memory limit sync must never break config updates.
    }
  }

  private async ensureMemoryLoaded(): Promise<void> {
    const store = this.memoryStore;
    if (!store || this.memoryLoaded) return;
    if (!this.memoryLoading) {
      this.memoryLoading = (async () => {
        try {
          await store.load();
          this.memoryError = undefined;
        } catch (error) {
          this.memoryError =
            error instanceof Error ? error.message : "Şifreli hafıza yüklenemedi.";
        } finally {
          this.memoryLoaded = true;
          this.memoryLoading = null;
        }
      })();
    }
    await this.memoryLoading;
  }

  // Serialized best-effort transcript persistence; never blocks a run.
  private recordMemory(role: "user" | "assistant", text: string): void {
    const store = this.memoryStore;
    if (!store || !this.config.memory.enabled || !this.config.memory.persistSession) return;
    const clean = typeof text === "string" ? text.trim() : "";
    if (!clean) return;
    this.memoryWrites = this.memoryWrites
      .then(async () => {
        await store.appendEntry(role, clean);
        this.memoryError = undefined;
        if (!this.disposed) this.emitState();
      })
      .catch((error: unknown) => {
        this.memoryError = error instanceof Error ? error.message : "Hafıza kaydedilemedi.";
      });
  }

  // A run's "say" events already record each assistant utterance; only record
  // a final done message when it was not spoken through a "say" event.
  private accountAssistantReply(message: string): void {
    const clean = typeof message === "string" ? message.trim() : "";
    if (!clean || this.runSaidTexts.has(clean)) return;
    this.runSaidTexts.add(clean);
    this.recordMemory("assistant", clean);
  }

  // Failed, blocked or incomplete runs used to end silently; surface them in
  // the live reply rail, speak them when replies are spoken, and keep them in
  // memory so a follow-up turn knows what happened.
  private announceRunFailure(text: string): void {
    if (this.disposed) return;
    const clean = normalizeSpeechText(text, 400);
    if (!clean) return;
    if (!this.runSaidTexts.has(clean)) {
      this.runSaidTexts.add(clean);
      this.recordMemory("assistant", clean);
    }
    this.emitAgent({
      type: "voice",
      event: { kind: "reply", text: clean },
      at: this.now(),
    });
    this.speakAutomatically(clean);
  }

  // Gemini Live can use a dedicated voice key from the vault or the Google
  // provider profile key. The key never leaves the host.
  private resolveGeminiKey(): string | undefined {
    const direct = this.voiceKey?.trim();
    if (direct) return direct;
    for (const [id, key] of this.apiKeys) {
      if (id === "google" || id === "gemini") {
        const trimmed = key.trim();
        if (trimmed) return trimmed;
      }
    }
    return undefined;
  }

  // Cloud voice is allowed only with explicit consent: audio sharing on,
  // provider/voice consent granted, and not in local-only mode.
  private geminiPermitted(config: SkyfallConfig = this.config): boolean {
    if (config.privacy.localOnly) return false;
    if (!config.privacy.shareAudioWithCloud) return false;
    return (
      config.privacy.providerConsent.google === true ||
      config.privacy.providerConsent["gemini-voice"] === true
    );
  }

  private geminiModelName(): string {
    return this.config.voice.geminiModel.trim() || DEFAULT_GEMINI_MODEL;
  }

  private memoryPromptContext(): PlannerPromptContext | null {
    const store = this.memoryStore;
    if (!store || !this.config.memory.enabled) return null;
    let built: ReturnType<typeof buildMemoryPromptContext>;
    try {
      const context = store.context(this.config.memory.sessionContextTurns);
      built = buildMemoryPromptContext(context, {
        includeSession: this.config.memory.persistSession,
      });
    } catch {
      return null;
    }
    const context: PlannerPromptContext = { ...built };
    if (this.helper) {
      context.pointer = {
        enabled: this.config.mouse.enabled,
        smooth: this.config.mouse.smoothMove,
        slow: this.config.mouse.slowMode,
        restoreCursor: this.config.mouse.restoreCursor,
      };
    }
    if (!context.facts && !context.preferences && !context.session && !context.pointer) return null;
    return context;
  }

  private buildMemorySummary(): MemorySummary {
    const store = this.memoryStore;
    const snapshot = store?.snapshot();
    const session = snapshot?.session;
    const sessionView: MemorySessionView = {
      id: session?.id ?? "",
      startedAt: session?.startedAt ?? 0,
      updatedAt: session?.updatedAt ?? 0,
      turns: session?.turns ?? 0,
      entries: session
        ? session.entries.map((entry) => ({
            role: entry.role,
            text: entry.text,
            at: entry.at,
          }))
        : [],
    };
    return {
      enabled: this.config.memory.enabled,
      persistent: store?.persistent === true,
      facts: snapshot ? [...snapshot.facts] : [],
      preferences: snapshot ? [...snapshot.preferences] : [],
      session: sessionView,
      updatedAt: snapshot?.updatedAt ?? 0,
      ...(this.memoryError === undefined ? {} : { error: this.memoryError }),
    };
  }

  // Explicit memory editing for the settings UI. Every mutation is local and
  // secret text is rejected by the store before it can touch disk.
  async updateMemory(action: unknown): Promise<ConfigUpdateResult> {
    if (this.disposed) return { ok: false, errors: ["Skyfall kapanıyor."] };
    const store = this.memoryStore;
    if (!store) return { ok: false, errors: ["Hafıza kullanılamıyor."] };
    if (!action || typeof action !== "object" || Array.isArray(action)) {
      return { ok: false, errors: ["Geçersiz hafıza işlemi."] };
    }
    const record = action as Record<string, unknown>;
    const op = record.op;
    if (typeof op !== "string") return { ok: false, errors: ["Geçersiz hafıza işlemi."] };
    if (!this.config.memory.enabled) return { ok: false, errors: ["Hafıza kapalı."] };
    await this.ensureMemoryLoaded();
    const text = typeof record.text === "string" ? record.text : "";
    const index =
      typeof record.index === "number" && Number.isInteger(record.index) ? record.index : -1;
    const rejectReason = (reason: string | undefined): string => {
      if (reason === "secret") return "Gizli bilgi hafızaya kaydedilemez.";
      if (reason === "missing") return "Hafıza kaydı bulunamadı.";
      return "Kaydedilecek metin boş.";
    };
    let error: string | null = null;
    try {
      switch (op) {
        case "add_fact": {
          const result = await store.addFact(text);
          if (!result.ok) error = rejectReason(result.reason);
          break;
        }
        case "replace_fact": {
          const result = await store.replaceFact(index, text);
          if (!result.ok) error = rejectReason(result.reason);
          break;
        }
        case "remove_fact": {
          if (!(await store.removeFact(index))) error = "Hafıza kaydı bulunamadı.";
          break;
        }
        case "clear_facts": {
          await store.clearFacts();
          break;
        }
        case "add_preference": {
          const result = await store.addPreference(text);
          if (!result.ok) error = rejectReason(result.reason);
          break;
        }
        case "replace_preference": {
          const result = await store.replacePreference(index, text);
          if (!result.ok) error = rejectReason(result.reason);
          break;
        }
        case "remove_preference": {
          if (!(await store.removePreference(index))) error = "Hafıza kaydı bulunamadı.";
          break;
        }
        case "clear_preferences": {
          await store.clearPreferences();
          break;
        }
        case "new_session": {
          await store.startNewSession();
          break;
        }
        case "clear_all": {
          await store.clearAll();
          break;
        }
        default:
          error = "Geçersiz hafıza işlemi.";
      }
    } catch (caught) {
      error = caught instanceof Error ? caught.message : "Hafıza işlemi başarısız.";
    }
    if (error) return { ok: false, errors: [error] };
    this.memoryError = undefined;
    const state = this.buildState();
    this.emit("skyfall:state", state);
    return { ok: true, state };
  }

  private async executeMemoryCommand(command: MemoryCommand): Promise<string> {
    const store = this.memoryStore;
    if (!store) return "Hafıza kullanılamıyor.";
    if (!this.config.memory.enabled) {
      return "Hafıza kapalı. Ayarlar → Hafıza bölümünden açabilirsin.";
    }
    await this.ensureMemoryLoaded();
    switch (command.kind) {
      case "show":
        return formatMemorySummary(store.snapshot());
      case "new_session":
        await store.startNewSession();
        return "Yeni oturum başladı. Önceki sohbeti artık bağlam olarak kullanmıyorum.";
      case "teach": {
        const result = await store.addFact(command.text);
        if (!result.ok) {
          return result.reason === "secret"
            ? "Bunu hafızaya alamam; gizli bilgi gibi görünüyor."
            : "Kaydedilecek bir şey bulamadım.";
        }
        return result.changed ? `Not aldım: ${command.text}` : "Bunu zaten biliyorum.";
      }
      case "preference": {
        const result = await store.addPreference(command.text);
        if (!result.ok) {
          return result.reason === "secret"
            ? "Bunu hafızaya alamam; gizli bilgi gibi görünüyor."
            : "Kaydedilecek bir şey bulamadım.";
        }
        return result.changed
          ? `Tercihini kaydettim: ${command.text}`
          : "Bu tercihi zaten biliyorum.";
      }
      case "overwrite": {
        const snapshot = store.snapshot();
        const needle = lowerTr(command.from);
        const factIndex = findMemoryIndex(snapshot.facts, needle);
        if (factIndex >= 0) {
          const result = await store.replaceFact(factIndex, command.to);
          if (!result.ok) {
            return result.reason === "secret"
              ? "Bunu hafızaya alamam; gizli bilgi gibi görünüyor."
              : "Hafıza kaydı güncellenemedi.";
          }
          return `Güncelledim: ${command.to}`;
        }
        const prefIndex = findMemoryIndex(snapshot.preferences, needle);
        if (prefIndex >= 0) {
          const result = await store.replacePreference(prefIndex, command.to);
          if (!result.ok) {
            return result.reason === "secret"
              ? "Bunu hafızaya alamam; gizli bilgi gibi görünüyor."
              : "Hafıza kaydı güncellenemedi.";
          }
          return `Güncelledim: ${command.to}`;
        }
        return `Hafızamda "${command.from}" bulamadım.`;
      }
      case "forget": {
        if (command.all) {
          await store.clearFacts();
          await store.clearPreferences();
          return "Hafızamdaki tüm bilgileri ve tercihleri sildim.";
        }
        const snapshot = store.snapshot();
        const needle = lowerTr(command.text);
        const factMatches = matchingMemoryIndexes(snapshot.facts, needle);
        const prefMatches = matchingMemoryIndexes(snapshot.preferences, needle);
        let removed = 0;
        for (const index of [...factMatches].sort((a, b) => b - a)) {
          if (await store.removeFact(index)) removed++;
        }
        for (const index of [...prefMatches].sort((a, b) => b - a)) {
          if (await store.removePreference(index)) removed++;
        }
        return removed > 0
          ? `Hafızamdan sildim: ${command.text}`
          : `Hafızamda "${command.text}" bulamadım.`;
      }
    }
  }

  private startMemoryCommand(task: string, command: MemoryCommand): RunAccepted {
    const controller = new AbortController();
    this.running = true;
    this.syncAudioDuck();
    this.runSaidTexts = new Set<string>();
    this.currentTask = task;
    this.currentAbort = controller;
    this.lastFinished = undefined;
    this.emitState();
    void (async () => {
      let reply: string;
      try {
        reply = await this.executeMemoryCommand(command);
      } catch (error) {
        reply = error instanceof Error ? error.message : "Hafıza işlemi başarısız.";
      }
      if (this.disposed) return;
      const at = this.now();
      const mode = this.config.agent.mode;
      this.recordMemory("user", task);
      this.recordMemory("assistant", reply);
      this.emitAgent({
        type: "run_started",
        task,
        mode,
        providerId: "memory",
        model: "local",
        at,
      });
      this.emitAgent({
        type: "session",
        event: { type: "turn_started", turn: 1 },
        at,
      });
      this.emitAgent({ type: "session", event: { type: "say", text: reply }, at });
      this.emitAgent({ type: "session", event: { type: "done", message: reply }, at });
      this.speakAutomatically(reply);
      this.lastFinished = { status: "done", executed: 0, turns: 1, message: reply, at };
      this.emitAgent({
        type: "finished",
        status: "done",
        executed: 0,
        turns: 1,
        message: reply,
        at,
      });
      if (this.currentAbort === controller) {
        this.running = false;
        this.currentTask = undefined;
        this.currentAbort = null;
      }
      this.onRunSettled();
      this.emitState();
    })();
    return { accepted: true };
  }

  // Explicit capability probe: never runs automatically. Blocked profiles are
  // rejected locally without any network request. Concurrent calls for the
  // same profile share one probe.
  async testProvider(providerId: unknown): Promise<TestProviderResult> {
    if (
      typeof providerId !== "string" ||
      !Object.hasOwn(this.config.providers.profiles, providerId)
    ) {
      return { ok: false, errors: ["Unknown provider profile."] };
    }
    const existing = this.capabilityTests.get(providerId);
    if (existing) return existing;
    const run = (async (): Promise<TestProviderResult> => {
      await this.ensureVaultLoaded();
      const apiKey = this.apiKeys.get(providerId);
      const profileBefore = JSON.stringify(this.config.providers.profiles[providerId]);
      const capability = await probeProviderCapabilities({
        config: this.config,
        providerId,
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(this.capabilityFetchImpl ? { fetchImpl: this.capabilityFetchImpl } : {}),
        ...(this.capabilityTimeoutMs !== undefined ? { timeoutMs: this.capabilityTimeoutMs } : {}),
        ...(this.gatewayRunner === undefined ? {} : { gatewayRunner: this.gatewayRunner }),
        ...(this.gatewayBinary === undefined ? {} : { gatewayBinary: this.gatewayBinary }),
        ...(this.gatewaySleep === undefined ? {} : { gatewaySleep: this.gatewaySleep }),
        now: this.now,
      });
      if (this.disposed) return { ok: false, errors: ["Host is disposed."] };
      if (
        !Object.hasOwn(this.config.providers.profiles, providerId) ||
        JSON.stringify(this.config.providers.profiles[providerId]) !== profileBefore ||
        this.apiKeys.get(providerId) !== apiKey
      ) {
        return {
          ok: false,
          errors: ["Provider settings changed during the test; run the test again."],
          capability,
        };
      }
      this.capabilityResults.set(providerId, capability);
      const state = this.buildState();
      this.emit("skyfall:state", state);
      if (capability.ok) return { ok: true, capability, state };
      return {
        ok: false,
        errors:
          capability.errors.length > 0 ? capability.errors : ["Provider capability test failed."],
        capability,
        state,
      };
    })();
    this.capabilityTests.set(providerId, run);
    try {
      return await run;
    } finally {
      if (this.capabilityTests.get(providerId) === run) this.capabilityTests.delete(providerId);
    }
  }

  private findCatalogProvider(
    profileId: string,
    profile: Pick<ProviderProfile, "preset">,
    catalog: ProviderCatalog = this.catalog,
  ): DiscoveredProvider | undefined {
    // User-added base-URL profiles are self-contained: the model name is
    // chosen by the user and must never be gated by a catalog entry that
    // happens to share the same id.
    if (profile.preset === "custom") return undefined;
    const direct = catalog.providers.find((provider) => provider.id === profileId);
    if (direct) return direct;
    // Discovery maps OpenCode's own provider (`opencode`) onto the built-in
    // `opencode-zen` profile when that profile exists.
    if (profile.preset === "opencode-zen") {
      return catalog.providers.find((provider) => provider.id === "opencode");
    }
    return undefined;
  }

  private catalogModelBlocker(_providerId: string, profile: ProviderProfile): RunBlocker | null {
    if (!profile.model.trim()) {
      return {
        code: "missing_model",
        message: "Select or enter a model ID first.",
      };
    }
    return null;
  }

  async fetchModelsPreview(input: unknown): Promise<FetchModelsPreviewResponse> {
    if (!input || typeof input !== "object") {
      return { ok: false, count: 0, models: [], error: "Invalid request payload." };
    }
    const raw = input as { baseUrl?: unknown; apiKey?: unknown; apiFormat?: unknown };
    const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
    const apiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
    const apiFormat = raw.apiFormat === "anthropic" ? "anthropic" : "openai";
    if (!baseUrl) {
      return { ok: false, count: 0, models: [], error: "Base URL is required." };
    }
    const endpoint = parseEndpoint(baseUrl);
    if (!endpoint) {
      return { ok: false, count: 0, models: [], error: "Base URL must be a valid http(s) URL." };
    }
    const isLocal = isLoopbackHost(endpoint.hostname);
    if (!isLocal && this.config.privacy.localOnly) {
      return {
        ok: false,
        count: 0,
        models: [],
        error: "Local-only mode is enabled. Disable local-only mode to fetch cloud models.",
      };
    }
    if (!isLocal && !hostAllowed(endpoint.hostname, this.config.network.allowedHosts)) {
      return {
        ok: false,
        count: 0,
        models: [],
        error: `Host "${endpoint.hostname}" is not in the cloud allowlist.`,
      };
    }
    const profile: ProviderProfile = {
      preset: apiFormat === "anthropic" ? "anthropic" : "custom",
      baseUrl,
      model: "",
      local: isLocal,
      vision: true,
      consentToSendFrames: false,
      transport: "direct",
      apiFormat,
      reasoningEffort: "auto",
      maxTokens: 2048,
      temperature: 0,
    };
    const result = await fetchLiveProviderModels({
      providerId: apiFormat === "anthropic" ? "anthropic" : "custom",
      profile,
      ...(apiKey ? { apiKey } : {}),
      ...(this.capabilityFetchImpl === undefined ? {} : { fetchImpl: this.capabilityFetchImpl }),
    });
    if (!result.ok) {
      return { ok: false, count: 0, models: [], error: result.error ?? "Could not fetch model list." };
    }
    return {
      ok: true,
      count: result.models.length,
      models: result.models.map((m) => ({
        id: m.id,
        name: m.name,
        free: m.free,
        vision: m.vision,
        visionVerified: m.visionVerified,
        ...(m.liveAudio ? { liveAudio: true } : {}),
      })),
    };
  }

  async fetchProviderModels(providerId: unknown): Promise<FetchModelsResponse> {
    const id = typeof providerId === "string" ? providerId.trim() : "";
    if (!id || !Object.hasOwn(this.config.providers.profiles, id)) {
      return {
        ok: false,
        providerId: id,
        count: 0,
        error: "Bilinmeyen sağlayıcı profili.",
        state: this.buildState(),
      };
    }
    await this.ensureVaultLoaded();
    const profile = this.config.providers.profiles[id];
    if (!profile) {
      return {
        ok: false,
        providerId: id,
        count: 0,
        error: "Bilinmeyen sağlayıcı profili.",
        state: this.buildState(),
      };
    }
    const apiKey = this.apiKeys.get(id);
    const effectiveProfile: ProviderProfile =
      (id === "anthropic" || id === "google" || id === "ollama") && profile.preset !== id
        ? { ...profile, preset: id }
        : profile;
    const result = await fetchLiveProviderModels({
      providerId: id,
      profile: effectiveProfile,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(this.capabilityFetchImpl === undefined ? {} : { fetchImpl: this.capabilityFetchImpl }),
    });
    if (this.disposed) {
      return {
        ok: false,
        providerId: id,
        count: 0,
        error: "Host is disposed.",
        state: this.buildState(),
      };
    }
    if (!result.ok) {
      const error = result.error ?? "Modeller alınamadı.";
      this.fetchedModelErrors.set(id, error);
      const state = this.buildState();
      this.emit("skyfall:state", state);
      return { ok: false, providerId: id, count: 0, error, state };
    }
    this.fetchedModels.set(id, result.models);
    this.fetchedModelErrors.delete(id);
    const currentProfile = this.config.providers.profiles[id];
    if (currentProfile) {
      const next = structuredClone(this.config);
      const target = next.providers.profiles[id];
      let changed = false;
      if (target && !target.model.trim() && result.models.length > 0) {
        const preferred =
          result.models.find((m) => m.visionVerified) ??
          result.models.find((m) => m.vision) ??
          result.models[0]!;
        target.model = preferred.id;
        target.vision = preferred.vision;
        changed = true;
      } else if (target) {
        // Keep the stored vision flag in sync with the live capability of the
        // already selected model so frames are attached (or withheld) correctly.
        const matched = result.models.find((m) => m.id === target.model);
        if (matched && target.vision !== matched.vision) {
          target.vision = matched.vision;
          changed = true;
        }
      }
      if (changed) {
        try {
          saveConfig(next, this.configPath);
          this.config = next;
        } catch {
          // Non-fatal: still return the fetched models.
        }
      }
    }
    const state = this.buildState();
    this.emit("skyfall:state", state);
    return { ok: true, providerId: id, count: result.models.length, state };
  }

  private commitConfig(next: SkyfallConfig): ConfigUpdateResult {
    try {
      const state = this.persistConfig(this.config, next);
      return { ok: true, state };
    } catch (error) {
      return this.configErrorResult(error, "Could not save config.");
    }
  }

  // Explicit refresh of the OpenCode provider/model catalog. Providers absent
  // from Skyfall's config are added automatically; existing profiles are never
  // overwritten. Concurrent refreshes share one in-flight discovery.
  refreshCatalog(): Promise<CatalogRefreshResult> {
    if (this.catalogLoading) return this.catalogLoading;
    if (this.disposed) {
      return Promise.resolve({
        ok: false,
        errors: ["Host is disposed."],
        state: this.buildState(),
      });
    }
    const run = this.runCatalogRefresh();
    this.catalogLoading = run;
    const clear = (): void => {
      if (this.catalogLoading === run) this.catalogLoading = null;
    };
    run.then(clear, clear);
    return run;
  }

  private async runCatalogRefresh(): Promise<CatalogRefreshResult> {
    let loaded: ProviderCatalog;
    try {
      loaded = await this.loadCatalog();
    } catch (error) {
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : "Sağlayıcılar taranamadı."],
        state: this.buildState(),
      };
    }
    if (this.disposed) {
      return { ok: false, errors: ["Host is disposed."], state: this.buildState() };
    }
    if (!loaded || !Array.isArray(loaded.providers)) {
      return { ok: false, errors: ["Sağlayıcı kataloğu geçersiz."], state: this.buildState() };
    }
    if (loaded.error) {
      // Keep the last known providers on a transient discovery failure.
      this.catalog = {
        generatedAt: loaded.generatedAt,
        source: loaded.source,
        providers: this.catalog.providers,
        error: loaded.error,
      };
      const state = this.buildState();
      this.emit("skyfall:state", state);
      return { ok: false, errors: [loaded.error], state };
    }
    const { config: next, changed } = this.applyCatalogToConfig(loaded);
    if (changed > 0) {
      try {
        saveConfig(next, this.configPath);
      } catch (error) {
        this.catalog = loaded;
        const state = this.buildState();
        this.emit("skyfall:state", state);
        return {
          ok: false,
          errors: [error instanceof Error ? error.message : "Sağlayıcı profilleri kaydedilemedi."],
          state,
        };
      }
      const previous = this.config;
      this.config = next;
      this.invalidateChangedCapabilities(previous, next);
      this.syncVoiceOnConfigChange(previous, next);
      this.configLoadError = undefined;
    }
    this.catalog = loaded;
    const state = this.buildState();
    this.emit("skyfall:state", state);
    return { ok: true, state };
  }

  private applyCatalogToConfig(catalog: ProviderCatalog): { config: SkyfallConfig; changed: number } {
    const next = structuredClone(this.config);
    let changed = 0;
    for (const discovered of catalog.providers) {
      if (!discovered || typeof discovered.id !== "string" || discovered.id.trim().length === 0) {
        continue;
      }
      const profiles = next.providers.profiles;
      const profileId =
        discovered.id === "opencode" && Object.hasOwn(profiles, "opencode-zen")
          ? "opencode-zen"
          : discovered.id;
      const models = Array.isArray(discovered.models) ? discovered.models : [];
      if (Object.hasOwn(profiles, profileId)) {
        // Existing profiles keep their model, transport, URL and tokens, but a
        // catalog-declared vision flag for the selected model replaces a stale
        // local value. Custom user profiles are never touched.
        const existing = profiles[profileId];
        if (existing && existing.preset !== "custom" && existing.model.trim()) {
          const matched = models.find((m) => m.id === existing.model);
          if (
            matched &&
            typeof matched.vision === "boolean" &&
            existing.vision !== matched.vision
          ) {
            existing.vision = matched.vision;
            changed += 1;
          }
        }
        continue;
      }
      const chosen = models.find((m) => m.vision !== false) ?? models[0];
      const baseUrl =
        discovered.id === "google" ? geminiOpenAIBaseUrl(discovered.baseUrl) : discovered.baseUrl;
      profiles[profileId] = {
        preset: discovered.id,
        transport: transportForDiscovered(discovered),
        baseUrl,
        model: chosen?.id ?? "",
        local: discovered.local === true,
        vision: chosen ? chosen.vision !== false : false,
        consentToSendFrames: false,
        maxTokens: 4096,
        temperature: 0.2,
        reasoningEffort: "auto",
      };
      changed += 1;
      const endpoint = baseUrl ? parseEndpoint(baseUrl) : null;
      if (endpoint && !hostAllowed(endpoint.hostname, next.network.allowedHosts)) {
        next.network.allowedHosts.push(endpoint.hostname);
      }
    }
    return { config: next, changed };
  }

  selectProvider(providerId: unknown): ConfigUpdateResult {
    if (
      typeof providerId !== "string" ||
      !Object.hasOwn(this.config.providers.profiles, providerId)
    ) {
      return { ok: false, errors: ["Unknown provider profile."] };
    }
    const profile = this.config.providers.profiles[providerId];
    if (!profile) return { ok: false, errors: ["Unknown provider profile."] };
    if (!profile.model.trim()) {
      const fetched = this.fetchedModels.get(providerId);
      if (fetched && fetched.length > 0) {
        const preferred =
          fetched.find((model) => model.visionVerified) ??
          fetched.find((model) => model.vision) ??
          fetched[0]!;
        const next = structuredClone(this.config);
        const nextProfile = next.providers.profiles[providerId];
        if (!nextProfile) return { ok: false, errors: ["Unknown provider profile."] };
        next.providers.active = providerId;
        nextProfile.model = preferred.id;
        nextProfile.vision = preferred.vision;
        return this.commitConfig(next);
      }
      const discovered = this.findCatalogProvider(providerId, profile);
      if (discovered && Array.isArray(discovered.models) && discovered.models.length > 0) {
        const preferred =
          discovered.models.find((model) => model.vision !== false) ?? discovered.models[0]!;
        const next = structuredClone(this.config);
        const nextProfile = next.providers.profiles[providerId];
        if (!nextProfile) return { ok: false, errors: ["Unknown provider profile."] };
        next.providers.active = providerId;
        nextProfile.model = preferred.id;
        nextProfile.vision = preferred.vision !== false;
        return this.commitConfig(next);
      }
    }
    if (this.config.providers.active === providerId) {
      return { ok: true, state: this.buildState() };
    }
    const next = structuredClone(this.config);
    next.providers.active = providerId;
    return this.commitConfig(next);
  }

  selectModel(providerId: unknown, modelId: unknown): ConfigUpdateResult {
    if (
      typeof providerId !== "string" ||
      !Object.hasOwn(this.config.providers.profiles, providerId)
    ) {
      return { ok: false, errors: ["Unknown provider profile."] };
    }
    const profile = this.config.providers.profiles[providerId];
    if (!profile) return { ok: false, errors: ["Unknown provider profile."] };
    if (typeof modelId !== "string" || modelId.trim().length === 0) {
      return { ok: false, errors: ["Model seçilmedi."] };
    }
    const id = modelId.trim();
    if (id.length > 200) return { ok: false, errors: ["Model adı çok uzun."] };
    const fetched = this.fetchedModels.get(providerId);
    const fetchedMatch = fetched?.find((model) => model.id === id);
    const discovered = this.findCatalogProvider(providerId, profile);
    const catalogMatch = discovered?.models?.find((model) => model.id === id);
    const nextVision = fetchedMatch
      ? fetchedMatch.vision
      : catalogMatch
        ? catalogMatch.vision !== false
        : true;
    if (profile.model === id && profile.vision === nextVision) {
      return { ok: true, state: this.buildState() };
    }
    const next = structuredClone(this.config);
    const nextProfile = next.providers.profiles[providerId];
    if (!nextProfile) return { ok: false, errors: ["Unknown provider profile."] };
    nextProfile.model = id;
    nextProfile.vision = nextVision;
    return this.commitConfig(next);
  }

  // Explicit, sender-checked IPC only: returns the local bridge bearer token.
  // It is never included in HostState, events, config exports or logs.
  async getIntegrationToken(): Promise<IntegrationTokenResult> {
    if (!this.disposed) await this.ensureVaultLoaded();
    await this.integrationSync;
    if (!this.integrationToken) {
      return {
        ok: false,
        errors: ["Entegrasyon token'ı henüz oluşturulmadı. Yerel köprüyü açtığınızda üretilir."],
      };
    }
    return { ok: true, token: this.integrationToken, state: this.buildState() };
  }

  async rotateIntegrationToken(): Promise<IntegrationTokenResult> {
    if (this.disposed) return { ok: false, errors: ["Host is disposed."] };
    await this.ensureVaultLoaded();
    await this.integrationSync;
    if (!(this.config.integrations.mcp.enabled || this.config.integrations.cli.enabled)) {
      return {
        ok: false,
        errors: ["Yerel köprü kapalı; token yenilemek için MCP veya CLI köprüsünü etkinleştirin."],
      };
    }
    const token = randomBytes(32).toString("base64url");
    this.integrationToken = token;
    this.integrationTokenPersisted = false;
    await this.persistIntegrationToken(token);
    const state = this.buildState();
    this.emit("skyfall:state", state);
    return { ok: true, token, state };
  }

  private queueIntegrationSync(): Promise<void> {
    const run = this.integrationSync.then(() => this.applyIntegrationConfig());
    this.integrationSync = run.catch(() => undefined);
    return run;
  }

  private describeIntegrationError(port: number, error: unknown): string {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "EADDRINUSE") {
      return `127.0.0.1:${port} portu kullanımda; yerel köprü başlatılamadı.`;
    }
    if (code === "EACCES") {
      return `127.0.0.1:${port} portuna erişim reddedildi; yerel köprü başlatılamadı.`;
    }
    return "Yerel köprü başlatılamadı.";
  }

  private async ensureIntegrationToken(): Promise<string> {
    if (this.integrationToken) return this.integrationToken;
    const token = randomBytes(32).toString("base64url");
    this.integrationToken = token;
    this.integrationTokenPersisted = false;
    await this.persistIntegrationToken(token);
    return token;
  }

  private async persistIntegrationToken(token: string): Promise<void> {
    if (!this.vault) return;
    try {
      await this.vault.set(INTEGRATION_TOKEN_VAULT_KEY, token);
      if (this.integrationToken === token) {
        this.integrationTokenPersisted = true;
        this.vaultError = undefined;
      }
    } catch {
      // The bridge still works with a session-only random token; the UI shows
      // that it is not persisted and the existing vault error stays visible.
      if (this.integrationToken === token) this.integrationTokenPersisted = false;
    }
  }

  private async applyIntegrationConfig(): Promise<void> {
    if (this.disposed) {
      const server = this.integrationServer;
      this.integrationServer = null;
      if (server) await server.stop();
      return;
    }
    const integrations = this.config.integrations;
    const enabled = integrations.mcp.enabled || integrations.cli.enabled;
    if (!enabled) {
      const server = this.integrationServer;
      this.integrationServer = null;
      if (server) await server.stop();
      if (server || this.integrationError !== undefined) {
        this.integrationError = undefined;
        if (!this.disposed) this.emitState();
      }
      return;
    }

    await this.ensureIntegrationToken();
    const port = integrations.mcp.port;
    const existing = this.integrationServer;
    if (existing) {
      if (existing.port === port) return;
      this.integrationServer = null;
      await existing.stop();
    }

    const server = new LocalIntegrationServer({
      port,
      getToken: () => this.integrationToken,
      mcpEnabled: () => this.config.integrations.mcp.enabled,
      cliEnabled: () => this.config.integrations.cli.enabled,
      api: this.integrationApi,
      version: this.appVersion,
    });
    try {
      await server.start();
    } catch (error) {
      const message = this.describeIntegrationError(port, error);
      if (!this.disposed) {
        this.integrationError = message;
        this.emitState();
      }
      return;
    }
    // The config may have changed (or the host may have been disposed) while
    // the server was binding; never leave an obsolete listener behind.
    const stillDesired =
      !this.disposed &&
      (this.config.integrations.mcp.enabled || this.config.integrations.cli.enabled) &&
      this.config.integrations.mcp.port === port;
    if (!stillDesired) {
      await server.stop();
      return;
    }
    this.integrationServer = server;
    this.integrationError = undefined;
    this.emitState();
  }

  private buildIntegrationsSummary(): IntegrationsSummary {
    const cfg = this.config.integrations;
    const enabled = cfg.mcp.enabled || cfg.cli.enabled;
    const running = this.integrationServer?.listening === true;
    const port = running && this.integrationServer ? this.integrationServer.port : cfg.mcp.port;
    const tokenAvailable = this.integrationToken !== null;
    const base = `http://${INTEGRATION_HOST}:${port}`;
    return {
      enabled,
      running,
      host: INTEGRATION_HOST,
      port,
      configuredPort: cfg.mcp.port,
      mcpEnabled: cfg.mcp.enabled,
      cliEnabled: cfg.cli.enabled,
      mcpUrl: `${base}/mcp`,
      cliBaseUrl: base,
      tokenAvailable,
      tokenStored: tokenAvailable ? (this.integrationTokenPersisted ? "vault" : "session") : "none",
      ...(this.integrationError === undefined ? {} : { error: this.integrationError }),
    };
  }

  private buildIntegrationStatus(): IntegrationStatusSnapshot {
    const config = this.config;
    const perception = summarizePerception(this.perceptionStats, config);
    return {
      appVersion: this.appVersion,
      mode: config.agent.mode,
      agent: {
        running: this.running,
        ...(this.currentTask === undefined ? {} : { currentTask: this.currentTask }),
        ...(this.lastFinished === undefined ? {} : { lastFinished: this.lastFinished }),
      },
      helper: {
        running: this.helperInfo.running,
        armed: this.helperInfo.running && this.helperInfo.armed !== false,
        ...(this.helperInfo.dryRun === undefined ? {} : { dryRun: this.helperInfo.dryRun }),
        ...(this.helperInfo.hookActive === undefined
          ? {}
          : { hookActive: this.helperInfo.hookActive }),
      },
      killSwitch: {
        armed: this.helperInfo.running && this.helperInfo.armed !== false,
        ...(this.lastKillAt === undefined ? {} : { lastTriggeredAt: this.lastKillAt }),
      },
      privacy: {
        localOnly: config.privacy.localOnly,
        telemetry: false,
        shareFramesWithCloud: config.privacy.shareFramesWithCloud === true,
      },
      providers: Object.entries(config.providers.profiles).map(([id, profile]) => ({
        id,
        model: profile.model,
        local: isLocalProfile(profile),
        active: id === config.providers.active,
        blockers: getProviderBlockers(id, config, this.apiKeys.has(id)).map((item) => item.code),
      })),
      perception: {
        active: perception.active,
        fps: perception.achievedFps,
        targets: perception.targets,
        frames: perception.frames,
      },
    };
  }

  private invalidateChangedCapabilities(previous: SkyfallConfig, next: SkyfallConfig): void {
    const ids = new Set([
      ...Object.keys(previous.providers.profiles),
      ...Object.keys(next.providers.profiles),
    ]);
    for (const id of ids) {
      if (
        JSON.stringify(previous.providers.profiles[id]) !==
        JSON.stringify(next.providers.profiles[id])
      ) {
        this.capabilityResults.delete(id);
      }
    }
  }

  private async ensureVaultLoaded(): Promise<void> {
    if (!this.vault || this.vaultLoaded) return;
    if (!this.vaultLoading) {
      this.vaultLoading = (async () => {
        try {
          const stored = await this.vault!.load();
          for (const [id, key] of Object.entries(stored)) {
            if (id === INTEGRATION_TOKEN_VAULT_KEY) {
              if (!this.integrationToken && isValidIntegrationToken(key)) {
                this.integrationToken = key;
                this.integrationTokenPersisted = true;
              }
              continue;
            }
            if (id === VOICE_KEY_VAULT_ID) {
              if (typeof key === "string" && key.trim().length > 0) {
                this.voiceKey = key.trim();
              }
              continue;
            }
            if (
              Object.hasOwn(this.config.providers.profiles, id) &&
              typeof key === "string" &&
              key.trim().length > 0
            ) {
              this.apiKeys.set(id, key.trim());
            }
          }
          this.vaultError = undefined;
          this.vaultLoaded = true;
        } catch (error) {
          if (
            error instanceof VaultDecryptError &&
            typeof this.vault!.recoverUnreadable === "function"
          ) {
            try {
              await this.vault!.recoverUnreadable();
              this.vaultError =
                "Saved keys were unreadable after a key change; the old vault was backed up. Re-enter your API keys.";
              this.vaultLoaded = true;
              return;
            } catch (recoveryError) {
              this.vaultError =
                recoveryError instanceof Error
                  ? recoveryError.message
                  : "Encrypted vault could not be recovered.";
              return;
            }
          }
          this.vaultError =
            error instanceof Error ? error.message : "Encrypted vault could not be loaded.";
        } finally {
          this.vaultLoading = null;
        }
      })();
    }
    await this.vaultLoading;
  }

  async armHelper(): Promise<ConfigUpdateResult> {
    if (!this.helper || !this.helperInfo.running) {
      return { ok: false, errors: ["Native helper is not running."] };
    }
    try {
      await this.helper.arm();
      this.helperInfo = { ...this.helperInfo, armed: true };
      const state = this.buildState();
      this.emit("skyfall:state", state);
      return { ok: true, state };
    } catch (error) {
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : "Could not arm helper."],
      };
    }
  }

  run(taskInput: unknown): RunAccepted {
    if (typeof taskInput !== "string") {
      return { accepted: false, code: "invalid_task", message: "Task must be text." };
    }
    const task = taskInput.trim();
    if (!task) {
      return { accepted: false, code: "empty_task", message: "Enter a task first." };
    }
    if (task.length > 4000) {
      return { accepted: false, code: "task_too_long", message: "Tasks are limited to 4000 characters." };
    }
    if (this.running) {
      return { accepted: false, code: "already_running", message: "A task is already running." };
    }
    if (this.pointerLockCalibration || this.calibrationClickBusy) {
      return {
        accepted: false,
        code: "busy",
        message: "Kalibrasyon sürüyor; görev başlatılamadı.",
      };
    }
    if (this.memoryStore) {
      const memoryCommand = parseMemoryCommand(task);
      if (memoryCommand) return this.startMemoryCommand(task, memoryCommand);
    }
    if (this.config.memory.enabled && this.config.memory.autoExtractPreferences) {
      const extracted = extractPreference(task);
      if (extracted) {
        const store = this.memoryStore;
        if (store) {
          this.memoryWrites = this.memoryWrites
            .then(async () => {
              await store.addPreference(extracted.text);
            })
            .catch((error: unknown) => {
              this.memoryError =
                error instanceof Error ? error.message : "Tercih hafızaya kaydedilemedi.";
            });
        }
      }
    }

    const providerId = this.config.providers.active;
    const blockers = getRunBlockers(this.config, {
      apiKeyConfigured: this.apiKeys.has(providerId),
      // After a kill-switch trip the helper stays disarmed until the user
      // explicitly re-arms it; input modes must not run without that guard.
      helperReady: this.helperInfo.running && this.helperInfo.armed !== false,
    });
    const blocker = blockers[0];
    if (blocker) return { accepted: false, code: blocker.code, message: blocker.message };

    const profile = this.config.providers.profiles[providerId];
    if (!profile) {
      return { accepted: false, code: "provider_missing", message: "Active provider profile is missing." };
    }
    const modelBlocker = this.catalogModelBlocker(providerId, profile);
    if (modelBlocker) {
      return { accepted: false, code: modelBlocker.code, message: modelBlocker.message };
    }

    const config = this.config;
    const mode = config.agent.mode;
    const apiKey = this.apiKeys.get(providerId);
    let provider: PlannerProvider;
    try {
      provider = this.providerFactory({
        id: providerId,
        profile,
        config,
        ...(apiKey === undefined ? {} : { apiKey }),
      });
    } catch (error) {
      return {
        accepted: false,
        code: "provider_error",
        message: error instanceof Error ? error.message : "Could not create provider.",
      };
    }

    // Fallbacks are resolved at admission time and must pass the same policy
    // gate as the active provider (local-only, consent, key, allowlist).
    const planner = this.wrapProviderWithFallback(providerId, provider, config);
    const controller = new AbortController();
    // Screen frames leave the machine only when the active profile is
    // vision-capable AND every provider reachable through fallback for this
    // run (primary + eligible fallbacks) is allowed frame egress and vision.
    // Text-only runs automatically enable local Windows OCR so models still
    // see screen text via ScreenText + UIA targets.
    const framesAllowedPre =
      this.sessionFramesAllowed(providerId, config) &&
      this.helper !== null &&
      this.helperInfo.running;
    const perception = this.createPerception(!framesAllowedPre);
    this.running = true;
    this.syncAudioDuck();
    this.runSaidTexts = new Set<string>();
    this.currentTask = task;
    this.currentAbort = controller;
    this.perception = perception;
    this.perceptionStats = null;
    this.lastFinished = undefined;
    perception?.setActivityMode("busy");
    perception?.start();
    this.emitState();

    const pointer = this.createPointer();
    const executor = new NativeExecutor(this.helper ?? NO_HELPER, pointer ? { pointer } : {});
    this.activePointer = pointer;
    const framesAllowed = framesAllowedPre && perception !== null;
    if (framesAllowed && perception) {
      // Do not block turn 1 on local OCR when live screenshots go to the vision
      // model, and tighten UIA scan wait so turns feel snappy.
      perception.setOcrWaitMs(0);
      perception.setScanWaitMs(200);
    }
    const session = new AgentSession({
      provider: planner,
      executor,
      safetyGate: new SafetyGate(config.safety.rules),
      mode,
      agentPreset: activeAgentPreset(config.agent),
      maxTurns: config.agent.maxTurns,
      maxSteps: config.agent.maxStepsPerTask,
      parallelCapture: !config.vision.somEnabled || !config.vision.somOverlay,
      signal: controller.signal,
      ...(framesAllowed
        ? {
            captureFrame: async (options?: CaptureFrameRequest): Promise<ProviderImage | null> => {
              if (!this.helper || this.perception !== perception || !perception) return null;
              try {
                const quality = Math.round(
                  Math.min(90, Math.max(35, config.capture.jpegQuality)),
                );
                if (options?.crop) {
                  const cropped = await this.helper.captureImage({
                    scale: 1,
                    quality,
                    crop: options.crop,
                    forceFresh: true,
                    ruler: true,
                  });
                  if (!cropped || cropped.mimeType !== "image/jpeg" || !cropped.dataBase64) return null;
                  return { mimeType: cropped.mimeType, dataBase64: cropped.dataBase64 };
                }
                const latest = perception.latestFrame();
                const previewScale = perception.getStats().previewScale;
                let scale = 1;
                if (latest && previewScale && previewScale > 0) {
                  const sourceWidth = latest.width / previewScale;
                  const sourceHeight = latest.height / previewScale;
                  scale = Math.min(
                    1,
                    config.capture.maxWidth / Math.max(1, sourceWidth),
                    config.capture.maxHeight / Math.max(1, sourceHeight),
                  );
                }
                let somTargets: Array<{ id: string; x: number; y: number; width: number; height: number }> | undefined;
                if (config.vision.somEnabled && config.vision.somOverlay) {
                  // Use the exact WorldState snapshot scanned for this turn so
                  // numbered badges on the JPEG match the prompt IDs 1:1.
                  const world = options?.world !== undefined ? options.world : perception.latestWorld();
                  if (world && world.targets.length > 0) {
                    const cap = Math.min(64, Math.max(1, config.vision.somMaxTargets));
                    somTargets = world.targets.slice(0, cap).map((t) => ({
                      id: t.id,
                      x: t.x,
                      y: t.y,
                      width: t.width,
                      height: t.height,
                    }));
                  }
                }
                const image = await this.helper.captureImage({
                  scale: Math.min(1, Math.max(0.05, scale)),
                  quality,
                  forceFresh: true,
                  ruler: true,
                  ...(somTargets && somTargets.length > 0 ? { somTargets } : {}),
                });
                if (!image || image.mimeType !== "image/jpeg" || !image.dataBase64) return null;
                return { mimeType: image.mimeType, dataBase64: image.dataBase64 };
              } catch {
                return null;
              }
            },
          }
        : {}),
      getWorld: (options) => {
        if (!perception || this.perception !== perception) return Promise.resolve(null);
        return perception.getWorld(options);
      },
      ...(this.memoryStore
        ? { getContext: () => this.memoryPromptContext() }
        : {}),
      probeSecureField: this.helper
        ? async () => (await this.helper!.probeSecureField()).secure === true
        : undefined,
      approve: (action) => this.requestApproval(action, controller.signal),
      onEvent: (event) => {
        // The host emits its own approval_request carrying a request id.
        if (event.type === "approval_required") return;
        this.emitAgent({ type: "session", event, at: this.now() });
        if (event.type === "say") {
          this.runSaidTexts.add(event.text.trim());
          this.speakAutomatically(event.text);
          this.recordMemory("assistant", event.text);
        }
      },
    });

    this.recordMemory("user", task);
    this.emitAgent({
      type: "run_started",
      task,
      mode,
      providerId,
      model: profile.model,
      at: this.now(),
    });
    this.beginCursorOverlay(mode);
    const lockReady = this.beginRunPointerLock(mode);

    void (async () => {
      if (lockReady) {
        const locked = await lockReady.catch(() => false);
        if (!locked && !controller.signal.aborted) {
          // Never drive the real desktop unlocked: without the helper-side
          // mouse lock the user's physical mouse could fight every action.
          throw new Error(
            "Fare kilidi etkinleştirilemedi; görev başlatılmadı. Yardımcıyı yeniden başlatıp tekrar deneyin.",
          );
        }
      }
      return await session.run(task);
    })()
      .then((result) => {
        const at = this.now();
        const executed = result.records.filter((record) => record.executed).length;
        const finished: IntegrationLastFinished = {
          status: result.status,
          executed,
          turns: result.turns,
          ...(result.message === undefined ? {} : { message: result.message }),
          ...(result.error === undefined ? {} : { error: result.error }),
          at,
        };
        this.lastFinished = finished;
        this.emitAgent({
          type: "finished",
          status: result.status,
          executed,
          turns: result.turns,
          ...(result.message === undefined ? {} : { message: result.message }),
          ...(result.error === undefined ? {} : { error: result.error }),
          at,
        });
        if (result.status === "done") {
          if (result.message !== undefined) {
            this.accountAssistantReply(result.message);
            this.speakAutomatically(result.message);
          }
        } else if (result.status !== "aborted") {
          this.announceRunFailure(
            describeRunFailure(result.status, result.error, result.message),
          );
        }
      })
      .catch((error: unknown) => {
        const at = this.now();
        const message = error instanceof Error ? error.message : "Session failed.";
        this.lastFinished = {
          status: "failed",
          executed: 0,
          turns: 0,
          error: message,
          at,
        };
        this.emitAgent({
          type: "finished",
          status: "failed",
          executed: 0,
          turns: 0,
          error: message,
          at,
        });
        this.announceRunFailure(describeRunFailure("failed", message));
      })
      .finally(() => {
        perception?.stop();
        if (this.perception === perception) {
          this.perceptionStats = perception?.getStats() ?? this.perceptionStats;
          this.perception = null;
        }
        if (this.currentAbort === controller) {
          this.running = false;
          this.currentTask = undefined;
          this.currentAbort = null;
          this.activePointer = null;
          this.endCursorOverlay();
          this.endRunPointerLock();
        }
        for (const pending of [...this.pendingApprovals.values()]) pending.cancel();
        this.pendingApprovals.clear();
        this.onRunSettled();
        this.emitState();
      });

    return { accepted: true };
  }

  private createPointer(): SkyfallPointer | null {
    if (!this.helper || !this.config.mouse.enabled) return null;
    return this.createConfiguredPointer(this.helper);
  }

  private createConfiguredPointer(helper: NativeHelperClient): SkyfallPointer {
    const mouse = this.config.mouse;
    return new SkyfallPointer(helper, {
      smoothMove: mouse.smoothMove,
      moveDurationMs: mouse.moveDurationMs,
      slowMode: mouse.slowMode,
      slowFactor: mouse.slowFactor,
      humanized: mouse.humanized,
      speedProfile: mouse.speedProfile,
      calibration: mouse.calibration,
      restoreCursor: mouse.restoreCursor,
      guardUserDrag: mouse.guardUserDrag,
      takeoverDistancePx: mouse.takeoverDistancePx,
      wheelRestMs: mouse.wheelRestMs,
      precisionScroll: mouse.precisionScroll,
      scrollSensitivity: mouse.scrollSensitivity,
      horizontalScrollSensitivity: mouse.horizontalScrollSensitivity,
      isUserInputLocked: () => this.pointerLockActive,
      onPressChange: (pressed) => {
        this.cursorOverlayPressed = pressed;
        if (this.cursorOverlayActive) {
          this.emitCursorOverlay({ active: true, pressed });
        }
      },
    });
  }

  // ---------- Helper mouse lock (user interference prevention) ----------
  // The helper's low-level mouse hook swallows every untagged physical mouse
  // event while locked; only Skyfall's tagged input passes. Lock lifetime is
  // serialized here and released on run end, approval wait, cancel, kill
  // switch, helper exit and dispose. Esc x2 remains the user's interrupt.

  private helperPointerLockSupported(): boolean {
    const helper = this.helper as
      | (Partial<NativeHelperClient> & { pointerLock?: unknown; pointerUnlock?: unknown })
      | null;
    return (
      !!helper &&
      typeof helper.pointerLock === "function" &&
      typeof helper.pointerUnlock === "function"
    );
  }

  private pointerLockDesired(): boolean {
    return (
      !this.disposed &&
      !this.pointerLockUserReleased &&
      (this.pointerLockCalibration ||
        this.pointerLockTransient ||
        (this.pointerLockWanted && !this.pointerLockPaused))
    );
  }

  private syncPointerLock(): Promise<void> {
    const step = async () => {
      while (this.helperPointerLockSupported()) {
        const desired = this.pointerLockDesired();
        if (desired === this.pointerLockActive) return;
        const helper = this.helper;
        if (!helper) {
          this.pointerLockActive = false;
          return;
        }
        if (desired) {
          try {
            const result = await helper.pointerLock();
            if (result?.locked === true) {
              this.pointerLockActive = true;
            } else {
              // Dry-run or a helper without a mouse hook: never claim a lock.
              this.pointerLockActive = false;
              return;
            }
          } catch {
            this.pointerLockActive = false;
            return;
          }
        } else {
          try {
            await helper.pointerUnlock();
          } catch {
            // Helper already stopped/exited; its exit path drops the lock.
          }
          this.pointerLockActive = false;
        }
      }
    };
    const run = this.pointerLockQueue.then(step, step);
    this.pointerLockQueue = run.catch(() => {});
    return this.pointerLockQueue;
  }

  private inputLockEligibleForRun(mode: AgentMode): boolean {
    if (!this.helperPointerLockSupported()) return false;
    if (!this.helperInfo.running || this.helperInfo.dryRun !== false) return false;
    if (!this.config.mouse.enabled) return false;
    return mode === "background" || mode === "drive" || mode === "live";
  }

  private beginRunPointerLock(mode: AgentMode): Promise<boolean> | null {
    const eligible = this.inputLockEligibleForRun(mode);
    this.pointerLockWanted = eligible;
    this.pointerLockPaused = false;
    this.pointerLockUserReleased = false;
    if (!eligible) return null;
    return this.syncPointerLock().then(() => this.pointerLockActive);
  }

  private endRunPointerLock(): void {
    if (!this.pointerLockWanted && !this.pointerLockPaused) return;
    this.pointerLockWanted = false;
    this.pointerLockPaused = false;
    void this.syncPointerLock();
  }

  private releaseAllPointerLocks(): void {
    this.pointerLockWanted = false;
    this.pointerLockPaused = false;
    this.pointerLockCalibration = false;
    this.pointerLockTransient = false;
    this.pointerLockUserReleased = false;
    void this.syncPointerLock();
  }

  // Helper process is gone; its exit path already dropped the OS lock.
  private dropPointerLockState(): void {
    this.pointerLockWanted = false;
    this.pointerLockPaused = false;
    this.pointerLockCalibration = false;
    this.pointerLockTransient = false;
    this.pointerLockUserReleased = false;
    this.pointerLockActive = false;
  }

  // Calibration board holds the lock for its whole 5-click run so the user
  // cannot bump the pointer between dots. Main-window IPC only.
  async setCalibrationInputLock(
    active: unknown,
  ): Promise<{ ok: boolean; locked: boolean; message?: string }> {
    if (this.disposed) return { ok: false, locked: false, message: "Skyfall kapanıyor." };
    if (active !== true) {
      this.pointerLockCalibration = false;
      await this.syncPointerLock();
      await this.restoreCalibrationClipboardIfNeeded();
      return { ok: true, locked: this.pointerLockActive };
    }
    if (!this.helper || !this.helperInfo.running) {
      return { ok: false, locked: false, message: "Yerel yardımcı çalışmıyor." };
    }
    if (this.helperInfo.dryRun !== false) {
      return { ok: false, locked: false, message: "Yardımcı dry-run modunda; fare kilitlenemez." };
    }
    if (this.running) {
      return { ok: false, locked: false, message: "Bir görev sürüyor; kalibrasyon başlatılamadı." };
    }
    if (this.helperInfo.armed === false) {
      return { ok: false, locked: false, message: "Acil durdurma devrede; önce yardımcıyı yeniden etkinleştirin." };
    }
    if (!this.helperPointerLockSupported()) {
      // Legacy/fake helper without a mouse hook: preserve the old behavior.
      return { ok: true, locked: false };
    }
    this.pointerLockCalibration = true;
    this.pointerLockPaused = false;
    this.pointerLockUserReleased = false;
    await this.syncPointerLock();
    if (!this.pointerLockActive) {
      this.pointerLockCalibration = false;
      void this.syncPointerLock();
      return {
        ok: false,
        locked: false,
        message: "Fare kilidi etkinleştirilemedi; kalibrasyon başlatılmadı.",
      };
    }
    return { ok: true, locked: true };
  }

  // Real click used by the calibration board. The caller (Electron main)
  // computes the physical pixel of a dot inside the main window; the helper
  // moves the real pointer there through the exact same SkyfallPointer path
  // agents use, presses once, and restores the user's cursor. Never fakes a
  // dry-run result: calibration requires the real helper.
  async calibrateClick(targetInput: unknown): Promise<CalibrationProbeOutcome> {
    if (this.disposed) {
      return { ok: false, code: "calibration_failed", message: "Skyfall kapanıyor." };
    }
    if (!this.helper || !this.helperInfo.running) {
      return { ok: false, code: "helper_not_running", message: "Yerel yardımcı çalışmıyor." };
    }
    if (this.helperInfo.dryRun === true) {
      return {
        ok: false,
        code: "dry_run",
        message: "Kalibrasyon gerçek yardımcıyla çalışır; dry-run modunda tıklama yapılamaz.",
      };
    }
    if (this.running) {
      return {
        ok: false,
        code: "busy",
        message: "Bir görev sürerken kalibrasyon başlatılamaz.",
      };
    }
    if (this.calibrationClickBusy) {
      return {
        ok: false,
        code: "busy",
        message: "Kalibrasyon tıklaması zaten sürüyor.",
      };
    }
    if (
      typeof targetInput !== "object" ||
      targetInput === null ||
      typeof (targetInput as { x?: unknown }).x !== "number" ||
      typeof (targetInput as { y?: unknown }).y !== "number"
    ) {
      return { ok: false, code: "invalid_target", message: "Kalibrasyon hedefi geçersiz." };
    }
    const raw = targetInput as { x: number; y: number };
    if (!Number.isFinite(raw.x) || !Number.isFinite(raw.y)) {
      return { ok: false, code: "invalid_target", message: "Kalibrasyon hedefi geçersiz." };
    }
    const expected = { x: Math.round(raw.x), y: Math.round(raw.y) };
    const rawWindowHandle =
      typeof (targetInput as { windowHandle?: unknown }).windowHandle === "string"
        ? (targetInput as { windowHandle: string }).windowHandle
        : "";
    const windowHandle = /^0x[0-9a-fA-F]{1,16}$/.test(rawWindowHandle) ? rawWindowHandle : null;
    const helper = this.helper;
    const pointer = this.createConfiguredPointer(helper);
    this.calibrationClickBusy = true;
    // The calibration test holds the lock across the whole run; direct
    // calibrateClick calls outside it lock transiently for this one click.
    const transient =
      !this.pointerLockCalibration &&
      this.helperInfo.dryRun === false &&
      this.helperPointerLockSupported();
    if (transient) {
      this.pointerLockUserReleased = false;
      this.pointerLockTransient = true;
      await this.syncPointerLock();
    }
    try {
      if (transient && !this.pointerLockActive) {
        return {
          ok: false,
          code: "pointer_lock_unavailable",
          message: "Fare kilidi etkinleştirilemedi; kalibrasyon tıklaması yapılmadı.",
        };
      }
      // A synthetic click only reaches the calibration board when the Skyfall
      // window is really the OS foreground window; otherwise it would activate
      // it, get swallowed, or land in whatever app is actually in front. Ask
      // the helper to bring the exact window forward and verify that it worked
      // before moving the pointer at all.
      if (windowHandle) {
        const focus = await helper.request<{ focused?: boolean }>(
          "focus_window",
          { id: windowHandle },
          3000,
        );
        if (!focus || focus.focused !== true) {
          return {
            ok: false,
            code: "not_focused",
            message:
              "Ana pencere önde değil; kalibrasyon tıklaması yapılmadı. Pencereyi öne getirip tekrar deneyin.",
          };
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
      }
      const initial = await pointer.state();
      const primary = initial.primary;
      if (
        !primary ||
        !Number.isFinite(primary.x) ||
        !Number.isFinite(primary.y) ||
        !Number.isFinite(primary.width) ||
        !Number.isFinite(primary.height) ||
        primary.width < 2 ||
        primary.height < 2
      ) {
        return {
          ok: false,
          code: "calibration_failed",
          message: "Birincil ekran bilgisi alınamadı.",
        };
      }
      if (
        expected.x < primary.x ||
        expected.y < primary.y ||
        expected.x >= primary.x + primary.width ||
        expected.y >= primary.y + primary.height
      ) {
        return {
          ok: false,
          code: "outside_display",
          message: "Kalibrasyon noktası birincil ekranın dışında.",
        };
      }
      const target = pixelToNormalized(expected, primary);
      const input = applyPointerCorrection(target, primary, this.config.mouse.calibration);
      const cursor = await pointer.click(target, "left", 1);
      return {
        ok: true,
        expected,
        target,
        input,
        cursor: { x: Math.round(cursor.x), y: Math.round(cursor.y) },
        primary,
      };
    } catch (error) {
      const code =
        error instanceof PointerError
          ? error.code
          : typeof (error as { code?: unknown })?.code === "string"
            ? String((error as { code: string }).code)
            : "calibration_failed";
      return {
        ok: false,
        code,
        message:
          code === "kill_switch_active"
            ? "Acil durdurma devrede; kalibrasyon tıklaması yapılmadı."
            : error instanceof Error
              ? error.message
              : "Kalibrasyon tıklaması başarısız.",
      };
    } finally {
      if (transient) {
        this.pointerLockTransient = false;
        await this.syncPointerLock();
      }
      this.calibrationClickBusy = false;
    }
  }

  private async restoreCalibrationClipboardIfNeeded(): Promise<void> {
    if (this.calibrationClipboardBackup === null) return;
    const saved = this.calibrationClipboardBackup;
    this.calibrationClipboardBackup = null;
    try {
      if (this.helper && this.helperInfo.running && this.helperInfo.dryRun === false) {
        await this.helper.clipboardWrite(saved);
      }
    } catch {
      // Best-effort clipboard restore.
    }
  }

  private createCalibrationPointer(
    helper: NativeHelperClient,
    opts?: {
      speedProfile?: "fast" | "human" | "slow";
      humanized?: boolean;
      bypassCalibration?: boolean;
      durationMs?: number;
    },
  ): SkyfallPointer {
    const mouse = this.config.mouse;
    return new SkyfallPointer(helper, {
      smoothMove: true,
      moveDurationMs: opts?.durationMs ?? mouse.moveDurationMs,
      slowMode: false,
      slowFactor: mouse.slowFactor,
      humanized: opts?.humanized ?? mouse.humanized,
      speedProfile: opts?.speedProfile ?? mouse.speedProfile,
      calibration: opts?.bypassCalibration ? { ...DEFAULT_POINTER_CORRECTION } : mouse.calibration,
      restoreCursor: false,
      guardUserDrag: false,
      takeoverDistancePx: mouse.takeoverDistancePx,
      wheelRestMs: 20,
      precisionScroll: true,
      scrollSensitivity: 1,
      horizontalScrollSensitivity: 1,
      isUserInputLocked: () => this.pointerLockActive,
      onPressChange: (pressed) => {
        this.cursorOverlayPressed = pressed;
        if (this.cursorOverlayActive) {
          this.emitCursorOverlay({ active: true, pressed });
        }
      },
    });
  }

  async runWindowSuiteWithProbe(
    probe: {
      hwnd: string;
      getBounds: () => { x: number; y: number; width: number; height: number };
      isAlwaysOnTop: () => boolean;
      isMaximized: () => boolean;
      isMinimized: () => boolean;
      isDestroyed: () => boolean;
      workArea: { x: number; y: number; width: number; height: number };
    },
    seed: string,
    refocusMain: () => Promise<void>,
  ): Promise<CalibrationProbeResponse> {
    if (this.disposed) return { ok: false, code: "calibration_failed", message: "Skyfall kapanıyor." };
    if (!this.helper || !this.helperInfo.running) {
      return { ok: false, code: "helper_not_running", message: "Yerel yardımcı çalışmıyor." };
    }
    if (this.helperInfo.dryRun === true) {
      return { ok: false, code: "dry_run", message: "Dry-run modunda pencere testi çalıştırılamaz." };
    }
    if (this.running) {
      return { ok: false, code: "busy", message: "Bir görev sürerken kalibrasyon çalıştırılamaz." };
    }
    if (this.helperInfo.armed === false) {
      return { ok: false, code: "kill_switch_active", message: "Acil durdurma devrede." };
    }
    const helper = this.helper;
    const phase = "window";
    const checks: CalibrationCheckResult[] = [];
    let hash = 2166136261 >>> 0;
    for (let i = 0; i < seed.length; i++) {
      hash ^= seed.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    const rng = createSeededRng(hash);
    const wa = probe.workArea;
    const tol = 36;
    const near = (a: number, b: number) => Math.abs(a - b) <= tol;
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const record = async (
      id: string,
      label: string,
      fn: () => Promise<{ ok: boolean; detail: string; metric?: string }>,
    ) => {
      const t0 = performance.now();
      try {
        const res = await fn();
        checks.push({
          id,
          phase,
          label,
          ok: res.ok,
          elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
          detail: res.detail,
          ...(res.metric ? { metric: res.metric } : {}),
        });
      } catch (err) {
        checks.push({
          id,
          phase,
          label,
          ok: false,
          elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    };

    try {
      await record("win.list_windows", "Pencere listesi (bounds, PID, süreç adı, durum)", async () => {
        const list = await helper.listWindows();
        const hit = list.windows.find(
          (w) => w.id.toLowerCase() === probe.hwnd.toLowerCase(),
        ) as
          | {
              id: string;
              title: string;
              bounds?: { x: number; y: number; width: number; height: number };
              pid?: number;
              processName?: string;
              state?: string;
            }
          | undefined;
        const ok = Boolean(hit && hit.bounds && typeof hit.pid === "number" && hit.state);
        return {
          ok,
          detail: hit
            ? `Bulundu: "${hit.title}" pid=${hit.pid} state=${hit.state} proc=${hit.processName ?? "-"}`
            : `Probe penceresi (${probe.hwnd}) listede bulunamadı`,
          metric: `${list.windows.length} pencere`,
        };
      });

      await record("win.move", "Pencereyi rastgele koordinata taşıma (move)", async () => {
        const rx = 120 + Math.floor(rng() * 320);
        const ry = 100 + Math.floor(rng() * 280);
        await helper.windowControl({ op: "move", id: probe.hwnd, x: rx, y: ry });
        await sleep(90);
        const b = probe.getBounds();
        const expX = Math.round(wa.x + (rx * wa.width) / 1000);
        const expY = Math.round(wa.y + (ry * wa.height) / 1000);
        const ok = near(b.x, expX) && near(b.y, expY);
        return {
          ok,
          detail: `hedef (${expX},${expY}) → gerçek (${b.x},${b.y})`,
          metric: `${b.x},${b.y}`,
        };
      });

      await record("win.resize", "Pencereyi rastgele boyuta ölçekleme (resize)", async () => {
        const rw = 340 + Math.floor(rng() * 180);
        const rh = 340 + Math.floor(rng() * 180);
        await helper.windowControl({ op: "resize", id: probe.hwnd, w: rw, h: rh });
        await sleep(90);
        const b = probe.getBounds();
        const expW = Math.round((rw * wa.width) / 1000);
        const expH = Math.round((rh * wa.height) / 1000);
        const ok = near(b.width, expW) && near(b.height, expH);
        return {
          ok,
          detail: `hedef ${expW}×${expH} → gerçek ${b.width}×${b.height}`,
          metric: `${b.width}×${b.height}`,
        };
      });

      const snapSpecs: Array<{
        id: string;
        op: string;
        label: string;
        ex: number;
        ey: number;
        ew: number;
        eh: number;
      }> = [
        { id: "win.snap_left", op: "snap_left", label: "Sol yarıya yaslama (snap_left)", ex: wa.x, ey: wa.y, ew: wa.width / 2, eh: wa.height },
        { id: "win.snap_right", op: "snap_right", label: "Sağ yarıya yaslama (snap_right)", ex: wa.x + wa.width / 2, ey: wa.y, ew: wa.width / 2, eh: wa.height },
        { id: "win.snap_top_left", op: "snap_top_left", label: "Sol üst çeyrek yaslama", ex: wa.x, ey: wa.y, ew: wa.width / 2, eh: wa.height / 2 },
        { id: "win.snap_top_right", op: "snap_top_right", label: "Sağ üst çeyrek yaslama", ex: wa.x + wa.width / 2, ey: wa.y, ew: wa.width / 2, eh: wa.height / 2 },
        { id: "win.snap_bottom_left", op: "snap_bottom_left", label: "Sol alt çeyrek yaslama", ex: wa.x, ey: wa.y + wa.height / 2, ew: wa.width / 2, eh: wa.height / 2 },
        { id: "win.snap_bottom_right", op: "snap_bottom_right", label: "Sağ alt çeyrek yaslama", ex: wa.x + wa.width / 2, ey: wa.y + wa.height / 2, ew: wa.width / 2, eh: wa.height / 2 },
      ];
      for (const s of snapSpecs) {
        await record(s.id, s.label, async () => {
          await helper.windowControl({ op: s.op, id: probe.hwnd });
          await sleep(85);
          const b = probe.getBounds();
          const ok = near(b.x, s.ex) && near(b.y, s.ey) && near(b.width, s.ew) && near(b.height, s.eh);
          return {
            ok,
            detail: `gerçek (${b.x},${b.y} ${b.width}×${b.height})`,
            metric: `${b.width}×${b.height}`,
          };
        });
      }

      await record("win.always_on_top", "Her zaman üstte sabitleme/kaldırma (always_on_top)", async () => {
        await helper.windowControl({ op: "always_on_top", id: probe.hwnd, on: true });
        await sleep(70);
        const onState = probe.isAlwaysOnTop();
        await helper.windowControl({ op: "always_on_top", id: probe.hwnd, on: false });
        await sleep(70);
        const offState = probe.isAlwaysOnTop();
        return {
          ok: onState === true && offState === false,
          detail: `on=${onState} → off=${offState}`,
        };
      });

      await record("win.max_min_restore", "Büyütme, küçültme ve eski boyuta döndürme", async () => {
        await helper.windowControl({ op: "maximize", id: probe.hwnd });
        await sleep(160);
        const maxOk = probe.isMaximized();
        await helper.windowControl({ op: "minimize", id: probe.hwnd });
        await sleep(160);
        const minOk = probe.isMinimized();
        await helper.windowControl({ op: "restore", id: probe.hwnd });
        await sleep(180);
        const restOk = !probe.isMinimized();
        return {
          ok: maxOk && minOk && restOk,
          detail: `max=${maxOk}, min=${minOk}, restore=${restOk}`,
        };
      });

      await record("win.focus_and_close", "Pencere odaklama ve temiz kapatma (focus + close)", async () => {
        const foc = await helper.focusWindow({ id: probe.hwnd });
        await sleep(60);
        await helper.windowControl({ op: "close", id: probe.hwnd });
        let destroyed = false;
        for (let i = 0; i < 20; i++) {
          if (probe.isDestroyed()) {
            destroyed = true;
            break;
          }
          await sleep(50);
        }
        return {
          ok: foc.focused === true && destroyed,
          detail: `focused=${foc.focused}, closed=${destroyed}`,
        };
      });
    } finally {
      await refocusMain();
    }

    return { ok: true, data: { checks } };
  }

  async calibrationProbe(
    requestInput: unknown,
    ctx: {
      viewport?: { left: number; top: number; width: number; height: number };
      toPhysical?: (pt: { fx: number; fy: number }) => { x: number; y: number };
      windowHandle?: string | null;
      refocusMain?: () => Promise<void>;
      contentProtectionOk?: boolean;
    } = {},
  ): Promise<CalibrationProbeResponse> {
    if (this.disposed) {
      return { ok: false, code: "calibration_failed", message: "Skyfall kapanıyor." };
    }
    if (!this.helper || !this.helperInfo.running) {
      return { ok: false, code: "helper_not_running", message: "Yerel yardımcı çalışmıyor." };
    }
    if (this.helperInfo.dryRun === true) {
      return {
        ok: false,
        code: "dry_run",
        message: "Kalibrasyon gerçek yardımcıyla çalışır; dry-run modunda çalıştırılamaz.",
      };
    }
    if (this.running) {
      return { ok: false, code: "busy", message: "Bir görev sürerken kalibrasyon başlatılamaz." };
    }
    if (this.helperInfo.armed === false) {
      return { ok: false, code: "kill_switch_active", message: "Acil durdurma devrede." };
    }
    if (typeof requestInput !== "object" || requestInput === null || typeof (requestInput as { op?: unknown }).op !== "string") {
      return { ok: false, code: "invalid_request", message: "Kalibrasyon isteği geçersiz." };
    }
    const req = requestInput as CalibrationProbeRequest;
    const helper = this.helper;
    const refocus = ctx.refocusMain ?? (async () => {});
    const resolvePoint = async (fx: number, fy: number) => {
      if (!ctx.toPhysical || !ctx.viewport) {
        throw new Error("Viewport dönüşümü hazır değil.");
      }
      if (!Number.isFinite(fx) || !Number.isFinite(fy) || fx < 0 || fx > 1 || fy < 0 || fy > 1) {
        throw new Error("Kalibrasyon noktası pencere dışında.");
      }
      const expected = ctx.toPhysical({ fx, fy });
      const state = await helper.pointerState();
      const primary = state.primary;
      if (!primary || primary.width < 2 || primary.height < 2) {
        throw new Error("Birincil ekran bilgisi alınamadı.");
      }
      const target = pixelToNormalized(expected, primary);
      return { expected, primary, target, viewport: ctx.viewport };
    };

    try {
      switch (req.op) {
        case "reset_calibration": {
          const res = this.updateConfig({ mouse: { calibration: { ...DEFAULT_POINTER_CORRECTION } } });
          if (!res.ok) {
            return { ok: false, code: "config_error", message: res.errors[0] ?? "Sıfırlanamadı." };
          }
          return { ok: true, data: { reset: true, calibration: res.state.config.mouse.calibration } };
        }
        case "pointer_move": {
          const { expected, primary, target, viewport } = await resolvePoint(req.fx, req.fy);
          const pointer = this.createCalibrationPointer(helper, {
            speedProfile: req.speedProfile,
            humanized: req.humanized,
            durationMs: req.durationMs,
          });
          const t0 = performance.now();
          const landed = await pointer.moveTo(target, req.durationMs !== undefined ? { durationMs: req.durationMs } : {});
          return {
            ok: true,
            data: {
              expected,
              x: Math.round(landed.x),
              y: Math.round(landed.y),
              elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
              primary,
              viewport,
            },
          };
        }
        case "pointer_click": {
          const { expected, primary, target, viewport } = await resolvePoint(req.fx, req.fy);
          const bypass = req.bypassCalibration === true;
          const pointer = this.createCalibrationPointer(helper, {
            speedProfile: req.speedProfile,
            humanized: req.humanized,
            bypassCalibration: bypass,
          });
          const activeCal = bypass ? DEFAULT_POINTER_CORRECTION : this.config.mouse.calibration;
          const input = applyPointerCorrection(target, primary, activeCal);
          const t0 = performance.now();
          const cursor = await pointer.click(
            target,
            req.button ?? "left",
            req.count ?? 1,
            {
              ...(req.modifiers ? { modifiers: req.modifiers } : {}),
              ...(req.holdMs !== undefined ? { holdMs: req.holdMs } : {}),
            },
          );
          return {
            ok: true,
            data: {
              expected,
              target,
              input,
              cursor: { x: Math.round(cursor.x), y: Math.round(cursor.y) },
              primary,
              viewport,
              elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
            },
          };
        }
        case "pointer_drag": {
          const fromRes = await resolvePoint(req.from.fx, req.from.fy);
          const toRes = await resolvePoint(req.to.fx, req.to.fy);
          const wpNorms: Array<{ x: number; y: number }> = [];
          if (Array.isArray(req.waypoints)) {
            for (const wp of req.waypoints) {
              const r = await resolvePoint(wp.fx, wp.fy);
              wpNorms.push(r.target);
            }
          }
          const pointer = this.createCalibrationPointer(helper, {
            humanized: req.humanized ?? true,
          });
          const t0 = performance.now();
          await pointer.drag(fromRes.target, toRes.target, req.durationMs ?? 220, {
            button: req.button ?? "left",
            ...(req.modifiers ? { modifiers: req.modifiers } : {}),
            ...(req.holdMs !== undefined ? { holdMs: req.holdMs } : {}),
            ...(req.settleMs !== undefined ? { settleMs: req.settleMs } : {}),
            ...(wpNorms.length > 0 ? { waypoints: wpNorms } : {}),
          });
          return { ok: true, data: { elapsedMs: Math.round((performance.now() - t0) * 10) / 10 } };
        }
        case "pointer_down": {
          const { target } = await resolvePoint(req.fx, req.fy);
          const pointer = this.createCalibrationPointer(helper, { speedProfile: "fast" });
          await pointer.mouseDown(target, req.button ?? "left");
          return { ok: true, data: { down: true } };
        }
        case "pointer_up": {
          const { target } = await resolvePoint(req.fx, req.fy);
          const pointer = this.createCalibrationPointer(helper, { speedProfile: "fast" });
          await pointer.mouseUp(target, req.button ?? "left");
          return { ok: true, data: { up: true } };
        }
        case "pointer_scroll": {
          const { target } = await resolvePoint(req.fx, req.fy);
          const pointer = this.createCalibrationPointer(helper, { speedProfile: "fast" });
          const res = await pointer.scroll(req.direction, req.amount, target, {
            ...(req.unit ? { unit: req.unit } : {}),
            ...(req.modifiers && req.modifiers.length > 0 ? { modifiers: req.modifiers } : {}),
          });
          return { ok: true, data: { scrolled: true, totalDelta: res.totalDelta } };
        }
        case "key_press": {
          await helper.input({ action: "press", key: req.key });
          return { ok: true, data: { pressed: req.key } };
        }
        case "key_type": {
          await helper.input({
            action: "type",
            text: req.text,
            ...(req.clear === true ? { clear: true } : {}),
            ...(req.submit === true ? { submit: true } : {}),
            ...(req.paste === true ? { paste: true } : {}),
          });
          return { ok: true, data: { typed: true } };
        }
        case "key_hotkey": {
          await helper.input({ action: "hotkey", keys: req.keys });
          return { ok: true, data: { hotkey: req.keys } };
        }
        case "key_down": {
          await helper.input({ action: "key_down", key: req.key });
          return { ok: true, data: { down: req.key } };
        }
        case "key_up": {
          await helper.input({ action: "key_up", key: req.key });
          return { ok: true, data: { up: req.key } };
        }
        case "clipboard_begin": {
          if (this.calibrationClipboardBackup === null) {
            const existing = await helper.clipboardRead().catch(() => ({ text: "" }));
            this.calibrationClipboardBackup = typeof existing.text === "string" ? existing.text : "";
          }
          await helper.clipboardWrite(req.sentinel);
          const readBack = await helper.clipboardRead();
          return { ok: true, data: { matched: readBack.text === req.sentinel } };
        }
        case "clipboard_verify_restore": {
          let preserved = false;
          try {
            const readBack = await helper.clipboardRead();
            preserved = readBack.text === req.sentinel;
          } finally {
            await this.restoreCalibrationClipboardIfNeeded();
          }
          return { ok: true, data: { preserved } };
        }
        case "probe_secure_field": {
          let res = await helper.probeSecureField();
          if (!res.secure) {
            await new Promise<void>((r) => setTimeout(r, 140));
            res = await helper.probeSecureField();
          }
          const gate = new SafetyGate();
          const mustDeny = [
            JSON.stringify({ action: "type", text: "secret" }),
            JSON.stringify({ action: "hotkey", keys: ["ctrl", "v"] }),
            JSON.stringify({ action: "key_down", key: "shift" }),
            JSON.stringify({ action: "uia_action", op: "toggle", x: 100, y: 100 }),
            JSON.stringify({ action: "write_file", path: "C:\\tmp\\x.txt", content: "1" }),
            JSON.stringify({ action: "file_ops", op: "mkdir", path: "C:\\tmp\\d" }),
            JSON.stringify({ action: "run_shell", command: "whoami" }),
          ];
          const gateBlockedAll = mustDeny.every((line) => {
            const p = parseActionLine(line);
            return gate.evaluate(p, { secureField: true }) === "deny";
          });
          return {
            ok: true,
            data: { secure: res.secure, method: res.method, gateBlockedAll },
          };
        }
        case "uia_probe": {
          const { target } = await resolvePoint(req.fx, req.fy);
          const pt = { x: Math.round(target.x), y: Math.round(target.y) };
          if (req.kind === "invoke") {
            const res = await helper.uiaInvoke(pt);
            return { ok: true, data: { performed: res.performed, name: res.name ?? "" } };
          }
          if (req.kind === "set_value") {
            const res = await helper.uiaSetValue(pt, req.text ?? "");
            return { ok: true, data: { performed: res.performed, name: res.name ?? "" } };
          }
          const res = await helper.uiaAction({ op: req.kind, x: pt.x, y: pt.y });
          return { ok: true, data: { performed: res.performed, name: res.name ?? "" } };
        }
        case "wait_for_probe": {
          const res = await helper.waitFor({
            kind: req.kind,
            ...(req.title !== undefined ? { title: req.title } : {}),
            ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
            ...(req.stableMs !== undefined ? { stableMs: req.stableMs } : {}),
            ...(req.threshold !== undefined ? { threshold: req.threshold } : {}),
          });
          return { ok: true, data: { ...res } };
        }
        case "os_suite": {
          const checks = await runOsSuite(helper, req.seed, refocus);
          return { ok: true, data: { checks } };
        }
        case "fs_suite": {
          const checks = await runFsSuite(helper, req.seed);
          return { ok: true, data: { checks } };
        }
        case "vision_suite": {
          const checks = await runVisionSuite(helper, req.seed, req.ocrFrame, req.ocrToken);
          return { ok: true, data: { checks } };
        }
        case "audio_system_suite": {
          const checks = await runAudioSystemSafetySuite(
            helper,
            this.getState(),
            () => this.listTtsVoices(),
            ctx.contentProtectionOk !== false,
          );
          return { ok: true, data: { checks } };
        }
        case "ai_vision_check": {
          return { ok: true, data: this.checkAiVisionReadiness() };
        }
        case "ai_vision_task": {
          return await this.runAiVisionArenaTask(helper, req, refocus);
        }
        default:
          return { ok: false, code: "invalid_request", message: "Bilinmeyen kalibrasyon komutu." };
      }
    } catch (error) {
      const code =
        error instanceof PointerError
          ? error.code
          : typeof (error as { code?: unknown })?.code === "string"
            ? String((error as { code: string }).code)
            : "calibration_failed";
      return {
        ok: false,
        code,
        message: error instanceof Error ? error.message : "Kalibrasyon adımı başarısız.",
      };
    }
  }

  private checkAiVisionReadiness(): {
    ready: boolean;
    providerId: string;
    model: string;
    local: boolean;
    framesAllowed: boolean;
    reason?: string;
  } {
    const config = this.config;
    const providerId = config.providers.active;
    const profile = config.providers.profiles[providerId];
    if (!profile) {
      return {
        ready: false,
        providerId,
        model: "",
        local: false,
        framesAllowed: false,
        reason: "Etkin sağlayıcı profili bulunamadı. Ayarlar → Sağlayıcı & Model bölümünden seçin.",
      };
    }
    const checkConfig: SkyfallConfig = {
      ...config,
      agent: { ...config.agent, mode: "drive" },
    };
    const blockers = getRunBlockers(checkConfig, {
      apiKeyConfigured: this.apiKeys.has(providerId),
      helperReady: this.helperInfo.running && this.helperInfo.armed !== false,
    });
    if (blockers.length > 0) {
      return {
        ready: false,
        providerId,
        model: profile.model,
        local: profile.local,
        framesAllowed: false,
        reason: blockers[0]!.message,
      };
    }
    const modelBlocker = this.catalogModelBlocker(providerId, profile);
    if (modelBlocker) {
      return {
        ready: false,
        providerId,
        model: profile.model,
        local: profile.local,
        framesAllowed: false,
        reason: modelBlocker.message,
      };
    }
    const framesAllowed = this.sessionFramesAllowed(providerId, config);
    if (!profile.vision || !framesAllowed) {
      return {
        ready: false,
        providerId,
        model: profile.model,
        local: profile.local,
        framesAllowed,
        reason: profile.local
          ? "AI Görerek Test için görüntülü model ve ekran karesi izni gerekir (Sağlayıcı & Model → Ekran karelerini bu sağlayıcıya gönder)."
          : "AI Görerek Test için görüntülü model ve ekran karesi paylaşım izni gerekir (Gizlilik → Bulutla ekran karesi paylaş + sağlayıcı kare izni).",
      };
    }
    return {
      ready: true,
      providerId,
      model: profile.model,
      local: profile.local,
      framesAllowed: true,
    };
  }

  private async runAiVisionArenaTask(
    helper: NativeHelperClient,
    req: Extract<CalibrationProbeRequest, { op: "ai_vision_task" }>,
    refocus: () => Promise<void>,
  ): Promise<CalibrationProbeResponse> {
    const task = typeof req.task === "string" ? req.task.trim() : "";
    if (!task || task.length > 2000) {
      return { ok: false, code: "invalid_request", message: "AI test görevi geçersiz." };
    }
    const readiness = this.checkAiVisionReadiness();
    if (!readiness.ready) {
      return {
        ok: false,
        code: "ai_vision_unavailable",
        message: readiness.reason ?? "Görüntülü AI sağlayıcısı hazır değil.",
      };
    }
    const config = this.config;
    const providerId = readiness.providerId;
    const profile = config.providers.profiles[providerId]!;
    const apiKey = this.apiKeys.get(providerId);
    let provider: PlannerProvider;
    try {
      provider = this.providerFactory({
        id: providerId,
        profile,
        config,
        ...(apiKey === undefined ? {} : { apiKey }),
      });
    } catch (error) {
      return {
        ok: false,
        code: "provider_error",
        message: error instanceof Error ? error.message : "AI sağlayıcısı oluşturulamadı.",
      };
    }
    const planner = this.wrapProviderWithFallback(providerId, provider, config);

    // Sandbox: AI test arena allows ONLY in-window visual interaction; OS/shell/file/app actions are hard-denied.
    const arenaRules: Partial<Record<ActionKind, SafetyDecision>> = {
      look: "allow",
      zoom: "allow",
      move: "allow",
      click: "allow",
      double_click: "allow",
      triple_click: "allow",
      right_click: "allow",
      middle_click: "allow",
      mouse_down: "allow",
      mouse_up: "allow",
      drag: "allow",
      scroll: "allow",
      type: "allow",
      press: "allow",
      key_down: "allow",
      key_up: "allow",
      hotkey: "allow",
      wait: "allow",
      wait_for: "allow",
      invoke: "allow",
      set_value: "allow",
      uia_action: "allow",
      say: "allow",
      done: "allow",
      run_shell: "deny",
      write_file: "deny",
      file_ops: "deny",
      read_file: "deny",
      list_dir: "deny",
      search_files: "deny",
      launch_app: "deny",
      open: "deny",
      window: "deny",
      focus_window: "deny",
      list_windows: "deny",
      clipboard_read: "deny",
      clipboard_write: "deny",
      system_info: "deny",
      volume: "deny",
    };

    const controller = new AbortController();
    const timeoutMs = Math.max(8000, Math.min(90000, req.timeoutMs ?? 45000));
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const prevAbort = this.currentAbort;
    this.currentAbort = controller;

    const perception = this.createPerception();
    perception?.setActivityMode("busy");
    perception?.start();
    perception?.setOcrWaitMs(0);

    const pointer = this.createConfiguredPointer(helper);
    const executor = new NativeExecutor(helper, { pointer });
    this.beginCursorOverlay("drive");

    try {
      await refocus();
      const session = new AgentSession({
        provider: planner,
        executor,
        safetyGate: new SafetyGate(arenaRules),
        mode: "drive",
        maxTurns: Math.max(1, Math.min(8, req.maxTurns ?? 5)),
        maxSteps: Math.max(1, Math.min(20, req.maxSteps ?? 12)),
        signal: controller.signal,
        ...(perception
          ? {
              captureFrame: async (options?: CaptureFrameRequest): Promise<ProviderImage | null> => {
                try {
                  const quality = Math.round(Math.min(90, Math.max(35, config.capture.jpegQuality)));
                  if (options?.crop) {
                    const cropped = await helper.captureImage({
                      scale: 1,
                      quality,
                      crop: options.crop,
                      forceFresh: true,
                      ruler: true,
                    });
                    if (!cropped || cropped.mimeType !== "image/jpeg" || !cropped.dataBase64) return null;
                    return { mimeType: cropped.mimeType, dataBase64: cropped.dataBase64 };
                  }
                  const latest = perception.latestFrame();
                  const previewScale = perception.getStats().previewScale;
                  let scale = 1;
                  if (latest && previewScale && previewScale > 0) {
                    const sourceWidth = latest.width / previewScale;
                    const sourceHeight = latest.height / previewScale;
                    scale = Math.min(
                      1,
                      config.capture.maxWidth / Math.max(1, sourceWidth),
                      config.capture.maxHeight / Math.max(1, sourceHeight),
                    );
                  }
                  let somTargets: Array<{ id: string; x: number; y: number; width: number; height: number }> | undefined;
                  if (config.vision.somEnabled && config.vision.somOverlay) {
                    const world = options?.world !== undefined ? options.world : perception.latestWorld();
                    if (world && world.targets.length > 0) {
                      const cap = Math.min(64, Math.max(1, config.vision.somMaxTargets));
                      somTargets = world.targets.slice(0, cap).map((t) => ({
                        id: t.id,
                        x: t.x,
                        y: t.y,
                        width: t.width,
                        height: t.height,
                      }));
                    }
                  }
                  const image = await helper.captureImage({
                    scale: Math.min(1, Math.max(0.05, scale)),
                    quality,
                    forceFresh: true,
                    ruler: true,
                    ...(somTargets && somTargets.length > 0 ? { somTargets } : {}),
                  });
                  if (!image || image.mimeType !== "image/jpeg" || !image.dataBase64) return null;
                  return { mimeType: image.mimeType, dataBase64: image.dataBase64 };
                } catch {
                  return null;
                }
              },
              getWorld: (options) => perception.getWorld(options),
            }
          : {}),
        probeSecureField: async () => (await helper.probeSecureField()).secure === true,
        approve: async () => false,
      });

      const result = await session.run(task);
      const executedActions = result.records.filter((r) => r.executed).map((r) => r.action.action);
      return {
        ok: true,
        data: {
          status: result.status,
          turns: result.turns,
          executed: executedActions.length,
          actions: executedActions,
          message: result.message ?? "",
          error: result.error ?? "",
          provider: readiness.providerId,
          model: readiness.model,
        },
      };
    } finally {
      clearTimeout(timer);
      perception?.stop();
      if (this.currentAbort === controller) {
        this.currentAbort = prevAbort;
      }
      this.endCursorOverlay();
    }
  }

  // Kill switch, cancel and dispose must never leave a synthetic mouse button
  // stuck down. The helper's pointer_release_all is armed-independent.
  private releasePointerButtons(): void {
    if (!this.helper) return;
    try {
      void this.helper.pointerReleaseAll().catch(() => {});
    } catch {
      // Best effort teardown.
    }
  }

  // While Skyfall really drives the desktop (non dry-run input modes), the OS
  // cursor is swapped for a transparent one and Electron draws the designed
  // ring cursor on top. Dry-run, guide and headless hosts keep the native cursor.
  private cursorOverlayEligible(mode: AgentMode): boolean {
    if (!this.cursorOverlaySink) return false;
    if (mode !== "background" && mode !== "drive" && mode !== "live") return false;
    if (!this.helper || typeof this.helper.cursorHide !== "function") return false;
    return this.helperInfo.running && this.helperInfo.dryRun === false;
  }

  private emitCursorOverlay(state: CursorOverlayState): boolean {
    if (!this.cursorOverlaySink) return true;
    try {
      this.cursorOverlaySink(state);
      return true;
    } catch {
      return false;
    }
  }

  private beginCursorOverlay(mode: AgentMode): void {
    if (!this.cursorOverlayEligible(mode) || this.cursorOverlayActive) return;
    const helper = this.helper!;
    const token = ++this.cursorOverlayToken;
    void (async () => {
      try {
        const result = await helper.cursorHide();
        if (token !== this.cursorOverlayToken || this.disposed) {
          // The run ended while the hide request was in flight: put the
          // system cursor back instead of leaving it invisible.
          try {
            await helper.cursorRestore();
          } catch {
            // Helper already gone.
          }
          return;
        }
        if (!result || result.dryRun === true || result.hidden === false) return;
        this.cursorOverlayActive = true;
        this.cursorOverlayPressed = false;
        if (!this.emitCursorOverlay({ active: true, pressed: false })) {
          // The overlay could not be shown: never leave the OS cursor hidden
          // without a ring to replace it.
          this.cursorOverlayActive = false;
          this.cursorOverlayPressed = false;
          this.emitCursorOverlay({ active: false, pressed: false });
          try {
            await helper.cursorRestore();
          } catch {
            // Helper already gone.
          }
          return;
        }
        this.startCursorOverlayPoll(token);
      } catch {
        // Older helpers or a failed hide leave the native cursor untouched.
      }
    })();
  }

  private startCursorOverlayPoll(token: number): void {
    this.stopCursorOverlayPoll();
    const helper = this.helper;
    if (!helper || typeof helper.pointerPressing !== "function") return;
    this.cursorOverlayTimer = setInterval(() => {
      if (token !== this.cursorOverlayToken || !this.cursorOverlayActive) return;
      // While the mouse hook locks physical input, pointer.onPressChange is the
      // authoritative source for the blue click ring flash.
      if (this.pointerLockActive) return;
      if (this.cursorOverlayPolling) return;
      this.cursorOverlayPolling = true;
      void helper
        .pointerPressing()
        .then((buttons) => {
          this.cursorOverlayPolling = false;
          if (token !== this.cursorOverlayToken || !this.cursorOverlayActive) return;
          if (this.pointerLockActive) return;
          const pressed =
            buttons?.any === true ||
            buttons?.left === true ||
            buttons?.right === true ||
            buttons?.middle === true;
          if (pressed === this.cursorOverlayPressed) return;
          this.cursorOverlayPressed = pressed;
          this.emitCursorOverlay({ active: true, pressed });
        })
        .catch(() => {
          this.cursorOverlayPolling = false;
        });
    }, 33);
    this.cursorOverlayTimer.unref?.();
  }

  private stopCursorOverlayPoll(): void {
    if (this.cursorOverlayTimer) {
      clearInterval(this.cursorOverlayTimer);
      this.cursorOverlayTimer = null;
    }
    this.cursorOverlayPolling = false;
  }

  private endCursorOverlay(): void {
    this.cursorOverlayToken++;
    this.stopCursorOverlayPoll();
    const wasActive = this.cursorOverlayActive;
    this.cursorOverlayActive = false;
    this.cursorOverlayPressed = false;
    if (!wasActive) return;
    this.emitCursorOverlay({ active: false, pressed: false });
    const helper = this.helper;
    if (helper && typeof helper.cursorRestore === "function") {
      try {
        void helper.cursorRestore().catch(() => {});
      } catch {
        // Best effort teardown.
      }
    }
  }

  cancel(): void {
    this.stopSpeakingInternal();
    this.stopGeminiPlayback(true);
    this.stopOpenAIRealtimePlayback(true);
    if (this.geminiToolRun) this.geminiToolRun.controller.abort();
    if (this.openaiRealtimeToolRun) this.openaiRealtimeToolRun.controller.abort();
    // Stopping must hand the mouse back immediately; Esc x2 does the same in
    // the helper before the host even sees the kill-switch event.
    this.pointerLockWanted = false;
    this.pointerLockPaused = false;
    void this.syncPointerLock();
    this.endCursorOverlay();
    this.releasePointerButtons();
    this.cancelInternal();
    if (this.liveActive) {
      if (this.livePhase !== "hearing" && this.livePhase !== "starting") {
        this.setLivePhase("listening");
      } else {
        this.emitState();
      }
    }
  }

  approve(requestId: unknown, approved: unknown): void {
    if (typeof requestId !== "string") return;
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) return;
    pending.resolve(approved === true);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.liveSessionToken++;
    this.teardownLiveSession();
    this.stopListeningSilently();
    this.stopSpeakingInternal();
    this.cancelInternal();
    for (const pending of [...this.pendingApprovals.values()]) pending.cancel();
    this.pendingApprovals.clear();
    this.helperUnsubscribe?.();
    this.helperUnsubscribe = undefined;
    this.disposeOcrEngine();
    this.disposeSttEngine();
    this.disposeTtsEngine();
    this.disposeWhisperService();
    this.endCursorOverlay();
    this.releasePointerButtons();
    this.releaseAllPointerLocks();
    void this.restoreCalibrationClipboardIfNeeded();
    // Put the render volume back before the helper closes stdin (the helper
    // also restores on exit as a second line of defence).
    this.audioDucker?.shutdown();
    this.helper?.stop();
    void this.queueIntegrationSync();
  }

  private cancelInternal(): void {
    if (!this.running) return;
    this.currentAbort?.abort();
    // Stop screen capture immediately on cancel / kill switch; the run's
    // finally block clears the worker reference and emits the final state.
    this.perception?.stop();
    for (const pending of [...this.pendingApprovals.values()]) pending.cancel();
  }

  /* ---------- Local voice pipeline ---------- */

  // Called by the Electron main process when the global push-to-talk shortcut
  // is (re)registered, so the settings panel can show its real state.
  setVoiceHotkeyStatus(registered: boolean, error?: string): void {
    const nextError = registered ? undefined : error;
    if (this.hotkeyRegistered === registered && this.hotkeyError === nextError) return;
    this.hotkeyRegistered = registered;
    this.hotkeyError = nextError;
    if (!this.disposed) this.emitState();
  }

  // Registration state of the global microphone toggle shortcut.
  setVoiceMicHotkeyStatus(registered: boolean, error?: string): void {
    const nextError = registered ? undefined : error;
    if (this.micHotkeyRegistered === registered && this.micHotkeyError === nextError) return;
    this.micHotkeyRegistered = registered;
    this.micHotkeyError = nextError;
    if (!this.disposed) this.emitState();
  }

  // Global mic shortcut: idle starts listening, an active one-shot listen stops,
  // and a live session toggles microphone mute without closing the session.
  toggleMicrophone(source: "hotkey" | "button" = "hotkey"): VoiceActionResult {
    if (this.disposed) return { ok: false, code: "disposed", message: "Skyfall kapanıyor." };
    if (this.liveActive) return this.setVoiceMuted(!this.voiceMuted);
    if (this.listening) {
      this.stopListening();
      return { ok: true };
    }
    return this.startListening(source);
  }

  startListening(source: "hotkey" | "button" = "button"): VoiceActionResult {
    if (this.disposed) return { ok: false, code: "disposed", message: "Skyfall kapanıyor." };
    if (!this.config.voice.enabled) {
      return {
        ok: false,
        code: "voice_disabled",
        message: "Sesli komut kapalı (Ayarlar → Ses).",
      };
    }
    const mode = this.config.voice.stt;
    if (this.listening || this.liveActive) return { ok: true };
    const desiredBackend = this.requestedLiveBackend();
    if (desiredBackend === "openai_realtime") {
      const blocker = this.openaiRealtimeStartBlocker();
      if (blocker) {
        this.sttError = blocker.message;
        this.emitVoiceError("stt", blocker.code, blocker.message);
        this.emitState();
        return { ok: false, code: blocker.code, message: blocker.message };
      }
      if (!this.liveCaptureAvailable()) {
        return {
          ok: false,
          code: "mic_unavailable",
          message: "Mikrofon yakalama kullanılamıyor.",
        };
      }
      return this.startLiveSession(source);
    }
    if (desiredBackend === "gemini") {
      const blocker = this.geminiStartBlocker();
      if (blocker) {
        this.sttError = blocker.message;
        this.emitVoiceError("stt", blocker.code, blocker.message);
        this.emitState();
        return { ok: false, code: blocker.code, message: blocker.message };
      }
      if (!this.liveCaptureAvailable()) {
        return {
          ok: false,
          code: "mic_unavailable",
          message: "Mikrofon yakalama kullanılamıyor.",
        };
      }
      return this.startLiveSession(source);
    }
    if (mode === "off") {
      return { ok: false, code: "stt_off", message: "Konuşma tanıma kapalı (Ayarlar → Ses)." };
    }
    if (mode === "provider") {
      this.sttError = PROVIDER_STT_UNAVAILABLE_MESSAGE;
      this.emitVoiceError("stt", "stt_backend_unavailable", PROVIDER_STT_UNAVAILABLE_MESSAGE);
      this.emitState();
      return { ok: false, code: "stt_backend_unavailable", message: PROVIDER_STT_UNAVAILABLE_MESSAGE };
    }
    if (desiredBackend === "local" && this.liveCaptureAvailable()) {
      return this.startLiveSession(source);
    }
    return this.startLegacyListening(source, true);
  }

  // Single-shot Windows Speech path: one listen(), one run(), then TTS. Used
  // when liveMode is off, when no renderer microphone capture bridge exists
  // (tests/headless), or as the automatic fallback when whisper.cpp cannot run.
  private startLegacyListening(
    source: "hotkey" | "button",
    emitListeningEvent: boolean,
  ): VoiceActionResult {
    let engine: SttEngine | null;
    try {
      engine = this.ensureSttEngine();
    } catch (error) {
      const code = error instanceof VoiceError ? error.code : "stt_failed";
      const message = error instanceof Error ? error.message : "Konuşma tanıma başlatılamadı.";
      this.sttError = message;
      this.emitVoiceError("stt", code, message);
      this.emitState();
      return { ok: false, code, message };
    }
    if (!engine) {
      return { ok: false, code: "stt_unavailable", message: "Konuşma tanıma motoru kullanılamıyor." };
    }
    const token = ++this.listenToken;
    this.listening = true;
    this.syncAudioDuck();
    this.sttError = undefined;
    if (emitListeningEvent) {
      this.emitAgent({ type: "voice", event: { kind: "listening", source }, at: this.now() });
    }
    this.emitState();
    void engine
      .listen()
      .then((result) => this.onListenResult(token, result))
      .catch((error: unknown) => this.onListenError(token, error));
    return { ok: true };
  }

  stopListening(): void {
    if (this.liveActive) {
      this.stopLiveSession("stopped");
      return;
    }
    if (!this.listening) return;
    this.listenToken++;
    this.listening = false;
    this.syncAudioDuck();
    const engine = this.sttEngine;
    if (engine) void engine.stop().catch(() => {});
    this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "stopped" }, at: this.now() });
    this.emitState();
  }

  // Google-Live-style mute: the live session and capture pipeline stay alive,
  // but the microphone sends no audio and produces no captions/utterances.
  setVoiceMuted(mutedInput: boolean): VoiceActionResult {
    if (this.disposed) return { ok: false, code: "disposed", message: "Skyfall kapanıyor." };
    if (!this.liveActive) {
      return { ok: false, code: "not_live", message: "Canlı dinleme etkin değil." };
    }
    const muted = mutedInput === true;
    if (this.voiceMuted === muted) return { ok: true };
    this.voiceMuted = muted;
    // Muting stops Skyfall from listening: release any PC-audio duck that
    // only existed so the microphone could hear over music.
    this.syncAudioDuck();
    if (muted) {
      this.liveFollowUpUntil = 0;
      this.livePartial = undefined;
      const partialAbort = this.livePartialAbort;
      this.livePartialAbort = null;
      this.livePartialBusy = false;
      if (partialAbort) partialAbort.abort();
    }
    const capture = this.captureController;
    if (capture?.mute) {
      try {
        capture.mute(muted);
      } catch {
        // Capture mute is best effort; host-side gating still blocks audio.
      }
    }
    if (!muted && this.liveBackend === "local") this.armPushToTalkWindow();
    this.emit("skyfall:voice-level", { rms: 0, peak: 0, speaking: false });
    if (muted && this.livePhase === "hearing") {
      this.setLivePhase("listening");
    } else {
      this.emitState();
    }
    return { ok: true };
  }

  async speak(textInput: unknown): Promise<VoiceActionResult> {
    if (this.disposed) return { ok: false, code: "disposed", message: "Skyfall kapanıyor." };
    if (typeof textInput !== "string") {
      return { ok: false, code: "invalid_speech", message: "Seslendirilecek metin geçersiz." };
    }
    if (!this.config.voice.enabled) {
      return { ok: false, code: "voice_disabled", message: "Ses kapalı (Ayarlar → Ses)." };
    }
    if (this.config.voice.tts === "off") {
      return { ok: false, code: "tts_off", message: "Seslendirme kapalı (Ayarlar → Ses)." };
    }
    const clean = normalizeSpeechText(textInput, 1200);
    if (!clean) {
      return { ok: false, code: "empty_speech", message: "Seslendirilecek metin boş." };
    }
    let engine: TtsEngine | null;
    try {
      engine = this.ensureTtsEngine();
    } catch (error) {
      const code = error instanceof VoiceError ? error.code : "tts_failed";
      const message = error instanceof Error ? error.message : "Seslendirme motoru başlatılamadı.";
      this.ttsError = message;
      this.emitVoiceError("tts", code, message);
      this.emitState();
      return { ok: false, code, message };
    }
    if (!engine) {
      return { ok: false, code: "tts_unavailable", message: "Seslendirme motoru kullanılamıyor." };
    }
    this.pendingSpeaks++;
    this.ttsError = undefined;
    this.syncLiveSpeechState();
    this.emitState();
    try {
      const result = await engine.speak(clean);
      this.pendingSpeaks = Math.max(0, this.pendingSpeaks - 1);
      this.syncLiveSpeechState();
      if (!this.disposed) {
        this.emitAgent({
          type: "voice",
          event: {
            kind: "speech",
            chars: clean.length,
            ...(result.voice ? { voice: result.voice } : {}),
            elapsedMs: result.elapsedMs,
          },
          at: this.now(),
        });
        this.emitState();
      }
      return { ok: true };
    } catch (error) {
      this.pendingSpeaks = Math.max(0, this.pendingSpeaks - 1);
      this.syncLiveSpeechState();
      const code = error instanceof VoiceError ? error.code : "tts_failed";
      const message = error instanceof Error ? error.message : "Seslendirme başarısız.";
      const intentional = code === "tts_stopped" || code === "tts_disposed";
      if (!intentional) this.ttsError = message;
      if (!this.disposed && !intentional) this.emitVoiceError("tts", code, message);
      if (!this.disposed) this.emitState();
      return { ok: false, code, message };
    }
  }

  // Lists installed/available voices for the settings picker; never throws upward.
  async listTtsVoices(): Promise<TtsVoiceInfo[]> {
    if (this.disposed) return [];
    try {
      const existing = this.ttsEngine;
      if (existing instanceof PiperTtsEngine || existing instanceof SapiTtsEngine) {
        return await existing.listVoices();
      }
      const mode = this.config.voice.tts === "neural" ? "neural" : "system";
      const temp = this.createTts(mode, this.ttsOptions());
      if (!(temp instanceof PiperTtsEngine) && !(temp instanceof SapiTtsEngine)) {
        temp?.dispose();
        return [];
      }
      try {
        return await temp.listVoices();
      } finally {
        temp.dispose();
      }
    } catch {
      return [];
    }
  }

  // Manual "install local Whisper now" action from Settings; the live loop
  // also triggers this automatically when a session starts without it.
  async installWhisper(): Promise<VoiceActionResult> {
    if (this.disposed) {
      return { ok: false, code: "disposed", message: "Skyfall kapanıyor." };
    }
    try {
      const whisper = this.ensureWhisperService();
      await whisper.install();
      if (!this.disposed) this.emitState();
      return { ok: true };
    } catch (error) {
      const code = error instanceof VoiceError ? error.code : "whisper_install_failed";
      const message = error instanceof Error ? error.message : "Yerel Whisper kurulamadı.";
      this.sttError = message;
      this.emitVoiceError("stt", code, message);
      if (!this.disposed) this.emitState();
      return { ok: false, code, message };
    }
  }

  private speakAutomatically(text: string | undefined): void {
    if (this.disposed) return;
    if (!this.config.voice.enabled || this.config.voice.tts === "off") return;
    if (!this.config.voice.speakReplies) return;
    const clean = normalizeSpeechText(text ?? "", 1200);
    if (!clean) return;
    void this.speak(clean).catch(() => {});
  }

  /* ---------- Continuous live voice loop ---------- */

  private resolveOpenAIKey(): string | undefined {
    const direct = this.apiKeys.get("openai");
    if (direct && direct.trim()) return direct.trim();
    for (const [id, profile] of Object.entries(this.config.providers.profiles)) {
      if (profile.preset === "openai") {
        const key = this.apiKeys.get(id);
        if (key && key.trim()) return key.trim();
      }
    }
    return undefined;
  }

  private openaiRealtimePermitted(config: SkyfallConfig = this.config): boolean {
    if (config.privacy.localOnly) return false;
    if (!config.privacy.shareAudioWithCloud) return false;
    return (
      config.privacy.providerConsent.openai === true ||
      config.privacy.providerConsent["openai-realtime"] === true
    );
  }

  private openaiRealtimeCanRun(config: SkyfallConfig = this.config): boolean {
    return this.openaiRealtimePermitted(config) && this.resolveOpenAIKey() !== undefined;
  }

  private openaiRealtimeStartBlocker(): { code: string; message: string } | null {
    if (!this.openaiRealtimePermitted()) {
      const message = this.config.privacy.localOnly
        ? "Yalnızca yerel mod açıkken OpenAI Realtime kullanılamaz (Ayarlar → Gizlilik)."
        : "OpenAI Realtime için bulut ses paylaşımı ve OpenAI izni gerekli (Ayarlar → Gizlilik).";
      return { code: "openai_realtime_not_permitted", message };
    }
    if (this.resolveOpenAIKey() === undefined) {
      return {
        code: "openai_key_missing",
        message: "OpenAI API anahtarı gerekli (Ayarlar → Sağlayıcılar).",
      };
    }
    return null;
  }

  private openaiRealtimeFramesAllowed(config: SkyfallConfig = this.config): boolean {
    return this.openaiRealtimePermitted(config) && config.privacy.shareFramesWithCloud === true;
  }

  private openaiRealtimeModelName(): string {
    return this.config.voice.openaiRealtimeModel.trim() || OPENAI_REALTIME_DEFAULT_MODEL;
  }

  private openaiRealtimeVoiceName(): string {
    return this.config.voice.openaiRealtimeVoice.trim() || OPENAI_REALTIME_DEFAULT_VOICE;
  }

  private geminiCanRun(config: SkyfallConfig = this.config): boolean {
    return this.geminiPermitted(config) && this.resolveGeminiKey() !== undefined;
  }

  // Which live backend a new session should use. Explicit cloud backends are
  // returned even when blocked so startListening can report the exact gap.
  private requestedLiveBackend(): "gemini" | "openai_realtime" | "local" | null {
    const voice = this.config.voice;
    if (!voice.liveMode) return null;
    if (voice.liveBackend === "gemini") return "gemini";
    if (voice.liveBackend === "openai_realtime") return "openai_realtime";
    if (voice.liveBackend === "local_whisper") {
      return voice.stt === "local_whisper" ? "local" : null;
    }
    if (this.geminiCanRun()) return "gemini";
    if (this.openaiRealtimeCanRun()) return "openai_realtime";
    return voice.stt === "local_whisper" ? "local" : null;
  }

  private geminiStartBlocker(): { code: string; message: string } | null {
    if (!this.geminiPermitted()) {
      const message = this.config.privacy.localOnly
        ? "Yalnızca yerel mod açıkken Gemini Live kullanılamaz (Ayarlar → Gizlilik)."
        : "Gemini Live için bulut ses paylaşımı ve Google/Gemini ses izni gerekli (Ayarlar → Gizlilik).";
      return { code: "gemini_not_permitted", message };
    }
    if (this.resolveGeminiKey() === undefined) {
      return {
        code: "gemini_key_missing",
        message: "Gemini Live API anahtarı gerekli (Ayarlar → Ses).",
      };
    }
    return null;
  }

  private geminiFramesAllowed(config: SkyfallConfig = this.config): boolean {
    return this.geminiPermitted(config) && config.privacy.shareFramesWithCloud === true;
  }

  private shouldUseLiveLoop(): boolean {
    return this.requestedLiveBackend() !== null && this.liveCaptureAvailable();
  }

  private liveCaptureAvailable(): boolean {
    if (this.captureController) return true;
    if (!this.createCaptureFactory) return false;
    try {
      this.captureController = this.createCaptureFactory();
    } catch {
      this.captureController = null;
    }
    return this.captureController !== null;
  }

  private captureSettings(): VoiceCaptureSettings {
    const voice = this.config.voice;
    const base: VoiceCaptureSettings = {
      silenceMs: voice.silenceMs,
      minSpeechMs: voice.minSpeechMs,
      maxUtteranceMs: voice.maxUtteranceMs,
      partials: voice.livePartials,
      partialIntervalMs: 300,
      bargeIn: voice.bargeIn,
      effects: voice.effects,
    };
    // Cloud live APIs consume raw PCM; local Whisper keeps the exact WAV/VAD settings.
    return this.liveBackend === "gemini" || this.liveBackend === "openai_realtime"
      ? { ...base, streamAudio: true }
      : base;
  }

  private startLiveSession(source: "hotkey" | "button"): VoiceActionResult {
    const token = ++this.liveSessionToken;
    const desired = this.requestedLiveBackend();
    this.liveBackend =
      desired === "gemini"
        ? "gemini"
        : desired === "openai_realtime"
          ? "openai_realtime"
          : "local";
    this.closeGeminiClient();
    this.closeOpenAIRealtimeClient();
    this.resetGeminiTurnState(true);
    this.geminiError = undefined;
    this.openaiRealtimeError = undefined;
    this.openaiRealtimeHeard = "";
    this.openaiRealtimeTaskText = "";
    this.openaiRealtimeReply = "";
    this.openaiRealtimeSeenCalls.clear();
    this.liveActive = true;
    this.voiceMuted = false;
    this.livePartial = undefined;
    this.liveFollowUpUntil = 0;
    this.livePhase = "off";
    this.emitAgent({ type: "voice", event: { kind: "listening", source }, at: this.now() });
    this.setLivePhase("starting", token);
    void this.prepareLiveSession(token);
    return { ok: true };
  }

  private async prepareLiveSession(token: number): Promise<void> {
    if (this.liveBackend === "openai_realtime") {
      try {
        await this.prepareOpenAIRealtimeSession(token);
        return;
      } catch (error) {
        if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
        const code =
          error instanceof OpenAIRealtimeError
            ? error.code
            : error instanceof VoiceError
              ? error.code
              : "openai_realtime_failed";
        const message =
          error instanceof Error ? error.message : "OpenAI Realtime başlatılamadı.";
        this.openaiRealtimeError = message;
        this.sttError = message;
        this.emitVoiceError("stt", code, message);
        this.closeOpenAIRealtimeClient();
        this.stopOpenAIRealtimePlayback(true);
        this.resetCaptureForSetupRetry();
        if (this.config.voice.stt === "local_whisper" && this.liveCaptureAvailable()) {
          this.liveBackend = "local";
          try {
            await this.prepareLocalLiveSession(token);
            if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
            this.sttError = undefined;
            this.emitState();
            return;
          } catch (localError) {
            if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
            this.handleLiveSetupFailure(localError);
            return;
          }
        }
        this.handleLiveSetupFailure(error, true);
        return;
      }
    }
    if (this.liveBackend === "gemini") {
      try {
        await this.prepareGeminiLiveSession(token);
        return;
      } catch (error) {
        if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
        const code =
          error instanceof GeminiLiveError
            ? error.code
            : error instanceof VoiceError
              ? error.code
              : "gemini_failed";
        const message = error instanceof Error ? error.message : "Gemini Live başlatılamadı.";
        this.geminiError = message;
        this.sttError = message;
        this.emitVoiceError("stt", code, message);
        this.closeGeminiClient();
        this.stopGeminiPlayback();
        this.resetCaptureForSetupRetry();
        this.resetGeminiTurnState(false);
        if (this.config.voice.stt === "local_whisper" && this.liveCaptureAvailable()) {
          // Cloud setup failed: keep the live session useful through the fully
          // local Whisper loop instead of ending voice control.
          this.liveBackend = "local";
          try {
            await this.prepareLocalLiveSession(token);
            if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
            this.sttError = undefined;
            this.emitState();
            return;
          } catch (localError) {
            if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
            this.handleLiveSetupFailure(localError);
            return;
          }
        }
        this.handleLiveSetupFailure(error, true);
        return;
      }
    }
    try {
      await this.prepareLocalLiveSession(token);
    } catch (error) {
      if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
      this.handleLiveSetupFailure(error);
    }
  }

  private async prepareLocalLiveSession(token: number): Promise<void> {
    const whisper = this.ensureWhisperService();
    if (!whisper.isInstalled()) {
      this.emitState();
      await whisper.install();
    }
    if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
    await whisper.ensureReady();
    if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
    const capture = this.captureController;
    if (!capture) throw new VoiceError("mic_unavailable", "Mikrofon yakalama kullanılamıyor.");
    const started = this.awaitCaptureStarted();
    capture.start(this.captureSettings());
    await started;
    if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
    this.setLivePhase("listening", token);
    this.armPushToTalkWindow();
  }

  private geminiSystemInstruction(): string {
    let facts: string[] | undefined;
    let preferences: string[] | undefined;
    let session: string | undefined;
    const store = this.memoryStore;
    if (store && this.config.memory.enabled) {
      try {
        const context = store.context(this.config.memory.sessionContextTurns);
        if (context.facts.length > 0) facts = [...context.facts];
        if (context.preferences.length > 0) preferences = [...context.preferences];
        const sessionText = context.session.join("\n").trim();
        if (sessionText) session = sessionText;
      } catch {
        // Memory context is best effort; voice must still work without it.
      }
    }
    const base = buildGeminiLiveSystemInstruction({
      platform: process.platform,
      ...(facts === undefined ? {} : { facts }),
      ...(preferences === undefined ? {} : { preferences }),
      ...(session === undefined ? {} : { session }),
    });
    return appendAgentPreset(base, activeAgentPreset(this.config.agent));
  }

  private createGeminiClient(
    token: number,
    apiKey: string,
    resumptionHandle?: string,
  ): GeminiLiveClient {
    const options: GeminiLiveClientOptions = {
      apiKey,
      model: this.geminiModelName(),
      voice: this.config.voice.geminiVoice.trim() || DEFAULT_GEMINI_VOICE,
      systemInstruction: this.geminiSystemInstruction(),
      tool: GEMINI_DESKTOP_TOOL,
      ...(resumptionHandle === undefined ? {} : { resumptionHandle }),
      ...(this.geminiSocketFactory === undefined
        ? {}
        : { socketFactory: this.geminiSocketFactory }),
      onMessage: (event) => this.handleGeminiLiveEvent(token, event),
      onError: (message, code) => this.handleGeminiRuntimeError(token, code, message),
      onClose: () => this.handleGeminiSocketClosed(token),
    };
    return new GeminiLiveClient(options);
  }

  private async prepareOpenAIRealtimeSession(token: number): Promise<void> {
    const blocker = this.openaiRealtimeStartBlocker();
    if (blocker) throw new OpenAIRealtimeError(blocker.code, blocker.message);
    const apiKey = this.resolveOpenAIKey();
    if (!apiKey) {
      throw new OpenAIRealtimeError("openai_key_missing", "OpenAI API anahtarı gerekli.");
    }
    if (!this.hasCaptureFactory) {
      throw new OpenAIRealtimeError("mic_unavailable", "Mikrofon yakalama kullanılamıyor.");
    }
    const client = new OpenAIRealtimeClient({
      apiKey,
      model: this.openaiRealtimeModelName(),
      voice: this.openaiRealtimeVoiceName(),
      systemInstruction: this.geminiSystemInstruction(),
      silenceDurationMs: this.config.voice.silenceMs,
      ...(this.openaiRealtimeSocketFactory === undefined
        ? {}
        : { socketFactory: this.openaiRealtimeSocketFactory }),
      onMessage: (event) => this.handleOpenAIRealtimeEvent(token, event),
      onError: (message, code) => {
        if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
        if (this.liveBackend !== "openai_realtime") return;
        this.openaiRealtimeError = message;
        this.sttError = message;
        this.emitVoiceError("stt", code, message);
        this.stopLiveSession("rejected");
      },
      onClose: () => {
        if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
        if (this.liveBackend !== "openai_realtime") return;
        this.openaiRealtimeError = "OpenAI Realtime bağlantısı kapandı.";
        this.stopLiveSession("stopped");
      },
    });
    this.openaiRealtimeClient = client;
    try {
      await client.connect();
    } catch (error) {
      if (this.openaiRealtimeClient === client) this.openaiRealtimeClient = null;
      try {
        client.close();
      } catch {
        // Best effort close.
      }
      throw error;
    }
    if (this.disposed || token !== this.liveSessionToken || !this.liveActive) {
      try {
        client.close();
      } catch {
        // Best effort.
      }
      if (this.openaiRealtimeClient === client) this.openaiRealtimeClient = null;
      return;
    }
    if (this.liveBackend !== "openai_realtime") return;
    const capture = this.captureController;
    if (!capture) {
      throw new OpenAIRealtimeError("mic_unavailable", "Mikrofon yakalama kullanılamıyor.");
    }
    const started = this.awaitCaptureStarted();
    capture.start(this.captureSettings());
    await started;
    if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
    this.setLivePhase("listening", token);
  }

  private closeOpenAIRealtimeClient(): void {
    const client = this.openaiRealtimeClient;
    this.openaiRealtimeClient = null;
    if (!client) return;
    try {
      client.close();
    } catch {
      // Best effort close.
    }
  }

  private clearOpenAIRealtimePlaybackTimer(): void {
    if (this.openaiRealtimePlaybackTimer) {
      clearTimeout(this.openaiRealtimePlaybackTimer);
      this.openaiRealtimePlaybackTimer = null;
    }
  }

  private stopOpenAIRealtimePlayback(sendStop = true): void {
    this.clearOpenAIRealtimePlaybackTimer();
    const wasActive = this.openaiRealtimePlayback !== "idle";
    this.openaiRealtimePlayback = "idle";
    if (sendStop && wasActive) this.emit("skyfall:live-audio", { kind: "stop" });
    if (wasActive) this.notifyTtsSpeaking(false);
  }

  private handleOpenAIRealtimePlaybackEvent(playing: boolean): void {
    if (this.disposed || !this.liveActive || this.liveBackend !== "openai_realtime") return;
    const token = this.liveSessionToken;
    if (playing) {
      this.openaiRealtimePlayback = "playing";
      this.clearOpenAIRealtimePlaybackTimer();
      this.notifyTtsSpeaking(true);
      if (!this.openaiRealtimeToolRun) this.setLivePhase("speaking", token);
      return;
    }
    const wasActive = this.openaiRealtimePlayback !== "idle";
    this.clearOpenAIRealtimePlaybackTimer();
    this.openaiRealtimePlayback = "idle";
    if (!wasActive) return;
    this.notifyTtsSpeaking(false);
    if (this.openaiRealtimeToolRun) this.setLivePhase("thinking", token);
    else if (this.livePhase === "speaking" || this.livePhase === "thinking") {
      this.setLivePhase("listening", token);
    }
  }

  private handleOpenAIRealtimeEvent(token: number, event: OpenAIRealtimeIncoming): void {
    if (
      this.disposed ||
      !this.liveActive ||
      token !== this.liveSessionToken ||
      this.liveBackend !== "openai_realtime"
    ) {
      return;
    }
    if (event.error) {
      this.openaiRealtimeError = event.error;
      this.emitVoiceError("stt", "openai_realtime_error", event.error);
      this.emitState();
    }
    if (event.speechStarted) {
      this.stopOpenAIRealtimePlayback(true);
      if (this.openaiRealtimeToolRun) this.openaiRealtimeToolRun.controller.abort();
      this.openaiRealtimeHeard = "";
      this.setLivePhase("hearing", token);
    }
    if (event.inputTranscript) {
      this.openaiRealtimeHeard += event.inputTranscript;
      this.livePartial = clipGeminiText(this.openaiRealtimeHeard, 200);
      this.emitAgent({
        type: "voice",
        event: { kind: "partial", text: this.livePartial },
        at: this.now(),
      });
      this.emitState();
    }
    if (event.speechEnded && this.openaiRealtimeHeard.trim()) {
      const text = this.openaiRealtimeHeard.trim();
      this.openaiRealtimeTaskText = text;
      this.openaiRealtimeHeard = "";
      this.livePartial = undefined;
      this.recordMemory("user", text);
      this.emitAgent({
        type: "voice",
        event: { kind: "transcript", text, wake: false },
        at: this.now(),
      });
      if (!this.openaiRealtimeToolRun) this.setLivePhase("thinking", token);
    }
    if (event.outputTranscript) {
      this.openaiRealtimeReply += event.outputTranscript;
      this.emitAgent({
        type: "voice",
        event: { kind: "reply_partial", text: this.openaiRealtimeReply },
        at: this.now(),
      });
    }
    if (event.audio.length > 0 && this.config.voice.speakReplies) {
      if (this.openaiRealtimePlayback === "idle") {
        this.openaiRealtimePlayback = "pending";
        this.notifyTtsSpeaking(true);
        if (!this.openaiRealtimeToolRun) this.setLivePhase("speaking", token);
      }
      this.clearOpenAIRealtimePlaybackTimer();
      this.openaiRealtimePlaybackTimer = setTimeout(() => {
        this.openaiRealtimePlaybackTimer = null;
        if (this.liveBackend === "openai_realtime" && this.openaiRealtimePlayback !== "idle") {
          this.openaiRealtimePlayback = "idle";
          this.notifyTtsSpeaking(false);
          if (this.livePhase === "speaking") this.setLivePhase("listening", token);
        }
      }, GEMINI_PLAYBACK_FALLBACK_MS);
      this.openaiRealtimePlaybackTimer.unref?.();
      for (const data of event.audio) {
        this.emit("skyfall:live-audio", {
          kind: "audio",
          data,
          mimeType: GEMINI_LIVE_OUTPUT_MIME,
        });
      }
    }
    if (event.toolCalls.length > 0) {
      const fresh = event.toolCalls.filter((call) => {
        if (!call.id || this.openaiRealtimeSeenCalls.has(call.id)) return false;
        if (this.openaiRealtimeSeenCalls.size >= MAX_GEMINI_SEEN_CALLS) {
          const oldest = this.openaiRealtimeSeenCalls.values().next().value;
          if (typeof oldest === "string") this.openaiRealtimeSeenCalls.delete(oldest);
        }
        this.openaiRealtimeSeenCalls.add(call.id);
        return true;
      });
      if (fresh.length > 0) {
        this.openaiRealtimeToolQueue = this.openaiRealtimeToolQueue
          .then(() => this.runOpenAIRealtimeToolBatch(token, fresh))
          .catch(() => {});
      }
    }
    if (event.turnComplete) {
      const reply = this.openaiRealtimeReply.trim();
      this.openaiRealtimeReply = "";
      if (reply) {
        this.recordMemory("assistant", reply);
        this.emitAgent({ type: "voice", event: { kind: "reply", text: reply }, at: this.now() });
      }
      if (this.openaiRealtimePlayback === "idle" && !this.openaiRealtimeToolRun) {
        this.setLivePhase("listening", token);
      }
    }
  }

  private async runOpenAIRealtimeToolBatch(
    token: number,
    calls: Array<{ id: string; name: string; args: unknown }>,
  ): Promise<void> {
    if (
      this.disposed ||
      !this.liveActive ||
      token !== this.liveSessionToken ||
      this.liveBackend !== "openai_realtime"
    ) {
      return;
    }
    const client = this.openaiRealtimeClient;
    if (!client || !client.isReady) return;
    if (this.running && !this.openaiRealtimeToolRun) {
      for (const call of calls) {
        client.sendToolOutput(call.id, "Şu anda başka bir görev çalışıyor; işlem yapılmadı.");
      }
      return;
    }
    const controller = new AbortController();
    const run = { controller };
    this.openaiRealtimeToolRun = run;
    this.running = true;
    this.syncAudioDuck();
    const task = normalizeSpeechText(this.openaiRealtimeTaskText || "Sesli komut", 400) || "Sesli komut";
    this.currentTask = task;
    this.currentAbort = controller;
    const mode = this.config.agent.mode;
    const dryRun = mode === "dry_run" || mode === "guide";
    const pointer = this.createPointer();
    const executor = new NativeExecutor(this.helper ?? NO_HELPER, pointer ? { pointer } : {});
    this.activePointer = pointer;
    this.setLivePhase("thinking", token);
    this.emitAgent({
      type: "run_started",
      task,
      mode,
      providerId: "openai-realtime",
      model: this.openaiRealtimeModelName(),
      at: this.now(),
    });
    this.emitState();
    this.beginCursorOverlay(mode);
    const lockReady = this.beginRunPointerLock(mode);
    let executed = 0;
    let turns = 0;
    let blocked = false;
    let failed = false;
    let failureNote: string | undefined;
    try {
      const locked = lockReady ? await lockReady.catch(() => false) : true;
      const lockFailed = !locked && !controller.signal.aborted;
      if (lockFailed) {
        failed = true;
        failureNote = "Fare kilidi etkinleştirilemedi.";
      }
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i]!;
        const isLast = i === calls.length - 1;
        if (lockFailed || controller.signal.aborted) {
          client.sendToolOutput(call.id, lockFailed ? "Fare kilidi etkinleştirilemedi." : "İptal edildi.");
          continue;
        }
        let actions: Action[];
        try {
          actions = parseOpenAIRealtimeSteps(call.args, 8);
        } catch (error) {
          const msg = error instanceof Error ? error.message : "Geçersiz çağrı.";
          client.sendToolOutput(call.id, `Geçersiz çağrı: ${clipGeminiText(msg, 300)}`);
          continue;
        }
        const result = await runGeminiActions(actions, {
          safety: new SafetyGate(this.config.safety.rules),
          executor,
          task,
          dryRun,
          signal: controller.signal,
          ...(this.helper
            ? { probeSecureField: async () => (await this.helper!.probeSecureField()).secure === true }
            : {}),
          approve: (action) => this.requestApproval(action, controller.signal),
        });
        executed += result.executed;
        turns += 1;
        this.emitGeminiActionEvents(result.records);
        if (result.status === "blocked") blocked = true;
        else if (result.status === "failed") {
          failed = true;
          failureNote = clipGeminiText(result.output, 240);
        }
        let jpeg: string | null = null;
        if (isLast && !controller.signal.aborted && this.openaiRealtimeFramesAllowed()) {
          jpeg = await this.captureGeminiFrame();
        }
        client.sendToolOutput(call.id, result.output || "Executed", jpeg);
      }
    } finally {
      this.endRunPointerLock();
      const aborted = controller.signal.aborted;
      const status: "done" | "blocked" | "failed" | "aborted" = aborted
        ? "aborted"
        : blocked
          ? "blocked"
          : failed
            ? "failed"
            : "done";
      const error = aborted
        ? "Aborted."
        : blocked
          ? "Action denied by safety policy or not approved."
          : failureNote;
      const at = this.now();
      this.lastFinished = { status, executed, turns, ...(error ? { error } : {}), at };
      this.emitAgent({ type: "finished", status, executed, turns, ...(error ? { error } : {}), at });
      if (this.openaiRealtimeToolRun === run) {
        this.openaiRealtimeToolRun = null;
        if (this.currentAbort === controller) {
          this.running = false;
          this.currentTask = undefined;
          this.currentAbort = null;
          this.activePointer = null;
          this.endCursorOverlay();
        }
        for (const pending of [...this.pendingApprovals.values()]) pending.cancel();
        this.pendingApprovals.clear();
        this.emitState();
      }
    }
  }

  private async prepareGeminiLiveSession(token: number): Promise<void> {
    const blocker = this.geminiStartBlocker();
    if (blocker) throw new GeminiLiveError(blocker.code, blocker.message);
    const apiKey = this.resolveGeminiKey();
    if (!apiKey) {
      throw new GeminiLiveError("gemini_key_missing", "Gemini Live API anahtarı gerekli.");
    }
    if (!this.hasCaptureFactory) {
      throw new GeminiLiveError("mic_unavailable", "Mikrofon yakalama kullanılamıyor.");
    }
    const client = this.createGeminiClient(token, apiKey, this.geminiResumptionHandle);
    this.geminiClient = client;
    try {
      await client.connect();
    } catch (error) {
      if (this.geminiClient === client) this.geminiClient = null;
      try {
        client.close();
      } catch {
        // Closing a failed socket is best effort.
      }
      throw error;
    }
    if (this.disposed || token !== this.liveSessionToken || !this.liveActive) {
      try {
        client.close();
      } catch {
        // Best effort.
      }
      if (this.geminiClient === client) this.geminiClient = null;
      return;
    }
    if (this.liveBackend !== "gemini") return;
    const capture = this.captureController;
    if (!capture) {
      throw new GeminiLiveError("mic_unavailable", "Mikrofon yakalama kullanılamıyor.");
    }
    const started = this.awaitCaptureStarted();
    capture.start(this.captureSettings());
    await started;
    if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
    this.setLivePhase("listening", token);
  }

  private resetCaptureForSetupRetry(): void {
    this.settlePendingCaptureStart(new VoiceError("stt_stopped", "Canlı oturum yeniden başlatılıyor."));
    const capture = this.captureController;
    if (!capture) return;
    try {
      capture.ttsSpeaking(false);
      capture.stop();
    } catch {
      // Best effort before retrying setup.
    }
  }

  private awaitCaptureStarted(): Promise<void> {
    this.settlePendingCaptureStart(new VoiceError("stt_stopped", "Canlı oturum yenilendi."));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingCaptureStart?.timer === timer) this.pendingCaptureStart = null;
        reject(new VoiceError("mic_start_timeout", "Mikrofon başlatılamadı (zaman aşımı)."));
      }, 15000);
      timer.unref?.();
      this.pendingCaptureStart = { resolve, reject, timer };
    });
  }

  private settlePendingCaptureStart(error: Error | null): void {
    const pending = this.pendingCaptureStart;
    if (!pending) return;
    this.pendingCaptureStart = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve();
  }

  /* ---------- Gemini Live event handling and tool execution ---------- */

  private closeGeminiClient(keepHandle = false): void {
    const client = this.geminiClient;
    this.geminiClient = null;
    if (!client) return;
    if (keepHandle) {
      const handle = client.resumptionHandleValue;
      if (handle) this.geminiResumptionHandle = handle;
    }
    try {
      client.close();
    } catch {
      // Closing a dead socket is best effort.
    }
  }

  private resetGeminiTurnState(fullReset: boolean): void {
    this.geminiHeard = "";
    this.geminiHeardRecorded = false;
    this.geminiTaskText = "";
    this.geminiTurnHadAudio = false;
    this.geminiReplyTranscript = "";
    this.geminiReplyVisible = "";
    this.geminiReplyEmitted = "";
    this.geminiReplyRecorded = false;
    this.geminiToolCallsThisTurn = 0;
    if (fullReset) {
      this.geminiResumptionHandle = undefined;
      this.geminiRenewRequested = false;
      this.geminiRenewing = false;
      this.geminiSeenCalls.clear();
      this.geminiCancelledCalls.clear();
      this.geminiActiveCallIds.clear();
    }
  }

  private clearGeminiPlaybackTimer(): void {
    if (this.geminiPlaybackTimer) {
      clearTimeout(this.geminiPlaybackTimer);
      this.geminiPlaybackTimer = null;
    }
  }

  private stopGeminiPlayback(sendStop = true): void {
    this.clearGeminiPlaybackTimer();
    const wasActive = this.geminiPlayback !== "idle";
    this.geminiPlayback = "idle";
    if (sendStop && wasActive) this.emit("skyfall:live-audio", { kind: "stop" });
    if (wasActive) this.notifyTtsSpeaking(false);
  }

  // If the renderer never reports playback state (crashed tab, old UI), do not
  // stay stuck in "speaking" forever.
  private armGeminiPlaybackFallback(token: number): void {
    this.clearGeminiPlaybackTimer();
    this.geminiPlaybackTimer = setTimeout(() => {
      this.geminiPlaybackTimer = null;
      if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
      if (this.liveBackend !== "gemini" || this.geminiPlayback === "idle") return;
      this.geminiPlayback = "idle";
      this.notifyTtsSpeaking(false);
      if (this.geminiToolRun) this.setLivePhase("thinking", token);
      else if (this.livePhase === "speaking") this.setLivePhase("listening", token);
      this.emitState();
      this.maybeRenewGemini(token);
    }, GEMINI_PLAYBACK_FALLBACK_MS);
    this.geminiPlaybackTimer.unref?.();
  }

  private markGeminiPlaybackPending(token: number): void {
    if (this.geminiPlayback === "idle") this.geminiPlayback = "pending";
    this.notifyTtsSpeaking(true);
    if (!this.geminiToolRun) this.setLivePhase("speaking", token);
    this.armGeminiPlaybackFallback(token);
  }

  private handleGeminiPlaybackEvent(playing: boolean): void {
    if (this.disposed || !this.liveActive || this.liveBackend !== "gemini") return;
    const token = this.liveSessionToken;
    if (playing) {
      this.geminiPlayback = "playing";
      this.clearGeminiPlaybackTimer();
      this.notifyTtsSpeaking(true);
      if (!this.geminiToolRun) this.setLivePhase("speaking", token);
      return;
    }
    const wasActive = this.geminiPlayback !== "idle";
    this.clearGeminiPlaybackTimer();
    this.geminiPlayback = "idle";
    if (!wasActive) return;
    this.notifyTtsSpeaking(false);
    if (this.geminiToolRun) this.setLivePhase("thinking", token);
    else if (this.livePhase === "speaking" || this.livePhase === "thinking") {
      this.setLivePhase("listening", token);
    }
    this.emitState();
    this.maybeRenewGemini(token);
  }

  private geminiReplyText(): string {
    const transcript = this.geminiReplyTranscript.replace(/\s+/g, " ").trim();
    const visible = this.geminiReplyVisible.replace(/\s+/g, " ").trim();
    return transcript || visible;
  }

  private emitGeminiReplyPartial(): void {
    const full = this.geminiReplyText();
    if (!full) return;
    const text = normalizeSpeechText(full, 1200);
    if (!text || text === this.geminiReplyEmitted) return;
    this.geminiReplyEmitted = text;
    this.emitAgent({
      type: "voice",
      event: { kind: "reply_partial", text },
      at: this.now(),
    });
    if (
      !this.config.voice.speakReplies &&
      !this.geminiToolRun &&
      (this.livePhase === "hearing" || this.livePhase === "listening")
    ) {
      this.setLivePhase("thinking");
    }
  }

  private flushGeminiReply(): void {
    const text = normalizeSpeechText(this.geminiReplyText(), 2000);
    if (text && !this.geminiReplyRecorded) {
      this.geminiReplyRecorded = true;
      this.emitAgent({ type: "voice", event: { kind: "reply", text }, at: this.now() });
      this.recordMemory("assistant", text);
    }
    this.geminiReplyTranscript = "";
    this.geminiReplyVisible = "";
    this.geminiReplyEmitted = "";
    this.geminiReplyRecorded = false;
  }

  private finalizeGeminiHeard(): void {
    const clean = normalizeSpeechText(this.geminiHeard, 1000);
    if (!clean || this.geminiHeardRecorded) return;
    this.geminiHeardRecorded = true;
    this.geminiTaskText = clean;
    this.livePartial = undefined;
    this.emitAgent({
      type: "voice",
      event: { kind: "transcript", text: clean, wake: false },
      at: this.now(),
    });
    this.recordMemory("user", clean);
  }

  // Server- or VAD-detected interruption: stop audio immediately, abort any
  // in-flight tool run and keep the microphone session listening.
  private bargeInGemini(token: number): boolean {
    if (
      this.disposed ||
      token !== this.liveSessionToken ||
      !this.liveActive ||
      this.liveBackend !== "gemini"
    ) {
      return false;
    }
    const wasActive =
      this.geminiPlayback !== "idle" ||
      this.geminiToolRun !== null ||
      this.pendingSpeaks > 0 ||
      this.running;
    this.geminiTurnActive = false;
    this.flushGeminiReply();
    this.stopGeminiPlayback(true);
    this.notifyTtsSpeaking(false);
    if (this.running) this.cancelInternal();
    if (this.geminiToolRun) this.geminiToolRun.controller.abort();
    this.livePartial = undefined;
    if (!wasActive) return false;
    this.emitAgent({ type: "voice", event: { kind: "barge_in" }, at: this.now() });
    this.emitState();
    return true;
  }

  private handleGeminiSpeechStarted(token: number): void {
    if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
    // Finalize leftovers of the previous utterance, then start a fresh buffer.
    this.finalizeGeminiHeard();
    if (this.geminiHeardRecorded) {
      this.geminiHeard = "";
      this.geminiHeardRecorded = false;
    }
    const voice = this.config.voice;
    const busy =
      this.geminiPlayback !== "idle" ||
      this.geminiToolRun !== null ||
      this.pendingSpeaks > 0 ||
      this.running;
    if (voice.bargeIn && busy) this.bargeInGemini(token);
    else if (busy && !voice.bargeIn) return;
    if (!this.geminiToolRun) this.geminiToolCallsThisTurn = 0;
    if (this.livePhase !== "starting" && this.livePhase !== "off") {
      this.setLivePhase("hearing", token);
    }
    this.syncAudioDuck();
  }

  private handleGeminiInterrupted(token: number): void {
    if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
    const wasActive =
      this.geminiPlayback !== "idle" ||
      this.geminiToolRun !== null ||
      this.pendingSpeaks > 0 ||
      this.running;
    this.geminiTurnActive = false;
    this.flushGeminiReply();
    this.stopGeminiPlayback(true);
    this.notifyTtsSpeaking(false);
    if (this.running) this.cancelInternal();
    if (this.geminiToolRun) this.geminiToolRun.controller.abort();
    this.livePartial = undefined;
    if (wasActive) {
      this.emitAgent({ type: "voice", event: { kind: "barge_in" }, at: this.now() });
    }
    if (this.livePhase !== "starting" && this.livePhase !== "off") {
      this.setLivePhase("hearing", token);
    }
    this.syncAudioDuck();
    this.emitState();
  }

  private handleGeminiTurnComplete(token: number): void {
    this.geminiTurnActive = false;
    this.finalizeGeminiHeard();
    this.flushGeminiReply();
    if (this.geminiTurnHadAudio) {
      this.geminiTurnHadAudio = false;
      this.emit("skyfall:live-audio", { kind: "flush" });
    }
    const phase = this.livePhase;
    if (this.geminiPlayback !== "idle") {
      if (!this.geminiToolRun && phase !== "starting" && phase !== "off") {
        this.setLivePhase("speaking", token);
      }
    } else if (this.geminiToolRun) {
      this.setLivePhase("thinking", token);
    } else if (phase !== "starting" && phase !== "off") {
      this.setLivePhase("listening", token);
    }
    this.syncAudioDuck();
    this.emitState();
  }

  private handleGeminiLiveEvent(token: number, event: GeminiLiveIncoming): void {
    if (
      this.disposed ||
      token !== this.liveSessionToken ||
      !this.liveActive ||
      this.liveBackend !== "gemini"
    ) {
      return;
    }
    const now = this.now();
    if (event.error) {
      this.handleGeminiRuntimeError(
        token,
        "request_failed",
        "Gemini Live isteği başarısız oldu. Model erişimini ve kotayı kontrol edin.",
      );
      return;
    }
    if (event.resumption) {
      if (event.resumption.resumable && event.resumption.newHandle) {
        this.geminiResumptionHandle = event.resumption.newHandle;
      } else if (event.resumption.resumable === false) {
        this.geminiResumptionHandle = undefined;
      }
    }
    if (event.goAway) this.geminiRenewRequested = true;

    if (event.inputTranscript) {
      if (this.geminiHeardRecorded) {
        this.geminiHeard = "";
        this.geminiHeardRecorded = false;
      }
      this.geminiHeard += event.inputTranscript;
      const partial = normalizeSpeechText(this.geminiHeard, 400);
      if (partial) {
        this.livePartial = partial;
        this.emitAgent({ type: "voice", event: { kind: "partial", text: partial }, at: now });
        if (!this.geminiToolRun && this.livePhase === "listening") {
          this.setLivePhase("hearing", token);
        }
        this.emitState();
      }
    }

    if (event.outputTranscript) {
      this.geminiTurnActive = true;
      this.geminiReplyTranscript += event.outputTranscript;
      this.emitGeminiReplyPartial();
    }
    if (event.visibleText) {
      this.geminiTurnActive = true;
      this.geminiReplyVisible += event.visibleText;
      this.emitGeminiReplyPartial();
    }
    if (event.audio.length > 0 || event.toolCalls.length > 0) this.geminiTurnActive = true;

    if (event.audio.length > 0) {
      // Reply mode "text": keep the transcript, drop the spoken audio so no
      // playback starts and the turn returns to listening immediately.
      if (this.config.voice.speakReplies) {
        this.geminiTurnHadAudio = true;
        for (const chunk of event.audio) {
          this.emit("skyfall:live-audio", {
            kind: "audio",
            data: chunk,
            mimeType: GEMINI_LIVE_OUTPUT_MIME,
          } satisfies LiveAudioEvent);
        }
        this.markGeminiPlaybackPending(token);
      }
    }

    if (event.speechStarted) this.handleGeminiSpeechStarted(token);

    if (event.speechEnded) {
      this.finalizeGeminiHeard();
      this.emitState();
    }

    if (event.interrupted) this.handleGeminiInterrupted(token);

    if (event.cancelledIds.length > 0) {
      for (const id of event.cancelledIds) {
        if (this.geminiCancelledCalls.size >= MAX_GEMINI_SEEN_CALLS) {
          const oldest = this.geminiCancelledCalls.values().next().value;
          if (typeof oldest === "string") this.geminiCancelledCalls.delete(oldest);
        }
        this.geminiCancelledCalls.add(id);
      }
      if (
        this.geminiToolRun &&
        event.cancelledIds.some((id) => this.geminiActiveCallIds.has(id))
      ) {
        if (this.running) this.cancelInternal();
        this.geminiToolRun.controller.abort();
      }
    }

    if (event.toolCalls.length > 0) this.handleGeminiToolCalls(token, event.toolCalls);

    if (event.turnComplete) this.handleGeminiTurnComplete(token);

    this.syncAudioDuck();
    this.maybeRenewGemini(token);
  }

  private handleGeminiRuntimeError(token: number, code: string, message: string): void {
    if (
      this.disposed ||
      token !== this.liveSessionToken ||
      !this.liveActive ||
      this.liveBackend !== "gemini"
    ) {
      return;
    }
    this.geminiError = message;
    this.sttError = message;
    this.emitVoiceError("stt", code, message);
    this.stopLiveSession("rejected");
  }

  private handleGeminiSocketClosed(token: number): void {
    if (
      this.disposed ||
      token !== this.liveSessionToken ||
      !this.liveActive ||
      this.liveBackend !== "gemini"
    ) {
      return;
    }
    this.handleGeminiRuntimeError(token, "connection_closed", "Gemini Live bağlantısı kesildi.");
  }

  // Reconnects with the stored resumption handle once the session is idle
  // again after a goAway notice.
  private maybeRenewGemini(token: number): void {
    if (
      this.disposed ||
      token !== this.liveSessionToken ||
      !this.liveActive ||
      this.liveBackend !== "gemini"
    ) {
      return;
    }
    if (!this.geminiRenewRequested || this.geminiRenewing) return;
    if (this.geminiTurnActive) return;
    if (this.geminiToolRun || this.geminiPlayback !== "idle" || this.running) return;
    if (
      this.livePhase === "thinking" ||
      this.livePhase === "speaking" ||
      this.livePhase === "hearing"
    ) {
      return;
    }
    const apiKey = this.resolveGeminiKey();
    if (!apiKey) return;
    const handle = this.geminiClient?.resumptionHandleValue ?? this.geminiResumptionHandle;
    this.geminiRenewing = true;
    this.closeGeminiClient(true);
    const client = this.createGeminiClient(token, apiKey, handle);
    this.geminiClient = client;
    void client
      .connect()
      .then(() => {
        if (this.geminiClient !== client) {
          try {
            client.close();
          } catch {
            // Best effort.
          }
          return;
        }
        this.geminiRenewing = false;
        this.geminiRenewRequested = false;
        if (!this.disposed && token === this.liveSessionToken && this.liveActive) this.emitState();
      })
      .catch((error: unknown) => {
        if (this.geminiClient !== client) return;
        this.geminiRenewing = false;
        this.geminiRenewRequested = false;
        this.geminiClient = null;
        if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
        const code = error instanceof GeminiLiveError ? error.code : "connection_failed";
        const message =
          error instanceof Error ? error.message : "Gemini Live bağlantısı yenilenemedi.";
        this.handleGeminiRuntimeError(token, code, message);
      });
  }

  private async captureGeminiFrame(): Promise<string | null> {
    const helper = this.helper;
    if (!helper || typeof helper.captureImage !== "function") return null;
    const quality = Math.round(Math.min(90, Math.max(35, this.config.capture.jpegQuality)));
    try {
      const image = await helper.captureImage({ scale: 0.5, quality });
      if (!image || image.mimeType !== "image/jpeg" || !image.dataBase64) return null;
      return image.dataBase64;
    } catch {
      return null;
    }
  }

  private emitGeminiActionEvents(records: readonly GeminiActionRecord[]): void {
    for (const record of records) {
      const actionRecord: ActionRecord = {
        action: record.action,
        decision: record.decision,
        executed: record.executed,
        ...(record.target === undefined ? {} : { target: record.target }),
        ...(record.note === undefined ? {} : { note: record.note }),
      };
      if (record.note === "safety_denied") {
        this.emitAgent({
          type: "session",
          event: { type: "blocked", action: record.action, reason: "safety_denied" },
          at: this.now(),
        });
      } else if (record.note === "approval_declined") {
        this.emitAgent({
          type: "session",
          event: { type: "blocked", action: record.action, reason: "approval_declined" },
          at: this.now(),
        });
      } else if (record.executed) {
        this.emitAgent({
          type: "session",
          event: { type: "action", record: actionRecord },
          at: this.now(),
        });
      } else if (record.note) {
        this.emitAgent({
          type: "session",
          event: { type: "error", message: clipGeminiText(record.note, 300) },
          at: this.now(),
        });
      }
    }
  }

  private handleGeminiToolCalls(token: number, calls: GeminiLiveToolCall[]): void {
    const fresh: GeminiLiveToolCall[] = [];
    const seenNow = new Set<string>();
    for (const call of calls) {
      if (!call || typeof call.id !== "string" || !call.id) continue;
      if (this.geminiSeenCalls.has(call.id) || seenNow.has(call.id)) continue;
      seenNow.add(call.id);
      if (this.geminiSeenCalls.size >= MAX_GEMINI_SEEN_CALLS) {
        const oldest = this.geminiSeenCalls.values().next().value;
        if (typeof oldest === "string") this.geminiSeenCalls.delete(oldest);
      }
      this.geminiSeenCalls.add(call.id);
      fresh.push(call);
    }
    if (fresh.length === 0) return;
    this.finalizeGeminiHeard();
    this.flushGeminiReply();
    this.geminiToolQueue = this.geminiToolQueue
      .then(() => this.runGeminiToolBatch(token, fresh))
      .catch(() => {});
  }

  private async runGeminiToolBatch(token: number, calls: GeminiLiveToolCall[]): Promise<void> {
    if (
      this.disposed ||
      !this.liveActive ||
      token !== this.liveSessionToken ||
      this.liveBackend !== "gemini"
    ) {
      return;
    }
    const client = this.geminiClient;
    if (!client || !client.isReady) return;

    const outputOf = (value: string, max = 6000): string =>
      clipGeminiText(value, max) || "Executed";
    // Busy/limit replies stay schedulable so the model can tell the user in
    // one short spoken sentence; no screenshot is attached for skipped work.
    const respondAll = (output: string, finished = false): boolean =>
      client.sendToolResponses(
        calls.map((call) => ({
          id: call.id,
          name: call.name || GEMINI_DESKTOP_TOOL.name,
          output: outputOf(output),
        })),
        null,
        finished,
      );

    if (this.running && !this.geminiToolRun) {
      respondAll(
        "Şu anda başka bir görev çalışıyor; bu eylem yapılmadı. Kullanıcıya kısaca meşgul olduğunu söyle.",
      );
      return;
    }
    if (this.pointerLockCalibration || this.calibrationClickBusy) {
      respondAll(
        "Şu anda kalibrasyon sürüyor; bu eylem yapılmadı. Kullanıcıya kısaca meşgul olduğunu söyle.",
      );
      return;
    }

    const remaining = MAX_GEMINI_TOOL_CALLS_PER_TURN - this.geminiToolCallsThisTurn;
    const allowedCalls = Math.max(0, Math.min(calls.length, remaining));
    if (allowedCalls === 0) {
      respondAll(
        "Bu komut için işlem sınırına ulaşıldı; kalan adımlar yapılmadı. Kullanıcıya kısaca bildir.",
      );
      return;
    }

    const controller = new AbortController();
    const run = { controller };
    this.geminiToolRun = run;
    this.geminiActiveCallIds = new Set(calls.map((call) => call.id));
    this.running = true;
    this.syncAudioDuck();
    this.runSaidTexts = new Set<string>();
    const task = normalizeSpeechText(this.geminiTaskText || "Sesli komut", 400) || "Sesli komut";
    this.currentTask = task;
    this.currentAbort = controller;
    const mode = this.config.agent.mode;
    const dryRun = mode === "dry_run" || mode === "guide";
    const pointer = this.createPointer();
    const executor = new NativeExecutor(this.helper ?? NO_HELPER, pointer ? { pointer } : {});
    this.activePointer = pointer;
    this.setLivePhase("thinking", token);
    this.emitAgent({
      type: "run_started",
      task,
      mode,
      providerId: "gemini-live",
      model: this.geminiModelName(),
      at: this.now(),
    });
    this.emitState();
    this.beginCursorOverlay(mode);
    const lockReady = this.beginRunPointerLock(mode);

    const responses: GeminiToolResponseInput[] = [];
    let executed = 0;
    let turns = 0;
    let blocked = false;
    let failed = false;
    let failureNote: string | undefined;

    try {
      const locked = lockReady ? await lockReady.catch(() => false) : true;
      const lockFailed = !locked && !controller.signal.aborted;
      if (lockFailed) {
        failed = true;
        failureNote = "Fare kilidi etkinleştirilemedi; eylemler yapılmadı.";
      }
      for (let index = 0; index < calls.length; index++) {
        const call = calls[index]!;
        const name = call.name || GEMINI_DESKTOP_TOOL.name;
        if (lockFailed) {
          responses.push({
            id: call.id,
            name,
            output: "Fare kilidi etkinleştirilemedi; bu eylem yapılmadı. Kullanıcıya kısaca bildir.",
          });
          continue;
        }
        if (index >= allowedCalls) {
          responses.push({
            id: call.id,
            name,
            output: "Bu komut için işlem sınırına ulaşıldı; bu adım yapılmadı.",
          });
          continue;
        }
        if (controller.signal.aborted || this.geminiCancelledCalls.has(call.id)) {
          responses.push({ id: call.id, name, output: "İptal edildi; bu adım yapılmadı." });
          continue;
        }
        if (name !== GEMINI_DESKTOP_TOOL.name) {
          responses.push({
            id: call.id,
            name,
            output: "Bilinmeyen araç. Yalnızca desktop aracı kullanılabilir.",
          });
          continue;
        }
        let actions: Action[];
        try {
          actions = parseGeminiSteps(call.args, 8);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Geçersiz çağrı.";
          responses.push({
            id: call.id,
            name,
            output: `Geçersiz çağrı: ${clipGeminiText(message, 320)}`,
          });
          continue;
        }
        if (actions.length === 0) {
          responses.push({ id: call.id, name, output: "Çalıştırılabilir adım yok." });
          continue;
        }
        this.geminiToolCallsThisTurn++;
        const result = await runGeminiActions(actions, {
          safety: new SafetyGate(this.config.safety.rules),
          executor,
          task,
          dryRun,
          signal: controller.signal,
          ...(this.helper
            ? { probeSecureField: async () => (await this.helper!.probeSecureField()).secure === true }
            : {}),
          approve: (action) => this.requestApproval(action, controller.signal),
        });
        executed += result.executed;
        turns += 1;
        this.emitGeminiActionEvents(result.records);
        if (result.status === "blocked") {
          blocked = true;
        } else if (result.status === "failed") {
          failed = true;
          failureNote = clipGeminiText(result.output, 240) || "Action execution failed.";
        }
        responses.push({ id: call.id, name, output: outputOf(result.output) });
      }

      const aborted = controller.signal.aborted || this.disposed || token !== this.liveSessionToken;
      const stillConnected =
        this.geminiClient === client &&
        token === this.liveSessionToken &&
        this.liveActive &&
        this.liveBackend === "gemini";
      if (aborted) {
        // Answer every call once with SILENT so the server never waits on an
        // orphaned function call; blocked calls were already recorded locally.
        if (stillConnected) {
          try {
            client.sendToolResponses(
              calls.map((call) => ({
                id: call.id,
                name: call.name || GEMINI_DESKTOP_TOOL.name,
                output: "İşlem iptal edildi; bu adım yapılmadı.",
              })),
              null,
              true,
            );
          } catch {
            // Socket teardown is handled by onError/onClose.
          }
        }
      } else {
        const framesAllowed = this.geminiFramesAllowed();
        let jpeg: string | null = null;
        if (framesAllowed) jpeg = await this.captureGeminiFrame();
        if (controller.signal.aborted) {
          // A barge-in while the screenshot was being captured: report cancel.
          if (stillConnected && this.geminiClient === client) {
            try {
              client.sendToolResponses(
                calls.map((call) => ({
                  id: call.id,
                  name: call.name || GEMINI_DESKTOP_TOOL.name,
                  output: "İşlem iptal edildi; bu adım yapılmadı.",
                })),
                null,
                true,
              );
            } catch {
              // Best effort.
            }
          }
        } else {
          const last = responses[responses.length - 1];
          if (last) {
            if (!framesAllowed) {
              last.output = `${last.output}\nEkran görüntüsü paylaşımı kapalı olduğu için yeni ekran görüntüsü eklenmedi. Sonucu kullanıcıya kısaca sözlü olarak bildir.`;
            } else if (!jpeg) {
              last.output = `${last.output}\nYeni ekran görüntüsü alınamadı. Sonucu kullanıcıya kısaca bildir ve aynı eylemi körü tekrarlama.`;
            }
          }
          if (stillConnected && this.geminiClient === client) {
            let sent = false;
            try {
              sent = client.sendToolResponses(
                responses.map((item) => ({ ...item, output: outputOf(item.output, 8000) })),
                jpeg,
                false,
              );
            } catch {
              sent = false;
            }
            // Keep "thinking" after a tool response until model audio or
            // turnComplete arrives. If nothing could be sent, return to listening.
            if (!sent && token === this.liveSessionToken && this.liveActive) {
              this.setLivePhase("listening", token);
            }
          }
        }
      }
    } finally {
      this.endRunPointerLock();
      this.geminiActiveCallIds.clear();
      const aborted = controller.signal.aborted;
      const status: "done" | "blocked" | "failed" | "aborted" = aborted
        ? "aborted"
        : blocked
          ? "blocked"
          : failed
            ? "failed"
            : "done";
      const error = aborted
        ? "Aborted."
        : blocked
          ? "Action denied by safety policy or not approved."
          : failureNote;
      const at = this.now();
      const finished: IntegrationLastFinished = {
        status,
        executed,
        turns,
        ...(error === undefined ? {} : { error }),
        at,
      };
      this.lastFinished = finished;
      this.emitAgent({
        type: "finished",
        status,
        executed,
        turns,
        ...(error === undefined ? {} : { error }),
        at,
      });
      if (this.geminiToolRun === run) {
        this.geminiToolRun = null;
        if (this.currentAbort === controller) {
          this.running = false;
          this.currentTask = undefined;
          this.currentAbort = null;
          this.activePointer = null;
          this.endCursorOverlay();
        }
        for (const pending of [...this.pendingApprovals.values()]) pending.cancel();
        this.pendingApprovals.clear();
        if (
          !this.disposed &&
          token === this.liveSessionToken &&
          this.liveActive &&
          this.liveBackend === "gemini"
        ) {
          if (this.geminiPlayback !== "idle") this.setLivePhase("speaking", token);
          else if (aborted) {
            if (this.livePhase !== "starting" && this.livePhase !== "off") {
              this.setLivePhase("listening", token);
            }
          }
          // Completed tool responses keep "thinking" until the model's next
          // audio chunk or turnComplete arrives.
        }
        this.emitState();
        this.maybeRenewGemini(token);
      }
    }
  }

  private handleLiveSetupFailure(error: unknown, skipLegacyFallback = false): void {
    const code = error instanceof VoiceError ? error.code : "stt_failed";
    const message = error instanceof Error ? error.message : "Canlı ses başlatılamadı.";
    this.sttError = message;
    this.emitVoiceError("stt", code, message);
    const isMicError =
      code === "mic_denied" ||
      code === "mic_not_found" ||
      code === "mic_busy" ||
      code === "mic_failed" ||
      code === "mic_unavailable" ||
      code === "mic_start_timeout";
    this.liveSessionToken++;
    this.teardownLiveSession();
    this.emitAgent({ type: "voice", event: { kind: "phase", phase: "off" }, at: this.now() });
    if (!isMicError && !skipLegacyFallback) {
      // whisper.cpp could not be installed/started: keep voice usable through
      // the single-shot Windows Speech path (no duplicate "listening" event).
      const fallback = this.startLegacyListening("button", false);
      if (fallback.ok) return;
    }
    this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "rejected" }, at: this.now() });
    this.emitState();
  }

  private teardownLiveSession(): void {
    this.geminiTurnActive = false;
    if (this.liveBackend === "gemini") {
      this.stopGeminiPlayback(true);
    }
    if (this.liveBackend === "openai_realtime") {
      this.stopOpenAIRealtimePlayback(true);
    }
    // Keep tool-run references so their finally blocks clear running/currentAbort
    // and emit the terminal "finished" event.
    if (this.geminiToolRun) this.geminiToolRun.controller.abort();
    if (this.openaiRealtimeToolRun) this.openaiRealtimeToolRun.controller.abort();
    this.closeGeminiClient();
    this.closeOpenAIRealtimeClient();
    this.resetGeminiTurnState(true);
    this.openaiRealtimeHeard = "";
    this.openaiRealtimeTaskText = "";
    this.openaiRealtimeReply = "";
    this.openaiRealtimeSeenCalls.clear();
    this.liveBackend = null;
    this.liveActive = false;
    this.voiceMuted = false;
    this.livePartial = undefined;
    this.liveFollowUpUntil = 0;
    this.livePartialBusy = false;
    this.livePendingFinals = 0;
    const partialAbort = this.livePartialAbort;
    this.livePartialAbort = null;
    if (partialAbort) partialAbort.abort();
    for (const abort of this.liveFinalAborts) abort.abort();
    this.liveFinalAborts.clear();
    this.settlePendingCaptureStart(new VoiceError("stt_stopped", "Canlı oturum durduruldu."));
    const capture = this.captureController;
    if (capture) {
      try {
        capture.ttsSpeaking(false);
        capture.stop();
      } catch {
        // Capture bridge teardown is best effort.
      }
    }
    this.livePhase = "off";
    this.syncAudioDuck();
  }

  private stopLiveSession(reason: "stopped" | "disabled" | "rejected"): void {
    if (!this.liveActive) return;
    this.liveSessionToken++;
    this.teardownLiveSession();
    this.emitAgent({ type: "voice", event: { kind: "phase", phase: "off" }, at: this.now() });
    this.emitAgent({ type: "voice", event: { kind: "stopped", reason }, at: this.now() });
    this.emitState();
  }

  private setLivePhase(phase: VoicePhase, token = this.liveSessionToken): void {
    if (this.disposed || !this.liveActive) return;
    if (token !== this.liveSessionToken) return;
    if (this.livePhase === phase) return;
    this.livePhase = phase;
    this.syncAudioDuck();
    this.emitAgent({ type: "voice", event: { kind: "phase", phase }, at: this.now() });
    this.emitState();
  }

  // True while a local run or its spoken reply owns the floor. Ambient speech
  // is still transcribed then, but only a wake-word command may interrupt.
  private liveOutputBusy(): boolean {
    return this.running || this.pendingSpeaks > 0 || this.livePhase === "speaking";
  }

  // Starting a live session or unmuting with push-to-talk enabled opens a
  // single activation window, so the first command needs no wake word. The
  // first accepted command consumes it; room chatter is ambient afterwards.
  private armPushToTalkWindow(): void {
    const voice = this.config.voice;
    if (!voice.pushToTalk || voice.wakeWord.trim().length === 0) return;
    const windowMs = Math.max(0, voice.followUpMs);
    if (windowMs <= 0) return;
    this.liveFollowUpUntil = this.now() + windowMs;
  }

  private notifyTtsSpeaking(speaking: boolean): void {
    this.syncAudioDuck();
    const capture = this.captureController;
    if (!capture) return;
    try {
      capture.ttsSpeaking(speaking);
    } catch {
      // Capture bridge errors must never break speech.
    }
  }

  // Drives the speaking phase and tells the renderer VAD when TTS audio is
  // playing so barge-in thresholds can adapt.
  private syncLiveSpeechState(): void {
    if (this.liveActive && this.liveBackend === "gemini") {
      // Gemini playback events own the speaking phase; manual SAPI speech only
      // toggles capture echo suppression here.
      const speaking = this.pendingSpeaks > 0 || this.geminiPlayback !== "idle";
      this.notifyTtsSpeaking(speaking);
      return;
    }
    if (this.liveActive && this.liveBackend === "openai_realtime") {
      const speaking = this.pendingSpeaks > 0 || this.openaiRealtimePlayback !== "idle";
      this.notifyTtsSpeaking(speaking);
      return;
    }
    const speaking = this.pendingSpeaks > 0;
    this.notifyTtsSpeaking(speaking);
    if (!this.liveActive || this.disposed) return;
    if (speaking) {
      this.setLivePhase("speaking");
    } else if (this.livePhase === "speaking" && !this.running) {
      this.setLivePhase("listening");
    }
  }

  private onRunSettled(): void {
    this.syncAudioDuck();
    if (!this.liveActive || this.disposed) return;
    if (this.liveBackend === "gemini" || this.liveBackend === "openai_realtime") return;
    if (this.pendingSpeaks > 0) {
      this.setLivePhase("speaking");
      return;
    }
    if (this.livePhase === "thinking" || this.livePhase === "speaking") {
      this.setLivePhase("listening");
    }
  }

  // Authenticated IPC entry point for renderer microphone capture events.
  handleVoiceCaptureEvent(raw: unknown): void {
    if (this.disposed || !raw || typeof raw !== "object") return;
    const event = raw as Record<string, unknown>;
    const type = event.type;
    if (type === "started") {
      this.settlePendingCaptureStart(null);
      return;
    }
    if (type === "error") {
      const code = typeof event.code === "string" && event.code ? event.code.slice(0, 48) : "mic_failed";
      const message =
        typeof event.message === "string" && event.message
          ? event.message.slice(0, 300)
          : "Mikrofon hatası.";
      if (this.pendingCaptureStart) {
        this.settlePendingCaptureStart(new VoiceError(code, message));
        return;
      }
      if (this.liveActive) {
        this.sttError = message;
        this.emitVoiceError("stt", code, message);
        this.stopLiveSession("rejected");
      }
      return;
    }
    if (type === "stopped") {
      if (this.liveActive && this.livePhase !== "starting") this.stopLiveSession("stopped");
      return;
    }
    if (type === "playback") {
      if (this.liveActive && this.liveBackend === "gemini") {
        this.handleGeminiPlaybackEvent(event.playing === true);
      } else if (this.liveActive && this.liveBackend === "openai_realtime") {
        this.handleOpenAIRealtimePlaybackEvent(event.playing === true);
      }
      return;
    }
    if (type === "audio") {
      if (this.voiceMuted) return;
      if (!this.liveActive || this.livePhase === "starting") return;
      const data = event.pcmBase64;
      if (typeof data !== "string" || data.length < 4 || data.length > 65536) return;
      if (this.liveBackend === "gemini") {
        const client = this.geminiClient;
        if (!client || !client.isReady) return;
        try {
          client.sendAudio(data);
        } catch {
          // A dropped microphone frame must never break capture.
        }
      } else if (this.liveBackend === "openai_realtime") {
        const client = this.openaiRealtimeClient;
        if (!client || !client.isReady) return;
        try {
          client.sendAudio(data);
        } catch {
          // A dropped microphone frame must never break capture.
        }
      }
      return;
    }
    if (type === "level") {
      if (!this.liveActive || this.voiceMuted) return;
      const rms =
        typeof event.rms === "number" && Number.isFinite(event.rms)
          ? Math.min(1, Math.max(0, event.rms))
          : 0;
      const peak =
        typeof event.peak === "number" && Number.isFinite(event.peak)
          ? Math.min(1, Math.max(0, event.peak))
          : 0;
      this.emit("skyfall:voice-level", { rms, peak, speaking: event.speaking === true });
      return;
    }
    if (type === "speech_start") {
      if (this.voiceMuted) return;
      if (!this.liveActive || this.livePhase === "starting" || this.livePhase === "off") return;
      if (this.liveBackend === "gemini") {
        this.handleGeminiSpeechStarted(this.liveSessionToken);
        return;
      }
      if (this.liveBackend === "openai_realtime") {
        if (this.openaiRealtimePlayback !== "idle") {
          this.openaiRealtimeClient?.cancelResponse();
          this.stopOpenAIRealtimePlayback(true);
        }
        if (this.openaiRealtimeToolRun) this.openaiRealtimeToolRun.controller.abort();
        this.emitAgent({ type: "voice", event: { kind: "barge_in" }, at: this.now() });
        this.setLivePhase("hearing");
        return;
      }
      if (this.liveOutputBusy()) {
        // Voice activity during a run or spoken reply is not a command by
        // itself; processLiveUtterance only interrupts on a wake-word command.
        return;
      }
      this.livePartial = undefined;
      this.setLivePhase("hearing");
      return;
    }
    if (type === "partial") {
      if (this.voiceMuted) return;
      if (
        !this.liveActive ||
        this.liveBackend === "gemini" ||
        this.liveBackend === "openai_realtime" ||
        !this.config.voice.livePartials
      ) {
        return;
      }
      if (this.livePhase !== "hearing" && this.livePhase !== "listening") return;
      if (this.livePendingFinals > 0 || this.livePartialBusy) return;
      const wav = decodeAudioPayload(event.wavBase64);
      if (!wav) return;
      void this.runLivePartial(wav, this.liveSessionToken);
      return;
    }
    if (type === "utterance") {
      if (this.voiceMuted) return;
      if (!this.liveActive || this.liveBackend === "gemini" || this.liveBackend === "openai_realtime") {
        return;
      }
      if (this.livePhase === "starting" || this.livePhase === "off") return;
      if (!this.config.voice.bargeIn && (this.pendingSpeaks > 0 || this.running)) return;
      const wav = decodeAudioPayload(event.wavBase64);
      if (!wav) return;
      const durationMs =
        typeof event.durationMs === "number" && Number.isFinite(event.durationMs)
          ? Math.min(60000, Math.max(0, Math.round(event.durationMs)))
          : 0;
      const token = this.liveSessionToken;
      const partialAbort = this.livePartialAbort;
      if (partialAbort) partialAbort.abort();
      this.livePartial = undefined;
      this.livePendingFinals++;
      this.liveQueue = this.liveQueue
        .then(() => this.processLiveUtterance(wav, durationMs, token))
        .catch(() => {})
        .finally(() => {
          this.livePendingFinals = Math.max(0, this.livePendingFinals - 1);
        });
    }
  }

  private async runLivePartial(wav: Buffer, token: number): Promise<void> {
    if (this.livePartialBusy) return;
    const whisper = this.whisperService;
    if (!whisper) return;
    this.livePartialBusy = true;
    const abort = new AbortController();
    this.livePartialAbort = abort;
    try {
      const result = await whisper.transcribe(wav, {
        language: this.config.voice.language,
        signal: abort.signal,
      });
      if (this.disposed || !this.liveActive || token !== this.liveSessionToken) return;
      if (this.voiceMuted) return;
      if (this.livePhase !== "hearing" && this.livePhase !== "listening") return;
      const text = cleanTranscriptText(result.text, 400);
      if (!text) return;
      this.livePartial = text;
      this.emitAgent({ type: "voice", event: { kind: "partial", text }, at: this.now() });
      this.emitState();
    } catch {
      // Partial captions are best effort and never surface as errors.
    } finally {
      if (this.livePartialAbort === abort) {
        this.livePartialAbort = null;
        this.livePartialBusy = false;
      }
    }
  }

  private async processLiveUtterance(
    wav: Buffer,
    durationMs: number,
    token: number,
  ): Promise<void> {
    if (this.disposed || !this.liveActive || token !== this.liveSessionToken) return;
    if (this.voiceMuted) return;
    const voice = this.config.voice;
    if (!voice.enabled || voice.stt === "off" || voice.stt === "provider") return;
    const busyAtCapture = this.liveOutputBusy();
    // While a run or spoken reply owns the floor the phase stays untouched
    // until the utterance proves to be a directed wake-word command.
    if (!busyAtCapture) {
      this.livePartial = undefined;
      this.setLivePhase("thinking", token);
    }
    let text = "";
    try {
      const whisper = this.ensureWhisperService();
      const abort = new AbortController();
      this.liveFinalAborts.add(abort);
      const timeout = setTimeout(
        () => abort.abort(),
        Math.max(15000, durationMs * 2 + 12000),
      );
      timeout.unref?.();
      try {
        const result = await whisper.transcribe(wav, {
          language: voice.language,
          signal: abort.signal,
        });
        text = cleanTranscriptText(result.text, 1000);
      } finally {
        clearTimeout(timeout);
        this.liveFinalAborts.delete(abort);
      }
    } catch (error) {
      if (this.disposed || !this.liveActive || token !== this.liveSessionToken) return;
      const code = error instanceof VoiceError ? error.code : "stt_failed";
      if (code === "stt_stopped" || code === "whisper_cancelled") return;
      const message = error instanceof Error ? error.message : "Konuşma tanınamadı.";
      this.sttError = message;
      this.emitVoiceError("stt", code, message);
      if (!busyAtCapture && this.livePhase === "thinking") this.setLivePhase("listening", token);
      return;
    }
    if (this.disposed || !this.liveActive || token !== this.liveSessionToken) return;
    const current = this.config.voice;
    const now = this.now();
    const restoreIdlePhase = () => {
      if (!busyAtCapture && this.livePhase === "thinking") this.setLivePhase("listening", token);
    };
    if (!text) {
      restoreIdlePhase();
      return;
    }
    const busyNow = busyAtCapture || this.liveOutputBusy();
    if (busyNow && !current.bargeIn) {
      // Barge-in off: anything captured while Skyfall holds the floor is ignored.
      restoreIdlePhase();
      return;
    }
    const extracted = extractWakeCommand(text, current.wakeWord);
    const gated = current.wakeWord.trim().length > 0;
    // Room speech over a run or reply is never a command, and the follow-up
    // window only applies to an idle next turn. Interrupting needs a wake word.
    const followUp = gated && !busyNow && now <= this.liveFollowUpUntil;
    if (gated && !extracted.hadWakeWord && !followUp) {
      // Ambient speech without the wake word is dropped and never logged.
      this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "wake_word" }, at: now });
      restoreIdlePhase();
      this.emitState();
      return;
    }
    const command = extracted.command;
    if (!command) {
      this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "empty" }, at: now });
      restoreIdlePhase();
      this.emitState();
      return;
    }
    if (busyNow) {
      // Only a directed wake-word command reaches this point while busy.
      if (this.pendingSpeaks > 0) this.stopSpeakingInternal();
      if (this.running) this.cancelInternal();
      this.notifyTtsSpeaking(false);
      this.emitAgent({ type: "voice", event: { kind: "barge_in" }, at: now });
      if (this.running) {
        // A barge-in cancelled the previous run; wait briefly for its abort to
        // settle before admitting the new command.
        const deadline = Date.now() + 3000;
        while (
          this.running &&
          !this.disposed &&
          this.liveActive &&
          token === this.liveSessionToken &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        if (this.disposed || !this.liveActive || token !== this.liveSessionToken) return;
      }
    }
    if (gated) {
      if (extracted.hadWakeWord && !current.pushToTalk) {
        // Hands-free mode: only an explicit wake word opens (or refreshes) the
        // follow-up window, so room chatter cannot chain new commands.
        this.liveFollowUpUntil = now + Math.max(0, current.followUpMs);
      } else {
        // Push-to-talk activation is single-use, and a wake-word command never
        // leaves a wake-free window open for room conversation.
        this.liveFollowUpUntil = 0;
      }
    }
    this.livePartial = undefined;
    this.setLivePhase("thinking", token);
    this.sttError = undefined;
    this.emitAgent({
      type: "voice",
      event: { kind: "transcript", text: command, wake: extracted.hadWakeWord },
      at: now,
    });
    const accepted = this.run(command);
    if (!accepted.accepted) {
      this.emitVoiceError("stt", accepted.code, accepted.message);
      if (this.livePhase === "thinking" && !this.running && this.pendingSpeaks === 0) {
        this.setLivePhase("listening", token);
      }
      this.emitState();
      return;
    }
    this.emitState();
  }

  private ensureWhisperService(): WhisperLike {
    const voice = this.config.voice;
    const dataDir = dirname(this.configPath);
    const model = voice.localWhisperModel.trim() || "base";
    const key = `${dataDir}|${model}`;
    if (this.whisperService && this.whisperKey === key) return this.whisperService;
    if (this.whisperService) {
      try {
        void this.whisperService.dispose().catch(() => {});
      } catch {
        // Old service disposal is best effort.
      }
    }
    this.whisperService = null;
    this.whisperKey = null;
    const created = this.createWhisper({
      dataDir,
      model,
      threads: voice.whisperThreads,
      onProgress: () => this.onWhisperProgress(),
    });
    this.whisperService = created;
    this.whisperKey = key;
    return created;
  }

  private onWhisperProgress(): void {
    if (this.disposed) return;
    this.emitState();
  }

  private disposeWhisperService(): void {
    const whisper = this.whisperService;
    this.whisperService = null;
    this.whisperKey = null;
    if (whisper) {
      try {
        void whisper.dispose().catch(() => {});
      } catch {
        // Disposal must never break shutdown.
      }
    }
  }

  private onListenResult(token: number, result: SttResult): void {
    if (this.disposed || token !== this.listenToken) return;
    this.listening = false;
    this.syncAudioDuck();
    const config = this.config;
    if (!config.voice.enabled || config.voice.stt === "off") {
      this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "disabled" }, at: this.now() });
      this.emitState();
      return;
    }
    const text = cleanTranscriptText(result.text, 1000);
    if (!text) {
      const reason: SttStopReason =
        result.reason === "no_speech" || result.reason === "timeout" || result.reason === "rejected"
          ? result.reason
          : "stopped";
      this.emitAgent({ type: "voice", event: { kind: "stopped", reason }, at: this.now() });
      this.emitState();
      return;
    }
    const extracted = extractWakeCommand(text, config.voice.wakeWord);
    if (
      !config.voice.pushToTalk &&
      config.voice.wakeWord.trim().length > 0 &&
      !extracted.hadWakeWord
    ) {
      // Ambient speech without the wake word is dropped and never logged.
      this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "wake_word" }, at: this.now() });
      this.emitState();
      return;
    }
    const command = extracted.command;
    if (!command) {
      this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "empty" }, at: this.now() });
      this.emitState();
      return;
    }
    this.sttError = undefined;
    this.emitAgent({
      type: "voice",
      event: {
        kind: "transcript",
        text: command,
        wake: extracted.hadWakeWord,
        ...(result.confidence === undefined ? {} : { confidence: result.confidence }),
      },
      at: this.now(),
    });
    const accepted = this.run(command);
    if (!accepted.accepted) {
      this.emitVoiceError("stt", accepted.code, accepted.message);
    }
    this.emitState();
  }

  private onListenError(token: number, error: unknown): void {
    if (this.disposed || token !== this.listenToken) return;
    this.listening = false;
    this.syncAudioDuck();
    const code = error instanceof VoiceError ? error.code : "stt_failed";
    const message = error instanceof Error ? error.message : "Konuşma tanıma başarısız.";
    this.sttError = message;
    this.emitVoiceError("stt", code, message);
    this.emitState();
  }

  private emitVoiceError(scope: "stt" | "tts", code: string, message: string): void {
    this.emitAgent({ type: "voice", event: { kind: "error", scope, code, message }, at: this.now() });
  }

  private ttsOptions(): PiperTtsOptions {
    const voice = this.config.voice;
    const voiceName = voice.ttsVoice.trim();
    return {
      ...(voiceName ? { voice: voiceName } : {}),
      rate: voice.ttsRate,
      volume: voice.ttsVolume,
      fallbackLanguage: this.config.general.language,
      allowDownload: !this.config.privacy.localOnly,
    };
  }

  private ensureTtsEngine(): TtsEngine | null {
    const mode = this.config.voice.tts;
    if (!this.config.voice.enabled || mode === "off") return null;
    if (this.ttsEngine && this.ttsMode === mode) return this.ttsEngine;
    this.disposeTtsEngine();
    const engine = this.createTts(mode, this.ttsOptions());
    this.ttsEngine = engine;
    this.ttsMode = engine ? mode : null;
    return engine;
  }

  private ensureSttEngine(): SttEngine | null {
    const mode = this.config.voice.stt;
    if (!this.config.voice.enabled || mode === "off" || mode === "provider") return null;
    if (this.sttEngine && this.sttMode === mode) return this.sttEngine;
    this.disposeSttEngine();
    const engine = this.createStt(mode);
    this.sttEngine = engine;
    this.sttMode = engine ? mode : null;
    return engine;
  }

  private disposeTtsEngine(): void {
    const engine = this.ttsEngine;
    this.ttsEngine = null;
    this.ttsMode = null;
    if (engine) {
      try {
        engine.dispose();
      } catch {
        // Disposal must never break shutdown or config updates.
      }
    }
  }

  private disposeSttEngine(): void {
    const engine = this.sttEngine;
    this.sttEngine = null;
    this.sttMode = null;
    if (engine) {
      try {
        engine.dispose();
      } catch {
        // Disposal must never break shutdown or config updates.
      }
    }
  }

  private stopSpeakingInternal(): void {
    const engine = this.ttsEngine;
    this.pendingSpeaks = 0;
    this.notifyTtsSpeaking(false);
    if (!engine) return;
    try {
      engine.stop();
    } catch {
      // Best effort: interruption must not throw.
    }
  }

  // Invalidates the active listen and asks the engine to stop; the late
  // result/error callback is ignored because the token no longer matches.
  private stopListeningSilently(): void {
    this.listenToken++;
    this.listening = false;
    this.syncAudioDuck();
    const engine = this.sttEngine;
    if (!engine) return;
    void engine.stop().catch(() => {});
  }

  private syncVoiceOnConfigChange(previous: SkyfallConfig, next: SkyfallConfig): void {
    const prevVoice = previous.voice;
    const nextVoice = next.voice;
    const disabledNow = prevVoice.enabled && !nextVoice.enabled;
    const ttsChanged =
      prevVoice.tts !== nextVoice.tts ||
      prevVoice.ttsVoice !== nextVoice.ttsVoice ||
      prevVoice.ttsRate !== nextVoice.ttsRate ||
      prevVoice.ttsVolume !== nextVoice.ttsVolume ||
      (nextVoice.tts === "neural" &&
        (previous.general.language !== next.general.language ||
          previous.privacy.localOnly !== next.privacy.localOnly)) ||
      disabledNow;
    if (ttsChanged) {
      this.stopSpeakingInternal();
      this.disposeTtsEngine();
      this.ttsError = undefined;
    }
    if (prevVoice.stt !== nextVoice.stt || disabledNow) {
      const wasListening = this.listening;
      this.stopListeningSilently();
      if (wasListening) {
        this.emitAgent({
          type: "voice",
          event: { kind: "stopped", reason: disabledNow ? "disabled" : "stopped" },
          at: this.now(),
        });
      }
      this.disposeSttEngine();
      this.sttError = undefined;
    }
    if (this.liveActive) {
      const backend = this.liveBackend;
      const privacyChanged =
        previous.privacy.localOnly !== next.privacy.localOnly ||
        previous.privacy.shareAudioWithCloud !== next.privacy.shareAudioWithCloud ||
        previous.privacy.providerConsent.google !== next.privacy.providerConsent.google ||
        previous.privacy.providerConsent["gemini-voice"] !==
          next.privacy.providerConsent["gemini-voice"];
      const geminiSettingsChanged =
        backend === "gemini" &&
        (prevVoice.geminiModel !== nextVoice.geminiModel ||
          prevVoice.geminiVoice !== nextVoice.geminiVoice ||
          privacyChanged);
      const openaiPrivacyChanged =
        previous.privacy.localOnly !== next.privacy.localOnly ||
        previous.privacy.shareAudioWithCloud !== next.privacy.shareAudioWithCloud ||
        previous.privacy.providerConsent.openai !== next.privacy.providerConsent.openai ||
        previous.privacy.providerConsent["openai-realtime"] !==
          next.privacy.providerConsent["openai-realtime"];
      const openaiSettingsChanged =
        backend === "openai_realtime" &&
        (prevVoice.openaiRealtimeModel !== nextVoice.openaiRealtimeModel ||
          prevVoice.openaiRealtimeVoice !== nextVoice.openaiRealtimeVoice ||
          openaiPrivacyChanged);
      const isCloudLive = backend === "gemini" || backend === "openai_realtime";
      const localUnsupported = !isCloudLive && nextVoice.stt !== "local_whisper";
      const liveStopped =
        disabledNow ||
        !nextVoice.liveMode ||
        prevVoice.liveMode !== nextVoice.liveMode ||
        prevVoice.liveBackend !== nextVoice.liveBackend ||
        (prevVoice.stt !== nextVoice.stt && !isCloudLive) ||
        geminiSettingsChanged ||
        openaiSettingsChanged ||
        localUnsupported;
      if (liveStopped) {
        this.stopLiveSession(disabledNow ? "disabled" : "stopped");
      } else {
        const captureChanged =
          prevVoice.silenceMs !== nextVoice.silenceMs ||
          prevVoice.minSpeechMs !== nextVoice.minSpeechMs ||
          prevVoice.maxUtteranceMs !== nextVoice.maxUtteranceMs ||
          prevVoice.livePartials !== nextVoice.livePartials ||
          prevVoice.bargeIn !== nextVoice.bargeIn ||
          prevVoice.effects !== nextVoice.effects;
        if (captureChanged) {
          try {
            this.captureController?.update(this.captureSettings());
          } catch {
            // Capture bridge update is best effort.
          }
        }
      }
    }
    if (this.liveActive && prevVoice.speakReplies !== nextVoice.speakReplies) {
      if (!nextVoice.speakReplies && this.liveBackend === "gemini") {
        // Switching to written replies silences an in-progress spoken answer;
        // the transcript keeps streaming and the turn still completes.
        this.geminiTurnHadAudio = false;
        this.stopGeminiPlayback(true);
        if (!this.geminiToolRun && this.livePhase === "speaking") {
          this.setLivePhase("thinking");
        }
      }
    }
    if (JSON.stringify(prevVoice.duck) !== JSON.stringify(nextVoice.duck)) {
      this.audioDucker?.updateSettings(this.duckSettings(nextVoice.duck));
      this.syncAudioDuck();
    }
    if (prevVoice.whisperThreads !== nextVoice.whisperThreads && this.whisperService) {
      try {
        void this.whisperService
          .configure?.({ threads: nextVoice.whisperThreads })
          .catch(() => {});
      } catch {
        // Thread reconfiguration is best effort.
      }
    }
    if (disabledNow || !nextVoice.pushToTalk || prevVoice.wakeWord !== nextVoice.wakeWord) {
      this.liveFollowUpUntil = 0;
    }
  }

  private defaultWhisperSummary(): WhisperSummary {
    const model = resolveWhisperModel(this.config.voice.localWhisperModel);
    return {
      installed: false,
      ready: false,
      phase: "idle",
      percent: 0,
      receivedBytes: 0,
      totalBytes: WHISPER_ENGINE.bytes + model.bytes,
      step: "engine",
      model: model.id,
      engine: "whisper.cpp",
    };
  }

  private whisperSummary(): WhisperSummary {
    let status: WhisperStatus | null = null;
    try {
      status = this.whisperService?.status() ?? null;
    } catch {
      status = null;
    }
    if (!status) return this.defaultWhisperSummary();
    return {
      installed: status.installed,
      ready: status.ready,
      phase: status.phase,
      percent: status.percent,
      receivedBytes: status.receivedBytes,
      totalBytes: status.totalBytes,
      ...(status.step === undefined ? {} : { step: status.step }),
      model: status.model,
      engine: status.engine,
      ...(status.error === undefined ? {} : { error: status.error }),
    };
  }

  private buildVoiceSummary(): VoiceSummary {
    const voice = this.config.voice;
    const sttBackend =
      this.sttEngine?.backend ??
      (voice.stt === "off"
        ? "off"
        : voice.stt === "provider"
          ? "provider"
          : this.whisperService
            ? "whisper.cpp"
            : "windows-speech");
    const ttsBackend =
      this.ttsEngine?.backend ??
      (voice.tts === "off" ? "off" : voice.tts === "neural" ? "piper_neural" : "sapi");
    const sttError =
      voice.stt === "provider" ? PROVIDER_STT_UNAVAILABLE_MESSAGE : this.sttError;
    const liveAvailable =
      voice.enabled &&
      voice.liveMode &&
      this.hasCaptureFactory &&
      (voice.liveBackend === "gemini"
        ? this.geminiCanRun()
        : voice.liveBackend === "openai_realtime"
          ? this.openaiRealtimeCanRun()
          : voice.liveBackend === "local_whisper"
            ? voice.stt === "local_whisper"
            : voice.stt === "local_whisper" || this.geminiCanRun() || this.openaiRealtimeCanRun());
    const geminiSpeaking =
      this.liveActive && this.liveBackend === "gemini" && this.geminiPlayback !== "idle";
    const openaiSpeaking =
      this.liveActive &&
      this.liveBackend === "openai_realtime" &&
      this.openaiRealtimePlayback !== "idle";
    const openaiRealtime: OpenAIRealtimeVoiceSummary = {
      keyConfigured: this.resolveOpenAIKey() !== undefined,
      permitted: this.openaiRealtimePermitted(),
      active: this.liveActive && this.liveBackend === "openai_realtime",
      model: this.openaiRealtimeModelName(),
      voice: this.openaiRealtimeVoiceName(),
      ...(this.openaiRealtimeError === undefined ? {} : { error: this.openaiRealtimeError }),
    };
    return {
      enabled: voice.enabled,
      listening: this.listening || this.liveActive,
      speaking: this.pendingSpeaks > 0 || geminiSpeaking || openaiSpeaking,
      hotkey: voice.hotkey,
      micHotkey: voice.micHotkey,
      pushToTalk: voice.pushToTalk,
      wakeWord: voice.wakeWord,
      hotkeyRegistered: this.hotkeyRegistered,
      ...(this.hotkeyError === undefined ? {} : { hotkeyError: this.hotkeyError }),
      micHotkeyRegistered: this.micHotkeyRegistered,
      ...(this.micHotkeyError === undefined ? {} : { micHotkeyError: this.micHotkeyError }),
      liveMode: voice.liveMode,
      bargeIn: voice.bargeIn,
      effects: voice.effects,
      ttsVoice: voice.ttsVoice,
      replyMode: voice.speakReplies ? "voice" : "text",
      live: {
        available: liveAvailable,
        active: this.liveActive,
        phase: this.liveActive ? this.livePhase : "off",
        ...(this.livePartial === undefined ? {} : { partial: this.livePartial }),
        ...(this.liveActive && this.liveBackend ? { backend: this.liveBackend } : {}),
        muted: this.liveActive && this.voiceMuted,
      },
      gemini: {
        keyConfigured: this.resolveGeminiKey() !== undefined,
        permitted: this.geminiPermitted(),
        active: this.liveActive && this.liveBackend === "gemini",
        model: this.geminiModelName(),
        ...(this.geminiError === undefined ? {} : { error: this.geminiError }),
      },
      openaiRealtime,
      whisper: this.whisperSummary(),
      stt: {
        mode: voice.stt,
        backend: sttBackend,
        available: voice.enabled && voice.stt !== "off" && voice.stt !== "provider",
        ...(sttError === undefined ? {} : { error: sttError }),
      },
      tts: {
        mode: voice.tts,
        backend: ttsBackend,
        available: voice.enabled && voice.tts !== "off",
        ...(this.ttsError === undefined ? {} : { error: this.ttsError }),
      },
      duck: this.audioDucker?.getSnapshot() ?? defaultDuckSnapshot(this.duckSettings(voice.duck)),
    };
  }

  private sessionFramesAllowed(providerId: string, config: SkyfallConfig): boolean {
    const primary = config.providers.profiles[providerId];
    if (!primary || !primary.vision || !canSendFramesToProvider(providerId, config)) return false;
    for (const raw of config.providers.fallback) {
      const id = raw.trim();
      if (!id || id === providerId) continue;
      const profile = config.providers.profiles[id];
      if (!profile) continue;
      // Blocked fallbacks are skipped for this run, so they cannot receive data.
      if (getProviderBlockers(id, config, this.apiKeys.has(id)).length > 0) continue;
      if (this.catalogModelBlocker(id, profile)) continue;
      if (!profile.vision || !canSendFramesToProvider(id, config)) return false;
    }
    return true;
  }

  private wrapProviderWithFallback(
    primaryId: string,
    primary: PlannerProvider,
    config: SkyfallConfig,
  ): PlannerProvider {
    const entries: FallbackEntry[] = [{ id: primaryId, model: primary.model, provider: primary }];
    const seen = new Set<string>([primaryId]);
    for (const raw of config.providers.fallback) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const profile = config.providers.profiles[id];
      if (!profile) continue;
      if (getProviderBlockers(id, config, this.apiKeys.has(id)).length > 0) continue;
      if (this.catalogModelBlocker(id, profile)) continue;
      const apiKey = this.apiKeys.get(id);
      entries.push({
        id,
        model: profile.model,
        create: () =>
          this.providerFactory({
            id,
            profile,
            config,
            ...(apiKey === undefined ? {} : { apiKey }),
          }),
      });
    }
    if (entries.length <= 1) return primary;
    return new FallbackPlannerProvider({
      entries,
      onFallback: (notice) => {
        this.emitAgent({
          type: "provider_fallback",
          from: notice.from,
          to: notice.to,
          model: notice.model,
          reason: notice.error,
          at: this.now(),
        });
      },
    });
  }

  private createPerception(forceOcr = false): PerceptionWorker | null {
    if (!this.helper || !this.helperInfo.running) return null;
    const helper = this.helper;
    const overrides: PerceptionOverrides = this.useAdaptivePerception
      ? { idleFps: 2, busyFps: 5, ...this.perceptionOverrides }
      : this.perceptionOverrides;
    const options = perceptionOptionsFromConfig(this.config, overrides);
    if (forceOcr && !options.ocrEnabled) {
      options.ocrEnabled = true;
    }
    let source: PerceptionSource = helper;
    if (options.ocrEnabled) {
      const backend =
        forceOcr && this.config.vision.ocrBackend === "off"
          ? "windows"
          : this.config.vision.ocrBackend;
      if (!this.ocrEngine || this.ocrEngineBackend !== backend) {
        this.disposeOcrEngine();
        const engine = createOcrEngine(backend);
        if (engine) {
          this.ocrEngine = engine;
          this.ocrEngineBackend = backend;
        }
      }
      if (this.ocrEngine) {
        const ocr = createOcrSource(helper, this.ocrEngine);
        source = {
          capture: (captureOptions) => helper.capture(captureOptions),
          scanTargets: (scanOptions) => helper.scanTargets(scanOptions),
          recognizeText: (request) => ocr.recognizeText(request),
        };
      }
    } else if (this.ocrEngine) {
      this.disposeOcrEngine();
    }
    const worker = new PerceptionWorker(source, options);
    worker.onUpdate((stats) => {
      this.perceptionStats = stats;
      if (this.perception === worker) this.emitState();
    });
    return worker;
  }

  private disposeOcrEngine(): void {
    if (!this.ocrEngine) return;
    this.ocrEngine.dispose();
    this.ocrEngine = null;
    this.ocrEngineBackend = null;
  }

  private requestApproval(action: Action, signal: AbortSignal): Promise<boolean> {
    const requestId = `a${this.nextApprovalId++}`;
    const timeout = Math.max(
      1000,
      Math.min(600000, Math.round(this.config.safety.approvalTimeoutMs)),
    );
    const safeAction: Action = redactAction(action);

    return new Promise<boolean>((resolve) => {
      let onAbort: (() => void) | undefined;
      const finish = (approved: boolean, reason: "user" | "timeout" | "cancelled") => {
        const pending = this.pendingApprovals.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
        this.pendingApprovals.delete(requestId);
        const settle = (allowed: boolean) => {
          this.emitAgent({
            type: "approval_resolved",
            requestId,
            approved: allowed,
            reason,
            at: this.now(),
          });
          resolve(allowed);
        };
        // Re-acquire the mouse lock before the session continues with the
        // next action. While the card waits the user's mouse stays free.
        this.pointerLockPaused = false;
        if (this.pointerLockWanted && !this.disposed) {
          void this.syncPointerLock().then(
            () => {
              // If the lock could not be restored, do not execute the action
              // unlocked; treat the approval as denied. A lock the user
              // released with Esc during this run is expected to stay off.
              settle(
                approved &&
                  reason === "user" &&
                  (this.pointerLockActive || this.pointerLockUserReleased),
              );
            },
            () => settle(false),
          );
        } else settle(approved && reason === "user");
      };

      const timer = setTimeout(() => finish(false, "timeout"), timeout);
      this.pendingApprovals.set(requestId, {
        resolve: (approved) => finish(approved, "user"),
        cancel: () => finish(false, "cancelled"),
        timer,
      });

      // Hand the mouse back to the user so they can actually click the
      // approval card. The lock is restored once the approval resolves.
      if (this.pointerLockWanted) {
        this.pointerLockPaused = true;
        void this.syncPointerLock();
      }
      this.emitAgent({
        type: "approval_request",
        requestId,
        action: safeAction,
        expiresAt: this.now() + timeout,
        at: this.now(),
      });

      onAbort = () => finish(false, "cancelled");
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private onHelperEvent(event: HelperEvent): void {
    if (this.disposed) return;
    if (event.type === "hello") {
      this.helperInfo = {
        ...this.helperInfo,
        running: true,
        version: event.version,
        pid: event.pid,
        dryRun: event.dryRun,
        hookActive: event.hook,
      };
      this.emitState();
      return;
    }
    if (event.type === "kill_switch") {
      this.handleKillSwitch(event.ts);
      return;
    }
    if (event.type === "pointer_unlock") {
      this.handlePointerUnlockByUser();
      return;
    }
    this.endCursorOverlay();
    this.helperInfo = {
      running: false,
      lastError: `Native helper exited (${event.code ?? "unknown"}).`,
    };
    this.dropPointerLockState();
    // The helper restores a ducked endpoint in its own exit path.
    this.audioDucker?.resetAfterHelperExit();
    this.emitState();
  }

  // The user pressed Esc once while the helper owned the pointer. The helper
  // already released the OS lock; suppress any re-lock until the current run
  // or calibration ends (or a standalone calibration click starts), while the
  // task keeps running. A second Esc (kill switch) arrives as its own event
  // and cancels the run.
  private handlePointerUnlockByUser(): void {
    this.pointerLockUserReleased = true;
    this.pointerLockPaused = false;
    this.pointerLockActive = false;
    void this.syncPointerLock();
    this.emitState();
  }

  private handleKillSwitch(ts: number): void {
    this.lastKillAt = ts;
    this.helperInfo = { ...this.helperInfo, armed: false };
    this.releaseAllPointerLocks();
    this.endCursorOverlay();
    this.releasePointerButtons();
    this.stopListeningSilently();
    this.stopSpeakingInternal();
    this.stopGeminiPlayback(true);
    this.stopOpenAIRealtimePlayback(true);
    if (this.geminiToolRun) this.geminiToolRun.controller.abort();
    if (this.openaiRealtimeToolRun) this.openaiRealtimeToolRun.controller.abort();
    this.cancelInternal();
    this.audioDucker?.panic();
    this.emit("skyfall:kill-switch", { ts });
    this.emitState();
  }

  private applyPing(ping: HelperPing): void {
    this.helperInfo = {
      running: true,
      dryRun: ping.dryRun,
      hookActive: ping.hookActive,
      armed: ping.armed,
      pid: ping.pid,
      version: ping.version,
    };
  }

  private buildState(): HostState {
    const config = this.config;
    const providerNames: Record<string, string> = {
      "opencode-zen": "OpenCode Zen",
      deepseek: "DeepSeek",
      ollama: "Ollama (yerel)",
      lmstudio: "LM Studio (yerel)",
      google: "Google Gemini",
      openai: "OpenAI",
      anthropic: "Anthropic",
      openrouter: "OpenRouter",
      nvidia: "NVIDIA",
      groq: "Groq",
      mistral: "Mistral AI",
      xai: "xAI (Grok)",
      together: "Together AI",
      fireworks: "Fireworks AI",
      cerebras: "Cerebras",
      sambanova: "SambaNova",
      huggingface: "Hugging Face",
      perplexity: "Perplexity",
    };
    const mergedCatalogProviders = [...this.catalog.providers];
    const providers: ProviderSummary[] = Object.entries(config.providers.profiles).map(
      ([id, profile]) => {
        const local = isLocalProfile(profile);
        const apiKeyConfigured = this.apiKeys.has(id);
        const capability = this.capabilityResults.get(id);
        const discovered = this.findCatalogProvider(id, profile);
        const fetched = this.fetchedModels.get(id);
        const fetchError = this.fetchedModelErrors.get(id);
        const usingFetched = fetched !== undefined && fetched.length > 0;
        if (usingFetched) {
          const baseCatalogId =
            profile.preset === "opencode-zen" && !discovered ? "opencode" : (discovered?.id ?? id);
          // Custom profiles own their synthetic catalog entry. Keep it out of
          // the `opencode` id slot, which is aliased to the built-in
          // `opencode-zen` profile by the UI.
          const catalogId =
            profile.preset === "custom" && baseCatalogId === "opencode"
              ? `custom:${id}`
              : baseCatalogId;
          const mergedModels = fetched.map((m) => ({
            id: m.id,
            name: m.name,
            free: m.free,
            vision: m.vision,
          }));
          const existingIdx = mergedCatalogProviders.findIndex((p) => p.id === catalogId);
          const entry: DiscoveredProvider = {
            id: catalogId,
            name:
              discovered?.name ??
              providerNames[id] ??
              providerNames[profile.preset] ??
              id,
            baseUrl: profile.baseUrl,
            local,
            gatewayOnly: false,
            online: true,
            totalModels: mergedModels.length,
            models: mergedModels,
            ...(profile.preset === "custom" ? { profileId: id } : {}),
          };
          if (existingIdx >= 0) mergedCatalogProviders[existingIdx] = entry;
          else mergedCatalogProviders.push(entry);
        }
        const discoveredModels = usingFetched
          ? fetched
          : discovered && Array.isArray(discovered.models)
            ? discovered.models
            : [];
        const blockers = getProviderBlockers(id, config, apiKeyConfigured);
        const modelBlocker = this.catalogModelBlocker(id, profile);
        if (modelBlocker) blockers.push(modelBlocker);
        const modelsSource: "fetched" | "catalog" | undefined = usingFetched
          ? "fetched"
          : discovered
            ? "catalog"
            : undefined;
        return {
          id,
          name:
            providerNames[id] ??
            discovered?.name ??
            providerNames[profile.preset] ??
            id,
          preset: profile.preset,
          transport: profile.transport,
          ...(profile.apiFormat === undefined ? {} : { apiFormat: profile.apiFormat }),
          model: profile.model,
          baseUrl: profile.baseUrl,
          local,
          vision: profile.vision,
          reasoningEffort: profile.reasoningEffort,
          discovered: discovered !== undefined || usingFetched,
          online: usingFetched ? true : discovered ? discovered.online : null,
          imageModels: discoveredModels.filter((m) => m.vision !== false).length,
          modelImageCapable: usingFetched
            ? (fetched.find((model) => model.id === profile.model)?.vision ?? profile.vision)
            : discovered
              ? (discovered.models.find((model) => model.id === profile.model)?.vision ?? profile.vision)
              : null,
          apiKeyConfigured,
          requiresKey: providerRequiresKey(profile, local),
          consentRequired: !local,
          consentGiven: config.privacy.providerConsent[id] === true,
          framesAllowed: canSendFramesToProvider(id, config),
          blockers,
          active: id === config.providers.active,
          ...(modelsSource === undefined ? {} : { modelsSource }),
          ...(fetchError === undefined ? {} : { fetchError }),
          ...(capability === undefined ? {} : { capability }),
        };
      },
    );

    return {
      appVersion: this.appVersion,
      configPath: this.configPath,
      config,
      providers,
      catalog: { ...this.catalog, providers: mergedCatalogProviders },
      helper: { ...this.helperInfo, pointerLocked: this.pointerLockActive },
      modes: AGENT_MODES,
      agent: {
        running: this.running,
        ...(this.currentTask === undefined ? {} : { currentTask: this.currentTask }),
      },
      killSwitch: {
        ...(this.lastKillAt === undefined ? {} : { lastTriggeredAt: this.lastKillAt }),
        armed: this.helperInfo.running && this.helperInfo.armed !== false,
      },
      vault: {
        persistent: this.vault !== null,
        ...(this.vaultError === undefined ? {} : { error: this.vaultError }),
      },
      perception: summarizePerception(this.perceptionStats, config),
      integrations: this.buildIntegrationsSummary(),
      voice: this.buildVoiceSummary(),
      memory: this.buildMemorySummary(),
      ...(this.configLoadError === undefined ? {} : { configLoadError: this.configLoadError }),
    };
  }

  private emitState(): void {
    this.emit("skyfall:state", this.buildState());
  }

  private emitAgent(event: AgentEventView): void {
    this.emit("skyfall:agent-event", event);
  }

  private emit(channel: HostChannel, payload: unknown): void {
    try {
      this.emitFn(channel, payload);
    } catch {
      // UI/transport callbacks must never break the safety loop.
    }
  }
}
