import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileMemoryStore,
  MemoryError,
  buildMemoryPromptContext,
  containsSecret,
  extractPreference,
  formatMemorySummary,
  parseMemoryCommand,
  sanitizeMemoryText,
} from "../src/memory/store.ts";
import { AgentHost, type ProviderFactoryInput } from "../src/desktop/host.ts";
import type { AgentEventView, HostChannel } from "../src/desktop/bridge.ts";
import type { PlannerProvider, ProviderPrompt } from "../src/providers/types.ts";
import { createTestCipher } from "./support.ts";

function tempMemoryPath(): string {
  const dir = join(tmpdir(), "opencode", "skyfall-tests", randomUUID());
  mkdirSync(dir, { recursive: true });
  return join(dir, "memory.bin");
}

function tempConfigPath(): string {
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

function scriptedFactory(
  text: string,
  onPrompt?: (prompt: ProviderPrompt) => void,
): (input: ProviderFactoryInput) => PlannerProvider {
  return (input: ProviderFactoryInput): PlannerProvider => ({
    id: input.id,
    model: input.profile.model,
    supportsVision: input.profile.vision,
    async *stream(prompt) {
      onPrompt?.(prompt);
      yield text;
    },
  });
}

function eventSink(): {
  emit: (channel: HostChannel, payload: unknown) => void;
  events: AgentEventView[];
  stateEmits: () => number;
} {
  const events: AgentEventView[] = [];
  let states = 0;
  return {
    events,
    stateEmits: () => states,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      if (channel === "skyfall:state") states++;
    },
  };
}

function runReplies(events: AgentEventView[]): string[] {
  const replies: string[] = [];
  for (const event of events) {
    if (event.type !== "session") continue;
    if (event.event.type === "say") replies.push(event.event.text);
  }
  return replies;
}

/* ---------- Store ---------- */

test("memory: RAM store mutates facts and preferences with honest reasons", async () => {
  const store = new FileMemoryStore(null, null);
  assert.equal(store.persistent, false);
  assert.throws(() => new FileMemoryStore("only-path", null), MemoryError);
  assert.throws(() => new FileMemoryStore(null, createTestCipher()), MemoryError);

  assert.deepEqual(await store.addFact("   "), { ok: false, reason: "empty" });
  assert.deepEqual(await store.addFact("parola: hunter2"), { ok: false, reason: "secret" });
  assert.deepEqual(await store.addFact("Kullanıcının adı Ümit"), { ok: true, changed: true });
  assert.deepEqual(await store.addFact("Kullanıcının adı Ümit"), { ok: true, changed: false });
  assert.deepEqual(await store.addFact("Windows 11 kullanıyor"), { ok: true, changed: true });

  // Re-adding an older fact moves it to the most-recent slot.
  assert.deepEqual(await store.addFact("Kullanıcının adı Ümit"), { ok: true, changed: true });
  assert.deepEqual(store.snapshot().facts, ["Windows 11 kullanıyor", "Kullanıcının adı Ümit"]);

  assert.deepEqual(await store.replaceFact(0, "Linux ve Windows kullanıyor"), { ok: true });
  assert.deepEqual(await store.replaceFact(9, "yok"), { ok: false, reason: "missing" });
  assert.deepEqual(await store.replaceFact(0, "api key: sk-secret"), {
    ok: false,
    reason: "secret",
  });
  assert.deepEqual(await store.replaceFact(0, ""), { ok: false, reason: "empty" });
  assert.equal(await store.removeFact(5), false);
  assert.equal(await store.removeFact(0), true);
  assert.equal(await store.removeFact(0), true);
  assert.deepEqual(store.snapshot().facts, []);

  assert.deepEqual(await store.addPreference("kısa cevaplar"), { ok: true, changed: true });
  assert.deepEqual(await store.addPreference("kısa cevaplar"), { ok: true, changed: false });
  assert.deepEqual(await store.addPreference("şifre: 123456"), { ok: false, reason: "secret" });
  assert.deepEqual(await store.replacePreference(0, "her zaman kısa cevap"), { ok: true });
  assert.deepEqual(await store.replacePreference(3, "x"), { ok: false, reason: "missing" });
  assert.equal(await store.removePreference(0), true);
  assert.equal(await store.removePreference(0), false);

  await store.addFact("bir bilgi");
  await store.addPreference("bir tercih");
  await store.clearAll();
  assert.deepEqual(store.snapshot().facts, []);
  assert.deepEqual(store.snapshot().preferences, []);
});

