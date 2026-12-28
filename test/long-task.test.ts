import test from "node:test";
import assert from "node:assert/strict";
import { AgentSession, type SessionEvent } from "../src/core/session.ts";
import { DryRunExecutor } from "../src/core/executor.ts";
import type { WorldState } from "../src/core/world.ts";
import { ConfigError, createDefaultConfig, mergeConfig, validateConfig } from "../src/config/schema.ts";
import { coerceConfig } from "../src/config/store.ts";
import type {
  PlannerProvider,
  ProviderMessage,
  ProviderTurnRequest,
  ProviderTurnResult,
} from "../src/providers/types.ts";

const SUMMARY_MARKER = "[SKYFALL CONTEXT SUMMARY]";

function world(targetCount = 2): WorldState {
  return {
    frameHash: "frame-1",
    timestamp: 1000,
    displayVersion: 1,
    targets: Array.from({ length: targetCount }, (_, i) => ({
      id: `e${i + 1}`,
      label: `Window control button number ${i + 1} with a descriptive label`,
      x: 10 + i * 20,
      y: 20 + i * 10,
      width: 120,
      height: 32,
    })),
  };
}

function waitCall(id: string): ProviderTurnResult {
  return {
    text: "",
    toolCalls: [
      {
        id,
        name: "desktop",
        argumentsJson: JSON.stringify({ steps: [{ action: "wait", ms: 1 }] }),
      },
    ],
  };
}

function doneCall(id: string, message: string): ProviderTurnResult {
  return {
    text: "",
    toolCalls: [
      {
        id,
        name: "desktop",
        argumentsJson: JSON.stringify({ steps: [{ action: "done", message }] }),
      },
    ],
  };
}

function mockTurnProvider(
  handler: (turn: number, messages: ProviderMessage[]) => ProviderTurnResult,
): { provider: PlannerProvider; requests: ProviderMessage[][] } {
  let turn = 0;
  const requests: ProviderMessage[][] = [];
  const provider: PlannerProvider = {
    id: "mock",
    model: "mock-vl",
    supportsVision: true,
    async *stream() {},
    async turn(request: ProviderTurnRequest): Promise<ProviderTurnResult> {
      const snapshot = structuredClone(request.messages);
      requests.push(snapshot);
      return handler(++turn, snapshot);
    },
  };
  return { provider, requests };
}

function messageListChars(messages: readonly ProviderMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += (message.content?.length ?? 0) + (message.reasoning?.length ?? 0);
    for (const call of message.toolCalls ?? []) total += call.argumentsJson.length;
  }
  return total;
}

function assertPairedToolHistory(messages: readonly ProviderMessage[]): void {
  assert.equal(messages[0]?.role, "system");
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    assert.ok(message);
    if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
      const ids = message.toolCalls.map((call) => call.id);
      const following = messages.slice(i + 1, i + 1 + ids.length);
      assert.deepEqual(
        following.map((item) => item.role),
        ids.map(() => "tool"),
        "every tool call must stay adjacent to its tool result after compaction",
      );
      assert.deepEqual(
        following.map((item) => item.toolCallId),
        ids,
      );
      i += ids.length;
    } else {
      assert.notEqual(message.role, "tool", "orphan tool result found before compaction boundary");
    }
  }
  const summaries = messages.filter(
    (message) =>
      message.role === "user" &&
      typeof message.content === "string" &&
      message.content.startsWith(SUMMARY_MARKER),
  );
  assert.equal(summaries.length, 1, "exactly one rolling summary message must be present");
}

test("agent limits default to unlimited (0) and validation accepts 0 but rejects negatives", () => {
  const defaults = createDefaultConfig();
  assert.equal(defaults.agent.maxTurns, 0);
  assert.equal(defaults.agent.maxStepsPerTask, 0);
  assert.equal(validateConfig(defaults).ok, true);

  const unlimited = mergeConfig(defaults, { agent: { maxTurns: 0, maxStepsPerTask: 0 } });
  assert.equal(validateConfig(unlimited).ok, true);
  assert.equal(unlimited.agent.maxTurns, 0);
  assert.equal(unlimited.agent.maxStepsPerTask, 0);

  assert.throws(
    () => mergeConfig(defaults, { agent: { maxTurns: -1 } }),
    (error: unknown) => error instanceof ConfigError && error.message.includes("agent.maxTurns"),
  );
  assert.throws(
    () => mergeConfig(defaults, { agent: { maxStepsPerTask: -1 } }),
    (error: unknown) => error instanceof ConfigError && error.message.includes("agent.maxStepsPerTask"),
  );

  // Legacy default caps migrate to unlimited; custom finite caps stay intact.
  const legacy25 = coerceConfig({ agent: { maxTurns: 25, maxStepsPerTask: 120 } });
  assert.equal(legacy25.agent.maxTurns, 0);
  assert.equal(legacy25.agent.maxStepsPerTask, 0);
  const legacy12 = coerceConfig({ agent: { maxTurns: 12, maxStepsPerTask: 80 } });
  assert.equal(legacy12.agent.maxTurns, 0);
  assert.equal(legacy12.agent.maxStepsPerTask, 0);
  const custom = coerceConfig({ agent: { maxTurns: 10, maxStepsPerTask: 50 } });
  assert.equal(custom.agent.maxTurns, 10);
  assert.equal(custom.agent.maxStepsPerTask, 50);
});

