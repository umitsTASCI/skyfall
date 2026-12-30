import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import type { AppEvent, Connection, VoiceState, WhisperStatus } from '../shared/types.ts';
import { isLocalUrl } from '../shared/presets.ts';
import type { HelperClient } from './helper.ts';
import type { Store } from './store.ts';
import type { OverlayController } from './overlay.ts';
import { tmpDir, whisperDir } from './paths.ts';
import { ProviderError, transcribeCloud } from './providers.ts';

const WHISPER_RELEASE_URL = 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907';
const WHISPER_MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin';
const WHISPER_ZIP_MIN = 2_000_000;
const WHISPER_MODEL_MIN = 10_000_000;
const MAX_RECORDING_MS = 60_000;

/** Prebuilt whisper.cpp engine archive for this platform, when upstream ships one. */
function whisperEngineAsset(): { name: string; kind: 'zip' | 'tar' } {
  if (process.platform === 'win32') return { name: 'whisper-bin-x64.zip', kind: 'zip' };
  if (process.platform === 'linux') {
    return { name: process.arch === 'arm64' ? 'whisper-bin-ubuntu-arm64.tar.gz' : 'whisper-bin-ubuntu-x64.tar.gz', kind: 'tar' };
  }
  return { name: '', kind: 'tar' };
}

function canExecute(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(names: string[]): string | null {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extra = process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [];
  for (const name of names) {
    for (const dir of [...dirs, ...extra]) {
      const p = path.join(dir, name);
      if (canExecute(p)) return p;
    }
  }
  return null;
}

function findWhisperCli(): string | null {
  const root = whisperDir();
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    candidates.push(
      path.join(root, 'bin', 'whisper-cli.exe'),
      path.join(root, 'bin', 'Release', 'whisper-cli.exe'),
      path.join(root, 'extract', 'Release', 'whisper-cli.exe'),
      path.join(root, 'extract', 'whisper-cli.exe'),
    );
  } else {
    candidates.push(path.join(root, 'bin', 'whisper-cli'), path.join(root, 'extract', 'whisper-cli'));
    const extract = path.join(root, 'extract');
    try {
      for (const entry of fs.readdirSync(extract, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        // Upstream Linux tarballs unpack into whisper-bin-ubuntu-<arch>/whisper-cli with their libraries alongside.
        candidates.push(path.join(extract, entry.name, 'whisper-cli'), path.join(extract, entry.name, 'build', 'bin', 'whisper-cli'));
      }
    } catch {
      /* nothing extracted yet */
    }
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && canExecute(c)) return c;
    } catch {
      /* ignore */
    }
  }
  // macOS has no upstream CLI binary; a Homebrew or user-installed whisper-cli works with the local model.
  if (process.platform !== 'win32') {
    const onPath = findOnPath(process.platform === 'darwin' ? ['whisper-cli', 'whisper-cpp', 'whisper'] : ['whisper-cli']);
    if (onPath) return onPath;
  }
  return null;
}

function modelPath(): string {
  return path.join(whisperDir(), 'models', 'ggml-base-q5_1.bin');
}

function modelReady(): boolean {
  try {
    return fs.statSync(modelPath()).size >= WHISPER_MODEL_MIN;
  } catch {
    return false;
  }
}

function runCommand(file: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (process.platform === 'linux') {
      // whisper-cli from the Linux archive loads its shared libraries from its own folder.
      const dir = path.dirname(file);
      env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${dir}:${env.LD_LIBRARY_PATH}` : dir;
    }
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? Number((err as { code?: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

async function downloadTo(url: string, dest: string, onProgress: (received: number, total: number) => void, signal?: AbortSignal): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'Skyfall/2.0' }, signal });
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}).`);
  const total = Number(res.headers.get('content-length')) || 0;
  const part = `${dest}.part`;
  const ws = fs.createWriteStream(part);
  const reader = res.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        received += value.length;
        if (!ws.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) await once(ws, 'drain');
        onProgress(received, total);
      }
    }
  } catch (e) {
    ws.destroy();
    throw e;
  }
  ws.end();
  await once(ws, 'finish');
  fs.renameSync(part, dest);
}

/** Downloads and unpacks whisper.cpp + a small multilingual model on first use. */
export class WhisperInstaller {
  private status: WhisperStatus = { installed: false, downloading: false, progress: 0 };
  private installing: Promise<void> | null = null;
  private onUpdate: (status: WhisperStatus) => void;

  constructor(onUpdate: (status: WhisperStatus) => void) {
    this.onUpdate = onUpdate;
    this.refresh();
  }

  private refresh(): void {
    const installed = Boolean(findWhisperCli()) && modelReady();
    this.status = { ...this.status, installed, progress: installed ? 100 : this.status.downloading ? this.status.progress : 0 };
  }

