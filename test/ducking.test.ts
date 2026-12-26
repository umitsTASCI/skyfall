import test from "node:test";
import assert from "node:assert/strict";
import {
  SystemAudioDucker,
  type AudioDuckHelper,
  type DuckSettings,
  type DuckSnapshot,
} from "../src/voice/ducking.ts";
import type {
  AudioDuckResult,
  AudioRestoreResult,
  AudioStatusResult,
} from "../src/native/helper-client.ts";

class FakeAudioHelper implements AudioDuckHelper {
  volume = 0.8;
  saved = 0.8;
  target = 0.8;
  muted = false;
  duckedFlag = false;
  peak = 0;
  available = true;
  statusCalls = 0;
  duckCalls: Array<{ factor: number; fadeMs: number }> = [];
  restoreCalls: number[] = [];
  failStatus = false;
  failDuck = false;
  failRestore = false;
  forceDuckReason = "";

  async audioStatus(): Promise<AudioStatusResult> {
    this.statusCalls++;
    if (this.failStatus) throw new Error("helper_down");
    return {
      available: this.available,
      volume: this.volume,
      muted: this.muted,
      ducked: this.duckedFlag,
      peak: this.peak,
    };
  }

  async duckAudio(factor: number, fadeMs: number): Promise<AudioDuckResult> {
    this.duckCalls.push({ factor, fadeMs });
    if (this.failDuck) throw new Error("duck_failed");
    if (!this.available) {
      return { ducked: false, before: 0, target: 0, volume: 0, reason: "unavailable" };
    }
    if (this.muted) {
      return {
        ducked: this.duckedFlag,
        before: this.saved,
        target: this.target,
        volume: this.volume,
        reason: "muted",
      };
    }
    if (this.forceDuckReason) {
      return {
        ducked: false,
        before: this.volume,
        target: this.volume,
        volume: this.volume,
        reason: this.forceDuckReason,
      };
    }
    if (!this.duckedFlag) {
      if (this.volume <= 0.02) {
        return {
          ducked: false,
          before: this.volume,
          target: this.volume,
          volume: this.volume,
          reason: "silent",
        };
      }
      this.saved = this.volume;
      this.duckedFlag = true;
    }
    this.target = Math.max(0, Math.min(1, this.saved * factor));
    this.volume = this.target;
    return {
      ducked: true,
      before: this.saved,
      target: this.target,
      volume: this.volume,
      reason: "",
    };
  }

  async restoreAudio(fadeMs: number): Promise<AudioRestoreResult> {
    this.restoreCalls.push(fadeMs);
    if (this.failRestore) throw new Error("restore_failed");
    if (!this.duckedFlag) {
      return { restored: false, ducked: false, volume: this.volume, reason: "" };
    }
    this.duckedFlag = false;
    this.volume = this.saved;
    return { restored: true, ducked: false, volume: this.volume, reason: "" };
  }
}