test("memory: session entries dedupe, count user turns and build labelled context", async () => {
  let now = 1_700_000_000_000;
  const store = new FileMemoryStore(null, null, { now: () => now });
  await store.appendEntry("user", "merhaba");
  const id = store.snapshot().session.id;
  assert.ok(id.length > 0);
  now += 1000;
  await store.appendEntry("user", "merhaba");
  now += 1000;
  await store.appendEntry("assistant", "selam");
  now += 1000;
  await store.appendEntry("user", "bugün hava nasıl");
  now += 1000;
  await store.appendEntry("assistant", "açık");
  await store.appendEntry("user", "parola: supergizli");
  await store.appendEntry("assistant", "   ");

  const snapshot = store.snapshot();
  assert.equal(snapshot.session.turns, 2);
  assert.deepEqual(
    snapshot.session.entries.map((entry) => `${entry.role}:${entry.text}`),
    ["user:merhaba", "assistant:selam", "user:bugün hava nasıl", "assistant:açık"],
  );
  assert.equal(snapshot.session.entries[0]?.at, 1_700_000_000_000);
  assert.equal(snapshot.session.updatedAt, 1_700_000_004_000);

  const recent = store.context(1);
  assert.equal(recent.sessionId, id);
  assert.equal(recent.turns, 2);
  assert.deepEqual(recent.session, ["Kullanıcı: bugün hava nasıl", "Skyfall: açık"]);
  const wider = store.context(6);
  assert.deepEqual(wider.session, [
    "Kullanıcı: merhaba",
    "Skyfall: selam",
    "Kullanıcı: bugün hava nasıl",
    "Skyfall: açık",
  ]);

  // Long entries are clipped, short budgets keep the newest exchange.
  now += 1000;
  await store.appendEntry("assistant", "x".repeat(700));
  const longEntry = store.snapshot().session.entries.at(-1)!;
  assert.equal(longEntry.text.length, 600);
  assert.ok(longEntry.text.endsWith("…"));
  const clippedBudget = new FileMemoryStore(null, null);
  for (let i = 0; i < 12; i++) {
    await clippedBudget.appendEntry(i % 2 === 0 ? "user" : "assistant", `satır ${i} ${"z".repeat(200)}`);
  }
  const budget = clippedBudget.context(20);
  assert.ok(budget.session.length >= 1 && budget.session.length < 12);
  assert.ok(budget.session.reduce((sum, line) => sum + line.length, 0) <= 1600);
  assert.ok(budget.session.at(-1)!.startsWith("Skyfall: satır 11 zzz"));

  await store.startNewSession();
  const fresh = store.snapshot().session;
  assert.notEqual(fresh.id, id);
  assert.equal(fresh.turns, 0);
  assert.deepEqual(fresh.entries, []);
});

test("memory: limits trim oldest entries and setLimits shrinks in place", async () => {
  const store = new FileMemoryStore(null, null, { limits: { maxFacts: 4, maxPreferences: 4 } });
  for (let i = 0; i < 6; i++) {
    assert.deepEqual(await store.addFact(`bilgi ${i}`), { ok: true, changed: true });
    assert.deepEqual(await store.addPreference(`tercih ${i}`), { ok: true, changed: true });
  }
  assert.deepEqual(store.snapshot().facts, ["bilgi 2", "bilgi 3", "bilgi 4", "bilgi 5"]);
  assert.deepEqual(store.snapshot().preferences, ["tercih 2", "tercih 3", "tercih 4", "tercih 5"]);
  store.setLimits({ maxFacts: 4, maxPreferences: 4 });
  assert.equal(store.snapshot().facts.length, 4);

  for (let i = 0; i < 40; i++) await store.addPreference(`tercih ${i}`);
  store.setLimits({ maxFacts: 4, maxPreferences: 4 });
  assert.deepEqual(store.snapshot().preferences, ["tercih 36", "tercih 37", "tercih 38", "tercih 39"]);
});

