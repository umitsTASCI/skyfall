import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultConfig, mergeConfig } from "../src/config/schema.ts";
import {
  LANGUAGE_NAMES,
  SUPPORTED_LANGUAGES,
  TRANSLATIONS,
  getCurrentLanguage,
  lx,
  lxT,
  normalizeLanguage,
  setCurrentLanguage,
  t,
  trPhrase,
} from "../src/desktop/renderer/i18n.ts";
import { PHRASE_CATALOG } from "../src/desktop/renderer/i18n-catalog.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const RENDERER = join(ROOT, "src", "desktop", "renderer");

function unescapeLiteral(raw: string): string {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, g: string) =>
    g[0] === "u" ? String.fromCharCode(parseInt(g.slice(1), 16)) : (({ n: "\n", t: "\t", r: "\r" } as Record<string, string>)[g] ?? g),
  );
}

function block(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `missing block ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end > start, `unterminated block ${startMarker}`);
  return src.slice(start, end);
}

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

test("i18n: phrase catalog rows carry all six languages and preserve placeholders", () => {
  const sources = Object.keys(PHRASE_CATALOG);
  assert.ok(sources.length >= 1400, `expected a populated catalog, got ${sources.length}`);
  for (const source of sources) {
    const row = PHRASE_CATALOG[source];
    assert.ok(Array.isArray(row) && row.length === 6, `${source}: row must have 6 columns`);
    assert.equal(row[1], source, `${source}: Turkish column must be the source text`);
    for (let col = 0; col < 6; col++) {
      const value = row[col];
      assert.equal(typeof value, "string", `${source}: column ${col} must be a string`);
      assert.ok(value.trim().length > 0, `${source}: column ${col} is empty`);
      if (col === 1) continue;
      const needed = [...source.matchAll(/\{\{(\d+)\}\}/g)].map((m) => m[1]);
      for (const index of needed) {
        assert.ok(value.includes(`{{${index}}}`), `${source}: column ${col} lost placeholder {{${index}}}`);
      }
    }
  }
});

test("i18n: every lx/lxT literal, dynamic label and theme gallery text has a catalog row", () => {
  const missing: string[] = [];
  const check = (text: string, origin: string) => {
    if (!Object.hasOwn(PHRASE_CATALOG, text)) missing.push(`${origin}: ${text}`);
  };
  for (const file of ["renderer.ts", "panel.ts", "calibration-ui.ts", "audio.ts"]) {
    const src = readFileSync(join(RENDERER, file), "utf8");
    const re = /\b(?:lx|lxT)\(\s*"((?:[^"\\]|\\.)*)"/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(src))) check(unescapeLiteral(match[1] ?? ""), `${file}:literal`);
  }
  const calibration = readFileSync(join(RENDERER, "calibration-ui.ts"), "utf8");
  for (const match of block(calibration, "const DOMAIN_BADGES = [", "] as const;").matchAll(
    /"((?:[^"\\]|\\.)*)"/g,
  )) {
    check(unescapeLiteral(match[1] ?? ""), "DOMAIN_BADGES");
  }
  for (const match of block(calibration, "const PHASE_TITLES", "\n};").matchAll(
    /:\s*"((?:[^"\\]|\\.)*)"/g,
  )) {
    check(unescapeLiteral(match[1] ?? ""), "PHASE_TITLES");
  }
  check("Hazırlanıyor", "calibration fallback");

  const renderer = readFileSync(join(RENDERER, "renderer.ts"), "utf8");
  for (const name of ["AUTHORITY_DECISION_LABELS", "AUTHORITY_DUCK_REASONS", "PROVIDER_BLOCKER_HINTS"]) {
    for (const match of block(renderer, `const ${name}`, "\n};").matchAll(
      /:\s*"((?:[^"\\]|\\.)*)"/g,
    )) {
      check(unescapeLiteral(match[1] ?? ""), name);
    }
  }

  const theme = readFileSync(join(RENDERER, "theme.ts"), "utf8");
  const gallery = block(theme, "export const THEME_GALLERY", "\n];");
  const entries = [
    ...gallery.matchAll(
      /id:\s*"([^"]+)",\s*base:\s*"[^"]+",\s*name:\s*"((?:[^"\\]|\\.)*)",\s*localizeName:\s*(true|false),\s*description:\s*"((?:[^"\\]|\\.)*)"/g,
    ),
  ];
  assert.equal(entries.length, 20, "expected all 20 gallery entries");
  for (const entry of entries) {
    if (entry[3] === "true") check(unescapeLiteral(entry[2] ?? ""), `theme-name:${entry[1]}`);
    check(unescapeLiteral(entry[4] ?? ""), `theme-desc:${entry[1]}`);
  }
  assert.deepEqual(missing, []);
});

test("i18n: lx and lxT follow the active UI language", () => {
  assert.equal(getCurrentLanguage(), "en");
  try {
    assert.equal(lx("TEMA GALERİSİ"), "THEME GALLERY");
    assert.equal(lx("AJAN PROFİLLERİ"), "AGENT PROFILES");
    setCurrentLanguage("tr");
    assert.equal(lx("TEMA GALERİSİ"), "TEMA GALERİSİ");
    assert.equal(lxT("{{0}} kaydedildi. API anahtarları ve kimlik bilgileri dışa aktarılmadı.", ["c.json"]), "c.json kaydedildi. API anahtarları ve kimlik bilgileri dışa aktarılmadı.");
    setCurrentLanguage("de");
    assert.equal(lx("TEMA GALERİSİ"), "THEMENGALERIE");
    assert.equal(lx("bilinmeyen metin"), "bilinmeyen metin");
    assert.equal(lxT("{{0}} kaydedildi. API anahtarları ve kimlik bilgileri dışa aktarılmadı.", ["c.json"]), "c.json gespeichert. API-Schlüssel und Anmeldeinformationen wurden nicht exportiert.");
    setCurrentLanguage("es");
    assert.equal(lx("Koyu"), "Oscuro");
    setCurrentLanguage("fr");
    assert.equal(lx("Koyu"), "Sombre");
    setCurrentLanguage("ru");
    assert.equal(lx("Koyu"), "Тёмная");
    setCurrentLanguage("xx");
    assert.equal(getCurrentLanguage(), "en");
  } finally {
    setCurrentLanguage("en");
  }
});
