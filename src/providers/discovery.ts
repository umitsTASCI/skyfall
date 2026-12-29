import {
  findOpenCodeBinary,
  runOpenCodeCli,
  type OpenCodeCommandResult,
  type OpenCodeRunner,
} from "./opencode-cli.ts";

export { findOpenCodeBinary };

// Provider discovery is read-only against the locally installed OpenCode CLI.
// It never reads or returns credentials: only provider ids, image-capable
// models and public endpoint metadata are collected. Every model in the
// catalog is filtered by its declared image input capability before it can be
// selected by the desktop UI.

export interface DiscoveredModel {
  id: string;
  name: string;
  free: boolean;
  /** True when the catalog explicitly declares image input support. */
  vision?: boolean;
}

export interface DiscoveredProvider {
  id: string;
  name: string;
  baseUrl: string;
  local: boolean;
  /** Gateway-only providers have no direct HTTP endpoint we can call safely. */
  gatewayOnly: boolean;
  /** Loopback server reachability: true/false when probed, null when unknown. */
  online: boolean | null;
  totalModels: number;
  // Only image-input-capable models are ever included here.
  models: DiscoveredModel[];
  /** Set on synthetic entries merged from a custom profile's fetched live list. */
  profileId?: string;
}

export interface ProviderCatalog {
  generatedAt: number;
  source: "opencode";
  providers: DiscoveredProvider[];
  error?: string;
}

export type DiscoveryCommandResult = OpenCodeCommandResult;
export type DiscoveryRunner = OpenCodeRunner;

export interface DiscoveryOptions {
  binary?: string;
  timeoutMs?: number;
  runner?: DiscoveryRunner;
  now?: () => number;
}

export interface LoopbackProbeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  bonsai: "Bonsai (yerel)",
  "cloudflare-workers-ai": "Cloudflare Workers AI",
  deepseek: "DeepSeek",
  "free-api": "Free API (yerel)",
  google: "Google Gemini",
  groq: "Groq",
  huggingface: "Hugging Face",
  nvidia: "NVIDIA",
  ollama: "Ollama (yerel)",
  openai: "OpenAI",
  opencode: "OpenCode API",
  openrouter: "OpenRouter",
  orcarouter: "OrcaRouter",
  pollinations: "Pollinations",
};

const FALLBACK_BASE_URLS: Record<string, string> = {
  "cloudflare-workers-ai": "https://api.cloudflare.com/client/v4",
};

const DEFAULT_DISCOVERY_TIMEOUT_MS = 15000;
const DEFAULT_LOOPBACK_TIMEOUT_MS = 800;

export function emptyCatalog(now: () => number = () => Date.now()): ProviderCatalog {
  return { generatedAt: now(), source: "opencode", providers: [] };
}

function isImageInput(input: unknown): boolean {
  if (!Array.isArray(input)) return false;
  return input.some(
    (item) =>
      typeof item === "string" &&
      (item.toLowerCase() === "image" || item.toLowerCase().startsWith("image/")),
  );
}

// Only an explicit all-zero price table marks a model as free. Missing or
// empty cost metadata is unknown (neither free nor confirmed paid).
function isFreeCost(cost: unknown): boolean {
  if (!Array.isArray(cost) || cost.length === 0) return false;
  for (const tier of cost) {
    if (typeof tier !== "object" || tier === null) return false;
    const entry = tier as { input?: unknown; output?: unknown };
    const numbers = [entry.input, entry.output].filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value),
    );
    if (numbers.length === 0) return false;
    if (numbers.some((value) => value > 0)) return false;
  }
  return true;
}

