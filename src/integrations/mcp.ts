import type { AgentMode } from "../config/schema.ts";

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];
export const MCP_DEFAULT_PROTOCOL_VERSION: McpProtocolVersion = "2025-06-18";

export interface IntegrationLastFinished {
  status: string;
  executed: number;
  turns: number;
  message?: string;
  error?: string;
  at: number;
}

export interface IntegrationStatusSnapshot {
  appVersion: string;
  mode: AgentMode;
  agent: { running: boolean; currentTask?: string; lastFinished?: IntegrationLastFinished };
  helper: { running: boolean; armed: boolean; dryRun?: boolean; hookActive?: boolean };
  killSwitch: { armed: boolean; lastTriggeredAt?: number };
  privacy: { localOnly: boolean; telemetry: boolean; shareFramesWithCloud: boolean };
  providers: {
    id: string;
    model: string;
    local: boolean;
    active: boolean;
    blockers: string[];
  }[];
  perception: { active: boolean; fps: number; targets: number; frames: number };
}

export type IntegrationRunResult =
  | { accepted: true }
  | { accepted: false; code: string; message: string };

// The local MCP/CLI server only exposes these narrow, policy-gated actions.
// Approvals are deliberately absent: confirmation must happen in the desktop UI.
export interface IntegrationApi {
  status(): IntegrationStatusSnapshot;
  run(task: unknown): IntegrationRunResult;
  cancel(): { wasRunning: boolean };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "skyfall_status",
    description:
      "Read Skyfall status: mode, active task, active provider and blockers, helper/kill-switch state, privacy flags and perception stats. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "skyfall_run",
    description:
      "Start a desktop task in the local Skyfall app. The run passes the same local policy, safety and approval gates as the UI; actions marked ask wait for confirmation in the Skyfall window and are denied on timeout. Returns immediately with accepted:true or a rejection code such as consent_required, missing_api_key, local_only or already_running.",
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          minLength: 1,
          maxLength: 4000,
          description: "Natural-language task for the Skyfall agent.",
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "skyfall_cancel",
    description:
      "Cancel the active Skyfall task (same effect as the Stop button). Pending approvals are cancelled.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

export const MCP_INSTRUCTIONS =
  "Skyfall is a local-first Windows desktop agent. Runs follow the user's local policy, safety gate and desktop approvals; approval prompts must be answered in the Skyfall window. Screen frames and typed text are never sent through this endpoint.";

export type JsonRpcId = string | number | null;

export type McpOutcome =
  | { kind: "notification" }
  | { kind: "response"; body: Record<string, unknown> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || typeof value === "number";
}

function errorBody(id: JsonRpcId, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function resultBody(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function toolResult(payload: unknown, isError: boolean): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError,
  };
}

// Handles one JSON-RPC 2.0 message using the stateless subset of the MCP
// Streamable HTTP transport: initialize, ping, tools/list and tools/call.
export function handleMcpMessage(
  message: unknown,
  context: { api: IntegrationApi; version: string },
): McpOutcome {
  if (!isRecord(message)) {
    return { kind: "response", body: errorBody(null, -32600, "Invalid Request") };
  }
  const hasId = Object.hasOwn(message, "id") && message.id !== undefined;
  const validId = hasId && isJsonRpcId(message.id);
  const id: JsonRpcId = validId ? (message.id as JsonRpcId) : null;
  if (
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string" ||
    message.method.length === 0 ||
    (hasId && !validId)
  ) {
    return { kind: "response", body: errorBody(id, -32600, "Invalid Request") };
  }
  // A request without an id is a JSON-RPC notification: accept it silently.
  if (!hasId) return { kind: "notification" };

  const method = message.method;
  const rawParams = message.params;
  if (rawParams !== undefined && !isRecord(rawParams)) {
    return { kind: "response", body: errorBody(id, -32602, "Invalid params") };
  }
  const params = rawParams ?? {};

  switch (method) {
    case "initialize": {
      const requested =
        typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
      const protocolVersion =
        requested !== undefined &&
        (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : MCP_DEFAULT_PROTOCOL_VERSION;
      return {
        kind: "response",
        body: resultBody(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "skyfall", version: context.version },
          instructions: MCP_INSTRUCTIONS,
        }),
      };
    }
    case "ping":
      return { kind: "response", body: resultBody(id, {}) };
    case "tools/list":
      return { kind: "response", body: resultBody(id, { tools: MCP_TOOLS }) };
    case "tools/call": {
      const name = params.name;
      if (typeof name !== "string" || name.length === 0) {
        return {
          kind: "response",
          body: errorBody(id, -32602, "Invalid params: tool name is required."),
        };
      }
      if (name !== "skyfall_status" && name !== "skyfall_run" && name !== "skyfall_cancel") {
        return { kind: "response", body: errorBody(id, -32602, "Unknown tool.") };
      }
      const rawArgs = params.arguments;
      if (rawArgs !== undefined && !isRecord(rawArgs)) {
        return {
          kind: "response",
          body: errorBody(id, -32602, "Invalid params: arguments must be an object."),
        };
      }
      const args = rawArgs ?? {};
      if (name === "skyfall_status") {
        return {
          kind: "response",
          body: resultBody(id, toolResult(context.api.status(), false)),
        };
      }
      if (name === "skyfall_cancel") {
        const cancelled = context.api.cancel();
        return {
          kind: "response",
          body: resultBody(id, toolResult({ ok: true, ...cancelled }, false)),
        };
      }
      const result = context.api.run(args.task);
      return {
        kind: "response",
        body: resultBody(id, toolResult(result, result.accepted !== true)),
      };
    }
    default:
      return { kind: "response", body: errorBody(id, -32601, "Method not found") };
  }
}