test("memory: persistent store writes an encrypted envelope and reloads it", async () => {
  const path = tempMemoryPath();
  const cipher = createTestCipher();
  const store = new FileMemoryStore(path, cipher, { now: () => 1_700_000_000_000 });
  await store.addFact("Kullanıcının adı Ümit");
  await store.addPreference("kısa cevaplar");
  await store.appendEntry("user", "Chrome'u aç");
  await store.appendEntry("assistant", "Chrome açıldı");
  const before = store.snapshot();

  const raw = readFileSync(path, "utf8");
  const envelope = JSON.parse(raw) as Record<string, unknown>;
  assert.equal(envelope.format, "skyfall-memory");
  assert.equal(envelope.version, 1);
  assert.equal(envelope.alg, "safeStorage");
  assert.equal(typeof envelope.data, "string");
  assert.ok(!raw.includes("Kullanıcının adı"));
  assert.ok(!raw.includes("Chrome'u aç"));
  assert.ok(!raw.includes("kısa cevaplar"));

  const reloaded = new FileMemoryStore(path, cipher);
  assert.equal(reloaded.persistent, true);
  await reloaded.load();
  assert.deepEqual(reloaded.snapshot(), before);
  await reloaded.load();
  assert.deepEqual(reloaded.snapshot(), before);

  await reloaded.addFact("yeni bilgi");
  const third = new FileMemoryStore(path, cipher);
  await third.load();
  assert.deepEqual(third.snapshot().facts, ["Kullanıcının adı Ümit", "yeni bilgi"]);

  // Wrong cipher, corrupt JSON and unsupported envelopes fail loudly.
  const wrongCipher = {
    encrypt: createTestCipher().encrypt,
    decrypt: () => {
      throw new Error("boom");
    },
  };
  await assert.rejects(new FileMemoryStore(path, wrongCipher).load(), MemoryError);

  const corrupt = tempMemoryPath();
  writeFileSync(corrupt, "{not json", "utf8");
  await assert.rejects(new FileMemoryStore(corrupt, cipher).load(), MemoryError);

  const wrongFormat = tempMemoryPath();
  writeFileSync(
    wrongFormat,
    JSON.stringify({ format: "other", version: 1, alg: "safeStorage", data: "x" }),
    "utf8",
  );
  await assert.rejects(new FileMemoryStore(wrongFormat, cipher).load(), MemoryError);

  const badVersion = tempMemoryPath();
  writeFileSync(
    badVersion,
    JSON.stringify({ format: "skyfall-memory", version: 2, alg: "safeStorage", data: "x" }),
    "utf8",
  );
  await assert.rejects(new FileMemoryStore(badVersion, cipher).load(), MemoryError);
});

test("memory: secret filter blocks credentials and clamps text", () => {
  assert.equal(containsSecret("API key: sk-abc123"), true);
  assert.equal(containsSecret("parola: hunter2"), true);
  assert.equal(containsSecret("şifre=123456"), true);
  assert.equal(containsSecret("token: abcdef"), true);
  assert.equal(containsSecret("Bearer abcdefghij"), true);
  assert.equal(containsSecret("a1b2c3d4e5f6g7h8i9j0k1l2"), true);
  assert.equal(containsSecret("Yarın saat 14:00'te toplantı var"), false);
  assert.equal(containsSecret("Windows 11 kullanıyorum"), false);

  assert.equal(sanitizeMemoryText("  çok   boşluk\nvar  "), "çok boşluk var");
  assert.equal(sanitizeMemoryText("   "), null);
  assert.equal(sanitizeMemoryText("parola: abc"), null);
  assert.equal(sanitizeMemoryText(123 as unknown as string), null);
  const long = sanitizeMemoryText("a".repeat(500));
  assert.ok(long !== null);
  assert.equal(long.length, 400);
  assert.ok(long.endsWith("…"));
  const shortPref = sanitizeMemoryText("b".repeat(300), 200);
  assert.ok(shortPref !== null);
  assert.equal(shortPref.length, 200);
});

