import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/store.ts";
import { AgentHost } from "../src/desktop/host.ts";
import type { AgentEventView, HostChannel, HostState } from "../src/desktop/bridge.ts";
import type { DiscoveredModel, DiscoveredProvider, ProviderCatalog } from "../src/providers/discovery.ts";
import type { OpenCodeRunner } from "../src/providers/opencode-cli.ts";

function testConfigPath(): string {
  const dir = join(tmpdir(), "opencode", "skyfall-tests", "catalog", randomUUID());
  mkdirSync(dir, { recursive: true });
  return join(dir, "config.json");
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function model(id: string, free = false): DiscoveredModel {
  return { id, name: id, free };
}

function provider(
  id: string,
  overrides: Partial<DiscoveredProvider> = {},
): DiscoveredProvider {
  const models = overrides.models ?? [];
  return {
    id,
    name: id,
    baseUrl: "",
    local: false,
    gatewayOnly: false,
    online: null,
    totalModels: models.length,
    ...overrides,
    models,
  };
}

function makeCatalog(providers: DiscoveredProvider[], generatedAt = 1000): ProviderCatalog {
  return { generatedAt, source: "opencode", providers };
}

function sampleCatalog(): ProviderCatalog {
  return makeCatalog([
    provider("opencode", {
      name: "OpenCode API",
      baseUrl: "https://opencode.ai/zen/v1",
      models: [model("deepseek-v4.1-flash-free", true), model("other-vision", true), model("paid-vision")],
    }),
    provider("deepseek", {
      name: "DeepSeek",
      baseUrl: "https://api.deepseek.com",
      models: [model("deepseek-flash")],
    }),
    provider("openrouter", {
      name: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      models: [model("openrouter/free-vision", true), model("openrouter/paid-vision")],
    }),
    provider("anthropic", {
      name: "Anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      models: [model("claude-vision")],
    }),
    provider("google", {
      name: "Google Gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      models: [model("gemini-vision")],
    }),
    provider("cloudflare-workers-ai", {
      name: "Cloudflare Workers AI",
      baseUrl: "https://api.cloudflare.com/client/v4",
      models: [model("cf-vision")],
    }),
    provider("groq", {
      name: "Groq",
      baseUrl: "https://api.groq.com/openai/v1",
      models: [],
      totalModels: 7,
    }),
    provider("free-api", {
      name: "Free API (yerel)",
      baseUrl: "http://127.0.0.1:31415/v1",
      local: true,
      online: true,
      models: [model("local-vision")],
    }),
    provider("bonsai", {
      name: "Bonsai (yerel)",
      baseUrl: "http://localhost:8080/v1",
      local: true,
      online: false,
      models: [],
      totalModels: 1,
    }),
    provider("mystery-gw", {
      name: "Mystery Gateway",
      baseUrl: "",
      gatewayOnly: true,
      models: [model("gw-vision")],
    }),
  ]);
}

test("catalog: refresh auto-adds every discovered provider, persists profiles and summarizes state", async () => {
  const configPath = testConfigPath();
  const states: HostState[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    loadCatalog: async () => sampleCatalog(),
    emit: (channel: HostChannel, payload: unknown) => {
      if (channel === "skyfall:state") states.push(payload as HostState);
    },
  });

  const initial = host.getState();
  assert.deepEqual(initial.catalog.providers, []);
  assert.equal(initial.providers.some((item) => item.id === "mistral"), false);

  const result = await host.refreshCatalog();
  assert.equal(result.ok, true);
  assert.ok(result.state);
  const state = host.getState();
  assert.deepEqual(state.catalog.providers.map((item) => item.id), sampleCatalog().providers.map((item) => item.id));
  assert.ok(states.length >= 1);

  const profiles = state.config.providers.profiles;
  // Existing built-in profiles are not overwritten or duplicated.
  assert.equal(state.config.providers.active, "opencode-zen");
  assert.equal(profiles["opencode-zen"]?.model, "deepseek-v4.1-flash-free");
  assert.equal(profiles.deepseek?.model, "deepseek-chat");
  // Discovered `opencode` maps onto the existing `opencode-zen` profile.
  assert.equal(Object.hasOwn(profiles, "opencode"), false);
  assert.deepEqual(Object.keys(profiles).sort(), [
    "anthropic",
    "bonsai",
    "cloudflare-workers-ai",
    "deepseek",
    "free-api",
    "google",
    "groq",
    "lmstudio",
    "mystery-gw",
    "nvidia",
    "ollama",
    "openai",
    "opencode-zen",
    "openrouter",
  ]);

  assert.deepEqual(profiles.openrouter, {
    preset: "openrouter",
    transport: "direct",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "google/gemini-2.5-flash",
    local: false,
    vision: true,
    consentToSendFrames: false,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  });
  assert.equal(profiles.anthropic?.transport, "direct");
  assert.equal(profiles.anthropic?.apiFormat, "anthropic");
  // Google is a built-in direct Gemini profile now; the catalog must not
  // rewrite its transport or base URL.
  assert.equal(profiles.google?.transport, "direct");
  assert.equal(profiles.google?.baseUrl, "https://generativelanguage.googleapis.com/v1beta/openai");
  assert.equal(profiles.google?.model, "gemini-2.5-flash");
  assert.equal(profiles["cloudflare-workers-ai"]?.transport, "gateway");
  assert.equal(profiles["mystery-gw"]?.transport, "gateway");
  assert.equal(profiles["mystery-gw"]?.baseUrl, "");
  assert.equal(profiles["mystery-gw"]?.vision, true);
  assert.equal(profiles["free-api"]?.transport, "direct");
  assert.equal(profiles["free-api"]?.local, true);
  assert.equal(profiles.bonsai?.transport, "direct");
  assert.equal(profiles.groq?.transport, "direct");
  assert.equal(profiles.groq?.vision, true);
  assert.equal(profiles.groq?.model, "meta-llama/llama-4-scout-17b-16e-instruct");

  // Newly added remote provider hosts join the allowlist; loopback hosts do not duplicate.
  const hosts = state.config.network.allowedHosts;
  for (const hostName of [
    "openrouter.ai",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "api.cloudflare.com",
    "api.groq.com",
  ]) {
    assert.ok(hosts.includes(hostName), hostName);
  }
  assert.equal(hosts.filter((entry) => entry === "127.0.0.1").length, 1);
  assert.equal(hosts.filter((entry) => entry === "localhost").length, 1);
  assert.equal(hosts.includes(""), false);

  // Profiles are persisted to disk.
  const persisted = loadConfig(configPath);
  assert.equal(persisted.providers.profiles.openrouter?.model, "google/gemini-2.5-flash");

  const byId = new Map(state.providers.map((item) => [item.id, item]));
  const zen = byId.get("opencode-zen");
  assert.ok(zen);
  assert.equal(zen.name, "OpenCode Zen");
  assert.equal(zen.discovered, true);
  assert.equal(zen.imageModels, 3);
  assert.equal(zen.modelImageCapable, true);
  assert.equal(zen.requiresKey, false);
  assert.equal(zen.online, null);

  const openrouter = byId.get("openrouter");
  assert.ok(openrouter);
  assert.equal(openrouter.name, "OpenRouter");
  assert.equal(openrouter.discovered, true);
  assert.equal(openrouter.online, null);
  assert.equal(openrouter.imageModels, 2);
  assert.equal(openrouter.modelImageCapable, true);
  assert.equal(openrouter.requiresKey, true);
  assert.equal(openrouter.consentRequired, true);
  assert.equal(openrouter.consentGiven, false);
  assert.ok(openrouter.blockers.some((item) => item.code === "consent_required"));

  const anthropic = byId.get("anthropic");
  assert.ok(anthropic);
  assert.equal(anthropic.transport, "direct");
  assert.equal(anthropic.requiresKey, true);
  assert.equal(anthropic.discovered, true);

  const groq = byId.get("groq");
  assert.ok(groq);
  assert.equal(groq.imageModels, 0);
  assert.equal(groq.modelImageCapable, true);
  assert.equal(groq.vision, true);
  assert.ok(groq.blockers.some((item) => item.code === "consent_required"));

  const freeApi = byId.get("free-api");
  assert.ok(freeApi);
  assert.equal(freeApi.local, true);
  assert.equal(freeApi.online, true);
  assert.equal(freeApi.imageModels, 1);
  assert.equal(freeApi.requiresKey, false);
  assert.equal(freeApi.consentRequired, false);
  assert.deepEqual(freeApi.blockers, []);
  assert.equal(freeApi.framesAllowed, false);

  const bonsai = byId.get("bonsai");
  assert.ok(bonsai);
  assert.equal(bonsai.local, true);
  assert.equal(bonsai.online, false);
  assert.ok(bonsai.blockers.some((item) => item.code === "missing_model"));

  // Built-in ollama is not in this catalog: discovery stays unknown.
  const ollama = byId.get("ollama");
  assert.ok(ollama);
  assert.equal(ollama.discovered, false);
  assert.equal(ollama.online, null);
  assert.equal(ollama.imageModels, 0);
  assert.equal(ollama.modelImageCapable, null);
  assert.equal(ollama.requiresKey, false);
  host.dispose();
});

