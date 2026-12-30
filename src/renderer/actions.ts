// User actions for the main window: click/input/change handlers and the async flows they start.
import type {
  Accent,
  AppStatus,
  Bootstrap,
  ConnectionInput,
  Mode,
  ProviderKind,
  Routine,
  SettingsPatch,
  SttEngine,
  SttSettings,
  TaskRun,
  ThemePref,
  UiLanguage,
  UpdateInfo,
  WindowInfo,
} from '../shared/types.ts';
import { MODES } from '../shared/types.ts';
import { presetById } from '../shared/presets.ts';
import { call } from './api.ts';
import { cleanError } from './dom.ts';
import {
  applyBootstrap,
  applyStatus,
  formFromConnection,
  formFromPreset,
  isArmed,
  settings,
  state,
  t,
  toast,
  toastError,
  updateSettings,
} from './state.ts';
import type { AppInfo, ConnForm, ConfirmAction, ConnCtx, RoutineForm } from './state.ts';
import { closeModal, renderApp, renderModal, rerenderWindowsList } from './render.ts';

// ---- Small rendering helpers ---------------------------------------------------------

function refresh(): void {
  renderApp();
}

function refreshConn(): void {
  if (state.connCtx === 'onboarding') renderApp();
  else renderModal();
}

function applyAndRender(res: Bootstrap): void {
  applyBootstrap(res);
  renderApp();
}

// ---- Task actions ------------------------------------------------------------------------

export async function startTask(prompt: string, mode?: Mode): Promise<void> {
  const text = prompt.trim();
  if (!text) return;
  if (!isArmed()) {
    toast('info', t('bar.disarmed'));
    return;
  }
  state.draft = '';
  state.dismissedTaskId = null;
  state.screenshot = null;
  state.page = 'home';
  state.resetScroll = true;
  state.modal = null;
  state.pendingFocus = null;
  renderApp();
  try {
    const run = await call<TaskRun | null>('task.start', { prompt: text, mode });
    if (run) {
      state.task = run;
      refresh();
    }
  } catch (e) {
    toastError(e);
    refresh();
  }
}

async function stopTask(): Promise<void> {
  try {
    await call('task.stop');
  } catch (e) {
    toastError(e);
  }
}

async function toggleMic(): Promise<void> {
  if (state.voice.listening) {
    try {
      await call('voice.stop');
    } catch (e) {
      toastError(e);
    }
    return;
  }
  if (state.voice.transcribing) return;
  if (!state.voice.listening && document.getElementById('composer-input')?.hasAttribute('disabled')) return;
  try {
    const res = await call<{ ok: boolean; error?: string }>('voice.start', { target: 'composer' });
    if (!res.ok) toast('error', res.error || t('toast.voiceNotReady'));
  } catch (e) {
    toastError(e);
  }
}

async function arm(): Promise<void> {
  try {
    await call('app.arm', {});
  } catch (e) {
    toastError(e);
  }
}

// ---- Onboarding helpers --------------------------------------------------------------------

async function finishOnboarding(): Promise<void> {
  state.onbForce = false;
  state.onbStep = 0;
  state.onbPickAgain = false;
  state.connForm = null;
  state.connCtx = null;
  await updateSettings({ onboardingComplete: true });
  state.page = 'home';
  renderApp();
}

// ---- Modals ---------------------------------------------------------------------------------

function openConfirm(cfg: { title: string; body: string; confirmLabel: string; danger?: boolean; action: ConfirmAction }): void {
  state.modal = { kind: 'confirm', ...cfg };
  renderModal();
}

async function openWindowPicker(): Promise<void> {
  state.modal = { kind: 'windows', windows: [], loading: true, error: '', filter: '' };
  renderModal();
  try {
    const list = await call<WindowInfo[]>('windows.list');
    if (state.modal?.kind !== 'windows') return;
    state.modal.windows = Array.isArray(list) ? list : [];
    state.modal.loading = false;
    renderModal();
  } catch (e) {
    if (state.modal?.kind === 'windows') {
      state.modal.loading = false;
      state.modal.error = cleanError(e);
      renderModal();
    } else {
      toastError(e);
    }
  }
}

