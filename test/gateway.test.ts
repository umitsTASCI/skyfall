import test from "node:test";
import assert from "node:assert/strict";
import {
  AutoTransportPlannerProvider,
  GatewayPlannerProvider,
  gatewayProviderId,
  shouldFallbackToGateway,
} from "../src/providers/gateway.ts";
import type { OpenCodeHttpRunner, OpenCodeRunner } from "../src/providers/opencode-cli.ts";
import { DESKTOP_TOOL_SPEC, TEXT_ACTION_FALLBACK_INSTRUCTIONS } from "../src/providers/prompt.ts";
import {
  ProviderError,
  type PlannerProvider,
  type ProviderPrompt,
} from "../src/providers/types.ts";

function ok(stdout: string) {
  return { stdout, stderr: "", exitCode: 0 };
}

function fail(exitCode: number | null, stderr = "", stdout = "") {
  return { stdout, stderr, exitCode };
}

interface GatewayCall {
  binary: string;
  args: string[];
  method: string;
  path: string;
  body: unknown;
  hasSignal: boolean;
}

type GatewayHandler = (
  method: string,
  path: string,
  body: unknown,
  callIndex: number,
) => ReturnType<typeof ok> | Promise<ReturnType<typeof ok>>;

function fakeGateway(handler: GatewayHandler): { runner: OpenCodeRunner; calls: GatewayCall[] } {
  const calls: GatewayCall[] = [];
  const runner: OpenCodeRunner = async (binary, args, options) => {
    const method = args[1] ?? "";
    const path = args[2] ?? "";
    const dataIndex = args.indexOf("--data");
    const body = dataIndex >= 0 ? JSON.parse(args[dataIndex + 1] ?? "null") : undefined;
    calls.push({
      binary,
      args: [...args],
      method,
      path,
      body,
      hasSignal: options?.signal !== undefined,
    });
    return await handler(method, path, body, calls.length - 1);
  };
  return { runner, calls };
}

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

const SESSION = "/api/session/ses_test_1";
const PROMPT = { system: "SYS", user: "USER" } as const;

function sessionHandler(options: {
  messages: unknown[];
  sessionId?: string;
  onPoll?: (index: number) => void;
  deleteResult?: ReturnType<typeof ok>;
}): GatewayHandler {
  let poll = 0;
  const sessionPath = `/api/session/${options.sessionId ?? "ses_test_1"}`;
  return (method, path) => {
    if (method === "GET" && path === "/api/experimental/generate/text") {
      return fail(1, "Error: HTTP 500", JSON.stringify({ message: "experimental unavailable" }));
    }
    if (method === "POST" && path === "/api/session") {
      return ok(JSON.stringify({ data: { id: options.sessionId ?? "ses_test_1" } }));
    }
    if (method === "POST" && path === `${sessionPath}/prompt`) return ok("{}");
    if (method === "GET" && path === `${sessionPath}/message`) {
      options.onPoll?.(poll);
      const message = options.messages[Math.min(poll, options.messages.length - 1)];
      poll += 1;
      return ok(JSON.stringify(message));
    }
    if (method === "DELETE" && path === sessionPath) {
      return options.deleteResult ?? ok("{}");
    }
    return fail(1, `unexpected ${method} ${path}`);
  };
}

test("gateway: text turns use the generated-text endpoint without creating a session", async () => {
  const { runner, calls } = fakeGateway((method, path) => {
    assert.equal(method, "POST");
    assert.equal(path, "/api/experimental/generate/text");
    return ok(JSON.stringify({ data: { text: "Hello from gateway" } }));
  });
  const provider = new GatewayPlannerProvider({
    id: "google",
    model: "gemini-test",
    binary: "fake-opencode",
    runner,
  });
  assert.equal(provider.id, "google");
  assert.equal(provider.model, "gemini-test");
  assert.equal(provider.supportsVision, false);
  assert.equal(await collect(provider.stream({ ...PROMPT })), "Hello from gateway");
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.binary, "fake-opencode");
  assert.deepEqual(call.args.slice(0, 3), ["api", "POST", "/api/experimental/generate/text"]);
  assert.deepEqual(call.body, {
    prompt: "SYS\n\nUSER",
    model: { providerID: "google", id: "gemini-test" },
  });
  // The prompt carried no AbortSignal, so the CLI call has none either.
  assert.equal(call.hasSignal, false);
});