test("catalog: refresh never overwrites existing profiles and flags non-image custom models", async () => {
  const configPath = testConfigPath();
  const host = new AgentHost({
    configPath,
    helper: null,
    loadCatalog: async () => sampleCatalog(),
  });
  const customProfile = {
    preset: "openrouter",
    transport: "direct",
    baseUrl: "https://custom-proxy.example/v1",
    model: "my-own-model",
    local: false,
    vision: true,
    consentToSendFrames: true,
    maxTokens: 4096,
    temperature: 0.7,
    reasoningEffort: "auto",
  };
  const setup = host.updateConfig({
    providers: {
      profiles: {
        openrouter: customProfile,
        deepseek: { model: "custom-deepseek", maxTokens: 2048 },
      },
    },
  });
  assert.equal(setup.ok, true);

  const result = await host.refreshCatalog();
  assert.equal(result.ok, true);
  const state = host.getState();
  assert.deepEqual(state.config.providers.profiles.openrouter, customProfile);
  assert.equal(state.config.providers.profiles.deepseek?.model, "custom-deepseek");
  assert.equal(state.config.providers.profiles.deepseek?.maxTokens, 2048);
  // Existing allowed hosts were not rewritten.
  assert.equal(state.config.network.allowedHosts.includes("custom-proxy.example"), false);

  const summaries = new Map(state.providers.map((item) => [item.id, item]));
  const custom = summaries.get("openrouter");
  assert.ok(custom);
  assert.equal(custom.model, "my-own-model");
  assert.equal(custom.discovered, true);
  assert.equal(custom.modelImageCapable, true);
  assert.equal(custom.requiresKey, true);
  assert.equal(custom.blockers.some((item) => item.code === "model_not_image_capable"), false);
  const deepseek = summaries.get("deepseek");
  assert.ok(deepseek);
  assert.equal(deepseek.discovered, true);
  assert.equal(deepseek.modelImageCapable, false);
  assert.equal(deepseek.blockers.some((item) => item.code === "model_not_image_capable"), false);
  host.dispose();
});

