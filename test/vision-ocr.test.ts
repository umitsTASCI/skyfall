import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OcrError,
  WindowsOcrEngine,
  createOcrEngine,
  normalizeOcrText,
  sanitizeOcrResult,
} from "../src/vision/ocr.ts";
import { createOcrSource, type OcrCaptureSource } from "../src/vision/ocr-source.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasPowerShell(): boolean {
  return process.platform === "win32";
}

// A tiny stand-in Windows PowerShell bridge that speaks the same line protocol
// as src/vision/ocr-bridge.ps1 without touching the real Windows OCR engine.
const FAKE_BRIDGE = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $req = $line | ConvertFrom-Json
  if ([int]$req.width -eq 88) { exit 0 }
  $sb = New-Object System.Text.StringBuilder
  for ($i = 0; $i -lt [int]$req.chunks; $i++) {
    [void]$sb.Append([Console]::In.ReadLine())
  }
  $len = $sb.Length
  if ([int]$req.width -eq 13) {
    [Console]::Out.WriteLine('{"id":"' + $req.id + '","ok":false,"error":{"code":"ocr_unavailable","message":"forced failure"}}')
    [Console]::Out.Flush()
    continue
  }
  if ([int]$req.width -eq 77) {
    Start-Sleep -Milliseconds 1500
    [Console]::Out.WriteLine('{"id":"' + $req.id + '","ok":true,"result":{"engine":"windows-ocr","language":"tr","text":"late","lines":[]}}')
    [Console]::Out.Flush()
    continue
  }
  $out = '{"id":"' + $req.id + '","ok":true,"result":{"engine":"windows-ocr","language":"tr","text":"ignored","lines":[{"text":"  Merhaba   Skyfall  ","x":10,"y":20,"width":100,"height":30},{"text":"ikinci satir","x":3000,"y":-5,"width":120,"height":40}],"elapsedMs":1.5,"payload":"' + $len + '"}}'
  [Console]::Out.WriteLine($out)
  [Console]::Out.Flush()
}
`;

function fakeBridgePath(): string {
  const dir = join(tmpdir(), `skyfall-ocr-test-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "fake-bridge.ps1");
  writeFileSync(path, FAKE_BRIDGE, "utf8");
  return path;
}

test("ocr: sanitize normalizes text and clamps lines to the frame", () => {
  assert.equal(normalizeOcrText("  a\t\tb\nc  "), "a b c");
  assert.equal(normalizeOcrText("x".repeat(500), 10), "x".repeat(10));
  assert.equal(normalizeOcrText(42), "");

  const result = sanitizeOcrResult(
    {
      engine: "windows-ocr",
      language: "tr",
      text: "ignored fallback",
      elapsedMs: 12.5,
      lines: [
        { text: "  Kaydet\n ", x: 10, y: 20, width: 100, height: 30 },
        { text: "taşan", x: 950, y: -5, width: 200, height: 40 },
        { text: "küçük", x: 5, y: 5, width: 0.5, height: 10 },
        { text: "", x: 0, y: 0, width: 10, height: 10 },
        { text: "nan", x: null, y: 0, width: 10, height: 10 },
      ],
    },
    { width: 1000, height: 500 },
    50,
  );
  assert.equal(result.backend, "windows-ocr");
  assert.equal(result.language, "tr");
  assert.equal(result.elapsedMs, 12.5);
  assert.equal(result.width, 1000);
  assert.equal(result.height, 500);
  assert.deepEqual(result.lines, [
    { text: "Kaydet", x: 10, y: 20, width: 100, height: 30 },
    { text: "taşan", x: 950, y: 0, width: 50, height: 35 },
  ]);
  assert.equal(result.text, "Kaydet\ntaşan");

  const fallback = sanitizeOcrResult(
    { text: "  yalnız metin  ", lines: [], backend: "custom" },
    { width: 100, height: 100 },
    8,
  );
  assert.equal(fallback.text, "yalnız metin");
  assert.equal(fallback.elapsedMs, 8);
  assert.equal(fallback.backend, "custom");
  assert.equal(fallback.language, undefined);

  assert.throws(() => sanitizeOcrResult(null, { width: 1, height: 1 }, 0), /invalid result/);
});

