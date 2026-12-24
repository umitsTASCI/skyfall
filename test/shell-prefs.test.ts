import test from "node:test";
import assert from "node:assert/strict";
import {
  clampPanelBounds,
  loginItemLaunch,
  shouldHideWindowOnClose,
  shouldShowFloatingPanel,
  startupWindowMode,
} from "../src/desktop/shell-prefs.ts";

test("startupWindowMode always shows the window during first-run onboarding", () => {
  assert.equal(
    startupWindowMode({ onboardingComplete: false, startMinimized: true }, true),
    "shown",
  );
  assert.equal(
    startupWindowMode({ onboardingComplete: false, startMinimized: false }, false),
    "shown",
  );
});

test("startupWindowMode shows normally unless startMinimized is enabled", () => {
  assert.equal(
    startupWindowMode({ onboardingComplete: true, startMinimized: false }, true),
    "shown",
  );
  assert.equal(
    startupWindowMode({ onboardingComplete: true, startMinimized: false }, false),
    "shown",
  );
});

test("startupWindowMode hides in the tray or minimizes when no tray exists", () => {
  assert.equal(
    startupWindowMode({ onboardingComplete: true, startMinimized: true }, true),
    "tray",
  );
  assert.equal(
    startupWindowMode({ onboardingComplete: true, startMinimized: true }, false),
    "minimized",
  );
});

test("shouldHideWindowOnClose hides only with a tray, showTray and an active close", () => {
  assert.equal(shouldHideWindowOnClose({ showTray: true }, true, false), true);
  assert.equal(shouldHideWindowOnClose({ showTray: true }, true, true), false);
  assert.equal(shouldHideWindowOnClose({ showTray: true }, false, false), false);
  assert.equal(shouldHideWindowOnClose({ showTray: false }, true, false), false);
});

test("shouldShowFloatingPanel requires onboarding completion and the panel preference", () => {
  assert.equal(
    shouldShowFloatingPanel({ floatingPanel: true, onboardingComplete: true }),
    true,
  );
  assert.equal(
    shouldShowFloatingPanel({ floatingPanel: false, onboardingComplete: true }),
    false,
  );
  assert.equal(
    shouldShowFloatingPanel({ floatingPanel: true, onboardingComplete: false }),
    false,
  );
});

test("clampPanelBounds keeps the panel on-screen across displays and sizes", () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  assert.deepEqual(
    clampPanelBounds({ x: 1900, y: -50, width: 384, height: 156 }, workArea, 120, 520),
    { x: 1536, y: 0, width: 384, height: 156 },
  );
  assert.deepEqual(
    clampPanelBounds({ x: 100, y: 100, width: 384, height: 900 }, workArea, 120, 520),
    { x: 100, y: 100, width: 384, height: 520 },
  );
  assert.deepEqual(
    clampPanelBounds({ x: 100, y: 100, width: 384, height: 20 }, workArea, 120, 520),
    { x: 100, y: 100, width: 384, height: 120 },
  );
  const secondary = { x: -1280, y: 0, width: 1280, height: 984 };
  assert.deepEqual(
    clampPanelBounds({ x: -2000, y: 500, width: 384, height: 300 }, secondary, 120, 520),
    { x: -1280, y: 500, width: 384, height: 300 },
  );
});

test("clampPanelBounds exposes the whole panel on tiny and oversized displays", () => {
  assert.deepEqual(
    clampPanelBounds(
      { x: 40, y: 40, width: 384, height: 156 },
      { x: 0, y: 0, width: 320, height: 400 },
      120,
      520,
    ),
    { x: 0, y: 40, width: 320, height: 156 },
  );
  assert.deepEqual(
    clampPanelBounds(
      { x: -900, y: -900, width: 384, height: 700 },
      { x: 0, y: 0, width: 1000, height: 2000 },
      120,
      520,
    ),
    { x: 0, y: 0, width: 384, height: 520 },
  );
});

test("loginItemLaunch registers the packaged executable directly", () => {
  assert.deepEqual(
    loginItemLaunch({
      openAtLogin: true,
      isPackaged: true,
      execPath: "C:\\Program Files\\Skyfall\\Skyfall.exe",
      appPath: "C:\\Program Files\\Skyfall\\resources\\app.asar",
    }),
    {
      openAtLogin: true,
      path: "C:\\Program Files\\Skyfall\\Skyfall.exe",
      args: [],
    },
  );
});

test("loginItemLaunch passes the app path when running from source", () => {
  assert.deepEqual(
    loginItemLaunch({
      openAtLogin: false,
      isPackaged: false,
      execPath: "C:\\electron\\electron.exe",
      appPath: "C:\\work\\skyfall",
    }),
    {
      openAtLogin: false,
      path: "C:\\electron\\electron.exe",
      args: ["C:\\work\\skyfall"],
    },
  );
});

test("loginItemLaunch leaves quoting to Electron for dev app paths with spaces", () => {
  assert.deepEqual(
    loginItemLaunch({
      openAtLogin: true,
      isPackaged: false,
      execPath: "C:\\electron\\electron.exe",
      appPath: "C:\\Users\\Jane Doe\\My Projects\\skyfall",
    }),
    {
      openAtLogin: true,
      path: "C:\\electron\\electron.exe",
      args: ["C:\\Users\\Jane Doe\\My Projects\\skyfall"],
    },
  );
});
