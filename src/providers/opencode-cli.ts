import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";

// Minimal async runner around the locally installed OpenCode CLI. Both
// provider discovery and the gateway transport use it; it never logs argv,
// stdin or stdout because those may contain prompts or gateway responses.

export interface OpenCodeCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type OpenCodeRunner = (
  binary: string,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<OpenCodeCommandResult>;

const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 8192;

export function findOpenCodeBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.SKYFALL_OPENCODE_BIN?.trim() || env.OPENCODE_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA;
    const home = env.USERPROFILE || homedir();
    if (localAppData) {
      candidates.push(join(localAppData, "Programs", "opencode", "opencode.exe"));
      candidates.push(join(localAppData, "opencode", "bin", "opencode.exe"));
    }
    candidates.push(join(home, ".opencode", "bin", "opencode.exe"));
    candidates.push(join(home, "scoop", "shims", "opencode.exe"));
  } else {
    candidates.push("/usr/local/bin/opencode", "/usr/bin/opencode");
    candidates.push(join(homedir(), ".local", "bin", "opencode"));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export interface OpenCodeServiceRequest {
  method: string;
  path: string;
  body?: unknown;
}

export type OpenCodeHttpRunner = (
  request: OpenCodeServiceRequest,
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<OpenCodeCommandResult>;

export interface OpenCodeServiceInfo {
  url: string;
  password?: string;
}

// OpenCode's background service registers its loopback origin and local
// password in this state file; `opencode api` uses the same registration. The
// password is only ever written to the Authorization header of a loopback
// request and is never logged or placed on a command line.
export function openCodeServiceFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const stateHome =
    env.XDG_STATE_HOME?.trim() || join(env.USERPROFILE || env.HOME || homedir(), ".local", "state");
  return join(stateHome, "opencode", "service.json");
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function parseOpenCodeServiceInfo(raw: unknown): OpenCodeServiceInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as { url?: unknown; password?: unknown };
  if (typeof record.url !== "string" || record.url.trim().length === 0) return null;
  if (record.password !== undefined && typeof record.password !== "string") return null;
  let resolved: URL;
  try {
    resolved = new URL(record.url.trim());
  } catch {
    return null;
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
  if (!LOOPBACK_HOSTS.has(resolved.hostname.toLowerCase())) return null;
  const info: OpenCodeServiceInfo = { url: resolved.origin };
  if (typeof record.password === "string" && record.password.length > 0) {
    info.password = record.password;
  }
  return info;
}

export function createOpenCodeServiceHttpRunner(
  options: { serviceFile?: () => string; env?: NodeJS.ProcessEnv } = {},
): OpenCodeHttpRunner {
  const serviceFile = options.serviceFile ?? (() => openCodeServiceFilePath(options.env));
  return (request, requestOptions) =>
    new Promise((resolve) => {
      if (requestOptions.signal?.aborted) {
        resolve({ stdout: "", stderr: "Aborted", exitCode: null });
        return;
      }
      let raw: unknown = null;
      try {
        raw = JSON.parse(readFileSync(serviceFile(), "utf8"));
      } catch {
        raw = null;
      }
      const service = parseOpenCodeServiceInfo(raw);
      if (!service) {
        resolve({
          stdout: "",
          stderr: "OpenCode arka plan servisi bulunamadı veya geçersiz (service.json).",
          exitCode: null,
        });
        return;
      }
      let target: URL;
      try {
        const base = new URL(service.url);
        if (!request.path.startsWith("/")) throw new Error("invalid path");
        target = new URL(request.path, base);
        if (target.origin !== base.origin) throw new Error("cross-origin path");
      } catch {
        resolve({ stdout: "", stderr: "OpenCode hizmet adresi geçersiz.", exitCode: null });
        return;
      }
      let payload: string | undefined;
      try {
        payload = request.body === undefined ? undefined : JSON.stringify(request.body);
      } catch {
        resolve({ stdout: "", stderr: "OpenCode istek gövdesi serileştirilemedi.", exitCode: null });
        return;
      }
      const headers: Record<string, string> = { accept: "application/json" };
      if (payload !== undefined) {
        headers["content-type"] = "application/json";
        headers["content-length"] = String(Buffer.byteLength(payload, "utf8"));
      }
      if (service.password !== undefined) {
        headers.authorization = `Basic ${Buffer.from(`opencode:${service.password}`, "utf8").toString("base64")}`;
      }
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let req: ReturnType<typeof httpRequest> | undefined;
      const finish = (result: OpenCodeCommandResult): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        requestOptions.signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const abort = (reason: string): void => {
        finish({ stdout: "", stderr: reason, exitCode: null });
        try {
          req?.destroy();
        } catch {
          // Best effort: the request is already failing or finishing.
        }
      };
      const onAbort = (): void => abort("Aborted");
      const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
      try {
        req = transport(
          target,
          { method: request.method.toUpperCase(), headers },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (chunk: Buffer | string) => {
              if (size >= MAX_STDOUT_BYTES) return;
              const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
              const remaining = MAX_STDOUT_BYTES - size;
              const slice = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer;
              chunks.push(slice);
              size += slice.length;
            });
            res.on("end", () => {
              const stdout = Buffer.concat(chunks).toString("utf8");
              const status = res.statusCode ?? 0;
              if (status >= 200 && status < 300) {
                finish({ stdout, stderr: "", exitCode: 0 });
                return;
              }
              const reason = res.statusMessage ? ` ${res.statusMessage}` : "";
              finish({ stdout, stderr: `HTTP ${status}${reason}`, exitCode: 1 });
            });
            res.on("error", (error: Error) => {
              finish({ stdout: "", stderr: error.message, exitCode: null });
            });
          },
        );
      } catch (error) {
        finish({
          stdout: "",
          stderr: error instanceof Error ? error.message : "request failed",
          exitCode: null,
        });
        return;
      }
      req.on("error", (error: Error) => finish({ stdout: "", stderr: error.message, exitCode: null }));
      requestOptions.signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(
        () => abort("OpenCode servis isteği zaman aşımına uğradı."),
        Math.max(250, requestOptions.timeoutMs),
      );
      timer.unref?.();
      req.end(payload);
    });
}

export const requestOpenCodeServiceHttp: OpenCodeHttpRunner = createOpenCodeServiceHttpRunner();

export const runOpenCodeCli: OpenCodeRunner = (binary, args, options) =>
  new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ stdout: "", stderr: "Aborted", exitCode: null });
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn>;
    const finish = (result: OpenCodeCommandResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const stop = (reason: string): void => {
      try {
        child.kill();
      } catch {
        // Best effort: the caller already got (or is about to get) a result.
      }
      finish({ stdout, stderr: `${stderr}${stderr ? "\n" : ""}${reason}`, exitCode: null });
    };
    const onAbort = (): void => stop("Aborted");
    try {
      child = spawn(binary, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        stdout: "",
        stderr: error instanceof Error ? error.message : "spawn failed",
        exitCode: null,
      });
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(
      () => stop("OpenCode komutu zaman aşımına uğradı."),
      Math.max(250, options.timeoutMs),
    );
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("error", (error: Error) => {
      stop(`stdout: ${error.message}`);
    });
    child.stderr?.on("error", () => {
      // Diagnostics only; a broken stderr pipe must not crash the host.
    });
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk;
    });
    child.on("error", (error) => {
      finish({ stdout, stderr: error.message, exitCode: null });
    });
    child.on("close", (code) => {
      finish({ stdout, stderr, exitCode: code });
    });
  });
