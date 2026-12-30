// Unit tests for Linux keyring backend auto-selection (safeStorage on non-GNOME/KDE desktops).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  configureLinuxPasswordStore,
  desktopHandlesKeyring,
  detectLinuxPasswordStore,
  hasExplicitPasswordStore,
} from '../src/main/linuxKeyring.ts';

test('explicit --password-store arguments are respected', () => {
  assert.equal(hasExplicitPasswordStore(['electron', '--password-store=basic']), true);
  assert.equal(hasExplicitPasswordStore(['electron', '--password-store', 'gnome-libsecret']), true);
  assert.equal(hasExplicitPasswordStore(['electron', '--no-sandbox']), false);
  let probed = 0;
  const probe = () => {
    probed++;
    return true;
  };
  assert.equal(detectLinuxPasswordStore({ argv: ['electron', '--password-store=basic'], xdgCurrentDesktop: 'Hyprland', probe }), null);
  assert.equal(probed, 0);
});

test('GNOME and KDE desktops keep Electron’s own backend choice', () => {
  for (const desktop of ['GNOME', 'ubuntu:GNOME', 'X-Cinnamon', 'XFCE', 'Pantheon', 'UKUI', 'Deepin', 'unity', 'KDE', 'kde6']) {
    assert.equal(desktopHandlesKeyring(desktop), true, desktop);
    let probed = 0;
    const probe = () => {
      probed++;
      return true;
    };
    assert.equal(detectLinuxPasswordStore({ argv: [], xdgCurrentDesktop: desktop, probe }), null, desktop);
    assert.equal(probed, 0, desktop);
  }
  assert.equal(desktopHandlesKeyring('Hyprland'), false);
  assert.equal(desktopHandlesKeyring('sway'), false);
  assert.equal(desktopHandlesKeyring(undefined), false);
});

test('Hyprland picks the Secret Service when gnome-keyring is reachable', () => {
  const services: string[] = [];
  const probe = (service: string) => {
    services.push(service);
    return service === 'org.freedesktop.secrets';
  };
  assert.equal(detectLinuxPasswordStore({ argv: [], xdgCurrentDesktop: 'Hyprland', probe }), 'gnome-libsecret');
  assert.deepEqual(services, ['org.freedesktop.secrets']);
});

test('unset or unusual desktop names still probe instead of giving up', () => {
  for (const desktop of [undefined, '', 'sway', 'i3', 'LXQt', 'COSMIC']) {
    const found = detectLinuxPasswordStore({
      argv: [],
      xdgCurrentDesktop: desktop,
      probe: (service) => service === 'org.freedesktop.secrets',
    });
    assert.equal(found, 'gnome-libsecret', String(desktop));
  }
});

test('KWallet is used as a fallback when no Secret Service is available', () => {
  for (const [service, expected] of [
    ['org.kde.kwalletd6', 'kwallet6'],
    ['org.kde.kwalletd5', 'kwallet5'],
    ['org.kde.kwalletd', 'kwallet'],
  ] as const) {
    const services: string[] = [];
    const found = detectLinuxPasswordStore({
      argv: [],
      xdgCurrentDesktop: 'Hyprland',
      probe: (name) => {
        services.push(name);
        return name === service;
      },
    });
    assert.equal(found, expected);
    assert.equal(services.at(-1), service);
  }
});

test('no keyring leaves Chromium on its default backend', () => {
  const services: string[] = [];
  const found = detectLinuxPasswordStore({
    argv: [],
    xdgCurrentDesktop: 'Hyprland',
    probe: (service) => {
      services.push(service);
      return false;
    },
  });
  assert.equal(found, null);
  assert.deepEqual(services, ['org.freedesktop.secrets', 'org.kde.kwalletd6', 'org.kde.kwalletd5', 'org.kde.kwalletd']);
});

test('configureLinuxPasswordStore appends the --password-store switch only when needed', () => {
  const appended: Array<[string, string | undefined]> = [];
  const commandLine = { appendSwitch: (name: string, value?: string) => appended.push([name, value]) };

  const chosen = configureLinuxPasswordStore(commandLine, {
    argv: [],
    xdgCurrentDesktop: 'Hyprland',
    probe: (service) => service === 'org.freedesktop.secrets',
  });
  assert.equal(chosen, 'gnome-libsecret');
  assert.deepEqual(appended, [['password-store', 'gnome-libsecret']]);

  appended.length = 0;
  const skipped = configureLinuxPasswordStore(commandLine, {
    argv: [],
    xdgCurrentDesktop: 'ubuntu:GNOME',
    probe: () => true,
  });
  assert.equal(skipped, null);
  assert.deepEqual(appended, []);
});
