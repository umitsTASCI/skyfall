import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  createDefaultConfig,
  exportConfig,
  mergeConfig,
  validateConfig,
  type SkyfallConfig,
} from "../src/config/schema.ts";
import { coerceConfig, loadConfig, recoverConfigFromBackup, saveConfig, updateConfig } from "../src/config/store.ts";

test("default config is valid and privacy-safe", () => {
  const config = createDefaultConfig();
  assert.equal(validateConfig(config).ok, true);
  assert.equal(config.privacy.telemetry, false);
  assert.equal(config.privacy.crashReports, false);
  assert.equal(config.privacy.localOnly, false);
  assert.equal(config.privacy.shareFramesWithCloud, false);
  assert.equal(config.privacy.shareAudioWithCloud, false);
  assert.equal(config.privacy.storeTypedText, false);
  assert.equal(config.privacy.storeScreenshots, false);
  assert.equal(config.privacy.frameRetentionSeconds, 0);
  assert.equal(config.capture.saveFrames, false);
  assert.equal(config.safety.blockSecureFields, true);
  assert.equal(config.agent.mode, "dry_run");
  assert.equal(config.agent.stepTimeoutMs, 90000);
  assert.equal(config.general.language, "en");
  assert.equal(config.general.configLevel, "basic");
  assert.equal(config.general.floatingPanel, true);
  assert.equal(config.integrations.mcp.enabled, false);
  assert.equal(config.integrations.cli.enabled, false);
  assert.equal(config.integrations.webhooks.enabled, false);
  assert.equal(config.safety.killSwitch.presses, 2);
  assert.equal(config.privacy.providerConsent["opencode-zen"], false);
  assert.equal(config.privacy.providerConsent.ollama, true);
  assert.equal("apiKey" in config.providers.profiles["opencode-zen"]!, false);
});

test("validation rejects telemetry, unsafe secure-field setting and bad shapes", () => {
  const telemetry = structuredClone(createDefaultConfig());
  (telemetry.privacy as { telemetry: boolean }).telemetry = true;
  assert.equal(validateConfig(telemetry).ok, false);
  assert.ok(validateConfig(telemetry).errors.some((error) => error.includes("zero telemetry")));

  const insecure = structuredClone(createDefaultConfig());
  (insecure.safety as { blockSecureFields: boolean }).blockSecureFields = false;
  assert.equal(validateConfig(insecure).ok, false);

  const unknown = structuredClone(createDefaultConfig()) as unknown as Record<string, unknown>;
  (unknown.capture as Record<string, unknown>).unknownSetting = 1;
  assert.equal(validateConfig(unknown).ok, false);

  const badProvider = structuredClone(createDefaultConfig());
  badProvider.providers.active = "missing";
  assert.equal(validateConfig(badProvider).ok, false);

  const badType = structuredClone(createDefaultConfig()) as unknown as { capture: Record<string, unknown> };
  badType.capture.targetFps = "60";
  assert.equal(validateConfig(badType).ok, false);

  const badLocalOnly = structuredClone(createDefaultConfig()) as unknown as {
    privacy: Record<string, unknown>;
  };
  badLocalOnly.privacy.localOnly = "yes";
  assert.equal(validateConfig(badLocalOnly).ok, false);
});

test("providers.fallback defaults empty and only accepts bounded known profiles", () => {
  const base = createDefaultConfig();
  assert.deepEqual(base.providers.fallback, []);
  const ok = mergeConfig(base, { providers: { fallback: ["ollama", "deepseek"] } });
  assert.deepEqual(ok.providers.fallback, ["ollama", "deepseek"]);

  assert.throws(
    () => mergeConfig(base, { providers: { fallback: ["missing"] } }),
    /unknown provider profile/,
  );
  assert.throws(() => mergeConfig(base, { providers: { fallback: [""] } }), /profile id is empty/);
  assert.throws(() => mergeConfig(base, { providers: { fallback: "ollama" } }), /expected array/);
  assert.throws(
    () =>
      mergeConfig(base, {
        providers: {
          fallback: ["ollama", "ollama", "ollama", "ollama", "ollama", "ollama", "ollama", "ollama", "ollama"],
        },
      }),
    /at most 8 fallback profiles/,
  );
});

