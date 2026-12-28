// Theme catalogue and custom-theme renderer shared by the main window and the
// floating panel. Pure data + CSSOM application: never touches HTML markup, so
// the locked CSP (style-src 'self') stays intact.

export type ThemeBase = "dark" | "light" | "system";

export interface ThemeSwatches {
  bg: string;
  surface: string;
  accent: string;
  accent2: string;
  text: string;
}

export interface ThemeGalleryEntry {
  id: string;
  base: ThemeBase;
  /** Brand names stay as-is; localized names pass through lx(). */
  name: string;
  localizeName: boolean;
  /** Turkish source string translated via lx(). */
  description: string;
  swatches: ThemeSwatches;
}

export interface CustomThemeLike {
  name?: unknown;
  base?: unknown;
  accent?: unknown;
  background?: unknown;
  backgroundAccent?: unknown;
  gradientStrength?: unknown;
  pattern?: unknown;
  patternOpacity?: unknown;
  backgroundImage?: unknown;
  backgroundFit?: unknown;
  backgroundBlur?: unknown;
  backgroundDim?: unknown;
  surfaceOpacity?: unknown;
  radius?: unknown;
  font?: unknown;
  glow?: unknown;
  shadow?: unknown;
}

export const THEME_GALLERY: readonly ThemeGalleryEntry[] = [
  {
    id: "dark",
    base: "dark",
    name: "Koyu",
    localizeName: true,
    description: "Klasik monokrom koyu görünüm; sakin, yüksek kontrastlı ve dikkat dağıtmayan.",
    swatches: { bg: "#212121", surface: "#171717", accent: "#ffffff", accent2: "#b4b4b4", text: "#ececec" },
  },
  {
    id: "light",
    base: "light",
    name: "Açık",
    localizeName: true,
    description: "Temiz monokrom açık görünüm; gündüz kullanımı için ferah ve okunaklı.",
    swatches: { bg: "#ffffff", surface: "#f9f9f9", accent: "#0d0d0d", accent2: "#3f3f3f", text: "#0d0d0d" },
  },
  {
    id: "system",
    base: "system",
    name: "Sistem",
    localizeName: true,
    description: "İşletim sisteminin açık veya koyu tercihini otomatik olarak izler.",
    swatches: { bg: "#2a2a2a", surface: "#181818", accent: "#d9d9d9", accent2: "#ffffff", text: "#f2f2f2" },
  },
  {
    id: "midnight",
    base: "dark",
    name: "Midnight",
    localizeName: false,
    description: "Derin lacivert gökyüzü, yıldız tozu dokusu ve buz mavisi vurgular.",
    swatches: { bg: "#0a101f", surface: "#070b16", accent: "#6ea8ff", accent2: "#9bc1ff", text: "#e6eefc" },
  },
  {
    id: "ember",
    base: "dark",
    name: "Ember",
    localizeName: false,
    description: "Sıcak kömür tonları, kor turuncusu vurgular, serif başlıklar ve keskin köşeler.",
    swatches: { bg: "#1a1512", surface: "#120e0b", accent: "#ff7a3c", accent2: "#ffb07a", text: "#f6ede4" },
  },
  {
    id: "paper",
    base: "light",
    name: "Paper",
    localizeName: false,
    description: "Krem kâğıt dokusu, mürekkep siyahı metin, serif başlıklar ve kitap kenarı köşeleri.",
    swatches: { bg: "#f6f1e6", surface: "#efe8d8", accent: "#1f1b16", accent2: "#8a5a2b", text: "#231f1a" },
  },
  {
    id: "forest",
    base: "dark",
    name: "Forest",
    localizeName: false,
    description: "Orman yeşili derinlikler, yosun vurguları ve yumuşak organik köşeler.",
    swatches: { bg: "#0e1a15", surface: "#0a1410", accent: "#6fd69a", accent2: "#b8e986", text: "#e2f1e8" },
  },
  {
    id: "synthwave",
    base: "dark",
    name: "Synthwave",
    localizeName: false,
    description: "Neon pembe ve camgöbeği ızgara, perspektif ufku ve karakteristik parlama.",
    swatches: { bg: "#0c0620", surface: "#150a2e", accent: "#ff3dc4", accent2: "#3ce7ff", text: "#f5e9ff" },
  },
  {
    id: "terminal",
    base: "dark",
    name: "Terminal",
    localizeName: false,
    description: "Siyah zemin, fosfor yeşili monospace, sıfır köşe yarıçapı ve CRT tarama çizgileri.",
    swatches: { bg: "#050a06", surface: "#030704", accent: "#4dff88", accent2: "#b6ffcf", text: "#c8ffd8" },
  },
  {
    id: "nord",
    base: "dark",
    name: "Nord",
    localizeName: false,
    description: "Kuzey iklimi grileri, buz mavisi vurgular ve sakin, dengeli yüzeyler.",
    swatches: { bg: "#2e3440", surface: "#272c36", accent: "#88c0d0", accent2: "#81a1c1", text: "#eceff4" },
  },
  {
    id: "sakura",
    base: "light",
    name: "Sakura",
    localizeName: false,
    description: "Kiraz çiçeği pembeleri, yuvarlak hatlar, serif başlıklar ve yumuşak ışık.",
    swatches: { bg: "#fff5f8", surface: "#fbe9ef", accent: "#d6336c", accent2: "#a61e4d", text: "#3b1f2b" },
  },
  {
    id: "ocean",
    base: "dark",
    name: "Ocean",
    localizeName: false,
    description: "Okyanus derinliği, katmanlı dalga degradeleri ve turkuaz vurgular.",
    swatches: { bg: "#071b26", surface: "#05141d", accent: "#38d6f5", accent2: "#5eead4", text: "#e2f7fb" },
  },
  {
    id: "sunset",
    base: "dark",
    name: "Sunset",
    localizeName: false,
    description: "Gün batımı eriği ve mercan geçişleri, sıcak parıltı ve yumuşak yuvarlaklık.",
    swatches: { bg: "#1d1024", surface: "#140a19", accent: "#ff8a5b", accent2: "#ff5d8f", text: "#fdeee6" },
  },
  {
    id: "sepia",
    base: "light",
    name: "Sepia",
    localizeName: false,
    description: "Eskitilmiş parşömen, kahverengi mürekkep, serif dizgi ve nostaljik çerçeveler.",
    swatches: { bg: "#f0e2c8", surface: "#e7d6b8", accent: "#7a4a1d", accent2: "#9c6b3a", text: "#33230f" },
  },
  {
    id: "mono",
    base: "dark",
    name: "Mono",
    localizeName: false,
    description: "Saf siyah-beyaz, maksimum kontrast, keskin köşeler ve monospace vurgular.",
    swatches: { bg: "#050505", surface: "#000000", accent: "#ffffff", accent2: "#d4d4d4", text: "#ffffff" },
  },
  {
    id: "aurora",
    base: "dark",
    name: "Aurora",
    localizeName: false,
    description: "Hareketli kutup ışıkları; turkuaz, menekşe ve yeşil geçişlerle canlı bir gökyüzü.",
    swatches: { bg: "#07131c", surface: "#061019", accent: "#5eead4", accent2: "#c084fc", text: "#eafaf7" },
  },
  {
    id: "frost",
    base: "light",
    name: "Frost",
    localizeName: false,
    description: "Buz mavisi cam yüzeyler, ince çizgiler ve soğuk kış ışığı.",
    swatches: { bg: "#eef5fb", surface: "#e2edf7", accent: "#1d6fd6", accent2: "#4aa3df", text: "#10233a" },
  },
  {
    id: "crimson",
    base: "dark",
    name: "Crimson",
    localizeName: false,
    description: "Koyu kömür üzerine kızıl vurgular, keskin köşeler ve dramatik gölgeler.",
    swatches: { bg: "#140c0d", surface: "#0d0809", accent: "#ef4444", accent2: "#fb7185", text: "#f8ebeb" },
  },
  {
    id: "mint",
    base: "light",
    name: "Mint",
    localizeName: false,
    description: "Taze nane yeşili, bol yuvarlaklık, cam yüzeyler ve ferah bir aydınlık.",
    swatches: { bg: "#f1fbf6", surface: "#e2f5eb", accent: "#0f9d63", accent2: "#34d399", text: "#0f2a20" },
  },
  {
    id: "custom",
    base: "light",
    name: "Özel",
    localizeName: true,
    description: "Kendi renklerin, yazı tipin, köşelerin ve arka plan görselinle temanı tasarla.",
    swatches: { bg: "#0e1420", surface: "#111a2a", accent: "#6ea8ff", accent2: "#3a2a6b", text: "#eef3ff" },
  },
];

