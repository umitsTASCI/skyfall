import type {
  AudioDuckResult,
  AudioRestoreResult,
  AudioStatusResult,
} from "../native/helper-client.ts";

// Smart PC audio ducking ("akıllı ses kısma").
//
// Skyfall lowers the Windows render volume in three situations:
//   speech   - Skyfall itself is talking (Gemini PCM playback or local TTS),
//              so a video/music does not drown the answer out.
//   turn     - the user is in the middle of a spoken turn (hearing, thinking,
//              running a tool), so the whole turn stays quiet.
//   pc_audio - PC output is loud while the live session is listening. The peak
//              meter is sampled two polls in a row before ducking, so a single
//              notification ding does not pump the volume.
//
// Restoration is deliberately conservative: one timer (restoreDelayMs), a
// cooldown after a completed user turn so music comes back up before dipping
// again for the next command, and a "PC went silent" release (quietReleaseMs)
// when the video/music stops on its own. Nothing here unmutes the endpoint:
// the helper only ever writes a scalar relative to the level the user had.

export interface AudioDuckHelper {
  audioStatus(): Promise<AudioStatusResult>;
  duckAudio(factor: number, fadeMs: number): Promise<AudioDuckResult>;
  restoreAudio(fadeMs: number): Promise<AudioRestoreResult>;
}

export interface DuckSettings {
  enabled: boolean;
  speaking: boolean;
  listening: boolean;
  level: number;
  threshold: number;
  restoreDelayMs: number;
  fadeMs: number;
  cooldownMs: number;
  quietReleaseMs: number;
}

export interface DuckInputs {
  /** A live voice session (or legacy single-shot listen) is listening, not muted. */
  listening: boolean;
  /** A user turn is in progress: hearing, thinking, running tools or speaking. */
  turn: boolean;
  /** Skyfall is producing audible speech right now. */
  speaking: boolean;
}

export type DuckReason =
  | "off"
  | "speaking"
  | "listening"
  | "pc_audio"
  | "restoring"
  | "idle";

export interface DuckSnapshot {
  enabled: boolean;
  available: boolean;
  active: boolean;
  ducked: boolean;
  pcAudio: boolean;
  peak: number;
  volume: number;
  muted: boolean;
  holders: { speech: boolean; turn: boolean; mask: boolean };
  reason: DuckReason;
  error?: string;
}

export interface SystemAudioDuckerOptions {
  helper?: AudioDuckHelper | null;
  settings: DuckSettings;
  onChange?: (snapshot: DuckSnapshot) => void;
  /** Status poll cadence while listening (default 300 ms). */
  pollMs?: number;
  /** Peak below this counts as "PC went silent" while ducked (default 0.004). */
  silenceFloor?: number;
  /** Consecutive loud polls needed before the mask holder engages (default 2). */
  triggerPolls?: number;
  /** Retry backoff when the helper reports silent/muted/unavailable (default 900 ms). */
  retryBackoffMs?: number;
}

const DEFAULT_POLL_MS = 300;
const DEFAULT_SILENCE_FLOOR = 0.004;
const DEFAULT_TRIGGER_POLLS = 2;
const DEFAULT_RETRY_BACKOFF_MS = 900;

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round((Number.isFinite(value) ? value : 0) * factor) / factor;
}

const EMPTY_STATUS: AudioStatusResult = {
  available: false,
  volume: 0,
  muted: false,
  ducked: false,
  peak: 0,
};

export function defaultDuckSnapshot(settings: DuckSettings): DuckSnapshot {
  return {
    enabled: settings.enabled,
    available: false,
    active: false,
    ducked: false,
    pcAudio: false,
    peak: 0,
    volume: 0,
    muted: false,
    holders: { speech: false, turn: false, mask: false },
    reason: settings.enabled ? "idle" : "off",
  };
}

export class SystemAudioDucker {
  private readonly helper: AudioDuckHelper | null;
  private readonly onChange: ((snapshot: DuckSnapshot) => void) | undefined;
  private readonly pollMs: number;
  private readonly silenceFloor: number;
  private readonly triggerPolls: number;
  private readonly retryBackoffMs: number;
  private settings: DuckSettings;