function endpointFromBase(rawBase: unknown, providerId: string): string | null {
  const candidate =
    typeof rawBase === "string" && rawBase.trim().length > 0
      ? rawBase.trim()
      : FALLBACK_BASE_URLS[providerId];
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return candidate.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function isLoopbackUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

interface RawModel {
  id?: unknown;
  modelID?: unknown;
  providerID?: unknown;
  name?: unknown;
  type?: unknown;
  enabled?: unknown;
  capabilities?: { input?: unknown };
  settings?: { baseURL?: unknown };
  cost?: unknown;
}

interface RawProvider {
  id?: unknown;
  name?: unknown;
  settings?: { baseURL?: unknown };
}

interface ParsedCatalog {
  providers: DiscoveredProvider[];
}

interface ProviderAccumulator {
  id: string;
  apiName: string | null;
  baseUrl: string | null;
  totalModels: number;
  models: Map<string, DiscoveredModel>;
}

function accumulatorsFromProviders(
  providersPayload: unknown,
  providers: Map<string, ProviderAccumulator>,
): void {
  if (typeof providersPayload !== "object" || providersPayload === null) return;
  const data = (providersPayload as { data?: unknown }).data;
  if (!Array.isArray(data)) return;
  for (const raw of data) {
    if (typeof raw !== "object" || raw === null) continue;
    const provider = raw as RawProvider;
    const id = typeof provider.id === "string" ? provider.id.trim() : "";
    if (!id) continue;
    const apiName =
      typeof provider.name === "string" && provider.name.trim().length > 0
        ? provider.name.trim()
        : null;
    const endpoint = endpointFromBase(provider.settings?.baseURL, id);
    const existing = providers.get(id);
    if (existing) {
      if (!existing.apiName && apiName) existing.apiName = apiName;
      if (!existing.baseUrl && endpoint) existing.baseUrl = endpoint;
      continue;
    }
    providers.set(id, {
      id,
      apiName,
      baseUrl: endpoint,
      totalModels: 0,
      models: new Map(),
    });
  }
}

export function parseOpenCodeModels(
  payload: unknown,
  providersPayload?: unknown,
): ParsedCatalog | null {
  if (typeof payload !== "object" || payload === null) return null;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;

  const providers = new Map<string, ProviderAccumulator>();
  accumulatorsFromProviders(providersPayload, providers);

  for (const raw of data) {
    if (typeof raw !== "object" || raw === null) continue;
    const model = raw as RawModel;
    const providerId = typeof model.providerID === "string" ? model.providerID.trim() : "";
    if (!providerId) continue;
    if (model.enabled === false) continue;
    if (typeof model.type === "string" && model.type !== "chat") continue;
    let provider = providers.get(providerId);
    if (!provider) {
      provider = {
        id: providerId,
        apiName: null,
        baseUrl: null,
        totalModels: 0,
        models: new Map(),
      };
      providers.set(providerId, provider);
    }
    provider.totalModels += 1;
    const rawBase = model.settings?.baseURL;
    const endpoint = endpointFromBase(rawBase, providerId);
    if (!provider.baseUrl && endpoint) provider.baseUrl = endpoint;
    const vision = isImageInput(model.capabilities?.input);
    const modelIdRaw = typeof model.modelID === "string" ? model.modelID : model.id;
    const modelId = typeof modelIdRaw === "string" ? modelIdRaw.trim() : "";
    if (!modelId) continue;
    const name =
      typeof model.name === "string" && model.name.trim().length > 0
        ? model.name.trim()
        : modelId;
    const free = isFreeCost(model.cost);
    const existing = provider.models.get(modelId);
    if (!existing || (vision && existing.vision === false) || (free && !existing.free && existing.vision === vision)) {
      provider.models.set(modelId, { id: modelId, name, free, vision });
    }
  }

  const result: DiscoveredProvider[] = [];
  for (const provider of providers.values()) {
    const baseUrl = provider.baseUrl ?? FALLBACK_BASE_URLS[provider.id] ?? "";
    const local = baseUrl ? isLoopbackUrl(baseUrl) : false;
    const models = [...provider.models.values()].sort((a, b) => {
      const aVis = a.vision !== false;
      const bVis = b.vision !== false;
      if (aVis !== bVis) return aVis ? -1 : 1;
      if (a.free !== b.free) return a.free ? -1 : 1;
      return a.name.localeCompare(b.name, "tr");
    });
    result.push({
      id: provider.id,
      name: PROVIDER_NAMES[provider.id] ?? provider.apiName ?? provider.id,
      baseUrl,
      local,
      gatewayOnly: !baseUrl,
      online: null,
      totalModels: provider.totalModels,
      models,
    });
  }
  // Providers with image-capable models come first, then alphabetical. A
  // detected provider without any image-capable model is still listed so the
  // UI can flag and disable it instead of hiding it.
  result.sort((a, b) => {
    const aHas = a.models.length > 0 ? 0 : 1;
    const bHas = b.models.length > 0 ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    if (a.id === "opencode") return -1;
    if (b.id === "opencode") return 1;
    return a.name.localeCompare(b.name, "tr");
  });
  return { providers: result };
}

function discoveryError(
  generatedAt: number,
  error: string,
  now: () => number,
): ProviderCatalog {
  return { generatedAt, source: "opencode", providers: [], error };
}

function parseJsonOutput(result: OpenCodeCommandResult): unknown | null {
  try {
    return JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim());
  } catch {
    return null;
  }
}