const GALLERY_IDS = new Set(THEME_GALLERY.map((entry) => entry.id));

export function resolveThemeId(theme: string, prefersLight: boolean): string {
  if (theme === "system") return prefersLight ? "light" : "dark";
  return GALLERY_IDS.has(theme) ? theme : "dark";
}

export function isKnownThemeId(theme: string): boolean {
  return GALLERY_IDS.has(theme);
}

/* ---------- Colour helpers ---------- */

type Rgb = readonly [number, number, number];

const FALLBACK_CUSTOM = {
  base: "dark",
  accent: "#6ea8ff",
  background: "#0e1420",
  backgroundAccent: "#3a2a6b",
  gradientStrength: 70,
  pattern: "aurora",
  patternOpacity: 26,
  backgroundImage: "",
  backgroundFit: "cover",
  backgroundBlur: 0,
  backgroundDim: 42,
  surfaceOpacity: 82,
  radius: 14,
  font: "system",
  glow: 45,
  shadow: 55,
} as const;

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const IMAGE_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/;

function hexToRgb(value: string): Rgb | null {
  if (!HEX_RE.test(value)) return null;
  return [
    Number.parseInt(value.slice(1, 3), 16),
    Number.parseInt(value.slice(3, 5), 16),
    Number.parseInt(value.slice(5, 7), 16),
  ];
}

