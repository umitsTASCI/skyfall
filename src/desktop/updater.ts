import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";

// In-app GitHub updater core. This module is pure Node (no Electron imports)
// so manifest validation, download verification and the PowerShell apply
// script can be unit-tested without a display server.

export const UPDATE_REPO = "umitsTASCI/skyfall";
export const UPDATE_MANIFEST_URL = `https://github.com/${UPDATE_REPO}/releases/latest/download/latest.json`;
export const UPDATE_RESULT_FILE = "skyfall-update-result.json";
export const UPDATE_ASSET_PREFIX = "skyfall-update-";
export const UPDATE_MAX_MANIFEST_BYTES = 64 * 1024;
export const UPDATE_MAX_ZIP_BYTES = 512 * 1024 * 1024;
export const UPDATE_MAX_NOTES_CHARS = 4000;
export const UPDATE_MIN_WAIT_SECONDS = 0;
export const UPDATE_MAX_WAIT_SECONDS = 120;

export const UPDATE_PAYLOAD_REQUIRED = [
  "package.json",
  "dist/desktop/main.js",
  "native/Skyfall.Helper/bin/Release/net10.0-windows/Skyfall.Helper.exe",
] as const;

// Same hygiene rules the Windows installer enforces before staging a build.
export const UPDATE_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /vault\.bin/i,
  /memory\.bin/i,
  /(?:^|\/)config\.json$/i,
  /\.(?:key|pem|pfx|p12|log|pdb|bak|tmp)$/i,
  /\.js\.map$/i,
];

export type UpdateErrorCode =
  | "network"
  | "timeout"
  | "http"
  | "invalid_manifest"
  | "too_large"
  | "download"
  | "size_mismatch"
  | "hash_mismatch"
  | "write_failed"
  | "not_available"
  | "busy"
  | "unsupported"
  | "uac_cancelled"
  | "apply_failed"
  | "not_confirmed"
  | "smoke_blocked"
  | "version_mismatch"
  | "cancelled";

export class UpdateError extends Error {
  readonly code: UpdateErrorCode;
  readonly detail?: string;

  constructor(code: UpdateErrorCode, message?: string, detail?: string) {
    super(message ?? code);
    this.name = "UpdateError";
    this.code = code;
    const cleanDetail = typeof detail === "string" ? detail.replace(/\s+/g, " ").trim() : "";
    this.detail = cleanDetail ? cleanDetail.slice(0, 240) : undefined;
  }
}

export interface UpdateManifest {
  version: string;
  asset: string;
  sha256: string;
  size: number;
  notes?: string;
  publishedAt?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SEMVER_RE = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

export function isValidSemver(value: unknown): value is string {
  return typeof value === "string" && SEMVER_RE.test(value);
}

export function parseSemver(value: string): [number, number, number] | null {
  const match = SEMVER_RE.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) {
    throw new UpdateError("invalid_manifest", "Version is not a semantic version.");
  }
  for (let i = 0; i < 3; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0;
}

export function parseUpdateManifest(input: unknown): UpdateManifest {
  let data: unknown = input;
  if (typeof input === "string") {
    try {
      data = JSON.parse(input.replace(/^\uFEFF/, ""));
    } catch {
      throw new UpdateError("invalid_manifest", "Update manifest is not valid JSON.");
    }
  }
  if (!isRecord(data)) {
    throw new UpdateError("invalid_manifest", "Update manifest must be a JSON object.");
  }
  const version = data.version;
  if (!isValidSemver(version)) {
    throw new UpdateError("invalid_manifest", "Update manifest version is invalid.");
  }
  const asset = data.asset;
  const expectedAsset = `${UPDATE_ASSET_PREFIX}${version}.zip`;
  if (typeof asset !== "string" || !SAFE_FILENAME_RE.test(asset) || asset !== expectedAsset) {
    throw new UpdateError("invalid_manifest", "Update manifest asset name is invalid.");
  }
  const sha256 = data.sha256;
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
    throw new UpdateError("invalid_manifest", "Update manifest checksum is invalid.");
  }
  const size = data.size;
  if (
    typeof size !== "number" ||
    !Number.isInteger(size) ||
    size <= 0 ||
    size > UPDATE_MAX_ZIP_BYTES
  ) {
    throw new UpdateError("invalid_manifest", "Update manifest size is invalid.");
  }
  let notes: string | undefined;
  if (data.notes !== undefined) {
    if (typeof data.notes !== "string") {
      throw new UpdateError("invalid_manifest", "Update manifest notes are invalid.");
    }
    notes = data.notes.trim();
    if (notes.length > UPDATE_MAX_NOTES_CHARS) {
      notes = `${notes.slice(0, UPDATE_MAX_NOTES_CHARS - 1)}…`;
    }
    if (!notes) notes = undefined;
  }
  let publishedAt: string | undefined;
  if (data.publishedAt !== undefined) {
    if (typeof data.publishedAt !== "string" || data.publishedAt.length > 40) {
      throw new UpdateError("invalid_manifest", "Update manifest date is invalid.");
    }
    publishedAt = data.publishedAt;
  }
  const manifest: UpdateManifest = { version, asset, sha256, size };
  if (notes !== undefined) manifest.notes = notes;
  if (publishedAt !== undefined) manifest.publishedAt = publishedAt;
  return manifest;
}

