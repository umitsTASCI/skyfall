import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  Tray,
  type Display,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setDefaultResultOrder } from "node:dns";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { setDefaultAutoSelectFamily } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Windows dual-stack networks can advertise an IPv6 route that blackholes
// outbound connections while IPv4 works. Happy Eyeballs then stalls every
// provider request for 10+ seconds; prefer IPv4 and keep the family fixed so
// direct provider calls connect immediately.
try {
  setDefaultAutoSelectFamily(false);
} catch {
  // Older runtimes may not expose the toggle; IPv4-first still applies.
}
try {
  setDefaultResultOrder("ipv4first");
} catch {
  // Best effort network tuning.
}
import { defaultConfigPath } from "../config/store.ts";
import type { SkyfallConfig } from "../config/schema.ts";
import { FileSecretVault, type VaultCipher } from "../config/vault.ts";
import { FileMemoryStore } from "../memory/store.ts";
import type {
  AgentEventView,
  ConfigFileExportResult,
  ConfigFileImportResult,
  ConfigUpdateResult,
  HostChannel,
  HostState,
  SessionExportResult,
  UpdateActionResult,
  UpdateState,
} from "./bridge.ts";
import { normalizeLanguage, t } from "./renderer/i18n.ts";
import {
  buildUninstallScript,
  isSafeSkyfallTargetPath,
  needsElevationForUninstall,
  resolveUninstallTargets,
} from "./uninstall.ts";
import {
  UPDATE_REPO,
  UpdateError,
  buildUpdateApplyScript,
  checkForUpdate,
  downloadUpdate,
  needsElevationForUpdate,
  readUpdateResultMarker,
  resolveInstalledLayout,
  updateResultPath,
  type InstalledLayout,
  type UpdateDownload,
  type UpdateManifest,
} from "./updater.ts";
import {
  AgentHost,
  CONFIG_IMPORT_TOO_LARGE_ERROR,
  MAX_CONFIG_IMPORT_BYTES,
  type CursorOverlayState,
  type VoiceCaptureController,
} from "./host.ts";
import {
  clampPanelBounds,
  loginItemLaunch,
  shouldHideWindowOnClose,
  shouldShowFloatingPanel,
  startupWindowMode,
  type PanelBounds,
  type StartupWindowMode,
} from "./shell-prefs.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const RENDERER_DIR = resolve(HERE, "renderer");
const PRELOAD_PATH = join(HERE, "preload.cjs");
const TRAY_ICON_PATH = join(HERE, "assets", "tray.png");
const APP_ICON_PATH = join(HERE, "assets", "skyfall.ico");
const APP_ORIGIN = "skyfall://app";
const APP_URL = `${APP_ORIGIN}/index.html`;
const PANEL_URL = `${APP_ORIGIN}/panel.html`;
const OVERLAY_URL = `${APP_ORIGIN}/overlay.html`;
const OVERLAY_PRELOAD_PATH = join(HERE, "overlay-preload.cjs");
const OVERLAY_POLL_MS = 16;
const SMOKE = process.env.SKYFALL_SMOKE_TEST === "1";
const AUTO_CAL_PATH = !SMOKE ? (process.env.SKYFALL_CALIBRATION_AUTO_RUN?.trim() || "") : "";
let calibrationActive = false;
let autoCalStarted = false;

const PANEL_WIDTH = 440;
const PANEL_MIN_HEIGHT = 68;
const PANEL_MAX_HEIGHT = 900;
const PANEL_DEFAULT_HEIGHT = 68;
const PANEL_MARGIN = 18;

// Electron's safeStorage key lives in Local State under the userData directory.
// Keep dev and packaged launches on the same directory so the encrypted vault
// stays readable across launch paths. Explicit --user-data-dir isolation and
// smoke runs keep their own profiles.
if (!SMOKE && !app.commandLine.hasSwitch("user-data-dir")) {
  try {
    const sharedUserData = join(app.getPath("appData"), "skyfall");
    mkdirSync(sharedUserData, { recursive: true });
    app.setPath("userData", sharedUserData);
  } catch {
    // Fall back to Electron's default userData path when the override fails.
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};
// Pure modules shared with the main process compile outside the renderer
// folder. Expose only exact URLs so the renderer root never widens.
const SHARED_RENDERER_MODULES = new Map<string, string>([
  ["/native/calibration.js", resolve(HERE, "..", "native", "calibration.js")],
  ["/agents/snippets.js", resolve(HERE, "..", "agents", "snippets.js")],
]);

const MAX_SESSION_EXPORT_BYTES = 2_000_000;
// Renderer-initiated clipboard copies (tokens, single session messages).
const MAX_CLIPBOARD_TEXT_CHARS = 200_000;

function sessionExportFileName(now = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `skyfall-session-${stamp}.md`;
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "skyfall",
    privileges: { standard: true, secure: true, supportFetchAPI: false, stream: false },
  },
]);

let mainWindow: BrowserWindow | null = null;
let panelWindow: BrowserWindow | null = null;
let panelRendererReady = false;
let mainRendererReady = false;
let screenDismissed = false;
let lastDismissedSurface: "panel" | "main" = "panel";
let overlayWindows = new Map<number, OverlayEntry>();
let overlayActive = false;
let overlayPressed = false;
let overlayTimer: NodeJS.Timeout | null = null;
// Watchdog for the floating panel: Windows shells, fullscreen apps, lock/unlock
// and display topology changes can hide the window or drop WS_EX_TOPMOST
// without Electron emitting a matching event. While the preference is on, a
// light periodic check brings the panel back and keeps it above other apps.
const PANEL_WATCHDOG_MS = 1500;
let panelWatchdogTimer: NodeJS.Timeout | null = null;
let panelLastLoadAt = 0;
let panelUnresponsiveTimer: NodeJS.Timeout | null = null;
let panelReloadAttempts = 0;

interface CursorFeed {
  visible: boolean;
  x: number;
  y: number;
  pressed: boolean;
}

interface OverlayEntry {
  win: BrowserWindow;
  displayId: number;
  bounds: PanelBounds;
  loaded: boolean;
  lastFeed: CursorFeed | null;
}
let pendingOpenSettings: { tab?: string } | null = null;
let host: AgentHost | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let updateState: UpdateState = {
  phase: "disabled",
  currentVersion: "",
  canCheck: false,
  canInstall: false,
  packaged: false,
};
let updateLayout: InstalledLayout | null = null;
let updateManifest: UpdateManifest | null = null;
let updateDownload: UpdateDownload | null = null;
let updateCheckSeq = 0;
let updateInstallInFlight = false;
let updateAutoCheckTimer: NodeJS.Timeout | null = null;
let appliedLoginItem: boolean | null = null;
let smokeTimer: NodeJS.Timeout | undefined;
let smokeFinishing = false;
const rendererErrors: string[] = [];
const smokeShotErrors: string[] = [];
let processErrorCount = 0;

// Last-resort guards: a broken child-process pipe (for example "write EOF"
// while the helper exits) or a stray rejection must never tear down the main
// process and pop Electron's crash dialog. Errors stay visible to smoke runs.
function recordProcessError(kind: string, error: unknown): void {
  processErrorCount += 1;
  if (processErrorCount > 20) return;
  const message = error instanceof Error ? error.message : String(error);
  rendererErrors.push(`${kind}: ${message.slice(0, 300)}`);
}

process.on("uncaughtException", (error) => {
  recordProcessError("main uncaughtException", error);
});
process.on("unhandledRejection", (reason) => {
  recordProcessError("main unhandledRejection", reason);
});

function resolveAppVersion(): string {
  if (app.isPackaged) return app.getVersion();
  try {
    const raw = readFileSync(resolve(HERE, "..", "..", "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version) return parsed.version;
  } catch {
    // Fall back to Electron's reported version if package.json is unavailable.
  }
  return app.getVersion();
}

let registeredVoiceHotkey: string | null = null;
let registeredVoiceHotkeyError: string | undefined;
let registeredVoiceMicHotkey: string | null = null;
let registeredVoiceMicHotkeyError: string | undefined;
let lastAppliedVoiceHotkeySig = "";
let lastAppliedMicHotkeySig = "";
let lastAppliedProxySig = "";
let providerNetSession: Electron.Session | null = null;
let proxyApplyPromise: Promise<void> = Promise.resolve();

function getProviderNetSession(): Electron.Session | null {
  if (SMOKE || !app.isReady()) return null;
  if (!providerNetSession) {
    try {
      providerNetSession = session.fromPartition("skyfall-provider-net", { cache: false });
    } catch {
      return null;
    }
  }
  return providerNetSession;
}

function applyNetworkProxy(config: SkyfallConfig): Promise<void> {
  const mode = config.network.proxyMode;
  const proxyUrl = config.network.proxyUrl.trim();
  const sig = `${mode}|${proxyUrl}`;
  if (sig === lastAppliedProxySig) return proxyApplyPromise;
  const netSession = getProviderNetSession();
  if (!netSession) return proxyApplyPromise;
  lastAppliedProxySig = sig;
  const proxyConfig: Electron.ProxyConfig =
    mode === "none"
      ? { mode: "direct" }
      : mode === "manual" && proxyUrl
        ? { proxyRules: proxyUrl, proxyBypassRules: "localhost,127.0.0.1,[::1]" }
        : { mode: "system" };
  proxyApplyPromise = netSession.setProxy(proxyConfig).catch(() => {
    // Keep lastAppliedProxySig so a bad manual proxy won't spam Electron.
  });
  return proxyApplyPromise;
}

function createProviderFetch(): typeof fetch | undefined {
  if (SMOKE) return undefined;
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const netSession = getProviderNetSession();
    if (!netSession || typeof netSession.fetch !== "function") {
      return await fetch(input, init);
    }
    const currentState = host?.getState();
    if (currentState) {
      await applyNetworkProxy(currentState.config);
    }
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return (await netSession.fetch(url, {
      ...init,
      credentials: "omit",
    } as Parameters<Electron.Session["fetch"]>[1])) as unknown as Response;
  };
}

const ACCELERATOR_MODIFIERS = new Set([
  "CommandOrControl",
  "CmdOrCtrl",
  "Command",
  "Cmd",
  "Control",
  "Ctrl",
  "Alt",
  "Option",
  "AltGr",
  "Shift",
  "Super",
  "Meta",
]);

const ACCELERATOR_KEYS = new Set<string>([
  "Space",
  "Tab",
  "Capslock",
  "Numlock",
  "Scrolllock",
  "Backspace",
  "Delete",
  "Insert",
  "Return",
  "Enter",
  "Up",
  "Down",
  "Left",
  "Right",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Escape",
  "Esc",
  "VolumeUp",
  "VolumeDown",
  "VolumeMute",
  "MediaNextTrack",
  "MediaPreviousTrack",
  "MediaStop",
  "MediaPlayPause",
  "PrintScreen",
  ...Array.from({ length: 24 }, (_, index) => `F${index + 1}`),
  ...Array.from({ length: 10 }, (_, index) => String(index)),
  ...Array.from({ length: 26 }, (_, index) => String.fromCharCode(65 + index)),
  "!",
  "@",
  "#",
  "$",
  "%",
  "^",
  "&",
  "*",
  "(",
  ")",
  "-",
  "_",
  "=",
  "+",
  "[",
  "]",
  "{",
  "}",
  "\\",
  "|",
  ";",
  ":",
  "'",
  "\"",
  ",",
  ".",
  "<",
  ">",
  "/",
  "?",
  "`",
  "~",
]);

// Strict allowlist for Electron accelerators so a bad user string can never
// register an unintended global shortcut.
function validateAccelerator(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80) return null;
  const parts = trimmed.split("+").map((part) => part.trim());
  if (parts.length === 0 || parts.length > 6 || parts.some((part) => !part)) return null;
  const key = parts[parts.length - 1]!;
  const modifiers = parts.slice(0, -1);
  if (!ACCELERATOR_KEYS.has(key)) return null;
  if (new Set(modifiers).size !== modifiers.length) return null;
  for (const modifier of modifiers) {
    if (!ACCELERATOR_MODIFIERS.has(modifier)) return null;
  }
  return [...modifiers, key].join("+");
}

function applyVoiceHotkey(state: HostState): void {
  if (SMOKE) return;
  const voice = state.config.voice;
  let desired: string | null = null;
  let error: string | undefined;
  const rawHotkey = voice.hotkey.trim();
  if (rawHotkey.length > 0) {
    desired = validateAccelerator(rawHotkey);
    if (!desired) error = "Geçersiz kısayol biçimi (örn. Ctrl+Shift+Space).";
  }
  if (registeredVoiceHotkey !== null && registeredVoiceHotkey !== desired) {
    try {
      globalShortcut.unregister(registeredVoiceHotkey);
    } catch {
      // Ignore teardown races; registration state is tracked below.
    }
    registeredVoiceHotkey = null;
  }
  // If the microphone shortcut currently owns the accelerator this summon
  // shortcut is taking over (for example after the two were swapped), release
  // it first; applyMicHotkey runs right after and re-registers its own key.
  if (desired !== null && registeredVoiceMicHotkey === desired) {
    try {
      globalShortcut.unregister(registeredVoiceMicHotkey);
    } catch {
      // Ignore teardown races; the microphone shortcut state is synced below.
    }
    registeredVoiceMicHotkey = null;
  }
  if (desired !== null && registeredVoiceHotkey === null) {
    try {
      const registered = globalShortcut.register(desired, () => {
        summonSkyfallFromHotkey();
      });
      if (registered) registeredVoiceHotkey = desired;
      else error = "Kısayol kaydedilemedi; başka bir uygulama kullanıyor olabilir.";
    } catch {
      error = "Kısayol kaydedilemedi; geçersiz veya kullanımda.";
    }
  }
  const registered = registeredVoiceHotkey !== null;
  const finalError = registered ? undefined : error;
  if (
    registeredVoiceHotkeyError !== finalError ||
    state.voice.hotkeyRegistered !== registered ||
    (state.voice.hotkeyError ?? undefined) !== finalError
  ) {
    registeredVoiceHotkeyError = finalError;
    host?.setVoiceHotkeyStatus(registered, finalError);
  }
}

