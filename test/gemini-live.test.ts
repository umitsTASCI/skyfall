import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GEMINI_DESKTOP_TOOL,
  GEMINI_LIVE_OUTPUT_MIME,
  GeminiLiveClient,
  GeminiLiveError,
  buildGeminiAudioMessage,
  buildGeminiImageMessage,
  buildGeminiLiveSystemInstruction,
  buildGeminiLiveUrl,
  buildGeminiSetupMessage,
  buildGeminiTextMessage,
  buildGeminiToolResponseMessage,
  parseGeminiLiveEvent,
  parseGeminiSteps,
  type GeminiLiveIncoming,
  type GeminiLiveSocket,
} from "../src/voice/gemini-live.ts";
import { runGeminiActions, type GeminiActionRecord } from "../src/voice/gemini-actions.ts";
import { SafetyGate } from "../src/core/safety.ts";
import type { ActionExecutor } from "../src/core/executor.ts";
import type { Action, Point } from "../src/protocol/actions.ts";
import { FileMemoryStore } from "../src/memory/store.ts";
import {
  AgentHost,
  type ProviderFactoryInput,
  type VoiceCaptureController,
  type WhisperLike,
} from "../src/desktop/host.ts";
import type {
  AgentEventView,
  HostChannel,
  LiveAudioEvent,
  VoiceCaptureSettings,
} from "../src/desktop/bridge.ts";
import type { PlannerProvider } from "../src/providers/types.ts";
import type { HelperInput, NativeHelperClient } from "../src/native/helper-client.ts";
import type { TtsEngine } from "../src/voice/tts.ts";

/* ---------- Fakes ---------- */

function testConfigPath(): string {
  const dir = join(tmpdir(), "opencode", "skyfall-tests", randomUUID());
  mkdirSync(dir, { recursive: true });
  return join(dir, "config.json");
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class FakeSocket implements GeminiLiveSocket {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  sent: Array<Record<string, any>> = [];
  closed = false;
  closeCode: number | undefined;
  bufferedAmount = 0;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, any>);
  }
  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(raw: unknown): void {
    this.onmessage?.({ data: JSON.stringify(raw) });
  }
  setupComplete(): void {
    this.receive({ setupComplete: {} });
  }
  frames(kind: "setup" | "realtimeInput" | "clientContent" | "toolResponse"): Array<Record<string, any>> {
    return this.sent
      .filter((frame) => kind in frame)
      .map((frame) => frame[kind] as Record<string, any>);
  }
}

interface HostSink {
  emit: (channel: HostChannel, payload: unknown) => void;
  events: AgentEventView[];
  liveAudio: LiveAudioEvent[];
  states: () => number;
}

function hostSink(): HostSink {
  const events: AgentEventView[] = [];
  const liveAudio: LiveAudioEvent[] = [];
  let states = 0;
  return {
    events,
    liveAudio,
    states: () => states,
    emit: (channel, payload) => {
      if (channel === "skyfall:agent-event") events.push(payload as AgentEventView);
      if (channel === "skyfall:live-audio") liveAudio.push(payload as LiveAudioEvent);
      if (channel === "skyfall:state") states++;
    },
  };
}

function fakeCapture(): {
  controller: VoiceCaptureController;
  starts: VoiceCaptureSettings[];
  updates: VoiceCaptureSettings[];
  stops: () => number;
  tts: boolean[];
  mutes: boolean[];
} {
  const starts: VoiceCaptureSettings[] = [];
  const updates: VoiceCaptureSettings[] = [];
  const tts: boolean[] = [];
  const mutes: boolean[] = [];
  let stops = 0;
  const controller: VoiceCaptureController = {
    start(settings) {
      starts.push(settings);
    },
    update(settings) {
      updates.push(settings);
    },
    stop() {
      stops++;
    },
    ttsSpeaking(speaking) {
      tts.push(speaking);
    },
    mute(muted) {
      mutes.push(muted);
    },
  };
  return { controller, starts, updates, tts, mutes, stops: () => stops };
}

function fakeTts(): { engine: TtsEngine; spoken: string[] } {
  const spoken: string[] = [];
  const engine: TtsEngine = {
    backend: "fake-tts",
    async speak(text) {
      spoken.push(text);
      return {
        backend: "fake-tts",
        voice: "Fake Voice",
        elapsedMs: 1,
        skipped: false,
        textLength: text.length,
      };
    },
    stop() {},
    dispose() {},
  };
  return { engine, spoken };
}

function fakeWhisper(options: { installed?: boolean } = {}): {
  service: WhisperLike;
  readyCalls: () => number;
  installCalls: () => number;
} {
  const installed = options.installed !== false;
  let ready = false;
  let readyCalls = 0;
  let installCalls = 0;
  const service: WhisperLike = {
    isInstalled: () => installed,
    status: () => ({
      installed,
      ready,
      phase: ready ? "ready" : "idle",
      percent: 100,
      receivedBytes: 0,
      totalBytes: 100,
      model: "base",
      engine: "whisper.cpp",
    }),
    async install() {
      installCalls++;
    },
    async ensureReady() {
      readyCalls++;
      ready = true;
      return {};
    },
    async transcribe() {
      return { text: "", elapsedMs: 1 };
    },
    async configure() {},
    async stop() {},
    async dispose() {},
  };
  return { service, readyCalls: () => readyCalls, installCalls: () => installCalls };
}

function fakeLegacyStt(): { stt: ReturnType<typeof makeStt>; listenCalls: () => number } {
  let listenCalls = 0;
  const stt = makeStt(() => {
    listenCalls++;
  });
  return { stt, listenCalls: () => listenCalls };
}

function makeStt(onListen: () => void) {
  return {
    backend: "fake-stt",
    async listen() {
      onListen();
      return {
        backend: "fake-stt",
        text: "",
        reason: "no_speech",
        confidence: 0,
        elapsedMs: 1,
      };
    },
    async stop() {},
    dispose() {},
  };
}

function fakeHelper(options: { secure?: boolean; pointerLock?: boolean; pointerLockError?: string } = {}): {
  helper: NativeHelperClient;
  inputs: HelperInput[];
  captureOptions: Array<{ scale?: number; quality?: number }>;
  captureImageCalls: () => number;
  setCaptureImage: (value: "jpeg" | "null" | "throw") => void;
  lockCalls: () => number;
  unlockCalls: () => number;
  lockEvents: () => string[];
  audio: {
    volume: number;
    saved: number;
    muted: boolean;
    ducked: boolean;
    peak: number;
    available: boolean;
    duckCalls: Array<{ factor: number; fadeMs: number }>;
    restoreCalls: number[];
    statusCalls: number;
  };
} {
  const inputs: HelperInput[] = [];
  const captureOptions: Array<{ scale?: number; quality?: number }> = [];
  let captureMode: "jpeg" | "null" | "throw" = "jpeg";
  let lockCalls = 0;
  let unlockCalls = 0;
  const lockEvents: string[] = [];
  let started = false;
  const audio = {
    volume: 0.8,
    saved: 0.8,
    muted: false,
    ducked: false,
    peak: 0,
    available: true,
    duckCalls: [] as Array<{ factor: number; fadeMs: number }>,
    restoreCalls: [] as number[],
    statusCalls: 0,
  };
  const helper = {
    async audioStatus() {
      audio.statusCalls++;
      return {
        available: audio.available,
        volume: audio.volume,
        muted: audio.muted,
        ducked: audio.ducked,
        peak: audio.peak,
      };
    },
    async duckAudio(factor: number, fadeMs: number) {
      audio.duckCalls.push({ factor, fadeMs });
      if (!audio.available || audio.muted) {
        return {
          ducked: audio.ducked,
          before: audio.saved,
          target: audio.volume,
          volume: audio.volume,
          reason: audio.muted ? "muted" : "unavailable",
        };
      }
      if (!audio.ducked) {
        audio.saved = audio.volume;
        audio.ducked = true;
      }
      audio.volume = audio.saved * factor;
      return {
        ducked: true,
        before: audio.saved,
        target: audio.volume,
        volume: audio.volume,
        reason: "",
      };
    },
    async restoreAudio(fadeMs: number) {
      audio.restoreCalls.push(fadeMs);
      if (!audio.ducked) {
        return { restored: false, ducked: false, volume: audio.volume, reason: "" };
      }
      audio.ducked = false;
      audio.volume = audio.saved;
      return { restored: true, ducked: false, volume: audio.volume, reason: "" };
    },
    get running() {
      return started;
    },
    onEvent: () => () => {},
    async start() {
      started = true;
      return { pong: true, pid: 4242, version: "test", dryRun: false, hookActive: true, armed: true };
    },
    async arm() {},
    stop() {},
    input: async (action: HelperInput) => {
      inputs.push(action);
    },
    async probeSecureField() {
      return {
        secure: options.secure === true,
        method: "win32",
        className: options.secure === true ? "Edit" : "",
        hwnd: "0x1",
      };
    },
    async captureImage(opts: { scale?: number; quality?: number } = {}) {
      captureOptions.push(opts);
      if (captureMode === "null") return null;
      if (captureMode === "throw") throw new Error("capture failed");
      return {
        mimeType: "image/jpeg" as const,
        dataBase64: "ZmFrZS1mcmFtZQ==",
        width: Math.round(1920 * (opts.scale ?? 0.5)),
        height: Math.round(1080 * (opts.scale ?? 0.5)),
        backend: "gdi",
        fresh: true,
      };
    },
    async pointerReleaseAll() {},
    ...(options.pointerLock
      ? {
          async pointerLock() {
            lockCalls++;
            if (options.pointerLockError) {
              lockEvents.push("lock-failed");
              throw Object.assign(new Error("pointer lock failed"), {
                code: options.pointerLockError,
              });
            }
            lockEvents.push("lock");
            return { locked: true, dryRun: false, mouseHookActive: true };
          },
          async pointerUnlock() {
            unlockCalls++;
            lockEvents.push("unlock");
            return { locked: false, dryRun: false, mouseHookActive: true };
          },
        }
      : {}),
  } as unknown as NativeHelperClient;
  return {
    helper,
    inputs,
    captureOptions,
    captureImageCalls: () => captureOptions.length,
    setCaptureImage: (value) => {
      captureMode = value;
    },
    lockCalls: () => lockCalls,
    unlockCalls: () => unlockCalls,
    lockEvents: () => lockEvents,
    audio,
  };
}

function scriptedFactory(text: string): (input: ProviderFactoryInput) => PlannerProvider {
  return (input: ProviderFactoryInput): PlannerProvider => ({
    id: input.id,
    model: input.profile.model,
    supportsVision: input.profile.vision,
    async *stream() {
      yield text;
    },
  });
}

function configureGeminiHost(
  host: AgentHost,
  options: {
    voice?: Record<string, unknown>;
    privacy?: Record<string, unknown>;
    agent?: Record<string, unknown>;
    safety?: Record<string, unknown>;
  } = {},
): void {
  const updated = host.updateConfig({
    providers: { active: "ollama", profiles: { ollama: { model: "test-model", vision: false } } },
    agent: { mode: "dry_run", reflexEnabled: false, ...options.agent },
    voice: {
      pushToTalk: true,
      wakeWord: "skyfall",
      liveMode: true,
      stt: "local_whisper",
      bargeIn: true,
      effects: true,
      livePartials: true,
      liveBackend: "gemini",
      geminiModel: "gemini-4-live",
      geminiVoice: "Kore",
      speakReplies: true,
      ...options.voice,
    },
    privacy: {
      localOnly: false,
      shareAudioWithCloud: true,
      shareFramesWithCloud: false,
      providerConsent: { google: true },
      ...options.privacy,
    },
    ...(options.safety ? { safety: options.safety } : {}),
  });
  assert.equal(updated.ok, true, updated.ok ? undefined : updated.errors.join(", "));
}

async function startGeminiSession(
  host: AgentHost,
  sockets: FakeSocket[],
  capture: ReturnType<typeof fakeCapture>,
): Promise<{ socket: FakeSocket; setup: Record<string, any> }> {
  assert.deepEqual(host.startListening("button"), { ok: true });
  await waitFor(() => sockets.length === 1);
  const socket = sockets[0]!;
  socket.open();
  await waitFor(() => socket.frames("setup").length === 1);
  const setup = socket.frames("setup")[0]!;
  socket.setupComplete();
  await waitFor(() => capture.starts.length === 1);
  host.handleVoiceCaptureEvent({ type: "started" });
  await waitFor(() => host.getState().voice.live.phase === "listening");
  return { socket, setup };
}

/* ---------- Pure wire builders and parsers ---------- */