  getStatus(): WhisperStatus {
    if (!this.status.downloading) this.refresh();
    return { ...this.status };
  }

  private emit(patch: Partial<WhisperStatus>): void {
    this.status = { ...this.status, ...patch };
    this.onUpdate({ ...this.status });
  }

  install(): Promise<void> {
    if (this.installing) return this.installing;
    if (findWhisperCli() && modelReady()) {
      this.emit({ installed: true, downloading: false, progress: 100, message: undefined });
      return Promise.resolve();
    }
    this.installing = this.doInstall()
      .then(() => {
        this.emit({ installed: true, downloading: false, progress: 100, message: undefined });
      })
      .catch((e) => {
        const msg = (e as Error).message || 'Download failed.';
        this.emit({ downloading: false, message: msg });
        throw e;
      })
      .finally(() => {
        this.installing = null;
      });
    return this.installing;
  }

  private async doInstall(): Promise<void> {
    const dir = whisperDir();
    fs.mkdirSync(dir, { recursive: true });
    this.emit({ downloading: true, installed: false, progress: 0, message: 'Downloading speech engine…' });

    let cli = findWhisperCli();
    if (!cli) {
      if (process.platform === 'darwin') {
        throw new Error('Local Whisper on macOS needs the whisper-cli tool. Run "brew install whisper-cpp" in Terminal, then try again.');
      }
      const asset = whisperEngineAsset();
      const archive = path.join(dir, asset.name);
      let archiveOk = false;
      try {
        archiveOk = fs.statSync(archive).size >= WHISPER_ZIP_MIN;
      } catch {
        archiveOk = false;
      }
      if (!archiveOk) {
        const expectedSize = asset.kind === 'zip' ? 9_168_428 : process.arch === 'arm64' ? 4_623_550 : 10_413_708;
        await downloadTo(`${WHISPER_RELEASE_URL}/${asset.name}`, archive, (received, total) => {
          const frac = total > 0 ? Math.min(1, received / total) : Math.min(1, received / (expectedSize * 1.05));
          this.emit({ progress: Math.round(frac * 15), message: 'Downloading speech engine…' });
        });
      }
      this.emit({ progress: 16, message: 'Unpacking speech engine…' });
      const extractDir = path.join(dir, 'extract');
      fs.mkdirSync(extractDir, { recursive: true });
      let code = 1;
      if (asset.kind === 'zip') {
        const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
        const res = await runCommand(tar, ['-xf', archive, '-C', extractDir], 120_000);
        code = res.code;
        if (code !== 0) code = (await runCommand('tar.exe', ['-xf', archive, '-C', extractDir], 120_000)).code;
      } else {
        code = (await runCommand('tar', ['-xf', archive, '-C', extractDir], 180_000)).code;
      }
      if (code !== 0) throw new Error('Could not unpack the speech engine download.');
      cli = findWhisperCli();
      if (!cli) throw new Error(asset.kind === 'zip' ? 'The speech engine download did not contain whisper-cli.exe.' : 'The speech engine download did not contain whisper-cli.');
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(cli, 0o755);
        } catch {
          /* ignore */
        }
      }
    }

    if (!modelReady()) {
      this.emit({ progress: 20, message: 'Downloading speech model…' });
      await downloadTo(WHISPER_MODEL_URL, modelPath(), (received, total) => {
        const expected = total > 0 ? total : 59_707_625;
        const frac = Math.min(1, received / expected);
        this.emit({ progress: Math.round(18 + frac * 80), message: 'Downloading speech model…' });
      });
      if (!modelReady()) throw new Error('The speech model download was incomplete.');
    }
  }
}

export interface VoiceDeps {
  helper: HelperClient;
  store: Store;
  overlay: OverlayController;
  emit: (event: AppEvent) => void;
  sendRecord: (jobId: number, stop: boolean) => void;
  onTaskTranscript: (text: string) => void;
}

const EMPTY_VOICE: VoiceState = { listening: false, target: null, transcribing: false, lastError: null };

/** Records speech in the hidden recorder window, transcribes it locally or in the cloud, and speaks replies. */
export class VoiceService {
  private deps: VoiceDeps;
  whisper: WhisperInstaller;
  private state: VoiceState = { ...EMPTY_VOICE };
  private jobId = 0;
  private activeJob = 0;
  private timer: NodeJS.Timeout | null = null;
  private pendingTarget: 'composer' | 'task' = 'composer';

  constructor(deps: VoiceDeps) {
    this.deps = deps;
    this.whisper = new WhisperInstaller((status) => this.deps.emit({ type: 'download', payload: status }));
  }

  getState(): VoiceState {
    return { ...this.state };
  }

