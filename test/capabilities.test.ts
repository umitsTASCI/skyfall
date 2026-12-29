import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultConfig, mergeConfig, type SkyfallConfig } from "../src/config/schema.ts";
import { probeProviderCapabilities } from "../src/providers/capabilities.ts";
import type { OpenCodeCommandResult, OpenCodeRunner } from "../src/providers/opencode-cli.ts";

const KEY = "sk-cap-secret-12345";
const OPENCODE = "https://opencode.ai/zen/v1";
const OLLAMA = "http://127.0.0.1:11434/v1";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

type Handler = (
  url: string,
  init: RequestInit,
  call: RecordedCall,
) => Promise<Response> | Response;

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
    return await handler(url, init, call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain" } });
}

function streamResponse(text = "OK"): Response {
  return new Response(
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function defaultHandler(overrides: { models?: () => Response; vision?: () => Response } = {}): Handler {
  return (url, init) => {
    if (url.endsWith("/models")) {
      return (
        overrides.models?.() ??
        jsonResponse(200, { data: [{ id: "test-model" }, { id: "other-model" }] })
      );
    }
    const body = JSON.parse(String(init.body ?? "{}")) as { stream?: boolean };
    if (body.stream === true) return streamResponse();
    return overrides.vision?.() ?? jsonResponse(200, { choices: [{ message: { content: "OK" } }] });
  };
}

function cloudConfig(): SkyfallConfig {
  return mergeConfig(createDefaultConfig(), {
    providers: { active: "opencode-zen", profiles: { "opencode-zen": { model: "test-model" } } },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
}

test("capability probe is blocked locally and makes no network requests", async () => {
  const { fetchImpl, calls } = fakeFetch(defaultHandler());

  // No provider consent.
  const noConsent = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "deepseek",
    apiKey: KEY,
    fetchImpl,
  });
  assert.equal(noConsent.ok, false);
  assert.equal(noConsent.blocked, true);
  assert.equal(noConsent.reachable, null);
  assert.deepEqual(noConsent.blockers.map((b) => b.code), ["consent_required"]);
  assert.ok(noConsent.errors[0]?.includes("consent"));
  assert.equal(JSON.stringify(noConsent).includes(KEY), false);

  // Consent but no API key: auto presets probe through the keyless gateway.
  const noKey = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    fetchImpl,
    gatewayBinary: null,
  });
  assert.equal(noKey.blocked, false);
  assert.deepEqual(noKey.blockers, []);
  assert.equal(noKey.reachable, false);
  assert.ok(noKey.errors.some((message) => message.includes("OpenCode CLI")));

  // Local-only mode blocks cloud regardless of consent and key.
  const localOnly = await probeProviderCapabilities({
    config: mergeConfig(cloudConfig(), { privacy: { localOnly: true } }),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl,
  });
  assert.equal(localOnly.blocked, true);
  assert.ok(localOnly.blockers.some((b) => b.code === "local_only"));

  // Host not in the allowlist.
  const blockedHost = await probeProviderCapabilities({
    config: mergeConfig(cloudConfig(), {
      network: { allowlistOnly: true, allowedHosts: ["example.com"] },
    }),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl,
  });
  assert.equal(blockedHost.blocked, true);
  assert.deepEqual(blockedHost.blockers.map((b) => b.code), ["host_not_allowed"]);

  // Unknown profile.
  const missing = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "nope",
    apiKey: KEY,
    fetchImpl,
  });
  assert.equal(missing.blocked, true);
  assert.deepEqual(missing.blockers.map((b) => b.code), ["provider_missing"]);

  assert.equal(calls.length, 0);
});