test("gemini wire: URL, setup message, audio/image/text and tool responses", () => {
  assert.equal(
    buildGeminiLiveUrl("k e/y", "wss://example.test/ws"),
    "wss://example.test/ws?key=k%20e%2Fy",
  );

  const setup = buildGeminiSetupMessage({
    model: "gemini-4-live",
    voice: "Puck",
    systemInstruction: "sys",
    tool: GEMINI_DESKTOP_TOOL,
    resumptionHandle: "handle-1",
    silenceDurationMs: 99999,
  });
  const inner = setup.setup as Record<string, any>;
  assert.equal(inner.model, "models/gemini-4-live");
  assert.deepEqual(inner.generationConfig.responseModalities, ["AUDIO"]);
  assert.equal(
    inner.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,
    "Puck",
  );
  assert.deepEqual(inner.systemInstruction, { parts: [{ text: "sys" }] });
  assert.deepEqual(inner.inputAudioTranscription, {});
  assert.deepEqual(inner.outputAudioTranscription, {});
  assert.deepEqual(inner.realtimeInputConfig.automaticActivityDetection, {
    silenceDurationMs: 2000,
  });
  assert.deepEqual(inner.contextWindowCompression, { slidingWindow: {} });
  assert.deepEqual(inner.sessionResumption, { handle: "handle-1" });
  const decl = inner.tools[0].functionDeclarations[0];
  assert.equal(decl.name, "desktop");
  assert.equal(decl.behavior, "NON_BLOCKING");
  assert.equal(decl.parametersJsonSchema, GEMINI_DESKTOP_TOOL.parameters);

  const minimal = buildGeminiSetupMessage({
    model: "models/custom",
    voice: "   ",
    systemInstruction: "s",
    tool: GEMINI_DESKTOP_TOOL,
    silenceDurationMs: 10,
  });
  const minimalInner = minimal.setup as Record<string, any>;
  assert.equal(minimalInner.model, "models/custom");
  assert.equal(minimalInner.generationConfig.speechConfig, undefined);
  assert.equal(minimalInner.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 100);
  assert.deepEqual(minimalInner.sessionResumption, {});

  const emptyModel = buildGeminiSetupMessage({
    model: "  ",
    systemInstruction: "s",
    tool: GEMINI_DESKTOP_TOOL,
  });
  assert.equal((emptyModel.setup as Record<string, any>).model, "models/gemini-4-live");

  assert.deepEqual(buildGeminiAudioMessage("QUJDRA=="), {
    realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "QUJDRA==" } },
  });
  assert.deepEqual(buildGeminiImageMessage("ZmFrZS1mcmFtZQ=="), {
    realtimeInput: { video: { mimeType: "image/jpeg", data: "ZmFrZS1mcmFtZQ==" } },
  });
  assert.deepEqual(buildGeminiTextMessage("merhaba"), {
    clientContent: { turns: [{ role: "user", parts: [{ text: "merhaba" }] }], turnComplete: true },
  });
  assert.deepEqual(buildGeminiTextMessage("bak", "ZmFrZS1mcmFtZQ=="), {
    clientContent: {
      turns: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: "image/jpeg", data: "ZmFrZS1mcmFtZQ==" } },
            { text: "bak" },
          ],
        },
      ],
      turnComplete: true,
    },
  });

  const responses = [
    { id: "c1", name: "", output: "" },
    { id: "c2", name: "desktop", output: "tamam" },
  ];
  const withImage = buildGeminiToolResponseMessage(responses, "ZmFrZS1mcmFtZQ==", false);
  const list = withImage.toolResponse.functionResponses as Array<Record<string, any>>;
  assert.equal(list[0]?.name, "desktop");
  assert.deepEqual(list[0]?.response, { output: "Executed" });
  assert.equal(list[0]?.parts, undefined);
  assert.deepEqual(list[0]?.scheduling, undefined);
  assert.deepEqual(list[1]?.response, { output: "tamam" });
  assert.deepEqual(list[1]?.parts, [
    { inlineData: { mimeType: "image/jpeg", data: "ZmFrZS1mcmFtZQ==" } },
  ]);
  assert.equal(list[1]?.scheduling, undefined);

  const silent = buildGeminiToolResponseMessage(responses, "ZmFrZS1mcmFtZQ==", true);
  const silentList = silent.toolResponse.functionResponses as Array<Record<string, any>>;
  for (const item of silentList) {
    assert.equal(item.scheduling, "SILENT");
    assert.equal(item.parts, undefined);
  }
  const noImage = buildGeminiToolResponseMessage(responses, null, false);
  assert.equal(
    (noImage.toolResponse.functionResponses as Array<Record<string, any>>)[1]?.parts,
    undefined,
  );
});

test("gemini parser: tool steps normalize aliases, skip meta actions and reject bad input", () => {
  const actions = parseGeminiSteps(
    {
      steps: [
        { action: "look" },
        { action: "click", target: { x: 120, y: 340 }, id: "b1" },
        { action: "double_click", x: 10, y: 20 },
        { action: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } },
        { action: "scroll", direction: "down", amount: 3, target: "500,600" },
        { action: "scroll", direction: "up", amount: 2 },
        { action: "type", text: "hello" },
        { action: "press", text: "enter" },
        { action: "hotkey", text: "ctrl+c" },
        { action: "launch_app", app: "notepad" },
        { action: "open", text: "https://example.com" },
        { action: "window", id: "w1", op: "maximize" },
        { action: "wait", ms: 100 },
        { action: "say", text: "x" },
        { action: "done", message: "ok" },
        { action: "move", x: 5, y: 6 },
      ],
    },
    20,
  );
  assert.deepEqual(actions, [
    { action: "click", target: { x: 120, y: 340 } },
    { action: "double_click", target: { x: 10, y: 20 } },
    { action: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } },
    { action: "scroll", direction: "down", amount: 3, at: { x: 500, y: 600 } },
    { action: "scroll", direction: "up", amount: 2 },
    { action: "type", text: "hello" },
    { action: "press", key: "enter" },
    { action: "hotkey", keys: ["ctrl", "c"] },
    { action: "launch_app", name: "notepad" },
    { action: "open", target: "https://example.com" },
    { action: "window", op: "maximize", id: "w1" },
    { action: "wait", ms: 100 },
    { action: "move", x: 5, y: 6 },
  ]);

  const rejects = (args: unknown, pattern: RegExp): void => {
    assert.throws(
      () => parseGeminiSteps(args),
      (error: unknown) =>
        error instanceof GeminiLiveError &&
        error.code === "invalid_tool_call" &&
        pattern.test(error.message),
    );
  };
  rejects({ steps: [] }, /steps dizisi gerekli/);
  rejects({ steps: "x" }, /steps dizisi gerekli/);
  rejects(
    { steps: Array.from({ length: 9 }, () => ({ action: "wait", ms: 1 })) },
    /en fazla 8 adım/,
  );
  rejects({ steps: [{}] }, /action alanı gerekli/);
  rejects({ steps: [{ action: "click" }] }, /Geçersiz adım \(click\)/);
  rejects({ steps: [{ action: "click", x: 5000, y: 20 }] }, /between 0 and 1000/);
  rejects({ steps: [{ action: "drag", x: 5, y: 6 }] }, /Geçersiz adım \(drag\)/);
  rejects({ steps: [{ action: "drag", x: 5, y: 6, to: { x: 9, y: 10 } }] }, /Geçersiz adım \(drag\)/);
  rejects({ steps: [{ action: "move", x: "a", y: 2 }] }, /Geçersiz adım \(move\)/);
  // Model-safe errors never contain raw object dumps.
  try {
    parseGeminiSteps({ steps: [{ action: "click", x: 2000, y: 20 }] });
  } catch (error) {
    assert.ok(error instanceof Error);
    assert.ok(!error.message.includes("{"));
  }
});

test("gemini parser: server events decode transcription, audio, tools, resumption and interruptions", () => {
  const parsed = parseGeminiLiveEvent({
    serverContent: {
      inputTranscription: { text: "merhaba" },
      outputTranscription: { text: "selam" },
      interrupted: true,
      turnComplete: true,
      modelTurn: {
        parts: [
          { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } },
          { inlineData: { mimeType: "audio/pcm;rate=24000", data: "A" } },
          { inlineData: { mimeType: "image/png", data: "BBBB" } },
          { text: "gizli", thought: true },
          { text: "görünür" },
        ],
      },
    },
    toolCall: {
      functionCalls: [
        { id: "c1", name: "desktop", args: '{"steps":[{"action":"wait","ms":10}]}' },
        { id: "c2", args: { steps: [] } },
        { name: "noid" },
        { id: "c3", name: "desktop", args: "{broken" },
      ],
    },
    toolCallCancellation: { ids: ["c1", 5, ""] },
    sessionResumptionUpdate: { resumable: true, newHandle: "h-1" },
    voiceActivity: { type: "ACTIVITY_START" },
    goAway: { timeLeft: "10s" },
  });
  assert.deepEqual(parsed.audio, ["AAAA"]);
  assert.equal(parsed.inputTranscript, "merhaba");
  assert.equal(parsed.outputTranscript, "selam");
  assert.equal(parsed.visibleText, "görünür");
  assert.equal(parsed.speechStarted, true);
  assert.equal(parsed.speechEnded, false);
  assert.equal(parsed.interrupted, true);
  assert.deepEqual(parsed.cancelledIds, ["c1"]);
  assert.deepEqual(parsed.toolCalls, [
    { id: "c1", name: "desktop", args: { steps: [{ action: "wait", ms: 10 }] } },
    { id: "c2", name: "desktop", args: { steps: [] } },
    { id: "c3", name: "desktop", args: "{broken" },
  ]);
  assert.equal(parsed.turnComplete, true);
  assert.equal(parsed.goAway, true);
  assert.equal(parsed.error, false);
  assert.deepEqual(parsed.resumption, { resumable: true, newHandle: "h-1" });

  const inProgress = parseGeminiLiveEvent({
    serverContent: { turnComplete: true, interactionStatus: "IN_PROGRESS" },
    voiceActivity: { type: "ACTIVITY_END" },
  });
  assert.equal(inProgress.turnComplete, false);
  assert.equal(inProgress.speechEnded, true);
  assert.equal(inProgress.speechStarted, false);

  const notResumable = parseGeminiLiveEvent({
    sessionResumptionUpdate: { resumable: false, newHandle: "" },
  });
  assert.deepEqual(notResumable.resumption, { resumable: false });

  assert.equal(parseGeminiLiveEvent({ error: { code: 401 } }).error, true);
  const empty = parseGeminiLiveEvent(null);
  assert.deepEqual(empty.audio, []);
  assert.deepEqual(empty.toolCalls, []);
  assert.equal(empty.turnComplete, false);

  // A toolCall-only event without serverContent stays quiet on turnComplete.
  const toolOnly = parseGeminiLiveEvent({
    toolCall: { functionCalls: [{ id: "x", name: "desktop", args: {} }] },
  });
  assert.equal(toolOnly.turnComplete, false);
  assert.equal(toolOnly.toolCalls.length, 1);
  assert.deepEqual(toolOnly.toolCalls[0]?.args, {});
});