test("ocr: createOcrEngine maps backends without pretending unavailable ones work", async () => {
  assert.equal(createOcrEngine("off"), null);
  const windows = createOcrEngine("windows");
  assert.ok(windows instanceof WindowsOcrEngine);
  windows?.dispose();

  const tesseract = createOcrEngine("tesseract");
  assert.ok(tesseract);
  await assert.rejects(
    () => tesseract!.recognize({ width: 1, height: 1, data: new Uint8Array(4) }),
    (error: unknown) => error instanceof OcrError && error.code === "ocr_backend_unavailable",
  );
  tesseract?.dispose();
});

test("ocr: createOcrSource keeps captures near the requested long side", async () => {
  const scales: number[] = [];
  const captured: Array<{ width: number; height: number; length: number; byteLength: number }> = [];
  let longSide = 640;
  const source: OcrCaptureSource = {
    async capture(options = {}) {
      const scale = options.scale ?? 1;
      scales.push(scale);
      const width = Math.round(longSide * 1);
      const height = 360;
      return {
        width,
        height,
        stride: width * 4,
        format: "bgra",
        timestampMs: Date.now(),
        dataBase64: "",
        data: new Uint8Array(width * height * 4),
      };
    },
  };
  const engine = {
    backend: "fake",
    async recognize(frame: { data: Uint8Array; width: number; height: number }) {
      captured.push({
        width: frame.width,
        height: frame.height,
        length: frame.data.length,
        byteLength: frame.data.byteLength,
      });
      return {
        backend: "fake",
        width: frame.width,
        height: frame.height,
        text: "ok",
        lines: [],
        elapsedMs: 1,
      };
    },
    dispose() {},
  };
  const handle = createOcrSource(source, engine, { maxLongSide: 1280, initialScale: 0.67 });
  // 640 long side at initial 0.67 differs from 1280 by 50%, so the next scale is clamped to 1.
  await handle.recognizeText();
  assert.equal(scales[0], 0.67);
  longSide = 1280;
  await handle.recognizeText();
  assert.equal(scales[1], 1);
  await handle.recognizeText();
  assert.equal(scales[2], 1);
  assert.deepEqual(captured[0], { width: 640, height: 360, length: 640 * 360 * 4, byteLength: 640 * 360 * 4 });
  assert.deepEqual(captured[1], { width: 1280, height: 360, length: 1280 * 360 * 4, byteLength: 1280 * 360 * 4 });
});

test(
  "ocr: WindowsOcrEngine frames chunked requests over a warm bridge",
  { skip: !hasPowerShell() },
  async () => {
    const engine = new WindowsOcrEngine({
      scriptPath: fakeBridgePath(),
      timeoutMs: 10000,
      maxChunkChars: 1000,
    });
    try {
      // 200x100 BGRA = 80,000 bytes -> 106,668 base64 chars -> 7 chunks here.
      const data = new Uint8Array(200 * 100 * 4);
      data.fill(7);
      const [first, second] = await Promise.all([
        engine.recognize({ width: 200, height: 100, data }),
        engine.recognize({ width: 200, height: 100, data: new Uint8Array(200 * 100 * 4) }),
      ]);
      assert.equal(first.backend, "windows-ocr");
      assert.equal(first.language, "tr");
      assert.deepEqual(first.lines, [
        { text: "Merhaba Skyfall", x: 10, y: 20, width: 100, height: 30 },
      ]);
      assert.equal(first.text, "Merhaba Skyfall");
      assert.equal(second.backend, "windows-ocr");
      // Serialized: the second request reused the warm process after the first.
      assert.equal(engine["child"] !== null, true);

      await assert.rejects(
        () => engine.recognize({ width: 13, height: 1, data: new Uint8Array(13 * 4) }),
        (error: unknown) =>
          error instanceof OcrError && error.code === "ocr_unavailable" && /forced/.test(error.message),
      );

      await assert.rejects(
        () =>
          engine.recognize(
            { width: 77, height: 1, data: new Uint8Array(77 * 4) },
            { timeoutMs: 500 },
          ),
        (error: unknown) => error instanceof OcrError && error.code === "ocr_timeout",
      );

      await assert.rejects(
        () => engine.recognize({ width: 2, height: 2, data: new Uint8Array(3) }),
        (error: unknown) => error instanceof OcrError && error.code === "ocr_invalid_frame",
      );
    } finally {
      engine.dispose();
    }
    await assert.rejects(
      () => engine.recognize({ width: 1, height: 1, data: new Uint8Array(4) }),
      (error: unknown) => error instanceof OcrError && error.code === "ocr_disposed",
    );
    engine.dispose();
  },
);

