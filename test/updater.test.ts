import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UPDATE_MANIFEST_URL,
  UpdateError,
  buildUpdateApplyScript,
  checkForUpdate,
  compareVersions,
  downloadUpdate,
  isNewerVersion,
  isSafeSkyfallInstallDir,
  manifestAssetUrl,
  needsElevationForUpdate,
  parseUpdateManifest,
  readUpdateResultMarker,
  resolveInstalledLayout,
  updateResultPath,
  type UpdateManifest,
} from "../src/desktop/updater.ts";

const SHA = "a".repeat(64);

function validManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "1.0.6",
    asset: "skyfall-update-1.0.6.zip",
    sha256: SHA,
    size: 1234,
    notes: "  Fixes and improvements.  ",
    publishedAt: "2026-12-29T00:00:00Z",
    ...overrides,
  };
}

function writePayload(dir: string, version: string, content = "new"): void {
  mkdirSync(join(dir, "dist", "desktop"), { recursive: true });
  mkdirSync(join(dir, "native", "Skyfall.Helper", "bin", "Release", "net10.0-windows"), {
    recursive: true,
  });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "skyfall", version, main: "dist/desktop/main.js" }),
  );
  writeFileSync(join(dir, "dist", "desktop", "main.js"), `// main ${content}\n`);
  writeFileSync(
    join(dir, "native", "Skyfall.Helper", "bin", "Release", "net10.0-windows", "Skyfall.Helper.exe"),
    `helper-${content}`,
  );
}

function createFakeInstall(root: string, version = "1.0.5"): { installDir: string; appDir: string } {
  const installDir = join(root, "prog", "Skyfall");
  const appDir = join(installDir, "resources", "app");
  mkdirSync(join(appDir, "dist", "desktop"), { recursive: true });
  mkdirSync(join(appDir, "native", "Skyfall.Helper", "bin", "Release", "net10.0-windows"), {
    recursive: true,
  });
  writeFileSync(join(installDir, "Skyfall.exe"), "fake-exe");
  writeFileSync(join(installDir, "skyfall.ico"), "fake-ico");
  writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "skyfall", version }));
  writeFileSync(join(appDir, "dist", "desktop", "main.js"), "// old\n");
  writeFileSync(join(appDir, "dist", "desktop", "old.js"), "old");
  writeFileSync(
    join(appDir, "native", "Skyfall.Helper", "bin", "Release", "net10.0-windows", "Skyfall.Helper.exe"),
    "old-helper",
  );
  return { installDir, appDir };
}

function createZip(srcDir: string, zipPath: string, extraEntry?: string): void {
  const script = join(srcDir, "..", "make-zip.ps1");
  writeFileSync(
    script,
    [
      "param([string]$src, [string]$zip, [string]$extra = '')",
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      "if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }",
      "[IO.Compression.ZipFile]::CreateFromDirectory($src, $zip)",
      "if ($extra) {",
      "  $z = [IO.Compression.ZipFile]::Open($zip, 'Update')",
      "  try {",
      "    $e = $z.CreateEntry($extra)",
      "    $w = New-Object System.IO.StreamWriter($e.Open())",
      "    $w.Write('extra')",
      "    $w.Dispose()",
      "  } finally { $z.Dispose() }",
      "}",
    ].join("\r\n"),
    "utf8",
  );
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, srcDir, zipPath];
  if (extraEntry) args.push(extraEntry);
  const run = spawnSync("powershell.exe", args, { encoding: "utf8", timeout: 60000 });
  assert.equal(run.status, 0, run.stderr || run.stdout);
}

function runApplyScript(scriptPath: string) {
  return spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
    { encoding: "utf8", timeout: 90000 },
  );
}

interface ApplyFixture {
  root: string;
  installDir: string;
  appDir: string;
  payloadDir: string;
  zipDir: string;
  zipPath: string;
  zipBytes: Buffer;
  sha256: string;
  resultPath: string;
  scriptPath: string;
}