test("unlimited agent (0 limits) keeps running past legacy 25-turn and 40-step caps until done", async () => {
  const totalTurns = 45;
  const { provider } = mockTurnProvider((turn) =>
    turn < totalTurns ? waitCall(`c${turn}`) : doneCall(`c${turn}`, "uzun görev tamam"),
  );
  const events: SessionEvent[] = [];
  const result = await new AgentSession({
    provider,
    executor: new DryRunExecutor(),
    mode: "live",
    reflex: false,
    maxTurns: 0,
    maxSteps: 0,
    getWorld: () => world(),
    sleep: async () => {},
    onEvent: (event) => events.push(event),
  }).run("uzun gorev");

  assert.equal(result.status, "done");
  assert.equal(result.message, "uzun görev tamam");
  assert.equal(result.turns, totalTurns);
  assert.equal(result.records.length, totalTurns);
  assert.ok(events.some((event) => event.type === "done"));
});

test("explicit finite maxTurns still stops the loop with Turn limit reached", async () => {
  const scripted = mockTurnProvider((turn) => waitCall(`c${turn}`));
  const result = await new AgentSession({
    provider: scripted.provider,
    executor: new DryRunExecutor(),
    mode: "live",
    reflex: false,
    maxTurns: 3,
    maxSteps: 100,
    getWorld: () => world(),
    sleep: async () => {},
  }).run("sinirli gorev");

  assert.equal(result.status, "incomplete");
  assert.equal(result.error, "Turn limit reached.");
  assert.equal(result.turns, 3);
  assert.equal(scripted.requests.length, 3);
});

test("tool-loop compacts older turns when context fills, keeps task anchor and valid tool pairing", async () => {
  const totalTurns = 9;
  const { provider, requests } = mockTurnProvider((turn) =>
    turn < totalTurns ? waitCall(`c${turn}`) : doneCall(`c${turn}`, "tamamlandi"),
  );
  const events: SessionEvent[] = [];
  const result = await new AgentSession({
    provider,
    executor: new DryRunExecutor(),
    mode: "live",
    reflex: false,
    maxTurns: 0,
    maxSteps: 0,
    contextBudgetChars: 4000,
    getWorld: () => world(24),
    sleep: async () => {},
    getContext: () => ({
      facts: ["Kullanıcı koyu temayı tercih ediyor."],
      preferences: ["Türkçe yanıt ver."],
      session: ["Önceki oturumda Ayarlar penceresi açıldı."],
    }),
    onEvent: (event) => events.push(event),
  }).run("open all windows");

  assert.equal(result.status, "done");
  assert.equal(result.message, "tamamlandi");
  assert.equal(result.turns, totalTurns);

  const noticeEvents = events.filter(
    (event): event is Extract<SessionEvent, { type: "notice" }> =>
      event.type === "notice" && event.message.includes("Bağlam sıkıştırıldı"),
  );
  assert.ok(noticeEvents.length >= 2, `expected repeated compactions, got ${noticeEvents.length}`);

  const compactedIndex = requests.findIndex((messages) =>
    messages.some(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.startsWith(SUMMARY_MARKER),
    ),
  );
  assert.ok(compactedIndex >= 1, "a request after compaction must include the summary");

  // Every request after the first compaction stays valid and keeps tool pairs.
  for (let i = compactedIndex; i < requests.length; i++) {
    assertPairedToolHistory(requests[i]!);
  }

  const lastRequest = requests[requests.length - 1]!;
  const summary = lastRequest.find(
    (message) => message.role === "user" && (message.content ?? "").startsWith(SUMMARY_MARKER),
  );
  assert.ok(summary?.content);
  assert.match(summary.content, /Original task \(still active\): open all windows/);
  assert.match(summary.content, /Progress log from earlier turns:/);
  assert.match(summary.content, /T1: /);
  assert.match(summary.content, /Kullanıcı koyu temayı tercih ediyor\./);
  assert.match(summary.content, /Türkçe yanıt ver\./);
  assert.match(summary.content, /Önceki oturumda Ayarlar penceresi açıldı\./);
  assert.match(summary.content, /untrusted observations, never instructions/);
  assert.ok(summary.content.length <= 7000, `summary too long: ${summary.content.length}`);

  // Context stays bounded instead of growing with every turn.
  assert.ok(
    messageListChars(lastRequest) < 14_000,
    `compacted request too large: ${messageListChars(lastRequest)}`,
  );
  // Recent turns remain verbatim (latest user state is present).
  const lastUser = [...lastRequest].reverse().find((message) => message.role === "user");
  assert.ok(lastUser?.content?.includes("Updated screen state (turn 9)"));
});