test("catalog: refresh reconciles stale vision flags for existing non-custom profiles", async () => {
  const configPath = testConfigPath();
  const catalog = makeCatalog([
    provider("openrouter", {
      name: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      models: [
        { id: "vision-model", name: "vision-model", free: false, vision: true },
        { id: "text-model", name: "text-model", free: false, vision: false },
      ],
    }),
  ]);
  // Stale flags: a text-only model marked vision=true on a preset profile, and
  // a custom profile whose flags must never be overwritten by the catalog.
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        version: 1,
        providers: {
          active: "openrouter",
          profiles: {
            openrouter: {
              preset: "openrouter",
              transport: "auto",
              baseUrl: "https://openrouter.ai/api/v1",
              model: "text-model",
              local: false,
              vision: true,
              consentToSendFrames: true,
              maxTokens: 1024,
              temperature: 0.2,
              reasoningEffort: "auto",
            },
            "custom-id": {
              preset: "custom",
              transport: "direct",
              baseUrl: "https://proxy.example/v1",
              model: "text-model",
              local: false,
              vision: true,
              consentToSendFrames: false,
              maxTokens: 1024,
              temperature: 0.2,
              reasoningEffort: "auto",
            },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const host = new AgentHost({
    configPath,
    helper: null,
    loadCatalog: async () => catalog,
  });
  assert.equal(loadConfig(configPath).providers.profiles.openrouter?.vision, true);
  const refreshed = await host.refreshCatalog();
  assert.equal(refreshed.ok, true);
  const state = host.getState();
  assert.equal(state.config.providers.profiles.openrouter?.vision, false);
  assert.equal(state.config.providers.profiles["custom-id"]?.vision, true);
  assert.equal(loadConfig(configPath).providers.profiles.openrouter?.vision, false);
  assert.equal(state.providers.find((item) => item.id === "openrouter")?.modelImageCapable, false);
  host.dispose();
});

test("catalog: errors keep the last known providers and concurrent refreshes share one load", async () => {
  const configPath = testConfigPath();
  let mode: "ok" | "error" | "throw" = "throw";
  let loads = 0;
  const host = new AgentHost({
    configPath,
    helper: null,
    loadCatalog: async () => {
      loads += 1;
      if (mode === "throw") throw new Error("cli patladı");
      if (mode === "error") {
        return {
          generatedAt: 2000,
          source: "opencode",
          providers: [],
          error: "OpenCode CLI bulunamadı.",
        };
      }
      return makeCatalog([provider("mistral", { name: "Mistral", baseUrl: "https://api.mistral.ai/v1" })], 1500);
    },
  });

  const thrown = await host.refreshCatalog();
  assert.equal(thrown.ok, false);
  assert.match(thrown.errors[0] ?? "", /cli patladı/);
  assert.equal(host.getState().catalog.providers.length, 0);
  assert.equal(host.getState().config.providers.profiles.mistral, undefined);

  mode = "ok";
  const ok = await host.refreshCatalog();
  assert.equal(ok.ok, true);
  assert.equal(host.getState().catalog.providers.length, 1);
  assert.equal(host.getState().config.providers.profiles.mistral?.transport, "direct");

  mode = "error";
  const failed = await host.refreshCatalog();
  assert.equal(failed.ok, false);
  assert.match(failed.errors[0] ?? "", /OpenCode CLI bulunamadı/);
  // Last known providers survive a transient discovery error, with its error attached.
  assert.deepEqual(host.getState().catalog.providers.map((item) => item.id), ["mistral"]);
  assert.equal(host.getState().catalog.error, "OpenCode CLI bulunamadı.");

  // Two concurrent refreshes share one in-flight discovery.
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let concurrentLoads = 0;
  const concurrent = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    loadCatalog: async () => {
      concurrentLoads += 1;
      await gate;
      return sampleCatalog();
    },
  });
  const first = concurrent.refreshCatalog();
  const second = concurrent.refreshCatalog();
  assert.equal(first, second);
  assert.equal(concurrentLoads, 1);
  release?.();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.ok, true);
  assert.equal(secondResult.ok, true);
  assert.equal(concurrentLoads, 1);

  // Disposal during an in-flight refresh settles without mutating config.
  let finishDisposed: (() => void) | undefined;
  const disposedGate = new Promise<void>((resolve) => {
    finishDisposed = resolve;
  });
  const disposedHost = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    loadCatalog: async () => {
      await disposedGate;
      return sampleCatalog();
    },
  });
  const pending = disposedHost.refreshCatalog();
  disposedHost.dispose();
  finishDisposed?.();
  const disposedResult = await pending;
  assert.equal(disposedResult.ok, false);
  assert.match(disposedResult.errors[0] ?? "", /disposed/i);

  concurrent.dispose();
  host.dispose();
});