  private inputs: DuckInputs = { listening: false, turn: false, speaking: false };
  private prevTurn = false;
  private mask = false;
  private turnSeenInMask = false;
  private highPolls = 0;
  private quietSince: number | null = null;
  private cooldownUntil = 0;

  private status: AudioStatusResult = { ...EMPTY_STATUS };
  private pcLoud = false;
  private lastError: string | undefined;

  private ducked = false;
  private duckInFlight = false;
  private restoreInFlight = false;
  private blockedUntil = 0;
  private lastDuckFactor: number | null = null;
  private restoreRequestedImmediately = false;

  private pollTimer: NodeJS.Timeout | null = null;
  private restoreTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private disposed = false;
  private lastEmittedKey = "";

  constructor(options: SystemAudioDuckerOptions) {
    this.helper = options.helper ?? null;
    this.onChange = options.onChange;
    this.settings = { ...options.settings };
    this.pollMs = Math.max(10, options.pollMs ?? DEFAULT_POLL_MS);
    this.silenceFloor = Math.max(0, options.silenceFloor ?? DEFAULT_SILENCE_FLOOR);
    this.triggerPolls = Math.max(1, Math.floor(options.triggerPolls ?? DEFAULT_TRIGGER_POLLS));
    this.retryBackoffMs = Math.max(0, options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS);
  }

  /* ---------- public API ---------- */

  sync(inputs: DuckInputs): void {
    if (this.disposed) return;
    const next: DuckInputs = {
      listening: inputs.listening === true,
      turn: inputs.turn === true,
      speaking: inputs.speaking === true,
    };
    this.inputs = next;
    const turnEnded = this.prevTurn && !next.turn;
    this.prevTurn = next.turn;

    if (!next.listening) {
      this.releaseMask();
      this.highPolls = 0;
      this.quietSince = null;
    } else if (this.mask && next.turn) {
      this.turnSeenInMask = true;
    }
    if (turnEnded) this.handleTurnEnded();
    if (!this.settings.enabled) this.releaseMask();

    if (this.canPoll()) this.ensurePolling();
    else this.stopPolling();

    this.evaluate();
    this.emitChange();
  }

  updateSettings(next: DuckSettings): void {
    if (this.disposed) return;
    const previous = this.settings;
    this.settings = { ...next };
    const wasEnabled = previous.enabled;
    if (!next.enabled) {
      this.releaseMask();
      this.highPolls = 0;
      this.cooldownUntil = 0;
      this.cancelRestoreTimer();
      this.cancelRetry();
      this.stopPolling();
      if (wasEnabled) this.restoreNow();
    } else {
      if (!next.listening) {
        this.releaseMask();
        this.highPolls = 0;
        this.stopPolling();
      } else if (this.canPoll()) {
        this.ensurePolling();
      }
      // A level change while already ducked re-applies relative to the saved
      // baseline so the new percentage takes effect without touching the
      // user's original level.
      if (this.ducked && !this.duckInFlight && this.computeWant()) {
        const desired = this.factor();
        if (this.lastDuckFactor !== null && Math.abs(desired - this.lastDuckFactor) > 0.001) {
          void this.performDuck();
        }
      }
    }
    this.evaluate();
    this.emitChange();
  }

  /** Stop all ducking and restore right away (kill switch, dispose). */
  panic(): void {
    this.releaseMask();
    this.inputs = { listening: false, turn: false, speaking: false };
    this.prevTurn = false;
    this.highPolls = 0;
    this.quietSince = null;
    this.cancelRestoreTimer();
    this.cancelRetry();
    this.stopPolling();
    this.restoreRequestedImmediately = true;
    if (this.ducked && !this.restoreInFlight) {
      this.cancelRestoreTimer();
      void this.performRestore();
    }
    this.emitChange();
  }

  /** Shutdown path: release everything and never schedule again. */
  shutdown(): void {
    if (this.disposed) return;
    this.panic();
    this.disposed = true;
    this.stopPolling();
    this.cancelRestoreTimer();
  }

