import type { ProviderProfile } from "../config/schema.ts";
import {
  candidateOpenAIModelsUrls,
  describeNetworkError,
  isAnthropicCompatible,
  isAzureOpenAIUrl,
} from "./http.ts";
import { anthropicModelsUrl } from "./anthropic.ts";
import {
  mergeIdentityHeaders,
  resolveClientIdentity,
  type ClientIdentitySession,
} from "./client-identity.ts";

export interface FetchedModel {
  id: string;
  name: string;
  free: boolean;
  /** True when the model is known or likely to accept image input. */
  vision: boolean;
  /** True when the provider API explicitly declared image input support. */
  visionVerified: boolean;
  /** True for native audio/video live models (Gemini Live / OpenAI Realtime). */
  liveAudio?: boolean;
}

export interface FetchModelsResult {
  ok: boolean;
  models: FetchedModel[];
  error?: string;
}

export interface FetchModelsOptions {
  providerId: string;
  profile: ProviderProfile;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const EXCLUDE_NON_CHAT =
  /(embed|rerank|whisper|tts|dall-?e|imagen|moderation|audio-only|transcribe|babbage|davinci|aqa|text-bison|text-search|text-similarity|code-search|guard|reward|classifier|ocr-only)/i;

const VISION_NAME_MATCH =
  /(gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-4-vision|gpt-5|gpt-6|chatgpt-4o|^o1(?:-|$)|^o3(?:-|$)|^o4(?:-|$)|\/o1(?:-|$)|\/o3(?:-|$)|\/o4(?:-|$)|claude-3|claude-4|claude-5|claude-(?:sonnet|opus|haiku|fable)|gemini-(?:1\.5|2|3|4|flash|pro|live|exp|ultra)|gemma-?(?:3|4)|qwen[0-9.]*-?vl|qwen.*vl|qvq|llama-?3\.2.*vision|llama-?4|pixtral|mistral-small-3|nemotron.*vl|vila|phi-3\.5-vision|phi-4-multimodal|internvl|minicpm-?[ov]|glm-4\.?5?v|glm-5|kimi-vl|kimi-k2\.5|deepseek-vl|deepseek-v4|llava|bakllava|moondream|molmo|aria|idefics|paligemma|florence|vision|multimodal|-vl(?:-|$|\/))/i;

const LIVE_AUDIO_MATCH = /(gemini.*live|gpt-realtime|realtime-preview)/i;

function isZeroPrice(value: unknown): boolean {
  if (value === 0 || value === "0" || value === "0.0") return true;
  if (typeof value === "string" && /^\s*0(?:\.0+)?\s*$/.test(value)) return true;
  return false;
}

function redactKey(text: string, apiKey: string | undefined): string {
  if (!apiKey) return text;
  return text.split(apiKey).join("[redacted]");
}

function explicitImageCapability(raw: Record<string, unknown>): boolean | null {
  const arch = raw.architecture as Record<string, unknown> | undefined;
  if (arch) {
    if (Array.isArray(arch.input_modalities)) {
      return arch.input_modalities.some(
        (item) => typeof item === "string" && item.toLowerCase().includes("image"),
      );
    }
    if (typeof arch.modality === "string") {
      const lhs = arch.modality.split("->")[0] ?? arch.modality;
      return lhs.toLowerCase().includes("image");
    }
  }
  const caps = raw.capabilities as Record<string, unknown> | undefined;
  if (caps && Array.isArray(caps.input)) {
    return caps.input.some(
      (item) => typeof item === "string" && item.toLowerCase().includes("image"),
    );
  }
  if (typeof raw.vision === "boolean") return raw.vision;
  if (typeof raw.supports_vision === "boolean") return raw.supports_vision;
  if (Array.isArray(raw.input_modalities)) {
    return raw.input_modalities.some(
      (item) => typeof item === "string" && item.toLowerCase().includes("image"),
    );
  }
  return null;
}

function sortModels(models: FetchedModel[]): FetchedModel[] {
  return [...models].sort((a, b) => {
    if (a.visionVerified !== b.visionVerified) return a.visionVerified ? -1 : 1;
    if (a.vision !== b.vision) return a.vision ? -1 : 1;
    if (a.free !== b.free) return a.free ? -1 : 1;
    return a.name.localeCompare(b.name, "tr");
  });
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  apiKey: string | undefined,
): Promise<{ ok: boolean; status: number; json: unknown; errorText?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
      signal: controller.signal,
    });
    if (!response.ok) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 300);
      } catch {
        detail = "";
      }
      return {
        ok: false,
        status: response.status,
        json: null,
        errorText: redactKey(detail, apiKey),
      };
    }
    const json = (await response.json()) as unknown;
    return { ok: true, status: response.status, json };
  } finally {
    clearTimeout(timer);
  }
}

