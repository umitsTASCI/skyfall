import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CUSTOM_THEME_IMAGE_MAX_CHARS,
  createDefaultConfig,
  mergeConfig,
} from "../src/config/schema.ts";
import { applyPointerCorrection, pixelToNormalized } from "../src/native/calibration.ts";
import { normalizedToPixel } from "../src/native/pointer.ts";
import { FileSecretVault, type SecretVault, type VaultCipher } from "../src/config/vault.ts";
import {
  AgentHost,
  CONFIG_IMPORT_TOO_LARGE_ERROR,
  MAX_CONFIG_IMPORT_BYTES,
  type CursorOverlayState,
  type ProviderFactoryInput,
  type VoiceCaptureController,
  type WhisperFactoryOptions,
  type WhisperLike,
} from "../src/desktop/host.ts";
import {
  canSendFramesToProvider,
  getProviderBlockers,
  getRunBlockers,
  hostAllowed,
  isLocalProfile,
  providerRequiresKey,
} from "../src/desktop/policy.ts";
import type { AgentEventView, HostChannel, HostState, VoiceCaptureSettings } from "../src/desktop/bridge.ts";
import type {
  NativeHelperClient,
  HelperEvent,
  HelperInput,
  HelperPing,
  TargetScanRawTarget,
} from "../src/native/helper-client.ts";
import { ProviderError, type PlannerProvider } from "../src/providers/types.ts";
import type { SkyfallConfig } from "../src/config/schema.ts";
import type { SttEngine } from "../src/voice/stt.ts";
import type { TtsEngine } from "../src/voice/tts.ts";
import { VoiceError } from "../src/voice/common.ts";
import type { WhisperPhase, WhisperStep } from "../src/voice/whisper.ts";
import { createTestCipher } from "./support.ts";

function testConfigPath(): string {
  const dir = join(tmpdir(), "opencode", "skyfall-tests", randomUUID());
  mkdirSync(dir, { recursive: true });
  return join(dir, "config.json");
}

function cloudReady(config: SkyfallConfig): SkyfallConfig {
  return mergeConfig(config, {
    privacy: { providerConsent: { "opencode-zen": true } },
  });
}

interface FakeCursorOptions {
  /** "ok" hides, "dry" pretends a dry-run helper, "fail" throws. */
  hide?: "ok" | "dry" | "fail";
  pressing?: () => boolean;
}

interface FakePerceptionOptions {
  targets?: TargetScanRawTarget[];
  activeWindow?: string;
  scanDelayMs?: number;
  scanTruncated?: boolean;
}

interface FakeHelperOptions {
  secure?: boolean;
  perception?: FakePerceptionOptions;
  /** Omit to keep the helper without cursor-overlay methods (legacy fake). */
  cursor?: FakeCursorOptions;
  /** Report a dry-run helper in ping (never hides the OS cursor). */
  dryRun?: boolean;
  /** Physical pointer primitives for SkyfallPointer / calibration tests. */
  pointer?: FakePointerOptions;
  /** Expose helper-side OS mouse lock methods (real 0.7.0 helper). */
  pointerLock?: boolean;
  /** Make pointerLock() reject with this helper error code. */
  pointerLockError?: string | (() => string | undefined);
}

interface FakePointerOptions {
  primary?: { x: number; y: number; width: number; height: number };
  dryRun?: boolean;
  buttonsAny?: boolean;
  /** Report that the OS refused to bring the requested window to foreground. */
  focusRefused?: boolean;
}

function fakeHelper(options: FakeHelperOptions = {}): {
  helper: NativeHelperClient;
  fire: (event: HelperEvent) => void;
  armCalls: () => number;
  inputCalls: () => number;
  inputs: () => HelperInput[];
  probeCalls: () => number;
  scanCalls: () => number;
  maxActiveScans: () => number;
  captureCalls: () => number;
  captureImageCalls: () => number;
  cursorHideCalls: () => number;
  cursorRestoreCalls: () => number;
  cursorHidden: () => boolean;
  pressingCalls: () => number;
  focusCalls: () => number;
  pointerMoves: () => Array<{ x: number; y: number }>;
  pointerClicks: () => Array<{ button: string; op: string }>;
  lockCalls: () => number;
  unlockCalls: () => number;
  lockEvents: () => string[];
} {
  const listeners = new Set<(event: HelperEvent) => void>();
  const pointerPrimary = options.pointer?.primary ?? { x: 0, y: 0, width: 1920, height: 1080 };
  const pointerMoves: Array<{ x: number; y: number }> = [];
  const pointerClicks: Array<{ button: string; op: string }> = [];
  let focusCalls = 0;
  let lockCalls = 0;
  let unlockCalls = 0;
  const lockEvents: string[] = [];
  let pointerPos = { x: 40, y: 50 };
  let armed = true;
  let armCalls = 0;
  let inputCalls = 0;
  const inputs: HelperInput[] = [];
  let probeCalls = 0;
  let scanCalls = 0;
  let activeScans = 0;
  let maxActiveScans = 0;
  let captureCalls = 0;
  let captureImageCalls = 0;
  let cursorHideCalls = 0;
  let cursorRestoreCalls = 0;
  let pressingCalls = 0;
  let cursorHidden = false;
  let started = false;
  const ping = (): HelperPing => ({
    pong: true,
    pid: 4242,
    version: "test",
    dryRun: options.dryRun === true,
    hookActive: true,
    armed,
  });
  const helper = {
    get running() {
      return started;
    },
    onEvent(listener: (event: HelperEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async start() {
      started = true;
      return ping();
    },
    async arm() {
      armCalls++;
      armed = true;
    },
    stop() {},
    input: async (action: HelperInput) => {
      inputCalls++;
      inputs.push(action);
    },
    ...(options.pointer
      ? {
          request: async (cmd: string, payload?: Record<string, unknown>): Promise<unknown> => {
      if (cmd === "pointer_state") {
        return {
          x: pointerPos.x,
          y: pointerPos.y,
          primary: pointerPrimary,
          virtual: pointerPrimary,
          buttons: {
            left: false,
            right: false,
            middle: false,
            any: options.pointer?.buttonsAny === true,
          },
          dryRun: options.pointer?.dryRun === true,
        };
      }
      if (cmd === "focus_window") {
        focusCalls++;
        const focused = options.pointer?.focusRefused !== true;
        return {
          focused,
          handle: typeof payload?.id === "string" ? payload.id : "",
          title: "Skyfall",
          activeWindow: focused ? "Skyfall" : "Other",
        };
      }
      if (cmd === "pointer_pressing") {
        const any = options.pointer?.buttonsAny === true;
        return { left: any, right: false, middle: false, any };
      }
      if (cmd === "pointer_move_px") {
        const x = typeof payload?.x === "number" ? payload.x : pointerPos.x;
        const y = typeof payload?.y === "number" ? payload.y : pointerPos.y;
        pointerPos = { x, y };
        pointerMoves.push({ x, y });
        return {
          moved: true,
          x,
          y,
          requestedX: x,
          requestedY: y,
          dryRun: options.pointer?.dryRun === true,
        };
      }
      if (cmd === "pointer_button") {
        const button = typeof payload?.button === "string" ? payload.button : "left";
        const op = typeof payload?.op === "string" ? payload.op : "click";
        if (op === "click") pointerClicks.push({ button, op });
        return {
          performed: true,
          button,
          op,
          dryRun: options.pointer?.dryRun === true,
          buttons: { left: false, right: false, middle: false, any: false },
        };
      }
      if (cmd === "pointer_release_all") {
        return {
          released: [],
          emitted: false,
          buttons: { left: false, right: false, middle: false, any: false },
        };
      }
      throw Object.assign(new Error(`Unknown fake helper command: ${cmd}`), {
        code: "unknown_command",
      });
    },
        }
      : {}),
    ...(options.pointerLock
      ? {
          pointerLock: async () => {
            lockCalls++;
            const code =
              typeof options.pointerLockError === "function"
                ? options.pointerLockError()
                : options.pointerLockError;
            if (code) {
              lockEvents.push("lock-failed");
              throw Object.assign(new Error(`pointer_lock failed (${code})`), { code });
            }
            lockEvents.push("lock");
            return { locked: true, dryRun: false, mouseHookActive: true };
          },
          pointerUnlock: async () => {
            unlockCalls++;
            lockEvents.push("unlock");
            return { locked: false, dryRun: false, mouseHookActive: true };
          },
        }
      : {}),
    probeSecureField: async () => {
      probeCalls++;
      return {
        secure: options.secure === true,
        method: "win32",
        className: options.secure === true ? "Edit" : "",
        hwnd: "0x1",
      };
    },
    captureImage: async (captureOptions: { scale?: number; quality?: number } = {}) => {
      captureImageCalls++;
      const scale = captureOptions.scale ?? 0.5;
      return {
        mimeType: "image/jpeg" as const,
        dataBase64: "ZmFrZS1mcmFtZQ==",
        width: Math.round(1920 * scale),
        height: Math.round(1080 * scale),
        backend: "gdi",
        fresh: true,
      };
    },
    ...(options.perception
      ? {
          capture: async (captureOptions: { scale?: number } = {}) => {
            captureCalls++;
            const scale = captureOptions.scale ?? 0.5;
            const width = Math.max(1, Math.round(1920 * scale));
            const height = Math.max(1, Math.round(1080 * scale));
            return {
              width,
              height,
              stride: width * 4,
              format: "bgra" as const,
              timestampMs: Date.now(),
              dataBase64: "",
              data: new Uint8Array(width * height * 4),
            };
          },
          scanTargets: async () => {
            scanCalls++;
            activeScans++;
            maxActiveScans = Math.max(maxActiveScans, activeScans);
            try {
              const delay = options.perception?.scanDelayMs ?? 0;
              if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
              return {
                targets: options.perception?.targets ?? [],
                activeWindow: options.perception?.activeWindow ?? "",
                truncated: options.perception?.scanTruncated === true,
                elapsedMs: delay,
              };
            } finally {
              activeScans--;
            }
          },
        }
      : {}),
    ...(options.cursor
      ? {
          cursorHide: async () => {
            cursorHideCalls++;
            if (options.cursor?.hide === "fail") throw new Error("cursor hide failed");
            if (options.cursor?.hide === "dry") {
              return { hidden: false, active: false, dryRun: true };
            }
            cursorHidden = true;
            return { hidden: true, active: true, replaced: 16, dryRun: false };
          },
          cursorRestore: async () => {
            cursorRestoreCalls++;
            const wasHidden = cursorHidden;
            cursorHidden = false;
            return { restored: true, active: false, wasHidden, dryRun: false };
          },
          pointerPressing: async () => {
            pressingCalls++;
            const pressed = options.cursor?.pressing?.() === true;
            return { left: pressed, right: false, middle: false, any: pressed };
          },
        }
      : {}),
  } as unknown as NativeHelperClient;
  return {
    helper,
    fire: (event) => {
      if (event.type === "kill_switch") armed = false;
      for (const listener of listeners) listener(event);
    },
    armCalls: () => armCalls,
    inputCalls: () => inputCalls,
    inputs: () => inputs,
    probeCalls: () => probeCalls,
    scanCalls: () => scanCalls,
    maxActiveScans: () => maxActiveScans,
    captureCalls: () => captureCalls,
    captureImageCalls: () => captureImageCalls,
    cursorHideCalls: () => cursorHideCalls,
    cursorRestoreCalls: () => cursorRestoreCalls,
    cursorHidden: () => cursorHidden,
    pressingCalls: () => pressingCalls,
    focusCalls: () => focusCalls,
    pointerMoves: () => pointerMoves,
    pointerClicks: () => pointerClicks,
    lockCalls: () => lockCalls,
    unlockCalls: () => unlockCalls,
    lockEvents: () => lockEvents,
  };
}

function scriptedFactory(text: string, onInput?: (input: ProviderFactoryInput) => void) {
  return (input: ProviderFactoryInput): PlannerProvider => {
    onInput?.(input);
    return {
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream() {
        yield text;
      },
    };
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("policy: cloud providers require consent and allowlisted host; auto presets work keyless via gateway", () => {
  const config = createDefaultConfig();
  assert.equal(isLocalProfile(config.providers.profiles["opencode-zen"]!), false);
  assert.equal(isLocalProfile(config.providers.profiles.ollama!), true);
  assert.equal(providerRequiresKey(config.providers.profiles["opencode-zen"]!, false), false);
  assert.equal(providerRequiresKey(config.providers.profiles.deepseek!, false), true);
  assert.equal(providerRequiresKey(config.providers.profiles.ollama!, true), false);

  const initial = getProviderBlockers("opencode-zen", config, false);
  assert.deepEqual(
    initial.map((item) => item.code),
    ["consent_required"],
  );

  const consented = mergeConfig(config, { privacy: { providerConsent: { "opencode-zen": true } } });
  assert.deepEqual(getProviderBlockers("opencode-zen", consented, false), []);
  assert.deepEqual(getProviderBlockers("opencode-zen", consented, true), []);

  const blockedHost = mergeConfig(consented, { network: { allowedHosts: ["example.com"] } });
  assert.deepEqual(
    getProviderBlockers("opencode-zen", blockedHost, true).map((item) => item.code),
    ["host_not_allowed"],
  );
  assert.deepEqual(getProviderBlockers("ollama", blockedHost, false).map((item) => item.code), ["host_not_allowed"]);

  const localDefault = getProviderBlockers("ollama", config, false);
  assert.deepEqual(localDefault, []);
});

test("policy: a local profile pointing at a remote host is treated as cloud", () => {
  const config = createDefaultConfig();
  const spoofed = mergeConfig(config, {
    providers: {
      profiles: {
        ollama: { baseUrl: "https://remote.example/v1", local: true },
      },
    },
    network: { allowedHosts: ["remote.example", "localhost", "127.0.0.1"] },
    privacy: { providerConsent: { ollama: true } },
  });
  const profile = spoofed.providers.profiles.ollama!;
  assert.equal(isLocalProfile(profile), false);
  // Once treated as cloud, the direct transport requires its own key too.
  assert.deepEqual(
    getProviderBlockers("ollama", spoofed, false).map((item) => item.code),
    ["missing_api_key"],
  );
  assert.deepEqual(getProviderBlockers("ollama", spoofed, true), []);
  const noConsent = mergeConfig(spoofed, { privacy: { providerConsent: { ollama: false } } });
  assert.deepEqual(
    getProviderBlockers("ollama", noConsent, true).map((item) => item.code),
    ["consent_required"],
  );
});

test("policy: host allowlist matches exact hosts and subdomains only", () => {
  assert.equal(hostAllowed("opencode.ai", ["opencode.ai"]), true);
  assert.equal(hostAllowed("api.opencode.ai", ["opencode.ai"]), true);
  assert.equal(hostAllowed("evilopencode.ai", ["opencode.ai"]), false);
  assert.equal(hostAllowed("127.0.0.1", ["127.0.0.1"]), true);
  assert.equal(hostAllowed("OPENCODE.AI", [" opencode.ai "]), true);
});

test("policy: input modes need a running helper; dry-run does not", () => {
  const config = cloudReady(createDefaultConfig());
  assert.deepEqual(getRunBlockers(config, { apiKeyConfigured: true, helperReady: false }), []);
  const drive = mergeConfig(config, { agent: { mode: "drive" } });
  assert.deepEqual(
    getRunBlockers(drive, { apiKeyConfigured: true, helperReady: false }).map((item) => item.code),
    ["helper_unavailable"],
  );
  assert.deepEqual(getRunBlockers(drive, { apiKeyConfigured: true, helperReady: true }), []);
});

test("policy: frame sharing needs every consent layer", () => {
  const config = createDefaultConfig();
  assert.equal(canSendFramesToProvider("ollama", config), true);
  assert.equal(canSendFramesToProvider("opencode-zen", config), false);

  const frames = mergeConfig(config, {
    privacy: { providerConsent: { "opencode-zen": true }, shareFramesWithCloud: true },
    providers: { profiles: { "opencode-zen": { consentToSendFrames: true } } },
  });
  assert.equal(canSendFramesToProvider("opencode-zen", frames), true);

  const noGlobal = mergeConfig(frames, { privacy: { shareFramesWithCloud: false } });
  assert.equal(canSendFramesToProvider("opencode-zen", noGlobal), false);
  const noProvider = mergeConfig(frames, { privacy: { providerConsent: { "opencode-zen": false } } });
  assert.equal(canSendFramesToProvider("opencode-zen", noProvider), false);
  const noProfile = mergeConfig(frames, {
    providers: { profiles: { "opencode-zen": { consentToSendFrames: false } } },
  });
  assert.equal(canSendFramesToProvider("opencode-zen", noProfile), false);
});

test("policy: local-only mode blocks cloud providers and frame egress but allows loopback", () => {
  const config = createDefaultConfig();
  assert.equal(config.privacy.localOnly, false);

  const cloudReady = mergeConfig(config, {
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  assert.deepEqual(getProviderBlockers("opencode-zen", cloudReady, true), []);
  const frames = mergeConfig(cloudReady, {
    privacy: { shareFramesWithCloud: true },
    providers: { profiles: { "opencode-zen": { consentToSendFrames: true } } },
  });
  assert.equal(canSendFramesToProvider("opencode-zen", frames), true);
  assert.equal(canSendFramesToProvider("ollama", frames), true);

  const localOnly = mergeConfig(frames, { privacy: { localOnly: true } });
  assert.deepEqual(
    getProviderBlockers("opencode-zen", localOnly, true).map((item) => item.code),
    ["local_only"],
  );
  assert.equal(canSendFramesToProvider("opencode-zen", localOnly), false);
  assert.equal(canSendFramesToProvider("ollama", localOnly), true);
  assert.deepEqual(getProviderBlockers("ollama", localOnly, false), []);
  const blockers = getRunBlockers(
    mergeConfig(localOnly, { providers: { active: "opencode-zen" } }),
    { apiKeyConfigured: true, helperReady: true },
  );
  assert.equal(blockers[0]?.code, "local_only");
});

test("host: without a vault, API keys stay in memory and are never echoed or logged", async () => {
  const configPath = testConfigPath();
  const emitted: unknown[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (_channel: HostChannel, payload) => emitted.push(payload),
  });
  const secret = "sk-session-only-secret-123";
  const setResult = await host.setApiKey("opencode-zen", secret);
  assert.equal(setResult.ok, true);
  const provider = host.getState().providers.find((item) => item.id === "opencode-zen");
  assert.equal(provider?.apiKeyConfigured, true);
  assert.equal(JSON.stringify(host.getState()).includes(secret), false);
  assert.equal(JSON.stringify(emitted).includes(secret), false);
  assert.equal(existsSync(configPath), false);

  host.updateConfig({ providers: { active: "opencode-zen" } });
  assert.equal(existsSync(configPath), true);
  assert.equal(readFileSync(configPath, "utf8").includes(secret), false);

  assert.equal((await host.setApiKey("unknown-profile", "x")).ok, false);
  assert.equal((await host.setApiKey("opencode-zen", "   ")).ok, false);
  assert.equal((await host.setApiKey("opencode-zen", 42)).ok, false);

  const cleared = await host.clearApiKey("opencode-zen");
  assert.equal(cleared.ok, true);
  assert.equal(
    host.getState().providers.find((item) => item.id === "opencode-zen")?.apiKeyConfigured,
    false,
  );
  host.dispose();
});

test("host: config updates validate, persist and reject unsafe values", () => {
  const configPath = testConfigPath();
  const host = new AgentHost({ configPath, helper: null });
  const ok = host.updateConfig({ agent: { mode: "guide" }, general: { language: "en" } });
  assert.equal(ok.ok, true);
  assert.equal(host.getState().config.agent.mode, "guide");
  assert.equal(host.getState().config.general.language, "en");
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).agent.mode, "guide");

  const bad = host.updateConfig({ privacy: { telemetry: true } });
  assert.equal(bad.ok, false);
  assert.ok(bad.ok === false && bad.errors.some((line) => line.includes("telemetry")));
  assert.equal(host.getState().config.privacy.telemetry, false);
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).privacy.telemetry, false);

  const unknown = host.updateConfig({ agent: { mode: "warp" } });
  assert.equal(unknown.ok, false);
  host.dispose();
});

test("host: config export redacts credentials and import validates atomically", async () => {
  const configPath = testConfigPath();
  const host = new AgentHost({ configPath, helper: null });
  assert.equal(JSON.parse(host.exportConfigText()).general.configLevel, "basic");

  const secret = "sk-host-import-secret-xyz";
  await host.setApiKey("opencode-zen", secret);
  const changed = host.updateConfig({
    general: { configLevel: "advanced", language: "en" },
    network: { proxyMode: "manual", proxyUrl: "http://proxyuser:proxypass@proxy.local:8080" },
  });
  assert.equal(changed.ok, true);

  const exported = host.exportConfigText();
  assert.equal(exported.includes(secret), false);
  assert.equal(exported.includes("proxyuser"), false);
  assert.equal(exported.includes("proxypass"), false);
  assert.equal(/"apiKey"\s*:/i.test(exported), false);
  const exportedDoc = JSON.parse(exported);
  assert.equal(exportedDoc.general.configLevel, "advanced");
  assert.ok(exportedDoc.network.proxyUrl.includes("proxy.local"));
  assert.ok(exportedDoc.network.proxyUrl.includes("redacted"));
  // Exporting never mutates the live config credentials.
  assert.equal(host.getState().config.network.proxyUrl.includes("proxypass"), true);

  const imported = host.importConfigText(
    JSON.stringify({
      version: 1,
      general: { configLevel: "expert", language: "tr" },
      capture: { targetFps: 30 },
    }),
  );
  assert.equal(imported.ok, true);
  if (imported.ok) {
    assert.equal(imported.state.config.general.configLevel, "expert");
    assert.equal(imported.state.config.capture.targetFps, 30);
    assert.equal(
      imported.state.config.capture.jpegQuality,
      createDefaultConfig().capture.jpegQuality,
    );
    assert.equal(imported.state.config.network.proxyUrl, createDefaultConfig().network.proxyUrl);
    // API keys stay in the vault and are never imported or erased by config files.
    assert.equal(
      imported.state.providers.find((provider) => provider.id === "opencode-zen")
        ?.apiKeyConfigured,
      true,
    );
  }
  const stored = readFileSync(configPath, "utf8");
  assert.equal(stored.includes(secret), false);
  assert.equal(JSON.parse(stored).capture.targetFps, 30);

  const bomImported = host.importConfigText(
    `\uFEFF${JSON.stringify({ general: { language: "tr", configLevel: "advanced" } })}`,
  );
  assert.equal(bomImported.ok, true);
  if (bomImported.ok) assert.equal(bomImported.state.config.general.configLevel, "advanced");

  const before = host.exportConfigText();
  const storedBeforeInvalid = readFileSync(configPath, "utf8");
  const invalidCases: unknown[] = [
    JSON.stringify({ privacy: { telemetry: true } }),
    JSON.stringify({ safety: { blockSecureFields: false } }),
    JSON.stringify({ general: { configLevel: "turbo" } }),
    JSON.stringify({ unknown: true }),
    "{not json",
    42,
    "x".repeat(MAX_CONFIG_IMPORT_BYTES + 1),
  ];
  for (const candidate of invalidCases) {
    const result = host.importConfigText(candidate);
    assert.equal(result.ok, false);
  }
  const oversized = host.importConfigText("x".repeat(MAX_CONFIG_IMPORT_BYTES + 1));
  assert.deepEqual(oversized, { ok: false, errors: [CONFIG_IMPORT_TOO_LARGE_ERROR] });
  assert.equal(host.exportConfigText(), before);
  assert.equal(readFileSync(configPath, "utf8"), storedBeforeInvalid);

  // A schema-valid custom theme image can push the config past the old 1 MB
  // cap; exporting and re-importing it must round-trip without rejection.
  const imagePrefix = "data:image/png;base64,";
  const image = `${imagePrefix}${"A".repeat(CUSTOM_THEME_IMAGE_MAX_CHARS - imagePrefix.length)}`;
  const largeConfig = JSON.stringify(
    { general: { theme: "custom", customTheme: { backgroundImage: image } } },
    null,
    2,
  );
  assert.ok(largeConfig.length > 1024 * 1024);
  assert.ok(largeConfig.length < MAX_CONFIG_IMPORT_BYTES);
  const largeImported = host.importConfigText(largeConfig);
  assert.equal(largeImported.ok, true);
  if (largeImported.ok) {
    assert.equal(largeImported.state.config.general.theme, "custom");
    assert.equal(largeImported.state.config.general.customTheme.backgroundImage, image);
  }
  const largeExported = host.exportConfigText();
  assert.ok(largeExported.length > 1024 * 1024);
  const roundTripped = host.importConfigText(largeExported);
  assert.equal(roundTripped.ok, true);
  if (roundTripped.ok) {
    assert.equal(roundTripped.state.config.general.customTheme.backgroundImage, image);
  }
  host.dispose();
});

test("host: config import is rejected while a task is running", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory(
      '{"action":"launch_app","name":"notepad"}\n{"action":"done","message":"opened"}\n',
    ),
  });
  host.updateConfig({ privacy: { providerConsent: { "opencode-zen": true } } });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("open notepad"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "approval_request"));

  const rejected = host.importConfigText(JSON.stringify({ general: { language: "en" } }));
  assert.equal(rejected.ok, false);
  assert.ok(rejected.ok === false && rejected.errors[0]?.includes("running"));

  const request = events.find((event) => event.type === "approval_request");
  assert.ok(request && request.type === "approval_request");
  host.approve(request.requestId, false);
  await waitFor(() => events.some((event) => event.type === "finished"));
  await waitFor(() => host.getState().agent.running === false);

  // Once the task ends, the same import succeeds.
  const after = host.importConfigText(JSON.stringify({ general: { language: "en" } }));
  assert.equal(after.ok, true);
  host.dispose();
});

