import { contextBridge, ipcRenderer } from "electron";
import type {
  AddProviderInput,
  AgentEventView,
  CatalogRefreshResult,
  CalibrationClickResult,
  CalibrationLockResult,
  CalibrationProbeRequest,
  CalibrationProbeResponse,
  UninstallAppResult,
  UpdateActionResult,
  UpdateState,
  WipeLocalDataResult,
  ConfigFileExportResult,
  ConfigFileImportResult,
  ConfigUpdateResult,
  SessionExportResult,
  FetchModelsPreviewInput,
  FetchModelsPreviewResponse,
  FetchModelsResponse,
  HostState,
  IntegrationTokenResult,
  LiveAudioEvent,
  RunAccepted,
  SkyfallBridge,
  TestProviderResult,
  VoiceActionResult,
  VoiceCaptureCommand,
  VoiceCaptureEvent,
} from "./bridge.ts";
import type { AgentMode } from "../config/schema.ts";
import type { TtsVoiceInfo } from "../voice/tts.ts";

const invoke = ipcRenderer.invoke.bind(ipcRenderer);

const api: SkyfallBridge = {
  getState: () => invoke("skyfall:state") as Promise<HostState>,
  updateConfig: (patch: unknown) =>
    invoke("skyfall:config-update", patch) as Promise<ConfigUpdateResult>,
  setMode: (mode: AgentMode) =>
    invoke("skyfall:set-mode", mode) as Promise<ConfigUpdateResult>,
  exportConfigFile: () =>
    invoke("skyfall:export-config-file") as Promise<ConfigFileExportResult>,
  importConfigFile: () =>
    invoke("skyfall:import-config-file") as Promise<ConfigFileImportResult>,
  exportSessionFile: (text: string) =>
    invoke("skyfall:export-session-file", text) as Promise<SessionExportResult>,
  setApiKey: (providerId: string, key: string) =>
    invoke("skyfall:set-api-key", providerId, key) as Promise<ConfigUpdateResult>,
  clearApiKey: (providerId: string) =>
    invoke("skyfall:clear-api-key", providerId) as Promise<ConfigUpdateResult>,
  addProvider: (input: AddProviderInput) =>
    invoke("skyfall:add-provider", input) as Promise<ConfigUpdateResult>,
  removeProvider: (providerId: string) =>
    invoke("skyfall:remove-provider", providerId) as Promise<ConfigUpdateResult>,
  testProvider: (providerId: string) =>
    invoke("skyfall:test-provider", providerId) as Promise<TestProviderResult>,
  selectProvider: (providerId: string) =>
    invoke("skyfall:select-provider", providerId) as Promise<ConfigUpdateResult>,
  selectModel: (providerId: string, modelId: string) =>
    invoke("skyfall:select-model", providerId, modelId) as Promise<ConfigUpdateResult>,
  fetchProviderModels: (providerId: string) =>
    invoke("skyfall:fetch-provider-models", providerId) as Promise<FetchModelsResponse>,
  fetchModelsPreview: (input: FetchModelsPreviewInput) =>
    invoke("skyfall:fetch-models-preview", input) as Promise<FetchModelsPreviewResponse>,
  refreshCatalog: () =>
    invoke("skyfall:refresh-catalog") as Promise<CatalogRefreshResult>,
  getIntegrationToken: () =>
    invoke("skyfall:get-integration-token") as Promise<IntegrationTokenResult>,
  rotateIntegrationToken: () =>
    invoke("skyfall:rotate-integration-token") as Promise<IntegrationTokenResult>,
  updateMemory: (action: unknown) =>
    invoke("skyfall:memory-update", action) as Promise<ConfigUpdateResult>,
  setVoiceKey: (key: string) =>
    invoke("skyfall:voice-set-key", key) as Promise<ConfigUpdateResult>,
  clearVoiceKey: () =>
    invoke("skyfall:voice-clear-key") as Promise<ConfigUpdateResult>,
  copyText: (text: string) => invoke("skyfall:copy-text", text) as Promise<boolean>,
  calibrateClick: (point: { x: number; y: number }) =>
    invoke("skyfall:calibration-click", point) as Promise<CalibrationClickResult>,
  setCalibrationLock: (active: boolean) =>
    invoke("skyfall:calibration-lock", active) as Promise<CalibrationLockResult>,
  calibrationProbe: (request: CalibrationProbeRequest) =>
    invoke("skyfall:calibration-probe", request) as Promise<CalibrationProbeResponse>,
  uninstallApp: (options: { confirmed: boolean }) =>
    invoke("skyfall:uninstall-app", options) as Promise<UninstallAppResult>,
  getUpdateState: () => invoke("skyfall:update-state") as Promise<UpdateState>,
  checkForUpdates: () => invoke("skyfall:update-check") as Promise<UpdateActionResult>,
  installUpdate: (options: { confirmed: boolean }) =>
    invoke("skyfall:update-install", options) as Promise<UpdateActionResult>,
  onUpdate: (cb: (state: UpdateState) => void) => {
    ipcRenderer.on("skyfall:update", (_event, state: UpdateState) => cb(state));
  },
  wipeLocalData: (options: { confirmed: boolean }) =>
    invoke("skyfall:wipe-local-data", options) as Promise<WipeLocalDataResult>,
  run: (task: string) => invoke("skyfall:run", task) as Promise<RunAccepted>,
  cancel: () => invoke("skyfall:cancel") as Promise<void>,
  startListening: () => invoke("skyfall:voice-listen") as Promise<VoiceActionResult>,
  stopListening: () => invoke("skyfall:voice-stop") as Promise<void>,
  setVoiceMuted: (muted: boolean) =>
    invoke("skyfall:voice-mute", muted) as Promise<VoiceActionResult>,
  setVoiceReplyMode: (speakReplies: boolean) =>
    invoke("skyfall:voice-reply-mode", speakReplies) as Promise<ConfigUpdateResult>,
  speak: (text: string) => invoke("skyfall:voice-speak", text) as Promise<VoiceActionResult>,
  installWhisper: () => invoke("skyfall:voice-whisper-install") as Promise<VoiceActionResult>,
  listTtsVoices: () => invoke("skyfall:voice-voices") as Promise<TtsVoiceInfo[]>,
  voiceCaptureReady: () => invoke("skyfall:voice-capture-ready") as Promise<void>,
  sendVoiceCaptureEvent: (event: VoiceCaptureEvent) => {
    ipcRenderer.send("skyfall:voice-capture-event", event);
  },
  approve: (requestId: string, approved: boolean) =>
    invoke("skyfall:approve", requestId, approved) as Promise<void>,
  armHelper: () => invoke("skyfall:arm-helper") as Promise<ConfigUpdateResult>,
  minimize: () => invoke("skyfall:window-minimize") as Promise<void>,
  close: () => invoke("skyfall:window-close") as Promise<void>,
  dismissFromScreen: () => invoke("skyfall:dismiss-screen") as Promise<void>,
  setAlwaysOnTop: (on: boolean) => invoke("skyfall:window-always-on-top", on) as Promise<void>,
  setPanelVisible: (visible: boolean) =>
    invoke("skyfall:panel-visible", visible) as Promise<ConfigUpdateResult>,
  panelReady: () => invoke("skyfall:panel-ready") as Promise<void>,
  restorePanelBounds: (position: { x: number; y: number }) =>
    invoke("skyfall:panel-restore-bounds", position) as Promise<void>,
  resizePanel: (width: number, height: number) =>
    invoke("skyfall:panel-resize", width, height) as Promise<void>,
  openMainWindow: (tab?: string) => invoke("skyfall:open-main", tab) as Promise<void>,
  onState: (cb: (state: HostState) => void) => {
    ipcRenderer.on("skyfall:state", (_event, state: HostState) => cb(state));
  },
  onAgentEvent: (cb: (event: AgentEventView) => void) => {
    ipcRenderer.on("skyfall:agent-event", (_event, event: AgentEventView) => cb(event));
  },
  onKillSwitch: (cb: (event: { ts: number }) => void) => {
    ipcRenderer.on("skyfall:kill-switch", (_event, payload: { ts: number }) => cb(payload));
  },
  onOverlayCursor: (cb: (state: { active: boolean }) => void) => {
    ipcRenderer.on("skyfall:overlay-cursor", (_event, state: { active: boolean }) => cb(state));
  },
  onPanelBounds: (
    cb: (bounds: { x: number; y: number; width: number; height: number }) => void,
  ) => {
    ipcRenderer.on(
      "skyfall:panel-bounds",
      (_event, bounds: { x: number; y: number; width: number; height: number }) => cb(bounds),
    );
  },
  onOpenSettings: (cb: (tab?: string) => void) => {
    ipcRenderer.on("skyfall:open-settings", (_event, tab: unknown) =>
      cb(typeof tab === "string" ? tab : undefined),
    );
  },
  onVoiceCaptureCommand: (cb: (command: VoiceCaptureCommand) => void) => {
    ipcRenderer.on("skyfall:voice-capture", (_event, command: VoiceCaptureCommand) => cb(command));
  },
  onVoiceLevel: (cb: (level: { rms: number; peak: number; speaking: boolean }) => void) => {
    ipcRenderer.on(
      "skyfall:voice-level",
      (_event, level: { rms: number; peak: number; speaking: boolean }) => cb(level),
    );
  },
  onLiveAudio: (cb: (event: LiveAudioEvent) => void) => {
    ipcRenderer.on("skyfall:live-audio", (_event, event: LiveAudioEvent) => cb(event));
  },
  onFocusInput: (cb: () => void) => {
    ipcRenderer.on("skyfall:focus-input", () => cb());
  },
  uiReady: () => invoke("skyfall:ui-ready") as Promise<void>,
};

contextBridge.exposeInMainWorld("skyfall", api);
