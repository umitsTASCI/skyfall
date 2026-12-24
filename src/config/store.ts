import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  ConfigError,
  PROVIDER_PRESETS,
  createDefaultConfig,
  mergeConfig,
  parseConfig,
  type ProviderProfile,
  type ProviderTransport,
  type SkyfallConfig,
} from "./schema.ts";

export function defaultConfigPath(): string {
  if (process.env.SKYFALL_CONFIG_DIR) {
    return join(process.env.SKYFALL_CONFIG_DIR, "config.json");
  }
  const base = process.env.LOCALAPPDATA ?? join(homedir(), ".skyfall");
  return join(base, "Skyfall", "config.json");
}

const TRANSPORTS: readonly ProviderTransport[] = ["direct", "auto", "gateway"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultTransportFor(preset: string): ProviderTransport {
  if (Object.hasOwn(PROVIDER_PRESETS, preset)) {
    return PROVIDER_PRESETS[preset as keyof typeof PROVIDER_PRESETS].transport;
  }
  return preset === "opencode-zen" ? "auto" : "direct";
}

// Config files written before transport/gateway support (or by hand) may miss
// profile fields that the strict schema now requires. Fill only missing
// fields from the preset defaults so existing profiles, keys in the vault,
// consent records and custom URLs/models are preserved instead of rejecting
// the whole config and falling back to defaults.
function normalizeRawConfig(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const next = structuredClone(raw);
  const providers = next.providers;
  // Older configs may lack entire sections (mouse, memory, newer voice
  // fields, even providers). coerceConfig fills those from defaults after this
  // pass; here we only repair the per-profile records that mergeConfig cannot
  // fill because profiles are keyed by user-defined ids.
  if (!isRecord(providers) || !isRecord(providers.profiles)) return next;
  for (const [id, value] of Object.entries(providers.profiles)) {
    if (!isRecord(value)) continue;
    const preset =
      typeof value.preset === "string" && value.preset.trim().length > 0
        ? value.preset
        : id;
    value.preset = preset;
    const presetDef = Object.hasOwn(PROVIDER_PRESETS, preset)
      ? PROVIDER_PRESETS[preset as keyof typeof PROVIDER_PRESETS]
      : null;
    const fallback: Partial<ProviderProfile> = presetDef
      ? { ...presetDef }
      : {
          transport: defaultTransportFor(preset),
          baseUrl: "",
          model: "",
          local: false,
          vision: false,
          consentToSendFrames: false,
          maxTokens: 1024,
          temperature: 0.2,
        };
    for (const [key, fallbackValue] of Object.entries(fallback)) {
      if (!(key in value) || value[key] === undefined) value[key] = fallbackValue;
    }
    if (!("transport" in value) || value.transport === undefined) {
      value.transport = defaultTransportFor(preset);
    } else if (
      typeof value.transport === "string" &&
      !TRANSPORTS.includes(value.transport as ProviderTransport) &&
      presetDef
    ) {
      // Legacy/unknown values fall back to the preset transport instead of
      // locking the user out of the whole config.
      value.transport = presetDef.transport;
    }
  }
  return next;
}

// Accepts config-shaped JSON from disk or an imported backup, fills fields
// introduced after it was written from defaults, then applies strict schema
// validation (including the privacy and secure-field hard locks).
export function coerceConfig(raw: unknown): SkyfallConfig {
  return mergeConfig(createDefaultConfig(), normalizeRawConfig(raw));
}

export function loadConfig(path = defaultConfigPath()): SkyfallConfig {
  if (!existsSync(path)) return createDefaultConfig();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError([
      `config.json: could not parse JSON (${error instanceof Error ? error.message : "unknown error"})`,
    ]);
  }
  return coerceConfig(raw);
}

export function saveConfig(config: SkyfallConfig, path = defaultConfigPath()): void {
  const validated = parseConfig(config);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(validated, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, path);
}

export function updateConfig(patch: unknown, path = defaultConfigPath()): SkyfallConfig {
  const next = mergeConfig(loadConfig(path), patch);
  saveConfig(next, path);
  return next;
}