test("host: cloud run is blocked until consent, and direct profiles also need a key", async () => {
  const configPath = testConfigPath();
  let factoryCalls = 0;
  const host = new AgentHost({
    configPath,
    helper: null,
    providerFactory: scriptedFactory('{"action":"done","message":"ok"}\n', () => factoryCalls++),
  });
  const blocked = host.run("open notepad");
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.accepted === false && blocked.code, "consent_required");
  assert.equal(factoryCalls, 0);

  // Auto presets can run keyless through the OpenCode gateway, but a direct
  // preset still requires its own Skyfall API key after consent.
  host.updateConfig({
    providers: { active: "deepseek" },
    privacy: { providerConsent: { "opencode-zen": true, deepseek: true } },
  });
  const noKey = host.run("open notepad");
  assert.equal(noKey.accepted, false);
  assert.equal(noKey.accepted === false && noKey.code, "missing_api_key");
  assert.equal(factoryCalls, 0);

  await host.setApiKey("deepseek", "sk-test-key");
  assert.equal(host.run("   ").accepted, false);
  assert.equal(host.run("x".repeat(4001)).accepted === false, true);
  host.dispose();
});

test("host: dry-run session streams events, redacts typed text, executes zero real input", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const channels: string[] = [];
  let sawKey: string | undefined;
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      channels.push(channel);
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory(
      '{"action":"type","text":"hunter2-secret"}\n{"action":"click","x":500,"y":500}\n{"action":"done","message":"finished"}\n',
      (input) => {
        sawKey = input.apiKey;
      },
    ),
  });
  host.updateConfig({
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  const accepted = host.run("type hello");
  assert.deepEqual(accepted, { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));

  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  assert.equal(finished.executed, 3);
  assert.equal(finished.message, "finished");

  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes("hunter2-secret"), false);
  assert.ok(serialized.includes("[redacted:14 chars]"));
  assert.ok(serialized.includes("run_started"));
  assert.equal(sawKey, "sk-test-key");
  assert.ok(channels.includes("skyfall:state"));
  assert.equal(events.some((event) => event.type === "session" && event.event.type === "approval_required"), false);

  const startedAt = Date.now();
  await waitFor(() => host.getState().agent.running === false);
  assert.ok(Date.now() - startedAt < 1000);
  host.dispose();
});

test("host: approval-required actions halt until approved, and denial blocks", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory('{"action":"launch_app","name":"notepad"}\n{"action":"done","message":"opened"}\n'),
  });
  host.updateConfig({ privacy: { providerConsent: { "opencode-zen": true } } });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("open notepad"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "approval_request"));
  const request = events.find((event) => event.type === "approval_request");
  assert.ok(request && request.type === "approval_request");
  assert.equal(request.action.action, "launch_app");
  assert.equal(events.some((event) => event.type === "finished"), false);
  host.approve(request.requestId, true);
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  const resolved = events.find((event) => event.type === "approval_resolved");
  assert.ok(resolved && resolved.type === "approval_resolved");
  assert.equal(resolved.approved, true);
  assert.equal(resolved.reason, "user");
  await waitFor(() => host.getState().agent.running === false);

  // Second run: deny approval.
  events.length = 0;
  assert.deepEqual(host.run("open notepad again"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "approval_request"));
  const second = events.find((event) => event.type === "approval_request");
  assert.ok(second && second.type === "approval_request");
  host.approve(second.requestId, false);
  await waitFor(() => events.some((event) => event.type === "finished"));
  const denied = events.find((event) => event.type === "finished");
  assert.ok(denied && denied.type === "finished");
  assert.equal(denied.status, "blocked");
  host.dispose();
});

test("host: kill switch aborts an active run and can be re-armed", async () => {
  const configPath = testConfigPath();
  const fake = fakeHelper();
  const events: AgentEventView[] = [];
  const killEvents: unknown[] = [];
  const host = new AgentHost({
    configPath,
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      if (channel === "skyfall:kill-switch") killEvents.push(payload);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream(prompt) {
        yield '{"action":"wait","ms":5}\n';
        await new Promise<void>((resolve) => {
          if (prompt.signal?.aborted) resolve();
          else prompt.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    }),
  });
  await host.start();
  assert.equal(host.getState().helper.running, true);
  assert.equal(host.getState().helper.hookActive, true);
  assert.equal(host.getState().killSwitch.armed, true);

  host.updateConfig({ privacy: { providerConsent: { "opencode-zen": true } } });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("wait forever"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "session"));
  fake.fire({ type: "kill_switch", ts: 123456 });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "aborted");
  assert.deepEqual(killEvents, [{ ts: 123456 }]);
  assert.equal(host.getState().killSwitch.armed, false);
  assert.equal(host.getState().killSwitch.lastTriggeredAt, 123456);

  const rearmed = await host.armHelper();
  assert.equal(rearmed.ok, true);
  assert.equal(host.getState().killSwitch.armed, true);
  assert.equal(fake.armCalls(), 1);
  host.dispose();
});

test("host: config safety rule overrides reach the session safety gate", async () => {
  const configPath = testConfigPath();
  let output = '{"action":"launch_app","name":"notepad"}\n{"action":"done","message":"ok"}\n';
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream() {
        yield output;
      },
    }),
  });
  host.updateConfig({
    privacy: { providerConsent: { "opencode-zen": true } },
    safety: { rules: { launch_app: "allow" } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("open notepad"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  let finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  assert.equal(events.some((event) => event.type === "approval_request"), false);
  await waitFor(() => host.getState().agent.running === false);

  events.length = 0;
  output = '{"action":"click","x":10,"y":20}\n{"action":"done"}\n';
  host.updateConfig({ safety: { rules: { click: "deny" } } });
  assert.deepEqual(host.run("click something"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "blocked");
  assert.equal(finished.executed, 0);
  const blocked = events.find(
    (event) => event.type === "session" && event.event.type === "blocked",
  );
  assert.ok(blocked && blocked.type === "session" && blocked.event.type === "blocked");
  assert.equal(blocked.event.reason, "safety_denied");
  assert.equal(events.some((event) => event.type === "approval_request"), false);
  await waitFor(() => host.getState().agent.running === false);
  host.dispose();
});

test("host: input modes require an armed helper and execute through it once armed", async () => {
  const configPath = testConfigPath();
  const fake = fakeHelper();
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath,
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory(
      '{"action":"click","x":100,"y":200}\n{"action":"done","message":"clicked"}\n',
    ),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  fake.fire({ type: "kill_switch", ts: 777 });
  assert.equal(host.getState().killSwitch.armed, false);
  const blocked = host.run("click");
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.accepted === false && blocked.code, "helper_unavailable");
  assert.equal(fake.inputCalls(), 0);

  const rearmed = await host.armHelper();
  assert.equal(rearmed.ok, true);
  assert.deepEqual(host.run("click"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  assert.equal(finished.executed, 2);
  await waitFor(() => fake.inputCalls() === 1 && host.getState().agent.running === false);
  host.dispose();
});

test("host: desktop ring overlay hides the OS cursor in drive mode, flashes on press and restores at run end", async () => {
  const configPath = testConfigPath();
  let pressed = false;
  const fake = fakeHelper({ cursor: { pressing: () => pressed } });
  const events: AgentEventView[] = [];
  const overlayStates: CursorOverlayState[] = [];
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const host = new AgentHost({
    configPath,
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    cursorOverlay: (state) => overlayStates.push(state),
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream() {
        yield '{"action":"click","x":100,"y":200}\n';
        await turnGate;
        yield '{"action":"done","message":"clicked"}\n';
      },
    }),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("click"), { accepted: true });
  await waitFor(() => overlayStates.some((state) => state.active));
  assert.equal(fake.cursorHidden(), true);
  assert.equal(fake.cursorHideCalls(), 1);
  assert.deepEqual(overlayStates[0], { active: true, pressed: false });

  pressed = true;
  await waitFor(() => overlayStates.some((state) => state.active && state.pressed));
  assert.ok(fake.pressingCalls() > 0);
  pressed = false;
  await waitFor(() => overlayStates[overlayStates.length - 1]?.pressed === false);

  releaseTurn();
  await waitFor(() => events.some((event) => event.type === "finished"));
  await waitFor(() => overlayStates[overlayStates.length - 1]?.active === false);
  assert.equal(fake.cursorHidden(), false);
  await waitFor(() => fake.cursorRestoreCalls() >= 1);
  host.dispose();
});

test("host: overlay activation failure restores the OS cursor instead of leaving it hidden", async () => {
  const fake = fakeHelper({ cursor: { pressing: () => false } });
  const events: AgentEventView[] = [];
  const overlayStates: CursorOverlayState[] = [];
  let failedOnce = false;
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    cursorOverlay: (state) => {
      overlayStates.push(state);
      if (state.active && !failedOnce) {
        failedOnce = true;
        throw new Error("overlay window creation failed");
      }
    },
    providerFactory: scriptedFactory('{"action":"done","message":"ok"}\n'),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("click"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  await waitFor(() => fake.cursorRestoreCalls() >= 1);
  assert.equal(fake.cursorHidden(), false);
  assert.deepEqual(overlayStates[0], { active: true, pressed: false });
  assert.deepEqual(overlayStates[overlayStates.length - 1], {
    active: false,
    pressed: false,
  });
  host.dispose();
});

test("host: desktop ring overlay stays off for guide mode, dry-run helpers and failed hides", async () => {
  const scenarios = ["guide", "dry_helper", "hide_fail", "hide_dry"] as const;
  for (const scenario of scenarios) {
    const fake = fakeHelper({
      dryRun: scenario === "dry_helper",
      cursor: {
        hide: scenario === "hide_fail" ? "fail" : scenario === "hide_dry" ? "dry" : "ok",
      },
    });
    const events: AgentEventView[] = [];
    const overlayStates: CursorOverlayState[] = [];
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: fake.helper,
      emit: (channel, payload) => {
        if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      },
      cursorOverlay: (state) => overlayStates.push(state),
      providerFactory: scriptedFactory('{"action":"done","message":"ok"}\n'),
    });
    await host.start();
    host.updateConfig({
      agent: { mode: scenario === "guide" ? "guide" : "drive" },
      privacy: { providerConsent: { "opencode-zen": true } },
    });
    await host.setApiKey("opencode-zen", "sk-test-key");
    assert.deepEqual(host.run("click"), { accepted: true });
    await waitFor(() => events.some((event) => event.type === "finished"));
    await waitFor(() => host.getState().agent.running === false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(overlayStates, [], scenario);
    assert.equal(fake.cursorHidden(), false, scenario);
    host.dispose();
  }
});

test("host: desktop ring overlay tears down on helper exit and on dispose", async () => {
  for (const scenario of ["helper_exit", "dispose"] as const) {
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const fake = fakeHelper({ cursor: { pressing: () => false } });
    const overlayStates: CursorOverlayState[] = [];
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: fake.helper,
      cursorOverlay: (state) => overlayStates.push(state),
      providerFactory: (input) => ({
        id: input.id,
        model: input.profile.model,
        supportsVision: input.profile.vision,
        async *stream() {
          yield '{"action":"click","x":100,"y":200}\n';
          await turnGate;
          yield '{"action":"done"}\n';
        },
      }),
    });
    await host.start();
    host.updateConfig({
      agent: { mode: "drive" },
      privacy: { providerConsent: { "opencode-zen": true } },
    });
    await host.setApiKey("opencode-zen", "sk-test-key");
    assert.deepEqual(host.run("click"), { accepted: true });
    await waitFor(() => overlayStates.some((state) => state.active));
    if (scenario === "helper_exit") {
      fake.fire({ type: "exit", code: 1 });
    } else {
      host.dispose();
    }
    assert.deepEqual(overlayStates[overlayStates.length - 1], {
      active: false,
      pressed: false,
    });
    await waitFor(() => fake.cursorRestoreCalls() >= 1);
    assert.equal(fake.cursorHidden(), false, scenario);
    releaseTurn();
    await waitFor(() => host.getState().agent.running === false);
    if (scenario !== "dispose") host.dispose();
  }
});

test("host: secure-field probe blocks typing in drive mode and never leaks the text", async () => {
  const configPath = testConfigPath();
  const fake = fakeHelper({ secure: true });
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath,
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory(
      '{"action":"type","text":"super-secret-password"}\n{"action":"done"}\n',
    ),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("type the password"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "blocked");
  assert.equal(finished.executed, 0);
  const blocked = events.find(
    (event) => event.type === "session" && event.event.type === "blocked",
  );
  assert.ok(blocked && blocked.type === "session" && blocked.event.type === "blocked");
  assert.equal(blocked.event.reason, "safety_denied");
  assert.equal(fake.probeCalls(), 1);
  assert.equal(fake.inputCalls(), 0);
  assert.equal(JSON.stringify(events).includes("super-secret-password"), false);
  await waitFor(() => host.getState().agent.running === false);
  host.dispose();
});

test("host: API keys persist only through the encrypted vault and reload on restart", async () => {
  const configPath = testConfigPath();
  const vaultPath = join(dirname(configPath), "vault.bin");
  const cipher = createTestCipher();
  const emitted: unknown[] = [];
  const secret = "sk-vaulted-secret-456";
  const host = new AgentHost({
    configPath,
    helper: null,
    vault: new FileSecretVault(vaultPath, cipher),
    emit: (_channel: HostChannel, payload: unknown) => emitted.push(payload),
  });
  await host.start();
  assert.equal(host.getState().vault.persistent, true);
  assert.equal(host.getState().vault.error, undefined);
  assert.equal((await host.setApiKey("opencode-zen", secret)).ok, true);
  assert.equal(
    host.getState().providers.find((item) => item.id === "opencode-zen")?.apiKeyConfigured,
    true,
  );
  assert.equal(JSON.stringify(host.getState()).includes(secret), false);
  assert.equal(JSON.stringify(emitted).includes(secret), false);
  assert.equal(existsSync(configPath), false);
  const raw = readFileSync(vaultPath, "utf8");
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes("opencode-zen"), false);
  host.dispose();

  const events: AgentEventView[] = [];
  let sawKey: string | undefined;
  const reopened = new AgentHost({
    configPath,
    helper: null,
    vault: new FileSecretVault(vaultPath, cipher),
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory('{"action":"done","message":"ok"}\n', (input) => {
      sawKey = input.apiKey;
    }),
  });
  await reopened.start();
  assert.equal(
    reopened.getState().providers.find((item) => item.id === "opencode-zen")
      ?.apiKeyConfigured,
    true,
  );
  assert.equal(reopened.getState().vault.error, undefined);
  reopened.updateConfig({ privacy: { providerConsent: { "opencode-zen": true } } });
  assert.deepEqual(reopened.run("say ok"), { accepted: true });
  assert.equal(sawKey, secret);
  await waitFor(() => events.some((event) => event.type === "finished"));
  await waitFor(() => reopened.getState().agent.running === false);

  assert.equal((await reopened.clearApiKey("opencode-zen")).ok, true);
  assert.equal(readFileSync(vaultPath, "utf8").includes(secret), false);
  reopened.dispose();

  const third = new AgentHost({
    configPath,
    helper: null,
    vault: new FileSecretVault(vaultPath, cipher),
  });
  await third.start();
  assert.equal(
    third.getState().providers.find((item) => item.id === "opencode-zen")?.apiKeyConfigured,
    false,
  );
  third.dispose();
});