async function bindWindow(hwnd: string): Promise<void> {
  try {
    const st = await call<AppStatus>('windows.bind', { hwnd });
    state.modal = null;
    if (st && typeof st === 'object' && 'armed' in st) applyStatus(st);
    renderApp();
  } catch (e) {
    toastError(e);
  }
}

async function unbindWindow(): Promise<void> {
  try {
    const st = await call<AppStatus>('windows.unbind', {});
    state.modal = null;
    if (st && typeof st === 'object' && 'armed' in st) applyStatus(st);
    renderApp();
  } catch (e) {
    toastError(e);
  }
}

// ---- Connection form ----------------------------------------------------------------------

function openConnModal(presetId?: string): void {
  state.connForm = formFromPreset(presetId ?? 'openai');
  state.connCtx = 'modal';
  state.connTest = null;
  state.modal = { kind: 'conn' };
  renderModal();
}

function openConnEdit(id: string): void {
  const c = state.boot?.connections.find((x) => x.id === id);
  if (!c) return;
  state.connForm = formFromConnection(c);
  state.connCtx = 'modal';
  state.modal = { kind: 'conn' };
  renderModal();
}

async function fetchModels(): Promise<void> {
  const f = state.connForm;
  if (!f || f.fetching) return;
  const baseUrl = (f.baseUrl.trim() || presetById(f.presetId)?.baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) {
    f.fetchMsg = t('conn.urlRequired');
    f.fetchOk = false;
    refreshConn();
    return;
  }
  f.fetching = true;
  f.fetchMsg = '';
  f.fetchOk = false;
  refreshConn();
  try {
    const payload: Record<string, unknown> = { kind: f.kind, baseUrl };
    if (f.apiKey.trim()) payload.apiKey = f.apiKey.trim();
    if (f.id) payload.connectionId = f.id;
    const res = await call<{ models: string[] }>('connections.listModels', payload);
    if (state.connForm !== f) return;
    const models = (res.models ?? []).filter((m) => typeof m === 'string');
    f.models = models;
    f.fetching = false;
    f.fetchOk = models.length > 0;
    f.fetchMsg = models.length > 0 ? t('conn.fetched', { n: models.length }) : t('conn.fetchEmpty');
    if (!f.model && models.length === 1) f.model = models[0];
  } catch (e) {
    if (state.connForm !== f) return;
    f.fetching = false;
    f.fetchOk = false;
    f.fetchMsg = cleanError(e);
  }
  refreshConn();
}

async function saveConn(): Promise<void> {
  const f = state.connForm;
  if (!f || f.saving) return;
  const preset = presetById(f.presetId);
  const baseUrl = (f.baseUrl.trim() || (f.id ? '' : preset?.baseUrl) || '').replace(/\/+$/, '');
  const model = f.model.trim();
  let error = '';
  if (!baseUrl) error = t('conn.urlRequired');
  else if (!model) error = t('conn.modelRequired');
  if (error) {
    f.error = error;
    refreshConn();
    return;
  }
  const name = f.name.trim() || preset?.name || 'Provider';
  const key = f.apiKey.trim();
  const input: ConnectionInput = { name, kind: f.kind, baseUrl, model, vision: f.vision };
  if (f.id) input.id = f.id;
  if (key) input.apiKey = key;
  const wasEdit = Boolean(f.id);
  f.saving = true;
  f.error = '';
  refreshConn();
  try {
    const res = await call<Bootstrap>('connections.save', { input });
    applyBootstrap(res);
    const ctx: ConnCtx | null = state.connCtx;
    state.connForm = null;
    state.connCtx = null;
    state.onbPickAgain = false;
    if (state.modal?.kind === 'conn') state.modal = null;
    toast('success', wasEdit && key ? t('ai.replacedKeyToast') : t('ai.addedToast'));
    if (ctx === 'onboarding') renderApp();
    else {
      state.pendingFocus = null;
      renderApp();
    }
  } catch (e) {
    f.saving = false;
    f.error = cleanError(e);
    refreshConn();
  }
}

