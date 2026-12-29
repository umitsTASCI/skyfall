import type {
  AgentMode,
  ProviderApiFormat,
  ProviderTransport,
  ReasoningEffort,
  SkyfallConfig,
} from "../config/schema.ts";
import type { SessionEvent, SessionStatus } from "../core/session.ts";
import type { Action } from "../protocol/actions.ts";
import type { ProviderCapabilityResult } from "../providers/capabilities.ts";
import type { ProviderCatalog } from "../providers/discovery.ts";
import type { TtsVoiceInfo } from "../voice/tts.ts";

export interface ProviderSummary {
  id: string;
  name: string;
  preset: string;
  transport: ProviderTransport;
  apiFormat?: ProviderApiFormat;
  model: string;
  baseUrl: string;
  local: boolean;
  vision: boolean;
  reasoningEffort: ReasoningEffort;
  discovered: boolean;
  online: boolean | null;
  imageModels: number;
  modelImageCapable: boolean | null;
  apiKeyConfigured: boolean;
  requiresKey: boolean;
  consentRequired: boolean;
  consentGiven: boolean;
  framesAllowed: boolean;
  blockers: { code: string; message: string }[];
  active: boolean;
  modelsSource?: "fetched" | "catalog";
  fetchError?: string;
  capability?: ProviderCapabilityResult;
}

export interface HelperSummary {
  running: boolean;
  dryRun?: boolean;
  hookActive?: boolean;
  armed?: boolean;
  /** True while the helper's low-level mouse hook swallows user mouse input. */
  pointerLocked?: boolean;
  pid?: number;
  version?: string;
  lastError?: string;
}

export interface PerceptionSummary {
  active: boolean;
  frames: number;
  targetFps: number;
  achievedFps: number;
  avgFrameMs: number;
  p95FrameMs: number;
  overBudgetFrames: number;
  ringSize: number;
  ringCapacity: number;
  targets: number;
  scans: number;
  lastScanMs?: number;
  scanError?: string;
  ocrActive: boolean;
  ocrRuns: number;
  ocrLines: number;
  ocrMs?: number;
  ocrBackend?: string;
  ocrError?: string;
  captureError?: string;
}

export interface IntegrationsSummary {
  enabled: boolean;
  running: boolean;
  host: "127.0.0.1";
  port: number;
  configuredPort: number;
  mcpEnabled: boolean;
  cliEnabled: boolean;
  mcpUrl: string;
  cliBaseUrl: string;
  tokenAvailable: boolean;
  tokenStored: "vault" | "session" | "none";
  error?: string;
}

export interface VoiceEngineSummary {
  mode: string;
  backend: string;
  available: boolean;
  error?: string;
}

export type VoicePhase =
  | "off"
  | "starting"
  | "listening"
  | "hearing"
  | "thinking"
  | "speaking"
  | "error";

export interface VoiceLiveSummary {
  available: boolean;
  active: boolean;
  phase: VoicePhase;
  partial?: string;
  backend?: "local" | "gemini" | "openai_realtime";
  muted: boolean;
}

export interface OpenAIRealtimeVoiceSummary {
  keyConfigured: boolean;
  permitted: boolean;
  active: boolean;
  model: string;
  voice: string;
  error?: string;
}

export interface GeminiVoiceSummary {
  keyConfigured: boolean;
  permitted: boolean;
  active: boolean;
  model: string;
  error?: string;
}

export interface WhisperSummary {
  installed: boolean;
  ready: boolean;
  phase: string;
  percent: number;
  receivedBytes: number;
  totalBytes: number;
  step?: string;
  model: string;
  engine: string;
  error?: string;
}

// Smart PC audio ducking indicator exposed to the settings window/panel.
export interface VoiceDuckSummary {
  enabled: boolean;
  available: boolean;
  active: boolean;
  ducked: boolean;
  pcAudio: boolean;
  peak: number;
  volume: number;
  muted: boolean;
  holders: { speech: boolean; turn: boolean; mask: boolean };
  reason: "off" | "speaking" | "listening" | "pc_audio" | "restoring" | "idle";
  error?: string;
}

