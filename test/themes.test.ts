import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CUSTOM_THEME_FITS,
  CUSTOM_THEME_FONTS,
  CUSTOM_THEME_PATTERNS,
  CUSTOM_THEME_IMAGE_MAX_CHARS,
  DEFAULT_CUSTOM_THEME,
  THEME_IDS,
  createDefaultConfig,
  mergeConfig,
  validateConfig,
} from "../src/config/schema.ts";
import {
  THEME_GALLERY,
  applyThemeToDocument,
  buildCustomTheme,
  customThemeSwatches,
  isKnownThemeId,
  mixHex,
  resolveThemeId,
  withAlpha,
  type CustomThemeLike,
} from "../src/desktop/renderer/theme.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const stylesCss = readFileSync(join(ROOT, "src", "desktop", "renderer", "styles.css"), "utf8");
const panelCss = readFileSync(join(ROOT, "src", "desktop", "renderer", "panel.css"), "utf8");

const BUILTIN_THEMES = THEME_IDS.filter((id) => id !== "custom" && id !== "system");
const NEW_THEMES = [
  "midnight",
  "ember",
  "paper",
  "forest",
  "synthwave",
  "terminal",
  "nord",
  "sakura",
  "ocean",
  "sunset",
  "sepia",
  "mono",
  "aurora",
  "frost",
  "crimson",
  "mint",
] as const;

function cssBlock(css: string, selector: string): string {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `missing CSS block ${selector}`);
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unterminated CSS block ${selector}`);
}

function fakeRoot(): { root: HTMLElement; dataset: Record<string, string | undefined>; props: Map<string, string> } {
  const props = new Map<string, string>();
  const dataset: Record<string, string | undefined> = {};
  const root = {
    dataset,
    style: {
      setProperty(name: string, value: string) {
        props.set(name, value);
      },
      removeProperty(name: string) {
        props.delete(name);
      },
    },
  };
  return { root: root as unknown as HTMLElement, dataset, props };
}

test("themes: schema, gallery and stylesheets agree on the full theme catalogue", () => {
  assert.ok(NEW_THEMES.length >= 10, "expected at least 10 richly detailed themes");
  assert.equal(THEME_IDS.length, NEW_THEMES.length + 4);
  assert.deepEqual(
    THEME_GALLERY.map((entry) => entry.id),
    [...THEME_IDS],
  );
  const ids = new Set<string>();
  for (const entry of THEME_GALLERY) {
    assert.ok(!ids.has(entry.id), `duplicate gallery id ${entry.id}`);
    ids.add(entry.id);
    assert.ok(entry.name.trim().length > 0, `${entry.id}: empty name`);
    assert.ok(entry.description.trim().length > 8, `${entry.id}: description too short`);
    for (const value of Object.values(entry.swatches)) {
      assert.match(value, /^#[0-9a-f]{6}$/i, `${entry.id}: swatch must be #rrggbb`);
    }
  }
  assert.equal(isKnownThemeId("midnight"), true);
  assert.equal(isKnownThemeId("custom"), true);
  assert.equal(isKnownThemeId("does-not-exist"), false);
});