function dismissFromScreen(source: "panel" | "main"): void {
  screenDismissed = true;
  lastDismissedSurface = source;
  const panel = panelWindow;
  if (panel && !panel.isDestroyed() && panel.isVisible()) {
    panel.hide();
  }
  const main = mainWindow;
  if (main && !main.isDestroyed() && main.isVisible()) {
    main.hide();
  }
}

function summonSkyfallFromHotkey(): void {
  screenDismissed = false;
  const state = host?.getState() ?? null;
  const panelAllowed = Boolean(state && shouldShowFloatingPanel(state.config.general));
  if (panelAllowed && lastDismissedSurface === "panel") {
    let win = panelWindow;
    if (!win || win.isDestroyed()) {
      panelWindow = createPanelWindow();
      win = panelWindow;
    }
    if (win && !win.isDestroyed()) {
      showPanelWindow(win);
      win.focus();
      sendToRendererWindow(win, "skyfall:focus-input");
      return;
    }
  }
  showMainWindow();
  sendToRendererWindow(mainWindow, "skyfall:focus-input");
}

function showMainWindow(): void {
  screenDismissed = false;
  const win = mainWindow;
  if (!win || win.isDestroyed()) {
    mainWindow = createWindow("shown");
    return;
  }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

function toggleMicrophoneFromHotkey(): void {
  const result = host?.toggleMicrophone("hotkey");
  if (!result || result.ok) return;
  try {
    if (Notification.isSupported()) {
      new Notification({ title: "Skyfall", body: result.message, silent: true }).show();
    }
  } catch {
    // Feedback is best effort; the settings panel still shows the shortcut state.
  }
}

function applyMicHotkey(state: HostState): void {
  if (SMOKE) return;
  const voice = state.config.voice;
  let desired: string | null = null;
  let error: string | undefined;
  const rawHotkey = voice.micHotkey.trim();
  const summon = validateAccelerator(voice.hotkey.trim());
  if (rawHotkey.length > 0) {
    desired = validateAccelerator(rawHotkey);
    if (!desired) {
      error = "Geçersiz mikrofon kısayolu biçimi (örn. Alt+Space).";
    } else if (summon !== null && desired.toLowerCase() === summon.toLowerCase()) {
      desired = null;
      error = "Mikrofon kısayolu Skyfall kısayoluyla aynı olamaz.";
    }
  }
  if (registeredVoiceMicHotkey !== null && registeredVoiceMicHotkey !== desired) {
    try {
      globalShortcut.unregister(registeredVoiceMicHotkey);
    } catch {
      // Ignore teardown races; registration state is tracked below.
    }
    registeredVoiceMicHotkey = null;
  }
  if (desired !== null && registeredVoiceMicHotkey === null) {
    try {
      const registered = globalShortcut.register(desired, () => {
        toggleMicrophoneFromHotkey();
      });
      if (registered) registeredVoiceMicHotkey = desired;
      else error = "Mikrofon kısayolu kaydedilemedi; başka bir uygulama kullanıyor olabilir.";
    } catch {
      error = "Mikrofon kısayolu kaydedilemedi; geçersiz veya kullanımda.";
    }
  }
  const registered = registeredVoiceMicHotkey !== null;
  const finalError = registered ? undefined : error;
  if (
    registeredVoiceMicHotkeyError !== finalError ||
    state.voice.micHotkeyRegistered !== registered ||
    (state.voice.micHotkeyError ?? undefined) !== finalError
  ) {
    registeredVoiceMicHotkeyError = finalError;
    host?.setVoiceMicHotkeyStatus(registered, finalError);
  }
}

function hideMainWindow(): void {
  const win = mainWindow;
  if (win && !win.isDestroyed() && win.isVisible()) win.hide();
}

function quitApplication(): void {
  isQuitting = true;
  app.quit();
}

function buildTrayMenu(state: HostState | null) {
  const lang = normalizeLanguage(state?.config.general.language);
  return Menu.buildFromTemplate([
    { label: t(lang, "tray.show"), click: () => showMainWindow() },
    { label: t(lang, "tray.hide"), click: () => hideMainWindow() },
    { type: "separator" },
    {
      label: t(lang, "tray.panel"),
      type: "checkbox",
      checked: state?.config.general.floatingPanel === true,
      enabled: state?.config.general.onboardingComplete === true,
      click: (item) => {
        setPanelPreference(item.checked);
      },
    },
    { type: "separator" },
    { label: t(lang, "tray.uninstall"), click: () => openSettingsInMain("__uninstall__") },
    { label: t(lang, "tray.quit"), click: () => quitApplication() },
  ]);
}

function createTray(): Tray | null {
  try {
    const image = nativeImage.createFromPath(TRAY_ICON_PATH);
    if (image.isEmpty()) return null;
    const next = new Tray(image);
    next.setToolTip("Skyfall");
    next.setContextMenu(buildTrayMenu(host?.getState() ?? null));
    next.on("click", () => showMainWindow());
    return next;
  } catch {
    return null;
  }
}

function syncTray(state: HostState): void {
  if (SMOKE) return;
  const desired = state.config.general.showTray === true;
  if (!desired) {
    if (tray) {
      try {
        tray.destroy();
      } catch {
        // Tray teardown is best effort; drop the reference either way.
      }
      tray = null;
      const win = mainWindow;
      if (
        win &&
        !win.isDestroyed() &&
        !win.isVisible() &&
        state.config.general.onboardingComplete === true
      ) {
        showMainWindow();
      }
    }
    return;
  }
  if (!tray) tray = createTray();
  if (tray) {
    try {
      tray.setContextMenu(buildTrayMenu(state));
    } catch {
      // A stale tray reference must not break config updates.
    }
  }
}

function syncLoginItem(state: HostState): void {
  if (SMOKE) return;
  const launch = loginItemLaunch({
    openAtLogin: state.config.general.startOnLogin === true,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
  });
  try {
    if (appliedLoginItem === null) {
      appliedLoginItem = app.getLoginItemSettings({
        path: launch.path,
        args: launch.args,
      }).openAtLogin;
    }
    if (appliedLoginItem === launch.openAtLogin) return;
    app.setLoginItemSettings({
      openAtLogin: launch.openAtLogin,
      path: launch.path,
      args: launch.args,
    });
    appliedLoginItem = launch.openAtLogin;
  } catch {
    // Startup registration is best effort; keep running and retry on the next
    // settings change.
  }
}

function workAreaForPoint(point: { x: number; y: number }): PanelBounds {
  const area = screen.getDisplayNearestPoint({
    x: Math.round(point.x),
    y: Math.round(point.y),
  }).workArea;
  return { x: area.x, y: area.y, width: area.width, height: area.height };
}

function defaultPanelBounds(): PanelBounds {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(PANEL_WIDTH, area.width);
  const height = Math.min(PANEL_DEFAULT_HEIGHT, area.height);
  return clampPanelBounds(
    {
      x: area.x + area.width - width - PANEL_MARGIN,
      y: area.y + PANEL_MARGIN,
      width,
      height,
    },
    { x: area.x, y: area.y, width: area.width, height: area.height },
    PANEL_MIN_HEIGHT,
    PANEL_MAX_HEIGHT,
  );
}

function emitPanelBounds(): void {
  const win = panelWindow;
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const { x, y, width, height } = win.getBounds();
  try {
    win.webContents.send("skyfall:panel-bounds", { x, y, width, height });
  } catch {
    // Renderer teardown must never break panel events.
  }
}

function placePanelWindow(bounds: PanelBounds): void {
  const win = panelWindow;
  if (!win || win.isDestroyed()) return;
  win.setBounds(
    { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    false,
  );
  if (win.isVisible() && !win.isAlwaysOnTop()) {
    win.setAlwaysOnTop(true, "floating");
  }
}

function showPanelWindow(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  win.showInactive();
  // Windows can drop WS_EX_TOPMOST when a hidden window is shown inactive;
  // re-apply after showing so the panel stays above other apps.
  win.setAlwaysOnTop(true, "floating");
  if (!win.isAlwaysOnTop()) {
    win.setAlwaysOnTop(true, "screen-saver");
  }
  setTimeout(() => {
    if (!win.isDestroyed() && win.isVisible() && !win.isAlwaysOnTop()) {
      win.setAlwaysOnTop(true, "screen-saver");
    }
  }, 60).unref();
}

function panelShouldStayVisible(): boolean {
  if (calibrationActive || screenDismissed) return false;
  if (!host) return false;
  return shouldShowFloatingPanel(host.getState().config.general);
}

function panelBoundsOnScreen(bounds: PanelBounds): boolean {
  // Reachable when the top strip (where the drag handle lives) overlaps a
  // display's work area; a panel hidden behind the taskbar or on a removed
  // monitor counts as lost.
  const probe = { x: bounds.x + bounds.width / 2, y: bounds.y + 18 };
  return screen.getAllDisplays().some((display) => {
    const area = display.workArea;
    return (
      probe.x >= area.x &&
      probe.x <= area.x + area.width &&
      probe.y >= area.y &&
      probe.y <= area.y + area.height
    );
  });
}

function reloadPanelWindow(win: BrowserWindow): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return;
  panelRendererReady = false;
  panelLastLoadAt = Date.now();
  try {
    win.webContents.reload();
  } catch {
    // The watchdog retries on its next tick.
  }
}

function panelWatchdogTick(): void {
  if (isQuitting) return;
  const win = panelWindow;
  if (!win || win.isDestroyed()) return;
  if (!panelShouldStayVisible()) return;
  if (!panelRendererReady) {
    // A load that never reaches panel-ready (renderer crash, fail-load) must
    // not leave the user with a permanently dead panel.
    if (
      !win.webContents.isDestroyed() &&
      !win.webContents.isLoading() &&
      Date.now() - panelLastLoadAt > 4000
    ) {
      reloadPanelWindow(win);
    }
    return;
  }
  if (!panelBoundsOnScreen(win.getBounds())) {
    reclampPanelWindow();
  }
  if (!win.isVisible() || win.isMinimized()) {
    showPanelWindow(win);
  } else {
    // No-op when still topmost; re-asserts WS_EX_TOPMOST when the shell demoted it.
    win.setAlwaysOnTop(true, "floating");
  }
}

function startPanelWatchdog(): void {
  if (panelWatchdogTimer) return;
  panelWatchdogTimer = setInterval(panelWatchdogTick, PANEL_WATCHDOG_MS);
  panelWatchdogTimer.unref?.();
}

function stopPanelWatchdog(): void {
  if (panelWatchdogTimer) {
    clearInterval(panelWatchdogTimer);
    panelWatchdogTimer = null;
  }
  if (panelUnresponsiveTimer) {
    clearTimeout(panelUnresponsiveTimer);
    panelUnresponsiveTimer = null;
  }
}

function setPanelPreference(visible: boolean): ConfigUpdateResult {
  if (!host) return { ok: false, errors: ["Host not ready."] };
  if (visible === true) screenDismissed = false;
  const result = host.updateConfig({ general: { floatingPanel: visible === true } });
  if (result.ok) applyShellPreferences(result.state);
  return result;
}

function syncPanelVisibility(state: HostState): void {
  const win = panelWindow;
  if (!win || win.isDestroyed()) return;
  if (calibrationActive || screenDismissed) {
    if (win.isVisible()) win.hide();
    return;
  }
  const shouldShow = shouldShowFloatingPanel(state.config.general);
  if (shouldShow && panelRendererReady) {
    if (!win.isVisible()) showPanelWindow(win);
    else win.setAlwaysOnTop(true, "floating");
  } else if (!shouldShow && win.isVisible()) {
    win.hide();
  }
}

function reclampPanelWindow(): void {
  const win = panelWindow;
  if (!win || win.isDestroyed()) return;
  const { x, y, width, height } = win.getBounds();
  const workArea = workAreaForPoint({ x: x + width / 2, y: y + height / 2 });
  const next = clampPanelBounds(
    { x, y, width, height },
    workArea,
    PANEL_MIN_HEIGHT,
    PANEL_MAX_HEIGHT,
  );
  placePanelWindow(next);
  emitPanelBounds();
}

function createPanelWindow(): BrowserWindow {
  const bounds = defaultPanelBounds();
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    title: "Skyfall",
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
      safeDialogs: true,
    },
  });
  win.setAlwaysOnTop(true, "floating");
  if (!SMOKE) win.setContentProtection(true);
  win.removeMenu();
  win.setMenuBarVisibility(false);

  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (details) => {
    if (details.url !== PANEL_URL) details.preventDefault();
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  win.webContents.on("console-message", (details) => {
    const info = details as unknown as { level?: unknown; message?: unknown };
    if (
      (info.level === "warning" || info.level === "error") &&
      typeof info.message === "string"
    ) {
      rendererErrors.push(`panel: ${info.message.slice(0, 400)}`);
    }
  });
  // A stray close request (Alt+F4, taskbar "Close window", a shell-level
  // close) used to flip floatingPanel off, which made the panel vanish until
  // manually re-enabled. Only the explicit Gizle button or tray toggle changes
  // the preference; any other close request is absorbed and the panel stays.
  win.on("close", (event) => {
    if (SMOKE || isQuitting) return;
    event.preventDefault();
    if (panelShouldStayVisible()) {
      if (!win.isVisible() || win.isMinimized()) showPanelWindow(win);
      else win.setAlwaysOnTop(true, "floating");
    }
  });
  // If the window gets hidden while the preference is on (shell, display
  // sleep, session lock), bring it back instead of letting it disappear.
  win.on("hide", () => {
    if (isQuitting || !panelShouldStayVisible()) return;
    const timer = setTimeout(() => {
      if (
        !isQuitting &&
        panelWindow === win &&
        !win.isDestroyed() &&
        panelShouldStayVisible() &&
        panelRendererReady &&
        !win.isVisible()
      ) {
        showPanelWindow(win);
      }
    }, 150);
    timer.unref?.();
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    rendererErrors.push(`panel: renderer gone (${details.reason})`.slice(0, 400));
    panelRendererReady = false;
    if (isQuitting) return;
    const timer = setTimeout(() => {
      if (!isQuitting && panelWindow === win && !win.isDestroyed()) {
        reloadPanelWindow(win);
      }
    }, 400);
    timer.unref?.();
  });
  win.webContents.on("unresponsive", () => {
    rendererErrors.push("panel: renderer unresponsive".slice(0, 400));
    if (isQuitting) return;
    if (panelUnresponsiveTimer) clearTimeout(panelUnresponsiveTimer);
    panelUnresponsiveTimer = setTimeout(() => {
      panelUnresponsiveTimer = null;
      if (isQuitting || win.isDestroyed() || win.webContents.isDestroyed()) return;
      try {
        win.webContents.forcefullyCrashRenderer();
      } catch {
        // render-process-gone will trigger the reload.
      }
    }, 4000);
    panelUnresponsiveTimer.unref?.();
  });
  win.webContents.on("responsive", () => {
    if (panelUnresponsiveTimer) {
      clearTimeout(panelUnresponsiveTimer);
      panelUnresponsiveTimer = null;
    }
  });
  win.webContents.on("did-finish-load", () => {
    panelReloadAttempts = 0;
  });
  win.webContents.on(
    "did-fail-load",
    (_event, _errorCode, _errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame !== true || validatedURL !== PANEL_URL) return;
      if (isQuitting) return;
      panelRendererReady = false;
      const delay = Math.min(5000, 400 * 2 ** panelReloadAttempts);
      panelReloadAttempts = Math.min(5, panelReloadAttempts + 1);
      const timer = setTimeout(() => {
        if (!isQuitting && panelWindow === win && !win.isDestroyed()) {
          reloadPanelWindow(win);
        }
      }, delay);
      timer.unref?.();
    },
  );
  win.on("moved", emitPanelBounds);
  win.on("closed", () => {
    if (panelWindow === win) {
      panelWindow = null;
      panelRendererReady = false;
    }
    if (panelUnresponsiveTimer) {
      clearTimeout(panelUnresponsiveTimer);
      panelUnresponsiveTimer = null;
    }
  });
  panelLastLoadAt = Date.now();
  void win.loadURL(PANEL_URL);
  return win;
}