function assertManifest(manifest: UpdateManifest): void {
  if (!isRecord(manifest)) {
    throw new UpdateError("invalid_manifest", "Update manifest is invalid.");
  }
  if (!isValidSemver(manifest.version)) {
    throw new UpdateError("invalid_manifest", "Update manifest version is invalid.");
  }
  if (
    typeof manifest.asset !== "string" ||
    !SAFE_FILENAME_RE.test(manifest.asset) ||
    manifest.asset !== `${UPDATE_ASSET_PREFIX}${manifest.version}.zip`
  ) {
    throw new UpdateError("invalid_manifest", "Update manifest asset name is invalid.");
  }
  if (typeof manifest.sha256 !== "string" || !SHA256_RE.test(manifest.sha256)) {
    throw new UpdateError("invalid_manifest", "Update manifest checksum is invalid.");
  }
  if (
    typeof manifest.size !== "number" ||
    !Number.isInteger(manifest.size) ||
    manifest.size <= 0 ||
    manifest.size > UPDATE_MAX_ZIP_BYTES
  ) {
    throw new UpdateError("invalid_manifest", "Update manifest size is invalid.");
  }
}

// Derive the release asset URL from the verified version and asset name; the
// manifest never supplies a free-form URL that could point at another host.
export function manifestAssetUrl(manifest: UpdateManifest, repo: string = UPDATE_REPO): string {
  assertManifest(manifest);
  return `https://github.com/${repo}/releases/download/v${manifest.version}/${manifest.asset}`;
}

function errorDetail(error: unknown): string | undefined {
  if (!(error instanceof Error)) return typeof error === "string" ? error : undefined;
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message) return cause.message;
  if (isRecord(cause) && typeof cause.code === "string") return cause.code;
  return error.message;
}

function classifyNetworkError(error: unknown, timedOut: boolean, fallbackCode: UpdateErrorCode): UpdateError {
  if (error instanceof UpdateError) return error;
  if (timedOut) return new UpdateError("timeout", "Network request timed out.");
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return new UpdateError("timeout", "Network request timed out.");
  }
  return new UpdateError(fallbackCode, "Network request failed.", errorDetail(error));
}

export interface CheckForUpdateOptions {
  currentVersion: string;
  fetchImpl?: typeof fetch;
  manifestUrl?: string;
  timeoutMs?: number;
  userAgent?: string;
}

export type UpdateCheckResult =
  | { status: "up_to_date"; currentVersion: string; latestVersion: string }
  | { status: "available"; currentVersion: string; manifest: UpdateManifest };