async function testConnection(id: string): Promise<void> {
  state.connTesting = id;
  state.connTest = null;
  renderApp();
  try {
    const res = await call<{ ok: boolean; text: string }>('connections.test', { id });
    state.connTest = { id, ok: Boolean(res.ok), text: res.text || '' };
  } catch (e) {
    state.connTest = { id, ok: false, text: cleanError(e) };
  }
  state.connTesting = null;
  renderApp();
}

async function useConnection(id: string): Promise<void> {
  try {
    const res = await call<Bootstrap>('connections.setActive', { id });
    applyBootstrap(res);
    toast('success', t('ai.activeToast'));
    renderApp();
  } catch (e) {
    toastError(e);
  }
}

// ---- Memories -------------------------------------------------------------------------------

async function addMemory(): Promise<void> {
  const input = document.getElementById('memory-input') as HTMLInputElement | null;
  const text = (input?.value ?? '').trim();
  if (!text) return;
  try {
    const res = await call<Bootstrap>('memories.add', { text });
    applyBootstrap(res);
    state.pendingFocus = 'memory-input';
    renderApp();
    const again = document.getElementById('memory-input') as HTMLInputElement | null;
    if (again) again.value = '';
  } catch (e) {
    toastError(e);
  }
}

async function saveMemoryEdit(id: string): Promise<void> {
  const el = document.getElementById('memory-edit-input') as HTMLTextAreaElement | null;
  const text = (state.editMemoryText || el?.value || '').trim();
  if (!text) return;
  try {
    const res = await call<Bootstrap>('memories.update', { id, text });
    applyBootstrap(res);
    state.editMemoryId = null;
    state.editMemoryText = '';
    renderApp();
  } catch (e) {
    toastError(e);
  }
}

// ---- Routines ------------------------------------------------------------------------------

function openRoutineModal(existing?: Routine): void {
  const form: RoutineForm = existing
    ? { id: existing.id, name: existing.name, prompt: existing.prompt, mode: existing.mode }
    : { name: '', prompt: '', mode: settings().mode };
  state.modal = { kind: 'routine', form };
  renderModal();
}

async function saveRoutineModal(): Promise<void> {
  const m = state.modal;
  if (!m || m.kind !== 'routine' || !m.form) return;
  const f = m.form;
  const name = f.name.trim();
  const prompt = f.prompt.trim();
  f.error = !name ? t('routines.editor.namePh') : !prompt ? t('routines.editor.promptPh') : '';
  if (f.error) {
    renderModal();
    return;
  }
  try {
    const res = await call<Bootstrap>('routines.save', { id: f.id, name, prompt, mode: f.mode });
    applyBootstrap(res);
    state.modal = null;
    renderModal();
    renderApp();
  } catch (e) {
    f.error = cleanError(e);
    renderModal();
  }
}

async function runRoutine(id: string): Promise<void> {
  if (!isArmed()) {
    toast('info', t('bar.disarmed'));
    return;
  }
  state.dismissedTaskId = null;
  state.screenshot = null;
  state.page = 'home';
  state.resetScroll = true;
  try {
    const run = await call<TaskRun | null>('routines.run', { id });
    if (run) {
      state.task = run;
      toast('success', t('toast.routineStarted'));
    }
    renderApp();
  } catch (e) {
    toastError(e);
  }
}

// ---- Settings & local services ------------------------------------------------------------

async function patchSettings(patch: SettingsPatch): Promise<void> {
  await updateSettings(patch);
  renderApp();
}

async function ensureVoices(force = false): Promise<void> {
  if (state.voicesLoading) return;
  if (state.voicesLoaded && !force) return;
  state.voicesLoading = true;
  if (state.boot && state.page === 'settings' && state.settingsSection === 'voice') renderApp();
  try {
    const res = await call<{ voices: string[] }>('voice.voices');
    state.voices = Array.isArray(res.voices) ? res.voices : [];
    state.voicesLoaded = true;
  } catch {
    state.voicesLoaded = true;
  }
  state.voicesLoading = false;
  if (state.boot) renderApp();
}