test("gateway: gatewayProviderId maps the built-in opencode-zen profile to opencode", () => {
  assert.equal(gatewayProviderId("opencode-zen", { preset: "opencode-zen" }), "opencode");
  assert.equal(gatewayProviderId("openrouter", { preset: "openrouter" }), "openrouter");
  assert.equal(gatewayProviderId("custom-id", { preset: "opencode-zen" }), "opencode");
  assert.equal(gatewayProviderId("my-profile", { preset: "custom" }), "my-profile");
});

test("gateway: failed text endpoint falls back to a private polled session and deletes it", async () => {
  const { runner, calls } = fakeGateway(
    sessionHandler({
      messages: [
        {
          data: [
            { type: "user", content: [{ type: "text", text: "SYS\n\nUSER" }] },
            { type: "assistant", content: [{ type: "text", text: "Hel" }] },
          ],
        },
        {
          data: [
            { type: "user", content: [{ type: "text", text: "SYS\n\nUSER" }] },
            {
              type: "assistant",
              finish: "stop",
              content: [
                { type: "reasoning", text: "hidden" },
                { type: "text", text: "Hello" },
              ],
            },
          ],
        },
      ],
    }),
  );
  const sleeps: number[] = [];
  const provider = new GatewayPlannerProvider({
    id: "openrouter",
    model: "vision-model",
    binary: "fake-opencode",
    runner,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    pollIntervalMs: 25,
  });
  assert.equal(await collect(provider.stream({ ...PROMPT })), "Hello");
  assert.deepEqual(
    calls.map((call) => [call.method, call.path]),
    [
      ["POST", "/api/experimental/generate/text"],
      ["POST", "/api/session"],
      ["POST", `${SESSION}/prompt`],
      ["GET", `${SESSION}/message`],
      ["GET", `${SESSION}/message`],
      ["DELETE", SESSION],
    ],
  );
  assert.deepEqual(calls[1]!.body, {
    title: "Skyfall gateway turn",
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "Z:\\__skyfall_no_files__\\*", effect: "allow" },
    ],
    model: { providerID: "openrouter", id: "vision-model" },
  });
  assert.deepEqual(calls[2]!.body, { text: "SYS\n\nUSER" });
  assert.deepEqual(sleeps, [25]);
  assert.equal(calls.every((call) => call.binary === "fake-opencode"), true);
});

test("gateway: 401 on the text endpoint is surfaced without falling back to a session", async () => {
  const { runner, calls } = fakeGateway(() =>
    fail(1, "Error: HTTP 401", JSON.stringify({ message: "invalid api key" })),
  );
  const provider = new GatewayPlannerProvider({
    id: "anthropic",
    model: "claude-test",
    binary: "fake-opencode",
    runner,
  });
  await assert.rejects(
    async () => await collect(provider.stream({ ...PROMPT })),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.status, 401);
      assert.match(error.message, /invalid api key/);
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, "POST");
});

test("gateway: session creation failure carries the HTTP status from stderr", async () => {
  const { runner, calls } = fakeGateway((method, path) => {
    if (path === "/api/experimental/generate/text") {
      return fail(1, "HTTP 503", JSON.stringify({ message: "temporarily down" }));
    }
    return fail(1, "Error: HTTP 401", JSON.stringify({ message: "session auth failed" }));
  });
  const provider = new GatewayPlannerProvider({
    id: "anthropic",
    model: "claude-test",
    binary: "fake-opencode",
    runner,
  });
  await assert.rejects(
    async () => await collect(provider.stream({ ...PROMPT })),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.status, 401);
      assert.match(error.message, /session auth failed/);
      return true;
    },
  );
  assert.deepEqual(
    calls.map((call) => [call.method, call.path]),
    [
      ["POST", "/api/experimental/generate/text"],
      ["POST", "/api/session"],
    ],
  );
});