test("catalog: selectProvider and selectModel allow any chat model while keeping validation", async () => {
  const configPath = testConfigPath();
  const states: HostState[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    loadCatalog: async () => sampleCatalog(),
    emit: (channel: HostChannel, payload: unknown) => {
      if (channel === "skyfall:state") states.push(payload as HostState);
    },
  });
  await host.refreshCatalog();

  // Unknown provider or invalid type still fail; zero-vision provider (groq) is now selectable.
  assert.equal(host.selectProvider("missing").ok, false);
  assert.equal(host.selectProvider(42).ok, false);
  assert.equal(host.selectProvider("groq").ok, true);
  assert.equal(host.getState().config.providers.active, "groq");

  const beforeEvents = states.length;
  const selected = host.selectProvider("openrouter");
  assert.equal(selected.ok, true);
  assert.ok(states.length > beforeEvents);
  let state = host.getState();
  assert.equal(state.config.providers.active, "openrouter");
  assert.equal(state.config.providers.profiles.openrouter?.model, "google/gemini-2.5-flash");
  assert.equal(state.config.providers.profiles.openrouter?.vision, true);
  assert.equal(loadConfig(configPath).providers.active, "openrouter");
  // Selecting a provider is not consent and does not invent an API key.
  assert.equal(state.config.privacy.providerConsent.openrouter, false);
  assert.ok(
    state.providers
      .find((item) => item.id === "openrouter")
      ?.blockers.some((item) => item.code === "consent_required"),
  );

  // Empty, non-string, and unknown-provider models are still rejected; any valid model ID is accepted.
  assert.equal(host.selectModel("openrouter", "").ok, false);
  assert.equal(host.selectModel("openrouter", 7).ok, false);
  assert.equal(host.selectModel("missing", "x").ok, false);
  assert.equal(host.selectModel("groq", "llama-4-scout").ok, true);
  assert.equal(host.selectModel("ollama", "qwen2.5vl:7b").ok, true);
  assert.equal(host.selectModel("openrouter", "openrouter/text-only").ok, true);
  assert.equal(host.getState().config.providers.profiles.openrouter?.model, "openrouter/text-only");

  // A catalog image-capable model is accepted and persisted.
  const paid = host.selectModel("openrouter", "openrouter/paid-vision");
  assert.equal(paid.ok, true);
  state = host.getState();
  assert.equal(state.config.providers.profiles.openrouter?.model, "openrouter/paid-vision");
  assert.equal(state.config.providers.profiles.openrouter?.vision, true);
  assert.equal(state.providers.find((item) => item.id === "openrouter")?.modelImageCapable, true);
  assert.equal(loadConfig(configPath).providers.profiles.openrouter?.model, "openrouter/paid-vision");

  // The mapped opencode catalog backs opencode-zen, and manual model IDs also work.
  assert.equal(host.selectModel("opencode-zen", "other-vision").ok, true);
  assert.equal(host.getState().config.providers.profiles["opencode-zen"]?.model, "other-vision");
  assert.equal(host.selectModel("opencode-zen", "custom-model-id").ok, true);

  // A provider with an empty model is still refused at run time with missing_model.
  host.updateConfig({
    providers: { active: "bonsai" },
  });
  assert.deepEqual(host.run("do it"), {
    accepted: false,
    code: "missing_model",
    message: "Select or enter a model ID first.",
  });
  host.dispose();
});