function applyShellPreferences(state: HostState): void {
  syncTray(state);
  syncLoginItem(state);
  syncPanelVisibility(state);
}

function sendToRendererWindow(
  win: BrowserWindow | null,
  channel: HostChannel | string,
  payload?: unknown,
): void {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  try {
    win.webContents.send(channel, payload);
  } catch {
    // Renderer teardown must never break host state transitions.
  }
}

/* ---------- Desktop ring cursor overlay ---------- */
// While the host drives the real desktop it hides the OS cursor via the
// native helper and streams cursor coordinates here. One transparent,
// click-through, never-focused window per display draws the same monochrome
// ring cursor the app uses internally. The overlay is excluded from screen
// capture so Skyfall's own perception frames and user recordings never see it.

function sendOverlayCursorState(): void {
  const payload = { active: overlayActive };
  sendToRendererWindow(mainWindow, "skyfall:overlay-cursor", payload);
  sendToRendererWindow(panelWindow, "skyfall:overlay-cursor", payload);
}

function createOverlayWindow(display: Display): OverlayEntry {
  const bounds: PanelBounds = {
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
  };
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    acceptFirstMouse: false,
    title: "Skyfall Cursor",
    autoHideMenuBar: true,
    webPreferences: {
      preload: OVERLAY_PRELOAD_PATH,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
      backgroundThrottling: false,
      safeDialogs: true,
    },
  });
  const entry: OverlayEntry = {
    win,
    displayId: display.id,
    bounds,
    loaded: false,
    lastFeed: null,
  };
  win.setAlwaysOnTop(true, "screen-saver");
  win.setFocusable(false);
  win.setIgnoreMouseEvents(true);
  win.setSkipTaskbar(true);
  // WDA_EXCLUDEFROMCAPTURE: keep the synthetic ring out of Skyfall's own
  // screen frames and out of screen recordings; the display still shows it.
  win.setContentProtection(true);
  win.removeMenu();
  win.setMenuBarVisibility(false);

  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (details) => {
    if (details.url !== OVERLAY_URL) details.preventDefault();
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  win.webContents.on("console-message", (details) => {
    const info = details as unknown as { level?: unknown; message?: unknown };
    if (
      (info.level === "warning" || info.level === "error") &&
      typeof info.message === "string"
    ) {
      rendererErrors.push(`overlay: ${info.message.slice(0, 400)}`);
    }
  });
  win.webContents.on("did-finish-load", () => {
    entry.loaded = true;
    entry.lastFeed = null;
    pushOverlayFeeds();
  });
  win.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL) => {
      entry.loaded = false;
      if (validatedURL === OVERLAY_URL) {
        rendererErrors.push(
          `overlay: load failed (${errorCode}) ${errorDescription}`.slice(0, 400),
        );
      }
    },
  );
  win.webContents.on("render-process-gone", (_event, details) => {
    entry.loaded = false;
    entry.lastFeed = null;
    rendererErrors.push(`overlay: renderer gone (${details.reason})`.slice(0, 400));
    if (overlayActive && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      try {
        win.webContents.reload();
      } catch {
        // next tick will notice the window is gone
      }
    }
  });
  win.on("closed", () => {
    if (overlayWindows.get(entry.displayId) === entry) {
      overlayWindows.delete(entry.displayId);
    }
  });
  void win.loadURL(OVERLAY_URL);
  return entry;
}

function showOverlayEntry(entry: OverlayEntry): void {
  const win = entry.win;
  if (win.isDestroyed()) return;
  win.setBounds(entry.bounds, false);
  if (!win.isVisible()) win.showInactive();
  // Windows can drop WS_EX_TOPMOST across hide/show; re-apply after showing.
  win.setAlwaysOnTop(true, "screen-saver");
  win.setIgnoreMouseEvents(true);
  win.setFocusable(false);
}

function ensureOverlayWindows(): void {
  let displays: Display[];
  try {
    displays = screen.getAllDisplays();
  } catch {
    return;
  }
  const ids = new Set(displays.map((display) => display.id));
  for (const [id, entry] of [...overlayWindows.entries()]) {
    if (!ids.has(id) || entry.win.isDestroyed()) {
      if (!entry.win.isDestroyed()) entry.win.destroy();
      overlayWindows.delete(id);
    }
  }
  for (const display of displays) {
    const nextBounds: PanelBounds = {
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
    };
    const existing = overlayWindows.get(display.id);
    if (existing && !existing.win.isDestroyed()) {
      const changed =
        existing.bounds.x !== nextBounds.x ||
        existing.bounds.y !== nextBounds.y ||
        existing.bounds.width !== nextBounds.width ||
        existing.bounds.height !== nextBounds.height;
      existing.bounds = nextBounds;
      if (changed) {
        existing.win.setBounds(nextBounds, false);
        existing.lastFeed = null;
      }
      if (overlayActive && !existing.win.isVisible()) showOverlayEntry(existing);
      continue;
    }
    const entry = createOverlayWindow(display);
    overlayWindows.set(display.id, entry);
    if (overlayActive) showOverlayEntry(entry);
  }
}

function pushOverlayFeeds(): void {
  if (!overlayActive) return;
  let point: { x: number; y: number };
  let targetId: number;
  try {
    point = screen.getCursorScreenPoint();
    targetId = screen.getDisplayNearestPoint({
      x: Math.round(point.x),
      y: Math.round(point.y),
    }).id;
  } catch {
    return;
  }
  if (!overlayWindows.has(targetId)) ensureOverlayWindows();
  for (const entry of overlayWindows.values()) {
    if (entry.win.isDestroyed() || entry.win.webContents.isDestroyed()) continue;
    if (!entry.loaded) continue;
    const onTarget = entry.displayId === targetId;
    const feed: CursorFeed = onTarget
      ? {
          visible: true,
          x: Math.round((point.x - entry.bounds.x) * 100) / 100,
          y: Math.round((point.y - entry.bounds.y) * 100) / 100,
          pressed: overlayPressed,
        }
      : { visible: false, x: 0, y: 0, pressed: false };
    const last = entry.lastFeed;
    if (
      last &&
      last.visible === feed.visible &&
      last.x === feed.x &&
      last.y === feed.y &&
      last.pressed === feed.pressed
    ) {
      continue;
    }
    entry.lastFeed = feed;
    try {
      entry.win.webContents.send("skyfall:cursor-feed", feed);
    } catch {
      // Window teardown between ticks is harmless.
    }
  }
}

function applyCursorOverlayState(state: CursorOverlayState): void {
  const active = state.active === true;
  if (!active) {
    overlayPressed = false;
    if (!overlayActive) return;
    overlayActive = false;
    if (overlayTimer) {
      clearInterval(overlayTimer);
      overlayTimer = null;
    }
    for (const entry of overlayWindows.values()) {
      if (entry.win.isDestroyed()) continue;
      if (entry.loaded && !entry.win.webContents.isDestroyed()) {
        const hideFeed: CursorFeed = { visible: false, x: 0, y: 0, pressed: false };
        entry.lastFeed = hideFeed;
        try {
          entry.win.webContents.send("skyfall:cursor-feed", hideFeed);
        } catch {
          // Renderer teardown is harmless during deactivation.
        }
      }
      entry.win.hide();
    }
    sendOverlayCursorState();
    return;
  }
  overlayPressed = state.pressed === true;
  if (!overlayActive) {
    overlayActive = true;
    ensureOverlayWindows();
    for (const entry of overlayWindows.values()) showOverlayEntry(entry);
    if (!overlayTimer) {
      overlayTimer = setInterval(pushOverlayFeeds, OVERLAY_POLL_MS);
      overlayTimer.unref?.();
    }
    sendOverlayCursorState();
  }
  pushOverlayFeeds();
}

function handleOverlayDisplaysChanged(): void {
  reclampPanelWindow();
  if (!overlayActive) return;
  ensureOverlayWindows();
  pushOverlayFeeds();
}

function shutdownOverlayWindows(): void {
  overlayActive = false;
  overlayPressed = false;
  if (overlayTimer) {
    clearInterval(overlayTimer);
    overlayTimer = null;
  }
  for (const entry of overlayWindows.values()) {
    if (!entry.win.isDestroyed()) {
      try {
        entry.win.destroy();
      } catch {
        // Teardown is best effort while quitting.
      }
    }
  }
  overlayWindows.clear();
}

function emitToRenderer(channel: HostChannel, payload: unknown): void {
  if (channel === "skyfall:state") {
    const state = payload as HostState;
    const voiceSig = `${state.config.voice.hotkey}|${state.voice.hotkeyRegistered}|${state.voice.hotkeyError ?? ""}`;
    if (voiceSig !== lastAppliedVoiceHotkeySig) {
      lastAppliedVoiceHotkeySig = voiceSig;
      applyVoiceHotkey(state);
    }
    const micSig = `${state.config.voice.micHotkey}|${state.config.voice.hotkey}|${state.voice.micHotkeyRegistered}|${state.voice.micHotkeyError ?? ""}`;
    if (micSig !== lastAppliedMicHotkeySig) {
      lastAppliedMicHotkeySig = micSig;
      applyMicHotkey(state);
    }
    void applyNetworkProxy(state.config);
  }
  if (channel === "skyfall:live-audio") {
    // Gemini Live audio plays only in the main window renderer.
    sendToRendererWindow(mainWindow, channel, payload);
    return;
  }
  sendToRendererWindow(mainWindow, channel, payload);
  sendToRendererWindow(panelWindow, channel, payload);
}

function openSettingsInMain(tab?: string): void {
  showMainWindow();
  if (mainRendererReady) {
    sendToRendererWindow(mainWindow, "skyfall:open-settings", tab);
    return;
  }
  pendingOpenSettings = { tab };
}

function flushPendingOpenSettings(): void {
  const pending = pendingOpenSettings;
  if (!pending || !mainRendererReady) return;
  pendingOpenSettings = null;
  sendToRendererWindow(mainWindow, "skyfall:open-settings", pending.tab);
}

function registerProtocol(): void {
  protocol.handle("skyfall", async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== "app") return new Response("Not found", { status: 404 });
      const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      if (decoded.includes("\0")) return new Response("Bad request", { status: 400 });
      const sharedPath = SHARED_RENDERER_MODULES.get(decoded);
      const filePath = sharedPath ?? resolve(RENDERER_DIR, `.${decoded}`);
      if (
        sharedPath === undefined &&
        filePath !== RENDERER_DIR &&
        !filePath.startsWith(RENDERER_DIR + sep)
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      const mime = MIME[extname(filePath).toLowerCase()];
      if (!mime) return new Response("Not found", { status: 404 });
      const data = await readFile(filePath);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          "content-type": mime,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "permissions-policy": "camera=(), geolocation=(), usb=(), bluetooth=()",
          "content-security-policy":
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}

function senderRole(event: { sender: WebContents }): "main" | "panel" | null {
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    !mainWindow.webContents.isDestroyed() &&
    event.sender === mainWindow.webContents
  ) {
    return "main";
  }
  if (
    panelWindow &&
    !panelWindow.isDestroyed() &&
    !panelWindow.webContents.isDestroyed() &&
    event.sender === panelWindow.webContents
  ) {
    return "panel";
  }
  return null;
}

function isAppOrigin(url: string | undefined): boolean {
  return typeof url === "string" && (url === APP_ORIGIN || url.startsWith(`${APP_ORIGIN}/`));
}

// Registered once on the shared default session before any window exists.
// Only Skyfall's own secure scheme may use the microphone, and only audio:
// video, notifications and every other permission stay denied.
function configureMediaPermissions(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const detailsRecord = details as unknown as {
      requestingUrl?: string;
      mediaTypes?: string[];
    };
    const requestingUrl =
      typeof detailsRecord?.requestingUrl === "string"
        ? detailsRecord.requestingUrl
        : webContents?.getURL?.();
    const mediaTypes = Array.isArray(detailsRecord?.mediaTypes) ? detailsRecord.mediaTypes : [];
    if (
      permission === "media" &&
      isAppOrigin(requestingUrl) &&
      mediaTypes.includes("audio") &&
      !mediaTypes.includes("video")
    ) {
      callback(true);
      return;
    }
    callback(false);
  });
  ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return permission === "media" && isAppOrigin(requestingOrigin);
  });
}