test("host: start waits for an asynchronous vault before reporting provider readiness", async () => {
  const configPath = testConfigPath();
  let releaseLoad: (() => void) | null = null;
  const loadGate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  const slowVault: SecretVault = {
    persistent: true,
    async load() {
      await loadGate;
      return { "opencode-zen": "sk-slow-loaded" };
    },
    async set() {},
    async clear() {},
  };
  const host = new AgentHost({
    configPath,
    helper: null,
    vault: slowVault,
  });
  let started = false;
  const starting = host.start().then(() => {
    started = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(started, false, "start() must not resolve before the vault load completes");
  releaseLoad?.();
  await starting;
  const state = host.getState();
  assert.equal(state.vault.error, undefined);
  assert.equal(
    state.providers.find((item) => item.id === "opencode-zen")?.apiKeyConfigured,
    true,
  );
  assert.equal(JSON.stringify(state).includes("sk-slow-loaded"), false);
  host.dispose();
});

test("host: vault failures surface an error and never fall back to plaintext", async () => {
  const configPath = testConfigPath();
  const vaultPath = join(dirname(configPath), "vault.bin");
  writeFileSync(vaultPath, "{corrupt vault", "utf8");
  const host = new AgentHost({
    configPath,
    helper: null,
    vault: new FileSecretVault(vaultPath, createTestCipher()),
  });
  await host.start();
  const state = host.getState();
  assert.equal(state.vault.persistent, true);
  assert.ok(state.vault.error && state.vault.error.length > 0);
  const secret = "sk-must-not-land-on-disk";
  const result = await host.setApiKey("opencode-zen", secret);
  assert.equal(result.ok, false);
  assert.equal(
    host.getState().providers.find((item) => item.id === "opencode-zen")?.apiKeyConfigured,
    false,
  );
  assert.equal(readFileSync(vaultPath, "utf8").includes(secret), false);
  assert.equal(JSON.stringify(host.getState()).includes(secret), false);
  host.dispose();

  // A cipher that cannot encrypt fails closed on save.
  const failConfig = testConfigPath();
  const failVault = join(dirname(failConfig), "vault.bin");
  const failing: VaultCipher = {
    encrypt: () => {
      throw new Error("DPAPI unavailable");
    },
    decrypt: () => {
      throw new Error("unused");
    },
  };
  const blocked = new AgentHost({
    configPath: failConfig,
    helper: null,
    vault: new FileSecretVault(failVault, failing),
  });
  await blocked.start();
  const failedSet = await blocked.setApiKey("opencode-zen", "sk-fail-closed");
  assert.equal(failedSet.ok, false);
  assert.equal(
    blocked.getState().providers.find((item) => item.id === "opencode-zen")
      ?.apiKeyConfigured,
    false,
  );
  assert.equal(existsSync(failVault), false);
  assert.equal(JSON.stringify(blocked.getState()).includes("sk-fail-closed"), false);
  blocked.dispose();
});

test("host: undecryptable vault is backed up and saving a key recovers", async () => {
  const configPath = testConfigPath();
  const vaultPath = join(dirname(configPath), "vault.bin");
  const oldVault = new FileSecretVault(vaultPath, createTestCipher());
  await oldVault.set("opencode-zen", "sk-old-secret");
  const oldRaw = readFileSync(vaultPath, "utf8");

  const otherCipher: VaultCipher = {
    encrypt: (plaintext) => `other:${Buffer.from(plaintext, "utf8").toString("base64")}`,
    decrypt: (encoded) => {
      if (!encoded.startsWith("other:")) throw new Error("wrong key");
      return Buffer.from(encoded.slice(6), "base64").toString("utf8");
    },
  };
  const host = new AgentHost({
    configPath,
    helper: null,
    vault: new FileSecretVault(vaultPath, otherCipher),
  });
  await host.start();
  const before = host.getState();
  assert.equal(before.vault.persistent, true);
  assert.match(before.vault.error ?? "", /backed up/i);
  assert.equal(
    before.providers.find((item) => item.id === "opencode-zen")?.apiKeyConfigured,
    false,
  );

  const secret = "sk-recovered-secret-789";
  const saved = await host.setApiKey("opencode-zen", secret);
  assert.equal(saved.ok, true);
  assert.equal(host.getState().vault.error, undefined);
  assert.equal(
    host.getState().providers.find((item) => item.id === "opencode-zen")?.apiKeyConfigured,
    true,
  );
  assert.equal(JSON.stringify(host.getState()).includes(secret), false);
  const afterRaw = readFileSync(vaultPath, "utf8");
  assert.equal(afterRaw.includes(secret), false);
  assert.equal(afterRaw.includes("opencode-zen"), false);
  host.dispose();

  // The undecryptable envelope is preserved next to the new vault.
  const backups = readdirSync(dirname(vaultPath)).filter((name) =>
    name.startsWith("vault.bin.unreadable-"),
  );
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(dirname(vaultPath), backups[0]!), "utf8"), oldRaw);

  const reopened = new AgentHost({
    configPath,
    helper: null,
    vault: new FileSecretVault(vaultPath, otherCipher),
  });
  await reopened.start();
  assert.equal(
    reopened.getState().providers.find((item) => item.id === "opencode-zen")?.apiKeyConfigured,
    true,
  );
  assert.equal(reopened.getState().vault.error, undefined);
  reopened.dispose();
});

test("host: local-only mode blocks cloud runs but allows the loopback profile", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  let factoryCalls = 0;
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory('{"action":"done","message":"local"}\n', () => factoryCalls++),
  });
  host.updateConfig({
    privacy: { localOnly: true, providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  const blocked = host.run("open notepad");
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.accepted === false && blocked.code, "local_only");
  assert.equal(factoryCalls, 0);

  host.updateConfig({ providers: { active: "ollama" } });
  assert.deepEqual(host.run("hello locally"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  assert.equal(factoryCalls, 1);
  await waitFor(() => host.getState().agent.running === false);
  host.dispose();
});

test("host: perception feeds target scans into the session and resolves id clicks freshly", async () => {
  const configPath = testConfigPath();
  const fake = fakeHelper({
    perception: {
      targets: [{ label: "Save", role: "Button", x: 100, y: 200, width: 200, height: 100 }],
      activeWindow: "Document - Editor",
      scanDelayMs: 15,
    },
  });
  const events: AgentEventView[] = [];
  const states: HostState[] = [];
  const prompts: string[] = [];
  const host = new AgentHost({
    configPath,
    helper: fake.helper,
    perceptionOptions: {
      targetFps: 60,
      previewLongSide: 96,
      updateIntervalMs: 0,
      scanWaitMs: 800,
      firstFrameWaitMs: 800,
      analyzeHz: 2,
    },
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      if (channel === "skyfall:state") states.push(payload as HostState);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream(prompt) {
        prompts.push(prompt.user);
        yield '{"action":"click","id":"e1"}\n{"action":"done","message":"saved"}\n';
      },
    }),
  });
  await host.start();
  assert.equal(host.getState().perception.active, false);
  assert.equal(host.getState().perception.frames, 0);
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("click save"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  await waitFor(() => host.getState().agent.running === false);

  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]?.includes('"id": "e1"'));
  assert.ok(prompts[0]?.includes('"label": "Save"'));
  assert.ok(prompts[0]?.includes('"role": "Button"'));
  assert.ok(prompts[0]?.includes('"activeWindow": "Document - Editor"'));
  assert.equal(fake.inputCalls(), 1);
  assert.deepEqual(fake.inputs(), [{ action: "click", x: 200, y: 250 }]);
  assert.ok(fake.scanCalls() >= 1);
  assert.equal(fake.maxActiveScans(), 1);

  const state = host.getState();
  assert.equal(state.perception.active, false);
  assert.ok(state.perception.frames > 0);
  assert.equal(state.perception.targets, 1);
  assert.ok(state.perception.scans >= 1);
  assert.ok(state.perception.achievedFps > 0);
  assert.equal(state.perception.ringSize <= state.perception.ringCapacity, true);
  assert.equal(state.perception.captureError, undefined);
  assert.ok(
    states.some(
      (item) =>
        item.perception.active && item.perception.frames > 0 && item.perception.targets === 1,
    ),
  );
  host.dispose();
});

test("host: direct command goes through the provider and executes its planned actions through the helper", async () => {
  const configPath = testConfigPath();
  const fake = fakeHelper({
    perception: {
      targets: [{ label: "Save", role: "Button", x: 100, y: 200, width: 200, height: 100 }],
      activeWindow: "Document - Editor",
      scanDelayMs: 5,
    },
  });
  const events: AgentEventView[] = [];
  const prompts: string[] = [];
  const host = new AgentHost({
    configPath,
    helper: fake.helper,
    perceptionOptions: {
      targetFps: 60,
      previewLongSide: 96,
      updateIntervalMs: 0,
      scanWaitMs: 800,
      firstFrameWaitMs: 800,
      analyzeHz: 2,
    },
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream(prompt) {
        prompts.push(prompt.user);
        yield '{"action":"click","id":"e1"}\n{"action":"done","message":"saved"}\n';
      },
    }),
  });
  try {
    await host.start();
    host.updateConfig({
      agent: { mode: "drive" },
      privacy: { providerConsent: { "opencode-zen": true } },
    });
    await host.setApiKey("opencode-zen", "sk-test-key");
    assert.deepEqual(host.run("Save'e tıkla"), { accepted: true });
    await waitFor(() => events.some((event) => event.type === "finished"));
    const finished = events.find((event) => event.type === "finished");
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "done");
    // click + done are both provider-planned actions in the stream loop.
    assert.equal(finished.executed, 2);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0]?.includes("Save'e tıkla"));
    assert.equal(
      events.some((event) => event.type === "session" && (event.event.type as string) === "reflex"),
      false,
    );
    assert.equal(fake.inputCalls(), 1);
    assert.deepEqual(fake.inputs(), [{ action: "click", x: 200, y: 250 }]);
    await waitFor(() => host.getState().agent.running === false);
  } finally {
    host.dispose();
  }
});

test("host: perception stops capturing on cancel and stays stopped", async () => {
  const configPath = testConfigPath();
  const fake = fakeHelper({ perception: { targets: [], activeWindow: "Idle", scanDelayMs: 5 } });
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath,
    helper: fake.helper,
    perceptionOptions: {
      targetFps: 60,
      previewLongSide: 96,
      updateIntervalMs: 0,
      scanWaitMs: 300,
      firstFrameWaitMs: 300,
      analyzeHz: 2,
    },
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream(prompt) {
        yield '{"action":"wait","ms":120}\n';
        if (prompt.signal?.aborted) return;
        yield '{"action":"done"}\n';
      },
    }),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("wait a bit"), { accepted: true });
  await waitFor(() => {
    const perception = host.getState().perception;
    return perception.active && perception.frames >= 2;
  });
  host.cancel();
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "aborted");
  await waitFor(() => host.getState().agent.running === false);

  const after = host.getState().perception;
  assert.equal(after.active, false);
  assert.ok(after.frames >= 2);
  const capturesAtStop = fake.captureCalls();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(fake.captureCalls(), capturesAtStop);
  assert.equal(host.getState().perception.frames, after.frames);
  host.dispose();
});

test("host: frame egress reaches vision providers only with full consent and never for text-only profiles", async () => {
  const configPath = testConfigPath();
  const fake = fakeHelper({
    perception: {
      targets: [{ label: "Save", role: "Button", x: 100, y: 200, width: 200, height: 100 }],
      activeWindow: "Document - Editor",
      scanDelayMs: 5,
    },
  });
  const events: AgentEventView[] = [];
  const prompts: Array<{ text: string; images?: { mimeType: string; dataBase64: string }[] }> = [];
  const host = new AgentHost({
    configPath,
    helper: fake.helper,
    perceptionOptions: {
      targetFps: 60,
      previewLongSide: 96,
      updateIntervalMs: 0,
      scanWaitMs: 800,
      firstFrameWaitMs: 800,
      analyzeHz: 2,
    },
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream(prompt) {
        prompts.push({
          text: prompt.user,
          ...(prompt.images === undefined ? {} : { images: prompt.images }),
        });
        yield '{"action":"done","message":"baktım"}\n';
      },
    }),
  });
  try {
    await host.start();
    host.updateConfig({
      agent: { mode: "drive" },
      privacy: { providerConsent: { "opencode-zen": true }, shareFramesWithCloud: true },
      providers: {
        profiles: {
          "opencode-zen": { vision: true, consentToSendFrames: true },
        },
      },
    });
    await host.setApiKey("opencode-zen", "sk-test-key");

    const finishedCount = () => events.filter((event) => event.type === "finished").length;
    assert.deepEqual(host.run("ekrana bak"), { accepted: true });
    await waitFor(() => finishedCount() === 1);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]?.images?.length, 1);
    assert.equal(prompts[0]?.images?.[0]?.mimeType, "image/jpeg");
    assert.equal(prompts[0]?.images?.[0]?.dataBase64, "ZmFrZS1mcmFtZQ==");
    assert.equal(fake.captureImageCalls(), 1);
    await waitFor(() => host.getState().agent.running === false);

    // Turning off cloud frame sharing stops capture and strips images entirely.
    host.updateConfig({ privacy: { shareFramesWithCloud: false } });
    assert.deepEqual(host.run("ekrana bak"), { accepted: true });
    await waitFor(() => finishedCount() === 2);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1]?.images, undefined);
    assert.equal(fake.captureImageCalls(), 1);
    await waitFor(() => host.getState().agent.running === false);

    // A text-only profile never receives pixels even when frame sharing is on.
    host.updateConfig({
      privacy: { shareFramesWithCloud: true },
      providers: { profiles: { "opencode-zen": { vision: false } } },
    });
    assert.deepEqual(host.run("ekrana bak"), { accepted: true });
    await waitFor(() => finishedCount() === 3);
    assert.equal(prompts[2]?.images, undefined);
    assert.equal(fake.captureImageCalls(), 1);
    await waitFor(() => host.getState().agent.running === false);

    // Local-only mode still allows a local vision profile's frames but blocks cloud.
    host.updateConfig({
      privacy: { localOnly: true },
      providers: { active: "ollama" },
    });
    assert.deepEqual(host.run("yerel bak"), { accepted: true });
    await waitFor(() => finishedCount() === 4);
    assert.equal(prompts[3]?.images?.length, 1);
    assert.equal(fake.captureImageCalls(), 2);
    await waitFor(() => host.getState().agent.running === false);

    // Cloud profile is blocked in local-only mode (no frame egress, no call).
    host.updateConfig({ providers: { active: "opencode-zen" } });
    const blocked = host.run("bulut bak");
    assert.equal(blocked.accepted, false);
    assert.equal(blocked.accepted === false && blocked.code, "local_only");
    assert.equal(prompts.length, 4);
    assert.equal(fake.captureImageCalls(), 2);

    // Custom loopback vision provider with explicit frame consent gets frames
    // even while cloud frame sharing is off and local-only mode is on.
    host.updateConfig({ privacy: { localOnly: true, shareFramesWithCloud: false } });
    const added = await host.addProvider({
      id: "local-vlm",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5vl:7b",
      consentToSendFrames: true,
    });
    assert.equal(added.ok, true);
    assert.deepEqual(host.run("yerel görsel bak"), { accepted: true });
    await waitFor(() => finishedCount() === 5);
    assert.equal(prompts.length, 5);
    assert.equal(prompts[4]?.images?.length, 1);
    assert.equal(prompts[4]?.images?.[0]?.mimeType, "image/jpeg");
    assert.equal(fake.captureImageCalls(), 3);
    await waitFor(() => host.getState().agent.running === false);
  } finally {
    host.dispose();
  }
});

