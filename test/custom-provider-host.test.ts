import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentHost } from "../src/desktop/host.ts";
import { canSendFramesToProvider } from "../src/desktop/policy.ts";
import type { AgentEventView, HostChannel, HostState } from "../src/desktop/bridge.ts";
import { catalogProviderFor } from "../src/desktop/renderer/provider-models.ts";
import type { SecretVault } from "../src/config/vault.ts";
import type {
  DiscoveredModel,
  DiscoveredProvider,
  ProviderCatalog,
} from "../src/providers/discovery.ts";

class MemoryVault implements SecretVault {
  readonly persistent = true;
  readonly entries = new Map<string, string>();
  failSetFor: string | null = null;

  load(): Record<string, string> {
    return Object.fromEntries(this.entries);
  }

  set(providerId: string, key: string): void {
    if (this.failSetFor === providerId) throw new Error("vault write failed");
    this.entries.set(providerId, key);
  }

  clear(providerId: string): void {
    this.entries.delete(providerId);
  }
}

function testConfigPath(): string {
  const dir = join(tmpdir(), "opencode", "skyfall-tests", "custom-provider", randomUUID());
  mkdirSync(dir, { recursive: true });
  return join(dir, "config.json");
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: {
    model?: string;
    stream?: boolean;
    messages?: Array<{ role?: string; content?: unknown }>;
  } | null;
}

interface MockServer {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

const DONE_REPLY = '{"action":"done","message":"merhaba"}\n';
const JSON_REPLY = '{"action":"done","message":"json yol"}\n';
const PROBE_USER = "Reply with the single word: OK";

async function startMockServer(): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      let body: RecordedRequest["body"] = null;
      if (raw) {
        try {
          body = JSON.parse(raw) as RecordedRequest["body"];
        } catch {
          body = null;
        }
      }
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        body,
      });
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "demo-model" }, { id: "json-model" }] }));
        return;
      }
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `no route ${req.method} ${req.url}` } }));
        return;
      }
      const messages = Array.isArray(body?.messages) ? body.messages : [];
      const last = messages[messages.length - 1];
      const isTextProbe = last?.content === PROBE_USER;
      if (body?.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }),
        );
        return;
      }
      if (body?.model === "json-model") {
        // Simulates a server that ignores stream:true and answers with one
        // JSON document instead of SSE.
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: isTextProbe ? "OK" : JSON_REPLY,
                },
              },
            ],
          }),
        );
        return;
      }
      const content = isTextProbe ? "OK" : DONE_REPLY;
      const half = Math.ceil(content.length / 2);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const part of [content.slice(0, half), content.slice(half)]) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Mock server has no port.");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function model(id: string): DiscoveredModel {
  return { id, name: id, free: false };
}

