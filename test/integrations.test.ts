import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig, mergeConfig } from "../src/config/schema.ts";
import { FileSecretVault } from "../src/config/vault.ts";
import { AgentHost, type ProviderFactoryInput } from "../src/desktop/host.ts";
import type { HostChannel } from "../src/desktop/bridge.ts";
import { DEFAULT_CLI_URL, runCli, type CliIo } from "../src/integrations/cli-client.ts";
import {
  handleMcpMessage,
  MCP_DEFAULT_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
  MCP_TOOLS,
  type IntegrationApi,
  type IntegrationRunResult,
  type IntegrationStatusSnapshot,
  type McpOutcome,
} from "../src/integrations/mcp.ts";
import {
  INTEGRATION_HOST,
  INTEGRATION_TOKEN_VAULT_KEY,
  isValidIntegrationToken,
  LocalIntegrationServer,
  MAX_INTEGRATION_BODY_BYTES,
} from "../src/integrations/server.ts";
import type { PlannerProvider } from "../src/providers/types.ts";
import { createTestCipher } from "./support.ts";

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

function sampleStatus(): IntegrationStatusSnapshot {
  return {
    appVersion: "0.0.1",
    mode: "dry_run",
    agent: {
      running: false,
      lastFinished: { status: "done", executed: 3, turns: 1, message: "bitti", at: 1700 },
    },
    helper: { running: true, armed: true, dryRun: true, hookActive: false },
    killSwitch: { armed: true },
    privacy: { localOnly: false, telemetry: false, shareFramesWithCloud: false },
    providers: [
      { id: "opencode-zen", model: "deepseek-v4.1-flash-free", local: false, active: true, blockers: [] },
      { id: "ollama", model: "qwen2.5vl:7b", local: true, active: false, blockers: [] },
    ],
    perception: { active: true, fps: 58.4, targets: 4, frames: 12 },
  };
}

function makeApi(options: { run?: (task: unknown) => IntegrationRunResult } = {}) {
  const runCalls: unknown[] = [];
  let cancelCalls = 0;
  let statusCalls = 0;
  const api: IntegrationApi = {
    status: () => {
      statusCalls++;
      return sampleStatus();
    },
    run: (task) => {
      runCalls.push(task);
      return options.run ? options.run(task) : { accepted: true };
    },
    cancel: () => {
      cancelCalls++;
      return { wasRunning: true };
    },
  };
  return {
    api,
    runCalls,
    cancelCalls: () => cancelCalls,
    statusCalls: () => statusCalls,
  };
}

interface HttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  json: any;
}

