import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createDefaultConfig, validateConfig } from "../src/config/schema.ts";
import { coerceConfig } from "../src/config/store.ts";
import { DryRunExecutor } from "../src/core/executor.ts";
import { AgentSession, type SessionEvent } from "../src/core/session.ts";
import type { WorldState } from "../src/core/world.ts";
import { TOOL_SYSTEM_PROMPT } from "../src/providers/prompt.ts";
import { foldText, foldWithMap } from "../src/reflex/reflex.ts";
import { buildGeminiLiveSystemInstruction } from "../src/voice/gemini-live.ts";
import { ScriptedProvider } from "./support.ts";

function world(overrides: Partial<WorldState> = {}): WorldState {
  return {
    frameHash: "command-frame",
    timestamp: 1000,
    displayVersion: 1,
    activeWindow: "Test",
    targets: [
      { id: "u1", label: "Kaydet", role: "Button", source: "uia", x: 100, y: 100, width: 200, height: 60 },
      { id: "u2", label: "Kaydet", role: "Text", source: "ocr", x: 102, y: 102, width: 190, height: 55 },
      { id: "u3", label: "İptal", role: "Button", source: "uia", x: 100, y: 200, width: 200, height: 60 },
      { id: "u4", label: "Ayarlar", role: "Button", source: "uia", x: 400, y: 100, width: 200, height: 60 },
    ],
    ...overrides,
  };
}

test("foldText folds Turkish/English case and diacritics while foldWithMap preserves source indices", () => {
  assert.equal(foldText("  İptal  ÇAĞRI  Işık  "), "iptal cagri isik");
  assert.deepEqual(foldWithMap("İptal Çağrı"), {
    folded: "iptal cagri",
    map: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  });
  const collapsed = foldWithMap("  İptal   Çağrı ");
  assert.equal(collapsed.folded, "iptal cagri");
  assert.deepEqual(collapsed.map, [2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14]);
});

test("direct commands always route to the provider instead of a hardcoded shortcut", async () => {
  const commands = [
    "youtube aç",
    "Kaydet'e tıkla",
    "çift tıkla Ayarlar",
    "Dosya'ya sağ tıkla",
    "yaz: Skyfall 2048!",
    "type 'hello world'",
    "aşağı kaydır 5",
    "scroll up",
    "aç notepad",
    "open calculator",
    "odakla Notepad",
  ];
  const state = world();
  for (const task of commands) {
    const provider = new ScriptedProvider('{"action":"done","message":"model decided"}\n');
    const executor = new DryRunExecutor();
    const events: SessionEvent[] = [];
    const result = await new AgentSession({
      provider,
      executor,
      getWorld: () => state,
      mode: "dry_run",
      onEvent: (event) => events.push(event),
    }).run(task);
    assert.equal(result.status, "done", task);
    assert.equal(provider.prompts.length, 1, task);
    assert.ok(provider.prompts[0]?.user.includes(task), task);
    assert.equal(executor.executed.length, 0, task);
    assert.equal(events.some((event) => (event.type as string) === "reflex"), false, task);
    assert.ok(events.some((event) => event.type === "turn_started"), task);
  }
});

test("'youtube aç' is model-planned: an existing window is focused without opening a new one", async () => {
  const provider = new ScriptedProvider(
    '{"action":"list_windows"}\n{"action":"focus_window","title":"YouTube - Google Chrome"}\n{"action":"done","message":"Odaklandı"}\n',
  );
  const executor = new DryRunExecutor();
  const events: SessionEvent[] = [];
  const result = await new AgentSession({
    provider,
    executor,
    getWorld: () => world({ activeWindow: "Desktop" }),
    mode: "dry_run",
    onEvent: (event) => events.push(event),
  }).run("youtube aç");
  assert.equal(result.status, "done");
  assert.equal(provider.prompts.length, 1);
  assert.ok(provider.prompts[0]?.user.includes("youtube aç"));
  assert.deepEqual(
    executor.executed.map((item) => item.action.action),
    ["list_windows", "focus_window"],
  );
  assert.equal(events.some((event) => (event.type as string) === "reflex"), false);
});

