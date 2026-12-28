import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VoiceError,
  cleanTranscriptText,
  extractWakeCommand,
  normalizeSpeechText,
} from "../src/voice/common.ts";
import {
  UnavailableSttEngine,
  WindowsSpeechSttEngine,
  createSttEngine,
  sanitizeSttResult,
} from "../src/voice/stt.ts";
import { SapiTtsEngine, createTtsEngine } from "../src/voice/tts.ts";

function hasPowerShell(): boolean {
  return process.platform === "win32";
}

function voiceDir(name: string): string {
  const dir = join(tmpdir(), `skyfall-voice-${name}-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Stand-in Windows PowerShell bridges speaking the same JSON-line protocols as
// src/voice/*-bridge.ps1, without touching audio devices or SAPI.
const FAKE_TTS_BRIDGE = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $req = $line | ConvertFrom-Json
  if ([string]$req.text -eq 'FORCE_FAIL') {
    [Console]::Out.WriteLine('{"id":"' + $req.id + '","ok":false,"error":{"code":"tts_unavailable","message":"forced failure"}}')
    [Console]::Out.Flush()
    continue
  }
  if ([string]$req.text -eq 'SLOW') {
    Start-Sleep -Milliseconds 900
  }
  $out = '{"id":"' + $req.id + '","ok":true,"result":{"engine":"sapi","voice":"Fake Voice","elapsedMs":3.5,"skipped":false,"volume":' + [int]$req.volume + ',"chars":' + ([string]$req.text).Length + '}}'
  [Console]::Out.WriteLine($out)
  [Console]::Out.Flush()
}
`;

const FAKE_STT_BRIDGE = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $req = $line | ConvertFrom-Json
  if ([string]$req.op -eq 'stop') {
    [Console]::Out.WriteLine('{"id":"' + $req.id + '","ok":true,"result":{"stopped":true}}')
    [Console]::Out.Flush()
    continue
  }
  $code = [int]$req.startTimeoutMs
  if ($code -eq 4444) {
    [Console]::Out.WriteLine('{"id":"' + $req.id + '","ok":false,"error":{"code":"stt_audio_unavailable","message":"forced no mic"}}')
  } elseif ($code -eq 3333) {
    [Console]::Out.WriteLine('{"id":"' + $req.id + '","ok":true,"result":{"engine":"system.speech","backend":"windows-speech","language":"en-US","recognizer":"fake","text":"","confidence":0,"reason":"no_speech","elapsedMs":12.5}}')
  } elseif ($code -eq 1111) {
    [Console]::Out.WriteLine('{"id":"' + $req.id + '","ok":true,"result":{"engine":"system.speech","backend":"windows-speech","language":"en-US","recognizer":"fake","text":"  Skyfall   open   notepad  ","confidence":0.91,"reason":"recognized","elapsedMs":42.25}}')
  } elseif ($code -eq 2222) {
    [Console]::Out.WriteLine('{"id":"' + $req.id + '","ok":true,"result":{"text":"open notepad","confidence":1.7,"reason":"recognized"}}')
  } else {
    Start-Sleep -Milliseconds 700
    [Console]::Out.WriteLine('{"id":"' + $req.id + '","ok":true,"result":{"text":"","reason":"timeout","elapsedMs":700}}')
  }
  [Console]::Out.Flush()
}
`;

function fakeScriptPath(name: string, content: string): string {
  const path = join(voiceDir(name), "fake-bridge.ps1");
  writeFileSync(path, content, "utf8");
  return path;
}

test("voice: normalizeSpeechText collapses whitespace/control chars and caps length", () => {
  assert.equal(normalizeSpeechText("  Merhaba\t\tdünya\n!", 100), "Merhaba dünya !");
  assert.equal(normalizeSpeechText("a\u0000\u0007b", 100), "a b");
  assert.equal(normalizeSpeechText("xy".repeat(20), 10), "xyxyxyxyxy");
  assert.equal(normalizeSpeechText(42), "");
  assert.equal(normalizeSpeechText("   \t\n"), "");
});

test("voice: cleanTranscriptText drops Whisper non-speech annotations and stock hallucinations", () => {
  assert.equal(cleanTranscriptText("[BLANK_AUDIO]"), "");
  assert.equal(cleanTranscriptText("[...müzik çalıyor...]"), "");
  assert.equal(cleanTranscriptText("(music)"), "");
  assert.equal(cleanTranscriptText("(...müzik çalıyor...)"), "");
  assert.equal(cleanTranscriptText("[silence] [noise]"), "");
  assert.equal(cleanTranscriptText("(müzik) merhaba"), "merhaba");
  assert.equal(cleanTranscriptText("skyfall [music] not defterini aç"), "skyfall not defterini aç");
  assert.equal(
    cleanTranscriptText(
      "Bu dizinin betimlemesi Gökdelen Film tarafından Sesli Betimleme Derneği'ne yaptırılmıştır.",
    ),
    "",
  );
  assert.equal(cleanTranscriptText("Altyazı M.K."), "");
  assert.equal(cleanTranscriptText("Thank you for watching."), "");
  assert.equal(cleanTranscriptText("you you you you"), "");
  assert.equal(
    cleanTranscriptText("painti aç tam ekran yap samuray çiz"),
    "painti aç tam ekran yap samuray çiz",
  );
  assert.equal(cleanTranscriptText("Paint'i aç (uygulamayı)"), "Paint'i aç (uygulamayı)");
  assert.equal(cleanTranscriptText(42), "");
});

test("voice: extractWakeCommand folds Turkish diacritics and requires a word boundary", () => {
  assert.deepEqual(extractWakeCommand("Skyfall, not defterini aç", "skyfall"), {
    hadWakeWord: true,
    command: "not defterini aç",
  });
  assert.deepEqual(extractWakeCommand("  SKYFALL   kaydet  ", "Skyfall"), {
    hadWakeWord: true,
    command: "kaydet",
  });
  // Turkish dotted/dotless i folding: "SkYfAll" is not the point, the wake word is ASCII.
  assert.deepEqual(extractWakeCommand("Skyfall", "skyfall"), {
    hadWakeWord: true,
    command: "",
  });
  assert.deepEqual(extractWakeCommand("skyfallx aç", "skyfall"), {
    hadWakeWord: false,
    command: "skyfallx aç",
  });
  assert.deepEqual(extractWakeCommand("hava güzel", "skyfall"), {
    hadWakeWord: false,
    command: "hava güzel",
  });
  assert.deepEqual(extractWakeCommand("bir şey söyle", ""), {
    hadWakeWord: false,
    command: "bir şey söyle",
  });
});

test("voice: factory functions map modes without pretending provider STT works", async () => {
  assert.equal(createTtsEngine("off"), null);
  const tts = createTtsEngine("system");
  assert.ok(tts instanceof SapiTtsEngine);
  tts?.dispose();
  const localTts = createTtsEngine("local");
  assert.ok(localTts instanceof SapiTtsEngine);
  localTts?.dispose();

  assert.equal(createSttEngine("off"), null);
  const localStt = createSttEngine("local_whisper");
  assert.ok(localStt instanceof WindowsSpeechSttEngine);
  localStt?.dispose();
  const provider = createSttEngine("provider");
  assert.ok(provider instanceof UnavailableSttEngine);
  await assert.rejects(
    () => provider!.listen(),
    (error: unknown) => error instanceof VoiceError && error.code === "stt_backend_unavailable",
  );
  await provider!.stop();
  provider?.dispose();
});

test("voice: sanitizeSttResult normalizes text, clamps confidence and rejects non-objects", () => {
  const result = sanitizeSttResult(
    {
      engine: "system.speech",
      language: "en-US",
      text: "  Skyfall   aç  ",
      confidence: 1.7,
      reason: "recognized",
      elapsedMs: 12.5,
    },
    99,
  );
  assert.equal(result.backend, "windows-speech");
  assert.equal(result.engine, "system.speech");
  assert.equal(result.language, "en-US");
  assert.equal(result.text, "Skyfall aç");
  assert.equal(result.confidence, 1);
  assert.equal(result.reason, "recognized");
  assert.equal(result.elapsedMs, 12.5);

  const inferred = sanitizeSttResult({ text: "kaydet", confidence: -3 }, 8);
  assert.equal(inferred.reason, "recognized");
  assert.equal(inferred.confidence, 0);
  assert.equal(inferred.elapsedMs, 8);

  const empty = sanitizeSttResult({ text: "  ", reason: "no_speech" }, 4);
  assert.equal(empty.reason, "no_speech");
  assert.equal(empty.text, "");

  const odd = sanitizeSttResult({ text: "", reason: "weird" }, 4);
  assert.equal(odd.reason, "stopped");

  assert.throws(
    () => sanitizeSttResult(null, 0),
    (error: unknown) => error instanceof VoiceError && error.code === "stt_invalid_response",
  );
});

test(
  "voice: SapiTtsEngine serializes requests over a warm bridge and maps errors",
  { skip: !hasPowerShell() },
  async () => {
    const engine = new SapiTtsEngine({
      scriptPath: fakeScriptPath("tts", FAKE_TTS_BRIDGE),
      timeoutMs: 5000,
      volume: 0,
    });
    try {
      const skipped = await engine.speak("   ");
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.textLength, 0);
      assert.equal(engine["child"], null, "empty text must not spawn the bridge");

      const [first, second] = await Promise.all([
        engine.speak("  Merhaba   dünya "),
        engine.speak("ikinci"),
      ]);
      assert.equal(first.backend, "sapi");
      assert.equal(first.voice, "Fake Voice");
      assert.equal(first.textLength, 13);
      assert.equal(first.skipped, false);
      assert.equal(first.elapsedMs, 3.5);
      assert.equal(second.textLength, 6);
      assert.ok(engine["child"] !== null, "bridge stays warm for later requests");

      await assert.rejects(
        () => engine.speak("FORCE_FAIL"),
        (error: unknown) =>
          error instanceof VoiceError &&
          error.code === "tts_unavailable" &&
          /forced failure/.test(error.message),
      );

      // A timed-out utterance tears the hung child down.
      await assert.rejects(
        () => engine.speak("SLOW", { timeoutMs: 200 }),
        (error: unknown) => error instanceof VoiceError && error.code === "tts_timeout",
      );
      assert.equal(engine["child"], null);
      const afterTimeout = await engine.speak("tekrar");
      assert.equal(afterTimeout.backend, "sapi");

      // stop() interrupts pending speech and drops it as tts_stopped.
      const pending = engine.speak("SLOW", { timeoutMs: 5000 });
      await new Promise((resolve) => setTimeout(resolve, 180));
      engine.stop();
      await assert.rejects(
        pending,
        (error: unknown) => error instanceof VoiceError && error.code === "tts_stopped",
      );
      const afterStop = await engine.speak("yeni");
      assert.equal(afterStop.textLength, 4);
    } finally {
      engine.dispose();
    }
    engine.dispose();
    await assert.rejects(
      () => engine.speak("x"),
      (error: unknown) => error instanceof VoiceError && error.code === "tts_disposed",
    );
  },
);

test(
  "voice: WindowsSpeechSttEngine speaks the bridge protocol, reuses the child and enforces timeouts",
  { skip: !hasPowerShell() },
  async () => {
    const engine = new WindowsSpeechSttEngine({
      scriptPath: fakeScriptPath("stt", FAKE_STT_BRIDGE),
      graceMs: 0,
    });
    try {
      const recognized = await engine.listen({ startTimeoutMs: 1111, maxMs: 5000 });
      assert.equal(recognized.backend, "windows-speech");
      assert.equal(recognized.engine, "system.speech");
      assert.equal(recognized.language, "en-US");
      assert.equal(recognized.text, "Skyfall open notepad");
      assert.equal(recognized.confidence, 0.91);
      assert.equal(recognized.reason, "recognized");
      assert.equal(recognized.elapsedMs, 42.25);

      const noSpeech = await engine.listen({ startTimeoutMs: 3333, maxMs: 5000 });
      assert.equal(noSpeech.text, "");
      assert.equal(noSpeech.reason, "no_speech");
      assert.ok(engine["child"] !== null, "bridge stays warm between listens");

      const defaulted = await engine.listen({ startTimeoutMs: 2222, maxMs: 5000 });
      assert.equal(defaulted.text, "open notepad");
      assert.equal(defaulted.confidence, 1);
      assert.equal(defaulted.backend, "windows-speech");

      await assert.rejects(
        () => engine.listen({ startTimeoutMs: 4444, maxMs: 5000 }),
        (error: unknown) =>
          error instanceof VoiceError &&
          error.code === "stt_audio_unavailable" &&
          /forced no mic/.test(error.message),
      );

      // Hard timeout: Node kills the unresponsive child and reports stt_timeout.
      await assert.rejects(
        () => engine.listen({ startTimeoutMs: 5555, maxMs: 500 }),
        (error: unknown) => error instanceof VoiceError && error.code === "stt_timeout",
      );
      assert.equal(engine["child"], null);
      const fresh = await engine.listen({ startTimeoutMs: 1111, maxMs: 5000 });
      assert.equal(fresh.reason, "recognized");

      // stop() is best-effort and resolves without waiting for the child; the
      // in-flight listen still settles from the bridge response.
      const inFlight = engine.listen({ startTimeoutMs: 5555, maxMs: 10000 });
      await new Promise((resolve) => setTimeout(resolve, 120));
      const stopStarted = Date.now();
      await engine.stop();
      assert.ok(Date.now() - stopStarted < 500);
      const stoppedResult = await inFlight;
      assert.equal(stoppedResult.reason, "timeout");
      await engine.stop(); // no active listen: no-op
    } finally {
      engine.dispose();
    }
    engine.dispose();
    await assert.rejects(
      () => engine.listen({ startTimeoutMs: 1111, maxMs: 5000 }),
      (error: unknown) => error instanceof VoiceError && error.code === "stt_disposed",
    );
  },
);

test(
  "voice: real Windows SAPI bridge speaks silently through the local synthesizer",
  { skip: !hasPowerShell() },
  async () => {
    const engine = new SapiTtsEngine({ volume: 0, timeoutMs: 30000 });
    try {
      const result = await engine.speak("Skyfall test");
      assert.equal(result.backend, "sapi");
      assert.equal(result.skipped, false);
      assert.ok(typeof result.voice === "string" && result.voice.length > 0);
      assert.ok(result.elapsedMs > 0);
      assert.ok(engine["child"] !== null);
    } finally {
      engine.dispose();
    }
  },
);
