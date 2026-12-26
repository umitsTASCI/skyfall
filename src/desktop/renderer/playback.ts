// Gemini Live spoken replies arrive as base64 24 kHz mono PCM16 chunks.
// This player decodes them in memory and schedules them gaplessly through Web
// Audio. Nothing is written to disk and no SAPI engine is involved, so cloud
// replies are never spoken twice.

const OUTPUT_SAMPLE_RATE = 24000;
// Slightly larger jitter buffer: the first chunk of a reply starts 30 ms out
// instead of 15 ms so a busy main thread cannot underrun the opening word.
const START_LEAD_SECONDS = 0.03;
// A reply is one continuous utterance even if the network delivers its chunks
// unevenly. Ending playback after a single short gap made the host flip to
// "listening" between chunks (and risked renewing the socket mid-reply), which
// cut the voice off. Only a real stall longer than this counts as the end
// while the turn has not been flushed yet; after flush the tail plays out and
// ends immediately.
const END_HANGOVER_MS = 450;

function decodePcm16Base64(data: string): Float32Array | null {
  if (typeof data !== "string" || data.length < 4) return null;
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    return null;
  }
  const byteLength = binary.length;
  if (byteLength < 2) return null;
  const samples = Math.floor(byteLength / 2);
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) bytes[i] = binary.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const value = view.getInt16(i * 2, true);
    out[i] = value < 0 ? value / 0x8000 : value / 0x7fff;
  }
  return out;
}

export interface LivePcmPlayerCallbacks {
  onStateChange?(playing: boolean): void;
}

export class LivePcmPlayer {
  private readonly callbacks: LivePcmPlayerCallbacks;
  private ctx: AudioContext | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private nextTime = 0;
  private playing = false;
  private flushed = false;
  private endTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(callbacks: LivePcmPlayerCallbacks = {}) {
    this.callbacks = callbacks;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx && this.ctx.state !== "closed") return this.ctx;
    try {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      this.ctx = new Ctor({ latencyHint: "interactive" });
    } catch {
      this.ctx = null;
    }
    return this.ctx;
  }

  // Returns true when the chunk was actually scheduled. The renderer uses this
  // to gate the microphone stream toward the cloud while playback is active.
  enqueue(dataBase64: string, mimeType?: string): boolean {
    if (mimeType && !/^audio\/pcm/i.test(mimeType)) return false;
    const samples = decodePcm16Base64(dataBase64);
    if (!samples || samples.length === 0) return false;
    const ctx = this.ensureContext();
    if (!ctx) return false;
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    let buffer: AudioBuffer;
    try {
      buffer = ctx.createBuffer(1, samples.length, OUTPUT_SAMPLE_RATE);
      buffer.getChannelData(0).set(samples);
    } catch {
      return false;
    }
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime + START_LEAD_SECONDS, this.nextTime);
    this.nextTime = startAt + buffer.duration;
    this.flushed = false;
    this.sources.add(source);
    source.onended = () => {
      try {
        source.disconnect();
      } catch {
        // Ignore teardown races.
      }
      this.sources.delete(source);
      if (this.sources.size === 0) this.scheduleEndCheck();
    };
    try {
      source.start(startAt);
    } catch {
      this.sources.delete(source);
      return false;
    }
    this.setPlaying(true);
    return true;
  }

  // Model turn finished: once scheduled audio drains, report idle immediately.
  flush(): void {
    this.flushed = true;
    if (this.sources.size === 0) this.finish();
  }

  // Barge-in, cancel or session teardown: cut audio instantly.
  stop(): void {
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Already stopped.
      }
      try {
        source.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }
    this.sources.clear();
    this.nextTime = 0;
    this.flushed = false;
    this.setPlaying(false);
  }

  private scheduleEndCheck(): void {
    if (this.flushed) {
      this.finish();
      return;
    }
    // Small hangover: a brief gap between network chunks is still the same reply.
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = setTimeout(() => {
      this.endTimer = null;
      if (this.sources.size === 0) this.finish();
    }, END_HANGOVER_MS);
  }

  private finish(): void {
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    this.nextTime = 0;
    this.flushed = false;
    this.setPlaying(false);
  }

  private setPlaying(playing: boolean): void {
    if (this.playing === playing) return;
    this.playing = playing;
    try {
      this.callbacks.onStateChange?.(playing);
    } catch {
      // Playback state listeners must never break audio.
    }
  }
}
