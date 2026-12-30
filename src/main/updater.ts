import type { UpdateInfo } from '../shared/types.ts';

const RELEASES_API = 'https://api.github.com/repos/umitsTASCI/skyfall/releases/latest';
const RELEASES_PAGE = 'https://github.com/umitsTASCI/skyfall/releases/latest';

export function compareSemver(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .trim()
      .replace(/^v/i, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10))
      .map((n) => (Number.isFinite(n) ? n : 0));
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** Asks GitHub for the latest published release. Never downloads or installs anything by itself. */
export async function checkForUpdate(currentVersion: string, timeoutMs = 8000): Promise<UpdateInfo | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(RELEASES_API, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': `Skyfall/${currentVersion}` },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { tag_name?: string; html_url?: string; body?: string; draft?: boolean; prerelease?: boolean };
    if (!data || data.draft) return null;
    const latest = String(data.tag_name ?? '').trim();
    if (!latest) return null;
    const available = compareSemver(latest, currentVersion) > 0;
    return {
      available,
      current: currentVersion,
      latest: latest.replace(/^v/i, ''),
      url: typeof data.html_url === 'string' && data.html_url ? data.html_url : RELEASES_PAGE,
      notes: typeof data.body === 'string' ? data.body.slice(0, 1200) : undefined,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
