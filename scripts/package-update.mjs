// Builds the GitHub auto-update release artifacts without shipping any user
// data: release/skyfall-update-<version>.zip + release/latest.json.
//
// The packaged payload is the exact layout the in-app apply script swaps into
// <InstallDir>\resources\app:
//   package.json
//   dist/...
//   native/Skyfall.Helper/bin/Release/net10.0-windows/...
//
// Usage:
//   node scripts/package-update.mjs [--out <dir>] [--notes "<release notes>"]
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
const MAX_ZIP_BYTES = 512 * 1024 * 1024;
const MAX_NOTES_CHARS = 4000;

const EXCLUDE_PATTERNS = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /vault\.bin/i,
  /memory\.bin/i,
  /(?:^|\/)config\.json$/i,
  /\.(?:key|pem|pfx|p12|log|pdb|bak|tmp)$/i,
  /\.js\.map$/i,
];

const REQUIRED_PAYLOAD = [
  "package.json",
  "dist/desktop/main.js",
  "native/Skyfall.Helper/bin/Release/net10.0-windows/Skyfall.Helper.exe",
];

function fail(message) {
  console.error(`SKYFALL_PACKAGE_UPDATE_FAIL: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { out: join(ROOT, "release"), notes: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") {
      const value = argv[++i];
      if (!value) fail("--out requires a directory");
      args.out = resolve(value);
    } else if (arg === "--notes") {
      const value = argv[++i];
      if (value === undefined) fail("--notes requires text");
      args.notes = value;
    } else if (arg === "--notes-file") {
      const value = argv[++i];
      if (!value) fail("--notes-file requires a path");
      args.notes = readFileSync(resolve(value), "utf8");
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function toPosix(path) {
  return path.split(sep).join("/");
}

function copyFiltered(sourceDir, targetPrefix, stagingDir) {
  if (!existsSync(sourceDir)) {
    fail(`Missing source directory: ${sourceDir}`);
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = toPosix(relative(sourceDir, full));
      const payloadRel = `${targetPrefix}/${rel}`;
      if (EXCLUDE_PATTERNS.some((rx) => rx.test(rel) || rx.test(payloadRel))) continue;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        fail(`Refusing symlink in payload: ${payloadRel}`);
      }
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!stat.isFile() || stat.size <= 0) {
        fail(`Refusing empty or special payload file: ${payloadRel}`);
      }
      const target = join(stagingDir, ...payloadRel.split("/"));
      mkdirSync(resolve(target, ".."), { recursive: true });
      copyFileSync(full, target);
    }
  };
  walk(sourceDir);
}

function verifyStaging(stagingDir) {
  for (const rel of REQUIRED_PAYLOAD) {
    const full = join(stagingDir, ...rel.split("/"));
    if (!existsSync(full)) fail(`Staged payload incomplete: missing ${rel}`);
    const stat = statSync(full);
    if (!stat.isFile() || stat.size <= 0) fail(`Staged payload invalid: empty ${rel}`);
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = toPosix(relative(stagingDir, full));
      if (EXCLUDE_PATTERNS.some((rx) => rx.test(entry.name) || rx.test(rel))) {
        fail(`Forbidden file leaked into staged payload: ${rel}`);
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(stagingDir);
}

function createZip(stagingDir, zipPath, workDir) {
  const psScript = join(workDir, "make-zip.ps1");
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
    { stdio: ["ignore", "pipe", "pipe"], timeout: 180000 },
  );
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

const asset = `skyfall-update-${version}.zip`;
const zipPath = join(args.out, asset);
const manifestPath = join(args.out, "latest.json");
const workDir = mkdtempSync(join(tmpdir(), "skyfall-update-package-"));
const stagingDir = join(workDir, "payload");

try {
  mkdirSync(join(stagingDir, "dist"), { recursive: true });
  copyFileSync(join(ROOT, "package.json"), join(stagingDir, "package.json"));
  copyFiltered(join(ROOT, "dist"), "dist", stagingDir);
  copyFiltered(
    join(ROOT, "native", "Skyfall.Helper", "bin", "Release", "net10.0-windows"),
    "native/Skyfall.Helper/bin/Release/net10.0-windows",
    stagingDir,
  );
  verifyStaging(stagingDir);

  mkdirSync(args.out, { recursive: true });
  createZip(stagingDir, zipPath, workDir);
  if (!existsSync(zipPath)) fail("Zip archive was not created");

  const zipStat = statSync(zipPath);
  if (zipStat.size <= 0 || zipStat.size > MAX_ZIP_BYTES) {
    fail(`Zip size is out of bounds: ${zipStat.size}`);
  }
  const sha256 = createHash("sha256").update(readFileSync(zipPath)).digest("hex");

  const manifest = {
    version,
    asset,
    sha256,
    size: zipStat.size,
    publishedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  const notes = args.notes.trim();
  if (notes) manifest.notes = notes.slice(0, MAX_NOTES_CHARS);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  console.log(
    `SKYFALL_UPDATE_PACKAGE_OK version=${version} asset=${asset} size=${zipStat.size} sha256=${sha256} out=${args.out}`,
  );
} finally {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup.
  }
}