  getWhisperStatus(): WhisperStatus {
    return this.whisper.getStatus();
  }

  private setState(patch: Partial<VoiceState>): void {
    this.state = { ...this.state, ...patch };
    this.deps.emit({ type: 'voice', payload: { ...this.state } });
  }

  private localReady(): boolean {
    return Boolean(findWhisperCli()) && modelReady();
  }

  private cloudConnection(): Connection | null {
    const settings = this.deps.store.getSettings();
    const chosen = settings.stt.cloudConnectionId ? this.deps.store.getConnection(settings.stt.cloudConnectionId) : null;
    if (chosen && chosen.kind === 'openai') return chosen;
    const active = this.deps.store.getActiveConnection();
    if (active && active.kind === 'openai') return active;
    return this.deps.store.getSettings().connections.find((c) => c.kind === 'openai') ?? null;
  }

  private cloudReady(): boolean {
    if (!this.deps.store.getSettings().audioConsent) return false;
    const conn = this.cloudConnection();
    if (!conn) return false;
    if (isLocalUrl(conn.baseUrl)) return true;
    return Boolean(this.deps.store.getKey(conn.keyId));
  }

  /** Which engine would handle the next recording, given settings and install state. */
  private resolveEngine(): 'local' | 'cloud' | null {
    const s = this.deps.store.getSettings();
    const local = this.localReady();
    if (s.stt.engine === 'off') return null;
    if (s.stt.engine === 'local') return local ? 'local' : null;
    if (s.stt.engine === 'cloud') return this.cloudReady() ? 'cloud' : null;
    if (local) return 'local';
    if (this.cloudReady()) return 'cloud';
    return null;
  }

  private sttNotReadyMessage(): string {
    const s = this.deps.store.getSettings();
    if (s.stt.engine === 'off') return 'Voice input is turned off in Settings.';
    if (!s.audioConsent) return 'Voice input needs your permission first. Allow the microphone in Settings → Voice.';
    if (s.stt.engine === 'cloud') return 'Cloud speech-to-text needs an OpenAI-compatible connection with an API key, or switch to Local.';
    if (s.stt.engine === 'local') return 'The local speech model is not installed yet. Download it in Settings → Voice.';
    return 'Voice needs a speech engine: download the local Whisper model in Settings → Voice, or connect an OpenAI-compatible provider for cloud transcription.';
  }

