// Shared HTTP, URL normalization, API-format detection, and network error
// diagnostics for all Skyfall model providers.

export type ApiFormat = "openai" | "anthropic";

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function parseUrlSafe(raw: string): URL | null {
  const trimmed = normalizeBaseUrl(raw);
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function hasVersionOrEndpointPath(baseUrl: string): boolean {
  const parsed = parseUrlSafe(baseUrl);
  if (!parsed) return false;
  const path = parsed.pathname.replace(/\/+$/, "");
  return path.length > 0 && path !== "/";
}

function appendPathPreservingQuery(
  baseUrl: string,
  suffix: string,
  stripSuffix?: RegExp,
): string {
  const trimmed = normalizeBaseUrl(baseUrl);
  if (!trimmed) return suffix;
  const parsed = parseUrlSafe(trimmed);
  if (!parsed) {
    const clean = stripSuffix ? trimmed.replace(stripSuffix, "") : trimmed;
    if (clean.toLowerCase().endsWith(suffix.toLowerCase())) return clean;
    return `${clean}${suffix}`;
  }
  let path = parsed.pathname.replace(/\/+$/, "");
  if (stripSuffix) path = path.replace(stripSuffix, "").replace(/\/+$/, "");
  if (!path.toLowerCase().endsWith(suffix.toLowerCase())) {
    path = `${path}${suffix}`;
  }
  parsed.pathname = path;
  return parsed.toString();
}

export function isAzureOpenAIUrl(baseUrl: string): boolean {
  const parsed = parseUrlSafe(baseUrl);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host.endsWith(".openai.azure.com") ||
    host.endsWith(".cognitiveservices.azure.com") ||
    parsed.searchParams.has("api-version")
  );
}

export function openAIChatCompletionsUrl(baseUrl: string): string {
  const parsed = parseUrlSafe(baseUrl);
  if (parsed) {
    const path = parsed.pathname.replace(/\/+$/, "");
    if (/\/(?:chat\/completions|responses|messages)$/i.test(path)) {
      parsed.pathname = path;
      return parsed.toString();
    }
  }
  return appendPathPreservingQuery(baseUrl, "/chat/completions");
}

export function openAIModelsUrl(baseUrl: string): string {
  return appendPathPreservingQuery(
    baseUrl,
    "/models",
    /\/(?:chat\/completions|responses|messages)$/i,
  );
}

// Returns candidate chat-completions URLs. When the user pastes a bare origin
// such as `https://api.deepseek.com` or `http://127.0.0.1:11434` without `/v1`,
// include `${origin}/v1/chat/completions` as a fallback for HTTP 404.
export function candidateOpenAIChatUrls(baseUrl: string): string[] {
  const primary = openAIChatCompletionsUrl(baseUrl);
  const out = [primary];
  const parsed = parseUrlSafe(baseUrl);
  if (parsed && !hasVersionOrEndpointPath(baseUrl)) {
    const fallbackUrl = new URL(parsed.toString());
    fallbackUrl.pathname = "/v1/chat/completions";
    const fallback = fallbackUrl.toString();
    if (fallback !== primary) out.push(fallback);
  }
  return out;
}

// Returns candidate `/models` URLs, adding `${origin}/v1/models` when the user
// provided a bare origin without a path segment.
export function candidateOpenAIModelsUrls(baseUrl: string): string[] {
  const primary = openAIModelsUrl(baseUrl);
  const out = [primary];
  const parsed = parseUrlSafe(baseUrl);
  if (parsed && !hasVersionOrEndpointPath(baseUrl)) {
    const fallbackUrl = new URL(parsed.toString());
    fallbackUrl.pathname = "/v1/models";
    const fallback = fallbackUrl.toString();
    if (fallback !== primary) out.push(fallback);
  }
  return out;
}

export function resolveAnthropicMessagesUrl(baseUrl: string): string {
  const trimmed = normalizeBaseUrl(baseUrl);
  if (/\/messages$/i.test(trimmed)) return trimmed;
  if (!hasVersionOrEndpointPath(trimmed)) {
    const parsed = parseUrlSafe(trimmed);
    if (parsed) return `${parsed.origin}/v1/messages`;
  }
  return `${trimmed}/messages`;
}

export function resolveAnthropicModelsUrl(baseUrl: string): string {
  const trimmed = normalizeBaseUrl(baseUrl).replace(/\/messages$/i, "");
  if (!hasVersionOrEndpointPath(trimmed)) {
    const parsed = parseUrlSafe(trimmed);
    if (parsed) return `${parsed.origin}/v1/models`;
  }
  return `${trimmed}/models`;
}

