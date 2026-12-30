import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Dedicated data/profile directory for Skyfall 2. Keeping it apart from the generic
 * "%APPDATA%\\Skyfall" folder lets Skyfall 2 run next to any older Skyfall install
 * without sharing a Chromium profile or single-instance lock.
 */
export function defaultDataDir(): string {
  return path.join(app.getPath('appData'), 'Skyfall2');
}

/** All Skyfall files live under one data directory; tests can redirect it with SKYFALL_DATA_DIR. */
export function dataDir(): string {
  const override = process.env.SKYFALL_DATA_DIR;
  const dir = override && override.trim() ? path.resolve(override.trim()) : defaultDataDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function localDir(): string {
  const dir = path.join(dataDir(), 'local');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function whisperDir(): string {
  return path.join(localDir(), 'whisper');
}

export function picturesDir(): string {
  const override = process.env.SKYFALL_PICTURES_DIR;
  const dir = override && override.trim() ? path.resolve(override.trim()) : path.join(app.getPath('pictures'), 'Skyfall');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function appRoot(): string {
  return app.getAppPath();
}

export function preloadPath(): string {
  return path.join(appRoot(), 'dist', 'preload', 'index.cjs');
}

export function rendererFile(name: string): string {
  return path.join(appRoot(), 'dist', 'renderer', `${name}.html`);
}

export function rendererDir(): string {
  return path.join(appRoot(), 'dist', 'renderer');
}

export function helperExePath(): string {
  const override = process.env.SKYFALL_HELPER_PATH;
  if (override && override.trim()) return path.resolve(override.trim());
  if (process.platform === 'darwin') {
    return app.isPackaged ? path.join(process.resourcesPath, 'helper', 'Skyfall.Helper') : path.join(appRoot(), 'helper', 'macos', 'bin', 'Skyfall.Helper');
  }
  if (process.platform === 'linux') {
    return app.isPackaged ? path.join(process.resourcesPath, 'helper', 'skyfall-helper.mjs') : path.join(appRoot(), 'helper', 'posix', 'skyfall-helper.mjs');
  }
  return app.isPackaged ? path.join(process.resourcesPath, 'helper', 'Skyfall.Helper.exe') : path.join(appRoot(), 'helper', 'publish', 'Skyfall.Helper.exe');
}

/** How to get a missing helper back, per platform. */
export function helperInstallHint(): string {
  if (process.platform === 'darwin') return 'Run "npm run build:helper:mac" and restart.';
  if (process.platform === 'linux') return 'Reinstall Skyfall so helper/skyfall-helper.mjs is restored.';
  return 'Run "npm run build:helper" and restart.';
}

export function helperExists(): boolean {
  try {
    return fs.existsSync(helperExePath());
  } catch {
    return false;
  }
}

export function iconPath(file: 'skyfall.ico' | 'tray.png' | 'tray@2x.png' | 'icon.png' | 'logo.svg'): string {
  const packaged = path.join(process.resourcesPath, 'assets', file);
  const dev = path.join(appRoot(), 'assets', file);
  if (app.isPackaged && fs.existsSync(packaged)) return packaged;
  return dev;
}

export function tmpDir(): string {
  const base = process.env.SKYFALL_DATA_DIR ? path.join(dataDir(), 'tmp') : path.join(os.tmpdir(), 'skyfall');
  fs.mkdirSync(base, { recursive: true });
  return base;
}

export function isTestMode(): boolean {
  return process.env.SKYFALL_TEST === '1' || Boolean(process.env.SKYFALL_DATA_DIR);
}