test("themes: every built-in theme ships rich main-window tokens and component styling", () => {
  let typographyThemes = 0;
  for (const id of BUILTIN_THEMES) {
    const block = cssBlock(stylesCss, `:root[data-theme="${id}"] {`);
    const tokens = [...block.matchAll(/^\s*--[a-z0-9-]+\s*:/gm)];
    assert.ok(tokens.length >= (id === "dark" || id === "light" ? 10 : 45), `${id}: too few token declarations`);
    assert.match(block, /--theme-bg-backdrop\s*:/, `${id}: missing background backdrop`);
    if (id === "dark" || id === "light") {
      assert.match(block, /--font-sans\s*:/, `${id}: missing base typography token`);
    }
    assert.match(block, /--radius-(sm|md|lg|xl)\s*:/, `${id}: missing shape tokens`);
    if (id !== "dark" && id !== "light") {
      assert.match(block, /--shadow-lg\s*:/, `${id}: missing shadow/glow token`);
      if (/--font-display\s*:/.test(block)) typographyThemes++;
    }
  }
  assert.ok(typographyThemes >= 10, `expected at least 10 themes with their own typography, got ${typographyThemes}`);
  for (const id of NEW_THEMES) {
    const overrideCount = (stylesCss.match(new RegExp(`:root\\[data-theme="${id}"\\]\\s+\\.[a-z]`, "g")) ?? []).length;
    assert.ok(overrideCount >= 3, `${id}: expected component overrides beyond color tokens`);
  }
  const backdropRule = cssBlock(stylesCss, "\n#app.app::before {");
  assert.match(backdropRule, /background:\s*var\(--theme-bg-backdrop/);
  // The backdrop filter comes from --theme-bg-filter ("none" without blur) so
  // unblurred themes never pay for a full-window filter layer.
  assert.match(backdropRule, /filter:\s*var\(--theme-bg-filter,\s*none\)/);
  assert.doesNotMatch(backdropRule, /filter:\s*blur\(/);
  assert.match(stylesCss, /\.main-pane\s*\{[^}]*background:\s*transparent/);
  assert.match(stylesCss, /var\(--font-display\)/);
});

test("themes: floating panel mirrors every built-in theme with its own tokens and overrides", () => {
  assert.match(panelCss, /:root\[data-theme="custom"\]\s+\.panel-shell\s*\{[^}]*background:\s*var\(--theme-panel-background\)/);
  for (const id of NEW_THEMES) {
    const block = cssBlock(panelCss, `:root[data-theme="${id}"] {`);
    for (const token of ["--surface", "--surface-top", "--surface-raise", "--line", "--line-strong", "--shadow", "--ink", "--accent", "--cta", "--stop-bg", "--toggle-off"]) {
      assert.match(block, new RegExp(`${token}\\s*:`), `${id}: panel token ${token} missing`);
    }
    assert.match(block, /--panel-backdrop\s*:\s*var\(--theme-bg-backdrop\)/, `${id}: panel backdrop hook missing`);
    const overrides = panelCss.match(new RegExp(`:root\\[data-theme="${id}"\\]\\s+\\.panel-`, "g")) ?? [];
    assert.ok(overrides.length >= 3, `${id}: expected panel component overrides`);
  }
});

test("themes: custom theme config defaults validate and reject bad input", () => {
  const base = createDefaultConfig();
  assert.equal(base.general.theme, "dark");
  assert.deepEqual(base.general.customTheme, DEFAULT_CUSTOM_THEME);
  assert.equal(validateConfig(base).ok, true);
  for (const theme of THEME_IDS) {
    assert.equal(mergeConfig(base, { general: { theme } }).general.theme, theme);
  }
  assert.throws(() => mergeConfig(base, { general: { theme: "ultraviolet" } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { name: " " } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { name: "x".repeat(61) } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { accent: "red" } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { background: "#fff" } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { pattern: "zigzag" } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { font: "comic" } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { backgroundFit: "stretch" } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { radius: 29 } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { surfaceOpacity: 39 } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { backgroundImage: "https://example.com/a.png" } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { backgroundImage: "data:text/html;base64,AAAA" } } }));
  assert.throws(() => mergeConfig(base, { general: { customTheme: { backgroundImage: "data:image/png;base64,@@@" } } }));
  const oversized = "data:image/png;base64," + "A".repeat(CUSTOM_THEME_IMAGE_MAX_CHARS);
  assert.throws(() => mergeConfig(base, { general: { customTheme: { backgroundImage: oversized } } }));
  const valid = mergeConfig(base, {
    general: {
      theme: "custom",
      customTheme: {
        name: "Gece Mavisi",
        base: "light",
        accent: "#00aaff",
        background: "#f4f7fb",
        backgroundAccent: "#ffaa00",
        gradientStrength: 40,
        pattern: "dots",
        patternOpacity: 20,
        backgroundImage: "data:image/png;base64,iVBORw0KGgo=",
        backgroundFit: "tile",
        backgroundBlur: 6,
        backgroundDim: 50,
        surfaceOpacity: 90,
        radius: 18,
        font: "serif",
        glow: 30,
        shadow: 70,
      },
    },
  });
  assert.equal(valid.general.theme, "custom");
  assert.equal(valid.general.customTheme.pattern, "dots");
  for (const pattern of CUSTOM_THEME_PATTERNS) {
    assert.equal(mergeConfig(base, { general: { customTheme: { pattern } } }).general.customTheme.pattern, pattern);
  }
  for (const font of CUSTOM_THEME_FONTS) {
    assert.equal(mergeConfig(base, { general: { customTheme: { font } } }).general.customTheme.font, font);
  }
  for (const fit of CUSTOM_THEME_FITS) {
    assert.equal(mergeConfig(base, { general: { customTheme: { backgroundFit: fit } } }).general.customTheme.backgroundFit, fit);
  }
});

test("themes: resolveThemeId follows system preference and falls back to dark", () => {
  assert.equal(resolveThemeId("system", true), "light");
  assert.equal(resolveThemeId("system", false), "dark");
  assert.equal(resolveThemeId("synthwave", true), "synthwave");
  assert.equal(resolveThemeId("custom", false), "custom");
  assert.equal(resolveThemeId("dark", true), "dark");
  assert.equal(resolveThemeId("mystery", false), "dark");
  assert.equal(resolveThemeId("", true), "dark");
});

test("themes: colour helpers clamp weights and handle malformed input", () => {
  assert.equal(mixHex("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(mixHex("#000000", "#ffffff", 0), "#ffffff");
  assert.equal(mixHex("#000000", "#ffffff", 1), "#000000");
  assert.equal(mixHex("#ff0000", "#0000ff", 5), "#ff0000");
  assert.equal(withAlpha("#ff0000", 0.5), "rgba(255, 0, 0, 0.5)");
  assert.equal(withAlpha("#123456", 2), "rgba(18, 52, 86, 1)");
  assert.equal(withAlpha("#123456", -1), "rgba(18, 52, 86, 0)");
});

test("themes: buildCustomTheme derives main and panel token sets from the user design", () => {
  const built = buildCustomTheme(null);
  assert.equal(built.base, "dark");
  const vars = built.vars;
  for (const token of [
    "--bg",
    "--bg-elevated",
    "--border",
    "--text",
    "--primary",
    "--primary-ink",
    "--focus",
    "--shadow-lg",
    "--radius-lg",
    "--radius-xl",
    "--font-sans",
    "--font-mono",
    "--font-display",
    "--theme-bg-backdrop",
    "--theme-bg-blur",
    "--theme-bg-filter",
    "--theme-panel-background",
    "--panel-shell-radius",
    "--panel-shell-radius-collapsed",
    "--surface",
    "--surface-top",
    "--ink",
    "--accent",
    "--cta",
    "--stop-bg",
    "--toggle-off",
  ]) {
    assert.ok(typeof vars[token] === "string" && vars[token]!.length > 0, `missing token ${token}`);
    assert.ok(!/NaN|undefined|null/.test(vars[token]!), `${token} has invalid value: ${vars[token]}`);
  }
  assert.equal(vars["--bg"], "#0e1420");
  assert.equal(vars["--primary"], "#6ea8ff");
  assert.match(vars["--theme-bg-backdrop"]!, /#0e1420$/);
  assert.match(vars["--theme-bg-backdrop"]!, /radial-gradient/);
  assert.match(vars["--theme-panel-background"]!, /^linear-gradient\(180deg,/);
  assert.match(vars["--theme-panel-background"]!, /#0e1420$/);
  assert.equal(vars["--theme-bg-blur"], "0px");
  assert.equal(vars["--theme-bg-filter"], "none");
  assert.equal(buildCustomTheme({ backgroundBlur: 12 }).vars["--theme-bg-filter"], "blur(12px)");

  const light = buildCustomTheme({ base: "light" });
  assert.equal(light.base, "light");
  assert.equal(light.vars["--text"], "#14161b");
  assert.notEqual(light.vars["--bg-sidebar"], built.vars["--bg-sidebar"]);

  const invalidBase = buildCustomTheme({ base: "neon" });
  assert.equal(invalidBase.base, "dark");
});

test("themes: buildCustomTheme clamps ranges and sanitizes every field", () => {
  const extreme: CustomThemeLike = {
    accent: "javascript:alert(1)",
    background: "#ABCDEF",
    backgroundAccent: "not-a-color",
    gradientStrength: 500,
    pattern: "zigzag",
    patternOpacity: 999,
    backgroundFit: "stretch",
    backgroundBlur: -9,
    backgroundDim: 500,
    surfaceOpacity: 1,
    radius: 100,
    font: "comic-sans",
    glow: -5,
    shadow: 1000,
  };
  const built = buildCustomTheme(extreme);
  assert.equal(built.vars["--bg"], "#abcdef");
  assert.equal(built.vars["--primary"], "#6ea8ff");
  assert.equal(built.vars["--radius-lg"], "28px");
  assert.equal(built.vars["--radius-xl"], "43px");
  assert.equal(built.vars["--panel-shell-radius"], "36px");
  assert.equal(built.vars["--panel-shell-radius-collapsed"], "28px");
  assert.equal(built.vars["--theme-bg-blur"], "0px");
  assert.equal(built.vars["--theme-bg-filter"], "none");
  assert.match(built.vars["--font-sans"]!, /Segoe UI/);
  assert.ok(!built.vars["--theme-bg-backdrop"]!.includes("abcdef") || built.vars["--theme-bg-backdrop"]!.endsWith("#abcdef"));
  assert.ok(!/NaN|undefined/.test(Object.values(built.vars).join(" ")));
  const lowSurface = buildCustomTheme({ surfaceOpacity: 1, glow: 0, shadow: 0, gradientStrength: 0, pattern: "none" });
  assert.match(lowSurface.vars["--bg-sidebar"]!, /, 0\.4\)$/);
  assert.ok(!lowSurface.vars["--shadow-lg"]!.includes("0 0 0px"));
  assert.ok(!lowSurface.vars["--theme-bg-backdrop"]!.includes("radial-gradient"));
});

test("themes: custom background image is data-only, bounded and applied in the backdrop", () => {
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const cover = buildCustomTheme({ backgroundImage: png, backgroundFit: "cover", backgroundDim: 40 });
  assert.ok(cover.vars["--theme-bg-backdrop"]!.includes(`url("${png}")`));
  assert.ok(cover.vars["--theme-panel-background"]!.includes(`url("${png}")`));
  assert.ok(cover.vars["--theme-bg-backdrop"]!.includes("cover no-repeat"));
  const tile = buildCustomTheme({ backgroundImage: png, backgroundFit: "tile" });
  assert.ok(tile.vars["--theme-bg-backdrop"]!.includes("auto repeat"));
  const contain = buildCustomTheme({ backgroundImage: png, backgroundFit: "contain" });
  assert.ok(contain.vars["--theme-bg-backdrop"]!.includes("contain no-repeat"));
  assert.ok(!buildCustomTheme({ backgroundImage: "data:text/html;base64,AAAA" }).vars["--theme-bg-backdrop"]!.includes("url("));
  assert.ok(!buildCustomTheme({ backgroundImage: "javascript:alert(1)" }).vars["--theme-bg-backdrop"]!.includes("url("));
  const huge = "data:image/png;base64," + "A".repeat(CUSTOM_THEME_IMAGE_MAX_CHARS);
  assert.ok(!buildCustomTheme({ backgroundImage: huge }).vars["--theme-bg-backdrop"]!.includes("url("));
  const wp = buildCustomTheme({ backgroundImage: "data:image/webp;base64,UklGRg==" });
  assert.ok(wp.vars["--theme-bg-backdrop"]!.includes("data:image/webp"));
  const swatches = customThemeSwatches({ accent: "#ff0088", background: "#101010", backgroundAccent: "#00ffcc", base: "light" });
  assert.equal(swatches.accent, "#ff0088");
  assert.equal(swatches.accent2, "#00ffcc");
  assert.equal(swatches.bg, "#101010");
  assert.match(swatches.surface, /^#[0-9a-f]{6}$/);
  assert.equal(swatches.text, "#14161b");
});

test("themes: applyThemeToDocument swaps themes and removes custom variables cleanly", () => {
  const { root, dataset, props } = fakeRoot();

  applyThemeToDocument(root, "custom", { ...DEFAULT_CUSTOM_THEME, accent: "#ff3366" }, false);
  assert.equal(dataset.theme, "custom");
  assert.equal(dataset.themeBase, "dark");
  assert.equal(dataset.themePattern, DEFAULT_CUSTOM_THEME.pattern);
  assert.equal(props.get("--primary"), "#ff3366");
  assert.ok(props.has("--theme-bg-backdrop"));
  assert.ok(props.has("--theme-panel-background"));
  assert.ok(props.has("--surface"));
  assert.ok(props.size > 60);

  applyThemeToDocument(root, "midnight", { accent: "#ff3366" }, false);
  assert.equal(dataset.theme, "midnight");
  assert.equal("themeBase" in dataset, false);
  assert.equal("themePattern" in dataset, false);
  assert.equal(props.size, 0, "custom inline properties must not leak to built-in themes");

  applyThemeToDocument(root, "custom", { base: "light", pattern: "nope" }, false);
  assert.equal(dataset.themeBase, "light");
  assert.equal(dataset.themePattern, DEFAULT_CUSTOM_THEME.pattern);
  assert.ok(props.has("--primary"));

  applyThemeToDocument(root, "system", null, true);
  assert.equal(dataset.theme, "light");
  assert.equal(props.size, 0);
  applyThemeToDocument(root, "system", null, false);
  assert.equal(dataset.theme, "dark");
  applyThemeToDocument(root, "unknown-theme", null, true);
  assert.equal(dataset.theme, "dark");
  assert.equal(props.size, 0);
});

test("themes: renderer and panel wire the shared theme module without extra CSP surface", () => {
  const themeSrc = readFileSync(join(ROOT, "src", "desktop", "renderer", "theme.ts"), "utf8");
  assert.ok(!/\.style\.cssText\s*=/.test(themeSrc), "theme.ts must not inject stylesheet text via cssText");
  assert.ok(!/createElement\(["']style["']\)/.test(themeSrc), "theme.ts must not create <style> nodes");
  assert.ok(!/innerHTML\s*=/.test(themeSrc), "theme.ts must not use innerHTML");
  const renderer = readFileSync(join(ROOT, "src", "desktop", "renderer", "renderer.ts"), "utf8");
  assert.ok(renderer.includes("appendThemeGallery(panel);"));
  assert.ok(renderer.includes("applyThemeToDocument(document.documentElement"));
  const panel = readFileSync(join(ROOT, "src", "desktop", "renderer", "panel.ts"), "utf8");
  assert.match(panel, /applyThemeToDocument\(\s*document\.documentElement/);
});