test("memory: parses Turkish and English memory commands", () => {
  assert.deepEqual(parseMemoryCommand("Bunu unutma: Benim adım Ümit"), {
    kind: "teach",
    text: "Benim adım Ümit",
  });
  assert.deepEqual(parseMemoryCommand("unutma: kedim var"), { kind: "teach", text: "kedim var" });
  assert.deepEqual(parseMemoryCommand("hatırla: toplantı saat 14:00"), {
    kind: "teach",
    text: "toplantı saat 14:00",
  });
  assert.deepEqual(parseMemoryCommand("remember that I use Windows 11"), {
    kind: "teach",
    text: "I use Windows 11",
  });
  assert.deepEqual(parseMemoryCommand("tercihim: kısa cevaplar"), {
    kind: "preference",
    text: "kısa cevaplar",
  });
  assert.deepEqual(parseMemoryCommand("preference: short replies"), {
    kind: "preference",
    text: "short replies",
  });
  assert.deepEqual(parseMemoryCommand("güncelle: adım Ahmet => adım Mehmet"), {
    kind: "overwrite",
    from: "adım Ahmet",
    to: "adım Mehmet",
  });
  assert.deepEqual(parseMemoryCommand("overwrite: city -> city is Ankara"), {
    kind: "overwrite",
    from: "city",
    to: "city is Ankara",
  });
  assert.equal(parseMemoryCommand("güncelle: tek parça"), null);
  assert.deepEqual(parseMemoryCommand("hafızandan sil: adım"), {
    kind: "forget",
    text: "adım",
    all: false,
  });
  assert.deepEqual(parseMemoryCommand("unut: hepsini"), { kind: "forget", text: "hepsini", all: true });
  assert.deepEqual(parseMemoryCommand("forget everything"), {
    kind: "forget",
    text: "everything",
    all: true,
  });
  assert.equal(parseMemoryCommand("unut:"), null);
  assert.deepEqual(parseMemoryCommand("Neler hatırlıyorsun?"), { kind: "show" });
  assert.deepEqual(parseMemoryCommand("show memory"), { kind: "show" });
  assert.deepEqual(parseMemoryCommand("yeni oturum"), { kind: "new_session" });
  assert.deepEqual(parseMemoryCommand("reset session"), { kind: "new_session" });

  // Ordinary tasks pass through untouched.
  assert.equal(parseMemoryCommand("Chrome'u aç"), null);
  assert.equal(parseMemoryCommand("unutma"), null);
  assert.equal(parseMemoryCommand(""), null);
});