export async function checkForUpdate(options: CheckForUpdateOptions): Promise<UpdateCheckResult> {
  if (!isValidSemver(options.currentVersion)) {
    throw new UpdateError("unsupported", "Current version is not a semantic version.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1000, Math.round(options.timeoutMs ?? 20000));
  const url = options.manifestUrl ?? UPDATE_MANIFEST_URL;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      cache: "no-store",
      headers: {
        accept: "application/json",
        "user-agent": options.userAgent ?? "Skyfall-Updater",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw classifyNetworkError(error, false, "network");
  }
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // Draining the rejected body is best effort.
    }
    throw new UpdateError("http", `Update server returned HTTP ${response.status}.`, `HTTP ${response.status}`);
  }
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > UPDATE_MAX_MANIFEST_BYTES) {
    try {
      await response.body?.cancel();
    } catch {
      // Best effort.
    }
    throw new UpdateError("too_large", "Update manifest is too large.");
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw classifyNetworkError(error, false, "network");
  }
  if (Buffer.byteLength(text, "utf8") > UPDATE_MAX_MANIFEST_BYTES) {
    throw new UpdateError("too_large", "Update manifest is too large.");
  }
  const manifest = parseUpdateManifest(text);
  if (compareVersions(manifest.version, options.currentVersion) <= 0) {
    return {
      status: "up_to_date",
      currentVersion: options.currentVersion,
      latestVersion: manifest.version,
    };
  }
  return { status: "available", currentVersion: options.currentVersion, manifest };
}

export interface UpdateDownload {
  zipPath: string;
  tempDir: string;
  size: number;
  sha256: string;
  version: string;
}

export interface DownloadUpdateOptions {
  fetchImpl?: typeof fetch;
  assetUrl?: string;
  tempDir?: string;
  onProgress?: (received: number, total: number) => void;
  idleTimeoutMs?: number;
  userAgent?: string;
}

export async function downloadUpdate(
  manifest: UpdateManifest,
  options: DownloadUpdateOptions = {},
): Promise<UpdateDownload> {
  assertManifest(manifest);
  const fetchImpl = options.fetchImpl ?? fetch;
  const assetUrl = options.assetUrl ?? manifestAssetUrl(manifest);
  const idleMs = Math.max(1000, Math.round(options.idleTimeoutMs ?? 60000));
  const tempDir = options.tempDir ?? (await mkdtemp(join(tmpdir(), "skyfall-update-")));
  const zipPath = join(tempDir, manifest.asset);
  const controller = new AbortController();
  let idleTimer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const armIdleTimer = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleMs);
    idleTimer.unref?.();
  };

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    armIdleTimer();
    let response: Response;
    try {
      response = await fetchImpl(assetUrl, {
        method: "GET",
        redirect: "follow",
        cache: "no-store",
        headers: {
          accept: "application/octet-stream",
          "user-agent": options.userAgent ?? "Skyfall-Updater",
        },
        signal: controller.signal,
      });
    } catch (error) {
      throw classifyNetworkError(error, timedOut, "download");
    }
    if (!response.ok || !response.body) {
      try {
        await response.body?.cancel();
      } catch {
        // Best effort.
      }
      throw new UpdateError(
        "download",
        `Update download returned HTTP ${response.status}.`,
        `HTTP ${response.status}`,
      );
    }
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > 0 && Math.round(declared) !== manifest.size) {
      try {
        await response.body.cancel();
      } catch {
        // Best effort.
      }
      throw new UpdateError(
        "size_mismatch",
        "Update download size does not match the manifest.",
        `expected ${manifest.size}, got ${Math.round(declared)}`,
      );
    }
    reader = response.body.getReader();
    try {
      handle = await open(zipPath, "w");
    } catch (error) {
      throw new UpdateError("write_failed", "Could not write the update file.", errorDetail(error));
    }
    const hash = createHash("sha256");
    let received = 0;
    while (true) {
      armIdleTimer();
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (error) {
        throw classifyNetworkError(error, timedOut, "download");
      }
      if (result.done) break;
      const chunk = result.value;
      if (!chunk || chunk.byteLength === 0) continue;
      received += chunk.byteLength;
      if (received > manifest.size) {
        throw new UpdateError(
          "size_mismatch",
          "Update download is larger than the manifest size.",
          `expected ${manifest.size}, got >${manifest.size}`,
        );
      }
      hash.update(chunk);
      try {
        await handle.write(chunk);
      } catch (error) {
        throw new UpdateError("write_failed", "Could not write the update file.", errorDetail(error));
      }
      options.onProgress?.(received, manifest.size);
    }
    if (received !== manifest.size) {
      throw new UpdateError(
        "size_mismatch",
        "Update download is incomplete.",
        `expected ${manifest.size}, got ${received}`,
      );
    }
    const digest = hash.digest("hex");
    if (digest !== manifest.sha256) {
      throw new UpdateError("hash_mismatch", "Update checksum verification failed.");
    }
    try {
      await handle.close();
    } finally {
      handle = undefined;
    }
    try {
      reader.releaseLock();
    } finally {
      reader = undefined;
    }
    return { zipPath, tempDir, size: manifest.size, sha256: manifest.sha256, version: manifest.version };
  } catch (error) {
    try {
      await reader?.cancel();
    } catch {
      // Best effort.
    }
    try {
      await handle?.close();
    } catch {
      // Best effort.
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    if (error instanceof UpdateError) throw error;
    throw new UpdateError("download", "Update download failed.", errorDetail(error));
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }
}