test("capability probe reports streaming text, vision support and model listing", async () => {
  const { fetchImpl, calls } = fakeFetch(
    defaultHandler({
      models: () => jsonResponse(200, { data: [{ id: "test-model" }, { id: "other-model" }] }),
    }),
  );
  const result = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl,
    timeoutMs: 3000,
  });

  assert.equal(result.ok, true);
  assert.equal(result.blocked, false);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.reachable, true);
  assert.equal(result.authOk, true);
  assert.equal(result.textOk, true);
  assert.equal(result.visionSupported, true);
  assert.equal(result.modelListed, true);
  assert.equal(result.model, "test-model");
  assert.equal(typeof result.latencyMs, "number");
  assert.ok(result.latencyMs !== null && result.latencyMs >= 0);
  assert.ok(result.durationMs >= 0);
  assert.deepEqual(result.errors, []);
  assert.equal(result.visionError, undefined);

  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((call) => [call.method, call.url]),
    [
      ["GET", `${OPENCODE}/models`],
      ["POST", `${OPENCODE}/chat/completions`],
      ["POST", `${OPENCODE}/chat/completions`],
    ],
  );
  for (const call of calls) {
    assert.equal(call.headers.authorization, `Bearer ${KEY}`);
    assert.equal((call.body ?? "").includes(KEY), false);
  }
  const textBody = JSON.parse(calls[1]!.body!) as {
    model: string;
    stream: boolean;
    max_tokens: number;
    messages: Array<{ role: string; content: string }>;
  };
  assert.equal(textBody.model, "test-model");
  assert.equal(textBody.stream, true);
  assert.equal(textBody.max_tokens, 512);
  assert.equal(textBody.messages.length, 2);
  assert.equal(textBody.messages[0]?.role, "system");

  const visionBody = JSON.parse(calls[2]!.body!) as {
    model: string;
    stream: boolean;
    messages: Array<{ content: unknown }>;
  };
  assert.equal(visionBody.model, "test-model");
  assert.equal(visionBody.stream, false);
  const parts = visionBody.messages[0]!.content as Array<Record<string, unknown>>;
  assert.equal(parts[0]?.type, "text");
  const image = parts[1]?.image_url as { url?: string };
  assert.equal(parts[1]?.type, "image_url");
  assert.ok(image.url?.startsWith("data:image/png;base64,"));
  // The probe image must be a decodable 64x64 PNG so local VLMs with
  // minimum-pixel limits accept it.
  const probePng = Buffer.from(image.url.slice("data:image/png;base64,".length), "base64");
  assert.deepEqual([...probePng.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(probePng.readUInt32BE(16), 64);
  assert.equal(probePng.readUInt32BE(20), 64);

  assert.equal(JSON.stringify(result).includes(KEY), false);
});

test("capability probe tolerates missing model listings without failing", async () => {
  const missingEndpoint = fakeFetch(
    defaultHandler({ models: () => textResponse(404, "not found") }),
  );
  const first = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: missingEndpoint.fetchImpl,
  });
  assert.equal(first.ok, true);
  assert.equal(first.modelListed, null);
  assert.equal(first.textOk, true);
  assert.equal(first.visionSupported, true);

  const missingModel = fakeFetch(
    defaultHandler({ models: () => jsonResponse(200, { data: [{ id: "different-model" }] }) }),
  );
  const second = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: missingModel.fetchImpl,
  });
  assert.equal(second.ok, true);
  assert.equal(second.modelListed, false);
  assert.equal(second.textOk, true);
});

test("capability probe classifies vision rejections and transient failures", async () => {
  const rejected = fakeFetch(
    defaultHandler({
      vision: () =>
        jsonResponse(400, { error: { message: "This model does not support image input." } }),
    }),
  );
  const noVision = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: rejected.fetchImpl,
  });
  assert.equal(noVision.ok, true);
  assert.equal(noVision.textOk, true);
  assert.equal(noVision.visionSupported, false);
  assert.ok(noVision.visionError?.includes("image input"));

  const anonymousKey = fakeFetch(
    defaultHandler({
      vision: () => textResponse(422, "invalid content type: image_url rejected"),
    }),
  );
  const contentRejected = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: anonymousKey.fetchImpl,
  });
  assert.equal(contentRejected.ok, true);
  assert.equal(contentRejected.visionSupported, false);

  const transient = fakeFetch(
    defaultHandler({ vision: () => textResponse(500, "upstream overloaded") }),
  );
  const unknown = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: transient.fetchImpl,
  });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.visionSupported, null);
  assert.ok(unknown.visionError?.includes("HTTP 500"));

  const visionNetwork = fakeFetch((url, init) => {
    const body = JSON.parse(String(init.body ?? "{}")) as { stream?: boolean };
    if (url.endsWith("/models")) return jsonResponse(200, { data: [{ id: "test-model" }] });
    if (body.stream === true) return streamResponse();
    throw new TypeError("socket hang up");
  });
  const unreachableVision = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: visionNetwork.fetchImpl,
  });
  assert.equal(unreachableVision.ok, true);
  assert.equal(unreachableVision.visionSupported, null);
  assert.ok(unreachableVision.visionError?.includes("Vision probe request failed"));

  // HTTP 200 envelopes that carry an error instead of a completion.
  const statuslessNoMultimodal = fakeFetch(
    defaultHandler({
      vision: () =>
        jsonResponse(200, {
          error:
            "Received multimodal data but multimodal processing is not enabled. Use --enable-multimodal flag to enable multimodal processing.",
        }),
    }),
  );
  const statuslessRejected = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: statuslessNoMultimodal.fetchImpl,
  });
  assert.equal(statuslessRejected.ok, true);
  assert.equal(statuslessRejected.textOk, true);
  assert.equal(statuslessRejected.visionSupported, false);
  assert.ok(statuslessRejected.visionError?.includes("multimodal processing is not enabled"));

  const statuslessScreening = fakeFetch(
    defaultHandler({
      vision: () =>
        jsonResponse(200, {
          error: { message: "content safety screening is temporarily unavailable" },
        }),
    }),
  );
  const statuslessTransient = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: statuslessScreening.fetchImpl,
  });
  assert.equal(statuslessTransient.ok, true);
  assert.equal(statuslessTransient.visionSupported, null);
  assert.ok(statuslessTransient.visionError?.includes("content safety screening"));

  const schemaRejected = fakeFetch(
    defaultHandler({
      vision: () =>
        jsonResponse(200, {
          error: { message: "messages[1].content: expected a string, got array" },
        }),
    }),
  );
  const statuslessSchema = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: schemaRejected.fetchImpl,
  });
  assert.equal(statuslessSchema.ok, true);
  assert.equal(statuslessSchema.visionSupported, false);

  const unreadable = fakeFetch(
    defaultHandler({
      vision: () => new Response("{not-json", { status: 200, headers: { "content-type": "application/json" } }),
    }),
  );
  const unreadableVision = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: unreadable.fetchImpl,
  });
  assert.equal(unreadableVision.ok, true);
  assert.equal(unreadableVision.visionSupported, null);
  assert.ok(unreadableVision.visionError?.includes("unreadable response"));
});

