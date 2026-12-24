import type { ConfigLevel } from "../../config/schema.ts";

export type { ConfigLevel };

// Pure config-UX rules shared by the renderer and the Node test runner. Keep
// this file free of DOM and Node APIs so it can run in both sandboxes.

export const CONFIG_LEVEL_ORDER: readonly ConfigLevel[] = ["basic", "advanced", "expert"];

export const CONFIG_LEVEL_LABELS: Record<ConfigLevel, string> = {
  basic: "Temel",
  advanced: "Gelişmiş",
  expert: "Uzman",
};

export const CONFIG_LEVEL_DESCRIPTIONS: Record<ConfigLevel, string> = {
  basic: "Günlük kullanım için gerekli ayarlar.",
  advanced: "Yakalama, görü, ağ, performans ve ayrıntılı sağlayıcı seçenekleri.",
  expert: "Eylem kuralları, protokol alanları ve geliştirici tanılaması.",
};

export function isConfigLevel(value: unknown): value is ConfigLevel {
  return value === "basic" || value === "advanced" || value === "expert";
}

export function levelRank(level: ConfigLevel): number {
  return CONFIG_LEVEL_ORDER.indexOf(level);
}

export function levelAtLeast(active: ConfigLevel, required: ConfigLevel): boolean {
  return levelRank(active) >= levelRank(required);
}

// Each tab stays visible in the sidebar so the surface is predictable; tabs
// above the active level render a calm gate with a one-click level upgrade.
export const TAB_MIN_LEVEL: Record<string, ConfigLevel> = {
  general: "basic",
  provider: "basic",
  capture: "advanced",
  vision: "advanced",
  voice: "basic",
  agent: "basic",
  safety: "basic",
  privacy: "basic",
  network: "advanced",
  integrations: "advanced",
  performance: "advanced",
  developer: "expert",
};

export function tabMinLevel(tabId: string): ConfigLevel {
  return TAB_MIN_LEVEL[tabId] ?? "expert";
}

const SEARCH_FOLD: Record<string, string> = {
  ı: "i",
  i̇: "i",
  ş: "s",
  ğ: "g",
  ü: "u",
  ö: "o",
  ç: "c",
};

// Folds Turkish casing and diacritics so "günlük", "GUNLUK" and "gunluk" find
// the same settings while keeping the rest of the search simple.
export function normalizeSearchText(value: string): string {
  return value
    .toLocaleLowerCase("tr")
    .replace(/[ıi̇şğüöç]/g, (char) => SEARCH_FOLD[char] ?? char)
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
}

export function searchTokens(query: string): string[] {
  return normalizeSearchText(query)
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

export function matchesSettingsQuery(text: string, query: string | readonly string[]): boolean {
  const tokens = typeof query === "string" ? searchTokens(query) : query;
  if (tokens.length === 0) return true;
  const haystack = normalizeSearchText(text);
  return tokens.every((token) => haystack.includes(token));
}
