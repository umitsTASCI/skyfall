import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentHost, type ProviderFactoryInput } from "../src/desktop/host.ts";
import type { AgentEventView, HostChannel, HostState } from "../src/desktop/bridge.ts";
import { ProviderError, type PlannerProvider } from "../src/providers/types.ts";

function testConfigPath(): string {
  const dir = join(tmpdir(), "opencode", "skyfall-tests", randomUUID());
  mkdirSync(dir, { recursive: true });
  return join(dir, "config.json");
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function streamResponse(text = "OK"): Response {
  return new Response(
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const KEY = "sk-host-capability-secret-987";

test("host: testProvider is policy-gated, deduped, redacted and stored in state", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const states: HostState[] = [];
  const calls: Array<{ url: string; auth?: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init.headers);
    calls.push({ url, ...(headers.get("authorization") ? { auth: headers.get("authorization")! } : {}) });
    if (url.endsWith("/models")) {
      return jsonResponse(200, { data: [{ id: "deepseek-v4.1-flash-free" }, { id: "other" }] });
    }
    const body = JSON.parse(String(init.body ?? "{}")) as { stream?: boolean };
    if (body.stream === true) return streamResponse();
    return jsonResponse(400, { error: { message: "This model does not support image input." } });
  }) as typeof fetch;

  const host = new AgentHost({
    configPath,
    helper: null,
    capabilityFetchImpl: fetchImpl,
    gatewayBinary: null,
    emit: (channel: HostChannel, payload: unknown) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      if (channel === "skyfall:state") states.push(payload as HostState);
    },
  });

  // No consent: rejected locally with zero network traffic.
  const blocked = await host.testProvider("opencode-zen");
  assert.equal(blocked.ok, false);
  assert.ok(blocked.capability?.blocked === true);
  assert.deepEqual(
    blocked.capability?.blockers.map((item) => item.code),
    ["consent_required"],
  );
  assert.equal(blocked.state?.providers.find((p) => p.id === "opencode-zen")?.capability?.blocked, true);
  assert.equal(calls.length, 0);

  // Consent without a Skyfall key probes the keyless OpenCode gateway; with no
  // CLI available it reports a gateway error locally and never touches HTTP.
  host.updateConfig({ privacy: { providerConsent: { "opencode-zen": true } } });
  const noKey = await host.testProvider("opencode-zen");
  assert.equal(noKey.ok, false);
  assert.equal(noKey.capability?.blocked, false);
  assert.deepEqual(noKey.capability?.blockers, []);
  assert.ok(noKey.capability?.errors.some((message) => message.includes("OpenCode CLI")));
  assert.equal(calls.length, 0);

  assert.equal((await host.testProvider("nope")).ok, false);
  assert.equal((await host.testProvider(42)).ok, false);
  assert.equal(calls.length, 0);

  await host.setApiKey("opencode-zen", KEY);
  assert.equal(
    host.getState().providers.find((p) => p.id === "opencode-zen")?.capability,
    undefined,
  );

  const [first, second] = await Promise.all([
    host.testProvider("opencode-zen"),
    host.testProvider("opencode-zen"),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  // Concurrent calls share a single probe (3 requests), not 6.
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.auth === `Bearer ${KEY}`));
  const capability = first.capability!;
  assert.equal(capability.ok, true);
  assert.equal(capability.blocked, false);
  assert.equal(capability.reachable, true);
  assert.equal(capability.authOk, true);
  assert.equal(capability.textOk, true);
  assert.equal(capability.visionSupported, false);
  assert.equal(capability.modelListed, true);
  assert.equal(capability.model, "deepseek-v4.1-flash-free");
  assert.ok(capability.durationMs >= 0);
  assert.equal(JSON.stringify(first).includes(KEY), false);
  assert.equal(JSON.stringify(events).includes(KEY), false);
  assert.equal(JSON.stringify(states).includes(KEY), false);

  const state = host.getState();
  const summary = state.providers.find((p) => p.id === "opencode-zen");
  assert.equal(summary?.capability?.ok, true);
  assert.equal(summary?.capability?.visionSupported, false);
  assert.equal(JSON.stringify(state).includes(KEY), false);

  // Editing the profile invalidates the stored result.
  host.updateConfig({ providers: { profiles: { "opencode-zen": { temperature: 0.5 } } } });
  assert.equal(
    host.getState().providers.find((p) => p.id === "opencode-zen")?.capability,
    undefined,
  );
  const again = await host.testProvider("opencode-zen");
  assert.equal(again.ok, true);
  assert.equal(calls.length, 6);

  // Replacing or clearing the key invalidates the stored result.
  await host.setApiKey("opencode-zen", "sk-second-key");
  assert.equal(
    host.getState().providers.find((p) => p.id === "opencode-zen")?.capability,
    undefined,
  );
  await host.clearApiKey("opencode-zen");
  assert.equal(
    host.getState().providers.find((p) => p.id === "opencode-zen")?.capability,
    undefined,
  );
  host.dispose();
});