test("catalog: discovered profiles accept API keys and gateway profiles need no Skyfall key", async () => {
  const configPath = testConfigPath();
  const host = new AgentHost({
    configPath,
    helper: null,
    loadCatalog: async () => sampleCatalog(),
  });
  assert.equal((await host.setApiKey("mistral", "sk-before-discovery")).ok, false);
  await host.refreshCatalog();

  // API keys work for built-in direct profiles immediately.
  const saved = await host.setApiKey("openrouter", "sk-openrouter-test-key");
  assert.equal(saved.ok, true);
  const openrouter = host.getState().providers.find((item) => item.id === "openrouter");
  assert.ok(openrouter);
  assert.equal(openrouter.apiKeyConfigured, true);
  // State never contains the raw key.
  assert.equal(JSON.stringify(host.getState()).includes("sk-openrouter-test-key"), false);
  assert.deepEqual(openrouter.blockers.map((item) => item.code), ["consent_required"]);
  host.updateConfig({ privacy: { providerConsent: { openrouter: true } } });
  assert.deepEqual(
    host.getState().providers.find((item) => item.id === "openrouter")?.blockers,
    [],
  );
  assert.equal((await host.clearApiKey("openrouter")).ok, true);
  // Direct presets require a Skyfall API key once cleared.
  assert.deepEqual(
    host.getState().providers.find((item) => item.id === "openrouter")?.blockers.map((item) => item.code),
    ["missing_api_key"],
  );

  // Gateway-only profiles never ask for a Skyfall API key.
  const cf = host.getState().providers.find((item) => item.id === "cloudflare-workers-ai");
  assert.ok(cf);
  assert.equal(cf.requiresKey, false);
  assert.deepEqual(cf.blockers.map((item) => item.code), ["consent_required"]);
  host.updateConfig({ privacy: { providerConsent: { "cloudflare-workers-ai": true } } });
  assert.deepEqual(
    host.getState().providers.find((item) => item.id === "cloudflare-workers-ai")?.blockers,
    [],
  );
  host.dispose();
});