function settings(overrides: Partial<DuckSettings> = {}): DuckSettings {
  return {
    enabled: true,
    speaking: true,
    listening: true,
    level: 25,
    threshold: 10,
    restoreDelayMs: 30,
    fadeMs: 0,
    cooldownMs: 70,
    quietReleaseMs: 70,
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

function makeDucker(
  helper: FakeAudioHelper | null,
  overrides: Partial<DuckSettings> = {},
  snapshots: DuckSnapshot[] = [],
) {
  return new SystemAudioDucker({
    helper,
    settings: settings(overrides),
    onChange: (snapshot) => snapshots.push(snapshot),
    pollMs: 15,
    retryBackoffMs: 25,
  });
}

test("ducker: speaking ducks to the configured level and restores after the delay", async () => {
  const helper = new FakeAudioHelper();
  const snapshots: DuckSnapshot[] = [];
  const ducker = makeDucker(helper, {}, snapshots);
  try {
    ducker.sync({ listening: false, turn: false, speaking: true });
    await waitFor(() => helper.duckedFlag);
    assert.deepEqual(helper.duckCalls, [{ factor: 0.25, fadeMs: 0 }]);
    assert.equal(helper.volume, 0.2);
    const active = ducker.getSnapshot();
    assert.equal(active.active, true);
    assert.equal(active.ducked, true);
    assert.equal(active.reason, "speaking");
    assert.deepEqual(active.holders, { speech: true, turn: false, mask: false });

    ducker.sync({ listening: false, turn: false, speaking: false });
    // Delayed restore: not immediate.
    assert.equal(helper.restoreCalls.length, 0);
    const restoring = ducker.getSnapshot();
    assert.equal(restoring.active, false);
    assert.equal(restoring.reason, "restoring");
    await waitFor(() => helper.restoreCalls.length === 1);
    assert.equal(helper.volume, 0.8);
    await waitFor(() => ducker.getSnapshot().ducked === false && ducker.getSnapshot().reason === "idle");
    assert.ok(snapshots.some((entry) => entry.reason === "speaking" && entry.ducked));
    assert.ok(snapshots.some((entry) => entry.reason === "restoring"));
  } finally {
    ducker.shutdown();
  }
});

test("ducker: resuming speech during the restore delay cancels the restore", async () => {
  const helper = new FakeAudioHelper();
  const ducker = makeDucker(helper, { restoreDelayMs: 60 });
  try {
    ducker.sync({ listening: false, turn: false, speaking: true });
    await waitFor(() => helper.duckedFlag);
    ducker.sync({ listening: false, turn: false, speaking: false });
    await sleep(20);
    ducker.sync({ listening: false, turn: false, speaking: true });
    await sleep(90);
    assert.equal(helper.restoreCalls.length, 0);
    assert.equal(helper.duckCalls.length, 1);
    assert.equal(helper.duckedFlag, true);
    ducker.sync({ listening: false, turn: false, speaking: false });
    await waitFor(() => helper.restoreCalls.length === 1);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: loud PC audio while listening engages the mask after two polls and holds through the turn", async () => {
  const helper = new FakeAudioHelper();
  helper.peak = 0.35;
  const ducker = makeDucker(helper);
  try {
    ducker.sync({ listening: true, turn: false, speaking: false });
    await waitFor(() => helper.duckedFlag);
    assert.equal(helper.duckCalls.length, 1);
    const masked = ducker.getSnapshot();
    assert.equal(masked.holders.mask, true);
    assert.equal(masked.pcAudio, true);
    assert.equal(masked.reason, "pc_audio");
    assert.equal(masked.active, true);

    // The user starts and finishes a turn: the mask stays for the whole turn.
    ducker.sync({ listening: true, turn: true, speaking: false });
    await sleep(50);
    assert.equal(helper.restoreCalls.length, 0);
    assert.equal(ducker.getSnapshot().holders.turn, true);
    assert.equal(ducker.getSnapshot().holders.mask, true);

    ducker.sync({ listening: true, turn: false, speaking: false });
    assert.equal(ducker.getSnapshot().holders.mask, false);
    await waitFor(() => helper.restoreCalls.length === 1);
    await waitFor(() => ducker.getSnapshot().ducked === false);
    assert.equal(helper.volume, 0.8);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: cooldown after a completed turn keeps music up before it can duck again", async () => {
  const helper = new FakeAudioHelper();
  helper.peak = 0.4;
  const ducker = makeDucker(helper, { restoreDelayMs: 10, cooldownMs: 120 });
  try {
    ducker.sync({ listening: true, turn: false, speaking: false });
    await waitFor(() => helper.duckedFlag);
    ducker.sync({ listening: true, turn: true, speaking: false });
    await sleep(30);
    ducker.sync({ listening: true, turn: false, speaking: false });
    await waitFor(() => helper.restoreCalls.length === 1);
    const duckCallsAfterTurn = helper.duckCalls.length;
    await sleep(70);
    // Still inside the cooldown window: no new duck.
    assert.equal(helper.duckCalls.length, duckCallsAfterTurn);
    assert.equal(helper.duckedFlag, false);
    // After the cooldown the still-loud source is ducked again for the next command.
    await waitFor(() => helper.duckCalls.length > duckCallsAfterTurn, 1200);
    assert.equal(helper.duckedFlag, true);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: one loud poll alone (notification ding) does not duck", async () => {
  const helper = new FakeAudioHelper();
  const ducker = makeDucker(helper);
  try {
    ducker.sync({ listening: true, turn: false, speaking: false });
    helper.peak = 0.5;
    await waitFor(() => helper.statusCalls >= 1);
    helper.peak = 0.0;
    await sleep(50);
    helper.peak = 0.0;
    await sleep(30);
    assert.equal(helper.duckCalls.length, 0);
    assert.equal(ducker.getSnapshot().holders.mask, false);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: mask releases when the PC source goes silent for quietReleaseMs", async () => {
  const helper = new FakeAudioHelper();
  helper.peak = 0.3;
  const ducker = makeDucker(helper, { quietReleaseMs: 60 });
  try {
    ducker.sync({ listening: true, turn: false, speaking: false });
    await waitFor(() => helper.duckedFlag);
    helper.peak = 0.001;
    await waitFor(() => helper.restoreCalls.length === 1);
    assert.equal(ducker.getSnapshot().holders.mask, false);
    // No cooldown was applied: a returning source can be ducked again.
    helper.peak = 0.3;
    await waitFor(() => helper.duckCalls.length === 2);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: a briefly silent passage while ducked does not release the mask before quietReleaseMs", async () => {
  const helper = new FakeAudioHelper();
  helper.peak = 0.3;
  const ducker = makeDucker(helper, { quietReleaseMs: 140 });
  try {
    ducker.sync({ listening: true, turn: false, speaking: false });
    await waitFor(() => helper.duckedFlag);
    helper.peak = 0.001;
    await sleep(60);
    helper.peak = 0.2;
    await sleep(70);
    helper.peak = 0.001;
    await sleep(50);
    assert.equal(helper.restoreCalls.length, 0);
    assert.equal(ducker.getSnapshot().holders.mask, true);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: muting the mic or stopping listening releases the mask and restores", async () => {
  const helper = new FakeAudioHelper();
  helper.peak = 0.4;
  const ducker = makeDucker(helper);
  try {
    ducker.sync({ listening: true, turn: false, speaking: false });
    await waitFor(() => helper.duckedFlag);
    ducker.sync({ listening: false, turn: false, speaking: false });
    await waitFor(() => helper.restoreCalls.length === 1);
    assert.equal(helper.duckedFlag, false);
    assert.equal(ducker.getSnapshot().holders.mask, false);
    assert.equal(ducker.getSnapshot().active, false);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: speaking still ducks while the mic is muted (listening false)", async () => {
  const helper = new FakeAudioHelper();
  const ducker = makeDucker(helper);
  try {
    ducker.sync({ listening: false, turn: false, speaking: true });
    await waitFor(() => helper.duckedFlag);
    assert.equal(ducker.getSnapshot().reason, "speaking");
    ducker.sync({ listening: false, turn: false, speaking: false });
    await waitFor(() => helper.restoreCalls.length === 1);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: disabled listening keeps only the speaking feature; disabled speaking keeps only listening", async () => {
  const quietHelper = new FakeAudioHelper();
  quietHelper.peak = 0.5;
  const listeningOff = makeDucker(quietHelper, { listening: false });
  try {
    listeningOff.sync({ listening: true, turn: true, speaking: false });
    await sleep(60);
    assert.equal(quietHelper.duckCalls.length, 0);
    listeningOff.sync({ listening: true, turn: false, speaking: true });
    await waitFor(() => quietHelper.duckedFlag);
    assert.equal(listeningOff.getSnapshot().holders.speech, true);
    assert.equal(listeningOff.getSnapshot().holders.mask, false);
  } finally {
    listeningOff.shutdown();
  }

  const speakHelper = new FakeAudioHelper();
  speakHelper.peak = 0.5;
  const speakingOff = makeDucker(speakHelper, { speaking: false });
  try {
    speakingOff.sync({ listening: true, turn: false, speaking: true });
    await waitFor(() => speakHelper.duckedFlag);
    await waitFor(() => speakingOff.getSnapshot().holders.mask === true);
    assert.equal(speakingOff.getSnapshot().holders.speech, false);
  } finally {
    speakingOff.shutdown();
  }
});

test("ducker: master disable restores immediately and later re-enable works", async () => {
  const helper = new FakeAudioHelper();
  const ducker = makeDucker(helper, { restoreDelayMs: 500 });
  try {
    ducker.sync({ listening: false, turn: false, speaking: true });
    await waitFor(() => helper.duckedFlag);
    ducker.updateSettings(settings({ enabled: false, restoreDelayMs: 500 }));
    await waitFor(() => helper.restoreCalls.length === 1);
    assert.equal(helper.volume, 0.8);
    assert.equal(ducker.getSnapshot().enabled, false);
    assert.equal(ducker.getSnapshot().reason, "off");
    ducker.sync({ listening: false, turn: false, speaking: true });
    await sleep(40);
    assert.equal(helper.duckCalls.length, 1);
    ducker.updateSettings(settings());
    await waitFor(() => helper.duckCalls.length === 2);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: changing level while ducked re-applies relative to the saved baseline", async () => {
  const helper = new FakeAudioHelper();
  const ducker = makeDucker(helper);
  try {
    ducker.sync({ listening: false, turn: false, speaking: true });
    await waitFor(() => helper.duckedFlag);
    assert.equal(helper.volume, 0.2);
    ducker.updateSettings(settings({ level: 50 }));
    await waitFor(() => helper.volume === 0.4);
    assert.equal(helper.saved, 0.8);
    assert.equal(helper.duckCalls.length, 2);
    assert.equal(helper.duckCalls[1]?.factor, 0.5);
    ducker.sync({ listening: false, turn: false, speaking: false });
    await waitFor(() => helper.restoreCalls.length === 1);
    assert.equal(helper.volume, 0.8);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: assertive panic restores immediately and clears every holder", async () => {
  const helper = new FakeAudioHelper();
  helper.peak = 0.5;
  const ducker = makeDucker(helper, { restoreDelayMs: 900 });
  try {
    ducker.sync({ listening: true, turn: true, speaking: true });
    await waitFor(() => helper.duckedFlag);
    ducker.panic();
    await waitFor(() => helper.restoreCalls.length === 1);
    assert.equal(helper.volume, 0.8);
    assert.deepEqual(ducker.getSnapshot().holders, { speech: false, turn: false, mask: false });
    assert.equal(ducker.getSnapshot().active, false);
    const statusBefore = helper.statusCalls;
    await sleep(50);
    assert.ok(helper.statusCalls <= statusBefore + 1);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: muted or silent endpoint does not count as ducked and retries are rate limited", async () => {
  const helper = new FakeAudioHelper();
  helper.muted = true;
  const ducker = makeDucker(helper, { retryBackoffMs: 40 });
  try {
    ducker.sync({ listening: false, turn: false, speaking: true });
    await waitFor(() => helper.duckCalls.length >= 1);
    await sleep(15);
    assert.equal(helper.duckCalls.length, 1);
    assert.equal(ducker.getSnapshot().ducked, false);
    assert.equal(ducker.getSnapshot().active, true);
    helper.muted = false;
    // After the retry backoff the duck succeeds without any new sync call.
    await waitFor(() => helper.duckedFlag, 1000);
    assert.ok(helper.duckCalls.length >= 2);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: helper failures surface as state errors instead of throwing, and recover", async () => {
  const helper = new FakeAudioHelper();
  helper.failDuck = true;
  const ducker = makeDucker(helper, { retryBackoffMs: 20 });
  try {
    ducker.sync({ listening: false, turn: false, speaking: true });
    await waitFor(() => ducker.getSnapshot().error !== undefined);
    assert.equal(ducker.getSnapshot().available, false);
    assert.equal(ducker.getSnapshot().ducked, false);
    assert.equal(ducker.getSnapshot().active, true);
    helper.failDuck = false;
    await waitFor(() => helper.duckedFlag, 1000);
    assert.equal(ducker.getSnapshot().error, undefined);
    assert.equal(ducker.getSnapshot().available, true);
    assert.equal(ducker.getSnapshot().ducked, true);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: status polling failures never throw and stop cleanly on release", async () => {
  const helper = new FakeAudioHelper();
  helper.failStatus = true;
  helper.peak = 0.4;
  const ducker = makeDucker(helper);
  try {
    ducker.sync({ listening: true, turn: false, speaking: false });
    await waitFor(() => ducker.getSnapshot().error !== undefined);
    assert.equal(ducker.getSnapshot().pcAudio, false);
    helper.failStatus = false;
    await waitFor(() => helper.duckedFlag, 1000);
    assert.equal(ducker.getSnapshot().error, undefined);
    ducker.sync({ listening: false, turn: false, speaking: false });
    await waitFor(() => helper.restoreCalls.length === 1);
  } finally {
    ducker.shutdown();
  }
});

test("ducker: null helper keeps tracking holders without calling anything", async () => {
  const snapshots: DuckSnapshot[] = [];
  const ducker = makeDucker(null, {}, snapshots);
  ducker.sync({ listening: true, turn: true, speaking: true });
  const snapshot = ducker.getSnapshot();
  assert.equal(snapshot.active, true);
  assert.equal(snapshot.ducked, false);
  assert.equal(snapshot.available, false);
  assert.equal(snapshot.reason, "speaking");
  assert.equal(snapshot.holders.turn, true);
  ducker.sync({ listening: false, turn: false, speaking: false });
  assert.equal(ducker.getSnapshot().active, false);
  ducker.shutdown();
  assert.ok(snapshots.length >= 1);
});

test("ducker: resetAfterHelperExit clears a stale duck and polling", async () => {
  const helper = new FakeAudioHelper();
  helper.peak = 0.5;
  const ducker = makeDucker(helper);
  try {
    ducker.sync({ listening: true, turn: true, speaking: false });
    await waitFor(() => helper.duckedFlag);
    ducker.resetAfterHelperExit();
    const snapshot = ducker.getSnapshot();
    assert.equal(snapshot.ducked, false);
    assert.equal(snapshot.available, false);
    assert.equal(snapshot.holders.mask, false);
    assert.equal(snapshot.holders.turn, true);
    const calls = helper.statusCalls;
    await sleep(50);
    assert.equal(helper.statusCalls, calls);
  } finally {
    ducker.shutdown();
  }
});