export interface VoiceSummary {
  enabled: boolean;
  listening: boolean;
  speaking: boolean;
  hotkey: string;
  micHotkey: string;
  pushToTalk: boolean;
  wakeWord: string;
  hotkeyRegistered: boolean;
  hotkeyError?: string;
  micHotkeyRegistered: boolean;
  micHotkeyError?: string;
  liveMode: boolean;
  bargeIn: boolean;
  effects: boolean;
  ttsVoice: string;
  replyMode: "voice" | "text";
  live: VoiceLiveSummary;
  gemini: GeminiVoiceSummary;
  openaiRealtime?: OpenAIRealtimeVoiceSummary;
  whisper: WhisperSummary;
  stt: VoiceEngineSummary;
  tts: VoiceEngineSummary;
  duck: VoiceDuckSummary;
}

export type VoiceEvent =
  | { kind: "listening"; source: "hotkey" | "button" }
  | {
      kind: "stopped";
      reason: "no_speech" | "stopped" | "timeout" | "rejected" | "wake_word" | "empty" | "disabled";
    }
  | { kind: "transcript"; text: string; wake: boolean; confidence?: number }
  | { kind: "partial"; text: string }
  | { kind: "reply_partial"; text: string }
  | { kind: "reply"; text: string }
  | { kind: "phase"; phase: VoicePhase }
  | { kind: "barge_in" }
  | { kind: "speech"; chars: number; voice?: string; elapsedMs?: number }
  | { kind: "error"; scope: "stt" | "tts"; code: string; message: string };

export type VoiceActionResult = { ok: true } | { ok: false; code: string; message: string };

// Renderer -> main audio capture events (main window is the single capture
// owner; audio stays in memory and is base64 WAV over authenticated IPC).
export type VoiceCaptureEvent =
  | { type: "started" }
  | { type: "level"; rms: number; peak: number; speaking: boolean }
  | { type: "speech_start" }
  | { type: "partial"; wavBase64: string; durationMs: number }
  | {
      type: "utterance";
      wavBase64: string;
      durationMs: number;
      reason: "silence" | "max_duration" | "stop";
    }
  | { type: "error"; code: string; message: string }
  | { type: "audio"; pcmBase64: string }
  | { type: "playback"; playing: boolean }
  | { type: "stopped" };

export interface VoiceCaptureSettings {
  silenceMs: number;
  minSpeechMs: number;
  maxUtteranceMs: number;
  partials: boolean;
  partialIntervalMs: number;
  bargeIn: boolean;
  effects: boolean;
  // Present only for cloud Live sessions: forward raw 16 kHz mono PCM chunks.
  streamAudio?: boolean;
}

// Host -> renderer Gemini Live audio playback (24 kHz mono PCM16, base64).
export type LiveAudioEvent =
  | { kind: "audio"; data: string; mimeType: "audio/pcm;rate=24000" }
  | { kind: "flush" }
  | { kind: "stop" };

export interface MemorySessionView {
  id: string;
  startedAt: number;
  updatedAt: number;
  turns: number;
  entries: { role: "user" | "assistant"; text: string; at: number }[];
}

export interface MemorySummary {
  enabled: boolean;
  persistent: boolean;
  facts: string[];
  preferences: string[];
  session: MemorySessionView;
  updatedAt: number;
  error?: string;
}

// Host -> renderer capture commands.
export type VoiceCaptureCommand =
  | { op: "start"; settings: VoiceCaptureSettings }
  | { op: "update"; settings: VoiceCaptureSettings }
  | { op: "mute"; muted: boolean }
  | { op: "stop" }
  | { op: "tts"; speaking: boolean };

export interface HostState {
  appVersion: string;
  configPath: string;
  config: SkyfallConfig;
  providers: ProviderSummary[];
  catalog: ProviderCatalog;
  helper: HelperSummary;
  modes: readonly AgentMode[];
  agent: { running: boolean; currentTask?: string };
  killSwitch: { lastTriggeredAt?: number; armed: boolean };
  vault: { persistent: boolean; error?: string };
  perception: PerceptionSummary;
  integrations: IntegrationsSummary;
  voice: VoiceSummary;
  memory: MemorySummary;
  configLoadError?: string;
}