test("provider-planned direct actions still pass the safety gate, approvals and redaction", async () => {
  const events: SessionEvent[] = [];
  const typed = await new AgentSession({
    provider: new ScriptedProvider('{"action":"type","text":"gizli-sifre-123"}\n{"action":"done"}\n'),
    executor: new DryRunExecutor(),
    getWorld: () => world({ secureField: true }),
    mode: "live",
    onEvent: (event) => events.push(event),
  }).run("yaz: gizli-sifre-123");
  assert.equal(typed.status, "blocked");
  assert.equal(typed.records[0]?.decision, "deny");
  assert.equal(typed.records[0]?.note, "safety_denied");
  assert.equal(JSON.stringify(events).includes("gizli-sifre-123"), false);
  const first = typed.records[0];
  assert.ok(first);
  assert.equal(first.action.action, "type");
  if (first.action.action !== "type") throw new Error("expected a type record");
  assert.equal(first.action.text, "[redacted:15 chars]");

  const blocked = await new AgentSession({
    provider: new ScriptedProvider('{"action":"launch_app","name":"notepad"}\n{"action":"done"}\n'),
    executor: new DryRunExecutor(),
    mode: "live",
  }).run("aç notepad");
  assert.equal(blocked.status, "blocked");

  const executor = new DryRunExecutor();
  const seen: string[] = [];
  const approvedEvents: SessionEvent[] = [];
  const approved = await new AgentSession({
    provider: new ScriptedProvider(
      '{"action":"launch_app","name":"notepad"}\n{"action":"done","message":"açıldı"}\n',
    ),
    executor,
    mode: "live",
    approve: async (action) => {
      seen.push(action.action);
      return true;
    },
    onEvent: (event) => approvedEvents.push(event),
  }).run("aç notepad");
  assert.equal(approved.status, "done");
  assert.deepEqual(seen, ["launch_app"]);
  assert.equal(executor.executed.length, 1);
  assert.equal(executor.executed[0]?.action.action, "launch_app");
  assert.ok(approvedEvents.some((event) => event.type === "approval_required"));
});

test("provider-planned clicks still revalidate targets against a fresh frame and fail closed", async () => {
  const state = world();
  let calls = 0;
  const executor = new DryRunExecutor();
  const events: SessionEvent[] = [];
  const result = await new AgentSession({
    provider: new ScriptedProvider('{"action":"click","id":"u1"}\n{"action":"done"}\n'),
    executor,
    mode: "live",
    getWorld: () => {
      calls++;
      if (calls === 1) return state;
      return { ...state, targets: state.targets.filter((target) => target.id !== "u1") };
    },
    onEvent: (event) => events.push(event),
  }).run("Kaydet'e tıkla");
  assert.equal(result.status, "failed");
  assert.equal(executor.executed.length, 0);
  assert.ok(events.some((event) => event.type === "error"));
});

test("legacy config with agent.reflexEnabled still loads and drops the removed toggle", () => {
  assert.equal("reflexEnabled" in createDefaultConfig().agent, false);
  const coerced = coerceConfig({ agent: { mode: "drive", reflexEnabled: true } });
  assert.equal(coerced.agent.mode, "drive");
  assert.equal("reflexEnabled" in coerced.agent, false);
  const validation = validateConfig(coerced);
  assert.equal(validation.ok, true, validation.errors.join("; "));
});

test("hardcoded site/app catalogs and reflex shortcuts are absent; prompts keep reuse guidance", () => {
  const agentSource = readFileSync(resolve("src/reflex/reflex.ts"), "utf8");
  assert.doesNotMatch(agentSource, /planReflex|KNOWN_SITES|KNOWN_APPS|youtube\.com/i);
  const helperSource = readFileSync(resolve("native/Skyfall.Helper/Program.cs"), "utf8");
  assert.doesNotMatch(helperSource, /SiteAliases|KnownApps|youtube\.com/i);

  assert.match(TOOL_SYSTEM_PROMPT, /Reuse before opening/i);
  assert.match(TOOL_SYSTEM_PROMPT, /focus that existing window\/tab/i);
  assert.match(TOOL_SYSTEM_PROMPT, /already open/i);
  const livePrompt = buildGeminiLiveSystemInstruction({ platform: "win32" });
  assert.match(livePrompt, /focus that existing window/i);
  assert.match(livePrompt, /already open/i);
});
