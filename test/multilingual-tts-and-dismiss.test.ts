import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PIPER_LANGUAGE_VOICES,
  detectSpeechLanguage,
  piperModelUrls,
  resolvePiperVoiceForText,
} from "../src/voice/language-detect.ts";
import {
  PiperTtsEngine,
  buildWavBuffer,
  rateToLengthScale,
  sanitizePiperModelJson,
} from "../src/voice/piper.ts";
import { SapiTtsEngine, createTtsEngine, type TtsEngine } from "../src/voice/tts.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

test("detectSpeechLanguage accurately detects scripts and Latin languages with UI fallback", () => {
  assert.equal(detectSpeechLanguage("Merhaba, Skyfall ekranını açtım.", "en"), "tr");
  assert.equal(detectSpeechLanguage("Hello, the window is ready for you.", "tr"), "en");
  assert.equal(detectSpeechLanguage("Hallo, die Datei ist fertig für dich.", "en"), "de");
  assert.equal(detectSpeechLanguage("Bonjour, merci beaucoup pour votre aide.", "en"), "fr");
  assert.equal(detectSpeechLanguage("Hola, gracias por tu ayuda, todo está listo.", "en"), "es");
  assert.equal(detectSpeechLanguage("Olá, obrigado pela ajuda, tudo está pronto.", "en"), "pt");
  assert.equal(detectSpeechLanguage("Ciao, grazie mille, tutto è pronto.", "en"), "it");
  assert.equal(detectSpeechLanguage("Привет, всё готово.", "en"), "ru");
  assert.equal(detectSpeechLanguage("Привіт, усе готово.", "en"), "uk");
  assert.equal(detectSpeechLanguage("مرحبا، تم فتح الملف.", "en"), "ar");
  assert.equal(detectSpeechLanguage("سلام، فایل باز شد.", "en"), "fa");
  assert.equal(detectSpeechLanguage("你好，窗口已打开。", "en"), "zh");
  assert.equal(detectSpeechLanguage("Γεια σου, είναι έτοιμο.", "en"), "el");
  assert.equal(detectSpeechLanguage("नमस्ते, यह तैयार है।", "en"), "hi");
  assert.equal(detectSpeechLanguage("გამარჯობა, მზად არის.", "en"), "ka");
  assert.equal(detectSpeechLanguage("12345", "tr"), "tr");
  assert.equal(detectSpeechLanguage("   ", "de"), "de");
});

test("resolvePiperVoiceForText supports automatic detection and explicit Piper IDs", () => {
  const tr = resolvePiperVoiceForText("Merhaba, şimdi başlıyorum.", "", "en");
  assert.equal(tr.id, "tr_TR-dfki-medium");
  assert.ok(piperModelUrls(tr).onnxUrl.endsWith("tr/tr_TR/dfki/medium/tr_TR-dfki-medium.onnx"));

  const explicit = resolvePiperVoiceForText("hello", "tr_TR-dfki-medium", "en");
  assert.equal(explicit.id, "tr_TR-dfki-medium");

  const custom = resolvePiperVoiceForText("hello", "en_GB-alan-medium", "en");
  assert.equal(custom.id, "en_GB-alan-medium");
  assert.equal(
    piperModelUrls(custom).onnxUrl,
    "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_GB/alan/medium/en_GB-alan-medium.onnx",
  );
  assert.ok(Object.keys(PIPER_LANGUAGE_VOICES).length >= 30);
});

