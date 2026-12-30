// Shared renderer state and tiny non-DOM helpers for the main window.
import type {
  AppStatus,
  Bootstrap,
  ConnectionView,
  Mode,
  ProviderKind,
  Settings,
  SettingsPatch,
  TaskRun,
  UiLanguage,
  UpdateInfo,
  VoiceState,
  WhisperStatus,
  WindowInfo,
} from '../shared/types.ts';
import { translate } from '../shared/i18n.ts';
import { PROVIDER_PRESETS, presetById } from '../shared/presets.ts';
import { call } from './api.ts';
import { cleanError, esc, icon } from './dom.ts';

export type Page = 'home' | 'activity' | 'memory' | 'routines' | 'settings';
export type SettingsSection = 'ai' | 'behaviour' | 'voice' | 'privacy' | 'look' | 'about';
export type ActivityFilter = 'all' | 'done' | 'stopped' | 'error';
export type ConnCtx = 'modal' | 'onboarding';

export interface ConnForm {
  id?: string;
  presetId: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  vision: boolean;
  hasKey: boolean;
  isLocal: boolean;
  hint?: string;
  models: string[];
  fetching: boolean;
  fetchMsg: string;
  fetchOk: boolean;
  saving: boolean;
  error: string;
}

export interface RoutineForm {
  id?: string;
  name: string;
  prompt: string;
  mode: Mode;
  error?: string;
}

export interface ConfirmAction {
  type: 'clearHistory' | 'deleteConnection' | 'deleteRoutine' | 'deleteMemory';
  id?: string;
  name?: string;
}

export type Modal =
  | { kind: 'conn' }
  | { kind: 'routine'; form: RoutineForm }
  | { kind: 'windows'; windows: WindowInfo[]; loading: boolean; error: string; filter: string }
  | { kind: 'commands' }
  | { kind: 'confirm'; title: string; body: string; confirmLabel: string; action: ConfirmAction; danger?: boolean };

export interface AppInfo {
  version: string;
  electron: string;
  chrome: string;
  node: string;
  dataDir: string;
  helperPath: string;
  helperExists: boolean;
  helperReady: boolean;
  helperError?: string | null;
  packaged: boolean;
  appRoot: string;
}

export interface UiState {
  boot: Bootstrap | null;
  status: AppStatus | null;
  task: TaskRun | null;
  dismissedTaskId: string | null;
  scrollTaskId: string | null;
  screenshot: { dataUrl: string; ts: number } | null;
  voice: VoiceState;
  whisper: WhisperStatus;
  page: Page;
  settingsSection: SettingsSection;
  resetScroll: boolean;
  pendingFocus: string | null;
  draft: string;
  modal: Modal | null;
  connForm: ConnForm | null;
  connCtx: ConnCtx | null;
  activityFilter: ActivityFilter;
  editMemoryId: string | null;
  editMemoryText: string;
  connTesting: string | null;
  connTest: { id: string; ok: boolean; text: string } | null;
  checkingUpdate: boolean;
  updateResult: '' | 'ok' | 'fail';
  voices: string[];
  voicesLoaded: boolean;
  voicesLoading: boolean;
  voiceTesting: boolean;
  appInfo: AppInfo | null;
  appInfoLoading: boolean;
  // Onboarding
  onbForce: boolean;
  onbStep: number;
  onbPickAgain: boolean;
  // Last computed dark-mode value sent to the title bar overlay.
  titlebarDark: boolean | null;
}

export const state: UiState = {
  boot: null,
  status: null,
  task: null,
  dismissedTaskId: null,
  scrollTaskId: null,
  screenshot: null,
  voice: { listening: false, target: null, transcribing: false },
  whisper: { installed: false, downloading: false, progress: 0 },
  page: 'home',
  settingsSection: 'ai',
  resetScroll: false,
  pendingFocus: null,
  draft: '',
  modal: null,
  connForm: null,
  connCtx: null,
  activityFilter: 'all',
  editMemoryId: null,
  editMemoryText: '',
  connTesting: null,
  connTest: null,
  checkingUpdate: false,
  updateResult: '',
  voices: [],
  voicesLoaded: false,
  voicesLoading: false,
  voiceTesting: false,
  appInfo: null,
  appInfoLoading: false,
  onbForce: false,
  onbStep: 0,
  onbPickAgain: false,
  titlebarDark: null,
};

export function lang(): UiLanguage {
  return state.boot?.settings.language ?? 'en';
}

export function t(key: string, vars?: Record<string, string | number>): string {
  return translate(lang(), key, vars);
}

