import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { handleMcpMessage, type IntegrationApi } from "./mcp.ts";

export const INTEGRATION_HOST = "127.0.0.1" as const;
export const INTEGRATION_TOKEN_VAULT_KEY = "__skyfall_integration_token__";
export const MAX_INTEGRATION_BODY_BYTES = 64 * 1024;
const INTEGRATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// Tokens are 32 random bytes encoded as base64url (43 characters).
export function isValidIntegrationToken(value: unknown): value is string {
  return typeof value === "string" && INTEGRATION_TOKEN_PATTERN.test(value);
}

export interface LocalIntegrationServerOptions {
  /** Port to bind on 127.0.0.1. 0 lets the OS pick an ephemeral port (tests). */
  port: number;
  getToken: () => string | null;
  mcpEnabled: () => boolean;
  cliEnabled: () => boolean;
  api: IntegrationApi;
  version: string;
}

type BodyResult = { ok: true; text: string } | { ok: false; tooLarge: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenDigest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

// Loopback-only HTTP endpoint shared by the MCP endpoint (/mcp) and the CLI
// bridge (/v1/*). Every request must carry the bearer token and target the
// literal 127.0.0.1 host, with no browser Origin header. Disabled routes are
// never reachable; nothing is bound on external interfaces.
export class LocalIntegrationServer {
  private readonly options: LocalIntegrationServerOptions;
  private server: Server | null = null;
  private boundPort: number;

  constructor(options: LocalIntegrationServerOptions) {
    this.options = options;
    this.boundPort = options.port;
  }

  get listening(): boolean {
    return this.server?.listening === true;
  }

  get host(): typeof INTEGRATION_HOST {
    return INTEGRATION_HOST;
  }

  get port(): number {
    return this.boundPort;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener("listening", onListening);
        if (this.server === server) this.server = null;
        reject(error);
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        const address = server.address();
        if (address && typeof address === "object") this.boundPort = address.port;
        // Errors after a successful bind must not crash the host process.
        server.on("error", () => {});
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.options.port, INTEGRATION_HOST);
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
        server.closeAllConnections();
      } catch {
        resolve();
      }
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const hostHeader = (req.headers.host ?? "").trim().toLowerCase();
      if (hostHeader !== `${INTEGRATION_HOST}:${this.boundPort}`) {
        this.sendJson(res, 403, { error: "forbidden_host" });
        return;
      }
      if (req.headers.origin !== undefined) {
        this.sendJson(res, 403, { error: "forbidden_origin" });
        return;
      }
      if (!this.isAuthorized(req.headers.authorization)) {
        res.setHeader("www-authenticate", 'Bearer realm="skyfall"');
        this.sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      const path = this.pathname(req.url);
      if (path === "/mcp") {
        await this.handleMcp(req, res);
        return;
      }
      if (path === "/v1/status" || path === "/v1/run" || path === "/v1/cancel") {
        await this.handleCli(req, res, path);
        return;
      }
      this.sendJson(res, 404, { error: "not_found" });
    } catch {
      if (!res.headersSent) {
        this.sendJson(res, 500, { error: "internal_error" });
      } else {
        try {
          res.end();
        } catch {
          // Connection already gone.
        }
      }
    }
  }

  private pathname(rawUrl: string | undefined): string {
    if (!rawUrl || !rawUrl.startsWith("/")) return "";
    try {
      return new URL(rawUrl, `http://${INTEGRATION_HOST}:${this.boundPort}`).pathname;
    } catch {
      return "";
    }
  }

  private isAuthorized(header: string | undefined): boolean {
    const expected = this.options.getToken();
    if (!expected || typeof header !== "string") return false;
    const match = /^Bearer[ \t]+(\S+)$/i.exec(header.trim());
    const provided = match?.[1];
    if (!provided) return false;
    // Hashing gives equal-length buffers so timingSafeEqual stays constant-time
    // even for tokens of different lengths.
    return timingSafeEqual(tokenDigest(provided), tokenDigest(expected));
  }

  private isJsonContentType(header: string | undefined): boolean {
    if (typeof header !== "string") return false;
    const mediaType = header.split(";")[0]?.trim().toLowerCase();
    return mediaType === "application/json";
  }

  private async handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.options.mcpEnabled()) {
      this.sendJson(res, 404, { error: "integration_disabled" });
      return;
    }
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      this.sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    if (!this.isJsonContentType(req.headers["content-type"])) {
      this.sendJson(res, 415, { error: "unsupported_media_type" });
      return;
    }
    const body = await this.readBody(req);
    if (!body.ok) {
      if (body.tooLarge) {
        this.sendJson(res, 413, { error: "payload_too_large" }, { connection: "close" });
      } else {
        this.sendJson(res, 400, { error: "invalid_body" });
      }
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(body.text);
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }
    const outcome = handleMcpMessage(message, {
      api: this.options.api,
      version: this.options.version,
    });
    if (outcome.kind === "notification") {
      res.writeHead(202, {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end();
      return;
    }
    this.sendJson(res, 200, outcome.body);
  }

  private async handleCli(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<void> {
    if (!this.options.cliEnabled()) {
      this.sendJson(res, 404, { error: "integration_disabled" });
      return;
    }
    if (path === "/v1/status") {
      if (req.method !== "GET") {
        res.setHeader("allow", "GET");
        this.sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }
      this.sendJson(res, 200, { ok: true, status: this.options.api.status() });
      return;
    }
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      this.sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    if (!this.isJsonContentType(req.headers["content-type"])) {
      this.sendJson(res, 415, { error: "unsupported_media_type" });
      return;
    }
    const body = await this.readBody(req);
    if (!body.ok) {
      if (body.tooLarge) {
        this.sendJson(res, 413, { error: "payload_too_large" }, { connection: "close" });
      } else {
        this.sendJson(res, 400, { error: "invalid_body" });
      }
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      this.sendJson(res, 400, { error: "invalid_json" });
      return;
    }
    if (!isRecord(parsed)) {
      this.sendJson(res, 400, { error: "invalid_body" });
      return;
    }
    if (path === "/v1/run") {
      this.sendJson(res, 200, this.options.api.run(parsed.task));
      return;
    }
    this.sendJson(res, 200, { ok: true, ...this.options.api.cancel() });
  }

  private readBody(req: IncomingMessage): Promise<BodyResult> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (result: BodyResult): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      req.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_INTEGRATION_BODY_BYTES) {
          // Keep draining (and discarding) until the client closes or the
          // connection closes after our 413, so the response is delivered.
          finish({ ok: false, tooLarge: true });
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
      req.on("error", () => finish({ ok: false, tooLarge: false }));
      req.on("aborted", () => finish({ ok: false, tooLarge: false }));
    });
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {},
  ): void {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    });
    res.end(body);
  }
}