test("gemini prompt: system instruction embeds facts, preferences and recent session", () => {
  const plain = buildGeminiLiveSystemInstruction({ platform: "win32" });
  assert.match(plain, /Skyfall/);
  assert.match(plain, /Windows computer/);
  assert.doesNotMatch(plain, /Known facts/);
  assert.doesNotMatch(plain, /Recent conversation/);
  assert.match(plain, /same language as the user's latest request/);
  assert.doesNotMatch(plain, /Turkish by default/);

  const darwin = buildGeminiLiveSystemInstruction({ platform: "darwin" });
  assert.match(darwin, /macOS computer/);
  const linux = buildGeminiLiveSystemInstruction({ platform: "linux" });
  assert.match(linux, /Linux computer/);

  const rich = buildGeminiLiveSystemInstruction({
    platform: "win32",
    facts: ["Kullanıcının adı Ümit", "İzmir'de yaşıyor"],
    preferences: ["kısa cevaplar"],
    session: "Kullanıcı: merhaba\nSkyfall: selam",
  });
  assert.match(rich, /Known facts about the user:\n- Kullanıcının adı Ümit\n- İzmir'de yaşıyor/);
  assert.match(rich, /User preferences \(follow them unless this request overrides them\):\n- kısa cevaplar/);
  assert.match(rich, /Recent conversation:\nKullanıcı: merhaba\nSkyfall: selam/);
});

/* ---------- Gemini action batch ---------- */

test("gemini actions: runs validated actions through safety and approval with dry-run counting", async () => {
  const actions = parseGeminiSteps({
    steps: [
      { action: "click", x: 100, y: 200 },
      { action: "wait", ms: 250 },
      { action: "say", text: "atlandı" },
      { action: "drag", from: { x: 10, y: 20 }, to: { x: 30, y: 40 } },
      { action: "scroll", direction: "down", amount: 2, at: { x: 50, y: 60 } },
      { action: "look" },
      { action: "done", message: "bitti" },
    ],
  });
  assert.equal(actions.length, 4);

  const calls: Array<{ action: Action; target: Point | null; dryRun: boolean }> = [];
  const executor: ActionExecutor = {
    async execute(action, target, context) {
      calls.push({ action, target, dryRun: context.dryRun });
      return { feedback: "tamam" };
    },
  };
  const slept: number[] = [];
  const result = await runGeminiActions(actions, {
    safety: new SafetyGate({}),
    executor,
    task: "test",
    dryRun: false,
    signal: new AbortController().signal,
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.executed, 3);
  assert.deepEqual(slept, [250]);
  assert.equal(result.records.length, 4);
  assert.ok(result.records.every((record: GeminiActionRecord) => record.executed));
  assert.equal(result.records[0]?.target?.x, 100);
  assert.equal(result.records[0]?.target?.y, 200);
  assert.equal(result.records[1]?.action.action, "wait");
  assert.equal(result.records[1]?.target, undefined);
  assert.equal(result.records[2]?.target, undefined);
  assert.equal(result.records[3]?.target?.x, 50);
  assert.match(result.output, /wait 250ms: tamam/);
  assert.match(result.output, /tamam/);
  assert.deepEqual(
    calls.map((call) => call.action.action),
    ["click", "drag", "scroll"],
  );
  // Executor receives pixel-space targets resolved from normalized refs plus dryRun flag.
  assert.deepEqual(calls[0]?.target, { x: 100, y: 200 });
  assert.equal(calls[0]?.dryRun, false);
  assert.equal((calls[1]?.action as { action: "drag"; from: Point; to: Point }).from.x, 10);
  assert.deepEqual(calls[2]?.target, { x: 50, y: 60 });

  // Dry run still records actions as executed but counts zero real executions.
  const dryCalls: Action[] = [];
  const dry = await runGeminiActions(actions, {
    safety: new SafetyGate({}),
    executor: {
      async execute(action) {
        dryCalls.push(action);
      },
    },
    task: "test",
    dryRun: true,
    signal: new AbortController().signal,
    sleep: async () => {},
  });
  assert.equal(dry.status, "completed");
  assert.equal(dry.executed, 0);
  assert.equal(dryCalls.length, 3);
  assert.ok(dry.records.every((record) => record.executed));
  assert.match(dry.output, /deneme modu/);

  // Deny stops the batch at the first denied action.
  const deniedCalls: Action[] = [];
  const denied = await runGeminiActions(
    parseGeminiSteps({
      steps: [
        { action: "click", x: 10, y: 10 },
        { action: "type", text: "gizli" },
        { action: "click", x: 20, y: 20 },
      ],
    }),
    {
      safety: new SafetyGate({ type: "deny" }),
      executor: {
        async execute(action) {
          deniedCalls.push(action);
        },
      },
      task: "test",
      dryRun: false,
      signal: new AbortController().signal,
    },
  );
  assert.equal(denied.status, "blocked");
  assert.equal(denied.executed, 1);
  assert.equal(denied.records.length, 2);
  assert.equal(denied.records[1]?.note, "safety_denied");
  assert.equal(deniedCalls.length, 1);
  assert.match(denied.output, /Engellendi: type güvenlik politikasıyla yasak/);

  // Ask: declined and approved outcomes.
  const askActions = parseGeminiSteps({
    steps: [{ action: "launch_app", app: "notepad" }],
  });
  const approvals: Action[] = [];
  const declined = await runGeminiActions(askActions, {
    safety: new SafetyGate({}),
    executor: {
      async execute() {},
    },
    task: "test",
    dryRun: false,
    signal: new AbortController().signal,
    approve: async (action) => {
      approvals.push(action);
      return false;
    },
  });
  assert.equal(declined.status, "blocked");
  assert.equal(declined.executed, 0);
  assert.equal(declined.records[0]?.note, "approval_declined");
  assert.match(declined.output, /onaylamadı/);
  assert.equal(approvals[0]?.action, "launch_app");

  const approvedCalls: Action[] = [];
  const approved = await runGeminiActions(askActions, {
    safety: new SafetyGate({}),
    executor: {
      async execute(action) {
        approvedCalls.push(action);
      },
    },
    task: "test",
    dryRun: false,
    signal: new AbortController().signal,
    approve: async () => true,
  });
  assert.equal(approved.status, "completed");
  assert.equal(approved.executed, 1);
  assert.equal(approvedCalls.length, 1);

  // Secure field and executor failures.
  const secure = await runGeminiActions(parseGeminiSteps({ steps: [{ action: "type", text: "x" }] }), {
    safety: new SafetyGate({}),
    executor: {
      async execute() {},
    },
    task: "test",
    dryRun: false,
    signal: new AbortController().signal,
    probeSecureField: () => true,
  });
  assert.equal(secure.status, "blocked");
  assert.equal(secure.records[0]?.note, "safety_denied");

  const failed = await runGeminiActions(parseGeminiSteps({ steps: [{ action: "click", x: 5, y: 5 }] }), {
    safety: new SafetyGate({}),
    executor: {
      async execute() {
        throw new Error("boom");
      },
    },
    task: "test",
    dryRun: false,
    signal: new AbortController().signal,
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.executed, 0);
  assert.equal(failed.records[0]?.note, "boom");
  assert.match(failed.output, /Hata: boom/);

  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await runGeminiActions(actions, {
    safety: new SafetyGate({}),
    executor,
    task: "test",
    dryRun: false,
    signal: aborted.signal,
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.executed, 0);
  assert.equal(cancelled.records.length, 0);
});

/* ---------- Gemini Live client ---------- */

test("gemini client: handshake, send guards, binary frames and resumption handle", async () => {
  const sockets: FakeSocket[] = [];
  const events: GeminiLiveIncoming[] = [];
  let ready = 0;
  const client = new GeminiLiveClient({
    apiKey: "AIzaTestKey-123",
    model: "gemini-4-live",
    voice: "Puck",
    systemInstruction: "sys",
    tool: GEMINI_DESKTOP_TOOL,
    socketFactory: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    onReady: () => ready++,
    onMessage: (event) => events.push(event),
  });
  const connecting = client.connect();
  assert.equal(sockets.length, 1);
  const socket = sockets[0]!;
  assert.equal(socket.url, `${buildGeminiLiveUrl("AIzaTestKey-123")}`);
  assert.ok(socket.url.endsWith("?key=AIzaTestKey-123"));
  assert.equal(socket.sent.length, 0);
  assert.equal(client.isReady, false);
  assert.equal(client.sendAudio("QUJDRA=="), false);
  assert.equal(client.sendText("hi"), false);

  socket.open();
  assert.equal(socket.frames("setup").length, 1);
  const setup = socket.frames("setup")[0]!;
  assert.equal(setup.model, "models/gemini-4-live");
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Puck");
  assert.equal(client.isReady, false);

  socket.setupComplete();
  await connecting;
  assert.equal(client.isReady, true);
  assert.equal(ready, 1);
  await client.connect(); // resolves immediately once ready

  assert.equal(client.sendAudio("QUJDRA=="), true);
  assert.deepEqual(socket.frames("realtimeInput")[0], {
    audio: { mimeType: "audio/pcm;rate=16000", data: "QUJDRA==" },
  });
  assert.equal(client.sendAudio("abc"), false);
  assert.equal(client.sendAudio("!!!!"), false);
  assert.equal(client.sendAudio("A".repeat(300000)), false);
  socket.bufferedAmount = 3 * 1024 * 1024;
  assert.equal(client.sendAudio("QUJDRA=="), false);
  socket.bufferedAmount = 0;

  assert.equal(client.sendImage("short"), false);
  assert.equal(client.sendImage("ZmFrZS1mcmFtZQ=="), true);
  assert.deepEqual(socket.frames("realtimeInput")[1], {
    video: { mimeType: "image/jpeg", data: "ZmFrZS1mcmFtZQ==" },
  });

  assert.equal(client.sendText("   "), false);
  assert.equal(client.sendText("merhaba"), true);
  assert.deepEqual(socket.frames("clientContent")[0], {
    turns: [{ role: "user", parts: [{ text: "merhaba" }] }],
    turnComplete: true,
  });
  assert.equal(client.sendText("resimli", "zmFrZS1mcmFtZQ=="), true); // 15 chars? only checks length >= 16
  assert.equal(client.sendText("resimli", "short"), true);
  assert.deepEqual(socket.frames("clientContent")[2], {
    turns: [{ role: "user", parts: [{ text: "resimli" }] }],
    turnComplete: true,
  });

  assert.equal(client.sendToolResponses([]), false);
  assert.equal(client.sendToolResponses([{ id: "", name: "", output: "" }]), false);
  assert.equal(
    client.sendToolResponses([
      { id: "c1", name: "", output: "" },
      { id: "c2", name: "desktop", output: "ok" },
    ]),
    true,
  );
  const responses = socket.frames("toolResponse")[0]!.functionResponses;
  assert.equal(responses.length, 2);
  assert.equal(responses[0].name, "desktop");
  assert.deepEqual(responses[0].response, { output: "Executed" });
  assert.deepEqual(responses[1].response, { output: "ok" });
  assert.equal(client.sendToolResponses([{ id: "c3", name: "desktop", output: "ok" }], "ZmFrZS1mcmFtZQ==", true), true);
  assert.equal(socket.frames("toolResponse")[1]!.functionResponses[0].scheduling, "SILENT");

  // Resumption handle is captured from server events.
  socket.receive({
    sessionResumptionUpdate: { resumable: true, newHandle: "h-9" },
    serverContent: { inputTranscription: { text: "bir" } },
  });
  await waitFor(() => events.length === 1);
  assert.equal(client.resumptionHandleValue, "h-9");
  assert.equal(events[0]?.inputTranscript, "bir");

  // ArrayBuffer and Blob payloads decode the same way.
  const binary = new TextEncoder().encode(
    JSON.stringify({ serverContent: { inputTranscription: { text: "ikili" } } }),
  );
  socket.onmessage?.({ data: binary.buffer });
  await waitFor(() => events.length === 2);
  assert.equal(events[1]?.inputTranscript, "ikili");
  socket.onmessage?.({
    data: new Blob([JSON.stringify({ serverContent: { outputTranscription: { text: "blob" } } })]),
  });
  await waitFor(() => events.length === 3);
  assert.equal(events[2]?.outputTranscript, "blob");

  // Oversized malformed server message closes the client with one error.
  socket.receive({ error: { code: 429, message: "limit AIzaTestKey-123" } });
  await waitFor(() => client.isClosed);
  assert.equal(client.isReady, false);
  assert.equal(client.sendAudio("QUJDRA=="), false);
  await assert.rejects(client.connect(), (error: unknown) => {
    return (
      error instanceof GeminiLiveError &&
      error.code === "gemini_closed" &&
      error.message === "Gemini Live bağlantısı kapalı."
    );
  });
});

test("gemini client: maps server errors to fixed Turkish messages and redacts the key", async () => {
  const KEY = "AIzaSecretKey-ShouldNeverLeak";
  const cases: Array<{ payload: unknown; code: string; message: string }> = [
    {
      payload: { error: { code: 401, message: `bad key ${KEY} url?key=${KEY}` } },
      code: "request_failed",
      message: "Gemini Live API anahtarı geçersiz. Ayarlar → Ses bölümünden anahtarınızı kontrol edin.",
    },
    {
      payload: { error: { status: "PERMISSION_DENIED", message: KEY } },
      code: "request_failed",
      message: "Bu hesabın Gemini Live modeline erişimi yok. API anahtarını ve model adını kontrol edin.",
    },
    {
      payload: { error: { code: 429, message: KEY } },
      code: "request_failed",
      message: "Gemini Live hız sınırına ulaşıldı. Kısa bir süre sonra tekrar deneyin.",
    },
    {
      payload: { error: { code: 503, message: KEY } },
      code: "request_failed",
      message: "Gemini Live hizmeti şu anda kullanılamıyor. Biraz sonra tekrar deneyin.",
    },
    {
      payload: { error: { code: 404, message: KEY } },
      code: "request_failed",
      message: "Gemini Live modeli bulunamadı. Model adını Ayarlar → Ses bölümünden kontrol edin.",
    },
    {
      payload: { error: { code: 418, message: KEY } },
      code: "request_failed",
      message: "Gemini Live isteği başarısız oldu. Model erişimini ve kotayı kontrol edin.",
    },
  ];
  for (const item of cases) {
    const sockets: FakeSocket[] = [];
    const errors: Array<{ message: string; code: string }> = [];
    const client = new GeminiLiveClient({
      apiKey: KEY,
      model: "gemini-4-live",
      systemInstruction: "s",
      tool: GEMINI_DESKTOP_TOOL,
      socketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      onError: (message, code) => errors.push({ message, code }),
    });
    const connecting = client.connect();
    const socket = sockets[0]!;
    socket.open();
    socket.receive(item.payload);
    const outcome = await connecting.then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(outcome instanceof GeminiLiveError);
    assert.equal(outcome.code, item.code);
    assert.equal(outcome.message, item.message);
    assert.ok(!outcome.message.includes(KEY));
    assert.equal(client.isClosed, true);
    assert.equal(socket.closed, true);
    assert.equal(errors.length, 0);

    // After ready, the same server error goes to onError.
    const sockets2: FakeSocket[] = [];
    const errors2: Array<{ message: string; code: string }> = [];
    const client2 = new GeminiLiveClient({
      apiKey: KEY,
      model: "gemini-4-live",
      systemInstruction: "s",
      tool: GEMINI_DESKTOP_TOOL,
      socketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets2.push(socket);
        return socket;
      },
      onError: (message, code) => errors2.push({ message, code }),
    });
    const connecting2 = client2.connect();
    sockets2[0]!.open();
    sockets2[0]!.setupComplete();
    await connecting2;
    sockets2[0]!.receive(item.payload);
    await waitFor(() => errors2.length === 1);
    assert.deepEqual(errors2[0], { message: item.message, code: item.code });
    assert.equal(client2.isClosed, true);
    assert.ok(!errors2[0]!.message.includes(KEY));
  }
});

test("gemini client: socket errors, invalid messages, constructor errors and ready-close handling", async () => {
  const KEY = "AIzaHiddenKey-42";

  // Socket error before ready is mapped from common network codes.
  {
    const sockets: FakeSocket[] = [];
    const client = new GeminiLiveClient({
      apiKey: KEY,
      model: "gemini-4-live",
      systemInstruction: "s",
      tool: GEMINI_DESKTOP_TOOL,
      socketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    const connecting = client.connect();
    sockets[0]!.onerror?.({ error: { code: "ECONNREFUSED" } });
    const outcome = await connecting.then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(outcome instanceof GeminiLiveError);
    assert.equal(outcome.code, "connection_failed");
    assert.equal(
      outcome.message,
      "Gemini Live bağlantısı reddedildi. Ağınızı veya proxy ayarlarınızı kontrol edin.",
    );
  }
  {
    const sockets: FakeSocket[] = [];
    const client = new GeminiLiveClient({
      apiKey: KEY,
      model: "gemini-4-live",
      systemInstruction: "s",
      tool: GEMINI_DESKTOP_TOOL,
      socketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    const connecting = client.connect();
    sockets[0]!.onerror?.({ code: "ENOTFOUND" });
    await assert.rejects(connecting, /sunucusu bulunamadı/);
  }
  // Constructor error text (normally the key-bearing URL) is never surfaced.
  {
    const client = new GeminiLiveClient({
      apiKey: KEY,
      model: "gemini-4-live",
      systemInstruction: "s",
      tool: GEMINI_DESKTOP_TOOL,
      socketFactory: (url) => {
        throw new Error(`failed to open ${url}`);
      },
    });
    const outcome = await client.connect().then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(outcome instanceof GeminiLiveError);
    assert.equal(outcome.code, "connection_failed");
    assert.equal(outcome.message, "Gemini Live bağlantısı başlatılamadı.");
    assert.ok(!outcome.message.includes(KEY));
  }
  // Pre-ready close and invalid JSON fail the pending connect.
  {
    const sockets: FakeSocket[] = [];
    const client = new GeminiLiveClient({
      apiKey: KEY,
      model: "gemini-4-live",
      systemInstruction: "s",
      tool: GEMINI_DESKTOP_TOOL,
      socketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    const connecting = client.connect();
    sockets[0]!.onclose?.({ code: 1008, reason: `bad ${KEY}` });
    const outcome = await connecting.then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(outcome instanceof GeminiLiveError);
    assert.equal(outcome.code, "connection_closed");
    assert.equal(
      outcome.message,
      "API anahtarınızı ve bu Live modeline erişiminizi kontrol edin.",
    );
    assert.ok(!outcome.message.includes(KEY));
  }
  {
    const sockets: FakeSocket[] = [];
    const errors: Array<{ message: string; code: string }> = [];
    const client = new GeminiLiveClient({
      apiKey: KEY,
      model: "gemini-4-live",
      systemInstruction: "s",
      tool: GEMINI_DESKTOP_TOOL,
      socketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      onError: (message, code) => errors.push({ message, code }),
    });
    const connecting = client.connect();
    sockets[0]!.open();
    sockets[0]!.setupComplete();
    await connecting;
    sockets[0]!.onmessage?.({ data: "{not json" });
    await waitFor(() => errors.length === 1);
    assert.deepEqual(errors[0], {
      message: "Gemini Live geçersiz bir yanıt gönderdi.",
      code: "invalid_message",
    });
    assert.equal(client.isClosed, true);
  }
  // A ready socket that closes reports onClose once and refuses further sends.
  {
    const sockets: FakeSocket[] = [];
    let closedCallbacks = 0;
    const client = new GeminiLiveClient({
      apiKey: KEY,
      model: "gemini-4-live",
      systemInstruction: "s",
      tool: GEMINI_DESKTOP_TOOL,
      socketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      onClose: () => closedCallbacks++,
    });
    const connecting = client.connect();
    sockets[0]!.open();
    sockets[0]!.setupComplete();
    await connecting;
    sockets[0]!.receive({ serverContent: { inputTranscription: { text: "x" } } });
    // Let the async message decode finish before closing.
    await sleep(10);
    assert.equal(closedCallbacks, 0);
    sockets[0]!.onclose?.({ code: 1006 });
    assert.equal(closedCallbacks, 1);
    assert.equal(client.isClosed, true);
    assert.equal(client.isReady, false);
    assert.equal(client.sendAudio("QUJDRA=="), false);
    // A second close callback is ignored because handlers were detached.
    sockets[0]!.onclose?.({ code: 1006 });
    assert.equal(closedCallbacks, 1);
  }
});

/* ---------- Host integration ---------- */

test("host: gemini live session streams audio, transcribes, plays replies, runs tools and renews", async () => {
  const sink = hostSink();
  const capture = fakeCapture();
  const tts = fakeTts();
  const helper = fakeHelper();
  const sockets: FakeSocket[] = [];
  const store = new FileMemoryStore(null, null);
  await store.addFact("Kullanıcının adı Ümit");
  await store.addPreference("kısa cevaplar");
  await store.appendEntry("user", "önceki soru");
  await store.appendEntry("assistant", "önceki cevap");

  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: helper.helper,
    memoryStore: store,
    emit: sink.emit,
    providerFactory: scriptedFactory('{"action":"done","message":"Tamam"}\n'),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      geminiSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
  });
  try {
    configureGeminiHost(host);
    assert.equal((await host.setVoiceKey("AIzaSy-test-key-0001")).ok, true);
    const initial = host.getState().voice;
    assert.equal(initial.live.available, true);
    assert.equal(initial.live.active, false);
    assert.equal(initial.live.phase, "off");
    assert.equal(initial.gemini.keyConfigured, true);
    assert.equal(initial.gemini.permitted, true);
    assert.equal(initial.gemini.active, false);
    assert.equal(initial.gemini.model, "gemini-4-live");
    assert.equal(initial.gemini.error, undefined);

    assert.deepEqual(host.startListening("button"), { ok: true });
    assert.equal(host.getState().voice.live.active, true);
    assert.equal(host.getState().voice.live.phase, "starting");
    assert.equal(host.getState().voice.live.backend, "gemini");
    assert.equal(host.getState().voice.gemini.active, true);
    await waitFor(() => sockets.length === 1);
    const socket = sockets[0]!;
    assert.equal(socket.url, `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=AIzaSy-test-key-0001`);
    assert.equal(socket.sent.length, 0);
    // Audio before the handshake completes is ignored.
    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "QUJDRA==" });
    assert.equal(socket.sent.length, 0);

    socket.open();
    await waitFor(() => socket.frames("setup").length === 1);
    const setup = socket.frames("setup")[0]!;
    assert.equal(setup.model, "models/gemini-4-live");
    assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
    const instructions = setup.systemInstruction.parts[0].text as string;
    assert.match(instructions, /Known facts about the user:\n- Kullanıcının adı Ümit/);
    assert.match(instructions, /User preferences.*:\n- kısa cevaplar/);
    assert.match(instructions, /Recent conversation:\nKullanıcı: önceki soru\nSkyfall: önceki cevap/);
    assert.equal(setup.tools[0].functionDeclarations[0].name, "desktop");
    assert.equal(setup.tools[0].functionDeclarations[0].behavior, "NON_BLOCKING");
    assert.equal(setup.inputAudioTranscription !== undefined, true);
    assert.equal(setup.outputAudioTranscription !== undefined, true);

    socket.setupComplete();
    await waitFor(() => capture.starts.length === 1);
    assert.deepEqual(capture.starts[0], {
      silenceMs: 600,
      minSpeechMs: 250,
      maxUtteranceMs: 15000,
      partials: true,
      partialIntervalMs: 300,
      bargeIn: true,
      effects: true,
      streamAudio: true,
    });
    host.handleVoiceCaptureEvent({ type: "started" });
    await waitFor(() => host.getState().voice.live.phase === "listening");

    // Raw microphone PCM streams to Gemini; malformed or oversized frames are dropped.
    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "QUJDRA==" });
    await waitFor(() => socket.frames("realtimeInput").length === 1);
    assert.deepEqual(socket.frames("realtimeInput")[0], {
      audio: { mimeType: "audio/pcm;rate=16000", data: "QUJDRA==" },
    });
    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "abc" });
    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "!!!!" });
    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "A".repeat(70000) });
    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: 42 });
    host.handleVoiceCaptureEvent({ type: "partial", wavBase64: "AAAA", durationMs: 100 });
    host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: "AAAA", durationMs: 100, reason: "silence" });
    assert.equal(socket.frames("realtimeInput").length, 1);

    // 1) Input transcription accumulates into partials and one final transcript.
    socket.receive({ voiceActivity: { type: "ACTIVITY_START" } });
    await waitFor(() => host.getState().voice.live.phase === "hearing");
    socket.receive({ serverContent: { inputTranscription: { text: "Chrome'u " } } });
    await waitFor(() => host.getState().voice.live.partial === "Chrome'u");
    assert.ok(
      sink.events.some(
        (event) =>
          event.type === "voice" && event.event.kind === "partial" && event.event.text === "Chrome'u",
      ),
    );
    socket.receive({ serverContent: { inputTranscription: { text: "aç" } } });
    await waitFor(() => host.getState().voice.live.partial === "Chrome'u aç");
    socket.receive({ voiceActivity: { type: "ACTIVITY_END" } });
    await waitFor(() =>
      sink.events.some(
        (event) =>
          event.type === "voice" &&
          event.event.kind === "transcript" &&
          event.event.text === "Chrome'u aç",
      ),
    );
    const heard = sink.events.find(
      (event) => event.type === "voice" && event.event.kind === "transcript",
    );
    assert.ok(heard && heard.type === "voice" && heard.event.kind === "transcript");
    assert.equal(heard.event.wake, false);
    assert.equal(host.getState().voice.live.partial, undefined);
    await waitFor(() =>
      store.snapshot().session.entries.some(
        (entry) => entry.role === "user" && entry.text === "Chrome'u aç",
      ),
    );

    // 2) Voice reply: partial transcript -> PCM chunks -> playback -> flush -> idle.
    socket.receive({ serverContent: { outputTranscription: { text: "Açıyorum" } } });
    await waitFor(() =>
      sink.events.some(
        (event) =>
          event.type === "voice" &&
          event.event.kind === "reply_partial" &&
          event.event.text === "Açıyorum",
      ),
    );
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "QUJDREVGRw==" } }],
        },
      },
    });
    await waitFor(() => sink.liveAudio.length === 1);
    assert.deepEqual(sink.liveAudio[0], {
      kind: "audio",
      data: "QUJDREVGRw==",
      mimeType: GEMINI_LIVE_OUTPUT_MIME,
    });
    await waitFor(() => host.getState().voice.live.phase === "speaking");
    assert.equal(host.getState().voice.speaking, true);
    assert.equal(capture.tts.includes(true), true);
    host.handleVoiceCaptureEvent({ type: "playback", playing: true });
    socket.receive({ serverContent: { outputTranscription: { text: " efendim" } } });
    await waitFor(() =>
      sink.events.some(
        (event) =>
          event.type === "voice" &&
          event.event.kind === "reply_partial" &&
          event.event.text === "Açıyorum efendim",
      ),
    );
    socket.receive({ serverContent: { turnComplete: true } });
    await waitFor(() => sink.liveAudio.length === 2);
    assert.deepEqual(sink.liveAudio[1], { kind: "flush" });
    await waitFor(() =>
      sink.events.some(
        (event) => event.type === "voice" && event.event.kind === "reply",
      ),
    );
    const replyEvent = sink.events.find(
      (event) => event.type === "voice" && event.event.kind === "reply",
    );
    assert.ok(replyEvent && replyEvent.type === "voice" && replyEvent.event.kind === "reply");
    assert.equal(replyEvent.event.text, "Açıyorum efendim");
    assert.equal(host.getState().voice.live.phase, "speaking");
    await waitFor(() =>
      store.snapshot().session.entries.some(
        (entry) => entry.role === "assistant" && entry.text === "Açıyorum efendim",
      ),
    );
    host.handleVoiceCaptureEvent({ type: "playback", playing: false });
    await waitFor(() => host.getState().voice.live.phase === "listening");
    assert.equal(host.getState().voice.speaking, false);
    assert.equal(capture.tts.at(-1), false);

    // 3) Desktop tool call: heard text finalizes the task, dry-run executes and
    // the frame-sharing-off note is appended without capturing a screenshot.
    socket.receive({ voiceActivity: { type: "ACTIVITY_START" } });
    await waitFor(() => host.getState().voice.live.phase === "hearing");
    socket.receive({ serverContent: { inputTranscription: { text: "Klasörü aç" } } });
    await waitFor(() => host.getState().voice.live.partial === "Klasörü aç");
    socket.receive({
      toolCall: {
        functionCalls: [
          {
            id: "call-1",
            name: "desktop",
            args: { steps: [{ action: "click", x: 250, y: 500 }, { action: "look" }] },
          },
        ],
      },
    });
    await waitFor(() => socket.frames("toolResponse").length === 1);
    await waitFor(() => host.getState().voice.live.phase === "thinking");
    const runStarted = sink.events.find(
      (event) => event.type === "run_started" && event.providerId === "gemini-live",
    );
    assert.ok(runStarted && runStarted.type === "run_started");
    assert.equal(runStarted.task, "Klasörü aç");
    assert.equal(runStarted.mode, "dry_run");
    assert.equal(runStarted.model, "gemini-4-live");
    const finished = sink.events.find((event) => event.type === "finished");
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "done");
    assert.equal(finished.executed, 0);
    assert.equal(finished.turns, 1);
    const actionEvent = sink.events.find(
      (event) => event.type === "session" && event.event.type === "action",
    );
    assert.ok(actionEvent && actionEvent.type === "session" && actionEvent.event.type === "action");
    assert.equal(actionEvent.event.record.action.action, "click");
    assert.deepEqual(actionEvent.event.record.target, { x: 250, y: 500 });
    assert.equal(actionEvent.event.record.executed, true);
    assert.equal(actionEvent.event.record.note, "deneme modu (çalıştırılmadı)");
    assert.equal(helper.inputs.length, 0);
    assert.equal(helper.captureImageCalls(), 0);
    const toolFrame = socket.frames("toolResponse")[0]!.functionResponses[0];
    assert.equal(toolFrame.id, "call-1");
    assert.equal(toolFrame.name, "desktop");
    assert.equal(toolFrame.scheduling, undefined);
    assert.equal(toolFrame.parts, undefined);
    assert.match(toolFrame.response.output, /click/);
    assert.match(toolFrame.response.output, /Ekran görüntüsü paylaşımı kapalı olduğu için yeni ekran görüntüsü eklenmedi/);
    // Transcript for the tool utterance was finalized once.
    assert.ok(
      sink.events.some(
        (event) =>
          event.type === "voice" &&
          event.event.kind === "transcript" &&
          event.event.text === "Klasörü aç",
      ),
    );
    await waitFor(() =>
      store.snapshot().session.entries.some(
        (entry) => entry.role === "user" && entry.text === "Klasörü aç",
      ),
    );
    // A second tool call with the same id is ignored.
    socket.receive({
      toolCall: { functionCalls: [{ id: "call-1", name: "desktop", args: { steps: [] } }] },
    });
    await sleep(30);
    assert.equal(socket.frames("toolResponse").length, 1);

    // Follow-up spoken confirmation after the tool result.
    socket.receive({ serverContent: { outputTranscription: { text: "Klasör açıldı" } } });
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "U0dWNA==" } }],
        },
      },
    });
    await waitFor(() => sink.liveAudio.length === 3);
    assert.equal(sink.liveAudio[2]?.kind, "audio");
    host.handleVoiceCaptureEvent({ type: "playback", playing: true });
    socket.receive({ serverContent: { turnComplete: true } });
    await waitFor(() => sink.liveAudio.length === 4);
    assert.deepEqual(sink.liveAudio[3], { kind: "flush" });
    await waitFor(() =>
      store.snapshot().session.entries.some(
        (entry) => entry.role === "assistant" && entry.text === "Klasör açıldı",
      ),
    );
    host.handleVoiceCaptureEvent({ type: "playback", playing: false });
    await waitFor(() => host.getState().voice.live.phase === "listening");
    // Gemini voice never triggers the SAPI TTS path.
    assert.deepEqual(tts.spoken, []);

    const phaseTrail = sink.events.flatMap((event) =>
      event.type === "voice" && event.event.kind === "phase" ? [event.event.phase] : [],
    );
    assert.deepEqual(phaseTrail, [
      "starting",
      "listening",
      "hearing",
      "speaking",
      "listening",
      "hearing",
      "thinking",
      "speaking",
      "listening",
    ]);

    // 4) goAway + resumption handle renews the socket while staying idle/listening.
    const statesBefore = sink.states();
    socket.receive({
      sessionResumptionUpdate: { resumable: true, newHandle: "resume-1" },
      goAway: { timeLeft: "5s" },
    });
    await waitFor(() => sockets.length === 2);
    assert.equal(socket.closed, true);
    assert.equal(socket.closeCode, 1000);
    const renewed = sockets[1]!;
    assert.ok(renewed.url.includes("key=AIzaSy-test-key-0001"));
    renewed.open();
    await waitFor(() => renewed.frames("setup").length === 1);
    assert.deepEqual(renewed.frames("setup")[0]!.sessionResumption, { handle: "resume-1" });
    const statesAfterClose = sink.states();
    renewed.setupComplete();
    await waitFor(() => sink.states() > statesAfterClose);
    assert.ok(statesAfterClose >= statesBefore);
    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "QUJDRA==" });
    await waitFor(() => renewed.frames("realtimeInput").length === 1);
    assert.equal(socket.frames("realtimeInput").length, 1);
    assert.equal(host.getState().voice.live.phase, "listening");
    assert.equal(host.getState().voice.live.active, true);
    assert.equal(host.getState().voice.gemini.active, true);

    // Stopping closes the socket and ignores late capture events.
    host.stopListening();
    assert.equal(host.getState().voice.live.active, false);
    assert.equal(host.getState().voice.live.phase, "off");
    assert.equal(host.getState().voice.live.backend, undefined);
    assert.equal(host.getState().voice.gemini.active, false);
    assert.equal(renewed.closed, true);
    assert.ok(
      sink.events.some(
        (event) =>
          event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "stopped",
      ),
    );
    const audioBefore = sink.liveAudio.length;
    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "QUJDRA==" });
    host.handleVoiceCaptureEvent({ type: "playback", playing: true });
    socket.receive({ serverContent: { inputTranscription: { text: "geç" } } });
    await sleep(30);
    assert.equal(sink.liveAudio.length, audioBefore);
    assert.equal(host.getState().voice.live.phase, "off");
  } finally {
    host.dispose();
  }
});

