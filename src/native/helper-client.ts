import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export class HelperError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HelperError";
    this.code = code;
  }
}

export type HelperSpawnOptions = {
  stdio: ["pipe", "pipe", "pipe"];
  windowsHide: boolean;
  env: NodeJS.ProcessEnv;
};

export type HelperSpawn = (
  command: string,
  args: string[],
  options: HelperSpawnOptions,
) => ChildProcessWithoutNullStreams;

export interface HelperOptions {
  helperPath?: string;
  dryRun?: boolean;
  noHook?: boolean;
  killWindowMs?: number;
  requestTimeoutMs?: number;
  token?: string;
  noDxgi?: boolean;
  /** Test seam: override how the helper process is spawned. */
  spawnProcess?: HelperSpawn;
}

export interface HelperPing {
  pong: boolean;
  pid: number;
  version: string;
  dryRun: boolean;
  hookActive: boolean;
  armed: boolean;
  mouseHookActive?: boolean;
  pointerLocked?: boolean;
}

export interface CaptureResult {
  width: number;
  height: number;
  stride: number;
  format: "bgra";
  backend?: "dxgi" | "gdi";
  fresh?: boolean;
  timestampMs: number;
  dataBase64: string;
  data: Uint8Array;
}

export interface CaptureBenchResult {
  frames: number;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  targetFps: number;
  achievedFps: number;
  elapsedMs: number;
  avgMs: number;
  p95Ms: number;
  maxMs: number;
  freshMsAvg?: number;
  freshMsP95?: number;
  freshFrames?: number;
  reusedFrames?: number;
  backend?: string;
  hash: string;
}

export type SecureFieldMethod = "win32" | "win32+uia" | "uia" | "uia_timeout" | "none";

export interface SecureFieldResult {
  secure: boolean;
  method: SecureFieldMethod;
  className: string;
  hwnd: string;
}