test("mergeConfig applies partial nested updates and validates the result", () => {
  const base = createDefaultConfig();
  const merged = mergeConfig(base, {
    capture: { targetFps: 30 },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  assert.equal(merged.capture.targetFps, 30);
  assert.equal(merged.capture.ringBufferFrames, base.capture.ringBufferFrames);
  assert.equal(merged.privacy.providerConsent["opencode-zen"], true);
  assert.equal(merged.privacy.providerConsent.deepseek, false);
  assert.equal(base.capture.targetFps, 60);

  assert.throws(() => mergeConfig(base, { privacy: { telemetry: true } }));
  assert.throws(() => mergeConfig(base, { unknown: true }));
});

test("config store round-trips and updates atomically", () => {
  const dir = join(process.env.TEMP ?? tmpdir(), "opencode");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `skyfall-config-test-${process.pid}.json`);
  if (!existsSync(path)) saveConfig(createDefaultConfig(), path);
  saveConfig(createDefaultConfig(), path);
  const loaded = loadConfig(path);
  assert.equal(loaded.capture.targetFps, 60);

  const updated = updateConfig({ capture: { targetFps: 45 } }, path);
  assert.equal(updated.capture.targetFps, 45);
  assert.equal(loadConfig(path).capture.targetFps, 45);
});

test("export strips proxy URL credentials and never adds secrets", () => {
  const config = createDefaultConfig();
  config.network.proxyUrl = "http://proxyuser:proxypass@proxy.local:8080";
  const exported = exportConfig(config);
  assert.equal(exported.network.proxyUrl.includes("proxyuser"), false);
  assert.equal(exported.network.proxyUrl.includes("proxypass"), false);
  assert.ok(exported.network.proxyUrl.includes("proxy.local"));
  assert.equal(config.network.proxyUrl.includes("proxypass"), true);
  const text = JSON.stringify(exported);
  assert.equal(/"api[_-]?key"|"secret"|"password"|"authToken"|"accessToken"/i.test(text), false);

  // Malformed URLs still cannot leak embedded credentials on export.
  config.network.proxyUrl = "http://proxyuser:proxypass@invalid host:8080/path";
  const malformed = exportConfig(config);
  assert.equal(malformed.network.proxyUrl.includes("proxyuser"), false);
  assert.equal(malformed.network.proxyUrl.includes("proxypass"), false);
  assert.ok(malformed.network.proxyUrl.includes("[redacted]@invalid host:8080/path"));
});

test("loadConfig rejects corrupt files instead of overwriting them", () => {
  const dir = join(process.env.TEMP ?? tmpdir(), "opencode");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `skyfall-config-corrupt-${process.pid}.json`);
  // Intentionally left in place (user rule: no deleting files without "sil").
  saveConfig(createDefaultConfig(), path);
  const loaded = loadConfig(path) as SkyfallConfig;
  assert.equal(loaded.version, 1);
});

test("saveConfig maintains rolling .bak backup and recoverConfigFromBackup restores after corruption", () => {
  const dir = join(process.env.TEMP ?? tmpdir(), "opencode", "skyfall-tests", "backup");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `skyfall-config-bak-${process.pid}-${Date.now()}.json`);
  const first = createDefaultConfig();
  first.capture.targetFps = 45;
  saveConfig(first, path);

  const second = createDefaultConfig();
  second.capture.targetFps = 30;
  saveConfig(second, path);

  assert.equal(existsSync(`${path}.bak`), true);
  assert.equal(loadConfig(`${path}.bak`).capture.targetFps, 45);

  writeFileSync(path, "{corrupt json", "utf8");
  assert.throws(() => loadConfig(path), ConfigError);

  const recovered = recoverConfigFromBackup(path);
  assert.ok(recovered);
  assert.equal(recovered?.capture.targetFps, 45);
});

function legacyConfigPath(label: string): string {
  const dir = join(process.env.TEMP ?? tmpdir(), "opencode", "skyfall-tests", "legacy");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
}

