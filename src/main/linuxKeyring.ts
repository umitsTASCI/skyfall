import { execFileSync } from 'node:child_process';

/** Keyring backends Electron accepts through --password-store on Linux. */
export type LinuxPasswordStore = 'gnome-libsecret' | 'kwallet6' | 'kwallet5' | 'kwallet';

/**
 * Desktops where Chromium already picks the right keyring backend by itself
 * (GNOME-family / KDE). Keep in sync with Electron's safeStorage documentation.
 */
const KNOWN_KEYRING_DESKTOPS = ['gnome', 'unity', 'cinnamon', 'pantheon', 'xfce', 'ukui', 'deepin', 'kde'];

type ServiceProbe = (service: string, objectPath: string) => boolean;

export function hasExplicitPasswordStore(argv: readonly string[] = process.argv): boolean {
  return argv.some((arg) => arg === '--password-store' || arg.startsWith('--password-store='));
}

export function desktopHandlesKeyring(xdgCurrentDesktop: string | undefined): boolean {
  if (!xdgCurrentDesktop) return false;
  return xdgCurrentDesktop
    .toLowerCase()
    .split(/[:;]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .some((part) => KNOWN_KEYRING_DESKTOPS.some((name) => part.includes(name)));
}

/** Ask the session D-Bus whether a service answers (starting it through activation if needed). */
function pingDbusService(service: string, objectPath: string): boolean {
  const clients: Array<[string, string[]]> = [
    ['gdbus', ['call', '--session', '--dest', service, '--object-path', objectPath, '--method', 'org.freedesktop.DBus.Peer.Ping']],
    ['busctl', ['--user', 'call', service, objectPath, 'org.freedesktop.DBus.Peer', 'Ping']],
    ['dbus-send', ['--session', `--dest=${service}`, '--type=method_call', '--print-reply', objectPath, 'org.freedesktop.DBus.Peer.Ping']],
  ];
  for (const [command, args] of clients) {
    try {
      execFileSync(command, args, { stdio: 'ignore', timeout: 1500 });
      return true;
    } catch {
      /* this D-Bus client is missing or the service did not answer; try the next one */
    }
  }
  return false;
}

export interface LinuxKeyringOptions {
  xdgCurrentDesktop?: string;
  argv?: readonly string[];
  probe?: ServiceProbe;
}

/**
 * Chromium only auto-selects GNOME Keyring (Secret Service) or KWallet on a short list of
 * desktop environments. On Hyprland, sway, i3, LXQt, COSMIC and friends it falls back to the
 * basic_text store, so Electron's safeStorage reports that system encryption is unavailable
 * even when gnome-keyring is running. Probe the session bus ourselves and choose the real
 * keyring explicitly in that case.
 */
export function detectLinuxPasswordStore(options: LinuxKeyringOptions = {}): LinuxPasswordStore | null {
  const argv = options.argv ?? process.argv;
  if (hasExplicitPasswordStore(argv)) return null;
  const desktop = options.xdgCurrentDesktop ?? process.env.XDG_CURRENT_DESKTOP;
  if (desktopHandlesKeyring(desktop)) return null;
  const probe = options.probe ?? pingDbusService;
  if (probe('org.freedesktop.secrets', '/org/freedesktop/secrets')) return 'gnome-libsecret';
  if (probe('org.kde.kwalletd6', '/modules/kwalletd6')) return 'kwallet6';
  if (probe('org.kde.kwalletd5', '/modules/kwalletd5')) return 'kwallet5';
  if (probe('org.kde.kwalletd', '/modules/kwalletd')) return 'kwallet';
  return null;
}

/** Select the OS keyring before Electron initializes safeStorage (must run before app is ready). */
export function configureLinuxPasswordStore(
  commandLine: { appendSwitch(name: string, value?: string): void },
  options: LinuxKeyringOptions = {},
): LinuxPasswordStore | null {
  const store = detectLinuxPasswordStore(options);
  if (store) commandLine.appendSwitch('password-store', store);
  return store;
}