async function ensureAppInfo(): Promise<void> {
  if (state.appInfo || state.appInfoLoading) return;
  state.appInfoLoading = true;
  try {
    state.appInfo = await call<AppInfo>('app.info');
  } catch {
    /* shown as dashes */
  }
  state.appInfoLoading = false;
  if (state.boot) renderApp();
}

async function goTo(page: 'home' | 'activity' | 'memory' | 'routines' | 'settings', section?: typeof state.settingsSection): Promise<void> {
  state.page = page;
  state.resetScroll = true;
  if (page === 'settings' && section) state.settingsSection = section;
  renderApp();
  if (page === 'settings') {
    if (state.settingsSection === 'voice') void ensureVoices();
    if (state.settingsSection === 'about' || state.settingsSection === 'privacy') void ensureAppInfo();
  }
}

async function checkUpdate(): Promise<void> {
  if (state.checkingUpdate) return;
  state.checkingUpdate = true;
  state.updateResult = '';
  renderApp();
  try {
    const info = await call<UpdateInfo | null>('app.checkUpdate');
    state.updateResult = info ? 'ok' : 'fail';
  } catch (e) {
    state.updateResult = 'fail';
    toastError(e);
  }
  state.checkingUpdate = false;
  renderApp();
}

async function exportConfig(): Promise<void> {
  try {
    const res = await call<{ ok: boolean; path?: string; canceled?: boolean }>('config.exportFile');
    if (res.ok && res.path) toast('success', t('privacy.exported', { path: res.path }));
  } catch (e) {
    toastError(e);
  }
}

async function importConfig(): Promise<void> {
  try {
    const res = await call<{ ok: boolean; added?: { memories: number; routines: number }; canceled?: boolean }>('config.importFile');
    if (res.ok && res.added) {
      const fresh = await call<Bootstrap>('app.bootstrap');
      applyBootstrap(fresh);
      renderApp();
      toast('success', t('privacy.imported', { m: res.added.memories, r: res.added.routines }));
    }
  } catch (e) {
    toastError(e);
  }
}

async function startWhisperDownload(): Promise<void> {
  if (state.whisper.downloading) return;
  try {
    await call('voice.whisper.install');
    state.whisper = { ...state.whisper, downloading: true, progress: state.whisper.progress, message: undefined };
    renderApp();
  } catch (e) {
    toastError(e);
  }
}

async function testVoice(): Promise<void> {
  if (state.voiceTesting) return;
  state.voiceTesting = true;
  renderApp();
  try {
    const res = await call<{ ok: boolean; error?: string }>('voice.test', {});
    if (!res.ok) toast('error', res.error || t('voice.testFailed'));
  } catch (e) {
    toastError(e);
  }
  state.voiceTesting = false;
  renderApp();
}

async function runConfirmedAction(action: ConfirmAction): Promise<void> {
  try {
    switch (action.type) {
      case 'clearHistory': {
        const res = await call<Bootstrap>('history.clear');
        applyBootstrap(res);
        toast('success', t('toast.historyCleared'));
        break;
      }
      case 'deleteConnection': {
        if (!action.id) break;
        const res = await call<Bootstrap>('connections.delete', { id: action.id });
        applyBootstrap(res);
        if (state.connTest?.id === action.id) state.connTest = null;
        toast('success', t('ai.deletedToast'));
        break;
      }
      case 'deleteRoutine': {
        if (!action.id) break;
        const res = await call<Bootstrap>('routines.delete', { id: action.id });
        applyBootstrap(res);
        toast('success', t('toast.routineDeleted'));
        break;
      }
      case 'deleteMemory': {
        if (!action.id) break;
        const res = await call<Bootstrap>('memories.delete', { id: action.id });
        applyBootstrap(res);
        if (state.editMemoryId === action.id) {
          state.editMemoryId = null;
          state.editMemoryText = '';
        }
        toast('success', t('toast.memoryDeleted'));
        break;
      }
    }
  } catch (e) {
    toastError(e);
  }
  state.modal = null;
  renderModal();
  renderApp();
}