function discoveredProvider(
  id: string,
  models: DiscoveredModel[],
  overrides: Partial<DiscoveredProvider> = {},
): DiscoveredProvider {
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

const KEY = "sk-custom-secret-424242";

test("custom provider: add with base URL + key, probe, and run against a real local server", async () => {
  const mock = await startMockServer();
  const configPath = testConfigPath();
  const vault = new MemoryVault();
  const events: AgentEventView[] = [];
  const states: HostState[] = [];
  const host = new AgentHost({
    configPath,
    vault,
    helper: null,
    emit: (channel: HostChannel, payload: unknown) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      if (channel === "skyfall:state") states.push(payload as HostState);
    },
  });
  try {
    const added = await host.addProvider({
      id: "My Server!",
      baseUrl: `${mock.baseUrl}/`,
      model: "demo-model",
      apiKey: KEY,
      consent: false,
    });
    assert.equal(added.ok, true);
    assert.ok(added.state);
    const state = host.getState();
    assert.equal(state.config.providers.active, "my-server");
    const profile = state.config.providers.profiles["my-server"];
    assert.deepEqual(profile, {
      preset: "custom",
      transport: "direct",
      baseUrl: mock.baseUrl,
      model: "demo-model",
      local: true,
      vision: true,
      consentToSendFrames: false,
      maxTokens: 4096,
      temperature: 0.2,
      reasoningEffort: "auto",
    });
    assert.equal(vault.entries.get("my-server"), KEY);
    // The key never lands in the persisted config or in state.
    const persisted = readFileSync(configPath, "utf8");
    assert.equal(persisted.includes(KEY), false);
    assert.equal(persisted.includes("my-server"), true);
    assert.equal(JSON.stringify(states).includes(KEY), false);

    const summary = state.providers.find((provider) => provider.id === "my-server");
    assert.ok(summary);
    assert.equal(summary.active, true);
    assert.equal(summary.local, true);
    assert.equal(summary.requiresKey, false);
    assert.equal(summary.consentRequired, false);
    assert.equal(summary.apiKeyConfigured, true);
    assert.equal(summary.discovered, false);
    assert.equal(summary.modelImageCapable, null);
    assert.deepEqual(summary.blockers, []);
    assert.equal(state.config.network.allowedHosts.filter((h) => h === "127.0.0.1").length, 1);

    // Capability probe: /models, streaming text probe and non-streaming vision probe.
    const tested = await host.testProvider("my-server");
    assert.equal(tested.ok, true);
    assert.ok(tested.capability);
    assert.equal(tested.capability.ok, true);
    assert.equal(tested.capability.blocked, false);
    assert.equal(tested.capability.reachable, true);
    assert.equal(tested.capability.authOk, true);
    assert.equal(tested.capability.textOk, true);
    assert.equal(tested.capability.modelListed, true);
    assert.equal(tested.capability.visionSupported, true);
    assert.equal(JSON.stringify(tested).includes(KEY), false);
    assert.deepEqual(
      mock.requests.map((request) => `${request.method} ${request.url}`),
      [
        "GET /v1/models",
        "POST /v1/chat/completions",
        "POST /v1/chat/completions",
      ],
    );
    assert.ok(mock.requests.every((request) => request.authorization === `Bearer ${KEY}`));
    assert.equal(mock.requests[1]?.body?.stream, true);
    assert.equal(mock.requests[2]?.body?.stream, false);

    // Running a task streams through the same custom provider and completes.
    events.length = 0;
    const accepted = host.run("ekranı kontrol et");
    assert.deepEqual(accepted, { accepted: true });
    await waitFor(() => events.some((event) => event.type === "finished"));
    const finished = events.find((event) => event.type === "finished");
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "done");
    assert.equal(finished.message, "merhaba");
    const runRequest = mock.requests[3];
    assert.equal(runRequest?.body?.model, "demo-model");
    const runUser = runRequest?.body?.messages?.[1]?.content;
    assert.equal(typeof runUser, "string");
    assert.ok(String(runUser).includes("ekranı kontrol et"));
    await waitFor(() => host.getState().agent.running === false);

    // A server that ignores stream:true and answers with plain JSON still works.
    const jsonAdded = await host.addProvider({
      id: "json-llm",
      baseUrl: mock.baseUrl,
      model: "json-model",
      apiKey: KEY,
    });
    assert.equal(jsonAdded.ok, true);
    assert.equal(host.getState().config.providers.active, "json-llm");
    const jsonTest = await host.testProvider("json-llm");
    assert.equal(jsonTest.ok, true);
    assert.equal(jsonTest.capability?.textOk, true);
    events.length = 0;
    assert.deepEqual(host.run("json ile çalış"), { accepted: true });
    await waitFor(() => events.some((event) => event.type === "finished"));
    const jsonFinished = events.find((event) => event.type === "finished");
    assert.ok(jsonFinished && jsonFinished.type === "finished");
    assert.equal(jsonFinished.status, "done");
    assert.equal(jsonFinished.message, "json yol");
    await waitFor(() => host.getState().agent.running === false);

    // A pasted full /chat/completions endpoint must not double the path.
    const beforeFull = mock.requests.length;
    const fullAdded = await host.addProvider({
      id: "full-endpoint",
      baseUrl: `${mock.baseUrl}/chat/completions`,
      model: "demo-model",
      apiKey: KEY,
    });
    assert.equal(fullAdded.ok, true);
    const fullTest = await host.testProvider("full-endpoint");
    assert.equal(fullTest.ok, true);
    const fullPaths = mock.requests.slice(beforeFull).map((r) => `${r.method} ${r.url}`);
    assert.deepEqual(fullPaths, [
      "GET /v1/models",
      "POST /v1/chat/completions",
      "POST /v1/chat/completions",
    ]);
    host.dispose();
  } finally {
    await mock.close();
  }
});