test("capability probe surfaces auth rejection and redacts the key", async () => {
  // The provider echoes the rejected key in its 401 body; the probe must
  // redact it and skip the vision request.
  const rejecting = fakeFetch((url, init) => {
    const body = JSON.parse(String(init.body ?? "{}")) as { stream?: boolean };
    if (url.endsWith("/models")) return jsonResponse(200, { data: [{ id: "test-model" }] });
    if (body.stream === true) {
      return jsonResponse(401, { error: `Incorrect API key provided: ${KEY}` });
    }
    return jsonResponse(200, {});
  });
  const result = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: rejecting.fetchImpl,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reachable, true);
  assert.equal(result.authOk, false);
  assert.equal(result.textOk, false);
  assert.equal(result.visionSupported, null);
  assert.equal(rejecting.calls.length, 2);
  assert.ok(result.errors.length > 0);
  const joined = result.errors.join(" | ");
  assert.ok(joined.includes("[redacted]"));
  assert.ok(joined.includes("401"));
  assert.equal(JSON.stringify(result).includes(KEY), false);

  // When /models itself rejects the key, the text probe is skipped.
  const modelsReject = fakeFetch(() =>
    jsonResponse(403, { error: `Forbidden for key ${KEY}` }),
  );
  const blockedAuth = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: modelsReject.fetchImpl,
  });
  assert.equal(blockedAuth.ok, false);
  assert.equal(blockedAuth.authOk, false);
  assert.equal(blockedAuth.textOk, false);
  assert.equal(modelsReject.calls.length, 1);
  assert.equal(JSON.stringify(blockedAuth).includes(KEY), false);
});

test("capability probe reports network failures and bounded timeouts", async () => {
  const offline = fakeFetch(() => {
    throw new TypeError("fetch failed");
  });
  const network = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: offline.fetchImpl,
  });
  assert.equal(network.ok, false);
  assert.equal(network.reachable, false);
  assert.equal(network.authOk, null);
  assert.equal(network.blocked, false);
  assert.ok(network.errors[0]?.includes("fetch failed"));
  // /models + text probe, plus one transient-transport retry inside the adapter.
  assert.equal(offline.calls.length, 3);

  const hanging = fakeFetch(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        const fail = () => reject(signal?.reason ?? new Error("aborted"));
        if (signal?.aborted) fail();
        else signal?.addEventListener("abort", fail, { once: true });
      }),
  );
  const started = performance.now();
  const timedOut = await probeProviderCapabilities({
    config: cloudConfig(),
    providerId: "opencode-zen",
    apiKey: KEY,
    fetchImpl: hanging.fetchImpl,
    timeoutMs: 120,
  });
  const elapsed = performance.now() - started;
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.textOk, false);
  assert.equal(timedOut.reachable, null);
  assert.ok(timedOut.errors.length > 0);
  assert.ok(timedOut.durationMs >= 100);
  assert.ok(elapsed < 1500, `timeout probe took ${elapsed.toFixed(1)}ms`);
});