// ---- Click handling --------------------------------------------------------------------------

export function onClick(e: MouseEvent): void {
  const raw = e.target as HTMLElement | null;
  if (!raw) return;
  if (raw.dataset && raw.dataset.backdrop !== undefined) {
    closeModal();
    return;
  }
  const el = raw.closest<HTMLElement>('[data-action]');
  if (!el) return;
  const action = el.dataset.action ?? '';
  const id = el.dataset.id ?? '';
  switch (action) {
    case 'nav': {
      const page = el.dataset.page as 'home' | 'activity' | 'memory' | 'routines' | 'settings';
      if (page) void goTo(page);
      break;
    }
    case 'goto-ai':
      void goTo('settings', 'ai');
      break;
    case 'arm':
      void arm();
      break;
    case 'mode': {
      const mode = el.dataset.mode as Mode;
      if (MODES.includes(mode)) void patchSettings({ mode });
      break;
    }
    case 'example': {
      state.draft = el.dataset.prompt ?? '';
      state.pendingFocus = 'composer-input';
      renderApp();
      break;
    }
    case 'pick-window':
      void openWindowPicker();
      break;
    case 'bind-window':
      void bindWindow(el.dataset.hwnd ?? '');
      break;
    case 'unbind-window':
      void unbindWindow();
      break;
    case 'open-commands':
      state.modal = { kind: 'commands' };
      renderModal();
      break;
    case 'use-command':
      state.modal = null;
      state.draft = el.dataset.text ?? '';
      state.pendingFocus = 'composer-input';
      renderApp();
      break;
    case 'mic':
    case 'mic-stop':
      void toggleMic();
      break;
    case 'send': {
      const input = document.getElementById('composer-input') as HTMLTextAreaElement | null;
      void startTask(input ? input.value : state.draft);
      break;
    }
    case 'stop-task':
      void stopTask();
      break;
    case 'continue-task':
      void startTask('continue', state.task?.mode);
      break;
    case 'dismiss-task':
      state.dismissedTaskId = state.task?.id ?? null;
      renderApp();
      break;
    case 'activity-filter': {
      const f = el.dataset.filter as typeof state.activityFilter;
      if (f === 'all' || f === 'done' || f === 'stopped' || f === 'error') {
        state.activityFilter = f;
        renderApp();
      }
      break;
    }
    case 'clear-history':
      openConfirm({
        title: t('activity.clearTitle'),
        body: t('activity.clearBody', { n: state.boot?.history.length ?? 0 }),
        confirmLabel: t('activity.clearConfirm'),
        danger: true,
        action: { type: 'clearHistory' },
      });
      break;
    case 'memory-add':
      void addMemory();
      break;
    case 'memory-edit': {
      const item = state.boot?.memories.find((m) => m.id === id);
      if (!item) break;
      state.editMemoryId = id;
      state.editMemoryText = item.text;
      state.pendingFocus = 'memory-edit-input';
      renderApp();
      break;
    }
    case 'memory-edit-cancel':
      state.editMemoryId = null;
      state.editMemoryText = '';
      renderApp();
      break;
    case 'memory-edit-save':
      void saveMemoryEdit(id);
      break;
    case 'memory-delete': {
      const item = state.boot?.memories.find((m) => m.id === id);
      openConfirm({
        title: t('memory.deleteTitle'),
        body: item ? `“${item.text}”` : t('memory.deleteBody'),
        confirmLabel: t('memory.delete'),
        danger: true,
        action: { type: 'deleteMemory', id },
      });
      break;
    }
    case 'routine-new':
      openRoutineModal();
      break;
    case 'routine-edit': {
      const r = state.boot?.routines.find((x) => x.id === id);
      if (r) openRoutineModal(r);
      break;
    }
    case 'routine-run':
      void runRoutine(id);
      break;
    case 'routine-delete': {
      const r = state.boot?.routines.find((x) => x.id === id);
      openConfirm({
        title: t('routines.deleteTitle'),
        body: r ? `“${r.name}” — ${t('routines.deleteBody')}` : t('routines.deleteBody'),
        confirmLabel: t('routines.delete'),
        danger: true,
        action: { type: 'deleteRoutine', id, name: r?.name },
      });
      break;
    }
    case 'routine-mode': {
      const m = state.modal;
      const mode = el.dataset.mode as Mode;
      if (m && m.kind === 'routine' && MODES.includes(mode)) {
        m.form.mode = mode;
        renderModal();
      }
      break;
    }
    case 'routine-save':
      void saveRoutineModal();
      break;
    case 'settings-tab': {
      state.settingsSection = (el.dataset.tab as typeof state.settingsSection) ?? 'ai';
      state.resetScroll = true;
      renderApp();
      if (state.settingsSection === 'voice') void ensureVoices();
      if (state.settingsSection === 'about' || state.settingsSection === 'privacy') void ensureAppInfo();
      break;
    }
    case 'conn-add':
      openConnModal();
      break;
    case 'conn-edit':
      openConnEdit(id);
      break;
    case 'conn-use':
      void useConnection(id);
      break;
    case 'conn-test':
      void testConnection(id);
      break;
    case 'conn-delete': {
      const c = state.boot?.connections.find((x) => x.id === id);
      if (!c) break;
      openConfirm({
        title: t('ai.deleteTitle', { name: c.name }),
        body: t('ai.deleteBody'),
        confirmLabel: t('ai.delete'),
        danger: true,
        action: { type: 'deleteConnection', id, name: c.name },
      });
      break;
    }
    case 'conn-fetch':
      void fetchModels();
      break;
    case 'conn-save':
      void saveConn();
      break;
    case 'conn-cancel': {
      if (state.connCtx === 'onboarding') {
        state.connForm = null;
        state.connCtx = null;
        state.onbPickAgain = false;
        renderApp();
      } else {
        closeModal();
      }
      break;
    }
    case 'set-approvals':
      void patchSettings({ approvals: el.dataset.value === 'all' ? 'all' : 'risky' });
      break;
    case 'set-theme': {
      const theme = el.dataset.value as ThemePref;
      if (theme === 'system' || theme === 'light' || theme === 'dark') void patchSettings({ theme });
      break;
    }
    case 'set-accent': {
      const accent = el.dataset.value as Accent;
      if (['azure', 'violet', 'aqua', 'rose'].includes(accent)) void patchSettings({ accent });
      break;
    }
    case 'set-lang': {
      const language = el.dataset.value as UiLanguage;
      if ((language === 'en' || language === 'tr') && language !== settings().language) void patchSettings({ language });
      break;
    }
    case 'check-update':
      void checkUpdate();
      break;
    case 'open-update':
      void call('app.openUpdate').catch(toastError);
      break;
    case 'open-data-dir':
      void call('app.openDataDir').catch(toastError);
      break;
    case 'config-export':
      void exportConfig();
      break;
    case 'config-import':
      void importConfig();
      break;
    case 'whisper-install':
      void startWhisperDownload();
      break;
    case 'shortcut-off': {
      const key = el.dataset.key;
      if (key === 'pttShortcut') void patchSettings({ pttShortcut: '' });
      else if (key === 'quickBarShortcut') void patchSettings({ quickBarShortcut: '' });
      break;
    }
    case 'voice-refresh':
      void ensureVoices(true);
      break;
    case 'voice-test':
      void testVoice();
      break;
    case 'rerun-onboarding':
      state.onbForce = true;
      state.onbStep = 0;
      state.onbPickAgain = false;
      state.connForm = null;
      state.connCtx = null;
      renderApp();
      break;
    case 'modal-close':
      closeModal();
      break;
    case 'confirm-yes': {
      const m = state.modal;
      if (m && m.kind === 'confirm') void runConfirmedAction(m.action);
      break;
    }
    case 'onb-next':
      state.onbStep = Math.min(3, state.onbStep + 1);
      state.resetScroll = true;
      renderApp();
      break;
    case 'onb-back':
      state.onbStep = Math.max(0, state.onbStep - 1);
      state.onbPickAgain = false;
      state.connForm = null;
      state.connCtx = null;
      renderApp();
      break;
    case 'onb-skip':
      void finishOnboarding();
      break;
    case 'onb-finish':
      void finishOnboarding();
      break;
    case 'onb-later':
      state.onbStep = 2;
      renderApp();
      break;
    case 'onb-pick': {
      const preset = el.dataset.preset ?? 'openai';
      state.connForm = formFromPreset(preset);
      state.connCtx = 'onboarding';
      renderApp();
      break;
    }
    case 'onb-add-another':
      state.onbPickAgain = true;
      state.connForm = null;
      state.connCtx = null;
      renderApp();
      break;
    case 'onb-example': {
      const prompt = el.dataset.prompt ?? '';
      if (!prompt) break;
      if (!isArmed()) {
        toast('info', t('bar.disarmed'));
        break;
      }
      state.draft = '';
      state.onbForce = false;
      state.onbStep = 0;
      state.page = 'home';
      state.screenshot = null;
      state.dismissedTaskId = null;
      void (async () => {
        await updateSettings({ onboardingComplete: true });
        await startTask(prompt);
      })();
      break;
    }
    default:
      break;
  }
}