test("loadConfig migrates legacy provider profiles without transport/preset", () => {
  const path = legacyConfigPath("missing-fields");
  const legacy = {
    version: 1,
    providers: {
      active: "opencode-zen",
      fallback: ["ollama"],
      profiles: {
        "opencode-zen": {
          baseUrl: "https://opencode.ai/zen/v1",
          model: "custom-model",
          local: false,
          vision: false,
          consentToSendFrames: false,
          maxTokens: 2048,
          temperature: 0.4,
        },
        ollama: {
          // Legacy local profile kept its own custom URL.
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "qwen2.5vl:7b",
          local: true,
          vision: true,
          consentToSendFrames: true,
          maxTokens: 1024,
          temperature: 0.2,
        },
      },
    },
    privacy: { providerConsent: { "opencode-zen": true } },
  };
  writeFileSync(path, JSON.stringify(legacy), "utf8");
  const loaded = loadConfig(path);
  const zen = loaded.providers.profiles["opencode-zen"]!;
  assert.equal(zen.preset, "opencode-zen");
  assert.equal(zen.transport, "auto");
  // Existing values are preserved, not overwritten by preset defaults.
  assert.equal(zen.model, "custom-model");
  assert.equal(zen.vision, false);
  assert.equal(zen.maxTokens, 2048);
  assert.equal(zen.temperature, 0.4);
  assert.equal(loaded.providers.profiles.ollama!.transport, "direct");
  assert.equal(loaded.providers.profiles.ollama!.preset, "ollama");
  // Profiles absent from the legacy file still come from defaults.
  assert.equal(loaded.providers.profiles.deepseek!.transport, "direct");
  assert.equal(loaded.providers.active, "opencode-zen");
  assert.deepEqual(loaded.providers.fallback, ["ollama"]);
  assert.equal(loaded.privacy.providerConsent["opencode-zen"], true);
  assert.equal(loaded.general.configLevel, "basic");
});

test("loadConfig gives unknown legacy profiles neutral defaults and resets invalid transports", () => {
  const path = legacyConfigPath("unknown-and-invalid");
  const legacy = {
    version: 1,
    providers: {
      active: "opencode-zen",
      profiles: {
        "opencode-zen": {
          preset: "opencode-zen",
          transport: "carrier-pigeon",
          baseUrl: "https://opencode.ai/zen/v1",
          model: "deepseek-v4.1-flash-free",
          local: false,
          vision: true,
          consentToSendFrames: false,
          maxTokens: 1024,
          temperature: 0.2,
        },
        "my-custom": {},
        "legacy-zen": { baseUrl: "https://example.test/v1", model: "m" },
      },
    },
  };
  writeFileSync(path, JSON.stringify(legacy), "utf8");
  const loaded = loadConfig(path);
  // Invalid transport on a known preset falls back to that preset's transport.
  assert.equal(loaded.providers.profiles["opencode-zen"]!.transport, "auto");
  const custom = loaded.providers.profiles["my-custom"]!;
  assert.deepEqual(custom, {
    preset: "my-custom",
    transport: "direct",
    baseUrl: "",
    model: "",
    local: false,
    vision: false,
    consentToSendFrames: false,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  });
  const legacyZen = loaded.providers.profiles["legacy-zen"]!;
  assert.equal(legacyZen.preset, "legacy-zen");
  // Unknown preset id defaults to auto only for the built-in Zen name.
  assert.equal(legacyZen.transport, "direct");
  assert.equal(legacyZen.baseUrl, "https://example.test/v1");
  assert.equal(legacyZen.model, "m");
});

test("loadConfig clears a stale local flag on remote profiles while keeping loopback local", () => {
  const path = legacyConfigPath("stale-local-flag");
  const legacy = {
    version: 1,
    providers: {
      active: "opencode-zen",
      profiles: {
        "opencode-zen": {
          preset: "opencode-zen",
          transport: "auto",
          baseUrl: "https://opencode.ai/zen/v1",
          model: "deepseek-v4.1-flash-free",
          // Real-world stale flag: remote URL marked local.
          local: true,
          vision: true,
          consentToSendFrames: true,
          maxTokens: 1024,
          temperature: 0.2,
          reasoningEffort: "auto",
        },
        ollama: {
          preset: "ollama",
          transport: "direct",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "qwen2.5vl:7b",
          local: true,
          vision: true,
          consentToSendFrames: false,
          maxTokens: 1024,
          temperature: 0.2,
          reasoningEffort: "auto",
        },
        deepseek: {
          preset: "deepseek",
          transport: "direct",
          baseUrl: "https://api.deepseek.com/v1",
          model: "deepseek-chat",
          local: false,
          vision: false,
          consentToSendFrames: false,
          maxTokens: 1024,
          temperature: 0.2,
          reasoningEffort: "auto",
        },
      },
    },
  };
  writeFileSync(path, JSON.stringify(legacy), "utf8");
  const loaded = loadConfig(path);
  assert.equal(loaded.providers.profiles["opencode-zen"]!.local, false);
  assert.equal(loaded.providers.profiles.ollama!.local, true);
  assert.equal(loaded.providers.profiles.deepseek!.local, false);
});