export interface TargetScanRawTarget {
  label?: string;
  role?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TargetScanResult {
  targets: TargetScanRawTarget[];
  activeWindow: string;
  truncated: boolean;
  elapsedMs: number;
}

export interface WindowListEntry {
  id: string;
  title: string;
  active?: boolean;
}

export interface WindowListResult {
  windows: WindowListEntry[];
  activeWindow: string;
  count: number;
}

export interface WindowControlResult {
  performed: boolean;
  op: string;
  handle: string;
  title: string;
  dryRun?: boolean;
}

export interface CaptureImageCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CaptureSomTarget {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureImageResult {
  mimeType: "image/jpeg";
  dataBase64: string;
  width: number;
  height: number;
  backend?: string;
  fresh?: boolean;
  crop?: CaptureImageCrop;
}

export interface WaitForResult {
  matched: boolean;
  kind: "change" | "window" | "stable";
  title?: string;
  diff?: number;
  elapsedMs: number;
}

export interface SystemInfoResult {
  primary: { width: number; height: number };
  virtual: { x: number; y: number; width: number; height: number };
  cursor: { x: number; y: number; nx: number; ny: number };
  activeWindow: string;
  memoryLoadPercent: number;
  totalMemoryMb: number;
  freeMemoryMb: number;
  batteryPercent: number;
  acOnline: boolean;
  audio?: { available?: boolean; volume?: number; muted?: boolean; peak?: number };
}

export interface VolumeControlResult {
  performed: boolean;
  op: string;
  volume: number;
  percent: number;
  muted: boolean;
  dryRun?: boolean;
  error?: string;
}

export interface FsWriteResult {
  performed: boolean;
  path: string;
  bytes: number;
  append?: boolean;
  dryRun?: boolean;
}

export interface FsOpsResult {
  performed: boolean;
  op: string;
  path: string;
  dest?: string;
  dryRun?: boolean;
}

export interface FsSearchMatch {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
}

export interface FsSearchResult {
  path: string;
  query: string;
  matches: FsSearchMatch[];
  truncated?: boolean;
  elapsedMs?: number;
  dryRun?: boolean;
}

export interface ShellExecResult {
  performed: boolean;
  dryRun?: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface FsListEntry {
  name: string;
  isDir: boolean;
  size: number;
}

export interface FsListResult {
  path: string;
  entries: FsListEntry[];
  truncated?: boolean;
  dryRun?: boolean;
}

export interface FsReadResult {
  path: string;
  content: string;
  truncated?: boolean;
  dryRun?: boolean;
}

export interface UiaActionResult {
  performed: boolean;
  name?: string;
}

export interface PointerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PointerButtons {
  left: boolean;
  right: boolean;
  middle: boolean;
  any: boolean;
}

export interface PointerStateResult {
  x: number;
  y: number;
  primary: PointerRect;
  virtual: PointerRect;
  buttons: PointerButtons;
  dryRun?: boolean;
}

export interface PointerMoveResult {
  moved: boolean;
  x: number;
  y: number;
  requestedX: number;
  requestedY: number;
  dryRun?: boolean;
}

export type PointerButtonName = "left" | "right" | "middle";

export interface PointerButtonResult {
  performed: boolean;
  button: PointerButtonName;
  op: "down" | "up" | "click";
  dryRun?: boolean;
  buttons: PointerButtons;
}

export interface PointerLockResult {
  locked: boolean;
  dryRun?: boolean;
  mouseHookActive?: boolean;
}

export interface PointerReleaseResult {
  released: PointerButtonName[];
  emitted: boolean;
  dryRun?: boolean;
  buttons: PointerButtons;
}

export interface CursorHideResult {
  hidden: boolean;
  active: boolean;
  replaced?: number;
  dryRun?: boolean;
}

export interface CursorRestoreResult {
  restored: boolean;
  active: boolean;
  wasHidden?: boolean;
  dryRun?: boolean;
}

// Windows Core Audio master render endpoint state used for smart ducking.
export interface AudioStatusResult {
  available: boolean;
  volume: number;
  muted: boolean;
  ducked: boolean;
  peak: number;
  dryRun?: boolean;
}

export interface AudioDuckResult {
  ducked: boolean;
  before: number;
  target: number;
  volume: number;
  reason: string;
  dryRun?: boolean;
}

export interface AudioRestoreResult {
  restored: boolean;
  ducked: boolean;
  volume: number;
  reason: string;
  dryRun?: boolean;
}

export type HelperEvent =
  | { type: "hello"; version: string; pid: number; dryRun: boolean; hook: boolean }
  | { type: "kill_switch"; ts: number }
  | { type: "pointer_unlock"; ts: number }
  | { type: "exit"; code: number | null };

export type HelperInput = Record<string, unknown> & { action: string };

export function defaultHelperPath(): string {
  if (process.env.SKYFALL_HELPER_PATH) return process.env.SKYFALL_HELPER_PATH;
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  return join(
    projectRoot,
    "native",
    "Skyfall.Helper",
    "bin",
    "Release",
    "net10.0-windows",
    "Skyfall.Helper.exe",
  );
}

function minimalEnv(token: string): NodeJS.ProcessEnv {
  const allow = [
    "SystemRoot",
    "WINDIR",
    "PATH",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "PATHEXT",
  ];
  const env: NodeJS.ProcessEnv = { SKYFALL_HELPER_TOKEN: token };
  for (const key of allow) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  child: ChildProcessWithoutNullStreams;
}

export class NativeHelperClient {
  private readonly options: HelperOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, PendingRequest>();
  private listeners = new Set<(event: HelperEvent) => void>();
  private nextId = 1;
  private stdoutBuffer = "";
  private startError: Error | null = null;
  private token = "";

  constructor(options: HelperOptions = {}) {
    this.options = options;
  }

