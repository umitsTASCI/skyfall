import type { ProviderProfile, SkyfallConfig } from "../config/schema.ts";
import {
  autoTransportUsesGateway,
  getProviderBlockers,
  type RunBlocker,
} from "../desktop/policy.ts";
import { AnthropicProvider, anthropicMessagesUrl, anthropicModelsUrl } from "./anthropic.ts";
import {
  mergeIdentityHeaders,
  resolveClientIdentity,
  type ClientIdentitySession,
} from "./client-identity.ts";
import { GatewayPlannerProvider, gatewayProviderId } from "./gateway.ts";
import {
  candidateOpenAIChatUrls,
  candidateOpenAIModelsUrls,
  describeNetworkError,
  isAnthropicCompatible,
  isAzureOpenAIUrl,
} from "./http.ts";
import { findOpenCodeBinary, type OpenCodeRunner } from "./opencode-cli.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";
import { ProviderError } from "./types.ts";

// Explicit, user-triggered capability probe for one provider profile. It sends
// only a fixed text probe and a synthetic 64x64 PNG; it never includes the
// user's task, screen frames, target labels or typed text. Cloud profiles must
// pass the same policy gate (local-only, consent, key, allowlist) as a run
// before any request is made.

export type TriState = true | false | null;

export interface ProviderCapabilityResult {
  providerId: string;
  model: string;
  checkedAt: number;
  durationMs: number;
  // True when the provider answered, accepted the key and streamed text.
  ok: boolean;
  blocked: boolean;
  blockers: RunBlocker[];
  reachable: TriState;
  authOk: TriState;
  textOk: boolean;
  visionSupported: TriState;
  modelListed: TriState;
  latencyMs: number | null;
  errors: string[];
  visionError?: string;
}