test("memory: extracts durable preferences and builds prompt context and summaries", () => {
  assert.deepEqual(extractPreference("Bundan sonra kısa cevap ver."), {
    text: "Bundan sonra kısa cevap ver",
  });
  assert.deepEqual(extractPreference("From now on reply briefly"), {
    text: "From now on reply briefly",
  });
  assert.equal(extractPreference("Chrome'u aç"), null);
  assert.equal(extractPreference("kısa"), null);
  assert.equal(extractPreference("bundan sonra parola: abc123456"), null);

  const context = {
    facts: ["Kullanıcının adı Ümit"],
    preferences: ["kısa cevaplar"],
    session: ["Kullanıcı: merhaba", "Skyfall: selam"],
    sessionId: "sess-1",
    turns: 1,
  };
  assert.deepEqual(buildMemoryPromptContext(context), {
    facts: ["Kullanıcının adı Ümit"],
    preferences: ["kısa cevaplar"],
    session: ["Kullanıcı: merhaba", "Skyfall: selam"],
    sessionId: "sess-1",
  });
  assert.deepEqual(buildMemoryPromptContext(context, { includeSession: false }), {
    facts: ["Kullanıcının adı Ümit"],
    preferences: ["kısa cevaplar"],
  });
  assert.deepEqual(
    buildMemoryPromptContext({ ...context, facts: [], preferences: [], session: [] }),
    {},
  );

  assert.equal(
    formatMemorySummary({
      facts: [],
      preferences: [],
      session: { id: "x", startedAt: 0, updatedAt: 0, turns: 0, entries: [] },
      updatedAt: 0,
    }),
    "Hafızamda kayıtlı bilgi yok.",
  );
  const summary = formatMemorySummary({
    ...context,
    session: { id: "sess-1", startedAt: 0, updatedAt: 0, turns: 1, entries: [] },
    updatedAt: 0,
  });
  assert.equal(
    summary,
    "Bildiklerim:\n1. Kullanıcının adı Ümit\nTercihlerin:\n1. kısa cevaplar",
  );
});

/* ---------- Host integration ---------- */

test("host: memory commands run locally without provider or helper and persist the session", async () => {
  const sink = eventSink();
  let providerCalls = 0;
  const host = new AgentHost({
    configPath: tempConfigPath(),
    helper: null,
    memoryStore: new FileMemoryStore(null, null),
    emit: sink.emit,
    providerFactory: () => {
      providerCalls++;
      throw new Error("provider must not be created for a local memory command");
    },
  });
  const runCommand = async (text: string): Promise<string> => {
    const before = sink.events.length;
    assert.deepEqual(host.run(text), { accepted: true });
    await waitFor(() => sink.events.slice(before).some((event) => event.type === "finished"));
    const slice = sink.events.slice(before);
    assert.equal(slice[0]?.type, "run_started");
    assert.equal((slice[0] as Extract<AgentEventView, { type: "run_started" }>).providerId, "memory");
    assert.equal((slice[0] as Extract<AgentEventView, { type: "run_started" }>).model, "local");
    await waitFor(() => !host.getState().agent.running);
    return runReplies(slice).join("\n");
  };
  try {
    // Default config points at an unconsented cloud provider, yet commands still work.
    assert.equal(
      await runCommand("Bunu unutma: Kullanıcı Windows kullanır"),
      "Not aldım: Kullanıcı Windows kullanır",
    );
    assert.deepEqual(host.getState().memory.facts, ["Kullanıcı Windows kullanır"]);
    assert.equal(host.getState().memory.session.entries.length, 2);
    assert.equal(host.getState().memory.session.entries[0]?.role, "user");
    assert.equal(host.getState().memory.session.entries[1]?.role, "assistant");
    assert.equal((await runCommand("Bunu unutma: Kullanıcı Windows kullanır")), "Bunu zaten biliyorum.");
    assert.equal((await runCommand("Tercihim: kısa cevaplar")), "Tercihini kaydettim: kısa cevaplar");
    assert.deepEqual(host.getState().memory.preferences, ["kısa cevaplar"]);
    assert.equal(
      await runCommand("güncelle: Windows kullanır => Linux ve Windows kullanır"),
      "Güncelledim: Linux ve Windows kullanır",
    );
    assert.deepEqual(host.getState().memory.facts, ["Linux ve Windows kullanır"]);
    const shown = await runCommand("Neler hatırlıyorsun?");
    assert.ok(shown.includes("Bildiklerim:"));
    assert.ok(shown.includes("1. Linux ve Windows kullanır"));
    assert.ok(shown.includes("Tercihlerin:"));
    assert.equal(
      await runCommand("Bunu unutma: parola: hunter2"),
      "Bunu hafızaya alamam; gizli bilgi gibi görünüyor.",
    );
    assert.equal(await runCommand("unut: Linux"), "Hafızamdan sildim: Linux");
    assert.deepEqual(host.getState().memory.facts, []);

    const oldSessionId = host.getState().memory.session.id;
    const newSessionReply = await runCommand("yeni oturum");
    assert.ok(newSessionReply.startsWith("Yeni oturum başladı."));
    const afterNew = host.getState().memory.session;
    assert.notEqual(afterNew.id, oldSessionId);
    assert.equal(afterNew.entries.length, 2);
    assert.equal(afterNew.entries[0]?.text, "yeni oturum");

    await runCommand("unut: hepsi");
    assert.deepEqual(host.getState().memory.facts, []);
    assert.deepEqual(host.getState().memory.preferences, []);
    assert.equal(providerCalls, 0);
  } finally {
    host.dispose();
  }
});

