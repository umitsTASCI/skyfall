import { lx } from "./i18n.ts";

// Renderer-side microphone capture, voice activity detection and WAV
// encoding for Skyfall's continuous live voice loop. Audio stays in memory:
// float samples are turned into 16 kHz mono PCM16 WAV and handed to the main
// process over authenticated IPC, which transcribes locally with whisper.cpp.

export interface VoiceAudioSettings {
  silenceMs: number;
  minSpeechMs: number;
  maxUtteranceMs: number;
  partials: boolean;
  partialIntervalMs: number;
  bargeIn: boolean;
  effects: boolean;
  // Cloud Live sessions stream raw 16 kHz mono PCM16 chunks instead of WAVs.
  streamAudio?: boolean;
}

export interface VoiceAudioCallbacks {
  onLevel(level: { rms: number; peak: number; speaking: boolean }): void;
  onSpeechStart(): void;
  onPartial(wavBase64: string, durationMs: number): void;
  onUtterance(
    wavBase64: string,
    durationMs: number,
    reason: "silence" | "max_duration" | "stop",
  ): void;
  onAudioChunk?(pcmBase64: string): void;
  onError(code: string, message: string): void;
  onStopped(): void;
}

export const DEFAULT_VOICE_AUDIO_SETTINGS: VoiceAudioSettings = {
  silenceMs: 600,
  minSpeechMs: 250,
  maxUtteranceMs: 15000,
  partials: true,
  partialIntervalMs: 300,
  bargeIn: true,
  effects: true,
};

const TARGET_SAMPLE_RATE = 16000;
// 1024 samples at 48 kHz ≈ 21 ms, keeping mic-to-server latency low.
const PROCESSOR_BUFFER = 1024;
const PRE_ROLL_CHUNKS = 6;
const MIN_NOISE_FLOOR = 0.002;
// Cap the adaptive floor so steady room noise raises the gate instead of
// triggering it forever; the cap keeps normal near-mic speech detectable.
const MAX_NOISE_FLOOR = 0.016;
const START_THRESHOLD_MIN = 0.02;
const KEEP_THRESHOLD_MIN = 0.008;
// Voice must persist across consecutive 21 ms chunks so clicks, doors and
// short coughs cannot open a recording.
const SPEECH_CONFIRM_CHUNKS = 3;
const BARGE_IN_CONFIRM_CHUNKS = 4;
const NOISE_WINDOW_CHUNKS = 32;
const NOISE_SEED_CHUNKS = 8;
const NOISE_PERCENTILE = 0.2;
// Filter rumble, fans and desk thumps below speech before gating on energy.
const HIGH_PASS_HZ = 90;

export type VoiceCueKind = "listen" | "stop" | "heard" | "sent" | "wake" | "error";

let cueContext: AudioContext | null = null;

// Soft, synthesized UI cues (no assets, no network). Very low gain so they
// never mask speech or cause echo loops.
export function playVoiceCue(kind: VoiceCueKind, enabled = true): void {
  if (!enabled) return;
  try {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    if (!cueContext || cueContext.state === "closed") cueContext = new Ctor();
    const ctx = cueContext;
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    const notes: Record<VoiceCueKind, [number, number, number]> = {
      listen: [520, 780, 0.11],
      stop: [700, 440, 0.1],
      heard: [640, 640, 0.045],
      sent: [660, 990, 0.09],
      wake: [780, 1040, 0.1],
      error: [300, 210, 0.16],
    };
    const [startHz, endHz, duration] = notes[kind];
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(startHz, now);
    osc.frequency.exponentialRampToValueAtTime(Math.max(40, endHz), now + duration);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.035, now + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
    osc.onended = () => {
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        // Ignore teardown races.
      }
    };
  } catch {
    // Audio cues are best effort; capture must keep working without them.
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + step));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore track stop errors.
    }
  }
}

