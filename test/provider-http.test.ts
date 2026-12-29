import assert from "node:assert/strict";
import test from "node:test";
import {
  candidateOpenAIChatUrls,
  candidateOpenAIModelsUrls,
  describeNetworkError,
  hasVersionOrEndpointPath,
  isAnthropicCompatible,
  normalizeBaseUrl,
  resolveAnthropicMessagesUrl,
  resolveAnthropicModelsUrl,
} from "../src/providers/http.ts";

test("http: normalizeBaseUrl trims whitespace and trailing slashes", () => {
  assert.equal(normalizeBaseUrl("  https://api.openai.com/v1///  "), "https://api.openai.com/v1");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:11434/"), "http://127.0.0.1:11434");
});

test("http: hasVersionOrEndpointPath detects bare origins vs versioned paths", () => {
  assert.equal(hasVersionOrEndpointPath("https://api.deepseek.com"), false);
  assert.equal(hasVersionOrEndpointPath("https://api.deepseek.com/"), false);
  assert.equal(hasVersionOrEndpointPath("https://api.deepseek.com/v1"), true);
  assert.equal(hasVersionOrEndpointPath("https://generativelanguage.googleapis.com/v1beta/openai"), true);
});

test("http: candidateOpenAIChatUrls & candidateOpenAIModelsUrls add /v1 fallback for bare origins", () => {
  assert.deepEqual(candidateOpenAIChatUrls("https://api.deepseek.com"), [
    "https://api.deepseek.com/chat/completions",
    "https://api.deepseek.com/v1/chat/completions",
  ]);
  assert.deepEqual(candidateOpenAIChatUrls("https://api.deepseek.com/v1"), [
    "https://api.deepseek.com/v1/chat/completions",
  ]);
  assert.deepEqual(candidateOpenAIModelsUrls("http://127.0.0.1:1234"), [
    "http://127.0.0.1:1234/models",
    "http://127.0.0.1:1234/v1/models",
  ]);
  assert.deepEqual(candidateOpenAIModelsUrls("http://127.0.0.1:1234/v1"), [
    "http://127.0.0.1:1234/v1/models",
  ]);
});

test("http: resolveAnthropicMessagesUrl & resolveAnthropicModelsUrl add /v1 for bare origins", () => {
  assert.equal(
    resolveAnthropicMessagesUrl("https://api.anthropic.com"),
    "https://api.anthropic.com/v1/messages",
  );
  assert.equal(
    resolveAnthropicModelsUrl("https://api.anthropic.com"),
    "https://api.anthropic.com/v1/models",
  );
  assert.equal(
    resolveAnthropicMessagesUrl("https://proxy.example/custom/v1"),
    "https://proxy.example/custom/v1/messages",
  );
  assert.equal(
    resolveAnthropicMessagesUrl("https://proxy.example/custom/v1/messages"),
    "https://proxy.example/custom/v1/messages",
  );
});

test("http: isAnthropicCompatible detects apiFormat, preset, id, host, and /messages path", () => {
  assert.equal(isAnthropicCompatible({ apiFormat: "anthropic" }), true);
  assert.equal(isAnthropicCompatible({ preset: "anthropic" }), true);
  assert.equal(isAnthropicCompatible({ id: "anthropic" }), true);
  assert.equal(isAnthropicCompatible({ baseUrl: "https://api.anthropic.com/v1" }), true);
  assert.equal(isAnthropicCompatible({ baseUrl: "https://my-proxy.example/v1/messages" }), true);
  assert.equal(
    isAnthropicCompatible({ id: "openai", preset: "openai", baseUrl: "https://api.openai.com/v1" }),
    false,
  );
});

test("http: describeNetworkError unwraps nested cause codes instead of opaque fetch failed", () => {
  const dnsErr = new TypeError("fetch failed", {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.bad.example"), {
      code: "ENOTFOUND",
    }),
  });
  const dnsMsg = describeNetworkError(dnsErr);
  assert.match(dnsMsg, /ENOTFOUND/);
  assert.match(dnsMsg, /DNS/i);

  const refusedErr = new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), {
      code: "ECONNREFUSED",
    }),
  });
  const refusedMsg = describeNetworkError(refusedErr);
  assert.match(refusedMsg, /ECONNREFUSED/);
  assert.match(refusedMsg, /refused/i);

  const certErr = new TypeError("fetch failed", {
    cause: Object.assign(new Error("certificate has expired"), {
      code: "CERT_HAS_EXPIRED",
    }),
  });
  assert.match(describeNetworkError(certErr), /CERT_HAS_EXPIRED/);

  const proxyErr = new Error("net::ERR_PROXY_CONNECTION_FAILED");
  assert.match(describeNetworkError(proxyErr), /Proxy connection failed/i);

  const deepErr = new Error("fetch failed", {
    cause: new Error("outer", {
      cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    }),
  });
  assert.match(describeNetworkError(deepErr), /ECONNRESET/);
});
