import { existsSync, lstatSync } from "node:fs";
import { basename, isAbsolute, normalize, join, resolve } from "node:path";

export interface UninstallTargets {
  installDir: string;
  shortcuts: string[];
  localDataDir: string;
  roamingDataDir: string;
  registryRunValue: string;
}

export interface ResolveUninstallOptions {
  installDir?: string;
  programDataDir?: string;
  localAppDataDir?: string;
  appDataDir?: string;
  userProfileDir?: string;
  publicDir?: string;
}

export interface BuildUninstallScriptOptions {
  parentPid?: number;
  dryRun?: boolean;
  skipProcesses?: boolean;
  skipRegistry?: boolean;
  selfDelete?: boolean;
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function isSafeSkyfallTargetPath(targetPath: string): boolean {
  if (typeof targetPath !== "string") return false;
  const trimmed = targetPath.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (!isAbsolute(trimmed)) return false;
  const clean = normalize(resolve(trimmed));
  const stripped = clean.replace(/[\\/]+$/, "");
  const parts = stripped.split(/[\\/]+/).filter(Boolean);
  // Never allow drive roots or single-level directories like C:\Program Files.
  if (parts.length < 3) return false;
  const base = basename(stripped).toLowerCase();
  const isDir = base === "skyfall";
  const isShortcut = base === "skyfall.lnk";
  if (!isDir && !isShortcut) return false;
  // Never allow deleting a developer git checkout.
  if (isDir && existsSync(join(stripped, ".git"))) return false;
  // Never follow symlinks/junctions during deletion.
  if (existsSync(stripped)) {
    try {
      if (lstatSync(stripped).isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function resolveUninstallTargets(options: ResolveUninstallOptions = {}): UninstallTargets {
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const programData = options.programDataDir ?? (process.env.ProgramData || "C:\\ProgramData");
  const localAppData = options.localAppDataDir ?? (process.env.LOCALAPPDATA || "");
  const appData = options.appDataDir ?? (process.env.APPDATA || "");
  const userProfile = options.userProfileDir ?? (process.env.USERPROFILE || "");
  const publicDir = options.publicDir ?? (process.env.PUBLIC || "C:\\Users\\Public");

  const installDir = options.installDir ?? join(programFiles, "Skyfall");
  const localDataDir = localAppData ? join(localAppData, "Skyfall") : "";
  const roamingDataDir = appData ? join(appData, "skyfall") : "";

  const shortcuts: string[] = [
    join(programData, "Microsoft", "Windows", "Start Menu", "Programs", "Skyfall.lnk"),
  ];
  if (appData) {
    shortcuts.push(join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Skyfall.lnk"));
  }
  if (userProfile) {
    shortcuts.push(join(userProfile, "Desktop", "Skyfall.lnk"));
  }
  if (publicDir) {
    shortcuts.push(join(publicDir, "Desktop", "Skyfall.lnk"));
  }

  return {
    installDir,
    shortcuts,
    localDataDir,
    roamingDataDir,
    registryRunValue: "Skyfall",
  };
}

export function needsElevationForUninstall(targets: UninstallTargets): boolean {
  if (targets.installDir && existsSync(targets.installDir)) return true;
  // Index 0 is the all-users Start Menu shortcut and the last entry is the
  // Public Desktop shortcut created by install-windows.ps1.
  const allUsersShortcuts = [targets.shortcuts[0], targets.shortcuts[targets.shortcuts.length - 1]].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
  if (allUsersShortcuts.some((s) => existsSync(s))) return true;
  return false;
}

export function buildUninstallScript(
  targets: UninstallTargets,
  options: BuildUninstallScriptOptions = {},
): string {
  const parentPid =
    typeof options.parentPid === "number" && Number.isInteger(options.parentPid) && options.parentPid > 0
      ? options.parentPid
      : 0;
  const dryRun = options.dryRun === true;
  const skipProcesses = options.skipProcesses === true;
  const skipRegistry = options.skipRegistry === true;
  const selfDelete = options.selfDelete !== false;

  const dirs = [targets.installDir, targets.localDataDir, targets.roamingDataDir].filter(
    (d) => typeof d === "string" && d.trim().length > 0,
  );
  const shortcuts = targets.shortcuts.filter((s) => typeof s === "string" && s.trim().length > 0);

  const lines: string[] = [
    "$ErrorActionPreference = 'Continue'",
    `$parentPid = ${parentPid}`,
    `$dryRun = $${dryRun ? "true" : "false"}`,
    `$skipProcesses = $${skipProcesses ? "true" : "false"}`,
    `$skipRegistry = $${skipRegistry ? "true" : "false"}`,
    `$selfDelete = $${selfDelete ? "true" : "false"}`,
    `$regValue = ${psSingleQuote(targets.registryRunValue)}`,
    `$dirs = @(${dirs.map(psSingleQuote).join(", ")})`,
    `$shortcuts = @(${shortcuts.map(psSingleQuote).join(", ")})`,
    "",
    "function Test-SafeSkyfallDir([string]$path) {",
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
    "function Remove-DirWithRetry([string]$path) {",
    "  if (-not (Test-SafeSkyfallDir $path)) {",
    "    Write-Output \"SKYFALL_UNINSTALL_SKIP_UNSAFE $path\"",
    "    return",
    "  }",
    "  if (-not (Test-Path -LiteralPath $path)) { return }",
    "  for ($i = 0; $i -lt 10; $i++) {",
    "    try {",
    "      Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop",
    "      if (-not (Test-Path -LiteralPath $path)) { return }",
    "    } catch {",
    "      Start-Sleep -Milliseconds 350",
    "    }",
    "  }",
    "  Write-Output \"SKYFALL_UNINSTALL_WARN failed_remove=$path\"",
    "}",
    "",
    "if ($dryRun) {",
    "  Write-Output 'SKYFALL_UNINSTALL_DRY_RUN'",
    "  foreach ($s in $shortcuts) { Write-Output \"SHORTCUT $s exists=$(Test-Path -LiteralPath $s)\" }",
    "  foreach ($d in $dirs) { Write-Output \"DIR $d safe=$(Test-SafeSkyfallDir $d) exists=$(Test-Path -LiteralPath $d)\" }",
    "  exit 0",
    "}",
    "",
    "if ($parentPid -gt 0) {",
    "  $waitUntil = (Get-Date).AddSeconds(6)",
    "  while ((Get-Date) -lt $waitUntil) {",
    "    $p = Get-Process -Id $parentPid -ErrorAction SilentlyContinue",
    "    if (-not $p) { break }",
    "    Start-Sleep -Milliseconds 150",
    "  }",
    "}",
    "",
    "if (-not $skipProcesses) {",
    "  Get-Process -Name 'Skyfall', 'Skyfall.Helper' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
    "  Start-Sleep -Milliseconds 350",
    "}",
    "",
    "if (-not $skipRegistry) {",
    "  $runKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'",
    "  if (Test-Path -LiteralPath $runKey) {",
    "    Remove-ItemProperty -LiteralPath $runKey -Name $regValue -ErrorAction SilentlyContinue",
    "  }",
    "}",
    "",
    "foreach ($s in $shortcuts) {",
    "  if (Test-Path -LiteralPath $s) {",
    "    if ([IO.Path]::GetFileName($s) -ieq 'Skyfall.lnk') {",
    "      Remove-Item -LiteralPath $s -Force -ErrorAction SilentlyContinue",
    "    }",
    "  }",
    "}",
    "",
    "foreach ($d in $dirs) {",
    "  Remove-DirWithRetry $d",
    "}",
    "",
    "Write-Output 'SKYFALL_UNINSTALL_OK'",
    "if ($selfDelete -and $PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {",
    "  Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
    "}",
    "exit 0",
    "",
  ];

  return lines.join("\r\n");
}