test("local profile probe works under local-only mode without consent or key", async () => {
  const config = mergeConfig(createDefaultConfig(), {
    providers: {
      active: "ollama",
      profiles: { ollama: { model: "test-model" } },
    },
    privacy: { localOnly: true },
    network: { allowlistOnly: true, allowedHosts: ["127.0.0.1"] },
  });
  const { fetchImpl, calls } = fakeFetch(defaultHandler());
  const result = await probeProviderCapabilities({
    config,
    providerId: "ollama",
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.blocked, false);
  assert.equal(result.textOk, true);
  assert.equal(result.visionSupported, true);
  assert.equal(result.modelListed, true);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.url.startsWith(OLLAMA)));
  assert.ok(calls.every((call) => call.headers.authorization === undefined));
});

// --- Gateway transport probes ------------------------------------------------

function gatewayConfig(consent = true): SkyfallConfig {
  return mergeConfig(createDefaultConfig(), {
    providers: {
      active: "anthropic",
      profiles: {
        anthropic: {
          preset: "anthropic",
          transport: "gateway",
          baseUrl: "",
          model: "claude-vision-test",
          local: false,
          vision: true,
          consentToSendFrames: false,
          maxTokens: 1024,
          temperature: 0.2,
          reasoningEffort: "auto",
        },
      },
    },
    privacy: { providerConsent: { anthropic: consent } },
  });
}

interface ProbeGatewayCall {
  method: string;
  path: string;
  body: unknown;
}

function okResult(value: unknown): OpenCodeCommandResult {
  return { stdout: JSON.stringify(value), stderr: "", exitCode: 0 };
}

function failResult(status: number, message: string): OpenCodeCommandResult {
  return {
    stdout: JSON.stringify({ message }),
    stderr: `Error: HTTP ${status}`,
    exitCode: 1,
  };
}

function fakeProbeGateway(
  handler: (method: string, path: string, body: unknown) => OpenCodeCommandResult,
): { runner: OpenCodeRunner; calls: ProbeGatewayCall[] } {
  const calls: ProbeGatewayCall[] = [];
  const runner: OpenCodeRunner = async (_binary, args) => {
    const method = args[1] ?? "";
    const path = args[2] ?? "";
    const dataIndex = args.indexOf("--data");
    const body = dataIndex >= 0 ? JSON.parse(args[dataIndex + 1] ?? "null") : undefined;
    calls.push({ method, path, body });
    return handler(method, path, body);
  };
  return { runner, calls };
}

function gatewayProbeHandler(options: {
  text?: (body: unknown) => OpenCodeCommandResult;
  vision?: (body: unknown) => OpenCodeCommandResult;
  message?: unknown;
}): (method: string, path: string, body: unknown) => OpenCodeCommandResult {
  return (method, path, body) => {
    if (method === "POST" && path === "/api/experimental/generate/text") {
      return options.text?.(body) ?? okResult({ data: { text: "OK" } });
    }
    if (method === "POST" && path === "/api/session") {
      return okResult({ data: { id: "ses_probe_gw" } });
    }
    if (method === "POST" && path === "/api/session/ses_probe_gw/prompt") {
      return options.vision?.(body) ?? okResult({});
    }
    if (method === "GET" && path === "/api/session/ses_probe_gw/message") {
      return okResult(
        options.message ?? {
          data: [
            { type: "assistant", finish: "stop", content: [{ type: "text", text: "OK" }] },
          ],
        },
      );
    }
    if (method === "DELETE" && path === "/api/session/ses_probe_gw") return okResult({});
    return failResult(500, `unexpected ${method} ${path}`);
  };
}