function isGoogleEndpoint(providerId: string, profile: ProviderProfile): boolean {
  if (providerId === "google" || profile.preset === "google") return true;
  try {
    return new URL(profile.baseUrl).hostname.toLowerCase() === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

function isAnthropicEndpoint(providerId: string, profile: ProviderProfile): boolean {
  return isAnthropicCompatible({
    id: providerId,
    preset: profile.preset,
    baseUrl: profile.baseUrl,
    apiFormat: profile.apiFormat,
  });
}

function identityForProfile(
  providerId: string,
  profile: ProviderProfile,
  model: string,
): ClientIdentitySession | null {
  return resolveClientIdentity({
    providerId,
    preset: profile.preset,
    baseUrl: profile.baseUrl,
    apiFormat: profile.apiFormat,
    model,
    override: profile.clientIdentity,
  });
}

function modelHeadersFor(
  providerId: string,
  profile: ProviderProfile,
  apiKey: string | undefined,
): Record<string, string> {
  const baseUrl = profile.baseUrl;
  const identity = identityForProfile(providerId, profile, profile.model);
  const headers: Record<string, string> = {
    ...(identity ? identity.headers({ model: profile.model }) : {}),
  };
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) {
      if (!("HTTP-Referer" in headers)) headers["HTTP-Referer"] = "https://github.com/skyfall";
      if (!("X-Title" in headers)) headers["X-Title"] = "Skyfall";
    }
  } catch {
    // Invalid URLs surface from fetch.
  }
  const effectiveKey = identity ? identity.resolveApiKey(apiKey, profile.model) : apiKey;
  if (effectiveKey) {
    headers.authorization = `Bearer ${effectiveKey}`;
    if (isAzureOpenAIUrl(baseUrl)) headers["api-key"] = effectiveKey;
  }
  return headers;
}

function isOllamaEndpoint(providerId: string, profile: ProviderProfile): boolean {
  if (providerId === "ollama" || profile.preset === "ollama") return true;
  return /:11434(?:\/|$)/.test(profile.baseUrl);
}