// Main-process side of the live voice loop: relays capture commands to the
// hidden-capable main window renderer, which is the single microphone owner.
function createRendererCapture(): VoiceCaptureController {
  return {
    start: (settings) => {
      sendToRendererWindow(mainWindow, "skyfall:voice-capture", { op: "start", settings });
    },
    update: (settings) => {
      sendToRendererWindow(mainWindow, "skyfall:voice-capture", { op: "update", settings });
    },
    mute: (muted) => {
      sendToRendererWindow(mainWindow, "skyfall:voice-capture", { op: "mute", muted });
    },
    stop: () => {
      sendToRendererWindow(mainWindow, "skyfall:voice-capture", { op: "stop" });
    },
    ttsSpeaking: (speaking) => {
      sendToRendererWindow(mainWindow, "skyfall:voice-capture", { op: "tts", speaking });
    },
  };
}

function assertSender(event: IpcMainInvokeEvent): void {
  if (senderRole(event) !== "main") throw new Error("Unauthorized IPC sender.");
}

function assertAnySender(event: IpcMainInvokeEvent): void {
  if (senderRole(event) === null) throw new Error("Unauthorized IPC sender.");
}

function assertPanelSender(event: IpcMainInvokeEvent): void {
  if (senderRole(event) !== "panel") throw new Error("Unauthorized IPC sender.");
}

