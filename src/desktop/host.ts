import {
  AGENT_MODES,
  ConfigError,
  createDefaultConfig,
  exportConfig,
  mergeConfig,
  type ProviderProfile,
  type ProviderTransport,
  type SkyfallConfig,
} from "../config/schema.ts";
import {
  coerceConfig,
  defaultConfigPath,
  loadConfig,
  saveConfig,
} from "../config/store.ts";
import type { SecretVault } from "../config/vault.ts";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { SafetyGate } from "../core/safety.ts";
import { AgentSession } from "../core/session.ts";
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
import {
  NativeHelperClient,
  type HelperEvent,
  type HelperOptions,
  type HelperPing,
} from "../native/helper-client.ts";
import { OpenAICompatibleProvider } from "../providers/openai-compatible.ts";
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
import type { OpenCodeRunner } from "../providers/opencode-cli.ts";
import { FallbackPlannerProvider, type FallbackEntry } from "../providers/fallback.ts";
import type { PlannerProvider, ProviderImage } from "../providers/types.ts";
import { redactAction, type Action } from "../protocol/actions.ts";
import {
  PerceptionWorker,
  perceptionOptionsFromConfig,
  type PerceptionOverrides,
  type PerceptionSource,
  type PerceptionStats,
} from "../perception/worker.ts";
import { createOcrSource } from "../vision/ocr-source.ts";
import { createOcrEngine, type OcrEngine } from "../vision/ocr.ts";
import { VoiceError, extractWakeCommand, normalizeSpeechText } from "../voice/common.ts";
import {
  PROVIDER_STT_UNAVAILABLE_MESSAGE,
  createSttEngine,
  type SttEngine,
  type SttResult,
  type SttStopReason,
} from "../voice/stt.ts";
import {
  SapiTtsEngine,
  createTtsEngine,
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
import type {
  AgentEventView,
  CatalogRefreshResult,
  ConfigUpdateResult,
  HelperSummary,
  HostChannel,
  HostState,
  IntegrationTokenResult,
  IntegrationsSummary,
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
} from "./bridge.ts";
import {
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
export const MAX_CONFIG_IMPORT_BYTES = 1024 * 1024;

export interface ProviderFactoryInput {
  id: string;
  profile: ProviderProfile;
  config: SkyfallConfig;
  apiKey?: string;
}

// Main process -> renderer microphone capture bridge. The main window renderer
// owns the microphone; commands travel over authenticated IPC and nothing is
// recorded to disk.
export interface VoiceCaptureController {
  start(settings: VoiceCaptureSettings): void;
  update(settings: VoiceCaptureSettings): void;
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
}

export interface AgentHostOptions {
  configPath?: string;
  vault?: SecretVault | null;
  helper?: NativeHelperClient | null;
  helperOptions?: HelperOptions;
  providerFactory?: (input: ProviderFactoryInput) => PlannerProvider;
  emit?: (channel: HostChannel, payload: unknown) => void;
  appVersion?: string;
  now?: () => number;
  perceptionOptions?: PerceptionOverrides;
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
  gatewayBinary?: string | null;
  gatewayRunner?: OpenCodeRunner;
  gatewaySleep?: GatewaySleep;
}

interface PendingApproval {
  resolve: (approved: boolean) => void;
  cancel: () => void;
  timer: NodeJS.Timeout;
}

const GATEWAY_PROVIDER_IDS = new Set(["anthropic", "google", "cloudflare-workers-ai"]);

const MAX_CAPTURE_WAV_BYTES = 4 * 1024 * 1024;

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

// Loopback providers are plain local OpenAI-compatible servers; known
// non-OpenAI-compatible providers and providers without a direct URL are
// routed through OpenCode's gateway; everything else tries direct first and
// falls back to the gateway on transport failures.
function transportForDiscovered(provider: DiscoveredProvider): ProviderTransport {
  if (provider.local === true) return "direct";
  if (provider.gatewayOnly === true || GATEWAY_PROVIDER_IDS.has(provider.id)) return "gateway";
  return "auto";
}

async function loadDefaultCatalog(): Promise<ProviderCatalog> {
  const catalog = await discoverProviders();
  if (catalog.error || catalog.providers.length === 0) return catalog;
  return await probeLoopbackProviders(catalog);
}

function defaultProviderFactory(
  input: ProviderFactoryInput,
  overrides: DefaultProviderFactoryOverrides = {},
): PlannerProvider {
  const { id, profile, config, apiKey } = input;
  const stepTimeoutMs = Math.max(1000, config.agent.stepTimeoutMs);
  const createDirect = (): PlannerProvider =>
    new OpenAICompatibleProvider({
      id,
      baseUrl: profile.baseUrl,
      model: profile.model,
      ...(apiKey === undefined ? {} : { apiKey }),
      supportsVision: profile.vision,
      temperature: profile.temperature,
      maxTokens: profile.maxTokens,
      timeoutMs: stepTimeoutMs,
    });
  const createGateway = (): PlannerProvider =>
    new GatewayPlannerProvider({
      id: gatewayProviderId(id, profile),
      model: profile.model,
      supportsVision: profile.vision,
      timeoutMs: stepTimeoutMs,
      maxTokens: profile.maxTokens,
      temperature: profile.temperature,
      ...(overrides.gatewayBinary === undefined ? {} : { binary: overrides.gatewayBinary }),
      ...(overrides.gatewayRunner === undefined ? {} : { runner: overrides.gatewayRunner }),
      ...(overrides.gatewaySleep === undefined ? {} : { sleep: overrides.gatewaySleep }),
    });
  if (profile.transport === "gateway") return createGateway();
  const direct = createDirect();
  if (profile.transport === "auto") return new AutoTransportPlannerProvider(direct, createGateway);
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
  private readonly helper: NativeHelperClient | null;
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
  private readonly capabilityFetchImpl: typeof fetch | undefined;
  private readonly capabilityTimeoutMs: number | undefined;
  private readonly createTts: (
    mode: SkyfallConfig["voice"]["tts"],
    options?: SapiTtsOptions,
  ) => TtsEngine | null;
  private readonly createStt: (mode: SkyfallConfig["voice"]["stt"]) => SttEngine | null;
  private readonly createCaptureFactory: (() => VoiceCaptureController | null) | null;
  private readonly createWhisper: (options: WhisperFactoryOptions) => WhisperLike;
  private readonly hasCaptureFactory: boolean;
  private captureController: VoiceCaptureController | null = null;
  private whisperService: WhisperLike | null = null;
  private whisperKey: string | null = null;
  // Live voice loop state: always-listening capture + local whisper + TTS.
  private liveActive = false;
  private liveSessionToken = 0;
  private livePhase: VoicePhase = "off";
  private livePartial: string | undefined;
  private liveFollowUpUntil = 0;
  private liveQueue: Promise<void> = Promise.resolve();
  private livePendingFinals = 0;
  private livePartialBusy = false;
  private livePartialAbort: AbortController | null = null;
  private liveFinalAborts = new Set<AbortController>();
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
  private readonly capabilityResults = new Map<string, ProviderCapabilityResult>();
  private readonly capabilityTests = new Map<string, Promise<TestProviderResult>>();
  private perception: PerceptionWorker | null = null;
  private perceptionStats: PerceptionStats | null = null;
  private ocrEngine: OcrEngine | null = null;
  private running = false;
  private currentTask: string | undefined;
  private currentAbort: AbortController | null = null;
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
    const factoryOverrides: DefaultProviderFactoryOverrides = {
      ...(options.gatewayBinary === undefined ? {} : { gatewayBinary: options.gatewayBinary }),
      ...(options.gatewayRunner === undefined ? {} : { gatewayRunner: options.gatewayRunner }),
      ...(options.gatewaySleep === undefined ? {} : { gatewaySleep: options.gatewaySleep }),
    };
    this.gatewayBinary = options.gatewayBinary;
    this.gatewayRunner = options.gatewayRunner;
    this.gatewaySleep = options.gatewaySleep;
    this.loadCatalog = options.loadCatalog ?? loadDefaultCatalog;
    this.now = options.now ?? (() => Date.now());
    this.catalog = emptyCatalog(this.now);
    this.providerFactory =
      options.providerFactory ?? ((input) => defaultProviderFactory(input, factoryOverrides));
    this.emitFn = options.emit ?? (() => {});
    this.perceptionOverrides = options.perceptionOptions ?? {};
    this.capabilityFetchImpl = options.capabilityFetchImpl;
    this.capabilityTimeoutMs = options.capabilityTimeoutMs;
    this.createTts =
      options.voice?.createTts ?? ((mode, ttsOptions) => createTtsEngine(mode, ttsOptions ?? {}));
    this.createStt = options.voice?.createStt ?? ((mode) => createSttEngine(mode));
    this.createCaptureFactory = options.voice?.createCapture ?? null;
    this.hasCaptureFactory = typeof this.createCaptureFactory === "function";
    this.createWhisper =
      options.voice?.createWhisper ?? ((whisperOptions) => new WhisperService(whisperOptions));

    try {
      this.config = loadConfig(this.configPath);
    } catch (error) {
      this.config = createDefaultConfig();
      this.configLoadError =
        error instanceof Error ? error.message : "Could not load config; using defaults.";
    }

    this.vault = options.vault ?? null;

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
  }

  async start(): Promise<void> {
    await this.ensureVaultLoaded();
    if (this.helper && !this.helper.running) {
      this.helperInfo = { running: false };
      try {
        const ping = await this.helper.start();
        this.applyPing(ping);
      } catch (error) {
        this.helperInfo = {
          running: false,
          lastError: error instanceof Error ? error.message : "Native helper failed to start.",
        };
      }
    }
    await this.queueIntegrationSync();
    this.emitState();
  }

  getState(): HostState {
    return this.buildState();
  }

  updateConfig(patch: unknown): ConfigUpdateResult {
    try {
      const previous = this.config;
      const next = mergeConfig(previous, patch);
      const state = this.persistConfig(previous, next);
      return { ok: true, state };
    } catch (error) {
      return this.configErrorResult(error, "Could not save config.");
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
    this.invalidateChangedCapabilities(previous, next);
    this.syncVoiceOnConfigChange(previous, next);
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
    if (text.length > MAX_CONFIG_IMPORT_BYTES) {
      return { ok: false, errors: ["Config file is too large (maximum 1 MB)."] };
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
    const state = this.buildState();
    this.emit("skyfall:state", state);
    return { ok: true, state };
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
    const direct = catalog.providers.find((provider) => provider.id === profileId);
    if (direct) return direct;
    // Discovery maps OpenCode's own provider (`opencode`) onto the built-in
    // `opencode-zen` profile when that profile exists.
    if (profile.preset === "opencode-zen") {
      return catalog.providers.find((provider) => provider.id === "opencode");
    }
    return undefined;
  }

  private catalogModelBlocker(providerId: string, profile: ProviderProfile): RunBlocker | null {
    const discovered = this.findCatalogProvider(providerId, profile);
    if (!discovered) return null;
    if (!Array.isArray(discovered.models) || discovered.models.length === 0) {
      return {
        code: "no_image_model",
        message: "Bu sağlayıcıda görüntü destekli model bulunmuyor.",
      };
    }
    if (!discovered.models.some((model) => model.id === profile.model)) {
      return {
        code: "model_not_image_capable",
        message: "Seçili model görüntü girdisini desteklemiyor.",
      };
    }
    return null;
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
    const { config: next, added } = this.applyCatalogToConfig(loaded);
    if (added > 0) {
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

  private applyCatalogToConfig(catalog: ProviderCatalog): { config: SkyfallConfig; added: number } {
    const next = structuredClone(this.config);
    let added = 0;
    for (const discovered of catalog.providers) {
      if (!discovered || typeof discovered.id !== "string" || discovered.id.trim().length === 0) {
        continue;
      }
      const profiles = next.providers.profiles;
      const profileId =
        discovered.id === "opencode" && Object.hasOwn(profiles, "opencode-zen")
          ? "opencode-zen"
          : discovered.id;
      if (Object.hasOwn(profiles, profileId)) continue;
      const models = Array.isArray(discovered.models) ? discovered.models : [];
      profiles[profileId] = {
        preset: discovered.id,
        transport: transportForDiscovered(discovered),
        baseUrl: discovered.baseUrl,
        model: models[0]?.id ?? "",
        local: discovered.local === true,
        vision: models.length > 0,
        consentToSendFrames: false,
        maxTokens: 1024,
        temperature: 0.2,
      };
      added += 1;
      const endpoint = discovered.baseUrl ? parseEndpoint(discovered.baseUrl) : null;
      if (endpoint && !hostAllowed(endpoint.hostname, next.network.allowedHosts)) {
        next.network.allowedHosts.push(endpoint.hostname);
      }
    }
    return { config: next, added };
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
    const discovered = this.findCatalogProvider(providerId, profile);
    if (discovered) {
      if (!Array.isArray(discovered.models) || discovered.models.length === 0) {
        return {
          ok: false,
          errors: ["Bu sağlayıcıda görüntü destekli model bulunmuyor."],
        };
      }
      if (!discovered.models.some((model) => model.id === profile.model)) {
        const firstModel = discovered.models[0];
        if (!firstModel) {
          return {
            ok: false,
            errors: ["Bu sağlayıcıda görüntü destekli model bulunmuyor."],
          };
        }
        const next = structuredClone(this.config);
        const nextProfile = next.providers.profiles[providerId];
        if (!nextProfile) return { ok: false, errors: ["Unknown provider profile."] };
        next.providers.active = providerId;
        nextProfile.model = firstModel.id;
        nextProfile.vision = true;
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
    const discovered = this.findCatalogProvider(providerId, profile);
    if (!discovered) {
      return { ok: false, errors: ["Bu sağlayıcı için model kataloğu yüklenmedi."] };
    }
    if (!Array.isArray(discovered.models) || !discovered.models.some((model) => model.id === id)) {
      return {
        ok: false,
        errors: ["Bu model görüntü destekli seçilebilir modeller arasında değil."],
      };
    }
    if (profile.model === id && profile.vision === true) {
      return { ok: true, state: this.buildState() };
    }
    const next = structuredClone(this.config);
    const nextProfile = next.providers.profiles[providerId];
    if (!nextProfile) return { ok: false, errors: ["Unknown provider profile."] };
    nextProfile.model = id;
    nextProfile.vision = true;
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
    const perception = this.createPerception();
    this.running = true;
    this.currentTask = task;
    this.currentAbort = controller;
    this.perception = perception;
    this.perceptionStats = null;
    this.lastFinished = undefined;
    perception?.start();
    this.emitState();

    const executor = new NativeExecutor(this.helper ?? NO_HELPER);
    // Screen frames leave the machine only when the active profile is
    // vision-capable AND every provider reachable through fallback for this
    // run (primary + eligible fallbacks) is allowed frame egress and vision.
    const framesAllowed = this.sessionFramesAllowed(providerId, config) && perception !== null;
    const session = new AgentSession({
      provider: planner,
      executor,
      safetyGate: new SafetyGate(config.safety.rules),
      mode,
      maxTurns: config.agent.maxTurns,
      maxSteps: config.agent.maxStepsPerTask,
      reflex: config.agent.reflexEnabled,
      signal: controller.signal,
      ...(framesAllowed
        ? {
            captureFrame: async (): Promise<ProviderImage | null> => {
              if (!this.helper || this.perception !== perception || !perception) return null;
              try {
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
                const quality = Math.round(
                  Math.min(90, Math.max(35, config.capture.jpegQuality)),
                );
                const image = await this.helper.captureImage({
                  scale: Math.min(1, Math.max(0.05, scale)),
                  quality,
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
      probeSecureField: this.helper
        ? async () => (await this.helper!.probeSecureField()).secure === true
        : undefined,
      approve: (action) => this.requestApproval(action, controller.signal),
      onEvent: (event) => {
        // The host emits its own approval_request carrying a request id.
        if (event.type === "approval_required") return;
        this.emitAgent({ type: "session", event, at: this.now() });
        if (event.type === "say") this.speakAutomatically(event.text);
      },
    });

    this.emitAgent({
      type: "run_started",
      task,
      mode,
      providerId,
      model: profile.model,
      at: this.now(),
    });

    void session
      .run(task)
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
        if (result.status === "done" && result.message !== undefined) {
          this.speakAutomatically(result.message);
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
      })
      .finally(() => {
        perception?.stop();
        this.disposeOcrEngine();
        if (this.perception === perception) {
          this.perceptionStats = perception?.getStats() ?? this.perceptionStats;
          this.perception = null;
        }
        if (this.currentAbort === controller) {
          this.running = false;
          this.currentTask = undefined;
          this.currentAbort = null;
        }
        for (const pending of [...this.pendingApprovals.values()]) pending.cancel();
        this.pendingApprovals.clear();
        this.onRunSettled();
        this.emitState();
      });

    return { accepted: true };
  }

  cancel(): void {
    this.stopSpeakingInternal();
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
    if (mode === "off") {
      return { ok: false, code: "stt_off", message: "Konuşma tanıma kapalı (Ayarlar → Ses)." };
    }
    if (this.listening || this.liveActive) return { ok: true };
    if (mode === "provider") {
      this.sttError = PROVIDER_STT_UNAVAILABLE_MESSAGE;
      this.emitVoiceError("stt", "stt_backend_unavailable", PROVIDER_STT_UNAVAILABLE_MESSAGE);
      this.emitState();
      return { ok: false, code: "stt_backend_unavailable", message: PROVIDER_STT_UNAVAILABLE_MESSAGE };
    }
    if (this.shouldUseLiveLoop()) return this.startLiveSession(source);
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
    const engine = this.sttEngine;
    if (engine) void engine.stop().catch(() => {});
    this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "stopped" }, at: this.now() });
    this.emitState();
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

  // Lists installed SAPI voices for the settings picker; never throws upward.
  async listTtsVoices(): Promise<TtsVoiceInfo[]> {
    if (this.disposed) return [];
    try {
      const existing = this.ttsEngine;
      if (existing instanceof SapiTtsEngine) return await existing.listVoices();
      const temp = this.createTts("system", this.ttsOptions());
      if (!(temp instanceof SapiTtsEngine)) {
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
    const clean = normalizeSpeechText(text ?? "", 1200);
    if (!clean) return;
    void this.speak(clean).catch(() => {});
  }

  /* ---------- Continuous live voice loop ---------- */

  private shouldUseLiveLoop(): boolean {
    const voice = this.config.voice;
    if (!voice.liveMode) return false;
    if (voice.stt !== "local_whisper") return false;
    return this.liveCaptureAvailable();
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
    return {
      silenceMs: voice.silenceMs,
      minSpeechMs: voice.minSpeechMs,
      maxUtteranceMs: voice.maxUtteranceMs,
      partials: voice.livePartials,
      partialIntervalMs: 850,
      bargeIn: voice.bargeIn,
      effects: voice.effects,
    };
  }

  private startLiveSession(source: "hotkey" | "button"): VoiceActionResult {
    const token = ++this.liveSessionToken;
    this.liveActive = true;
    this.livePartial = undefined;
    this.liveFollowUpUntil = 0;
    this.livePhase = "off";
    this.emitAgent({ type: "voice", event: { kind: "listening", source }, at: this.now() });
    this.setLivePhase("starting", token);
    void this.prepareLiveSession(token);
    return { ok: true };
  }

  private async prepareLiveSession(token: number): Promise<void> {
    try {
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
    } catch (error) {
      if (this.disposed || token !== this.liveSessionToken || !this.liveActive) return;
      this.handleLiveSetupFailure(error);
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

  private handleLiveSetupFailure(error: unknown): void {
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
    if (!isMicError) {
      // whisper.cpp could not be installed/started: keep voice usable through
      // the single-shot Windows Speech path (no duplicate "listening" event).
      const fallback = this.startLegacyListening("button", false);
      if (fallback.ok) return;
    }
    this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "rejected" }, at: this.now() });
    this.emitState();
  }

  private teardownLiveSession(): void {
    this.liveActive = false;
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
    this.emitAgent({ type: "voice", event: { kind: "phase", phase }, at: this.now() });
    this.emitState();
  }

  private notifyTtsSpeaking(speaking: boolean): void {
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
    if (!this.liveActive || this.disposed) return;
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
    if (type === "level") {
      if (!this.liveActive) return;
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
      if (!this.liveActive || this.livePhase === "starting" || this.livePhase === "off") return;
      const voice = this.config.voice;
      if (!voice.bargeIn && (this.pendingSpeaks > 0 || this.running)) return;
      if (voice.bargeIn && (this.pendingSpeaks > 0 || this.running)) {
        // Barge-in: silence TTS, drop the active run and start a fresh turn.
        if (this.pendingSpeaks > 0) this.stopSpeakingInternal();
        if (this.running) this.cancelInternal();
        this.notifyTtsSpeaking(false);
        this.emitAgent({ type: "voice", event: { kind: "barge_in" }, at: this.now() });
      }
      this.livePartial = undefined;
      this.setLivePhase("hearing");
      return;
    }
    if (type === "partial") {
      if (!this.liveActive || !this.config.voice.livePartials) return;
      if (this.livePhase !== "hearing" && this.livePhase !== "listening") return;
      if (this.livePendingFinals > 0 || this.livePartialBusy) return;
      const wav = decodeAudioPayload(event.wavBase64);
      if (!wav) return;
      void this.runLivePartial(wav, this.liveSessionToken);
      return;
    }
    if (type === "utterance") {
      if (!this.liveActive || this.livePhase === "starting" || this.livePhase === "off") return;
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
      if (this.livePhase !== "hearing" && this.livePhase !== "listening") return;
      const text = normalizeSpeechText(result.text, 400);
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
    const voice = this.config.voice;
    if (!voice.enabled || voice.stt === "off" || voice.stt === "provider") return;
    if (this.running && voice.bargeIn) {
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
    this.livePartial = undefined;
    this.setLivePhase("thinking", token);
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
        text = normalizeSpeechText(result.text, 1000);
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
      if (this.livePhase === "thinking") this.setLivePhase("listening", token);
      return;
    }
    if (this.disposed || !this.liveActive || token !== this.liveSessionToken) return;
    const current = this.config.voice;
    const now = this.now();
    if (!text) {
      if (this.livePhase === "thinking") this.setLivePhase("listening", token);
      return;
    }
    const extracted = extractWakeCommand(text, current.wakeWord);
    const gated = !current.pushToTalk && current.wakeWord.trim().length > 0;
    const followUp = gated && now <= this.liveFollowUpUntil;
    if (gated && !extracted.hadWakeWord && !followUp) {
      // Ambient speech without the wake word is dropped and never logged.
      this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "wake_word" }, at: now });
      if (this.livePhase === "thinking") this.setLivePhase("listening", token);
      this.emitState();
      return;
    }
    const command = extracted.command;
    if (!command) {
      this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "empty" }, at: now });
      if (this.livePhase === "thinking") this.setLivePhase("listening", token);
      this.emitState();
      return;
    }
    if (gated) {
      this.liveFollowUpUntil = now + Math.max(0, current.followUpMs);
    }
    this.sttError = undefined;
    this.emitAgent({
      type: "voice",
      event: { kind: "transcript", text: command, wake: extracted.hadWakeWord },
      at: now,
    });
    const accepted = this.run(command);
    if (!accepted.accepted) {
      this.emitVoiceError("stt", accepted.code, accepted.message);
      if (this.livePhase === "thinking") this.setLivePhase("listening", token);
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
    const config = this.config;
    if (!config.voice.enabled || config.voice.stt === "off") {
      this.emitAgent({ type: "voice", event: { kind: "stopped", reason: "disabled" }, at: this.now() });
      this.emitState();
      return;
    }
    const text = normalizeSpeechText(result.text, 1000);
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
    const code = error instanceof VoiceError ? error.code : "stt_failed";
    const message = error instanceof Error ? error.message : "Konuşma tanıma başarısız.";
    this.sttError = message;
    this.emitVoiceError("stt", code, message);
    this.emitState();
  }

  private emitVoiceError(scope: "stt" | "tts", code: string, message: string): void {
    this.emitAgent({ type: "voice", event: { kind: "error", scope, code, message }, at: this.now() });
  }

  private ttsOptions(): SapiTtsOptions {
    const voice = this.config.voice;
    const voiceName = voice.ttsVoice.trim();
    return {
      ...(voiceName ? { voice: voiceName } : {}),
      rate: voice.ttsRate,
      volume: voice.ttsVolume,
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
      const liveStopped =
        disabledNow ||
        prevVoice.stt !== nextVoice.stt ||
        prevVoice.liveMode !== nextVoice.liveMode ||
        !nextVoice.liveMode ||
        nextVoice.stt !== "local_whisper";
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
    if (prevVoice.whisperThreads !== nextVoice.whisperThreads && this.whisperService) {
      try {
        void this.whisperService
          .configure?.({ threads: nextVoice.whisperThreads })
          .catch(() => {});
      } catch {
        // Thread reconfiguration is best effort.
      }
    }
    if (disabledNow) this.liveFollowUpUntil = 0;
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
      this.ttsEngine?.backend ?? (voice.tts === "off" ? "off" : "sapi");
    const sttError =
      voice.stt === "provider" ? PROVIDER_STT_UNAVAILABLE_MESSAGE : this.sttError;
    const liveAvailable =
      voice.enabled && voice.liveMode && voice.stt === "local_whisper" && this.hasCaptureFactory;
    return {
      enabled: voice.enabled,
      listening: this.listening || this.liveActive,
      speaking: this.pendingSpeaks > 0,
      hotkey: voice.hotkey,
      pushToTalk: voice.pushToTalk,
      wakeWord: voice.wakeWord,
      hotkeyRegistered: this.hotkeyRegistered,
      ...(this.hotkeyError === undefined ? {} : { hotkeyError: this.hotkeyError }),
      liveMode: voice.liveMode,
      bargeIn: voice.bargeIn,
      effects: voice.effects,
      ttsVoice: voice.ttsVoice,
      live: {
        available: liveAvailable,
        active: this.liveActive,
        phase: this.liveActive ? this.livePhase : "off",
        ...(this.livePartial === undefined ? {} : { partial: this.livePartial }),
      },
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

  private createPerception(): PerceptionWorker | null {
    if (!this.helper || !this.helperInfo.running) return null;
    const helper = this.helper;
    const options = perceptionOptionsFromConfig(this.config, this.perceptionOverrides);
    let source: PerceptionSource = helper;
    this.disposeOcrEngine();
    if (options.ocrEnabled) {
      const engine = createOcrEngine(this.config.vision.ocrBackend);
      if (engine) {
        this.ocrEngine = engine;
        const ocr = createOcrSource(helper, engine);
        source = {
          capture: (captureOptions) => helper.capture(captureOptions),
          scanTargets: (scanOptions) => helper.scanTargets(scanOptions),
          recognizeText: (request) => ocr.recognizeText(request),
        };
      }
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
        this.emitAgent({
          type: "approval_resolved",
          requestId,
          approved: approved && reason === "user",
          reason,
          at: this.now(),
        });
        resolve(approved);
      };

      const timer = setTimeout(() => finish(false, "timeout"), timeout);
      this.pendingApprovals.set(requestId, {
        resolve: (approved) => finish(approved, "user"),
        cancel: () => finish(false, "cancelled"),
        timer,
      });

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
    this.helperInfo = {
      running: false,
      lastError: `Native helper exited (${event.code ?? "unknown"}).`,
    };
    this.emitState();
  }

  private handleKillSwitch(ts: number): void {
    this.lastKillAt = ts;
    this.helperInfo = { ...this.helperInfo, armed: false };
    this.stopListeningSilently();
    this.stopSpeakingInternal();
    this.cancelInternal();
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
    const providers: ProviderSummary[] = Object.entries(config.providers.profiles).map(
      ([id, profile]) => {
        const local = isLocalProfile(profile);
        const apiKeyConfigured = this.apiKeys.has(id);
        const capability = this.capabilityResults.get(id);
        const discovered = this.findCatalogProvider(id, profile);
        const discoveredModels = discovered && Array.isArray(discovered.models) ? discovered.models : [];
        const blockers = getProviderBlockers(id, config, apiKeyConfigured);
        const modelBlocker = this.catalogModelBlocker(id, profile);
        if (modelBlocker) blockers.push(modelBlocker);
        return {
          id,
          name:
            id === "opencode-zen"
              ? "OpenCode Zen"
              : (discovered?.name ?? (id === "deepseek" ? "DeepSeek" : id === "ollama" ? "Ollama (yerel)" : id)),
          preset: profile.preset,
          transport: profile.transport,
          model: profile.model,
          baseUrl: profile.baseUrl,
          local,
          vision: profile.vision,
          discovered: discovered !== undefined,
          online: discovered ? discovered.online : null,
          imageModels: discoveredModels.length,
          modelImageCapable: discovered
            ? discoveredModels.some((model) => model.id === profile.model)
            : null,
          apiKeyConfigured,
          requiresKey: providerRequiresKey(profile, local),
          consentRequired: !local,
          consentGiven: config.privacy.providerConsent[id] === true,
          framesAllowed: canSendFramesToProvider(id, config),
          blockers,
          active: id === config.providers.active,
          ...(capability === undefined ? {} : { capability }),
        };
      },
    );

    return {
      appVersion: this.appVersion,
      configPath: this.configPath,
      config,
      providers,
      catalog: this.catalog,
      helper: { ...this.helperInfo },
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