// Downsamples captured float chunks to 16 kHz mono PCM16 samples.
export function downsamplePcm16(chunks: Float32Array[], inputRate: number): Int16Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  if (total === 0) return new Int16Array(0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  const ratio = inputRate > 0 ? inputRate / TARGET_SAMPLE_RATE : 3;
  const outLength = Math.max(1, Math.floor(total / ratio));
  const pcm = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(total, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += merged[j] ?? 0;
    const sample = sum / (end - start);
    const clamped = Math.max(-1, Math.min(1, sample));
    pcm[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return pcm;
}

// Raw 16 kHz mono PCM16 (base64) for Gemini Live streaming input.
export function encodePcm16Base64(chunks: Float32Array[], inputRate: number): string {
  const pcm = downsamplePcm16(chunks, inputRate);
  if (pcm.length === 0) return "";
  return encodeBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
}

// Downsamples captured float chunks to 16 kHz mono PCM16 WAV (base64).
export function encodeWavBase64(chunks: Float32Array[], inputRate: number): string {
  const pcm = downsamplePcm16(chunks, inputRate);
  if (pcm.length === 0) return "";
  const buffer = new ArrayBuffer(44 + pcm.byteLength);
  const view = new DataView(buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, pcm.byteLength, true);
  new Uint8Array(buffer, 44).set(new Uint8Array(pcm.buffer));
  return encodeBase64(new Uint8Array(buffer));
}

export class VoiceAudioEngine {
  private readonly callbacks: VoiceAudioCallbacks;
  private settings: VoiceAudioSettings = { ...DEFAULT_VOICE_AUDIO_SETTINGS };
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private sink: GainNode | null = null;
  private active = false;
  private starting: Promise<void> | null = null;
  private startToken = 0;
  private muted = false;
  private ttsSpeaking = false;
  // True from the moment a Gemini reply chunk is scheduled until playback has
  // really drained. While set (or ttsSpeaking), mic audio is not streamed to
  // the cloud, so the server cannot mistake Skyfall's own voice or loud PC
  // audio for a user interruption. Local VAD keeps running for barge-in.
  private playbackActive = false;
  private noiseFloor = MIN_NOISE_FLOOR;
  private noiseWindow: number[] = [];
  private hpPrevInput = 0;
  private hpPrevOutput = 0;
  private speaking = false;
  private aboveCount = 0;
  private speechStartAt = 0;
  private lastVoiceAt = 0;
  private lastPartialAt = 0;
  private lastLevelAt = 0;
  private preRoll: Float32Array[] = [];
  private utterance: Float32Array[] = [];
  private utteranceSamples = 0;
  private trackEndedHandler: (() => void) | null = null;

  constructor(callbacks: VoiceAudioCallbacks) {
    this.callbacks = callbacks;
    this.resetNoiseProfile();
  }

  get isActive(): boolean {
    return this.active;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  // Mute blocks outgoing audio (streaming, VAD, partials, levels) while the
  // microphone graph stays open for an instant unmute.
  setMuted(muted: boolean): void {
    const next = muted === true;
    if (this.muted === next) return;
    this.muted = next;
    if (next) {
      this.resetVad(false);
      if (this.active) this.emitLevel(0, 0, false);
    } else {
      this.lastLevelAt = 0;
    }
  }

  start(settings: VoiceAudioSettings): Promise<void> {
    this.settings = { ...DEFAULT_VOICE_AUDIO_SETTINGS, ...settings };
    if (this.active) return Promise.resolve();
    if (this.starting) return this.starting;
    const token = ++this.startToken;
    const run = this.startInternal(token);
    let tracked: Promise<void>;
    tracked = run.finally(() => {
      if (this.starting === tracked) this.starting = null;
    });
    this.starting = tracked;
    return tracked;
  }

  private async startInternal(token: number): Promise<void> {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      throw Object.assign(new Error(lx("Mikrofon API'si kullanılamıyor.")), { code: "mic_unavailable" });
    }
    let stream: MediaStream;
    try {
      const audio: MediaTrackConstraints & { voiceIsolation?: boolean } = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        // Chromium voice isolation keeps the near-field speaker and suppresses
        // background voices/noise; unsupported builds ignore the ideal hint.
        voiceIsolation: true,
        channelCount: 1,
      };
      stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        throw Object.assign(new Error("Mikrofon izni reddedildi."), { code: "mic_denied" });
      }
      if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        throw Object.assign(new Error(lx("Mikrofon bulunamadı.")), { code: "mic_not_found" });
      }
      if (name === "NotReadableError" || name === "TrackStartError") {
        throw Object.assign(new Error(lx("Mikrofon başka bir uygulama tarafından kullanılıyor.")), {
          code: "mic_busy",
        });
      }
      throw Object.assign(
        new Error(error instanceof Error ? error.message : lx("Mikrofon açılamadı.")),
        { code: "mic_failed" },
      );
    }
    // A stop() or a newer start() may have superseded this open while the
    // permission prompt / device acquisition was in flight.
    if (token !== this.startToken) {
      stopTracks(stream);
      throw Object.assign(new Error(lx("Mikrofon başlatma iptal edildi.")), { code: "mic_stopped" });
    }
    let ctx: AudioContext | null = null;
    try {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) throw new Error(lx("Web Audio kullanılamıyor."));
      ctx = new Ctor({ latencyHint: "interactive" });
      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }
      if (token !== this.startToken) {
        throw Object.assign(new Error("Mikrofon başlatma iptal edildi."), { code: "mic_stopped" });
      }
      const activeCtx = ctx;
      const source = activeCtx.createMediaStreamSource(stream);
      const processor = activeCtx.createScriptProcessor(PROCESSOR_BUFFER, 1, 1);
      const sink = activeCtx.createGain();
      sink.gain.value = 0;
      processor.onaudioprocess = (event) => this.onAudio(event);
      source.connect(processor);
      processor.connect(sink);
      sink.connect(activeCtx.destination);
      const track = stream.getAudioTracks()[0];
      const onEnded = () => {
        if (!this.active) return;
        this.cleanup();
        this.callbacks.onStopped();
      };
      this.trackEndedHandler = onEnded;
      track?.addEventListener("ended", onEnded);
      this.ctx = activeCtx;
      this.stream = stream;
      this.source = source;
      this.processor = processor;
      this.sink = sink;
      this.active = true;
      this.ttsSpeaking = false;
      this.playbackActive = false;
      this.resetNoiseProfile();
      this.resetVad(true);
      if (this.settings.effects) playVoiceCue("listen", true);
      this.emitLevel(0, 0, false);
    } catch (error) {
      stopTracks(stream);
      if (ctx) {
        const toClose = ctx;
        ctx = null;
        void toClose.close().catch(() => {});
      }
      if ((error as { code?: unknown } | null)?.code === "mic_stopped") throw error;
      throw Object.assign(
        new Error(error instanceof Error ? error.message : lx("Mikrofon hattı kurulamadı.")),
        { code: "mic_failed" },
      );
    }
  }

  stop(): void {
    // Invalidate any in-flight start so a slow permission/device open cannot
    // resurrect the microphone after the host asked us to stop.
    this.startToken++;
    this.starting = null;
    const wasActive = this.active;
    this.cleanup();
    if (wasActive && this.settings.effects) playVoiceCue("stop", true);
  }

  updateSettings(settings: VoiceAudioSettings): void {
    this.settings = { ...DEFAULT_VOICE_AUDIO_SETTINGS, ...settings };
    if (this.ttsSpeaking && !this.settings.bargeIn && this.speaking) {
      this.resetVad(false);
    }
  }

  // Partial captions only need the tail of the utterance; capping them keeps
  // loopback whisper inference fast so the final transcript never waits long.
  private tailForPartial(inputRate: number): Float32Array[] {
    const maxSamples = Math.max(1, Math.round((inputRate > 0 ? inputRate : TARGET_SAMPLE_RATE) * 5));
    let total = 0;
    for (const chunk of this.utterance) total += chunk.length;
    if (total <= maxSamples) return this.utterance;
    const out: Float32Array[] = [];
    let need = maxSamples;
    for (let i = this.utterance.length - 1; i >= 0 && need > 0; i--) {
      const chunk = this.utterance[i];
      if (!chunk) continue;
      if (chunk.length <= need) {
        out.unshift(chunk);
        need -= chunk.length;
      } else {
        out.unshift(chunk.subarray(chunk.length - need));
        need = 0;
      }
    }
    return out;
  }

  setTtsSpeaking(speaking: boolean): void {
    const next = speaking === true;
    if (this.ttsSpeaking === next) return;
    this.ttsSpeaking = next;
    if (next && !this.settings.bargeIn) {
      // Without barge-in, any speech-shaped energy during TTS is treated as
      // playback echo: drop the in-progress utterance and keep listening.
      if (this.speaking) this.resetVad(false);
    }
    this.aboveCount = 0;
  }

  // Synchronous gate driven by the renderer the instant a Gemini audio chunk
  // is scheduled (and cleared when the player stops), so mic frames never
  // slip to the server during the opening milliseconds of a spoken reply.
  setPlaybackActive(active: boolean): void {
    const next = active === true;
    if (this.playbackActive === next) return;
    this.playbackActive = next;
    if (next) this.aboveCount = 0;
  }

  get isPlaybackActive(): boolean {
    return this.playbackActive;
  }

  private cleanup(): void {
    const track = this.stream?.getAudioTracks()[0];
    if (track && this.trackEndedHandler) {
      try {
        track.removeEventListener("ended", this.trackEndedHandler);
      } catch {
        // Ignore listener teardown races.
      }
    }
    this.trackEndedHandler = null;
    if (this.processor) {
      try {
        this.processor.onaudioprocess = null;
        this.processor.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }
    try {
      this.source?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    try {
      this.sink?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // Ignore track stop errors.
        }
      }
    }
    if (this.ctx) {
      const ctx = this.ctx;
      void ctx.close().catch(() => {});
    }
    this.ctx = null;
    this.stream = null;
    this.source = null;
    this.processor = null;
    this.sink = null;
    this.active = false;
    this.muted = false;
    this.ttsSpeaking = false;
    this.playbackActive = false;
    this.resetNoiseProfile();
    this.resetVad(true);
  }

  private resetNoiseProfile(): void {
    this.noiseWindow = new Array<number>(NOISE_SEED_CHUNKS).fill(MIN_NOISE_FLOOR);
    this.noiseFloor = MIN_NOISE_FLOOR;
    this.hpPrevInput = 0;
    this.hpPrevOutput = 0;
  }

  // A low percentile over the recent ambient window rises with steady room
  // noise but ignores short loud transients. It only samples while idle and
  // not playing TTS, so the user's own voice and speaker echo never raise it.
  private updateNoiseFloor(rms: number): void {
    this.noiseWindow.push(rms);
    if (this.noiseWindow.length > NOISE_WINDOW_CHUNKS) this.noiseWindow.shift();
    const sorted = [...this.noiseWindow].sort((a, b) => a - b);
    const index = Math.floor((sorted.length - 1) * NOISE_PERCENTILE);
    const sample = sorted[index] ?? MIN_NOISE_FLOOR;
    this.noiseFloor = Math.min(MAX_NOISE_FLOOR, Math.max(MIN_NOISE_FLOOR, sample));
  }

  private resetVad(clearPreRoll: boolean): void {
    this.speaking = false;
    this.aboveCount = 0;
    this.speechStartAt = 0;
    this.lastVoiceAt = 0;
    this.lastPartialAt = 0;
    this.utterance = [];
    this.utteranceSamples = 0;
    if (clearPreRoll) this.preRoll = [];
  }

  private emitLevel(rms: number, peak: number, speaking: boolean): void {
    this.lastLevelAt = performance.now();
    try {
      this.callbacks.onLevel({
        rms: Math.min(1, Math.max(0, rms)),
        peak: Math.min(1, Math.max(0, peak)),
        speaking,
      });
    } catch {
      // Level listeners must never break capture.
    }
  }

  private onAudio(event: AudioProcessingEvent): void {
    if (!this.active || !this.ctx) return;
    if (this.muted) return;
    const input = event.inputBuffer.getChannelData(0);
    const now = performance.now();
    const chunk = new Float32Array(input.length);
    chunk.set(input);
    const inputRate = this.ctx.sampleRate > 0 ? this.ctx.sampleRate : 48000;
    const rc = 1 / (2 * Math.PI * HIGH_PASS_HZ);
    const alpha = rc / (rc + 1 / inputRate);
    let sumSquares = 0;
    let filteredSquares = 0;
    let peak = 0;
    for (let i = 0; i < chunk.length; i++) {
      const sample = chunk[i] ?? 0;
      sumSquares += sample * sample;
      const abs = Math.abs(sample);
      if (abs > peak) peak = abs;
      const filtered = alpha * (this.hpPrevOutput + sample - this.hpPrevInput);
      this.hpPrevInput = sample;
      this.hpPrevOutput = filtered;
      filteredSquares += filtered * filtered;
    }
    const rms = Math.sqrt(sumSquares / Math.max(1, chunk.length));
    const voiceRms = Math.sqrt(filteredSquares / Math.max(1, chunk.length));

    // Cloud Live streaming: forward every chunk (~21 ms at 48 kHz) as raw
    // 16 kHz mono PCM16 so Gemini's server VAD hears the continuous mic.
    // While Skyfall is speaking (cloud playback or local SAPI) the stream is
    // gated so the server VAD cannot "hear" the reply echo or loud PC audio and
    // interrupt the model itself. A sustained local barge-in (only possible
    // with bargeIn on) re-opens the stream at once so the user's interrupt is
    // understood without waiting for the stop round-trip.
    const bargeStreaming = this.speaking && this.settings.bargeIn;
    const micGated = (this.ttsSpeaking || this.playbackActive) && !bargeStreaming;
    if (this.settings.streamAudio && this.callbacks.onAudioChunk && !micGated) {
      try {
        const pcm = encodePcm16Base64([chunk], inputRate);
        if (pcm) this.callbacks.onAudioChunk(pcm);
      } catch {
        // Streaming mic frames are best effort and must not stop capture.
      }
    }

    if (!this.speaking && !this.ttsSpeaking && !this.playbackActive) {
      this.updateNoiseFloor(voiceRms);
    }
    let startThreshold = Math.max(START_THRESHOLD_MIN, this.noiseFloor * 3.2);
    let keepThreshold = Math.max(KEEP_THRESHOLD_MIN, this.noiseFloor * 1.9);
    let confirmChunks = SPEECH_CONFIRM_CHUNKS;
    if (this.ttsSpeaking || this.playbackActive) {
      if (!this.settings.bargeIn) {
        startThreshold = 1;
        keepThreshold = 1;
      } else {
        // Barge-in while Skyfall speaks: require clearly louder speech so
        // speaker echo (already attenuated by AEC) cannot interrupt TTS.
        startThreshold = Math.max(startThreshold * 2.2, 0.036);
        keepThreshold = Math.max(keepThreshold * 2.0, 0.026);
        confirmChunks = BARGE_IN_CONFIRM_CHUNKS;
      }
    }

    if (!this.speaking) {
      this.preRoll.push(chunk);
      if (this.preRoll.length > PRE_ROLL_CHUNKS) this.preRoll.shift();
      if (voiceRms >= startThreshold) {
        this.aboveCount++;
        if (this.aboveCount >= confirmChunks) {
          this.speaking = true;
          this.speechStartAt = now;
          this.lastVoiceAt = now;
          this.lastPartialAt = now;
          this.utterance = [...this.preRoll];
          this.utteranceSamples = 0;
          for (const part of this.utterance) this.utteranceSamples += part.length;
          this.preRoll = [];
          this.aboveCount = 0;
          if (this.settings.effects) playVoiceCue("heard", true);
          try {
            this.callbacks.onSpeechStart();
          } catch {
            // Ignore listener errors.
          }
        }
      } else {
        this.aboveCount = 0;
      }
    } else {
      this.utterance.push(chunk);
      this.utteranceSamples += chunk.length;
      if (voiceRms >= keepThreshold) this.lastVoiceAt = now;
      const elapsedMs = now - this.speechStartAt;
      if (now - this.lastVoiceAt >= this.settings.silenceMs) {
        this.finalize("silence", inputRate, now);
      } else if (elapsedMs >= this.settings.maxUtteranceMs) {
        this.finalize("max_duration", inputRate, now);
      } else if (
        this.settings.partials &&
        !this.settings.streamAudio &&
        elapsedMs >= 220 &&
        now - this.lastPartialAt >= this.settings.partialIntervalMs
      ) {
        this.lastPartialAt = now;
        try {
          const wav = encodeWavBase64(this.tailForPartial(inputRate), inputRate);
          if (wav) this.callbacks.onPartial(wav, Math.round(elapsedMs));
        } catch {
          // Partial captions are best effort.
        }
      }
    }

    if (now - this.lastLevelAt >= 33) {
      this.emitLevel(rms, peak, this.speaking);
    }
  }

  private finalize(reason: "silence" | "max_duration", inputRate: number, now: number): void {
    const durationMs = Math.max(0, Math.round(now - this.speechStartAt));
    const chunks = this.utterance;
    this.speaking = false;
    this.aboveCount = 0;
    this.utterance = [];
    this.utteranceSamples = 0;
    this.lastVoiceAt = 0;
    if (durationMs < this.settings.minSpeechMs) {
      this.emitLevel(0, 0, false);
      return;
    }
    if (this.settings.streamAudio) {
      // Gemini owns transcription; no WAV utterance is needed.
      this.emitLevel(0, 0, false);
      return;
    }
    let wav = "";
    try {
      wav = encodeWavBase64(chunks, inputRate);
    } catch {
      wav = "";
    }
    this.emitLevel(0, 0, false);
    if (!wav) return;
    try {
      this.callbacks.onUtterance(wav, durationMs, reason);
    } catch {
      // Listener errors must not break the capture loop.
    }
  }
}