  start(target: 'composer' | 'task'): { ok: boolean; error?: string; code?: string } {
    if (this.state.listening || this.state.transcribing) return { ok: false, error: 'Skyfall is already listening or transcribing.', code: 'busy' };
    const s = this.deps.store.getSettings();
    if (!s.audioConsent) {
      const error = this.sttNotReadyMessage();
      this.setState({ lastError: error });
      return { ok: false, error, code: 'consent' };
    }
    const engine = this.resolveEngine();
    if (!engine) {
      const error = this.sttNotReadyMessage();
      this.setState({ lastError: error });
      return { ok: false, error, code: 'stt-not-ready' };
    }
    this.jobId++;
    this.activeJob = this.jobId;
    this.pendingTarget = target;
    this.setState({ listening: true, target, transcribing: false, lastError: null });
    this.deps.overlay.setHud({ kind: 'listening', text: target === 'task' ? 'Listening… release to send' : 'Listening…' });
    this.deps.sendRecord(this.activeJob, false);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop(), MAX_RECORDING_MS);
    return { ok: true };
  }

  stop(): { ok: boolean } {
    if (!this.state.listening) return { ok: false };
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.setState({ listening: false, transcribing: true });
    this.deps.overlay.setHud({ kind: 'thinking', text: 'Transcribing…' });
    this.deps.sendRecord(this.activeJob, true);
    // Safety: if the recorder never delivers audio, recover after 20s.
    setTimeout(() => {
      if (this.state.transcribing && this.activeJob === this.jobId) {
        this.activeJob = 0;
        this.setState({ transcribing: false, target: null });
        this.deps.overlay.setHud(null);
      }
    }, 20000);
    return { ok: true };
  }

  cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const wasRecording = this.state.listening;
    this.activeJob = 0;
    this.jobId++;
    this.setState({ listening: false, transcribing: false, target: null });
    this.deps.overlay.setHud(null);
    // Tell the hidden recorder to release the microphone; jobId 0 means "discard".
    if (wasRecording) this.deps.sendRecord(0, true);
  }

  /** Called when the recorder window returns a finished recording. */
  async handleAudio(jobId: unknown, wavBase64: unknown, recorderError?: string): Promise<{ ok: boolean; error?: string }> {
    if (typeof jobId !== 'number' || jobId !== this.activeJob) return { ok: false, error: 'stale' };
    const target = this.pendingTarget;
    this.activeJob = 0;
    try {
      if (recorderError) throw new ProviderError(recorderError);
      const wav = Buffer.from(String(wavBase64 ?? ''), 'base64');
      if (wav.length < 4000) throw new ProviderError('I did not catch anything. Hold the shortcut a little longer and speak clearly.');
      const text = await this.transcribe(wav);
      if (!text) throw new ProviderError('I did not catch any words. Try again a little closer to the microphone.');
      this.setState({ listening: false, transcribing: false, target: null, lastError: null });
      this.deps.overlay.setHud(null);
      this.deps.emit({ type: 'transcript', payload: { text, target } });
      if (target === 'task') this.deps.onTaskTranscript(text);
      return { ok: true };
    } catch (e) {
      const message = (e as Error).message || 'Transcription failed.';
      this.setState({ listening: false, transcribing: false, target: null, lastError: message });
      this.deps.overlay.setHud(null);
      this.deps.emit({ type: 'toast', payload: { kind: 'error', text: message } });
      return { ok: false, error: message };
    }
  }

  async transcribe(wav: Buffer): Promise<string> {
    const engine = this.resolveEngine();
    if (!engine) throw new ProviderError(this.sttNotReadyMessage());
    if (engine === 'cloud') return this.transcribeInCloud(wav);
    return this.transcribeLocally(wav);
  }

  private async transcribeLocally(wav: Buffer): Promise<string> {
    const cli = findWhisperCli();
    if (!cli || !modelReady()) throw new ProviderError(this.sttNotReadyMessage());
    const work = path.join(tmpDir(), 'voice');
    fs.mkdirSync(work, { recursive: true });
    const wavFile = path.join(work, 'speech-input.wav');
    const outPrefix = path.join(work, 'speech-output');
    fs.writeFileSync(wavFile, wav);
    const s = this.deps.store.getSettings();
    const lang = s.stt.language && s.stt.language !== 'auto' ? s.stt.language : 'auto';
    const threads = Math.max(2, Math.min(8, Math.floor((await import('node:os')).cpus().length / 2) || 4));
    const args = ['-m', modelPath(), '-f', wavFile, '-l', lang, '-nt', '-np', '-otxt', '-of', outPrefix, '-t', String(threads)];
    const res = await runCommand(cli, args, 90_000);
    let text = '';
    try {
      text = fs.readFileSync(`${outPrefix}.txt`, 'utf8');
    } catch {
      text = res.stdout;
    }
    text = cleanTranscript(text);
    if (!text && res.code !== 0) {
      throw new ProviderError(`Local transcription failed: ${(res.stderr || 'whisper-cli error').split(/\r?\n/).filter(Boolean).slice(-1)[0]?.slice(0, 200)}`);
    }
    return text;
  }

  private async transcribeInCloud(wav: Buffer): Promise<string> {
    const conn = this.cloudConnection();
    if (!conn) throw new ProviderError('Cloud speech-to-text needs an OpenAI-compatible connection.');
    const key = this.deps.store.getKey(conn.keyId);
    if (!isLocalUrl(conn.baseUrl) && !key) throw new ProviderError('The cloud speech connection has no API key. Add one in Settings.');
    const s = this.deps.store.getSettings();
    const text = await transcribeCloud(conn, key, wav, s.stt.cloudModel, s.stt.language);
    return cleanTranscript(text);
  }

  // ---- Spoken replies --------------------------------------------------------

  speak(text: string): void {
    const s = this.deps.store.getSettings();
    if (!s.speakReplies || !text.trim()) return;
    this.deps.helper
      .callIfRunning('speak', { text: text.slice(0, 1500), voice: s.speechVoice, rate: s.speechRate }, 8000)
      ?.catch(() => {});
  }

  stopSpeaking(): void {
    this.deps.helper.callIfRunning('stop_speaking', {}, 3000)?.catch(() => {});
  }

  async listVoices(): Promise<string[]> {
    try {
      const res = await this.deps.helper.call<{ voices: string[] }>('voices', {}, 10000);
      return res.voices ?? [];
    } catch {
      return [];
    }
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.activeJob = 0;
  }
}

function cleanTranscript(raw: string): string {
  let text = raw.replace(/\u001b\[[0-9;]*m/g, '');
  text = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\[[A-Z_ ]+\]$/.test(l) && !/^\(.*\)$/.test(l))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  // whisper.cpp sometimes annotates non-speech sounds.
  text = text.replace(/\[(BLANK_AUDIO|SILENCE|MUSIC|NOISE|INAUDIBLE)\]/gi, '').replace(/\s+/g, ' ').trim();
  if (/^[\s.,!?…-]*$/.test(text)) return '';
  return text;
}
