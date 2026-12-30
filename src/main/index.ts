import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, screen, session, shell, Tray } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {
  IPC_EVENT,
  IPC_INVOKE,
  MODES,
  type AppEvent,
  type AppStatus,
  type Bootstrap,
  type ConnectionInput,
  type DisplayInfo,
  type Mode,
  type ProviderKind,
  type RoutineInput,
  type SettingsPatch,
  type TaskStartInput,
  type UiLanguage,
  type WindowInfo,
} from '../shared/types.ts';
import { appRoot, dataDir, defaultDataDir, helperExists, helperInstallHint, iconPath, isTestMode, preloadPath, rendererFile } from './paths.ts';
import { Store } from './store.ts';
import { HelperClient } from './helper.ts';
import { OverlayController } from './overlay.ts';
import { ConfirmController } from './confirm.ts';
import { VoiceService } from './voice.ts';
import { TaskEngine } from './engine.ts';
import { chat, listModels } from './providers.ts';
import { checkForUpdate } from './updater.ts';
import { configureLinuxPasswordStore } from './linuxKeyring.ts';
import type { UpdateInfo } from '../shared/types.ts';

// Chromium only auto-detects the OS keyring on GNOME/KDE-style desktops. On Hyprland, sway,
// i3 and other compositors it silently falls back to basic_text, leaving safeStorage
// unusable. Pick the available Secret Service / KWallet before Electron starts up.
if (process.platform === 'linux') {
  try {
    configureLinuxPasswordStore(app.commandLine);
  } catch {
    /* ignore — safeStorage still works on desktops Chromium recognises */
  }
}

// Always keep Chromium's profile inside our own data directory (tests can redirect it).
// A dedicated folder means an older Skyfall 1.x install cannot block Skyfall 2 through
// a shared single-instance lock or corrupt its profile.
app.setName('Skyfall');
try {
  const override = process.env.SKYFALL_DATA_DIR && process.env.SKYFALL_DATA_DIR.trim() ? path.resolve(process.env.SKYFALL_DATA_DIR.trim()) : defaultDataDir();
  app.setPath('userData', override);
} catch {
  /* ignore */
}
if (process.platform === 'win32') app.setAppUserModelId('com.skyfall.desktop');
// Frameless transparent helper windows (overlay, quick bar, dialogs) need visuals on Linux desktops.
if (process.platform === 'linux') {
  try {
    app.commandLine.appendSwitch('enable-transparent-visuals');
  } catch {
    /* ignore */
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let store: Store;
let helper: HelperClient;
let overlay: OverlayController;
let confirmCtl: ConfirmController;
let voice: VoiceService;
let engine: TaskEngine;
let mainWindow: BrowserWindow | null = null;
let barWindow: BrowserWindow | null = null;
let voiceWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let updateInfo: UpdateInfo | null = null;
let updateChecked = false;
let trayRefreshTimer: NodeJS.Timeout | null = null;
let pttActive = false;
let quickBarVisible = false;

const TEST = isTestMode();

// ---- Small helpers ----------------------------------------------------------

function tr(en: string, trText: string): string {
  return store && store.getSettings().language === 'tr' ? trText : en;
}

function sendTo(win: BrowserWindow | null, event: AppEvent): void {
  if (win && !win.isDestroyed()) {
    try {
      win.webContents.send(IPC_EVENT, event);
    } catch {
      /* window may be navigating */
    }
  }
}

/** Broadcast an event to the visible UI windows (main + quick bar). */
function broadcast(event: AppEvent): void {
  sendTo(mainWindow, event);
  sendTo(barWindow, event);
}

function toast(kind: 'info' | 'success' | 'error', text: string): void {
  broadcast({ type: 'toast', payload: { kind, text } });
}

function displays(): DisplayInfo[] {
  const primary = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d) => ({
    id: String(d.id),
    label: d.label || `Display ${d.id}`,
    primary: d.id === primary,
    bounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
    scaleFactor: d.scaleFactor,
  }));
}