// ---- Input handling ---------------------------------------------------------------------------

function updateConnField(key: string, value: string): void {
  const f = state.connForm;
  if (!f) return;
  if (key === 'name' || key === 'baseUrl' || key === 'apiKey' || key === 'model') f[key] = value;
}

export function onInput(e: Event): void {
  const el = e.target as HTMLElement | null;
  if (!el) return;
  if (el.id === 'composer-input') {
    state.draft = (el as HTMLTextAreaElement).value;
    return;
  }
  if (el.id === 'memory-edit-input') {
    state.editMemoryText = (el as HTMLTextAreaElement).value;
    return;
  }
  if (el.id === 'window-filter') {
    if (state.modal?.kind === 'windows') {
      state.modal.filter = (el as HTMLInputElement).value;
      rerenderWindowsList();
    }
    return;
  }
  if (el.matches('[data-rate]')) {
    const val = Number((el as HTMLInputElement).value) || 0;
    const label = document.getElementById('rate-val');
    if (label) label.textContent = val > 0 ? `+${val}` : String(val);
    return;
  }
  if (el.matches('[data-field]') && state.connForm) {
    const key = el.getAttribute('data-field') ?? '';
    if (key !== 'model-select') updateConnField(key, (el as HTMLInputElement).value);
    return;
  }
  if (el.matches('[data-routine]') && state.modal?.kind === 'routine') {
    const key = el.getAttribute('data-routine');
    const val = (el as HTMLInputElement | HTMLTextAreaElement).value;
    if (key === 'name') state.modal.form.name = val;
    else if (key === 'prompt') state.modal.form.prompt = val;
  }
}