test("host: gemini tool calls use approval, screenshots only with frame consent and report bad calls", async () => {
  const sink = hostSink();
  const capture = fakeCapture();
  const tts = fakeTts();
  const helper = fakeHelper();
  const sockets: FakeSocket[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: helper.helper,
    emit: sink.emit,
    providerFactory: scriptedFactory('{"action":"done","message":"Tamam"}\n'),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      geminiSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
  });
  try {
    configureGeminiHost(host, {
      agent: { mode: "drive" },
      privacy: { shareFramesWithCloud: true },
      safety: { rules: { type: "deny" } },
    });
    assert.equal((await host.setVoiceKey("AIza-drive-key")).ok, true);
    const { socket } = await startGeminiSession(host, sockets, capture);

    // 1) Approval-gated launch_app executes and returns a fresh screenshot.
    socket.receive({
      toolCall: {
        functionCalls: [
          {
            id: "c-open",
            name: "desktop",
            args: { steps: [{ action: "launch_app", app: "notepad" }] },
          },
        ],
      },
    });
    await waitFor(() => sink.events.some((event) => event.type === "approval_request"));
    const request = sink.events.find((event) => event.type === "approval_request");
    assert.ok(request && request.type === "approval_request");
    assert.equal(request.action.action, "launch_app");
    assert.equal(socket.frames("toolResponse").length, 0);
    assert.equal(helper.inputs.length, 0);
    host.approve(request.requestId, true);
    await waitFor(() => socket.frames("toolResponse").length === 1);
    await waitFor(() =>
      sink.events.some((event) => event.type === "approval_resolved" && event.approved === true),
    );
    const started = sink.events.find((event) => event.type === "run_started");
    assert.ok(started && started.type === "run_started");
    assert.equal(started.task, "Sesli komut");
    assert.equal(started.providerId, "gemini-live");
    let finished = sink.events.filter((event) => event.type === "finished").at(-1);
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "done");
    assert.equal(finished.executed, 1);
    assert.equal(finished.turns, 1);
    assert.deepEqual(helper.inputs, [{ action: "launch_app", name: "notepad" }]);
    assert.equal(helper.captureImageCalls(), 1);
    assert.equal(helper.captureOptions[0]?.scale, 0.5);
    assert.equal(typeof helper.captureOptions[0]?.quality, "number");
    const openFrame = socket.frames("toolResponse")[0]!.functionResponses[0];
    assert.equal(openFrame.id, "c-open");
    assert.equal(openFrame.scheduling, undefined);
    assert.match(openFrame.response.output, /tamam/);
    assert.deepEqual(openFrame.parts, [
      { inlineData: { mimeType: "image/jpeg", data: "ZmFrZS1mcmFtZQ==" } },
    ]);

    // 2) Unknown tool -> safe refusal without execution.
    socket.receive({
      toolCall: { functionCalls: [{ id: "c-unknown", name: "shell", args: { steps: [] } }] },
    });
    await waitFor(() => socket.frames("toolResponse").length === 2);
    const unknownFrame = socket.frames("toolResponse")[1]!.functionResponses[0];
    assert.equal(unknownFrame.response.output, "Bilinmeyen araç. Yalnızca desktop aracı kullanılabilir.");
    // With frame consent granted, every completed batch returns a fresh screen frame.
    assert.equal(unknownFrame.parts.length, 1);
    assert.equal(helper.captureImageCalls(), 2);
    finished = sink.events.filter((event) => event.type === "finished").at(-1);
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.turns, 0);
    assert.equal(helper.inputs.length, 1);

    // 3) Invalid step -> validation message, no execution, no screenshot.
    socket.receive({
      toolCall: {
        functionCalls: [
          { id: "c-invalid", name: "desktop", args: { steps: [{ action: "click", x: 5000, y: 10 }] } },
        ],
      },
    });
    await waitFor(() => socket.frames("toolResponse").length === 3);
    const invalidFrame = socket.frames("toolResponse")[2]!.functionResponses[0];
    assert.match(invalidFrame.response.output, /^Geçersiz çağrı: Geçersiz adım \(click\)/);
    assert.equal(invalidFrame.parts.length, 1);
    assert.equal(helper.inputs.length, 1);
    assert.equal(helper.captureImageCalls(), 3);

    // 4) Only meta steps -> nothing to run.
    socket.receive({
      toolCall: {
        functionCalls: [
          { id: "c-look", name: "desktop", args: { steps: [{ action: "look" }, { action: "say", text: "x" }] } },
        ],
      },
    });
    await waitFor(() => socket.frames("toolResponse").length === 4);
    assert.equal(
      socket.frames("toolResponse")[3]!.functionResponses[0].response.output,
      "Çalıştırılabilir adım yok.",
    );
    assert.equal(helper.captureImageCalls(), 4);

    // 5) Safety rule deny blocks type; the denied record is reported once.
    socket.receive({
      toolCall: {
        functionCalls: [
          { id: "c-type", name: "desktop", args: { steps: [{ action: "type", text: "hello" }] } },
        ],
      },
    });
    await waitFor(() => socket.frames("toolResponse").length === 5);
    const blocked = sink.events.find(
      (event) => event.type === "session" && event.event.type === "blocked",
    );
    assert.ok(blocked && blocked.type === "session" && blocked.event.type === "blocked");
    assert.equal(blocked.event.reason, "safety_denied");
    assert.equal(blocked.event.action.action, "type");
    finished = sink.events.filter((event) => event.type === "finished").at(-1);
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "blocked");
    assert.equal(finished.executed, 0);
    assert.match(
      socket.frames("toolResponse")[4]!.functionResponses[0].response.output,
      /Engellendi: type güvenlik politikasıyla yasak/,
    );
    assert.equal(helper.captureImageCalls(), 5);
    assert.equal(helper.inputs.length, 1);

    // 6) Capture failure: approved action still runs, output explains missing frame.
    helper.setCaptureImage("null");
    socket.receive({
      toolCall: {
        functionCalls: [
          {
            id: "c-open-2",
            name: "desktop",
            args: { steps: [{ action: "launch_app", app: "calc" }] },
          },
        ],
      },
    });
    await waitFor(() => sink.events.filter((event) => event.type === "approval_request").length === 2);
    const secondRequest = sink.events
      .filter((event) => event.type === "approval_request")
      .at(-1);
    assert.ok(secondRequest && secondRequest.type === "approval_request");
    host.approve(secondRequest.requestId, true);
    await waitFor(() => socket.frames("toolResponse").length === 6);
    const failedCapture = socket.frames("toolResponse")[5]!.functionResponses[0];
    assert.match(failedCapture.response.output, /Yeni ekran görüntüsü alınamadı/);
    assert.equal(failedCapture.parts, undefined);
    finished = sink.events.filter((event) => event.type === "finished").at(-1);
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "done");
    assert.equal(finished.executed, 1);
    assert.deepEqual(helper.inputs.at(-1), { action: "launch_app", name: "calc" });

    // 7) Duplicate call id is ignored.
    socket.receive({
      toolCall: {
        functionCalls: [
          { id: "c-open", name: "desktop", args: { steps: [{ action: "wait", ms: 1 }] } },
        ],
      },
    });
    await sleep(40);
    assert.equal(socket.frames("toolResponse").length, 6);

    host.stopListening();
    assert.equal(host.getState().voice.live.active, false);
  } finally {
    host.dispose();
  }
});

