import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_VOICE_AUDIO_SETTINGS,
  VoiceAudioEngine,
  encodeWavBase64,
  type VoiceAudioCallbacks,
  type VoiceAudioSettings,
} from "../src/desktop/renderer/audio.ts";

function decodeBase64(value: string): Buffer {
  return Buffer.from(value, "base64");
}

function parseWav(base64: string): {
  buffer: Buffer;
  channels: number;
  sampleRate: number;
  bits: number;
  dataSize: number;
  samples: Int16Array;
} {
  const buffer = decodeBase64(base64);
  assert.equal(buffer.toString("ascii", 0, 4), "RIFF");
  assert.equal(buffer.toString("ascii", 8, 12), "WAVE");
  assert.equal(buffer.toString("ascii", 12, 16), "fmt ");
  assert.equal(buffer.readUInt32LE(16), 16);
  assert.equal(buffer.readUInt16LE(20), 1);
  const channels = buffer.readUInt16LE(22);
  const sampleRate = buffer.readUInt32LE(24);
  const bits = buffer.readUInt16LE(34);
  assert.equal(buffer.toString("ascii", 36, 40), "data");
  const dataSize = buffer.readUInt32LE(40);
  assert.equal(buffer.readUInt32LE(4), 36 + dataSize);
  assert.equal(buffer.readUInt32LE(28), sampleRate * channels * (bits / 8));
  assert.equal(buffer.readUInt16LE(32), channels * (bits / 8));
  const samples = new Int16Array(
    buffer.buffer.slice(buffer.byteOffset + 44, buffer.byteOffset + 44 + dataSize),
  );
  return { buffer, channels, sampleRate, bits, dataSize, samples };
}

test("audio: encodeWavBase64 writes a 16 kHz mono PCM16 WAV header and clamps samples", () => {
  assert.equal(encodeWavBase64([], 48000), "");
  assert.equal(encodeWavBase64([new Float32Array(0)], 48000), "");

  const wav = encodeWavBase64([new Float32Array([0, 0.5, -0.5, 2, -2])], 16000);
  const parsed = parseWav(wav);
  assert.equal(parsed.channels, 1);
  assert.equal(parsed.sampleRate, 16000);
  assert.equal(parsed.bits, 16);
  assert.equal(parsed.buffer.length, 44 + 5 * 2);
  assert.deepEqual(Array.from(parsed.samples), [0, 16384, -16384, 32767, -32768]);

  // 48 kHz input is downsampled 3:1 to 16 kHz.
  const loud = new Float32Array(4800).fill(0.25);
  const quiet = new Float32Array(4800).fill(-0.25);
  const down = parseWav(encodeWavBase64([loud, quiet], 48000));
  assert.equal(down.samples.length, 3200);
  assert.equal(down.samples[0], Math.round(0.25 * 0x7fff));
  assert.equal(down.samples[down.samples.length - 1], Math.round(-0.25 * 0x8000));

  // Invalid input rates fall back to the 3:1 ratio instead of dividing by zero.
  const fallback = parseWav(encodeWavBase64([new Float32Array(30).fill(0.1)], 0));
  assert.equal(fallback.samples.length, 10);
});

interface FakeProcessor {
  onaudioprocess: ((event: { inputBuffer: { getChannelData: (channel: number) => Float32Array } }) => void) | null;
  connect: () => void;
  disconnect: () => void;
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate = 48000;
  state = "running";
  currentTime = 0;
  destination = {};
  processors: FakeProcessor[] = [];
  closed = false;
  constructor() {
    FakeAudioContext.instances.push(this);
  }
  async resume(): Promise<void> {
    this.state = "running";
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  createScriptProcessor() {
    const processor: FakeProcessor = {
      onaudioprocess: null,
      connect() {},
      disconnect() {},
    };
    this.processors.push(processor);
    return processor;
  }
  createGain() {
    return { gain: { value: 0 }, connect() {}, disconnect() {} };
  }
}

interface FakeTrack {
  stopped: boolean;
  stop: () => void;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  emit: (type: string) => void;
}

function fakeStream(): { stream: MediaStream; track: FakeTrack } {
  const listeners = new Map<string, Set<() => void>>();
  const track: FakeTrack = {
    stopped: false,
    stop() {
      track.stopped = true;
    },
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    emit(type) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener();
    },
  };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

function installBrowserFakes(
  getUserMedia: (constraints: unknown) => Promise<MediaStream>,
): () => void {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "window", {
    value: { AudioContext: FakeAudioContext },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: { mediaDevices: { getUserMedia } },
    configurable: true,
    writable: true,
  });
  return () => {
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    else delete (globalThis as { window?: unknown }).window;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  };
}