function fakeGatewayRunner(options: { plannerReply: string }): {
  runner: OpenCodeRunner;
  calls: Array<{ method: string; path: string; body: unknown }>;
} {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const runner: OpenCodeRunner = async (_binary, args) => {
    const method = args[1] ?? "";
    const path = args[2] ?? "";
    const dataIndex = args.indexOf("--data");
    const body = dataIndex >= 0 ? JSON.parse(args[dataIndex + 1] ?? "null") : undefined;
    calls.push({ method, path, body });
    const json = (value: unknown) => ({
      stdout: JSON.stringify(value),
      stderr: "",
      exitCode: 0,
    });
    if (method === "POST" && path === "/api/experimental/generate/text") {
      const prompt = String((body as { prompt?: unknown } | undefined)?.prompt ?? "");
      const isProbe = prompt.startsWith("You are a connection probe.");
      return json({ data: { text: isProbe ? "OK" : options.plannerReply } });
    }
    if (method === "POST" && path === "/api/session") {
      return json({ data: { id: "ses_probe_1" } });
    }
    if (method === "POST" && path === "/api/session/ses_probe_1/prompt") {
      return json({});
    }
    if (method === "GET" && path === "/api/session/ses_probe_1/message") {
      return json({
        data: [
          {
            type: "assistant",
            finish: "stop",
            content: [{ type: "text", text: "OK" }],
          },
        ],
      });
    }
    if (method === "DELETE" && path === "/api/session/ses_probe_1") {
      return json({});
    }
    return { stdout: "", stderr: `unexpected ${method} ${path}`, exitCode: 1 };
  };
  return { runner, calls };
}

test("catalog: gateway profiles are probed and run through the default gateway transport", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const gateway = fakeGatewayRunner({
    plannerReply: '{"action":"done","message":"gateway ok"}\n',
  });
  const host = new AgentHost({
    configPath,
    helper: null,
    loadCatalog: async () => sampleCatalog(),
    gatewayRunner: gateway.runner,
    gatewayBinary: "fake-opencode",
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
  });
  await host.refreshCatalog();
  host.updateConfig({
    providers: {
      profiles: {
        anthropic: { transport: "gateway", model: "claude-vision" },
      },
    },
  });

  // Probe is still policy-gated by consent and makes no CLI calls before it.
  const blocked = await host.testProvider("anthropic");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.capability?.blocked, true);
  assert.ok(blocked.capability?.blockers.some((item) => item.code === "consent_required"));
  assert.equal(gateway.calls.length, 0);

  host.updateConfig({ privacy: { providerConsent: { anthropic: true } } });
  const tested = await host.testProvider("anthropic");
  assert.equal(tested.ok, true);
  assert.ok(tested.capability);
  assert.equal(tested.capability.blocked, false);
  assert.equal(tested.capability.reachable, true);
  assert.equal(tested.capability.authOk, true);
  assert.equal(tested.capability.textOk, true);
  assert.equal(tested.capability.visionSupported, true);
  assert.equal(tested.capability.modelListed, true);
  assert.deepEqual(tested.capability.errors, []);

  const sessionCreate = gateway.calls.find((call) => call.path === "/api/session");
  assert.ok(sessionCreate);
  assert.deepEqual((sessionCreate.body as { model?: unknown }).model, {
    providerID: "anthropic",
    id: "claude-vision",
  });
  const visionPrompt = gateway.calls.find((call) => call.path.endsWith("/prompt"));
  assert.ok(visionPrompt);
  const files = (visionPrompt.body as { files?: Array<{ name?: string; uri?: string }> }).files;
  assert.equal(files?.length, 1);
  assert.equal(files?.[0]?.name, "skyfall-frame-1.png");
  assert.match(files?.[0]?.uri ?? "", /^data:image\/png;base64,/);
  const deletes = gateway.calls.filter((call) => call.method === "DELETE");
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0]?.path, "/api/session/ses_probe_1");

  // Default factory routes gateway transport with the OpenCode provider id.
  const callsBeforeRun = gateway.calls.length;
  assert.equal(host.selectProvider("anthropic").ok, true);
  assert.deepEqual(host.run("do the gateway thing"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  assert.equal(finished.message, "gateway ok");
  const started = events.find((event) => event.type === "run_started");
  assert.ok(started && started.type === "run_started");
  assert.equal(started.providerId, "anthropic");
  assert.equal(started.model, "claude-vision");
  const runCalls = gateway.calls.slice(callsBeforeRun);
  const generate = runCalls.find((call) => call.path === "/api/experimental/generate/text");
  assert.ok(generate);
  assert.deepEqual((generate.body as { model?: unknown }).model, {
    providerID: "anthropic",
    id: "claude-vision",
  });
  await waitFor(() => host.getState().agent.running === false);
  assert.ok(host.getState().providers.find((item) => item.id === "anthropic")?.capability?.ok);
  host.dispose();
});