test("host: updateMemory validates actions, rejects secrets and emits state", async () => {
  const sink = eventSink();
  const host = new AgentHost({
    configPath: tempConfigPath(),
    helper: null,
    memoryStore: new FileMemoryStore(null, null),
    emit: sink.emit,
  });
  try {
    const statesBefore = sink.stateEmits();
    let result = await host.updateMemory({ op: "add_fact", text: "Kullanıcı İzmir'de yaşıyor" });
    assert.equal(result.ok, true);
    assert.equal(sink.stateEmits(), statesBefore + 1);
    assert.deepEqual(host.getState().memory.facts, ["Kullanıcı İzmir'de yaşıyor"]);

    result = await host.updateMemory({ op: "add_fact", text: "Kullanıcı İzmir'de yaşıyor" });
    assert.equal(result.ok, true);
    result = await host.updateMemory({ op: "add_fact", text: "Kullanıcı İzmir'de yaşıyor" });
    assert.equal(result.ok, true);
    assert.equal(host.getState().memory.facts.length, 1);

    result = await host.updateMemory({ op: "replace_fact", index: 0, text: "Kullanıcı Ankara'da yaşıyor" });
    assert.equal(result.ok, true);
    assert.deepEqual(host.getState().memory.facts, ["Kullanıcı Ankara'da yaşıyor"]);

    result = await host.updateMemory({ op: "add_fact", text: "api key: sk-123456" });
    assert.deepEqual(result, { ok: false, errors: ["Gizli bilgi hafızaya kaydedilemez."] });
    result = await host.updateMemory({ op: "replace_fact", index: 5, text: "yeni" });
    assert.deepEqual(result, { ok: false, errors: ["Hafıza kaydı bulunamadı."] });
    result = await host.updateMemory({ op: "remove_fact", index: 9 });
    assert.deepEqual(result, { ok: false, errors: ["Hafıza kaydı bulunamadı."] });
    result = await host.updateMemory({ op: "add_preference", text: "" });
    assert.deepEqual(result, { ok: false, errors: ["Kaydedilecek metin boş."] });

    result = await host.updateMemory({ op: "add_preference", text: "kısa cevaplar" });
    assert.equal(result.ok, true);
    result = await host.updateMemory({ op: "replace_preference", index: 0, text: "çok kısa cevaplar" });
    assert.equal(result.ok, true);
    result = await host.updateMemory({ op: "add_preference", text: "Türkçe cevap" });
    assert.equal(result.ok, true);
    result = await host.updateMemory({ op: "remove_preference", index: 0 });
    assert.equal(result.ok, true);
    assert.deepEqual(host.getState().memory.preferences, ["Türkçe cevap"]);
    result = await host.updateMemory({ op: "clear_preferences" });
    assert.equal(result.ok, true);
    assert.deepEqual(host.getState().memory.preferences, []);

    result = await host.updateMemory({ op: "remove_fact", index: 0 });
    assert.equal(result.ok, true);
    await host.updateMemory({ op: "add_fact", text: "bir bilgi" });
    result = await host.updateMemory({ op: "clear_facts" });
    assert.equal(result.ok, true);
    assert.deepEqual(host.getState().memory.facts, []);

    await host.updateMemory({ op: "add_fact", text: "kalıcı bilgi" });
    await host.updateMemory({ op: "add_preference", text: "kalıcı tercih" });
    result = await host.updateMemory({ op: "clear_all" });
    assert.equal(result.ok, true);
    assert.deepEqual(host.getState().memory.facts, []);
    assert.deepEqual(host.getState().memory.preferences, []);

    result = await host.updateMemory({ op: "new_session" });
    assert.equal(result.ok, true);
    assert.equal(host.getState().memory.session.entries.length, 0);

    for (const bad of [null, [], "add_fact", {}, { op: "explode" }, { op: 42 }]) {
      const rejected = await host.updateMemory(bad);
      assert.equal(rejected.ok, false);
      if (rejected.ok === false) assert.ok(rejected.errors.length > 0);
    }

    host.updateConfig({ memory: { enabled: false } });
    result = await host.updateMemory({ op: "add_fact", text: "kapalıyken" });
    assert.deepEqual(result, { ok: false, errors: ["Hafıza kapalı."] });
    const disabled = host.run("Bunu unutma: kapalıyken");
    assert.deepEqual(disabled, { accepted: true });
    await waitFor(() => sink.events.some((event) => event.type === "finished"));
    assert.deepEqual(host.getState().memory.facts, []);
  } finally {
    host.dispose();
  }

  const bare = new AgentHost({ configPath: tempConfigPath(), helper: null });
  try {
    const result = await bare.updateMemory({ op: "add_fact", text: "x" });
    assert.deepEqual(result, { ok: false, errors: ["Hafıza kullanılamıyor."] });
  } finally {
    bare.dispose();
  }
});