test("gateway probe: text and synthetic vision probes pass without a Skyfall key", async () => {
  const calls: ProbeGatewayCall[] = [];
  const runner: OpenCodeRunner = async (_binary, args) => {
    const method = args[1] ?? "";
    const path = args[2] ?? "";
    const dataIndex = args.indexOf("--data");
    const body = dataIndex >= 0 ? JSON.parse(args[dataIndex + 1] ?? "null") : undefined;
    calls.push({ method, path, body });
    return gatewayProbeHandler({})(method, path, body);
  };
  // The direct HTTP path must never be touched for gateway profiles.
  let fetchCalls = 0;
  const fetchImpl = (async () => {
    fetchCalls += 1;
    throw new Error("direct fetch must not be used for gateway profiles");
  }) as typeof fetch;

  const result = await probeProviderCapabilities({
    config: gatewayConfig(),
    providerId: "anthropic",
    fetchImpl,
    gatewayRunner: runner,
    gatewayBinary: "fake-opencode",
    timeoutMs: 3000,
  });
  assert.equal(result.blocked, false);
  assert.equal(result.ok, true);
  assert.equal(result.reachable, true);
  assert.equal(result.authOk, true);
  assert.equal(result.textOk, true);
  assert.equal(result.visionSupported, true);
  assert.equal(result.modelListed, true);
  assert.equal(result.model, "claude-vision-test");
  assert.equal(result.errors.length, 0);
  assert.equal(result.visionError, undefined);
  assert.equal(fetchCalls, 0);

  // Text probe then a private, deleted vision session with the synthetic PNG.
  assert.deepEqual(
    calls.map((call) => [call.method, call.path]),
    [
      ["POST", "/api/experimental/generate/text"],
      ["POST", "/api/session"],
      ["POST", "/api/session/ses_probe_gw/prompt"],
      ["GET", "/api/session/ses_probe_gw/message"],
      ["DELETE", "/api/session/ses_probe_gw"],
    ],
  );
  assert.deepEqual((calls[0]?.body as { model?: unknown }).model, {
    providerID: "anthropic",
    id: "claude-vision-test",
  });
  // The text probe body contains only the fixed instruction.
  assert.match(String((calls[0]?.body as { prompt?: unknown }).prompt), /connection probe/);
  const sessionBody = calls[1]?.body as { permissions?: unknown; model?: unknown };
  assert.deepEqual(sessionBody.permissions, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "Z:\\__skyfall_no_files__\\*", effect: "allow" },
  ]);
  assert.deepEqual(sessionBody.model, { providerID: "anthropic", id: "claude-vision-test" });
  const promptBody = calls[2]?.body as { files?: Array<{ name?: string; uri?: string }> };
  assert.equal(promptBody.files?.length, 1);
  assert.equal(promptBody.files?.[0]?.name, "skyfall-frame-1.png");
  assert.match(promptBody.files?.[0]?.uri ?? "", /^data:image\/png;base64,iVBOR/);
});