test("host: gemini tool batches hold the mouse lock and refuse to run during calibration", async () => {
  const sink = hostSink();
  const capture = fakeCapture();
  const tts = fakeTts();
  const helper = fakeHelper({ pointerLock: true });
  const sockets: FakeSocket[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: helper.helper,
    emit: sink.emit,
    providerFactory: scriptedFactory('{"action":"done","message":"Tamam"}\n'),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      geminiSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
  });
  try {
    await host.start();
    configureGeminiHost(host, {
      agent: { mode: "drive" },
      privacy: { shareFramesWithCloud: false },
    });
    assert.equal((await host.setVoiceKey("AIza-lock-key")).ok, true);
    const { socket } = await startGeminiSession(host, sockets, capture);

    // 1) A real-mode beat acquires the lock for the batch and releases it after.
    socket.receive({
      toolCall: {
        functionCalls: [
          { id: "lock-1", name: "desktop", args: { steps: [{ action: "wait", ms: 1 }] } },
        ],
      },
    });
    await waitFor(() => socket.frames("toolResponse").length === 1);
    assert.match(
      socket.frames("toolResponse")[0]!.functionResponses[0].response.output,
      /wait 1ms: tamam/,
    );
    await waitFor(() => helper.unlockCalls() === 1);
    assert.deepEqual(helper.lockEvents(), ["lock", "unlock"]);
    assert.equal(host.getState().helper.pointerLocked, false);

    // 2) Calibration owns the mouse lock: the batch is refused without running.
    const calibration = await host.setCalibrationInputLock(true);
    assert.deepEqual(calibration, { ok: true, locked: true });
    assert.equal(host.getState().helper.pointerLocked, true);
    socket.receive({
      toolCall: {
        functionCalls: [
          { id: "lock-2", name: "desktop", args: { steps: [{ action: "wait", ms: 1 }] } },
        ],
      },
    });
    await waitFor(() => socket.frames("toolResponse").length === 2);
    assert.match(
      socket.frames("toolResponse")[1]!.functionResponses[0].response.output,
      /kalibrasyon sürüyor/,
    );
    assert.deepEqual(helper.lockEvents(), ["lock", "unlock", "lock"]);
    assert.equal(host.getState().helper.pointerLocked, true);
    assert.deepEqual(await host.setCalibrationInputLock(false), { ok: true, locked: false });
    assert.deepEqual(helper.lockEvents(), ["lock", "unlock", "lock", "unlock"]);
    assert.equal(host.getState().helper.pointerLocked, false);
    host.stopListening();
  } finally {
    host.dispose();
  }
});