function streamingProvider(input: ProviderFactoryInput, chunks: string[]): PlannerProvider {
  return {
    id: input.id,
    model: input.profile.model,
    supportsVision: input.profile.vision,
    async *stream() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

test("host: fallback switches before the first chunk and emits a provider_fallback event", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const factoryCalls: string[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => {
      factoryCalls.push(input.id);
      if (input.id === "opencode-zen") {
        return {
          id: input.id,
          model: input.profile.model,
          supportsVision: input.profile.vision,
          async *stream() {
            throw new ProviderError("Provider returned HTTP 503: overloaded", { status: 503 });
          },
        };
      }
      return streamingProvider(input, ['{"action":"done","message":"fallback done"}\n']);
    },
  });
  // Primary repeated in the list and duplicate backups are deduplicated.
  host.updateConfig({
    providers: { fallback: ["opencode-zen", "ollama", "ollama"] },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("do the thing"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));

  const fallback = events.find((event) => event.type === "provider_fallback");
  assert.ok(fallback && fallback.type === "provider_fallback");
  assert.equal(fallback.from, "opencode-zen");
  assert.equal(fallback.to, "ollama");
  assert.equal(fallback.model, "qwen2.5vl:7b");
  assert.ok(fallback.reason.includes("503"));

  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  assert.equal(finished.message, "fallback done");

  const started = events.find((event) => event.type === "run_started");
  assert.ok(started && started.type === "run_started");
  assert.equal(started.providerId, "opencode-zen");
  assert.equal(started.model, "deepseek-v4.1-flash-free");

  assert.deepEqual(factoryCalls, ["opencode-zen", "ollama"]);
  assert.equal(events.filter((event) => event.type === "provider_fallback").length, 1);
  await waitFor(() => host.getState().agent.running === false);
  host.dispose();
});

test("host: fallback skips profiles that fail policy and never touches cloud in local-only mode", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const factoryCalls: string[] = [];
  let failOllama = false;
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => {
      factoryCalls.push(input.id);
      if (input.id === "opencode-zen" || failOllama) {
        return {
          id: input.id,
          model: input.profile.model,
          supportsVision: input.profile.vision,
          async *stream() {
            throw new ProviderError(`Provider request failed: ${input.id} down`);
          },
        };
      }
      return streamingProvider(input, ['{"action":"done","message":"local ok"}\n']);
    },
  });

  // deepseek has no consent, so only the local ollama backup is eligible.
  host.updateConfig({
    providers: { fallback: ["deepseek", "ollama"] },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("first"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  assert.deepEqual(factoryCalls, ["opencode-zen", "ollama"]);
  const fallback = events.find((event) => event.type === "provider_fallback");
  assert.ok(fallback && fallback.type === "provider_fallback");
  assert.equal(fallback.to, "ollama");
  await waitFor(() => host.getState().agent.running === false);

  // Local-only active provider failing must not fall back to any cloud profile.
  events.length = 0;
  factoryCalls.length = 0;
  failOllama = true;
  host.updateConfig({
    providers: { active: "ollama", fallback: ["deepseek", "opencode-zen"] },
    privacy: { localOnly: true },
  });
  assert.deepEqual(host.run("second"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const failed = events.find((event) => event.type === "finished");
  assert.ok(failed && failed.type === "finished");
  assert.equal(failed.status, "failed");
  assert.ok(failed.error?.includes("ollama down"));
  assert.deepEqual(factoryCalls, ["ollama"]);
  assert.equal(events.some((event) => event.type === "provider_fallback"), false);
  await waitFor(() => host.getState().agent.running === false);
  host.dispose();
});

test("host: fallback never replays a turn after output has already streamed", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const factoryCalls: string[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => {
      factoryCalls.push(input.id);
      if (input.id === "opencode-zen") {
        return {
          id: input.id,
          model: input.profile.model,
          supportsVision: input.profile.vision,
          async *stream() {
            yield '{"action":"say","text":"partial"}\n';
            throw new ProviderError("Provider stream failed: connection reset");
          },
        };
      }
      return streamingProvider(input, ['{"action":"done","message":"must not run"}\n']);
    },
  });
  host.updateConfig({
    providers: { fallback: ["ollama"] },
    privacy: { providerConsent: { "opencode-zen": true } },
  });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("say something"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));

  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "failed");
  assert.ok(finished.error?.includes("connection reset"));
  assert.deepEqual(factoryCalls, ["opencode-zen"]);
  assert.equal(events.some((event) => event.type === "provider_fallback"), false);
  assert.ok(events.some((event) => event.type === "session" && event.event.type === "say"));
  await waitFor(() => host.getState().agent.running === false);
  host.dispose();
});

test("host: empty fallback list keeps the single-provider path unchanged", async () => {
  const configPath = testConfigPath();
  const events: AgentEventView[] = [];
  const factoryCalls: string[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
    },
    providerFactory: (input) => {
      factoryCalls.push(input.id);
      return streamingProvider(input, ['{"action":"done","message":"ok"}\n']);
    },
  });
  assert.deepEqual(host.getState().config.providers.fallback, []);
  host.updateConfig({ privacy: { providerConsent: { "opencode-zen": true } } });
  await host.setApiKey("opencode-zen", "sk-test-key");
  assert.deepEqual(host.run("hello"), { accepted: true });
  await waitFor(() => events.some((event) => event.type === "finished"));
  const finished = events.find((event) => event.type === "finished");
  assert.ok(finished && finished.type === "finished");
  assert.equal(finished.status, "done");
  assert.deepEqual(factoryCalls, ["opencode-zen"]);
  assert.equal(events.some((event) => event.type === "provider_fallback"), false);
  await waitFor(() => host.getState().agent.running === false);
  host.dispose();
});