function buildStatus(): AppStatus {
  const s = store.getSettings();
  return {
    version: app.getVersion(),
    armed: engine ? !engine.isDisarmed() : true,
    running: engine ? engine.isRunning() : false,
    canResume: engine ? engine.hasPendingResume() : false,
    task: engine ? engine.getTask() : null,
    boundWindow: engine ? engine.getBoundWindow() : null,
    voice: voice ? voice.getState() : { listening: false, target: null, transcribing: false, lastError: null },
    whisper: voice ? voice.getWhisperStatus() : { installed: false, downloading: false, progress: 0 },
    helperReady: helper ? helper.ready : false,
    helperError: helper ? helper.lastError : null,
    activeConnectionId: s.activeConnectionId,
    lastScreenshotAt: engine ? engine.lastScreenshotAt : null,
    update: updateInfo,
    platform: process.platform,
  };
}

function buildBootstrap(): Bootstrap {
  return {
    settings: store.getSettings(),
    connections: store.listConnections(),
    memories: store.listMemories(),
    routines: store.listRoutines(),
    history: store.listHistory(),
    status: buildStatus(),
    displays: displays(),
  };
}

function emitBootstrap(): void {
  sendTo(mainWindow, { type: 'bootstrap', payload: buildBootstrap() });
}

function emitStatus(): void {
  const status = buildStatus();
  broadcast({ type: 'status', payload: status });
  scheduleTrayRefresh();
}

function emitTask(task = engine ? engine.getTask() : null): void {
  broadcast({ type: 'task', payload: task });
  emitStatus();
}

// ---- Windows ------------------------------------------------------------------