test("host: gemini tool batch fails softly without acting when the mouse lock is refused", async () => {
  const sink = hostSink();
  const capture = fakeCapture();
  const tts = fakeTts();
  const helper = fakeHelper({ pointerLock: true, pointerLockError: "mouse_hook_unavailable" });
  const sockets: FakeSocket[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: helper.helper,
    emit: sink.emit,
    providerFactory: scriptedFactory('{"action":"done","message":"Tamam"}\n'),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      geminiSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
  });
  try {
    await host.start();
    configureGeminiHost(host, {
      agent: { mode: "drive" },
      privacy: { shareFramesWithCloud: false },
    });
    assert.equal((await host.setVoiceKey("AIza-lock-fail-key")).ok, true);
    const { socket } = await startGeminiSession(host, sockets, capture);
    socket.receive({
      toolCall: {
        functionCalls: [
          { id: "lock-fail", name: "desktop", args: { steps: [{ action: "wait", ms: 1 }] } },
        ],
      },
    });
    await waitFor(() => socket.frames("toolResponse").length === 1);
    const response = socket.frames("toolResponse")[0]!.functionResponses[0];
    assert.match(response.response.output, /Fare kilidi etkinleştirilemedi/);
    assert.doesNotMatch(response.response.output, /wait 1ms: tamam/);
    const finished = sink.events.filter((event) => event.type === "finished").at(-1);
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "failed");
    assert.equal(finished.executed, 0);
    assert.equal(finished.error, "Fare kilidi etkinleştirilemedi; eylemler yapılmadı.");
    assert.equal(helper.lockCalls(), 1);
    assert.equal(helper.unlockCalls(), 0);
    assert.deepEqual(helper.lockEvents(), ["lock-failed"]);
    assert.equal(host.getState().helper.pointerLocked, false);
    host.stopListening();
  } finally {
    host.dispose();
  }
});

test("host: gemini batches handle busy runs, per-turn limits, cancellation and barge-in", async () => {
  const sink = hostSink();
  const capture = fakeCapture();
  const tts = fakeTts();
  const sockets: FakeSocket[] = [];
  let promptSignal: AbortSignal | undefined;
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    emit: sink.emit,
    providerFactory: (input: ProviderFactoryInput): PlannerProvider => ({
      id: input.id,
      model: input.profile.model,
      supportsVision: input.profile.vision,
      async *stream(prompt) {
        promptSignal = prompt.signal;
        await new Promise<void>((resolve) => {
          if (prompt.signal?.aborted) resolve();
          else prompt.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    }),
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      geminiSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
  });
  try {
    configureGeminiHost(host);
    assert.equal((await host.setVoiceKey("AIza-batch-key")).ok, true);
    const { socket } = await startGeminiSession(host, sockets, capture);

    // 1) Busy: a planner run is active, so the tool call is refused without a run.
    assert.deepEqual(host.run("uzun görev"), { accepted: true });
    await waitFor(() => promptSignal !== undefined);
    socket.receive({
      toolCall: {
        functionCalls: [{ id: "busy-1", name: "desktop", args: { steps: [{ action: "wait", ms: 1 }] } }],
      },
    });
    await waitFor(() => socket.frames("toolResponse").length === 1);
    const busy = socket.frames("toolResponse")[0]!.functionResponses[0];
    assert.match(busy.response.output, /başka bir görev çalışıyor/);
    assert.equal(busy.scheduling, undefined);
    assert.equal(busy.parts, undefined);
    assert.equal(
      sink.events.some((event) => event.type === "run_started" && event.providerId === "gemini-live"),
      false,
    );
    assert.equal(sink.events.some((event) => event.type === "finished"), false);
    host.cancel();
    await waitFor(() => sink.events.some((event) => event.type === "finished"));
    await waitFor(() => host.getState().agent.running === false);

    // 2) Per-turn limit: first 40 tool calls run, the 41st is refused, and any
    // further call in the same turn is refused before starting a batch.
    const calls40 = Array.from({ length: 40 }, (_, index) => ({
      id: `lim-${index}`,
      name: "desktop",
      args: { steps: [{ action: "wait", ms: 0 }] },
    }));
    socket.receive({ toolCall: { functionCalls: calls40 } });
    await waitFor(() => socket.frames("toolResponse").length === 2);
    const batchResponses = socket.frames("toolResponse")[1]!.functionResponses as Array<Record<string, any>>;
    assert.equal(batchResponses.length, 40);
    assert.ok(batchResponses.every((item, index) => item.id === `lim-${index}`));
    assert.ok(batchResponses.every((item) => /wait 0ms: tamam/.test(item.response.output)));
    let finished = sink.events.filter((event) => event.type === "finished").at(-1);
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "done");
    assert.equal(finished.turns, 40);
    assert.equal(finished.executed, 0);
    const finishedCount = sink.events.filter((event) => event.type === "finished").length;

    socket.receive({
      toolCall: {
        functionCalls: [{ id: "limit-over", name: "desktop", args: { steps: [{ action: "wait", ms: 0 }] } }],
      },
    });
    await waitFor(() => socket.frames("toolResponse").length === 3);
    const over = socket.frames("toolResponse")[2]!.functionResponses[0];
    assert.match(over.response.output, /işlem sınırına ulaşıldı/);
    assert.equal(over.scheduling, undefined);
    assert.equal(
      sink.events.filter((event) => event.type === "finished").length,
      finishedCount,
    );

    // A new user utterance resets the per-turn counter.
    socket.receive({ voiceActivity: { type: "ACTIVITY_START" } });
    await waitFor(() => host.getState().voice.live.phase === "hearing");
    socket.receive({
      toolCall: {
        functionCalls: [
          { id: "after-reset", name: "desktop", args: { steps: [{ action: "wait", ms: 0 }] } },
        ],
      },
    });
    await waitFor(() => socket.frames("toolResponse").length === 4);
    assert.match(
      socket.frames("toolResponse")[3]!.functionResponses[0].response.output,
      /wait 0ms: tamam/,
    );
    finished = sink.events.filter((event) => event.type === "finished").at(-1);
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.turns, 1);

    // 3) Duplicate call ids within a turn are ignored.
    socket.receive({
      toolCall: {
        functionCalls: [
          { id: "after-reset", name: "desktop", args: { steps: [{ action: "wait", ms: 0 }] } },
        ],
      },
    });
    await sleep(40);
    assert.equal(socket.frames("toolResponse").length, 4);

    // 4) toolCallCancellation aborts a pending approval and answers with SILENT.
    socket.receive({
      toolCall: {
        functionCalls: [
          {
            id: "cancel-1",
            name: "desktop",
            args: { steps: [{ action: "launch_app", app: "notepad" }] },
          },
        ],
      },
    });
    await waitFor(() => sink.events.some((event) => event.type === "approval_request"));
    assert.equal(socket.frames("toolResponse").length, 4);
    assert.equal(host.getState().agent.running, true);
    socket.receive({ toolCallCancellation: { ids: ["cancel-1"] } });
    await waitFor(() => socket.frames("toolResponse").length === 5);
    const cancelled = socket.frames("toolResponse")[4]!.functionResponses[0];
    assert.equal(cancelled.id, "cancel-1");
    assert.equal(cancelled.scheduling, "SILENT");
    assert.equal(cancelled.response.output, "İşlem iptal edildi; bu adım yapılmadı.");
    await waitFor(() => host.getState().agent.running === false);
    await waitFor(() => host.getState().voice.live.phase === "listening");
    finished = sink.events.filter((event) => event.type === "finished").at(-1);
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "aborted");
    assert.equal(finished.executed, 0);
    const resolved = sink.events.filter((event) => event.type === "approval_resolved").at(-1);
    assert.ok(resolved && resolved.type === "approval_resolved");
    assert.equal(resolved.approved, false);
    assert.equal(resolved.reason, "cancelled");

    // 5) VAD speech_start while Gemini is speaking barges in.
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "QUJDRA==" } }],
        },
      },
    });
    await waitFor(() => host.getState().voice.live.phase === "speaking");
    const bargeEventsBefore = sink.events.filter(
      (event) => event.type === "voice" && event.event.kind === "barge_in",
    ).length;
    host.handleVoiceCaptureEvent({ type: "speech_start" });
    await waitFor(
      () =>
        sink.events.filter(
          (event) => event.type === "voice" && event.event.kind === "barge_in",
        ).length ===
        bargeEventsBefore + 1,
    );
    assert.deepEqual(sink.liveAudio.at(-1), { kind: "stop" });
    await waitFor(() => host.getState().voice.live.phase === "hearing");
    assert.equal(host.getState().voice.speaking, false);
    assert.equal(host.getState().voice.live.partial, undefined);

    // 6) Server "interrupted" aborts an in-flight approval-gated tool batch.
    socket.receive({
      toolCall: {
        functionCalls: [
          {
            id: "interrupt-1",
            name: "desktop",
            args: { steps: [{ action: "launch_app", app: "calc" }] },
          },
        ],
      },
    });
    await waitFor(
      () => sink.events.filter((event) => event.type === "approval_request").length === 2,
    );
    assert.equal(host.getState().agent.running, true);
    socket.receive({ serverContent: { interrupted: true } });
    await waitFor(() => socket.frames("toolResponse").length === 6);
    const interrupted = socket.frames("toolResponse")[5]!.functionResponses[0];
    assert.equal(interrupted.id, "interrupt-1");
    assert.equal(interrupted.scheduling, "SILENT");
    assert.equal(interrupted.response.output, "İşlem iptal edildi; bu adım yapılmadı.");
    await waitFor(() => host.getState().agent.running === false);
    await waitFor(() => host.getState().voice.live.phase === "listening");
    finished = sink.events.filter((event) => event.type === "finished").at(-1);
    assert.ok(finished && finished.type === "finished");
    assert.equal(finished.status, "aborted");
    const lastResolved = sink.events.filter((event) => event.type === "approval_resolved").at(-1);
    assert.ok(lastResolved && lastResolved.type === "approval_resolved");
    assert.equal(lastResolved.reason, "cancelled");
    assert.equal(
      sink.events.filter((event) => event.type === "voice" && event.event.kind === "barge_in").length,
      bargeEventsBefore + 2,
    );
    assert.equal(host.getState().voice.live.active, true);

    host.stopListening();
  } finally {
    host.dispose();
  }
});

