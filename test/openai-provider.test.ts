import test from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleProvider, buildUserContent } from "../src/providers/openai-compatible.ts";
import { ProviderError, type ProviderPrompt } from "../src/providers/types.ts";

function sseStream(parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}

test("streams OpenAI-compatible SSE content across split chunks", async () => {
  const contents = [
    '{"action":"move","x":10,"y":20}\n',
    '{"action":"done","message":"ok"}\n',
  ];
  const events = contents.map(
    (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
  );
  const splitAt = 17;
  const chunks = [
    events[0]!.slice(0, splitAt),
    events[0]!.slice(splitAt) + events[1]!.slice(0, 11),
    events[1]!.slice(11) + "data: [DONE]\n\n",
  ];

  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(url);
    seenInit = init;
    return new Response(sseStream(chunks), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;

  const provider = new OpenAICompatibleProvider({
    id: "opencode-zen",
    baseUrl: "https://opencode.ai/zen/v1/",
    model: "deepseek-v4.1-flash-free",
    apiKey: "test-key",
    temperature: 0.1,
    maxTokens: 256,
    fetchImpl,
  });

  const chunksOut: string[] = [];
  for await (const text of provider.stream({ system: "sys", user: "task" })) {
    chunksOut.push(text);
  }
  assert.equal(chunksOut.join(""), contents.join(""));
  assert.equal(seenUrl, "https://opencode.ai/zen/v1/chat/completions");
  const headers = seenInit?.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer test-key");
  assert.equal(headers["content-type"], "application/json");
  const body = JSON.parse(String(seenInit?.body)) as {
    model: string;
    stream: boolean;
    temperature: number;
    max_tokens: number;
    messages: { role: string; content: string }[];
  };
  assert.equal(body.model, "deepseek-v4.1-flash-free");
  assert.equal(body.stream, true);
  assert.equal(body.temperature, 0.1);
  assert.equal(body.max_tokens, 256);
  assert.deepEqual(
    body.messages.map((message) => [message.role, message.content]),
    [
      ["system", "sys"],
      ["user", "task"],
    ],
  );
});

test("ignores malformed SSE lines and handles stream end without DONE", async () => {
  const chunks = [
    ": keepalive\n\n",
    'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n',
    "data: not-json\n\n",
    'data: {"choices":[]}\n\n',
    'data: {"choices":[{"delta":{"content":" world"}}]}\n',
  ];
  const fetchImpl = (async () =>
    new Response(sseStream(chunks), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as typeof fetch;
  const provider = new OpenAICompatibleProvider({
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "local",
    fetchImpl,
  });
  let text = "";
  for await (const chunk of provider.stream({ system: "s", user: "u" })) text += chunk;
  assert.equal(text, "hello world");
});

test("HTTP errors are surfaced and API keys are redacted", async () => {
  const apiKey = "sk-super-secret-value";
  const fetchImpl = (async () =>
    new Response(`rejected key ${apiKey}`, { status: 401 })) as typeof fetch;
  const provider = new OpenAICompatibleProvider({
    baseUrl: "https://example.test/v1",
    model: "m",
    apiKey,
    fetchImpl,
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
      assert.equal(error.message.includes(apiKey), false);
      assert.ok(error.message.includes("[redacted]"));
      return true;
    },
  );
});

test("network failures become ProviderError and empty config is rejected", async () => {
  assert.throws(
    () => new OpenAICompatibleProvider({ baseUrl: " ", model: "m" }),
    ProviderError,
  );
  assert.throws(
    () => new OpenAICompatibleProvider({ baseUrl: "https://example.test", model: "" }),
    ProviderError,
  );
  const fetchImpl = (async () => {
    throw new TypeError("network down");
  }) as typeof fetch;
  const provider = new OpenAICompatibleProvider({
    baseUrl: "https://example.test/v1",
    model: "m",
    fetchImpl,
  });
  await assert.rejects(
    async () => {
      for await (const _chunk of provider.stream({ system: "s", user: "u" })) {
        // no-op
      }
    },
    (error: unknown) =>
      error instanceof ProviderError && error.message.includes("network down"),
  );
});

test("transient transport failures retry once and succeed", async () => {
  let turnCalls = 0;
  const turnFetch = (async () => {
    turnCalls += 1;
    if (turnCalls === 1) throw new TypeError("fetch failed");
    return new Response(
      JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const turnProvider = new OpenAICompatibleProvider({
    baseUrl: "https://example.test/v1",
    model: "m",
    fetchImpl: turnFetch,
  });
  const result = await turnProvider.turn({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(turnCalls, 2);
  assert.equal(result.text, "ok");

  let streamCalls = 0;
  const streamFetch = (async () => {
    streamCalls += 1;
    if (streamCalls === 1) throw new TypeError("fetch failed");
    return new Response(
      sseStream([
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
        "data: [DONE]\n\n",
      ]),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
  const streamProvider = new OpenAICompatibleProvider({
    baseUrl: "https://example.test/v1",
    model: "m",
    fetchImpl: streamFetch,
  });
  let text = "";
  for await (const chunk of streamProvider.stream({ system: "s", user: "u" })) text += chunk;
  assert.equal(streamCalls, 2);
  assert.equal(text, "ok");
});

test("transient HTTP 429/502/503/504 failures retry once and surface persistent errors", async () => {
  for (const status of [429, 502, 503, 504]) {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return new Response("temporarily unavailable", { status });
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({
      baseUrl: "https://example.test/v1",
      model: "m",
      fetchImpl,
    });
    const result = await provider.turn({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(calls, 2, `turn ${status}`);
    assert.equal(result.text, "ok", `turn ${status}`);
  }

  let streamCalls = 0;
  const streamFetch = (async () => {
    streamCalls += 1;
    if (streamCalls === 1) return new Response("upstream unavailable", { status: 503 });
    return new Response(
      sseStream([
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
        "data: [DONE]\n\n",
      ]),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
  const streamProvider = new OpenAICompatibleProvider({
    baseUrl: "https://example.test/v1",
    model: "m",
    fetchImpl: streamFetch,
  });
  let text = "";
  for await (const chunk of streamProvider.stream({ system: "s", user: "u" })) text += chunk;
  assert.equal(streamCalls, 2);
  assert.equal(text, "ok");

  let failCalls = 0;
  const failFetch = (async () => {
    failCalls += 1;
    return new Response("content safety screening is temporarily unavailable", { status: 503 });
  }) as typeof fetch;
  const failProvider = new OpenAICompatibleProvider({
    baseUrl: "https://example.test/v1",
    model: "m",
    fetchImpl: failFetch,
  });
  await assert.rejects(
    async () => {
      for await (const _chunk of failProvider.stream({ system: "s", user: "u" })) {
        // no-op
      }
    },
    (error: unknown) =>
      error instanceof ProviderError &&
      error.status === 503 &&
      error.message.includes("content safety screening"),
  );
  assert.equal(failCalls, 2);

  // Auth and malformed-request errors are never retried.
  for (const status of [400, 401]) {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("rejected", { status });
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({
      baseUrl: "https://example.test/v1",
      model: "m",
      fetchImpl,
    });
    await assert.rejects(
      async () => {
        for await (const _chunk of provider.stream({ system: "s", user: "u" })) {
          // no-op
        }
      },
      (error: unknown) => error instanceof ProviderError && error.status === status,
    );
    assert.equal(calls, 1, `status ${status}`);
  }
});

test("buildUserContent attaches allowed JPEG/PNG/WebP images only for vision prompts", () => {
  const jpeg = { mimeType: "image/jpeg", dataBase64: "ZmFrZS1qcGVn" };
  const prompt: ProviderPrompt = { system: "s", user: "u", images: [jpeg] };
  const content = buildUserContent(prompt, true);
  assert.ok(Array.isArray(content));
  assert.deepEqual(content, [
    { type: "text", text: "u" },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,ZmFrZS1qcGVn" } },
  ]);
  // Text-only providers receive a plain string and never any pixels.
  assert.equal(buildUserContent(prompt, false), "u");
  // Missing, empty, or unsupported mime types are dropped.
  assert.equal(buildUserContent({ system: "s", user: "u", images: [] }, true), "u");
  assert.equal(
    buildUserContent(
      {
        system: "s",
        user: "u",
        images: [
          { mimeType: "image/svg+xml", dataBase64: "PHN2Zz4=" },
          { mimeType: "image/png", dataBase64: "" },
          { mimeType: "image/png", dataBase64: "cG5n" },
        ],
      },
      true,
    ) instanceof Array,
    true,
  );
  assert.deepEqual(
    buildUserContent(
      {
        system: "s",
        user: "u",
        images: [
          { mimeType: "image/svg+xml", dataBase64: "PHN2Zz4=" },
          { mimeType: "image/png", dataBase64: "cG5n" },
        ],
      },
      true,
    ),
    [
      { type: "text", text: "u" },
      { type: "image_url", image_url: { url: "data:image/png;base64,cG5n" } },
    ],
  );
});

test("vision requests send image content parts and text-only requests stay pure text", async () => {
  const seenBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    seenBodies.push(JSON.parse(String(init?.body)));
    return new Response(
      sseStream(['data: {"choices":[{"delta":{"content":"{\\"action\\":\\"done\\"}"}}]}\n\ndata: [DONE]\n\n']),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
  const images = [{ mimeType: "image/jpeg", dataBase64: "aW1hZ2U=" }];

  const vision = new OpenAICompatibleProvider({
    baseUrl: "https://example.test/v1",
    model: "vision-model",
    supportsVision: true,
    fetchImpl,
  });
  for await (const _chunk of vision.stream({ system: "s", user: "u", images })) {
    // consume
  }
  const visionUser = seenBodies[0]?.messages[1]?.content;
  assert.ok(Array.isArray(visionUser));
  assert.deepEqual(visionUser[1], {
    type: "image_url",
    image_url: { url: "data:image/jpeg;base64,aW1hZ2U=" },
  });

  const textOnly = new OpenAICompatibleProvider({
    baseUrl: "https://example.test/v1",
    model: "text-model",
    supportsVision: false,
    fetchImpl,
  });
  for await (const _chunk of textOnly.stream({ system: "s", user: "u", images })) {
    // consume
  }
  assert.equal(seenBodies[1]?.messages[1]?.content, "u");
});

test("accepts a non-SSE JSON reply when the server ignores stream:true", async () => {
  const reply = '{"action":"done","message":"json ok"}\n';
  for (const contentType of ["application/json; charset=utf-8", "text/plain"]) {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: reply } }],
        }),
        { status: 200, headers: { "content-type": contentType } },
      )) as typeof fetch;
    const provider = new OpenAICompatibleProvider({
      baseUrl: "https://example.test/v1",
      model: "m",
      fetchImpl,
    });
    let text = "";
    for await (const chunk of provider.stream({ system: "s", user: "u" })) text += chunk;
    assert.equal(text, reply);
  }
});

test("non-SSE JSON errors, empty bodies and unreadable bodies fail with ProviderError", async () => {
  const apiKey = "sk-json-secret";
  const cases: Array<{ body: string; match: RegExp }> = [
    {
      body: JSON.stringify({ error: { message: `bad key ${apiKey}` } }),
      match: /Provider error: bad key \[redacted\]/,
    },
    { body: "", match: /empty response/i },
    { body: "not json at all " + apiKey, match: /unreadable response/ },
    { body: JSON.stringify({ choices: [{ message: { content: "" } }] }), match: /empty response/i },
  ];
  for (const item of cases) {
    const fetchImpl = (async () =>
      new Response(item.body, {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const provider = new OpenAICompatibleProvider({
      baseUrl: "https://example.test/v1",
      model: "m",
      apiKey,
      fetchImpl,
    });
    await assert.rejects(
      async () => {
        for await (const _chunk of provider.stream({ system: "s", user: "u" })) {
          // consume
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.match(error.message, item.match);
        assert.equal(error.message.includes(apiKey), false);
        return true;
      },
    );
  }
});

test("SSE error payloads are surfaced and keys stay redacted", async () => {
  const apiKey = "sk-sse-secret";
  const fetchImpl = (async () =>
    new Response(
      sseStream([
        `data: ${JSON.stringify({ error: { message: `quota exceeded for ${apiKey}` } })}\n\n`,
      ]),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )) as typeof fetch;
  const provider = new OpenAICompatibleProvider({
    baseUrl: "https://example.test/v1",
    model: "m",
    apiKey,
    fetchImpl,
  });
  await assert.rejects(
    async () => {
      for await (const _chunk of provider.stream({ system: "s", user: "u" })) {
        // consume
      }
    },
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.match(error.message, /quota exceeded/);
      assert.equal(error.message.includes(apiKey), false);
      return true;
    },
  );
});

test("a pasted full chat/completions URL is not doubled", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    seen.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return new Response(
      sseStream([
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
        "data: [DONE]\n\n",
      ]),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }) as typeof fetch;
  for (const baseUrl of [
    "https://example.test/v1/chat/completions",
    "https://example.test/v1/chat/completions/",
  ]) {
    const provider = new OpenAICompatibleProvider({ baseUrl, model: "m", fetchImpl });
    for await (const _chunk of provider.stream({ system: "s", user: "u" })) {
      // consume
    }
  }
  assert.deepEqual(seen, [
    "https://example.test/v1/chat/completions",
    "https://example.test/v1/chat/completions",
  ]);
});

test("aborted signals stop the stream quietly", async () => {
  const controller = new AbortController();
  controller.abort();
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return new Response(sseStream([]), { status: 200 });
  }) as typeof fetch;
  const provider = new OpenAICompatibleProvider({
    baseUrl: "https://example.test/v1",
    model: "m",
    fetchImpl,
  });
  let count = 0;
  for await (const _chunk of provider.stream({ system: "s", user: "u", signal: controller.signal })) {
    count++;
  }
  assert.equal(count, 0);
});
