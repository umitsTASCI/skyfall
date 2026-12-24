import test from "node:test";
import assert from "node:assert/strict";
import {
  loginItemLaunch,
  shouldHideWindowOnClose,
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