test("gateway: vision turns attach only valid images to a private session", async () => {
  const { runner, calls } = fakeGateway(
    sessionHandler({
      messages: [
        {
          data: [
            {
              type: "assistant",
              finish: "stop",
              content: [{ type: "text", text: "I see 1x1 pixels." }],
            },
          ],
        },
      ],
    }),
  );
  const provider = new GatewayPlannerProvider({
    id: "google",
    model: "gemini-vision",
    supportsVision: true,
    binary: "fake-opencode",
    runner,
    sleep: async () => {},
  });
  const images = [
    { mimeType: "image/png", dataBase64: "UE5H" },
    { mimeType: "image/jpeg", dataBase64: "SlBH" },
    { mimeType: "image/webp", dataBase64: "V0VCUA==" },
    { mimeType: "image/gif", dataBase64: "R0lG" },
    { mimeType: "image/png", dataBase64: "" },
  ];
  assert.equal(await collect(provider.stream({ ...PROMPT, images })), "I see 1x1 pixels.");
  assert.equal(calls[0]!.path, "/api/session");
  assert.equal(calls.some((call) => call.path === "/api/experimental/generate/text"), false);
  const promptCall = calls.find((call) => call.path === `${SESSION}/prompt`);
  assert.ok(promptCall);
  assert.deepEqual(promptCall.body, {
    text: "SYS\n\nUSER",
    files: [
      { uri: "data:image/png;base64,UE5H", name: "skyfall-frame-1.png" },
      { uri: "data:image/jpeg;base64,SlBH", name: "skyfall-frame-2.jpg" },
      { uri: "data:image/webp;base64,V0VCUA==", name: "skyfall-frame-3.webp" },
    ],
  });
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.path, SESSION);
});

test("gateway: images are dropped for text-only providers", async () => {
  const { runner, calls } = fakeGateway((method, path) => {
    assert.equal(path, "/api/experimental/generate/text");
    return ok(JSON.stringify({ data: { text: "text only answer" } }));
  });
  const provider = new GatewayPlannerProvider({
    id: "deepseek",
    model: "deepseek-text",
    supportsVision: false,
    binary: "fake-opencode",
    runner,
  });
  const images = [{ mimeType: "image/png", dataBase64: "UE5H" }];
  assert.equal(await collect(provider.stream({ ...PROMPT, images })), "text only answer");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.body !== undefined && "files" in (calls[0]!.body as object), false);
});

test("gateway: session error entries and assistant errors fail but still delete the session", async () => {
  for (const [label, messages, pattern] of [
    [
      "error entry",
      [{ data: [{ type: "error", error: { data: { message: "model not found" } } }] }],
      /model not found/,
    ],
    [
      "assistant error",
      [{ data: [{ type: "assistant", error: { data: { message: "content rejected" } } }] }],
      /content rejected/,
    ],
    [
      "incomplete finish",
      [{ data: [{ type: "assistant", finish: "length", content: [] }] }],
      /tamamlanamadı/,
    ],
  ] as const) {
    const { runner, calls } = fakeGateway(sessionHandler({ messages: [...messages] }));
    const provider = new GatewayPlannerProvider({
      id: "openrouter",
      model: "m",
      supportsVision: true,
      binary: "fake-opencode",
      runner,
      sleep: async () => {},
    });
    await assert.rejects(
      async () =>
        await collect(
          provider.stream({
            ...PROMPT,
            images: [{ mimeType: "image/png", dataBase64: "UE5H" }],
          }),
        ),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError, label);
        assert.match(error.message, pattern, label);
        return true;
      },
    );
    assert.equal(calls.at(-1)?.method, "DELETE", label);
    assert.equal(calls.at(-1)?.path, SESSION, label);
  }
});

test("gateway: an aborted run stops without yielding and still cleans up its session", async () => {
  const controller = new AbortController();
  const { runner, calls } = fakeGateway(
    sessionHandler({
      messages: [{ data: [] }],
      onPoll: () => controller.abort(),
    }),
  );
  const provider = new GatewayPlannerProvider({
    id: "openrouter",
    model: "m",
    supportsVision: true,
    binary: "fake-opencode",
    runner,
    sleep: async () => {},
  });
  assert.equal(
    await collect(
      provider.stream({
        ...PROMPT,
        images: [{ mimeType: "image/png", dataBase64: "UE5H" }],
        signal: controller.signal,
      }),
    ),
    "",
  );
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.path, SESSION);

  // Already-aborted prompt never invokes the CLI.
  const fresh = fakeGateway(() => ok("{}"));
  const never = new GatewayPlannerProvider({
    id: "openrouter",
    model: "m",
    binary: "fake-opencode",
    runner: fresh.runner,
  });
  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(await collect(never.stream({ ...PROMPT, signal: preAborted.signal })), "");
  assert.equal(fresh.calls.length, 0);
});