function makeRecorder(): {
  callbacks: VoiceAudioCallbacks;
  events: string[];
  levels: Array<{ rms: number; peak: number; speaking: boolean }>;
  partials: Array<{ wav: string; durationMs: number }>;
  utterances: Array<{ wav: string; durationMs: number; reason: string }>;
  errors: Array<{ code: string; message: string }>;
} {
  const events: string[] = [];
  const levels: Array<{ rms: number; peak: number; speaking: boolean }> = [];
  const partials: Array<{ wav: string; durationMs: number }> = [];
  const utterances: Array<{ wav: string; durationMs: number; reason: string }> = [];
  const errors: Array<{ code: string; message: string }> = [];
  const callbacks: VoiceAudioCallbacks = {
    onLevel(level) {
      levels.push(level);
    },
    onSpeechStart() {
      events.push("speech_start");
    },
    onPartial(wav, durationMs) {
      partials.push({ wav, durationMs });
    },
    onUtterance(wav, durationMs, reason) {
      utterances.push({ wav, durationMs, reason });
    },
    onError(code, message) {
      errors.push({ code, message });
    },
    onStopped() {
      events.push("stopped");
    },
  };
  return { callbacks, events, levels, partials, utterances, errors };
}

const TEST_SETTINGS: VoiceAudioSettings = {
  ...DEFAULT_VOICE_AUDIO_SETTINGS,
  effects: false,
  silenceMs: 80,
  minSpeechMs: 50,
  partials: false,
};

function feedChunk(engineContext: FakeAudioContext, amplitude: number): void {
  const processor = engineContext.processors.at(-1);
  assert.ok(processor?.onaudioprocess, "audio processor callback is installed");
  // Alternate polarity so the test signal is AC and survives the VAD high-pass
  // filter the same way a real voice signal does.
  const chunk = new Float32Array(2048);
  for (let i = 0; i < chunk.length; i++) chunk[i] = i % 2 === 0 ? amplitude : -amplitude;
  processor.onaudioprocess({ inputBuffer: { getChannelData: () => chunk } });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("audio: getUserMedia failures map to distinct mic error codes", async () => {
  const cases: Array<[Error, string]> = [
    [new DOMException("denied", "NotAllowedError"), "mic_denied"],
    [new DOMException("missing", "NotFoundError"), "mic_not_found"],
    [new DOMException("busy", "NotReadableError"), "mic_busy"],
    [new Error("boom"), "mic_failed"],
  ];
  for (const [error, expectedCode] of cases) {
    const restore = installBrowserFakes(async () => {
      throw error;
    });
    try {
      const recorder = makeRecorder();
      const engine = new VoiceAudioEngine(recorder.callbacks);
      await assert.rejects(
        engine.start(TEST_SETTINGS),
        (thrown: unknown) => (thrown as { code?: string }).code === expectedCode,
      );
      assert.equal(engine.isActive, false);
      assert.equal(engine.isSpeaking, false);
    } finally {
      restore();
    }
  }
});

test("audio: stop() supersedes an in-flight start and releases the late stream", async () => {
  let resolveStream: ((stream: MediaStream) => void) | null = null;
  const { stream, track } = fakeStream();
  const constraints: unknown[] = [];
  const restore = installBrowserFakes((input) => {
    constraints.push(input);
    return new Promise<MediaStream>((resolve) => {
      resolveStream = resolve;
    });
  });
  try {
    const recorder = makeRecorder();
    const engine = new VoiceAudioEngine(recorder.callbacks);
    const pending = engine.start({ ...TEST_SETTINGS, bargeIn: false, silenceMs: 900 });
    await wait(5);
    assert.deepEqual(constraints, [
      {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          voiceIsolation: true,
          channelCount: 1,
        },
        video: false,
      },
    ]);
    engine.stop();
    assert.ok(resolveStream);
    resolveStream(stream);
    await assert.rejects(
      pending,
      (thrown: unknown) => (thrown as { code?: string }).code === "mic_stopped",
    );
    assert.equal(track.stopped, true);
    assert.equal(engine.isActive, false);
    assert.equal(eventsStopped(recorder.events), false);
  } finally {
    restore();
  }
});

function eventsStopped(events: string[]): boolean {
  return events.includes("stopped");
}