test("host: gemini permissions gate start and clearing the key stops the session", async () => {
  const sink = hostSink();
  const capture = fakeCapture();
  const tts = fakeTts();
  const whisper = fakeWhisper();
  const sockets: FakeSocket[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    emit: sink.emit,
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      createWhisper: () => whisper.service,
      geminiSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
  });
  try {
    configureGeminiHost(host, {
      privacy: { shareAudioWithCloud: false, providerConsent: { google: false } },
    });

    // Consent missing -> explicit blocker, nothing connects.
    let result = host.startListening("button");
    assert.deepEqual(result, {
      ok: false,
      code: "gemini_not_permitted",
      message: "Gemini Live için bulut ses paylaşımı ve Google/Gemini ses izni gerekli (Ayarlar → Gizlilik).",
    });
    assert.equal(host.getState().voice.gemini.permitted, false);
    assert.equal(host.getState().voice.gemini.keyConfigured, false);
    assert.equal(host.getState().voice.live.available, false);
    assert.equal(host.getState().voice.live.active, false);
    assert.ok(
      sink.events.some(
        (event) =>
          event.type === "voice" &&
          event.event.kind === "error" &&
          event.event.code === "gemini_not_permitted",
      ),
    );
    assert.equal(sockets.length, 0);
    assert.equal(capture.starts.length, 0);

    // Consent granted without key -> key blocker.
    assert.equal(
      host.updateConfig({ privacy: { shareAudioWithCloud: true, providerConsent: { google: true } } }).ok,
      true,
    );
    assert.equal(host.getState().voice.gemini.permitted, true);
    assert.equal(host.getState().voice.live.available, false);
    result = host.startListening("button");
    assert.deepEqual(result, {
      ok: false,
      code: "gemini_key_missing",
      message: "Gemini Live API anahtarı gerekli (Ayarlar → Ses).",
    });
    assert.ok(
      sink.events.some(
        (event) =>
          event.type === "voice" &&
          event.event.kind === "error" &&
          event.event.code === "gemini_key_missing",
      ),
    );
    assert.equal(sockets.length, 0);

    // Key present -> local-only mode still refuses cloud voice.
    assert.equal((await host.setVoiceKey("AIza-gate-key")).ok, true);
    assert.equal(host.getState().voice.gemini.keyConfigured, true);
    assert.equal(host.getState().voice.live.available, true);
    assert.equal(host.updateConfig({ privacy: { localOnly: true } }).ok, true);
    result = host.startListening("button");
    assert.deepEqual(result, {
      ok: false,
      code: "gemini_not_permitted",
      message: "Yalnızca yerel mod açıkken Gemini Live kullanılamaz (Ayarlar → Gizlilik).",
    });
    assert.equal(host.getState().voice.gemini.permitted, false);
    assert.equal(host.getState().voice.live.available, false);
    assert.equal(sockets.length, 0);
    assert.equal(host.updateConfig({ privacy: { localOnly: false } }).ok, true);

    // Invalid voice keys are rejected without touching the configured key.
    assert.equal((await host.setVoiceKey(42)).ok, false);
    assert.equal((await host.setVoiceKey("   ")).ok, false);
    assert.equal(host.getState().voice.gemini.keyConfigured, true);

    // Start a real (fake-socket) session, then remove the key: it stops.
    const { socket } = await startGeminiSession(host, sockets, capture);
    assert.equal(host.getState().voice.gemini.active, true);
    const cleared = await host.clearVoiceKey();
    assert.equal(cleared.ok, true);
    assert.equal(host.getState().voice.gemini.keyConfigured, false);
    assert.equal(host.getState().voice.live.active, false);
    assert.equal(host.getState().voice.live.phase, "off");
    assert.equal(host.getState().voice.gemini.active, false);
    assert.equal(host.getState().voice.gemini.error, undefined);
    assert.equal(socket.closed, true);
    assert.ok(
      sink.events.some(
        (event) =>
          event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "stopped",
      ),
    );
    assert.equal(host.startListening("button").ok, false);
    assert.equal(sockets.length, 1);
  } finally {
    host.dispose();
  }
});

test("host: gemini setup failure falls back to local whisper or stops rejected", async () => {
  // 1) Setup failure with stt=local_whisper: local live loop takes over without streamAudio.
  {
    const sink = hostSink();
    const capture = fakeCapture();
    const tts = fakeTts();
    const whisper = fakeWhisper({ installed: true });
    const sockets: FakeSocket[] = [];
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      voice: {
        createTts: () => tts.engine,
        createCapture: () => capture.controller,
        createWhisper: () => whisper.service,
        geminiSocketFactory: (url) => {
          const socket = new FakeSocket(url);
          sockets.push(socket);
          return socket;
        },
      },
    });
    try {
      configureGeminiHost(host, { voice: { liveBackend: "gemini", stt: "local_whisper" } });
      assert.equal((await host.setVoiceKey("AIza-fallback-key")).ok, true);
      assert.deepEqual(host.startListening("button"), { ok: true });
      await waitFor(() => sockets.length === 1);
      const socket = sockets[0]!;
      socket.open();
      await waitFor(() => socket.frames("setup").length === 1);
      socket.receive({ error: { code: 401, message: "API key not valid: AIza-fallback-key" } });
      await waitFor(() => capture.starts.length === 1);
      assert.deepEqual(capture.starts[0], {
        silenceMs: 600,
        minSpeechMs: 250,
        maxUtteranceMs: 15000,
        partials: true,
        partialIntervalMs: 300,
        bargeIn: true,
        effects: true,
      });
      assert.equal("streamAudio" in capture.starts[0]!, false);
      assert.equal(whisper.readyCalls(), 1);
      assert.equal(whisper.installCalls(), 0);
      assert.equal(socket.closed, true);
      host.handleVoiceCaptureEvent({ type: "started" });
      await waitFor(() => host.getState().voice.live.phase === "listening");
      const state = host.getState().voice;
      assert.equal(state.live.active, true);
      assert.equal(state.live.backend, "local");
      assert.equal(state.gemini.active, false);
      assert.equal(
        state.gemini.error,
        "Gemini Live API anahtarı geçersiz. Ayarlar → Ses bölümünden anahtarınızı kontrol edin.",
      );
      assert.equal(state.voice, undefined);
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" &&
            event.event.kind === "error" &&
            event.event.code === "request_failed",
        ),
      );
      assert.equal(
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "rejected",
        ),
        false,
      );
      // Audio is only forwarded in Gemini mode.
      host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "QUJDRA==" });
      assert.equal(socket.frames("realtimeInput").length, 0);
      // The error message never carried the key.
      assert.equal(JSON.stringify(sink.events).includes("AIza-fallback-key"), false);

      host.stopListening();
      assert.equal(host.getState().voice.live.active, false);
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "stopped",
        ),
      );
    } finally {
      host.dispose();
    }
  }

  // 2) Setup failure without a local whisper configured: stops with "rejected", no legacy STT.
  {
    const sink = hostSink();
    const capture = fakeCapture();
    const tts = fakeTts();
    const whisper = fakeWhisper({ installed: true });
    const legacy = fakeLegacyStt();
    const sockets: FakeSocket[] = [];
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      voice: {
        createTts: () => tts.engine,
        createStt: () => legacy.stt,
        createCapture: () => capture.controller,
        createWhisper: () => whisper.service,
        geminiSocketFactory: (url) => {
          const socket = new FakeSocket(url);
          sockets.push(socket);
          return socket;
        },
      },
    });
    try {
      configureGeminiHost(host, { voice: { liveBackend: "gemini", stt: "off" } });
      assert.equal((await host.setVoiceKey("AIza-nofallback-key")).ok, true);
      assert.deepEqual(host.startListening("button"), { ok: true });
      await waitFor(() => sockets.length === 1);
      const socket = sockets[0]!;
      socket.open();
      await waitFor(() => socket.frames("setup").length === 1);
      socket.receive({ error: { code: 429, message: "quota" } });
      await waitFor(() => host.getState().voice.live.active === false);
      const state = host.getState().voice;
      assert.equal(state.live.phase, "off");
      assert.equal(state.gemini.active, false);
      assert.equal(
        state.gemini.error,
        "Gemini Live hız sınırına ulaşıldı. Kısa bir süre sonra tekrar deneyin.",
      );
      assert.equal(capture.starts.length, 0);
      assert.equal(legacy.listenCalls(), 0);
      assert.equal(whisper.readyCalls(), 0);
      assert.equal(socket.closed, true);
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "rejected",
        ),
      );
    } finally {
      host.dispose();
    }
  }
});

test("host: gemini runtime close or setting change stops the live session cleanly", async () => {
  // 1) Ready socket closed unexpectedly.
  {
    const sink = hostSink();
    const capture = fakeCapture();
    const tts = fakeTts();
    const whisper = fakeWhisper({ installed: true });
    const sockets: FakeSocket[] = [];
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      voice: {
        createTts: () => tts.engine,
        createCapture: () => capture.controller,
        createWhisper: () => whisper.service,
        geminiSocketFactory: (url) => {
          const socket = new FakeSocket(url);
          sockets.push(socket);
          return socket;
        },
      },
    });
    try {
      configureGeminiHost(host);
      assert.equal((await host.setVoiceKey("AIza-close-key")).ok, true);
      const { socket } = await startGeminiSession(host, sockets, capture);
      socket.onclose?.({ code: 1006 });
      await waitFor(() => host.getState().voice.live.active === false);
      const state = host.getState().voice;
      assert.equal(state.live.phase, "off");
      assert.equal(state.gemini.active, false);
      assert.equal(state.gemini.error, "Gemini Live bağlantısı kesildi.");
      assert.ok(capture.stops() >= 1);
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" &&
            event.event.kind === "error" &&
            event.event.code === "connection_closed",
        ),
      );
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "rejected",
        ),
      );
      assert.ok(
        sink.events.some(
          (event) => event.type === "voice" && event.event.kind === "phase" && event.event.phase === "off",
        ),
      );
    } finally {
      host.dispose();
    }
  }

  // 2) Changing the Gemini voice stops an active session.
  {
    const sink = hostSink();
    const capture = fakeCapture();
    const tts = fakeTts();
    const whisper = fakeWhisper({ installed: true });
    const sockets: FakeSocket[] = [];
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      voice: {
        createTts: () => tts.engine,
        createCapture: () => capture.controller,
        createWhisper: () => whisper.service,
        geminiSocketFactory: (url) => {
          const socket = new FakeSocket(url);
          sockets.push(socket);
          return socket;
        },
      },
    });
    try {
      configureGeminiHost(host);
      assert.equal((await host.setVoiceKey("AIza-config-key")).ok, true);
      const { socket } = await startGeminiSession(host, sockets, capture);
      assert.equal(host.updateConfig({ voice: { geminiVoice: "Puck" } }).ok, true);
      await waitFor(() => host.getState().voice.live.active === false);
      assert.equal(socket.closed, true);
      assert.equal(socket.closeCode, 1000);
      assert.equal(host.getState().voice.live.phase, "off");
      assert.equal(host.getState().voice.gemini.active, false);
      assert.ok(
        sink.events.some(
          (event) =>
            event.type === "voice" && event.event.kind === "stopped" && event.event.reason === "stopped",
        ),
      );
      // No rejection error was recorded for a user-initiated change.
      assert.equal(host.getState().voice.gemini.error, undefined);
    } finally {
      host.dispose();
    }
  }

  // 3) Config changes that only affect capture settings update it in place.
  {
    const sink = hostSink();
    const capture = fakeCapture();
    const tts = fakeTts();
    const whisper = fakeWhisper({ installed: true });
    const sockets: FakeSocket[] = [];
    const host = new AgentHost({
      configPath: testConfigPath(),
      helper: null,
      emit: sink.emit,
      voice: {
        createTts: () => tts.engine,
        createCapture: () => capture.controller,
        createWhisper: () => whisper.service,
        geminiSocketFactory: (url) => {
          const socket = new FakeSocket(url);
          sockets.push(socket);
          return socket;
        },
      },
    });
    try {
      configureGeminiHost(host);
      assert.equal((await host.setVoiceKey("AIza-update-key")).ok, true);
      await startGeminiSession(host, sockets, capture);
      assert.equal(host.updateConfig({ voice: { silenceMs: 900 } }).ok, true);
      assert.equal(capture.updates.length, 1);
      assert.equal(capture.updates[0]?.silenceMs, 900);
      assert.equal(capture.updates[0]?.streamAudio, true);
      assert.equal(host.getState().voice.live.active, true);
      host.stopListening();
    } finally {
      host.dispose();
    }
  }
});

