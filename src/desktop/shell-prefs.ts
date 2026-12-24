export interface ShellGeneralPrefs {
  startOnLogin: boolean;
  startMinimized: boolean;
  showTray: boolean;
  floatingPanel: boolean;
  onboardingComplete: boolean;
}

export interface PanelBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkAreaBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type StartupWindowMode = "shown" | "minimized" | "tray";

// First-run onboarding must always be visible. After onboarding, starting
// minimized hides in the tray when one exists, otherwise it minimizes to the
// taskbar so the window can never be lost.
export function startupWindowMode(
  general: Pick<ShellGeneralPrefs, "onboardingComplete" | "startMinimized">,
  trayAvailable: boolean,
): StartupWindowMode {
  if (!general.onboardingComplete) return "shown";
  if (!general.startMinimized) return "shown";
  return trayAvailable ? "tray" : "minimized";
}

// Closing the last window hides to the tray only when a tray actually exists.
// If tray creation failed, closing must still exit instead of stranding a
// hidden process.
export function shouldHideWindowOnClose(
  general: Pick<ShellGeneralPrefs, "showTray">,
  trayAvailable: boolean,
  quitting: boolean,
): boolean {
  return !quitting && trayAvailable && general.showTray;
}

// The floating panel stays visible independently of the main window once the
// first-run wizard is complete; it never covers onboarding.
export function shouldShowFloatingPanel(
  general: Pick<ShellGeneralPrefs, "floatingPanel" | "onboardingComplete">,
): boolean {
  return general.onboardingComplete === true && general.floatingPanel === true;
}

// Keeps the frameless floating panel reachable on a display after restoring,
// dragging or growing its content. Width stays fixed; height is clamped first
// so the vertical bounds are computed against the real panel size.
export function clampPanelBounds(
  bounds: PanelBounds,
  workArea: WorkAreaBounds,
  minHeight: number,
  maxHeight: number,
): PanelBounds {
  const safeWidth = Number.isFinite(bounds.width) ? Math.round(bounds.width) : 1;
  const width = Math.max(1, Math.min(safeWidth, Math.max(1, workArea.width)));
  const cappedMax = Math.max(minHeight, Math.min(maxHeight, workArea.height));
  const rawHeight = Number.isFinite(bounds.height) ? Math.round(bounds.height) : minHeight;
  const height = Math.min(Math.max(rawHeight, minHeight), cappedMax);
  const rawX = Number.isFinite(bounds.x) ? Math.round(bounds.x) : workArea.x;
  const rawY = Number.isFinite(bounds.y) ? Math.round(bounds.y) : workArea.y;
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - height);
  return {
    x: Math.min(Math.max(rawX, workArea.x), maxX),
    y: Math.min(Math.max(rawY, workArea.y), maxY),
    width,
    height,
  };
}

export interface LoginItemLaunch {
  openAtLogin: boolean;
  path: string;
  args: string[];
}

// Packaged builds launch their own executable with no arguments. Dev runs
// launch the Electron binary with the project/app path as its entry point.
// Electron quotes each argument itself in the Run registry command line.
export function loginItemLaunch(params: {
  openAtLogin: boolean;
  isPackaged: boolean;
  execPath: string;
  appPath: string;
}): LoginItemLaunch {
  return {
    openAtLogin: params.openAtLogin,
    path: params.execPath,
    args: params.isPackaged ? [] : [params.appPath],
  };
}
