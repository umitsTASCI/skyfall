import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OpenAICompatibleProvider } from "../src/providers/openai-compatible.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { AutoTransportPlannerProvider, GatewayPlannerProvider } from "../src/providers/gateway.ts";
import { fetchProviderModels } from "../src/providers/model-fetcher.ts";
import { DESKTOP_TOOL_SPEC } from "../src/providers/prompt.ts";
import { ProviderError } from "../src/providers/types.ts";
import { AgentHost } from "../src/desktop/host.ts";
import { createDefaultConfig } from "../src/config/schema.ts";

const TEST_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAU0lEQVR42u3ZwQ0AMAjEsNt/aToFiCJnA7+T+rwAAAAAAAAAAAAAAIwB0hwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwD6AQwMAAAAAAAAAAABwBvAAY9LeDlguGIEAAAAASUVORK5CYII=";

test("OpenAICompatibleProvider omits reasoning_content on non-DeepSeek/non-OpenRouter and echoes on DeepSeek", async () => {
  const groqBodies: Array<Record<string, unknown>> = [];
  const groq = new OpenAICompatibleProvider({
    id: "groq",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "llama-3.3-70b-versatile",
    fetchImpl: async (_url, init) => {
      groqBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  await groq.turn({
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "thinking", reasoning: "internal" },
      { role: "user", content: "next" },
    ],
  });
  const groqMsgs = groqBodies[0]?.messages as Array<Record<string, unknown>>;
  assert.equal("reasoning_content" in (groqMsgs[1] ?? {}), false);

  const deepseekBodies: Array<Record<string, unknown>> = [];
  const deepseek = new OpenAICompatibleProvider({
    id: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    fetchImpl: async (_url, init) => {
      deepseekBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  await deepseek.turn({
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ans", reasoning: "step-by-step" },
      { role: "user", content: "next" },
    ],
  });
  const dsMsgs = deepseekBodies[0]?.messages as Array<Record<string, unknown>>;
  assert.equal(dsMsgs[1]?.reasoning_content, "step-by-step");
});

test("OpenAICompatibleProvider strips images adaptively on HTTP 400 vision rejection", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const provider = new OpenAICompatibleProvider({
    id: "custom",
    baseUrl: "https://example.com/v1",
    model: "text-only-model",
    supportsVision: true,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seen.push(body);
      if (seen.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "This model does not support image_url input" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "done" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const result = await provider.turn({
    messages: [
      {
        role: "user",
        content: "look at this",
        images: [{ mimeType: "image/png", dataBase64: TEST_PNG_BASE64 }],
      },
    ],
  });
  assert.equal(result.text, "done");
  assert.equal(seen.length, 2);
  const retryMsgs = seen[1]?.messages as Array<Record<string, unknown>>;
  assert.equal(typeof retryMsgs[0]?.content, "string");
});

test("OpenAICompatibleProvider falls back to /v1/chat/completions on HTTP 404 for bare origin", async () => {
  const urls: string[] = [];
  const provider = new OpenAICompatibleProvider({
    id: "custom",
    baseUrl: "https://bare-host.example",
    model: "my-model",
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (urls.length === 1) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const res = await provider.turn({ messages: [{ role: "user", content: "hello" }] });
  assert.equal(res.text, "ok");
  assert.deepEqual(urls, [
    "https://bare-host.example/chat/completions",
    "https://bare-host.example/v1/chat/completions",
  ]);
});

test("OpenAICompatibleProvider falls back to text-action mode on terse HTTP 400 when tools are sent", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = new OpenAICompatibleProvider({
    id: "custom",
    baseUrl: "https://terse.example/v1",
    model: "quirky-model",
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      if (bodies.length === 1) {
        return new Response("Bad Request", { status: 400 });
      }
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "recovered" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const res = await provider.turn({
    messages: [{ role: "user", content: "hello" }],
    tools: [DESKTOP_TOOL_SPEC],
  });
  assert.equal(res.text, "recovered");
  assert.equal(bodies.length, 2);
  assert.equal("tools" in bodies[0]!, true);
  assert.equal("tools" in bodies[1]!, false);
});

test("OpenAICompatibleProvider rolls back speculative forceThinkingOff on terse HTTP 400", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = new OpenAICompatibleProvider({
    id: "custom",
    baseUrl: "https://thinker.example/v1",
    model: "think-model",
    reasoningEffort: "auto",
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "", reasoning_content: "hmm" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (bodies.length === 2) {
        return new Response("Bad Request", { status: 400 });
      }
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "answer" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const res = await provider.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.text, "answer");
  assert.equal(bodies.length, 3);
  assert.equal(bodies[1]?.reasoning_effort, "none");
  assert.equal("reasoning_effort" in bodies[2]!, false);
});

test("AnthropicProvider retries on HTTP 529 and adds /v1 to bare origin", async () => {
  const urls: string[] = [];
  const provider = new AnthropicProvider({
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4-20250514",
    apiKey: "test-key",
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (urls.length === 1) {
        return new Response(JSON.stringify({ error: { message: "Overloaded" } }), {
          status: 529,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "ok from claude" }],
          stop_reason: "end_turn",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const res = await provider.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.text, "ok from claude");
  assert.deepEqual(urls, [
    "https://api.anthropic.com/v1/messages",
    "https://api.anthropic.com/v1/messages",
  ]);
});

test("fetchProviderModels falls back to /v1/models on HTTP 404 for bare origin", async () => {
  const urls: string[] = [];
  const profile = {
    preset: "custom",
    transport: "direct" as const,
    baseUrl: "https://my-host.example",
    model: "m1",
    local: false,
    vision: true,
    consentToSendFrames: false,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto" as const,
  };
  const result = await fetchProviderModels({
    providerId: "custom-1",
    profile,
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (urls.length === 1) return new Response("Not found", { status: 404 });
      return new Response(JSON.stringify({ models: [{ id: "m1", name: "Model 1" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.models.length, 1);
  assert.deepEqual(urls, ["https://my-host.example/models", "https://my-host.example/v1/models"]);
});

test("AutoTransportPlannerProvider rethrows direct error when OpenCode CLI is absent", async () => {
  const directErr = new ProviderError("Provider request failed: DNS lookup failed (ENOTFOUND)", {
    transport: true,
  });
  const primary = {
    id: "custom",
    model: "m",
    supportsVision: true,
    async *stream() {
      throw directErr;
    },
    async turn() {
      throw directErr;
    },
  };
  const gateway = new GatewayPlannerProvider({
    id: "custom",
    model: "m",
    binary: null,
  });
  const auto = new AutoTransportPlannerProvider(primary, () => gateway);
  await assert.rejects(
    async () => {
      await auto.turn({ messages: [{ role: "user", content: "hi" }] });
    },
    /ENOTFOUND/,
  );
});

test("AgentHost: addProvider supports apiFormat anthropic, auto-allows edited baseUrl, and non-blocking start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skyfall-univ-"));
  const configPath = join(dir, "config.json");
  let resolveHelper!: () => void;
  const helperPromise = new Promise<void>((resolve) => {
    resolveHelper = resolve;
  });
  const fakeHelper = {
    running: false,
    onEvent: () => () => {},
    start: async () => {
      await helperPromise;
      return {
        dryRun: true,
        hookActive: false,
        armed: true,
        pid: 123,
        version: "test",
      };
    },
    stop: async () => {},
  };
  const host = new AgentHost({
    configPath,
    helper: fakeHelper as never,
  });
  try {
    // Non-blocking start returns before helper finishes starting.
    await host.start({ waitForHelper: false });
    assert.equal(host.getState().helper.running, false);

    const added = await host.addProvider({
      id: "claude-proxy",
      baseUrl: "https://claude-proxy.example/v1",
      model: "claude-sonnet-4-20250514",
      apiFormat: "anthropic",
      consent: true,
    });
    assert.equal(added.ok, true);
    if (added.ok) {
      assert.equal(added.state.config.providers.profiles["claude-proxy"]?.apiFormat, "anthropic");
      assert.equal(
        added.state.config.network.allowedHosts.includes("claude-proxy.example"),
        true,
      );
    }

    const updated = host.updateConfig({
      providers: {
        profiles: {
          openai: { baseUrl: "https://openai-mirror.example/v1" },
        },
      },
    });
    assert.equal(updated.ok, true);
    if (updated.ok) {
      assert.equal(
        updated.state.config.network.allowedHosts.includes("openai-mirror.example"),
        true,
      );
    }

    const defaults = createDefaultConfig();
    assert.equal(defaults.providers.profiles.deepseek?.model, "deepseek-chat");
    assert.equal(defaults.providers.profiles.deepseek?.vision, false);
    assert.equal(defaults.providers.profiles.anthropic?.apiFormat, "anthropic");
    assert.equal(defaults.providers.profiles.anthropic?.transport, "direct");
  } finally {
    resolveHelper();
    host.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenAICompatibleProvider retries with stripped tool schema before dropping tools", async () => {
  const seenBodies: Array<Record<string, unknown>> = [];
  const provider = new OpenAICompatibleProvider({
    id: "strict-openai",
    baseUrl: "https://api.strict-example.test/v1",
    model: "strict-model",
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      if (seenBodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Invalid schema: minItems is not supported" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "desktop_action", arguments: '{"action":"wait","ms":50}' },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const result = await provider.turn({
    messages: [{ role: "user", content: "wait briefly" }],
    tools: [DESKTOP_TOOL_SPEC],
  });
  assert.equal(seenBodies.length, 2);
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0]?.name, "desktop_action");
  const retryTools = JSON.stringify(seenBodies[1]?.tools ?? []);
  assert.equal(retryTools.includes('"minItems"'), false);
  assert.equal(retryTools.includes('"maxItems"'), false);
  assert.equal(retryTools.includes('"minimum"'), false);
  assert.equal(retryTools.includes('"maximum"'), false);
});

test("OpenAICompatibleProvider halves max_tokens on HTTP 400 too-large error", async () => {
  const seenMaxTokens: number[] = [];
  const provider = new OpenAICompatibleProvider({
    id: "capped",
    baseUrl: "https://api.capped-example.test/v1",
    model: "small-ctx",
    maxTokens: 4096,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number };
      seenMaxTokens.push(body.max_tokens ?? 0);
      if (seenMaxTokens.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "max_tokens exceeds maximum allowed (2048)" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const result = await provider.turn({
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(result.text, "ok");
  assert.deepEqual(seenMaxTokens, [4096, 2048]);
});

test("OpenAICompatibleProvider preserves Azure query params and sends api-key header", async () => {
  let seenUrl = "";
  let seenApiKey = "";
  let seenAuth = "";
  const provider = new OpenAICompatibleProvider({
    id: "azure",
    baseUrl: "https://myres.openai.azure.com/openai/deployments/gpt4o?api-version=2024-06-01",
    model: "gpt4o",
    apiKey: "azure-secret",
    fetchImpl: async (url, init) => {
      seenUrl = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenApiKey = headers["api-key"] ?? "";
      seenAuth = headers.authorization ?? "";
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "azure-ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const result = await provider.turn({ messages: [{ role: "user", content: "ping" }] });
  assert.equal(result.text, "azure-ok");
  assert.equal(
    seenUrl,
    "https://myres.openai.azure.com/openai/deployments/gpt4o/chat/completions?api-version=2024-06-01",
  );
  assert.equal(seenApiKey, "azure-secret");
  assert.equal(seenAuth, "Bearer azure-secret");
});

test("OpenAICompatibleProvider parses NDJSON streaming chunks without data: prefix", async () => {
  const provider = new OpenAICompatibleProvider({
    id: "ollama-ndjson",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5vl:7b",
    fetchImpl: async () => {
      const ndjson =
        '{"message":{"content":"Hel"},"done":false}\n' +
        '{"message":{"content":"lo!"},"done":true}\n';
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(ndjson));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    },
  });
  const deltas: string[] = [];
  const result = await provider.turn({
    messages: [{ role: "user", content: "say hello" }],
    onTextDelta: (d) => deltas.push(d),
  });
  assert.equal(result.text, "Hello!");
  assert.deepEqual(deltas, ["Hel", "lo!"]);
});

test("OpenAICompatibleProvider sends accept: application/json when stream is disabled", async () => {
  const seenAccepts: string[] = [];
  const provider = new OpenAICompatibleProvider({
    id: "nostream",
    baseUrl: "https://api.nostream.test/v1",
    model: "m1",
    fetchImpl: async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAccepts.push(headers.accept ?? "");
      if (seenAccepts.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "stream must be false for this model" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const result = await provider.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(result.text, "ok");
  assert.equal(seenAccepts[0], "text/event-stream");
  assert.equal(seenAccepts[1], "application/json");
});