test("buildWavBuffer writes a valid PCM16 RIFF header and scales volume", () => {
  const pcm = Buffer.alloc(4);
  pcm.writeInt16LE(10000, 0);
  pcm.writeInt16LE(-10000, 2);

  const full = buildWavBuffer(pcm, 22050, 100);
  assert.equal(full.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(full.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(full.readUInt32LE(24), 22050);
  assert.equal(full.readUInt32LE(40), 4);
  assert.equal(full.readInt16LE(44), 10000);
  assert.equal(full.readInt16LE(46), -10000);

  const half = buildWavBuffer(pcm, 22050, 50);
  assert.equal(half.readInt16LE(44), 5000);
  assert.equal(half.readInt16LE(46), -5000);

  const muted = buildWavBuffer(pcm, 22050, 0);
  assert.equal(muted.readInt16LE(44), 0);
  assert.equal(muted.readInt16LE(46), 0);

  assert.ok(rateToLengthScale(10) < rateToLengthScale(0));
  assert.ok(rateToLengthScale(-10) > rateToLengthScale(0));
});

test("createTtsEngine maps neural, system, local and off modes", () => {
  assert.equal(createTtsEngine("off"), null);
  assert.ok(createTtsEngine("neural") instanceof PiperTtsEngine);
  assert.ok(createTtsEngine("system") instanceof SapiTtsEngine);
  assert.ok(createTtsEngine("local") instanceof SapiTtsEngine);
});

test("PiperTtsEngine falls back cleanly offline and honors stop/listVoices", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skyfall-piper-test-"));
  try {
    mkdirSync(dir, { recursive: true });
    let fallbackText = "";
    let stopped = false;
    const fakeFallback: TtsEngine = {
      backend: "fake-fallback",
      speak: async (text) => {
        fallbackText = text;
        return { backend: "fake-fallback", elapsedMs: 1, skipped: false, textLength: text.length };
      },
      stop: () => {
        stopped = true;
      },
      dispose: () => {},
    };
    const engine = new PiperTtsEngine({
      dataDir: dir,
      allowDownload: false,
      fallbackLanguage: "tr",
      fallbackEngine: fakeFallback,
    });
    const res = await engine.speak("Merhaba dünya!");
    assert.equal(res.backend, "fake-fallback");
    assert.equal(fallbackText, "Merhaba dünya!");

    const voices = await engine.listVoices();
    assert.ok(voices.some((v) => v.name === "tr_TR-dfki-medium"));
    assert.ok(voices.some((v) => v.name === "en_US-lessac-medium"));

    engine.stop();
    assert.equal(stopped, true);
    engine.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizePiperModelJson strips multi-codepoint keys and preserves valid phonemes", () => {
  const dir = mkdtempSync(join(tmpdir(), "skyfall-piper-json-"));
  try {
    const jsonPath = join(dir, "tr_TR-dfki-medium.onnx.json");
    writeFileSync(
      jsonPath,
      JSON.stringify({
        audio: { sample_rate: 22050 },
        phoneme_id_map: {
          a: [14],
          b: [15],
          "ʃ": [100],
          "aɪ": [161],
          "aʊ": [162],
          "ɔɪ": [163],
          "eɪ": [164],
          "oʊ": [165],
        },
      }),
      "utf8",
    );
    const stripped = sanitizePiperModelJson(jsonPath);
    assert.equal(stripped, 5);
    const cleaned = JSON.parse(readFileSync(jsonPath, "utf8")) as {
      phoneme_id_map: Record<string, number[]>;
    };
    assert.deepEqual(Object.keys(cleaned.phoneme_id_map).sort(), ["a", "b", "ʃ"]);
    assert.equal(sanitizePiperModelJson(jsonPath), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PiperTtsEngine falls back immediately when not cached and when piper.exe crashes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skyfall-piper-fallback-"));
  try {
    const voicesDir = join(dir, "voices");
    mkdirSync(voicesDir, { recursive: true });
    let fallbackCalls = 0;
    const fakeFallback: TtsEngine = {
      backend: "fake-onecore",
      speak: async (text) => {
        fallbackCalls++;
        return { backend: "fake-onecore", elapsedMs: 1, skipped: false, textLength: text.length };
      },
      stop: () => {},
      dispose: () => {},
    };

    // 1. Not cached locally (waitForDownload: false): speaks immediately via fallback without blocking.
    let fetchCalls = 0;
    const uncached = new PiperTtsEngine({
      dataDir: dir,
      allowDownload: true,
      waitForDownload: false,
      fetchImpl: async () => {
        fetchCalls++;
        throw new Error("offline in unit test");
      },
      fallbackLanguage: "tr",
      fallbackEngine: fakeFallback,
    });
    const r1 = await uncached.speak("Merhaba");
    assert.equal(r1.backend, "fake-onecore");
    assert.equal(fallbackCalls, 1);
    assert.ok(fetchCalls >= 1);
    uncached.dispose();

    // 2. Cached binary exits non-zero: catches crash and falls back cleanly.
    const fakeBin = join(dir, "bad-piper.cmd");
    writeFileSync(fakeBin, "@echo off\r\nexit /b 1\r\n", "utf8");
    const onnxPath = join(voicesDir, "tr_TR-dfki-medium.onnx");
    writeFileSync(onnxPath, "fake", "utf8");
    writeFileSync(
      `${onnxPath}.json`,
      JSON.stringify({ audio: { sample_rate: 22050 }, phoneme_id_map: { a: [1] } }),
      "utf8",
    );
    const crashing = new PiperTtsEngine({
      dataDir: dir,
      piperBinaryPath: fakeBin,
      waitForDownload: true,
      fallbackLanguage: "tr",
      fallbackEngine: fakeFallback,
    });
    const r2 = await crashing.speak("Merhaba tekrar");
    assert.equal(r2.backend, "fake-onecore");
    assert.equal(fallbackCalls, 2);
    crashing.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "SapiTtsEngine plays silent in-memory WAV via upgraded bridge and lists OneCore/SAPI voices",
  { skip: process.platform !== "win32" },
  async () => {
    const engine = new SapiTtsEngine({ volume: 0 });
    try {
      const voices = await engine.listVoices(15000);
      assert.ok(Array.isArray(voices) && voices.length > 0, "expected at least one installed voice");
      // 100ms silent PCM16 mono @ 16kHz
      const silentPcm = Buffer.alloc(1600 * 2, 0);
      const wav = buildWavBuffer(silentPcm, 16000, 0);
      const playRes = await engine.playWav(wav, "silent-test", 15000);
      assert.ok(Number.isFinite(playRes.elapsedMs) && playRes.elapsedMs >= 0);
    } finally {
      engine.dispose();
    }
  },
);

test("Esc dismiss and Ctrl+Shift+Space summon never trigger microphone listening", () => {
  const mainSrc = readFileSync(join(ROOT, "src", "desktop", "main.ts"), "utf8");
  const panelSrc = readFileSync(join(ROOT, "src", "desktop", "renderer", "panel.ts"), "utf8");
  const rendererSrc = readFileSync(join(ROOT, "src", "desktop", "renderer", "renderer.ts"), "utf8");

  // Global shortcut callback must call summonSkyfallFromHotkey and never startListening.
  const hotkeyBlock = mainSrc.slice(
    mainSrc.indexOf("function applyVoiceHotkey("),
    mainSrc.indexOf("function dismissFromScreen("),
  );
  assert.match(hotkeyBlock, /summonSkyfallFromHotkey\(\)/);
  assert.doesNotMatch(hotkeyBlock, /startListening|stopListening/);

  const summonBlock = mainSrc.slice(
    mainSrc.indexOf("function summonSkyfallFromHotkey("),
    mainSrc.indexOf("function showMainWindow("),
  );
  assert.doesNotMatch(summonBlock, /startListening/);

  assert.match(panelSrc, /dismissFromScreen/);
  assert.match(rendererSrc, /dismissFromScreen/);
});

test("global microphone shortcut registers its own callback and stays outside the summon block", () => {
  const mainSrc = readFileSync(join(ROOT, "src", "desktop", "main.ts"), "utf8");
  const summonBlock = mainSrc.slice(
    mainSrc.indexOf("function applyVoiceHotkey("),
    mainSrc.indexOf("function dismissFromScreen("),
  );
  assert.doesNotMatch(summonBlock, /micHotkey|toggleMicrophone/);

  const micBlock = mainSrc.slice(
    mainSrc.indexOf("function applyMicHotkey("),
    mainSrc.indexOf("function hideMainWindow("),
  );
  assert.match(micBlock, /globalShortcut\.register\(desired, \(\) => \{\s*toggleMicrophoneFromHotkey\(\);/);
  assert.match(micBlock, /setVoiceMicHotkeyStatus\(registered, finalError\)/);
  assert.doesNotMatch(micBlock, /summonSkyfallFromHotkey|startListening|stopListening/);

  const toggleBlock = mainSrc.slice(
    mainSrc.indexOf("function toggleMicrophoneFromHotkey("),
    mainSrc.indexOf("function applyMicHotkey("),
  );
  assert.match(toggleBlock, /host\?\.toggleMicrophone\("hotkey"\)/);

  const emitBlock = mainSrc.slice(
    mainSrc.indexOf("function emitToRenderer("),
    mainSrc.indexOf("function openSettingsInMain("),
  );
  assert.match(emitBlock, /applyVoiceHotkey\(state\)/);
  assert.match(emitBlock, /applyMicHotkey\(state\)/);
});