function registerIpc(): void {
  ipcMain.handle("skyfall:state", (event) => {
    assertAnySender(event);
    return host?.getState() ?? null;
  });
  ipcMain.handle("skyfall:config-update", (event, patch: unknown) => {
    assertSender(event);
    const result = host?.updateConfig(patch) ?? { ok: false, errors: ["Host not ready."] };
    if (result.ok) applyShellPreferences(result.state);
    return result;
  });
  ipcMain.handle("skyfall:set-mode", (event, mode: unknown) => {
    assertAnySender(event);
    const result = host?.setMode(mode) ?? { ok: false, errors: ["Host not ready."] };
    if (result.ok) applyShellPreferences(result.state);
    return result;
  });
  ipcMain.handle("skyfall:dismiss-screen", (event) => {
    const role = senderRole(event);
    if (role === null) throw new Error("Unauthorized IPC sender.");
    dismissFromScreen(role);
  });
  ipcMain.handle("skyfall:export-config-file", async (event): Promise<ConfigFileExportResult> => {
    assertSender(event);
    if (!host || !mainWindow) return { ok: false, errors: ["Host not ready."] };
    try {
      const picked = await dialog.showSaveDialog(mainWindow, {
        title: "Skyfall yapılandırmasını dışa aktar",
        defaultPath: "skyfall-config.json",
        filters: [{ name: "JSON", extensions: ["json"] }],
        properties: ["createDirectory", "showOverwriteConfirmation"],
      });
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
      await writeFile(picked.filePath, host.exportConfigText(), "utf8");
      return { ok: true, fileName: basename(picked.filePath) };
    } catch (error) {
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : "Config could not be exported."],
      };
    }
  });
  ipcMain.handle("skyfall:export-session-file", async (event, text: unknown): Promise<SessionExportResult> => {
    assertSender(event);
    if (!host || !mainWindow) return { ok: false, errors: ["Host not ready."] };
    if (typeof text !== "string" || !text.trim()) {
      return { ok: false, errors: ["No session messages to export."] };
    }
    if (Buffer.byteLength(text, "utf8") > MAX_SESSION_EXPORT_BYTES) {
      return { ok: false, errors: ["Session transcript is too large to export."] };
    }
    try {
      const lang = normalizeLanguage(host.getState().config.general.language);
      const picked = await dialog.showSaveDialog(mainWindow, {
        title: t(lang, "session.export_dialog_title"),
        defaultPath: sessionExportFileName(),
        filters: [
          { name: "Markdown", extensions: ["md"] },
          { name: "Text", extensions: ["txt"] },
        ],
        properties: ["createDirectory", "showOverwriteConfirmation"],
      });
      if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
      await writeFile(picked.filePath, text.endsWith("\n") ? text : `${text}\n`, "utf8");
      return { ok: true, fileName: basename(picked.filePath) };
    } catch (error) {
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : "Session transcript could not be exported."],
      };
    }
  });
  ipcMain.handle("skyfall:import-config-file", async (event): Promise<ConfigFileImportResult> => {
    assertSender(event);
    if (!host || !mainWindow) return { ok: false, errors: ["Host not ready."] };
    try {
      const picked = await dialog.showOpenDialog(mainWindow, {
        title: "Skyfall yapılandırmasını içe aktar",
        properties: ["openFile"],
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      const filePath = picked.filePaths[0];
      if (picked.canceled || !filePath) return { ok: false, canceled: true };
      const info = await stat(filePath);
      if (!info.isFile()) return { ok: false, errors: ["Selected path is not a file."] };
      if (info.size > MAX_CONFIG_IMPORT_BYTES) {
        return { ok: false, errors: [CONFIG_IMPORT_TOO_LARGE_ERROR] };
      }
      const text = await readFile(filePath, "utf8");
      const result = host.importConfigText(text);
      if (!result.ok) return result;
      applyShellPreferences(result.state);
      return { ok: true, state: result.state, fileName: basename(filePath) };
    } catch (error) {
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : "Config could not be imported."],
      };
    }
  });
  ipcMain.handle("skyfall:set-api-key", async (event, providerId: unknown, key: unknown) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.setApiKey(providerId, key);
  });
  ipcMain.handle("skyfall:clear-api-key", async (event, providerId: unknown) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.clearApiKey(providerId);
  });
  ipcMain.handle("skyfall:memory-update", async (event, action: unknown) => {
    assertAnySender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.updateMemory(action);
  });
  ipcMain.handle("skyfall:voice-set-key", async (event, key: unknown) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.setVoiceKey(key);
  });
  ipcMain.handle("skyfall:voice-clear-key", async (event) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.clearVoiceKey();
  });
  ipcMain.handle("skyfall:add-provider", async (event, input: unknown) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.addProvider(input);
  });
  ipcMain.handle("skyfall:remove-provider", async (event, providerId: unknown) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.removeProvider(providerId);
  });
  ipcMain.handle("skyfall:test-provider", async (event, providerId: unknown) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.testProvider(providerId);
  });
  ipcMain.handle("skyfall:select-provider", (event, providerId: unknown) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return host.selectProvider(providerId);
  });
  ipcMain.handle("skyfall:select-model", (event, providerId: unknown, modelId: unknown) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return host.selectModel(providerId, modelId);
  });
  ipcMain.handle("skyfall:fetch-provider-models", async (event, providerId: unknown) => {
    assertSender(event);
    if (!host) {
      return {
        ok: false,
        providerId: typeof providerId === "string" ? providerId : "",
        count: 0,
        error: "Host not ready.",
      };
    }
    return await host.fetchProviderModels(providerId);
  });
  ipcMain.handle("skyfall:fetch-models-preview", async (event, input: unknown) => {
    assertSender(event);
    if (!host) {
      return { ok: false, count: 0, models: [], error: "Host not ready." };
    }
    return await host.fetchModelsPreview(input);
  });
  ipcMain.handle("skyfall:refresh-catalog", async (event) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.refreshCatalog();
  });
  ipcMain.handle("skyfall:get-integration-token", async (event) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.getIntegrationToken();
  });
  ipcMain.handle("skyfall:rotate-integration-token", async (event) => {
    assertSender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return await host.rotateIntegrationToken();
  });
  ipcMain.handle("skyfall:copy-text", (event, text: unknown) => {
    assertSender(event);
    if (typeof text !== "string" || text.length === 0 || text.length > MAX_CLIPBOARD_TEXT_CHARS) {
      return false;
    }
    try {
      clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  });
function computeMainViewportAndHwnd(win: BrowserWindow): {
  ok: true;
  viewport: { left: number; top: number; width: number; height: number };
  windowHandle: string;
  toPhysical: (pt: { fx: number; fy: number }) => { x: number; y: number };
} | { ok: false; code: string; message: string } {
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  const bounds = win.getContentBounds();
  const display = screen.getDisplayMatching(bounds);
  const primary = screen.getPrimaryDisplay();
  if (display.id !== primary.id) {
    return {
      ok: false,
      code: "not_primary_display",
      message: "Kalibrasyon için ana pencereyi birincil ekrana getirin.",
    };
  }
  const scale = display.scaleFactor > 0 ? display.scaleFactor : 1;
  const viewport = {
    left: Math.round(bounds.x * scale),
    top: Math.round(bounds.y * scale),
    width: Math.round(bounds.width * scale),
    height: Math.round(bounds.height * scale),
  };
  const nativeHandle = win.getNativeWindowHandle();
  const hwnd =
    nativeHandle.length >= 8
      ? nativeHandle.readBigUInt64LE(0)
      : BigInt(nativeHandle.readUInt32LE(0));
  const windowHandle = `0x${hwnd.toString(16).toUpperCase()}`;
  const toPhysical = (pt: { fx: number; fy: number }) => ({
    x: Math.round(viewport.left + pt.fx * viewport.width),
    y: Math.round(viewport.top + pt.fy * viewport.height),
  });
  return { ok: true, viewport, windowHandle, toPhysical };
}

function nativeHwndHex(win: BrowserWindow): string {
  const nativeHandle = win.getNativeWindowHandle();
  const hwnd =
    nativeHandle.length >= 8
      ? nativeHandle.readBigUInt64LE(0)
      : BigInt(nativeHandle.readUInt32LE(0));
  return `0x${hwnd.toString(16).toUpperCase()}`;
}

async function runAutoCalibrationSuite(reportPath: string): Promise<void> {
  if (autoCalStarted) return;
  autoCalStarted = true;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  let exitCode = 1;
  try {
    await sleep(550);
    const win = mainWindow;
    if (!win || win.isDestroyed()) throw new Error("Ana pencere hazÄ±r deÄŸil.");
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    await sleep(250);
    const report = await win.webContents.executeJavaScript(
      `(() => {
        const ob = document.getElementById("onboarding-overlay");
        if (ob) ob.hidden = true;
        if (typeof window.__skyfallRunCalibrationSuite !== "function") {
          throw new Error("__skyfallRunCalibrationSuite tanÄ±mlÄ± deÄŸil");
        }
        return window.__skyfallRunCalibrationSuite("full");
      })()`,
      true,
    );
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
    exitCode = report?.ok === true && report?.failed === 0 ? 0 : 1;
  } catch (err) {
    try {
      await mkdir(dirname(reportPath), { recursive: true });
      await writeFile(
        reportPath,
        JSON.stringify({ ok: false, error: err instanceof Error ? err.stack || err.message : String(err) }, null, 2),
        "utf8",
      );
    } catch {
      // Ignore write errors during shutdown.
    }
    exitCode = 1;
  } finally {
    calibrationActive = false;
    if (host) {
      await host.setCalibrationInputLock(false).catch(() => {});
      syncPanelVisibility(host.getState());
    }
    app.exit(exitCode);
  }
}

  ipcMain.handle("skyfall:calibration-lock", async (event, active: unknown) => {
    assertSender(event);
    if (!host) return { ok: false, locked: false, message: "Host hazÄ±r deÄŸil." };
    const want = active === true;
    if (want) {
      calibrationActive = true;
      panelWindow?.hide();
      const res = await host.setCalibrationInputLock(true);
      if (!res.ok) {
        calibrationActive = false;
        syncPanelVisibility(host.getState());
      }
      return res;
    }
    const res = await host.setCalibrationInputLock(false);
    calibrationActive = false;
    syncPanelVisibility(host.getState());
    return res;
  });
  ipcMain.handle("skyfall:calibration-probe", async (event, request: unknown) => {
    assertSender(event);
    const failure = (code: string, message: string) => ({ ok: false as const, code, message });
    if (!host) return failure("host_not_ready", "Host hazÄ±r deÄŸil.");
    const win = mainWindow;
    if (!win || win.isDestroyed()) return failure("window_missing", "Ana pencere bulunamadÄ±.");
    const op =
      request && typeof request === "object" && typeof (request as { op?: unknown }).op === "string"
        ? (request as { op: string }).op
        : "";
    if (op === "enable_accessibility") {
      try {
        app.setAccessibilitySupportEnabled(true);
        await new Promise<void>((r) => setTimeout(r, 220));
        return { ok: true as const, data: { enabled: app.isAccessibilitySupportEnabled() } };
      } catch (err) {
        return failure("a11y_failed", err instanceof Error ? err.message : "EriÅŸilebilirlik aÃ§Ä±lamadÄ±.");
      }
    }
    const mainGeom = computeMainViewportAndHwnd(win);
    const refocusMain = async () => {
      try {
        if (!win.isDestroyed()) {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
      } catch {
        // Ignore teardown focus races.
      }
      await new Promise<void>((r) => setTimeout(r, 120));
    };
    if (op === "window_suite") {
      const seed =
        request && typeof request === "object" && typeof (request as { seed?: unknown }).seed === "string"
          ? (request as { seed: string }).seed
          : String(Date.now());
      const probeWin = new BrowserWindow({
        width: 420,
        height: 280,
        x: 120,
        y: 120,
        show: true,
        frame: true,
        title: "Skyfall Calibration Window Probe",
        autoHideMenuBar: true,
        backgroundColor: "#111111",
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      try {
        await probeWin.loadURL(
          "data:text/html;charset=utf-8," +
            encodeURIComponent(
              "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\"></head><body style='margin:0;background:#111;color:#eee;font:13px Segoe UI;display:flex;align-items:center;justify-content:center;height:100vh'>Skyfall Window Probe</body></html>",
            ),
        );
        await new Promise<void>((r) => setTimeout(r, 180));
        const probeHwnd = nativeHwndHex(probeWin);
        const workArea = screen.getDisplayMatching(probeWin.getBounds()).workArea;
        return await host.runWindowSuiteWithProbe(
          {
            hwnd: probeHwnd,
            getBounds: () => probeWin.getBounds(),
            isAlwaysOnTop: () => probeWin.isAlwaysOnTop(),
            isMaximized: () => probeWin.isMaximized(),
            isMinimized: () => probeWin.isMinimized(),
            isDestroyed: () => probeWin.isDestroyed(),
            workArea,
          },
          seed,
          refocusMain,
        );
      } finally {
        if (!probeWin.isDestroyed()) probeWin.destroy();
        await refocusMain();
      }
    }
    if (!mainGeom.ok) {
      return failure(mainGeom.code, mainGeom.message);
    }
    return await host.calibrationProbe(request, {
      viewport: mainGeom.viewport,
      toPhysical: mainGeom.toPhysical,
      windowHandle: mainGeom.windowHandle,
      refocusMain,
      contentProtectionOk: true,
    });
  });
  ipcMain.handle("skyfall:calibration-click", async (event, point: unknown) => {
    assertSender(event);
    const failure = (code: string, message: string) => ({ ok: false as const, code, message });
    if (!host) return failure("host_not_ready", "Host hazÄ±r deÄŸil.");
    const win = mainWindow;
    if (!win || win.isDestroyed()) return failure("window_missing", "Ana pencere bulunamadÄ±.");
    if (
      !point ||
      typeof point !== "object" ||
      typeof (point as { x?: unknown }).x !== "number" ||
      typeof (point as { y?: unknown }).y !== "number"
    ) {
      return failure("invalid_point", "Kalibrasyon noktasÄ± geÃ§ersiz.");
    }
    const { x, y } = point as { x: number; y: number };
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
      return failure("invalid_point", "Kalibrasyon noktasÄ± pencere dÄ±ÅŸÄ±nda.");
    }
    const geom = computeMainViewportAndHwnd(win);
    if (!geom.ok) return failure(geom.code, geom.message);
    const expected = geom.toPhysical({ fx: x, fy: y });
    const probe = await host.calibrateClick({ ...expected, windowHandle: geom.windowHandle });
    if (!probe.ok) return probe;
    return { ...probe, viewport: geom.viewport };
  });
  ipcMain.handle("skyfall:run", (event, task: unknown) => {
    assertAnySender(event);
    return host?.run(task) ?? { accepted: false, code: "host_not_ready", message: "Host not ready." };
  });
  ipcMain.handle("skyfall:cancel", (event) => {
    assertAnySender(event);
    host?.cancel();
  });
  ipcMain.handle("skyfall:voice-listen", (event) => {
    assertAnySender(event);
    return (
      host?.startListening("button") ?? {
        ok: false,
        code: "host_not_ready",
        message: "Host not ready.",
      }
    );
  });
  ipcMain.handle("skyfall:voice-stop", (event) => {
    assertAnySender(event);
    host?.stopListening();
  });
  ipcMain.handle("skyfall:voice-mute", (event, muted: unknown) => {
    assertAnySender(event);
    if (!host) return { ok: false, code: "host_not_ready", message: "Host not ready." };
    return host.setVoiceMuted(muted === true);
  });
  ipcMain.handle("skyfall:voice-reply-mode", (event, speakReplies: unknown) => {
    assertAnySender(event);
    if (!host) return { ok: false, errors: ["Host not ready."] };
    return host.updateConfig({ voice: { speakReplies: speakReplies === true } });
  });
  ipcMain.handle("skyfall:voice-speak", async (event, text: unknown) => {
    assertAnySender(event);
    if (!host) return { ok: false, code: "host_not_ready", message: "Host not ready." };
    if (typeof text !== "string" || text.length > 4000) {
      return { ok: false, code: "invalid_speech", message: "Seslendirilecek metin geÃ§ersiz." };
    }
    return await host.speak(text);
  });
  ipcMain.handle("skyfall:voice-whisper-install", async (event) => {
    assertAnySender(event);
    if (!host) return { ok: false, code: "host_not_ready", message: "Host not ready." };
    return await host.installWhisper();
  });
  ipcMain.handle("skyfall:voice-voices", async (event) => {
    assertAnySender(event);
    if (!host) return [];
    return await host.listTtsVoices();
  });
  ipcMain.handle("skyfall:voice-capture-ready", (event) => {
    assertSender(event);
    return true;
  });
  // Renderer microphone capture events (main window is the only capture owner).
  ipcMain.on("skyfall:voice-capture-event", (event, payload: unknown) => {
    if (senderRole(event) !== "main") return;
    host?.handleVoiceCaptureEvent(payload);
  });
  ipcMain.handle("skyfall:approve", (event, requestId: unknown, approved: unknown) => {
    assertAnySender(event);
    host?.approve(requestId, approved);
  });
  ipcMain.handle("skyfall:arm-helper", async (event) => {
    assertAnySender(event);
    const result = (await host?.armHelper()) ?? { ok: false, errors: ["Host not ready."] };
    if (result.ok) applyShellPreferences(result.state);
    return result;
  });
  ipcMain.handle("skyfall:window-minimize", (event) => {
    assertSender(event);
    mainWindow?.minimize();
  });
  ipcMain.handle("skyfall:window-close", (event) => {
    assertSender(event);
    mainWindow?.close();
  });
  ipcMain.handle("skyfall:window-always-on-top", (event, on: unknown) => {
    assertSender(event);
    mainWindow?.setAlwaysOnTop(on === true);
  });
  ipcMain.handle("skyfall:panel-visible", (event, visible: unknown) => {
    assertAnySender(event);
    return setPanelPreference(visible === true);
  });
  ipcMain.handle("skyfall:panel-ready", (event) => {
    assertPanelSender(event);
    panelRendererReady = true;
    if (host) syncPanelVisibility(host.getState());
    emitPanelBounds();
    sendOverlayCursorState();
    return true;
  });
  ipcMain.handle("skyfall:panel-restore-bounds", (event, position: unknown) => {
    assertPanelSender(event);
    if (!position || typeof position !== "object") return;
    const { x, y } = position as { x?: unknown; y?: unknown };
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      return;
    }
    const win = panelWindow;
    if (!win || win.isDestroyed()) return;
    const { width, height } = win.getBounds();
    const workArea = workAreaForPoint({ x, y });
    const next = clampPanelBounds(
      { x, y, width, height },
      workArea,
      PANEL_MIN_HEIGHT,
      PANEL_MAX_HEIGHT,
    );
    placePanelWindow(next);
    emitPanelBounds();
  });
  ipcMain.handle("skyfall:panel-resize", (event, width: unknown, height: unknown) => {
    assertPanelSender(event);
    if (typeof height !== "number" || !Number.isFinite(height)) return;
    const win = panelWindow;
    if (!win || win.isDestroyed()) return;
    const bounds = win.getBounds();
    const current = clampPanelBounds(
      bounds,
      workAreaForPoint({ x: bounds.x + bounds.width / 2, y: bounds.y + Math.max(1, bounds.height) / 2 }),
      PANEL_MIN_HEIGHT,
      PANEL_MAX_HEIGHT,
    );
    const desiredWidth =
      typeof width === "number" && Number.isFinite(width)
        ? Math.max(1, Math.min(PANEL_WIDTH, Math.round(width)))
        : current.width;
    const workArea = workAreaForPoint({
      x: current.x + current.width / 2,
      y: current.y + Math.max(1, current.height) / 2,
    });
    // Keep the right edge anchored so the orb/panel stays where the user put
    // it while the collapsed window hugs its content.
    const rightEdge = current.x + current.width;
    const next = clampPanelBounds(
      {
        x: rightEdge - desiredWidth,
        y: current.y,
        width: desiredWidth,
        height: Math.max(PANEL_MIN_HEIGHT, Math.round(height)),
      },
      workArea,
      PANEL_MIN_HEIGHT,
      PANEL_MAX_HEIGHT,
    );
    placePanelWindow(next);
    emitPanelBounds();
  });
  ipcMain.handle("skyfall:open-main", (event, tab: unknown) => {
    assertAnySender(event);
    const safeTab =
      typeof tab === "string" && tab.length > 0 && tab.length <= 40 ? tab : undefined;
    // Plain "open main" only restores/focuses the window; a tab argument means
    // "open settings on that tab" from a panel shortcut.
    if (safeTab) openSettingsInMain(safeTab);
    else showMainWindow();
  });
  ipcMain.handle("skyfall:wipe-local-data", async (event, payload: unknown) => {
    assertSender(event);
    const lang = normalizeLanguage(host?.getState().config.general.language);
    if (
      !payload ||
      typeof payload !== "object" ||
      (payload as { confirmed?: unknown }).confirmed !== true
    ) {
      return { ok: false, code: "not_confirmed", message: t(lang, "privacy_rights.wipe_failed") };
    }
    if (!host) return { ok: false, code: "host_unavailable", message: t(lang, "privacy_rights.wipe_failed") };
    return await host.wipeLocalData();
  });
  ipcMain.handle("skyfall:uninstall-app", async (event, payload: unknown) => {
    assertSender(event);
    const lang = normalizeLanguage(host?.getState().config.general.language);
    if (SMOKE) {
      return { ok: false, code: "smoke_blocked", message: "Smoke test mode." };
    }
    if (
      !payload ||
      typeof payload !== "object" ||
      (payload as { confirmed?: unknown }).confirmed !== true
    ) {
      return { ok: false, code: "not_confirmed", message: t(lang, "uninstall.failed") };
    }
    const targets = resolveUninstallTargets();
    if (
      !isSafeSkyfallTargetPath(targets.installDir) ||
      (targets.localDataDir && !isSafeSkyfallTargetPath(targets.localDataDir)) ||
      (targets.roamingDataDir && !isSafeSkyfallTargetPath(targets.roamingDataDir))
    ) {
      return { ok: false, code: "unsafe_target", message: t(lang, "uninstall.failed") };
    }
    const scriptPath = join(tmpdir(), `skyfall-uninstall-${randomUUID()}.ps1`);
    const script = buildUninstallScript(targets, {
      parentPid: process.pid,
      selfDelete: true,
    });
    try {
      await writeFile(scriptPath, script, "utf8");
    } catch (error) {
      return {
        ok: false,
        code: "script_write_failed",
        message: error instanceof Error ? error.message : t(lang, "uninstall.failed"),
      };
    }

    try {
      // Same independent-launch rule as the updater: Node's detached spawn
      // does not reliably start a hidden PowerShell `-File` script on Windows,
      // while Start-Process survives Skyfall exiting right after this returns.
      const elevated = needsElevationForUninstall(targets);
      const quoted = scriptPath.replace(/'/g, "''");
      const verb = elevated ? " -Verb RunAs" : "";
      const trigger = `Start-Process -FilePath 'powershell.exe'${verb} -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${quoted}')`;
      const res = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", trigger],
        { windowsHide: true, timeout: 60000 },
      );
      if (res.error || res.status !== 0) {
        try {
          unlinkSync(scriptPath);
        } catch {
          // Best effort cleanup.
        }
        return {
          ok: false,
          code: elevated ? "uac_cancelled" : "uninstall.failed",
          message: t(lang, elevated ? "uninstall.uac_cancelled" : "uninstall.failed"),
        };
      }
    } catch {
      try {
        unlinkSync(scriptPath);
      } catch {
        // Best effort cleanup.
      }
      return { ok: false, code: "uac_cancelled", message: t(lang, "uninstall.uac_cancelled") };
    }

    try {
      app.setLoginItemSettings({ openAtLogin: false });
    } catch {
      // Login item cleanup is best effort.
    }
    setTimeout(() => {
      isQuitting = true;
      host?.dispose();
      app.exit(0);
    }, 150);
    return { ok: true };
  });
  ipcMain.handle("skyfall:update-state", (event) => {
    assertSender(event);
    return updateState;
  });
  ipcMain.handle("skyfall:update-check", async (event) => {
    assertSender(event);
    return await checkForUpdatesInternal();
  });
  ipcMain.handle("skyfall:update-install", async (event, payload: unknown) => {
    assertSender(event);
    const confirmed =
      !!payload &&
      typeof payload === "object" &&
      (payload as { confirmed?: unknown }).confirmed === true;
    return await installUpdateInternal(confirmed);
  });
  ipcMain.handle("skyfall:ui-ready", (event) => {
    assertSender(event);
    mainRendererReady = true;
    flushPendingOpenSettings();
    sendOverlayCursorState();
    if (SMOKE) void finishSmoke();
    else if (AUTO_CAL_PATH) void runAutoCalibrationSuite(AUTO_CAL_PATH);
    return true;
  });
}

function createWindow(startMode: StartupWindowMode = "shown"): BrowserWindow {
  mainRendererReady = false;
  const win = new BrowserWindow({
    width: 980,
    height: 700,
    minWidth: 820,
    minHeight: 580,
    show: false,
    frame: false,
    backgroundColor: "#0d0d0d",
    title: "Skyfall",
    icon: APP_ICON_PATH,
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
      safeDialogs: true,
      // The hidden-to-tray window still owns the microphone capture loop, so
      // timers and audio callbacks must keep full speed in the background.
      backgroundThrottling: false,
    },
  });
  win.removeMenu();
  win.setMenuBarVisibility(false);

  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (details) => {
    if (details.url !== APP_URL) details.preventDefault();
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  win.webContents.on("console-message", (details) => {
    // Electron 45 delivers a single Event<WebContentsConsoleMessageEventParams>;
    // keep the listener arity at one so the deprecated argument form is not used.
    const info = details as unknown as { level?: unknown; message?: unknown };
    if (
      (info.level === "warning" || info.level === "error") &&
      typeof info.message === "string"
    ) {
      // Only capture renderer warnings/errors for smoke diagnostics; never log secrets.
      rendererErrors.push(info.message.slice(0, 400));
    }
  });
  win.once("ready-to-show", () => {
    if (SMOKE || startMode === "tray") return;
    win.show();
    if (startMode === "minimized") win.minimize();
  });
  win.on("session-end", () => {
    // Windows logoff/shutdown must be allowed to close the hidden tray window.
    isQuitting = true;
  });
  win.on("close", (event) => {
    if (SMOKE || isQuitting) return;
    const general = host?.getState().config.general;
    if (general && shouldHideWindowOnClose(general, tray !== null, isQuitting)) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    if (mainWindow !== win) return;
    mainWindow = null;
    mainRendererReady = false;
    // The floating panel keeps the process alive on its own; without a tray
    // there is no way back to the main window, so closing it still exits.
    if (!SMOKE && !isQuitting && !tray) quitApplication();
  });
  void win.loadURL(APP_URL);
  return win;
}

function smokeSummary(): Record<string, unknown> {
  const state: HostState | null = host?.getState() ?? null;
  return {
    title: "Skyfall",
    configLoadError: state?.configLoadError ?? null,
    provider: state?.config.providers.active ?? null,
    mode: state?.config.agent.mode ?? null,
    telemetry: state?.config.privacy.telemetry ?? null,
    helperRunning: state?.helper.running ?? false,
    helperDryRun: state?.helper.dryRun ?? null,
    helperHookActive: state?.helper.hookActive ?? null,
    rendererErrors,
    ...(smokeShotErrors.length > 0 ? { screenshotErrors: smokeShotErrors } : {}),
  };
}

async function captureSmokeScreenshot(name: string): Promise<void> {
  const dir = process.env.SKYFALL_SMOKE_SCREENSHOT;
  const win = mainWindow;
  if (!dir || !win) return;
  try {
    await mkdir(dir, { recursive: true });
    // README screenshots must never expose the local Windows account name.
    await win.webContents
      .executeJavaScript(
        `(() => {
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          const pattern = /[A-Za-z]:\\\\Users\\\\[^\\\\]+\\\\AppData\\\\Local\\\\Temp\\\\skyfall-smoke\\\\[^\\\\]+\\\\config\\.json/g;
          const nodes = [];
          while (walker.nextNode()) nodes.push(walker.currentNode);
          let changed = false;
          for (const node of nodes) {
            if (node.nodeValue && node.nodeValue.indexOf("skyfall-smoke") >= 0) {
              pattern.lastIndex = 0;
              node.nodeValue = node.nodeValue.replace(pattern, "%APPDATA%\\\\Skyfall\\\\config.json");
              changed = true;
            }
          }
          return changed;
        })()`,
      )
      .catch(() => {});
    // Hidden/occluded windows can hand back a stale compositor frame; force a
    // repaint and take a throwaway capture so the saved PNG shows current DOM.
    win.webContents.invalidate();
    await new Promise((resolve) => setTimeout(resolve, 140));
    await win.webContents.capturePage().catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 90));
    let image = await win.webContents.capturePage().catch(() => null);
    if (!image || image.isEmpty()) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      image = await win.webContents.capturePage();
    }
    await writeFile(join(dir, name), image.toPNG());
  } catch (error) {
    // Screenshot capture is a QA aid; it never changes the smoke verdict.
    smokeShotErrors.push(
      `${name}: ${error instanceof Error ? error.message : "capture failed"}`,
    );
  }
}

