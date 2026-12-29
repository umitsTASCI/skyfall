import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fuzzyTokenScore,
  paletteMatchScore,
  rankPaletteItems,
} from "../src/desktop/renderer/palette-search.ts";
import { SUPPORTED_LANGUAGES, t } from "../src/desktop/renderer/i18n.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

test("palette search: token scoring ranks exact, prefix, boundary, substring and subsequence", () => {
  const exact = fuzzyTokenScore("export", "Export");
  const prefix = fuzzyTokenScore("exp", "Export session");
  const boundary = fuzzyTokenScore("session", "Export session");
  const substring = fuzzyTokenScore("port", "Export session");
  const scattered = fuzzyTokenScore("esn", "Export session");
  for (const value of [exact, prefix, boundary, substring, scattered]) {
    assert.ok(value !== null, "expected a match");
  }
  assert.ok(exact! > prefix!);
  assert.ok(prefix! > boundary!);
  assert.ok(boundary! > substring!);
  assert.ok(substring! > scattered!);
  assert.equal(fuzzyTokenScore("", "anything"), 0);
  assert.equal(fuzzyTokenScore("zzz", "Export session"), null);
  assert.equal(fuzzyTokenScore("exp", ""), null);
});

test("palette search: Turkish-aware case folding matches dotted and dotless letters", () => {
  assert.ok((fuzzyTokenScore("AYAR", "Ayarlar") ?? 0) > 0.9);
  assert.equal(fuzzyTokenScore("i", "İ"), 1);
  assert.equal(fuzzyTokenScore("I", "ı"), 1);
  assert.ok((fuzzyTokenScore("ekran", "EKRANI özetle") ?? 0) > 0.8);
});

test("palette search: multi-token AND matching spans title, subtitle and hidden search text", () => {
  assert.notEqual(
    paletteMatchScore("voice settings", {
      title: "Voice",
      subtitle: "Open settings tab",
    }),
    null,
  );
  assert.equal(
    paletteMatchScore("voice capture", {
      title: "Voice",
      subtitle: "Open settings tab",
    }),
    null,
  );
  assert.notEqual(
    paletteMatchScore("ekran", {
      title: "Summarize screen",
      search: "Ekranı kısaca özetle",
    }),
    null,
  );
  assert.equal(paletteMatchScore("   ", { title: "Anything" }), 0);
  assert.equal(paletteMatchScore("", { title: "Anything" }), 0);
});

test("palette search: title matches outrank subtitle/search matches and phrase hits get a bonus", () => {
  const titleHit = paletteMatchScore("settings", { title: "Settings" }) ?? 0;
  const subtitleHit =
    paletteMatchScore("settings", { title: "General", subtitle: "Open settings tab" }) ?? 0;
  const searchHit =
    paletteMatchScore("settings", { title: "General", search: "settings tab" }) ?? 0;
  assert.ok(titleHit > subtitleHit);
  assert.ok(subtitleHit > searchHit);

  const contiguous =
    paletteMatchScore("screen summarize", { title: "Summarize screen" }) ?? 0;
  const split =
    paletteMatchScore("screen summarize", {
      title: "Summarize",
      subtitle: "screen",
    }) ?? 0;
  assert.ok(contiguous > split);
});

test("palette search: ranking filters non-matches, sorts by score and keeps ties stable", () => {
  const items = [
    { id: "agent", title: "Agent Behavior", subtitle: "Open settings tab" },
    { id: "general", title: "General", subtitle: "Open settings tab" },
    { id: "provider", title: "Provider & Model", subtitle: "Open settings tab" },
    { id: "general2", title: "General", subtitle: "Duplicate title" },
  ];
  const ranked = rankPaletteItems("gen", items, (item) => item);
  assert.deepEqual(
    ranked.map((entry) => entry.item.id),
    ["general", "general2", "agent"],
  );
  assert.ok(ranked[0]!.score >= ranked[1]!.score);

  const untouched = rankPaletteItems("  ", items, (item) => item);
  assert.deepEqual(
    untouched.map((entry) => entry.item.id),
    ["agent", "general", "provider", "general2"],
  );
  assert.deepEqual(
    rankPaletteItems("no-such-command", items, (item) => item).map((entry) => entry.item.id),
    [],
  );
});

test("palette search: every settings tab is reachable from the palette with fuzzy ranking", () => {
  const renderer = readFileSync(
    join(ROOT, "src", "desktop", "renderer", "renderer.ts"),
    "utf8",
  );
  assert.match(renderer, /import \{ rankPaletteItems \} from "\.\/palette-search\.ts";/);
  assert.match(renderer, /const settingsTabItems: PaletteItem\[\] = SETTINGS_TABS\.map\(\(tab\) => \(\{/);
  assert.match(renderer, /title: t\(lang, `tab\.\$\{tab\.id\}`\)/);
  assert.match(renderer, /subtitle: t\(lang, "palette\.settings_hint"\)/);
  assert.match(renderer, /section: t\(lang, "palette\.section\.settings"\)/);
  assert.match(renderer, /openSettings\(tab\.id\)/);
  assert.match(renderer, /rankPaletteItems\(raw, candidates/);
  assert.match(renderer, /\.map\(\(entry\) => entry\.item\)/);
  assert.doesNotMatch(renderer, /Sağlayıcı ve model seç/);
});

test("session entry actions: copy and speak are wired with a localized action row", () => {
  const renderer = readFileSync(
    join(ROOT, "src", "desktop", "renderer", "renderer.ts"),
    "utf8",
  );
  const main = readFileSync(join(ROOT, "src", "desktop", "main.ts"), "utf8");
  const css = readFileSync(
    join(ROOT, "src", "desktop", "renderer", "styles.css"),
    "utf8",
  );
  assert.match(renderer, /async function copySessionEntryText\(/);
  assert.match(renderer, /async function speakSessionEntry\(/);
  assert.match(renderer, /copied = await skyfall\.copyText\(text\)/);
  assert.match(renderer, /const result = await skyfall\.speak\(/);
  assert.match(renderer, /h\("div", "session-entry-actions"\)/);
  assert.match(renderer, /h\("button", "session-entry-action", copyLabel\)/);
  assert.match(renderer, /h\("button", "session-entry-action", speakLabel\)/);
  assert.match(renderer, /const signature = `\$\{lang\}\|/);
  assert.match(main, /const MAX_CLIPBOARD_TEXT_CHARS = 200_000;/);
  assert.match(main, /text\.length > MAX_CLIPBOARD_TEXT_CHARS/);
  assert.match(css, /\.session-entry-actions \{/);
  assert.match(css, /\.session-entry-action \{/);
  assert.match(css, /\.session-entry-action\.is-on \{/);
});

test("i18n: new palette and session entry keys exist in all six languages", () => {
  const keys = [
    "palette.section.settings",
    "palette.settings_hint",
    "session.entry_copy",
    "session.entry_copied",
    "session.entry_copy_failed",
    "session.entry_speak",
    "session.entry_speak_failed",
  ];
  for (const lang of SUPPORTED_LANGUAGES) {
    for (const key of keys) {
      const value = t(lang, key);
      assert.notEqual(value, key, `${lang} missing ${key}`);
      assert.ok(value.trim().length > 0, `${lang} has empty ${key}`);
    }
  }
  assert.equal(t("tr", "session.entry_copy"), "Kopyala");
  assert.equal(t("en", "session.entry_speak"), "Read aloud");
  assert.equal(t("de", "palette.section.settings"), "EINSTELLUNGEN");
  assert.equal(t("ru", "session.entry_copy_failed"), "Не удалось скопировать");
});
