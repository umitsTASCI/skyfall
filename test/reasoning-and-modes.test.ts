import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDER_PRESETS,
  REASONING_EFFORTS,
  createDefaultConfig,
  mergeConfig,
} from "../src/config/schema.ts";
import { loadConfig } from "../src/config/store.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { OpenAICompatibleProvider, resolveWatchdogLimits } from "../src/providers/openai-compatible.ts";
import { ProviderError } from "../src/providers/types.ts";
import { describeReasoningSupport } from "../src/providers/reasoning.ts";
import {
  REASONING_EFFORTS as UI_REASONING_EFFORTS,
  describeReasoningSupport as describeUiReasoningSupport,
} from "../src/desktop/renderer/reasoning-ui.ts";
import { AgentHost } from "../src/desktop/host.ts";

function sseJsonResponse(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function httpError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseData(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

interface ScriptedSseApi {
  send: (chunk: string, delayMs?: number) => void;
  tick: (chunk: string, everyMs: number) => void;
  close: () => void;
}

// SSE response whose body is tied to the request AbortSignal like a real
// fetch response, so watchdog aborts reject a pending reader.read().
function scriptedSse(
  signal: AbortSignal | null | undefined,
  script: (api: ScriptedSseApi) => void,
): Response {
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const intervals: Array<ReturnType<typeof setInterval>> = [];
  const cleanup = (): void => {
    timers.forEach((timer) => clearTimeout(timer));
    intervals.forEach((interval) => clearInterval(interval));
    timers.length = 0;
    intervals.length = 0;
  };
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        let abortRef: (() => void) | null = null;
        const abort = (): void => {
          cleanup();
          try {
            controller.error(new DOMException("Aborted", "AbortError"));
          } catch {
            // Stream already closed.
          }
        };
        const send = (chunk: string): void => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            closed = true;
          }
        };
        const close = (): void => {
          if (closed) return;
          closed = true;
          cleanup();
          if (abortRef) signal?.removeEventListener("abort", abortRef);
          try {
            controller.close();
          } catch {
            // Stream already errored.
          }
        };
        abortRef = abort;
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener("abort", abort, { once: true });
        script({
          send: (chunk, delayMs = 0) => {
            if (delayMs > 0) timers.push(setTimeout(() => send(chunk), delayMs));
            else send(chunk);
          },
          tick: (chunk, everyMs) => {
            intervals.push(setInterval(() => send(chunk), everyMs));
          },
          close,
        });
      },
      cancel() {
        cleanup();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function jsonReply(content: string, extra: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content, ...extra }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

test("schema & legacy migration support all 7 reasoning effort levels", () => {
  assert.deepEqual(REASONING_EFFORTS, [
    "auto",
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  for (const preset of Object.values(PROVIDER_PRESETS)) {
    assert.equal(preset.reasoningEffort, "auto");
  }
  const base = createDefaultConfig();
  for (const effort of REASONING_EFFORTS) {
    const next = mergeConfig(base, {
      providers: { profiles: { deepseek: { reasoningEffort: effort } } },
    });
    assert.equal(next.providers.profiles.deepseek?.reasoningEffort, effort);
  }
  assert.throws(() =>
    mergeConfig(base, {
      providers: { profiles: { deepseek: { reasoningEffort: "galaxy-brain" } } },
    }),
  );

  const dir = mkdtempSync(join(tmpdir(), "skyfall-reasoning-cfg-"));
  try {
    const cfgPath = join(dir, "config.json");
    const legacy = structuredClone(base) as unknown as {
      providers: { profiles: Record<string, Record<string, unknown>> };
    };
    delete legacy.providers.profiles.deepseek!.reasoningEffort;
    legacy.providers.profiles.google!.reasoningEffort = "invalid-level";
    writeFileSync(cfgPath, JSON.stringify(legacy), "utf8");
    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.providers.profiles.deepseek?.reasoningEffort, "auto");
    assert.equal(loaded.providers.profiles.google?.reasoningEffort, "auto");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("describeReasoningSupport classifies all major families", () => {
  assert.equal(
    describeReasoningSupport({ baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-5" }).family,
    "openrouter",
  );
  assert.equal(
    describeReasoningSupport({
      baseUrl: "https://integrate.api.nvidia.com/v1",
      model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    }).family,
    "nvidia",
  );
  assert.equal(
    describeReasoningSupport({ preset: "anthropic", model: "claude-sonnet-4-20250514" }).family,
    "anthropic",
  );
  assert.equal(
    describeReasoningSupport({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-2.5-flash",
    }).family,
    "gemini",
  );
  assert.equal(
    describeReasoningSupport({ baseUrl: "https://api.openai.com/v1", model: "o3-mini" }).family,
    "openai",
  );
  assert.equal(
    describeReasoningSupport({ baseUrl: "https://my-proxy.example/v1", model: "my-model" }).family,
    "generic",
  );
  assert.deepEqual(UI_REASONING_EFFORTS, REASONING_EFFORTS);
  assert.equal(
    describeUiReasoningSupport({
      baseUrl: "https://integrate.api.nvidia.com/v1",
      model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    }).family,
    "nvidia",
  );
});

test("OpenAICompatibleProvider maps reasoningEffort for OpenRouter, NVIDIA NIM, Gemini, OpenAI, and custom endpoints", async () => {
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
  const makeFetch = (): typeof fetch => async (input, init) => {
    captured.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return sseJsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
  };

  // OpenRouter off & xhigh
  for (const [effort, expected] of [
    ["off", { enabled: false }],
    ["xhigh", { effort: "xhigh" }],
  ] as const) {
    captured.length = 0;
    const p = new OpenAICompatibleProvider({
      id: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "openai/gpt-5",
      reasoningEffort: effort,
      fetchImpl: makeFetch(),
    });
    await p.turn({ messages: [{ role: "user", content: "hi" }] });
    assert.deepEqual(captured[0]?.body.reasoning, expected);
  }

  // NVIDIA NIM Super VL on & off
  captured.length = 0;
  await new OpenAICompatibleProvider({
    id: "nvidia",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    reasoningEffort: "high",
    fetchImpl: makeFetch(),
  }).turn({ messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(captured[0]?.body.chat_template_kwargs, { enable_thinking: true });
  assert.equal(captured[0]?.body.reasoning_effort, "high");

  captured.length = 0;
  await new OpenAICompatibleProvider({
    id: "nvidia",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    reasoningEffort: "off",
    fetchImpl: makeFetch(),
  }).turn({ messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(captured[0]?.body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(captured[0]?.body.reasoning_effort, undefined);

  // Gemini OpenAI-compat off maps to "none"
  captured.length = 0;
  await new OpenAICompatibleProvider({
    id: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    reasoningEffort: "off",
    fetchImpl: makeFetch(),
  }).turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(captured[0]?.body.reasoning_effort, "none");

  // auto omits reasoning params
  captured.length = 0;
  await new OpenAICompatibleProvider({
    id: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    reasoningEffort: "auto",
    fetchImpl: makeFetch(),
  }).turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(captured[0]?.body.reasoning_effort, undefined);
  assert.equal(captured[0]?.body.reasoning, undefined);
  assert.equal(captured[0]?.body.chat_template_kwargs, undefined);
});

test("OpenAICompatibleProvider adaptively downgrades and falls back on HTTP 400 reasoning errors", async () => {
  // 1. xhigh -> high -> keep chat_template_kwargs only (NVIDIA NIM)
  const nimBodies: Array<Record<string, unknown>> = [];
  const nim = new OpenAICompatibleProvider({
    id: "nvidia",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    reasoningEffort: "xhigh",
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      nimBodies.push(body);
      if (body.reasoning_effort !== undefined) {
        return httpError(400, "reasoning_effort is not supported for this model");
      }
      return sseJsonResponse({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] });
    },
  });
  const nimRes = await nim.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(nimRes.text, "done");
  assert.equal(nimBodies[0]?.reasoning_effort, "xhigh");
  assert.equal(nimBodies[1]?.reasoning_effort, "high");
  assert.equal(nimBodies[2]?.reasoning_effort, undefined);
  assert.deepEqual(nimBodies[2]?.chat_template_kwargs, { enable_thinking: true });

  // 2. Custom endpoint off -> fallback to chat_template_kwargs -> strip if still rejected
  const customBodies: Array<Record<string, unknown>> = [];
  const custom = new OpenAICompatibleProvider({
    id: "custom-vllm",
    baseUrl: "https://custom.example.com/v1",
    model: "custom-chat",
    reasoningEffort: "off",
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      customBodies.push(body);
      if (body.reasoning_effort !== undefined) {
        return httpError(400, "unknown field reasoning_effort");
      }
      if (body.chat_template_kwargs !== undefined) {
        return httpError(400, "unsupported chat_template_kwargs");
      }
      return sseJsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    },
  });
  const customRes = await custom.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(customRes.text, "ok");
  assert.equal(customBodies.length, 3);
  assert.equal(customBodies[0]?.reasoning_effort, "none");
  assert.deepEqual(customBodies[1]?.chat_template_kwargs, { enable_thinking: false });
  assert.equal(customBodies[2]?.reasoning_effort, undefined);
  assert.equal(customBodies[2]?.chat_template_kwargs, undefined);

  // 3. Gemini minimal -> low downgrade
  const geminiBodies: Array<Record<string, unknown>> = [];
  const gemini = new OpenAICompatibleProvider({
    id: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    reasoningEffort: "minimal",
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      geminiBodies.push(body);
      if (body.reasoning_effort === "minimal") {
        return httpError(400, "reasoning_effort invalid enum value minimal");
      }
      return sseJsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    },
  });
  const geminiRes = await gemini.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(geminiRes.text, "ok");
  assert.equal(geminiBodies[0]?.reasoning_effort, "minimal");
  assert.equal(geminiBodies[1]?.reasoning_effort, "low");
});

test("AnthropicProvider sends thinking budgets, omits temperature, raises max_tokens, and falls back on HTTP 400", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const p = new AnthropicProvider({
    model: "claude-sonnet-4-20250514",
    maxTokens: 1024,
    temperature: 0.3,
    reasoningEffort: "xhigh",
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      return sseJsonResponse({
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
      });
    },
  });
  await p.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(bodies[0]?.thinking, { type: "enabled", budget_tokens: 16384 });
  assert.equal(bodies[0]?.max_tokens, 17408);
  assert.equal(bodies[0]?.temperature, undefined);

  const fallbackBodies: Array<Record<string, unknown>> = [];
  const legacy = new AnthropicProvider({
    model: "claude-3-haiku",
    maxTokens: 1024,
    temperature: 0.2,
    reasoningEffort: "medium",
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      fallbackBodies.push(body);
      if (body.thinking !== undefined) {
        return httpError(400, "thinking is not supported for this model");
      }
      return sseJsonResponse({
        content: [{ type: "text", text: "legacy-ok" }],
        stop_reason: "end_turn",
      });
    },
  });
  const res = await legacy.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.text, "legacy-ok");
  assert.equal(fallbackBodies.length, 2);
  assert.equal(fallbackBodies[1]?.thinking, undefined);
  assert.equal(fallbackBodies[1]?.temperature, 0.2);
});

test("AgentHost supports setMode and custom provider reasoningEffort persistence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skyfall-host-modes-"));
  const host = new AgentHost({
    configPath: join(dir, "config.json"),
    autoDiscover: false,
    autoHelper: false,
  });
  try {
    for (const mode of ["guide", "background", "drive", "live", "dry_run"] as const) {
      const res = host.setMode(mode);
      assert.equal(res.ok, true);
      if (res.ok) assert.equal(res.state.config.agent.mode, mode);
    }
    const invalid = host.setMode("turbo_mode");
    assert.equal(invalid.ok, false);

    const added = await host.addProvider({
      id: "my-nim-proxy",
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      reasoningEffort: "high",
    });
    assert.equal(added.ok, true);
    if (added.ok) {
      const summary = added.state.providers.find((p) => p.id === "my-nim-proxy");
      assert.equal(summary?.reasoningEffort, "high");
    }

    const updated = host.updateConfig({
      providers: { profiles: { "my-nim-proxy": { reasoningEffort: "xhigh" } } },
    });
    assert.equal(updated.ok, true);
    if (updated.ok) {
      const summary = updated.state.providers.find((p) => p.id === "my-nim-proxy");
      assert.equal(summary?.reasoningEffort, "xhigh");
    }
    const onDisk = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as {
      providers: { profiles: Record<string, { reasoningEffort?: string }> };
    };
    assert.equal(onDisk.providers.profiles["my-nim-proxy"]?.reasoningEffort, "xhigh");
  } finally {
    await host.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveWatchdogLimits defaults idle and reasoning deadlines to min(45s, timeoutMs)", () => {
  assert.deepEqual(resolveWatchdogLimits(undefined, undefined, undefined), {
    totalMs: undefined,
    idleMs: 45_000,
    reasoningMs: 45_000,
  });
  assert.deepEqual(resolveWatchdogLimits(90_000, undefined, undefined), {
    totalMs: 90_000,
    idleMs: 45_000,
    reasoningMs: 45_000,
  });
  assert.deepEqual(resolveWatchdogLimits(5_000, undefined, undefined), {
    totalMs: 5_000,
    idleMs: 5_000,
    reasoningMs: 5_000,
  });
  assert.deepEqual(resolveWatchdogLimits(5_000, 120, 80), {
    totalMs: 5_000,
    idleMs: 120,
    reasoningMs: 80,
  });
  assert.deepEqual(resolveWatchdogLimits(0, -5, 0), {
    totalMs: undefined,
    idleMs: 0,
    reasoningMs: 0,
  });
});

test("NVIDIA NIM auto defaults thinking off and drops the template kwarg when the server rejects it", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = new OpenAICompatibleProvider({
    id: "nvidia",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    reasoningEffort: "auto",
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      if (bodies.length === 1) {
        return httpError(400, "chat_template_kwargs is not supported for this model");
      }
      return sseJsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    },
  });
  const first = await provider.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(first.text, "ok");
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0]?.chat_template_kwargs, { enable_thinking: false });
  assert.equal(bodies[0]?.reasoning_effort, undefined);
  assert.equal(bodies[1]?.chat_template_kwargs, undefined);
  assert.equal(bodies[1]?.reasoning_effort, undefined);

  const second = await provider.turn({ messages: [{ role: "user", content: "again" }] });
  assert.equal(second.text, "ok");
  assert.equal(bodies.length, 3);
  assert.equal(bodies[2]?.chat_template_kwargs, undefined);
  assert.equal(bodies[2]?.reasoning_effort, undefined);
});