export type HostChannel =
  | "skyfall:state"
  | "skyfall:agent-event"
  | "skyfall:kill-switch"
  | "skyfall:voice-capture"
  | "skyfall:voice-level"
  | "skyfall:live-audio"
  | "skyfall:update";

export interface AddProviderInput {
  id: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  local?: boolean;
  vision?: boolean;
  consent?: boolean;
  consentToSendFrames?: boolean;
  transport?: ProviderTransport;
  apiFormat?: ProviderApiFormat;
  reasoningEffort?: ReasoningEffort;
  clientIdentity?: string;
}

export type ConfigUpdateResult =
  | { ok: true; state: HostState }
  | { ok: false; errors: string[] };

export type ConfigFileExportResult =
  | { ok: true; fileName: string }
  | { ok: false; canceled?: true; errors?: string[] };

export type ConfigFileImportResult =
  | { ok: true; state: HostState; fileName: string }
  | { ok: false; canceled?: true; errors?: string[] };

export type SessionExportResult =
  | { ok: true; fileName: string }
  | { ok: false; canceled?: true; errors?: string[] };

export type CatalogRefreshResult =
  | { ok: true; state: HostState }
  | { ok: false; errors: string[]; state?: HostState };

export type RunAccepted =
  | { accepted: true }
  | { accepted: false; code: string; message: string };

export type TestProviderResult =
  | { ok: true; capability: ProviderCapabilityResult; state: HostState }
  | { ok: false; errors: string[]; capability?: ProviderCapabilityResult; state?: HostState };

export interface FetchModelsResponse {
  ok: boolean;
  providerId: string;
  count: number;
  error?: string;
  state: HostState;
}

export interface FetchModelsPreviewInput {
  baseUrl: string;
  apiKey?: string;
  apiFormat?: ProviderApiFormat;
}

export interface FetchModelsPreviewResponse {
  ok: boolean;
  count: number;
  models: Array<{
    id: string;
    name: string;
    free: boolean;
    vision: boolean;
    visionVerified: boolean;
    liveAudio?: boolean;
  }>;
  error?: string;
}

// The bearer token is returned only by explicit IPC calls and is never part of
// HostState, events, config, logs or error messages.
export type IntegrationTokenResult =
  | { ok: true; token: string; state: HostState }
  | { ok: false; errors: string[] };

export type AgentEventView =
  | { type: "run_started"; task: string; mode: AgentMode; providerId: string; model: string; at: number }
  | {
      type: "provider_fallback";
      from: string;
      to: string;
      model: string;
      reason: string;
      at: number;
    }
  | { type: "session"; event: SessionEvent; at: number }
  | { type: "approval_request"; requestId: string; action: Action; expiresAt: number; at: number }
  | {
      type: "approval_resolved";
      requestId: string;
      approved: boolean;
      reason: "user" | "timeout" | "cancelled";
      at: number;
    }
  | {
      type: "finished";
      status: SessionStatus | "failed";
      message?: string;
      error?: string;
      executed: number;
      turns: number;
      at: number;
    }
  | { type: "voice"; event: VoiceEvent; at: number };

export type CalibrationLockResult = {
  ok: boolean;
  locked: boolean;
  message?: string;
};

export type CalibrationClickResult =
  | {
      ok: true;
      expected: { x: number; y: number };
      target: { x: number; y: number };
      input: { x: number; y: number };
      cursor: { x: number; y: number };
      primary: { x: number; y: number; width: number; height: number };
      // Physical-pixel rectangle of the main window's content area, used to
      // convert DOM pointer coordinates into physical pixels for scoring.
      viewport: { left: number; top: number; width: number; height: number };
    }
  | { ok: false; code: string; message: string };

export type CalibrationSuiteMode = "ai_vision" | "full" | "pointer" | "quick";

export interface CalibrationCheckResult {
  id: string;
  phase: string;
  label: string;
  ok: boolean;
  elapsedMs: number;
  detail: string;
  metric?: string;
}

export interface CalibrationViewportPoint {
  fx: number;
  fy: number;
}