function prepareApplyFixture(
  root: string,
  opts: { payloadVersion?: string; expectedVersion?: string; sha256?: string; mutate?: (payloadDir: string) => void; extraEntry?: string } = {},
): ApplyFixture {
  const { installDir, appDir } = createFakeInstall(root);
  const payloadDir = join(root, "payload");
  writePayload(payloadDir, opts.payloadVersion ?? "1.0.6");
  opts.mutate?.(payloadDir);
  const zipDir = join(root, "skyfall-update-test");
  mkdirSync(zipDir, { recursive: true });
  const zipPath = join(zipDir, "skyfall-update-1.0.6.zip");
  createZip(payloadDir, zipPath, opts.extraEntry);
  const zipBytes = readFileSync(zipPath);
  const sha256 = opts.sha256 ?? createHash("sha256").update(zipBytes).digest("hex");
  const resultPath = join(root, "result.json");
  const scriptPath = join(root, "apply.ps1");
  writeFileSync(
    scriptPath,
    buildUpdateApplyScript({
      installDir,
      version: opts.expectedVersion ?? "1.0.6",
      zipPath,
      sha256,
      size: zipBytes.length,
      resultPath,
      parentPid: 0,
      relaunch: false,
      selfDelete: true,
      stopProcesses: false,
      waitSeconds: 1,
    }),
    "utf8",
  );
  return { root, installDir, appDir, payloadDir, zipDir, zipPath, zipBytes, sha256, resultPath, scriptPath };
}

/* ---------- Manifest + version logic ---------- */

test("updater: version comparison handles numeric semver ordering", () => {
  assert.equal(compareVersions("1.0.6", "1.0.5"), 1);
  assert.equal(compareVersions("1.0.5", "1.0.6"), -1);
  assert.equal(compareVersions("1.10.0", "1.9.9"), 1);
  assert.equal(compareVersions("2.0.0", "1.99.99"), 1);
  assert.equal(compareVersions("1.0.5", "1.0.5"), 0);
  assert.equal(isNewerVersion("1.0.6", "1.0.5"), true);
  assert.equal(isNewerVersion("1.0.5", "1.0.5"), false);
  assert.equal(isNewerVersion("1.0.4", "1.0.5"), false);
  assert.throws(() => compareVersions("v1.0.5", "1.0.5"), UpdateError);
});

test("updater: parseUpdateManifest accepts strict manifests and rejects tampered ones", () => {
  const parsed = parseUpdateManifest(JSON.stringify(validManifest()));
  assert.equal(parsed.version, "1.0.6");
  assert.equal(parsed.asset, "skyfall-update-1.0.6.zip");
  assert.equal(parsed.sha256, SHA);
  assert.equal(parsed.size, 1234);
  assert.equal(parsed.notes, "Fixes and improvements.");
  assert.equal(parsed.publishedAt, "2026-12-29T00:00:00Z");
  // A manifest can never smuggle its own download URL.
  assert.equal(manifestAssetUrl(parsed), "https://github.com/umitsTASCI/skyfall/releases/download/v1.0.6/skyfall-update-1.0.6.zip");
  assert.ok(!manifestAssetUrl(parsed).includes("evil.example"));

  const rejects: unknown[] = [
    null,
    [],
    "not json",
    validManifest({ version: "1.0" }),
    validManifest({ version: "v1.0.6" }),
    validManifest({ version: "1.0.6-beta" }),
    validManifest({ asset: "skyfall-update-1.0.7.zip" }),
    validManifest({ asset: "../skyfall-update-1.0.6.zip" }),
    validManifest({ asset: "other.zip" }),
    validManifest({ sha256: "A".repeat(64) }),
    validManifest({ sha256: "a".repeat(63) }),
    validManifest({ size: 0 }),
    validManifest({ size: -1 }),
    validManifest({ size: 1.5 }),
    validManifest({ size: 1024 * 1024 * 1024 }),
    validManifest({ notes: 42 }),
    validManifest({ publishedAt: 123 }),
    validManifest({ publishedAt: "x".repeat(41) }),
  ];
  for (const value of rejects) {
    assert.throws(() => parseUpdateManifest(value), (error: unknown) => {
      return error instanceof UpdateError && error.code === "invalid_manifest";
    }, `expected invalid_manifest for ${JSON.stringify(value)}`);
  }
  const longNotes = parseUpdateManifest(validManifest({ notes: "x".repeat(5000) }));
  assert.ok((longNotes.notes ?? "").length <= 4000);
  assert.equal(parseUpdateManifest(validManifest({ notes: "   " })).notes, undefined);
});

