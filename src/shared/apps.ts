// Allowlisted launch targets. Skyfall never guesses executable names from free text:
// an `open` request either names one of these apps, a local folder, or an http(s) URL.

export type OpenTarget =
  | { kind: 'url'; url: string; label: string }
  | { kind: 'app'; app: string; file: string; args: string[]; label: string };

interface AppDef {
  app: string;
  file: string;
  args?: string[];
  label: string;
  aliases: string[];
}

const APPS: AppDef[] = [
  { app: 'notepad', file: 'notepad.exe', label: 'Notepad', aliases: ['notepad', 'note pad', 'not defteri', 'notepad.exe'] },
  { app: 'calculator', file: 'calc.exe', label: 'Calculator', aliases: ['calculator', 'calc', 'hesap makinesi', 'hesap'] },
  { app: 'paint', file: 'mspaint.exe', label: 'Paint', aliases: ['paint', 'mspaint', 'boya', 'boyama'] },
  { app: 'explorer', file: 'explorer.exe', label: 'File Explorer', aliases: ['file explorer', 'explorer', 'files', 'gezgin', 'dosya gezgini', 'dosyalar'] },
  { app: 'downloads', file: 'explorer.exe', args: ['shell:Downloads'], label: 'Downloads', aliases: ['downloads', 'downloads folder', 'my downloads', 'my downloads folder', 'indirilenler', 'indirilenler klasörü'] },
  { app: 'documents', file: 'explorer.exe', args: ['shell:Personal'], label: 'Documents', aliases: ['documents', 'documents folder', 'my documents', 'belgeler', 'belgeler klasörü'] },
  { app: 'pictures', file: 'explorer.exe', args: ['shell:My Pictures'], label: 'Pictures', aliases: ['pictures', 'pictures folder', 'resimler', 'resimler klasörü'] },
  { app: 'desktop', file: 'explorer.exe', args: ['shell:Desktop'], label: 'Desktop', aliases: ['desktop', 'desktop folder', 'masaüstü'] },
  { app: 'settings', file: 'explorer.exe', args: ['ms-settings:'], label: 'Settings', aliases: ['settings', 'windows settings', 'ayarlar'] },
  { app: 'edge', file: 'msedge.exe', label: 'Microsoft Edge', aliases: ['edge', 'microsoft edge', 'msedge'] },
  { app: 'chrome', file: 'chrome.exe', label: 'Google Chrome', aliases: ['chrome', 'google chrome'] },
  { app: 'firefox', file: 'firefox.exe', label: 'Firefox', aliases: ['firefox', 'mozilla firefox'] },
  { app: 'word', file: 'winword.exe', label: 'Microsoft Word', aliases: ['word', 'microsoft word', 'winword'] },
  { app: 'excel', file: 'excel.exe', label: 'Microsoft Excel', aliases: ['excel', 'microsoft excel'] },
  { app: 'powerpoint', file: 'powerpnt.exe', label: 'Microsoft PowerPoint', aliases: ['powerpoint', 'microsoft powerpoint', 'powerpnt'] },
  { app: 'outlook', file: 'outlook.exe', label: 'Microsoft Outlook', aliases: ['outlook', 'microsoft outlook'] },
  { app: 'vscode', file: 'code', label: 'Visual Studio Code', aliases: ['vs code', 'vscode', 'visual studio code', 'code'] },
];

const URL_RE = /^https?:\/\/[^\s]+$/i;
const BARE_DOMAIN_RE = /^(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:[a-z]{2,24})(?::\d{1,5})?(?:\/[^\s]*)?$/i;
const BLOCKED_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);

export function normalizeOpenText(raw: string): string {
  // Strip quotes and trailing punctuation in whatever order they appear, e.g. `"notepad".`
  let text = raw.trim();
  for (let i = 0; i < 4; i++) {
    const next = text
      .replace(/^["'“”‘’]+/, '')
      .replace(/["'“”‘’]+$/, '')
      .replace(/[.!?]+$/, '')
      .trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

export function resolveOpenTarget(raw: string): OpenTarget | null {
  const cleaned = normalizeOpenText(raw);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();

  // URLs first (a URL may contain dots and slashes).
  if (URL_RE.test(cleaned)) {
    try {
      const u = new URL(cleaned);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (BLOCKED_HOSTS.has(u.hostname.toLowerCase())) return null;
      return { kind: 'url', url: u.toString(), label: u.hostname };
    } catch {
      return null;
    }
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,24}(?::\d+)?(?:\/\S*)?$/i.test(cleaned) && BARE_DOMAIN_RE.test(cleaned)) {
    const host = cleaned.split(/[:/]/)[0].toLowerCase();
    if (!BLOCKED_HOSTS.has(host)) {
      return { kind: 'url', url: `https://${cleaned}`, label: host };
    }
  }

  const compact = lower.replace(/\s+/g, ' ');
  for (const def of APPS) {
    if (def.aliases.includes(compact)) {
      return { kind: 'app', app: def.app, file: def.file, args: def.args ?? [], label: def.label };
    }
  }
  return null;
}

export function appDisplayList(): { app: string; label: string }[] {
  return APPS.map((a) => ({ app: a.app, label: a.label }));
}