export function isAnthropicCompatible(info: {
  id?: string;
  preset?: string;
  baseUrl?: string;
  apiFormat?: string;
}): boolean {
  if (info.apiFormat === "anthropic") return true;
  if (info.preset === "anthropic" || info.id === "anthropic") return true;
  const parsed = info.baseUrl ? parseUrlSafe(info.baseUrl) : null;
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "api.anthropic.com") return true;
  if (/\/messages$/i.test(parsed.pathname.replace(/\/+$/, ""))) return true;
  return false;
}

const CODE_HINTS: Record<string, string> = {
  ENOTFOUND: "DNS lookup failed — check the hostname and internet connection",
  EAI_AGAIN: "Temporary DNS failure — check your internet connection",
  ECONNREFUSED: "Connection refused — is the server running and listening on that port?",
  ECONNRESET: "Connection reset by remote server",
  ETIMEDOUT: "Connection timed out",
  UND_ERR_CONNECT_TIMEOUT: "Connection timed out while connecting to the provider",
  UND_ERR_HEADERS_TIMEOUT: "Timed out waiting for response headers from the provider",
  UND_ERR_BODY_TIMEOUT: "Timed out while reading the response stream from the provider",
  UND_ERR_SOCKET: "Socket closed unexpectedly while communicating with the provider",
  CERT_HAS_EXPIRED: "TLS certificate has expired",
  DEPTH_ZERO_SELF_SIGNED_CERT: "TLS self-signed certificate rejected",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "TLS certificate chain could not be verified",
  ERR_TLS_CERT_ALTNAME_INVALID: "TLS certificate hostname mismatch",
  ERR_PROXY_CONNECTION_FAILED: "Proxy connection failed — check Network & Proxy settings",
  ERR_TUNNEL_CONNECTION_FAILED: "Proxy tunnel failed — check Network & Proxy settings",
};

const CHROMIUM_ERR_HINTS: ReadonlyArray<[RegExp, string]> = [
  [/ERR_NAME_NOT_RESOLVED/i, "DNS lookup failed — check the hostname and internet connection"],
  [/ERR_CONNECTION_REFUSED/i, "Connection refused — is the server running and listening on that port?"],
  [/ERR_CONNECTION_RESET/i, "Connection reset by remote server"],
  [/ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT/i, "Connection timed out"],
  [/ERR_INTERNET_DISCONNECTED/i, "No internet connection"],
  [/ERR_NETWORK_CHANGED/i, "Network changed during the request"],
  [/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED/i, "Proxy connection failed — check Network & Proxy settings"],
  [/ERR_CERT_|ERR_SSL_/i, "TLS/SSL certificate error"],
];

// Recursively unwraps `error.cause` (up to depth 4) so Node/undici `fetch failed`
// errors surface their real underlying code (ENOTFOUND, ECONNREFUSED, CERT_*,
// proxy failures, or Chromium net::ERR_*).
export function describeNetworkError(error: unknown, fallback = "network error"): string {
  const messages: string[] = [];
  let foundCode: string | null = null;
  let current: unknown = error;
  const seen = new Set<unknown>();

  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    if (typeof current === "string") {
      const clean = current.trim();
      if (clean && !messages.includes(clean)) messages.push(clean);
      break;
    }
    if (typeof current !== "object") break;
    const obj = current as { message?: unknown; code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof obj.code === "string" && obj.code.trim() && !foundCode) {
      foundCode = obj.code.trim();
    }
    if (typeof obj.message === "string") {
      const clean = obj.message.trim();
      if (clean && !messages.includes(clean)) messages.push(clean);
    }
    if (obj.cause !== undefined && obj.cause !== null) {
      current = obj.cause;
      continue;
    }
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      current = obj.errors[0];
      continue;
    }
    break;
  }

  const joined = messages.join(" — ");
  let hint: string | null = null;
  if (foundCode && Object.hasOwn(CODE_HINTS, foundCode)) {
    hint = CODE_HINTS[foundCode]!;
  } else {
    for (const [pattern, text] of CHROMIUM_ERR_HINTS) {
      if (pattern.test(joined)) {
        hint = text;
        break;
      }
    }
  }

  const meaningfulMessages = messages.filter((msg) => msg.toLowerCase() !== "fetch failed");
  const detail = meaningfulMessages[meaningfulMessages.length - 1] ?? meaningfulMessages[0] ?? "";

  if (hint && foundCode) {
    return detail && !detail.includes(hint) ? `${hint} (${foundCode}: ${detail})` : `${hint} (${foundCode})`;
  }
  if (hint) {
    return detail && !detail.includes(hint) ? `${hint} (${detail})` : hint;
  }
  if (foundCode) {
    return detail ? `${detail} (${foundCode})` : foundCode;
  }
  if (detail) return detail;
  if (messages.length > 0) return messages[0]!;
  return fallback;
}