/* ---------- Installed layout + result markers ---------- */

export function isSafeSkyfallInstallDir(targetPath: string): boolean {
  if (typeof targetPath !== "string") return false;
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed !== targetPath) return false;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (!isAbsolute(trimmed)) return false;
  const stripped = normalize(resolve(trimmed)).replace(/[\\/]+$/, "");
  const parts = stripped.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 3) return false;
  if (basename(stripped).toLowerCase() !== "skyfall") return false;
  if (existsSync(join(stripped, ".git"))) return false;
  if (existsSync(stripped)) {
    try {
      if (lstatSync(stripped).isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export interface InstalledLayout {
  installDir: string;
  appDir: string;
}

// Packaged Skyfall runs from <install>\Skyfall.exe with the app payload at
// <install>\resources\app. Anything else (dev checkout, foreign layout) is
// refused so updates can never swap an unexpected directory.
export function resolveInstalledLayout(appPath: string, execPath: string): InstalledLayout | null {
  if (typeof appPath !== "string" || typeof execPath !== "string") return null;
  const appDir = resolve(appPath);
  if (basename(appDir).toLowerCase() !== "app") return null;
  const resourcesDir = dirname(appDir);
  if (basename(resourcesDir).toLowerCase() !== "resources") return null;
  const installDir = dirname(resourcesDir);
  if (!isSafeSkyfallInstallDir(installDir)) return null;
  try {
    if (lstatSync(resourcesDir).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const expectedExe = join(installDir, "Skyfall.exe");
  if (resolve(execPath).toLowerCase() !== expectedExe.toLowerCase()) return null;
  if (!existsSync(expectedExe)) return null;
  if (!existsSync(join(appDir, "package.json"))) return null;
  return { installDir, appDir };
}

// A write probe decides whether the update script needs an elevated launch.
export function needsElevationForUpdate(installDir: string): boolean {
  const probeDir = join(installDir, "resources");
  const probe = join(probeDir, `.skyfall-update-probe-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(probe, "probe", { flag: "wx" });
    try {
      unlinkSync(probe);
    } catch {
      // Best effort cleanup.
    }
    return false;
  } catch {
    return true;
  }
}

export interface UpdateResultMarker {
  status: "success" | "failed";
  version?: string;
  message?: string;
  at?: number;
}

export function updateResultPath(tempDir: string = tmpdir()): string {
  return join(tempDir, UPDATE_RESULT_FILE);
}

// Reads and consumes the marker written by the apply script on the previous
// run. Malformed or stale markers are removed without surfacing errors.
export function readUpdateResultMarker(path: string): UpdateResultMarker | null {
  let raw: string;
  try {
    if (!existsSync(path)) return null;
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    unlinkSync(path);
  } catch {
    // Best effort.
  }
  try {
    const data: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!isRecord(data)) return null;
    const status = data.status === "success" ? "success" : data.status === "failed" ? "failed" : null;
    if (!status) return null;
    const marker: UpdateResultMarker = { status };
    if (isValidSemver(data.version)) marker.version = data.version;
    if (typeof data.message === "string" && /^[a-z0-9_]{1,64}$/.test(data.message)) {
      marker.message = data.message;
    }
    if (typeof data.at === "number" && Number.isFinite(data.at)) marker.at = data.at;
    return marker;
  } catch {
    return null;
  }
}

/* ---------- Elevated apply script ---------- */

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export interface UpdateApplyInput {
  installDir: string;
  version: string;
  zipPath: string;
  sha256: string;
  size: number;
  resultPath: string;
  parentPid?: number;
  relaunch?: boolean;
  selfDelete?: boolean;
  waitSeconds?: number;
  stopProcesses?: boolean;
}

function assertScriptPath(value: string, label: string): void {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new UpdateError("apply_failed", `${label} is invalid.`);
  }
  if (!isAbsolute(value)) {
    throw new UpdateError("apply_failed", `${label} must be an absolute path.`);
  }
}

export function buildUpdateApplyScript(input: UpdateApplyInput): string {
  if (!isSafeSkyfallInstallDir(input.installDir)) {
    throw new UpdateError("apply_failed", "Refusing unsafe install directory.");
  }
  if (!isValidSemver(input.version)) {
    throw new UpdateError("apply_failed", "Refusing invalid target version.");
  }
  if (typeof input.sha256 !== "string" || !SHA256_RE.test(input.sha256)) {
    throw new UpdateError("apply_failed", "Refusing invalid checksum.");
  }
  if (!Number.isInteger(input.size) || input.size <= 0 || input.size > UPDATE_MAX_ZIP_BYTES) {
    throw new UpdateError("apply_failed", "Refusing invalid update size.");
  }
  assertScriptPath(input.zipPath, "Update archive path");
  assertScriptPath(input.resultPath, "Update result path");

  const parentPid =
    typeof input.parentPid === "number" && Number.isInteger(input.parentPid) && input.parentPid > 0
      ? input.parentPid
      : 0;
  const relaunch = input.relaunch !== false;
  const selfDelete = input.selfDelete !== false;
  const stopProcesses = input.stopProcesses !== false;
  const waitSeconds = Math.min(
    UPDATE_MAX_WAIT_SECONDS,
    Math.max(UPDATE_MIN_WAIT_SECONDS, Math.round(input.waitSeconds ?? 20)),
  );

  const lines: string[] = [
    "$ErrorActionPreference = 'Stop'",
    `$installDir = ${psSingleQuote(normalize(resolve(input.installDir)))}`,
    `$expectedVersion = ${psSingleQuote(input.version)}`,
    `$zipPath = ${psSingleQuote(normalize(resolve(input.zipPath)))}`,
    `$expectedSha256 = ${psSingleQuote(input.sha256)}`,
    `$expectedSize = ${input.size}`,
    `$resultPath = ${psSingleQuote(normalize(resolve(input.resultPath)))}`,
    `$parentPid = ${parentPid}`,
    `$relaunch = $${relaunch ? "true" : "false"}`,
    `$selfDelete = $${selfDelete ? "true" : "false"}`,
    `$stopProcesses = $${stopProcesses ? "true" : "false"}`,
    `$waitSeconds = ${waitSeconds}`,
    "",
    "function Write-UpdateResult([string]$status, [string]$message) {",
    "  try {",
    "    $payload = [ordered]@{",
    "      status = $status",
    "      version = $expectedVersion",
    "      message = $message",
    "      at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
    "    }",
    "    $json = $payload | ConvertTo-Json -Compress",
    "    [IO.File]::WriteAllText($resultPath, $json, (New-Object System.Text.UTF8Encoding($false)))",
    "  } catch { }",
    "}",
    "",
    "function Test-SafeInstallDir([string]$path) {",
    "  if (-not $path) { return $false }",
    "  $full = [IO.Path]::GetFullPath($path).TrimEnd('\\', '/')",
    "  $parts = $full -split '[\\\\/]+' | Where-Object { $_ -ne '' }",
    "  if ($parts.Count -lt 3) { return $false }",
    "  if ([IO.Path]::GetFileName($full) -ine 'Skyfall') { return $false }",
    "  if (Test-Path -LiteralPath (Join-Path $full '.git')) { return $false }",
    "  if (Test-Path -LiteralPath $full) {",
    "    $item = Get-Item -LiteralPath $full -Force",
    "    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }",
    "  }",
    "  return $true",
    "}",
    "",
    "function Start-SkyfallApp([string]$exe) {",
    "  if (-not $relaunch) { return $false }",
    "  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { return $false }",
    "  try {",
    "    Start-Process -FilePath 'explorer.exe' -ArgumentList ('\"' + $exe + '\"') -ErrorAction Stop | Out-Null",
    "  } catch { }",
    "  for ($i = 0; $i -lt 24; $i++) {",
    "    Start-Sleep -Milliseconds 250",
    "    $running = Get-Process -Name 'Skyfall' -ErrorAction SilentlyContinue | Where-Object {",
    "      try { $_.Path -and ($_.Path -ieq $exe) } catch { $false }",
    "    }",
    "    if ($running) { return $true }",
    "  }",
    "  try {",
    "    Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) -ErrorAction Stop | Out-Null",
    "    return $true",
    "  } catch { return $false }",
    "}",
    "",
    "function Test-ZipPayload([string]$zip, [string]$destination) {",
    "  $maxEntries = 20000",
    "  $maxTotal = 1073741824",
    "  $forbidden = '(?i)(^\\.env($|\\.)|vault\\.bin|memory\\.bin|^config\\.json$|\\.(key|pem|pfx|p12)$)'",
    "  $archive = $null",
    "  try {",
    "    $archive = [IO.Compression.ZipFile]::OpenRead($zip)",
    "    if ($archive.Entries.Count -le 0 -or $archive.Entries.Count -gt $maxEntries) { return 'invalid_entry_count' }",
    "    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)",
    "    $total = [long]0",
    "    $destFull = [IO.Path]::GetFullPath($destination).TrimEnd('\\', '/') + '\\'",
    "    foreach ($entry in $archive.Entries) {",
    "      $name = $entry.FullName",
    "      if (-not $name) { return 'empty_entry_name' }",
    "      $normalized = $name.Replace('\\', '/')",
    "      if ($normalized.StartsWith('/')) { return 'absolute_entry' }",
    "      if ($normalized -match '^[A-Za-z]:') { return 'drive_entry' }",
    "      if ($normalized -match '[\\x00-\\x1f]') { return 'control_entry' }",
    "      if ($normalized -match '//') { return 'empty_segment' }",
    "      if ($normalized.TrimEnd('/') -eq '') { return 'empty_entry_name' }",
    "      $segments = $normalized.TrimEnd('/').Split('/')",
    "      foreach ($segment in $segments) {",
    "        if ($segment -eq '..') { return 'traversal_entry' }",
    "        if ($segment -eq '.') { return 'dot_entry' }",
    "      }",
    "      if (-not $seen.Add($normalized.TrimEnd('/'))) { return 'duplicate_entry' }",
    "      $leaf = $segments[$segments.Length - 1]",
    "      if ($leaf -and ($leaf -match $forbidden)) { return 'forbidden_entry' }",
    "      $full = [IO.Path]::GetFullPath((Join-Path $destFull $normalized))",
    "      if (-not $full.StartsWith($destFull, [StringComparison]::OrdinalIgnoreCase)) { return 'escape_entry' }",
    "      $total += $entry.Length",
    "      if ($total -gt $maxTotal) { return 'payload_too_large' }",
    "    }",
    "    return 'ok'",
    "  } catch {",
    "    return 'zip_open_failed'",
    "  } finally {",
    "    if ($archive) { $archive.Dispose() }",
    "  }",
    "}",
    "",
    "$stamp = [Guid]::NewGuid().ToString('N')",
    "$extractDir = \"$installDir.update-$stamp\"",
    "$appDir = Join-Path $installDir 'resources\\app'",
    "$exePath = Join-Path $installDir 'Skyfall.exe'",
    "$helperRel = 'native\\Skyfall.Helper\\bin\\Release\\net10.0-windows\\Skyfall.Helper.exe'",
    "$backupDir = $null",
    "$hadBackup = $false",
    "$swapped = $false",
    "$exitCode = 1",
    "$message = 'unknown_error'",
    "",
    "try {",
    "  Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "  if (-not (Test-SafeInstallDir $installDir)) { $message = 'unsafe_install_dir'; throw $message }",
    "  if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) { $message = 'missing_install'; throw $message }",
    "  if (-not (Test-Path -LiteralPath $appDir -PathType Container)) { $message = 'missing_install'; throw $message }",
    "  $resourcesItem = Get-Item -LiteralPath (Split-Path -Parent $appDir) -Force",
    "  if ($resourcesItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { $message = 'unsafe_install_dir'; throw $message }",
    "  $appItem = Get-Item -LiteralPath $appDir -Force",
    "  if ($appItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { $message = 'unsafe_install_dir'; throw $message }",
    "  if (-not (Test-Path -LiteralPath (Join-Path $appDir 'dist\\desktop\\main.js') -PathType Leaf)) { $message = 'missing_install'; throw $message }",
    "",
    "  if ($parentPid -gt 0) {",
    "    $deadline = (Get-Date).AddSeconds($waitSeconds)",
    "    while ((Get-Date) -lt $deadline) {",
    "      $p = Get-Process -Id $parentPid -ErrorAction SilentlyContinue",
    "      if (-not $p) { break }",
    "      Start-Sleep -Milliseconds 150",
    "    }",
    "  }",
    "",
    "  if ($stopProcesses) {",
    "    $installPrefix = $installDir.TrimEnd('\\', '/') + '\\'",
    "    for ($round = 0; $round -lt 3; $round++) {",
    "      $running = Get-Process -Name 'Skyfall', 'Skyfall.Helper' -ErrorAction SilentlyContinue | Where-Object {",
    "        try { $_.Path -and ($_.Path.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase)) } catch { $false }",
    "      }",
    "      if (-not $running) { break }",
    "      $running | Stop-Process -Force -ErrorAction SilentlyContinue",
    "      Start-Sleep -Milliseconds 350",
    "    }",
    "  }",
    "",
    "  if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf)) { $message = 'missing_download'; throw $message }",
    "  $zipItem = Get-Item -LiteralPath $zipPath -Force",
    "  if ($zipItem.Length -ne $expectedSize) { $message = 'size_mismatch'; throw $message }",
    "  $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()",
    "  if ($actualHash -ne $expectedSha256) { $message = 'hash_mismatch'; throw $message }",
    "  $check = Test-ZipPayload $zipPath $extractDir",
    "  if ($check -ne 'ok') { $message = 'payload_' + $check; throw $message }",
    "",
    "  [IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractDir)",
    "  if (-not (Test-Path -LiteralPath (Join-Path $extractDir 'package.json') -PathType Leaf)) { $message = 'payload_incomplete'; throw $message }",
    "  if (-not (Test-Path -LiteralPath (Join-Path $extractDir 'dist\\desktop\\main.js') -PathType Leaf)) { $message = 'payload_incomplete'; throw $message }",
    "  if (-not (Test-Path -LiteralPath (Join-Path $extractDir $helperRel) -PathType Leaf)) { $message = 'payload_incomplete'; throw $message }",
    "  $pkg = Get-Content -LiteralPath (Join-Path $extractDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json",
    "  if ($pkg.version -ne $expectedVersion) { $message = 'version_mismatch'; throw $message }",
    "",
    "  $forbiddenRx = '(?i)(^\\.env($|\\.)|vault\\.bin|memory\\.bin|^config\\.json$|\\.(key|pem|pfx|p12|log|pdb|bak|tmp)$|\\.js\\.map$)'",
    "  $bad = Get-ChildItem -LiteralPath $extractDir -Recurse -File -Force | Where-Object { $_.Name -match $forbiddenRx } | Select-Object -First 1",
    "  if ($bad) { $message = 'payload_forbidden_file'; throw $message }",
    "",
    "  $backupDir = Join-Path $installDir ('resources\\app.backup-' + $stamp)",
    "  try {",
    "    Move-Item -LiteralPath $appDir -Destination $backupDir -Force",
    "    $hadBackup = $true",
    "    Move-Item -LiteralPath $extractDir -Destination $appDir -Force",
    "    $swapped = $true",
    "    $installedPkg = Get-Content -LiteralPath (Join-Path $appDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json",
    "    if ($installedPkg.version -ne $expectedVersion) { $message = 'installed_version_mismatch'; throw $message }",
    "    if (-not (Test-Path -LiteralPath (Join-Path $appDir 'dist\\desktop\\main.js') -PathType Leaf)) { $message = 'installed_incomplete'; throw $message }",
    "    if (-not (Test-Path -LiteralPath (Join-Path $appDir $helperRel) -PathType Leaf)) { $message = 'installed_incomplete'; throw $message }",
    "  } catch {",
    "    if ($message -eq 'unknown_error') { $message = 'swap_failed' }",
    "    try {",
    "      if ($swapped -and (Test-Path -LiteralPath $appDir)) {",
    "        Remove-Item -LiteralPath $appDir -Recurse -Force -ErrorAction SilentlyContinue",
    "      }",
    "      if ($hadBackup -and (Test-Path -LiteralPath $backupDir) -and (-not (Test-Path -LiteralPath $appDir))) {",
    "        Move-Item -LiteralPath $backupDir -Destination $appDir -Force -ErrorAction SilentlyContinue",
    "      }",
    "    } catch { }",
    "    throw $message",
    "  }",
    "",
    "  if ($hadBackup) {",
    "    for ($i = 0; $i -lt 12; $i++) {",
    "      if (-not (Test-Path -LiteralPath $backupDir)) { break }",
    "      try { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction Stop } catch { Start-Sleep -Milliseconds 250 }",
    "    }",
    "  }",
    "",
    "  Write-Output \"SKYFALL_UPDATE_APPLIED version=$expectedVersion\"",
    "  Write-UpdateResult 'success' ''",
    "  $relaunched = Start-SkyfallApp $exePath",
    "  $exitCode = 0",
    "} catch {",
    "  if (-not $message -or $message -eq 'unknown_error') { $message = 'apply_failed' }",
    "  Write-Output \"SKYFALL_UPDATE_FAILED code=$message\"",
    "  Write-UpdateResult 'failed' $message",
    "  if (Test-Path -LiteralPath $exePath -PathType Leaf) { Start-SkyfallApp $exePath | Out-Null }",
    "} finally {",
    "  if (Test-Path -LiteralPath $extractDir) {",
    "    Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue",
    "  }",
    "  try {",
    "    $zipParent = Split-Path -Parent $zipPath",
    "    if ($zipParent -and ((Split-Path -Leaf $zipParent) -like 'skyfall-update-*')) {",
    "      Remove-Item -LiteralPath $zipParent -Recurse -Force -ErrorAction SilentlyContinue",
    "    } elseif (Test-Path -LiteralPath $zipPath) {",
    "      Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue",
    "    }",
    "  } catch { }",
    "  if ($selfDelete -and $PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {",
    "    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
    "exit $exitCode",
    "",
  ];
  return lines.join("\r\n");
}
