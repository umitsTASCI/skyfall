import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDefaultConfig, mergeConfig } from "../src/config/schema.ts";
import { FileSecretVault, type VaultCipher } from "../src/config/vault.ts";
import { AgentHost, MAX_CONFIG_IMPORT_BYTES, type ProviderFactoryInput } from "../src/desktop/host.ts";
import {
  canSendFramesToProvider,
  getProviderBlockers,
  getRunBlockers,
  hostAllowed,
  isLocalProfile,
  providerRequiresKey,
} from "../src/desktop/policy.ts";
import type { AgentEventView, HostChannel, HostState } from "../src/desktop/bridge.ts";
import type {
  NativeHelperClient,
  HelperEvent,
  HelperInput,
  HelperPing,
  TargetScanRawTarget,
} from "../src/native/helper-client.ts";
import type { PlannerProvider } from "../src/providers/types.ts";
import type { SkyfallConfig } from "../src/config/schema.ts";
import type { SttEngine } from "../src/voice/stt.ts";
import type { TtsEngine } from "../src/voice/tts.ts";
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

interface FakePerceptionOptions {
  targets?: TargetScanRawTarget[];
  activeWindow?: string;
  scanDelayMs?: number;
  scanTruncated?: boolean;
}

function fakeHelper(options: { secure?: boolean; perception?: FakePerceptionOptions } = {}): {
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
} {
  const listeners = new Set<(event: HelperEvent) => void>();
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
  let started = false;
  const ping = (): HelperPing => ({
    pong: true,
    pid: 4242,
    version: "test",
    dryRun: false,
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

test("policy: cloud providers require consent, key, and allowlisted host", () => {
  const config = createDefaultConfig();
  assert.equal(isLocalProfile(config.providers.profiles["opencode-zen"]!), false);
  assert.equal(isLocalProfile(config.providers.profiles.ollama!), true);
  assert.equal(providerRequiresKey(config.providers.profiles["opencode-zen"]!, false), true);
  assert.equal(providerRequiresKey(config.providers.profiles.ollama!, true), false);

  const initial = getProviderBlockers("opencode-zen", config, false);
  assert.deepEqual(
    initial.map((item) => item.code),
    ["consent_required", "missing_api_key"],
  );

  const consented = mergeConfig(config, { privacy: { providerConsent: { "opencode-zen": true } } });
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
  assert.equal(host.exportConfigText(), before);
  assert.equal(readFileSync(configPath, "utf8"), storedBeforeInvalid);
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

test("host: cloud run is blocked until consent and key are present", async () => {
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

  host.updateConfig({ privacy: { providerConsent: { "opencode-zen": true } } });
  const noKey = host.run("open notepad");
  assert.equal(noKey.accepted, false);
  assert.equal(noKey.accepted === false && noKey.code, "missing_api_key");

  await host.setApiKey("opencode-zen", "sk-test-key");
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
    agent: { reflexEnabled: false },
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
    agent: { mode: "drive", reflexEnabled: false },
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

test("host: direct reflex command runs through the helper without calling the provider", async () => {
  const configPath = testConfigPath();
  const fake = fakeHelper({
    perception: {
      targets: [{ label: "Save", role: "Button", x: 100, y: 200, width: 200, height: 100 }],
      activeWindow: "Document - Editor",
      scanDelayMs: 5,
    },
  });
  const events: AgentEventView[] = [];
  let providerCalls = 0;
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
      async *stream() {
        providerCalls++;
        yield '{"action":"done"}\n';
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
    assert.equal(finished.executed, 1);
    assert.equal(providerCalls, 0);
    assert.ok(
      events.some(
        (event) => event.type === "session" && event.event.type === "reflex" && event.event.rule === "click",
      ),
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
      agent: { mode: "drive", reflexEnabled: false },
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
      agent: { reflexEnabled: false },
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
      agent: { reflexEnabled: false },
      voice: { pushToTalk: false, wakeWord: "skyfall" },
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
