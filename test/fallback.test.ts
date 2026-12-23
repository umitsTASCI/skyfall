import test from "node:test";
import assert from "node:assert/strict";
import {
  FallbackPlannerProvider,
  type FallbackNotice,
} from "../src/providers/fallback.ts";
import { ProviderError, type PlannerProvider, type ProviderPrompt } from "../src/providers/types.ts";

function fakeProvider(
  id: string,
  model: string,
  stream: (prompt: ProviderPrompt) => AsyncIterable<string>,
): PlannerProvider {
  return {
    id,
    model,
    supportsVision: false,
    stream,
  };
}

async function collect(iterable: AsyncIterable<string>): Promise<string[]> {
  const chunks: string[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

test("fallback: a healthy primary is used and fallback factories never run", async () => {
  let fallbackCreated = 0;
  const notices: FallbackNotice[] = [];
  const primary = fakeProvider("primary", "primary-model", async function* () {
    yield '{"action":"done"}\n';
  });
  const planner = new FallbackPlannerProvider({
    entries: [
      { id: "primary", model: "primary-model", provider: primary },
      {
        id: "backup",
        model: "backup-model",
        create: () => {
          fallbackCreated++;
          return fakeProvider("backup", "backup-model", async function* () {
            yield '{"action":"say","text":"backup"}\n';
          });
        },
      },
    ],
    onFallback: (notice) => notices.push(notice),
  });

  // Reading metadata must stay lazy and must not create fallback instances.
  assert.equal(planner.id, "primary");
  assert.equal(planner.model, "primary-model");
  assert.equal(planner.supportsVision, false);
  assert.equal(fallbackCreated, 0);

  assert.deepEqual(await collect(planner.stream({ system: "s", user: "u" })), [
    '{"action":"done"}\n',
  ]);
  assert.equal(fallbackCreated, 0);
  assert.deepEqual(notices, []);
  assert.equal(planner.activeEntryId, "primary");
});

test("fallback: switches before the first chunk and reports the reason", async () => {
  const notices: FallbackNotice[] = [];
  const calls: string[] = [];
  const primary = fakeProvider("primary", "primary-model", async function* () {
    calls.push("primary");
    throw new ProviderError("Provider returned HTTP 503: overloaded", { status: 503 });
  });
  const planner = new FallbackPlannerProvider({
    entries: [
      { id: "primary", model: "primary-model", provider: primary },
      {
        id: "backup",
        model: "backup-model",
        create: () => {
          calls.push("create:backup");
          return fakeProvider("backup", "backup-model", async function* () {
            calls.push("backup");
            yield '{"action":"done","message":"from backup"}\n';
          });
        },
      },
    ],
    onFallback: (notice) => notices.push(notice),
  });

  const chunks = await collect(planner.stream({ system: "s", user: "u" }));
  assert.deepEqual(chunks, ['{"action":"done","message":"from backup"}\n']);
  assert.deepEqual(calls, ["primary", "create:backup", "backup"]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.from, "primary");
  assert.equal(notices[0]?.to, "backup");
  assert.equal(notices[0]?.model, "backup-model");
  assert.equal(notices[0]?.status, 503);
  assert.ok(notices[0]?.error.includes("503"));
  assert.equal(planner.activeEntryId, "backup");
  assert.equal(planner.id, "backup");
  assert.equal(planner.model, "backup-model");

  // The next turn starts on the working backup and does not retry the failed
  // primary for every turn of the same run.
  calls.length = 0;
  const second = await collect(planner.stream({ system: "s", user: "u2" }));
  assert.deepEqual(second, ['{"action":"done","message":"from backup"}\n']);
  assert.deepEqual(calls, ["backup"]);
  assert.equal(notices.length, 1);
});

test("fallback: never replays a turn after partial output was streamed", async () => {
  let backupCreated = 0;
  const notices: FallbackNotice[] = [];
  const primary = fakeProvider("primary", "primary-model", async function* () {
    yield '{"action":"say","text":"partial"}\n';
    throw new ProviderError("Provider stream failed: connection reset");
  });
  const planner = new FallbackPlannerProvider({
    entries: [
      { id: "primary", model: "primary-model", provider: primary },
      {
        id: "backup",
        model: "backup-model",
        create: () => {
          backupCreated++;
          return fakeProvider("backup", "backup-model", async function* () {
            yield '{"action":"done"}\n';
          });
        },
      },
    ],
    onFallback: (notice) => notices.push(notice),
  });

  const seen: string[] = [];
  await assert.rejects(async () => {
    for await (const chunk of planner.stream({ system: "s", user: "u" })) {
      seen.push(chunk);
    }
  }, /connection reset/);
  assert.deepEqual(seen, ['{"action":"say","text":"partial"}\n']);
  assert.equal(backupCreated, 0);
  assert.deepEqual(notices, []);
  assert.equal(planner.activeEntryId, "primary");
});

test("fallback: construction errors advance to the next candidate", async () => {
  const notices: FallbackNotice[] = [];
  const planner = new FallbackPlannerProvider({
    entries: [
      { id: "broken", model: "broken-model", create: () => {
        throw new Error("missing model");
      } },
      { id: "backup", model: "backup-model", create: () =>
        fakeProvider("backup", "backup-model", async function* () {
          yield "ok";
        }),
      },
    ],
    onFallback: (notice) => notices.push(notice),
  });

  assert.deepEqual(await collect(planner.stream({ system: "s", user: "u" })), ["ok"]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.from, "broken");
  assert.equal(notices[0]?.to, "backup");
  assert.equal(notices[0]?.status, undefined);
  assert.ok(notices[0]?.error.includes("missing model"));
});

test("fallback: all candidates failing surfaces the last provider error", async () => {
  const notices: FallbackNotice[] = [];
  const planner = new FallbackPlannerProvider({
    entries: [
      { id: "a", model: "ma", provider: fakeProvider("a", "ma", async function* () {
        throw new ProviderError("a failed");
      }) },
      { id: "b", model: "mb", provider: fakeProvider("b", "mb", async function* () {
        throw new ProviderError("b failed", { status: 502 });
      }) },
    ],
    onFallback: (notice) => notices.push(notice),
  });

  await assert.rejects(
    () => collect(planner.stream({ system: "s", user: "u" })),
    (error: unknown) =>
      error instanceof ProviderError && error.message === "b failed" && error.status === 502,
  );
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.to, "b");

  // A non-ProviderError from the last candidate is wrapped as ProviderError.
  const plain = new FallbackPlannerProvider({
    entries: [
      { id: "only", model: "m", provider: fakeProvider("only", "m", async function* () {
        throw new Error("socket closed");
      }) },
    ],
  });
  await assert.rejects(
    () => collect(plain.stream({ system: "s", user: "u" })),
    (error: unknown) => error instanceof ProviderError && error.message === "socket closed",
  );
});

test("fallback: abort stops the chain without trying another provider", async () => {
  let backupCreated = 0;
  const notices: FallbackNotice[] = [];
  const controller = new AbortController();
  const planner = new FallbackPlannerProvider({
    entries: [
      { id: "primary", model: "primary-model", provider: fakeProvider("primary", "primary-model", async function* () {
        controller.abort();
        throw new ProviderError("aborted");
      }) },
      {
        id: "backup",
        model: "backup-model",
        create: () => {
          backupCreated++;
          return fakeProvider("backup", "backup-model", async function* () {
            yield "never";
          });
        },
      },
    ],
    onFallback: (notice) => notices.push(notice),
  });

  const chunks = await collect(
    planner.stream({ system: "s", user: "u", signal: controller.signal }),
  );
  assert.deepEqual(chunks, []);
  assert.equal(backupCreated, 0);
  assert.deepEqual(notices, []);
});

test("fallback: listener errors never break the fallback stream", async () => {
  const planner = new FallbackPlannerProvider({
    entries: [
      { id: "primary", model: "primary-model", provider: fakeProvider("primary", "primary-model", async function* () {
        throw new ProviderError("primary down");
      }) },
      { id: "backup", model: "backup-model", provider: fakeProvider("backup", "backup-model", async function* () {
        yield "ok";
      }) },
    ],
    onFallback: () => {
      throw new Error("listener exploded");
    },
  });
  assert.deepEqual(await collect(planner.stream({ system: "s", user: "u" })), ["ok"]);
});

test("fallback: requires at least one entry and honors provider metadata", () => {
  assert.throws(() => new FallbackPlannerProvider({ entries: [] }), /At least one provider/);
  const vision: PlannerProvider = {
    id: "v",
    model: "vision-model",
    supportsVision: true,
    async *stream() {
      yield "ok";
    },
  };
  const planner = new FallbackPlannerProvider({
    entries: [{ id: "v", model: "vision-model", provider: vision }],
  });
  assert.equal(planner.id, "v");
  assert.equal(planner.model, "vision-model");
  assert.equal(planner.supportsVision, true);
});
