import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_SNIPPET_LIMIT,
  AGENT_SNIPPET_PROMPT_MAX,
  AGENT_SNIPPET_TITLE_MAX,
  createDefaultConfig,
  mergeConfig,
  validateConfig,
} from "../src/config/schema.ts";
import { coerceConfig } from "../src/config/store.ts";
import {
  isValidSnippetId,
  nextSnippetId,
  sanitizeSnippetPrompt,
  sanitizeSnippetTitle,
} from "../src/agents/snippets.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

function snippet(id: string, title = `Snippet ${id}`, prompt = `Prompt for ${id}`) {
  return { id, title, prompt };
}

test("snippets: config defaults and array isolation", () => {
  const a = createDefaultConfig();
  assert.deepEqual(a.agent.snippets, []);
  const b = createDefaultConfig();
  a.agent.snippets.push(snippet("s1"));
  assert.deepEqual(b.agent.snippets, []);
});

test("snippets: older configs without agent.snippets coerce to an empty list", () => {
  const legacy = JSON.parse(JSON.stringify(createDefaultConfig())) as {
    agent: Record<string, unknown>;
  };
  delete legacy.agent.snippets;
  const restored = coerceConfig(legacy);
  assert.deepEqual(restored.agent.snippets, []);
  assert.equal(validateConfig(restored).ok, true);
});

test("snippets: mergeConfig accepts valid snippets and replaces the array wholesale", () => {
  const base = createDefaultConfig();
  const merged = mergeConfig(base, {
    agent: {
      snippets: [snippet("summary", "Ekranı özetle", "Ekranı kısaca özetle.")],
    },
  });
  assert.equal(merged.agent.snippets.length, 1);
  assert.equal(merged.agent.snippets[0]?.title, "Ekranı özetle");
  assert.equal(merged.agent.snippets[0]?.prompt, "Ekranı kısaca özetle.");

  const replaced = mergeConfig(merged, {
    agent: { snippets: [snippet("plan"), snippet("error")] },
  });
  assert.deepEqual(
    replaced.agent.snippets.map((entry) => entry.id),
    ["plan", "error"],
  );

  const cleared = mergeConfig(replaced, { agent: { snippets: [] } });
  assert.deepEqual(cleared.agent.snippets, []);
});

test("snippets: mergeConfig rejects malformed snippets and duplicate ids", () => {
  const base = createDefaultConfig();
  const valid = snippet("ok");
  const tooMany = Array.from({ length: AGENT_SNIPPET_LIMIT + 1 }, (_, i) => snippet(`s${i}`));
  const cases: Array<[string, unknown]> = [
    ["empty id", { agent: { snippets: [snippet("")] } }],
    ["bad id chars", { agent: { snippets: [snippet("bad id!")] } }],
    ["id too long", { agent: { snippets: [snippet("a".repeat(65))] } }],
    ["duplicate id", { agent: { snippets: [valid, snippet("ok")] } }],
    ["empty title", { agent: { snippets: [{ id: "ok", title: "   ", prompt: "x" }] } }],
    [
      "title too long",
      { agent: { snippets: [{ id: "ok", title: "x".repeat(AGENT_SNIPPET_TITLE_MAX + 1), prompt: "x" }] } },
    ],
    ["empty prompt", { agent: { snippets: [{ id: "ok", title: "n", prompt: "  \n " }] } }],
    [
      "prompt too long",
      { agent: { snippets: [{ id: "ok", title: "n", prompt: "x".repeat(AGENT_SNIPPET_PROMPT_MAX + 1) }] } },
    ],
    ["missing prompt", { agent: { snippets: [{ id: "ok", title: "n" }] } }],
    ["too many", { agent: { snippets: tooMany } }],
  ];
  for (const [label, patch] of cases) {
    assert.throws(() => mergeConfig(base, patch), `expected rejection for ${label}`);
  }
  assert.equal(validateConfig(base).ok, true);
});

test("snippets: sanitizers normalize text, strip controls and cap length", () => {
  assert.equal(sanitizeSnippetTitle(null), "");
  assert.equal(sanitizeSnippetTitle("  Ekranı\n\tözetle  "), "Ekranı özetle");
  assert.equal(sanitizeSnippetTitle("a\u0000\u0007b"), "ab");
  assert.equal(
    sanitizeSnippetTitle("x".repeat(AGENT_SNIPPET_TITLE_MAX + 20)).length,
    AGENT_SNIPPET_TITLE_MAX,
  );

  assert.equal(sanitizeSnippetPrompt(null), "");
  assert.equal(sanitizeSnippetPrompt("  a\r\nb\rc  "), "a\nb\nc");
  assert.equal(sanitizeSnippetPrompt("line\u0000\u0007keep\n\n\n\nnext"), "linekeep\n\nnext");
  assert.equal(sanitizeSnippetPrompt("trailing   \nnext"), "trailing\nnext");
  const long = "x".repeat(AGENT_SNIPPET_PROMPT_MAX + 500);
  assert.equal(sanitizeSnippetPrompt(long).length, AGENT_SNIPPET_PROMPT_MAX);
});

test("snippets: id validation and generation avoid collisions", () => {
  assert.equal(isValidSnippetId("snippet-1"), true);
  assert.equal(isValidSnippetId("Bad id"), false);
  assert.equal(isValidSnippetId(""), false);
  assert.equal(nextSnippetId([]), "snippet-1");
  assert.equal(nextSnippetId(["snippet-1", "snippet-3"]), "snippet-2");
  assert.equal(
    nextSnippetId([{ id: "snippet-1" }, { id: "snippet-2" }]),
    "snippet-3",
  );
});

