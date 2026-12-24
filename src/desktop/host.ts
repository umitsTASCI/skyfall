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
import { createTtsEngine, type TtsEngine } from "../voice/tts.ts";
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
  VoiceSummary,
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

export interface AgentHostVoiceFactories {
  createTts?: (mode: SkyfallConfig["voice"]["tts"]) => TtsEngine | null;
  createStt?: (mode: SkyfallConfig["voice"]["stt"]) => SttEngine | null;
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
  private readonly createTts: (mode: SkyfallConfig["voice"]["tts"]) => TtsEngine | null;
  private readonly createStt: (mode: SkyfallConfig["voice"]["stt"]) => SttEngine | null;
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
    this.createTts = options.voice?.createTts ?? ((mode) => createTtsEngine(mode));
    this.createStt = options.voice?.createStt ?? ((mode) => createSttEngine(mode));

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
        this.emitState();
      });

    return { accepted: true };
  }

  cancel(): void {
    this.stopSpeakingInternal();
    this.cancelInternal();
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
    if (this.listening) return { ok: true };
    if (mode === "provider") {
      this.sttError = PROVIDER_STT_UNAVAILABLE_MESSAGE;
      this.emitVoiceError("stt", "stt_backend_unavailable", PROVIDER_STT_UNAVAILABLE_MESSAGE);
      this.emitState();
      return { ok: false, code: "stt_backend_unavailable", message: PROVIDER_STT_UNAVAILABLE_MESSAGE };
    }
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
    this.emitAgent({ type: "voice", event: { kind: "listening", source }, at: this.now() });
    this.emitState();
    void engine
      .listen()
      .then((result) => this.onListenResult(token, result))
      .catch((error: unknown) => this.onListenError(token, error));
    return { ok: true };
  }

  stopListening(): void {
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
    this.emitState();
    try {
      const result = await engine.speak(clean);
      this.pendingSpeaks = Math.max(0, this.pendingSpeaks - 1);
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
      const code = error instanceof VoiceError ? error.code : "tts_failed";
      const message = error instanceof Error ? error.message : "Seslendirme başarısız.";
      const intentional = code === "tts_stopped" || code === "tts_disposed";
      if (!intentional) this.ttsError = message;
      if (!this.disposed && !intentional) this.emitVoiceError("tts", code, message);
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

  private ensureTtsEngine(): TtsEngine | null {
    const mode = this.config.voice.tts;
    if (!this.config.voice.enabled || mode === "off") return null;
    if (this.ttsEngine && this.ttsMode === mode) return this.ttsEngine;
    this.disposeTtsEngine();
    const engine = this.createTts(mode);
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
    const disabledNow = previous.voice.enabled && !next.voice.enabled;
    if (previous.voice.tts !== next.voice.tts || disabledNow) {
      this.stopSpeakingInternal();
      this.disposeTtsEngine();
      this.ttsError = undefined;
    }
    if (previous.voice.stt !== next.voice.stt || disabledNow) {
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
  }

  private buildVoiceSummary(): VoiceSummary {
    const voice = this.config.voice;
    const sttBackend =
      this.sttEngine?.backend ??
      (voice.stt === "off" ? "off" : voice.stt === "provider" ? "provider" : "windows-speech");
    const ttsBackend =
      this.ttsEngine?.backend ?? (voice.tts === "off" ? "off" : "sapi");
    const sttError =
      voice.stt === "provider" ? PROVIDER_STT_UNAVAILABLE_MESSAGE : this.sttError;
    return {
      enabled: voice.enabled,
      listening: this.listening,
      speaking: this.pendingSpeaks > 0,
      hotkey: voice.hotkey,
      pushToTalk: voice.pushToTalk,
      wakeWord: voice.wakeWord,
      hotkeyRegistered: this.hotkeyRegistered,
      ...(this.hotkeyError === undefined ? {} : { hotkeyError: this.hotkeyError }),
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
