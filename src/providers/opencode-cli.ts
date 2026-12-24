import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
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