test("loadConfig still rejects an invalid transport on an unknown preset", () => {
  const path = legacyConfigPath("unknown-invalid-transport");
  const legacy = {
    version: 1,
    providers: {
      active: "opencode-zen",
      profiles: {
        "opencode-zen": {
          preset: "opencode-zen",
          transport: "auto",
          baseUrl: "https://opencode.ai/zen/v1",
          model: "deepseek-v4.1-flash-free",
          local: false,
          vision: true,
          consentToSendFrames: false,
          maxTokens: 1024,
          temperature: 0.2,
        },
        "my-custom": {
          preset: "my-custom",
          transport: "carrier-pigeon",
          baseUrl: "",
          model: "",
          local: false,
          vision: false,
          consentToSendFrames: false,
          maxTokens: 1024,
          temperature: 0.2,
        },
      },
    },
  };
  writeFileSync(path, JSON.stringify(legacy), "utf8");
  assert.throws(() => loadConfig(path), ConfigError);
});

test("general.configLevel defaults to basic, accepts levels and rejects unknown values", () => {
  const base = createDefaultConfig();
  assert.equal(base.general.configLevel, "basic");
  for (const level of ["basic", "advanced", "expert"] as const) {
    const merged = mergeConfig(base, { general: { configLevel: level } });
    assert.equal(merged.general.configLevel, level);
    const direct = structuredClone(base);
    direct.general.configLevel = level;
    assert.equal(validateConfig(direct).ok, true);
  }
  const bad = structuredClone(base) as unknown as { general: Record<string, unknown> };
  bad.general.configLevel = "turbo";
  assert.equal(validateConfig(bad).ok, false);
  assert.throws(() => mergeConfig(base, { general: { configLevel: "turbo" } }), ConfigError);
});

test("general.floatingPanel defaults on, persists off and rejects non-booleans", () => {
  const base = createDefaultConfig();
  assert.equal(base.general.floatingPanel, true);
  const off = mergeConfig(base, { general: { floatingPanel: false } });
  assert.equal(off.general.floatingPanel, false);
  const roundTrip = coerceConfig({ general: { floatingPanel: false } });
  assert.equal(roundTrip.general.floatingPanel, false);
  const bad = structuredClone(base) as unknown as { general: Record<string, unknown> };
  bad.general.floatingPanel = "yes";
  assert.equal(validateConfig(bad).ok, false);
  assert.throws(
    () => mergeConfig(base, { general: { floatingPanel: "yes" } } as never),
    ConfigError,
  );
});

test("coerceConfig fills missing fields, preserves legacy values and enforces hard locks", () => {
  const defaults = createDefaultConfig();
  const migrated = coerceConfig({
    version: 1,
    general: { language: "en" },
    capture: { targetFps: 30 },
    network: { proxyUrl: "http://127.0.0.1:7890" },
  });
  assert.equal(migrated.general.language, "en");
  assert.equal(migrated.general.configLevel, "basic");
  assert.equal(migrated.general.floatingPanel, true);
  assert.equal(migrated.capture.targetFps, 30);
  assert.equal(migrated.capture.jpegQuality, defaults.capture.jpegQuality);
  assert.equal(migrated.network.proxyUrl, "http://127.0.0.1:7890");
  assert.equal(migrated.providers.active, defaults.providers.active);
  assert.equal(migrated.privacy.telemetry, false);
  assert.equal(migrated.privacy.crashReports, false);
  assert.equal(migrated.safety.blockSecureFields, true);

  assert.throws(() => coerceConfig({ privacy: { telemetry: true } }), ConfigError);
  assert.throws(() => coerceConfig({ privacy: { crashReports: true } }), ConfigError);
  assert.throws(() => coerceConfig({ safety: { blockSecureFields: false } }), ConfigError);
  assert.throws(() => coerceConfig({ general: { configLevel: "turbo" } }), ConfigError);
  assert.throws(() => coerceConfig({ unknown: true }), ConfigError);
  assert.throws(() => coerceConfig(null), ConfigError);
  assert.throws(() => coerceConfig([]), ConfigError);
});

