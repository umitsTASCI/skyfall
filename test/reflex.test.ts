import test from "node:test";
import assert from "node:assert/strict";
import { LatencyTracker } from "../src/capture/ring-buffer.ts";
import { DryRunExecutor } from "../src/core/executor.ts";
import { AgentSession, type SessionEvent } from "../src/core/session.ts";
import type { WorldState } from "../src/core/world.ts";
import type { PlannerProvider, ProviderPrompt } from "../src/providers/types.ts";
import { matchReflexTarget, planReflex } from "../src/reflex/reflex.ts";
import { ScriptedProvider } from "./support.ts";

function world(overrides: Partial<WorldState> = {}): WorldState {
  return {
    frameHash: "reflex-frame",
    timestamp: 1000,
    displayVersion: 1,
    activeWindow: "Test",
    targets: [
      { id: "u1", label: "Kaydet", role: "Button", source: "uia", x: 100, y: 100, width: 200, height: 60 },
      { id: "u2", label: "Kaydet", role: "Text", source: "ocr", x: 102, y: 102, width: 190, height: 55 },
      { id: "u3", label: "İptal", role: "Button", source: "uia", x: 100, y: 200, width: 200, height: 60 },
      { id: "u4", label: "Ayarlar", role: "Button", source: "uia", x: 400, y: 100, width: 200, height: 60 },
      { id: "u5", label: "Dosya", role: "MenuItem", source: "uia", x: 20, y: 20, width: 120, height: 40 },
      { id: "u6", label: "Kapat", role: "Button", source: "ocr", x: 800, y: 100, width: 140, height: 50 },
      { id: "u7", label: "Kaydet ve Kapat", role: "Button", source: "uia", x: 600, y: 200, width: 240, height: 60 },
    ],
    ...overrides,
  };
}

class FailingProvider implements PlannerProvider {
  readonly id = "failing";
  readonly model = "failing-1";
  readonly supportsVision = false;
  calls = 0;
  async *stream(_prompt: ProviderPrompt): AsyncIterable<string> {
    this.calls++;
    throw new Error("provider must not be called for reflex commands");
  }
}

test("planReflex matches direct Turkish and English click commands on fresh targets", () => {
  const state = world();
  assert.deepEqual(planReflex("Kaydet'e tıkla", state), {
    rule: "click",
    actions: [{ action: "click", target: { id: "u1" } }],
    message: "Yerel refleks · hedef: Kaydet",
  });
  assert.deepEqual(planReflex("Kaydet butonuna tıklayın", state)?.actions, [
    { action: "click", target: { id: "u1" } },
  ]);
  assert.deepEqual(planReflex("tıkla İptal", state)?.actions, [
    { action: "click", target: { id: "u3" } },
  ]);
  assert.deepEqual(planReflex("çift tıkla Ayarlar", state)?.actions, [
    { action: "double_click", target: { id: "u4" } },
  ]);
  assert.deepEqual(planReflex("Dosya'ya sağ tıkla", state)?.actions, [
    { action: "right_click", target: { id: "u5" } },
  ]);
  assert.deepEqual(planReflex("Kapat'a tıkla", state)?.actions, [
    { action: "click", target: { id: "u6" } },
  ]);
  assert.deepEqual(planReflex("click Dosya", state)?.actions, [
    { action: "click", target: { id: "u5" } },
  ]);
  assert.deepEqual(planReflex("double-click Kapat", state)?.actions, [
    { action: "double_click", target: { id: "u6" } },
  ]);
  assert.deepEqual(planReflex("Kaydet ve Kapat'a tıkla", state)?.actions, [
    { action: "click", target: { id: "u7" } },
  ]);

  // UIA wins over an OCR line covering the same region.
  assert.equal(matchReflexTarget("Kaydet", state.targets)?.id, "u1");

  // Ambiguous labels in different regions fall back to the planner.
  const ambiguous = world({
    targets: [
      { id: "a1", label: "Aç", role: "Button", source: "uia", x: 10, y: 10, width: 80, height: 40 },
      { id: "a2", label: "Aç", role: "Button", source: "uia", x: 500, y: 500, width: 80, height: 40 },
    ],
  });
  assert.equal(planReflex("Aç'a tıkla", ambiguous), null);

  // A unique partial match is accepted only when it is unambiguous.
  const unique = world({
    targets: [
      { id: "p1", label: "Kaydet ve Kapat", role: "Button", source: "uia", x: 10, y: 10, width: 80, height: 40 },
    ],
  });
  assert.deepEqual(planReflex("Kaydet'e tıkla", unique)?.actions, [
    { action: "click", target: { id: "p1" } },
  ]);
  assert.equal(planReflex("tıkla olmayan", state), null);
  assert.equal(planReflex("click", null), null);
});

