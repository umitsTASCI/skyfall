// Builds the standalone Windows setup installer for GitHub Releases without
// shipping any user data: release/Skyfall-Setup-<version>.exe.
//
// The setup executable embeds the complete offline payload (Electron runtime
// with Skyfall.exe + skyfall.ico, resources/app with package.json + filtered
// dist, native Skyfall.Helper) as the managed resource "Skyfall.Payload.zip".
// Running it installs to C:\Program Files\Skyfall via UAC, creates Desktop and
// Start Menu shortcuts, swaps transactionally with rollback and never touches
// %LOCALAPPDATA%\Skyfall or %APPDATA%\skyfall user data.
//
// Prerequisites: npm run build && npm run build:helper
//
// Usage:
//   node scripts/package-setup.mjs [--out <dir>]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));
const MAX_EXE_BYTES = 768 * 1024 * 1024;

const EXCLUDE_PATTERNS = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /vault\.bin/i,
  /memory\.bin/i,
  /(?:^|\/)config\.json$/i,
  /\.(?:key|pem|pfx|p12|log|pdb|bak|tmp)$/i,
  /\.js\.map$/i,
];

const FORBIDDEN_STAGED = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /vault\.bin/i,
  /memory\.bin/i,
  /(?:^|\/)config\.json$/i,
  /\.(?:key|pem|pfx|p12)$/i,
];

const REQUIRED_PAYLOAD = [
  "Skyfall.exe",
  "skyfall.ico",
  "resources/app/package.json",
  "resources/app/dist/desktop/main.js",
  "resources/app/native/Skyfall.Helper/bin/Release/net10.0-windows/Skyfall.Helper.exe",
];

function fail(message) {
  console.error(`SKYFALL_SETUP_PACKAGE_FAIL: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { out: join(ROOT, "release") };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") {
      const value = argv[++i];
      if (!value) fail("--out requires a directory");
      args.out = resolve(value);
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function toPosix(path) {
  return path.split(sep).join("/");
}

function copyFiltered(sourceDir, targetDir, excludePatterns) {
  if (!existsSync(sourceDir)) {
    fail(`Missing source directory: ${sourceDir}`);
  }
  const walk = (dir, relPrefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = toPosix(relative(sourceDir, full));
      if (excludePatterns.some((rx) => rx.test(rel) || rx.test(entry.name))) continue;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        fail(`Refusing symlink in payload: ${rel}`);
      }
      const targetRel = relPrefix ? `${relPrefix}/${rel}` : rel;
      const target = join(targetDir, ...targetRel.split("/"));
      if (entry.isDirectory()) {
        mkdirSync(target, { recursive: true });
        walk(full, relPrefix);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!stat.isFile() || stat.size <= 0) {
        fail(`Refusing empty or special payload file: ${targetRel}`);
      }
      mkdirSync(resolve(target, ".."), { recursive: true });
      copyFileSync(full, target);
    }
  };
  walk(sourceDir, "");
}

function copyRuntime(electronDist, stagingDir) {
  if (!existsSync(electronDist)) {
    fail(`Missing Electron runtime: ${electronDist}. Run npm install first.`);
  }
  for (const entry of readdirSync(electronDist, { withFileTypes: true })) {
    const full = join(electronDist, entry.name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      fail(`Refusing symlink in Electron runtime: ${entry.name}`);
    }
    if (entry.isFile()) {
      const targetName = entry.name.toLowerCase() === "electron.exe" ? "Skyfall.exe" : entry.name;
      if (EXCLUDE_PATTERNS.some((rx) => rx.test(entry.name))) continue;
      if (!stat.isFile() || stat.size <= 0) {
        fail(`Refusing empty or special Electron runtime file: ${entry.name}`);
      }
      copyFileSync(full, join(stagingDir, targetName));
    } else if (entry.isDirectory()) {
      copyFiltered(full, join(stagingDir, entry.name), EXCLUDE_PATTERNS);
    }
  }
}

function verifyStaging(stagingDir) {
  for (const rel of REQUIRED_PAYLOAD) {
    const full = join(stagingDir, ...rel.split("/"));
    if (!existsSync(full)) fail(`Staged payload incomplete: missing ${rel}`);
    const stat = statSync(full);
    if (!stat.isFile() || stat.size <= 0) fail(`Staged payload invalid: empty ${rel}`);
  }
  const stagedPackage = JSON.parse(
    readFileSync(join(stagingDir, "resources", "app", "package.json"), "utf8"),
  );
  if (stagedPackage.name !== "skyfall" || stagedPackage.main !== "dist/desktop/main.js") {
    fail("Staged package.json name/main do not match the expected Skyfall layout");
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = toPosix(relative(stagingDir, full));
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) fail(`Refusing symlink in staged payload: ${rel}`);
      if (FORBIDDEN_STAGED.some((rx) => rx.test(entry.name) || rx.test(rel))) {
        fail(`Forbidden file leaked into staged payload: ${rel}`);
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(stagingDir);
}

function createZip(stagingDir, zipPath, workDir) {
  const psScript = join(workDir, "make-payload-zip.ps1");
  writeFileSync(
    psScript,
    [
      "param([string]$src, [string]$zip)",
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      "if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }",
      "[IO.Compression.ZipFile]::CreateFromDirectory($src, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)",
    ].join("\r\n"),
    "utf8",
  );
  execFileSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psScript, stagingDir, zipPath],
    { stdio: ["ignore", "pipe", "pipe"], timeout: 300000 },
  );
}

function writeAssemblyInfo(path, version) {
  const numeric = version.split(".").map((part) => Number.parseInt(part, 10));
  const assemblyVersion = `${numeric[0]}.${numeric[1]}.${numeric[2]}.0`;
  writeFileSync(
    path,
    [
      "using System.Reflection;",
      '[assembly: AssemblyTitle("Skyfall Setup")]',
      '[assembly: AssemblyDescription("Skyfall Windows Setup Installer")]',
      '[assembly: AssemblyCompany("umitsTASCI")]',
      '[assembly: AssemblyProduct("Skyfall")]',
      '[assembly: AssemblyCopyright("MIT License")]',
      `[assembly: AssemblyVersion("${assemblyVersion}")]`,
      `[assembly: AssemblyFileVersion("${assemblyVersion}")]`,
      `[assembly: AssemblyInformationalVersion("${version}")]`,
      "",
    ].join("\r\n"),
    "utf8",
  );
}

function compileSetup({ version, payloadZip, iconPath, sourcePath, outPath, workDir }) {
  const csc = join(
    process.env.WINDIR || "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  if (!existsSync(csc)) {
    fail(`C# compiler not found: ${csc}`);
  }
  const frameworkDir = resolve(csc, "..");
  const assemblyInfo = join(workDir, "SkyfallSetup.AssemblyInfo.cs");
  writeAssemblyInfo(assemblyInfo, version);
  const references = [
    "System.dll",
    "System.Core.dll",
    "System.Drawing.dll",
    "System.Windows.Forms.dll",
    "System.IO.Compression.dll",
    "System.IO.Compression.FileSystem.dll",
  ].map((name) => `/r:${join(frameworkDir, name)}`);
  const compileArgs = [
    "/nologo",
    "/target:winexe",
    "/platform:anycpu",
    "/optimize+",
    `/out:${outPath}`,
    `/win32icon:${iconPath}`,
    `/resource:${payloadZip},Skyfall.Payload.zip`,
    ...references,
    assemblyInfo,
    sourcePath,
  ];
  try {
    execFileSync(csc, compileArgs, {
      cwd: workDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 180000,
    });
  } catch (error) {
    const detail = [error.stdout, error.stderr].filter(Boolean).join("\n").trim();
    fail(`csc compile failed: ${detail || error.message}`);
  }
}