  onEvent(listener: (event: HelperEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get running(): boolean {
    return this.child !== null;
  }

  async start(): Promise<HelperPing> {
    if (this.child) throw new HelperError("already_started", "Native helper is already running.");
    const exe = this.options.helperPath ?? defaultHelperPath();
    if (!existsSync(exe)) {
      throw new HelperError(
        "helper_missing",
        `Native helper not found at ${exe}. Run "npm run build:helper".`,
      );
    }
    const token = this.options.token ?? randomBytes(24).toString("hex");
    this.token = token;
    const args = ["--kill-window-ms", String(this.options.killWindowMs ?? 600)];
    if (this.options.dryRun) args.push("--dry-run");
    if (this.options.noHook) args.push("--no-hook");
    if (this.options.noDxgi) args.push("--no-dxgi");

    this.startError = null;
    this.stdoutBuffer = "";
    const spawnProcess: HelperSpawn = this.options.spawnProcess ?? spawn;
    // The helper is a WinExe (no console window), so spawning it with a normal
    // show state never flashes a shell and never hands it SW_HIDE startup info.
    const child = spawnProcess(exe, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: false,
      env: minimalEnv(token),
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // A helper that exits (or closes a pipe) while a request is in flight
    // surfaces as a stream-level EPIPE/"write EOF" error event. Without these
    // listeners Node treats it as an uncaught exception and crashes Electron,
    // so every pipe gets an error handler the moment the child exists.
    child.stdin.on("error", (error: Error) => this.handleStdinError(child, error));
    child.stdout.on("error", (error: Error) => this.handleOutputError(child, error));
    child.stderr.on("error", () => {
      // Helper stderr is diagnostics only; a broken diagnostic pipe is ignored.
    });
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", () => {
      // Helper stderr is diagnostics only; never forward secrets or raw request data.
    });
    child.once("error", (error) => {
      if (this.child === child) {
        this.startError = error;
        this.child = null;
      }
      this.rejectAll(
        new HelperError("helper_start_failed", `Native helper failed to start: ${error.message}`),
        child,
      );
    });
    child.once("exit", (code) => {
      const current = this.child === child;
      if (current) this.child = null;
      this.rejectAll(new HelperError("helper_exited", `Native helper exited (${code ?? "null"}).`), child);
      // A stale exit from a replaced helper must not mark a fresh helper dead.
      if (current || this.child === null) this.emit({ type: "exit", code });
    });

    try {
      const ping = await this.request<HelperPing>("ping");
      return ping;
    } catch (error) {
      this.stop();
      if (error instanceof HelperError) throw error;
      throw new HelperError(
        "helper_start_failed",
        `Native helper failed to start: ${this.currentStartError()?.message ?? "unknown error"}`,
      );
    }
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.rejectAll(new HelperError("helper_stopped", "Native helper stopped."));
    if (child) {
      try {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
      } catch {
        // Ignore closed pipe.
      }
      // Closing stdin lets the helper run its own shutdown path (restoring
      // the system cursor and other global state) before it exits. Force-kill
      // only if it is still alive after a short grace period.
      const killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        } catch {
          // Ignore already exited process.
        }
      }, 800);
      killTimer.unref?.();
      if (child.exitCode !== null || child.signalCode !== null) {
        clearTimeout(killTimer);
      } else {
        child.once("exit", () => clearTimeout(killTimer));
      }
    }
  }

