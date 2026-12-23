import type { SkyfallConfig } from "../config/schema.ts";
import { getProviderBlockers, type RunBlocker } from "../desktop/policy.ts";
import { OpenAICompatibleProvider } from "./openai-compatible.ts";
import { ProviderError } from "./types.ts";

// Explicit, user-triggered capability probe for one provider profile. It sends
// only a fixed text probe and a synthetic 1x1 PNG; it never includes the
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
}

const DEFAULT_TIMEOUT_MS = 8000;
const MIN_STEP_TIMEOUT_MS = 100;
const TEXT_PROBE_SYSTEM = "You are a connection probe. Follow the instruction exactly.";
const TEXT_PROBE_USER = "Reply with the single word: OK";
// 1x1 transparent PNG generated for the probe. It is never a user frame.
const PROBE_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const VISION_UNSUPPORTED =
  /(image|vision|multimodal|multi-modal|image_url|content[-_ ]?type|only supports? text|text[- ]only|unsupported content|invalid.*content)/i;

function redact(text: string, apiKey: string | undefined): string {
  if (!apiKey) return text;
  return text.split(apiKey).join("[redacted]");
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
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

  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKey = options.apiKey;
  const budget = Math.max(MIN_STEP_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(MIN_STEP_TIMEOUT_MS, budget - (now() - checkedAt));
  const outOfTime = () => now() - checkedAt >= budget;
  const baseUrl = profile.baseUrl.replace(/\/+$/, "");
  const result = baseResult(options.providerId, profile.model, checkedAt, now, {});
  const fail = (message: string) => result.errors.push(redact(message, apiKey));

  // 1. Model list: optional metadata, never fails the probe on its own unless
  // it proves the credentials are rejected.
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Model list timeout")), remaining());
    timer.unref?.();
    try {
      const headers: Record<string, string> = { accept: "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const response = await fetchImpl(`${baseUrl}/models`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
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
    const provider = new OpenAICompatibleProvider({
      id: options.providerId,
      baseUrl: profile.baseUrl,
      model: profile.model,
      ...(apiKey === undefined ? {} : { apiKey }),
      supportsVision: profile.vision,
      temperature: 0,
      // Reasoning-capable models can spend part of the budget before the
      // final answer; 128 tokens avoids a false negative while staying tiny.
      maxTokens: 128,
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

  // 3. Vision probe: a synthetic 1x1 PNG in a single non-streaming request.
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
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
      };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: profile.model,
          stream: false,
          max_tokens: 64,
          temperature: 0,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Reply with the single word: OK" },
                { type: "image_url", image_url: { url: PROBE_PNG_DATA_URL } },
              ],
            },
          ],
        }),
        signal: controller.signal,
      });
      if (response.ok) {
        let payload: unknown = null;
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
        const error = (payload as { error?: { message?: unknown } } | null)?.error;
        if (error && typeof error === "object") {
          const message = typeof error.message === "string" ? error.message : "provider error";
          if (VISION_UNSUPPORTED.test(message)) {
            result.visionSupported = false;
            result.visionError = redact(message, apiKey);
          } else {
            result.visionError = redact(message, apiKey);
          }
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