const args = parseArgs(process.argv.slice(2));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const version = pkg.version;
if (typeof version !== "string" || !/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(version)) {
  fail(`package.json version is not a strict semver: ${String(version)}`);
}
if (pkg.name !== "skyfall" || pkg.main !== "dist/desktop/main.js") {
  fail("package.json name/main do not match the expected Skyfall layout");
}

const sourcePath = join(ROOT, "scripts", "installer", "SkyfallSetup.cs");
const iconPath = join(ROOT, "src", "desktop", "assets", "skyfall.ico");
for (const required of [sourcePath, iconPath, join(ROOT, "dist", "desktop", "main.js")]) {
  if (!existsSync(required)) {
    fail(`Missing ${required}. Run npm run build and npm run build:helper first.`);
  }
}
const helperDir = join(ROOT, "native", "Skyfall.Helper", "bin", "Release", "net10.0-windows");
if (!existsSync(join(helperDir, "Skyfall.Helper.exe"))) {
  fail(`Missing native helper at ${helperDir}. Run npm run build:helper first.`);
}

const asset = `Skyfall-Setup-${version}.exe`;
const exePath = join(args.out, asset);
const workDir = mkdtempSync(join(tmpdir(), "skyfall-setup-package-"));
const stagingDir = join(workDir, "payload");
const payloadZip = join(workDir, "payload.zip");

try {
  mkdirSync(join(stagingDir, "resources", "app"), { recursive: true });
  copyRuntime(join(ROOT, "node_modules", "electron", "dist"), stagingDir);
  copyFileSync(
    join(ROOT, "package.json"),
    join(stagingDir, "resources", "app", "package.json"),
  );
  copyFiltered(join(ROOT, "dist"), join(stagingDir, "resources", "app", "dist"), EXCLUDE_PATTERNS);
  copyFiltered(
    helperDir,
    join(stagingDir, "resources", "app", "native", "Skyfall.Helper", "bin", "Release", "net10.0-windows"),
    EXCLUDE_PATTERNS,
  );
  copyFileSync(iconPath, join(stagingDir, "skyfall.ico"));
  verifyStaging(stagingDir);

  createZip(stagingDir, payloadZip, workDir);
  if (!existsSync(payloadZip) || statSync(payloadZip).size <= 0) {
    fail("Payload archive was not created");
  }

  mkdirSync(args.out, { recursive: true });
  compileSetup({ version, payloadZip, iconPath, sourcePath, outPath: exePath, workDir });
  if (!existsSync(exePath)) fail("Setup executable was not created");

  const exeStat = statSync(exePath);
  if (exeStat.size <= 0 || exeStat.size > MAX_EXE_BYTES) {
    fail(`Setup executable size is out of bounds: ${exeStat.size}`);
  }
  const sha256 = createHash("sha256").update(readFileSync(exePath)).digest("hex");
  console.log(
    `SKYFALL_SETUP_PACKAGE_OK version=${version} asset=${asset} payload_zip=${statSync(payloadZip).size} size=${exeStat.size} sha256=${sha256} out=${args.out}`,
  );
} finally {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup.
  }
}