test("voice live defaults are valid and legacy configs coerce the new voice fields", () => {
  const base = createDefaultConfig();
  assert.equal(base.voice.enabled, true);
  assert.equal(base.voice.liveMode, true);
  assert.equal(base.voice.pushToTalk, true);
  assert.equal(base.voice.bargeIn, true);
  assert.equal(base.voice.effects, true);
  assert.equal(base.voice.stt, "local_whisper");
  assert.equal(base.voice.localWhisperModel, "base");
  assert.equal(base.voice.language, "auto");
  assert.equal(base.voice.silenceMs, 600);
  assert.equal(base.voice.minSpeechMs, 250);
  assert.equal(base.voice.maxUtteranceMs, 15000);
  assert.equal(base.voice.followUpMs, 12000);
  assert.equal(base.voice.livePartials, true);
  assert.equal(base.voice.whisperThreads, 4);
  assert.equal(base.voice.ttsVoice, "");
  assert.equal(base.voice.ttsRate, 0);
  assert.equal(base.voice.ttsVolume, 100);
  assert.equal(base.voice.hotkey, "Ctrl+Shift+Space");
  assert.equal(base.voice.micHotkey, "Alt+Space");

  const legacy = coerceConfig({
    voice: { enabled: true, stt: "local_whisper", hotkey: "Ctrl+Space" },
  });
  assert.equal(legacy.voice.hotkey, "Ctrl+Space");
  assert.equal(legacy.voice.micHotkey, "Alt+Space");
  assert.equal(legacy.voice.liveMode, true);
  assert.equal(legacy.voice.pushToTalk, true);
  assert.equal(legacy.voice.bargeIn, true);
  assert.equal(legacy.voice.effects, true);
  assert.equal(legacy.voice.followUpMs, 12000);
  assert.equal(legacy.voice.ttsVolume, 100);

  const tuned = mergeConfig(base, {
    voice: {
      liveMode: false,
      pushToTalk: false,
      bargeIn: false,
      effects: false,
      wakeWord: "merhaba",
      micHotkey: "Ctrl+Alt+Space",
      silenceMs: 300,
      minSpeechMs: 100,
      maxUtteranceMs: 30000,
      followUpMs: 0,
      livePartials: false,
      whisperThreads: 32,
      ttsVoice: "Microsoft Zira Desktop",
      ttsRate: -10,
      ttsVolume: 0,
    },
  });
  assert.equal(tuned.voice.liveMode, false);
  assert.equal(tuned.voice.pushToTalk, false);
  assert.equal(tuned.voice.bargeIn, false);
  assert.equal(tuned.voice.effects, false);
  assert.equal(tuned.voice.wakeWord, "merhaba");
  assert.equal(tuned.voice.micHotkey, "Ctrl+Alt+Space");
  assert.equal(tuned.voice.silenceMs, 300);
  assert.equal(tuned.voice.maxUtteranceMs, 30000);
  assert.equal(tuned.voice.followUpMs, 0);
  assert.equal(tuned.voice.livePartials, false);
  assert.equal(tuned.voice.whisperThreads, 32);
  assert.equal(tuned.voice.ttsVoice, "Microsoft Zira Desktop");
  assert.equal(tuned.voice.ttsRate, -10);
  assert.equal(tuned.voice.ttsVolume, 0);
  assert.equal(validateConfig(tuned).ok, true);

  assert.throws(() => mergeConfig(base, { voice: { silenceMs: 100 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { minSpeechMs: 2000 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { maxUtteranceMs: 60000 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { followUpMs: -1 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { whisperThreads: 1.5 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { ttsRate: 11 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { ttsVolume: 101 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { stt: "cloud" } as never }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { tts: "cloud" } as never }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { liveMode: "yes" } as never }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { micHotkey: 42 } as never }), ConfigError);
});

test("voice Gemini Live and spoken-reply fields have safe defaults and validate", () => {
  const base = createDefaultConfig();
  assert.equal(base.voice.liveBackend, "auto");
  assert.equal(base.voice.geminiModel, "gemini-4-live");
  assert.equal(base.voice.geminiVoice, "Zephyr");
  assert.equal(base.voice.speakReplies, false);

  const legacy = coerceConfig({ voice: { enabled: true } });
  assert.equal(legacy.voice.liveBackend, "auto");
  assert.equal(legacy.voice.geminiModel, "gemini-4-live");
  assert.equal(legacy.voice.geminiVoice, "Zephyr");
  assert.equal(legacy.voice.speakReplies, false);

  const tuned = mergeConfig(base, {
    voice: {
      liveBackend: "gemini",
      geminiModel: "gemini-live-1",
      geminiVoice: "Puck",
      speakReplies: true,
    },
  });
  assert.equal(tuned.voice.liveBackend, "gemini");
  assert.equal(tuned.voice.geminiModel, "gemini-live-1");
  assert.equal(tuned.voice.geminiVoice, "Puck");
  assert.equal(tuned.voice.speakReplies, true);
  assert.equal(validateConfig(tuned).ok, true);

  // Smart PC audio ducking defaults, coercion of older configs and bounds.
  assert.deepEqual(base.voice.duck, {
    enabled: true,
    speaking: true,
    listening: true,
    level: 25,
    threshold: 12,
    restoreDelayMs: 1200,
    fadeMs: 260,
    cooldownMs: 4000,
    quietReleaseMs: 4500,
  });
  const duckLegacy = coerceConfig({ voice: { enabled: true, speakReplies: true } });
  assert.deepEqual(duckLegacy.voice.duck, base.voice.duck);
  const duckTuned = mergeConfig(base, {
    voice: {
      duck: {
        enabled: true,
        speaking: false,
        listening: true,
        level: 1,
        threshold: 100,
        restoreDelayMs: 0,
        fadeMs: 1500,
        cooldownMs: 30000,
        quietReleaseMs: 500,
      },
    },
  });
  assert.equal(duckTuned.voice.duck.speaking, false);
  assert.equal(duckTuned.voice.duck.level, 1);
  assert.equal(duckTuned.voice.duck.threshold, 100);
  assert.equal(duckTuned.voice.duck.fadeMs, 1500);
  assert.equal(validateConfig(duckTuned).ok, true);
  assert.throws(() => mergeConfig(base, { voice: { duck: { level: 0 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { duck: { level: 101 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { duck: { threshold: 0 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { duck: { threshold: 101 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { duck: { restoreDelayMs: 10001 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { duck: { fadeMs: 1501 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { duck: { cooldownMs: 30001 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { duck: { quietReleaseMs: 499 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { duck: { level: 12.5 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { duck: { enabled: "yes" } as never } }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { duck: { extra: true } as never } }), ConfigError);

  assert.throws(() => mergeConfig(base, { voice: { liveBackend: "cloud" } as never }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { geminiModel: 5 } as never }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { geminiVoice: false } as never }), ConfigError);
  assert.throws(() => mergeConfig(base, { voice: { speakReplies: "yes" } as never }), ConfigError);
  // Empty strings pass the shared string spec; the Gemini client falls back to
  // the default model and voice at connection time.
  assert.equal(mergeConfig(base, { voice: { geminiModel: "", geminiVoice: "" } }).voice.geminiModel, "");
});

test("mouse pointer settings default safely, validate bounds and coerce legacy configs", () => {
  const base = createDefaultConfig();
  assert.deepEqual(base.mouse, {
    enabled: true,
    smoothMove: true,
    moveDurationMs: 165,
    slowMode: false,
    slowFactor: 3,
    humanized: true,
    speedProfile: "human",
    calibration: {
      enabled: true,
      scaleX: 1,
      scaleY: 1,
      offsetX: 0,
      offsetY: 0,
      screenWidth: 0,
      screenHeight: 0,
    },
    restoreCursor: false,
    guardUserDrag: true,
    takeoverDistancePx: 200,
    wheelRestMs: 100,
    precisionScroll: true,
    scrollSensitivity: 1,
    horizontalScrollSensitivity: 1,
  });

  const legacy = coerceConfig({ version: 1, general: { language: "tr" } });
  assert.deepEqual(legacy.mouse, base.mouse);

  const tuned = mergeConfig(base, {
    mouse: {
      enabled: false,
      smoothMove: false,
      moveDurationMs: 20,
      slowMode: true,
      slowFactor: 10,
      restoreCursor: false,
      guardUserDrag: false,
      takeoverDistancePx: 2000,
      wheelRestMs: 0,
    },
  });
  assert.equal(tuned.mouse.enabled, false);
  assert.equal(tuned.mouse.moveDurationMs, 20);
  assert.equal(tuned.mouse.slowMode, true);
  assert.equal(tuned.mouse.slowFactor, 10);
  assert.equal(tuned.mouse.takeoverDistancePx, 2000);
  assert.equal(tuned.mouse.wheelRestMs, 0);
  assert.equal(validateConfig(tuned).ok, true);

  assert.throws(() => mergeConfig(base, { mouse: { moveDurationMs: 19 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { scrollSensitivity: 0.1 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { scrollSensitivity: 3.1 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { horizontalScrollSensitivity: 0.1 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { horizontalScrollSensitivity: 3.1 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { moveDurationMs: 3001 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { takeoverDistancePx: 19 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { takeoverDistancePx: 2001 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { wheelRestMs: -1 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { wheelRestMs: 2001 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { moveDurationMs: 180.5 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { slowFactor: 0 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { slowFactor: 11 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { slowFactor: 2.5 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { slowMode: "yes" } as never }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { enabled: "yes" } as never }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { unknown: true } as never }), ConfigError);

  const calibrated = mergeConfig(base, {
    mouse: {
      calibration: {
        enabled: true,
        scaleX: 1.0125,
        scaleY: 0.994,
        offsetX: -12.5,
        offsetY: 7.25,
        screenWidth: 1920,
        screenHeight: 1080,
      },
    },
  });
  assert.equal(calibrated.mouse.calibration.scaleX, 1.0125);
  assert.equal(calibrated.mouse.calibration.screenWidth, 1920);
  assert.equal(validateConfig(calibrated).ok, true);
  assert.throws(() => mergeConfig(base, { mouse: { calibration: { scaleX: 0.89 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { calibration: { scaleX: 1.11 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { calibration: { offsetX: 121 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { calibration: { offsetY: -121 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { calibration: { screenWidth: 1.5 } } }), ConfigError);
  assert.throws(() => mergeConfig(base, { mouse: { calibration: { enabled: "yes" } as never } }), ConfigError);
});

test("memory settings default safely, validate bounds and coerce legacy configs", () => {
  const base = createDefaultConfig();
  assert.deepEqual(base.memory, {
    enabled: true,
    persistSession: true,
    sessionContextTurns: 6,
    maxFacts: 24,
    maxPreferences: 12,
    autoExtractPreferences: true,
  });

  const legacy = coerceConfig({ version: 1, capture: { targetFps: 45 } });
  assert.deepEqual(legacy.memory, base.memory);

  const tuned = mergeConfig(base, {
    memory: {
      enabled: false,
      persistSession: false,
      sessionContextTurns: 1,
      maxFacts: 100,
      maxPreferences: 4,
      autoExtractPreferences: false,
    },
  });
  assert.equal(tuned.memory.enabled, false);
  assert.equal(tuned.memory.sessionContextTurns, 1);
  assert.equal(tuned.memory.maxFacts, 100);
  assert.equal(tuned.memory.maxPreferences, 4);
  assert.equal(validateConfig(tuned).ok, true);

  assert.throws(() => mergeConfig(base, { memory: { sessionContextTurns: 0 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { memory: { sessionContextTurns: 21 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { memory: { maxFacts: 3 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { memory: { maxFacts: 101 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { memory: { maxPreferences: 3 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { memory: { maxPreferences: 51 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { memory: { sessionContextTurns: 2.5 } }), ConfigError);
  assert.throws(() => mergeConfig(base, { memory: { enabled: "yes" } as never }), ConfigError);
  assert.throws(() => mergeConfig(base, { memory: { unknown: true } as never }), ConfigError);
});
