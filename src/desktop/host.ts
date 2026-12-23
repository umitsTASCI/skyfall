import {
  AGENT_MODES,
  ConfigError,
  createDefaultConfig,
  mergeConfig,
  type ProviderProfile,
  type SkyfallConfig,
} from "../config/schema.ts";
import { defaultConfigPath, loadConfig, saveConfig } from "../config/store.ts";
import type { SecretVault } from "../config/vault.ts";
import { SafetyGate } from "../core/safety.ts";
import { AgentSession } from "../core/session.ts";
import { NativeExecutor, type InputSink } from "../native/executor.ts";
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
import { FallbackPlannerProvider, type FallbackEntry } from "../providers/fallback.ts";
import type { PlannerProvider } from "../providers/types.ts";
import type { Action } from "../protocol/actions.ts";
import {
  PerceptionWorker,
  perceptionOptionsFromConfig,
  type PerceptionOverrides,
  type PerceptionStats,
} from "../perception/worker.ts";
import type {
  AgentEventView,
  ConfigUpdateResult,
  HelperSummary,
  HostChannel,
  HostState,
  PerceptionSummary,
  ProviderSummary,
  RunAccepted,
  TestProviderResult,
} from "./bridge.ts";
import {
  canSendFramesToProvider,
  getProviderBlockers,
  getRunBlockers,
  isLocalProfile,
} from "./policy.ts";

export interface ProviderFactoryInput {
  id: string;
  profile: ProviderProfile;
  config: SkyfallConfig;
  apiKey?: string;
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
}

interface PendingApproval {
  resolve: (approved: boolean) => void;
  cancel: () => void;
  timer: NodeJS.Timeout;
}

function defaultProviderFactory(input: ProviderFactoryInput): PlannerProvider {
  const { id, profile, config, apiKey } = input;
  return new OpenAICompatibleProvider({
    id,
    baseUrl: profile.baseUrl,
    model: profile.model,
    ...(apiKey === undefined ? {} : { apiKey }),
    supportsVision: profile.vision,
    temperature: profile.temperature,
    maxTokens: profile.maxTokens,
    timeoutMs: Math.max(1000, config.agent.stepTimeoutMs),
  });
}

const NO_HELPER: InputSink = {
  input: async () => {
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
  private readonly emitFn: (channel: HostChannel, payload: unknown) => void;
  private readonly appVersion: string;
  private readonly now: () => number;
  private readonly perceptionOverrides: PerceptionOverrides;
  private readonly capabilityFetchImpl: typeof fetch | undefined;
  private readonly capabilityTimeoutMs: number | undefined;
  private readonly capabilityResults = new Map<string, ProviderCapabilityResult>();
  private readonly capabilityTests = new Map<string, Promise<TestProviderResult>>();
  private perception: PerceptionWorker | null = null;
  private perceptionStats: PerceptionStats | null = null;
  private running = false;
  private currentTask: string | undefined;
  private currentAbort: AbortController | null = null;
  private pendingApprovals = new Map<string, PendingApproval>();
  private nextApprovalId = 1;
  private lastKillAt: number | undefined;
  private disposed = false;

  constructor(options: AgentHostOptions = {}) {
    this.configPath = options.configPath ?? defaultConfigPath();
    this.appVersion = options.appVersion ?? "0.0.1";
    this.providerFactory = options.providerFactory ?? defaultProviderFactory;
    this.emitFn = options.emit ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    this.perceptionOverrides = options.perceptionOptions ?? {};
    this.capabilityFetchImpl = options.capabilityFetchImpl;
    this.capabilityTimeoutMs = options.capabilityTimeoutMs;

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
    if (!this.helper) {
      this.emitState();
      return;
    }
    if (this.helper.running) return;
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
    this.emitState();
  }

  getState(): HostState {
    return this.buildState();
  }

  updateConfig(patch: unknown): ConfigUpdateResult {
    try {
      const previous = this.config;
      const next = mergeConfig(previous, patch);
      saveConfig(next, this.configPath);
      this.config = next;
      this.invalidateChangedCapabilities(previous, next);
      this.configLoadError = undefined;
      const state = this.buildState();
      this.emit("skyfall:state", state);
      return { ok: true, state };
    } catch (error) {
      if (error instanceof ConfigError) return { ok: false, errors: error.errors };
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : "Could not save config."],
      };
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
    perception?.start();
    this.emitState();

    const executor = new NativeExecutor(this.helper ?? NO_HELPER);
    const session = new AgentSession({
      provider: planner,
      executor,
      safetyGate: new SafetyGate(config.safety.rules),
      mode,
      maxTurns: config.agent.maxTurns,
      maxSteps: config.agent.maxStepsPerTask,
      signal: controller.signal,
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
        this.emitAgent({
          type: "finished",
          status: result.status,
          executed: result.records.filter((record) => record.executed).length,
          turns: result.turns,
          ...(result.message === undefined ? {} : { message: result.message }),
          ...(result.error === undefined ? {} : { error: result.error }),
          at: this.now(),
        });
      })
      .catch((error: unknown) => {
        this.emitAgent({
          type: "finished",
          status: "failed",
          executed: 0,
          turns: 0,
          error: error instanceof Error ? error.message : "Session failed.",
          at: this.now(),
        });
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
        }
        for (const pending of [...this.pendingApprovals.values()]) pending.cancel();
        this.pendingApprovals.clear();
        this.emitState();
      });

    return { accepted: true };
  }

  cancel(): void {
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
    this.cancelInternal();
    for (const pending of [...this.pendingApprovals.values()]) pending.cancel();
    this.pendingApprovals.clear();
    this.helperUnsubscribe?.();
    this.helperUnsubscribe = undefined;
    this.helper?.stop();
  }

  private cancelInternal(): void {
    if (!this.running) return;
    this.currentAbort?.abort();
    // Stop screen capture immediately on cancel / kill switch; the run's
    // finally block clears the worker reference and emits the final state.
    this.perception?.stop();
    for (const pending of [...this.pendingApprovals.values()]) pending.cancel();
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
    const worker = new PerceptionWorker(
      this.helper,
      perceptionOptionsFromConfig(this.config, this.perceptionOverrides),
    );
    worker.onUpdate((stats) => {
      this.perceptionStats = stats;
      if (this.perception === worker) this.emitState();
    });
    return worker;
  }

  private requestApproval(action: Action, signal: AbortSignal): Promise<boolean> {
    const requestId = `a${this.nextApprovalId++}`;
    const timeout = Math.max(
      1000,
      Math.min(600000, Math.round(this.config.safety.approvalTimeoutMs)),
    );
    const safeAction: Action =
      action.action === "type"
        ? { action: "type", text: `[redacted:${action.text.length} chars]` }
        : action;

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
        return {
          id,
          preset: profile.preset,
          model: profile.model,
          baseUrl: profile.baseUrl,
          local,
          vision: profile.vision,
          apiKeyConfigured,
          consentRequired: !local,
          consentGiven: config.privacy.providerConsent[id] === true,
          framesAllowed: canSendFramesToProvider(id, config),
          blockers: getProviderBlockers(id, config, apiKeyConfigured),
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