export async function discoverProviders(options: DiscoveryOptions = {}): Promise<ProviderCatalog> {
  const now = options.now ?? (() => Date.now());
  const generatedAt = now();
  const binary = options.binary !== undefined ? options.binary : findOpenCodeBinary();
  if (!binary) {
    return discoveryError(
      generatedAt,
      "OpenCode CLI bulunamadı; sağlayıcılar OpenCode kurulumundan otomatik alınamadı.",
      now,
    );
  }
  const runner = options.runner ?? runOpenCodeCli;
  const timeoutMs = Math.max(1000, options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS);

  const [providersSettled, modelsSettled] = await Promise.allSettled([
    runner(binary, ["api", "GET", "/api/provider"], { timeoutMs }),
    runner(binary, ["api", "GET", "/api/model"], { timeoutMs }),
  ]);

  if (modelsSettled.status === "rejected") {
    return discoveryError(
      generatedAt,
      `OpenCode model kataloğu okunamadı: ${
        modelsSettled.reason instanceof Error ? modelsSettled.reason.message : "bilinmeyen hata"
      }`,
      now,
    );
  }
  const modelsResult = modelsSettled.value;
  if (modelsResult.exitCode !== 0) {
    return discoveryError(
      generatedAt,
      modelsResult.exitCode === null
        ? "OpenCode model kataloğu zaman aşımına uğradı."
        : `OpenCode model kataloğu okunamadı (çıkış kodu ${modelsResult.exitCode}).`,
      now,
    );
  }
  const modelsPayload = parseJsonOutput(modelsResult);
  if (modelsPayload === null) {
    return discoveryError(
      generatedAt,
      "OpenCode model kataloğu geçersiz JSON döndürdü.",
      now,
    );
  }

  let providersPayload: unknown = null;
  if (providersSettled.status === "fulfilled" && providersSettled.value.exitCode === 0) {
    providersPayload = parseJsonOutput(providersSettled.value);
  }

  const parsed = parseOpenCodeModels(modelsPayload, providersPayload);
  if (!parsed) {
    return discoveryError(
      generatedAt,
      "OpenCode model kataloğu beklenen biçimde değil.",
      now,
    );
  }
  return {
    generatedAt: now(),
    source: "opencode",
    providers: parsed.providers,
  };
}

// Lightweight reachability check for local (loopback) providers only. Remote
// providers are never contacted by discovery. Any HTTP response counts as
// online; a network error or timeout marks the local server offline.
export async function probeLoopbackProviders(
  catalog: ProviderCatalog,
  options: LoopbackProbeOptions = {},
): Promise<ProviderCatalog> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_LOOPBACK_TIMEOUT_MS);
  const providers = await Promise.all(
    catalog.providers.map(async (provider): Promise<DiscoveredProvider> => {
      if (!provider.local || !provider.baseUrl) return provider;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const response = await fetchImpl(`${provider.baseUrl.replace(/\/+$/, "")}/models`, {
          method: "GET",
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
        try {
          await response.body?.cancel();
        } catch {
          // Body cleanup is best effort.
        }
        return { ...provider, online: true };
      } catch {
        return { ...provider, online: false };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return { ...catalog, providers };
}