test(
  "ocr: WindowsOcrEngine rejects cleanly when the bridge exits mid-write",
  { skip: !hasPowerShell() },
  async () => {
    const engine = new WindowsOcrEngine({
      scriptPath: fakeBridgePath(),
      timeoutMs: 6000,
      maxChunkChars: 16000,
    });
    try {
      // 88x1200 BGRA -> ~563K base64 chars written as one chunk. The fake
      // bridge reads the header and exits without draining the chunk, so the
      // in-flight pipe write fails; it must reject instead of crashing Node.
      const data = new Uint8Array(88 * 1200 * 4);
      data.fill(3);
      await assert.rejects(
        () => engine.recognize({ width: 88, height: 1200, data }, { timeoutMs: 6000 }),
        (error: unknown) =>
          error instanceof OcrError &&
          ["ocr_write_failed", "ocr_bridge_exited", "ocr_bridge_failed"].includes(error.code),
      );
      // The engine stays usable: a fresh request spawns a new bridge process.
      const next = await engine.recognize({ width: 200, height: 100, data: new Uint8Array(200 * 100 * 4) });
      assert.equal(next.backend, "windows-ocr");
    } finally {
      engine.dispose();
    }
  },
);

test(
  "ocr: Windows OCR recognizes a generated bitmap locally",
  { skip: !hasPowerShell() },
  async () => {
    const dir = join(tmpdir(), `skyfall-ocr-render-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "make-frame.ps1");
    // Renders "Skyfall OCR 2048" and writes raw BGRA bytes to stdout as base64.
    writeFileSync(
      script,
      String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 720, 180, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::White)
$font = New-Object System.Drawing.Font("Segoe UI", 34, [System.Drawing.FontStyle]::Bold)
$g.DrawString("Skybird OCR 2048", $font, [System.Drawing.Brushes]::Black, 18, 42)
$g.Dispose()
$rect = New-Object System.Drawing.Rectangle 0, 0, 720, 180
$data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$bytes = New-Object byte[] ($data.Stride * $data.Height)
[System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
$bmp.UnlockBits($data)
$bmp.Dispose()
[Console]::Out.Write([Convert]::ToBase64String($bytes))
`,
      "utf8",
    );
    const { spawnSync } = await import("node:child_process");
    const rendered = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    );
    assert.equal(rendered.status, 0, rendered.stderr || "frame generator failed");
    const data = new Uint8Array(Buffer.from(rendered.stdout.trim(), "base64"));
    assert.equal(data.length, 720 * 180 * 4);

    const engine = new WindowsOcrEngine();
    try {
      const result = await engine.recognize({ width: 720, height: 180, data });
      assert.equal(result.backend, "windows-ocr");
      assert.match(result.text, /Sky\w+/i);
      assert.match(result.text, /OCR/i);
      assert.match(result.text, /2048/);
      assert.ok(result.lines.length >= 1, "expected at least one OCR line");
      const line = result.lines[0]!;
      assert.ok(line.width > 20 && line.height > 10 && line.x >= 0 && line.y >= 0);
      assert.ok(result.elapsedMs >= 0);
      // Warm process: a second recognition succeeds on the same child.
      const again = await engine.recognize({ width: 720, height: 180, data });
      assert.match(again.text, /OCR/i);
      await sleep(10);
    } finally {
      engine.dispose();
    }
  },
);
