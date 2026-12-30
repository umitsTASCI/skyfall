import { safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  Connection,
  ConnectionInput,
  ConnectionView,
  HistoryEntry,
  MemoryItem,
  Routine,
  RoutineInput,
  Settings,
  SettingsPatch,
  UiLanguage,
} from '../shared/types.ts';
import { isLocalUrl } from '../shared/presets.ts';
import { dataDir } from './paths.ts';

export function defaultSettings(language: UiLanguage = 'en'): Settings {
  return {
    schema: 1,
    onboardingComplete: false,
    language,
    theme: 'system',
    accent: 'azure',
    mode: 'dry-run',
    connections: [],
    activeConnectionId: null,
    localOnly: false,
    cloudVisionConsent: false,
    audioConsent: false,
    approvals: 'risky',
    maxSteps: 24,
    showNumbers: false,
    captureBorder: true,
    speakReplies: false,
    speechVoice: '',
    speechRate: 0,
    stt: { engine: 'auto', language: 'auto', cloudModel: 'whisper-1', cloudConnectionId: null },
    pttShortcut: 'Control+Space',
    quickBarShortcut: 'Control+Shift+Space',
    customInstructions: '',
    memoriesEnabled: true,
    minimizeToTray: true,
    launchAtLogin: false,
    checkUpdates: true,
  };
}