test("planReflex parses typing, scroll, hotkeys, keys, focus and launch payloads", () => {
  const state = world();
  assert.deepEqual(planReflex("yaz: Merhaba Dünya!", state)?.actions, [
    { action: "type", text: "Merhaba Dünya!" },
  ]);
  assert.deepEqual(planReflex("type 'hello world'", state)?.actions, [
    { action: "type", text: "hello world" },
  ]);
  assert.deepEqual(planReflex("aşağı kaydır 5", state)?.actions, [
    { action: "scroll", direction: "down", amount: 5 },
  ]);
  assert.deepEqual(planReflex("scroll up", state)?.actions, [
    { action: "scroll", direction: "up", amount: 3 },
  ]);
  assert.deepEqual(planReflex("kaydır sağa 2", state)?.actions, [
    { action: "scroll", direction: "right", amount: 2 },
  ]);
  assert.deepEqual(planReflex("kısayol ctrl+shift+esc", state)?.actions, [
    { action: "hotkey", keys: ["ctrl", "shift", "esc"] },
  ]);
  assert.deepEqual(planReflex("press f5", state)?.actions, [{ action: "press", key: "f5" }]);
  assert.deepEqual(planReflex("enter'a bas", state)?.actions, [
    { action: "press", key: "enter" },
  ]);
  assert.deepEqual(planReflex("odakla Notepad", state)?.actions, [
    { action: "focus_window", title: "Notepad" },
  ]);
  assert.deepEqual(planReflex("focus Terminal", state)?.actions, [
    { action: "focus_window", title: "Terminal" },
  ]);
  assert.deepEqual(planReflex("aç notepad", state)?.actions, [
    { action: "launch_app", name: "notepad" },
  ]);
  assert.deepEqual(planReflex("notepad uygulamasını aç", state)?.actions, [
    { action: "launch_app", name: "notepad" },
  ]);

  // Commands that need planning, not reflex, must return null.
  assert.equal(planReflex("toplantıyı planla ve e-postayı gönder", state), null);
  assert.equal(planReflex("aç notepad ve yaz merhaba", state), null);
  assert.equal(planReflex("yaz", state), null);
  assert.equal(planReflex(`yaz: ${"a".repeat(4001)}`, state), null);
  assert.equal(planReflex("yazdır merhaba", state), null);
  assert.equal(planReflex("", state), null);
});