/** macOS needs an application menu for Cmd+C/V/A/Z/Q/W and friends; other platforms keep Electron's default. */
function setupAppMenu(): void {
  if (process.platform !== 'darwin') return;
  try {
    const template: Electron.MenuItemConstructorOptions[] = [
      { role: 'appMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } catch {
    /* ignore */
  }
}

function createMainWindow(): void {
  const dark = nativeTheme.shouldUseDarkColors;
  const win = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 980,
    minHeight: 660,
    show: false,
    title: 'Skyfall',
    icon: iconPath(process.platform === 'win32' ? 'skyfall.ico' : 'icon.png'),
    backgroundColor: dark ? '#0b101b' : '#f6f2ec',
    autoHideMenuBar: true,
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            color: dark ? '#0b101b' : '#f6f2ec',
            symbolColor: dark ? '#eef2fb' : '#1c2333',
            height: 44,
          },
        }
      : {}),
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 18, y: 22 },
        }
      : {}),
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  if (process.platform !== 'darwin') win.setMenuBarVisibility(false);
  win.loadFile(rendererFile('main'));
  win.once('ready-to-show', () => {
    if (!startHidden) win.show();
  });
  win.on('close', (e) => {
    if (isQuitting) return;
    const s = store.getSettings();
    // Some Linux desktops have no system tray; never hide the window where it could not be brought back.
    if (s.minimizeToTray && (process.platform !== 'linux' || tray)) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    mainWindow = null;
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file:')) e.preventDefault();
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (!app.isPackaged && input.type === 'keyDown' && input.key === 'F12') {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
  mainWindow = win;
}

function createVoiceWindow(): void {
  const win = new BrowserWindow({
    width: 420,
    height: 220,
    show: false,
    skipTaskbar: true,
    focusable: false,
    title: 'Skyfall Voice',
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  win.loadFile(rendererFile('voice'));
  win.on('closed', () => {
    voiceWindow = null;
  });
  voiceWindow = win;
}

const BAR_WIDTH = 660;
const BAR_HEIGHT = 152;

function createBarWindow(): void {
  const win = new BrowserWindow({
    width: BAR_WIDTH,
    height: BAR_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    title: 'Skyfall Quick Bar',
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadFile(rendererFile('bar'));
  win.on('blur', () => {
    if (TEST) return;
    setTimeout(() => {
      if (win.isDestroyed() || !win.isVisible()) return;
      if (!win.isFocused()) hideQuickBar();
    }, 140);
  });
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      hideQuickBar();
    }
  });
  win.on('closed', () => {
    barWindow = null;
  });
  barWindow = win;
}

function positionQuickBar(): void {
  if (!barWindow || barWindow.isDestroyed()) return;
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const area = display.workArea;
  const x = Math.round(area.x + (area.width - BAR_WIDTH) / 2);
  const y = Math.round(area.y + 26);
  barWindow.setBounds({ x, y, width: BAR_WIDTH, height: BAR_HEIGHT });
}

function showQuickBar(): void {
  if (!barWindow || barWindow.isDestroyed()) createBarWindow();
  const win = barWindow!;
  positionQuickBar();
  quickBarVisible = true;
  win.show();
  win.focus();
  win.setAlwaysOnTop(true, 'screen-saver');
  win.webContents.send(IPC_EVENT, { type: 'bar', payload: { shown: true } });
}

function hideQuickBar(): void {
  quickBarVisible = false;
  if (barWindow && !barWindow.isDestroyed() && barWindow.isVisible()) barWindow.hide();
}

function toggleQuickBar(): void {
  if (!barWindow || barWindow.isDestroyed()) createBarWindow();
  if (quickBarVisible && barWindow?.isVisible() && barWindow.isFocused()) hideQuickBar();
  else showQuickBar();
}

function showMain(): void {
  if (!mainWindow || mainWindow.isDestroyed()) createMainWindow();
  const win = mainWindow!;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---- Tray ---------------------------------------------------------------------

function scheduleTrayRefresh(): void {
  if (trayRefreshTimer) return;
  trayRefreshTimer = setTimeout(() => {
    trayRefreshTimer = null;
    refreshTray();
  }, 120);
}

function refreshTray(): void {
  if (!tray) return;
  const running = engine ? engine.isRunning() : false;
  const disarmed = engine ? engine.isDisarmed() : false;
  const items: Electron.MenuItemConstructorOptions[] = [
    { label: `Skyfall ${app.getVersion()}`, enabled: false },
    { type: 'separator' },
    { label: tr('Open Skyfall', 'Skyfall\'ı Aç'), click: () => showMain() },
    { label: tr('Quick bar', 'Hızlı çubuk'), click: () => toggleQuickBar() },
    { type: 'separator' },
  ];
  if (running) {
    items.push({ label: tr('Stop current task', 'Etkin görevi durdur'), click: () => engine.stop() });
  }
  if (disarmed) {
    items.push({ label: tr('Re-arm Skyfall', 'Skyfall\'ı yeniden etkinleştir'), click: () => { engine.arm(); emitBootstrap(); } });
  }
  items.push({ type: 'separator' });
  items.push({ label: tr('Quit Skyfall', 'Skyfall\'dan Çık'), click: () => { void quitApp(); } });
  try {
    tray.setContextMenu(Menu.buildFromTemplate(items));
    tray.setToolTip(disarmed ? `Skyfall — ${tr('disarmed', 'devre dışı')}` : running ? `Skyfall — ${tr('working', 'çalışıyor')}` : 'Skyfall');
  } catch {
    /* ignore */
  }
}

function createTray(): void {
  try {
    const img = nativeImage.createFromPath(iconPath('tray.png'));
    tray = new Tray(img.isEmpty() ? iconPath(process.platform === 'win32' ? 'skyfall.ico' : 'icon.png') : img);
    // macOS opens the context menu on a normal click; other platforms use click to show the window.
    if (process.platform !== 'darwin') {
      tray.on('click', () => showMain());
      tray.on('double-click', () => showMain());
    }
    refreshTray();
  } catch {
    tray = null;
  }
}

// ---- Global shortcuts -----------------------------------------------------------

let registeredQuickBar = '';

function registerQuickBarShortcut(): void {
  if (TEST) return;
  const accel = store.getSettings().quickBarShortcut.trim();
  if (registeredQuickBar) {
    try {
      globalShortcut.unregister(registeredQuickBar);
    } catch {
      /* ignore */
    }
    registeredQuickBar = '';
  }
  if (!accel) return;
  try {
    const ok = globalShortcut.register(accel, () => toggleQuickBar());
    if (ok) registeredQuickBar = accel;
    else toast('error', tr(`The quick bar shortcut ${accel} is already used by another app. Pick another one in Settings.`, `Hızlı çubuk kısayolu ${accel} başka bir uygulama tarafından kullanılıyor. Ayarlar'dan başkasını seç.`));
  } catch {
    /* invalid accelerator */
  }
}

function syncHelperHotkeys(): void {
  const s = store.getSettings();
  helper.callIfRunning('set_hotkeys', { pttAccelerator: s.pttShortcut || '', doubleEscMs: 700 }, 5000)?.catch(() => {});
}

// ---- Voice ------------------------------------------------------------------------

function startVoice(target: 'composer' | 'task'): { ok: boolean; error?: string; code?: string } {
  if (engine.isDisarmed()) {
    const error = tr('Skyfall is disarmed. Re-arm it before using voice.', 'Skyfall devre dışı. Sesi kullanmadan önce yeniden etkinleştir.');
    toast('error', error);
    return { ok: false, error, code: 'disarmed' };
  }
  const res = voice.start(target);
  if (!res.ok) {
    toast('error', res.error ?? tr('Voice input is not available.', 'Sesli giriş kullanılamıyor.'));
  }
  emitStatus();
  return res;
}

function onPttDown(): void {
  if (voice.getState().listening || voice.getState().transcribing) return;
  if (engine.isDisarmed()) {
    toast('info', tr('Skyfall is disarmed. Re-arm it to use push-to-talk.', 'Skyfall devre dışı. Bas-konuş için yeniden etkinleştir.'));
    return;
  }
  const mainFocused = Boolean(mainWindow && mainWindow.isVisible() && mainWindow.isFocused() && !(barWindow && barWindow.isVisible()));
  const res = startVoice(mainFocused ? 'composer' : 'task');
  pttActive = res.ok;
}

function onPttUp(): void {
  if (!pttActive) return;
  pttActive = false;
  voice.stop();
  emitStatus();
}

function onDoubleEscape(): void {
  if (voice.getState().listening) voice.cancel();
  pttActive = false;
  if (engine.isDisarmed()) return;
  engine.disarm();
  emitBootstrap();
  emitStatus();
}

// ---- Update check --------------------------------------------------------------------

async function runUpdateCheck(manual: boolean): Promise<UpdateInfo | null> {
  const info = await checkForUpdate(app.getVersion());
  if (info) {
    updateInfo = info;
    emitStatus();
    if (manual) {
      if (info.available) toast('info', tr(`Skyfall ${info.latest} is available.`, `Skyfall ${info.latest} yayında.`));
      else toast('success', tr('Skyfall is up to date.', 'Skyfall güncel.'));
    }
  } else if (manual) {
    toast('error', tr('Could not reach GitHub to check for updates.', 'Güncellemeleri denetlemek için GitHub\'a ulaşılamadı.'));
  }
  return info;
}

// ---- IPC ----------------------------------------------------------------------------

function stripKey(c: ConnectionInput): ConnectionInput {
  return { ...c, apiKey: c.apiKey ? String(c.apiKey) : undefined };
}

function registerIpc(): void {
  ipcMain.handle(IPC_INVOKE, async (_event, method: unknown, payload: unknown): Promise<unknown> => {
    const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    switch (method) {
      case 'app.bootstrap':
        return buildBootstrap();
      case 'app.status':
        return buildStatus();
      case 'app.info':
        return {
          version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
          dataDir: dataDir(), helperPath: helper.exePath(), helperExists: helper.exists(), helperReady: helper.ready, helperError: helper.lastError, packaged: app.isPackaged,
          appRoot: appRoot(),
        };
      case 'app.arm':
        engine.arm();
        emitBootstrap();
        return engine.isDisarmed();
      case 'app.disarm':
        engine.disarm();
        emitBootstrap();
        return engine.isDisarmed();
      case 'app.stop':
        engine.stop();
        return true;
      case 'app.showMain':
        showMain();
        return true;
      case 'app.hideToTray':
        mainWindow?.hide();
        return true;
      case 'app.openExternal': {
        const url = String(p.url ?? '');
        if (/^https?:\/\//i.test(url)) await shell.openExternal(url);
        return true;
      }
      case 'app.checkUpdate':
        return runUpdateCheck(true);
      case 'app.openUpdate':
        if (updateInfo?.url && /^https?:\/\//i.test(updateInfo.url)) await shell.openExternal(updateInfo.url);
        return true;
      case 'app.openDataDir':
        await shell.openPath(dataDir());
        return true;

      case 'settings.update': {
        const patch = (p.patch && typeof p.patch === 'object' ? p.patch : {}) as SettingsPatch;
        if (patch.mode && !MODES.includes(patch.mode)) delete patch.mode;
        if (patch.language && !['en', 'tr'].includes(patch.language)) delete patch.language;
        const before = store.getSettings();
        const next = store.updateSettings(patch);
        if (patch.theme) {
          nativeTheme.themeSource = next.theme;
        }
        if (patch.language && patch.language !== before.language) {
          refreshTray();
        }
        if (patch.pttShortcut !== undefined && patch.pttShortcut !== before.pttShortcut) syncHelperHotkeys();
        if (patch.quickBarShortcut !== undefined && patch.quickBarShortcut !== before.quickBarShortcut) registerQuickBarShortcut();
        if (patch.launchAtLogin !== undefined && !TEST) {
          try {
            if (process.platform === 'darwin') {
              app.setLoginItemSettings({ openAtLogin: next.launchAtLogin });
            } else {
              app.setLoginItemSettings({ openAtLogin: next.launchAtLogin, path: process.execPath, args: app.isPackaged ? [] : [app.getAppPath()] });
            }
          } catch {
            /* ignore */
          }
        }
        if (patch.mode) overlay.setMode(next.mode);
        emitBootstrap();
        emitStatus();
        return buildBootstrap();
      }

      case 'connections.save': {
        const input = stripKey((p.input ?? {}) as ConnectionInput);
        input.kind = (['openai', 'anthropic', 'gemini'].includes(String(input.kind)) ? input.kind : 'openai') as ProviderKind;
        store.saveConnection(input);
        emitBootstrap();
        emitStatus();
        return buildBootstrap();
      }
      case 'connections.delete': {
        store.deleteConnection(String(p.id ?? ''));
        emitBootstrap();
        emitStatus();
        return buildBootstrap();
      }
      case 'connections.setActive': {
        const id = p.id === null || p.id === undefined || p.id === '' ? null : String(p.id);
        store.setActiveConnection(id);
        emitBootstrap();
        emitStatus();
        return buildBootstrap();
      }
      case 'connections.clearKey': {
        store.clearKey(String(p.id ?? ''));
        emitBootstrap();
        return buildBootstrap();
      }
      case 'connections.listModels': {
        const kind = (['openai', 'anthropic', 'gemini'].includes(String(p.kind)) ? p.kind : 'openai') as ProviderKind;
        const baseUrl = String(p.baseUrl ?? '');
        let apiKey: string | null = typeof p.apiKey === 'string' && p.apiKey.trim() ? p.apiKey.trim() : null;
        if (!apiKey && typeof p.connectionId === 'string') {
          const conn = store.getConnection(p.connectionId);
          if (conn) apiKey = store.getKey(conn.keyId);
        }
        const models = await listModels(kind, baseUrl, apiKey);
        return { models };
      }
      case 'connections.test': {
        const conn = store.getConnection(String(p.id ?? ''));
        if (!conn) throw new Error('Connection not found.');
        const res = await chat({
          connection: conn, apiKey: store.getKey(conn.keyId), system: 'You are a connectivity test. Reply with the single word OK.', messages: [{ role: 'user', text: 'ping' }], tools: [], maxTokens: 32,
        });
        return { ok: true, text: (res.text || '(empty reply)').slice(0, 80) };
      }

      case 'windows.list': {
        const res = await helper.call<{ windows: WindowInfo[] }>('list_windows', { excludePid: process.pid }, 8000);
        return res.windows ?? [];
      }
      case 'windows.bind': {
        const hwnd = p.hwnd ? String(p.hwnd) : '';
        if (!hwnd) {
          engine.setBoundWindow(null);
          emitStatus();
          return buildStatus();
        }
        const res = await helper.call<{ windows: WindowInfo[] }>('list_windows', { excludePid: process.pid }, 8000);
        const win = (res.windows ?? []).find((w) => w.hwnd.toLowerCase() === hwnd.toLowerCase());
        if (!win) throw new Error(tr('That window is no longer open. Pick another app.', 'O pencere artık açık değil. Başka bir uygulama seç.'));
        engine.setBoundWindow(win);
        emitStatus();
        return buildStatus();
      }
      case 'windows.unbind':
        engine.setBoundWindow(null);
        emitStatus();
        return buildStatus();

      case 'task.start': {
        const input = p as unknown as TaskStartInput;
        const run = await engine.start({ prompt: String(input.prompt ?? ''), mode: MODES.includes(input.mode as Mode) ? (input.mode as Mode) : undefined });
        return run;
      }
      case 'task.stop':
        engine.stop();
        return true;
      case 'task.get':
        return engine.getTask();

      case 'memories.list':
        return store.listMemories();
      case 'memories.add':
        store.addMemory(String(p.text ?? ''));
        emitBootstrap();
        return buildBootstrap();
      case 'memories.update': {
        const res = store.updateMemory(String(p.id ?? ''), String(p.text ?? ''));
        if (!res) throw new Error('Memory not found.');
        emitBootstrap();
        return buildBootstrap();
      }
      case 'memories.delete':
        store.deleteMemory(String(p.id ?? ''));
        emitBootstrap();
        return buildBootstrap();

      case 'routines.save': {
        const r = p as unknown as RoutineInput;
        store.saveRoutine({ id: r.id, name: String(r.name ?? ''), prompt: String(r.prompt ?? ''), mode: MODES.includes(r.mode) ? r.mode : 'dry-run' });
        emitBootstrap();
        return buildBootstrap();
      }
      case 'routines.delete':
        store.deleteRoutine(String(p.id ?? ''));
        emitBootstrap();
        return buildBootstrap();
      case 'routines.run': {
        const r = store.listRoutines().find((x) => x.id === String(p.id ?? ''));
        if (!r) throw new Error('Routine not found.');
        if (engine.isRunning()) {
          toast('info', tr('Skyfall is busy. Say "stop" first.', 'Skyfall meşgul. Önce "dur" de.'));
          return null;
        }
        store.markRoutineRun(r.id);
        emitBootstrap();
        return engine.start({ prompt: r.prompt, mode: r.mode });
      }

      case 'history.clear':
        store.clearHistory();
        emitBootstrap();
        return buildBootstrap();

      case 'voice.start': {
        const target = p.target === 'task' ? 'task' : 'composer';
        return startVoice(target);
      }
      case 'voice.stop': {
        voice.stop();
        emitStatus();
        return { ok: true };
      }
      case 'voice.cancel': {
        voice.cancel();
        emitStatus();
        return { ok: true };
      }
      case 'voice.audio':
        return voice.handleAudio(p.jobId, p.wavBase64, typeof p.error === 'string' ? p.error : undefined);
      case 'app.titlebar': {
        if (mainWindow && !mainWindow.isDestroyed() && process.platform === 'win32') {
          const dark = p.dark === true;
          try {
            mainWindow.setTitleBarOverlay({ color: dark ? '#0b101b' : '#f6f2ec', symbolColor: dark ? '#eef2fb' : '#1c2333', height: 44 });
          } catch {
            /* ignore */
          }
        }
        return true;
      }
      case 'voice.whisper.status':
        return voice.getWhisperStatus();
      case 'voice.whisper.install': {
        if (voice.whisper.getStatus().downloading) return { started: true };
        void voice.whisper
          .install()
          .then(() => {
            toast('success', tr('The local speech model is ready. Press the shortcut and speak.', 'Yerel konuşma modeli hazır. Kısayola bas ve konuş.'));
            emitBootstrap();
          })
          .catch((e) => {
            toast('error', tr(`Speech model download failed: ${(e as Error).message}`, `Konuşma modeli indirilemedi: ${(e as Error).message}`));
          });
        return { started: true };
      }
      case 'voice.voices':
        return { voices: await voice.listVoices() };
      case 'voice.test': {
        const s = store.getSettings();
        const text = typeof p.text === 'string' && p.text.trim() ? p.text.trim() : tr('Hi, I am Skyfall. This is how I sound.', 'Merhaba, ben Skyfall. Sesim böyle.');
        try {
          await helper.call('speak', { text, voice: typeof p.voice === 'string' ? p.voice : s.speechVoice, rate: typeof p.rate === 'number' ? p.rate : s.speechRate }, 8000);
          return { ok: true };
        } catch (e) {
          return { ok: false, error: (e as Error).message };
        }
      }
      case 'voice.stopSpeaking':
        voice.stopSpeaking();
        return true;

      case 'overlay.state':
        return overlay.getState();
      case 'confirm.state':
        return confirmCtl.getCurrent();
      case 'confirm.respond':
        confirmCtl.respond(p.id, p.approved, p.text);
        return true;
      case 'confirm.resize':
        confirmCtl.resize(Number(p.height) || 300);
        return true;

      case 'bar.toggle':
        toggleQuickBar();
        return quickBarVisible;
      case 'bar.hide':
        hideQuickBar();
        return true;

      case 'config.exportFile': {
        const json = JSON.stringify(store.exportConfig(), null, 2);
        const saveOpts = {
          title: tr('Export Skyfall backup', 'Skyfall yedeğini dışa aktar'),
          defaultPath: path.join(app.getPath('documents'), 'Skyfall-backup.json'),
          filters: [{ name: 'JSON', extensions: ['json'] }],
        };
        const res = mainWindow && !mainWindow.isDestroyed() ? await dialog.showSaveDialog(mainWindow, saveOpts) : await dialog.showSaveDialog(saveOpts);
        if (res.canceled || !res.filePath) return { ok: false, canceled: true };
        fs.writeFileSync(res.filePath, json, 'utf8');
        return { ok: true, path: res.filePath };
      }
      case 'config.importFile': {
        const openOpts: Electron.OpenDialogOptions = {
          title: tr('Import Skyfall backup', 'Skyfall yedeğini içe aktar'),
          properties: ['openFile'],
          filters: [{ name: 'JSON', extensions: ['json'] }],
        };
        const res = mainWindow && !mainWindow.isDestroyed() ? await dialog.showOpenDialog(mainWindow, openOpts) : await dialog.showOpenDialog(openOpts);
        if (res.canceled || res.filePaths.length === 0) return { ok: false, canceled: true };
        const raw = fs.readFileSync(res.filePaths[0], 'utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error(tr('That file is not valid JSON.', 'Bu dosya geçerli bir JSON değil.'));
        }
        const added = store.importConfig(parsed);
        if (store.getSettings().language !== 'en' && store.getSettings().language !== 'tr') store.updateSettings({ language: 'en' });
        emitBootstrap();
        emitStatus();
        refreshTray();
        return { ok: true, added };
      }
      default:
        throw new Error(`Unknown method: ${String(method)}`);
    }
  });
}

// ---- App lifecycle ---------------------------------------------------------------------

async function quitApp(): Promise<void> {
  if (isQuitting) return;
  isQuitting = true;
  try {
    globalShortcut.unregisterAll();
  } catch {
    /* ignore */
  }
  try {
    await helper.dispose();
  } catch {
    /* ignore */
  }
  try {
    voice?.dispose();
    confirmCtl?.dispose();
    overlay?.dispose();
  } catch {
    /* ignore */
  }
  app.quit();
}

async function onReady(): Promise<void> {
  const preferred: UiLanguage = (app.getLocale() || '').toLowerCase().startsWith('tr') ? 'tr' : 'en';
  store = new Store(preferred);
  nativeTheme.themeSource = store.getSettings().theme;

  // Only our own renderers may use camera/microphone-style requests; everything else is denied.
  try {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
      if (permission === 'media') {
        const types = (details as { mediaTypes?: string[] })?.mediaTypes ?? [];
        callback(types.length === 0 || (types.includes('audio') && !types.includes('video')));
      } else {
        callback(false);
      }
    });
    session.defaultSession.setPermissionCheckHandler((_wc, permission, _origin, details) => {
      if (permission === 'media') return (details as { mediaType?: string })?.mediaType !== 'video';
      return false;
    });
  } catch {
    /* ignore */
  }

  helper = new HelperClient();
  overlay = new OverlayController({ preload: preloadPath(), html: rendererFile('overlay') });
  confirmCtl = new ConfirmController({ preload: preloadPath(), html: rendererFile('confirm') });

  voice = new VoiceService({
    helper,
    store,
    overlay,
    emit: (event) => broadcast(event),
    sendRecord: (jobId, stop) => sendTo(voiceWindow, { type: 'record', payload: { jobId, stop } }),
    onTaskTranscript: (text) => {
      void engine.start({ prompt: text }).catch((e) => toast('error', (e as Error).message));
    },
  });

  engine = new TaskEngine({
    helper,
    store,
    overlay,
    confirm: confirmCtl,
    toast,
    emitTask: (task) => emitTask(task),
    emitStatus,
    emitScreenshot: (dataUrl) => broadcast({ type: 'screenshot', payload: dataUrl ? { dataUrl, ts: Date.now() } : null }),
    speak: (text) => voice.speak(text),
    onChanged: () => {
      emitBootstrap();
    },
    minimizeMain: () => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()) mainWindow.minimize();
    },
    isTest: () => TEST,
  });

  setupAppMenu();
  createMainWindow();
  createVoiceWindow();
  createBarWindow();
  createTray();
  registerIpc();

  helper.on('status', (ready: boolean, error: string | null) => {
    emitStatus();
    if (ready) {
      syncHelperHotkeys();
    } else if (error && voiceWindow) {
      sendTo(mainWindow, { type: 'status', payload: buildStatus() });
      if (error.includes('not found') || error.includes('could not start')) toast('error', error);
    }
  });
  helper.on('helper-event', (name: string) => {
    if (name === 'ptt_down') onPttDown();
    else if (name === 'ptt_up') onPttUp();
    else if (name === 'double_escape') onDoubleEscape();
  });
  helper.on('exit', () => {
    emitStatus();
    if (voice.getState().listening) voice.cancel();
    pttActive = false;
  });

  if (helper.exists()) {
    try {
      await helper.ensure();
      syncHelperHotkeys();
    } catch {
      /* status/toast already emitted */
    }
  } else if (!TEST) {
    toast('error', `Skyfall Helper is missing (${helper.exePath()}). ${helperInstallHint()}`);
  }

  registerQuickBarShortcut();

  app.on('second-instance', () => showMain());
  app.on('activate', () => showMain());

  if (!TEST && store.getSettings().checkUpdates && !updateChecked) {
    updateChecked = true;
    setTimeout(() => {
      void runUpdateCheck(false);
    }, 3500);
  }
}

const startHidden = process.argv.includes('--hidden');

app.whenReady().then(onReady).catch((e) => {
  try {
    dialog.showErrorBox('Skyfall could not start', String((e as Error)?.stack ?? e));
  } catch {
    /* ignore */
  }
  app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('will-quit', () => {
  try {
    globalShortcut.unregisterAll();
  } catch {
    /* ignore */
  }
});

app.on('window-all-closed', () => {
  // macOS apps stay alive until Cmd+Q. On Windows Skyfall lives in the tray; on Linux it quits
  // when closing to tray is turned off.
  if (process.platform === 'darwin') return;
  if (process.platform === 'linux' && !store?.getSettings().minimizeToTray) app.quit();
});

app.on('child-process-gone', () => {
  /* keep running even if a Chromium child restarts */
});

process.on('uncaughtException', (err) => {
  try {
    console.error('[skyfall] uncaught', err);
  } catch {
    /* ignore */
  }
});

void helperExists;
