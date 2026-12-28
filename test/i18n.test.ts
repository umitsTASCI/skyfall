import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultConfig, mergeConfig } from "../src/config/schema.ts";
import {
  LANGUAGE_NAMES,
  SUPPORTED_LANGUAGES,
  TRANSLATIONS,
  normalizeLanguage,
  t,
  trPhrase,
} from "../src/desktop/renderer/i18n.ts";

test("i18n: supported languages match schema with English default and display names", () => {
  assert.deepEqual([...SUPPORTED_LANGUAGES], ["en", "tr", "de", "es", "fr", "ru"]);
  assert.equal(createDefaultConfig().general.language, "en");
  for (const lang of SUPPORTED_LANGUAGES) {
    assert.ok(LANGUAGE_NAMES[lang]?.trim().length > 0, `missing display name for ${lang}`);
  }
});

test("i18n: mergeConfig accepts all 6 languages and rejects unsupported codes", () => {
  const base = createDefaultConfig();
  for (const lang of SUPPORTED_LANGUAGES) {
    const merged = mergeConfig(base, { general: { language: lang } });
    assert.equal(merged.general.language, lang);
  }
  assert.throws(() => mergeConfig(base, { general: { language: "zz" } }));
});

test("i18n: every EN translation key exists and is non-empty across all 6 languages", () => {
  const enKeys = Object.keys(TRANSLATIONS.en);
  assert.ok(enKeys.length >= 200, `expected rich dictionary, got ${enKeys.length}`);
  for (const lang of SUPPORTED_LANGUAGES) {
    const dict = TRANSLATIONS[lang];
    assert.ok(dict, `missing dictionary for ${lang}`);
    const missing = enKeys.filter((key) => {
      const value = dict[key];
      return typeof value !== "string" || value.trim().length === 0;
    });
    assert.deepEqual(missing, [], `${lang} is missing translation keys`);
    assert.ok(
      dict["uninstall.confirm_body"]?.trim().length > 10,
      `${lang} missing uninstall confirmation body`,
    );
    assert.ok(
      dict["uninstall.confirm_yes"]?.trim().length > 0,
      `${lang} missing uninstall confirm button label`,
    );
    assert.ok(
      dict["privacy_rights.wipe_button"]?.trim().length > 0,
      `${lang} missing privacy wipe button label`,
    );
  }
});

test("i18n: normalizeLanguage handles locale variants and unknown inputs", () => {
  assert.equal(normalizeLanguage("tr-TR"), "tr");
  assert.equal(normalizeLanguage("en-US"), "en");
  assert.equal(normalizeLanguage("DE"), "de");
  assert.equal(normalizeLanguage("es-MX"), "es");
  assert.equal(normalizeLanguage("fr-FR"), "fr");
  assert.equal(normalizeLanguage("ru-RU"), "ru");
  assert.equal(normalizeLanguage("unknown"), "en");
  assert.equal(normalizeLanguage(null), "en");
});

test("i18n: interpolation and trPhrase work across all languages", () => {
  assert.equal(t("tr", "mode.confirm_title", { mode: "Drive" }), "Drive moduna geçilsin mi?");
  assert.equal(t("en", "mode.confirm_title", { mode: "Drive" }), "Switch to Drive mode?");
  assert.equal(t("de", "mode.confirm_title", { mode: "Drive" }), "Zu Modus Drive wechseln?");
  assert.equal(t("en", "onboarding.kicker", { step: 2, total: 5 }), "SETUP · 2/5");

  assert.equal(trPhrase("tr", "ARAYÜZ"), "ARAYÜZ");
  assert.equal(trPhrase("en", "ARAYÜZ"), "INTERFACE");
  assert.equal(trPhrase("de", "ARAYÜZ"), "OBERFLÄCHE");
  assert.equal(trPhrase("es", "ARAYÜZ"), "INTERFAZ");
  assert.equal(trPhrase("fr", "ARAYÜZ"), "INTERFACE");
  assert.equal(trPhrase("ru", "ARAYÜZ"), "ИНТЕРФЕЙС");
  assert.equal(trPhrase("en", "UNMAPPED_LITERAL"), "UNMAPPED_LITERAL");

  assert.ok(!TRANSLATIONS.de["composer.placeholder"]?.includes("hatırla:"));
});