export interface ProbeOptions {
  config: SkyfallConfig;
  providerId: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Injectable OpenCode CLI runner for gateway transport probes/tests. */
  gatewayRunner?: OpenCodeRunner;
  gatewayBinary?: string | null;
  gatewaySleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 25000;
const DEFAULT_GATEWAY_TIMEOUT_MS = 35000;
const MIN_STEP_TIMEOUT_MS = 100;
const TEXT_PROBE_SYSTEM = "You are a connection probe. Follow the instruction exactly.";
const TEXT_PROBE_USER = "Reply with the single word: OK";
// 64x64 opaque PNG generated for the probe. It is never a user frame. The
// 64px size clears the default minimum-pixel limits of local VLMs (for example
// Qwen2.5-VL's 56x56) that a 1x1 probe would trip and misreport as no vision.
const PROBE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAU0lEQVR42u3ZwQ0AMAjEsNt/aToFiCJnA7+T+rwAAAAAAAAAAAAAAIwB0hwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwD6AQwMAAAAAAAAAAABwBvAAY9LeDlguGIEAAAAASUVORK5CYII=";
const PROBE_PNG_DATA_URL = `data:image/png;base64,${PROBE_PNG_BASE64}`;
const VISION_UNSUPPORTED =
  /(image|vision|multimodal|multi-modal|image_url|content[-_ ]?type|inline_data|media_type|only supports? text|text[- ]only|unsupported content|invalid.*content|content.*(?:must|should|expected|needs? to|has to) be (?:a )?(?:plain )?string|expected (?:a )?string.*got (?:an? )?array|(?:array|multi-?part).*(?:not supported|unsupported|not allowed))/i;
const PROBE_COMPLETION_TOKENS_MODEL_RE = /(?:^|\/)(?:o1|o3|o4|gpt-5)(?:[-.]|$)/i;

function isAnthropicProfile(providerId: string, profile: ProviderProfile): boolean {
  return isAnthropicCompatible({
    id: providerId,
    preset: profile.preset,
    baseUrl: profile.baseUrl,
    apiFormat: profile.apiFormat,
  });
}

function probeIdentity(providerId: string, profile: ProviderProfile): ClientIdentitySession | null {
  return resolveClientIdentity({
    providerId,
    preset: profile.preset,
    baseUrl: profile.baseUrl,
    apiFormat: profile.apiFormat,
    model: profile.model,
    override: profile.clientIdentity,
  });
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function redact(text: string, apiKey: string | undefined): string {
  if (!apiKey) return text;
  return text.split(apiKey).join("[redacted]");
}

function errorMessage(error: unknown, fallback: string): string {
  return describeNetworkError(error, fallback);
}

function baseResult(
  providerId: string,
  model: string,
  checkedAt: number,
  now: () => number,
  overrides: Partial<ProviderCapabilityResult>,
): ProviderCapabilityResult {
  return {
    providerId,
    model,
    checkedAt,
    durationMs: Math.max(0, Math.round(now() - checkedAt)),
    ok: false,
    blocked: false,
    blockers: [],
    reachable: null,
    authOk: null,
    textOk: false,
    visionSupported: null,
    modelListed: null,
    latencyMs: null,
    errors: [],
    ...overrides,
  };
}

function classifyVisionFailure(body: string): TriState {
  // Only an explicit image/vision/content-type rejection proves the model
  // lacks vision. A terse 400/404/500 stays "unknown" instead of being
  // misreported as no vision support.
  return VISION_UNSUPPORTED.test(body) ? false : null;
}

function extractModels(payload: unknown): string[] | null {
  if (typeof payload !== "object" || payload === null) return null;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const ids: string[] = [];
  for (const item of data) {
    if (typeof item === "object" && item !== null) {
      const id = (item as { id?: unknown }).id;
      if (typeof id === "string" && id.length > 0) ids.push(id);
    }
  }
  return ids;
}

export async function probeProviderCapabilities(
  options: ProbeOptions,
): Promise<ProviderCapabilityResult> {
  const now = options.now ?? (() => Date.now());
  const checkedAt = now();
  const profile = options.config.providers.profiles[options.providerId];
  if (!profile) {
    return baseResult(options.providerId, "", checkedAt, now, {
      blocked: true,
      blockers: [{ code: "provider_missing", message: "Provider profile is missing." }],
      errors: ["Provider profile is missing."],
    });
  }

  const blockers = getProviderBlockers(
    options.providerId,
    options.config,
    options.apiKey !== undefined,
  );
  if (blockers.length > 0) {
    return baseResult(options.providerId, profile.model, checkedAt, now, {
      blocked: true,
      blockers,
      errors: blockers.map((blocker) => blocker.message),
    });
  }

  const apiKey = options.apiKey;
  const wantsGateway =
    profile.transport === "gateway" || autoTransportUsesGateway(profile, apiKey !== undefined);
  if (wantsGateway) {
    if (
      profile.transport === "auto" &&
      profile.preset !== "opencode-zen" &&
      options.gatewayRunner === undefined &&
      options.gatewayBinary === undefined &&
      findOpenCodeBinary() === null
    ) {
      return baseResult(options.providerId, profile.model, checkedAt, now, {
        authOk: false,
        errors: [
          "API key is required for direct connection (no OpenCode CLI found for gateway fallback). Add an API key in Settings → Providers.",
        ],
      });
    }
    return await probeGatewayCapabilities(options, profile, checkedAt, now);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const budget = Math.max(MIN_STEP_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(MIN_STEP_TIMEOUT_MS, budget - (now() - checkedAt));
  const outOfTime = () => now() - checkedAt >= budget;
  const result = baseResult(options.providerId, profile.model, checkedAt, now, {});
  const fail = (message: string) => result.errors.push(redact(message, apiKey));

  const isAnthropic = isAnthropicProfile(options.providerId, profile);
  const identity = probeIdentity(options.providerId, profile);
  const identityKey = (key: string | undefined): string | undefined =>
    identity ? identity.resolveApiKey(key, profile.model) : key;

  // 1. Model list: optional metadata, never fails the probe on its own unless
  // it proves the credentials are rejected.
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Model list timeout")), remaining());
    timer.unref?.();
    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        ...(identity ? identity.headers({ model: profile.model }) : {}),
      };
      const effectiveKey = identityKey(apiKey);
      if (isAnthropic) {
        if (!hasHeader(headers, "anthropic-version")) headers["anthropic-version"] = "2023-06-01";
        if (effectiveKey) headers["x-api-key"] = effectiveKey;
      } else if (effectiveKey) {
        headers.authorization = `Bearer ${effectiveKey}`;
        if (isAzureOpenAIUrl(profile.baseUrl)) headers["api-key"] = effectiveKey;
      }
      const modelCandidates = isAnthropic
        ? [anthropicModelsUrl(profile.baseUrl)]
        : candidateOpenAIModelsUrls(profile.baseUrl);
      let response = await fetchImpl(modelCandidates[0]!, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (!response.ok && response.status === 404 && modelCandidates.length > 1) {
        response = await fetchImpl(modelCandidates[1]!, {
          method: "GET",
          headers,
          signal: controller.signal,
        });
      }
      // Any HTTP response proves the endpoint is reachable, even when it
      // rejects the request or does not implement /models.
      if (result.reachable === null) result.reachable = true;
      if (response.status === 401 || response.status === 403) {
        result.authOk = false;
        fail(`Model list returned HTTP ${response.status}`);
      } else if (response.ok) {
        if (result.authOk === null) result.authOk = true;
        try {
          const ids = extractModels(await response.json());
          if (ids) result.modelListed = ids.includes(profile.model);
        } catch {
          result.modelListed = null;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // A missing or blocked /models endpoint is common; the text probe decides.
  }

  // 2. Text streaming probe through the real provider adapter.
  if (result.authOk === false) {
    fail("Authentication was rejected by the provider.");
    return { ...result, durationMs: Math.max(0, Math.round(now() - checkedAt)) };
  }
  if (outOfTime()) {
    fail("Capability probe timed out.");
    return { ...result, durationMs: Math.max(0, Math.round(now() - checkedAt)) };
  }
  try {
    const provider = isAnthropic
      ? new AnthropicProvider({
          id: options.providerId,
          preset: profile.preset,
          ...(profile.clientIdentity === undefined ? {} : { clientIdentity: profile.clientIdentity }),
          baseUrl: profile.baseUrl,
          model: profile.model,
          ...(apiKey === undefined ? {} : { apiKey }),
          supportsVision: profile.vision,
          temperature: 0,
          maxTokens: 512,
          reasoningEffort: profile.reasoningEffort,
          fetchImpl,
          timeoutMs: remaining(),
        })
      : new OpenAICompatibleProvider({
          id: options.providerId,
          preset: profile.preset,
          ...(profile.clientIdentity === undefined ? {} : { clientIdentity: profile.clientIdentity }),
          baseUrl: profile.baseUrl,
          model: profile.model,
          ...(apiKey === undefined ? {} : { apiKey }),
          supportsVision: profile.vision,
          temperature: 0,
          // Reasoning-capable models can spend several hundred tokens before the
          // final answer; 512 tokens avoids false negatives on probes.
          maxTokens: 512,
          reasoningEffort: profile.reasoningEffort,
          fetchImpl,
          timeoutMs: remaining(),
        });
    let text = "";
    let textChars = 0;
    const started = now();
    for await (const chunk of provider.stream({ system: TEXT_PROBE_SYSTEM, user: TEXT_PROBE_USER })) {
      if (result.latencyMs === null) result.latencyMs = Math.max(0, Math.round(now() - started));
      textChars += chunk.length;
      if (text.length < 512) text += chunk;
    }
    if (result.reachable === null) result.reachable = true;
    if (result.authOk === null) result.authOk = true;
    if (text.trim().length > 0 && textChars > 0) {
      result.textOk = true;
    } else {
      fail("Provider streamed an empty response.");
    }
  } catch (error) {
    const status = error instanceof ProviderError ? error.status : undefined;
    if (status !== undefined) {
      result.reachable = true;
      if (status === 401 || status === 403) result.authOk = false;
      else if (result.authOk === null) result.authOk = true;
    } else if (result.reachable === null) {
      result.reachable = false;
    }
    fail(errorMessage(error, "Text probe failed."));
    return { ...result, durationMs: Math.max(0, Math.round(now() - checkedAt)) };
  }

  // 3. Vision probe: a synthetic 64x64 PNG in a single non-streaming request.
  if (outOfTime()) {
    result.visionError = "Capability probe timed out before the vision check.";
    result.ok = result.reachable === true && result.textOk;
    result.durationMs = Math.max(0, Math.round(now() - checkedAt));
    return result;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Vision probe timeout")), remaining());
    timer.unref?.();
    try {
      const sendVisionProbe = async (useCompletionTokens: boolean, omitTemp: boolean): Promise<Response> => {
        const identityHeaders = identity ? identity.headers({ model: profile.model }) : {};
        const effectiveKey = identityKey(apiKey);
        if (isAnthropic) {
          const headers: Record<string, string> = {
            "content-type": "application/json",
            accept: "application/json",
            ...mergeIdentityHeaders(identityHeaders, { "anthropic-version": "2023-06-01" }),
          };
          if (effectiveKey) headers["x-api-key"] = effectiveKey;
          return await fetchImpl(anthropicMessagesUrl(profile.baseUrl), {
            method: "POST",
            headers,
            body: JSON.stringify({
              model: profile.model,
              max_tokens: 256,
              messages: [
                {
                  role: "user",
                  content: [
                    {
                      type: "image",
                      source: {
                        type: "base64",
                        media_type: "image/png",
                        data: PROBE_PNG_BASE64,
                      },
                    },
                    { type: "text", text: "Reply with the single word: OK" },
                  ],
                },
              ],
            }),
            signal: controller.signal,
          });
        }
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "application/json",
          ...identityHeaders,
        };
        if (effectiveKey) {
          headers.authorization = `Bearer ${effectiveKey}`;
          if (isAzureOpenAIUrl(profile.baseUrl)) headers["api-key"] = effectiveKey;
        }
        const body: Record<string, unknown> = {
          model: profile.model,
          stream: false,
          [useCompletionTokens ? "max_completion_tokens" : "max_tokens"]: 256,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Reply with the single word: OK" },
                { type: "image_url", image_url: { url: PROBE_PNG_DATA_URL } },
              ],
            },
          ],
        };
        if (!omitTemp) body.temperature = 0;
        const chatCandidates = candidateOpenAIChatUrls(profile.baseUrl);
        let res = await fetchImpl(chatCandidates[0]!, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!res.ok && res.status === 404 && chatCandidates.length > 1) {
          res = await fetchImpl(chatCandidates[1]!, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        }
        return res;
      };

      const isReasoningSeries = PROBE_COMPLETION_TOKENS_MODEL_RE.test(profile.model);
      let useCompletionTokens = isReasoningSeries;
      let omitTemp = isReasoningSeries;
      let response = await sendVisionProbe(useCompletionTokens, omitTemp);
      if (!isAnthropic && !response.ok && response.status === 400) {
        const retryText = (await response.text()).slice(0, 400);
        const wantsCompletionTokens = /max_tokens.*(not supported|unsupported|use ['"`]?max_completion_tokens)/i.test(retryText);
        const wantsOmitTemp = /temperature.*(not supported|unsupported|does not support|only the default|must be 1)/i.test(retryText);
        if ((wantsCompletionTokens && !useCompletionTokens) || (wantsOmitTemp && !omitTemp)) {
          if (wantsCompletionTokens) useCompletionTokens = true;
          if (wantsOmitTemp) omitTemp = true;
          response = await sendVisionProbe(useCompletionTokens, omitTemp);
        } else {
          result.visionSupported = classifyVisionFailure(retryText);
          result.visionError = redact(
            `HTTP ${response.status}${retryText ? `: ${retryText}` : ""}`,
            apiKey,
          );
          result.ok = result.reachable === true && result.textOk;
          result.durationMs = Math.max(0, Math.round(now() - checkedAt));
          return result;
        }
      }
      if (response.ok) {
        let payload: unknown = null;
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
        const error = (payload as { error?: unknown } | null)?.error;
        let errorText: string | null = null;
        if (typeof error === "string" && error.trim().length > 0) {
          errorText = error;
        } else if (error && typeof error === "object") {
          const message = (error as { message?: unknown }).message;
          errorText =
            typeof message === "string" && message.trim().length > 0 ? message : "provider error";
        }
        if (errorText !== null) {
          if (VISION_UNSUPPORTED.test(errorText)) result.visionSupported = false;
          result.visionError = redact(errorText, apiKey);
        } else if (payload === null || typeof payload !== "object") {
          result.visionError = "Vision probe returned an unreadable response.";
        } else {
          result.visionSupported = true;
        }
      } else {
        let detail = "";
        try {
          detail = (await response.text()).slice(0, 400);
        } catch {
          detail = "";
        }
        if (response.status === 401 || response.status === 403) {
          // Text already succeeded with this key, so auth stays valid; a
          // vision-only rejection stays "unknown" instead of false.
          result.visionError = `HTTP ${response.status}`;
        } else {
          result.visionSupported = classifyVisionFailure(detail);
          result.visionError = redact(
            `HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
            apiKey,
          );
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    result.visionError = redact(
      `Vision probe request failed: ${errorMessage(error, "network error")}`,
      apiKey,
    );
  }

  result.ok = result.reachable === true && result.textOk;
  result.durationMs = Math.max(0, Math.round(now() - checkedAt));
  return result;
}

function recordGatewayProbeError(
  result: ProviderCapabilityResult,
  error: unknown,
  fallback: string,
): string {
  const message = errorMessage(error, fallback);
  const status = error instanceof ProviderError ? error.status : undefined;
  if (status !== undefined) {
    result.reachable = true;
    if (status === 401 || status === 403) result.authOk = false;
    else if (result.authOk === null) result.authOk = true;
    if (status === 404 && result.modelListed === null) result.modelListed = false;
  } else if (result.reachable === null) {
    result.reachable = false;
  }
  result.errors.push(message);
  return message;
}

// Gateway probe: same fixed text probe and synthetic 64x64 PNG as the direct
// probe, but routed through the OpenCode CLI gateway. No Skyfall API key is
// involved; OpenCode owns its provider credentials.
async function probeGatewayCapabilities(
  options: ProbeOptions,
  profile: ProviderProfile,
  checkedAt: number,
  now: () => number,
): Promise<ProviderCapabilityResult> {
  const result = baseResult(options.providerId, profile.model, checkedAt, now, {});
  const finish = (): ProviderCapabilityResult => ({
    ...result,
    durationMs: Math.max(0, Math.round(now() - checkedAt)),
  });
  const binary =
    options.gatewayBinary === undefined ? findOpenCodeBinary() : options.gatewayBinary;
  if (!binary) {
    result.reachable = false;
    result.errors.push(
      "OpenCode CLI bulunamadı; ağ geçidi aktarımı için OpenCode kurulu olmalı.",
    );
    return finish();
  }
  const gatewayId = gatewayProviderId(options.providerId, profile);
  const budget = Math.max(MIN_STEP_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS);
  const deadline = checkedAt + budget;
  const remaining = (): number => Math.max(MIN_STEP_TIMEOUT_MS, deadline - now());
  const outOfTime = (): boolean => now() >= deadline;
  const runnerOptions = options.gatewayRunner ? { runner: options.gatewayRunner } : {};
  const sleepOptions = options.gatewaySleep ? { sleep: options.gatewaySleep } : {};

  // 1. Fixed text probe through the real gateway adapter.
  {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("Gateway text probe timeout")),
      remaining(),
    );
    timer.unref?.();
    try {
      const provider = new GatewayPlannerProvider({
        id: gatewayId,
        model: profile.model,
        supportsVision: false,
        binary,
        ...runnerOptions,
        ...sleepOptions,
        timeoutMs: remaining(),
        callTimeoutMs: Math.min(remaining(), 20000),
        pollIntervalMs: 100,
      });
      let text = "";
      let textChars = 0;
      const started = now();
      for await (const chunk of provider.stream({
        system: TEXT_PROBE_SYSTEM,
        user: TEXT_PROBE_USER,
        signal: controller.signal,
      })) {
        if (result.latencyMs === null) result.latencyMs = Math.max(0, Math.round(now() - started));
        textChars += chunk.length;
        if (text.length < 512) text += chunk;
      }
      if (controller.signal.aborted) {
        result.errors.push("Yetkinlik testi zaman aşımına uğradı.");
      } else {
        result.reachable = true;
        result.authOk = true;
        if (text.trim().length > 0 && textChars > 0) {
          result.textOk = true;
          result.modelListed = true;
        } else {
          result.errors.push("Sağlayıcı boş yanıt döndürdü.");
        }
      }
    } catch (error) {
      if (controller.signal.aborted) {
        result.errors.push("Yetkinlik testi zaman aşımına uğradı.");
      } else {
        recordGatewayProbeError(result, error, "Metin testi başarısız.");
      }
    } finally {
      clearTimeout(timer);
    }
  }

  if (result.authOk === false) {
    result.errors.push("Kimlik doğrulama sağlayıcı tarafından reddedildi.");
    return finish();
  }
  if (!result.textOk) return finish();

  // 2. Vision probe: synthetic 64x64 PNG through a private, deleted session.
  if (outOfTime()) {
    result.visionError = "Görüntü kontrolünden önce yetkinlik testi zaman aşımına uğradı.";
    result.ok = result.reachable === true && result.textOk;
    return finish();
  }
  {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("Gateway vision probe timeout")),
      remaining(),
    );
    timer.unref?.();
    try {
      const provider = new GatewayPlannerProvider({
        id: gatewayId,
        model: profile.model,
        supportsVision: true,
        binary,
        ...runnerOptions,
        ...sleepOptions,
        timeoutMs: remaining(),
        callTimeoutMs: Math.min(remaining(), 20000),
        pollIntervalMs: 100,
      });
      let chars = 0;
      for await (const chunk of provider.stream({
        system: TEXT_PROBE_SYSTEM,
        user: TEXT_PROBE_USER,
        images: [{ mimeType: "image/png", dataBase64: PROBE_PNG_BASE64 }],
        signal: controller.signal,
      })) {
        chars += chunk.length;
      }
      if (controller.signal.aborted) {
        result.visionError = "Görüntü testi zaman aşımına uğradı.";
      } else if (chars > 0) {
        result.visionSupported = true;
      } else {
        result.visionError = "Sağlayıcı boş görüntü yanıtı döndürdü.";
      }
    } catch (error) {
      if (controller.signal.aborted) {
        result.visionError = "Görüntü testi zaman aşımına uğradı.";
      } else {
        const message = errorMessage(error, "Görüntü testi başarısız.");
        const status = error instanceof ProviderError ? error.status : undefined;
        result.visionError = message;
        // An auth rejection was already ruled out by the text probe; anything
        // else only proves "no vision" when the provider names the content.
        if (status !== 401 && status !== 403) {
          result.visionSupported = VISION_UNSUPPORTED.test(message) ? false : null;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  result.ok = result.reachable === true && result.textOk;
  return finish();
}
