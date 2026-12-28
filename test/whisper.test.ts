import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { VoiceError } from "../src/voice/common.ts";
import {
  WHISPER_ENGINE,
  WHISPER_MODELS,
  WhisperServer,
  WhisperService,
  downloadVerifiedFile,
  resolveWhisperModel,
  resolveWhisperPaths,
  sha256File,
  type WhisperSpawn,
  type WhisperStatus,
} from "../src/voice/whisper.ts";

function testDir(label: string): string {
  const dir = join(tmpdir(), "opencode", "skyfall-tests", `${label}-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeZip(dir: string, entries: Record<string, string>): string {
  const src = join(dir, "src");
  const files: string[] = [];
  for (const [name, content] of Object.entries(entries)) {
    const full = join(src, name);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
    files.push(name.split("\\")[0]!.split("/")[0]!);
  }
  const unique = [...new Set(files)];
  const zipPath = join(dir, `${randomUUID()}.zip`);
  const tar = process.env.SystemRoot
    ? join(process.env.SystemRoot, "System32", "tar.exe")
    : "tar.exe";
  const result = spawnSync(tar, ["-a", "-c", "-f", zipPath, "-C", src, ...unique], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `tar failed: ${result.stderr}`);
  return zipPath;
}

interface FakeChild extends EventEmitter {
  stdout: EventEmitter & { setEncoding: (encoding: string) => void };
  stderr: EventEmitter & { setEncoding: (encoding: string) => void };
  kills: number;
  exit: (code?: number) => void;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  const makeStream = () => {
    const stream = new EventEmitter() as EventEmitter & { setEncoding: (encoding: string) => void };
    stream.setEncoding = () => {};
    return stream;
  };
  child.stdout = makeStream();
  child.stderr = makeStream();
  child.kills = 0;
  child.exit = (code = 0) => {
    child.emit("exit", code, null);
  };
  (child as unknown as { kill: () => boolean }).kill = () => {
    child.kills++;
    queueMicrotask(() => child.emit("exit", 0, null));
    return true;
  };
  return child;
}

test("whisper: pinned engine and model metadata stay consistent with paths and defaults", () => {
  assert.equal(WHISPER_ENGINE.version, "1.8.3");
  assert.match(WHISPER_ENGINE.url, /^https:\/\/github\.com\/ggerganov\/whisper\.cpp\/releases\//);
  assert.equal(WHISPER_ENGINE.sha256.length, 64);
  const base = WHISPER_MODELS.base!;
  assert.equal(base.file, "ggml-base-q5_1.bin");
  assert.equal(base.sha256.length, 64);
  assert.equal(resolveWhisperModel("base").id, "base");
  assert.equal(resolveWhisperModel("unknown-model").id, "base");
  assert.equal(resolveWhisperModel(undefined).id, "base");
  const paths = resolveWhisperPaths("C:\\data", "base");
  assert.ok(paths.serverPath.endsWith(join("whisper", "bin", "whisper-server.exe")));
  assert.ok(paths.modelPath.endsWith(join("whisper", "models", "ggml-base-q5_1.bin")));
});

test("whisper: downloadVerifiedFile downloads, resumes a partial file and verifies SHA-256", async () => {
  const dir = testDir("download-file");
  const source = join(dir, "source.bin");
  const payload = Buffer.alloc(96 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) % 256;
  writeFileSync(source, payload);
  const digest = sha256(payload);
  const url = pathToFileURL(source).href;

  // Full file:// download.
  const dest = join(dir, "full.bin");
  const progress: number[] = [];
  await downloadVerifiedFile({
    url,
    dest,
    bytes: payload.length,
    sha256: digest,
    onProgress: (received) => progress.push(received),
  });
  assert.deepEqual(readFileSync(dest), payload);
  assert.equal(existsSync(`${dest}.part`), false);
  assert.equal(progress.at(-1), payload.length);

  // Already verified destination short-circuits without network.
  const cached: number[] = [];
  await downloadVerifiedFile({
    url,
    dest,
    bytes: payload.length,
    sha256: digest,
    onProgress: (received) => cached.push(received),
    fetchImpl: async () => {
      throw new Error("must not fetch when cached");
    },
  });
  assert.deepEqual(cached, [payload.length]);

  // Resume a partial .part file from the byte it stopped at.
  const resumed = join(dir, "resumed.bin");
  const cut = 40_000;
  writeFileSync(`${resumed}.part`, payload.subarray(0, cut));
  const resumeProgress: number[] = [];
  await downloadVerifiedFile({
    url,
    dest: resumed,
    bytes: payload.length,
    sha256: digest,
    onProgress: (received) => resumeProgress.push(received),
  });
  assert.deepEqual(readFileSync(resumed), payload);
  assert.equal(resumeProgress[0], cut);
  assert.equal(resumeProgress.at(-1), payload.length);
  assert.equal(existsSync(`${resumed}.part`), false);

  // A corrupt cached destination is re-downloaded instead of trusted.
  const corrupt = join(dir, "corrupt.bin");
  writeFileSync(corrupt, Buffer.from("not the payload"));
  await downloadVerifiedFile({ url, dest: corrupt, bytes: payload.length, sha256: digest });
  assert.deepEqual(readFileSync(corrupt), payload);
});

test("whisper: downloadVerifiedFile speaks HTTP Range, enforces failures and abort", async () => {
  const dir = testDir("download-http");
  const payload = Buffer.alloc(16 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const digest = sha256(payload);
  const dest = join(dir, "http.bin");
  const cut = 6000;
  writeFileSync(`${dest}.part`, payload.subarray(0, cut));

  const ranges: Array<string | null> = [];
  const redirects: Array<string | undefined> = [];
  const progress: number[] = [];
  await downloadVerifiedFile({
    url: "https://example.test/model.bin",
    dest,
    bytes: payload.length,
    sha256: digest,
    onProgress: (received) => progress.push(received),
    fetchImpl: (async (_input: unknown, init?: { headers?: Record<string, string>; redirect?: string }) => {
      const range = init?.headers?.Range ?? null;
      ranges.push(range);
      redirects.push(init?.redirect);
      assert.equal(range, `bytes=${cut}-`);
      return new Response(payload.subarray(cut), { status: 206 });
    }) as unknown as typeof fetch,
  });
  assert.deepEqual(ranges, [`bytes=${cut}-`]);
  assert.deepEqual(redirects, ["follow"]);
  assert.deepEqual(readFileSync(dest), payload);
  assert.equal(progress[0], cut);
  assert.equal(progress.at(-1), payload.length);

  // Hash mismatch removes the partial file and fails with a VoiceError.
  const bad = join(dir, "bad.bin");
  await assert.rejects(
    downloadVerifiedFile({
      url: "https://example.test/bad.bin",
      dest: bad,
      bytes: 4,
      sha256: "0".repeat(64),
      maxAttempts: 1,
      fetchImpl: (async () => new Response(Buffer.from("oops"))) as unknown as typeof fetch,
    }),
    (error: unknown) => error instanceof VoiceError && error.code === "whisper_download_failed",
  );
  assert.equal(existsSync(bad), false);
  assert.equal(existsSync(`${bad}.part`), false);

  // An incomplete HTTP stream is rejected rather than promoted.
  const short = join(dir, "short.bin");
  await assert.rejects(
    downloadVerifiedFile({
      url: "https://example.test/short.bin",
      dest: short,
      bytes: 10,
      sha256: sha256(Buffer.alloc(10)),
      maxAttempts: 1,
      fetchImpl: (async () => new Response(Buffer.from("tiny"))) as unknown as typeof fetch,
    }),
    (error: unknown) => error instanceof VoiceError && error.code === "whisper_download_failed",
  );
  assert.equal(existsSync(short), false);

  // A pre-aborted signal fails immediately with whisper_cancelled.
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    downloadVerifiedFile({
      url: "https://example.test/aborted.bin",
      dest: join(dir, "aborted.bin"),
      bytes: 4,
      sha256: sha256(Buffer.alloc(4)),
      signal: controller.signal,
      fetchImpl: (async () => new Response(Buffer.alloc(4))) as unknown as typeof fetch,
    }),
    (error: unknown) => error instanceof VoiceError && error.code === "whisper_cancelled",
  );
});

test("whisper: WhisperService installs from verified archives and starts a loopback server", async () => {
  const dir = testDir("service-install");
  const zipPath = makeZip(dir, { "Release/whisper-server.exe": "dummy-server" });
  const zipBytes = readFileSync(zipPath);
  const modelBytes = Buffer.from("tiny-ggml-model");
  const modelPath = join(dir, "ggml-test.bin");
  writeFileSync(modelPath, modelBytes);
  const dirs = testDir("service-data");
  const progress: WhisperProgressLike[] = [];
  let child: FakeChild | null = null;
  let spawnArgs: string[] = [];
  const spawnImpl: WhisperSpawn = (_command, args) => {
    spawnArgs = args;
    child = makeFakeChild();
    queueMicrotask(() => {
      child?.stdout.emit("data", Buffer.from("listening"));
      child?.stderr.emit("data", Buffer.from("whisper server ready"));
    });
    return child as unknown as ChildProcess;
  };
  const fetchImpl = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET" && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) {
      return new Response("ok", { status: 200 });
    }
    if (method === "POST" && /^http:\/\/127\.0\.0\.1:\d+\/inference$/.test(url)) {
      assert.ok(init?.body instanceof FormData);
      return new Response(JSON.stringify({ text: "  Merhaba   dünya  " }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  }) as unknown as typeof fetch;

  const service = new WhisperService({
    dataDir: dirs,
    model: "base",
    threads: 2,
    zipUrl: pathToFileURL(zipPath).href,
    modelUrl: pathToFileURL(modelPath).href,
    engineDigest: { bytes: zipBytes.length, sha256: sha256(zipBytes) },
    modelDigest: { bytes: modelBytes.length, sha256: sha256(modelBytes) },
    onProgress: (status) => progress.push(status),
    spawnImpl,
    fetchImpl,
  });
  try {
    assert.equal(service.isInstalled(), false);
    const initial = service.status();
    assert.equal(initial.installed, false);
    assert.equal(initial.ready, false);
    assert.equal(initial.phase, "idle");
    assert.equal(initial.totalBytes, zipBytes.length + modelBytes.length);
    assert.equal(initial.model, "base");
    assert.equal(initial.engine, "whisper.cpp");

    await service.install();
    const installed = service.status();
    assert.equal(installed.installed, true);
    assert.equal(installed.phase, "idle");
    assert.equal(installed.percent, 100);
    assert.equal(installed.error, undefined);
    assert.equal(readFileSync(join(dirs, "whisper", "bin", "whisper-server.exe"), "utf8"), "dummy-server");
    assert.deepEqual(readFileSync(join(dirs, "whisper", "models", "ggml-base-q5_1.bin")), modelBytes);
    const phases = progress.map((item) => item.phase);
    assert.ok(phases.includes("downloading"));
    assert.ok(phases.includes("verifying"));
    assert.ok(phases.includes("extracting"));
    const steps = progress.filter((item) => item.phase === "downloading").map((item) => item.step);
    assert.ok(steps.includes("engine"));
    assert.ok(steps.includes("model"));

    await service.ensureReady();
    const ready = service.status();
    assert.equal(ready.ready, true);
    assert.equal(ready.phase, "ready");
    assert.equal(child?.kills ?? 0, 0);
    // Non-speech tokens are suppressed at the decoder level as well.
    assert.ok(spawnArgs.includes("-sns"));
    assert.deepEqual(spawnArgs.slice(spawnArgs.indexOf("-l"), spawnArgs.indexOf("-l") + 2), ["-l", "auto"]);

    const result = await service.transcribe(Buffer.alloc(64, 1), { language: "tr-TR" });
    assert.equal(result.text, "Merhaba dünya");
    assert.equal(result.backend, "whisper.cpp");

    await service.configure({ threads: 6 });
    // configure restarts the running server with the new thread count.
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(service.status().ready, false);
    assert.equal(child?.kills, 1);

    await service.dispose();
    const disposed = service.status();
    assert.equal(disposed.ready, false);
    assert.equal(disposed.phase, "idle");
  } finally {
    await service.dispose();
  }
});

interface WhisperProgressLike {
  phase: string;
  step?: string;
  percent: number;
  receivedBytes: number;
  totalBytes: number;
}

test("whisper: install fails cleanly on a bad archive and ensureReady refuses a missing install", async () => {
  const dir = testDir("service-bad");
  // Archive is valid and hash-pinned, but lacks whisper-server.exe.
  const zipPath = makeZip(dir, { "Release/other.exe": "nope" });
  const zipBytes = readFileSync(zipPath);
  const modelBytes = Buffer.from("tiny-model");
  const modelPath = join(dir, "model.bin");
  writeFileSync(modelPath, modelBytes);
  const dirs = testDir("service-bad-data");
  const service = new WhisperService({
    dataDir: dirs,
    model: "base",
    zipUrl: pathToFileURL(zipPath).href,
    modelUrl: pathToFileURL(modelPath).href,
    engineDigest: { bytes: zipBytes.length, sha256: sha256(zipBytes) },
    modelDigest: { bytes: modelBytes.length, sha256: sha256(modelBytes) },
  });
  await assert.rejects(
    service.install(),
    (error: unknown) => error instanceof VoiceError && error.code === "whisper_extract_failed",
  );
  const failed = service.status();
  assert.equal(failed.installed, false);
  assert.equal(failed.phase, "error");
  assert.ok(failed.error && failed.error.length > 0);
  await assert.rejects(
    service.ensureReady(),
    (error: unknown) => error instanceof VoiceError && error.code === "whisper_not_installed",
  );
  await service.dispose();
  await assert.rejects(
    service.install(),
    (error: unknown) => error instanceof VoiceError && error.code === "whisper_disposed",
  );
});

test("whisper: WhisperServer serializes requests, normalizes language and maps failures", async () => {
  const dir = testDir("server");
  writeFileSync(join(dir, "server.exe"), "stub");
  writeFileSync(join(dir, "model.bin"), "stub");
  let child: FakeChild | null = null;
  const spawnImpl: WhisperSpawn = () => {
    child = makeFakeChild();
    return child as unknown as ChildProcess;
  };
  const requests: Array<{ method: string; language: string | null; temperature: string | null }> = [];
  const gates: Array<() => void> = [];
  let gateNext = false;
  let failNext = false;
  const fetchImpl = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (url.endsWith("/")) return new Response("ok", { status: 200 });
      throw new Error(`unexpected GET ${url}`);
    }
    const form = init?.body as FormData;
    requests.push({
      method,
      language: form.get("language") as string | null,
      temperature: form.get("temperature") as string | null,
    });
    if (gateNext) {
      gateNext = false;
      await new Promise<void>((resolve) => gates.push(resolve));
    }
    if (failNext) {
      failNext = false;
      return new Response("boom", { status: 500 });
    }
    return new Response(JSON.stringify({ text: `cevap-${requests.length}` }), { status: 200 });
  }) as unknown as typeof fetch;

  const server = new WhisperServer({
    serverPath: join(dir, "server.exe"),
    modelPath: join(dir, "model.bin"),
    threads: 3,
    fetchImpl,
    spawnImpl,
  });
  try {
    assert.equal(server.running, false);
    // Empty wav short-circuits without starting the server.
    assert.deepEqual(await server.transcribe(Buffer.alloc(10)), {
      backend: "whisper.cpp",
      text: "",
      elapsedMs: 0,
    });
    assert.equal(server.running, false);

    const wav = Buffer.alloc(128, 2);
    gateNext = true;
    const first = server.transcribe(wav, { language: "tr-TR" });
    const second = server.transcribe(wav, { language: "not a lang" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(requests.length, 1, "second request waits behind the first");
    assert.equal(requests[0]?.language, "tr");
    assert.equal(requests[0]?.temperature, "0.0");
    assert.equal(server.running, true);
    gates[0]?.();
    assert.equal((await first).text, "cevap-1");
    assert.equal((await second).text, "cevap-2");
    assert.equal(requests[1]?.language, "auto");
    assert.equal(requests[1]?.temperature, "0.0");

    // Server error response becomes a whisper_failed VoiceError.
    failNext = true;
    await assert.rejects(
      server.transcribe(wav),
      (error: unknown) => error instanceof VoiceError && error.code === "whisper_failed",
    );

    // Pre-aborted transcribe rejects as stt_stopped.
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(
      server.transcribe(wav, { signal: abort.signal }),
      (error: unknown) => error instanceof VoiceError && error.code === "stt_stopped",
    );

    await server.configure(5);
    assert.equal(server.threads, 5);
    assert.equal(child?.kills, 1);

    await server.dispose();
    assert.equal(server.running, false);
    await assert.rejects(
      server.transcribe(wav),
      (error: unknown) => error instanceof VoiceError && error.code === "whisper_disposed",
    );
  } finally {
    await server.dispose();
  }
});

test("whisper: WhisperServer reports a missing binary or early exit as a VoiceError", async () => {
  const dir = testDir("server-missing");
  const missing = new WhisperServer({
    serverPath: join(dir, "nope.exe"),
    modelPath: join(dir, "nope.bin"),
  });
  await assert.rejects(
    missing.ensureStarted(),
    (error: unknown) => error instanceof VoiceError && error.code === "whisper_unavailable",
  );

  writeFileSync(join(dir, "server.exe"), "stub");
  writeFileSync(join(dir, "model.bin"), "stub");
  const spawnImpl: WhisperSpawn = () => {
    const child = makeFakeChild();
    queueMicrotask(() => child.exit(1));
    return child as unknown as ChildProcess;
  };
  const crashing = new WhisperServer({
    serverPath: join(dir, "server.exe"),
    modelPath: join(dir, "model.bin"),
    startupTimeoutMs: 2000,
    spawnImpl,
    fetchImpl: (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch,
  });
  await assert.rejects(
    crashing.ensureStarted(),
    (error: unknown) => error instanceof VoiceError && error.code === "whisper_start_failed",
  );
  assert.equal(crashing.running, false);
});

test("whisper: sha256File hashes files on disk", async () => {
  const dir = testDir("hash");
  const file = join(dir, "sample.bin");
  const data = Buffer.from("skyfall-whisper-hash-check");
  writeFileSync(file, data);
  assert.equal(await sha256File(file), sha256(data));
  assert.equal(statSync(file).size, data.length);
});