  /** The helper exited on its own (it restores the volume in its exit path). */
  resetAfterHelperExit(): void {
    this.stopPolling();
    this.cancelRestoreTimer();
    this.cancelRetry();
    this.blockedUntil = 0;
    this.mask = false;
    this.turnSeenInMask = false;
    this.highPolls = 0;
    this.quietSince = null;
    this.ducked = false;
    this.duckInFlight = false;
    this.restoreInFlight = false;
    this.lastDuckFactor = null;
    this.status = { ...EMPTY_STATUS };
    this.pcLoud = false;
    this.lastError = undefined;
    this.emitChange();
  }

  getSnapshot(): DuckSnapshot {
    const speech = this.speechHolder();
    const turn = this.turnHolder();
    const mask = this.maskHolder();
    const active = speech || turn || mask;
    const available = this.helper !== null && this.status.available && this.lastError === undefined;
    let reason: DuckReason;
    if (!this.settings.enabled) reason = "off";
    else if (speech) reason = "speaking";
    else if (turn) reason = "listening";
    else if (mask) reason = "pc_audio";
    else if (this.restoreTimer !== null) reason = "restoring";
    else reason = "idle";
    return {
      enabled: this.settings.enabled,
      available,
      active,
      ducked: this.ducked,
      pcAudio: this.pcLoud,
      peak: round(this.status.peak, 3),
      volume: round(this.status.volume, 3),
      muted: this.status.muted,
      holders: { speech, turn, mask },
      reason,
      ...(this.lastError === undefined ? {} : { error: this.lastError }),
    };
  }

  /* ---------- holder derivation ---------- */

  private factor(): number {
    return clamp(this.settings.level / 100, 0.01, 1);
  }

  private speechHolder(): boolean {
    return this.settings.enabled && this.settings.speaking && this.inputs.speaking;
  }

  private turnHolder(): boolean {
    return (
      this.settings.enabled &&
      this.settings.listening &&
      this.inputs.listening &&
      this.inputs.turn
    );
  }

  private maskHolder(): boolean {
    return this.settings.enabled && this.settings.listening && this.mask;
  }

  private computeWant(): boolean {
    return this.speechHolder() || this.turnHolder() || this.maskHolder();
  }

  private releaseMask(): void {
    this.mask = false;
    this.turnSeenInMask = false;
    this.quietSince = null;
  }

  private handleTurnEnded(): void {
    if (!this.mask) return;
    // The user was heard and the turn ran to completion. Let the volume come
    // back up after the restore delay, then wait out a cooldown before a loud
    // PC source can duck again. This is what makes music return right after a
    // command instead of staying pinned down for the whole session.
    const delay = Math.max(0, this.settings.restoreDelayMs);
    this.cooldownUntil = Date.now() + delay + Math.max(0, this.settings.cooldownMs);
    this.releaseMask();
    this.highPolls = 0;
  }

  /* ---------- evaluation / helper calls ---------- */

  private evaluate(): void {
    if (this.disposed) return;
    const want = this.computeWant();
    if (!this.settings.enabled) {
      this.cancelRestoreTimer();
      if ((this.ducked || this.duckInFlight) && !this.restoreInFlight) {
        this.cancelRestoreTimer();
        void this.performRestore();
      }
      return;
    }
    if (want) {
      this.cancelRestoreTimer();
      this.restoreRequestedImmediately = false;
      if (this.duckInFlight || this.restoreInFlight) return;
      if (this.helper === null) return;
      const desired = this.factor();
      const levelChanged = this.ducked && this.lastDuckFactor !== null && Math.abs(desired - this.lastDuckFactor) > 0.001;
      if (!this.ducked || levelChanged) {
        if (!this.ducked && Date.now() < this.blockedUntil) {
          this.scheduleRetry(this.blockedUntil);
          return;
        }
        void this.performDuck();
      }
      return;
    }
    // Nothing wants a duck: schedule a single delayed restore.
    this.restoreRequestedImmediately = false;
    this.cancelRetry();
    if (this.duckInFlight || this.restoreInFlight) return;
    if (!this.ducked) return;
    if (this.helper === null) return;
    if (this.restoreTimer !== null) return;
    const delay = Math.max(0, this.settings.restoreDelayMs);
    if (delay === 0) {
      this.cancelRestoreTimer();
      void this.performRestore();
      return;
    }
    this.restoreTimer = setTimeout(() => {
      this.restoreTimer = null;
      if (this.disposed) return;
      if (this.computeWant()) {
        this.evaluate();
        return;
      }
      void this.performRestore();
    }, delay);
    this.restoreTimer.unref?.();
    this.emitChange();
  }