export type CalibrationProbeRequest =
  | { op: "enable_accessibility" }
  | { op: "reset_calibration" }
  | { op: "ai_vision_check" }
  | {
      op: "ai_vision_task";
      task: string;
      maxTurns?: number;
      maxSteps?: number;
      timeoutMs?: number;
    }
  | {
      op: "pointer_move";
      fx: number;
      fy: number;
      speedProfile?: "fast" | "human" | "slow";
      humanized?: boolean;
      durationMs?: number;
    }
  | {
      op: "pointer_click";
      fx: number;
      fy: number;
      button?: "left" | "right" | "middle" | "x1" | "x2";
      count?: 1 | 2 | 3;
      modifiers?: string[];
      holdMs?: number;
      speedProfile?: "fast" | "human" | "slow";
      humanized?: boolean;
      bypassCalibration?: boolean;
    }
  | {
      op: "pointer_drag";
      from: CalibrationViewportPoint;
      to: CalibrationViewportPoint;
      waypoints?: CalibrationViewportPoint[];
      button?: "left" | "right" | "middle";
      modifiers?: string[];
      durationMs?: number;
      holdMs?: number;
      settleMs?: number;
      humanized?: boolean;
    }
  | { op: "pointer_down"; fx: number; fy: number; button?: "left" | "right" | "middle" }
  | { op: "pointer_up"; fx: number; fy: number; button?: "left" | "right" | "middle" }
  | {
      op: "pointer_scroll";
      fx: number;
      fy: number;
      direction: "up" | "down" | "left" | "right";
      amount: number;
      unit?: import("../protocol/actions.ts").ScrollUnit;
      modifiers?: string[];
    }
  | { op: "key_press"; key: string }
  | { op: "key_type"; text: string; clear?: boolean; submit?: boolean; paste?: boolean }
  | { op: "key_hotkey"; keys: string[] }
  | { op: "key_down"; key: string }
  | { op: "key_up"; key: string }
  | { op: "clipboard_begin"; sentinel: string }
  | { op: "clipboard_verify_restore"; sentinel: string }
  | { op: "probe_secure_field" }
  | {
      op: "uia_probe";
      kind:
        | "invoke"
        | "set_value"
        | "toggle"
        | "select"
        | "expand"
        | "collapse"
        | "focus"
        | "scroll_into_view";
      fx: number;
      fy: number;
      text?: string;
    }
  | {
      op: "wait_for_probe";
      kind: "change" | "window" | "stable";
      title?: string;
      timeoutMs?: number;
      stableMs?: number;
      threshold?: number;
    }
  | { op: "window_suite"; seed: string }
  | { op: "os_suite"; seed: string }
  | { op: "fs_suite"; seed: string }
  | {
      op: "vision_suite";
      seed: string;
      ocrFrame?: { width: number; height: number; dataBase64: string };
      ocrToken?: string;
    }
  | { op: "audio_system_suite" };

export type CalibrationProbeResponse =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; message: string };

export type UninstallAppResult =
  | { ok: true }
  | { ok: false; code: string; message: string };

export type UpdatePhase =
  | "disabled"
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "error";

export interface UpdateProgress {
  received: number;
  total: number;
  percent: number;
}

export interface UpdateNotice {
  kind: "updated" | "failed";
  version?: string;
  message?: string;
}

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  latestVersion?: string;
  notes?: string;
  publishedAt?: string;
  progress?: UpdateProgress;
  errorCode?: string;
  errorMessage?: string;
  notice?: UpdateNotice;
  checkedAt?: number;
  canCheck: boolean;
  canInstall: boolean;
  packaged: boolean;
}

export type UpdateActionResult =
  | { ok: true; state: UpdateState }
  | { ok: false; code: string; message: string; state: UpdateState };

export type WipeLocalDataResult =
  | { ok: true; state: HostState }
  | { ok: false; code: string; message: string };

export interface OverlayCursorState {
  active: boolean;
}

