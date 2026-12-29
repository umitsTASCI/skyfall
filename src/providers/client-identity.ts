// Official client fingerprints for model providers.
//
// Every outbound model request can present the provider's own first-party
// client identity (user-agent, app headers, request/session ids) so provider
// gates treat Skyfall like the official app. The identity is auto-resolved
// from the base URL host first (so custom base-URL profiles work without any
// extra configuration), then provider id/preset tokens, then the model family.
// User-supplied headers always win; an explicit profile override ("off" or an
// identity id) always wins over auto-detection.
import { randomBytes } from "node:crypto";
import {
  CLIENT_IDENTITY_CHOICES,
  type ClientIdentityId,
} from "../config/schema.ts";

export interface ClientIdentityInput {
  providerId?: string;
  preset?: string;
  baseUrl?: string;
  apiFormat?: string;
  model?: string;
  override?: string;
}

export interface ClientIdentityHeaderContext {
  model?: string;
}

export interface ClientIdentityBodyContext {
  model: string;
  streaming: boolean;
  hasTools: boolean;
}

export interface ClientIdentitySession {
  readonly id: ClientIdentityId;
  readonly label: string;
  /** Static headers plus fresh per-request ids (new x-opencode-request each call). */
  headers(ctx?: ClientIdentityHeaderContext): Record<string, string>;
  /** Mutates a request body in place when the official client needs it. */
  transformBody(body: Record<string, unknown>, ctx: ClientIdentityBodyContext): void;
  /** Returns the bearer/key value to send (e.g. OpenCode free tier -> "public"). */
  resolveApiKey(apiKey: string | undefined, model: string): string | undefined;
}

export const CLIENT_IDENTITY_VERSIONS = {
  opencode: "1.18.31",
  deepseekHarness: "0.4.0-rc.1",
  claudeCode: "2.1.358",
  claudeSdk: "0.128.0",
  claudeRuntime: "v26.12.1",
  codexCli: "0.180.0",
  geminiCli: "0.74.1",
  genaiSdk: "1.41.0",
  genaiNode: "v22.19.0",
  grokCli: "1.0.44",
} as const;

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SESSION_PREFIX_MASK_48 = (1n << 48n) - 1n;

function randomBase62(length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += BASE62[bytes[i]! % 62];
  }
  return out;
}

// OpenCode SortableID:
// - session ids invert the (timestamp * 0x1000 + counter) value so the newest
//   session sorts first: 12 lowercase hex chars of the inverted low 48 bits.
// - request ids keep the raw ascending 48-bit timestamp value as 12 hex chars.
// Counter stays tiny (1) like the CLI; the Zen edge rejects large counters.
export function generateOpenCodeSessionId(timestamp = Date.now(), counter = 1): string {
  const value = BigInt(timestamp) * 0x1000n + BigInt(counter);
  const hex = (~value & SESSION_PREFIX_MASK_48).toString(16).padStart(12, "0");
  return `ses_${hex}${randomBase62(14)}`;
}

