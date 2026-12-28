import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  GEMINI_ALLOWED_HOST,
  GEMINI_DIRECT_BASE_URL,
  GEMINI_LEGACY_BASE_URL,
  PROVIDER_PRESETS,
  createDefaultConfig,
  exportConfig,
  geminiOpenAIBaseUrl,
  mergeConfig,
  validateConfig,
  type SkyfallConfig,
} from "../src/config/schema.ts";
import { coerceConfig, loadConfig } from "../src/config/store.ts";
import { FileSecretVault } from "../src/config/vault.ts";
import { AgentHost, type ProviderFactoryInput } from "../src/desktop/host.ts";
import {
  canSendFramesToProvider,
  getProviderBlockers,
  hostAllowed,
  isLocalProfile,
  providerRequiresKey,
} from "../src/desktop/policy.ts";
import type { AgentEventView, HostChannel, HostState } from "../src/desktop/bridge.ts";
import { probeProviderCapabilities } from "../src/providers/capabilities.ts";
import { OpenAICompatibleProvider, buildUserContent } from "../src/providers/openai-compatible.ts";
import { ProviderError } from "../src/providers/types.ts";
import { createTestCipher } from "./support.ts";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

type Handler = (call: RecordedCall) => Response | Promise<Response>;

function fakeFetch(handler: Handler): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const call: RecordedCall = {
      url,
      method: init.method ?? "GET",
      headers,
      ...(typeof init.body === "string" ? { body: init.body } : {}),
    };
    calls.push(call);
    return await handler(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(parts: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function sseText(...texts: string[]): Response {
  return sseResponse([
    ...texts.map((text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`),
    "data: [DONE]\n\n",
  ]);
}

function testPaths(prefix: string): { dir: string; configPath: string; vaultPath: string } {
  const dir = join(tmpdir(), "opencode", "skyfall-tests", prefix, randomUUID());
  mkdirSync(dir, { recursive: true });
  return { dir, configPath: join(dir, "config.json"), vaultPath: join(dir, "vault.bin") };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function legacyGoogleRaw(): Record<string, unknown> {
  return {
    version: 1,
    general: { onboardingComplete: true },
    providers: {
      active: "google",
      profiles: {
        google: {
          preset: "google",
          transport: "gateway",
          baseUrl: GEMINI_LEGACY_BASE_URL,
          model: "gemini-2.5-pro",
          local: false,
          vision: true,
          consentToSendFrames: false,
          maxTokens: 2048,
          temperature: 0.4,
        },
      },
    },
    privacy: {
      localOnly: false,
      providerConsent: { google: true },
      shareFramesWithCloud: false,
      shareAudioWithCloud: false,
    },
    network: { allowlistOnly: true, allowedHosts: ["example.com"] },
  };
}

test("gemini direct: preset, default profile, consent and allowlist are privacy-safe", () => {
  assert.deepEqual(PROVIDER_PRESETS.google, {
    transport: "direct",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-flash-latest",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  });
  assert.equal(GEMINI_DIRECT_BASE_URL, "https://generativelanguage.googleapis.com/v1beta/openai");
  assert.equal(GEMINI_LEGACY_BASE_URL, "https://generativelanguage.googleapis.com/v1beta");
  assert.equal(GEMINI_ALLOWED_HOST, "generativelanguage.googleapis.com");

  const config = createDefaultConfig();
  assert.equal(validateConfig(config).ok, true);
  assert.deepEqual(config.providers.profiles.google, {
    preset: "google",
    ...PROVIDER_PRESETS.google,
    consentToSendFrames: false,
  });
  assert.equal(config.privacy.providerConsent.google, false);
  assert.equal(config.privacy.shareFramesWithCloud, false);
  assert.equal(config.privacy.shareAudioWithCloud, false);
  assert.equal(config.privacy.localOnly, false);
  assert.ok(config.network.allowedHosts.includes(GEMINI_ALLOWED_HOST));
  assert.equal(JSON.stringify(exportConfig(config)).includes("apiKey"), false);

  const profile = config.providers.profiles.google!;
  assert.equal(isLocalProfile(profile), false);
  assert.equal(providerRequiresKey(profile, false), true);
  assert.equal(hostAllowed(GEMINI_ALLOWED_HOST, config.network.allowedHosts), true);
  assert.equal(hostAllowed("evil.generativelanguage.googleapis.com", ["googleapis.com"]), true);
  assert.equal(hostAllowed("generativelanguage.googleapis.com.evil.test", config.network.allowedHosts), false);

  assert.deepEqual(
    getProviderBlockers("google", config, false).map((item) => item.code),
    ["consent_required", "missing_api_key"],
  );

  const consented = mergeConfig(config, { privacy: { providerConsent: { google: true } } });
  assert.deepEqual(getProviderBlockers("google", consented, true), []);
  assert.equal(canSendFramesToProvider("google", consented), false);

  // Profile frame consent alone is not enough.
  const profileFrames = mergeConfig(consented, {
    providers: { profiles: { google: { consentToSendFrames: true } } },
  });
  assert.equal(canSendFramesToProvider("google", profileFrames), false);

  // Global frame sharing + provider consent + profile consent are all required.
  const shared = mergeConfig(profileFrames, { privacy: { shareFramesWithCloud: true } });
  assert.equal(canSendFramesToProvider("google", shared), true);

  // Audio sharing and Gemini voice consent never grant frame egress.
  const audioOnly = mergeConfig(profileFrames, {
    privacy: {
      shareFramesWithCloud: false,
      shareAudioWithCloud: true,
      providerConsent: { google: true, "gemini-voice": true },
    },
  });
  assert.equal(canSendFramesToProvider("google", audioOnly), false);

  // Withdrawing provider consent stops frame egress even when everything else is on.
  const withdrawn = mergeConfig(shared, {
    privacy: { providerConsent: { google: false } },
  });
  assert.equal(canSendFramesToProvider("google", withdrawn), false);

  const localOnly = mergeConfig(shared, { privacy: { localOnly: true } });
  assert.deepEqual(
    getProviderBlockers("google", localOnly, true).map((item) => item.code),
    ["local_only"],
  );
  assert.equal(canSendFramesToProvider("google", localOnly), false);

  const unlisted = mergeConfig(consented, {
    network: { allowlistOnly: true, allowedHosts: ["example.com"] },
  });
  assert.deepEqual(
    getProviderBlockers("google", unlisted, true).map((item) => item.code),
    ["host_not_allowed"],
  );
});

test("gemini direct: base URL normalizer maps Google native endpoints and leaves custom proxies", () => {
  assert.equal(geminiOpenAIBaseUrl(""), GEMINI_DIRECT_BASE_URL);
  assert.equal(geminiOpenAIBaseUrl("   "), GEMINI_DIRECT_BASE_URL);
  assert.equal(geminiOpenAIBaseUrl("https://generativelanguage.googleapis.com"), GEMINI_DIRECT_BASE_URL);
  assert.equal(geminiOpenAIBaseUrl("https://generativelanguage.googleapis.com/"), GEMINI_DIRECT_BASE_URL);
  assert.equal(geminiOpenAIBaseUrl("https://generativelanguage.googleapis.com/v1"), GEMINI_DIRECT_BASE_URL);
  assert.equal(geminiOpenAIBaseUrl("https://generativelanguage.googleapis.com/v1/"), GEMINI_DIRECT_BASE_URL);
  assert.equal(geminiOpenAIBaseUrl(GEMINI_LEGACY_BASE_URL), GEMINI_DIRECT_BASE_URL);
  assert.equal(geminiOpenAIBaseUrl(`${GEMINI_LEGACY_BASE_URL}/`), GEMINI_DIRECT_BASE_URL);
  assert.equal(geminiOpenAIBaseUrl("HTTPS://Generativelanguage.GoogleAPIs.com/v1beta"), GEMINI_DIRECT_BASE_URL);
  assert.equal(geminiOpenAIBaseUrl(`  ${GEMINI_DIRECT_BASE_URL}  `), GEMINI_DIRECT_BASE_URL);
  assert.equal(geminiOpenAIBaseUrl(`${GEMINI_DIRECT_BASE_URL}/`), GEMINI_DIRECT_BASE_URL);

  // Other paths on the same host and custom proxies are never rewritten.
  assert.equal(
    geminiOpenAIBaseUrl("https://generativelanguage.googleapis.com/v1beta/models"),
    "https://generativelanguage.googleapis.com/v1beta/models",
  );
  assert.equal(geminiOpenAIBaseUrl("https://proxy.example.com/v1beta"), "https://proxy.example.com/v1beta");
  assert.equal(geminiOpenAIBaseUrl("https://proxy.example.com/v1beta/"), "https://proxy.example.com/v1beta");
  assert.equal(geminiOpenAIBaseUrl("http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080/v1");
  assert.equal(
    geminiOpenAIBaseUrl("https://generativelanguage.googleapis.com.evil.test/v1beta"),
    "https://generativelanguage.googleapis.com.evil.test/v1beta",
  );
  assert.equal(geminiOpenAIBaseUrl("not a url"), "not a url");
  assert.equal(geminiOpenAIBaseUrl("not a url/"), "not a url");
});

test("gemini config migration: legacy gateway moves to direct while preserving user choices", () => {
  const migrated = coerceConfig(legacyGoogleRaw());
  assert.equal(migrated.providers.profiles.google?.transport, "direct");
  assert.equal(migrated.providers.profiles.google?.baseUrl, GEMINI_DIRECT_BASE_URL);
  assert.equal(migrated.providers.profiles.google?.model, "gemini-2.5-pro");
  assert.equal(migrated.providers.profiles.google?.consentToSendFrames, false);
  assert.equal(migrated.providers.profiles.google?.maxTokens, 2048);
  assert.equal(migrated.providers.profiles.google?.temperature, 0.4);
  assert.equal(migrated.providers.active, "google");
  assert.equal(migrated.privacy.providerConsent.google, true);
  assert.equal(migrated.privacy.shareFramesWithCloud, false);
  assert.equal(migrated.privacy.localOnly, false);
  // The Google host is added once to an explicit allowlist that lacks it.
  assert.deepEqual(migrated.network.allowedHosts, ["example.com", GEMINI_ALLOWED_HOST]);
  assert.equal(validateConfig(migrated).ok, true);

  // Normalization is idempotent and a second load is stable.
  assert.deepEqual(coerceConfig(migrated), migrated);
  const { configPath } = testPaths("gemini-migrate");
  writeFileSync(configPath, JSON.stringify(legacyGoogleRaw()), "utf8");
  const loaded = loadConfig(configPath);
  assert.equal(loaded.providers.profiles.google?.transport, "direct");
  assert.equal(loaded.providers.profiles.google?.baseUrl, GEMINI_DIRECT_BASE_URL);

  // A broad parent allowlist entry already covers the Gemini host.
  const parentAllow = legacyGoogleRaw();
  (parentAllow.network as { allowedHosts: string[] }).allowedHosts = ["googleapis.com"];
  const parentMigrated = coerceConfig(parentAllow);
  assert.deepEqual(parentMigrated.network.allowedHosts, ["googleapis.com"]);

  const alreadyHost = legacyGoogleRaw();
  (alreadyHost.network as { allowedHosts: string[] }).allowedHosts = [GEMINI_ALLOWED_HOST, "example.com"];
  assert.deepEqual(
    coerceConfig(alreadyHost).network.allowedHosts,
    [GEMINI_ALLOWED_HOST, "example.com"],
  );

  // A Google profile keyed by id or preset migrates even without explicit transport.
  const minimal = {
    providers: {
      profiles: {
        google: {
          baseUrl: GEMINI_LEGACY_BASE_URL,
          model: "gemini-2.5-flash",
          consentToSendFrames: false,
        },
        "my-gemini": {
          preset: "google",
          transport: "gateway",
          baseUrl: `${GEMINI_LEGACY_BASE_URL}/`,
          model: "gemini-2.5-flash-lite",
          maxTokens: 777,
          temperature: 0.9,
          consentToSendFrames: false,
        },
      },
    },
    network: { allowlistOnly: true, allowedHosts: ["example.com"] },
  };
  const minimalMigrated = coerceConfig(minimal);
  assert.equal(minimalMigrated.providers.profiles.google?.preset, "google");
  assert.equal(minimalMigrated.providers.profiles.google?.transport, "direct");
  assert.equal(minimalMigrated.providers.profiles.google?.baseUrl, GEMINI_DIRECT_BASE_URL);
  assert.equal(minimalMigrated.providers.profiles.google?.model, "gemini-2.5-flash");
  assert.equal(minimalMigrated.providers.profiles["my-gemini"]?.preset, "google");
  assert.equal(minimalMigrated.providers.profiles["my-gemini"]?.transport, "direct");
  assert.equal(minimalMigrated.providers.profiles["my-gemini"]?.baseUrl, GEMINI_DIRECT_BASE_URL);
  assert.equal(minimalMigrated.providers.profiles["my-gemini"]?.model, "gemini-2.5-flash-lite");
  assert.equal(minimalMigrated.providers.profiles["my-gemini"]?.maxTokens, 777);
  assert.equal(minimalMigrated.providers.profiles["my-gemini"]?.temperature, 0.9);
  assert.deepEqual(minimalMigrated.network.allowedHosts, ["example.com", GEMINI_ALLOWED_HOST]);

  // Invalid transports on Google fall back to the preset transport.
  const badTransport = legacyGoogleRaw();
  ((badTransport.providers as { profiles: Record<string, Record<string, unknown>> }).profiles.google!).transport =
    "legacy-carrier-pigeon";
  const badMigrated = coerceConfig(badTransport);
  assert.equal(badMigrated.providers.profiles.google?.transport, "direct");
  assert.equal(badMigrated.providers.profiles.google?.baseUrl, GEMINI_DIRECT_BASE_URL);
});

test("gemini config migration: explicit gateway on the new base URL or a proxy stays untouched", () => {
  const explicit = legacyGoogleRaw();
  const profile = (explicit.providers as { profiles: Record<string, Record<string, unknown>> }).profiles.google!;
  profile.baseUrl = GEMINI_DIRECT_BASE_URL;
  profile.model = "gemini-flash-latest";
  const migrated = coerceConfig(explicit);
  assert.equal(migrated.providers.profiles.google?.transport, "gateway");
  assert.equal(migrated.providers.profiles.google?.baseUrl, GEMINI_DIRECT_BASE_URL);
  assert.deepEqual(migrated.network.allowedHosts, ["example.com"]);
  // Loading an already migrated config again never flips its transport.
  assert.equal(coerceConfig(migrated).providers.profiles.google?.transport, "gateway");

  const proxy = legacyGoogleRaw();
  const proxyProfile = (proxy.providers as { profiles: Record<string, Record<string, unknown>> }).profiles.google!;
  proxyProfile.transport = "gateway";
  proxyProfile.baseUrl = "https://proxy.example.com/v1beta";
  const proxyMigrated = coerceConfig(proxy);
  assert.equal(proxyMigrated.providers.profiles.google?.transport, "gateway");
  assert.equal(proxyMigrated.providers.profiles.google?.baseUrl, "https://proxy.example.com/v1beta");
  assert.deepEqual(proxyMigrated.network.allowedHosts, ["example.com"]);

  // Direct custom proxies keep their URL and do not pull Google's host in.
  const directProxy = legacyGoogleRaw();
  const directProfile = (directProxy.providers as { profiles: Record<string, Record<string, unknown>> }).profiles.google!;
  directProfile.transport = "direct";
  directProfile.baseUrl = "https://proxy.example.com/v1beta";
  const directMigrated = coerceConfig(directProxy);
  assert.equal(directMigrated.providers.profiles.google?.transport, "direct");
  assert.equal(directMigrated.providers.profiles.google?.baseUrl, "https://proxy.example.com/v1beta");
  assert.deepEqual(directMigrated.network.allowedHosts, ["example.com"]);

  // Non-Google profiles are not touched by the Gemini migration.
  const other = {
    providers: {
      profiles: {
        custom: {
          preset: "openrouter",
          transport: "gateway",
          baseUrl: "https://openrouter.ai/api/v1",
          model: "x",
        },
      },
    },
    network: { allowlistOnly: true, allowedHosts: ["example.com"] },
  };
  const otherMigrated = coerceConfig(other);
  assert.equal(otherMigrated.providers.profiles.custom?.transport, "gateway");
  assert.equal(otherMigrated.providers.profiles.custom?.baseUrl, "https://openrouter.ai/api/v1");
  assert.deepEqual(otherMigrated.network.allowedHosts, ["example.com"]);
});

test("gemini direct provider: OpenAI-compatible URL, bearer auth, SSE streaming and vision payload", async () => {
  const { fetchImpl, calls } = fakeFetch(() =>
    sseResponse([
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Mer"}}]}\n\ndata: {"choices":[{"del',
      'ta":{"content":"haba"}}]}\n\n: keepalive\n\n',
      'data: {"choices":[]}\n\ndata: {"choices":[{"delta":{"content":"!"}}]}\n\ndata: [DONE]\n\n',
      'data: {"choices":[{"delta":{"content":"ignored"}}]}\n\n',
    ]),
  );

  const baseUrl = geminiOpenAIBaseUrl(`${GEMINI_LEGACY_BASE_URL}/`);
  assert.equal(baseUrl, GEMINI_DIRECT_BASE_URL);
  const key = "AIza-test-secret-key-123";
  const provider = new OpenAICompatibleProvider({
    id: "google",
    baseUrl,
    model: "gemini-2.5-pro",
    apiKey: key,
    supportsVision: true,
    temperature: 0.3,
    maxTokens: 512,
    headers: { "x-skyfall-test": "1" },
    fetchImpl,
  });

  const chunks: string[] = [];
  for await (const chunk of provider.stream({
    system: "sys",
    user: "what is on screen?",
    images: [
      { mimeType: "image/png", dataBase64: "iVBORw0KGgo=" },
      { mimeType: "image/gif", dataBase64: "R0lGODlh" },
    ],
  })) {
    chunks.push(chunk);
  }
  assert.equal(chunks.join(""), "Merhaba!");

  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.authorization, `Bearer ${key}`);
  assert.equal(call.headers["content-type"], "application/json");
  assert.equal(call.headers.accept, "text/event-stream");
  assert.equal(call.headers["x-skyfall-test"], "1");

  const body = JSON.parse(call.body ?? "{}") as {
    model: string;
    stream: boolean;
    temperature: number;
    max_tokens: number;
    messages: Array<{ role: string; content: unknown }>;
  };
  assert.equal(body.model, "gemini-2.5-pro");
  assert.equal(body.stream, true);
  assert.equal(body.temperature, 0.3);
  assert.equal(body.max_tokens, 512);
  assert.equal(body.messages.length, 2);
  assert.deepEqual(body.messages[0], { role: "system", content: "sys" });

  const userContent = body.messages[1]?.content as Array<{
    type: string;
    text?: string;
    image_url?: { url: string };
  }>;
  assert.deepEqual(userContent[0], { type: "text", text: "what is on screen?" });
  // Only supported image mime types are ever attached to the request.
  assert.equal(userContent.length, 2);
  assert.equal(userContent[1]?.type, "image_url");
  assert.equal(userContent[1]?.image_url?.url, "data:image/png;base64,iVBORw0KGgo=");

  // Text-only providers never receive image parts even when frames are passed.
  assert.equal(
    buildUserContent(
      { system: "s", user: "look", images: [{ mimeType: "image/png", dataBase64: "QUJD" }] },
      false,
    ),
    "look",
  );
  assert.equal(buildUserContent({ system: "s", user: "look" }, true), "look");
});

test("gemini direct provider: HTTP errors redact the key and empty streams fail cleanly", async () => {
  const key = "AIza-super-secret-echo";
  const rejected = (async () =>
    new Response(JSON.stringify({ error: { message: `Invalid key ${key}` } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const provider = new OpenAICompatibleProvider({
    id: "google",
    baseUrl: GEMINI_DIRECT_BASE_URL,
    model: "gemini-flash-latest",
    apiKey: key,
    supportsVision: true,
    fetchImpl: rejected,
  });
  await assert.rejects(
    async () => {
      for await (const _chunk of provider.stream({ system: "s", user: "u" })) {
        // no-op
      }
    },
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.status, 401);
      assert.equal(error.message.includes(key), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    },
  );

  // Network failures surface as ProviderError without echoing the key.
  const failing = (async () => {
    throw new Error(`connect failed using ${key}`);
  }) as typeof fetch;
  const offline = new OpenAICompatibleProvider({
    id: "google",
    baseUrl: GEMINI_DIRECT_BASE_URL,
    model: "gemini-flash-latest",
    apiKey: key,
    fetchImpl: failing,
  });
  await assert.rejects(
    async () => {
      for await (const _chunk of offline.stream({ system: "s", user: "u" })) {
        // no-op
      }
    },
    (error: unknown) => error instanceof ProviderError && !error.message.includes(key),
  );

  // A 200 response without a body is an explicit error.
  const noBody = (async () => new Response(null, { status: 200 })) as typeof fetch;
  const empty = new OpenAICompatibleProvider({
    id: "google",
    baseUrl: GEMINI_DIRECT_BASE_URL,
    model: "gemini-flash-latest",
    apiKey: key,
    fetchImpl: noBody,
  });
  await assert.rejects(
    async () => {
      for await (const _chunk of empty.stream({ system: "s", user: "u" })) {
        // no-op
      }
    },
    (error: unknown) => error instanceof ProviderError && /empty stream/i.test(error.message),
  );
});

test("gemini direct: capability probe talks only to the OpenAI-compatible surface and redacts keys", async () => {
  const key = "AIza-capability-secret-987";
  const config = mergeConfig(createDefaultConfig(), {
    providers: { active: "google", profiles: { google: { model: "gemini-2.5-pro" } } },
    privacy: { providerConsent: { google: true } },
  });

  const spy = fakeFetch(() => jsonResponse(500, { error: { message: "unexpected" } }));
  for (const [variant, expected] of [
    [createDefaultConfig(), ["consent_required"]],
    [config, ["missing_api_key"]],
    [mergeConfig(config, { privacy: { localOnly: true } }), ["local_only"]],
    [mergeConfig(config, { network: { allowlistOnly: true, allowedHosts: ["example.com"] } }), ["host_not_allowed"]],
  ] as Array<[SkyfallConfig, string[]]>) {
    const blocked = await probeProviderCapabilities({
      config: variant,
      providerId: "google",
      ...(expected[0] === "missing_api_key" ? {} : { apiKey: key }),
      fetchImpl: spy.fetchImpl,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
    assert.deepEqual(blocked.blockers.map((item) => item.code), expected);
    assert.equal(JSON.stringify(blocked).includes(key), false);
  }
  assert.equal(spy.calls.length, 0);

  const { fetchImpl, calls } = fakeFetch((call) => {
    if (call.url === `${GEMINI_DIRECT_BASE_URL}/models`) {
      return jsonResponse(200, {
        data: [{ id: "gemini-2.5-pro" }, { id: "gemini-flash-latest" }],
      });
    }
    const body = JSON.parse(call.body ?? "{}") as { stream?: boolean };
    if (body.stream === true) return sseText("OK");
    return jsonResponse(200, { choices: [{ message: { content: "OK" } }] });
  });

  const result = await probeProviderCapabilities({
    config,
    providerId: "google",
    apiKey: key,
    fetchImpl,
    now: (() => {
      let t = 1000;
      return () => (t += 5);
    })(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.blocked, false);
  assert.equal(result.reachable, true);
  assert.equal(result.authOk, true);
  assert.equal(result.textOk, true);
  assert.equal(result.visionSupported, true);
  assert.equal(result.modelListed, true);
  assert.equal(result.model, "gemini-2.5-pro");
  assert.ok((result.latencyMs ?? -1) >= 0);
  assert.equal(result.errors.length, 0);
  assert.equal(JSON.stringify(result).includes(key), false);

  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.url.startsWith(`${GEMINI_DIRECT_BASE_URL}/`), true, call.url);
    assert.equal(call.headers.authorization, `Bearer ${key}`);
  }
  assert.equal(calls[0]?.url, `${GEMINI_DIRECT_BASE_URL}/models`);
  assert.equal(calls[0]?.method, "GET");
  assert.equal(calls[1]?.url, `${GEMINI_DIRECT_BASE_URL}/chat/completions`);
  const textBody = JSON.parse(calls[1]?.body ?? "{}") as {
    model: string;
    stream: boolean;
    messages: Array<{ role: string; content: unknown }>;
  };
  assert.equal(textBody.model, "gemini-2.5-pro");
  assert.equal(textBody.stream, true);
  assert.equal(textBody.messages.at(-1)?.content, "Reply with the single word: OK");

  const visionBody = JSON.parse(calls[2]?.body ?? "{}") as {
    model: string;
    stream: boolean;
    messages: Array<{ role: string; content: unknown }>;
  };
  assert.equal(visionBody.stream, false);
  const probeContent = visionBody.messages.at(-1)?.content as Array<{
    type: string;
    image_url?: { url: string };
  }>;
  assert.equal(probeContent[0]?.type, "text");
  // The probe only ever sends its synthetic 1x1 PNG, never user frames.
  assert.match(probeContent[1]?.image_url?.url ?? "", /^data:image\/png;base64,iVBORw0KGgo/);

  // A rejected key stops after the model list call and never leaks.
  const denied = fakeFetch(() => jsonResponse(401, { error: { message: `bad key ${key}` } }));
  const deniedResult = await probeProviderCapabilities({
    config,
    providerId: "google",
    apiKey: key,
    fetchImpl: denied.fetchImpl,
  });
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.blocked, false);
  assert.equal(deniedResult.reachable, true);
  assert.equal(deniedResult.authOk, false);
  assert.equal(deniedResult.textOk, false);
  assert.equal(denied.calls.length, 1);
  assert.equal(JSON.stringify(deniedResult).includes(key), false);

  // An upstream error that echoes the key is redacted from the result.
  const failing = fakeFetch((call) => {
    if (call.url.endsWith("/models")) {
      return jsonResponse(200, { data: [{ id: "gemini-2.5-pro" }] });
    }
    return new Response(`server exploded with ${key}`, { status: 500 });
  });
  const failed = await probeProviderCapabilities({
    config,
    providerId: "google",
    apiKey: key,
    fetchImpl: failing.fetchImpl,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.blocked, false);
  assert.equal(failed.reachable, true);
  assert.equal(failed.authOk, true);
  assert.equal(failed.textOk, false);
  assert.equal(JSON.stringify(failed).includes(key), false);
  assert.ok(failed.errors.some((message) => message.includes("[redacted]")));

  // A model that explicitly rejects images reports visionSupported=false.
  const noVision = fakeFetch((call) => {
    if (call.url.endsWith("/models")) {
      return jsonResponse(200, { data: [{ id: "gemini-2.5-pro" }] });
    }
    const body = JSON.parse(call.body ?? "{}") as { stream?: boolean };
    if (body.stream === true) return sseText("OK");
    return jsonResponse(400, {
      error: { message: "This model does not support image input." },
    });
  });
  const noVisionResult = await probeProviderCapabilities({
    config,
    providerId: "google",
    apiKey: key,
    fetchImpl: noVision.fetchImpl,
  });
  assert.equal(noVisionResult.ok, true);
  assert.equal(noVisionResult.textOk, true);
  assert.equal(noVisionResult.visionSupported, false);
  assert.equal(noVision.calls.length, 3);
});

test("gemini direct host: migrates config, vaults the key, gates capability tests and runs without leaking", async () => {
  const { configPath, vaultPath } = testPaths("gemini-host");
  writeFileSync(configPath, JSON.stringify(legacyGoogleRaw()), "utf8");
  const key = "AIza-host-secret-key-456";
  const voiceKey = "AIza-host-voice-key-789";
  const cipher = createTestCipher();
  const events: AgentEventView[] = [];
  const states: HostState[] = [];
  const fetchSpy = fakeFetch((call) => {
    if (call.url.endsWith("/models")) {
      return jsonResponse(200, { data: [{ id: "gemini-2.5-pro" }, { id: "gemini-flash-latest" }] });
    }
    const body = JSON.parse(call.body ?? "{}") as { stream?: boolean };
    if (body.stream === true) return sseText("OK");
    return jsonResponse(200, { choices: [{ message: { content: "OK" } }] });
  });

  const host = new AgentHost({
    configPath,
    helper: null,
    vault: new FileSecretVault(vaultPath, cipher),
    capabilityFetchImpl: fetchSpy.fetchImpl,
    emit: (channel: HostChannel, payload: unknown) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      if (channel === "skyfall:state") states.push(payload as HostState);
    },
  });
  try {
    const initial = host.getState();
    assert.equal(initial.config.providers.active, "google");
    assert.equal(initial.config.providers.profiles.google?.transport, "direct");
    assert.equal(initial.config.providers.profiles.google?.baseUrl, GEMINI_DIRECT_BASE_URL);
    assert.equal(initial.config.providers.profiles.google?.model, "gemini-2.5-pro");
    assert.deepEqual(initial.config.network.allowedHosts, ["example.com", GEMINI_ALLOWED_HOST]);
    assert.equal(initial.voice.gemini.keyConfigured, false);

    const summary = initial.providers.find((item) => item.id === "google");
    assert.ok(summary);
    assert.equal(summary.name, "Google Gemini");
    assert.equal(summary.active, true);
    assert.equal(summary.transport, "direct");
    assert.equal(summary.requiresKey, true);
    assert.equal(summary.consentRequired, true);
    assert.equal(summary.consentGiven, true);
    assert.equal(summary.apiKeyConfigured, false);
    assert.deepEqual(summary.blockers.map((item) => item.code), ["missing_api_key"]);
    assert.equal(JSON.stringify(initial).includes(key), false);

    // Missing key -> blocked locally, zero network requests.
    const noKey = await host.testProvider("google");
    assert.equal(noKey.ok, false);
    assert.equal(noKey.capability?.blocked, true);
    assert.deepEqual(noKey.capability?.blockers.map((item) => item.code), ["missing_api_key"]);
    assert.equal(fetchSpy.calls.length, 0);

    // Provider keys and the Gemini voice key share the encrypted vault but stay distinct.
    assert.equal((await host.setApiKey("facebook", key)).ok, false);
    assert.equal((await host.setApiKey("google", key)).ok, true);
    assert.equal((await host.setApiKey("google", "   ")).ok, false);
    const stateWithKey = host.getState();
    assert.equal(stateWithKey.providers.find((item) => item.id === "google")?.apiKeyConfigured, true);
    assert.equal(JSON.stringify(stateWithKey).includes(key), false);
    assert.equal(JSON.stringify(events).includes(key), false);
    assert.equal(JSON.stringify(states).includes(key), false);
    assert.equal(readFileSync(configPath, "utf8").includes(key), false);
    assert.equal(existsSync(vaultPath), true);
    const vaultRaw = readFileSync(vaultPath, "utf8");
    assert.equal(vaultRaw.includes(key), false);
    assert.equal(vaultRaw.includes(voiceKey), false);

    // The Google provider key satisfies Gemini Live key presence.
    assert.equal(host.getState().voice.gemini.keyConfigured, true);

    // Explicit capability test reaches the OpenAI-compatible surface with the key.
    const tested = await host.testProvider("google");
    assert.equal(tested.ok, true);
    const capability = tested.capability;
    assert.ok(capability);
    assert.equal(capability.ok, true);
    assert.equal(capability.blocked, false);
    assert.equal(capability.visionSupported, true);
    assert.equal(capability.modelListed, true);
    assert.equal(JSON.stringify(tested).includes(key), false);
    assert.equal(JSON.stringify(events).includes(key), false);
    assert.equal(JSON.stringify(states).includes(key), false);
    assert.equal(fetchSpy.calls.length, 3);
    for (const call of fetchSpy.calls) {
      assert.equal(call.url.startsWith(`${GEMINI_DIRECT_BASE_URL}/`), true, call.url);
      assert.equal(call.headers.authorization, `Bearer ${key}`);
    }
    assert.equal(
      host.getState().providers.find((item) => item.id === "google")?.capability?.ok,
      true,
    );

    // Editing the profile normalizes legacy native URLs to the OpenAI-compatible
    // surface on disk. Because the normalized profile is unchanged, the earlier
    // probe result stays valid; changing a real setting invalidates it.
    assert.equal(
      host.updateConfig({ providers: { profiles: { google: { baseUrl: `${GEMINI_LEGACY_BASE_URL}/` } } } })
        .ok,
      true,
    );
    const normalized = host.getState();
    assert.equal(normalized.config.providers.profiles.google?.transport, "direct");
    assert.equal(normalized.config.providers.profiles.google?.baseUrl, GEMINI_DIRECT_BASE_URL);
    assert.equal(normalized.providers.find((item) => item.id === "google")?.capability?.ok, true);
    assert.equal(
      loadConfig(configPath).providers.profiles.google?.baseUrl,
      GEMINI_DIRECT_BASE_URL,
    );
    assert.equal(
      host.updateConfig({ providers: { profiles: { google: { model: "gemini-flash-latest" } } } })
        .ok,
      true,
    );
    const edited = host.getState();
    assert.equal(edited.config.providers.profiles.google?.model, "gemini-flash-latest");
    assert.equal(edited.providers.find((item) => item.id === "google")?.capability, undefined);
    assert.equal(
      host.updateConfig({ providers: { profiles: { google: { model: "gemini-2.5-pro" } } } }).ok,
      true,
    );

    // Running uses the direct profile and the vaulted key, never putting the key in events/state.
    const factoryInputs: ProviderFactoryInput[] = [];
    const hostRun = new AgentHost({
      configPath,
      helper: null,
      vault: new FileSecretVault(vaultPath, cipher),
      providerFactory: (input) => {
        factoryInputs.push(input);
        return {
          id: input.id,
          model: input.profile.model,
          supportsVision: input.profile.vision,
          async *stream() {
            yield '{"action":"done","message":"tamam"}\n';
          },
        };
      },
      emit: (channel: HostChannel, payload: unknown) => {
        if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
        if (channel === "skyfall:state") states.push(payload as HostState);
      },
    });
    try {
      await hostRun.start();
      assert.equal(hostRun.getState().providers.find((item) => item.id === "google")?.apiKeyConfigured, true);
      events.length = 0;
      assert.deepEqual(hostRun.run("durumu kontrol et"), { accepted: true });
      await waitFor(() => events.some((event) => event.type === "finished"));
      const finished = events.find((event) => event.type === "finished");
      assert.ok(finished && finished.type === "finished");
      assert.equal(finished.status, "done");
      assert.equal(factoryInputs.length, 1);
      assert.equal(factoryInputs[0]?.id, "google");
      assert.equal(factoryInputs[0]?.profile.transport, "direct");
      assert.equal(factoryInputs[0]?.profile.baseUrl, GEMINI_DIRECT_BASE_URL);
      assert.equal(factoryInputs[0]?.apiKey, key);
      assert.equal(JSON.stringify(events).includes(key), false);
      assert.equal(JSON.stringify(states).includes(key), false);
      assert.equal(JSON.stringify(hostRun.getState()).includes(key), false);
    } finally {
      hostRun.dispose();
    }

    // Clearing the provider key removes both the run key and the Gemini Live fallback key.
    const cleared = await host.clearApiKey("google");
    assert.equal(cleared.ok, true);
    assert.equal(
      host.getState().providers.find((item) => item.id === "google")?.apiKeyConfigured,
      false,
    );
    assert.equal(host.getState().voice.gemini.keyConfigured, false);
    assert.equal(
      host.getState().providers.find((item) => item.id === "google")?.capability,
      undefined,
    );

    // The dedicated voice key also unlocks Gemini Live key presence.
    assert.equal((await host.setVoiceKey(voiceKey)).ok, true);
    assert.equal(host.getState().voice.gemini.keyConfigured, true);
    assert.equal(JSON.stringify(host.getState()).includes(voiceKey), false);
    assert.equal(readFileSync(vaultPath, "utf8").includes(voiceKey), false);
    assert.equal((await host.clearVoiceKey()).ok, true);
    assert.equal(host.getState().voice.gemini.keyConfigured, false);

    // A custom profile with the id "gemini" is also honored for Live key reuse.
    assert.equal(
      host.updateConfig({
        providers: {
          profiles: {
            gemini: {
              preset: "google",
              transport: "direct",
              baseUrl: GEMINI_DIRECT_BASE_URL,
              model: "gemini-2.5-flash",
              local: false,
              vision: true,
              consentToSendFrames: false,
              maxTokens: 1024,
              temperature: 0.2,
              reasoningEffort: "auto",
            },
          },
        },
      }).ok,
      true,
    );
    assert.equal((await host.setApiKey("gemini", voiceKey)).ok, true);
    assert.equal(host.getState().voice.gemini.keyConfigured, true);
    assert.equal(JSON.stringify(host.getState()).includes(voiceKey), false);
    assert.equal((await host.clearApiKey("gemini")).ok, true);
    assert.equal(host.getState().voice.gemini.keyConfigured, false);
  } finally {
    host.dispose();
  }

  // Persisted settings were normalized to disk (model choices kept).
  const persisted = loadConfig(configPath);
  assert.equal(persisted.providers.profiles.google?.transport, "direct");
  assert.equal(persisted.providers.profiles.google?.baseUrl, GEMINI_DIRECT_BASE_URL);
  assert.equal(persisted.providers.profiles.google?.model, "gemini-2.5-pro");
  assert.equal(readFileSync(configPath, "utf8").includes(key), false);
});
