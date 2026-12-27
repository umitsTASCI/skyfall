import assert from "node:assert/strict";
import test from "node:test";
import { AgentSession } from "../src/core/session.ts";
import { createDefaultConfig, PROVIDER_PRESETS } from "../src/config/schema.ts";
import { SkyfallPointer, type PointerClient } from "../src/native/pointer.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { fetchProviderModels } from "../src/providers/model-fetcher.ts";
import { OpenAICompatibleProvider } from "../src/providers/openai-compatible.ts";
import { DESKTOP_TOOL_SPEC } from "../src/providers/prompt.ts";
import type { PlannerProvider, ProviderTurnRequest, ProviderTurnResult } from "../src/providers/types.ts";
import { OpenAIRealtimeClient, type OpenAIRealtimeSocket } from "../src/voice/openai-realtime.ts";

function sseResponse(events: string[]): Response {
  const body = `${events.join("\n\n")}\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("OpenAICompatibleProvider.turn streams tool_calls deltas", async () => {
  const fetchImpl: typeof fetch = async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"desktop","arguments":"{\\"steps\\":["}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"action\\":\\"click\\",\\"x\\":500,\\"y\\":500}]}"}}]}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      "data: [DONE]",
    ]);

  const provider = new OpenAICompatibleProvider({
    id: "openai",
    baseUrl: "https://api.example.com/v1",
    model: "gpt-4o",
    apiKey: "sk-test-secret",
    supportsVision: true,
    fetchImpl,
  });

  const result = await provider.turn({
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "click center", images: [{ mimeType: "image/jpeg", dataBase64: "AAAA" }] },
    ],
    tools: [DESKTOP_TOOL_SPEC],
  });

  assert.equal(result.finishReason, "tool_calls");
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0]?.id, "call_1");
  assert.equal(result.toolCalls[0]?.name, "desktop");
  assert.deepEqual(JSON.parse(result.toolCalls[0]!.argumentsJson), {
    steps: [{ action: "click", x: 500, y: 500 }],
  });
});

test("OpenAICompatibleProvider.turn surfaces clear error on reasoning-only length cutoff", async () => {
  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: "length",
            message: { content: "", reasoning_content: "thinking deeply..." },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const provider = new OpenAICompatibleProvider({
    id: "deepseek",
    baseUrl: "https://api.example.com/v1",
    model: "deepseek-reasoner",
    fetchImpl,
  });

  await assert.rejects(
    () => provider.turn({ messages: [{ role: "user", content: "hello" }] }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /max_tokens|token/i);
      return true;
    },
  );
});

test("OpenAICompatibleProvider.turn retries without tools on HTTP 400", async () => {
  let calls = 0;
  let sawToolsOnSecond = false;
  const fetchImpl: typeof fetch = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { tools?: unknown };
    if (calls === 1) {
      assert.ok(Array.isArray(body.tools));
      return new Response(JSON.stringify({ error: { message: "tools parameter not supported" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    sawToolsOnSecond = body.tools !== undefined;
    return new Response(
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: '{"action":"done","message":"ok"}' } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const provider = new OpenAICompatibleProvider({
    id: "custom",
    baseUrl: "https://api.example.com/v1",
    model: "vision-model",
    fetchImpl,
  });

  const result = await provider.turn({
    messages: [{ role: "user", content: "hi" }],
    tools: [DESKTOP_TOOL_SPEC],
  });

  assert.equal(calls, 2);
  assert.equal(sawToolsOnSecond, false);
  assert.match(result.text, /"done"/);
});

test("AnthropicProvider.turn sends vision image, parses tool_use SSE, and redacts API key", async () => {
  let capturedBody: Record<string, unknown> = {};
  const secret = "sk-ant-top-secret-value";
  const fetchImpl: typeof fetch = async (_url, init) => {
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return sseResponse([
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"desktop","input":{}}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"steps\\":[{\\"action\\":\\"done\\",\\"message\\":\\"tamam\\"}]}"}}',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    ]);
  };

  const provider = new AnthropicProvider({
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-20250514",
    apiKey: secret,
    supportsVision: true,
    fetchImpl,
  });

  const result = await provider.turn({
    messages: [
      { role: "system", content: "system prompt" },
      {
        role: "user",
        content: "bitir",
        images: [{ mimeType: "image/jpeg", dataBase64: "AQID" }],
      },
    ],
    tools: [DESKTOP_TOOL_SPEC],
  });

  assert.equal(capturedBody.system, "system prompt");
  assert.ok(Array.isArray(capturedBody.tools));
  const messages = capturedBody.messages as Array<{ content: Array<{ type: string }> }>;
  assert.ok(messages[0]?.content.some((block) => block.type === "image"));
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0]?.id, "toolu_1");
  assert.equal(result.toolCalls[0]?.name, "desktop");
  assert.equal(result.finishReason, "tool_use");

  // Error redaction check
  const failProvider = new AnthropicProvider({
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-20250514",
    apiKey: secret,
    fetchImpl: async () => new Response(`bad key ${secret}`, { status: 401 }),
  });
  await assert.rejects(
    () => failProvider.turn({ messages: [{ role: "user", content: "hi" }] }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(secret), false);
      assert.match(error.message, /\[redacted\]/);
      return true;
    },
  );
});

test("fetchProviderModels handles OpenAI-compat, Ollama, Google, and Anthropic", async () => {
  const cfg = createDefaultConfig();

  // OpenRouter-style explicit image modality
  const openrouter = await fetchProviderModels({
    providerId: "openrouter",
    profile: { preset: "openrouter", consentToSendFrames: false, ...PROVIDER_PRESETS.openrouter },
    apiKey: "sk-or",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "google/gemini-2.5-flash:free",
              name: "Gemini 2.5 Flash",
              architecture: { input_modalities: ["text", "image"] },
              pricing: { prompt: "0", completion: "0" },
            },
            {
              id: "text/only-model",
              name: "Text Only",
              architecture: { input_modalities: ["text"] },
            },
          ],
        }),
        { status: 200 },
      ),
  });
  assert.equal(openrouter.ok, true);
  assert.equal(openrouter.models.length, 1);
  assert.equal(openrouter.models[0]?.id, "google/gemini-2.5-flash:free");
  assert.equal(openrouter.models[0]?.free, true);
  assert.equal(openrouter.models[0]?.visionVerified, true);

  // Anthropic
  const anthropic = await fetchProviderModels({
    providerId: "anthropic",
    profile: { preset: "anthropic", consentToSendFrames: false, ...PROVIDER_PRESETS.anthropic },
    apiKey: "sk-ant",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [{ id: "claude-sonnet-4-20250514", display_name: "Claude Sonnet 4" }],
        }),
        { status: 200 },
      ),
  });
  assert.equal(anthropic.ok, true);
  assert.equal(anthropic.models.length, 1);
  assert.equal(anthropic.models[0]?.id, "claude-sonnet-4-20250514");

  // Google Gemini
  const google = await fetchProviderModels({
    providerId: "google",
    profile: { ...cfg.providers.profiles.google! },
    apiKey: "AIza-test",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              name: "models/gemini-2.5-flash",
              displayName: "Gemini 2.5 Flash",
              supportedGenerationMethods: ["generateContent"],
            },
            {
              name: "models/text-embedding-004",
              displayName: "Embedding",
              supportedGenerationMethods: ["embedContent"],
            },
          ],
        }),
        { status: 200 },
      ),
  });
  assert.equal(google.ok, true);
  assert.equal(google.models.length, 1);
  assert.equal(google.models[0]?.id, "gemini-2.5-flash");

  // Ollama
  const ollama = await fetchProviderModels({
    providerId: "ollama",
    profile: { ...cfg.providers.profiles.ollama! },
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({ models: [{ name: "qwen2.5vl:7b" }, { name: "llama3:8b" }] }),
          { status: 200 },
        );
      }
      const isVl = target.includes("show") || true;
      return new Response(
        JSON.stringify({ capabilities: isVl ? ["completion", "vision"] : ["completion"] }),
        { status: 200 },
      );
    },
  });
  assert.equal(ollama.ok, true);
  assert.ok(ollama.models.some((m) => m.id === "qwen2.5vl:7b"));
});

test("OpenAIRealtimeClient connects, sends session.update, audio, tool output, and cancels", async () => {
  const sent: Array<Record<string, unknown>> = [];
  let sock!: OpenAIRealtimeSocket;
  const client = new OpenAIRealtimeClient({
    apiKey: "sk-rt-test",
    model: "gpt-realtime",
    voice: "alloy",
    systemInstruction: "Be concise.",
    socketFactory: () => {
      sock = {
        readyState: 0,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send(data: string) {
          sent.push(JSON.parse(data) as Record<string, unknown>);
        },
        close() {
          sock.readyState = 3;
        },
      };
      queueMicrotask(() => {
        sock.readyState = 1;
        sock.onopen?.({});
      });
      return sock;
    },
  });

  await client.connect();
  assert.equal(client.isReady, true);
  assert.equal(sent[0]?.type, "session.update");
  assert.equal(client.sendAudio("AAAA"), true);
  assert.equal(client.sendToolOutput("call_1", "done", "JPEGDATA"), true);
  assert.equal(client.cancelResponse(), true);
  assert.ok(sent.some((msg) => msg.type === "input_audio_buffer.append"));
  assert.ok(sent.some((msg) => msg.type === "response.create"));
  assert.ok(sent.some((msg) => msg.type === "response.cancel"));
  client.close();
  assert.equal(client.isClosed, true);
});

test("AgentSession native tool loop translates zoom coordinates and continues after recoverable errors", async () => {
  const turns: ProviderTurnRequest[] = [];
  let step = 0;
  const scripted: ProviderTurnResult[] = [
    {
      text: "",
      toolCalls: [
        {
          id: "c1",
          name: "desktop",
          argumentsJson: JSON.stringify({ steps: [{ action: "zoom", x: 500, y: 500, w: 200, h: 200 }] }),
        },
      ],
    },
    {
      text: "",
      toolCalls: [
        {
          id: "c2",
          name: "desktop",
          argumentsJson: JSON.stringify({ steps: [{ action: "click", x: 500, y: 500 }] }),
        },
      ],
    },
    {
      text: "",
      toolCalls: [
        {
          id: "c3",
          name: "desktop",
          argumentsJson: JSON.stringify({ steps: [{ action: "done", message: "zoom clicked" }] }),
        },
      ],
    },
  ];

  const provider: PlannerProvider = {
    id: "mock",
    model: "mock-vl",
    supportsVision: true,
    async *stream() {
      yield "";
    },
    async turn(request) {
      turns.push(structuredClone(request));
      return scripted[step++] ?? { text: "", toolCalls: [] };
    },
  };

  const executedActions: Array<{ action: string; target: { x: number; y: number } | null }> = [];
  let callNum = 0;
  const session = new AgentSession({
    provider,
    mode: "live",
    maxTurns: 6,
    maxSteps: 10,
    captureFrame: async (opts) => ({
      mimeType: "image/jpeg",
      dataBase64: opts?.crop ? "CROP" : "FULL",
    }),
    executor: {
      async execute(action, target) {
        callNum += 1;
        executedActions.push({ action: action.action, target });
        if (callNum === 1) return { executed: true, note: "simulated minor notice" };
        return { executed: true };
      },
    },
  });

  const result = await session.run("zoom and click");
  assert.equal(result.status, "done");
  assert.equal(result.message, "zoom clicked");
  assert.equal(turns.length, 3);
  const clicked = executedActions.find((a) => a.action === "click");
  assert.ok(clicked?.target);
  // Zoom box starting at top-left (500,500) with size (200,200) spans [500..700]; crop center 500 -> 600.
  assert.equal(clicked.target.x, 600);
  assert.equal(clicked.target.y, 600);
});

test("SkyfallPointer onPressChange fires blue click ring even while mouse input is locked", async () => {
  const pressEvents: boolean[] = [];
  const client: PointerClient = {
    async request<T>(cmd: string): Promise<T> {
      if (cmd === "pointer_state") {
        return {
          x: 500,
          y: 500,
          virtual: { x: 0, y: 0, width: 1000, height: 1000 },
          primary: { x: 0, y: 0, width: 1000, height: 1000 },
          buttons: { left: false, right: false, middle: false, any: false },
        } as T;
      }
      if (cmd === "pointer_move_px" || cmd === "pointer_move") {
        return { moved: true, x: 500, y: 500 } as T;
      }
      return { ok: true } as T;
    },
  };

  const pointer = new SkyfallPointer(client, {
    smoothMove: false,
    restoreCursor: false,
    guardUserDrag: false,
    isUserInputLocked: () => true,
    onPressChange: (pressed) => pressEvents.push(pressed),
    sleep: async () => {},
  });

  await pointer.click({ x: 500, y: 500 }, "left", 1);
  assert.deepEqual(pressEvents, [true, false]);
});
