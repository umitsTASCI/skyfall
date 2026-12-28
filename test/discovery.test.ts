import test from "node:test";
import assert from "node:assert/strict";
import {
  discoverProviders,
  emptyCatalog,
  parseOpenCodeModels,
  probeLoopbackProviders,
  type DiscoveryRunner,
  type ProviderCatalog,
} from "../src/providers/discovery.ts";
import type { OpenCodeCommandResult } from "../src/providers/opencode-cli.ts";

function ok(stdout: string): OpenCodeCommandResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function fail(exitCode: number | null, stderr = "", stdout = ""): OpenCodeCommandResult {
  return { stdout, stderr, exitCode };
}

interface RecordedInvocation {
  args: string[];
  timeoutMs?: number;
}

function fakeRunner(
  handler: (args: string[]) => OpenCodeCommandResult | Promise<OpenCodeCommandResult>,
): { runner: DiscoveryRunner; calls: RecordedInvocation[] } {
  const calls: RecordedInvocation[] = [];
  const runner: DiscoveryRunner = async (_binary, args, options) => {
    calls.push({ args: [...args], ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
    return await handler(args);
  };
  return { runner, calls };
}

const MODELS_PAYLOAD = {
  data: [
    {
      id: "stealth/glyph-cluster",
      modelID: "stealth/glyph-cluster",
      providerID: "pollinations",
      name: "Glyph Cluster",
      capabilities: { input: ["text", "image"] },
      settings: { baseURL: "https://gen.pollinations.ai" },
      cost: [],
    },
    {
      id: "openrouter/paid-vision",
      modelID: "paid-vision",
      providerID: "openrouter",
      name: "Paid Vision",
      type: "chat",
      enabled: true,
      capabilities: { input: ["text", "image/png"] },
      settings: { baseURL: "https://openrouter.ai/api/v1" },
      cost: [{ input: 1, output: 2 }],
    },
    {
      id: "openrouter/free-vision",
      modelID: "free-vision",
      providerID: "openrouter",
      name: "Free Vision",
      type: "chat",
      enabled: true,
      capabilities: { input: ["text", "image"] },
      cost: [{ input: 0, output: 0 }],
    },
    {
      id: "openrouter/text-only",
      modelID: "text-only",
      providerID: "openrouter",
      name: "Text Only",
      type: "chat",
      enabled: true,
      capabilities: { input: ["text"] },
      cost: [{ input: 0, output: 0 }],
    },
    {
      id: "openrouter/disabled-vision",
      modelID: "disabled-vision",
      providerID: "openrouter",
      enabled: false,
      capabilities: { input: ["text", "image"] },
    },
    {
      id: "openrouter/embedding",
      modelID: "embedding",
      providerID: "openrouter",
      type: "embedding",
      enabled: true,
      capabilities: { input: ["text", "image"] },
    },
    {
      id: "openrouter/free-vision-duplicate",
      modelID: "free-vision",
      providerID: "openrouter",
      name: "Free Vision Paid Copy",
      type: "chat",
      capabilities: { input: ["image"] },
      cost: [{ input: 5, output: 5 }],
    },
    {
      id: "anthropic/claude-text",
      providerID: "anthropic",
      type: "chat",
      capabilities: { input: ["text"] },
    },
    {
      id: "opencode/deepseek-v4.1-flash-free",
      modelID: "deepseek-v4.1-flash-free",
      providerID: "opencode",
      name: "DeepSeek V4.1 Flash Free",
      type: "chat",
      capabilities: { input: ["text", "image"] },
      cost: [{ input: 0, output: 0 }],
    },
    {
      id: "cf-vision",
      providerID: "cloudflare-workers-ai",
      type: "chat",
      capabilities: { input: ["text", "image"] },
    },
    {
      id: "mystery-vision",
      providerID: "mystery",
      type: "chat",
      capabilities: { input: ["image"] },
    },
    {
      id: "local-vision",
      providerID: "free-api",
      type: "chat",
      capabilities: { input: ["text", "image"] },
      settings: { baseURL: "http://127.0.0.1:31415/v1/" },
    },
  ],
};

const PROVIDERS_PAYLOAD = {
  data: [
    {
      id: "openrouter",
      name: "OpenRouter API",
      settings: { baseURL: "https://openrouter.ai/api/v1" },
    },
    { id: "bonsai", name: "Bonsai Local", settings: { baseURL: "http://localhost:8080/v1" } },
    { id: "anthropic", name: "Anthropic" },
    { id: "opencode", name: "OpenCode Zen", settings: { baseURL: "https://opencode.ai/zen/v1" } },
  ],
};

test("discovery parser keeps all enabled chat models (vision first, text included) and excludes non-chat", () => {
  const parsed = parseOpenCodeModels(MODELS_PAYLOAD, PROVIDERS_PAYLOAD);
  assert.ok(parsed);
  const byId = new Map(parsed.providers.map((provider) => [provider.id, provider]));

  // Provider with text-only chat models is listed with its models.
  const anthropic = byId.get("anthropic");
  assert.ok(anthropic);
  assert.equal(anthropic.models.length, 1);
  assert.equal(anthropic.models[0]!.vision, false);
  // Provider from /api/provider with no models at all is still listed.
  const bonsai = byId.get("bonsai");
  assert.ok(bonsai);
  assert.equal(bonsai.models.length, 0);
  assert.equal(bonsai.local, true);
  assert.equal(bonsai.baseUrl, "http://localhost:8080/v1");
  assert.equal(bonsai.online, null);

  // Enabled chat models kept (vision sorted before text); disabled & non-chat excluded.
  const openrouter = byId.get("openrouter");
  assert.ok(openrouter);
  assert.deepEqual(
    openrouter.models.map((model) => model.id),
    ["free-vision", "paid-vision", "text-only"],
  );
  assert.equal(openrouter.models[0]!.free, true);
  assert.equal(openrouter.models[0]!.vision, true);
  assert.equal(openrouter.models[0]!.name, "Free Vision");
  assert.equal(openrouter.models[1]!.free, false);
  assert.equal(openrouter.models[1]!.vision, true);
  assert.equal(openrouter.models[1]!.name, "Paid Vision");
  assert.equal(openrouter.models[2]!.vision, false);
  assert.equal(openrouter.totalModels, 4);

  // Missing `type` counts as chat (pollinations / free-api shape).
  const pollinations = byId.get("pollinations");
  assert.ok(pollinations);
  assert.equal(pollinations.models.length, 1);
  assert.equal(pollinations.name, "Pollinations");
  assert.equal(pollinations.models[0]!.free, false);

  // Fallback URL only for cloudflare-workers-ai; unknown providers stay gatewayOnly.
  const cloudflare = byId.get("cloudflare-workers-ai");
  assert.ok(cloudflare);
  assert.equal(cloudflare.baseUrl, "https://api.cloudflare.com/client/v4");
  assert.equal(cloudflare.gatewayOnly, false);
  const mystery = byId.get("mystery");
  assert.ok(mystery);
  assert.equal(mystery.baseUrl, "");
  assert.equal(mystery.gatewayOnly, true);
  assert.equal(mystery.local, false);

  // Loopback detection and URL normalization.
  const local = byId.get("free-api");
  assert.ok(local);
  assert.equal(local.local, true);
  assert.equal(local.baseUrl, "http://127.0.0.1:31415/v1");

  // OpenCode naming and ordering: providers with models first, opencode first, then Turkish alpha.
  const opencode = byId.get("opencode");
  assert.ok(opencode);
  assert.equal(opencode.name, "OpenCode API");
  const ids = parsed.providers.map((provider) => provider.id);
  const firstWithoutModels = ids.findIndex((id) => (byId.get(id)?.models.length ?? 0) === 0);
  assert.ok(firstWithoutModels > 0);
  assert.ok(ids.slice(firstWithoutModels).every((id) => (byId.get(id)?.models.length ?? 0) === 0));
  assert.equal(ids[0], "opencode");
});

test("discovery parser rejects malformed payloads and accepts empty provider metadata", () => {
  assert.equal(parseOpenCodeModels(null), null);
  assert.equal(parseOpenCodeModels({}), null);
  assert.equal(parseOpenCodeModels({ data: "nope" }), null);
  const parsed = parseOpenCodeModels({ data: [] });
  assert.ok(parsed);
  assert.deepEqual(parsed.providers, []);
  // Malformed provider list is ignored but model-derived providers survive.
  const noProviders = parseOpenCodeModels(MODELS_PAYLOAD, { data: [{ id: 42 }, null, "x"] });
  assert.ok(noProviders);
  assert.ok(noProviders.providers.some((provider) => provider.id === "opencode"));
});

test("emptyCatalog builds an empty opencode catalog", () => {
  const catalog = emptyCatalog(() => 1234);
  assert.deepEqual(catalog, { generatedAt: 1234, source: "opencode", providers: [] });
});

test("discoverProviders parses BOM JSON from the CLI and passes read-only argv", async () => {
  const { runner, calls } = fakeRunner((args) => {
    if (args[2] === "/api/provider") return ok(`\uFEFF${JSON.stringify(PROVIDERS_PAYLOAD)}`);
    if (args[2] === "/api/model") return ok(`\uFEFF${JSON.stringify(MODELS_PAYLOAD)}`);
    return fail(1);
  });
  const catalog = await discoverProviders({
    binary: "C:/fake/opencode.exe",
    runner,
    timeoutMs: 4321,
    now: () => 777,
  });
  assert.equal(catalog.error, undefined);
  assert.equal(catalog.generatedAt, 777);
  assert.equal(catalog.source, "opencode");
  assert.ok(catalog.providers.length >= 8);
  assert.deepEqual(
    calls.map((call) => call.args).sort(),
    [
      ["api", "GET", "/api/model"],
      ["api", "GET", "/api/provider"],
    ],
  );
  assert.ok(calls.every((call) => call.timeoutMs === 4321));
});

test("discoverProviders reports errors without throwing when the CLI is missing or fails", async () => {
  let called = 0;
  const missing = await discoverProviders({
    binary: null,
    runner: async () => {
      called += 1;
      return ok("{}");
    },
    now: () => 5,
  });
  assert.equal(called, 0);
  assert.equal(missing.providers.length, 0);
  assert.match(missing.error ?? "", /OpenCode CLI bulunamadı/);
  assert.equal(missing.generatedAt, 5);

  const modelsFail = await discoverProviders({
    binary: "fake",
    runner: fakeRunner((args) =>
      args[2] === "/api/model" ? fail(2, "boom") : ok(JSON.stringify(PROVIDERS_PAYLOAD)),
    ).runner,
  });
  assert.match(modelsFail.error ?? "", /çıkış kodu 2/);
  assert.deepEqual(modelsFail.providers, []);

  const timeout = await discoverProviders({
    binary: "fake",
    runner: fakeRunner((args) => (args[2] === "/api/model" ? fail(null) : ok("{}"))).runner,
  });
  assert.match(timeout.error ?? "", /zaman aşımı/);

  const badJson = await discoverProviders({
    binary: "fake",
    runner: fakeRunner((args) => (args[2] === "/api/model" ? ok("not-json") : ok("{}"))).runner,
  });
  assert.match(badJson.error ?? "", /geçersiz JSON/);

  const rejected = await discoverProviders({
    binary: "fake",
    runner: async () => {
      throw new Error("spawn failed");
    },
  });
  assert.match(rejected.error ?? "", /spawn failed/);

  const noData = await discoverProviders({
    binary: "fake",
    runner: fakeRunner(() => ok("{}")).runner,
  });
  assert.match(noData.error ?? "", /beklenen biçimde değil/);

  // Provider listing failure is non-fatal when the model catalog is readable.
  const providerFailure = await discoverProviders({
    binary: "fake",
    runner: fakeRunner((args) =>
      args[2] === "/api/provider" ? fail(1, "denied") : ok(JSON.stringify(MODELS_PAYLOAD)),
    ).runner,
  });
  assert.equal(providerFailure.error, undefined);
  assert.ok(providerFailure.providers.some((provider) => provider.id === "opencode"));
});

test("probeLoopbackProviders checks only local providers and flags reachability", async () => {
  const catalog: ProviderCatalog = {
    generatedAt: 1,
    source: "opencode",
    providers: [
      {
        id: "online-local",
        name: "Online",
        baseUrl: "http://127.0.0.1:8080/v1/",
        local: true,
        gatewayOnly: false,
        online: null,
        totalModels: 1,
        models: [{ id: "m1", name: "M1", free: true }],
      },
      {
        id: "http-error-local",
        name: "HTTP 500",
        baseUrl: "http://localhost:9000/v1",
        local: true,
        gatewayOnly: false,
        online: null,
        totalModels: 0,
        models: [],
      },
      {
        id: "offline-local",
        name: "Offline",
        baseUrl: "http://127.0.0.1:11434/v1",
        local: true,
        gatewayOnly: false,
        online: null,
        totalModels: 0,
        models: [],
      },
      {
        id: "remote",
        name: "Remote",
        baseUrl: "https://openrouter.ai/api/v1",
        local: false,
        gatewayOnly: false,
        online: null,
        totalModels: 1,
        models: [{ id: "m2", name: "M2", free: false }],
      },
      {
        id: "gateway-only",
        name: "Gateway",
        baseUrl: "",
        local: false,
        gatewayOnly: true,
        online: null,
        totalModels: 0,
        models: [],
      },
    ],
  };
  const urls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    if (url === "http://127.0.0.1:8080/v1/models") {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "http://localhost:9000/v1/models") {
      return new Response("server error", { status: 500 });
    }
    throw new Error("connect ECONNREFUSED");
  }) as typeof fetch;

  const probed = await probeLoopbackProviders(catalog, { fetchImpl, timeoutMs: 200 });
  const byId = new Map(probed.providers.map((provider) => [provider.id, provider]));
  assert.equal(byId.get("online-local")?.online, true);
  // Any HTTP response proves the local server is reachable.
  assert.equal(byId.get("http-error-local")?.online, true);
  assert.equal(byId.get("offline-local")?.online, false);
  assert.equal(byId.get("remote")?.online, null);
  assert.equal(byId.get("gateway-only")?.online, null);
  assert.deepEqual(urls.sort(), [
    "http://127.0.0.1:11434/v1/models",
    "http://127.0.0.1:8080/v1/models",
    "http://localhost:9000/v1/models",
  ]);
  // Original catalog stays untouched.
  assert.equal(catalog.providers[0]?.online, null);
  assert.equal(probed.generatedAt, 1);
});
