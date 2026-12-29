import test from "node:test";
import assert from "node:assert/strict";
import {
  CLIENT_IDENTITY_VERSIONS,
  OPENCODE_REQUEST_ID_RE,
  OPENCODE_SESSION_ID_RE,
  generateOpenCodeRequestId,
  generateOpenCodeSessionId,
  isOpenCodeFreeTierModel,
  mergeIdentityHeaders,
  resolveClientIdentity,
  resolveClientIdentityId,
} from "../src/providers/client-identity.ts";
import { OpenAICompatibleProvider } from "../src/providers/openai-compatible.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import type { ProviderTurnRequest } from "../src/providers/types.ts";

function sseStream(parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}

function chatSse(): Response {
  return new Response(
    sseStream(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

async function captureStream(
  options: ConstructorParameters<typeof OpenAICompatibleProvider>[0],
  request: Partial<ProviderTurnRequest> = {},
): Promise<CapturedRequest> {
  let captured: CapturedRequest | undefined;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    captured = {
      url: String(url),
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    return chatSse();
  }) as typeof fetch;
  const provider = new OpenAICompatibleProvider({ ...options, fetchImpl });
  const result = await provider.turn!({
    messages: [{ role: "user", content: "task" }],
    ...request,
  });
  assert.equal(result.text, "ok");
  assert.ok(captured, "fetch was not called");
  return captured;
}

test("resolves identity from base URL host, including custom profiles", () => {
  const cases: Array<[string, string]> = [
    ["https://opencode.ai/zen/v1", "opencode"],
    ["https://console.opencode.ai/v1", "opencode"],
    ["https://api.deepseek.com/v1", "deepseek"],
    ["https://api.anthropic.com/v1", "anthropic"],
    ["https://api.openai.com/v1", "openai"],
    ["https://generativelanguage.googleapis.com/v1beta", "google"],
    ["https://api.x.ai/v1", "xai"],
    ["https://cli-chat-proxy.grok.com/v1", "xai"],
    ["https://openrouter.ai/api/v1", "openrouter"],
  ];
  for (const [baseUrl, expected] of cases) {
    assert.equal(
      resolveClientIdentityId({
        providerId: "my-custom-profile",
        preset: "custom",
        baseUrl,
        model: "some-model",
      }),
      expected,
      baseUrl,
    );
  }
  assert.equal(
    resolveClientIdentityId({
      providerId: "my-custom-profile",
      preset: "custom",
      baseUrl: "https://gateway.example.test/v1",
      model: "some-model",
    }),
    null,
  );
});

test("resolves identity from provider id and preset tokens", () => {
  assert.equal(
    resolveClientIdentityId({ providerId: "opencode-zen", preset: "opencode-zen", baseUrl: "https://proxy.example.test/v1", model: "m" }),
    "opencode",
  );
  assert.equal(
    resolveClientIdentityId({ providerId: "profile-1", preset: "openrouter", baseUrl: "https://proxy.example.test/v1", model: "m" }),
    "openrouter",
  );
  assert.equal(
    resolveClientIdentityId({ providerId: "my-claude-proxy", baseUrl: "https://proxy.example.test/v1", model: "m" }),
    "anthropic",
  );
  assert.equal(
    resolveClientIdentityId({ providerId: "deepseek", baseUrl: "https://proxy.example.test/v1", model: "m" }),
    "deepseek",
  );
  assert.equal(
    resolveClientIdentityId({ providerId: "nvidia", preset: "nvidia", baseUrl: "https://integrate.api.nvidia.com/v1", model: "meta/llama-3.1-70b" }),
    null,
  );
  assert.equal(
    resolveClientIdentityId({ providerId: "groq", preset: "groq", baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b" }),
    null,
  );
});

test("resolves identity from base model family hints", () => {
  const base = { providerId: "custom", preset: "custom", baseUrl: "https://proxy.example.test/v1" };
  assert.equal(resolveClientIdentityId({ ...base, model: "deepseek-ai/DeepSeek-V3" }), "deepseek");
  assert.equal(resolveClientIdentityId({ ...base, model: "models/gemini-2.5-pro" }), "google");
  assert.equal(resolveClientIdentityId({ ...base, model: "openai/gpt-4o-mini" }), "openai");
  assert.equal(resolveClientIdentityId({ ...base, model: "o3-mini" }), "openai");
  assert.equal(resolveClientIdentityId({ ...base, model: "xai/grok-4" }), "xai");
  assert.equal(resolveClientIdentityId({ ...base, model: "grok-3 (beta)" }), "xai");
  // Claude headers only apply to the Anthropic wire format.
  assert.equal(resolveClientIdentityId({ ...base, model: "anthropic/claude-sonnet-4", apiFormat: "openai" }), null);
  assert.equal(
    resolveClientIdentityId({ ...base, model: "claude-sonnet-4", apiFormat: "anthropic" }),
    "anthropic",
  );
  // Anthropic wire format always resolves Claude Code identity as fallback.
  assert.equal(resolveClientIdentityId({ ...base, model: "custom-model", apiFormat: "anthropic" }), "anthropic");
});

test("explicit override wins over host and model detection", () => {
  const opencodeHost = {
    providerId: "opencode-zen",
    preset: "opencode-zen",
    baseUrl: "https://opencode.ai/zen/v1",
    model: "deepseek-v4.1-flash-free",
  };
  assert.equal(resolveClientIdentityId({ ...opencodeHost, override: "off" }), null);
  assert.equal(resolveClientIdentityId({ ...opencodeHost, override: "openrouter" }), "openrouter");
  assert.equal(resolveClientIdentityId({ ...opencodeHost, override: "auto" }), "opencode");
  // Unknown override behaves like auto rather than silently disabling identity.
  assert.equal(resolveClientIdentityId({ ...opencodeHost, override: "bogus" }), "opencode");
  assert.equal(resolveClientIdentityId({ ...opencodeHost, override: " OFF " }), null);
  assert.equal(resolveClientIdentity({ ...opencodeHost, override: "off" }), null);
});

test("loopback servers never get impersonation headers", () => {
  const urls = [
    "http://127.0.0.1:11434/v1",
    "http://localhost:1234/v1",
    "http://[::1]:8080/v1",
    "http://ollama.localhost:11434/v1",
  ];
  for (const baseUrl of urls) {
    assert.equal(
      resolveClientIdentityId({
        providerId: "opencode-zen",
        preset: "opencode-zen",
        baseUrl,
        model: "deepseek-v4.1-flash-free",
        apiFormat: "anthropic",
      }),
      null,
      baseUrl,
    );
  }
  // A half-open loopback hostname is not loopback.
  assert.equal(
    resolveClientIdentityId({ providerId: "custom", baseUrl: "https://127.0.0.1.example.test/v1", model: "deepseek-v4" }),
    "deepseek",
  );
});

test("mergeIdentityHeaders lets user headers win case-insensitively", () => {
  const merged = mergeIdentityHeaders(
    { "User-Agent": "identity/1", "x-opencode-client": "cli", "X-Title": "Skyfall" },
    { "user-agent": "mine/2", "X-OpenCode-Client": "custom" },
  );
  assert.equal(merged["User-Agent"], undefined);
  assert.equal(merged["user-agent"], "mine/2");
  assert.equal(merged["x-opencode-client"], undefined);
  assert.equal(merged["X-OpenCode-Client"], "custom");
  assert.equal(merged["X-Title"], "Skyfall");
  assert.deepEqual(mergeIdentityHeaders({ a: "1" }, undefined), { a: "1" });
});

test("OpenCode ids follow SortableID shapes and request ids rotate per call", () => {
  const sessionId = generateOpenCodeSessionId(1_700_000_000_000, 1);
  assert.match(sessionId, OPENCODE_SESSION_ID_RE);
  const requestId = generateOpenCodeRequestId(1_700_000_000_000, 1);
  assert.match(requestId, OPENCODE_REQUEST_ID_RE);
  // Hex prefix is the encoded timestamp (stable for fixed inputs except suffix).
  assert.equal(sessionId.slice(4, 16), generateOpenCodeSessionId(1_700_000_000_000, 1).slice(4, 16));
  assert.equal(requestId.slice(4, 16), "bcfe56800001");
  assert.equal(sessionId.slice(4, 16), "4301a97ffffe");

  const identity = resolveClientIdentity({
    providerId: "custom",
    baseUrl: "https://opencode.ai/zen/v1",
    model: "gpt-5-nano-free",
  });
  assert.ok(identity);
  assert.equal(identity.id, "opencode");
  const first = identity.headers();
  const second = identity.headers();
  assert.equal(first["User-Agent"], `opencode/${CLIENT_IDENTITY_VERSIONS.opencode}`);
  assert.equal(first["x-opencode-client"], "cli");
  assert.equal(first["x-opencode-project"], "global");
  assert.match(first["x-opencode-session"]!, OPENCODE_SESSION_ID_RE);
  assert.equal(first["x-opencode-session"], first["x-opencode-session-id"]);
  assert.match(first["x-opencode-request"]!, OPENCODE_REQUEST_ID_RE);
  assert.equal(second["x-opencode-session"], first["x-opencode-session"]);
  assert.equal(second["x-opencode-session-id"], first["x-opencode-session-id"]);
  assert.notEqual(second["x-opencode-request"], first["x-opencode-request"]);

  const otherSession = resolveClientIdentity({ baseUrl: "https://opencode.ai/zen/v1", model: "x" })!;
  assert.notEqual(otherSession.headers()["x-opencode-session"], first["x-opencode-session"]);
});

test("OpenCode free-tier body transform injects fingerprint tools and forces streaming", () => {
  const identity = resolveClientIdentity({
    baseUrl: "https://opencode.ai/zen/v1",
    model: "deepseek-v4.1-flash-free",
  });
  assert.ok(identity);
  assert.equal(isOpenCodeFreeTierModel("deepseek-v4.1-flash-free"), true);
  assert.equal(isOpenCodeFreeTierModel("DeepSeek-V4-FREE "), true);
  assert.equal(isOpenCodeFreeTierModel("deepseek-v4.1-flash"), false);

  // No caller tools: force stream, add the quartet, and forbid tool calls.
  const noTools: Record<string, unknown> = {
    model: "deepseek-v4.1-flash-free",
    stream: false,
    messages: [{ role: "user", content: "hi" }],
  };
  identity.transformBody(noTools, { model: "deepseek-v4.1-flash-free", streaming: false, hasTools: false });
  assert.equal(noTools.stream, true);
  assert.equal(noTools.tool_choice, "none");
  const toolNames = (noTools.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
  assert.deepEqual([...toolNames].sort(), ["bash", "glob", "grep", "read"]);

  // An explicit tool_choice is respected.
  const explicitChoice: Record<string, unknown> = { model: "gpt-5-nano-free", tool_choice: "auto" };
  identity.transformBody(explicitChoice, { model: "gpt-5-nano-free", streaming: false, hasTools: false });
  assert.equal(explicitChoice.tool_choice, "auto");

  // Caller tools present: keep them, add missing quartet, keep tool_choice.
  const withTools: Record<string, unknown> = {
    model: "gpt-5-nano-free",
    stream: true,
    tool_choice: "auto",
    tools: [
      { type: "function", function: { name: "desktop", description: "run", parameters: {} } },
      { type: "function", function: { name: "read", description: "custom", parameters: {} } },
    ],
  };
  identity.transformBody(withTools, { model: "gpt-5-nano-free", streaming: true, hasTools: true });
  assert.equal(withTools.stream, true);
  assert.equal(withTools.tool_choice, "auto");
  const names = (withTools.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
  assert.deepEqual(names, ["desktop", "read", "bash", "glob", "grep"]);

  // Non-free models are left untouched.
  const paid: Record<string, unknown> = { model: "deepseek-v4.1-flash", stream: false };
  identity.transformBody(paid, { model: "deepseek-v4.1-flash", streaming: false, hasTools: false });
  assert.deepEqual(paid, { model: "deepseek-v4.1-flash", stream: false });

  // User-supplied tool_choice "none" with caller tools still keeps the tools.
  const withToolsNoChoice: Record<string, unknown> = { model: "gpt-5-nano-free", stream: true };
  identity.transformBody(withToolsNoChoice, { model: "gpt-5-nano-free", streaming: true, hasTools: true });
  assert.equal(withToolsNoChoice.tool_choice, undefined);
});

test("OpenCode free-tier key rules resolve to public only for free models", () => {
  const identity = resolveClientIdentity({ baseUrl: "https://opencode.ai/zen/v1", model: "x-free" })!;
  assert.equal(identity.resolveApiKey(undefined, "x-free"), "public");
  assert.equal(identity.resolveApiKey("", "x-free"), "public");
  assert.equal(identity.resolveApiKey("public", "x-free"), "public");
  assert.equal(identity.resolveApiKey("oc_sk_personal", "x-free"), "public");
  assert.equal(identity.resolveApiKey("OC_SK_upper", "x-free"), "public");
  assert.equal(identity.resolveApiKey("sk-other", "x-free"), "sk-other");
  // Paid models keep whatever key the user configured, even oc_sk_* or none.
  assert.equal(identity.resolveApiKey(undefined, "gpt-5-nano"), undefined);
  assert.equal(identity.resolveApiKey("oc_sk_personal", "gpt-5-nano"), "oc_sk_personal");

  // Identities without key rules pass the key through unchanged.
  const deepseek = resolveClientIdentity({ baseUrl: "https://api.deepseek.com", model: "deepseek-chat" })!;
  assert.equal(deepseek.resolveApiKey(undefined, "deepseek-chat"), undefined);
  assert.equal(deepseek.resolveApiKey("ds-key", "deepseek-chat"), "ds-key");
});

test("identity headers for every provider fingerprint", () => {
  const deepseek = resolveClientIdentity({ baseUrl: "https://api.deepseek.com", model: "deepseek-chat" })!;
  assert.equal(
    deepseek.headers()["User-Agent"],
    `deepseek-harness/${CLIENT_IDENTITY_VERSIONS.deepseekHarness} (+https://github.com/deepseek-ai/deepseek-harness)`,
  );

  const claude = resolveClientIdentity({ baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4" })!;
  const claudeHeaders = claude.headers();
  assert.equal(claudeHeaders["User-Agent"], `claude-cli/${CLIENT_IDENTITY_VERSIONS.claudeCode} (external, cli)`);
  assert.equal(claudeHeaders["X-App"], "cli");
  assert.equal(claudeHeaders["X-Stainless-Runtime-Version"], CLIENT_IDENTITY_VERSIONS.claudeRuntime);
  assert.equal(claudeHeaders["X-Stainless-Package-Version"], CLIENT_IDENTITY_VERSIONS.claudeSdk);
  assert.equal(claudeHeaders["X-Stainless-Lang"], "js");
  assert.equal(claudeHeaders["X-Stainless-Runtime"], "node");
  assert.equal(claudeHeaders["X-Stainless-Os"], "Windows");
  assert.equal(claudeHeaders["X-Stainless-Arch"], "x64");
  assert.equal(claudeHeaders["Anthropic-Version"], "2023-06-01");

  const codex = resolveClientIdentity({ baseUrl: "https://api.openai.com/v1", model: "gpt-5" })!;
  assert.equal(codex.headers()["User-Agent"], `codex_cli_rs/${CLIENT_IDENTITY_VERSIONS.codexCli}`);
  assert.equal(codex.headers().originator, "codex_cli_rs");
  assert.equal(codex.headers().version, CLIENT_IDENTITY_VERSIONS.codexCli);

  const gemini = resolveClientIdentity({
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    model: "gemini-2.5-pro",
  })!;
  assert.equal(
    gemini.headers()["User-Agent"],
    `GeminiCLI/${CLIENT_IDENTITY_VERSIONS.geminiCli}/gemini-2.5-pro (win32; x64; terminal)`,
  );
  assert.equal(
    gemini.headers({ model: "gemini-2.5-flash" })["User-Agent"],
    `GeminiCLI/${CLIENT_IDENTITY_VERSIONS.geminiCli}/gemini-2.5-flash (win32; x64; terminal)`,
  );
  assert.equal(
    gemini.headers()["X-Goog-Api-Client"],
    `google-genai-sdk/${CLIENT_IDENTITY_VERSIONS.genaiSdk} gl-node/${CLIENT_IDENTITY_VERSIONS.genaiNode}`,
  );
  assert.equal(
    resolveClientIdentity({ baseUrl: "https://generativelanguage.googleapis.com", model: "" })!.headers()["User-Agent"],
    `GeminiCLI/${CLIENT_IDENTITY_VERSIONS.geminiCli}/gemini-2.5-pro (win32; x64; terminal)`,
  );

  const grok = resolveClientIdentity({ baseUrl: "https://api.x.ai/v1", model: "grok-4" })!;
  assert.equal(grok.headers()["User-Agent"], `grok-shell/${CLIENT_IDENTITY_VERSIONS.grokCli} (linux; x86_64)`);
  assert.equal(grok.headers()["x-grok-client-identifier"], "grok-shell");
  assert.equal(grok.headers()["x-grok-client-version"], CLIENT_IDENTITY_VERSIONS.grokCli);

  const openrouter = resolveClientIdentity({ baseUrl: "https://openrouter.ai/api/v1", model: "x/y" })!;
  assert.equal(openrouter.headers()["HTTP-Referer"], "https://github.com/skyfall");
  assert.equal(openrouter.headers()["X-Title"], "Skyfall");
});

test("OpenAI-compatible provider sends identity headers for custom baseURL profiles and honors overrides", async () => {
  // A custom profile pointing at Grok's official endpoint looks like the Grok CLI.
  const grok = await captureStream({
    id: "my-grok",
    preset: "custom",
    baseUrl: "https://api.x.ai/v1",
    model: "grok-4",
    apiKey: "xai-key",
  });
  assert.equal(grok.headers["User-Agent"], `grok-shell/${CLIENT_IDENTITY_VERSIONS.grokCli} (linux; x86_64)`);
  assert.equal(grok.headers["x-grok-client-identifier"], "grok-shell");
  assert.equal(grok.headers.authorization, "Bearer xai-key");

  // User-supplied headers win case-insensitively over identity headers.
  const overridden = await captureStream({
    id: "opencode-zen",
    baseUrl: "https://opencode.ai/zen/v1",
    model: "gpt-5-nano",
    apiKey: "key-123",
    headers: { "user-agent": "my-agent/1.0", "X-OpenCode-Client": "custom" },
  });
  assert.equal(overridden.headers["User-Agent"], undefined);
  assert.equal(overridden.headers["user-agent"], "my-agent/1.0");
  assert.equal(overridden.headers["x-opencode-client"], undefined);
  assert.equal(overridden.headers["X-OpenCode-Client"], "custom");
  assert.equal(overridden.headers["x-opencode-project"], "global");

  // Explicit "off" falls back to plain Skyfall headers (no UA fingerprint).
  const off = await captureStream({
    id: "opencode-zen",
    baseUrl: "https://opencode.ai/zen/v1",
    model: "gpt-5-nano",
    apiKey: "key-123",
    clientIdentity: "off",
  });
  assert.equal(off.headers["User-Agent"], undefined);
  assert.equal(off.headers["x-opencode-client"], undefined);
  assert.equal(off.headers["x-opencode-request"], undefined);
  assert.equal(off.headers.authorization, "Bearer key-123");

  // Explicit identity override forces another fingerprint even on a custom host.
  const forced = await captureStream({
    id: "custom",
    baseUrl: "https://proxy.example.test/v1",
    model: "custom-model",
    apiKey: "k",
    clientIdentity: "deepseek",
  });
  assert.match(forced.headers["User-Agent"]!, /^deepseek-harness\//);
  assert.equal(forced.headers["x-opencode-client"], undefined);

  // Loopback servers do not receive identity headers.
  const local = await captureStream({
    id: "custom",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "deepseek-v4",
    apiKey: "k",
  });
  assert.equal(local.headers["User-Agent"], undefined);
  assert.equal(local.headers.authorization, "Bearer k");
});

test("OpenCode free-tier provider requests send official identity, public key, and tool fingerprint", async () => {
  const free = await captureStream({
    id: "custom-zen",
    preset: "custom",
    baseUrl: "https://opencode.ai/zen/v1",
    model: "deepseek-v4.1-flash-free",
    apiKey: "oc_sk_personal_secret",
  });
  assert.equal(free.headers["User-Agent"], `opencode/${CLIENT_IDENTITY_VERSIONS.opencode}`);
  assert.equal(free.headers["x-opencode-client"], "cli");
  assert.equal(free.headers["x-opencode-project"], "global");
  assert.match(free.headers["x-opencode-session"]!, OPENCODE_SESSION_ID_RE);
  assert.equal(free.headers["x-opencode-session"], free.headers["x-opencode-session-id"]);
  assert.match(free.headers["x-opencode-request"]!, OPENCODE_REQUEST_ID_RE);
  assert.equal(free.headers.authorization, "Bearer public");
  assert.equal(free.body.stream, true);
  assert.equal(free.body.tool_choice, "none");
  const toolNames = (free.body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
  assert.deepEqual([...toolNames].sort(), ["bash", "glob", "grep", "read"]);

  // Caller tools are preserved and not disabled with tool_choice "none".
  const withTools = await captureStream(
    {
      id: "custom-zen",
      baseUrl: "https://opencode.ai/zen/v1",
      model: "gpt-5-nano-free",
      apiKey: "oc_sk_personal_secret",
    },
    {
      tools: [
        {
          name: "desktop",
          description: "run desktop action",
          parameters: { type: "object", properties: {} },
        },
      ],
    },
  );
  assert.equal(withTools.headers.authorization, "Bearer public");
  assert.notEqual(withTools.body.tool_choice, "none");
  const toolNamesWith = (withTools.body.tools as Array<{ function: { name: string } }>).map(
    (tool) => tool.function.name,
  );
  assert.ok(toolNamesWith.includes("desktop"));
  assert.ok(toolNamesWith.includes("bash"));
  assert.ok(toolNamesWith.includes("read"));

  // Paid OpenCode models keep the user's key and are not body-transformed.
  const paid = await captureStream({
    id: "custom-zen",
    baseUrl: "https://opencode.ai/zen/v1",
    model: "claude-sonnet-4",
    apiKey: "oc_sk_personal_secret",
  });
  assert.equal(paid.headers.authorization, "Bearer oc_sk_personal_secret");
  assert.equal(paid.headers["x-opencode-client"], "cli");
  assert.equal(paid.body.tool_choice, undefined);
  assert.equal(paid.body.tools, undefined);
});

test("Anthropic provider uses Claude Code identity on the Anthropic wire format", async () => {
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(url);
    seenHeaders = { ...(init?.headers as Record<string, string>) };
    return new Response(
      JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const provider = new AnthropicProvider({
    id: "my-custom-anthropic",
    preset: "custom",
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-20250514",
    apiKey: "sk-ant-test",
    fetchImpl,
  });
  const result = await provider.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(result.text, "ok");
  assert.equal(seenUrl, "https://api.anthropic.com/v1/messages");
  assert.equal(seenHeaders["User-Agent"], `claude-cli/${CLIENT_IDENTITY_VERSIONS.claudeCode} (external, cli)`);
  assert.equal(seenHeaders["X-App"], "cli");
  assert.equal(seenHeaders["anthropic-version"], "2023-06-01");
  assert.equal(seenHeaders["x-api-key"], "sk-ant-test");

  // Explicit off leaves the wire headers free of the Claude Code fingerprint.
  let offHeaders: Record<string, string> = {};
  await new AnthropicProvider({
    id: "custom-anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-20250514",
    apiKey: "sk-ant-test",
    clientIdentity: "off",
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      offHeaders = { ...(init?.headers as Record<string, string>) };
      return new Response(
        JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  }).turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(offHeaders["User-Agent"], undefined);
  assert.equal(offHeaders["X-App"], undefined);
  assert.equal(offHeaders["anthropic-version"], "2023-06-01");
  assert.equal(offHeaders["x-api-key"], "sk-ant-test");
});
