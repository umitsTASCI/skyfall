import test from "node:test";
import assert from "node:assert/strict";
import {
  CONFIG_LEVEL_DESCRIPTIONS,
  CONFIG_LEVEL_LABELS,
  CONFIG_LEVEL_ORDER,
  TAB_MIN_LEVEL,
  isConfigLevel,
  levelAtLeast,
  levelRank,
  matchesSettingsQuery,
  normalizeSearchText,
  searchTokens,
  tabMinLevel,
} from "../src/desktop/renderer/config-ux.ts";

test("config levels are ordered basic < advanced < expert", () => {
  assert.deepEqual([...CONFIG_LEVEL_ORDER], ["basic", "advanced", "expert"]);
  assert.equal(isConfigLevel("basic"), true);
  assert.equal(isConfigLevel("advanced"), true);
  assert.equal(isConfigLevel("expert"), true);
  assert.equal(isConfigLevel("turbo"), false);
  assert.equal(isConfigLevel(null), false);
  assert.equal(isConfigLevel(2), false);
  assert.equal(levelRank("basic"), 0);
  assert.equal(levelRank("advanced"), 1);
  assert.equal(levelRank("expert"), 2);

  assert.equal(levelAtLeast("basic", "basic"), true);
  assert.equal(levelAtLeast("basic", "advanced"), false);
  assert.equal(levelAtLeast("advanced", "basic"), true);
  assert.equal(levelAtLeast("advanced", "expert"), false);
  assert.equal(levelAtLeast("expert", "expert"), true);
  assert.equal(levelAtLeast("expert", "advanced"), true);

  for (const level of CONFIG_LEVEL_ORDER) {
    assert.ok(CONFIG_LEVEL_LABELS[level].length > 0);
    assert.ok(CONFIG_LEVEL_DESCRIPTIONS[level].length > 0);
  }
});

test("every settings tab has a defined minimum level and unknown tabs default to expert", () => {
  const tabs = [
    "general",
    "provider",
    "capture",
    "vision",
    "voice",
    "agent",
    "safety",
    "privacy",
    "network",
    "integrations",
    "performance",
    "developer",
  ];
  for (const tab of tabs) {
    assert.equal(Object.hasOwn(TAB_MIN_LEVEL, tab), true, tab);
    assert.equal(isConfigLevel(tabMinLevel(tab)), true, tab);
  }
  assert.equal(tabMinLevel("general"), "basic");
  assert.equal(tabMinLevel("provider"), "basic");
  assert.equal(tabMinLevel("capture"), "advanced");
  assert.equal(tabMinLevel("vision"), "advanced");
  assert.equal(tabMinLevel("network"), "advanced");
  assert.equal(tabMinLevel("integrations"), "advanced");
  assert.equal(tabMinLevel("performance"), "advanced");
  assert.equal(tabMinLevel("developer"), "expert");
  assert.equal(tabMinLevel("unknown-tab"), "expert");
});

test("search normalization folds Turkish casing and diacritics", () => {
  assert.equal(normalizeSearchText("Günlük Ayarlar"), "gunluk ayarlar");
  assert.equal(normalizeSearchText("GÜNLÜK AYARLAR"), "gunluk ayarlar");
  assert.equal(normalizeSearchText("Işık"), "isik");
  assert.equal(normalizeSearchText("Şifre Çöz"), "sifre coz");
  assert.equal(normalizeSearchText("Ölçüm"), "olcum");
  assert.equal(normalizeSearchText("café"), "cafe");
  assert.deepEqual(searchTokens("  Token   Ayarları  "), ["token", "ayarlari"]);
  assert.deepEqual(searchTokens("   "), []);
});

test("settings search matches all tokens across labels and help text", () => {
  assert.equal(matchesSettingsQuery("Maks. çıktı token", "token"), true);
  assert.equal(matchesSettingsQuery("Maks. çıktı token", "TOKEN"), true);
  assert.equal(matchesSettingsQuery("Maks. çıktı token", "cikti token"), true);
  assert.equal(matchesSettingsQuery("Maks. çıktı token", "token cikti"), true);
  assert.equal(matchesSettingsQuery("Maks. çıktı token", "token yok"), false);
  assert.equal(matchesSettingsQuery("Entegrasyon token'ı", "token"), true);
  assert.equal(matchesSettingsQuery("Günlük seviyesi", "gunluk"), true);
  assert.equal(matchesSettingsQuery("Günlük seviyesi", ["gunluk", "seviye"]), true);
  assert.equal(matchesSettingsQuery("", ""), true);
  assert.equal(matchesSettingsQuery("anything", []), true);
  assert.equal(matchesSettingsQuery("anything", ["yok"]), false);
});