function httpJson(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const body = options.body;
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function jsonHeaders(authorization: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${authorization}`, "content-type": "application/json", ...extra };
}

function mcpRequest(port: number, token: string, message: unknown, headers: Record<string, string> = {}) {
  return httpJson(port, {
    method: "POST",
    path: "/mcp",
    headers: jsonHeaders(token, headers),
    body: JSON.stringify(message),
  });
}

function expectResponse(outcome: McpOutcome): Record<string, unknown> {
  assert.equal(outcome.kind, "response");
  if (outcome.kind !== "response") throw new Error("unreachable");
  return outcome.body;
}

/* ---------- Token format and stateless MCP handler ---------- */

test("integration tokens are 32 random bytes encoded as base64url", () => {
  const token = newToken();
  assert.equal(token.length, 43);
  assert.equal(isValidIntegrationToken(token), true);
  assert.equal(isValidIntegrationToken(newToken()), true);
  for (const bad of [
    undefined,
    null,
    "",
    "short",
    token.slice(0, 42),
    `${token}A`,
    `+${token.slice(1)}`,
    `${token.slice(0, 42)}/`,
    `é${token.slice(1)}`,
    12345,
    {},
  ]) {
    assert.equal(isValidIntegrationToken(bad), false, `should reject ${String(bad)}`);
  }
});

test("mcp: stateless JSON-RPC handlers expose only status, run and cancel", () => {
  const accepted = makeApi();
  const context = { api: accepted.api, version: "0.0.1" };

  // initialize negotiates a supported version and falls back to the default.
  for (const version of MCP_PROTOCOL_VERSIONS) {
    const body = expectResponse(
      handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: "init",
          method: "initialize",
          params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "t", version: "1" } },
        },
        context,
      ),
    );
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.id, "init");
    const result = body.result as {
      protocolVersion: string;
      capabilities: { tools: object };
      serverInfo: { name: string; version: string };
      instructions: string;
    };
    assert.equal(result.protocolVersion, version);
    assert.deepEqual(result.capabilities, { tools: {} });
    assert.equal(result.serverInfo.name, "skyfall");
    assert.equal(result.serverInfo.version, "0.0.1");
    assert.ok(result.instructions.includes("approval"));
  }
  const fallback = expectResponse(
    handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } },
      context,
    ),
  );
  assert.equal(
    (fallback.result as { protocolVersion: string }).protocolVersion,
    MCP_DEFAULT_PROTOCOL_VERSION,
  );
  const noParams = expectResponse(
    handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "initialize" }, context),
  );
  assert.equal(
    (noParams.result as { protocolVersion: string }).protocolVersion,
    MCP_DEFAULT_PROTOCOL_VERSION,
  );

  // Notifications are accepted silently (no JSON-RPC response).
  assert.deepEqual(
    handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, context),
    { kind: "notification" },
  );

  // ping
  assert.deepEqual(
    expectResponse(handleMcpMessage({ jsonrpc: "2.0", id: 3, method: "ping" }, context)).result,
    {},
  );

  // tools/list never exposes an approval tool.
  const listed = expectResponse(
    handleMcpMessage({ jsonrpc: "2.0", id: 4, method: "tools/list" }, context),
  );
  const tools = (listed.result as { tools: { name: string; inputSchema: unknown }[] }).tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["skyfall_status", "skyfall_run", "skyfall_cancel"],
  );
  assert.deepEqual(
    tools.map((tool) => tool.name),
    MCP_TOOLS.map((tool) => tool.name),
  );
  assert.equal(tools.some((tool) => /approv/i.test(tool.name)), false);
  assert.equal(accepted.runCalls.length, 0);
  assert.equal(accepted.cancelCalls(), 0);
  assert.equal(accepted.statusCalls(), 0);

  // tools/call skyfall_status returns the snapshot as JSON text.
  const statusCall = expectResponse(
    handleMcpMessage(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "skyfall_status", arguments: {} } },
      context,
    ),
  );
  const statusResult = statusCall.result as {
    content: { type: string; text: string }[];
    isError: boolean;
  };
  assert.equal(statusResult.isError, false);
  assert.equal(statusResult.content[0]?.type, "text");
  assert.deepEqual(JSON.parse(statusResult.content[0]!.text), sampleStatus());
  assert.equal(accepted.statusCalls(), 1);

  // tools/call skyfall_run hands the task to the host gate.
  const runCall = expectResponse(
    handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "skyfall_run", arguments: { task: "open notepad" } },
      },
      context,
    ),
  );
  const runResult = runCall.result as {
    content: { type: string; text: string }[];
    isError: boolean;
  };
  assert.equal(runResult.isError, false);
  assert.deepEqual(JSON.parse(runResult.content[0]!.text), { accepted: true });
  assert.deepEqual(accepted.runCalls, ["open notepad"]);

  // tools/call skyfall_cancel reports the host result.
  const cancelCall = expectResponse(
    handleMcpMessage(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "skyfall_cancel", arguments: {} } },
      context,
    ),
  );
  const cancelResult = cancelCall.result as {
    content: { type: string; text: string }[];
    isError: boolean;
  };
  assert.equal(cancelResult.isError, false);
  assert.deepEqual(JSON.parse(cancelResult.content[0]!.text), { ok: true, wasRunning: true });
  assert.equal(accepted.cancelCalls(), 1);

  // Rejected runs surface as tool errors (isError: true), not protocol errors.
  const rejected = makeApi({
    run: () => ({ accepted: false, code: "consent_required", message: "Consent is required." }),
  });
  const rejectedCall = expectResponse(
    handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "skyfall_run", arguments: { task: "open notepad" } },
      },
      { api: rejected.api, version: "0.0.1" },
    ),
  );
  const rejectedResult = rejectedCall.result as {
    content: { type: string; text: string }[];
    isError: boolean;
  };
  assert.equal(rejectedResult.isError, true);
  assert.deepEqual(JSON.parse(rejectedResult.content[0]!.text), {
    accepted: false,
    code: "consent_required",
    message: "Consent is required.",
  });
  assert.deepEqual(rejected.runCalls, ["open notepad"]);

  // JSON-RPC validation errors.
  const invalid = expectResponse(handleMcpMessage(null, context));
  assert.deepEqual(invalid.error, { code: -32600, message: "Invalid Request" });
  assert.equal(invalid.id, null);
  for (const message of [
    [],
    { jsonrpc: "1.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", id: 1 },
    { jsonrpc: "2.0", id: 1, method: 42 },
    { jsonrpc: "2.0", id: { nested: true }, method: "ping" },
    { jsonrpc: "2.0", id: 1, method: "" },
  ]) {
    const body = expectResponse(handleMcpMessage(message, context));
    assert.equal((body.error as { code: number }).code, -32600, JSON.stringify(message));
  }
  const badParams = expectResponse(
    handleMcpMessage({ jsonrpc: "2.0", id: 9, method: "ping", params: [] }, context),
  );
  assert.equal((badParams.error as { code: number }).code, -32602);
  const unknownMethod = expectResponse(
    handleMcpMessage({ jsonrpc: "2.0", id: 10, method: "resources/list" }, context),
  );
  assert.equal((unknownMethod.error as { code: number }).code, -32601);
  const missingTool = expectResponse(
    handleMcpMessage({ jsonrpc: "2.0", id: 11, method: "tools/call", params: {} }, context),
  );
  assert.equal((missingTool.error as { code: number }).code, -32602);
  const unknownTool = expectResponse(
    handleMcpMessage(
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "approve_action" } },
      context,
    ),
  );
  assert.equal((unknownTool.error as { code: number }).code, -32602);
  assert.equal(accepted.runCalls.length, 1);
  const badArgs = expectResponse(
    handleMcpMessage(
      { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "skyfall_run", arguments: [] } },
      context,
    ),
  );
  assert.equal((badArgs.error as { code: number }).code, -32602);
  assert.equal(accepted.runCalls.length, 1);
  // A null id is a valid request id, not a notification.
  const nullId = expectResponse(
    handleMcpMessage({ jsonrpc: "2.0", id: null, method: "ping" }, context),
  );
  assert.equal(nullId.id, null);
  assert.deepEqual(nullId.result, {});
});

/* ---------- Loopback HTTP server ---------- */

test("integration server: bearer auth, Host/Origin checks and request validation", async (t) => {
  const token = newToken();
  const flags = { mcp: true, cli: true };
  const { api, runCalls, cancelCalls } = makeApi();
  const server = new LocalIntegrationServer({
    port: 0,
    getToken: () => token,
    mcpEnabled: () => flags.mcp,
    cliEnabled: () => flags.cli,
    api,
    version: "0.0.1",
  });
  t.after(() => server.stop());
  await server.start();
  assert.equal(server.listening, true);
  assert.equal(server.host, INTEGRATION_HOST);
  const port = server.port;
  assert.ok(port > 0);
  const auth = { authorization: `Bearer ${token}` };

  // Missing, malformed and wrong tokens are all 401.
  for (const headers of [
    {},
    { authorization: "Bearer" },
    { authorization: "Basic dXNlcjpwYXNz" },
    { authorization: `Bearer ${newToken()}` },
    { authorization: `Bearer ${token}x` },
    { authorization: `Bearer ${token.slice(0, 42)}` },
  ]) {
    const res = await httpJson(port, { path: "/v1/status", headers });
    assert.equal(res.status, 401, JSON.stringify(headers));
    assert.equal(res.json.error, "unauthorized");
    assert.match(String(res.headers["www-authenticate"]), /^Bearer /);
    assert.equal(res.headers["cache-control"], "no-store");
  }

  // DNS-rebinding style Host headers and any browser Origin are rejected.
  const badHost = await httpJson(port, {
    path: "/v1/status",
    headers: { ...auth, host: "evil.example" },
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.json.error, "forbidden_host");
  const badHostPort = await httpJson(port, {
    path: "/v1/status",
    headers: { ...auth, host: `127.0.0.1:${port + 1}` },
  });
  assert.equal(badHostPort.status, 403);
  const badOrigin = await httpJson(port, {
    path: "/v1/status",
    headers: { ...auth, origin: "http://evil.example" },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.json.error, "forbidden_origin");
  const nullOrigin = await httpJson(port, {
    path: "/v1/status",
    headers: { ...auth, origin: "null" },
  });
  assert.equal(nullOrigin.status, 403);
  assert.equal(nullOrigin.json.error, "forbidden_origin");

  // Authorized status request returns the snapshot without echoing the token.
  const status = await httpJson(port, { path: "/v1/status", headers: auth });
  assert.equal(status.status, 200);
  assert.deepEqual(status.json, { ok: true, status: sampleStatus() });
  assert.equal(status.headers["cache-control"], "no-store");
  assert.equal(status.headers["x-content-type-options"], "nosniff");
  assert.match(String(status.headers["content-type"]), /^application\/json/);
  assert.equal(status.body.includes(token), false);

  // Unknown paths and methods.
  const unknown = await httpJson(port, { path: "/v1/admin", headers: auth });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error, "not_found");
  const statusPost = await httpJson(port, { method: "POST", path: "/v1/status", headers: auth });
  assert.equal(statusPost.status, 405);
  assert.equal(statusPost.headers.allow, "GET");
  const mcpGet = await httpJson(port, { path: "/mcp", headers: auth });
  assert.equal(mcpGet.status, 405);
  assert.equal(mcpGet.headers.allow, "POST");

  // Content type and JSON validation on /mcp.
  const wrongType = await httpJson(port, {
    method: "POST",
    path: "/mcp",
    headers: { ...auth, "content-type": "text/plain" },
    body: "{}",
  });
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.json.error, "unsupported_media_type");
  const invalidJson = await httpJson(port, {
    method: "POST",
    path: "/mcp",
    headers: jsonHeaders(token),
    body: "{not json",
  });
  assert.equal(invalidJson.status, 400);
  assert.equal(invalidJson.json.jsonrpc, "2.0");
  assert.equal(invalidJson.json.error.code, -32700);
  assert.equal(invalidJson.json.id, null);
  const mediaTypeParams = await httpJson(port, {
    method: "POST",
    path: "/mcp",
    headers: { ...auth, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(mediaTypeParams.status, 200);
  assert.deepEqual(mediaTypeParams.json, { jsonrpc: "2.0", id: 1, result: {} });

  // Oversized bodies are rejected before parsing.
  const oversized = await httpJson(port, {
    method: "POST",
    path: "/v1/run",
    headers: jsonHeaders(token),
    body: `{"task":"${"x".repeat(MAX_INTEGRATION_BODY_BYTES)}"}`,
  });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.json.error, "payload_too_large");
  assert.equal(runCalls.length, 0);

  // MCP HTTP flow: initialize, notification (202), tools/list and tools/call.
  const init = await mcpRequest(port, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, "2025-03-26");
  const notification = await mcpRequest(port, token, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notification.status, 202);
  assert.equal(notification.body, "");
  const called = await mcpRequest(port, token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "skyfall_run", arguments: { task: "open notepad" } },
  });
  assert.equal(called.status, 200);
  assert.equal(called.json.result.isError, false);
  assert.deepEqual(JSON.parse(called.json.result.content[0].text), { accepted: true });
  assert.deepEqual(runCalls, ["open notepad"]);

  // CLI routes: method, content type, JSON and body shape validation.
  const runGet = await httpJson(port, { method: "GET", path: "/v1/run", headers: auth });
  assert.equal(runGet.status, 405);
  assert.equal(runGet.headers.allow, "POST");
  const cancelGet = await httpJson(port, { method: "GET", path: "/v1/cancel", headers: auth });
  assert.equal(cancelGet.status, 405);
  const runWrongType = await httpJson(port, {
    method: "POST",
    path: "/v1/run",
    headers: { ...auth, "content-type": "text/plain" },
    body: '{"task":"x"}',
  });
  assert.equal(runWrongType.status, 415);
  const runBadJson = await httpJson(port, {
    method: "POST",
    path: "/v1/run",
    headers: jsonHeaders(token),
    body: "{",
  });
  assert.equal(runBadJson.status, 400);
  assert.equal(runBadJson.json.error, "invalid_json");
  for (const body of ["[]", "null", '"task"', "42"]) {
    const res = await httpJson(port, {
      method: "POST",
      path: "/v1/run",
      headers: jsonHeaders(token),
      body,
    });
    assert.equal(res.status, 400, body);
    assert.equal(res.json.error, "invalid_body");
  }
  const calledCli = await httpJson(port, {
    method: "POST",
    path: "/v1/run",
    headers: jsonHeaders(token),
    body: JSON.stringify({ task: "second task" }),
  });
  assert.equal(calledCli.status, 200);
  assert.deepEqual(calledCli.json, { accepted: true });
  assert.deepEqual(runCalls, ["open notepad", "second task"]);
  const cancelled = await httpJson(port, {
    method: "POST",
    path: "/v1/cancel",
    headers: jsonHeaders(token),
    body: "{}",
  });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(cancelled.json, { ok: true, wasRunning: true });
  assert.equal(cancelCalls(), 1);

  // Route gating: disabled features are unreachable even with a valid token.
  flags.mcp = false;
  const mcpOff = await mcpRequest(port, token, { jsonrpc: "2.0", id: 3, method: "ping" });
  assert.equal(mcpOff.status, 404);
  assert.equal(mcpOff.json.error, "integration_disabled");
  const cliStillOn = await httpJson(port, { path: "/v1/status", headers: auth });
  assert.equal(cliStillOn.status, 200);

  flags.mcp = true;
  flags.cli = false;
  const cliOff = await httpJson(port, { path: "/v1/status", headers: auth });
  assert.equal(cliOff.status, 404);
  assert.equal(cliOff.json.error, "integration_disabled");
  const cliOffRun = await httpJson(port, {
    method: "POST",
    path: "/v1/run",
    headers: jsonHeaders(token),
    body: '{"task":"x"}',
  });
  assert.equal(cliOffRun.status, 404);
  assert.equal(runCalls.length, 2);
  const mcpOn = await mcpRequest(port, token, { jsonrpc: "2.0", id: 4, method: "ping" });
  assert.equal(mcpOn.status, 200);
  assert.deepEqual(mcpOn.json, { jsonrpc: "2.0", id: 4, result: {} });

  flags.mcp = false;
  flags.cli = false;
  const bothOff = await mcpRequest(port, token, { jsonrpc: "2.0", id: 5, method: "ping" });
  assert.equal(bothOff.status, 404);
  assert.equal(bothOff.json.error, "integration_disabled");

  await server.stop();
  assert.equal(server.listening, false);
  await assert.rejects(httpJson(port, { path: "/v1/status", headers: auth }));
  await server.stop();
});

test("integration server: reports address conflicts and rebinds once the port is free", async (t) => {
  const token = newToken();
  const flags = { mcp: true, cli: true };
  const first = new LocalIntegrationServer({
    port: 0,
    getToken: () => token,
    mcpEnabled: () => flags.mcp,
    cliEnabled: () => flags.cli,
    api: makeApi().api,
    version: "0.0.1",
  });
  t.after(() => first.stop());
  await first.start();
  const port = first.port;
  const second = new LocalIntegrationServer({
    port,
    getToken: () => token,
    mcpEnabled: () => flags.mcp,
    cliEnabled: () => flags.cli,
    api: makeApi().api,
    version: "0.0.1",
  });
  t.after(() => second.stop());
  await assert.rejects(
    second.start(),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EADDRINUSE",
  );
  assert.equal(second.listening, false);
  assert.equal(second.port, port);

  const auth = { authorization: `Bearer ${token}` };
  const firstStatus = await httpJson(port, { path: "/v1/status", headers: auth });
  assert.equal(firstStatus.status, 200);

  await first.stop();
  await second.start();
  assert.equal(second.listening, true);
  assert.equal(second.port, port);
  const secondStatus = await httpJson(port, { path: "/v1/status", headers: auth });
  assert.equal(secondStatus.status, 200);
  assert.deepEqual(secondStatus.json, { ok: true, status: sampleStatus() });
});

/* ---------- CLI client ---------- */

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function mockFetch(
  handler: (request: CapturedRequest, index: number) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [key, value] of Object.entries(init.headers as Record<string, string>)) {
        headers[key.toLowerCase()] = value;
      }
    }
    const request: CapturedRequest = {
      url,
      method: init?.method ?? "GET",
      headers,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    requests.push(request);
    return await handler(request, requests.length - 1);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function captureCli(
  fetchImpl: typeof fetch,
  env: Record<string, string | undefined>,
  extra: Partial<CliIo> = {},
): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    fetchImpl,
    env,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    ...extra,
  };
  return { io, out, err };
}

test("cli: requires a token and accepts only loopback HTTP bridge URLs", async () => {
  const token = newToken();
  const { fetchImpl, requests } = mockFetch(() => jsonResponse({ ok: true, status: sampleStatus() }));

  // Help needs no token and never touches the network.
  const help = captureCli(fetchImpl, {});
  assert.equal(await runCli(["--help"], help.io), 0);
  assert.match(help.out.join("\n"), /Kullanım:/);
  assert.match(help.out.join("\n"), /SKYFALL_TOKEN/);
  assert.equal(requests.length, 0);

  // Missing token is rejected before any request.
  const noToken = captureCli(fetchImpl, {});
  assert.equal(await runCli(["status"], noToken.io), 2);
  assert.match(noToken.err.join("\n"), /SKYFALL_TOKEN/);
  assert.equal(requests.length, 0);

  for (const bad of [
    "http://example.com:43110",
    "http://127.0.0.1.evil.example:43110",
    "https://127.0.0.1:43110",
    "ftp://127.0.0.1:43110",
    "http://user:pass@127.0.0.1:43110",
    "http://127.0.0.1:43110/v1",
    "http://127.0.0.1:43110/?x=1",
    "http://127.0.0.1:43110/#frag",
    "not a url",
  ]) {
    const { io, out, err } = captureCli(fetchImpl, { SKYFALL_TOKEN: token });
    assert.equal(await runCli(["--url", bad, "status"], io), 2, bad);
    assert.match(err.join("\n"), /loopback/, bad);
    assert.equal(out.length, 0);
    assert.equal(err.join("\n").includes("pass"), false, "must not echo URL credentials");
  }
  assert.equal(requests.length, 0);

  // A default-env URL is validated the same way.
  const badEnv = captureCli(fetchImpl, {
    SKYFALL_TOKEN: token,
    SKYFALL_URL: "https://127.0.0.1:43110",
  });
  assert.equal(await runCli(["status"], badEnv.io), 2);
  assert.equal(requests.length, 0);

  // Loopback spellings normalize to 127.0.0.1, since the bridge only accepts that Host.
  for (const [argv, env, expected] of [
    [["status"], { SKYFALL_TOKEN: token }, `${DEFAULT_CLI_URL}/v1/status`],
    [["--url", "http://localhost:43110", "status"], { SKYFALL_TOKEN: token }, "http://127.0.0.1:43110/v1/status"],
    [["--url=http://[::1]:43110", "status"], { SKYFALL_TOKEN: token }, "http://127.0.0.1:43110/v1/status"],
    [["status"], { SKYFALL_TOKEN: token, SKYFALL_URL: "http://localhost:4444/" }, "http://127.0.0.1:4444/v1/status"],
    [["--url", "http://127.0.0.1:5000/", "status"], { SKYFALL_TOKEN: token }, "http://127.0.0.1:5000/v1/status"],
    [["status"], { SKYFALL_TOKEN: token, SKYFALL_URL: "http://127.0.0.1:5000" }, "http://127.0.0.1:5000/v1/status"],
  ] as [string[], Record<string, string>, string][]) {
    const { io, err } = captureCli(fetchImpl, env);
    assert.equal(await runCli(argv, io), 0, err.join("\n"));
    assert.equal(requests.at(-1)?.url, expected);
  }

  // Explicit --token wins over the environment; the token never reaches output.
  const envToken = newToken();
  const explicitToken = newToken();
  const explicit = captureCli(fetchImpl, { SKYFALL_TOKEN: envToken });
  assert.equal(await runCli(["--token", explicitToken, "status"], explicit.io), 0);
  assert.equal(requests.at(-1)?.headers.authorization, `Bearer ${explicitToken}`);
  assert.equal(
    `${explicit.out.join("\n")}\n${explicit.err.join("\n")}`.includes(explicitToken),
    false,
  );
  assert.equal(
    `${explicit.out.join("\n")}\n${explicit.err.join("\n")}`.includes(envToken),
    false,
  );

  // Argument and option validation.
  for (const argv of [
    ["status", "--wait", "5"],
    ["cancel", "--wait", "5"],
    ["run", "task", "--wait", "0"],
    ["run", "task", "--wait", "3601"],
    ["run", "task", "--wait=abc"],
    ["run", "task", "--wait=9999"],
    ["status", "extra"],
    ["cancel", "extra"],
    ["status", "--bogus"],
    ["--token"],
    ["--url"],
    ["run"],
    ["run", "   "],
    ["frobnicate"],
  ]) {
    const { io, err } = captureCli(fetchImpl, { SKYFALL_TOKEN: token });
    const code = await runCli(argv, io);
    assert.equal(code, 2, argv.join(" "));
    assert.ok(err.length > 0, argv.join(" "));
    assert.equal(err.join("\n").includes(token), false);
  }
  assert.equal(requests.length, 7);

  const empty = captureCli(fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli([], empty.io), 2);
  assert.match(empty.err.join("\n"), /Komut gerekli/);
});

test("cli: status formats human output and --json passes the server payload through", async () => {
  const token = newToken();
  const payload = { ok: true, status: sampleStatus() };
  const { fetchImpl, requests } = mockFetch(() => jsonResponse(payload));

  const human = captureCli(fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["status"], human.io), 0);
  assert.deepEqual(human.err, []);
  const text = human.out.join("\n");
  assert.match(text, /Skyfall 0\.0\.1 · mod: dry_run/);
  assert.match(text, /Ajan: boşta/);
  assert.match(text, /Son oturum: done · 3 adım · 1 tur · bitti/);
  assert.match(text, /Sağlayıcı: opencode-zen · deepseek-v4\.1-flash-free · bulut · hazır/);
  assert.match(text, /Yardımcı: çalışıyor \(dry-run\) · acil durdurma: hazır/);
  assert.match(text, /Gizlilik: bulut izinli · telemetri kapalı/);
  assert.match(text, /Algı: 58\.4 FPS · 4 hedef/);
  assert.equal(text.includes(token), false);
  assert.deepEqual(requests[0], {
    url: `${DEFAULT_CLI_URL}/v1/status`,
    method: "GET",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    },
  });

  const humanRunning = sampleStatus();
  const running = {
    ...humanRunning,
    mode: "drive" as const,
    agent: { running: true, currentTask: "Notepad'i aç" },
    helper: { running: false, armed: false },
    killSwitch: { armed: false },
    privacy: { localOnly: true, telemetry: false, shareFramesWithCloud: false },
    perception: { active: false, fps: 0, targets: 0, frames: 0 },
  };
  const runningMock = mockFetch(() => jsonResponse({ ok: true, status: running }));
  const runCapture = captureCli(runningMock.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["status"], runCapture.io), 0);
  const runText = runCapture.out.join("\n");
  assert.match(runText, /Skyfall 0\.0\.1 · mod: drive/);
  assert.match(runText, /Ajan: çalışıyor — Notepad'i aç/);
  assert.doesNotMatch(runText, /Son oturum/);
  assert.match(runText, /Yardımcı: kapalı · acil durdurma: devre dışı/);
  assert.match(runText, /Gizlilik: yalnızca yerel · telemetri kapalı/);
  assert.doesNotMatch(runText, /Algı:/);

  const asJson = captureCli(fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["status", "--json"], asJson.io), 0);
  assert.deepEqual(JSON.parse(asJson.out[0] ?? ""), payload);
  assert.equal(requests.length, 2);
});

test("cli: run, cancel, wait polling and error handling", async () => {
  const token = newToken();

  // Immediate run joins remaining positionals into one task.
  const accepted = mockFetch(() => jsonResponse({ accepted: true }));
  const runCapture = captureCli(accepted.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["run", "Notepad'i", "aç"], runCapture.io), 0);
  assert.deepEqual(runCapture.out, ["Görev kabul edildi."]);
  assert.deepEqual(runCapture.err, []);
  assert.equal(accepted.requests.length, 1);
  assert.equal(accepted.requests[0]?.url, `${DEFAULT_CLI_URL}/v1/run`);
  assert.equal(accepted.requests[0]?.method, "POST");
  assert.equal(accepted.requests[0]?.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(accepted.requests[0]!.body ?? ""), { task: "Notepad'i aç" });

  // Rejected runs exit non-zero and keep the server's code visible.
  const rejection = {
    accepted: false,
    code: "consent_required",
    message: "Cloud provider consent is required.",
  };
  const rejected = mockFetch(() => jsonResponse(rejection));
  const rejectedCapture = captureCli(rejected.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["run", "open notepad"], rejectedCapture.io), 1);
  assert.equal(rejectedCapture.out.length, 0);
  assert.match(rejectedCapture.err.join("\n"), /consent_required/);
  assert.equal(rejectedCapture.err.join("\n").includes(token), false);

  const rejectedJson = captureCli(rejected.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["run", "open notepad", "--json"], rejectedJson.io), 1);
  assert.deepEqual(JSON.parse(rejectedJson.out[0] ?? ""), rejection);
  assert.match(rejectedJson.err.join("\n"), /consent_required/);

  // HTTP error mapping and network failures.
  const unauthorized = mockFetch(() => jsonResponse({ error: "unauthorized" }, 401));
  const unauthorizedCapture = captureCli(unauthorized.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["status"], unauthorizedCapture.io), 1);
  assert.match(unauthorizedCapture.err.join("\n"), /Yetkisiz/);
  assert.equal(unauthorizedCapture.err.join("\n").includes(token), false);

  const disabled = mockFetch(() => jsonResponse({ error: "integration_disabled" }, 404));
  const disabledCapture = captureCli(disabled.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["status"], disabledCapture.io), 1);
  assert.match(disabledCapture.err.join("\n"), /integration_disabled/);

  const nonJsonError = mockFetch(() => new Response("boom", { status: 500 }));
  const nonJsonCapture = captureCli(nonJsonError.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["status"], nonJsonCapture.io), 1);
  assert.match(nonJsonCapture.err.join("\n"), /HTTP 500/);

  const network = mockFetch(() => {
    throw new TypeError("fetch failed");
  });
  const networkCapture = captureCli(network.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["run", "open notepad"], networkCapture.io), 1);
  assert.match(networkCapture.err.join("\n"), /ulaşılamadı/);
  assert.equal(networkCapture.err.join("\n").includes(token), false);

  const malformed = mockFetch(() => jsonResponse({ ok: true }));
  const malformedCapture = captureCli(malformed.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["status"], malformedCapture.io), 1);
  assert.match(malformedCapture.err.join("\n"), /beklenmeyen/);

  // cancel reports whether a task was running.
  for (const [payload, expected] of [
    [{ ok: true, wasRunning: true }, "Çalışan görev durduruluyor."],
    [{ ok: true, wasRunning: false }, "Çalışan görev yok."],
  ] as [{ ok: boolean; wasRunning: boolean }, string][]) {
    const cancel = mockFetch(() => jsonResponse(payload));
    const capture = captureCli(cancel.fetchImpl, { SKYFALL_TOKEN: token });
    assert.equal(await runCli(["cancel"], capture.io), 0);
    assert.deepEqual(capture.out, [expected]);
    assert.equal(cancel.requests[0]?.method, "POST");
    assert.equal(cancel.requests[0]?.url, `${DEFAULT_CLI_URL}/v1/cancel`);
    assert.deepEqual(JSON.parse(cancel.requests[0]?.body ?? ""), {});
  }
  const cancelJson = mockFetch(() => jsonResponse({ ok: true, wasRunning: true }));
  const cancelJsonCapture = captureCli(cancelJson.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["cancel", "--json"], cancelJsonCapture.io), 0);
  assert.deepEqual(JSON.parse(cancelJsonCapture.out[0] ?? ""), { ok: true, wasRunning: true });

  // --wait polls until the agent goes idle.
  const finalStatus: IntegrationStatusSnapshot = {
    ...sampleStatus(),
    agent: {
      running: false,
      lastFinished: { status: "done", executed: 2, turns: 1, message: "tamam", at: 2000 },
    },
  };
  const runningStatus: IntegrationStatusSnapshot = {
    ...sampleStatus(),
    agent: { running: true, currentTask: "open notepad" },
  };
  const polledStatuses = [runningStatus, runningStatus, finalStatus];
  let runCalls = 0;
  const waitMock = mockFetch((request) => {
    if (request.method === "POST" && request.url.endsWith("/v1/run")) {
      runCalls++;
      return jsonResponse({ accepted: true });
    }
    return jsonResponse({ ok: true, status: polledStatuses.shift() ?? finalStatus });
  });
  let clock = 0;
  const sleeps: number[] = [];
  const waitCapture = captureCli(
    waitMock.fetchImpl,
    { SKYFALL_TOKEN: token },
    {
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    },
  );
  assert.equal(await runCli(["run", "open", "notepad", "--wait", "5"], waitCapture.io), 0);
  assert.equal(runCalls, 1);
  assert.equal(waitMock.requests.length, 4);
  assert.equal(waitMock.requests[0]?.url, `${DEFAULT_CLI_URL}/v1/run`);
  assert.equal(waitMock.requests[1]?.method, "GET");
  assert.equal(waitMock.requests[1]?.url, `${DEFAULT_CLI_URL}/v1/status`);
  assert.deepEqual(sleeps, [500, 500]);
  assert.match(waitCapture.out.join("\n"), /Son oturum: done · 2 adım · 1 tur · tamam/);
  assert.deepEqual(waitCapture.err, []);

  // --wait --json emits one combined payload once idle.
  let runCallsJson = 0;
  const waitJsonMock = mockFetch((request) => {
    if (request.method === "POST") {
      runCallsJson++;
      return jsonResponse({ accepted: true });
    }
    return jsonResponse({ ok: true, status: finalStatus });
  });
  const waitJsonCapture = captureCli(waitJsonMock.fetchImpl, { SKYFALL_TOKEN: token });
  assert.equal(await runCli(["run", "open notepad", "--wait=5", "--json"], waitJsonCapture.io), 0);
  assert.equal(runCallsJson, 1);
  assert.equal(waitJsonMock.requests.length, 2);
  assert.deepEqual(JSON.parse(waitJsonCapture.out[0] ?? ""), {
    ok: true,
    accepted: true,
    status: finalStatus,
  });

  // --wait times out with a non-zero exit code and never hangs.
  const neverDone = mockFetch((request) => {
    if (request.method === "POST") return jsonResponse({ accepted: true });
    return jsonResponse({ ok: true, status: runningStatus });
  });
  let timeoutClock = 0;
  const timeoutSleeps: number[] = [];
  const timeoutCapture = captureCli(
    neverDone.fetchImpl,
    { SKYFALL_TOKEN: token },
    {
      now: () => timeoutClock,
      sleep: async (ms) => {
        timeoutSleeps.push(ms);
        timeoutClock += ms;
      },
    },
  );
  assert.equal(await runCli(["run", "open notepad", "--wait", "1"], timeoutCapture.io), 1);
  assert.equal(timeoutCapture.out.length, 0);
  assert.match(timeoutCapture.err.join("\n"), /1 saniye içinde tamamlanmadı/);
  assert.equal(neverDone.requests.length, 4);
  assert.deepEqual(timeoutSleeps, [500, 500]);
  assert.equal(timeoutCapture.err.join("\n").includes(token), false);
});

/* ---------- AgentHost integration wiring ---------- */

function testHostDir(): string {
  const dir = join(tmpdir(), "opencode", "skyfall-integration-tests", randomUUID());
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor<T>(
  predicate: () => T | undefined | false | null,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function scriptedFactory(text: string) {
  return (input: ProviderFactoryInput): PlannerProvider => ({
    id: input.id,
    model: input.profile.model,
    supportsVision: input.profile.vision,
    async *stream() {
      yield text;
    },
  });
}

test("onboarding: fresh config defaults to the wizard and off-by-default local bridges", () => {
  const config = createDefaultConfig();
  assert.equal(config.general.onboardingComplete, false);
  assert.equal(config.integrations.mcp.enabled, false);
  assert.equal(config.integrations.mcp.bind, "127.0.0.1");
  assert.equal(config.integrations.cli.enabled, false);
  assert.equal(config.integrations.webhooks.enabled, false);
  assert.equal(config.privacy.telemetry, false);
  assert.equal(config.privacy.localOnly, false);
  assert.equal(config.privacy.providerConsent["opencode-zen"], false);
  assert.equal(config.privacy.providerConsent["deepseek"], false);
  assert.equal(config.privacy.providerConsent["ollama"], true);
  assert.throws(() => mergeConfig(config, { general: { onboardingComplete: "yes" } }));
  assert.throws(() => mergeConfig(config, { integrations: { mcp: { bind: "0.0.0.0" } } }));
  const done = mergeConfig(config, { general: { onboardingComplete: true } });
  assert.equal(done.general.onboardingComplete, true);
  assert.equal(done.integrations.mcp.enabled, false);
});

test("host: local bridge is off by default, persists its token only in the vault, and reloads after restart", async (t) => {
  const dir = testHostDir();
  const configPath = join(dir, "config.json");
  const vaultPath = join(dir, "vault.bin");
  const emitted: unknown[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    vault: new FileSecretVault(vaultPath, createTestCipher()),
    emit: (_channel: HostChannel, payload: unknown) => emitted.push(payload),
  });
  t.after(() => host.dispose());
  await host.start();

  assert.deepEqual(host.getState().integrations, {
    enabled: false,
    running: false,
    host: "127.0.0.1",
    port: 43110,
    configuredPort: 43110,
    mcpEnabled: false,
    cliEnabled: false,
    mcpUrl: "http://127.0.0.1:43110/mcp",
    cliBaseUrl: "http://127.0.0.1:43110",
    tokenAvailable: false,
    tokenStored: "none",
  });
  assert.equal(host.getState().config.general.onboardingComplete, false);
  const before = await host.getIntegrationToken();
  assert.equal(before.ok, false);
  assert.equal(existsSync(vaultPath), false);

  // Completing onboarding and enabling the bridge are separate config writes.
  assert.equal(host.updateConfig({ general: { onboardingComplete: true } }).ok, true);
  const port = await freePort();
  const enabled = host.updateConfig({
    integrations: { mcp: { enabled: true, port }, cli: { enabled: true } },
  });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.state.integrations.enabled, true);
  await waitFor(() => host.getState().integrations.running, 4000, "bridge running");
  const summary = host.getState().integrations;
  assert.equal(summary.port, port);
  assert.equal(summary.configuredPort, port);
  assert.equal(summary.mcpUrl, `http://127.0.0.1:${port}/mcp`);
  assert.equal(summary.cliBaseUrl, `http://127.0.0.1:${port}`);
  assert.equal(summary.tokenAvailable, true);
  assert.equal(summary.tokenStored, "vault");
  assert.equal(summary.error, undefined);

  const issued = await host.getIntegrationToken();
  assert.equal(issued.ok, true);
  const token = issued.token;
  assert.equal(isValidIntegrationToken(token), true);
  // The token is absent from state, events, config.json and plaintext vault bytes.
  assert.equal(JSON.stringify(host.getState()).includes(token), false);
  assert.equal(JSON.stringify(emitted).includes(token), false);
  assert.equal(readFileSync(configPath, "utf8").includes(token), false);
  assert.equal(readFileSync(vaultPath, "utf8").includes(token), false);
  assert.equal(readFileSync(configPath, "utf8").includes(INTEGRATION_TOKEN_VAULT_KEY), false);
  const stored = await new FileSecretVault(vaultPath, createTestCipher()).load();
  assert.equal(stored[INTEGRATION_TOKEN_VAULT_KEY], token);

  // Real HTTP round-trip through the CLI works with the issued token.
  const out: string[] = [];
  const err: string[] = [];
  const cliCode = await runCli(["status", "--json"], {
    env: { SKYFALL_TOKEN: token, SKYFALL_URL: `http://127.0.0.1:${port}` },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  assert.equal(cliCode, 0, err.join("\n"));
  const payload = JSON.parse(out[0] ?? "{}") as {
    ok: boolean;
    status: { appVersion: string; mode: string; privacy: { telemetry: boolean } };
  };
  assert.equal(payload.ok, true);
  assert.equal(payload.status.appVersion, "0.0.1");
  assert.equal(payload.status.mode, "dry_run");
  assert.equal(payload.status.privacy.telemetry, false);
  assert.equal(JSON.stringify(payload).includes(token), false);

  // Unauthenticated requests are rejected.
  const unauthorized = await httpJson(port, { path: "/v1/status" });
  assert.equal(unauthorized.status, 401);
  const wrong = await httpJson(port, {
    path: "/v1/status",
    headers: { authorization: `Bearer ${newToken()}` },
  });
  assert.equal(wrong.status, 401);

  // The reserved vault key is never treated as a provider profile or API key.
  assert.equal(
    host.getState().providers.some((provider) => provider.id === INTEGRATION_TOKEN_VAULT_KEY),
    false,
  );
  assert.equal((await host.setApiKey(INTEGRATION_TOKEN_VAULT_KEY, "sk-nope")).ok, false);
  assert.equal((await host.clearApiKey(INTEGRATION_TOKEN_VAULT_KEY)).ok, false);
  assert.equal(host.getState().providers.some((provider) => provider.apiKeyConfigured), false);

  // Disposing stops the bridge, and a restarted host reloads the persisted token.
  host.dispose();
  await host.getIntegrationToken();
  assert.equal(host.getState().integrations.running, false);

  const reloadedEvents: unknown[] = [];
  const restarted = new AgentHost({
    configPath,
    helper: null,
    vault: new FileSecretVault(vaultPath, createTestCipher()),
    emit: (_channel: HostChannel, payload: unknown) => reloadedEvents.push(payload),
  });
  t.after(() => restarted.dispose());
  await restarted.start();
  await waitFor(() => restarted.getState().integrations.running, 4000, "restarted bridge running");
  const reloaded = await restarted.getIntegrationToken();
  assert.equal(reloaded.ok, true);
  assert.equal(reloaded.token, token);
  assert.equal(restarted.getState().integrations.tokenStored, "vault");
  assert.equal(restarted.getState().config.general.onboardingComplete, true);
  assert.equal(JSON.stringify(reloaded.state).includes(token), false);
  assert.equal(JSON.stringify(reloadedEvents).includes(token), false);
  const restartedStatus = await httpJson(restarted.getState().integrations.port, {
    path: "/v1/status",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(restartedStatus.status, 200);
  restarted.dispose();
  await restarted.getIntegrationToken();
});

test("host: token rotation invalidates the previous token and bridge gating follows config", async (t) => {
  const dir = testHostDir();
  const configPath = join(dir, "config.json");
  const vaultPath = join(dir, "vault.bin");
  const emitted: unknown[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    vault: new FileSecretVault(vaultPath, createTestCipher()),
    emit: (_channel: HostChannel, payload: unknown) => emitted.push(payload),
  });
  t.after(() => host.dispose());
  await host.start();

  // Rotation is refused while the bridge is off.
  const offRotate = await host.rotateIntegrationToken();
  assert.equal(offRotate.ok, false);

  const port = await freePort();
  host.updateConfig({ integrations: { mcp: { enabled: true, port } } });
  await waitFor(() => host.getState().integrations.running, 4000, "mcp bridge running");
  const first = await host.getIntegrationToken();
  assert.equal(first.ok, true);
  const token1 = first.token;
  const pingMessage = { jsonrpc: "2.0", id: 1, method: "ping" };
  const beforeRotate = await mcpRequest(port, token1, pingMessage);
  assert.equal(beforeRotate.status, 200);

  const rotated = await host.rotateIntegrationToken();
  assert.equal(rotated.ok, true);
  const token2 = rotated.token;
  assert.notEqual(token2, token1);
  assert.equal(isValidIntegrationToken(token2), true);
  assert.equal(JSON.stringify(rotated.state).includes(token2), false);
  assert.equal(JSON.stringify(emitted).includes(token2), false);
  assert.equal(JSON.stringify(emitted).includes(token1), false);
  assert.equal(readFileSync(vaultPath, "utf8").includes(token2), false);
  const stored = await new FileSecretVault(vaultPath, createTestCipher()).load();
  assert.equal(stored[INTEGRATION_TOKEN_VAULT_KEY], token2);

  const oldToken = await mcpRequest(port, token1, pingMessage);
  assert.equal(oldToken.status, 401);
  const newTokenRes = await mcpRequest(port, token2, pingMessage);
  assert.equal(newTokenRes.status, 200);
  assert.deepEqual(newTokenRes.json, { jsonrpc: "2.0", id: 1, result: {} });

  // Run calls pass through the host's policy gates (default cloud profile is not consented).
  // Only MCP is enabled here, so the CLI route itself stays unreachable.
  const cliOff = await httpJson(port, {
    method: "POST",
    path: "/v1/run",
    headers: jsonHeaders(token2),
    body: JSON.stringify({ task: "open notepad" }),
  });
  assert.equal(cliOff.status, 404);
  assert.equal(cliOff.json.error, "integration_disabled");
  const blockedCall = await mcpRequest(port, token2, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "skyfall_run", arguments: { task: "open notepad" } },
  });
  assert.equal(blockedCall.status, 200);
  assert.equal(blockedCall.json.result.isError, true);
  assert.equal(JSON.parse(blockedCall.json.result.content[0].text).code, "consent_required");

  // Disabling MCP stops the listener; the token remains available for later use.
  host.updateConfig({ integrations: { mcp: { enabled: false } } });
  await waitFor(
    () => {
      const integrations = host.getState().integrations;
      return integrations.enabled === false && integrations.running === false;
    },
    4000,
    "bridge stopped",
  );
  await assert.rejects(httpJson(port, { path: "/v1/status" }));
  const afterDisable = await host.getIntegrationToken();
  assert.equal(afterDisable.ok, true);
  assert.equal(afterDisable.token, token2);
  assert.equal(host.getState().integrations.tokenAvailable, true);
  assert.equal(host.getState().integrations.tokenStored, "vault");
  assert.equal((await host.rotateIntegrationToken()).ok, false);

  // Enabling only the CLI route exposes /v1/* and keeps /mcp unreachable.
  host.updateConfig({ integrations: { cli: { enabled: true } } });
  await waitFor(() => host.getState().integrations.running, 4000, "cli bridge running");
  const cliOffWhileStopped = await waitFor(
    () => host.getState().integrations.cliEnabled,
    2000,
    "cli flag on",
  );
  assert.equal(cliOffWhileStopped, true);
  const cliStatus = await httpJson(port, {
    path: "/v1/status",
    headers: { authorization: `Bearer ${token2}` },
  });
  assert.equal(cliStatus.status, 200);
  const mcpStillOff = await mcpRequest(port, token2, pingMessage);
  assert.equal(mcpStillOff.status, 404);
  assert.equal(mcpStillOff.json.error, "integration_disabled");
  const blockedRun = await httpJson(port, {
    method: "POST",
    path: "/v1/run",
    headers: jsonHeaders(token2),
    body: JSON.stringify({ task: "open notepad" }),
  });
  assert.equal(blockedRun.status, 200);
  assert.equal(blockedRun.json.accepted, false);
  assert.equal(blockedRun.json.code, "consent_required");

  // Rotation still works with any bridge route enabled, and persists the new token.
  const rotatedAgain = await host.rotateIntegrationToken();
  assert.equal(rotatedAgain.ok, true);
  const token3 = rotatedAgain.token;
  assert.notEqual(token3, token2);
  const storedAgain = await new FileSecretVault(vaultPath, createTestCipher()).load();
  assert.equal(storedAgain[INTEGRATION_TOKEN_VAULT_KEY], token3);
  const cliOld = await httpJson(port, {
    path: "/v1/status",
    headers: { authorization: `Bearer ${token2}` },
  });
  assert.equal(cliOld.status, 401);
  const cliNew = await httpJson(port, {
    path: "/v1/status",
    headers: { authorization: `Bearer ${token3}` },
  });
  assert.equal(cliNew.status, 200);

  host.updateConfig({ integrations: { mcp: { enabled: true } } });
  await waitFor(() => host.getState().integrations.mcpEnabled, 2000, "mcp flag on");
  const mcpNew = await mcpRequest(port, token3, pingMessage);
  assert.equal(mcpNew.status, 200);
  assert.equal(JSON.stringify(emitted).includes(token3), false);
  assert.equal(JSON.stringify(host.getState()).includes(token3), false);
});

test("host: bridge port conflict is reported and clears after the port is freed", async (t) => {
  const dir = testHostDir();
  const configPath = join(dir, "config.json");
  const port = await freePort();
  const blocker = createNetServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(port, "127.0.0.1", () => resolve());
  });
  t.after(async () => {
    if (blocker.listening) {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
  const host = new AgentHost({ configPath, helper: null });
  t.after(() => host.dispose());
  await host.start();

  const enabled = host.updateConfig({ integrations: { mcp: { enabled: true, port } } });
  assert.equal(enabled.ok, true);
  await host.getIntegrationToken();
  let summary = host.getState().integrations;
  assert.equal(summary.enabled, true);
  assert.equal(summary.running, false);
  assert.equal(summary.port, port);
  assert.match(summary.error ?? "", /kullanımda/);
  assert.match(summary.mcpUrl, new RegExp(`^http://127\\.0\\.0\\.1:${port}/mcp$`));

  await new Promise<void>((resolve) => blocker.close(() => resolve()));
  // Any integration setting change re-runs the bind attempt.
  const retried = host.updateConfig({ integrations: { cli: { enabled: true } } });
  assert.equal(retried.ok, true);
  await waitFor(() => host.getState().integrations.running, 4000, "bridge after port release");
  summary = host.getState().integrations;
  assert.equal(summary.error, undefined);
  assert.equal(summary.port, port);
  assert.equal(summary.mcpEnabled, true);
  assert.equal(summary.cliEnabled, true);

  // Moving to another free port rebinds and stops the old listener.
  const nextPort = await freePort();
  host.updateConfig({ integrations: { mcp: { port: nextPort } } });
  await waitFor(
    () => {
      const integrations = host.getState().integrations;
      return integrations.running && integrations.port === nextPort;
    },
    4000,
    "bridge rebound on new port",
  );
  const issued = await host.getIntegrationToken();
  assert.equal(issued.ok, true);
  await assert.rejects(httpJson(port, { path: "/v1/status" }));
  const onNewPort = await httpJson(nextPort, {
    path: "/v1/status",
    headers: { authorization: `Bearer ${issued.token}` },
  });
  assert.equal(onNewPort.status, 200);
});

test("host: without a vault the bridge token stays session-only and never touches disk", async (t) => {
  const dir = testHostDir();
  const configPath = join(dir, "config.json");
  const emitted: unknown[] = [];
  const host = new AgentHost({
    configPath,
    helper: null,
    emit: (_channel: HostChannel, payload: unknown) => emitted.push(payload),
  });
  t.after(() => host.dispose());
  await host.start();
  const port = await freePort();
  const enabled = host.updateConfig({
    integrations: { mcp: { enabled: true, port }, cli: { enabled: true } },
  });
  assert.equal(enabled.ok, true);
  await waitFor(() => host.getState().integrations.running, 4000, "bridge running");
  const issued = await host.getIntegrationToken();
  assert.equal(issued.ok, true);
  const token = issued.token;
  assert.equal(isValidIntegrationToken(token), true);
  assert.equal(host.getState().integrations.tokenStored, "session");
  assert.equal(existsSync(join(dir, "vault.bin")), false);
  assert.equal(readFileSync(configPath, "utf8").includes(token), false);
  assert.equal(JSON.stringify(host.getState()).includes(token), false);
  assert.equal(JSON.stringify(emitted).includes(token), false);
  const status = await httpJson(port, {
    path: "/v1/status",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(status.status, 200);
  const rotated = await host.rotateIntegrationToken();
  assert.equal(rotated.ok, true);
  assert.notEqual(rotated.token, token);
  assert.equal(host.getState().integrations.tokenStored, "session");
  assert.equal(JSON.stringify(host.getState()).includes(rotated.token), false);
  assert.equal(JSON.stringify(emitted).includes(rotated.token), false);
  const oldToken = await httpJson(port, {
    path: "/v1/status",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(oldToken.status, 401);
  const newTokenRes = await httpJson(port, {
    path: "/v1/status",
    headers: { authorization: `Bearer ${rotated.token}` },
  });
  assert.equal(newTokenRes.status, 200);
});

test("host: bridge runs a policy-allowed dry-run and exposes only redacted status", async (t) => {
  const dir = testHostDir();
  const configPath = join(dir, "config.json");
  let clock = 1000;
  const host = new AgentHost({
    configPath,
    helper: null,
    now: () => clock,
    providerFactory: scriptedFactory(
      '{"action":"say","text":"merhaba"}\n{"action":"done","message":"tamam"}\n',
    ),
  });
  t.after(() => host.dispose());
  await host.start();
  const port = await freePort();
  host.updateConfig({ providers: { active: "ollama" }, privacy: { localOnly: true } });
  const enabled = host.updateConfig({
    integrations: { mcp: { enabled: true, port }, cli: { enabled: true } },
  });
  assert.equal(enabled.ok, true);
  await waitFor(() => host.getState().integrations.running, 4000, "bridge running");
  const issued = await host.getIntegrationToken();
  assert.equal(issued.ok, true);
  const token = issued.token;
  const url = `http://127.0.0.1:${port}`;

  // Dry-run mode executes no real input, so a helper-less host is allowed.
  clock = 4200;
  const out: string[] = [];
  const err: string[] = [];
  const cliCode = await runCli(["run", "selam söyle", "--wait", "5", "--json"], {
    env: { SKYFALL_TOKEN: token, SKYFALL_URL: url },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  assert.equal(cliCode, 0, err.join("\n"));
  const payload = JSON.parse(out[0] ?? "{}") as {
    ok: boolean;
    accepted: boolean;
    status: {
      appVersion: string;
      agent: { running: boolean; lastFinished?: Record<string, unknown> };
      privacy: { localOnly: boolean; telemetry: boolean };
      providers: { id: string; active: boolean; local: boolean }[];
    };
  };
  assert.equal(payload.ok, true);
  assert.equal(payload.accepted, true);
  assert.equal(payload.status.agent.running, false);
  if (payload.status.agent.lastFinished) {
    const last = payload.status.agent.lastFinished;
    assert.equal(last.status, "done");
    assert.equal(last.executed, 2);
    assert.equal(last.turns, 1);
    assert.equal(last.message, "tamam");
    assert.equal(last.at, 4200);
  } else {
    // The poll must observe the recorded summary for dry-run completion.
    assert.fail("lastFinished was not reported");
  }
  assert.equal(payload.status.privacy.localOnly, true);
  assert.equal(payload.status.privacy.telemetry, false);
  assert.equal(payload.status.providers.find((provider) => provider.active)?.id, "ollama");
  assert.equal(JSON.stringify(payload).includes(token), false);

  // Raw MCP status report carries the same finished summary and never the token.
  const statusCall = await mcpRequest(port, token, {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "skyfall_status", arguments: {} },
  });
  assert.equal(statusCall.status, 200);
  assert.equal(statusCall.body.includes(token), false);
  const reported = JSON.parse(statusCall.json.result.content[0].text) as {
    agent: { running: boolean; lastFinished?: Record<string, unknown> };
    helper: { running: boolean };
    providers: { id: string; active: boolean; local: boolean }[];
  };
  assert.equal(reported.agent.running, false);
  assert.equal(reported.agent.lastFinished?.status, "done");
  assert.equal(reported.agent.lastFinished?.message, "tamam");
  assert.equal(reported.helper.running, false);
  const active = reported.providers.find((provider) => provider.active);
  assert.equal(active?.id, "ollama");
  assert.equal(active?.local, true);

  // Cancelling while idle is a harmless no-op.
  const cancel = await httpJson(port, {
    method: "POST",
    path: "/v1/cancel",
    headers: jsonHeaders(token),
    body: "{}",
  });
  assert.equal(cancel.status, 200);
  assert.deepEqual(cancel.json, { ok: true, wasRunning: false });
});