export function settings(): Settings {
  return state.boot!.settings;
}

export function isArmed(): boolean {
  return state.status?.armed ?? true;
}

export function isRunning(): boolean {
  return Boolean(state.task && (state.task.status === 'running' || state.task.status === 'awaiting-approval'));
}

export function showOnboarding(): boolean {
  return Boolean(state.boot && (!state.boot.settings.onboardingComplete || state.onbForce));
}

export function activeConnection(): ConnectionView | null {
  const b = state.boot;
  if (!b || !b.settings.activeConnectionId) return null;
  return b.connections.find((c) => c.id === b.settings.activeConnectionId) ?? null;
}

// ---- Theme ---------------------------------------------------------------------

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

export function isDark(): boolean {
  const pref = state.boot?.settings.theme ?? 'system';
  if (pref === 'dark') return true;
  if (pref === 'light') return false;
  return darkQuery.matches;
}

export function applyTheme(): void {
  const root = document.documentElement;
  const dark = isDark();
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.accent = state.boot?.settings.accent ?? 'azure';
  root.lang = lang();
  if (state.titlebarDark !== dark) {
    state.titlebarDark = dark;
    void call('app.titlebar', { dark }).catch(() => {});
  }
}

darkQuery.addEventListener('change', () => {
  applyTheme();
});

// ---- Toasts ---------------------------------------------------------------------

export function toast(kind: 'info' | 'success' | 'error', text: string): void {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  const ico = kind === 'error' ? 'alert' : kind === 'success' ? 'check' : 'info';
  el.innerHTML = `${icon(ico, 16)}<span>${esc(text)}</span>`;
  host.appendChild(el);
  while (host.children.length > 4) host.firstElementChild?.remove();
  window.setTimeout(() => {
    el.classList.add('leaving');
    window.setTimeout(() => el.remove(), 280);
  }, kind === 'error' ? 6500 : 4200);
}

export function toastError(e: unknown): void {
  toast('error', cleanError(e));
}

// ---- Bootstrap / status application -------------------------------------------------

export function applyBootstrap(b: Bootstrap, initial = false): void {
  state.boot = b;
  state.status = b.status;
  state.voice = b.status.voice;
  state.whisper = b.status.whisper;
  if (b.status.task) state.task = b.status.task;
  else if (initial) state.task = null;
  if (initial) {
    state.screenshot = null;
    state.dismissedTaskId = null;
  }
}

export function applyStatus(s: AppStatus): void {
  state.status = s;
  state.voice = s.voice;
  state.whisper = s.whisper;
  if (s.task) state.task = s.task;
  if (s.update !== undefined) {
    if (state.boot) state.boot.status.update = s.update;
  }
}

// ---- Connection form helpers --------------------------------------------------------------

export function formFromPreset(presetId: string): ConnForm {
  const p = presetById(presetId) ?? PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];
  return {
    presetId: p.id,
    name: p.id === 'custom' ? '' : p.name,
    kind: p.kind,
    baseUrl: p.baseUrl,
    apiKey: '',
    model: '',
    vision: p.vision,
    hasKey: false,
    isLocal: p.local,
    hint: p.hint,
    models: [],
    fetching: false,
    fetchMsg: '',
    fetchOk: false,
    saving: false,
    error: '',
  };
}

export function formFromConnection(c: ConnectionView): ConnForm {
  const preset =
    PROVIDER_PRESETS.find((p) => p.id !== 'custom' && p.kind === c.kind && p.baseUrl && (c.baseUrl === p.baseUrl || c.baseUrl.startsWith(`${p.baseUrl}/`))) ??
    presetById('custom')!;
  return {
    id: c.id,
    presetId: preset.id,
    name: c.name,
    kind: c.kind,
    baseUrl: c.baseUrl,
    apiKey: '',
    model: c.model,
    vision: c.vision,
    hasKey: c.hasKey,
    isLocal: c.isLocal,
    hint: preset.hint,
    models: [],
    fetching: false,
    fetchMsg: '',
    fetchOk: false,
    saving: false,
    error: '',
  };
}

export function activeConnModel(): string {
  return activeConnection()?.model ?? '';
}

export function updateSettings(patch: SettingsPatch): Promise<Bootstrap | null> {
  return call<Bootstrap>('settings.update', { patch })
    .then((res) => {
      applyBootstrap(res);
      return res;
    })
    .catch((e) => {
      toastError(e);
      return null;
    });
}

export const UPDATE_FALLBACK: UpdateInfo | null = null;

// Local command example helper is re-exported so views do not import commands directly twice.
export { commandExamples } from '../shared/commands.ts';