  request<T>(cmd: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const child = this.child;
    if (!child) {
      return Promise.reject(
        this.startError
          ? new HelperError("helper_start_failed", `Native helper failed to start: ${this.startError.message}`)
          : new HelperError("helper_not_running", "Native helper is not running."),
      );
    }
    const stdin = child.stdin;
    if (stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(
        new HelperError("helper_write_failed", "Native helper input stream is closed."),
      );
    }
    const id = String(this.nextId++);
    const line = `${JSON.stringify({ id, token: this.token, cmd, ...(payload ? { payload } : {}) })}\n`;
    const timeout = timeoutMs ?? this.options.requestTimeoutMs ?? 15000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HelperError("helper_timeout", `Native helper timed out on ${cmd}.`));
      }, timeout);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        child,
      });
      const failWrite = (error: Error): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new HelperError("helper_write_failed", error.message));
      };
      try {
        stdin.write(line, (error) => {
          if (error) failWrite(error);
        });
      } catch (error) {
        failWrite(error instanceof Error ? error : new Error("Native helper write failed."));
      }
    });
  }

  private handleStdinError(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child !== child) return;
    this.child = null;
    this.rejectAll(new HelperError("helper_write_failed", error.message), child);
    try {
      child.kill();
    } catch {
      // Process may already be gone.
    }
  }

  private handleOutputError(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.child !== child) return;
    this.child = null;
    this.rejectAll(
      new HelperError("helper_stream_failed", `Native helper output stream failed: ${error.message}`),
      child,
    );
    try {
      child.kill();
    } catch {
      // Process may already be gone.
    }
  }

  async ping(): Promise<HelperPing> {
    return this.request<HelperPing>("ping");
  }

  async arm(): Promise<void> {
    await this.request("arm");
  }

  async input(action: HelperInput): Promise<void> {
    await this.request("input", action, 20000);
  }

  async pointerState(): Promise<PointerStateResult> {
    return this.request<PointerStateResult>("pointer_state", undefined, 3000);
  }

  async pointerMovePx(x: number, y: number): Promise<PointerMoveResult> {
    return this.request<PointerMoveResult>("pointer_move_px", { x, y }, 3000);
  }

  async pointerButton(
    button: PointerButtonName,
    op: "down" | "up" | "click",
  ): Promise<PointerButtonResult> {
    return this.request<PointerButtonResult>("pointer_button", { button, op }, 3000);
  }

  async pointerPressing(): Promise<PointerButtons> {
    return this.request<PointerButtons>("pointer_pressing", undefined, 2000);
  }

  // Helper-side low-level mouse lock: while locked, every physical mouse
  // event is swallowed and only Skyfall's own tagged SendInput mouse events
  // pass. A single Esc emits pointer_unlock and releases the lock; Esc x2
  // (kill switch) unlocks and stops the run.
  async pointerLock(): Promise<PointerLockResult> {
    return this.request<PointerLockResult>("pointer_lock", undefined, 3000);
  }

  async pointerUnlock(): Promise<PointerLockResult> {
    return this.request<PointerLockResult>("pointer_unlock", undefined, 3000);
  }

  async pointerReleaseAll(): Promise<PointerReleaseResult> {
    return this.request<PointerReleaseResult>("pointer_release_all", undefined, 3000);
  }

  async pointerWheel(
    direction: "up" | "down" | "left" | "right",
    amount: number,
  ): Promise<{ performed: boolean; direction: string; amount: number; dryRun?: boolean }> {
    return this.request("pointer_wheel", { direction, amount }, 3000);
  }

  async cursorHide(): Promise<CursorHideResult> {
    return this.request<CursorHideResult>("cursor_hide", undefined, 3000);
  }

  async cursorRestore(): Promise<CursorRestoreResult> {
    return this.request<CursorRestoreResult>("cursor_restore", undefined, 3000);
  }

  async audioStatus(): Promise<AudioStatusResult> {
    return this.request<AudioStatusResult>("audio_status", undefined, 3000);
  }

  async duckAudio(factor: number, fadeMs: number): Promise<AudioDuckResult> {
    return this.request<AudioDuckResult>("audio_duck", { factor, fadeMs }, 4000);
  }

  async restoreAudio(fadeMs: number): Promise<AudioRestoreResult> {
    return this.request<AudioRestoreResult>("audio_restore", { fadeMs }, 4000);
  }

  async capture(options: { scale?: number } = {}): Promise<CaptureResult> {
    const result = await this.request<Omit<CaptureResult, "data">>("capture", {
      ...(options.scale === undefined ? {} : { scale: options.scale }),
    });
    return { ...result, data: new Uint8Array(Buffer.from(result.dataBase64, "base64")) };
  }

  async benchCapture(options: {
    frames?: number;
    intervalMs?: number;
    scale?: number;
  } = {}): Promise<CaptureBenchResult> {
    return this.request<CaptureBenchResult>("bench_capture", { ...options }, 120000);
  }

  async focusWindow(target: { id?: string; title?: string }): Promise<{ focused: boolean; handle: string; title: string }> {
    return this.request("focus_window", { ...target });
  }

  async launchApp(name: string): Promise<{ launched: boolean; pid?: number; dryRun?: boolean }> {
    return this.request("launch_app", { name });
  }

  async captureImage(
    options: {
      scale?: number;
      quality?: number;
      crop?: CaptureImageCrop;
      somTargets?: CaptureSomTarget[];
      forceFresh?: boolean;
      ruler?: boolean;
    } = {},
  ): Promise<CaptureImageResult> {
    return this.request<CaptureImageResult>("capture_image", { ...options }, 5000);
  }

  async waitFor(payload: {
    kind: "change" | "window" | "stable";
    title?: string;
    timeoutMs?: number;
    threshold?: number;
    stableMs?: number;
  }): Promise<WaitForResult> {
    const timeout = Math.max(100, Math.min(30000, Math.round(payload.timeoutMs ?? 5000)));
    return this.request<WaitForResult>("wait_for", { ...payload }, timeout + 3000);
  }

  async uiaAction(payload: {
    op: "toggle" | "select" | "expand" | "collapse" | "focus" | "scroll_into_view";
    x: number;
    y: number;
  }): Promise<UiaActionResult> {
    return this.request<UiaActionResult>("uia_action", { ...payload }, 5000);
  }

  async systemInfo(): Promise<SystemInfoResult> {
    return this.request<SystemInfoResult>("system_info", undefined, 4000);
  }

  async volumeControl(payload: {
    op: "get" | "set" | "step" | "mute" | "unmute";
    level?: number;
    delta?: number;
  }): Promise<VolumeControlResult> {
    return this.request<VolumeControlResult>("volume_control", { ...payload }, 4000);
  }

  async writeFile(path: string, content: string, append = false): Promise<FsWriteResult> {
    return this.request<FsWriteResult>("fs_write", { path, content, append }, 10000);
  }

  async fileOps(payload: {
    op: "mkdir" | "copy" | "move" | "rename" | "recycle";
    path: string;
    dest?: string;
  }): Promise<FsOpsResult> {
    return this.request<FsOpsResult>("fs_ops", { ...payload }, 15000);
  }

  async searchFiles(payload: {
    path: string;
    query: string;
    maxResults?: number;
    maxMs?: number;
  }): Promise<FsSearchResult> {
    return this.request<FsSearchResult>("fs_search", { ...payload }, (payload.maxMs ?? 2500) + 5000);
  }

  async pointerMoveSmooth(payload: {
    x: number;
    y: number;
    durationMs?: number;
    humanized?: boolean;
  }): Promise<{ moved: boolean; x: number; y: number; elapsedMs?: number; dryRun?: boolean }> {
    return this.request("pointer_move_smooth", { ...payload }, Math.max(4000, (payload.durationMs ?? 200) + 3000));
  }

  async pointerClickSmooth(payload: {
    x: number;
    y: number;
    button?: "left" | "right" | "middle" | "x1" | "x2";
    count?: number;
    durationMs?: number;
    modifiers?: string[];
    holdMs?: number;
    humanized?: boolean;
    settleMs?: number;
    clickHoldMs?: number;
  }): Promise<{ performed: boolean; x: number; y: number; elapsedMs?: number; dryRun?: boolean }> {
    return this.request(
      "pointer_click_smooth",
      { ...payload },
      Math.max(5000, (payload.durationMs ?? 200) + (payload.holdMs ?? 0) + 4000),
    );
  }

  async pointerDragSmooth(payload: {
    from: { x: number; y: number };
    to: { x: number; y: number };
    waypoints?: Array<{ x: number; y: number }>;
    button?: "left" | "right" | "middle";
    modifiers?: string[];
    durationMs?: number;
    holdMs?: number;
    settleMs?: number;
    humanized?: boolean;
  }): Promise<{ performed: boolean; x: number; y: number; elapsedMs?: number; dryRun?: boolean }> {
    return this.request(
      "pointer_drag_smooth",
      { ...payload },
      Math.max(6000, (payload.durationMs ?? 300) + (payload.holdMs ?? 50) + (payload.settleMs ?? 40) + 5000),
    );
  }

  async pointerWheelSmooth(payload: {
    direction: "up" | "down" | "left" | "right";
    amount: number;
    humanized?: boolean;
    stepDelayMs?: number;
  }): Promise<{ performed: boolean; dryRun?: boolean }> {
    return this.request("pointer_wheel_smooth", { ...payload }, 5000);
  }

  async shellExec(command: string, timeoutMs = 15000): Promise<ShellExecResult> {
    const safeTimeout = Math.max(500, Math.min(60000, Math.round(timeoutMs)));
    return this.request<ShellExecResult>(
      "shell_exec",
      { command, timeoutMs: safeTimeout },
      safeTimeout + 5000,
    );
  }

  async listDir(path: string): Promise<FsListResult> {
    return this.request<FsListResult>("fs_list", { path }, 10000);
  }

  async readFile(path: string, maxChars = 8192): Promise<FsReadResult> {
    return this.request<FsReadResult>("fs_read", { path, maxChars }, 10000);
  }

  async windowControl(payload: {
    op: string;
    id?: string;
    title?: string;
    x?: number;
    y?: number;
    w?: number;
    h?: number;
    on?: boolean;
  }): Promise<WindowControlResult> {
    return this.request<WindowControlResult>("window_control", { ...payload }, 5000);
  }

  async listWindows(): Promise<WindowListResult> {
    return this.request<WindowListResult>("list_windows", undefined, 5000);
  }

  async clipboardRead(): Promise<{ text: string }> {
    return this.request<{ text: string }>("clipboard_read", undefined, 5000);
  }

  async clipboardWrite(text: string): Promise<{ written: boolean }> {
    return this.request<{ written: boolean }>("clipboard_write", { text }, 5000);
  }

  async uiaInvoke(point: { x: number; y: number }): Promise<UiaActionResult> {
    return this.request<UiaActionResult>("uia_invoke", { ...point }, 5000);
  }

  async uiaSetValue(point: { x: number; y: number }, text: string): Promise<UiaActionResult> {
    return this.request<UiaActionResult>("uia_set_value", { ...point, text }, 5000);
  }

  async probeSecureField(): Promise<SecureFieldResult> {
    return this.request<SecureFieldResult>("probe_secure_field", undefined, 2000);
  }

  async scanTargets(
    options: { maxTargets?: number; maxNodes?: number; maxMs?: number; timeoutMs?: number } = {},
  ): Promise<TargetScanResult> {
    const { timeoutMs, ...payload } = options;
    return this.request<TargetScanResult>("uia_targets", { ...payload }, timeoutMs ?? 4000);
  }

  private currentStartError(): Error | null {
    return this.startError;
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line) this.handleLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const record = parsed as Record<string, unknown>;
    if (typeof record.event === "string") {
      if (record.event === "hello") {
        const info = (record as { version?: unknown; pid?: unknown; dryRun?: unknown; hook?: unknown });
        this.emit({
          type: "hello",
          version: String(info.version ?? ""),
          pid: Number(info.pid ?? 0),
          dryRun: info.dryRun === true,
          hook: info.hook === true,
        });
      } else if (record.event === "kill_switch") {
        this.emit({ type: "kill_switch", ts: Number((record as { ts?: unknown }).ts ?? Date.now()) });
      } else if (record.event === "pointer_unlock") {
        this.emit({
          type: "pointer_unlock",
          ts: Number((record as { ts?: unknown }).ts ?? Date.now()),
        });
      }
      return;
    }
    const id = record.id;
    if (typeof id !== "string" && typeof id !== "number") return;
    const entry = this.pending.get(String(id));
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(String(id));
    if (record.ok === true) {
      entry.resolve(record.result);
    } else {
      const error = record.error as { code?: unknown; message?: unknown } | undefined;
      entry.reject(
        new HelperError(String(error?.code ?? "helper_error"), String(error?.message ?? "Helper error.")),
      );
    }
  }

  private rejectAll(error: Error, child?: ChildProcessWithoutNullStreams): void {
    for (const [id, entry] of [...this.pending]) {
      if (child && entry.child !== child) continue;
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  private emit(event: HelperEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listeners must not break IPC parsing.
      }
    }
  }
}