test("planReflex opens known websites, URLs and domains without calling the planner", () => {
  const state = world();
  for (const phrase of [
    "youtube aç",
    "YouTube'u aç",
    "youtube'u açar mısın",
    "youtube açsana",
    "youtube açabilir misin",
    "youtube'u başlat",
    "youtube sitesini aç",
    "youtube'a git",
    "youtube'a gir",
    "open youtube",
    "go to youtube",
  ]) {
    assert.deepEqual(
      planReflex(phrase, state)?.actions,
      [{ action: "open", target: "https://www.youtube.com" }],
      phrase,
    );
    assert.equal(planReflex(phrase, state)?.rule, "open", phrase);
  }
  assert.deepEqual(planReflex("youtube müzik aç", state)?.actions, [
    { action: "open", target: "https://music.youtube.com" },
  ]);
  assert.deepEqual(planReflex("aç https://example.com/yol", state)?.actions, [
    { action: "open", target: "https://example.com/yol" },
  ]);
  assert.deepEqual(planReflex("example.com sitesini aç", state)?.actions, [
    { action: "open", target: "https://example.com" },
  ]);
  assert.deepEqual(planReflex("example.com'a git", state)?.actions, [
    { action: "open", target: "https://example.com" },
  ]);
  // Known desktop apps still launch by name; the original spelling is kept.
  assert.deepEqual(planReflex("not defteri aç", state)?.actions, [
    { action: "launch_app", name: "not defteri" },
  ]);
  assert.deepEqual(planReflex("Hesap Makinesi'ni açar mısın", state)?.actions, [
    { action: "launch_app", name: "Hesap Makinesi" },
  ]);
  // Unknown "X aç" phrasing must fall through to the planner, not guess.
  assert.equal(planReflex("masayı aç", state), null);
  assert.equal(planReflex("kapıyı açar mısın", state), null);
  assert.equal(planReflex("içeri gir", state), null);
  assert.equal(planReflex("youtube aç ve video oynat", state), null);
  assert.equal(planReflex("aç notepad ve yaz merhaba", state), null);
});

test("reflex session executes without calling the provider and emits reflex event", async () => {
  const provider = new FailingProvider();
  const executor = new DryRunExecutor();
  const events: SessionEvent[] = [];
  const state = world();
  const result = await new AgentSession({
    provider,
    executor,
    getWorld: () => state,
    mode: "dry_run",
    reflex: true,
    onEvent: (event) => events.push(event),
  }).run("Kaydet'e tıkla");
  assert.equal(result.status, "done");
  assert.equal(result.source, "reflex");
  assert.equal(result.turns, 1);
  assert.equal(provider.calls, 0);
  assert.equal(executor.executed.length, 1);
  assert.deepEqual(executor.executed[0], {
    action: { action: "click", target: { id: "u1" } },
    target: { x: 200, y: 130 },
    dryRun: true,
  });
  assert.ok(events.some((event) => event.type === "reflex" && event.rule === "click"));
  assert.ok(events.some((event) => event.type === "action" && event.record.executed));
  assert.ok(events.some((event) => event.type === "done"));
});

test("reflex click revalidates the target against a fresh frame and fails closed when it vanished", async () => {
  const provider = new FailingProvider();
  const executor = new DryRunExecutor();
  const events: SessionEvent[] = [];
  let calls = 0;
  const state = world();
  const result = await new AgentSession({
    provider,
    executor,
    mode: "live",
    reflex: true,
    getWorld: () => {
      calls++;
      if (calls === 1) return state;
      return { ...state, targets: state.targets.filter((target) => target.id !== "u1") };
    },
    onEvent: (event) => events.push(event),
  }).run("Kaydet'e tıkla");
  assert.equal(result.status, "failed");
  assert.equal(result.source, "reflex");
  assert.equal(calls, 2);
  assert.equal(provider.calls, 0);
  assert.equal(executor.executed.length, 0);
  assert.ok(events.some((event) => event.type === "error"));
});

test("reflex typing respects secure fields and redacts the payload", async () => {
  const provider = new FailingProvider();
  const executor = new DryRunExecutor();
  const events: SessionEvent[] = [];
  const result = await new AgentSession({
    provider,
    executor,
    getWorld: () => world({ secureField: true }),
    mode: "live",
    reflex: true,
    onEvent: (event) => events.push(event),
  }).run("yaz: gizli-sifre-123");
  assert.equal(result.status, "blocked");
  assert.equal(result.source, "reflex");
  assert.equal(executor.executed.length, 0);
  assert.equal(provider.calls, 0);
  assert.equal(result.records[0]?.decision, "deny");
  assert.equal(result.records[0]?.note, "safety_denied");
  assert.equal(JSON.stringify(events).includes("gizli-sifre-123"), false);
  const first = result.records[0];
  assert.ok(first);
  assert.equal(first.action.action, "type");
  if (first.action.action !== "type") throw new Error("expected a type record");
  assert.equal(first.action.text, "[redacted:15 chars]");
});

