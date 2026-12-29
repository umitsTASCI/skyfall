import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  CLIENT_IDENTITY_CHOICES,
  ConfigError,
  GEMINI_ALLOWED_HOST,
  PROVIDER_PRESETS,
  REASONING_EFFORTS,
  createDefaultConfig,
  geminiOpenAIBaseUrl,
  mergeConfig,
  parseConfig,
  type ProviderProfile,
  type ProviderTransport,
  type ReasoningEffort,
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

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".localhost")
  );
}

// Config files written before transport/gateway support (or by hand) may miss
// profile fields that the strict schema now requires. Fill only missing
// fields from the preset defaults so existing profiles, keys in the vault,
// consent records and custom URLs/models are preserved instead of rejecting
// the whole config and falling back to defaults.
function normalizeRawConfig(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const next = structuredClone(raw);
  // Old builds capped tasks at 25 turns/120 steps (12/80 before that). Treat
  // exactly those legacy default pairs as unlimited now; explicit custom caps
  // are preserved.
  const agent = next.agent;
  if (isRecord(agent)) {
    // Decision-making belongs to the model; drop the removed reflex toggle
    // from older config files so strict validation still accepts them.
    delete agent.reflexEnabled;
    const legacyDefaultPair =
      (agent.maxTurns === 25 && agent.maxStepsPerTask === 120) ||
      (agent.maxTurns === 12 && agent.maxStepsPerTask === 80);
    if (legacyDefaultPair) {
      agent.maxTurns = 0;
      agent.maxStepsPerTask = 0;
    }
  }
  const providers = next.providers;
  // Older configs may lack entire sections (mouse, memory, newer voice
  // fields, even providers). coerceConfig fills those from defaults after this
  // pass; here we only repair the per-profile records that mergeConfig cannot
  // fill because profiles are keyed by user-defined ids.
  if (!isRecord(providers) || !isRecord(providers.profiles)) return next;
  let ensureGeminiHost = false;
  const customHosts: string[] = [];
  for (const [id, value] of Object.entries(providers.profiles)) {
    if (!isRecord(value)) continue;
    const isGoogleProfile = id === "google" || value.preset === "google";
    const googleGatewayLegacy =
      isGoogleProfile &&
      value.transport === "gateway" &&
      typeof value.baseUrl === "string" &&
      value.baseUrl.trim().length > 0 &&
      geminiOpenAIBaseUrl(value.baseUrl) !== value.baseUrl.trim().replace(/\/+$/, "");
    const preset =
      typeof value.preset === "string" && value.preset.trim().length > 0
        ? value.preset
        : id;
    value.preset = preset;
    const presetDef = Object.hasOwn(PROVIDER_PRESETS, preset)
      ? PROVIDER_PRESETS[preset as keyof typeof PROVIDER_PRESETS]
      : null;
    const fallback: Partial<ProviderProfile> = presetDef
      ? { consentToSendFrames: false, ...presetDef }
      : {
          transport: defaultTransportFor(preset),
          baseUrl: "",
          model: "",
          local: false,
          vision: false,
          consentToSendFrames: false,
          maxTokens: 4096,
          temperature: 0.2,
          reasoningEffort: "auto",
        };
    for (const [key, fallbackValue] of Object.entries(fallback)) {
      if (!(key in value) || value[key] === undefined) value[key] = fallbackValue;
    }
    if (
      !("reasoningEffort" in value) ||
      typeof value.reasoningEffort !== "string" ||
      !REASONING_EFFORTS.includes(value.reasoningEffort as ReasoningEffort)
    ) {
      value.reasoningEffort = "auto";
    }
    // clientIdentity is optional; drop unknown/empty values so old or hand-edited
    // configs never fail validation over this preference.
    if ("clientIdentity" in value) {
      const identityChoice = typeof value.clientIdentity === "string" ? value.clientIdentity.trim() : "";
      if (identityChoice && (CLIENT_IDENTITY_CHOICES as readonly string[]).includes(identityChoice)) {
        value.clientIdentity = identityChoice;
      } else {
        delete value.clientIdentity;
      }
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
    // Old Skyfall builds forced Google through OpenCode's gateway and stored
    // the native REST URL (/v1beta). Gemini now talks directly to Google's
    // OpenAI-compatible endpoint (/v1beta/openai); migrate that auto-created
    // profile while keeping its chosen model and consent records. A gateway
    // explicitly chosen later on the new base URL is left untouched.
    if (isGoogleProfile && typeof value.baseUrl === "string") {
      const normalized = geminiOpenAIBaseUrl(value.baseUrl);
      if (googleGatewayLegacy) {
        value.transport = "direct";
      }
      value.baseUrl = normalized;
      // Any direct/auto Google profile that talks to Google's own host needs
      // that host on the allowlist; this also covers configs written before
      // the Gemini host was a built-in default. Gateway profiles never make
      // direct requests from Skyfall, so their allowlist stays untouched.
      if (value.transport !== "gateway") {
        try {
          if (new URL(normalized).hostname.toLowerCase() === GEMINI_ALLOWED_HOST) {
            ensureGeminiHost = true;
          }
        } catch {
          // Invalid URLs are reported by config validation.
        }
      }
    }
    // Migrate legacy broken DeepSeek default model (`deepseek-flash` does not
    // exist on api.deepseek.com and DeepSeek chat is text-only).
    if ((id === "deepseek" || preset === "deepseek") && value.model === "deepseek-flash") {
      value.model = "deepseek-chat";
      value.vision = false;
    }
    // Migrate legacy Anthropic gateway profile onto direct HTTP when it points
    // at Anthropic's real API endpoint and predates explicit apiFormat.
    if (
      (id === "anthropic" || preset === "anthropic") &&
      value.transport === "gateway" &&
      value.apiFormat === undefined &&
      typeof value.baseUrl === "string" &&
      /api\.anthropic\.com/i.test(value.baseUrl)
    ) {
      value.transport = "direct";
      value.apiFormat = "anthropic";
    }
    // A stale local:true flag on a remote endpoint is misleading in the UI and
    // config exports. Loopback truth is preserved; only remote URLs are cleared.
    if (value.local === true && typeof value.baseUrl === "string" && value.baseUrl.trim()) {
      try {
        const endpointUrl = new URL(value.baseUrl.trim());
        if (
          (endpointUrl.protocol === "http:" || endpointUrl.protocol === "https:") &&
          !isLoopbackHostname(endpointUrl.hostname)
        ) {
          value.local = false;
        }
      } catch {
        // Invalid URLs are reported by config validation / policy blockers.
      }
    }
    // User-added custom base-URL profiles stay reachable under the network
    // allowlist even when their host was not written into allowedHosts.
    if (preset === "custom" && typeof value.baseUrl === "string") {
      try {
        const customUrl = new URL(value.baseUrl.trim());
        if (customUrl.protocol === "http:" || customUrl.protocol === "https:") {
          customHosts.push(customUrl.hostname.toLowerCase().replace(/^\[|\]$/g, ""));
        }
      } catch {
        // Invalid URLs are reported by config validation / policy blockers.
      }
    }
  }
  if (ensureGeminiHost && isRecord(next.network)) {
    const hosts = next.network.allowedHosts;
    if (Array.isArray(hosts)) {
      const allowed = hosts.some((entry) => {
        if (typeof entry !== "string") return false;
        const clean = entry.trim().toLowerCase().replace(/^\[|\]$/g, "");
        return (
          clean.length > 0 &&
          (GEMINI_ALLOWED_HOST === clean || GEMINI_ALLOWED_HOST.endsWith(`.${clean}`))
        );
      });
      if (!allowed) hosts.push(GEMINI_ALLOWED_HOST);
    }
  }
  if (customHosts.length > 0) {
    const network = next.network;
    if (isRecord(network) && Array.isArray(network.allowedHosts)) {
      const hosts = network.allowedHosts;
      for (const hostname of customHosts) {
        if (!hostname) continue;
        const allowed = hosts.some((entry) => {
          if (typeof entry !== "string") return false;
          const clean = entry.trim().toLowerCase().replace(/^\[|\]$/g, "");
          return clean.length > 0 && (hostname === clean || hostname.endsWith(`.${clean}`));
        });
        if (!allowed) hosts.push(hostname);
      }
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
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(temp, "w", 0o600);
    writeSync(fd, payload, null, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (existsSync(path)) {
      try {
        copyFileSync(path, `${path}.bak`);
      } catch {
        // Best-effort rolling backup; never fail a valid save.
      }
    }
    renameSync(temp, path);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error during rollback.
      }
    }
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      // Ignore temp cleanup error.
    }
    throw error;
  }
}

export function recoverConfigFromBackup(path = defaultConfigPath()): SkyfallConfig | null {
  const backupPath = `${path}.bak`;
  if (!existsSync(backupPath)) return null;
  try {
    return loadConfig(backupPath);
  } catch {
    return null;
  }
}

export function updateConfig(patch: unknown, path = defaultConfigPath()): SkyfallConfig {
  const next = mergeConfig(loadConfig(path), patch);
  saveConfig(next, path);
  return next;
}
