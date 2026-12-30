// Hidden recorder window. Captures microphone audio, resamples it to 16 kHz mono WAV
// and hands it back to the main process for transcription. Nothing is stored on disk.
import { call, onEvent } from './api.ts';

const SAMPLE_RATE = 16000;
const MAX_RECORD_MS = 60_000;

let activeJob: number | null = null;
let recorder: MediaRecorder | null = null;
let stream: MediaStream | null = null;
let chunks: Blob[] = [];
let pendingStop = false;
let discard = false;
let autoTimer = 0;
let starting = false;

function releaseStream(): void {
  if (stream) {
    try {
      stream.getTracks().forEach((t) => t.stop());
    } catch {
      /* ignore */
    }
  }
  stream = null;
}

function clearAutoTimer(): void {
  if (autoTimer) {
    window.clearTimeout(autoTimer);
    autoTimer = 0;
  }
}

function pickMime(): string {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c)) return c;
    } catch {
      /* keep trying */
    }
  }
  return '';
}

function cancelActive(): void {
  clearAutoTimer();
  discard = true;
  pendingStop = false;
  activeJob = null;
  const rec = recorder;
  recorder = null;
  if (rec) {
    try {
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      if (rec.state !== 'inactive') rec.stop();
    } catch {
      /* ignore */
    }
  }
  chunks = [];
  releaseStream();
}

function reportError(jobId: number, error: string): void {
  void call('voice.audio', { jobId, error }).catch(() => {});
}

async function finalize(jobId: number): Promise<void> {
  clearAutoTimer();
  const blob = new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' });
  chunks = [];
  releaseStream();
  if (discard) return;
  if (!blob.size) {
    if (activeJob === jobId) activeJob = null;
    reportError(jobId, 'The recording was empty. Hold the shortcut a little longer and speak.');
    return;
  }
  try {
    const wav = await blobToWav(blob);
    if (activeJob !== jobId) return;
    activeJob = null;
    const base64 = toBase64(wav);
    await call('voice.audio', { jobId, wavBase64: base64 }).catch(() => {});
  } catch (e) {
    if (activeJob === jobId) activeJob = null;
    reportError(jobId, (e as Error)?.message || 'Could not process the recording.');
  }
}

async function start(jobId: number): Promise<void> {
  // A new recording always supersedes whatever was in flight.
  if (recorder || stream || starting) cancelActive();
  starting = true;
  discard = false;
  pendingStop = false;
  chunks = [];
  activeJob = jobId;

  let media: MediaStream;
  try {
    media = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  } catch (e) {
    starting = false;
    if (activeJob === jobId) {
      activeJob = null;
      const err = e as DOMException;
      const msg =
        err?.name === 'NotAllowedError'
          ? 'Microphone access was denied. Allow the microphone for Skyfall in your system privacy settings.'
          : err?.name === 'NotFoundError'
            ? 'No microphone was found on this PC.'
            : 'Could not open the microphone.';
      reportError(jobId, msg);
    }
    return;
  }

  starting = false;
  // Cancelled or replaced while the permission prompt / device was opening.
  if (activeJob !== jobId || discard) {
    try {
      media.getTracks().forEach((t) => t.stop());
    } catch {
      /* ignore */
    }
    return;
  }

  stream = media;
  try {
    const mime = pickMime();
    const rec = mime ? new MediaRecorder(media, { mimeType: mime, audioBitsPerSecond: 64000 }) : new MediaRecorder(media);
    recorder = rec;
    rec.ondataavailable = (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0 && !discard) chunks.push(ev.data);
    };
    rec.onerror = () => {
      if (activeJob !== jobId) return;
      const current = recorder;
      recorder = null;
      activeJob = null;
      clearAutoTimer();
      try {
        if (current && current.state !== 'inactive') current.stop();
      } catch {
        /* ignore */
      }
      releaseStream();
      reportError(jobId, 'The microphone stopped unexpectedly.');
    };
    rec.onstop = () => {
      if (recorder === rec) recorder = null;
      if (discard) {
        releaseStream();
        return;
      }
      void finalize(jobId);
    };
    rec.start(250);
    // The stop request may have arrived while the microphone was still opening.
    if (pendingStop || activeJob !== jobId) {
      pendingStop = false;
      try {
        if (rec.state !== 'inactive') rec.stop();
      } catch {
        /* ignore */
      }
      return;
    }
    autoTimer = window.setTimeout(() => {
      const current = recorder;
      if (current && current.state === 'recording') {
        try {
          current.stop();
        } catch {
          /* ignore */
        }
      }
    }, MAX_RECORD_MS);
  } catch (e) {
    recorder = null;
    activeJob = null;
    releaseStream();
    reportError(jobId, (e as Error)?.message || 'Could not start the recorder.');
  }
}

function stop(jobId: number): void {
  // A stop for a cancelled job (0) or a different job releases everything silently.
  if (jobId === 0 || activeJob !== jobId) {
    cancelActive();
    return;
  }
  const rec = recorder;
  if (rec && rec.state === 'recording') {
    pendingStop = false;
    clearAutoTimer();
    try {
      rec.stop();
    } catch {
      /* ignore */
    }
  } else {
    // Recorder has not started yet (or is already stopping); remember to stop on start.
    pendingStop = true;
    clearAutoTimer();
  }
}

// ---- Audio helpers ----------------------------------------------------------------------

async function blobToWav(blob: Blob): Promise<Uint8Array> {
  const buf = await blob.arrayBuffer();
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(buf.slice(0));
  } finally {
    void ctx.close().catch(() => {});
  }
  const duration = Math.max(0, decoded.duration);
  const frames = Math.max(1, Math.ceil(duration * SAMPLE_RATE));
  const off = new OfflineAudioContext(1, frames, SAMPLE_RATE);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start(0);
  const rendered = await off.startRendering();
  const samples = rendered.getChannelData(0);
  return encodeWav(samples, SAMPLE_RATE);
}

function encodeWav(samples: Float32Array, rate: number): Uint8Array {
  const bytesPerSample = 2;
  const blockAlign = bytesPerSample;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

function toBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as unknown as number[]);
  }
  return btoa(binary);
}

// ---- Wiring -----------------------------------------------------------------------------

onEvent((ev) => {
  if (ev.type !== 'record') return;
  const { jobId, stop: wantStop } = ev.payload;
  if (wantStop) stop(jobId);
  else void start(jobId);
});