test("host: planner receives memory context and transcript records turns once without secrets", async () => {
  const sink = eventSink();
  const store = new FileMemoryStore(null, null, { now: () => 1_700_000_000_000 });
  await store.addFact("Kullanıcının adı Ümit");
  await store.addPreference("kısa cevaplar");
  await store.appendEntry("user", "önceki soru");
  await store.appendEntry("assistant", "önceki cevap");
  const prompts: ProviderPrompt[] = [];
  const factory = scriptedFactory(
    '{"action":"say","text":"Tamam abi"}\n{"action":"done","message":"Tamam abi"}\n',
    (prompt) => prompts.push(prompt),
  );
  const host = new AgentHost({
    configPath: tempConfigPath(),
    helper: null,
    memoryStore: store,
    emit: sink.emit,
    providerFactory: factory,
  });
  try {
    const updated = host.updateConfig({
      providers: { active: "ollama", profiles: { ollama: { model: "test-model", vision: false } } },
      agent: { mode: "dry_run", reflexEnabled: false },
    });
    assert.equal(updated.ok, true);

    assert.deepEqual(host.run("Chrome'u aç"), { accepted: true });
    await waitFor(() => sink.events.some((event) => event.type === "finished"));
    await waitFor(() => host.getState().memory.session.entries.at(-1)?.text === "Tamam abi");

    assert.equal(prompts.length, 1);
    const payload = JSON.parse(prompts[0]!.user) as Record<string, unknown>;
    assert.deepEqual(payload.memory, ["Kullanıcının adı Ümit"]);
    assert.deepEqual(payload.preferences, ["kısa cevaplar"]);
    // The transcript is written asynchronously, so the prompt carries the
    // exchanges recorded before this run started.
    assert.deepEqual(payload.session, ["Kullanıcı: önceki soru", "Skyfall: önceki cevap"]);
    assert.equal(payload.sessionId, host.getState().memory.session.id);
    assert.equal(payload.pointer, undefined);

    const entries = host.getState().memory.session.entries;
    assert.deepEqual(
      entries.slice(-2).map((entry) => `${entry.role}:${entry.text}`),
      ["user:Chrome'u aç", "assistant:Tamam abi"],
    );
    // say + done with the same text must not duplicate the assistant entry.
    assert.equal(entries.filter((entry) => entry.text === "Tamam abi").length, 1);

    // A task carrying a durable preference is extracted automatically.
    assert.deepEqual(host.run("Bundan sonra kısa cevap ver"), { accepted: true });
    await waitFor(() => !host.getState().agent.running);
    await waitFor(() => host.getState().memory.preferences.length === 2);
    assert.deepEqual(host.getState().memory.preferences, ["kısa cevaplar", "Bundan sonra kısa cevap ver"]);
  } finally {
    host.dispose();
  }
});