export async function fetchProviderModels(options: FetchModelsOptions): Promise<FetchModelsResult> {
  const { providerId, profile, apiKey } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1500, options.timeoutMs ?? 12000);
  const baseUrl = profile.baseUrl.trim();
  if (!baseUrl) {
    return { ok: false, models: [], error: "Sağlayıcı base URL adresi boş." };
  }

  try {
    // 1. Ollama local tags + /api/show capability inspection
    if (isOllamaEndpoint(providerId, profile)) {
      const origin = new URL(baseUrl).origin;
      const tagsRes = await fetchJsonWithTimeout(fetchImpl, `${origin}/api/tags`, {}, timeoutMs, apiKey);
      if (!tagsRes.ok) {
        return {
          ok: false,
          models: [],
          error: `Ollama yanıt vermedi (HTTP ${tagsRes.status}). Ollama çalışıyor mu?`,
        };
      }
      const list = Array.isArray((tagsRes.json as { models?: unknown })?.models)
        ? ((tagsRes.json as { models: Array<{ name?: unknown; model?: unknown }> }).models)
        : [];
      const candidates = list
        .map((item) => (typeof item.name === "string" ? item.name : typeof item.model === "string" ? item.model : ""))
        .filter(Boolean)
        .slice(0, 24);
      const checked = await Promise.all(
        candidates.map(async (name): Promise<FetchedModel | null> => {
          if (EXCLUDE_NON_CHAT.test(name)) return null;
          let verified = false;
          let isVision = VISION_NAME_MATCH.test(name);
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), Math.min(2500, timeoutMs));
            timer.unref?.();
            try {
              const showRes = await fetchImpl(`${origin}/api/show`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ model: name }),
                signal: controller.signal,
              });
              if (showRes.ok) {
                const body = (await showRes.json()) as { capabilities?: unknown };
                if (Array.isArray(body.capabilities)) {
                  const hasVision = body.capabilities.some(
                    (c) => typeof c === "string" && c.toLowerCase() === "vision",
                  );
                  if (hasVision) {
                    verified = true;
                    isVision = true;
                  } else {
                    isVision = false;
                  }
                }
              }
            } finally {
              clearTimeout(timer);
            }
          } catch {
            // Keep heuristic fallback if /api/show is unavailable.
          }
          return { id: name, name, free: true, vision: isVision, visionVerified: verified };
        }),
      );
      return { ok: true, models: sortModels(checked.filter((m): m is FetchedModel => m !== null)) };
    }

    // 2. Google Gemini native /v1beta/models listing (accurate generateContent check)
    if (isGoogleEndpoint(providerId, profile)) {
      if (!apiKey) {
        return { ok: false, models: [], error: "Google modellerini çekmek için API anahtarı gerekli." };
      }
      const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${encodeURIComponent(apiKey)}`;
      const googleIdentity = identityForProfile(providerId, profile, profile.model);
      const googleHeaders: Record<string, string> = {
        ...(googleIdentity ? googleIdentity.headers({ model: profile.model }) : {}),
      };
      const res = await fetchJsonWithTimeout(fetchImpl, url, googleHeaders, timeoutMs, apiKey);
      if (!res.ok) {
        return {
          ok: false,
          models: [],
          error:
            res.status === 401 || res.status === 403
              ? "Google API anahtarı geçersiz veya yetkisiz."
              : `Google model listesi alınamadı (HTTP ${res.status}).`,
        };
      }
      const data = Array.isArray((res.json as { models?: unknown })?.models)
        ? ((res.json as { models: Array<Record<string, unknown>> }).models)
        : [];
      const models: FetchedModel[] = [];
      for (const item of data) {
        const rawName = typeof item.name === "string" ? item.name : "";
        const id = rawName.replace(/^models\//, "").trim();
        if (!id || EXCLUDE_NON_CHAT.test(id)) continue;
        const methods = Array.isArray(item.supportedGenerationMethods)
          ? (item.supportedGenerationMethods as unknown[])
          : [];
        const canGenerate = methods.some((m) => m === "generateContent" || m === "bidiGenerateContent");
        if (!canGenerate) continue;
        const isVision = VISION_NAME_MATCH.test(id);
        const displayName =
          typeof item.displayName === "string" && item.displayName.trim()
            ? item.displayName.trim()
            : id;
        const liveAudio = LIVE_AUDIO_MATCH.test(id) || methods.includes("bidiGenerateContent");
        models.push({
          id,
          name: displayName,
          free: false,
          vision: isVision,
          visionVerified: isVision,
          ...(liveAudio ? { liveAudio: true } : {}),
        });
      }
      return { ok: true, models: sortModels(models) };
    }

    // 3. Anthropic native /v1/models listing
    if (isAnthropicEndpoint(providerId, profile)) {
      if (!apiKey) {
        return { ok: false, models: [], error: "Anthropic modellerini çekmek için API anahtarı gerekli." };
      }
      const anthropicIdentity = identityForProfile(providerId, profile, profile.model);
      const anthropicHeaders: Record<string, string> = {
        ...mergeIdentityHeaders(
          anthropicIdentity ? anthropicIdentity.headers({ model: profile.model }) : {},
          { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        ),
      };
      const res = await fetchJsonWithTimeout(
        fetchImpl,
        anthropicModelsUrl(baseUrl),
        anthropicHeaders,
        timeoutMs,
        apiKey,
      );
      if (!res.ok) {
        return {
          ok: false,
          models: [],
          error:
            res.status === 401 || res.status === 403
              ? "Anthropic API anahtarı geçersiz."
              : `Anthropic model listesi alınamadı (HTTP ${res.status}).`,
        };
      }
      const data = Array.isArray((res.json as { data?: unknown })?.data)
        ? ((res.json as { data: Array<Record<string, unknown>> }).data)
        : [];
      const models: FetchedModel[] = [];
      for (const item of data) {
        const id = typeof item.id === "string" ? item.id.trim() : "";
        if (!id || EXCLUDE_NON_CHAT.test(id)) continue;
        const name =
          typeof item.display_name === "string" && item.display_name.trim()
            ? item.display_name.trim()
            : id;
        models.push({ id, name, free: false, vision: true, visionVerified: true });
      }
      return { ok: true, models: sortModels(models) };
    }

    // 4. Generic OpenAI-compatible /models (OpenAI, OpenRouter, NVIDIA, Groq, DeepSeek, Mistral, xAI, Together, Fireworks, Cerebras, SambaNova, HuggingFace, LM Studio, Custom)
    const headers = modelHeadersFor(providerId, profile, apiKey);
    const candidates = candidateOpenAIModelsUrls(baseUrl);
    let res = await fetchJsonWithTimeout(fetchImpl, candidates[0]!, headers, timeoutMs, apiKey);
    if (!res.ok && res.status === 404 && candidates.length > 1) {
      res = await fetchJsonWithTimeout(fetchImpl, candidates[1]!, headers, timeoutMs, apiKey);
    }
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        error:
          res.status === 401 || res.status === 403
            ? `API key rejected (HTTP ${res.status}).`
            : `Could not fetch model list (HTTP ${res.status})${res.errorText ? `: ${res.errorText.slice(0, 120)}` : ""}`,
      };
    }
    const payload = res.json as { data?: unknown; models?: unknown } | unknown[];
    const rawList = Array.isArray((payload as { data?: unknown })?.data)
      ? ((payload as { data: Array<Record<string, unknown>> }).data)
      : Array.isArray((payload as { models?: unknown })?.models)
        ? ((payload as { models: Array<Record<string, unknown>> }).models)
        : Array.isArray(payload)
          ? (payload as Array<Record<string, unknown>>)
          : [];
    const models: FetchedModel[] = [];
    const seen = new Set<string>();
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!id || seen.has(id) || EXCLUDE_NON_CHAT.test(id)) continue;
      seen.add(id);
      const declared = explicitImageCapability(item);
      const heuristic = VISION_NAME_MATCH.test(id);
      const vision = declared === true || (declared === null && heuristic);
      const name =
        typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
      const pricing = item.pricing as Record<string, unknown> | undefined;
      const free =
        /:free$/i.test(id) ||
        /-free$/i.test(id) ||
        (Boolean(pricing) && isZeroPrice(pricing?.prompt) && isZeroPrice(pricing?.completion));
      const liveAudio = LIVE_AUDIO_MATCH.test(id);
      models.push({
        id,
        name,
        free,
        vision,
        visionVerified: declared === true,
        ...(liveAudio ? { liveAudio: true } : {}),
      });
    }
    return { ok: true, models: sortModels(models) };
  } catch (error) {
    const raw = describeNetworkError(error, "network error");
    return {
      ok: false,
      models: [],
      error: redactKey(`Could not fetch model list: ${raw}`, apiKey),
    };
  }
}