test("audio: live capture detects speech, emits levels, partials and a silence utterance", async () => {
  const { stream, track } = fakeStream();
  const restore = installBrowserFakes(async () => stream);
  try {
    FakeAudioContext.instances = [];
    const recorder = makeRecorder();
    const engine = new VoiceAudioEngine(recorder.callbacks);
    const settings: VoiceAudioSettings = {
      ...TEST_SETTINGS,
      partials: true,
      partialIntervalMs: 10,
      silenceMs: 80,
    };
    await engine.start(settings);
    assert.equal(engine.isActive, true);
    const ctx = FakeAudioContext.instances.at(-1);
    assert.ok(ctx);
    assert.equal(ctx.sampleRate, 48000);

    // Ambient noise below the threshold keeps the VAD idle.
    feedChunk(ctx, 0.0005);
    feedChunk(ctx, 0.0005);
    assert.equal(engine.isSpeaking, false);
    assert.deepEqual(recorder.events, []);

    // Speech must persist across three consecutive 21 ms chunks so a click,
    // door or cough cannot open a recording.
    feedChunk(ctx, 0.03);
    assert.equal(engine.isSpeaking, false);
    feedChunk(ctx, 0.03);
    assert.equal(engine.isSpeaking, false);
    assert.deepEqual(recorder.events, []);
    feedChunk(ctx, 0.03);
    assert.equal(engine.isSpeaking, true);
    assert.deepEqual(recorder.events, ["speech_start"]);

    // Level reports are throttled; waiting past the interval produces one.
    const levelsBefore = recorder.levels.length;
    await wait(55);
    feedChunk(ctx, 0.06);
    assert.ok(recorder.levels.length > levelsBefore);
    const lastLevel = recorder.levels.at(-1);
    assert.ok(lastLevel && lastLevel.speaking === true && lastLevel.rms > 0.05 && lastLevel.peak > 0.05);

    // After 420 ms a partial caption is encoded from the utterance tail.
    await wait(430);
    feedChunk(ctx, 0.06);
    assert.equal(recorder.partials.length, 1);
    const partial = recorder.partials[0]!;
    assert.ok(partial.durationMs >= 420);
    const partialWav = parseWav(partial.wav);
    assert.equal(partialWav.sampleRate, 16000);
    assert.equal(partialWav.channels, 1);
    assert.ok(partialWav.samples.length > 0);

    // Silence past silenceMs finalizes the utterance with silence reason.
    await wait(90);
    feedChunk(ctx, 0.0004);
    assert.equal(engine.isSpeaking, false);
    assert.equal(recorder.utterances.length, 1);
    const utterance = recorder.utterances[0]!;
    assert.equal(utterance.reason, "silence");
    assert.ok(utterance.durationMs >= 500);
    const finalWav = parseWav(utterance.wav);
    assert.equal(finalWav.sampleRate, 16000);
    assert.ok(finalWav.samples.length > partialWav.samples.length);
    // Utterance WAV stays under the host's 4 MB base64/IPC budget.
    assert.ok(Buffer.byteLength(utterance.wav, "base64") < 4 * 1024 * 1024);

    // Very short blips below minSpeechMs are discarded.
    engine.updateSettings({ ...settings, minSpeechMs: 600 });
    feedChunk(ctx, 0.08);
    feedChunk(ctx, 0.08);
    feedChunk(ctx, 0.08);
    assert.equal(engine.isSpeaking, true);
    await wait(85);
    feedChunk(ctx, 0.0004);
    assert.equal(engine.isSpeaking, false);
    assert.equal(recorder.utterances.length, 1);

    // Track ending stops capture and reports it once.
    track.emit("ended");
    assert.equal(engine.isActive, false);
    assert.deepEqual(recorder.events, ["speech_start", "speech_start", "stopped"]);
    assert.equal(track.stopped, true);
    assert.equal(ctx.closed, true);
  } finally {
    restore();
  }
});

test("audio: steady room noise raises the gate instead of triggering commands", async () => {
  const restore = installBrowserFakes(async () => fakeStream().stream);
  try {
    FakeAudioContext.instances = [];
    const recorder = makeRecorder();
    const engine = new VoiceAudioEngine(recorder.callbacks);
    await engine.start({ ...TEST_SETTINGS, silenceMs: 200 });
    const ctx = FakeAudioContext.instances.at(-1)!;

    // Short transients cannot open a recording on their own.
    feedChunk(ctx, 0.08);
    feedChunk(ctx, 0.08);
    assert.equal(engine.isSpeaking, false);
    feedChunk(ctx, 0.002);
    assert.deepEqual(recorder.events, []);

    // Steady background noise is learned as the floor instead of crossing the
    // gate; after ~0.7 s the same moderate level no longer triggers speech.
    for (let i = 0; i < 40; i++) feedChunk(ctx, 0.012);
    assert.equal(engine.isSpeaking, false);
    for (let i = 0; i < 4; i++) feedChunk(ctx, 0.03);
    assert.equal(engine.isSpeaking, false);
    assert.deepEqual(recorder.events, []);

    // Near-field speech clearly above the raised floor still works.
    feedChunk(ctx, 0.08);
    feedChunk(ctx, 0.08);
    feedChunk(ctx, 0.08);
    assert.equal(engine.isSpeaking, true);
    assert.deepEqual(recorder.events, ["speech_start"]);
    engine.stop();
  } finally {
    restore();
  }
});