// ---- Change handling --------------------------------------------------------------------------

function connFormChanged(): void {
  if (state.connCtx === 'onboarding') renderApp();
  else renderModal();
}

export function onChange(e: Event): void {
  const el = e.target as HTMLElement | null;
  if (!el) return;
  const target = el as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

  // Connection editor fields
  if (el.matches('[data-conn]') && state.connForm) {
    const key = el.getAttribute('data-conn');
    if (key === 'preset') {
      state.connForm = formFromPreset(target.value);
      connFormChanged();
    } else if (key === 'kind') {
      state.connForm.kind = target.value as ProviderKind;
      state.connForm.isLocal = state.connForm.isLocal;
    } else if (key === 'vision') {
      state.connForm.vision = (target as HTMLInputElement).checked;
    }
    return;
  }
  if (el.matches('[data-field="model-select"]') && state.connForm) {
    state.connForm.model = target.value;
    const text = document.querySelector<HTMLInputElement>('.conn-form [data-field="model"]');
    if (text) {
      text.value = target.value;
      text.focus();
    }
    return;
  }

  // Routine editor fields (values already tracked on input; nothing to persist until Save)

  // Settings checkboxes
  if (el.matches('input[type="checkbox"][data-setting]')) {
    const key = el.getAttribute('data-setting') ?? '';
    const checked = (target as HTMLInputElement).checked;
    if (key === 'audioConsent' || key === 'localOnly' || key === 'cloudVisionConsent' || key === 'showNumbers' || key === 'captureBorder' || key === 'memoriesEnabled' || key === 'minimizeToTray' || key === 'launchAtLogin' || key === 'checkUpdates' || key === 'speakReplies') {
      void patchSettings({ [key]: checked } as SettingsPatch);
    }
    return;
  }
  if (el.matches('[data-setting-number]')) {
    const key = el.getAttribute('data-setting-number');
    if (key === 'maxSteps') {
      const n = Math.max(4, Math.min(200, Math.round(Number(target.value) || 24)));
      void patchSettings({ maxSteps: n });
    }
    return;
  }
  if (el.matches('[data-setting-text]')) {
    const key = el.getAttribute('data-setting-text');
    if (key === 'customInstructions') void updateSettings({ customInstructions: target.value });
    return;
  }
  if (el.matches('[data-stt]')) {
    const key = el.getAttribute('data-stt') ?? '';
    const stt: SttSettings = { ...settings().stt };
    if (key === 'engine') stt.engine = target.value as SttEngine;
    else if (key === 'language') stt.language = target.value || 'auto';
    else if (key === 'cloudConnectionId') stt.cloudConnectionId = target.value || null;
    else return;
    void patchSettings({ stt });
    return;
  }
  if (el.matches('[data-stt-text]')) {
    const key = el.getAttribute('data-stt-text');
    if (key === 'cloudModel') void updateSettings({ stt: { ...settings().stt, cloudModel: target.value.trim() || 'whisper-1' } });
    return;
  }
  if (el.matches('[data-shortcut]')) {
    const key = el.getAttribute('data-shortcut');
    const value = target.value.trim();
    if (key === 'pttShortcut') void patchSettings({ pttShortcut: value });
    else if (key === 'quickBarShortcut') void patchSettings({ quickBarShortcut: value });
    return;
  }
  if (el.matches('[data-speak-voice]')) {
    void patchSettings({ speechVoice: target.value });
    return;
  }
  if (el.matches('[data-rate]')) {
    const rate = Math.max(-5, Math.min(5, Math.round(Number(target.value) || 0)));
    void patchSettings({ speechRate: rate });
    return;
  }
}