function atomicWrite(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

const HISTORY_LIMIT = 200;

/**
 * Local storage for settings, memories, routines and history (plain JSON)
 * plus the API-key vault (encrypted by the OS through Electron safeStorage).
 */
export class Store {
  readonly dir: string;
  private settings: Settings;
  private memories: MemoryItem[];
  private routines: Routine[];
  private history: HistoryEntry[];
  private vault: Record<string, string> = {};
  private vaultFile: string;

  constructor(preferredLanguage: UiLanguage = 'en') {
    this.dir = dataDir();
    const defaults = defaultSettings(preferredLanguage);
    const loaded = readJson<Partial<Settings>>(path.join(this.dir, 'settings.json'), {});
    this.settings = this.migrateSettings({ ...defaults, ...loaded, stt: { ...defaults.stt, ...(loaded.stt ?? {}) } });
    this.memories = readJson<MemoryItem[]>(path.join(this.dir, 'memory.json'), []);
    this.routines = readJson<Routine[]>(path.join(this.dir, 'routines.json'), []);
    this.history = readJson<HistoryEntry[]>(path.join(this.dir, 'history.json'), []);
    this.vaultFile = path.join(this.dir, 'vault.json');
    const vaultRaw = readJson<{ entries?: Record<string, string> }>(this.vaultFile, {});
    this.vault = vaultRaw.entries && typeof vaultRaw.entries === 'object' ? vaultRaw.entries : {};
    if (!Array.isArray(this.memories)) this.memories = [];
    if (!Array.isArray(this.routines)) this.routines = [];
    if (!Array.isArray(this.history)) this.history = [];
  }

  private migrateSettings(s: Settings): Settings {
    const modes = ['dry-run', 'guide', 'background', 'drive', 'live'];
    if (!modes.includes(s.mode)) s.mode = 'dry-run';
    s.maxSteps = Math.min(60, Math.max(4, Math.round(Number(s.maxSteps) || 24)));
    s.approvals = s.approvals === 'all' ? 'all' : 'risky';
    if (!Array.isArray(s.connections)) s.connections = [];
    if (s.activeConnectionId && !s.connections.some((c) => c.id === s.activeConnectionId)) s.activeConnectionId = s.connections[0]?.id ?? null;
    if (!['auto', 'local', 'cloud', 'off'].includes(s.stt?.engine)) s.stt.engine = 'auto';
    return s;
  }

  // ---- Settings ------------------------------------------------------------

  getSettings(): Settings {
    return this.settings;
  }

  updateSettings(patch: SettingsPatch): Settings {
    const next: Settings = {
      ...this.settings,
      ...patch,
      stt: patch.stt ? { ...this.settings.stt, ...patch.stt } : this.settings.stt,
    };
    if (patch.maxSteps !== undefined) next.maxSteps = Math.min(60, Math.max(4, Math.round(Number(patch.maxSteps) || 24)));
    if (patch.speechRate !== undefined) next.speechRate = Math.min(10, Math.max(-10, Math.round(Number(patch.speechRate) || 0)));
    this.settings = this.migrateSettings(next);
    this.saveSettings();
    return this.settings;
  }

  private saveSettings(): void {
    atomicWrite(path.join(this.dir, 'settings.json'), JSON.stringify(this.settings, null, 2));
  }

  // ---- Connections & vault -------------------------------------------------

  private requireEncryption(): void {
    let ok = false;
    try {
      ok = safeStorage.isEncryptionAvailable();
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new Error(
        process.platform === 'linux'
          ? 'System encryption is not available, so Skyfall will not save an API key to disk. On Linux this needs an unlocked system keyring (GNOME Keyring / Secret Service or KWallet); install or unlock one, then try again.'
          : 'System encryption is not available, so Skyfall will not save an API key to disk. Try again after signing in to your desktop session.',
      );
    }
  }

  private saveVault(): void {
    atomicWrite(this.vaultFile, JSON.stringify({ version: 1, entries: this.vault }, null, 2));
  }

  private setKey(keyId: string, apiKey: string): void {
    this.requireEncryption();
    const encrypted = safeStorage.encryptString(apiKey);
    this.vault[keyId] = encrypted.toString('base64');
    this.saveVault();
  }

  getKey(keyId: string | undefined | null): string | null {
    if (!keyId) return null;
    const stored = this.vault[keyId];
    if (!stored) return null;
    try {
      this.requireEncryption();
      return safeStorage.decryptString(Buffer.from(stored, 'base64'));
    } catch {
      return null;
    }
  }

  private dropKey(keyId: string | undefined): void {
    if (!keyId) return;
    if (keyId in this.vault) {
      delete this.vault[keyId];
      this.saveVault();
    }
  }

  listConnections(): ConnectionView[] {
    return this.settings.connections.map((c) => ({
      ...c,
      hasKey: Boolean(c.keyId && this.vault[c.keyId]),
      isLocal: isLocalUrl(c.baseUrl),
    }));
  }

  getConnection(id: string): Connection | null {
    return this.settings.connections.find((c) => c.id === id) ?? null;
  }

  getActiveConnection(): Connection | null {
    const id = this.settings.activeConnectionId;
    return id ? this.getConnection(id) : null;
  }

  saveConnection(input: ConnectionInput): Connection {
    const name = (input.name || '').trim() || input.model.trim() || 'AI connection';
    const baseUrl = (input.baseUrl || '').trim().replace(/\/+$/, '');
    const model = (input.model || '').trim();
    if (!model) throw new Error('Choose a model first.');
    if (!baseUrl) throw new Error('An endpoint URL is required.');
    try {
      const u = new URL(baseUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    } catch {
      throw new Error('The endpoint URL must start with http:// or https://');
    }

    const existing = input.id ? this.settings.connections.find((c) => c.id === input.id) : undefined;
    const id = existing?.id ?? `c_${randomUUID().slice(0, 8)}`;
    let keyId = existing?.keyId;
    const apiKey = (input.apiKey ?? '').trim();
    if (apiKey) {
      // Store under a key id tied to this connection; overwrite in place.
      keyId = `key_${id}`;
      this.setKey(keyId, apiKey);
    } else if (!existing) {
      keyId = undefined;
    }
    const conn: Connection = {
      id,
      name,
      kind: input.kind,
      baseUrl,
      model,
      keyId,
      vision: Boolean(input.vision),
      createdAt: existing?.createdAt ?? Date.now(),
    };
    if (existing) {
      this.settings.connections = this.settings.connections.map((c) => (c.id === id ? conn : c));
    } else {
      this.settings.connections.push(conn);
    }
    if (!this.settings.activeConnectionId || input.id === this.settings.activeConnectionId || !existing) {
      if (!existing || input.id === this.settings.activeConnectionId) this.settings.activeConnectionId = id;
    }
    this.saveSettings();
    return conn;
  }

  deleteConnection(id: string): void {
    const conn = this.getConnection(id);
    if (!conn) return;
    this.dropKey(conn.keyId);
    this.settings.connections = this.settings.connections.filter((c) => c.id !== id);
    if (this.settings.activeConnectionId === id) this.settings.activeConnectionId = this.settings.connections[0]?.id ?? null;
    if (this.settings.stt.cloudConnectionId === id) this.settings.stt.cloudConnectionId = null;
    this.saveSettings();
  }

  setActiveConnection(id: string | null): void {
    if (id && !this.getConnection(id)) throw new Error('That connection does not exist.');
    this.settings.activeConnectionId = id;
    this.saveSettings();
  }

  clearKey(id: string): void {
    const conn = this.getConnection(id);
    if (!conn) return;
    this.dropKey(conn.keyId);
    conn.keyId = undefined;
    this.saveSettings();
  }

  // ---- Memories ------------------------------------------------------------

  listMemories(): MemoryItem[] {
    return [...this.memories].sort((a, b) => b.createdAt - a.createdAt);
  }

  addMemory(text: string): MemoryItem {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) throw new Error('Memory text is empty.');
    const existing = this.memories.find((m) => m.text.toLowerCase() === clean.toLowerCase());
    if (existing) return existing;
    const item: MemoryItem = { id: `m_${randomUUID().slice(0, 8)}`, text: clean.slice(0, 500), createdAt: Date.now() };
    this.memories.push(item);
    if (this.memories.length > 300) this.memories = this.memories.slice(-300);
    atomicWrite(path.join(this.dir, 'memory.json'), JSON.stringify(this.memories, null, 2));
    return item;
  }

  updateMemory(id: string, text: string): MemoryItem | null {
    const item = this.memories.find((m) => m.id === id);
    if (!item) return null;
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) throw new Error('Memory text is empty.');
    item.text = clean.slice(0, 500);
    atomicWrite(path.join(this.dir, 'memory.json'), JSON.stringify(this.memories, null, 2));
    return item;
  }

  deleteMemory(id: string): void {
    this.memories = this.memories.filter((m) => m.id !== id);
    atomicWrite(path.join(this.dir, 'memory.json'), JSON.stringify(this.memories, null, 2));
  }

  // ---- Routines ------------------------------------------------------------

  listRoutines(): Routine[] {
    return [...this.routines].sort((a, b) => (b.lastRunAt ?? b.createdAt) - (a.lastRunAt ?? a.createdAt));
  }

  saveRoutine(input: RoutineInput): Routine {
    const name = (input.name || '').trim();
    const prompt = (input.prompt || '').trim();
    if (!name) throw new Error('Give the routine a name.');
    if (!prompt) throw new Error('Write the prompt the routine should run.');
    const modes = ['dry-run', 'guide', 'background', 'drive', 'live'];
    const mode = modes.includes(input.mode) ? input.mode : 'dry-run';
    const existing = input.id ? this.routines.find((r) => r.id === input.id) : undefined;
    if (existing) {
      existing.name = name.slice(0, 80);
      existing.prompt = prompt.slice(0, 2000);
      existing.mode = mode;
    } else {
      const r: Routine = { id: `r_${randomUUID().slice(0, 8)}`, name: name.slice(0, 80), prompt: prompt.slice(0, 2000), mode, createdAt: Date.now() };
      this.routines.push(r);
    }
    atomicWrite(path.join(this.dir, 'routines.json'), JSON.stringify(this.routines, null, 2));
    return this.routines.find((r) => r.id === (existing?.id ?? this.routines[this.routines.length - 1].id))!;
  }

  markRoutineRun(id: string): void {
    const r = this.routines.find((x) => x.id === id);
    if (!r) return;
    r.lastRunAt = Date.now();
    atomicWrite(path.join(this.dir, 'routines.json'), JSON.stringify(this.routines, null, 2));
  }

  deleteRoutine(id: string): void {
    this.routines = this.routines.filter((r) => r.id !== id);
    atomicWrite(path.join(this.dir, 'routines.json'), JSON.stringify(this.routines, null, 2));
  }

  // ---- History -------------------------------------------------------------

  listHistory(): HistoryEntry[] {
    return this.history;
  }

  addHistory(entry: HistoryEntry): void {
    this.history.unshift(entry);
    if (this.history.length > HISTORY_LIMIT) this.history.length = HISTORY_LIMIT;
    atomicWrite(path.join(this.dir, 'history.json'), JSON.stringify(this.history, null, 2));
  }

  clearHistory(): void {
    this.history = [];
    atomicWrite(path.join(this.dir, 'history.json'), JSON.stringify(this.history, null, 2));
  }

  // ---- Export / import (never includes secrets) ----------------------------

  exportConfig(): Record<string, unknown> {
    return {
      app: 'skyfall',
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: {
        ...this.settings,
        connections: this.settings.connections.map(({ keyId: _keyId, ...rest }) => ({ ...rest, keyId: undefined })),
      },
      memories: this.memories,
      routines: this.routines,
    };
  }

  importConfig(data: unknown): { memories: number; routines: number } {
    if (!data || typeof data !== 'object') throw new Error('That file is not a Skyfall backup.');
    const d = data as Record<string, unknown>;
    if (d.app !== 'skyfall') throw new Error('That file is not a Skyfall backup.');
    const incomingSettings = (d.settings ?? {}) as Partial<Settings>;
    const current = this.settings;
    const connections = Array.isArray(incomingSettings.connections)
      ? incomingSettings.connections
          .filter((c): c is Connection => Boolean(c && typeof c === 'object' && typeof (c as Connection).id === 'string' && typeof (c as Connection).model === 'string'))
          .map((c) => ({ ...c, keyId: undefined })) // never import secret references
      : current.connections;
    const merged: Settings = {
      ...current,
      ...incomingSettings,
      connections,
      activeConnectionId: connections.some((c) => c.id === incomingSettings.activeConnectionId) ? (incomingSettings.activeConnectionId ?? null) : (connections[0]?.id ?? null),
    };
    this.settings = this.migrateSettings(merged);
    this.saveSettings();

    let addedMemories = 0;
    if (Array.isArray(d.memories)) {
      for (const m of d.memories as MemoryItem[]) {
        if (m && typeof m.text === 'string' && m.text.trim() && !this.memories.some((x) => x.text.toLowerCase() === m.text.toLowerCase())) {
          this.memories.push({ id: `m_${randomUUID().slice(0, 8)}`, text: m.text.trim().slice(0, 500), createdAt: Number(m.createdAt) || Date.now() });
          addedMemories++;
        }
      }
      atomicWrite(path.join(this.dir, 'memory.json'), JSON.stringify(this.memories, null, 2));
    }
    let addedRoutines = 0;
    if (Array.isArray(d.routines)) {
      for (const r of d.routines as Routine[]) {
        if (r && typeof r.name === 'string' && typeof r.prompt === 'string' && r.name.trim() && r.prompt.trim() && !this.routines.some((x) => x.name === r.name)) {
          const modes = ['dry-run', 'guide', 'background', 'drive', 'live'];
          this.routines.push({
            id: `r_${randomUUID().slice(0, 8)}`, name: r.name.trim().slice(0, 80), prompt: r.prompt.trim().slice(0, 2000),
            mode: modes.includes(r.mode) ? r.mode : 'dry-run', createdAt: Date.now(), lastRunAt: typeof r.lastRunAt === 'number' ? r.lastRunAt : undefined,
          });
          addedRoutines++;
        }
      }
      atomicWrite(path.join(this.dir, 'routines.json'), JSON.stringify(this.routines, null, 2));
    }
    return { memories: addedMemories, routines: addedRoutines };
  }
}