test("updater: checkForUpdate classifies available, up-to-date and failures", async () => {
  const seen: string[] = [];
  const fetchOk = (async (input: string | URL | Request) => {
    seen.push(String(input));
    return new Response(JSON.stringify(validManifest()), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const available = await checkForUpdate({ currentVersion: "1.0.5", fetchImpl: fetchOk });
  assert.equal(available.status, "available");
  if (available.status === "available") {
    assert.equal(available.manifest.version, "1.0.6");
    assert.equal(seen[0], UPDATE_MANIFEST_URL);
  }
  const current = await checkForUpdate({ currentVersion: "1.0.6", fetchImpl: fetchOk });
  assert.equal(current.status, "up_to_date");
  const newer = await checkForUpdate({ currentVersion: "1.0.7", fetchImpl: fetchOk });
  assert.equal(newer.status, "up_to_date");

  const httpError = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
  await assert.rejects(
    () => checkForUpdate({ currentVersion: "1.0.5", fetchImpl: httpError }),
    (error: unknown) => error instanceof UpdateError && error.code === "http",
  );

  const networkError = (async () => {
    throw new Error("getaddrinfo ENOTFOUND github.com");
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => checkForUpdate({ currentVersion: "1.0.5", fetchImpl: networkError }),
    (error: unknown) => error instanceof UpdateError && error.code === "network",
  );

  const aborted = (async () => {
    const error = new Error("aborted");
    error.name = "AbortError";
    throw error;
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => checkForUpdate({ currentVersion: "1.0.5", fetchImpl: aborted }),
    (error: unknown) => error instanceof UpdateError && error.code === "timeout",
  );

  const huge = (async () =>
    new Response("x".repeat(70 * 1024), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    () => checkForUpdate({ currentVersion: "1.0.5", fetchImpl: huge }),
    (error: unknown) => error instanceof UpdateError && error.code === "too_large",
  );

  const badJson = (async () => new Response("{broken", { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    () => checkForUpdate({ currentVersion: "1.0.5", fetchImpl: badJson }),
    (error: unknown) => error instanceof UpdateError && error.code === "invalid_manifest",
  );
});

/* ---------- Download + verification ---------- */

function streamResponse(
  chunks: Uint8Array[],
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(body, { status: init.status ?? 200, headers: init.headers });
}

function manifestFor(bytes: Uint8Array): UpdateManifest {
  return {
    version: "1.0.6",
    asset: "skyfall-update-1.0.6.zip",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
  };
}

test("updater: downloadUpdate streams to disk, reports progress and verifies sha256", async () => {
  const full = Buffer.from("hello skyfall update payload");
  const first = full.subarray(0, 8);
  const second = full.subarray(8);
  const manifest = manifestFor(full);
  const tempDir = mkdtempSync(join(tmpdir(), "skyfall-update-dl-"));
  const progress: Array<[number, number]> = [];
  let requestedUrl = "";
  const fetchImpl = (async (input: string | URL | Request) => {
    requestedUrl = String(input);
    return streamResponse([new Uint8Array(first), new Uint8Array(second)]);
  }) as typeof fetch;

  try {
    const download = await downloadUpdate(manifest, {
      fetchImpl,
      tempDir,
      onProgress: (received, total) => progress.push([received, total]),
    });
    assert.equal(requestedUrl, manifestAssetUrl(manifest));
    assert.equal(download.zipPath, join(tempDir, "skyfall-update-1.0.6.zip"));
    assert.equal(download.sha256, manifest.sha256);
    assert.equal(download.version, "1.0.6");
    assert.deepEqual(readFileSync(download.zipPath), full);
    assert.deepEqual(progress, [
      [8, full.length],
      [full.length, full.length],
    ]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("updater: downloadUpdate rejects size, hash, HTTP and manifest failures without leftovers", async () => {
  const full = Buffer.from("0123456789abcdef");
  const manifest = manifestFor(full);

  const runFailure = async (
    fetchImpl: typeof fetch,
    expectedCode: string,
    targetManifest: UpdateManifest = manifest,
  ): Promise<void> => {
    const tempDir = mkdtempSync(join(tmpdir(), "skyfall-update-bad-"));
    await assert.rejects(
      () => downloadUpdate(targetManifest, { fetchImpl, tempDir }),
      (error: unknown) => error instanceof UpdateError && error.code === expectedCode,
    );
    assert.equal(existsSync(tempDir), false, "failed download must clean its temp directory");
  };

  // Declared content-length larger/smaller than the manifest.
  await runFailure(
    (async () =>
      streamResponse([new Uint8Array(full)], {
        headers: { "content-length": String(full.length + 5) },
      })) as typeof fetch,
    "size_mismatch",
  );
  // Truncated body.
  await runFailure(
    (async () => streamResponse([new Uint8Array(full.subarray(0, 5))])) as typeof fetch,
    "size_mismatch",
  );
  // Oversized body.
  await runFailure(
    (async () => streamResponse([new Uint8Array(full), new Uint8Array(3)])) as typeof fetch,
    "size_mismatch",
  );
  // Same size, wrong bytes: checksum catches tampering.
  await runFailure(
    (async () =>
      streamResponse([new Uint8Array(Buffer.alloc(full.length, 0x7a))])) as typeof fetch,
    "hash_mismatch",
  );
  // HTTP failure.
  await runFailure(
    (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch,
    "download",
  );
  // Network failure.
  await runFailure(
    (async () => {
      throw new Error("socket hang up");
    }) as unknown as typeof fetch,
    "download",
  );
  // Tampered manifest passed directly is refused before any request.
  let called = false;
  const forbiddenFetch = (async () => {
    called = true;
    return new Response("x");
  }) as unknown as typeof fetch;
  const forged = { ...manifest, asset: "../evil.zip" };
  const forgedTemp = mkdtempSync(join(tmpdir(), "skyfall-update-forged-"));
  try {
    await assert.rejects(
      () => downloadUpdate(forged, { fetchImpl: forbiddenFetch, tempDir: forgedTemp }),
      (error: unknown) => error instanceof UpdateError && error.code === "invalid_manifest",
    );
  } finally {
    rmSync(forgedTemp, { recursive: true, force: true });
  }
  assert.equal(called, false);
});

/* ---------- Install layout + marker helpers ---------- */

test("updater: layout resolution, path safety, elevation probe and result markers", () => {
  const root = mkdtempSync(join(tmpdir(), "skyfall-update-layout-"));
  try {
    const { installDir, appDir } = createFakeInstall(root);
    assert.equal(isSafeSkyfallInstallDir(installDir), true);
    assert.equal(isSafeSkyfallInstallDir(join(root, "prog", "Other")), false);
    assert.equal(isSafeSkyfallInstallDir("relative\\Skyfall"), false);
    assert.equal(isSafeSkyfallInstallDir("C:\\Skyfall"), false);
    assert.equal(isSafeSkyfallInstallDir("C:\\Program Files\\Skyfall\n"), false);
    const repoLike = join(root, "repo", "Skyfall");
    mkdirSync(join(repoLike, ".git"), { recursive: true });
    assert.equal(isSafeSkyfallInstallDir(repoLike), false);

    const layout = resolveInstalledLayout(appDir, join(installDir, "Skyfall.exe"));
    assert.deepEqual(layout, { installDir, appDir });
    assert.equal(resolveInstalledLayout(appDir, join(installDir, "Other.exe")), null);
    assert.equal(resolveInstalledLayout(join(root, "elsewhere"), join(installDir, "Skyfall.exe")), null);
    assert.equal(resolveInstalledLayout(join(installDir, "resources", "other"), join(installDir, "Skyfall.exe")), null);

    // Writable resources folder needs no elevation; a missing/blocked one does.
    assert.equal(needsElevationForUpdate(installDir), false);
    assert.equal(needsElevationForUpdate(join(root, "prog", "SkyfallMissing")), true);

    const markerPath = updateResultPath(root);
    assert.equal(markerPath, join(root, "skyfall-update-result.json"));
    assert.equal(readUpdateResultMarker(markerPath), null);
    writeFileSync(
      markerPath,
      JSON.stringify({ status: "success", version: "1.0.6", message: "", at: 123 }),
    );
    assert.deepEqual(readUpdateResultMarker(markerPath), { status: "success", version: "1.0.6", at: 123 });
    assert.equal(existsSync(markerPath), false, "marker must be consumed once");

    writeFileSync(markerPath, "not json");
    assert.equal(readUpdateResultMarker(markerPath), null);
    assert.equal(existsSync(markerPath), false);

    writeFileSync(
      markerPath,
      JSON.stringify({ status: "failed", version: "1.0.6", message: "hash_mismatch" }),
    );
    assert.deepEqual(readUpdateResultMarker(markerPath), {
      status: "failed",
      version: "1.0.6",
      message: "hash_mismatch",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ---------- Desktop wiring invariants ---------- */

test("updater: bridge, preload, main and renderer wire the confirmed GitHub update flow", () => {
  const root = join(import.meta.dirname, "..");
  const bridge = readFileSync(join(root, "src", "desktop", "bridge.ts"), "utf8");
  const preload = readFileSync(join(root, "src", "desktop", "preload.cts"), "utf8");
  const main = readFileSync(join(root, "src", "desktop", "main.ts"), "utf8");
  const renderer = readFileSync(join(root, "src", "desktop", "renderer", "renderer.ts"), "utf8");
  const html = readFileSync(join(root, "src", "desktop", "renderer", "index.html"), "utf8");

  assert.match(bridge, /"skyfall:update"/);
  assert.match(bridge, /getUpdateState\(\): Promise<UpdateState>/);
  assert.match(bridge, /installUpdate\(options: \{ confirmed: boolean \}\): Promise<UpdateActionResult>/);

  for (const channel of [
    "skyfall:update-state",
    "skyfall:update-check",
    "skyfall:update-install",
    "skyfall:update",
  ]) {
    assert.match(preload, new RegExp(channel.replace(":", "\\:")));
  }
  assert.match(preload, /onUpdate: \(cb: \(state: UpdateState\) => void\)/);
  assert.match(renderer, /skyfall\.installUpdate\(\{ confirmed: true \}\)/);
  assert.match(renderer, /skyfall\.onUpdate\(/);
  assert.match(renderer, /skyfall\.getUpdateState\(\)/);
  assert.match(renderer, /promptUpdate/);
  assert.match(html, /<button id="update-pill"[^>]*hidden/);
  assert.match(html, /class="titlebar-meta"[\s\S]*id="update-pill"[\s\S]*id="helper-pill"/);

  // The renderer never imports Node-capable updater code; only the main
  // process performs network, disk and elevation work.
  assert.doesNotMatch(renderer, /from "\.\.\/updater(?:\.ts)?"/);
  assert.doesNotMatch(renderer, /updater\.ts/);

  assert.match(main, /ipcMain\.handle\("skyfall:update-state"/);
  assert.match(main, /ipcMain\.handle\("skyfall:update-check"/);
  assert.match(main, /ipcMain\.handle\("skyfall:update-install"/);
  assert.match(main, /confirmed === true/);
  assert.match(main, /app\.isPackaged \? resolveInstalledLayout\(app\.getAppPath\(\), process\.execPath\)/);
  assert.match(main, /UPDATE_REPO/);
  assert.match(main, /checkForUpdate\(\{/);
  assert.match(main, /downloadUpdate\(manifest/);
  assert.match(main, /buildUpdateApplyScript\(\{/);
  assert.match(main, /needsElevationForUpdate\(layout\.installDir\)/);
  // The apply/uninstall scripts must be launched via Start-Process; Node's
  // detached spawn exits without running a hidden PowerShell -File child.
  assert.match(main, /Start-Process -FilePath 'powershell\.exe'\$\{verb\} -WindowStyle Hidden/);
  assert.doesNotMatch(main, /\{ detached: true, stdio: "ignore", windowsHide: true \}/);
  assert.doesNotMatch(main, /import \{[^}]*\bspawn\b[^}]*\} from "node:child_process"/);
  assert.match(main, /readUpdateResultMarker\(updateResultPath\(tmpdir\(\)\)\)/);
  assert.match(main, /phase: "disabled"/);
  assert.match(main, /if \(SMOKE\) \{[\s\S]{0,220}phase: "disabled"/);
  assert.match(main, /updateAutoCheckTimer = setTimeout\(\(\) => \{[\s\S]{0,160}void checkForUpdatesInternal\(\)/);
  assert.match(main, /updateAutoCheckTimer\.unref\?\.\(\)/);
});

/* ---------- Elevated apply script (live PowerShell, fake install dir) ---------- */

test("updater: apply script refuses unsafe inputs at generation time", () => {
  const root = mkdtempSync(join(tmpdir(), "skyfall-update-gen-"));
  try {
    const { installDir } = createFakeInstall(root);
    const base = {
      installDir,
      version: "1.0.6",
      zipPath: join(root, "skyfall-update-1.0.6.zip"),
      sha256: SHA,
      size: 100,
      resultPath: join(root, "result.json"),
    };
    assert.match(buildUpdateApplyScript(base), /SKYFALL_UPDATE_APPLIED/);
    assert.throws(
      () => buildUpdateApplyScript({ ...base, installDir: join(root, "prog", "Other") }),
      UpdateError,
    );
    assert.throws(() => buildUpdateApplyScript({ ...base, version: "1.0" }), UpdateError);
    assert.throws(() => buildUpdateApplyScript({ ...base, sha256: "zz" }), UpdateError);
    assert.throws(() => buildUpdateApplyScript({ ...base, size: 0 }), UpdateError);
    assert.throws(() => buildUpdateApplyScript({ ...base, zipPath: "relative.zip" }), UpdateError);
    assert.throws(() => buildUpdateApplyScript({ ...base, resultPath: "relative.json" }), UpdateError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("updater: apply script swaps app payload, cleans up and writes the success marker", () => {
  const root = mkdtempSync(join(tmpdir(), "skyfall-update-ok-"));
  try {
    const fx = prepareApplyFixture(root);
    const run = runApplyScript(fx.scriptPath);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /SKYFALL_UPDATE_APPLIED version=1\.0\.6/);

    const pkg = JSON.parse(readFileSync(join(fx.appDir, "package.json"), "utf8")) as { version: string };
    assert.equal(pkg.version, "1.0.6");
    assert.match(readFileSync(join(fx.appDir, "dist", "desktop", "main.js"), "utf8"), /\/\/ main new/);
    assert.equal(existsSync(join(fx.appDir, "dist", "desktop", "old.js")), false);
    assert.equal(
      readFileSync(
        join(fx.appDir, "native", "Skyfall.Helper", "bin", "Release", "net10.0-windows", "Skyfall.Helper.exe"),
        "utf8",
      ),
      "helper-new",
    );

    assert.equal(existsSync(fx.zipDir), false, "downloaded archive directory must be removed");
    assert.equal(existsSync(fx.scriptPath), false, "apply script must self-delete");
    const leftovers = readdirSync(join(fx.installDir, "resources")).filter((name) =>
      name.startsWith("app.backup-"),
    );
    assert.deepEqual(leftovers, []);
    const siblings = readdirSync(join(root, "prog")).filter((name) => name.includes(".update-"));
    assert.deepEqual(siblings, []);

    const marker = readUpdateResultMarker(fx.resultPath);
    assert.equal(marker?.status, "success");
    assert.equal(marker?.version, "1.0.6");
    assert.equal(existsSync(fx.resultPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("updater: apply script rejects a bad hash and keeps the old install untouched", () => {
  const root = mkdtempSync(join(tmpdir(), "skyfall-update-hash-"));
  try {
    const fx = prepareApplyFixture(root, { sha256: "0".repeat(64) });
    const run = runApplyScript(fx.scriptPath);
    assert.notEqual(run.status, 0);
    assert.match(run.stdout, /SKYFALL_UPDATE_FAILED code=hash_mismatch/);
    const pkg = JSON.parse(readFileSync(join(fx.appDir, "package.json"), "utf8")) as { version: string };
    assert.equal(pkg.version, "1.0.5");
    assert.equal(readFileSync(join(fx.appDir, "dist", "desktop", "main.js"), "utf8"), "// old\n");
    assert.equal(existsSync(join(fx.appDir, "dist", "desktop", "old.js")), true);
    const marker = readUpdateResultMarker(fx.resultPath);
    assert.equal(marker?.status, "failed");
    assert.equal(marker?.message, "hash_mismatch");
    const siblings = readdirSync(join(root, "prog")).filter((name) => name.includes(".update-"));
    assert.deepEqual(siblings, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("updater: apply script rolls back on payload version mismatch and removes staging dirs", () => {
  const root = mkdtempSync(join(tmpdir(), "skyfall-update-ver-"));
  try {
    const fx = prepareApplyFixture(root, { payloadVersion: "1.0.5", expectedVersion: "1.0.6" });
    const run = runApplyScript(fx.scriptPath);
    assert.notEqual(run.status, 0);
    assert.match(run.stdout, /SKYFALL_UPDATE_FAILED code=version_mismatch/);
    const pkg = JSON.parse(readFileSync(join(fx.appDir, "package.json"), "utf8")) as { version: string };
    assert.equal(pkg.version, "1.0.5");
    assert.equal(existsSync(join(fx.appDir, "dist", "desktop", "old.js")), true);
    assert.deepEqual(
      readdirSync(join(root, "prog")).filter((name) => name.includes(".update-")),
      [],
    );
    assert.deepEqual(
      readdirSync(join(fx.installDir, "resources")).filter((name) => name.startsWith("app.backup-")),
      [],
    );
    const marker = readUpdateResultMarker(fx.resultPath);
    assert.equal(marker?.status, "failed");
    assert.equal(marker?.message, "version_mismatch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("updater: apply script rejects forbidden payload files and zip-slip entries", () => {
  const root = mkdtempSync(join(tmpdir(), "skyfall-update-zip-"));
  try {
    // Secret file inside the payload is blocked before extraction.
    const secretFx = prepareApplyFixture(join(root, "secret"), {
      mutate: (payloadDir) => writeFileSync(join(payloadDir, ".env"), "TOKEN=secret"),
    });
    const secretRun = runApplyScript(secretFx.scriptPath);
    assert.notEqual(secretRun.status, 0);
    assert.match(secretRun.stdout, /payload_forbidden_entry/);
    assert.equal(existsSync(join(secretFx.appDir, ".env")), false);
    assert.equal(
      JSON.parse(readFileSync(join(secretFx.appDir, "package.json"), "utf8")).version,
      "1.0.5",
    );

    // Debug/database debris that slips past the archive check is caught after extraction.
    const pdbFx = prepareApplyFixture(join(root, "pdb"), {
      mutate: (payloadDir) => writeFileSync(join(payloadDir, "dist", "desktop", "main.js.pdb"), "debug"),
    });
    const pdbRun = runApplyScript(pdbFx.scriptPath);
    assert.notEqual(pdbRun.status, 0);
    assert.match(pdbRun.stdout, /payload_forbidden_file/);
    assert.equal(existsSync(join(pdbFx.appDir, "dist", "desktop", "main.js.pdb")), false);
    assert.equal(existsSync(join(pdbFx.appDir, "dist", "desktop", "old.js")), true);
    assert.deepEqual(
      readdirSync(join(root, "pdb", "prog")).filter((name) => name.includes(".update-")),
      [],
    );

    // Traversal entries are refused before anything is written outside staging.
    const slipFx = prepareApplyFixture(join(root, "slip"), { extraEntry: "../evil.txt" });
    const slipRun = runApplyScript(slipFx.scriptPath);
    assert.notEqual(slipRun.status, 0);
    assert.match(slipRun.stdout, /payload_traversal_entry/);
    assert.equal(existsSync(join(slipFx.root, "prog", "evil.txt")), false);
    assert.equal(existsSync(join(slipFx.root, "prog", "Skyfall", "evil.txt")), false);
    assert.equal(
      JSON.parse(readFileSync(join(slipFx.appDir, "package.json"), "utf8")).version,
      "1.0.5",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