async function captureSettingsShots(): Promise<void> {
  if (!process.env.SKYFALL_SMOKE_SCREENSHOT || !mainWindow) return;
  await new Promise((resolve) => setTimeout(resolve, 450));
  await captureSmokeScreenshot("settings-general.png");
  const scrollSettingsTo = async (selector: string, bias = 16): Promise<boolean> => {
    const scrolled = (await mainWindow!.webContents.executeJavaScript(
      `(() => {
        const node = document.querySelector(${JSON.stringify(selector)});
        const panel = document.getElementById('settings-panel');
        if (!node || !panel) return false;
        const top = node.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop - ${bias};
        panel.scrollTop = Math.max(0, top);
        return true;
      })()`,
    )) as boolean;
    if (scrolled) await new Promise((resolve) => setTimeout(resolve, 220));
    return scrolled;
  };
  const pickTheme = async (themeId: string): Promise<void> => {
    await mainWindow!.webContents.executeJavaScript(
      `document.querySelector('.theme-card[data-theme-id="${themeId}"]')?.click()`,
    );
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const applied = (await mainWindow!.webContents.executeJavaScript(
        `document.documentElement.dataset.theme === ${JSON.stringify(themeId)} && document.querySelector('.theme-card[data-theme-id=${JSON.stringify(themeId)}]')?.getAttribute('aria-pressed') === 'true'`,
      )) as boolean;
      if (applied) break;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    await new Promise((resolve) => setTimeout(resolve, 180));
    await scrollSettingsTo(".theme-grid");
  };
  if (await scrollSettingsTo(".theme-grid")) {
    await captureSmokeScreenshot("settings-themes.png");
  }
  for (const themeId of ["midnight", "ember", "synthwave", "sakura", "nord", "terminal", "paper"]) {
    await pickTheme(themeId);
    await captureSmokeScreenshot(`theme-${themeId}.png`);
  }
  await pickTheme("custom");
  await mainWindow.webContents.executeJavaScript(
    `(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 400;
      const ctx = canvas.getContext('2d');
      if (!ctx) return false;
      const sky = ctx.createLinearGradient(0, 0, 0, 400);
      sky.addColorStop(0, '#040714');
      sky.addColorStop(0.5, '#122048');
      sky.addColorStop(0.82, '#3c2c6d');
      sky.addColorStop(1, '#6b3f7a');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, 640, 400);
      for (let i = 0; i < 130; i++) {
        const x = (i * 197.3 + 13) % 640;
        const y = (i * 83.7 + (i % 7) * 11) % 285;
        const r = 0.45 + (i % 5) * 0.32;
        ctx.fillStyle = 'rgba(255, 255, 255, ' + (0.3 + (i % 6) * 0.11) + ')';
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
      // Aurora ribbons.
      for (const [offset, hue, alpha] of [[0, 'rgba(110, 231, 255, ', 0.3], [70, 'rgba(167, 139, 250, ', 0.26], [140, 'rgba(52, 211, 153, ', 0.16]]) {
        const ribbon = ctx.createLinearGradient(0, 40 + offset, 640, 180 + offset);
        ribbon.addColorStop(0, hue + '0)');
        ribbon.addColorStop(0.45, hue + alpha + ')');
        ribbon.addColorStop(1, hue + '0)');
        ctx.fillStyle = ribbon;
        ctx.beginPath();
        ctx.moveTo(0, 150 + offset);
        ctx.bezierCurveTo(180, 40 + offset, 380, 210 + offset, 640, 80 + offset);
        ctx.lineTo(640, 120 + offset);
        ctx.bezierCurveTo(380, 250 + offset, 180, 80 + offset, 0, 190 + offset);
        ctx.closePath();
        ctx.fill();
      }
      // Horizon glow and layered mountain silhouettes.
      const glow = ctx.createRadialGradient(320, 400, 10, 320, 400, 320);
      glow.addColorStop(0, 'rgba(140, 210, 255, 0.5)');
      glow.addColorStop(1, 'rgba(140, 210, 255, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 150, 640, 250);
      ctx.fillStyle = '#0b1230';
      ctx.beginPath();
      ctx.moveTo(0, 400);
      ctx.lineTo(0, 322);
      ctx.lineTo(90, 268);
      ctx.lineTo(170, 312);
      ctx.lineTo(270, 238);
      ctx.lineTo(360, 306);
      ctx.lineTo(450, 256);
      ctx.lineTo(540, 318);
      ctx.lineTo(640, 262);
      ctx.lineTo(640, 400);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#050916';
      ctx.beginPath();
      ctx.moveTo(0, 400);
      ctx.lineTo(0, 356);
      ctx.lineTo(120, 320);
      ctx.lineTo(230, 356);
      ctx.lineTo(350, 312);
      ctx.lineTo(470, 358);
      ctx.lineTo(590, 326);
      ctx.lineTo(640, 348);
      ctx.lineTo(640, 400);
      ctx.closePath();
      ctx.fill();
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
      if (!blob) return false;
      const file = new File([blob], 'sky.jpg', { type: 'image/jpeg' });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const input = document.getElementById('theme-image-file');
      if (!(input instanceof HTMLInputElement)) return false;
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const ready = (await mainWindow.webContents.executeJavaScript(
        "!!document.querySelector('.theme-editor .theme-image-preview')",
      )) as boolean;
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (await scrollSettingsTo(".theme-image-row", 150)) {
    await captureSmokeScreenshot("theme-custom.png");
  }
  await mainWindow.webContents.executeJavaScript(
    "document.getElementById('settings-close')?.click()",
  );
  await new Promise((resolve) => setTimeout(resolve, 320));
  await captureSmokeScreenshot("theme-custom-app.png");
  await mainWindow.webContents.executeJavaScript(
    "document.getElementById('settings-button')?.click()",
  );
  {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const ready = (await mainWindow.webContents.executeJavaScript(
        "!!document.querySelector('.theme-card[data-theme-id=\"dark\"]')",
      )) as boolean;
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  }
  await pickTheme("dark");
  await mainWindow.webContents.executeJavaScript(
    "(() => { const panel = document.getElementById('settings-panel'); if (panel) panel.scrollTop = 0; })()",
  );
  const tabs = (await mainWindow.webContents.executeJavaScript(
    "[...document.querySelectorAll('[data-settings-tab]')].map((el) => el.dataset.settingsTab)",
  )) as string[];
  for (const tab of tabs) {
    if (!tab || tab === "general") continue;
    await mainWindow.webContents.executeJavaScript(
      `document.querySelector('[data-settings-tab="${tab}"]')?.click()`,
    );
    await new Promise((resolve) => setTimeout(resolve, 160));
    await captureSmokeScreenshot(`settings-${tab}.png`);
    if (tab === "agent") {
      await mainWindow.webContents.executeJavaScript(
        `(() => {
          const group = document.querySelector('.preset-group');
          if (!group || group.querySelector('.preset-card')) return false;
          group.querySelector('.preset-toolbar button')?.click();
          const name = group.querySelector('.preset-input');
          const instructions = group.querySelector('.preset-textarea');
          if (!(name instanceof HTMLInputElement) || !(instructions instanceof HTMLTextAreaElement)) return false;
          name.value = 'Concise Engineer';
          name.dispatchEvent(new Event('input', { bubbles: true }));
          instructions.value = 'Answer in short, direct sentences. Read the relevant file before changing code and state what changed in one line at every step.';
          instructions.dispatchEvent(new Event('input', { bubbles: true }));
          group.querySelector('.preset-editor-actions .btn-primary')?.click();
          return true;
        })()`,
      );
      {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const ready = (await mainWindow.webContents.executeJavaScript(
            "!!document.querySelector('.preset-group .preset-card')",
          )) as boolean;
          if (ready) break;
          await new Promise((resolve) => setTimeout(resolve, 70));
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 220));
      if (await scrollSettingsTo(".preset-group")) {
        await captureSmokeScreenshot("settings-presets.png");
      }
    }
    if (tab === "integrations") {
      await mainWindow.webContents.executeJavaScript(
        "(() => { const body = document.querySelector('.drawer-body'); if (body) body.scrollTop = body.scrollHeight; })()",
      );
      await new Promise((resolve) => setTimeout(resolve, 160));
      await captureSmokeScreenshot("settings-integrations-status.png");
    }
  }
}

async function capturePanelScreenshot(name: string): Promise<void> {
  const dir = process.env.SKYFALL_SMOKE_SCREENSHOT;
  const win = panelWindow;
  if (!dir || !win || win.isDestroyed()) return;
  try {
    await mkdir(dir, { recursive: true });
    let image = await win.webContents.capturePage().catch(() => null);
    if (!image || image.isEmpty()) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      image = await win.webContents.capturePage();
    }
    await writeFile(join(dir, name), image.toPNG());
  } catch (error) {
    smokeShotErrors.push(`${name}: ${error instanceof Error ? error.message : "capture failed"}`);
  }
}

async function finishSmoke(): Promise<void> {
  if (smokeFinishing) return;
  smokeFinishing = true;
  if (smokeTimer) {
    clearTimeout(smokeTimer);
    smokeTimer = undefined;
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  let onboardingShown = false;
  let onboardingOk = false;
  let onboardingSteps = 0;
  try {
    const win = mainWindow;
    if (win) {
      onboardingShown =
        (await win.webContents.executeJavaScript(
          "(() => { const el = document.getElementById('onboarding-overlay'); return !!el && !el.hidden; })()",
        )) === true;
      if (onboardingShown) {
        await captureSmokeScreenshot("onboarding.png");
        // Walk every wizard step so rendering errors in any step fail smoke.
        for (let step = 1; step < 5; step++) {
          const clicked =
            (await win.webContents.executeJavaScript(
              "(() => { const b = document.getElementById('onboarding-next'); if (!b || b.disabled) return false; b.click(); return true; })()",
            )) === true;
          if (!clicked) break;
          await new Promise((resolve) => setTimeout(resolve, 70));
          const advanced =
            (await win.webContents.executeJavaScript(
              "Number(document.getElementById('onboarding-overlay')?.dataset.step ?? -1)",
            )) === step;
          if (!advanced) break;
          onboardingSteps = step;
          await captureSmokeScreenshot(`onboarding-step-${step + 1}.png`);
        }
        await win.webContents.executeJavaScript(
          "document.getElementById('onboarding-skip')?.click()",
        );
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const hidden =
            (await win.webContents.executeJavaScript(
              "document.getElementById('onboarding-overlay')?.hidden === true",
            )) === true;
          if (hidden && host?.getState().config.general.onboardingComplete === true) {
            onboardingOk = onboardingSteps === 4;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      } else {
        onboardingOk = host?.getState().config.general.onboardingComplete === true;
      }
      await captureSmokeScreenshot("main.png");
    }
  } catch (error) {
    rendererErrors.push(error instanceof Error ? error.message : "Smoke onboarding check failed.");
  }
  // Give the native helper a bounded window to answer its ping before we
  // summarize, so a slow start is not reported as a missing helper.
  const helperDeadline = Date.now() + 8000;
  while (host && host.getState().helper.running === false && Date.now() < helperDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  let bridgeOk = false;
  let paletteOk = false;
  let configUxOk = false;
  let modeSwitchOk = false;
  let reasoningUxOk = false;
  let tabCount = 0;
  let title = "";
  try {
    const win = mainWindow;
    if (win) {
      const info = (await win.webContents.executeJavaScript(
        "(() => { const button = document.getElementById('settings-button'); if (button) button.click(); return { title: document.title, bridge: typeof window.skyfall === 'object' && window.skyfall !== null, tabs: document.querySelectorAll('[data-settings-tab]').length, runButton: !!document.getElementById('run-button'), drawerOpen: !document.getElementById('settings-drawer')?.hidden, settingsFields: document.getElementById('settings-panel')?.childElementCount ?? 0 }; })()",
      )) as {
        title: string;
        bridge: boolean;
        tabs: number;
        runButton: boolean;
        drawerOpen: boolean;
        settingsFields: number;
      };
      bridgeOk = info.bridge && info.runButton && info.drawerOpen && info.settingsFields > 0;
      tabCount = info.tabs;
      title = info.title;
      await captureSettingsShots();
      const ux = (await win.webContents.executeJavaScript(
        `(() => {
          const search = document.getElementById('settings-search');
          const clear = document.getElementById('settings-search-clear');
          const levelButtons = [...document.querySelectorAll('#settings-level-switch [data-config-level]')];
          const basicPressed = levelButtons.find((b) => b.dataset.configLevel === 'basic')?.getAttribute('aria-pressed') === 'true';
          if (!search || !clear) return { ok: false };
          search.value = 'token';
          search.dispatchEvent(new Event('input', { bubbles: true }));
          const results = document.querySelector('#settings-panel .settings-results');
          const resultGroups = results ? results.querySelectorAll('.settings-group').length : 0;
          const resultText = results ? results.textContent || '' : '';
          const hitTabs = document.querySelectorAll('[data-settings-tab].has-search-hits').length;
          const emptyResult = !!document.querySelector('#settings-panel .search-empty');
          clear.click();
          const resultsCleared = !document.querySelector('#settings-panel .settings-results');
          document.querySelector('[data-settings-tab="general"]')?.click();
          const backupButtons = !!document.getElementById('config-export') && !!document.getElementById('config-import');
          return {
            ok: levelButtons.length === 3 && basicPressed && resultGroups > 0 && resultText.toLowerCase().includes('token') && hitTabs > 0 && !emptyResult && resultsCleared && backupButtons,
            levelButtons: levelButtons.length,
            resultGroups,
            hitTabs,
            resultsCleared,
            backupButtons,
            basicPressed,
          };
        })()`,
      )) as { ok: boolean };
      configUxOk = ux.ok === true;
      // Close settings and verify the separate Skydive-style command palette surface.
      await win.webContents.executeJavaScript(
        "(() => { document.getElementById('settings-button')?.click(); return true; })()",
      );
      await new Promise((resolve) => setTimeout(resolve, 120));
      const paletteInfo = (await win.webContents.executeJavaScript(
        "(() => { const task = document.getElementById('task-input'); if (task) task.value = 'Mail app â€” Open'; document.getElementById('palette-button')?.click(); const p = document.getElementById('command-palette'); const list = document.getElementById('palette-list'); const input = document.getElementById('palette-command'); return { open: !!p && !p.hidden, layer: document.getElementById('palette-layer')?.hidden === false, rows: list ? list.querySelectorAll('.palette-row').length : 0, command: input ? input.value : '', settingsClosed: document.getElementById('settings-drawer')?.hidden === true }; })()",
      )) as {
        open: boolean;
        layer: boolean;
        rows: number;
        command: string;
        settingsClosed: boolean;
      };
      await new Promise((resolve) => setTimeout(resolve, 220));
      await captureSmokeScreenshot("palette.png");
      const paletteClosed =
        (await win.webContents.executeJavaScript(
          "(() => { document.getElementById('palette-close')?.click(); return document.getElementById('command-palette')?.hidden === true; })()",
        )) === true;
      paletteOk =
        paletteInfo.open &&
        paletteInfo.layer &&
        paletteInfo.rows > 0 &&
        paletteInfo.settingsClosed &&
        paletteInfo.command === "Mail app â€” Open" &&
        paletteClosed;

      // Verify mode switching via sidebar buttons (direct + confirmed) and return to dry_run.
      await win.webContents.executeJavaScript(
        "(() => { document.querySelector('.mode-btn[data-mode=\"guide\"]')?.click(); return true; })()",
      );
      let guideOk = false;
      const guideDeadline = Date.now() + 2000;
      while (Date.now() < guideDeadline) {
        if (host?.getState().config.agent.mode === "guide") {
          guideOk = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      await win.webContents.executeJavaScript(
        "(() => { document.querySelector('.mode-btn[data-mode=\"drive\"]')?.click(); return true; })()",
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      const modalShown =
        (await win.webContents.executeJavaScript(
          "document.getElementById('confirm-modal')?.hidden === false",
        )) === true;
      await win.webContents.executeJavaScript(
        "(() => { document.getElementById('confirm-ok')?.click(); return true; })()",
      );
      let driveOk = false;
      const driveDeadline = Date.now() + 2000;
      while (Date.now() < driveDeadline) {
        if (host?.getState().config.agent.mode === "drive") {
          driveOk = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      await win.webContents.executeJavaScript(
        "(() => { document.querySelector('.mode-btn[data-mode=\"dry_run\"]')?.click(); return true; })()",
      );
      let dryOk = false;
      const dryDeadline = Date.now() + 2000;
      while (Date.now() < dryDeadline) {
        if (host?.getState().config.agent.mode === "dry_run") {
          dryOk = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      modeSwitchOk = guideOk && modalShown && driveOk && dryOk;

      // Verify universal thinking level selector exposes all 7 levels and persists changes.
      const reasoningCheck = (await win.webContents.executeJavaScript(
        `(() => {
          const sel = document.getElementById('composer-reasoning-select');
          if (!sel) return { ok: false, count: 0 };
          const values = [...sel.options].map((o) => o.value);
          sel.value = 'high';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: values.length === 7 && values.includes('auto') && values.includes('off') && values.includes('xhigh'), count: values.length };
        })()`,
      )) as { ok: boolean; count: number };
      let reasoningSaved = false;
      const rDeadline = Date.now() + 2000;
      while (Date.now() < rDeadline) {
        const s = host?.getState();
        const activeId = s?.config.providers.active;
        if (activeId && s?.config.providers.profiles[activeId]?.reasoningEffort === "high") {
          reasoningSaved = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      await win.webContents.executeJavaScript(
        `(() => {
          const sel = document.getElementById('composer-reasoning-select');
          if (sel) {
            sel.value = 'auto';
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return true;
        })()`,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      reasoningUxOk = reasoningCheck.ok && reasoningSaved;
    }
  } catch (error) {
    rendererErrors.push(error instanceof Error ? error.message : "Smoke script failed.");
  }
  let panelOk = false;
  let dismissSummonOk = false;
  let panelDiag: Record<string, unknown> | null = null;
  try {
    const panel = panelWindow;
    if (panel && !panel.isDestroyed()) {
      const readyDeadline = Date.now() + 5000;
      while (Date.now() < readyDeadline && (!panelRendererReady || !panel.isVisible())) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const shown = panel.isVisible();
      let domInfo: Record<string, unknown> = {};
      if (panelRendererReady) {
        domInfo = (await panel.webContents.executeJavaScript(
          "(() => ({ bridge: typeof window.skyfall === 'object' && window.skyfall !== null, title: document.title, root: !!document.getElementById('panel-root'), input: !!document.getElementById('panel-task-input'), runButton: !!document.getElementById('panel-run-button'), micButton: !!document.getElementById('panel-mic-button'), openMainButton: !!document.getElementById('panel-open-main'), settingsButton: !!document.getElementById('panel-settings'), hideButton: !!document.getElementById('panel-hide'), provider: document.getElementById('panel-provider')?.textContent ?? '', status: document.getElementById('panel-status-text')?.textContent ?? '', width: window.innerWidth, height: window.innerHeight }))()",
        )) as Record<string, unknown>;
      }
      await capturePanelScreenshot("panel.png");
      // The panel's hide button persists floatingPanel=false and removes it.
      let hideOk = false;
      if (domInfo.hideButton === true) {
        await panel.webContents.executeJavaScript(
          "document.getElementById('panel-hide')?.click()",
        );
        const hideDeadline = Date.now() + 2500;
        while (Date.now() < hideDeadline) {
          if (!panel.isVisible() && host?.getState().config.general.floatingPanel === false) {
            hideOk = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      // Re-enabling from the main renderer restores it without stealing focus.
      let showOk = false;
      if (hideOk && mainWindow) {
        const enabled = (await mainWindow.webContents.executeJavaScript(
          "window.skyfall.setPanelVisible(true).then((result) => result && result.ok === true)",
        )) === true;
        const showDeadline = Date.now() + 2500;
        while (enabled && Date.now() < showDeadline) {
          if (panel.isVisible() && host?.getState().config.general.floatingPanel === true) {
            showOk = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 160));
      const toggleSynced =
        mainWindow && !mainWindow.isDestroyed()
          ? (await mainWindow.webContents.executeJavaScript(
              "document.getElementById('panel-button')?.getAttribute('aria-pressed') === 'true'",
            )) === true
          : false;
      panelDiag = {
        shown,
        visible: panel.isVisible(),
        alwaysOnTop: panel.isAlwaysOnTop(),
        skipTaskbar:
          (panel as unknown as { isSkipTaskbar?: () => boolean }).isSkipTaskbar?.() ?? null,
        ...domInfo,
        hideOk,
        showOk,
        toggleSynced,
      };
      panelOk =
        shown &&
        panel.isVisible() &&
        panel.isAlwaysOnTop() &&
        domInfo.bridge === true &&
        domInfo.root === true &&
        domInfo.input === true &&
        domInfo.runButton === true &&
        domInfo.micButton === true &&
        domInfo.openMainButton === true &&
        domInfo.settingsButton === true &&
        domInfo.hideButton === true &&
        typeof domInfo.provider === "string" &&
        domInfo.provider.length > 0 &&
        hideOk &&
        showOk &&
        toggleSynced;

      // Verify Esc dismiss hides Skyfall (watchdog must NOT pop it back) and
      // Ctrl+Shift+Space summon brings it back without opening the microphone.
      dismissFromScreen("panel");
      await new Promise((resolve) => setTimeout(resolve, 60));
      panelWatchdogTick();
      const stayedHidden = !panel.isVisible() && screenDismissed === true;
      summonSkyfallFromHotkey();
      await new Promise((resolve) => setTimeout(resolve, 80));
      const summonedBack = panel.isVisible() && screenDismissed === false;
      const micStayedClosed = host?.getState().voice.listening === false;
      dismissSummonOk = stayedHidden && summonedBack && micStayedClosed;
    }
  } catch (error) {
    rendererErrors.push(error instanceof Error ? error.message : "Smoke panel check failed.");
  }
  const vaultOk = host ? await verifySmokeVault(host) : false;
  const trayIconOk = verifyTrayIcon();
  const base = smokeSummary();
  const summary = {
    ...base,
    onboardingShown,
    onboardingSteps,
    onboardingOk,
    bridgeOk,
    paletteOk,
    configUxOk,
    modeSwitchOk,
    reasoningUxOk,
    panelOk,
    dismissSummonOk,
    ...(panelOk ? {} : { panelDiag }),
    tabCount,
    title,
    vaultOk,
    trayIconOk,
  };
  const helperOk =
    base.helperRunning === true && base.helperDryRun === true && base.helperHookActive === false;
  const ok =
    onboardingOk &&
    bridgeOk &&
    paletteOk &&
    configUxOk &&
    modeSwitchOk &&
    reasoningUxOk &&
    panelOk &&
    dismissSummonOk &&
    tabCount >= 10 &&
    rendererErrors.length === 0 &&
    base.configLoadError === null &&
    base.mode === "dry_run" &&
    base.telemetry === false &&
    helperOk &&
    vaultOk &&
    trayIconOk;
  const line = `${ok ? "SKYFALL_SMOKE_OK" : "SKYFALL_SMOKE_FAIL"} ${JSON.stringify(summary)}\n`;
  process.stdout.write(line, () => app.exit(ok ? 0 : 1));
  setTimeout(() => app.exit(ok ? 0 : 1), 1500).unref();
}

function verifyTrayIcon(): boolean {
  try {
    const image = nativeImage.createFromPath(TRAY_ICON_PATH);
    const size = image.getSize();
    return !image.isEmpty() && size.width >= 16 && size.height === size.width;
  } catch {
    return false;
  }
}

async function createCipher(): Promise<VaultCipher | null> {
  try {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return null;
    return {
      encrypt: async (plaintext) =>
        (await safeStorage.encryptStringAsync(plaintext)).toString("base64"),
      decrypt: async (encoded) => {
        const decrypted = await safeStorage.decryptStringAsync(
          Buffer.from(encoded, "base64"),
        );
        return decrypted.result;
      },
    };
  } catch {
    // No weak fallback: without OS-backed encryption keys stay session-only.
    return null;
  }
}

async function createVault(configPath: string, cipher?: VaultCipher | null): Promise<FileSecretVault | null> {
  const active = cipher === undefined ? await createCipher() : cipher;
  if (!active) return null;
  try {
    return new FileSecretVault(join(dirname(configPath), "vault.bin"), active);
  } catch {
    return null;
  }
}

// Encrypted long-term memory + continuous session transcript next to the
// config. Without OS-backed encryption the store stays RAM-only for this run.
function createMemoryStore(configPath: string, cipher: VaultCipher | null): FileMemoryStore {
  if (!cipher) return new FileMemoryStore(null, null);
  try {
    return new FileMemoryStore(join(dirname(configPath), "memory.bin"), cipher);
  } catch {
    return new FileMemoryStore(null, null);
  }
}

async function verifySmokeVault(smokeHost: AgentHost): Promise<boolean> {
  const state = smokeHost.getState();
  if (state.vault.persistent !== true) return false;
  const providerId = "opencode-zen";
  const dummy = "skyfall-smoke-dummy-key-not-a-secret";
  const saved = await smokeHost.setApiKey(providerId, dummy);
  if (!saved.ok) return false;
  let atRestOk = false;
  try {
    const vaultPath = join(dirname(state.configPath), "vault.bin");
    if (existsSync(vaultPath)) {
      const raw = readFileSync(vaultPath, "utf8");
      const configured =
        smokeHost.getState().providers.find((item) => item.id === providerId)
          ?.apiKeyConfigured === true;
      atRestOk =
        raw.length > 0 &&
        !raw.includes(dummy) &&
        !raw.includes(providerId) &&
        configured;
    }
  } catch {
    atRestOk = false;
  }
  const cleared = await smokeHost.clearApiKey(providerId);
  const clearedState =
    smokeHost.getState().providers.find((item) => item.id === providerId)
      ?.apiKeyConfigured === false;
  return atRestOk && cleared.ok && clearedState;
}

/* ---------- In-app GitHub updater ---------- */

function updateUserAgent(): string {
  return `Skyfall/${updateState.currentVersion} (+https://github.com/${UPDATE_REPO})`;
}

function updateErrorInfo(error: unknown): { code: string; message: string } {
  if (error instanceof UpdateError) {
    return {
      code: error.code,
      message: error.detail ? `${error.message} (${error.detail})` : error.message,
    };
  }
  return {
    code: "apply_failed",
    message: error instanceof Error ? error.message : String(error),
  };
}

function pushUpdateState(): void {
  sendToRendererWindow(mainWindow, "skyfall:update", updateState);
}

// Applies a state patch and keeps the derived action flags aligned with the
// phase so the renderer never has to guess what is clickable.
function setUpdateState(patch: Partial<UpdateState>): void {
  const next: UpdateState = { ...updateState, ...patch };
  const busyPhase =
    next.phase === "checking" || next.phase === "downloading" || next.phase === "installing";
  next.canCheck = next.packaged && !busyPhase;
  next.canInstall = next.packaged && (next.phase === "available" || next.phase === "ready");
  updateState = next;
  pushUpdateState();
}

function initUpdater(): void {
  const currentVersion = resolveAppVersion();
  if (SMOKE) {
    updateState = {
      phase: "disabled",
      currentVersion,
      canCheck: false,
      canInstall: false,
      packaged: false,
    };
    return;
  }
  const layout = app.isPackaged ? resolveInstalledLayout(app.getAppPath(), process.execPath) : null;
  if (!layout) {
    // Development checkouts and unexpected layouts never self-update.
    updateState = {
      phase: "disabled",
      currentVersion,
      canCheck: false,
      canInstall: false,
      packaged: false,
    };
    return;
  }
  updateLayout = layout;
  const marker = readUpdateResultMarker(updateResultPath(tmpdir()));
  let notice: UpdateState["notice"];
  if (marker) {
    const recent = marker.at === undefined || Date.now() - marker.at < 7 * 24 * 60 * 60 * 1000;
    const sameVersion = marker.version === undefined || marker.version === currentVersion;
    if (recent && sameVersion) {
      notice = { kind: marker.status === "success" ? "updated" : "failed" };
      if (marker.version) notice.version = marker.version;
      if (marker.message) notice.message = marker.message;
    }
  }
  updateState = {
    phase: "idle",
    currentVersion,
    canCheck: true,
    canInstall: false,
    packaged: true,
    ...(notice ? { notice } : {}),
  };
  updateAutoCheckTimer = setTimeout(() => {
    updateAutoCheckTimer = null;
    void checkForUpdatesInternal();
  }, 2500);
  updateAutoCheckTimer.unref?.();
}

async function checkForUpdatesInternal(allowDuringInstall = false): Promise<UpdateActionResult> {
  if (SMOKE) {
    return { ok: false, code: "smoke_blocked", message: "Smoke test mode.", state: updateState };
  }
  if (!updateLayout) {
    return {
      ok: false,
      code: "unsupported",
      message: "Updates are disabled in this build.",
      state: updateState,
    };
  }
  if (
    (!allowDuringInstall && updateInstallInFlight) ||
    updateState.phase === "downloading" ||
    updateState.phase === "installing"
  ) {
    return {
      ok: false,
      code: "busy",
      message: "An update operation is already running.",
      state: updateState,
    };
  }
  // A check already in flight publishes its result through onUpdate.
  if (updateState.phase === "checking") return { ok: true, state: updateState };
  const preservingReady =
    updateState.phase === "ready" && updateDownload?.version === updateState.latestVersion;
  const seq = ++updateCheckSeq;
  if (!preservingReady) {
    setUpdateState({ phase: "checking", errorCode: undefined, errorMessage: undefined });
  }
  try {
    const result = await checkForUpdate({
      currentVersion: updateState.currentVersion,
      userAgent: updateUserAgent(),
    });
    if (seq !== updateCheckSeq) return { ok: true, state: updateState };
    if (result.status === "up_to_date") {
      if (preservingReady && updateState.phase === "ready") {
        // Keep the verified download usable even though GitHub now reports current.
        return { ok: true, state: updateState };
      }
      updateManifest = null;
      setUpdateState({
        phase: "up_to_date",
        latestVersion: result.latestVersion,
        notes: undefined,
        publishedAt: undefined,
        progress: undefined,
        errorCode: undefined,
        errorMessage: undefined,
        checkedAt: Date.now(),
      });
      return { ok: true, state: updateState };
    }
    const manifest = result.manifest;
    if (preservingReady && updateState.phase === "ready" && updateState.latestVersion === manifest.version) {
      return { ok: true, state: updateState };
    }
    if (updateDownload && updateDownload.version !== manifest.version) {
      await rm(updateDownload.tempDir, { recursive: true, force: true }).catch(() => {});
      updateDownload = null;
    }
    updateManifest = manifest;
    setUpdateState({
      phase: "available",
      latestVersion: manifest.version,
      notes: manifest.notes,
      publishedAt: manifest.publishedAt,
      progress: undefined,
      errorCode: undefined,
      errorMessage: undefined,
      checkedAt: Date.now(),
    });
    return { ok: true, state: updateState };
  } catch (error) {
    const info = updateErrorInfo(error);
    if (seq !== updateCheckSeq) return { ok: true, state: updateState };
    if (preservingReady && updateState.phase === "ready") {
      return { ok: false, code: info.code, message: info.message, state: updateState };
    }
    setUpdateState({ phase: "error", errorCode: info.code, errorMessage: info.message });
    return { ok: false, code: info.code, message: info.message, state: updateState };
  }
}

async function installUpdateInternal(confirmed: boolean): Promise<UpdateActionResult> {
  if (SMOKE) {
    return { ok: false, code: "smoke_blocked", message: "Smoke test mode.", state: updateState };
  }
  if (!confirmed) {
    return { ok: false, code: "not_confirmed", message: "Update was not approved.", state: updateState };
  }
  if (!updateLayout) {
    return {
      ok: false,
      code: "unsupported",
      message: "Updates are disabled in this build.",
      state: updateState,
    };
  }
  if (
    updateInstallInFlight ||
    updateState.phase === "downloading" ||
    updateState.phase === "installing" ||
    updateState.phase === "checking"
  ) {
    return {
      ok: false,
      code: "busy",
      message: "An update operation is already running.",
      state: updateState,
    };
  }
  updateInstallInFlight = true;
  try {
    if (updateState.phase !== "available" && updateState.phase !== "ready") {
      const checked = await checkForUpdatesInternal(true);
      if (checked.state.phase !== "available" && checked.state.phase !== "ready") {
        return {
          ok: false,
          code: checked.ok ? "not_available" : checked.code,
          message: checked.ok ? "No update is available." : checked.message,
          state: updateState,
        };
      }
    }
    const manifest = updateManifest;
    if (!manifest || manifest.version !== updateState.latestVersion) {
      return {
        ok: false,
        code: "not_available",
        message: "No update is available.",
        state: updateState,
      };
    }
    let download =
      updateState.phase === "ready" && updateDownload?.version === manifest.version
        ? updateDownload
        : null;
    if (!download) {
      updateState = {
        ...updateState,
        phase: "downloading",
        progress: { received: 0, total: manifest.size, percent: 0 },
        errorCode: undefined,
        errorMessage: undefined,
        canCheck: false,
        canInstall: false,
      };
      pushUpdateState();
      try {
        download = await downloadUpdate(manifest, {
          userAgent: updateUserAgent(),
          onProgress: (received, total) => {
            const percent = total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : 0;
            if (percent === (updateState.progress?.percent ?? -1) && received < total) return;
            updateState = { ...updateState, progress: { received, total, percent } };
            pushUpdateState();
          },
        });
      } catch (error) {
        const info = updateErrorInfo(error);
        setUpdateState({
          phase: "error",
          progress: undefined,
          errorCode: info.code,
          errorMessage: info.message,
        });
        return { ok: false, code: info.code, message: info.message, state: updateState };
      }
      updateDownload = download;
      setUpdateState({
        phase: "ready",
        progress: { received: download.size, total: download.size, percent: 100 },
        errorCode: undefined,
        errorMessage: undefined,
      });
    }
    const layout = updateLayout;
    const scriptPath = join(tmpdir(), `skyfall-update-${randomUUID()}.ps1`);
    const resultPath = updateResultPath(tmpdir());
    let script: string;
    try {
      script = buildUpdateApplyScript({
        installDir: layout.installDir,
        version: manifest.version,
        zipPath: download.zipPath,
        sha256: manifest.sha256,
        size: manifest.size,
        resultPath,
        parentPid: process.pid,
        relaunch: true,
        selfDelete: true,
        stopProcesses: true,
        waitSeconds: 30,
      });
      await writeFile(scriptPath, script, "utf8");
    } catch (error) {
      const info = updateErrorInfo(error);
      setUpdateState({ phase: "ready", errorCode: info.code, errorMessage: info.message });
      return { ok: false, code: info.code, message: info.message, state: updateState };
    }
    try {
      if (existsSync(resultPath)) {
        try {
          unlinkSync(resultPath);
        } catch {
          // A stale marker is harmless; the script overwrites it after applying.
        }
      }
      // Launch through PowerShell's Start-Process instead of Node's detached
      // spawn: on Windows a detached PowerShell child ignores `-File` and
      // exits immediately, while a non-detached child dies when Electron
      // exits. Start-Process creates a fully independent process that
      // survives the handoff and works for both elevated and regular runs.
      const elevated = needsElevationForUpdate(layout.installDir);
      const quoted = scriptPath.replace(/'/g, "''");
      const verb = elevated ? " -Verb RunAs" : "";
      const trigger = `Start-Process -FilePath 'powershell.exe'${verb} -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${quoted}')`;
      const res = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", trigger],
        { windowsHide: true, timeout: 60000 },
      );
      if (res.error || res.status !== 0) {
        try {
          unlinkSync(scriptPath);
        } catch {
          // Best effort cleanup.
        }
        const code = elevated ? "uac_cancelled" : "apply_failed";
        const message = elevated
          ? "Administrator approval (UAC) was cancelled."
          : "Could not start the update installer.";
        setUpdateState({ phase: "ready", errorCode: code, errorMessage: message });
        return { ok: false, code, message, state: updateState };
      }
    } catch (error) {
      try {
        unlinkSync(scriptPath);
      } catch {
        // Best effort cleanup.
      }
      const info = updateErrorInfo(error);
      setUpdateState({ phase: "ready", errorCode: "apply_failed", errorMessage: info.message });
      return { ok: false, code: "apply_failed", message: info.message, state: updateState };
    }

    setUpdateState({ phase: "installing", errorCode: undefined, errorMessage: undefined });
    // Give the IPC reply a moment to reach the renderer, then quit so the
    // elevated apply script can swap resources\app and relaunch Skyfall.
    setTimeout(() => {
      isQuitting = true;
      host?.dispose();
      app.exit(0);
    }, 150);
    return { ok: true, state: updateState };
  } finally {
    updateInstallInFlight = false;
  }
}

async function startHost(): Promise<AgentHost> {
  const configPath = SMOKE
    ? join(tmpdir(), "skyfall-smoke", randomUUID(), "config.json")
    : defaultConfigPath();
  const cipher = await createCipher();
  const providerFetchImpl = createProviderFetch();
  const instance = new AgentHost({
    configPath,
    vault: await createVault(configPath, cipher),
    memoryStore: createMemoryStore(configPath, cipher),
    appVersion: resolveAppVersion(),
    helperOptions: SMOKE ? { dryRun: true, noHook: true } : undefined,
    ...(providerFetchImpl
      ? { providerFetchImpl, capabilityFetchImpl: providerFetchImpl }
      : {}),
    emit: emitToRenderer,
    cursorOverlay: applyCursorOverlayState,
    voice: { createCapture: createRendererCapture },
  });
  // Load the encrypted vault immediately so keys appear ready on first paint;
  // let the native helper warm up asynchronously so the window opens instantly.
  try {
    await instance.start({ waitForHelper: false });
  } catch {
    // Keep the host alive; individual features surface their own errors.
  }
  return instance;
}

const gotLock = SMOKE ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
  });

  app.on("second-instance", () => {
    showMainWindow();
  });

  void app.whenReady().then(async () => {
    app.setAppUserModelId("com.skyfall.desktop");
    registerProtocol();
    configureMediaPermissions();
    registerIpc();
    initUpdater();
    const instance = await startHost();
    host = instance;
    const initialState = instance.getState();
    void applyNetworkProxy(initialState.config);
    // Create the tray before the main window so a start-minimized launch sees
    // the tray as an existing way back and starts hidden in the tray instead
    // of minimized on the taskbar.
    syncTray(initialState);
    mainWindow = createWindow(
      SMOKE ? "shown" : startupWindowMode(initialState.config.general, tray !== null),
    );
    panelWindow = createPanelWindow();
    applyShellPreferences(initialState);
    screen.on("display-removed", handleOverlayDisplaysChanged);
    screen.on("display-metrics-changed", handleOverlayDisplaysChanged);
    screen.on("display-added", handleOverlayDisplaysChanged);
    startPanelWatchdog();
    const onPowerResume = (): void => {
      if (!host) return;
      syncPanelVisibility(host.getState());
      panelWatchdogTick();
    };
    powerMonitor.on("resume", onPowerResume);
    powerMonitor.on("unlock-screen", onPowerResume);
    // Populate the provider catalog from the local OpenCode install in the
    // background; startup never blocks on CLI discovery and smoke runs stay
    // hermetic against their temporary config.
    if (!SMOKE && host) void host.refreshCatalog();

    if (SMOKE) {
      smokeTimer = setTimeout(() => {
        rendererErrors.push("Smoke timer expired before renderer ready.");
        void finishSmoke();
      }, 30000);
    }
  });

  app.on("window-all-closed", () => {
    if (!isQuitting && tray) return;
    app.quit();
  });

  app.on("before-quit", () => {
    isQuitting = true;
    stopPanelWatchdog();
    if (updateAutoCheckTimer) {
      clearTimeout(updateAutoCheckTimer);
      updateAutoCheckTimer = null;
    }
    if (smokeTimer) clearTimeout(smokeTimer);
    try {
      globalShortcut.unregisterAll();
    } catch {
      // Shortcut teardown is best effort during shutdown.
    }
    registeredVoiceHotkey = null;
    registeredVoiceMicHotkey = null;
    try {
      tray?.destroy();
    } catch {
      // Tray teardown is best effort during shutdown.
    }
    tray = null;
    host?.dispose();
    host = null;
    shutdownOverlayWindows();
  });
}