test("gateway: turn timeout surfaces an error and cleans up the session", async () => {
  let clock = 0;
  const now = (): number => {
    clock += 400;
    return clock;
  };
  const { runner, calls } = fakeGateway(
    sessionHandler({
      messages: [{ data: [] }],
    }),
  );
  const provider = new GatewayPlannerProvider({
    id: "openrouter",
    model: "m",
    supportsVision: true,
    binary: "fake-opencode",
    runner,
    now,
    timeoutMs: 1000,
    callTimeoutMs: 1000,
    sleep: async () => {},
  });
  await assert.rejects(
    async () =>
      await collect(
        provider.stream({
          ...PROMPT,
          images: [{ mimeType: "image/png", dataBase64: "UE5H" }],
        }),
      ),
    /zaman aşımına uğradı/,
  );
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.path, SESSION);
});

test("gateway: constructor rejects an empty model and missing binary surfaces a clear error", async () => {
  assert.throws(
    () => new GatewayPlannerProvider({ id: "x", model: "   ", binary: "fake" }),
    ProviderError,
  );
  const provider = new GatewayPlannerProvider({ id: "x", model: "m", binary: null });
  await assert.rejects(
    async () => await collect(provider.stream({ ...PROMPT })),
    /OpenCode CLI bulunamadı/,
  );
});

interface FakePlannerControl {
  provider: PlannerProvider;
  calls: number;
  prompts: ProviderPrompt[];
}

function fakePlanner(
  id: string,
  behavior: "text" | ProviderError | Error | "partial-then-fail",
): FakePlannerControl {
  const control: FakePlannerControl = {
    calls: 0,
    prompts: [],
    provider: {
      id,
      model: `${id}-model`,
      supportsVision: id === "primary",
      async *stream(prompt) {
        control.calls += 1;
        control.prompts.push(prompt);
        if (behavior === "text") {
          yield `${id}-`;
          yield "ok";
          return;
        }
        if (behavior === "partial-then-fail") {
          yield "partial";
          throw new ProviderError("stream broke after output", { status: 500 });
        }
        throw behavior;
      },
    },
  };
  return control;
}

test("transport: shouldFallbackToGateway only allows pre-output transport failures", () => {
  assert.equal(shouldFallbackToGateway(new ProviderError("rate limited", { status: 429 })), false);
  assert.equal(shouldFallbackToGateway(new ProviderError("server", { status: 503 })), false);
  assert.equal(shouldFallbackToGateway(new ProviderError("bad request", { status: 400 })), false);
  assert.equal(shouldFallbackToGateway(new ProviderError("empty response")), false);
  assert.equal(shouldFallbackToGateway(new ProviderError("network", { transport: true })), true);
  assert.equal(shouldFallbackToGateway(new Error("boom")), true);
  assert.equal(shouldFallbackToGateway(new ProviderError("bad key", { status: 401 })), false);
  assert.equal(shouldFallbackToGateway(new ProviderError("forbidden", { status: 403 })), false);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(
    shouldFallbackToGateway(new ProviderError("network", { transport: true }), aborted.signal),
    false,
  );
});