function fakeVoiceEngines(initialTranscript = "skyfall not defterini aç"): {
  transcript: { text: string; reason: "recognized" | "no_speech" | "stopped" };
  sttCalls: () => number;
  sttDisposed: () => number;
  spoken: string[];
  ttsCalls: () => number;
  ttsStops: () => number;
  ttsDisposed: () => number;
  tts: TtsEngine;
  stt: SttEngine;
} {
  let sttCalls = 0;
  let sttDisposed = 0;
  let ttsCalls = 0;
  let ttsStops = 0;
  let ttsDisposed = 0;
  const spoken: string[] = [];
  const transcript = { text: initialTranscript, reason: "recognized" as "recognized" | "no_speech" | "stopped" };
  const tts: TtsEngine = {
    backend: "fake-tts",
    async speak(text) {
      ttsCalls++;
      spoken.push(text);
      return {
        backend: "fake-tts",
        voice: "Fake Voice",
        elapsedMs: 1,
        skipped: false,
        textLength: text.length,
      };
    },
    stop() {
      ttsStops++;
    },
    dispose() {
      ttsDisposed++;
    },
  };
  const stt: SttEngine = {
    backend: "fake-stt",
    async listen() {
      sttCalls++;
      return {
        backend: "fake-stt",
        text: transcript.text,
        reason: transcript.reason,
        confidence: 0.91,
        elapsedMs: 1,
      };
    },
    async stop() {},
    dispose() {
      sttDisposed++;
    },
  };
  return {
    transcript,
    sttCalls: () => sttCalls,
    sttDisposed: () => sttDisposed,
    spoken,
    ttsCalls: () => ttsCalls,
    ttsStops: () => ttsStops,
    ttsDisposed: () => ttsDisposed,
    tts,
    stt,
  };
}

test("host: voice transcript triggers a run and local TTS speaks say/done output", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const voice = fakeVoiceEngines();
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory(
      '{"action":"say","text":"Merhaba efendim"}\n{"action":"done","message":"Görev tamamlandı"}\n',
    ),
    voice: { createTts: () => voice.tts, createStt: () => voice.stt },
  });
  try {
    host.updateConfig({
      voice: { speakReplies: true },
      privacy: { providerConsent: { "opencode-zen": true } },
    });
    await host.setApiKey("opencode-zen", "sk-test-key");
    assert.deepEqual(host.startListening("button"), { ok: true });
    assert.equal(host.getState().voice.listening, true);
    await waitFor(() => events.some((event) => event.type === "finished"));
    await waitFor(() => voice.spoken.length === 2);
    await waitFor(() => host.getState().voice.listening === false);

    assert.equal(voice.sttCalls(), 1);
    assert.deepEqual(voice.spoken, ["Merhaba efendim", "Görev tamamlandı"]);
    assert.equal(voice.ttsCalls(), 2);

    const transcript = events.find(
      (event) => event.type === "voice" && event.event.kind === "transcript",
    );
    assert.ok(transcript && transcript.type === "voice" && transcript.event.kind === "transcript");
    assert.equal(transcript.event.text, "not defterini aç");
    assert.equal(transcript.event.wake, true);
    assert.equal(transcript.event.confidence, 0.91);
    const started = events.find((event) => event.type === "run_started");
    assert.ok(started && started.type === "run_started");
    assert.equal(started.task, "not defterini aç");
    assert.ok(events.some((event) => event.type === "voice" && event.event.kind === "listening"));

    const state = host.getState();
    assert.equal(state.voice.enabled, true);
    assert.equal(state.voice.listening, false);
    assert.equal(state.voice.stt.backend, "fake-stt");
    assert.equal(state.voice.tts.backend, "fake-tts");
    assert.equal(JSON.stringify(state).includes("not defterini"), false);
    assert.equal(JSON.stringify(state).includes("Merhaba efendim"), false);
  } finally {
    host.dispose();
  }
});

test("host: wake-word gating drops ambient speech without logging it", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const voice = fakeVoiceEngines("hava güzel");
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory('{"action":"done","message":"tamam"}\n'),
    voice: { createTts: () => voice.tts, createStt: () => voice.stt },
  });
  try {
    host.updateConfig({
      voice: { pushToTalk: false, wakeWord: "skyfall", speakReplies: true },
      privacy: { providerConsent: { "opencode-zen": true } },
    });
    await host.setApiKey("opencode-zen", "sk-test-key");
    assert.deepEqual(host.startListening("button"), { ok: true });
    await waitFor(() =>
      events.some((event) => event.type === "voice" && event.event.kind === "stopped"),
    );
    await waitFor(() => host.getState().voice.listening === false);
    const stopped = events.find(
      (event) => event.type === "voice" && event.event.kind === "stopped",
    );
    assert.ok(stopped && stopped.type === "voice" && stopped.event.kind === "stopped");
    assert.equal(stopped.event.reason, "wake_word");
    assert.equal(events.some((event) => event.type === "run_started"), false);
    assert.equal(JSON.stringify(events).includes("hava güzel"), false);
    assert.equal(voice.ttsCalls(), 0);

    // With the wake word at the start, the command runs and wake word is stripped.
    voice.transcript.text = "SKYFALL, kaydet";
    assert.deepEqual(host.startListening("hotkey"), { ok: true });
    await waitFor(() => events.some((event) => event.type === "finished"));
    const started = events.find((event) => event.type === "run_started");
    assert.ok(started && started.type === "run_started");
    assert.equal(started.task, "kaydet");
    await waitFor(() => voice.spoken.length === 1);
    assert.deepEqual(voice.spoken, ["tamam"]);
    await waitFor(() => host.getState().voice.listening === false);
  } finally {
    host.dispose();
  }
});

test("host: voice modes fail closed, provider STT is unavailable and config changes dispose engines", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const voice = fakeVoiceEngines("merhaba");
  let sttFactoryCalls = 0;
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory('{"action":"done"}\n'),
    voice: {
      createTts: () => voice.tts,
      createStt: () => {
        sttFactoryCalls++;
        return voice.stt;
      },
    },
  });
  try {
    assert.deepEqual(await host.speak(42), {
      ok: false,
      code: "invalid_speech",
      message: "Seslendirilecek metin geçersiz.",
    });
    const empty = await host.speak("   ");
    assert.equal(empty.ok, false);
    assert.equal(empty.ok === false && empty.code, "empty_speech");
    assert.equal(voice.ttsCalls(), 0);

    host.setVoiceHotkeyStatus(true);
    assert.equal(host.getState().voice.hotkeyRegistered, true);
    host.setVoiceHotkeyStatus(false, "Kısayol kaydedilemedi.");
    assert.equal(host.getState().voice.hotkeyRegistered, false);
    assert.equal(host.getState().voice.hotkeyError, "Kısayol kaydedilemedi.");
    host.setVoiceMicHotkeyStatus(true);
    assert.equal(host.getState().voice.micHotkeyRegistered, true);
    host.setVoiceMicHotkeyStatus(false, "Mikrofon kısayolu kaydedilemedi.");
    assert.equal(host.getState().voice.micHotkeyRegistered, false);
    assert.equal(host.getState().voice.micHotkeyError, "Mikrofon kısayolu kaydedilemedi.");

    // Local STT works; the transcript reaches run(), which rejects without consent.
    assert.deepEqual(host.startListening("button"), { ok: true });
    await waitFor(() => voice.sttCalls() === 1 && host.getState().voice.listening === false);
    assert.ok(
      events.some(
        (event) =>
          event.type === "voice" &&
          event.event.kind === "error" &&
          event.event.code === "consent_required",
      ),
    );

    // Turning STT off disposes the local engine and refuses to listen.
    host.updateConfig({ voice: { stt: "off" } });
    assert.equal(voice.sttDisposed(), 1);
    const off = host.startListening("hotkey");
    assert.equal(off.ok, false);
    assert.equal(off.ok === false && off.code, "stt_off");

    // Provider STT is explicitly unavailable and never calls the engine factory.
    host.updateConfig({ voice: { stt: "provider" } });
    const providerState = host.getState().voice;
    assert.equal(providerState.stt.available, false);
    assert.match(providerState.stt.error ?? "", /Sağlayıcı/);
    const callsBefore = sttFactoryCalls;
    const provider = host.startListening("button");
    assert.equal(provider.ok, false);
    assert.equal(provider.ok === false && provider.code, "stt_backend_unavailable");
    assert.equal(sttFactoryCalls, callsBefore);

    // Spoken output uses the fake TTS, and switching TTS off disposes it.
    const spoken = await host.speak("Merhaba dünya");
    assert.deepEqual(spoken, { ok: true });
    assert.equal(voice.ttsCalls(), 1);
    assert.deepEqual(voice.spoken, ["Merhaba dünya"]);
    await waitFor(() =>
      events.some(
        (event) => event.type === "voice" && event.event.kind === "speech" && event.event.chars === 13,
      ),
    );
    host.updateConfig({ voice: { tts: "off" } });
    assert.equal(voice.ttsDisposed(), 1);
    const ttsOff = await host.speak("x");
    assert.equal(ttsOff.ok, false);
    assert.equal(ttsOff.ok === false && ttsOff.code, "tts_off");

    // Disabling voice altogether refuses speech and listening.
    host.updateConfig({ voice: { enabled: false, stt: "local_whisper", tts: "system" } });
    assert.equal(host.getState().voice.enabled, false);
    assert.equal(host.getState().voice.stt.available, false);
    assert.equal(host.getState().voice.tts.available, false);
    const disabledListen = host.startListening();
    assert.equal(disabledListen.ok, false);
    assert.equal(disabledListen.ok === false && disabledListen.code, "voice_disabled");
    const disabledSpeak = await host.speak("merhaba");
    assert.equal(disabledSpeak.ok, false);
    assert.equal(disabledSpeak.ok === false && disabledSpeak.code, "voice_disabled");
  } finally {
    host.dispose();
  }
});

/* ---------- Live voice loop (renderer capture + whisper + TTS) ---------- */

function makeLiveWavBase64(ms = 120, sampleRate = 16000): string {
  const samples = Math.max(1, Math.round((sampleRate * ms) / 1000));
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i++) {
    buffer.writeInt16LE(
      Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 440) * 4000),
      44 + i * 2,
    );
  }
  return buffer.toString("base64");
}

const LIVE_WAV = makeLiveWavBase64();

function liveEmitSink(): {
  emit: (channel: HostChannel, payload: unknown) => void;
  events: AgentEventView[];
  levels: Array<{ rms: number; peak: number; speaking: boolean }>;
  stateEmits: () => number;
} {
  const events: AgentEventView[] = [];
  const levels: Array<{ rms: number; peak: number; speaking: boolean }> = [];
  let stateEmits = 0;
  return {
    events,
    levels,
    stateEmits: () => stateEmits,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      if (channel === "skyfall:voice-level") {
        levels.push(payload as { rms: number; peak: number; speaking: boolean });
      }
      if (channel === "skyfall:state") stateEmits++;
    },
  };
}

function fakeLiveCapture(): {
  controller: VoiceCaptureController;
  starts: VoiceCaptureSettings[];
  updates: VoiceCaptureSettings[];
  stops: () => number;
  tts: boolean[];
  mutes: boolean[];
} {
  const starts: VoiceCaptureSettings[] = [];
  const updates: VoiceCaptureSettings[] = [];
  const tts: boolean[] = [];
  const mutes: boolean[] = [];
  let stops = 0;
  const controller: VoiceCaptureController = {
    start(settings) {
      starts.push(settings);
    },
    update(settings) {
      updates.push(settings);
    },
    stop() {
      stops++;
    },
    ttsSpeaking(speaking) {
      tts.push(speaking);
    },
    mute(muted) {
      mutes.push(muted);
    },
  };
  return { controller, starts, updates, tts, mutes, stops: () => stops };
}

type FakeWhisperText = string | ((wav: Buffer, signal?: AbortSignal) => Promise<string> | string);

