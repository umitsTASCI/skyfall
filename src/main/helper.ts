import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createInterface, type Interface } from 'node:readline';
import { helperExePath, helperInstallHint } from './paths.ts';

export class HelperError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'HelperError';
    this.code = code;
  }
}

interface Pending {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  cmd: string;
}

export type HelperStatusListener = (ready: boolean, error: string | null) => void;

/**
 * Owns the platform helper child process (Windows .exe, macOS native binary or the
 * Linux Node script run through Electron in Node mode). The helper does the
 * OS-specific work (accessibility, screen capture, physical input, TTS, hotkeys)
 * and talks NDJSON on stdin/stdout.
 */
export class HelperClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: Interface | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private starting: Promise<void> | null = null;
  private stopping = false;
  private stderrTail: string[] = [];
  ready = false;
  lastError: string | null = null;
  helperPid: number | null = null;

  constructor() {
    super();
  }

  exePath(): string {
    return helperExePath();
  }

  exists(): boolean {
    try {
      return fs.existsSync(helperExePath());
    } catch {
      return false;
    }
  }

  private setStatus(ready: boolean, error: string | null): void {
    this.ready = ready;
    this.lastError = error;
    this.emit('status', ready, error);
  }

  async ensure(): Promise<void> {
    if (this.child && this.ready) return;
    if (this.starting) return this.starting;
    this.starting = this.spawnHelper().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private spawnHelper(): Promise<void> {
    return new Promise((resolve, reject) => {
      const exe = helperExePath();
      if (!fs.existsSync(exe)) {
        const message = `Skyfall Helper was not found at ${exe}. ${helperInstallHint()}`;
        this.setStatus(false, message);
        reject(new HelperError('helper-missing', message));
        return;
      }
      this.stderrTail = [];
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        err ? reject(err) : resolve();
      };
      let child: ChildProcessWithoutNullStreams;
      try {
        // The Linux helper is a Node ESM script shipped with the app; Electron runs it in Node mode.
        const script = /\.(?:mjs|cjs|js)$/i.test(exe);
        child = script
          ? spawn(process.execPath, [exe], {
              stdio: ['pipe', 'pipe', 'pipe'],
              windowsHide: true,
              env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            })
          : spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (e) {
        const message = `Skyfall Helper could not start: ${(e as Error).message}`;
        this.setStatus(false, message);
        reject(new HelperError('helper-start-failed', message));
        return;
      }
      this.child = child;
      const timer = setTimeout(() => {
        const detail = this.stderrTail.slice(-2).join(' | ');
        finish(new HelperError('helper-timeout', `Skyfall Helper did not respond in time.${detail ? ` ${detail}` : ''}`));
      }, 15000);

      child.on('error', (err) => {
        const message = `Skyfall Helper could not start: ${err.message}`;
        this.setStatus(false, message);
        finish(new HelperError('helper-start-failed', message));
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        for (const line of chunk.split(/\r?\n/)) {
          if (line.trim()) this.stderrTail.push(line.trim().slice(0, 300));
        }
        if (this.stderrTail.length > 20) this.stderrTail.splice(0, this.stderrTail.length - 20);
      });
      child.on('exit', (code, signal) => {
        const wasReady = this.ready;
        this.child = null;
        this.rl?.close();
        this.rl = null;
        this.helperPid = null;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new HelperError('helper-exited', `Skyfall Helper stopped while running ${p.cmd} (exit ${code ?? signal ?? 'unknown'}).`));
        }
        this.pending.clear();
        const detail = this.stderrTail.slice(-1)[0];
        if (!this.stopping) {
          const error = `Skyfall Helper exited unexpectedly (${code ?? signal ?? 'unknown'})${detail ? `: ${detail}` : ''}`;
          this.setStatus(false, error);
          finish(new HelperError('helper-exited', error));
        } else {
          this.ready = false;
        }
        if (wasReady) this.emit('exit', code);
      });

      this.rl = createInterface({ input: child.stdout });
      this.rl.on('line', (line) => this.onLine(line));
      child.stdin.on('error', () => {});
    });
  }

  private onLine(line: string): void {
    const text = line.trim();
    if (!text) return;
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg && typeof msg.event === 'string') {
      if (msg.event === 'ready') {
        this.helperPid = typeof msg.data?.pid === 'number' ? msg.data.pid : null;
        this.setStatus(true, null);
        this.emit('ready', msg.data ?? {});
      } else {
        this.emit('helper-event', msg.event, msg.data ?? {});
      }
      return;
    }
    if (msg && typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg);
      else p.reject(new HelperError(String(msg.code ?? 'helper-error'), String(msg.error ?? 'Skyfall Helper reported an error.')));
    }
  }

  async call<T = any>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 20000): Promise<T> {
    await this.ensure();
    const child = this.child;
    if (!child || !child.stdin.writable) throw new HelperError('helper-not-running', this.lastError ?? 'Skyfall Helper is not running.');
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HelperError('helper-timeout', `Skyfall Helper timed out while running "${cmd}".`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, cmd });
      try {
        child.stdin.write(`${JSON.stringify({ id, cmd, ...args })}\n`);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new HelperError('helper-write-failed', (e as Error).message));
      }
    });
  }

  /** Send a command only if the helper is already running; never spawns a process. */
  callIfRunning(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 5000): Promise<any> | null {
    if (!this.child || !this.ready) return null;
    return this.call(cmd, args, timeoutMs).catch(() => null);
  }

  async ping(): Promise<boolean> {
    try {
      await this.call('ping', {}, 8000);
      return true;
    } catch {
      return false;
    }
  }

  async dispose(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (child) {
      try {
        await this.call('quit', {}, 1500);
      } catch {
        /* ignore */
      }
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    this.child = null;
    this.ready = false;
  }
}