test("host: session transcript never stores secrets and respects disabled memory", async () => {
  const sink = eventSink();
  const store = new FileMemoryStore(null, null);
  const host = new AgentHost({
    configPath: tempConfigPath(),
    helper: null,
    memoryStore: store,
    emit: sink.emit,
    providerFactory: scriptedFactory(
      '{"action":"say","text":"Şifre: hunter2 gizli"}\n{"action":"done","message":"Bitti"}\n',
    ),
  });
  try {
    const updated = host.updateConfig({
      providers: { active: "ollama", profiles: { ollama: { model: "test-model", vision: false } } },
      agent: { mode: "dry_run", reflexEnabled: false },
      memory: { persistSession: true, autoExtractPreferences: false },
    });
    assert.equal(updated.ok, true);
    assert.deepEqual(host.run("Bir görev yap"), { accepted: true });
    await waitFor(() => sink.events.some((event) => event.type === "finished"));
    await waitFor(() => host.getState().memory.session.entries.at(-1)?.text === "Bitti");
    const entries = host.getState().memory.session.entries;
    assert.deepEqual(
      entries.map((entry) => `${entry.role}:${entry.text}`),
      ["user:Bir görev yap", "assistant:Bitti"],
    );
    assert.ok(!entries.some((entry) => entry.text.includes("hunter2")));

    // persistSession off keeps the current transcript out of storage and prompt.
    const prompts: ProviderPrompt[] = [];
    const offStore = new FileMemoryStore(null, null);
    await offStore.addFact("Kullanıcı İzmir'de yaşıyor");
    await offStore.appendEntry("user", "eski soru");
    const offSink = eventSink();
    const offHost = new AgentHost({
      configPath: tempConfigPath(),
      helper: null,
      memoryStore: offStore,
      emit: offSink.emit,
      providerFactory: scriptedFactory(
        '{"action":"done","message":"Tamam"}\n',
        (prompt) => prompts.push(prompt),
      ),
    });
    try {
      const offUpdated = offHost.updateConfig({
        providers: { active: "ollama", profiles: { ollama: { model: "test-model", vision: false } } },
        agent: { mode: "dry_run", reflexEnabled: false },
        memory: { persistSession: false, autoExtractPreferences: false, enabled: true },
      });
      assert.equal(offUpdated.ok, true);
      assert.deepEqual(offHost.run("Yeni görev"), { accepted: true });
      await waitFor(() => offSink.events.some((event) => event.type === "finished"));
      await waitFor(() => offHost.getState().agent.running === false);
      const payload = JSON.parse(prompts[0]!.user) as Record<string, unknown>;
      assert.deepEqual(payload.memory, ["Kullanıcı İzmir'de yaşıyor"]);
      assert.equal(payload.session, undefined);
      assert.equal(payload.preferences, undefined);
      assert.equal(offHost.getState().memory.facts.length, 1);
      // persistSession=false: existing entries stay on disk but no new turn is recorded.
      assert.deepEqual(
        offHost.getState().memory.session.entries.map((entry) => entry.text),
        ["eski soru"],
      );

      // memory.enabled = false removes everything from the planner prompt.
      offHost.updateConfig({ memory: { enabled: false } });
      prompts.length = 0;
      assert.deepEqual(offHost.run("Başka görev"), { accepted: true });
      await waitFor(() => prompts.length === 1);
      await waitFor(() => !offHost.getState().agent.running);
      const disabledPayload = JSON.parse(prompts[0]!.user) as Record<string, unknown>;
      assert.equal(disabledPayload.memory, undefined);
      assert.equal(disabledPayload.session, undefined);
    } finally {
      offHost.dispose();
    }
  } finally {
    host.dispose();
  }
});