function fakeLiveWhisper(
  options: { installed?: boolean; installError?: Error; readyError?: Error; texts?: FakeWhisperText[] } = {},
): {
  service: WhisperLike;
  transcribeCalls: Array<{ wav: Buffer; language?: string; signal?: AbortSignal }>;
  configureCalls: Array<{ threads?: number; model?: string }>;
  attach: (factory: WhisperFactoryOptions) => void;
  setText: (text: string) => void;
  setProgress: (patch: Partial<{
    installed: boolean;
    ready: boolean;
    phase: WhisperPhase;
    percent: number;
    receivedBytes: number;
    totalBytes: number;
    step: WhisperStep | undefined;
    error: string | undefined;
  }>) => void;
  installCalls: () => number;
  readyCalls: () => number;
  disposeCalls: () => number;
  stopCalls: () => number;
} {
  const state = {
    installed: options.installed ?? true,
    ready: false,
    phase: "idle" as WhisperPhase,
    percent: options.installed === false ? 0 : 100,
    receivedBytes: 0,
    totalBytes: 100,
    step: "engine" as WhisperStep | undefined,
    error: undefined as string | undefined,
  };
  const queue: FakeWhisperText[] = [...(options.texts ?? [])];
  let last = "";
  let installCalls = 0;
  let readyCalls = 0;
  let disposeCalls = 0;
  let stopCalls = 0;
  let factoryOptions: WhisperFactoryOptions | null = null;
  const transcribeCalls: Array<{ wav: Buffer; language?: string; signal?: AbortSignal }> = [];
  const configureCalls: Array<{ threads?: number; model?: string }> = [];
  const service: WhisperLike = {
    isInstalled: () => state.installed,
    status: () => ({
      installed: state.installed,
      ready: state.ready,
      phase: state.phase,
      percent: state.percent,
      receivedBytes: state.receivedBytes,
      totalBytes: state.totalBytes,
      ...(state.step === undefined ? {} : { step: state.step }),
      model: "base",
      engine: "whisper.cpp",
      ...(state.error === undefined ? {} : { error: state.error }),
    }),
    async install() {
      installCalls++;
      if (options.installError) {
        state.phase = "error";
        state.error = options.installError.message;
        throw options.installError;
      }
      state.installed = true;
      state.phase = "idle";
      state.percent = 100;
      state.receivedBytes = state.totalBytes;
      state.error = undefined;
    },
    async ensureReady() {
      readyCalls++;
      if (options.readyError) {
        state.phase = "error";
        state.error = options.readyError.message;
        throw options.readyError;
      }
      state.ready = true;
      state.phase = "ready";
      return {};
    },
    async transcribe(wav, opts = {}) {
      transcribeCalls.push({
        wav,
        ...(opts.language === undefined ? {} : { language: opts.language }),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (opts.signal?.aborted) throw new VoiceError("stt_stopped", "Konuşma tanıma durduruldu.");
      const next = queue.length > 1 ? queue.shift()! : (queue[0] ?? last);
      const value = typeof next === "function" ? await next(wav, opts.signal) : next;
      last = value ?? "";
      return { text: last, elapsedMs: 1 };
    },
    async configure(configureOptions) {
      configureCalls.push(configureOptions);
    },
    async stop() {
      stopCalls++;
      state.ready = false;
      if (state.phase === "ready") state.phase = "idle";
    },
    async dispose() {
      disposeCalls++;
      state.ready = false;
    },
  };
  return {
    service,
    transcribeCalls,
    configureCalls,
    attach: (factory) => {
      factoryOptions = factory;
    },
    setText: (text) => {
      queue.length = 0;
      queue.push(text);
    },
    setProgress: (patch) => {
      Object.assign(state, patch);
      factoryOptions?.onProgress({ ...state } as never);
    },
    installCalls: () => installCalls,
    readyCalls: () => readyCalls,
    disposeCalls: () => disposeCalls,
    stopCalls: () => stopCalls,
  };
}

function fakeLiveTts(options: { hold?: boolean } = {}): {
  engine: TtsEngine;
  spoken: string[];
  stops: () => number;
  disposes: () => number;
  pendingCount: () => number;
  setHold: (value: boolean) => void;
  finishNext: () => void;
} {
  const spoken: string[] = [];
  let stops = 0;
  let disposes = 0;
  let hold = options.hold === true;
  const pending: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const engine: TtsEngine = {
    backend: "fake-tts",
    speak(text) {
      spoken.push(text);
      const result = {
        backend: "fake-tts",
        voice: "Fake Voice",
        elapsedMs: 1,
        skipped: false,
        textLength: text.length,
      };
      if (!hold) return Promise.resolve(result);
      return new Promise((resolve, reject) => {
        pending.push({ resolve: () => resolve(result), reject });
      });
    },
    stop() {
      stops++;
      const items = pending.splice(0);
      for (const item of items) item.reject(new VoiceError("tts_stopped", "Seslendirme durduruldu."));
    },
    dispose() {
      disposes++;
    },
  };
  return {
    engine,
    spoken,
    stops: () => stops,
    disposes: () => disposes,
    pendingCount: () => pending.length,
    setHold: (value) => {
      hold = value;
    },
    finishNext: () => {
      pending.shift()?.resolve();
    },
  };
}

function fakeLegacyStt(text = ""): {
  stt: SttEngine;
  listenCalls: () => number;
  stopped: () => number;
  disposed: () => number;
} {
  let listenCalls = 0;
  let stopped = 0;
  let disposed = 0;
  const stt: SttEngine = {
    backend: "fake-stt",
    async listen() {
      listenCalls++;
      return {
        backend: "fake-stt",
        text,
        reason: text ? "recognized" : "no_speech",
        confidence: 0.9,
        elapsedMs: 1,
      };
    },
    async stop() {
      stopped++;
    },
    dispose() {
      disposed++;
    },
  };
  return { stt, listenCalls: () => listenCalls, stopped: () => stopped, disposed: () => disposed };
}

function configureLiveHost(host: AgentHost, voice: Record<string, unknown> = {}): void {
  const updated = host.updateConfig({
    providers: { active: "ollama", profiles: { ollama: { model: "test-model", vision: false } } },
    agent: { mode: "dry_run" },
    voice: {
      pushToTalk: true,
      wakeWord: "skyfall",
      liveMode: true,
      stt: "local_whisper",
      bargeIn: true,
      effects: true,
      livePartials: true,
      speakReplies: true,
      ...voice,
    },
  });
  assert.equal(updated.ok, true);
}

test("host: live voice loop transcribes, runs and speaks back to listening", async () => {
  const sink = liveEmitSink();
  const capture = fakeLiveCapture();
  const whisper = fakeLiveWhisper({ installed: true, texts: ["merhaba"] });
  const tts = fakeLiveTts({ hold: true });
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    emit: sink.emit,
    providerFactory: scriptedFactory('{"action":"say","text":"Merhaba"}\n{"action":"done","message":"Tamam"}\n'),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      createWhisper: (options) => {
        whisper.attach(options);
        return whisper.service;
      },
    },
  });
  try {
    configureLiveHost(host);
    const initial = host.getState().voice;
    assert.equal(initial.liveMode, true);
    assert.equal(initial.bargeIn, true);
    assert.equal(initial.effects, true);
    assert.equal(initial.ttsVoice, "");
    assert.equal(initial.live.available, true);
    assert.equal(initial.live.active, false);
    assert.equal(initial.live.phase, "off");
    assert.equal(initial.whisper.installed, false);

    assert.deepEqual(host.startListening("button"), { ok: true });
    assert.equal(host.getState().voice.live.active, true);
    assert.equal(host.getState().voice.live.phase, "starting");
    assert.equal(host.getState().voice.listening, true);
    await waitFor(() => capture.starts.length === 1);
    assert.deepEqual(capture.starts[0], {
      silenceMs: 600,
      minSpeechMs: 250,
      maxUtteranceMs: 15000,
      partials: true,
      partialIntervalMs: 300,
      bargeIn: true,
      effects: true,
    });
    assert.equal(whisper.installCalls(), 0);
    assert.equal(whisper.readyCalls(), 1);
    host.handleVoiceCaptureEvent({ type: "started" });
    await waitFor(() => host.getState().voice.live.phase === "listening");
    assert.equal(host.getState().voice.whisper.installed, true);
    assert.equal(host.getState().voice.stt.backend, "whisper.cpp");

    host.handleVoiceCaptureEvent({ type: "level", rms: 0.42, peak: 0.8, speaking: true });
    host.handleVoiceCaptureEvent({ type: "level", rms: 7, peak: -2, speaking: false });
    host.handleVoiceCaptureEvent({ type: "level", rms: Number.NaN, peak: Number.POSITIVE_INFINITY, speaking: "yes" });
    assert.deepEqual(sink.levels, [
      { rms: 0.42, peak: 0.8, speaking: true },
      { rms: 1, peak: 0, speaking: false },
      { rms: 0, peak: 0, speaking: false },
    ]);

    host.handleVoiceCaptureEvent({ type: "speech_start" });
    await waitFor(() => host.getState().voice.live.phase === "hearing");
    host.handleVoiceCaptureEvent({ type: "partial", wavBase64: LIVE_WAV, durationMs: 300 });
    await waitFor(() => host.getState().voice.live.partial === "merhaba");
    assert.ok(
      sink.events.some(
        (event) =>
          event.type === "voice" && event.event.kind === "partial" && event.event.text === "merhaba",
      ),
    );
    assert.equal(host.getState().voice.live.phase, "hearing");
    assert.equal(whisper.transcribeCalls.length, 1);

    whisper.setText("skyfall not defterini aç");
    host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 1200, reason: "silence" });
    await waitFor(() => tts.spoken.length >= 1);
    assert.equal(host.getState().voice.live.partial, undefined);
    const transcript = sink.events.find((event) => event.type === "voice" && event.event.kind === "transcript");
    assert.ok(transcript && transcript.type === "voice" && transcript.event.kind === "transcript");
    assert.equal(transcript.event.text, "not defterini aç");
    assert.equal(transcript.event.wake, true);
    const started = sink.events.find((event) => event.type === "run_started");
    assert.ok(started && started.type === "run_started");
    assert.equal(started.task, "not defterini aç");
    assert.equal(whisper.transcribeCalls.length, 2);
    assert.equal(whisper.transcribeCalls[1]?.language, "auto");

    assert.equal(tts.spoken[0], "Merhaba");
    await waitFor(() => host.getState().voice.live.phase === "speaking");
    assert.equal(host.getState().voice.speaking, true);
    assert.equal(capture.tts.includes(true), true);
    assert.equal(tts.pendingCount() >= 1, true);

    await waitFor(() => sink.events.some((event) => event.type === "finished"));
    await waitFor(() => tts.spoken.length === 2);
    assert.deepEqual(tts.spoken, ["Merhaba", "Tamam"]);
    assert.equal(host.getState().agent.running, false);
    assert.equal(host.getState().voice.live.phase, "speaking");
    assert.equal(tts.pendingCount(), 2);
    // Resolving the first reply keeps the speaking phase while the second plays.
    tts.finishNext();
    await waitFor(() => tts.pendingCount() === 1);
    assert.equal(host.getState().voice.live.phase, "speaking");
    assert.equal(host.getState().voice.speaking, true);
    tts.finishNext();
    await waitFor(() => host.getState().voice.live.phase === "listening");
    assert.equal(host.getState().voice.speaking, false);
    assert.equal(host.getState().voice.live.active, true);
    assert.equal(capture.tts.at(-1), false);
    const phaseTrail = sink.events.flatMap((event) =>
      event.type === "voice" && event.event.kind === "phase" ? [event.event.phase] : [],
    );
    assert.deepEqual(phaseTrail, ["starting", "listening", "hearing", "thinking", "speaking", "listening"]);

    host.stopListening();
    assert.equal(host.getState().voice.live.active, false);
    assert.equal(host.getState().voice.live.phase, "off");
    assert.equal(host.getState().voice.listening, false);
    assert.ok(capture.stops() >= 1);
    assert.ok(
      sink.events.some(
        (event) => event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "stopped",
      ),
    );
    const levelsBefore = sink.levels.length;
    host.handleVoiceCaptureEvent({ type: "level", rms: 0.5, peak: 0.5, speaking: true });
    host.handleVoiceCaptureEvent({ type: "speech_start" });
    assert.equal(sink.levels.length, levelsBefore);
    assert.equal(host.getState().voice.live.phase, "off");
  } finally {
    host.dispose();
  }
});

test("host: live voice failure speaks, shows and returns to listening instead of failing silently", async () => {
  const sink = liveEmitSink();
  const capture = fakeLiveCapture();
  const whisper = fakeLiveWhisper({ installed: true, texts: ["merhaba"] });
  const tts = fakeLiveTts({ hold: true });
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    emit: sink.emit,
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream() {
        throw new ProviderError(
          "Provider returned HTTP 503: content safety screening is temporarily unavailable",
          { status: 503 },
        );
      },
    }),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      createWhisper: (options) => {
        whisper.attach(options);
        return whisper.service;
      },
    },
  });
  try {
    configureLiveHost(host);
    assert.deepEqual(host.startListening("button"), { ok: true });
    await waitFor(() => capture.starts.length === 1);
    host.handleVoiceCaptureEvent({ type: "started" });
    await waitFor(() => host.getState().voice.live.phase === "listening");

    host.handleVoiceCaptureEvent({ type: "speech_start" });
    await waitFor(() => host.getState().voice.live.phase === "hearing");
    host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 1200, reason: "silence" });

    await waitFor(() => sink.events.some((event) => event.type === "finished"));
    await waitFor(() => tts.spoken.length === 1);
    const finished = sink.events.find((event) => event.type === "finished");
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /HTTP 503/);

    const reply = sink.events.find((event) => event.type === "voice" && event.event.kind === "reply");
    assert.ok(reply && reply.type === "voice" && reply.event.kind === "reply");
    assert.match(reply.event.text, /ekran görüntüsünü şu anda kabul etmiyor/);
    assert.equal(tts.spoken[0], reply.event.text);
    await waitFor(() => host.getState().voice.live.phase === "speaking");
    tts.finishNext();
    await waitFor(() => host.getState().voice.live.phase === "listening");
    assert.equal(host.getState().agent.running, false);
    assert.equal(host.getState().voice.live.active, true);
  } finally {
    host.dispose();
  }
});

test("host: live voice drops Whisper noise/hallucination captions instead of running them", async () => {
  const sink = liveEmitSink();
  const capture = fakeLiveCapture();
  const whisper = fakeLiveWhisper({ installed: true, texts: ["[BLANK_AUDIO]"] });
  const tts = fakeLiveTts({ hold: false });
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    emit: sink.emit,
    providerFactory: scriptedFactory('{"action":"done","message":"Tamam"}\n'),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      createWhisper: (options) => {
        whisper.attach(options);
        return whisper.service;
      },
    },
  });
  try {
    configureLiveHost(host);
    assert.deepEqual(host.startListening("button"), { ok: true });
    await waitFor(() => capture.starts.length === 1);
    host.handleVoiceCaptureEvent({ type: "started" });
    await waitFor(() => host.getState().voice.live.phase === "listening");

    host.handleVoiceCaptureEvent({ type: "speech_start" });
    await waitFor(() => host.getState().voice.live.phase === "hearing");
    host.handleVoiceCaptureEvent({ type: "partial", wavBase64: LIVE_WAV, durationMs: 300 });
    await waitFor(() => whisper.transcribeCalls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(host.getState().voice.live.partial, undefined);
    assert.equal(sink.events.some((event) => event.type === "voice" && event.event.kind === "partial"), false);

    host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 1200, reason: "silence" });
    await waitFor(() => whisper.transcribeCalls.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sink.events.some((event) => event.type === "run_started"), false);
    assert.equal(sink.events.some((event) => event.type === "voice" && event.event.kind === "transcript"), false);
    assert.equal(host.getState().voice.live.phase, "listening");

    whisper.setText("merhaba");
    host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 1200, reason: "silence" });
    await waitFor(() => sink.events.some((event) => event.type === "run_started"));
    const started = sink.events.find((event) => event.type === "run_started");
    assert.ok(started && started.type === "run_started");
    assert.equal(started.task, "merhaba");
    await waitFor(() => sink.events.some((event) => event.type === "finished"));
    await waitFor(() => tts.spoken.length === 1);
    tts.finishNext();
    await waitFor(() => host.getState().voice.live.phase === "listening");
  } finally {
    host.dispose();
  }
});

test("host: global mic toggle starts listening when idle, toggles mute in live and stops one-shot listening", async () => {
  // Live path: toggle opens a session, then mutes/unmutes without closing it.
  {
    const sink = liveEmitSink();
    const capture = fakeLiveCapture();
    const whisper = fakeLiveWhisper({ installed: true, texts: [] });
    const tts = fakeLiveTts({ hold: false });
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      providerFactory: scriptedFactory('{"action":"done","message":"Tamam"}\n'),
      voice: {
        createTts: () => tts.engine,
        createCapture: () => capture.controller,
        createWhisper: (options) => {
          whisper.attach(options);
          return whisper.service;
        },
      },
    });
    try {
      configureLiveHost(host);
      assert.deepEqual(host.toggleMicrophone("hotkey"), { ok: true });
      await waitFor(() => capture.starts.length === 1);
      host.handleVoiceCaptureEvent({ type: "started" });
      await waitFor(() => host.getState().voice.live.phase === "listening");
      assert.deepEqual(host.toggleMicrophone("hotkey"), { ok: true });
      assert.equal(host.getState().voice.live.active, true);
      assert.equal(host.getState().voice.live.muted, true);
      assert.deepEqual(capture.mutes, [true]);
      assert.deepEqual(host.toggleMicrophone("hotkey"), { ok: true });
      assert.equal(host.getState().voice.live.muted, false);
      assert.deepEqual(capture.mutes, [true, false]);
      host.stopListening();
      assert.equal(host.getState().voice.live.active, false);

      host.updateConfig({ voice: { liveMode: false, stt: "off" } });
      const off = host.toggleMicrophone("hotkey");
      assert.equal(off.ok, false);
      assert.equal(off.ok === false && off.code, "stt_off");
    } finally {
      host.dispose();
    }
  }

  // One-shot legacy path: the same shortcut stops an active listen.
  {
    let stopCalls = 0;
    const stt: SttEngine = {
      backend: "fake-stt",
      listen: () =>
        new Promise(() => {
          // Stays pending until the engine is stopped or disposed.
        }),
      async stop() {
        stopCalls++;
      },
      dispose() {
        // No native resources in the fake.
      },
    };
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: () => {},
      providerFactory: scriptedFactory('{"action":"done","message":"Tamam"}\n'),
      voice: { createStt: () => stt },
    });
    try {
      host.updateConfig({ voice: { liveMode: false, stt: "local_whisper" } });
      assert.deepEqual(host.toggleMicrophone("hotkey"), { ok: true });
      assert.equal(host.getState().voice.listening, true);
      assert.deepEqual(host.toggleMicrophone("hotkey"), { ok: true });
      assert.equal(host.getState().voice.listening, false);
      assert.equal(stopCalls, 1);
    } finally {
      host.dispose();
    }
  }
});

test("host: local live mute keeps capture alive, drops audio/partials/utterances and resumes after unmute", async () => {
  const sink = liveEmitSink();
  const capture = fakeLiveCapture();
  const whisper = fakeLiveWhisper({ installed: true, texts: ["merhaba", "merhaba"] });
  const tts = fakeLiveTts({ hold: false });
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    emit: sink.emit,
    providerFactory: scriptedFactory('{"action":"done","message":"Tamam"}\n'),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      createWhisper: (options) => {
        whisper.attach(options);
        return whisper.service;
      },
    },
  });
  try {
    configureLiveHost(host);
    assert.deepEqual(host.startListening("button"), { ok: true });
    await waitFor(() => capture.starts.length === 1);
    host.handleVoiceCaptureEvent({ type: "started" });
    await waitFor(() => host.getState().voice.live.phase === "listening");

    assert.deepEqual(host.setVoiceMuted(true), { ok: true });
    assert.deepEqual(capture.mutes, [true]);
    const muted = host.getState().voice;
    assert.equal(muted.live.active, true);
    assert.equal(muted.live.phase, "listening");
    assert.equal(muted.live.muted, true);
    assert.equal(muted.listening, true);
    assert.ok(capture.stops() === 0);

    const eventsAtMute = sink.events.length;
    const levelsAtMute = sink.levels.length;
    host.handleVoiceCaptureEvent({ type: "level", rms: 0.6, peak: 0.9, speaking: true });
    host.handleVoiceCaptureEvent({ type: "speech_start" });
    host.handleVoiceCaptureEvent({ type: "partial", wavBase64: LIVE_WAV, durationMs: 300 });
    host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 900, reason: "silence" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(capture.stops(), 0);
    assert.equal(whisper.transcribeCalls.length, 0);
    assert.equal(sink.events.length, eventsAtMute);
    assert.equal(sink.levels.length, levelsAtMute);
    assert.equal(host.getState().voice.live.phase, "listening");
    assert.equal(host.getState().voice.live.active, true);
    assert.equal(host.getState().voice.live.muted, true);

    // Unmute resumes the same capture session: VAD, partials and utterances flow again.
    assert.deepEqual(host.setVoiceMuted(false), { ok: true });
    assert.deepEqual(capture.mutes, [true, false]);
    assert.equal(host.getState().voice.live.muted, false);
    host.handleVoiceCaptureEvent({ type: "speech_start" });
    await waitFor(() => host.getState().voice.live.phase === "hearing");
    host.handleVoiceCaptureEvent({ type: "partial", wavBase64: LIVE_WAV, durationMs: 300 });
    await waitFor(() => host.getState().voice.live.partial === "merhaba");
    assert.equal(whisper.transcribeCalls.length, 1);
    assert.ok(
      sink.events.some(
        (event) =>
          event.type === "voice" && event.event.kind === "partial" && event.event.text === "merhaba",
      ),
    );
    whisper.setText("skyfall merhaba");
    host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 900, reason: "silence" });
    await waitFor(() => whisper.transcribeCalls.length === 2);
    assert.equal(capture.stops(), 0);

    host.stopListening();
    assert.equal(host.getState().voice.live.active, false);
    assert.equal(host.getState().voice.live.muted, false);
    assert.ok(capture.stops() >= 1);
  } finally {
    host.dispose();
  }
});