  private async performDuck(): Promise<void> {
    if (this.disposed || this.helper === null || this.duckInFlight) return;
    this.duckInFlight = true;
    const factor = this.factor();
    const fadeMs = Math.round(clamp(this.settings.fadeMs, 0, 1500));
    this.lastDuckFactor = factor;
    try {
      const result = await this.helper.duckAudio(factor, fadeMs);
      if (this.disposed) {
        // Shutdown raced with us: the restore below puts the volume back.
        this.duckInFlight = false;
        if (result.ducked) {
          this.ducked = true;
          this.restoreRequestedImmediately = true;
          void this.performRestore();
        }
        return;
      }
      this.ducked = result.ducked === true;
      this.lastError = undefined;
      if (!this.ducked) {
        // silent / muted / unavailable: do not hammer the helper while the
        // same condition holds, but keep the holders so a later poll can
        // retry when the endpoint becomes duckable again.
        this.lastDuckFactor = null;
        this.blockedUntil = Date.now() + this.retryBackoffMs;
        if (result.reason === "unavailable") {
          this.status = { ...this.status, available: false };
        } else {
          this.status = {
            ...this.status,
            available: true,
            volume: round(result.volume ?? this.status.volume),
            ducked: false,
          };
        }
      } else {
        this.blockedUntil = 0;
        this.cancelRetry();
        this.status = {
          ...this.status,
          available: true,
          ducked: true,
          volume: round(result.volume ?? this.status.volume),
        };
      }
    } catch (error) {
      this.ducked = false;
      this.lastDuckFactor = null;
      this.lastError = error instanceof Error ? error.message.slice(0, 160) : "audio_duck_failed";
      this.blockedUntil = Date.now() + this.retryBackoffMs;
    } finally {
      this.duckInFlight = false;
    }
    if (this.disposed) {
      if (this.ducked && !this.restoreInFlight) void this.performRestore();
      return;
    }
    this.evaluate();
    this.emitChange();
  }

  private restoreNow(): void {
    if (this.duckInFlight) {
      // The duck call's continuation sees "not wanted" and restores.
      this.restoreRequestedImmediately = true;
      return;
    }
    if (!this.ducked && !this.restoreInFlight) return;
    this.cancelRestoreTimer();
    void this.performRestore();
  }

  private async performRestore(): Promise<void> {
    if (this.helper === null || this.restoreInFlight) return;
    this.restoreInFlight = true;
    const fadeMs = Math.round(clamp(this.settings.fadeMs, 0, 1500));
    try {
      const result = await this.helper.restoreAudio(fadeMs);
      this.ducked = result.ducked === true;
      this.lastDuckFactor = null;
      this.lastError = undefined;
      this.blockedUntil = 0;
      this.cancelRetry();
      this.status = {
        ...this.status,
        ducked: this.ducked,
        volume: round(result.volume ?? this.status.volume),
      };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message.slice(0, 160) : "audio_restore_failed";
      // Keep `ducked` true so a later evaluate() can retry the restore.
      if (!this.disposed) this.blockedUntil = 0;
    } finally {
      this.restoreInFlight = false;
    }
    if (this.disposed) return;
    this.evaluate();
    this.emitChange();
  }

  private cancelRestoreTimer(): void {
    if (this.restoreTimer) {
      clearTimeout(this.restoreTimer);
      this.restoreTimer = null;
    }
  }

