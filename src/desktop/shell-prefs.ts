export interface ShellGeneralPrefs {
  startOnLogin: boolean;
  startMinimized: boolean;
  showTray: boolean;
  onboardingComplete: boolean;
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