test("transport: AutoTransportPlannerProvider uses the fallback lazily on eligible failures", async () => {
  // Primary success: fallback factory is never invoked.
  {
    const primary = fakePlanner("primary", "text");
    const fallback = fakePlanner("fallback", "text");
    let created = 0;
    const auto = new AutoTransportPlannerProvider(primary.provider, () => {
      created += 1;
      return fallback.provider;
    });
    assert.equal(auto.id, "primary");
    assert.equal(auto.model, "primary-model");
    assert.equal(auto.supportsVision, true);
    assert.equal(await collect(auto.stream({ ...PROMPT })), "primary-ok");
    assert.equal(created, 0);
    assert.equal(fallback.calls, 0);
  }
  // Pre-output transport failure: fallback streams the answer and gets the same prompt/signal.
  {
    const primary = fakePlanner(
      "primary",
      new ProviderError("Provider request failed: fetch failed", { transport: true }),
    );
    const fallback = fakePlanner("fallback", "text");
    let created = 0;
    const auto = new AutoTransportPlannerProvider(primary.provider, () => {
      created += 1;
      return fallback.provider;
    });
    const controller = new AbortController();
    const prompt: ProviderPrompt = { ...PROMPT, signal: controller.signal };
    assert.equal(await collect(auto.stream(prompt)), "fallback-ok");
    assert.equal(created, 1);
    assert.equal(primary.calls, 1);
    assert.equal(fallback.calls, 1);
    assert.equal(fallback.prompts[0], prompt);
  }
  // HTTP error from the provider: surfaced at once, no slow gateway detour.
  for (const [label, status] of [["auth", 401], ["rate limit", 429], ["media/server", 503]] as const) {
    const primary = fakePlanner("primary", new ProviderError(`${label} rejected`, { status }));
    const fallback = fakePlanner("fallback", "text");
    let created = 0;
    const auto = new AutoTransportPlannerProvider(primary.provider, () => {
      created += 1;
      return fallback.provider;
    });
    await assert.rejects(
      async () => await collect(auto.stream({ ...PROMPT })),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.status, status);
        assert.match(error.message, new RegExp(label));
        return true;
      },
    );
    assert.equal(created, 0);
    assert.equal(fallback.calls, 0);
  }
  // HTTP error through turn(): the provider's own status/body reaches the caller.
  {
    let created = 0;
    const primary = {
      id: "primary",
      model: "primary-model",
      supportsVision: true,
      async *stream() {},
      async turn() {
        throw new ProviderError("Provider returned HTTP 503: content safety screening is temporarily unavailable", {
          status: 503,
        });
      },
    } satisfies PlannerProvider;
    const auto = new AutoTransportPlannerProvider(primary, () => {
      created += 1;
      return fakePlanner("fallback", "text").provider;
    });
    await assert.rejects(
      async () =>
        await auto.turn({
          messages: [
            { role: "system", content: "base" },
            { role: "user", content: "go" },
          ],
          tools: [DESKTOP_TOOL_SPEC],
        }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.status, 503);
        assert.match(error.message, /content safety screening/);
        assert.equal(error.message.includes("doğrudan istek"), false);
        return true;
      },
    );
    assert.equal(created, 0);
  }
  // Pre-output transport failure through turn(): fallback runs with the text fallback hint.
  {
    let created = 0;
    let capturedSystem = "";
    const primary = {
      id: "primary",
      model: "primary-model",
      supportsVision: true,
      async *stream() {},
      async turn() {
        throw new ProviderError("Provider request failed: fetch failed", { transport: true });
      },
    } satisfies PlannerProvider;
    const auto = new AutoTransportPlannerProvider(primary, () => {
      created += 1;
      return {
        id: "fallback",
        model: "primary-model",
        supportsVision: true,
        async *stream(prompt) {
          capturedSystem = prompt.system;
          yield '{"action":"done","message":"gw"}';
        },
      };
    });
    const res = await auto.turn({
      messages: [
        { role: "system", content: "base" },
        { role: "user", content: "go" },
      ],
      tools: [DESKTOP_TOOL_SPEC],
    });
    assert.equal(created, 1);
    assert.equal(res.text, '{"action":"done","message":"gw"}');
    assert.ok(capturedSystem.includes(TEXT_ACTION_FALLBACK_INSTRUCTIONS));
  }
  // Output already emitted: failure is surfaced without replaying the turn.
  {
    const primary = fakePlanner("primary", "partial-then-fail");
    const fallback = fakePlanner("fallback", "text");
    let created = 0;
    const auto = new AutoTransportPlannerProvider(primary.provider, () => {
      created += 1;
      return fallback.provider;
    });
    const chunks: string[] = [];
    await assert.rejects(async () => {
      for await (const chunk of auto.stream({ ...PROMPT })) chunks.push(chunk);
    }, /stream broke after output/);
    assert.deepEqual(chunks, ["partial"]);
    assert.equal(created, 0);
    assert.equal(fallback.calls, 0);
  }
  // Aborted signal: generic error is rethrown and fallback stays unused.
  {
    const controller = new AbortController();
    controller.abort();
    const primary = fakePlanner("primary", new Error("network down"));
    const fallback = fakePlanner("fallback", "text");
    let created = 0;
    const auto = new AutoTransportPlannerProvider(primary.provider, () => {
      created += 1;
      return fallback.provider;
    });
    await assert.rejects(
      async () => await collect(auto.stream({ ...PROMPT, signal: controller.signal })),
      /network down/,
    );
    assert.equal(created, 0);
  }
});