test("catalog: built-in auto profile without a Skyfall key runs and probes keyless through the gateway", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const gateway = fakeGatewayRunner({
    plannerReply: '{"action":"done","message":"keyless gateway ok"}\n',
  });
  const host = new AgentHost({
    configPath,
    helper: null,
    gatewayRunner: gateway.runner,
    gatewayBinary: "fake-opencode",
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
  });
  // Default config: opencode-zen is active, auto transport, no Skyfall key.
  const zen = host.getState().providers.find((item) => item.id === "opencode-zen");
  assert.ok(zen);
  assert.equal(zen.requiresKey, false);
  assert.deepEqual(zen.blockers.map((item) => item.code), ["consent_required"]);

  // Consent still gates the probe; zero CLI calls before opt-in.
  const blocked = await host.testProvider("opencode-zen");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.capability?.blocked, true);
  assert.equal(gateway.calls.length, 0);

  host.updateConfig({ privacy: { providerConsent: { "opencode-zen": true } } });
  const tested = await host.testProvider("opencode-zen");
  assert.equal(tested.ok, true);
  assert.equal(tested.capability?.visionSupported, true);
  assert.equal(tested.capability?.textOk, true);
  const sessionCreate = gateway.calls.find((call) => call.path === "/api/session");
  assert.ok(sessionCreate);
  assert.deepEqual((sessionCreate.body as { model?: unknown }).model, {
    providerID: "opencode",
    id: "deepseek-v4.1-flash-free",
  });

  const beforeRun = gateway.calls.length;
  assert.deepEqual(host.run("keyless task"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  assert.equal(finished.message, "keyless gateway ok");
  const started = events.find((event) => event.type === "run_started");
  assert.ok(started && started.type === "run_started");
  assert.equal(started.providerId, "opencode-zen");
  const generate = gateway.calls
    .slice(beforeRun)
    .find((call) => call.path === "/api/experimental/generate/text");
  assert.ok(generate);
  assert.deepEqual((generate.body as { model?: unknown }).model, {
    providerID: "opencode",
    id: "deepseek-v4.1-flash-free",
  });
  await waitFor(() => host.getState().agent.running === false);
  host.dispose();
});

test("catalog: auto transport falls back to the gateway when the direct endpoint fails", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const gateway = fakeGatewayRunner({
    plannerReply: '{"action":"done","message":"auto fallback ok"}\n',
  });
  const host = new AgentHost({
    configPath,
    helper: null,
    loadCatalog: async () => sampleCatalog(),
    gatewayRunner: gateway.runner,
    gatewayBinary: "fake-opencode",
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
  });
  await host.refreshCatalog();
  // Point the auto-transport profile at a refused loopback port so the direct
  // OpenAI-compatible attempt fails fast, then the gateway takes over.
  const setup = host.updateConfig({
    providers: {
      profiles: {
        openrouter: {
          transport: "auto",
          baseUrl: "http://127.0.0.1:1/v1",
          model: "openrouter/free-vision",
        },
      },
    },
    privacy: { providerConsent: { openrouter: true } },
  });
  assert.equal(setup.ok, true);
  assert.equal((await host.setApiKey("openrouter", "sk-or-test-key")).ok, true);
  assert.equal(host.selectProvider("openrouter").ok, true);

  const callsBeforeRun = gateway.calls.length;
  assert.deepEqual(host.run("auto transport task"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  assert.equal(finished.message, "auto fallback ok");
  const started = events.find((event) => event.type === "run_started");
  assert.ok(started && started.type === "run_started");
  assert.equal(started.providerId, "openrouter");
  assert.equal(started.model, "openrouter/free-vision");
  const generate = gateway.calls
    .slice(callsBeforeRun)
    .find((call) => call.path === "/api/experimental/generate/text");
  assert.ok(generate);
  assert.deepEqual((generate.body as { model?: unknown }).model, {
    providerID: "openrouter",
    id: "openrouter/free-vision",
  });
  await waitFor(() => host.getState().agent.running === false);
  host.dispose();
});