test("audio: TTS playback suppresses mic triggers unless barge-in needs louder speech", async () => {
  const restore = installBrowserFakes(async () => fakeStream().stream);
  try {
    // bargeIn off: nothing during TTS can trigger speech detection.
    const noBarge = makeRecorder();
    const engineA = new VoiceAudioEngine(noBarge.callbacks);
    await engineA.start({
      ...TEST_SETTINGS,
      bargeIn: false,
      silenceMs: 500,
    });
    const ctxA = FakeAudioContext.instances.at(-1)!;
    engineA.setTtsSpeaking(true);
    assert.equal(ctxA.processors.length, 1);
    feedChunk(ctxA, 0.3);
    feedChunk(ctxA, 0.3);
    feedChunk(ctxA, 0.3);
    assert.equal(engineA.isSpeaking, false);
    assert.deepEqual(noBarge.events, []);
    // After TTS ends the same loud speech is detected.
    engineA.setTtsSpeaking(false);
    feedChunk(ctxA, 0.3);
    feedChunk(ctxA, 0.3);
    assert.equal(engineA.isSpeaking, false);
    feedChunk(ctxA, 0.3);
    assert.equal(engineA.isSpeaking, true);
    assert.deepEqual(noBarge.events, ["speech_start"]);
    // Updating settings while TTS is active resets the VAD cleanly.
    engineA.setTtsSpeaking(true);
    engineA.updateSettings({ ...TEST_SETTINGS, bargeIn: false, silenceMs: 500 });
    engineA.stop();
    assert.equal(engineA.isActive, false);

    // bargeIn on: only clearly louder speech interrupts TTS.
    const barge = makeRecorder();
    const engineB = new VoiceAudioEngine(barge.callbacks);
    await engineB.start({
      ...TEST_SETTINGS,
      bargeIn: true,
      silenceMs: 500,
    });
    const ctxB = FakeAudioContext.instances.at(-1)!;
    engineB.setTtsSpeaking(true);
    for (let i = 0; i < 4; i++) feedChunk(ctxB, 0.02);
    assert.equal(engineB.isSpeaking, false);
    assert.deepEqual(barge.events, []);
    for (let i = 0; i < 3; i++) feedChunk(ctxB, 0.16);
    assert.equal(engineB.isSpeaking, false);
    feedChunk(ctxB, 0.16);
    assert.equal(engineB.isSpeaking, true);
    assert.deepEqual(barge.events, ["speech_start"]);
    engineB.stop();
  } finally {
    restore();
  }
});