// ---- Keyboard handling ---------------------------------------------------------------------

export function onKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    if (state.modal) {
      e.preventDefault();
      closeModal();
      return;
    }
    if (state.connCtx === 'onboarding') {
      e.preventDefault();
      state.connForm = null;
      state.connCtx = null;
      state.onbPickAgain = false;
      renderApp();
      return;
    }
    return;
  }
  const el = e.target as HTMLElement | null;
  if (!el) return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    if (el.id === 'composer-input') {
      e.preventDefault();
      void startTask((el as HTMLTextAreaElement).value);
    } else if (el.closest('.conn-form')) {
      e.preventDefault();
      void saveConn();
    } else if (state.modal?.kind === 'routine' && el.matches('[data-routine="name"]')) {
      e.preventDefault();
      void saveRoutineModal();
    }
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    if (el.id === 'composer-input') {
      if (e.isComposing || state.voice.listening) return;
      e.preventDefault();
      void startTask((el as HTMLTextAreaElement).value);
    } else if (el.id === 'memory-input') {
      e.preventDefault();
      void addMemory();
    } else if (el.id === 'memory-edit-input' && !e.shiftKey) {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (state.editMemoryId) void saveMemoryEdit(state.editMemoryId);
      }
    }
  }
}

export { openConfirm, goTo };