test("turn() retries once with thinking disabled when auto returns only reasoning", { timeout: 5000 }, async () => {
  // 1. Non-stream JSON hit max_tokens while thinking; the retry disables thinking.
  const jsonBodies: Array<Record<string, unknown>> = [];
  const jsonProvider = new OpenAICompatibleProvider({
    id: "custom-reasoner",
    baseUrl: "https://example.test/v1",
    model: "thinker",
    reasoningEffort: "auto",
    fetchImpl: async (_input, init) => {
      jsonBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (jsonBodies.length === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              { message: { content: "", reasoning_content: "thinking hard" }, finish_reason: "length" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return jsonReply("done");
    },
  });
  const jsonResult = await jsonProvider.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(jsonResult.text, "done");
  assert.equal(jsonBodies.length, 2);
  assert.equal(jsonBodies[0]?.reasoning_effort, undefined);
  assert.equal(jsonBodies[0]?.chat_template_kwargs, undefined);
  assert.equal(jsonBodies[1]?.reasoning_effort, "none");

  // 2. SSE stream that only emits reasoning then [DONE] is retried as well.
  const sseBodies: Array<Record<string, unknown>> = [];
  const sseProvider = new OpenAICompatibleProvider({
    id: "custom-reasoner",
    baseUrl: "https://example.test/v1",
    model: "thinker",
    reasoningEffort: "auto",
    fetchImpl: async (_input, init) => {
      sseBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (sseBodies.length === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const encoder = new TextEncoder();
              controller.enqueue(
                encoder.encode(
                  sseData({ choices: [{ delta: { reasoning_content: "hmm" } }] }) +
                    "data: [DONE]\n\n",
                ),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder();
            controller.enqueue(
              encoder.encode(sseData({ choices: [{ delta: { content: "sse ok" } }] }) + "data: [DONE]\n\n"),
            );
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const sseResult = await sseProvider.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(sseResult.text, "sse ok");
  assert.equal(sseBodies.length, 2);
  assert.equal(sseBodies[0]?.reasoning_effort, undefined);
  assert.equal(sseBodies[1]?.reasoning_effort, "none");

  // 3. Two reasoning-only length cutoffs surface a typed reasoning_only error.
  const stuckBodies: Array<Record<string, unknown>> = [];
  const stuckProvider = new OpenAICompatibleProvider({
    id: "custom-reasoner",
    baseUrl: "https://example.test/v1",
    model: "thinker",
    reasoningEffort: "auto",
    fetchImpl: async (_input, init) => {
      stuckBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "", reasoning_content: "still thinking" }, finish_reason: "length" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  await assert.rejects(
    () => stuckProvider.turn({ messages: [{ role: "user", content: "hi" }] }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.code, "reasoning_only");
      assert.equal(error.transport, false);
      assert.match(error.message, /düşünme/);
      return true;
    },
  );
  assert.equal(stuckBodies.length, 2);
  assert.equal(stuckBodies[1]?.reasoning_effort, "none");
});

test("reasoning watchdog aborts a continuously-thinking auto stream before idle and recovers", { timeout: 5000 }, async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = new OpenAICompatibleProvider({
    id: "custom-reasoner",
    baseUrl: "https://example.test/v1",
    model: "thinker",
    reasoningEffort: "auto",
    idleTimeoutMs: 800,
    reasoningTimeoutMs: 50,
    fetchImpl: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (bodies.length === 1) {
        return scriptedSse(init?.signal, ({ tick }) => {
          tick(sseData({ choices: [{ delta: { reasoning_content: "thinking " } }] }), 15);
        });
      }
      return scriptedSse(init?.signal, ({ send, close }) => {
        send(sseData({ choices: [{ delta: { content: "ok" } }] }) + "data: [DONE]\n\n");
        close();
      });
    },
  });
  const startedAt = Date.now();
  const result = await provider.turn({ messages: [{ role: "user", content: "hi" }] });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.text, "ok");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0]?.reasoning_effort, undefined);
  assert.equal(bodies[1]?.reasoning_effort, "none");
  assert.ok(elapsed < 750, `expected reasoning stall before the 800ms idle deadline, took ${elapsed}ms`);
});

test("idle watchdog turns silent streams into fast non-transport stall errors", { timeout: 8000 }, async () => {
  // 1. Explicit reasoning effort: no thinking-off recovery, one stall retry, then typed error.
  const silentBodies: Array<Record<string, unknown>> = [];
  const silentProvider = new OpenAICompatibleProvider({
    id: "custom",
    baseUrl: "https://example.test/v1",
    model: "m",
    reasoningEffort: "high",
    idleTimeoutMs: 40,
    reasoningTimeoutMs: 40,
    fetchImpl: async (_input, init) => {
      silentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return scriptedSse(init?.signal, () => {
        // Headers arrive, then the upstream sends nothing.
      });
    },
  });
  const startedAt = Date.now();
  await assert.rejects(
    () => silentProvider.turn({ messages: [{ role: "user", content: "hi" }] }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.code, "stall");
      assert.equal(error.transport, false);
      assert.equal(error.status, undefined);
      return true;
    },
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(silentBodies.length, 2);
  assert.equal(silentBodies[0]?.reasoning_effort, "high");
  assert.equal(silentBodies[1]?.reasoning_effort, "high");
  assert.ok(elapsed >= 300 && elapsed < 2000, `stall surfaced in ${elapsed}ms`);

  // 2. Auto: recovery switches thinking off, then the stall retry, then a clear error.
  const autoBodies: Array<Record<string, unknown>> = [];
  const autoProvider = new OpenAICompatibleProvider({
    id: "custom",
    baseUrl: "https://example.test/v1",
    model: "m",
    reasoningEffort: "auto",
    idleTimeoutMs: 40,
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      autoBodies.push(body);
      // First turn: response headers, no stream body. Second turn: fetch hangs.
      if (autoBodies.length === 1) return scriptedSse(init?.signal, () => {});
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    },
  });
  await assert.rejects(
    () => autoProvider.turn({ messages: [{ role: "user", content: "hi" }] }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.code, "stall");
      assert.equal(error.transport, false);
      return true;
    },
  );
  assert.equal(autoBodies.length, 3);
  assert.equal(autoBodies[0]?.reasoning_effort, undefined);
  assert.equal(autoBodies[1]?.reasoning_effort, "none");
  assert.equal(autoBodies[2]?.reasoning_effort, "none");
});

test("stream() recovers from reasoning-only JSON/SSE and reasoning stalls when auto", { timeout: 8000 }, async () => {
  // 1. SSE reasoning-only end recovers with thinking off.
  const sseBodies: Array<Record<string, unknown>> = [];
  const sseProvider = new OpenAICompatibleProvider({
    id: "custom",
    baseUrl: "https://example.test/v1",
    model: "m",
    reasoningEffort: "auto",
    fetchImpl: async (_input, init) => {
      sseBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (sseBodies.length === 1) {
        return scriptedSse(init?.signal, ({ send, close }) => {
          send(sseData({ choices: [{ delta: { reasoning_content: "hmm" } }] }) + "data: [DONE]\n\n");
          close();
        });
      }
      return scriptedSse(init?.signal, ({ send, close }) => {
        send(sseData({ choices: [{ delta: { content: "ok" } }] }) + "data: [DONE]\n\n");
        close();
      });
    },
  });
  let sseText = "";
  for await (const chunk of sseProvider.stream({ system: "s", user: "u" })) sseText += chunk;
  assert.equal(sseText, "ok");
  assert.equal(sseBodies.length, 2);
  assert.equal(sseBodies[1]?.reasoning_effort, "none");

  // 2. Non-SSE JSON reasoning-only response recovers too.
  const jsonBodies: Array<Record<string, unknown>> = [];
  const jsonProvider = new OpenAICompatibleProvider({
    id: "custom",
    baseUrl: "https://example.test/v1",
    model: "m",
    reasoningEffort: "auto",
    fetchImpl: async (_input, init) => {
      jsonBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (jsonBodies.length === 1) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "", reasoning_content: "thinking" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return jsonReply("json ok");
    },
  });
  let jsonText = "";
  for await (const chunk of jsonProvider.stream({ system: "s", user: "u" })) jsonText += chunk;
  assert.equal(jsonText, "json ok");
  assert.equal(jsonBodies.length, 2);
  assert.equal(jsonBodies[1]?.reasoning_effort, "none");

  // 3. A reasoning-only stream that never answers is aborted by the reasoning
  // watchdog even while bytes keep arriving, then recovered.
  const stallBodies: Array<Record<string, unknown>> = [];
  const stallProvider = new OpenAICompatibleProvider({
    id: "custom",
    baseUrl: "https://example.test/v1",
    model: "m",
    reasoningEffort: "auto",
    idleTimeoutMs: 800,
    reasoningTimeoutMs: 50,
    fetchImpl: async (_input, init) => {
      stallBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (stallBodies.length === 1) {
        return scriptedSse(init?.signal, ({ tick }) => {
          tick(sseData({ choices: [{ delta: { reasoning_content: "thinking " } }] }), 15);
        });
      }
      return scriptedSse(init?.signal, ({ send, close }) => {
        send(sseData({ choices: [{ delta: { content: "recovered" } }] }) + "data: [DONE]\n\n");
        close();
      });
    },
  });
  const startedAt = Date.now();
  let stallText = "";
  for await (const chunk of stallProvider.stream({ system: "s", user: "u" })) stallText += chunk;
  const elapsed = Date.now() - startedAt;
  assert.equal(stallText, "recovered");
  assert.equal(stallBodies.length, 2);
  assert.equal(stallBodies[1]?.reasoning_effort, "none");
  assert.ok(elapsed < 750, `expected reasoning stall before the 800ms idle deadline, took ${elapsed}ms`);
});