test("gateway probe: blocked consent and missing CLI make no CLI calls", async () => {
  let calls = 0;
  const runner: OpenCodeRunner = async () => {
    calls += 1;
    return okResult({ data: { text: "OK" } });
  };
  const blocked = await probeProviderCapabilities({
    config: gatewayConfig(false),
    providerId: "anthropic",
    gatewayRunner: runner,
    gatewayBinary: "fake-opencode",
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.blockers.map((item) => item.code), ["consent_required"]);
  assert.equal(calls, 0);

  const missingBinary = await probeProviderCapabilities({
    config: gatewayConfig(true),
    providerId: "anthropic",
    gatewayRunner: runner,
    gatewayBinary: null,
  });
  assert.equal(missingBinary.blocked, false);
  assert.equal(missingBinary.ok, false);
  assert.equal(missingBinary.reachable, false);
  assert.equal(missingBinary.textOk, false);
  assert.equal(missingBinary.visionSupported, null);
  assert.ok(missingBinary.errors.some((message) => message.includes("OpenCode CLI bulunamadı")));
  assert.equal(calls, 0);
});

test("gateway probe: auth rejection, missing model and provider errors map to tri-state fields", async () => {
  // 401 auth rejection: reachable, auth rejected, no vision attempt.
  {
    const { runner, calls } = fakeProbeGateway(
      gatewayProbeHandler({ text: () => failResult(401, "invalid key") }),
    );
    const result = await probeProviderCapabilities({
      config: gatewayConfig(),
      providerId: "anthropic",
      gatewayRunner: runner,
      gatewayBinary: "fake-opencode",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reachable, true);
    assert.equal(result.authOk, false);
    assert.equal(result.textOk, false);
    assert.equal(result.visionSupported, null);
    assert.ok(result.errors.some((message) => message.includes("invalid key")));
    assert.ok(result.errors.some((message) => message.includes("Kimlik doğrulama")));
    assert.deepEqual(
      calls.map((call) => call.path),
      ["/api/experimental/generate/text"],
    );
  }

  // 404 model not found: reachable and authenticated, but model is not listed.
  // Both the generate/text endpoint and the session creation report 404.
  {
    const { runner } = fakeProbeGateway(() => failResult(404, "model not found"));
    const result = await probeProviderCapabilities({
      config: gatewayConfig(),
      providerId: "anthropic",
      gatewayRunner: runner,
      gatewayBinary: "fake-opencode",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reachable, true);
    assert.equal(result.authOk, true);
    assert.equal(result.modelListed, false);
    assert.equal(result.textOk, false);
    assert.equal(result.visionSupported, null);
  }

  // 503 provider error: reachable and auth unknown -> authOk stays null? The
  // gateway maps non-auth HTTP statuses to authenticated reachability because
  // the CLI reached OpenCode; model listing stays unknown.
  {
    const { runner } = fakeProbeGateway(() => failResult(503, "overloaded"));
    const result = await probeProviderCapabilities({
      config: gatewayConfig(),
      providerId: "anthropic",
      gatewayRunner: runner,
      gatewayBinary: "fake-opencode",
    });
    assert.equal(result.ok, false);
    assert.equal(result.reachable, true);
    assert.equal(result.authOk, true);
    assert.equal(result.modelListed, null);
    assert.equal(result.textOk, false);
    assert.ok(result.errors.some((message) => message.includes("overloaded")));
  }
});

test("gateway probe: explicit vision rejection marks vision unsupported while text still passes", async () => {
  const { runner, calls } = fakeProbeGateway(
    gatewayProbeHandler({
      message: {
        data: [{ type: "error", error: { data: { message: "image input is not supported" } } }],
      },
    }),
  );
  const result = await probeProviderCapabilities({
    config: gatewayConfig(),
    providerId: "anthropic",
    gatewayRunner: runner,
    gatewayBinary: "fake-opencode",
  });
  assert.equal(result.ok, true);
  assert.equal(result.textOk, true);
  assert.equal(result.visionSupported, false);
  assert.match(result.visionError ?? "", /image input is not supported/);
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.path, "/api/session/ses_probe_gw");
});

test("gateway probe: unrelated vision failures stay unknown instead of claiming no vision", async () => {
  const { runner, calls } = fakeProbeGateway(
    gatewayProbeHandler({
      message: {
        data: [{ type: "error", error: { data: { message: "rate limit exceeded" } } }],
      },
    }),
  );
  const result = await probeProviderCapabilities({
    config: gatewayConfig(),
    providerId: "anthropic",
    gatewayRunner: runner,
    gatewayBinary: "fake-opencode",
  });
  assert.equal(result.ok, true);
  assert.equal(result.visionSupported, null);
  assert.match(result.visionError ?? "", /rate limit exceeded/);
  assert.equal(calls.at(-1)?.method, "DELETE");
});

test("direct Anthropic probe uses /v1/models, /v1/messages and x-api-key instead of chat/completions", async () => {
  const seenUrls: string[] = [];
  const seenHeaders: Array<{ apiKey: string | null; version: string | null }> = [];
  const config = mergeConfig(createDefaultConfig(), {
    providers: {
      active: "anthropic",
      profiles: {
        anthropic: {
          preset: "anthropic",
          transport: "direct",
          baseUrl: "https://api.anthropic.com/v1",
          model: "claude-sonnet-4-20250514",
          local: false,
          vision: true,
          consentToSendFrames: true,
          maxTokens: 4096,
          temperature: 0.2,
          reasoningEffort: "auto",
        },
      },
    },
    privacy: { providerConsent: { anthropic: true } },
  });

  const result = await probeProviderCapabilities({
    config,
    providerId: "anthropic",
    apiKey: "sk-ant-test-key-123",
    fetchImpl: async (url, init) => {
      const target = String(url);
      seenUrls.push(target);
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        apiKey: headers.get("x-api-key"),
        version: headers.get("anthropic-version"),
      });
      if (target.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-20250514" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.endsWith("/messages")) {
        return new Response(
          JSON.stringify({ content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("unexpected url", { status: 404 });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reachable, true);
  assert.equal(result.authOk, true);
  assert.equal(result.textOk, true);
  assert.equal(result.modelListed, true);
  assert.equal(result.visionSupported, true);
  assert.equal(seenUrls.some((u) => u.includes("/chat/completions")), false);
  assert.equal(seenUrls.filter((u) => u.endsWith("/messages")).length, 2);
  assert.ok(seenHeaders.every((h) => h.apiKey === "sk-ant-test-key-123" && h.version === "2023-06-01"));
});