test("reflex approval gates launch_app", async () => {
  const blocked = await new AgentSession({
    provider: new FailingProvider(),
    executor: new DryRunExecutor(),
    mode: "live",
    reflex: true,
  }).run("aç notepad");
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.source, "reflex");

  const executor = new DryRunExecutor();
  const seen: string[] = [];
  const events: SessionEvent[] = [];
  const approved = await new AgentSession({
    provider: new FailingProvider(),
    executor,
    mode: "live",
    reflex: true,
    approve: async (action) => {
      seen.push(action.action);
      return true;
    },
    onEvent: (event) => events.push(event),
  }).run("aç notepad");
  assert.equal(approved.status, "done");
  assert.equal(approved.source, "reflex");
  assert.deepEqual(seen, ["launch_app"]);
  assert.equal(executor.executed.length, 1);
  assert.equal(executor.executed[0]?.action.action, "launch_app");
  assert.ok(events.some((event) => event.type === "approval_required"));
});

test("reflex can be disabled and falls back to the provider for unknown tasks", async () => {
  const disabledProvider = new ScriptedProvider('{"action":"done"}\n');
  const disabled = await new AgentSession({
    provider: disabledProvider,
    executor: new DryRunExecutor(),
    getWorld: () => world(),
    mode: "dry_run",
    reflex: false,
  }).run("Kaydet'e tıkla");
  assert.equal(disabled.status, "done");
  assert.equal(disabled.source, undefined);
  assert.equal(disabledProvider.prompts.length, 1);

  const plannerProvider = new ScriptedProvider('{"action":"done"}\n');
  const planned = await new AgentSession({
    provider: plannerProvider,
    executor: new DryRunExecutor(),
    getWorld: () => world(),
    mode: "dry_run",
    reflex: true,
  }).run("toplantıyı planla");
  assert.equal(planned.status, "done");
  assert.equal(planned.source, undefined);
  assert.equal(plannerProvider.prompts.length, 1);
});

test("reflex fast path stays under the 50 ms local command budget", async () => {
  const state = world();
  const run = () =>
    new AgentSession({
      provider: new FailingProvider(),
      executor: new DryRunExecutor(),
      getWorld: () => state,
      mode: "dry_run",
      reflex: true,
    }).run("Kaydet'e tıkla");

  for (let index = 0; index < 10; index++) await run();
  const tracker = new LatencyTracker(200);
  for (let index = 0; index < 100; index++) {
    const started = performance.now();
    const result = await run();
    tracker.record(performance.now() - started);
    assert.equal(result.source, "reflex");
  }
  const summary = tracker.summary();
  assert.ok(summary.p95 < 50, `reflex p95 ${summary.p95}ms`);
});

test("planReflex parses tiny, pixel, line and half-page scroll commands", () => {
  const state = world();
  assert.deepEqual(planReflex("biraz aşağı kaydır", state)?.actions, [
    { action: "scroll", direction: "down", amount: 45, unit: "pixels" },
  ]);
  assert.deepEqual(planReflex("hafif sağa kaydır", state)?.actions, [
    { action: "scroll", direction: "right", amount: 45, unit: "pixels" },
  ]);
  assert.deepEqual(planReflex("aşağı 40px kaydır", state)?.actions, [
    { action: "scroll", direction: "down", amount: 40, unit: "pixels" },
  ]);
  assert.deepEqual(planReflex("2 satır yukarı kaydır", state)?.actions, [
    { action: "scroll", direction: "up", amount: 2, unit: "lines" },
  ]);
  assert.deepEqual(planReflex("yarım sayfa aşağı kaydır", state)?.actions, [
    { action: "scroll", direction: "down", amount: 0.5, unit: "pages" },
  ]);
  assert.deepEqual(planReflex("scroll right 60px", state)?.actions, [
    { action: "scroll", direction: "right", amount: 60, unit: "pixels" },
  ]);
  assert.deepEqual(planReflex("scroll down slightly", state)?.actions, [
    { action: "scroll", direction: "down", amount: 45, unit: "pixels" },
  ]);
});