  private scheduleRetry(at: number): void {
    if (this.retryTimer || this.disposed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed) return;
      this.evaluate();
      this.emitChange();
    }, Math.max(10, at - Date.now()));
    this.retryTimer.unref?.();
  }

  private cancelRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /* ---------- peak polling ---------- */

  private canPoll(): boolean {
    return (
      !this.disposed &&
      this.helper !== null &&
      this.settings.enabled &&
      this.settings.listening &&
      this.inputs.listening
    );
  }

  private ensurePolling(): void {
    if (this.disposed || this.polling || this.pollTimer !== null) return;
    if (!this.canPoll()) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollOnce();
    }, this.pollMs);
    this.pollTimer.unref?.();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async pollOnce(): Promise<void> {
    const helper = this.helper;
    if (!helper || this.disposed || !this.canPoll()) return;
    this.polling = true;
    try {
      const status = await helper.audioStatus();
      if (this.disposed) return;
      this.status = {
        available: status.available === true,
        volume: clamp(status.volume, 0, 1),
        muted: status.muted === true,
        ducked: status.ducked === true,
        peak: clamp(status.peak, 0, 1),
      };
      this.lastError = undefined;
      this.applyPoll(status);
    } catch (error) {
      if (this.disposed) return;
      this.lastError = error instanceof Error ? error.message.slice(0, 160) : "audio_status_failed";
      this.status = { ...EMPTY_STATUS };
      this.pcLoud = false;
      this.highPolls = 0;
      this.quietSince = null;
    } finally {
      this.polling = false;
    }
    if (this.disposed) return;
    this.evaluate();
    this.emitChange();
    this.ensurePolling();
  }

  private applyPoll(status: AudioStatusResult): void {
    const now = Date.now();
    const threshold = clamp(this.settings.threshold / 100, 0.01, 1);
    const peak = clamp(status.peak, 0, 1);
    const audible = status.available === true && status.muted !== true;
    this.pcLoud = audible && peak >= threshold;
    if (this.ducked) this.status.ducked = true;

    if (!this.canPoll()) return;

    if (!this.mask) {
      const busy = this.inputs.turn || this.speechHolder();
      if (busy || now < this.cooldownUntil) {
        this.highPolls = 0;
        return;
      }
      if (this.pcLoud) {
        this.highPolls++;
        if (this.highPolls >= this.triggerPolls) {
          this.mask = true;
          this.turnSeenInMask = false;
          this.quietSince = null;
          this.highPolls = 0;
        }
      } else {
        this.highPolls = 0;
      }
      return;
    }

    // Mask engaged: a turn keeps it pinned and is remembered so the turn's
    // end triggers the cooldown + restore sequence.
    if (this.inputs.turn) {
      this.turnSeenInMask = true;
      this.quietSince = null;
      return;
    }
    if (this.speechHolder()) {
      this.quietSince = null;
      return;
    }
    const silent = !audible || peak < this.silenceFloor;
    if (silent) {
      if (this.quietSince === null) this.quietSince = now;
      if (now - this.quietSince >= Math.max(0, this.settings.quietReleaseMs)) {
        // The music/video stopped on its own; no need to stay ducked.
        this.releaseMask();
        this.highPolls = 0;
        // No cooldown: if playback starts again while still listening we want
        // to duck promptly. The paused player is not mid-turn.
        this.cooldownUntil = 0;
      }
    } else {
      this.quietSince = null;
    }
  }

  private emitChange(): void {
    if (!this.onChange) return;
    const snapshot = this.getSnapshot();
    const key = [
      snapshot.enabled,
      snapshot.available,
      snapshot.active,
      snapshot.ducked,
      snapshot.pcAudio,
      snapshot.muted,
      snapshot.reason,
      snapshot.holders.speech,
      snapshot.holders.turn,
      snapshot.holders.mask,
      snapshot.error ?? "",
    ].join("|");
    if (key === this.lastEmittedKey) return;
    this.lastEmittedKey = key;
    try {
      this.onChange(snapshot);
    } catch {
      // UI notification must never break the audio state machine.
    }
  }
}