test("host: live voice auto-installs whisper with progress and falls back to legacy STT on setup failure", async () => {
  // Missing whisper triggers install, progress reaches the summary, then capture starts.
  {
    const sink = liveEmitSink();
    const capture = fakeLiveCapture();
    const whisper = fakeLiveWhisper({ installed: false });
    const legacy = fakeLegacyStt("");
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      providerFactory: scriptedFactory('{"action":"done","message":"tamam"}\n'),
      voice: {
        createTts: () => fakeLiveTts().engine,
        createStt: () => legacy.stt,
        createCapture: () => capture.controller,
        createWhisper: (options) => {
          whisper.attach(options);
          return whisper.service;
        },
      },
    });
    try {
      configureLiveHost(host);
      assert.deepEqual(host.startListening("button"), { ok: true });
      assert.equal(whisper.installCalls(), 1);
      await waitFor(() => capture.starts.length === 1);
      whisper.setProgress({
        phase: "downloading",
        step: "model",
        percent: 42,
        receivedBytes: 42,
        totalBytes: 100,
      });
      const state = host.getState().voice;
      assert.equal(state.whisper.phase, "downloading");
      assert.equal(state.whisper.percent, 42);
      assert.equal(state.whisper.receivedBytes, 42);
      assert.equal(state.whisper.installed, true);
      assert.equal(state.live.phase, "starting");
      host.handleVoiceCaptureEvent({ type: "started" });
      await waitFor(() => host.getState().voice.live.phase === "listening");
      assert.equal(whisper.readyCalls(), 1);
      assert.equal(legacy.listenCalls(), 0);
      host.stopListening();
    } finally {
      host.dispose();
    }
  }

  // Install failure falls back to single-shot Windows Speech without "rejected".
  {
    const sink = liveEmitSink();
    const capture = fakeLiveCapture();
    const whisper = fakeLiveWhisper({
      installed: false,
      installError: new VoiceError("whisper_install_failed", "Whisper indirilemedi."),
    });
    const legacy = fakeLegacyStt("merhaba");
    let legacyFactoryCalls = 0;
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      providerFactory: scriptedFactory('{"action":"done","message":"tamam"}\n'),
      voice: {
        createTts: () => fakeLiveTts().engine,
        createStt: () => {
          legacyFactoryCalls++;
          return legacy.stt;
        },
        createCapture: () => capture.controller,
        createWhisper: (options) => {
          whisper.attach(options);
          return whisper.service;
        },
      },
    });
    try {
      configureLiveHost(host);
      assert.deepEqual(host.startListening("button"), { ok: true });
      await waitFor(() => legacy.listenCalls() === 1);
      assert.equal(legacyFactoryCalls, 1);
      assert.equal(capture.starts.length, 0);
      assert.equal(whisper.readyCalls(), 0);
      assert.equal(host.getState().voice.live.active, false);
      assert.equal(host.getState().voice.live.phase, "off");
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" &&
            event.event.kind === "error" &&
            event.event.scope === "stt" &&
            event.event.code === "whisper_install_failed",
        ),
      );
      assert.equal(
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "rejected",
        ),
        false,
      );
      await waitFor(() => sink.events.some((event) => event.type === "run_started"));
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "transcript" && event.event.text === "merhaba",
        ),
      );
      await waitFor(() => sink.events.some((event) => event.type === "finished"));
      await waitFor(() => host.getState().voice.listening === false);
    } finally {
      host.dispose();
    }
  }

  // Server startup failure also falls back to legacy STT.
  {
    const sink = liveEmitSink();
    const capture = fakeLiveCapture();
    const whisper = fakeLiveWhisper({
      installed: true,
      readyError: new VoiceError("whisper_start_failed", "Whisper başlatılamadı."),
    });
    const legacy = fakeLegacyStt("");
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      providerFactory: scriptedFactory('{"action":"done","message":"tamam"}\n'),
      voice: {
        createTts: () => fakeLiveTts().engine,
        createStt: () => legacy.stt,
        createCapture: () => capture.controller,
        createWhisper: (options) => {
          whisper.attach(options);
          return whisper.service;
        },
      },
    });
    try {
      configureLiveHost(host);
      assert.deepEqual(host.startListening("button"), { ok: true });
      await waitFor(() => legacy.listenCalls() === 1);
      assert.equal(capture.starts.length, 0);
      assert.equal(whisper.installCalls(), 0);
      assert.equal(whisper.readyCalls(), 1);
      assert.equal(host.getState().voice.live.active, false);
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" &&
            event.event.kind === "error" &&
            event.event.code === "whisper_start_failed",
        ),
      );
      await waitFor(() => host.getState().voice.listening === false);
    } finally {
      host.dispose();
    }
  }

  // Microphone errors never fall back: the session stops with reason "rejected".
  {
    const sink = liveEmitSink();
    const capture = fakeLiveCapture();
    const whisper = fakeLiveWhisper({ installed: true });
    let sttFactoryCalls = 0;
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      providerFactory: scriptedFactory('{"action":"done","message":"tamam"}\n'),
      voice: {
        createTts: () => fakeLiveTts().engine,
        createStt: () => {
          sttFactoryCalls++;
          return fakeLegacyStt("x").stt;
        },
        createCapture: () => capture.controller,
        createWhisper: (options) => {
          whisper.attach(options);
          return whisper.service;
        },
      },
    });
    try {
      configureLiveHost(host);
      assert.deepEqual(host.startListening("button"), { ok: true });
      await waitFor(() => capture.starts.length === 1);
      host.handleVoiceCaptureEvent({ type: "error", code: "mic_denied", message: "Mikrofon izni reddedildi." });
      await waitFor(() =>
        sink.events.some(
          (event) => event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "rejected",
        ),
      );
      assert.equal(sttFactoryCalls, 0);
      assert.equal(host.getState().voice.live.active, false);
      assert.equal(host.getState().voice.live.phase, "off");
      assert.equal(host.getState().voice.stt.error, "Mikrofon izni reddedildi.");
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "error" && event.event.code === "mic_denied",
        ),
      );

      // An asynchronous capture error after start stops the live session too.
      sink.events.length = 0;
      assert.deepEqual(host.startListening("button"), { ok: true });
      await waitFor(() => capture.starts.length === 2);
      host.handleVoiceCaptureEvent({ type: "started" });
      await waitFor(() => host.getState().voice.live.phase === "listening");
      host.handleVoiceCaptureEvent({ type: "error", code: "mic_busy", message: "Mikrofon meşgul." });
      await waitFor(() => host.getState().voice.live.active === false);
      assert.equal(sttFactoryCalls, 0);
      assert.equal(host.getState().voice.live.phase, "off");
      assert.ok(capture.stops() >= 1);
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "error" && event.event.code === "mic_busy",
        ),
      );
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "rejected",
        ),
      );
    } finally {
      host.dispose();
    }
  }
});

test("host: live voice gates ambient speech behind wake word and honours follow-up window", async () => {
  const sink = liveEmitSink();
  const capture = fakeLiveCapture();
  const whisper = fakeLiveWhisper({ installed: true });
  const tts = fakeLiveTts();
  let clock = 1_000_000;
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    now: () => clock,
    emit: sink.emit,
    providerFactory: scriptedFactory('{"action":"done","message":"tamam"}\n'),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      createWhisper: (options) => {
        whisper.attach(options);
        return whisper.service;
      },
    },
  });
  try {
    configureLiveHost(host, { pushToTalk: false, wakeWord: "skyfall", followUpMs: 5000 });
    assert.deepEqual(host.startListening("button"), { ok: true });
    await waitFor(() => capture.starts.length === 1);
    host.handleVoiceCaptureEvent({ type: "started" });
    await waitFor(() => host.getState().voice.live.phase === "listening");

    const say = (text: string) => {
      whisper.setText(text);
      host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 800, reason: "silence" });
    };
    const waitIdle = async () => {
      await waitFor(
        () =>
          host.getState().voice.live.phase === "listening" &&
          !host.getState().agent.running &&
          !host.getState().voice.speaking,
      );
    };

    await say("hava güzel");
    await waitFor(() =>
      sink.events.some(
        (event) => event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "wake_word",
      ),
    );
    assert.equal(sink.events.some((event) => event.type === "run_started"), false);
    assert.equal(JSON.stringify(sink.events).includes("hava güzel"), false);
    await waitIdle();

    await say("skyfall kaydet");
    await waitFor(() => sink.events.some((event) => event.type === "finished"));
    await waitIdle();
    const wakeTranscript = sink.events.find(
      (event) => event.type === "voice" && event.event.kind === "transcript",
    );
    assert.ok(wakeTranscript && wakeTranscript.type === "voice" && wakeTranscript.event.kind === "transcript");
    assert.equal(wakeTranscript.event.text, "kaydet");
    assert.equal(wakeTranscript.event.wake, true);

    // Follow-up window: a bare command is accepted without the wake word.
    clock += 1000;
    await say("not defterini aç");
    await waitFor(() =>
      sink.events.some((event) => event.type === "run_started" && event.task === "not defterini aç"),
    );
    await waitIdle();

    // A bare follow-up does not extend the window: room speech right after it
    // is dropped even though the original followUpMs has not elapsed.
    clock += 1000;
    await say("odaya söylenen söz");
    await waitFor(
      () =>
        sink.events.filter(
          (event) => event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "wake_word",
        ).length === 2,
    );
    await waitIdle();
    assert.equal(JSON.stringify(sink.events).includes("odaya söylenen söz"), false);

    // A new wake-word command starts a fresh turn.
    await say("skyfall tekrar kaydet");
    await waitFor(() =>
      sink.events.some((event) => event.type === "run_started" && event.task === "tekrar kaydet"),
    );
    await waitIdle();
    const runTasks = sink.events.flatMap((event) => (event.type === "run_started" ? [event.task] : []));
    assert.deepEqual(runTasks, ["kaydet", "not defterini aç", "tekrar kaydet"]);
    const transcripts = sink.events.flatMap((event) =>
      event.type === "voice" && event.event.kind === "transcript" ? [[event.event.text, event.event.wake]] : [],
    );
    assert.deepEqual(transcripts, [
      ["kaydet", true],
      ["not defterini aç", false],
      ["tekrar kaydet", true],
    ]);
  } finally {
    host.dispose();
  }
});

test("host: live voice push-to-talk arms one follow-up window then requires the wake word", async () => {
  const sink = liveEmitSink();
  const capture = fakeLiveCapture();
  const whisper = fakeLiveWhisper({ installed: true });
  const tts = fakeLiveTts();
  let clock = 1_000_000;
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    now: () => clock,
    emit: sink.emit,
    providerFactory: scriptedFactory('{"action":"done","message":"tamam"}\n'),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      createWhisper: (options) => {
        whisper.attach(options);
        return whisper.service;
      },
    },
  });
  try {
    configureLiveHost(host, { pushToTalk: true, wakeWord: "skyfall", followUpMs: 5000 });
    assert.deepEqual(host.startListening("button"), { ok: true });
    await waitFor(() => capture.starts.length === 1);
    host.handleVoiceCaptureEvent({ type: "started" });
    await waitFor(() => host.getState().voice.live.phase === "listening");

    const say = (text: string) => {
      whisper.setText(text);
      host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 800, reason: "silence" });
    };
    const waitIdle = async () => {
      await waitFor(
        () =>
          host.getState().voice.live.phase === "listening" &&
          !host.getState().agent.running &&
          !host.getState().voice.speaking,
      );
    };
    const droppedCount = () =>
      sink.events.filter(
        (event) =>
          event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "wake_word",
      ).length;

    // Starting the session arms the push-to-talk window: a bare command works.
    await say("ilk komut");
    await waitFor(() =>
      sink.events.some((event) => event.type === "run_started" && event.task === "ilk komut"),
    );
    await waitIdle();

    // The first accepted command consumes the window; room speech is dropped
    // even before the original window would have expired.
    clock += 1000;
    await say("odadaki konuşma");
    await waitFor(() => droppedCount() === 1);
    await waitIdle();
    assert.equal(JSON.stringify(sink.events).includes("odadaki konuşma"), false);

    // A wake-word command works, but with push-to-talk on it opens no
    // wake-free follow-up window.
    await say("skyfall ikinci komut");
    await waitFor(() =>
      sink.events.some((event) => event.type === "run_started" && event.task === "ikinci komut"),
    );
    await waitIdle();
    clock += 1000;
    await say("takip komutu");
    await waitFor(() => droppedCount() === 2);
    await waitIdle();
    assert.equal(JSON.stringify(sink.events).includes("takip komutu"), false);

    // Muting and unmuting re-arms one fresh activation window.
    assert.deepEqual(host.setVoiceMuted(true), { ok: true });
    assert.deepEqual(host.setVoiceMuted(false), { ok: true });
    await say("yeni komut");
    await waitFor(() =>
      sink.events.some((event) => event.type === "run_started" && event.task === "yeni komut"),
    );
    await waitIdle();

    // After that command the window is closed again: room chatter is dropped.
    clock += 6000;
    await say("başka oda sohbeti");
    await waitFor(() => droppedCount() === 3);
    await waitIdle();
    assert.equal(JSON.stringify(sink.events).includes("başka oda sohbeti"), false);

    const runTasks = sink.events.flatMap((event) => (event.type === "run_started" ? [event.task] : []));
    assert.deepEqual(runTasks, ["ilk komut", "ikinci komut", "yeni komut"]);
    const transcripts = sink.events.flatMap((event) =>
      event.type === "voice" && event.event.kind === "transcript" ? [[event.event.text, event.event.wake]] : [],
    );
    assert.deepEqual(transcripts, [
      ["ilk komut", false],
      ["ikinci komut", true],
      ["yeni komut", false],
    ]);
  } finally {
    host.dispose();
  }
});

test("host: live voice barge-in stops TTS and cancels an active run; barge-in off ignores speech during output", async () => {
  // Barge-in enabled: room speech during a run or reply is ignored; only a
  // wake-word command interrupts.
  {
    const sink = liveEmitSink();
    const capture = fakeLiveCapture();
    const whisper = fakeLiveWhisper({ installed: true });
    const tts = fakeLiveTts({ hold: true });
    let prompts = 0;
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      providerFactory: (input) => ({
        id: input.id,
        model: input.profile.model,
        supportsVision: input.profile.vision,
        async *stream(prompt) {
          prompts++;
          if (prompts === 1) {
            await new Promise<void>((resolve) => {
              if (prompt.signal?.aborted) resolve();
              else prompt.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            return;
          }
          if (prompts === 2) {
            yield '{"action":"done","message":"ikinci tamam"}\n';
            return;
          }
          yield '{"action":"done","message":"üçüncü tamam"}\n';
        },
      }),
      voice: {
        createTts: () => tts.engine,
        createCapture: () => capture.controller,
        createWhisper: (options) => {
          whisper.attach(options);
          return whisper.service;
        },
      },
    });
    try {
      configureLiveHost(host, { bargeIn: true });
      assert.deepEqual(host.startListening("button"), { ok: true });
      await waitFor(() => capture.starts.length === 1);
      host.handleVoiceCaptureEvent({ type: "started" });
      await waitFor(() => host.getState().voice.live.phase === "listening");

      whisper.setText("ilk görev");
      host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 900, reason: "silence" });
      await waitFor(() => host.getState().agent.running === true);
      await waitFor(() =>
        sink.events.some((event) => event.type === "run_started" && event.task === "ilk görev"),
      );

      // Room chatter during a running task neither cancels it nor changes phase.
      host.handleVoiceCaptureEvent({ type: "speech_start" });
      whisper.setText("odadaki sohbet");
      host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 700, reason: "silence" });
      await waitFor(() =>
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "wake_word",
        ),
      );
      assert.equal(host.getState().voice.live.phase, "thinking");
      assert.equal(host.getState().agent.running, true);
      assert.equal(prompts, 1);
      assert.equal(
        sink.events.some((event) => event.type === "voice" && event.event.kind === "barge_in"),
        false,
      );
      assert.equal(JSON.stringify(sink.events).includes("odadaki sohbet"), false);

      // Speaking over a running task only interrupts with a wake-word command.
      whisper.setText("skyfall ikinci görev");
      host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 900, reason: "silence" });
      await waitFor(() =>
        sink.events.some((event) => event.type === "run_started" && event.task === "ikinci görev"),
      );
      await waitFor(() => sink.events.some((event) => event.type === "finished" && event.status === "aborted"));
      await waitFor(() =>
        sink.events.some((event) => event.type === "voice" && event.event.kind === "barge_in"),
      );
      await waitFor(() => tts.spoken.includes("ikinci tamam"));
      await waitFor(() => host.getState().voice.live.phase === "speaking");
      assert.equal(host.getState().voice.speaking, true);
      assert.equal(tts.pendingCount() >= 1, true);
      const bargeAfterRun = sink.events.filter(
        (event) => event.type === "voice" && event.event.kind === "barge_in",
      );
      assert.equal(bargeAfterRun.length, 1);

      // Room chatter while TTS plays does not stop the reply.
      const spokenBefore = tts.spoken.length;
      host.handleVoiceCaptureEvent({ type: "speech_start" });
      whisper.setText("yine oda");
      host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 700, reason: "silence" });
      await waitFor(
        () =>
          sink.events.filter(
            (event) =>
              event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "wake_word",
          ).length === 2,
      );
      assert.equal(host.getState().voice.live.phase, "speaking");
      assert.equal(host.getState().voice.speaking, true);
      assert.equal(tts.stops(), 0);
      assert.equal(tts.spoken.length, spokenBefore);
      assert.equal(JSON.stringify(sink.events).includes("yine oda"), false);

      // A wake-word command over TTS stops the speech and runs the fresh turn.
      whisper.setText("skyfall dur");
      host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 900, reason: "silence" });
      await waitFor(() => tts.stops() >= 1);
      await waitFor(() =>
        sink.events.some((event) => event.type === "run_started" && event.task === "dur"),
      );
      const bargeEvents = sink.events.filter(
        (event) => event.type === "voice" && event.event.kind === "barge_in",
      );
      assert.equal(bargeEvents.length, 2);
      await waitFor(() => tts.spoken.includes("üçüncü tamam"));
      await waitFor(() => host.getState().voice.live.phase === "speaking");
      assert.equal(host.getState().voice.speaking, true);
      tts.finishNext();
      await waitFor(() => host.getState().voice.live.phase === "listening");
      assert.equal(capture.tts.at(-1), false);
      await waitFor(() => host.getState().agent.running === false);
    } finally {
      host.dispose();
    }
  }

  // Barge-in disabled: speech and utterances during output are ignored.
  {
    const sink = liveEmitSink();
    const capture = fakeLiveCapture();
    const whisper = fakeLiveWhisper({ installed: true, texts: ["merhaba"] });
    const tts = fakeLiveTts({ hold: true });
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      providerFactory: scriptedFactory('{"action":"say","text":"bekle"}\n{"action":"done","message":"bitti"}\n'),
      voice: {
        createTts: () => tts.engine,
        createCapture: () => capture.controller,
        createWhisper: (options) => {
          whisper.attach(options);
          return whisper.service;
        },
      },
    });
    try {
      configureLiveHost(host, { bargeIn: false });
      assert.deepEqual(host.startListening("button"), { ok: true });
      await waitFor(() => capture.starts.length === 1);
      assert.equal(capture.starts[0]?.bargeIn, false);
      host.handleVoiceCaptureEvent({ type: "started" });
      await waitFor(() => host.getState().voice.live.phase === "listening");

      host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 900, reason: "silence" });
      await waitFor(() => tts.spoken.includes("bekle"));
      await waitFor(() => sink.events.some((event) => event.type === "finished"));
      await waitFor(() => tts.spoken.includes("bitti"));
      assert.equal(tts.pendingCount(), 2);
      await waitFor(() => host.getState().voice.live.phase === "speaking");
      const transcribeBefore = whisper.transcribeCalls.length;

      host.handleVoiceCaptureEvent({ type: "speech_start" });
      host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: LIVE_WAV, durationMs: 500, reason: "silence" });
      host.handleVoiceCaptureEvent({ type: "partial", wavBase64: LIVE_WAV, durationMs: 200 });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(whisper.transcribeCalls.length, transcribeBefore);
      assert.equal(host.getState().voice.live.phase, "speaking");
      assert.equal(tts.stops(), 0);
      assert.equal(
        sink.events.some((event) => event.type === "voice" && event.event.kind === "barge_in"),
        false,
      );
      assert.equal(capture.tts.includes(true), true);

      tts.finishNext();
      tts.finishNext();
      await waitFor(() => host.getState().voice.live.phase === "listening");
      assert.equal(host.getState().voice.speaking, false);
      assert.equal(capture.tts.at(-1), false);

      // After output ends, speech_start moves to hearing with no barge-in side effects.
      host.handleVoiceCaptureEvent({ type: "speech_start" });
      await waitFor(() => host.getState().voice.live.phase === "hearing");
      assert.equal(tts.stops(), 0);
      assert.equal(
        sink.events.some((event) => event.type === "voice" && event.event.kind === "barge_in"),
        false,
      );
      assert.equal(capture.tts.at(-1), false);
    } finally {
      host.dispose();
    }
  }
});