test("host: gemini live mute keeps the session alive, drops mic audio and resumes on unmute", async () => {
  const sink = hostSink();
  const capture = fakeCapture();
  const tts = fakeTts();
  const sockets: FakeSocket[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    emit: sink.emit,
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      geminiSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
  });
  try {
    configureGeminiHost(host);
    assert.equal((await host.setVoiceKey("AIza-mute-key")).ok, true);
    assert.deepEqual(host.setVoiceMuted(true), {
      ok: false,
      code: "not_live",
      message: "Canlı dinleme etkin değil.",
    });
    const { socket } = await startGeminiSession(host, sockets, capture);

    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "QUJDRA==" });
    await waitFor(() => socket.frames("realtimeInput").length === 1);

    assert.deepEqual(host.setVoiceMuted(true), { ok: true });
    assert.deepEqual(capture.mutes, [true]);
    const muted = host.getState().voice;
    assert.equal(muted.listening, true);
    assert.equal(muted.live.active, true);
    assert.equal(muted.live.phase, "listening");
    assert.equal(muted.live.muted, true);
    assert.equal(muted.gemini.active, true);
    assert.equal(socket.closed, false);

    const eventsAtMute = sink.events.length;
    // Muted: outgoing audio, VAD signals, partials and utterances are all dropped.
    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "QUJDRA==" });
    host.handleVoiceCaptureEvent({ type: "speech_start" });
    host.handleVoiceCaptureEvent({ type: "partial", wavBase64: "AAAA", durationMs: 100 });
    host.handleVoiceCaptureEvent({ type: "utterance", wavBase64: "AAAA", durationMs: 100, reason: "silence" });
    await sleep(25);
    assert.equal(socket.frames("realtimeInput").length, 1);
    assert.equal(sink.events.length, eventsAtMute);
    assert.equal(host.getState().voice.live.phase, "listening");
    assert.equal(host.getState().voice.live.muted, true);

    // Repeated mute is idempotent and does not re-notify capture.
    assert.deepEqual(host.setVoiceMuted(true), { ok: true });
    assert.deepEqual(capture.mutes, [true]);

    // Unmute resumes streaming on the same live socket.
    assert.deepEqual(host.setVoiceMuted(false), { ok: true });
    assert.deepEqual(capture.mutes, [true, false]);
    assert.equal(host.getState().voice.live.muted, false);
    assert.equal(host.getState().voice.live.active, true);
    host.handleVoiceCaptureEvent({ type: "audio", pcmBase64: "QUJDRA==" });
    await waitFor(() => socket.frames("realtimeInput").length === 2);
    assert.equal(socket.frames("realtimeInput").length, 2);

    // Server transcripts work again after unmute.
    socket.receive({ voiceActivity: { type: "ACTIVITY_START" } });
    socket.receive({ serverContent: { inputTranscription: { text: "devam et" } } });
    socket.receive({ voiceActivity: { type: "ACTIVITY_END" } });
    await waitFor(() =>
      sink.events.some(
        (event) =>
          event.type === "voice" && event.event.kind === "transcript" && event.event.text === "devam et",
      ),
    );

    // Ending the live session clears mute and further mute calls fail closed.
    assert.deepEqual(host.setVoiceMuted(true), { ok: true });
    host.stopListening();
    assert.equal(host.getState().voice.live.active, false);
    assert.equal(host.getState().voice.live.muted, false);
    assert.deepEqual(host.setVoiceMuted(false), {
      ok: false,
      code: "not_live",
      message: "Canlı dinleme etkin değil.",
    });
    assert.equal(socket.closed, true);
  } finally {
    host.dispose();
  }
});

test("host: gemini written reply mode drops spoken audio, emits reply text and stops playback when toggled", async () => {
  const sink = hostSink();
  const capture = fakeCapture();
  const tts = fakeTts();
  const sockets: FakeSocket[] = [];
  const store = new FileMemoryStore(null, null);
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: null,
    memoryStore: store,
    emit: sink.emit,
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      geminiSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
  });
  try {
    configureGeminiHost(host, { voice: { speakReplies: false } });
    assert.equal((await host.setVoiceKey("AIza-text-key")).ok, true);
    assert.equal(host.getState().voice.replyMode, "text");
    const { socket } = await startGeminiSession(host, sockets, capture);

    socket.receive({ serverContent: { outputTranscription: { text: "Klasör " } } });
    await waitFor(() =>
      sink.events.some(
        (event) =>
          event.type === "voice" &&
          event.event.kind === "reply_partial" &&
          event.event.text === "Klasör",
      ),
    );
    // Written mode: text streams as the reply and the phase turns to thinking, not speaking.
    assert.equal(host.getState().voice.live.phase, "thinking");
    assert.equal(host.getState().voice.speaking, false);

    socket.receive({ serverContent: { outputTranscription: { text: "açıldı" } } });
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "QUJDREVGRw==" } }],
        },
      },
    });
    socket.receive({ serverContent: { turnComplete: true } });
    await waitFor(() =>
      sink.events.some((event) => event.type === "voice" && event.event.kind === "reply"),
    );
    const reply = sink.events.find(
      (event) => event.type === "voice" && event.event.kind === "reply",
    );
    assert.ok(reply && reply.type === "voice" && reply.event.kind === "reply");
    assert.equal(reply.event.text, "Klasör açıldı");
    // No audio or flush was sent to the playback pipeline.
    assert.deepEqual(sink.liveAudio, []);
    assert.equal(tts.spoken.length, 0);
    assert.equal(capture.tts.includes(true), false);
    assert.equal(host.getState().voice.live.phase, "listening");
    assert.equal(host.getState().voice.speaking, false);
    await waitFor(() =>
      store.snapshot().session.entries.some(
        (entry) => entry.role === "assistant" && entry.text === "Klasör açıldı",
      ),
    );

    // Switching to voice mid-session streams audio again.
    assert.equal(host.updateConfig({ voice: { speakReplies: true } }).ok, true);
    assert.equal(host.getState().voice.replyMode, "voice");
    socket.receive({ serverContent: { outputTranscription: { text: "Sesli yanıt" } } });
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "U0dWNA==" } }],
        },
      },
    });
    await waitFor(() => sink.liveAudio.length === 1);
    assert.deepEqual(sink.liveAudio[0], {
      kind: "audio",
      data: "U0dWNA==",
      mimeType: GEMINI_LIVE_OUTPUT_MIME,
    });
    host.handleVoiceCaptureEvent({ type: "playback", playing: true });
    assert.equal(host.getState().voice.live.phase, "speaking");

    // Switching back to written mid-turn stops playback at once; the turn ends as text.
    assert.equal(host.updateConfig({ voice: { speakReplies: false } }).ok, true);
    assert.deepEqual(sink.liveAudio[1], { kind: "stop" });
    assert.equal(host.getState().voice.speaking, false);
    assert.equal(host.getState().voice.live.phase, "thinking");
    assert.equal(capture.tts.at(-1), false);

    socket.receive({ serverContent: { turnComplete: true } });
    await waitFor(() =>
      sink.events.some(
        (event) =>
          event.type === "voice" &&
          event.event.kind === "reply" &&
          event.event.text === "Sesli yanıt",
      ),
    );
    assert.equal(sink.liveAudio.length, 2);
    assert.equal(host.getState().voice.live.phase, "listening");
    assert.equal(host.getState().voice.speaking, false);
    host.stopListening();
  } finally {
    host.dispose();
  }
});

test("host: smart PC audio ducking ducks on loud PC audio while listening, holds through a spoken turn and restores after it", async () => {
  const capture = fakeCapture();
  const tts = fakeTts();
  const helper = fakeHelper();
  const sockets: FakeSocket[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: helper.helper,
    emit: () => {},
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      geminiSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
  });
  try {
    configureGeminiHost(host, {
      voice: {
        duck: {
          enabled: true,
          speaking: true,
          listening: true,
          level: 25,
          threshold: 10,
          restoreDelayMs: 40,
          fadeMs: 0,
          cooldownMs: 80,
          quietReleaseMs: 500,
        },
      },
    });
    assert.equal((await host.setVoiceKey("AIzaSy-test-key-0001")).ok, true);
    const initial = host.getState().voice.duck;
    assert.equal(initial.enabled, true);
    assert.equal(initial.active, false);
    assert.equal(initial.ducked, false);

    const { socket } = await startGeminiSession(host, sockets, capture);
    // Loud PC audio (music/video) engages the mask holder after two polls.
    helper.audio.peak = 0.35;
    await waitFor(() => host.getState().voice.duck.ducked === true, 3000);
    assert.ok(Math.abs(helper.audio.volume - 0.2) < 1e-9, `volume ${helper.audio.volume}`);
    assert.equal(helper.audio.saved, 0.8);
    assert.equal(host.getState().voice.duck.reason, "pc_audio");
    assert.equal(host.getState().voice.duck.holders.mask, true);
    assert.equal(host.getState().voice.duck.pcAudio, true);

    // The user speaks: the turn holder pins the duck through the turn.
    socket.receive({ voiceActivity: { type: "ACTIVITY_START" } });
    await waitFor(() => host.getState().voice.live.phase === "hearing");
    assert.equal(host.getState().voice.duck.holders.turn, true);
    assert.equal(host.getState().voice.duck.holders.mask, true);
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "QUJDREVGRw==" } }],
        },
      },
    });
    await waitFor(() => host.getState().voice.live.phase === "speaking");
    assert.equal(host.getState().voice.duck.holders.speech, true);
    assert.equal(helper.audio.ducked, true);

    // The music stops during the reply; playback ends and the turn completes.
    helper.audio.peak = 0;
    host.handleVoiceCaptureEvent({ type: "playback", playing: true });
    socket.receive({ serverContent: { turnComplete: true } });
    host.handleVoiceCaptureEvent({ type: "playback", playing: false });
    await waitFor(() => host.getState().voice.live.phase === "listening");
    assert.equal(host.getState().voice.duck.holders.mask, false);
    await waitFor(() => helper.audio.restoreCalls.length >= 1, 3000);
    await waitFor(() => host.getState().voice.duck.ducked === false, 1000);
    assert.equal(helper.audio.volume, 0.8);
    assert.equal(host.getState().voice.duck.active, false);
    host.stopListening();
    await waitFor(() => host.getState().voice.live.active === false);
    assert.equal(helper.audio.ducked, false);
  } finally {
    host.dispose();
  }
});

test("host: local TTS ducks while speaking and dispose restores a still-active duck immediately", async () => {
  const helper = fakeHelper();
  let resolveSpeak: ((value: {
    backend: string;
    voice: string;
    elapsedMs: number;
    skipped: boolean;
    textLength: number;
  }) => void) | null = null;
  const slowTts: TtsEngine = {
    backend: "fake-tts",
    speak(text: string) {
      return new Promise((resolve) => {
        resolveSpeak = resolve;
        void text;
      });
    },
    stop() {},
    dispose() {},
  };
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: helper.helper,
    emit: () => {},
    voice: { createTts: () => slowTts, createCapture: () => fakeCapture().controller },
  });
  try {
    assert.equal(
      host.updateConfig({
        voice: {
          duck: { restoreDelayMs: 5000, fadeMs: 0, level: 20 },
          speakReplies: true,
        },
      }).ok,
      true,
    );
    const speaking = host.speak("Merhaba abicim");
    await waitFor(() => helper.audio.ducked === true);
    assert.ok(Math.abs(helper.audio.volume - 0.16) < 1e-9, `volume ${helper.audio.volume}`);
    assert.equal(host.getState().voice.duck.reason, "speaking");
    assert.equal(host.getState().voice.duck.holders.speech, true);
    assert.equal(host.getState().voice.speaking, true);
    // dispose() must not wait out the 5 s restore delay.
    host.dispose();
    await waitFor(() => helper.audio.restoreCalls.length >= 1, 1000);
    assert.equal(helper.audio.volume, 0.8);
    assert.equal(helper.audio.ducked, false);
    resolveSpeak?.({
      backend: "fake-tts",
      voice: "Fake Voice",
      elapsedMs: 1,
      skipped: false,
      textLength: 13,
    });
    await speaking;
  } finally {
    host.dispose();
  }
});

test("host: goAway waits for the active turn instead of renewing the socket mid-reply", async () => {
  const sink = hostSink();
  const capture = fakeCapture();
  const tts = fakeTts();
  const helper = fakeHelper();
  const sockets: FakeSocket[] = [];
  const host = new AgentHost({
    configPath: testConfigPath(),
    helper: helper.helper,
    emit: sink.emit,
    voice: {
      createTts: () => tts.engine,
      createCapture: () => capture.controller,
      geminiSocketFactory: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    },
  });
  try {
    configureGeminiHost(host, { voice: { speakReplies: true } });
    assert.equal((await host.setVoiceKey("AIzaSy-test-key-0001")).ok, true);
    const { socket } = await startGeminiSession(host, sockets, capture);
    // The server starts streaming a reply, then announces goAway mid-turn.
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: GEMINI_LIVE_OUTPUT_MIME, data: "QUJDRA==" } }],
        },
      },
    });
    await waitFor(() => host.getState().voice.live.phase === "speaking");
    assert.equal(sink.liveAudio.at(-1)?.kind, "audio");
    socket.receive({
      sessionResumptionUpdate: { resumable: true, newHandle: "resume-turn" },
      goAway: { timeLeft: "5s" },
    });
    await sleep(40);
    assert.equal(sockets.length, 1);
    assert.equal(socket.closed, false);
    // The renderer reports playback start, then a gap ends playback before
    // turnComplete arrives. The socket must stay open: the turn is not done.
    host.handleVoiceCaptureEvent({ type: "playback", playing: true });
    host.handleVoiceCaptureEvent({ type: "playback", playing: false });
    await waitFor(() => host.getState().voice.live.phase === "listening");
    await sleep(60);
    assert.equal(sockets.length, 1);
    assert.equal(socket.closed, false);
    // A later chunk of the same turn still arrives on the original socket.
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: GEMINI_LIVE_OUTPUT_MIME, data: "QUJDREVG" } }],
        },
      },
    });
    await waitFor(() => host.getState().voice.live.phase === "speaking");
    assert.equal(socket.closed, false);
    host.handleVoiceCaptureEvent({ type: "playback", playing: true });
    // turnComplete ends the turn, sends the flush, and only then allows renewal.
    socket.receive({ serverContent: { turnComplete: true } });
    await waitFor(() => sink.liveAudio.at(-1)?.kind === "flush");
    host.handleVoiceCaptureEvent({ type: "playback", playing: false });
    await waitFor(() => sockets.length === 2);
    assert.equal(socket.closed, true);
    const renewed = sockets[1]!;
    renewed.open();
    await waitFor(() => renewed.frames("setup").length === 1);
    assert.deepEqual(renewed.frames("setup")[0]!.sessionResumption, { handle: "resume-turn" });
    host.stopListening();
  } finally {
    host.dispose();
  }
});
