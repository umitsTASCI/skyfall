import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDefaultConfig, mergeConfig } from "../src/config/schema.ts";
import { FileSecretVault, type VaultCipher } from "../src/config/vault.ts";
import { AgentHost, type ProviderFactoryInput } from "../src/desktop/host.ts";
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
  assert.deepEqual(getProviderBlockers("ollama", spoofed, false), []);
  const noConsent = mergeConfig(spoofed, { privacy: { providerConsent: { ollama: false } } });
  assert.deepEqual(
    getProviderBlockers("ollama", noConsent, false).map((item) => item.code),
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