test("host: live voice summary, config updates, manual whisper install and disposal", async () => {
  const sink = liveEmitSink();
  const capture = fakeLiveCapture();
  const whisper = fakeLiveWhisper({ installed: false });
  const tts = fakeLiveTts();
  const legacy = fakeLegacyStt("");
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    emit: sink.emit,
    providerFactory: scriptedFactory('{"action":"done","message":"tamam"}\n'),
    voice: {
      createTts: () => tts.engine,
      createStt: () => legacy.stt,
      createCapture: () => capture.controller,
      createWhisper: (options) => {
        whisper.attach(options);
        return whisper.service;
      },
    },
  });

  const initial = host.getState().voice;
  assert.equal(initial.liveMode, true);
  assert.equal(initial.bargeIn, true);
  assert.equal(initial.effects, true);
  assert.equal(initial.ttsVoice, "");
  assert.equal(initial.live.available, true);
  assert.equal(initial.live.active, false);
  assert.equal(initial.whisper.installed, false);
  assert.equal(initial.whisper.model, "base");
  assert.equal(initial.whisper.engine, "whisper.cpp");

  configureLiveHost(host, {
    pushToTalk: true,
    bargeIn: true,
    effects: false,
    livePartials: false,
    silenceMs: 600,
    ttsVoice: "Microsoft Zira Desktop",
    followUpMs: 3000,
  });
  const tuned = host.getState().voice;
  assert.equal(tuned.ttsVoice, "Microsoft Zira Desktop");
  assert.equal(tuned.effects, false);
  assert.equal(tuned.bargeIn, true);

  // Manual install works before live start and reports through the summary.
  assert.deepEqual(await host.listTtsVoices(), []);
  assert.deepEqual(await host.installWhisper(), { ok: true });
  assert.equal(whisper.installCalls(), 1);
  const installedState = host.getState().voice;
  assert.equal(installedState.whisper.installed, true);
  assert.equal(installedState.whisper.model, "base");

  assert.deepEqual(host.startListening("button"), { ok: true });
  await waitFor(() => capture.starts.length === 1);
  assert.deepEqual(capture.starts[0], {
    silenceMs: 600,
    minSpeechMs: 250,
    maxUtteranceMs: 15000,
    partials: false,
    partialIntervalMs: 300,
    bargeIn: true,
    effects: false,
  });
  host.handleVoiceCaptureEvent({ type: "started" });
  await waitFor(() => host.getState().voice.live.phase === "listening");

  // Live timing changes are pushed into the running capture without stopping.
  let updated = host.updateConfig({
    voice: {
      silenceMs: 700,
      effects: true,
      bargeIn: false,
      livePartials: true,
      maxUtteranceMs: 20000,
      minSpeechMs: 300,
    },
  });
  assert.equal(updated.ok, true);
  assert.equal(capture.updates.length, 1);
  assert.deepEqual(capture.updates[0], {
    silenceMs: 700,
    minSpeechMs: 300,
    maxUtteranceMs: 20000,
    partials: true,
    partialIntervalMs: 300,
    bargeIn: false,
    effects: true,
  });
  assert.equal(host.getState().voice.live.active, true);
  assert.equal(host.getState().voice.bargeIn, false);
  assert.equal(host.getState().voice.effects, true);

  // Whisper thread changes reconfigure the local service.
  updated = host.updateConfig({ voice: { whisperThreads: 8 } });
  assert.equal(updated.ok, true);
  await waitFor(() => whisper.configureCalls.length === 1);
  assert.deepEqual(whisper.configureCalls[0], { threads: 8 });

  // Turning live mode off stops the live session and returns to legacy STT.
  updated = host.updateConfig({ voice: { liveMode: false } });
  assert.equal(updated.ok, true);
  await waitFor(() => host.getState().voice.live.active === false);
  assert.ok(capture.stops() >= 1);
  assert.equal(host.getState().voice.live.phase, "off");
  assert.equal(host.getState().voice.live.available, false);
  assert.equal(host.getState().voice.liveMode, false);
  assert.ok(
    sink.events.some(
      (event) => event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "stopped",
    ),
  );
  assert.deepEqual(host.startListening("button"), { ok: true });
  await waitFor(() => legacy.listenCalls() === 1);
  assert.equal(capture.starts.length, 1);
  assert.equal(host.getState().voice.live.active, false);
  await waitFor(() => host.getState().voice.listening === false);

  // Disposing stops capture and disposes the whisper service.
  updated = host.updateConfig({ voice: { liveMode: true } });
  assert.equal(updated.ok, true);
  assert.deepEqual(host.startListening("button"), { ok: true });
  await waitFor(() => capture.starts.length === 2);
  host.handleVoiceCaptureEvent({ type: "started" });
  await waitFor(() => host.getState().voice.live.phase === "listening");
  host.dispose();
  assert.ok(capture.stops() >= 2);
  assert.ok(whisper.disposeCalls() >= 1);
  const afterDispose = host.getState().voice;
  assert.equal(afterDispose.live.active, false);
  assert.equal(afterDispose.live.phase, "off");
  assert.deepEqual(host.startListening("button"), {
    ok: false,
    code: "disposed",
    message: "Skyfall kapanıyor.",
  });
  assert.equal((await host.installWhisper()).ok, false);
  assert.deepEqual(await host.listTtsVoices(), []);
});

test("host: calibrateClick refuses missing, dry-run, invalid, outside-display and busy states", async () => {
  {
    const host = new AgentHost({ configPath: testConfigPath(), helper: null });
    const result = await host.calibrateClick({ x: 100, y: 100 });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "helper_not_running");
    host.dispose();
  }
  {
    const fake = fakeHelper({ pointer: {} });
    const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
    const beforeStart = await host.calibrateClick({ x: 100, y: 100 });
    assert.equal(beforeStart.ok, false);
    assert.equal(beforeStart.ok === false && beforeStart.code, "helper_not_running");
    await host.start();
    for (const bad of [
      { x: "100", y: 100 },
      { x: Number.NaN, y: 100 },
      { x: 100, y: Number.POSITIVE_INFINITY },
      null,
      undefined,
      "100,100",
    ]) {
      const result = await host.calibrateClick(bad);
      assert.equal(result.ok, false, JSON.stringify(bad));
      assert.equal(result.ok === false && result.code, "invalid_target", JSON.stringify(bad));
    }
    const outsideRight = await host.calibrateClick({ x: 1920, y: 100 });
    assert.equal(outsideRight.ok, false);
    assert.equal(outsideRight.ok === false && outsideRight.code, "outside_display");
    const outsideTop = await host.calibrateClick({ x: 100, y: -1 });
    assert.equal(outsideTop.ok, false);
    assert.equal(outsideTop.ok === false && outsideTop.code, "outside_display");
    assert.deepEqual(fake.pointerMoves(), []);
    assert.deepEqual(fake.pointerClicks(), []);
    host.dispose();
  }
  {
    const fake = fakeHelper({ dryRun: true, pointer: {} });
    const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
    await host.start();
    const result = await host.calibrateClick({ x: 100, y: 100 });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "dry_run");
    assert.deepEqual(fake.pointerMoves(), []);
    assert.deepEqual(fake.pointerClicks(), []);
    host.dispose();
  }
  {
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const fake = fakeHelper({ pointer: {}, cursor: { pressing: () => false } });
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: fake.helper,
      providerFactory: (input) => ({
        id: input.id,
        model: input.profile.model,
        supportsVision: input.profile.vision,
        async *stream() {
          await turnGate;
          yield '{"action":"done"}\n';
        },
      }),
    });
    await host.start();
    host.updateConfig({
      agent: { mode: "drive" },
      privacy: { providerConsent: { "opencode-zen": true } },
    });
    await host.setApiKey("opencode-zen", "sk-test-key");
    assert.deepEqual(host.run("bekle"), { accepted: true });
    await waitFor(() => host.getState().agent.running === true);
    const result = await host.calibrateClick({ x: 100, y: 100 });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "busy");
    assert.deepEqual(fake.pointerClicks(), []);
    releaseTurn();
    await waitFor(() => host.getState().agent.running === false);
    host.dispose();
  }
});

test("host: calibrateClick applies the saved correction and reports the real landing pixel", async () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1080 };
  const fake = fakeHelper({ pointer: { primary } });
  const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
  await host.start();
  const correction = {
    enabled: true,
    scaleX: 1.02,
    scaleY: 0.99,
    offsetX: 6,
    offsetY: -4,
    screenWidth: 1920,
    screenHeight: 1080,
  };
  const updated = host.updateConfig({
    mouse: {
      smoothMove: false,
      restoreCursor: false,
      guardUserDrag: false,
      calibration: correction,
    },
  });
  assert.equal(updated.ok, true);
  const result = await host.calibrateClick({ x: 1200.4, y: 700.6 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const expected = { x: 1200, y: 701 };
  const target = pixelToNormalized(expected, primary);
  const expectedInput = applyPointerCorrection(target, primary, correction);
  const expectedLanding = normalizedToPixel(expectedInput, primary);
  assert.deepEqual(result.expected, expected);
  assert.deepEqual(result.primary, primary);
  assert.ok(Math.abs(result.target.x - target.x) < 1e-9);
  assert.ok(Math.abs(result.target.y - target.y) < 1e-9);
  assert.ok(Math.abs(result.input.x - expectedInput.x) < 1e-9);
  assert.ok(Math.abs(result.input.y - expectedInput.y) < 1e-9);
  assert.notDeepEqual(result.input, result.target);
  assert.deepEqual(result.cursor, expectedLanding);
  assert.deepEqual(fake.pointerMoves().at(-1), expectedLanding);
  assert.deepEqual(fake.pointerClicks(), [{ button: "left", op: "click" }]);
  host.dispose();
});

test("host: calibrateClick requires the helper to confirm the Skyfall window is foreground", async () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1080 };
  {
    const fake = fakeHelper({ pointer: { primary, focusRefused: true } });
    const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
    await host.start();
    host.updateConfig({ mouse: { smoothMove: false, restoreCursor: false, guardUserDrag: false } });
    const refused = await host.calibrateClick({ x: 1000, y: 600, windowHandle: "0x1A2B" });
    assert.equal(refused.ok, false);
    assert.equal(refused.ok === false && refused.code, "not_focused");
    assert.equal(fake.focusCalls(), 1);
    assert.deepEqual(fake.pointerMoves(), []);
    assert.deepEqual(fake.pointerClicks(), []);
    host.dispose();
  }
  {
    const fake = fakeHelper({ pointer: { primary } });
    const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
    await host.start();
    host.updateConfig({ mouse: { smoothMove: false, restoreCursor: false, guardUserDrag: false } });
    const ok = await host.calibrateClick({ x: 1000, y: 600, windowHandle: "0x1A2B" });
    assert.equal(ok.ok, true);
    assert.equal(fake.focusCalls(), 1);
    assert.deepEqual(fake.pointerClicks(), [{ button: "left", op: "click" }]);
    // A malformed handle is never forwarded to the helper.
    const noFocus = await host.calibrateClick({ x: 1000, y: 600, windowHandle: "not-a-handle" });
    assert.equal(noFocus.ok, true);
    assert.equal(fake.focusCalls(), 1);
    host.dispose();
  }
});

test("host: calibrateClick ignores a saved correction measured on another resolution", async () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1080 };
  const fake = fakeHelper({ pointer: { primary } });
  const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
  await host.start();
  const updated = host.updateConfig({
    mouse: {
      smoothMove: false,
      restoreCursor: false,
      guardUserDrag: false,
      calibration: {
        enabled: true,
        scaleX: 1.05,
        scaleY: 1.05,
        offsetX: 20,
        offsetY: -20,
        screenWidth: 1280,
        screenHeight: 720,
      },
    },
  });
  assert.equal(updated.ok, true);
  const result = await host.calibrateClick({ x: 960, y: 540 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.input, result.target);
  assert.deepEqual(result.cursor, { x: 960, y: 540 });
  host.dispose();
});

test("host: real-mode runs hold the helper mouse lock and release it on finish", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const events: AgentEventView[] = [];
  let lockAtStreamStart = 0;
  let lockedAtStreamStart = false;
  let hostRef: AgentHost | null = null;
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream() {
        lockAtStreamStart = fake.lockCalls();
        lockedAtStreamStart = hostRef!.getState().helper.pointerLocked === true;
        yield '{"action":"done","message":"ok"}\n';
      },
    }),
  });
  hostRef = host;
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.equal(host.getState().helper.pointerLocked, false);

  assert.deepEqual(host.run("test"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  // The lock was already active before the session requested its first model output.
  assert.equal(lockAtStreamStart, 1);
  assert.equal(lockedAtStreamStart, true);
  await waitFor(() => fake.unlockCalls() === 1 && host.getState().agent.running === false);
  assert.equal(host.getState().helper.pointerLocked, false);
  assert.deepEqual(fake.lockEvents(), ["lock", "unlock"]);
  host.dispose();
});

test("host: mouse lock is skipped for dry-run modes, dry-run helpers and legacy helpers", async () => {
  const runOnce = async (mode: "dry_run" | "guide" | "drive", helperOptions: FakeHelperOptions) => {
    const fake = fakeHelper({ pointer: {}, ...helperOptions });
    const events: AgentEventView[] = [];
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: fake.helper,
      emit: (channel, payload) => {
        if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      },
      providerFactory: scriptedFactory('{"action":"done","message":"ok"}\n'),
    });
    await host.start();
    host.updateConfig({
      agent: { mode },
      privacy: { providerConsent: { "opencode-zen": true } },
    });
    await host.setApiKey("opencode-zen", "sk-test-key");
    assert.deepEqual(host.run("test"), { accepted: true });
    await waitFor(() => events.some((event) => event.type === "finished"));
    const finished = events.find((event) => event.type === "finished");
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "done");
    await waitFor(() => host.getState().agent.running === false);
    const outcome = {
      lockCalls: fake.lockCalls(),
      unlockCalls: fake.unlockCalls(),
      lockEvents: fake.lockEvents(),
      pointerLocked: host.getState().helper.pointerLocked,
    };
    host.dispose();
    return outcome;
  };
  const cases: Array<["dry_run" | "guide" | "drive", FakeHelperOptions]> = [
    ["dry_run", { pointerLock: true }],
    ["guide", { pointerLock: true }],
    ["drive", { pointerLock: true, dryRun: true }],
    ["drive", {}],
  ];
  for (const [mode, helperOptions] of cases) {
    const outcome = await runOnce(mode, helperOptions);
    const label = `${mode} ${JSON.stringify(helperOptions)}`;
    assert.equal(outcome.lockCalls, 0, label);
    assert.equal(outcome.unlockCalls, 0, label);
    assert.deepEqual(outcome.lockEvents, [], label);
    assert.notEqual(outcome.pointerLocked, true, label);
  }
});

test("host: eligible runs fail without starting when the helper mouse lock is refused", async () => {
  const fake = fakeHelper({
    pointer: {},
    pointerLock: true,
    pointerLockError: "mouse_hook_unavailable",
  });
  const events: AgentEventView[] = [];
  let providerReached = false;
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream() {
        providerReached = true;
        yield '{"action":"done","message":"ok"}\n';
      },
    }),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  events.length = 0;

  assert.deepEqual(host.run("test"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "failed");
  assert.equal(finished.executed, 0);
  assert.match(finished.error ?? "", /Fare kilidi etkinleştirilemedi/);
  assert.equal(providerReached, false);
  await waitFor(() => host.getState().agent.running === false);
  assert.equal(host.getState().helper.pointerLocked, false);
  assert.deepEqual(fake.lockEvents(), ["lock-failed"]);
  assert.equal(fake.unlockCalls(), 0);
  host.dispose();
});