test("audio: cloud mic stream is gated while Skyfall speaks and reopens on barge-in or playback end", async () => {
  const { stream } = fakeStream();
  const restore = installBrowserFakes(async () => stream);
  try {
    FakeAudioContext.instances = [];
    const chunks: string[] = [];
    const recorder = makeRecorder();
    recorder.callbacks.onAudioChunk = (pcm) => chunks.push(pcm);
    const engine = new VoiceAudioEngine(recorder.callbacks);
    await engine.start({
      ...TEST_SETTINGS,
      streamAudio: true,
      bargeIn: true,
      silenceMs: 500,
    });
    const ctx = FakeAudioContext.instances.at(-1)!;
    // Quiet idle microphone audio streams normally.
    feedChunk(ctx, 0.001);
    assert.equal(chunks.length, 1);
    assert.equal(engine.isPlaybackActive, false);

    // The instant a reply chunk is scheduled, mic frames stop reaching the cloud
    // even before the host echoes ttsSpeaking back to the renderer.
    engine.setPlaybackActive(true);
    assert.equal(engine.isPlaybackActive, true);
    for (let i = 0; i < 4; i++) feedChunk(ctx, 0.001);
    assert.equal(chunks.length, 1);
    engine.setTtsSpeaking(true);
    for (let i = 0; i < 3; i++) feedChunk(ctx, 0.002);
    assert.equal(chunks.length, 1);

    // Loud sustained user speech triggers the local barge-in VAD; from that
    // moment the utterance streams again so Gemini hears the interruption.
    for (let i = 0; i < 3; i++) feedChunk(ctx, 0.16);
    assert.equal(engine.isSpeaking, false);
    assert.equal(chunks.length, 1);
    feedChunk(ctx, 0.16);
    assert.equal(engine.isSpeaking, true);
    assert.equal(recorder.events.at(-1), "speech_start");
    assert.equal(chunks.length, 1);
    feedChunk(ctx, 0.16);
    assert.equal(chunks.length, 2);

    // When playback stops and TTS flag clears, streaming continues mid-utterance.
    engine.setPlaybackActive(false);
    engine.setTtsSpeaking(false);
    feedChunk(ctx, 0.16);
    assert.equal(chunks.length, 3);
    engine.stop();
    assert.equal(engine.isPlaybackActive, false);

    // bargeIn off: the gate never lifts during playback, so the server cannot
    // be interrupted by echo or PC audio; streaming resumes only after playback.
    const chunksOff: string[] = [];
    const quietRecorder = makeRecorder();
    quietRecorder.callbacks.onAudioChunk = (pcm) => chunksOff.push(pcm);
    const quiet = new VoiceAudioEngine(quietRecorder.callbacks);
    await quiet.start({
      ...TEST_SETTINGS,
      streamAudio: true,
      bargeIn: false,
      silenceMs: 500,
    });
    const quietCtx = FakeAudioContext.instances.at(-1)!;
    quiet.setPlaybackActive(true);
    quiet.setTtsSpeaking(true);
    for (let i = 0; i < 4; i++) feedChunk(quietCtx, 0.6);
    assert.equal(chunksOff.length, 0);
    assert.equal(quiet.isSpeaking, false);
    quiet.setPlaybackActive(false);
    quiet.setTtsSpeaking(false);
    feedChunk(quietCtx, 0.02);
    assert.equal(chunksOff.length, 1);
    quiet.stop();
  } finally {
    restore();
  }
});

test("audio: setMuted keeps the mic graph alive and drops all outgoing audio until unmuted", async () => {
  const { stream, track } = fakeStream();
  const restore = installBrowserFakes(async () => stream);
  try {
    FakeAudioContext.instances = [];
    const recorder = makeRecorder();
    const audioChunks: string[] = [];
    recorder.callbacks.onAudioChunk = (chunk) => audioChunks.push(chunk);
    const engine = new VoiceAudioEngine(recorder.callbacks);
    await engine.start({
      ...TEST_SETTINGS,
      streamAudio: true,
      partials: true,
      partialIntervalMs: 10,
    });
    const ctx = FakeAudioContext.instances.at(-1);
    assert.ok(ctx);
    feedChunk(ctx, 0.3);
    feedChunk(ctx, 0.3);
    assert.equal(engine.isSpeaking, false);
    feedChunk(ctx, 0.3);
    assert.equal(audioChunks.length, 3);
    assert.equal(engine.isSpeaking, true);
    assert.deepEqual(recorder.events, ["speech_start"]);

    engine.setMuted(true);
    assert.equal(engine.isMuted, true);
    assert.equal(engine.isActive, true);
    assert.equal(track.stopped, false);
    assert.equal(engine.isSpeaking, false);
    const chunksAtMute = audioChunks.length;
    const levelsAtMute = recorder.levels.length;
    const eventsAtMute = recorder.events.length;
    for (let i = 0; i < 6; i++) feedChunk(ctx, 0.3);
    await wait(35);
    feedChunk(ctx, 0.3);
    assert.equal(audioChunks.length, chunksAtMute);
    assert.equal(recorder.levels.length, levelsAtMute);
    assert.equal(engine.isSpeaking, false);
    assert.equal(recorder.events.length, eventsAtMute);
    assert.equal(recorder.partials.length, 0);
    assert.equal(recorder.utterances.length, 0);

    engine.setMuted(false);
    assert.equal(engine.isMuted, false);
    feedChunk(ctx, 0.3);
    feedChunk(ctx, 0.3);
    assert.equal(audioChunks.length, chunksAtMute + 2);
    assert.equal(recorder.levels.length, levelsAtMute + 1);
    assert.equal(engine.isSpeaking, false);
    feedChunk(ctx, 0.3);
    assert.equal(audioChunks.length, chunksAtMute + 3);
    assert.equal(engine.isSpeaking, true);
    assert.equal(recorder.events.length, eventsAtMute + 1);
    assert.equal(recorder.events.at(-1), "speech_start");
    const before = recorder.levels.length;
    await wait(45);
    feedChunk(ctx, 0.3);
    assert.ok(recorder.levels.length > before);
    assert.equal(audioChunks.length, chunksAtMute + 4);

    engine.stop();
    assert.equal(engine.isMuted, false);
  } finally {
    restore();
  }
});