test("custom provider: cloud consent is explicit, validation is strict and vault failures roll back", async () => {
  const configPath = testConfigPath();
  const vault = new MemoryVault();
  let fetchCalls = 0;
  const fetchImpl = (async () => {
    fetchCalls += 1;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const host = new AgentHost({
    configPath,
    vault,
    helper: null,
    capabilityFetchImpl: fetchImpl,
  });
  try {
    const badInputs: unknown[] = [
      null,
      [],
      "text",
      { id: "", baseUrl: "https://api.example.test/v1", model: "m" },
      { id: "!!!", baseUrl: "https://api.example.test/v1", model: "m" },
      { id: "no-url", baseUrl: "", model: "m" },
      { id: "bad-url", baseUrl: "ftp://api.example.test/v1", model: "m" },
      { id: "no-model", baseUrl: "https://api.example.test/v1", model: " " },
      { id: "deepseek", baseUrl: "https://api.example.test/v1", model: "m" },
    ];
    for (const input of badInputs) {
      const result = await host.addProvider(input);
      assert.equal(result.ok, false, JSON.stringify(input));
    }
    assert.equal(host.getState().config.providers.active, "opencode-zen");

    const cloudKey = "sk-cloud-secret-777";
    const added = await host.addProvider({
      id: "cloud-proxy",
      baseUrl: "https://api.example.test/v1",
      model: "vision-1",
      apiKey: cloudKey,
    });
    assert.equal(added.ok, true);
    let state = host.getState();
    assert.equal(state.config.providers.active, "cloud-proxy");
    const profile = state.config.providers.profiles["cloud-proxy"];
    assert.equal(profile?.preset, "custom");
    assert.equal(profile?.local, false);
    assert.equal(profile?.transport, "direct");
    assert.equal(vault.entries.get("cloud-proxy"), cloudKey);
    assert.ok(state.config.network.allowedHosts.includes("api.example.test"));
    let summary = state.providers.find((provider) => provider.id === "cloud-proxy");
    assert.ok(summary);
    assert.equal(summary.local, false);
    assert.equal(summary.requiresKey, true);
    assert.equal(summary.consentGiven, false);
    assert.equal(summary.apiKeyConfigured, true);
    assert.deepEqual(summary.blockers.map((blocker) => blocker.code), ["consent_required"]);
    assert.equal(JSON.stringify(added).includes(cloudKey), false);

    // A key alone never grants consent: the probe stays local and sends nothing.
    const blockedTest = await host.testProvider("cloud-proxy");
    assert.equal(blockedTest.ok, false);
    assert.equal(blockedTest.capability?.blocked, true);
    assert.deepEqual(
      blockedTest.capability?.blockers.map((blocker) => blocker.code),
      ["consent_required"],
    );
    assert.equal(fetchCalls, 0);
    const blockedRun = host.run("buluta gitmemeli");
    assert.equal(blockedRun.accepted, false);
    if (!blockedRun.accepted) assert.equal(blockedRun.code, "consent_required");
    assert.equal(fetchCalls, 0);

    // Explicit consent clears the blocker while the key is kept in the vault.
    host.updateConfig({
      privacy: { providerConsent: { "cloud-proxy": true } },
      agent: { mode: "dry_run" },
    });
    summary = host.getState().providers.find((provider) => provider.id === "cloud-proxy");
    assert.deepEqual(summary?.blockers, []);
    assert.equal(summary?.consentGiven, true);

    // Adding with explicit consent works without a key, and the missing key blocks.
    assert.equal(
      (await host.addProvider({
        id: "consented",
        baseUrl: "https://second.example.test/v1",
        model: "vision-2",
        consent: true,
      })).ok,
      true,
    );
    state = host.getState();
    summary = state.providers.find((provider) => provider.id === "consented");
    assert.deepEqual(summary?.blockers.map((blocker) => blocker.code), ["missing_api_key"]);
    await host.setApiKey("consented", "sk-consented-key");
    summary = host.getState().providers.find((provider) => provider.id === "consented");
    assert.deepEqual(summary?.blockers, []);

    // A vault write failure aborts the whole add: no profile, host or key leak.
    vault.failSetFor = "broken-cloud";
    const failed = await host.addProvider({
      id: "broken-cloud",
      baseUrl: "https://broken.example.test/v1",
      model: "m",
      apiKey: "sk-broken-secret",
    });
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.match(failed.errors[0] ?? "", /vault write failed/);
    state = host.getState();
    assert.equal(Object.hasOwn(state.config.providers.profiles, "broken-cloud"), false);
    assert.equal(state.config.network.allowedHosts.includes("broken.example.test"), false);
    assert.equal(vault.entries.has("broken-cloud"), false);
    assert.equal(JSON.stringify(state).includes("sk-broken-secret"), false);

    // Removing a custom profile clears its key, consent and fallback references.
    host.updateConfig({ providers: { fallback: ["cloud-proxy", "ollama"] } });
    assert.equal(host.selectProvider("cloud-proxy").ok, true);
    assert.equal((await host.removeProvider("opencode-zen")).ok, false);
    assert.equal((await host.removeProvider("nope")).ok, false);
    assert.equal((await host.removeProvider(42)).ok, false);
    const removed = await host.removeProvider("cloud-proxy");
    assert.equal(removed.ok, true);
    state = host.getState();
    assert.equal(Object.hasOwn(state.config.providers.profiles, "cloud-proxy"), false);
    assert.equal(state.config.providers.fallback.includes("cloud-proxy"), false);
    assert.equal(Object.hasOwn(state.config.privacy.providerConsent, "cloud-proxy"), false);
    assert.equal(vault.entries.has("cloud-proxy"), false);
    assert.equal(state.config.providers.active, "opencode-zen");
    assert.equal(state.providers.some((provider) => provider.id === "cloud-proxy"), false);
    assert.equal(JSON.stringify(removed).includes(cloudKey), false);
    host.dispose();
  } finally {
    vault.entries.clear();
  }
});

test("custom provider: catalog-colliding id stays self-contained while preset profiles stay gated", async () => {
  const configPath = testConfigPath();
  const vault = new MemoryVault();
  const catalog: ProviderCatalog = {
    generatedAt: 1000,
    source: "opencode",
    providers: [
      discoveredProvider("opencode", [model("zen-vision")], {
        baseUrl: "https://opencode.ai/zen/v1",
      }),
      discoveredProvider("deepseek", [model("deepseek-chat")], {
        baseUrl: "https://api.deepseek.com",
      }),
      discoveredProvider("mistral", [model("mistral/free-vision")], {
        baseUrl: "https://api.mistral.ai/v1",
      }),
    ],
  };
  const host = new AgentHost({
    configPath,
    vault,
    helper: null,
    loadCatalog: async () => catalog,
  });
  try {
    // `mistral` is not in the default profile set, so a custom profile may
    // claim that id before the catalog is refreshed.
    const added = await host.addProvider({
      id: "mistral",
      baseUrl: "https://api.first.example/v1",
      model: "my-model",
      consent: true,
      apiKey: "sk-mistral-proxy",
    });
    assert.equal(added.ok, true);
    assert.ok(host.getState().config.network.allowedHosts.includes("api.first.example"));

    const refreshed = await host.refreshCatalog();
    assert.equal(refreshed.ok, true);
    const state = host.getState();
    const profile = state.config.providers.profiles.mistral;
    assert.equal(profile?.preset, "custom");
    assert.equal(profile?.baseUrl, "https://api.first.example/v1");
    assert.equal(profile?.model, "my-model");
    // The catalog still lists its own mistral entry, but the custom
    // profile ignores catalog model gating.
    assert.ok(state.catalog.providers.some((provider) => provider.id === "mistral"));
    let summary = state.providers.find((provider) => provider.id === "mistral");
    assert.ok(summary);
    assert.equal(summary.discovered, false);
    assert.equal(summary.modelImageCapable, null);
    assert.deepEqual(summary.blockers, []);

    // Manual model selection and provider activation work without a catalog.
    assert.equal(host.selectModel("mistral", "other-model").ok, true);
    assert.equal(host.selectModel("mistral", "   ").ok, false);
    assert.equal(host.selectModel("mistral", "x".repeat(201)).ok, false);
    {
      const s = host.getState();
      assert.equal(s.config.providers.profiles.mistral?.model, "other-model");
      assert.equal(s.config.providers.profiles.mistral?.vision, true);
    }
    const selected = host.selectProvider("mistral");
    assert.equal(selected.ok, true);
    summary = host.getState().providers.find((provider) => provider.id === "mistral");
    assert.equal(summary?.active, true);
    assert.equal(summary?.model, "other-model");

    // Editing a custom profile's base URL adds the new host automatically.
    const moved = host.updateConfig({
      providers: { profiles: { mistral: { baseUrl: "https://api.second.example/v1" } } },
    });
    assert.equal(moved.ok, true);
    assert.ok(host.getState().config.network.allowedHosts.includes("api.second.example"));
    assert.equal(host.selectModel("mistral", "third-model").ok, true);
    assert.equal(host.getState().config.providers.profiles.mistral?.model, "third-model");

    // Preset/catalog profiles accept any manual model ID and auto-allow explicitly edited baseUrl.
    assert.equal(host.selectModel("deepseek", "custom-model").ok, true);
    assert.equal(host.selectModel("deepseek", "deepseek-chat").ok, true);
    host.updateConfig({
      providers: { profiles: { deepseek: { baseUrl: "https://proxy.example.test/v1" } } },
    });
    assert.equal(
      host.getState().config.network.allowedHosts.includes("proxy.example.test"),
      true,
    );
    host.dispose();
  } finally {
    vault.entries.clear();
  }
});

test("custom provider: frame consent is explicit and cloud sharing needs both consents", async () => {
  const configPath = testConfigPath();
  const vault = new MemoryVault();
  const host = new AgentHost({ configPath, vault, helper: null });
  try {
    // Loopback: frame consent alone allows frames; cloud frame sharing stays off.
    const local = await host.addProvider({
      id: "local-vision",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5vl:7b",
      consentToSendFrames: true,
    });
    assert.equal(local.ok, true);
    let state = host.getState();
    let profile = state.config.providers.profiles["local-vision"];
    assert.equal(profile?.local, true);
    assert.equal(profile?.vision, true);
    assert.equal(profile?.consentToSendFrames, true);
    assert.equal(state.config.privacy.shareFramesWithCloud, false);
    assert.equal(canSendFramesToProvider("local-vision", state.config), true);
    let summary = state.providers.find((provider) => provider.id === "local-vision");
    assert.equal(summary?.framesAllowed, true);

    // Non-boolean values never grant consent.
    const coerced = await host.addProvider({
      id: "local-coerced",
      baseUrl: "http://localhost:11434/v1",
      model: "m",
      consentToSendFrames: "yes",
    });
    assert.equal(coerced.ok, true);
    assert.equal(
      host.getState().config.providers.profiles["local-coerced"]?.consentToSendFrames,
      false,
    );

    // Cloud with provider consent but no frame consent: no cloud share, no frames.
    await host.addProvider({
      id: "cloud-no-frames",
      baseUrl: "https://vision.example.test/v1",
      model: "vision-1",
      apiKey: "sk-cloud-frame-1",
      consent: true,
      consentToSendFrames: false,
    });
    state = host.getState();
    assert.equal(state.config.privacy.providerConsent["cloud-no-frames"], true);
    assert.equal(state.config.privacy.shareFramesWithCloud, false);
    assert.equal(state.config.providers.profiles["cloud-no-frames"]?.consentToSendFrames, false);
    assert.equal(canSendFramesToProvider("cloud-no-frames", state.config), false);

    // Cloud with frame consent but no provider consent: still no cloud share.
    await host.addProvider({
      id: "cloud-no-consent",
      baseUrl: "https://vision2.example.test/v1",
      model: "vision-2",
      apiKey: "sk-cloud-frame-2",
      consent: false,
      consentToSendFrames: true,
    });
    state = host.getState();
    assert.equal(state.config.privacy.providerConsent["cloud-no-consent"], false);
    assert.equal(state.config.privacy.shareFramesWithCloud, false);
    assert.equal(state.config.providers.profiles["cloud-no-consent"]?.consentToSendFrames, true);
    assert.equal(canSendFramesToProvider("cloud-no-consent", state.config), false);

    // Both explicit consents on a cloud profile enable frames and the global cloud switch.
    await host.addProvider({
      id: "cloud-vision",
      baseUrl: "https://vision3.example.test/v1",
      model: "vision-3",
      apiKey: "sk-cloud-frame-3",
      consent: true,
      consentToSendFrames: true,
    });
    state = host.getState();
    assert.equal(state.config.privacy.providerConsent["cloud-vision"], true);
    assert.equal(state.config.privacy.shareFramesWithCloud, true);
    assert.equal(state.config.providers.profiles["cloud-vision"]?.consentToSendFrames, true);
    assert.equal(canSendFramesToProvider("cloud-vision", state.config), true);
    summary = state.providers.find((provider) => provider.id === "cloud-vision");
    assert.equal(summary?.framesAllowed, true);

    // Keys never appear in state or persisted config.
    const persisted = readFileSync(configPath, "utf8");
    assert.equal(persisted.includes("sk-cloud-frame"), false);
    assert.equal(JSON.stringify(state).includes("sk-cloud-frame"), false);
    host.dispose();
  } finally {
    vault.entries.clear();
  }
});

test("custom provider: fetched live models populate the catalog and resolve through the UI helper", async () => {
  const configPath = testConfigPath();
  const vault = new MemoryVault();
  const catalog: ProviderCatalog = {
    generatedAt: 1000,
    source: "opencode",
    providers: [
      discoveredProvider("opencode", [model("zen-vision")], {
        baseUrl: "https://opencode.ai/zen/v1",
      }),
      discoveredProvider("mistral", [model("mistral/free-vision")], {
        baseUrl: "https://api.mistral.ai/v1",
      }),
    ],
  };
  let fetchCalls = 0;
  const host = new AgentHost({
    configPath,
    vault,
    helper: null,
    loadCatalog: async () => catalog,
    capabilityFetchImpl: async (url) => {
      fetchCalls += 1;
      assert.equal(String(url), "http://127.0.0.1:43210/v1/models");
      return new Response(
        JSON.stringify({
          data: [
            { id: "qwen2.5-vl-7b", name: "Qwen VL", vision: true },
            { id: "llama-3.2-3b", name: "Llama 3.2" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    // Add the custom profile first, then load the catalog that has a colliding
    // `mistral` entry. Existing custom profiles are never replaced by catalog
    // discovery.
    const added = await host.addProvider({
      id: "mistral",
      baseUrl: "http://127.0.0.1:43210/v1",
      model: "llama-3.2-3b",
    });
    assert.equal(added.ok, true);
    assert.equal((await host.refreshCatalog()).ok, true);
    let state = host.getState();
    let summary = state.providers.find((provider) => provider.id === "mistral");
    assert.ok(summary);
    assert.equal(summary.modelsSource, undefined);
    // Before the live fetch, the custom profile must not inherit the catalog
    // entry that shares its id.
    assert.equal(catalogProviderFor(summary, state.catalog), undefined);

    const fetched = await host.fetchProviderModels("mistral");
    assert.equal(fetched.ok, true);
    assert.equal(fetched.count, 2);
    assert.equal(fetchCalls, 1);
    state = host.getState();
    summary = state.providers.find((provider) => provider.id === "mistral");
    assert.ok(summary);
    assert.equal(summary.modelsSource, "fetched");
    assert.equal(summary.discovered, true);
    assert.equal(summary.imageModels, 1);
    // The selected text-only model syncs profile.vision to false.
    assert.equal(state.config.providers.profiles.mistral?.vision, false);
    assert.equal(summary.modelImageCapable, false);
    const resolved = catalogProviderFor(summary, state.catalog);
    assert.ok(resolved);
    assert.equal(resolved.profileId, "mistral");
    assert.deepEqual(
      resolved.models.map((item) => item.id),
      ["qwen2.5-vl-7b", "llama-3.2-3b"],
    );
    // The colliding catalog entry is replaced by the profile's own fetched list.
    assert.equal(
      state.catalog.providers.filter(
        (provider) => provider.id === "mistral" && provider.profileId === "mistral",
      ).length,
      1,
    );
    // Choosing the fetched vision model updates profile.vision from live metadata.
    assert.equal(host.selectModel("mistral", "qwen2.5-vl-7b").ok, true);
    summary = host.getState().providers.find((provider) => provider.id === "mistral");
    assert.equal(summary?.model, "qwen2.5-vl-7b");
    assert.equal(summary?.modelImageCapable, true);
    assert.equal(host.getState().config.providers.profiles.mistral?.vision, true);
  } finally {
    host.dispose();
    vault.entries.clear();
  }
});

test("custom provider: a custom profile named opencode keeps the built-in OpenCode catalog entry intact", async () => {
  const configPath = testConfigPath();
  const vault = new MemoryVault();
  const catalog: ProviderCatalog = {
    generatedAt: 1000,
    source: "opencode",
    providers: [
      discoveredProvider("opencode", [model("zen-vision")], {
        baseUrl: "https://opencode.ai/zen/v1",
      }),
    ],
  };
  const host = new AgentHost({
    configPath,
    vault,
    helper: null,
    loadCatalog: async () => catalog,
    capabilityFetchImpl: async (url) => {
      assert.equal(String(url), "http://127.0.0.1:43211/v1/models");
      return new Response(
        JSON.stringify({ data: [{ id: "local-proxy-model", vision: true }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    assert.equal((await host.refreshCatalog()).ok, true);
    const added = await host.addProvider({
      id: "opencode",
      baseUrl: "http://127.0.0.1:43211/v1",
      model: "local-proxy-model",
    });
    assert.equal(added.ok, true);
    const fetched = await host.fetchProviderModels("opencode");
    assert.equal(fetched.ok, true);
    const state = host.getState();
    const customSummary = state.providers.find((provider) => provider.id === "opencode");
    const zenSummary = state.providers.find((provider) => provider.id === "opencode-zen");
    assert.ok(customSummary);
    assert.ok(zenSummary);
    assert.equal(customSummary.modelsSource, "fetched");
    assert.equal(zenSummary.modelsSource, "catalog");
    assert.deepEqual(
      catalogProviderFor(customSummary, state.catalog)?.models.map((item) => item.id),
      ["local-proxy-model"],
    );
    assert.deepEqual(
      catalogProviderFor(zenSummary, state.catalog)?.models.map((item) => item.id),
      ["zen-vision"],
    );
    assert.ok(
      state.catalog.providers.some(
        (provider) =>
          provider.id === "opencode" && provider.models.some((item) => item.id === "zen-vision"),
      ),
    );
    assert.ok(
      state.catalog.providers.some(
        (provider) => provider.id === "custom:opencode" && provider.profileId === "opencode",
      ),
    );
  } finally {
    host.dispose();
    vault.entries.clear();
  }
});

test("fetchModelsPreview lists models from a loopback draft endpoint without persisting keys", async () => {
  const configPath = testConfigPath();
  const vault = new MemoryVault();
  const host = new AgentHost({
    configPath,
    vault,
    helper: null,
    capabilityFetchImpl: async (url) => {
      assert.equal(String(url), "http://127.0.0.1:1234/v1/models");
      return new Response(
        JSON.stringify({
          data: [
            { id: "qwen2.5-vl-7b", name: "Qwen VL", vision: true },
            { id: "llama-3.2-3b", name: "Llama 3.2" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    const res = await host.fetchModelsPreview({
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: "draft-secret-never-saved",
      apiFormat: "openai",
    });
    assert.equal(res.ok, true);
    assert.equal(res.count, 2);
    assert.equal(res.models[0]?.id, "qwen2.5-vl-7b");
    assert.equal(res.models[0]?.vision, true);
    assert.equal(vault.entries.size, 0);
  } finally {
    host.dispose();
  }
});