test("host: approval wait hands the mouse back and re-acquires the lock before continuing", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory('{"action":"launch_app","name":"notepad"}\n{"action":"done","message":"ok"}\n'),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  events.length = 0;

  assert.deepEqual(host.run("open notepad"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "approval_request"));
  await waitFor(() => fake.unlockCalls() === 1);
  assert.deepEqual(fake.lockEvents(), ["lock", "unlock"]);
  assert.equal(host.getState().helper.pointerLocked, false);
  assert.equal(host.getState().agent.running, true);
  const request = events.find((event) => event.type === "approval_request");
  assert.ok(request && request.type === "approval_request");

  host.approve(request.requestId, true);
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  const resolved = events.find((event) => event.type === "approval_resolved");
  assert.ok(resolved && resolved.type === "approval_resolved");
  assert.equal(resolved.approved, true);
  assert.equal(resolved.reason, "user");
  await waitFor(() => fake.unlockCalls() === 2 && host.getState().agent.running === false);
  assert.deepEqual(fake.lockEvents(), ["lock", "unlock", "lock", "unlock"]);
  assert.equal(fake.lockCalls(), 2);
  assert.equal(host.getState().helper.pointerLocked, false);
  host.dispose();
});

test("host: single Esc releases the mouse lock without stopping the run; the next run locks again", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const events: AgentEventView[] = [];
  let releaseFirstTurn!: () => void;
  const firstTurnGate = new Promise<void>((resolve) => {
    releaseFirstTurn = resolve;
  });
  let turns = 0;
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream() {
        turns++;
        if (turns === 1) await firstTurnGate;
        yield '{"action":"done","message":"ok"}\n';
      },
    }),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  events.length = 0;

  assert.deepEqual(host.run("first"), { accepted: true });
  await waitFor(() => fake.lockCalls() === 1 && host.getState().helper.pointerLocked === true);
  fake.fire({ type: "pointer_unlock", ts: 555 });
  assert.equal(host.getState().helper.pointerLocked, false);
  assert.equal(host.getState().agent.running, true);
  // The helper already released the OS lock; the host must not re-lock or
  // send a redundant unlock for the rest of this run.
  assert.deepEqual(fake.lockEvents(), ["lock"]);
  releaseFirstTurn();
  await waitFor(() => events.some((event) => event.type === "finished"));
  const firstFinished = events.find((event) => event.type === "finished");
  assert.ok(firstFinished && firstFinished.type === "finished");
  assert.equal(firstFinished.status, "done");
  await waitFor(() => host.getState().agent.running === false);
  assert.deepEqual(fake.lockEvents(), ["lock"]);
  assert.equal(host.getState().helper.pointerLocked, false);

  // A new run starts fresh and takes the mouse lock again.
  events.length = 0;
  assert.deepEqual(host.run("second"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  await waitFor(() => fake.unlockCalls() === 1 && host.getState().agent.running === false);
  assert.deepEqual(fake.lockEvents(), ["lock", "lock", "unlock"]);
  host.dispose();
});

test("host: an approval after a manual Esc unlock continues without re-locking", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory('{"action":"launch_app","name":"notepad"}\n{"action":"done","message":"ok"}\n'),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  events.length = 0;

  assert.deepEqual(host.run("open notepad"), { accepted: true });
  await waitFor(() => fake.lockCalls() === 1 && host.getState().helper.pointerLocked === true);
  fake.fire({ type: "pointer_unlock", ts: 777 });
  await waitFor(() => events.some((event) => event.type === "approval_request"));
  const request = events.find((event) => event.type === "approval_request");
  assert.ok(request && request.type === "approval_request");
  assert.equal(host.getState().helper.pointerLocked, false);
  host.approve(request.requestId, true);
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  assert.ok(finished.executed >= 1);
  const resolved = events.find((event) => event.type === "approval_resolved");
  assert.ok(resolved && resolved.type === "approval_resolved");
  assert.equal(resolved.approved, true);
  assert.equal(resolved.reason, "user");
  await waitFor(() => host.getState().agent.running === false);
  assert.deepEqual(fake.lockEvents(), ["lock"]);
  assert.equal(fake.lockCalls(), 1);
  assert.equal(host.getState().helper.pointerLocked, false);
  host.dispose();
});

test("host: Esc twice (pointer_unlock then kill_switch) stops the run", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const events: AgentEventView[] = [];
  const killEvents: unknown[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      if (channel === "skyfall:kill-switch") killEvents.push(payload);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream(prompt) {
        yield '{"action":"wait","ms":5}\n';
        await new Promise<void>((resolve) => {
          if (prompt.signal?.aborted) resolve();
          else prompt.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    }),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  events.length = 0;

  assert.deepEqual(host.run("wait forever"), { accepted: true });
  await waitFor(() => fake.lockCalls() === 1 && host.getState().helper.pointerLocked === true);
  fake.fire({ type: "pointer_unlock", ts: 1000 });
  assert.equal(host.getState().helper.pointerLocked, false);
  assert.equal(host.getState().agent.running, true);
  fake.fire({ type: "kill_switch", ts: 1200 });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "aborted");
  assert.deepEqual(killEvents, [{ ts: 1200 }]);
  await waitFor(() => host.getState().agent.running === false);
  assert.equal(host.getState().helper.pointerLocked, false);
  assert.equal(host.getState().killSwitch.armed, false);
  // The first Esc already released the helper lock; no second unlock or re-lock.
  assert.deepEqual(fake.lockEvents(), ["lock"]);
  host.dispose();
});

test("host: cancelling a run during an approval wait leaves the mouse unlocked", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory('{"action":"launch_app","name":"notepad"}\n{"action":"done","message":"ok"}\n'),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  events.length = 0;

  assert.deepEqual(host.run("open notepad"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "approval_request"));
  await waitFor(() => fake.unlockCalls() === 1);
  host.cancel();
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "aborted");
  await waitFor(() => host.getState().agent.running === false);
  const resolved = events.find((event) => event.type === "approval_resolved");
  assert.ok(resolved && resolved.type === "approval_resolved");
  assert.equal(resolved.approved, false);
  assert.equal(resolved.reason, "cancelled");
  // No re-lock after cancel and no second unlock request.
  assert.deepEqual(fake.lockEvents(), ["lock", "unlock"]);
  assert.equal(fake.lockCalls(), 1);
  assert.equal(host.getState().helper.pointerLocked, false);
  host.dispose();
});

test("host: approval is denied instead of running unlocked when the lock cannot be restored", async () => {
  let lockError: string | undefined;
  const fake = fakeHelper({
    pointer: {},
    pointerLock: true,
    pointerLockError: () => lockError,
  });
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory('{"action":"launch_app","name":"notepad"}\n{"action":"done","message":"ok"}\n'),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  events.length = 0;

  assert.deepEqual(host.run("open notepad"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "approval_request"));
  await waitFor(() => fake.unlockCalls() === 1);
  const request = events.find((event) => event.type === "approval_request");
  assert.ok(request && request.type === "approval_request");

  lockError = "mouse_hook_unavailable";
  host.approve(request.requestId, true);
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "blocked");
  assert.equal(finished.executed, 0);
  const resolved = events.find((event) => event.type === "approval_resolved");
  assert.ok(resolved && resolved.type === "approval_resolved");
  assert.equal(resolved.approved, false);
  assert.deepEqual(fake.lockEvents(), ["lock", "unlock", "lock-failed"]);
  await waitFor(() => host.getState().agent.running === false);
  assert.equal(host.getState().helper.pointerLocked, false);
  host.dispose();
});

test("host: cancelling an active run unlocks the mouse immediately", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream(prompt) {
        yield '{"action":"wait","ms":5}\n';
        await new Promise<void>((resolve) => {
          if (prompt.signal?.aborted) resolve();
          else prompt.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    }),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  events.length = 0;

  assert.deepEqual(host.run("wait forever"), { accepted: true });
  await waitFor(() => fake.lockCalls() === 1 && host.getState().agent.running === true);
  assert.equal(host.getState().helper.pointerLocked, true);
  host.cancel();
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "aborted");
  await waitFor(() => fake.unlockCalls() === 1 && host.getState().agent.running === false);
  assert.deepEqual(fake.lockEvents(), ["lock", "unlock"]);
  assert.equal(host.getState().helper.pointerLocked, false);
  host.dispose();
});

test("host: kill switch releases the mouse lock, disarms, and can be re-armed", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const events: AgentEventView[] = [];
  const killEvents: unknown[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      if (channel === "skyfall:kill-switch") killEvents.push(payload);
    },
    providerFactory: (input) => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream(prompt) {
        yield '{"action":"wait","ms":5}\n';
        await new Promise<void>((resolve) => {
          if (prompt.signal?.aborted) resolve();
          else prompt.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    }),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  events.length = 0;

  assert.deepEqual(host.run("wait forever"), { accepted: true });
  await waitFor(() => fake.lockCalls() === 1 && host.getState().agent.running === true);
  assert.equal(host.getState().helper.pointerLocked, true);
  fake.fire({ type: "kill_switch", ts: 123456 });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "aborted");
  assert.deepEqual(killEvents, [{ ts: 123456 }]);
  await waitFor(() => fake.unlockCalls() === 1 && host.getState().agent.running === false);
  assert.equal(host.getState().helper.pointerLocked, false);
  assert.equal(host.getState().killSwitch.armed, false);
  assert.equal(fake.lockEvents().at(-1), "unlock");

  const rearmed = await host.armHelper();
  assert.equal(rearmed.ok, true);
  assert.equal(host.getState().killSwitch.armed, true);
  host.dispose();
});

test("host: helper exit clears the host mouse-lock state", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
  await host.start();
  const locked = await host.setCalibrationInputLock(true);
  assert.deepEqual(locked, { ok: true, locked: true });
  assert.equal(host.getState().helper.pointerLocked, true);

  fake.fire({ type: "exit", code: 1 });
  assert.equal(host.getState().helper.running, false);
  assert.equal(host.getState().helper.pointerLocked, false);
  const released = await host.setCalibrationInputLock(false);
  assert.deepEqual(released, { ok: true, locked: false });
  assert.deepEqual(fake.lockEvents(), ["lock"]);
  host.dispose();
});

test("host: calibration input lock refuses missing, dry-run, disarmed and busy states", async () => {
  {
    const host = new AgentHost({ configPath: testConfigPath(), helper: null });
    await host.start();
    assert.deepEqual(await host.setCalibrationInputLock(true), {
      ok: false,
      locked: false,
      message: "Yerel yardımcı çalışmıyor.",
    });
    host.dispose();
  }
  {
    const fake = fakeHelper({ pointer: {}, pointerLock: true });
    const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
    assert.deepEqual(await host.setCalibrationInputLock(true), {
      ok: false,
      locked: false,
      message: "Yerel yardımcı çalışmıyor.",
    });
    await host.start();
    assert.equal(fake.lockCalls(), 0);
    host.dispose();
  }
  {
    const fake = fakeHelper({ pointer: {}, pointerLock: true, dryRun: true });
    const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
    await host.start();
    const refused = await host.setCalibrationInputLock(true);
    assert.equal(refused.ok, false);
    assert.equal(refused.locked, false);
    assert.match(refused.message ?? "", /dry-run/);
    assert.equal(fake.lockCalls(), 0);
    host.dispose();
  }
  {
    // Legacy helper without mouse lock methods keeps its old unlocked behavior.
    const fake = fakeHelper({ pointer: {} });
    const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
    await host.start();
    assert.deepEqual(await host.setCalibrationInputLock(true), { ok: true, locked: false });
    assert.deepEqual(await host.setCalibrationInputLock(false), { ok: true, locked: false });
    assert.equal(fake.lockCalls(), 0);
    host.dispose();
  }
  {
    const fake = fakeHelper({ pointer: {}, pointerLock: true });
    const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
    await host.start();
    fake.fire({ type: "kill_switch", ts: 42 });
    const refused = await host.setCalibrationInputLock(true);
    assert.equal(refused.ok, false);
    assert.equal(refused.locked, false);
    assert.match(refused.message ?? "", /Acil durdurma/);
    assert.equal(fake.lockCalls(), 0);
    assert.equal((await host.armHelper()).ok, true);
    assert.deepEqual(await host.setCalibrationInputLock(true), { ok: true, locked: true });
    assert.deepEqual(fake.lockEvents(), ["lock"]);
    assert.deepEqual(await host.setCalibrationInputLock(false), { ok: true, locked: false });
    assert.deepEqual(fake.lockEvents(), ["lock", "unlock"]);
    assert.equal(host.getState().helper.pointerLocked, false);
    host.dispose();
  }
  {
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const fake = fakeHelper({ pointer: {}, pointerLock: true });
    const events: AgentEventView[] = [];
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: fake.helper,
      emit: (channel, payload) => {
        if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      },
      providerFactory: (input) => ({
        id: input.id,
        model: input.profile.model,
        supportsVision: input.profile.vision,
        async *stream() {
          await turnGate;
          yield '{"action":"done","message":"ok"}\n';
        },
      }),
    });
    await host.start();
    host.updateConfig({
      agent: { mode: "drive" },
      privacy: { providerConsent: { "opencode-zen": true } },
    });
    await host.setApiKey("opencode-zen", "sk-test-key");
    events.length = 0;
    assert.deepEqual(host.run("bekle"), { accepted: true });
    await waitFor(() => fake.lockCalls() === 1 && host.getState().agent.running === true);
    const refused = await host.setCalibrationInputLock(true);
    assert.equal(refused.ok, false);
    assert.equal(refused.locked, false);
    assert.match(refused.message ?? "", /görev sürüyor/);
    assert.equal(host.getState().helper.pointerLocked, true);
    releaseTurn();
    await waitFor(() => events.some((event) => event.type === "finished"));
    await waitFor(() => fake.unlockCalls() === 1 && host.getState().agent.running === false);
    assert.equal(host.getState().helper.pointerLocked, false);
    host.dispose();
  }
});

test("host: calibration lock holds the mouse for the whole calibration and blocks tasks", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const events: AgentEventView[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: fake.helper,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: scriptedFactory('{"action":"done","message":"ok"}\n'),
  });
  await host.start();
  host.updateConfig({
    agent: { mode: "drive" },
    mouse: { smoothMove: false, restoreCursor: false, guardUserDrag: false },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  events.length = 0;

  assert.deepEqual(await host.setCalibrationInputLock(true), { ok: true, locked: true });
  assert.equal(host.getState().helper.pointerLocked, true);
  assert.deepEqual(fake.lockEvents(), ["lock"]);
  const busyRun = host.run("test");
  assert.equal(busyRun.accepted, false);
  assert.equal(busyRun.accepted === false && busyRun.code, "busy");

  // Calibration clicks reuse the already-held lock and never toggle it.
  const click = await host.calibrateClick({ x: 100, y: 100, windowHandle: "0x1A2B" });
  assert.equal(click.ok, true);
  assert.equal(fake.lockCalls(), 1);
  assert.equal(fake.unlockCalls(), 0);
  assert.equal(host.getState().helper.pointerLocked, true);
  assert.equal(fake.pointerClicks().length, 1);

  assert.deepEqual(await host.setCalibrationInputLock(false), { ok: true, locked: false });
  await waitFor(() => fake.unlockCalls() === 1);
  assert.equal(host.getState().helper.pointerLocked, false);
  assert.deepEqual(fake.lockEvents(), ["lock", "unlock"]);

  // After calibration the task can start and takes its own run lock.
  assert.deepEqual(host.run("test"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  await waitFor(
    () => fake.lockCalls() === 2 && fake.unlockCalls() === 2 && host.getState().agent.running === false,
  );
  assert.deepEqual(fake.lockEvents(), ["lock", "unlock", "lock", "unlock"]);
  assert.equal(host.getState().helper.pointerLocked, false);
  host.dispose();
});

test("host: single Esc during calibration unlocks without re-locking later clicks", async () => {
  const fake = fakeHelper({ pointer: {}, pointerLock: true });
  const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
  await host.start();
  host.updateConfig({ mouse: { smoothMove: false, restoreCursor: false, guardUserDrag: false } });
  assert.deepEqual(await host.setCalibrationInputLock(true), { ok: true, locked: true });
  assert.deepEqual(fake.lockEvents(), ["lock"]);

  fake.fire({ type: "pointer_unlock", ts: 900 });
  assert.equal(host.getState().helper.pointerLocked, false);
  // The calibration session stays active, but its clicks no longer take the lock.
  const click = await host.calibrateClick({ x: 100, y: 100, windowHandle: "0x1A2B" });
  assert.equal(click.ok, true);
  assert.equal(fake.pointerClicks().length, 1);
  assert.deepEqual(fake.lockEvents(), ["lock"]);
  assert.deepEqual(await host.setCalibrationInputLock(false), { ok: true, locked: false });
  assert.deepEqual(fake.lockEvents(), ["lock"]);

  // Opening a fresh calibration session locks again, then releases on close.
  assert.deepEqual(await host.setCalibrationInputLock(true), { ok: true, locked: true });
  assert.deepEqual(await host.setCalibrationInputLock(false), { ok: true, locked: false });
  await waitFor(() => fake.unlockCalls() === 1);
  assert.deepEqual(fake.lockEvents(), ["lock", "lock", "unlock"]);
  host.dispose();
});

test("host: standalone calibration clicks lock transiently and fail closed if the lock is refused", async () => {
  {
    const fake = fakeHelper({ pointer: {}, pointerLock: true });
    const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
    await host.start();
    host.updateConfig({ mouse: { smoothMove: false, restoreCursor: false, guardUserDrag: false } });
    const result = await host.calibrateClick({ x: 100, y: 100, windowHandle: "0x1A2B" });
    assert.equal(result.ok, true);
    await waitFor(() => fake.unlockCalls() === 1);
    assert.deepEqual(fake.lockEvents(), ["lock", "unlock"]);
    assert.equal(host.getState().helper.pointerLocked, false);
    assert.equal(fake.pointerClicks().length, 1);
    host.dispose();
  }
  {
    const fake = fakeHelper({
      pointer: {},
      pointerLock: true,
      pointerLockError: "mouse_hook_unavailable",
    });
    const host = new AgentHost({ configPath: testConfigPath(), helper: fake.helper });
    await host.start();
    host.updateConfig({ mouse: { smoothMove: false, restoreCursor: false, guardUserDrag: false } });
    const result = await host.calibrateClick({ x: 100, y: 100, windowHandle: "0x1A2B" });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "pointer_lock_unavailable");
    assert.deepEqual(fake.pointerMoves(), []);
    assert.deepEqual(fake.pointerClicks(), []);
    assert.equal(fake.focusCalls(), 0);
    assert.equal(fake.unlockCalls(), 0);
    assert.deepEqual(fake.lockEvents(), ["lock-failed"]);
    assert.equal(host.getState().helper.pointerLocked, false);
    host.dispose();
  }
});