export interface SkyfallBridge {
  getState(): Promise<HostState>;
  updateConfig(patch: unknown): Promise<ConfigUpdateResult>;
  setMode(mode: AgentMode): Promise<ConfigUpdateResult>;
  exportConfigFile(): Promise<ConfigFileExportResult>;
  importConfigFile(): Promise<ConfigFileImportResult>;
  exportSessionFile(text: string): Promise<SessionExportResult>;
  setApiKey(providerId: string, key: string): Promise<ConfigUpdateResult>;
  clearApiKey(providerId: string): Promise<ConfigUpdateResult>;
  addProvider(input: AddProviderInput): Promise<ConfigUpdateResult>;
  removeProvider(providerId: string): Promise<ConfigUpdateResult>;
  testProvider(providerId: string): Promise<TestProviderResult>;
  selectProvider(providerId: string): Promise<ConfigUpdateResult>;
  selectModel(providerId: string, modelId: string): Promise<ConfigUpdateResult>;
  fetchProviderModels(providerId: string): Promise<FetchModelsResponse>;
  fetchModelsPreview(input: FetchModelsPreviewInput): Promise<FetchModelsPreviewResponse>;
  refreshCatalog(): Promise<CatalogRefreshResult>;
  getIntegrationToken(): Promise<IntegrationTokenResult>;
  rotateIntegrationToken(): Promise<IntegrationTokenResult>;
  updateMemory(action: unknown): Promise<ConfigUpdateResult>;
  setVoiceKey(key: string): Promise<ConfigUpdateResult>;
  clearVoiceKey(): Promise<ConfigUpdateResult>;
  copyText(text: string): Promise<boolean>;
  calibrateClick(point: { x: number; y: number }): Promise<CalibrationClickResult>;
  setCalibrationLock(active: boolean): Promise<CalibrationLockResult>;
  calibrationProbe(request: CalibrationProbeRequest): Promise<CalibrationProbeResponse>;
  uninstallApp(options: { confirmed: boolean }): Promise<UninstallAppResult>;
  getUpdateState(): Promise<UpdateState>;
  checkForUpdates(): Promise<UpdateActionResult>;
  installUpdate(options: { confirmed: boolean }): Promise<UpdateActionResult>;
  onUpdate(cb: (state: UpdateState) => void): void;
  wipeLocalData(options: { confirmed: boolean }): Promise<WipeLocalDataResult>;
  run(task: string): Promise<RunAccepted>;
  cancel(): Promise<void>;
  startListening(): Promise<VoiceActionResult>;
  stopListening(): Promise<void>;
  setVoiceMuted(muted: boolean): Promise<VoiceActionResult>;
  setVoiceReplyMode(speakReplies: boolean): Promise<ConfigUpdateResult>;
  speak(text: string): Promise<VoiceActionResult>;
  installWhisper(): Promise<VoiceActionResult>;
  listTtsVoices(): Promise<TtsVoiceInfo[]>;
  voiceCaptureReady(): Promise<void>;
  sendVoiceCaptureEvent(event: VoiceCaptureEvent): void;
  approve(requestId: string, approved: boolean): Promise<void>;
  armHelper(): Promise<ConfigUpdateResult>;
  minimize(): Promise<void>;
  close(): Promise<void>;
  dismissFromScreen(): Promise<void>;
  setAlwaysOnTop(on: boolean): Promise<void>;
  setPanelVisible(visible: boolean): Promise<ConfigUpdateResult>;
  panelReady(): Promise<void>;
  restorePanelBounds(position: { x: number; y: number }): Promise<void>;
  resizePanel(width: number, height: number): Promise<void>;
  openMainWindow(tab?: string): Promise<void>;
  onState(cb: (state: HostState) => void): void;
  onAgentEvent(cb: (event: AgentEventView) => void): void;
  onKillSwitch(cb: (event: { ts: number }) => void): void;
  onOverlayCursor(cb: (state: OverlayCursorState) => void): void;
  onPanelBounds(cb: (bounds: { x: number; y: number; width: number; height: number }) => void): void;
  onOpenSettings(cb: (tab?: string) => void): void;
  onVoiceCaptureCommand(cb: (command: VoiceCaptureCommand) => void): void;
  onVoiceLevel(cb: (level: { rms: number; peak: number; speaking: boolean }) => void): void;
  onLiveAudio(cb: (event: LiveAudioEvent) => void): void;
  onFocusInput(cb: () => void): void;
  uiReady(): Promise<void>;
}