test("snippets: palette quick commands, saved snippets and recent tasks load without auto-run", () => {
  const renderer = readFileSync(join(ROOT, "src", "desktop", "renderer", "renderer.ts"), "utf8");
  const start = renderer.indexOf("function insertPalettePrompt(");
  assert.ok(start >= 0, "insertPalettePrompt must exist");
  const body = renderer.slice(start, renderer.indexOf("\nfunction ", start + 10));
  assert.match(body, /taskInput\.value = text;/);
  assert.match(body, /taskInput\.focus\(\)/);
  assert.doesNotMatch(body, /runTask\(/);
  assert.doesNotMatch(body, /skyfall\.run\(/);

  assert.match(renderer, /recentTasks: string\[\] = \[\]/);
  assert.match(renderer, /rememberRecentTask\(task\)/);
  assert.match(renderer, /\.slice\(0, 8\)/);
  assert.match(renderer, /palette\.quick\.\$\{key\}\.title/);
  assert.match(renderer, /state\?\.config\.agent\.snippets/);
  assert.match(renderer, /palette\.section\.quick/);
  assert.match(renderer, /palette\.section\.snippets/);
  assert.match(renderer, /palette\.section\.recent_tasks/);
  assert.match(renderer, /palette\.recent_hint/);
  // Snippets and quick commands are only offered as insert actions while idle.
  assert.match(renderer, /busy \? \{\} : \{ run: \(\) => insertPalettePrompt\(prompt\) \}/);
  assert.match(renderer, /busy \? \{\} : \{ run: \(\) => insertPalettePrompt\(snippet\.prompt\) \}/);
  assert.match(renderer, /busy \? \{\} : \{ run: \(\) => insertPalettePrompt\(task\) \}/);
});

test("snippets: session transcript export is wired through bridge, preload, main and renderer", () => {
  const bridge = readFileSync(join(ROOT, "src", "desktop", "bridge.ts"), "utf8");
  const preload = readFileSync(join(ROOT, "src", "desktop", "preload.cts"), "utf8");
  const main = readFileSync(join(ROOT, "src", "desktop", "main.ts"), "utf8");
  const renderer = readFileSync(join(ROOT, "src", "desktop", "renderer", "renderer.ts"), "utf8");
  const html = readFileSync(join(ROOT, "src", "desktop", "renderer", "index.html"), "utf8");

  assert.match(bridge, /export type SessionExportResult =/);
  assert.match(bridge, /exportSessionFile\(text: string\): Promise<SessionExportResult>;/);
  assert.match(preload, /invoke\("skyfall:export-session-file", text\) as Promise<SessionExportResult>/);
  assert.match(main, /ipcMain\.handle\("skyfall:export-session-file", async \(event, text: unknown\): Promise<SessionExportResult> => \{/);
  assert.match(main, /MAX_SESSION_EXPORT_BYTES = 2_000_000/);
  assert.match(main, /Buffer\.byteLength\(text, "utf8"\) > MAX_SESSION_EXPORT_BYTES/);
  assert.match(main, /defaultPath: sessionExportFileName\(\)/);
  assert.match(main, /function sessionExportFileName\(now = new Date\(\)\): string/);
  assert.match(main, /title: t\(lang, "session\.export_dialog_title"\)/);
  assert.match(main, /await writeFile\(picked\.filePath, text\.endsWith\("\\n"\) \? text : `\$\{text\}\\n`, "utf8"\)/);
  assert.match(main, /return \{ ok: true, fileName: basename\(picked\.filePath\) \};/);

  assert.match(renderer, /state\.memory\.session\.entries/);
  assert.match(renderer, /skyfall\.exportSessionFile\(payload\)/);
  assert.match(renderer, /function buildSessionTranscript\(\): string \| null/);
  assert.match(renderer, /sessionExportButton\.addEventListener\("click", \(\) => \{\s*void exportSessionThroughDialog\(\);/);
  assert.match(html, /<button id="session-export-button" class="chip-toggle"[^>]*data-i18n="session\.export_button"[^>]*data-i18n-title="session\.export_hint"/);
});

test("snippets: renderer wires the library, editor limits and shared module", () => {
  const renderer = readFileSync(join(ROOT, "src", "desktop", "renderer", "renderer.ts"), "utf8");
  assert.match(renderer, new RegExp(`AGENT_SNIPPET_UI_LIMIT = ${AGENT_SNIPPET_LIMIT}\\b`));
  assert.match(renderer, new RegExp(`AGENT_SNIPPET_TITLE_LIMIT = ${AGENT_SNIPPET_TITLE_MAX}\\b`));
  assert.match(renderer, new RegExp(`AGENT_SNIPPET_PROMPT_LIMIT = ${AGENT_SNIPPET_PROMPT_MAX}\\b`));
  assert.ok(renderer.includes("appendAgentSnippets(panel);"));
  assert.match(renderer, /savePatch\(\{\s*agent:\s*\{\s*snippets:/);

  const main = readFileSync(join(ROOT, "src", "desktop", "main.ts"), "utf8");
  assert.match(main, /\["\/agents\/snippets\.js",\s*resolve\(HERE, "\.\.", "agents", "snippets\.js"\)\]/);
});