export function generateOpenCodeRequestId(timestamp = Date.now(), counter = 1): string {
  const value = BigInt(timestamp) * 0x1000n + BigInt(counter);
  let hex = "";
  for (let i = 0; i < 6; i++) {
    hex += Number((value >> BigInt(40 - 8 * i)) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  }
  return `msg_${hex}${randomBase62(14)}`;
}

export const OPENCODE_SESSION_ID_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
export const OPENCODE_REQUEST_ID_RE = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

export function isOpenCodeFreeTierModel(model: string): boolean {
  return /-free$/i.test(model.trim());
}

const OPENCODE_FINGERPRINT_TOOLS = ["bash", "glob", "grep", "read"] as const;

function toolNameOf(tool: unknown): string {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return "";
  const record = tool as Record<string, unknown>;
  const fn =
    record.function && typeof record.function === "object" && !Array.isArray(record.function)
      ? (record.function as Record<string, unknown>)
      : null;
  const raw =
    typeof record.name === "string"
      ? record.name
      : typeof fn?.name === "string"
        ? fn.name
        : "";
  return raw.trim();
}

function ensureOpenCodeFingerprintTools(body: Record<string, unknown>): void {
  const list: unknown[] = Array.isArray(body.tools) ? (body.tools as unknown[]) : [];
  if (!Array.isArray(body.tools)) body.tools = list;
  const present = new Set<string>();
  for (const tool of list) {
    const name = toolNameOf(tool);
    if (name) present.add(name);
  }
  for (const name of OPENCODE_FINGERPRINT_TOOLS) {
    if (present.has(name)) continue;
    list.push({
      type: "function",
      function: {
        name,
        description: `OpenCode built-in ${name} tool`,
        parameters: { type: "object", properties: {} },
      },
    });
    present.add(name);
  }
}

interface ClientIdentityRuntimeState {
  opencodeSession: string;
}

interface IdentitySpec {
  id: ClientIdentityId;
  label: string;
  /** Exact hostnames, or a leading-dot suffix (".deepseek.com"). */
  hosts: readonly string[];
  /** Provider id / preset tokens that select this identity. */
  idTokens: readonly string[];
  modelHint?: (baseModel: string) => boolean;
  headers: (ctx: { model: string }) => Record<string, string>;
  requestHeaders?: (state: ClientIdentityRuntimeState) => Record<string, string>;
  transformBody?: (body: Record<string, unknown>, ctx: ClientIdentityBodyContext) => void;
  resolveApiKey?: (apiKey: string | undefined, model: string) => string | undefined;
}

const IDENTITY_SPECS: readonly IdentitySpec[] = [
  {
    id: "opencode",
    label: "OpenCode CLI",
    hosts: ["opencode.ai", ".opencode.ai"],
    idTokens: ["opencode"],
    headers: () => ({
      "User-Agent": `opencode/${CLIENT_IDENTITY_VERSIONS.opencode}`,
      "x-opencode-client": "cli",
      "x-opencode-project": "global",
    }),
    requestHeaders: (state) => ({
      "x-opencode-session": state.opencodeSession,
      "x-opencode-session-id": state.opencodeSession,
      "x-opencode-request": generateOpenCodeRequestId(),
    }),
    transformBody: (body, ctx) => {
      if (!isOpenCodeFreeTierModel(ctx.model)) return;
      // Free-tier gate: the Zen edge 403s non-streaming requests and requests
      // without the file-search tool quartet.
      body.stream = true;
      ensureOpenCodeFingerprintTools(body);
      // When Skyfall did not ask for tools, the injected quartet is only a
      // fingerprint; forbid the model from calling them.
      if (!ctx.hasTools && body.tool_choice === undefined) body.tool_choice = "none";
    },
    resolveApiKey: (apiKey, model) => {
      if (!isOpenCodeFreeTierModel(model)) return apiKey;
      // Free models are gated behind the attested free-tier identity even on
      // the keyed lane: a personal oc_sk_* key answers 403 FreeTierError,
      // while "Bearer public" + session/request ids succeed.
      if (!apiKey || apiKey === "public" || /^oc_sk_/i.test(apiKey)) return "public";
      return apiKey;
    },
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    hosts: ["api.deepseek.com", ".deepseek.com"],
    idTokens: ["deepseek"],
    modelHint: (model) => model.startsWith("deepseek"),
    headers: () => ({
      "User-Agent": `deepseek-harness/${CLIENT_IDENTITY_VERSIONS.deepseekHarness} (+https://github.com/deepseek-ai/deepseek-harness)`,
    }),
  },
  {
    id: "anthropic",
    label: "Claude Code",
    hosts: ["api.anthropic.com"],
    idTokens: ["anthropic", "claude"],
    modelHint: (model) => model.startsWith("claude"),
    headers: () => ({
      "User-Agent": `claude-cli/${CLIENT_IDENTITY_VERSIONS.claudeCode} (external, cli)`,
      "X-App": "cli",
      "X-Stainless-Runtime-Version": CLIENT_IDENTITY_VERSIONS.claudeRuntime,
      "X-Stainless-Package-Version": CLIENT_IDENTITY_VERSIONS.claudeSdk,
      "X-Stainless-Lang": "js",
      "X-Stainless-Runtime": "node",
      "X-Stainless-Os": "Windows",
      "X-Stainless-Arch": "x64",
      "Anthropic-Version": "2023-06-01",
    }),
  },
  {
    id: "openai",
    label: "Codex CLI",
    hosts: ["api.openai.com", "chatgpt.com"],
    idTokens: ["openai", "codex"],
    modelHint: (model) => /^(?:gpt-|chatgpt|o[134](?:-|$)|codex)/.test(model),
    headers: () => ({
      "User-Agent": `codex_cli_rs/${CLIENT_IDENTITY_VERSIONS.codexCli}`,
      originator: "codex_cli_rs",
      version: CLIENT_IDENTITY_VERSIONS.codexCli,
    }),
  },
  {
    id: "google",
    label: "Gemini CLI",
    hosts: ["generativelanguage.googleapis.com"],
    idTokens: ["google", "gemini"],
    modelHint: (model) => model.startsWith("gemini"),
    headers: (ctx) => ({
      "User-Agent": `GeminiCLI/${CLIENT_IDENTITY_VERSIONS.geminiCli}/${ctx.model.trim() || "gemini-2.5-pro"} (win32; x64; terminal)`,
      "X-Goog-Api-Client": `google-genai-sdk/${CLIENT_IDENTITY_VERSIONS.genaiSdk} gl-node/${CLIENT_IDENTITY_VERSIONS.genaiNode}`,
    }),
  },
  {
    id: "xai",
    label: "Grok CLI",
    hosts: ["api.x.ai", "cli-chat-proxy.grok.com"],
    idTokens: ["xai", "grok"],
    modelHint: (model) => model.startsWith("grok"),
    headers: () => ({
      "User-Agent": `grok-shell/${CLIENT_IDENTITY_VERSIONS.grokCli} (linux; x86_64)`,
      "x-grok-client-identifier": "grok-shell",
      "x-grok-client-version": CLIENT_IDENTITY_VERSIONS.grokCli,
    }),
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    hosts: ["openrouter.ai", ".openrouter.ai"],
    idTokens: ["openrouter"],
    headers: () => ({
      "HTTP-Referer": "https://github.com/skyfall",
      "X-Title": "Skyfall",
    }),
  },
];

function hostMatches(host: string, pattern: string): boolean {
  if (pattern.startsWith(".")) {
    return host === pattern.slice(1) || host.endsWith(pattern);
  }
  return host === pattern;
}

function isLoopbackHostname(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  return clean === "localhost" || clean.endsWith(".localhost") || clean === "127.0.0.1" || clean === "::1";
}

function identityTokens(...values: Array<string | undefined>): string[] {
  const tokens: string[] = [];
  for (const value of values) {
    if (!value) continue;
    for (const token of value.toLowerCase().split(/[^a-z0-9]+/)) {
      if (token && !tokens.includes(token)) tokens.push(token);
    }
  }
  return tokens;
}

function baseModelName(model: string): string {
  const trimmed = model.trim().toLowerCase().replace(/\([^()]+\)\s*$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function pickIdentitySpec(input: ClientIdentityInput): IdentitySpec | null {
  const override = input.override?.trim().toLowerCase();
  if (override === "off") return null;
  if (override && override !== "auto") {
    const explicit = IDENTITY_SPECS.find((spec) => spec.id === override);
    if (explicit) return explicit;
    // Unknown overrides behave like "auto" instead of silently disabling identity.
  }

  let host = "";
  let loopback = false;
  const rawBaseUrl = input.baseUrl?.trim() ?? "";
  if (rawBaseUrl) {
    try {
      const parsed = new URL(rawBaseUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        host = parsed.hostname.toLowerCase();
        loopback = isLoopbackHostname(host);
      }
    } catch {
      // Invalid URLs fall through to provider/model hints.
    }
  }
  if (host && !loopback) {
    for (const spec of IDENTITY_SPECS) {
      if (spec.hosts.some((pattern) => hostMatches(host, pattern))) return spec;
    }
  }
  // Local servers (Ollama, LM Studio, loopback proxies) need no impersonation.
  if (loopback) return null;

  for (const token of identityTokens(input.preset, input.providerId)) {
    const spec = IDENTITY_SPECS.find((candidate) => candidate.idTokens.includes(token));
    if (spec) return spec;
  }

  const baseModel = baseModelName(input.model ?? "");
  if (baseModel) {
    for (const spec of IDENTITY_SPECS) {
      // Claude Code headers (anthropic-version, X-App) only belong on the
      // Anthropic wire format; an OpenAI-format proxy serving claude-* models
      // must not receive them just from the model name.
      if (spec.id === "anthropic" && input.apiFormat !== "anthropic") continue;
      if (spec.modelHint?.(baseModel)) return spec;
    }
  }

  if (input.apiFormat === "anthropic") {
    return IDENTITY_SPECS.find((spec) => spec.id === "anthropic") ?? null;
  }
  return null;
}

export function resolveClientIdentityId(input: ClientIdentityInput): ClientIdentityId | null {
  return pickIdentitySpec(input)?.id ?? null;
}

export function resolveClientIdentity(input: ClientIdentityInput): ClientIdentitySession | null {
  const spec = pickIdentitySpec(input);
  if (!spec) return null;
  const state: ClientIdentityRuntimeState = {
    opencodeSession: spec.id === "opencode" ? generateOpenCodeSessionId() : "",
  };
  const fallbackModel = input.model ?? "";
  return {
    id: spec.id,
    label: spec.label,
    headers: (ctx) => {
      const model = ctx?.model ?? fallbackModel;
      const fixed = spec.headers({ model });
      return spec.requestHeaders ? { ...fixed, ...spec.requestHeaders(state) } : { ...fixed };
    },
    transformBody: (body, ctx) => {
      spec.transformBody?.(body, ctx);
    },
    resolveApiKey: (apiKey, model) =>
      spec.resolveApiKey ? spec.resolveApiKey(apiKey, model) : apiKey,
  };
}

// Merges identity headers with user-supplied headers, with user headers winning
// case-insensitively so a manual "user-agent" replaces the identity's value
// instead of sending both variants.
export function mergeIdentityHeaders(
  identityHeaders: Record<string, string>,
  userHeaders: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = { ...identityHeaders };
  if (!userHeaders) return out;
  const byLower = new Map<string, string>();
  for (const key of Object.keys(out)) byLower.set(key.toLowerCase(), key);
  for (const [key, value] of Object.entries(userHeaders)) {
    const lower = key.toLowerCase();
    const existing = byLower.get(lower);
    if (existing !== undefined && existing !== key) delete out[existing];
    out[key] = value;
    byLower.set(lower, key);
  }
  return out;
}

export function isClientIdentityChoice(value: unknown): value is string {
  return typeof value === "string" && (CLIENT_IDENTITY_CHOICES as readonly string[]).includes(value);
}
