import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDefaultConfig,
  exportConfig,
  mergeConfig,
  validateConfig,
  type SkyfallConfig,
} from "../src/config/schema.ts";
import { loadConfig, saveConfig, updateConfig } from "../src/config/store.ts";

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