test("transport: AutoTransportPlannerProvider surfaces the direct failure when the gateway also fails", async () => {
  const primary = fakePlanner(
    "primary",
    new ProviderError("Provider request failed: fetch timed out", { transport: true }),
  );
  const fallback = fakePlanner(
    "fallback",
    new ProviderError("OpenCode ağ geçidi hatası: Authorization failed", { status: 500 }),
  );
  const auto = new AutoTransportPlannerProvider(primary.provider, () => fallback.provider);
  await assert.rejects(
    async () => await collect(auto.stream({ ...PROMPT })),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(
        error.message,
        "OpenCode ağ geçidi hatası: Authorization failed · doğrudan istek: Provider request failed: fetch timed out",
      );
      assert.equal(error.status, 500);
      assert.ok(error.cause instanceof ProviderError);
      assert.equal((error.cause as ProviderError).transport, true);
      return true;
    },
  );

  // A non-ProviderError fallback (or a blank message) still keeps the cause visible.
  for (const fallbackError of [new Error("socket hang up"), "boom"]) {
    const other = fakePlanner("primary", new ProviderError("direct down", { transport: true }));
    const autoOther = new AutoTransportPlannerProvider(other.provider, () => ({
      ...fakePlanner("fallback", "text").provider,
      async *stream() {
        throw fallbackError;
      },
    }));
    await assert.rejects(
      async () => await collect(autoOther.stream({ ...PROMPT })),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.match(error.message, /doğrudan istek: direct down/);
        assert.equal(error.status, undefined);
        assert.ok(error.cause instanceof ProviderError);
        return true;
      },
    );
  }
});

test("gateway: large vision payloads use loopback HTTP instead of argv", async () => {
  const { runner, calls } = fakeGateway(
    sessionHandler({
      messages: [
        {
          data: [
            {
              type: "assistant",
              finish: "stop",
              content: [{ type: "text", text: "Frame received." }],
            },
          ],
        },
      ],
    }),
  );
  const httpCalls: Array<{
    method: string;
    path: string;
    body: unknown;
    hasSignal: boolean;
  }> = [];
  const httpRunner: OpenCodeHttpRunner = async (request, options) => {
    httpCalls.push({
      method: request.method,
      path: request.path,
      body: request.body,
      hasSignal: options.signal !== undefined,
    });
    return ok("{}");
  };
  const largeBase64 = "A".repeat(10000);
  const provider = new GatewayPlannerProvider({
    id: "google",
    model: "gemini-vision",
    supportsVision: true,
    binary: "fake-opencode",
    runner,
    httpRunner,
    sleep: async () => {},
  });
  const answer = await collect(
    provider.stream({
      ...PROMPT,
      images: [{ mimeType: "image/png", dataBase64: largeBase64 }],
    }),
  );
  assert.equal(answer, "Frame received.");
  assert.equal(httpCalls.length, 1);
  assert.equal(httpCalls[0]!.method, "POST");
  assert.equal(httpCalls[0]!.path, `${SESSION}/prompt`);
  assert.equal(httpCalls[0]!.hasSignal, false);
  assert.deepEqual(httpCalls[0]!.body, {
    text: "SYS\n\nUSER",
    files: [
      {
        uri: `data:image/png;base64,${largeBase64}`,
        name: "skyfall-frame-1.png",
      },
    ],
  });
  // No process command line ever carried the frame payload.
  assert.equal(calls.some((call) => call.path === `${SESSION}/prompt`), false);
  assert.equal(
    calls.some((call) => call.args.some((arg) => arg.includes(largeBase64))),
    false,
  );
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.path, SESSION);
});

test("gateway: loopback HTTP failures surface status and still delete the session", async () => {
  const { runner, calls } = fakeGateway((method, path) => {
    if (method === "POST" && path === "/api/session") {
      return ok(JSON.stringify({ data: { id: "ses_test_1" } }));
    }
    if (method === "DELETE" && path === SESSION) return ok("{}");
    return fail(1, `unexpected ${method} ${path}`);
  });
  const httpRunner: OpenCodeHttpRunner = async () =>
    fail(1, "HTTP 413 Payload Too Large", JSON.stringify({ message: "Image payload too large" }));
  const provider = new GatewayPlannerProvider({
    id: "google",
    model: "gemini-vision",
    supportsVision: true,
    binary: "fake-opencode",
    runner,
    httpRunner,
    sleep: async () => {},
  });
  await assert.rejects(
    async () =>
      await collect(
        provider.stream({
          ...PROMPT,
          images: [{ mimeType: "image/png", dataBase64: "A".repeat(10000) }],
        }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.status, 413);
      assert.match(error.message, /Image payload too large/);
      return true;
    },
  );
  assert.equal(calls.some((call) => call.path === `${SESSION}/prompt`), false);
  assert.equal(calls.at(-1)?.method, "DELETE");
  assert.equal(calls.at(-1)?.path, SESSION);
});