function toHexChannel(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0");
}

function rgbToHex(rgb: Rgb): string {
  return `#${toHexChannel(rgb[0])}${toHexChannel(rgb[1])}${toHexChannel(rgb[2])}`;
}

function safeHex(value: unknown, fallback: string): string {
  return typeof value === "string" && HEX_RE.test(value) ? value.toLowerCase() : fallback;
}

/** Mix two hex colours; weight is the share of `a` (0..1). */
export function mixHex(a: string, b: string, weight: number): string {
  const ca = hexToRgb(a) ?? ([0, 0, 0] as Rgb);
  const cb = hexToRgb(b) ?? ([255, 255, 255] as Rgb);
  const w = Math.max(0, Math.min(1, weight));
  return rgbToHex([
    ca[0] * w + cb[0] * (1 - w),
    ca[1] * w + cb[1] * (1 - w),
    ca[2] * w + cb[2] * (1 - w),
  ]);
}

export function withAlpha(hex: string, alpha: number): string {
  const rgb = hexToRgb(hex) ?? ([0, 0, 0] as Rgb);
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Number(a.toFixed(3))})`;
}

function luminance(hex: string): number {
  const rgb = hexToRgb(hex) ?? ([0, 0, 0] as Rgb);
  const channel = (value: number): number => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

function readableInk(hex: string): string {
  return luminance(hex) > 0.42 ? "#0b0d10" : "#ffffff";
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(max, n));
}

const FONT_STACKS: Record<string, { sans: string; display: string; mono: string }> = {
  system: {
    sans: '"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif',
    display: '"Segoe UI Variable Display", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif',
    mono: '"Cascadia Mono", "Cascadia Code", Consolas, "Courier New", monospace',
  },
  rounded: {
    sans: '"Segoe UI Variable Display", "Segoe UI", "SF Pro Rounded", "Nunito", "Trebuchet MS", system-ui, sans-serif',
    display: '"Segoe UI Variable Display", "Segoe UI", "SF Pro Rounded", "Nunito", "Trebuchet MS", system-ui, sans-serif',
    mono: '"Cascadia Mono", Consolas, monospace',
  },
  serif: {
    sans: '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", Georgia, "Times New Roman", serif',
    display: '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", Georgia, "Times New Roman", serif',
    mono: '"Cascadia Mono", Consolas, "Courier New", monospace',
  },
  mono: {
    sans: '"Cascadia Mono", "Cascadia Code", Consolas, "Courier New", monospace',
    display: '"Cascadia Mono", "Cascadia Code", Consolas, "Courier New", monospace',
    mono: '"Cascadia Mono", "Cascadia Code", Consolas, "Courier New", monospace',
  },
  condensed: {
    sans: '"Bahnschrift", "Segoe UI Variable Display", "Arial Narrow", "Roboto Condensed", sans-serif',
    display: '"Bahnschrift", "Segoe UI Variable Display", "Arial Narrow", "Roboto Condensed", sans-serif',
    mono: '"Cascadia Mono", Consolas, monospace',
  },
};

const PATTERNS = new Set(["none", "grid", "dots", "noise", "waves", "scanlines", "aurora"]);
const FITS = new Set(["cover", "contain", "tile"]);

function patternLayers(pattern: string, accent: string, secondary: string, text: string, opacity: number): string[] {
  if (pattern === "none" || opacity <= 0) return [];
  const o = Math.max(0, Math.min(1, opacity));
  const ink = (alpha: number): string => withAlpha(text, alpha * o);
  const acc = (alpha: number): string => withAlpha(accent, alpha * o);
  const acc2 = (alpha: number): string => withAlpha(secondary, alpha * o);
  switch (pattern) {
    case "grid":
      return [
        `linear-gradient(${ink(0.1)} 1px, transparent 1px) center / 100% 30px repeat`,
        `linear-gradient(90deg, ${ink(0.1)} 1px, transparent 1px) center / 30px 100% repeat`,
      ];
    case "dots":
      return [`radial-gradient(${ink(0.22)} 1.1px, transparent 1.3px) 0 0 / 22px 22px repeat`];
    case "noise":
      return [
        `radial-gradient(${ink(0.16)} 0.6px, transparent 0.8px) 0 0 / 7px 7px repeat`,
        `radial-gradient(${acc(0.12)} 0.6px, transparent 0.8px) 3px 4px / 11px 11px repeat`,
      ];
    case "waves":
      return [
        `repeating-radial-gradient(ellipse at 50% 120%, transparent 0 46px, ${ink(0.1)} 46px 48px) center / 100% 100% no-repeat`,
        `repeating-radial-gradient(ellipse at 50% 120%, transparent 0 78px, ${acc(0.12)} 78px 80px) center / 100% 100% no-repeat`,
      ];
    case "scanlines":
      return [
        `repeating-linear-gradient(0deg, ${ink(0.18)} 0 1px, transparent 1px 3px) 0 0 / 100% 3px repeat`,
      ];
    case "aurora":
      return [
        `radial-gradient(ellipse 55% 45% at 16% 18%, ${acc(0.22)}, transparent 70%) center / 100% 100% no-repeat`,
        `radial-gradient(ellipse 50% 42% at 82% 28%, ${acc2(0.26)}, transparent 72%) center / 100% 100% no-repeat`,
        `radial-gradient(ellipse 46% 40% at 55% 88%, ${acc(0.14)}, transparent 74%) center / 100% 100% no-repeat`,
      ];
    default:
      return [];
  }
}

const CUSTOM_THEME_VARS = [
  "--font-sans",
  "--font-mono",
  "--font-display",
  "--bg",
  "--bg-sidebar",
  "--bg-elevated",
  "--bg-composer",
  "--bg-input",
  "--bg-bubble",
  "--bg-hover",
  "--bg-active",
  "--border",
  "--border-strong",
  "--text",
  "--text-secondary",
  "--text-muted",
  "--text-faint",
  "--primary",
  "--primary-ink",
  "--primary-hover",
  "--danger-solid",
  "--danger-solid-ink",
  "--focus",
  "--link",
  "--selection",
  "--ok-text",
  "--ok-bg",
  "--ok-border",
  "--warn-text",
  "--warn-bg",
  "--warn-border",
  "--danger-text",
  "--danger-bg",
  "--danger-border",
  "--info-text",
  "--info-bg",
  "--info-border",
  "--scroll-thumb",
  "--scroll-thumb-hover",
  "--backdrop",
  "--shadow-lg",
  "--shadow-md",
  "--shadow-composer",
  "--switch-knob",
  "--cursor-ring",
  "--cursor-ring-contrast",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
  "--radius-xl",
  "--theme-bg-backdrop",
  "--theme-bg-blur",
  "--theme-bg-filter",
  "--theme-panel-background",
  "--panel-shell-radius",
  "--panel-shell-radius-collapsed",
  "--surface",
  "--surface-top",
  "--surface-raise",
  "--surface-hover",
  "--surface-press",
  "--line",
  "--line-strong",
  "--shadow",
  "--scroll",
  "--ink",
  "--ink-muted",
  "--ink-dim",
  "--accent",
  "--accent-2",
  "--accent-soft",
  "--accent-line",
  "--info",
  "--info-soft",
  "--info-line",
  "--ok",
  "--ok-soft",
  "--ok-line",
  "--warn",
  "--warn-soft",
  "--warn-line",
  "--danger",
  "--danger-soft",
  "--danger-line",
  "--cta",
  "--cta-ink",
  "--cta-hover",
  "--stop-bg",
  "--stop-ink",
  "--toggle-off",
] as const;

export interface CustomThemeResult {
  base: "dark" | "light";
  vars: Record<string, string>;
  swatches: ThemeSwatches;
}

/** Normalizes the user config and derives every token used by both windows. */
export function buildCustomTheme(custom: CustomThemeLike | null | undefined): CustomThemeResult {
  const input = custom ?? {};
  const base: "dark" | "light" = input.base === "light" ? "light" : "dark";
  const isDark = base === "dark";
  const background = safeHex(input.background, FALLBACK_CUSTOM.background);
  const accent = safeHex(input.accent, FALLBACK_CUSTOM.accent);
  const backgroundAccent = safeHex(input.backgroundAccent, FALLBACK_CUSTOM.backgroundAccent);
  const gradientStrength = clampNumber(input.gradientStrength, 0, 100, FALLBACK_CUSTOM.gradientStrength);
  const pattern = typeof input.pattern === "string" && PATTERNS.has(input.pattern) ? input.pattern : FALLBACK_CUSTOM.pattern;
  const patternOpacity = clampNumber(input.patternOpacity, 0, 60, FALLBACK_CUSTOM.patternOpacity);
  const backgroundFit = typeof input.backgroundFit === "string" && FITS.has(input.backgroundFit) ? input.backgroundFit : FALLBACK_CUSTOM.backgroundFit;
  const backgroundBlur = clampNumber(input.backgroundBlur, 0, 24, FALLBACK_CUSTOM.backgroundBlur);
  const backgroundDim = clampNumber(input.backgroundDim, 0, 90, FALLBACK_CUSTOM.backgroundDim);
  const surfaceOpacity = clampNumber(input.surfaceOpacity, 40, 100, FALLBACK_CUSTOM.surfaceOpacity);
  const radius = clampNumber(input.radius, 0, 28, FALLBACK_CUSTOM.radius);
  const fontKey = typeof input.font === "string" && input.font in FONT_STACKS ? input.font : FALLBACK_CUSTOM.font;
  const glow = clampNumber(input.glow, 0, 100, FALLBACK_CUSTOM.glow);
  const shadow = clampNumber(input.shadow, 0, 100, FALLBACK_CUSTOM.shadow);
  const fonts = FONT_STACKS[fontKey] ?? FONT_STACKS.system!;

  const imageRaw = typeof input.backgroundImage === "string" ? input.backgroundImage.trim() : "";
  const image = imageRaw.length > 0 && imageRaw.length <= 2_500_000 && IMAGE_RE.test(imageRaw) ? imageRaw : "";

  const shadowMix = isDark ? "#000000" : "#ffffff";
  const text = isDark ? "#f3f5f9" : "#14161b";
  const textSecondary = mixHex(text, background, 0.76);
  const textMuted = mixHex(text, background, 0.52);
  const textFaint = mixHex(text, background, 0.36);
  const surfaceAlpha = surfaceOpacity / 100;

  const bgSidebar = withAlpha(mixHex(background, shadowMix, 0.86), surfaceAlpha);
  const bgElevated = withAlpha(mixHex(background, text, 0.94), Math.min(1, surfaceAlpha + 0.12));
  const bgComposer = withAlpha(mixHex(background, text, 0.92), Math.min(1, surfaceAlpha + 0.1));
  const bgInput = withAlpha(mixHex(background, text, 0.95), Math.min(1, surfaceAlpha + 0.14));
  const bgBubble = withAlpha(mixHex(background, accent, 0.9), Math.min(1, surfaceAlpha + 0.08));
  const hover = withAlpha(text, isDark ? 0.07 : 0.055);
  const active = withAlpha(text, isDark ? 0.12 : 0.1);
  const border = withAlpha(text, isDark ? 0.11 : 0.13);
  const borderStrong = withAlpha(text, isDark ? 0.22 : 0.26);

  const primary = accent;
  const primaryInk = readableInk(accent);
  const primaryHover = isDark ? mixHex(accent, "#ffffff", 0.85) : mixHex(accent, "#000000", 0.86);
  const focus = accent;
  const link = mixHex(accent, text, 0.6);
  const selection = withAlpha(accent, 0.34);

  const ok = isDark ? "#5fe3a1" : "#157f4b";
  const warn = isDark ? "#f5c05a" : "#a16207";
  const danger = isDark ? "#ff7b7b" : "#b91c1c";
  const info = isDark ? mixHex(accent, "#ffffff", 0.78) : mixHex(accent, "#000000", 0.82);

  const scrollThumb = withAlpha(text, isDark ? 0.2 : 0.22);
  const scrollThumbHover = withAlpha(text, isDark ? 0.32 : 0.34);
  const backdrop = isDark ? "rgba(0, 0, 0, 0.6)" : "rgba(10, 15, 25, 0.42)";

  const shadowK = shadow / 100;
  const glowK = glow / 100;
  const shadowRgb = isDark ? "0, 0, 0" : "15, 23, 42";
  const shadowStrong = (0.32 + 0.34 * shadowK).toFixed(2);
  const shadowSoft = (0.16 + 0.2 * shadowK).toFixed(2);
  const glowLayer = (scale: number): string =>
    glowK > 0.01
      ? `, 0 0 ${Math.round(40 * glowK * scale)}px ${withAlpha(accent, 0.16 + 0.26 * glowK)}`
      : "";
  const shadowLg = `0 ${Math.round(18 + 8 * shadowK)}px ${Math.round(44 + 28 * shadowK)}px rgba(${shadowRgb}, ${shadowStrong}), 0 4px ${Math.round(12 + 8 * shadowK)}px rgba(${shadowRgb}, ${shadowSoft})${glowLayer(1.2)}`;
  const shadowMd = `0 ${Math.round(10 + 6 * shadowK)}px ${Math.round(24 + 16 * shadowK)}px rgba(${shadowRgb}, ${shadowSoft})${glowLayer(0.9)}`;
  const shadowComposer = `0 2px ${Math.round(10 + 6 * shadowK)}px rgba(${shadowRgb}, ${shadowSoft})${glowLayer(0.65)}`;
  const panelShadow = `0 ${Math.round(14 + 6 * shadowK)}px ${Math.round(34 + 14 * shadowK)}px rgba(${shadowRgb}, ${shadowStrong}), 0 2px 8px rgba(${shadowRgb}, ${shadowSoft})${glowLayer(0.8)}, inset 0 1px 0 ${withAlpha(text, 0.08)}`;

  const r = Math.round(radius);
  const radiusSm = r === 0 ? 0 : Math.max(2, Math.round(r * 0.5));
  const radiusMd = r === 0 ? 0 : Math.max(4, Math.round(r * 0.85));
  const radiusLg = r;
  const radiusXl = Math.round(r * 1.55);

  // Background layers for the main window (applied to #app.app::before).
  const patternLayersList = patternLayers(pattern, accent, backgroundAccent, text, patternOpacity / 100);
  const glowLayers: string[] = [];
  if (gradientStrength > 0) {
    const g = gradientStrength / 100;
    glowLayers.push(
      `radial-gradient(ellipse 70% 55% at 12% 8%, ${withAlpha(backgroundAccent, 0.44 * g)}, transparent 70%) center / 100% 100% no-repeat`,
    );
    glowLayers.push(
      `radial-gradient(ellipse 62% 52% at 88% 92%, ${withAlpha(accent, 0.26 * g)}, transparent 72%) center / 100% 100% no-repeat`,
    );
  }
  const imageLayers: string[] = [];
  if (image) {
    const dimColor = withAlpha(background, backgroundDim / 100);
    imageLayers.push(`linear-gradient(${dimColor}, ${dimColor}) center / 100% 100% no-repeat`);
    const size = backgroundFit === "cover" ? "cover" : backgroundFit === "contain" ? "contain" : "auto";
    const repeat = backgroundFit === "tile" ? "repeat" : "no-repeat";
    imageLayers.push(`url("${image}") center / ${size} ${repeat}`);
  }
  const appLayers = [...patternLayersList, ...imageLayers, ...glowLayers, background];

  // Panel shell: tinted translucent surface over the same background layers.
  const panelTintTop = withAlpha(mixHex(background, text, 0.94), surfaceAlpha);
  const panelTint = withAlpha(mixHex(background, shadowMix, 0.88), surfaceAlpha);
  const panelLayers = [
    `linear-gradient(180deg, ${panelTintTop}, ${panelTint} 44px) center / 100% 100% no-repeat`,
    ...patternLayersList,
    ...imageLayers,
    ...glowLayers,
    background,
  ];

  // Panel token set (its own names, derived from the same palette).
  const panelSurface = mixHex(background, shadowMix, 0.86);
  const panelSurfaceTop = mixHex(background, text, 0.94);
  const panelSurfaceRaise = mixHex(background, text, 0.9);

  const vars: Record<string, string> = {
    "--font-sans": fonts.sans,
    "--font-mono": fonts.mono,
    "--font-display": fonts.display,

    "--bg": background,
    "--bg-sidebar": bgSidebar,
    "--bg-elevated": bgElevated,
    "--bg-composer": bgComposer,
    "--bg-input": bgInput,
    "--bg-bubble": bgBubble,
    "--bg-hover": hover,
    "--bg-active": active,
    "--border": border,
    "--border-strong": borderStrong,

    "--text": text,
    "--text-secondary": textSecondary,
    "--text-muted": textMuted,
    "--text-faint": textFaint,

    "--primary": primary,
    "--primary-ink": primaryInk,
    "--primary-hover": primaryHover,
    "--danger-solid": text,
    "--danger-solid-ink": background,
    "--focus": focus,
    "--link": link,
    "--selection": selection,

    "--ok-text": ok,
    "--ok-bg": withAlpha(ok, isDark ? 0.12 : 0.1),
    "--ok-border": withAlpha(ok, isDark ? 0.36 : 0.32),
    "--warn-text": warn,
    "--warn-bg": withAlpha(warn, isDark ? 0.12 : 0.1),
    "--warn-border": withAlpha(warn, isDark ? 0.36 : 0.32),
    "--danger-text": danger,
    "--danger-bg": withAlpha(danger, isDark ? 0.14 : 0.1),
    "--danger-border": withAlpha(danger, isDark ? 0.4 : 0.34),
    "--info-text": info,
    "--info-bg": withAlpha(info, isDark ? 0.12 : 0.1),
    "--info-border": withAlpha(info, isDark ? 0.34 : 0.28),

    "--scroll-thumb": scrollThumb,
    "--scroll-thumb-hover": scrollThumbHover,
    "--backdrop": backdrop,
    "--shadow-lg": shadowLg,
    "--shadow-md": shadowMd,
    "--shadow-composer": shadowComposer,
    "--switch-knob": mixHex(text, background, 0.55),

    "--cursor-ring": text,
    "--cursor-ring-contrast": isDark ? "rgba(0, 0, 0, 0.45)" : "rgba(255, 255, 255, 0.7)",

    "--radius-sm": `${radiusSm}px`,
    "--radius-md": `${radiusMd}px`,
    "--radius-lg": `${radiusLg}px`,
    "--radius-xl": `${radiusXl}px`,

    "--theme-bg-backdrop": appLayers.join(", "),
    "--theme-bg-blur": `${Math.round(backgroundBlur)}px`,
    "--theme-bg-filter": backgroundBlur > 0 ? `blur(${Math.round(backgroundBlur)}px)` : "none",
    "--theme-panel-background": panelLayers.join(", "),
    "--panel-shell-radius": `${r === 0 ? 0 : Math.round(r * 1.3)}px`,
    "--panel-shell-radius-collapsed": `${r}px`,

    "--surface": panelSurface,
    "--surface-top": panelSurfaceTop,
    "--surface-raise": panelSurfaceRaise,
    "--surface-hover": withAlpha(text, isDark ? 0.08 : 0.06),
    "--surface-press": withAlpha(text, isDark ? 0.15 : 0.12),
    "--line": withAlpha(text, isDark ? 0.16 : 0.18),
    "--line-strong": withAlpha(text, isDark ? 0.38 : 0.42),
    "--shadow": panelShadow,
    "--scroll": withAlpha(text, isDark ? 0.28 : 0.3),

    "--ink": text,
    "--ink-muted": textSecondary,
    "--ink-dim": textMuted,
    "--accent": accent,
    "--accent-2": mixHex(accent, text, 0.62),
    "--accent-soft": withAlpha(accent, 0.18),
    "--accent-line": withAlpha(accent, 0.52),

    "--info": info,
    "--info-soft": withAlpha(info, 0.12),
    "--info-line": withAlpha(info, 0.36),
    "--ok": ok,
    "--ok-soft": withAlpha(ok, 0.12),
    "--ok-line": withAlpha(ok, 0.38),
    "--warn": warn,
    "--warn-soft": withAlpha(warn, 0.12),
    "--warn-line": withAlpha(warn, 0.38),
    "--danger": danger,
    "--danger-soft": withAlpha(danger, 0.14),
    "--danger-line": withAlpha(danger, 0.42),

    "--cta": accent,
    "--cta-ink": primaryInk,
    "--cta-hover": primaryHover,
    "--stop-bg": text,
    "--stop-ink": background,
    "--toggle-off": withAlpha(text, 0.22),
  };

  const swatches: ThemeSwatches = {
    bg: background,
    surface: panelSurface,
    accent,
    accent2: backgroundAccent,
    text,
  };
  return { base, vars, swatches };
}

/** Swatches for the custom card preview, reflecting the saved custom design. */
export function customThemeSwatches(custom: CustomThemeLike | null | undefined): ThemeSwatches {
  return buildCustomTheme(custom).swatches;
}

/**
 * Applies a theme id (or the custom theme) to a document root. Removes any
 * previously applied custom properties before setting new ones so switching
 * back to a built-in theme never leaks custom values.
 */
export function applyThemeToDocument(
  root: HTMLElement,
  theme: string,
  custom: CustomThemeLike | null | undefined,
  prefersLight: boolean,
): void {
  for (const name of CUSTOM_THEME_VARS) root.style.removeProperty(name);
  const id = resolveThemeId(theme, prefersLight);
  root.dataset.theme = id;
  if (id === "custom") {
    const built = buildCustomTheme(custom);
    root.dataset.themeBase = built.base;
    const pattern = typeof custom?.pattern === "string" && PATTERNS.has(custom.pattern) ? custom.pattern : FALLBACK_CUSTOM.pattern;
    root.dataset.themePattern = pattern;
    for (const [name, value] of Object.entries(built.vars)) {
      root.style.setProperty(name, value);
    }
  } else {
    delete root.dataset.themeBase;
    delete root.dataset.themePattern;
  }
}
