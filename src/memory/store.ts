import { randomUUID } from "node:crypto";
import { copyFile, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { VaultCipher } from "../config/vault.ts";

// Skyfall's long-term memory and continuous session transcript. Stored as an
// OS-encrypted envelope (same safeStorage cipher contract as the secret
// vault), written atomically with owner-only permissions. Secrets are never
// stored: memory text is filtered before it can reach the file or prompt.

export class MemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryError";
  }
}

export type MemoryRole = "user" | "assistant";

export interface MemoryEntry {
  role: MemoryRole;
  text: string;
  at: number;
}

export interface MemorySession {
  id: string;
  startedAt: number;
  updatedAt: number;
  turns: number;
  entries: MemoryEntry[];
}

export interface MemoryData {
  version: 1;
  facts: string[];
  preferences: string[];
  session: MemorySession;
  updatedAt: number;
}

export interface MemorySnapshot {
  facts: string[];
  preferences: string[];
  session: MemorySession;
  updatedAt: number;
}

export interface MemoryLimits {
  maxFacts: number;
  maxPreferences: number;
}

export interface MemoryContext {
  facts: string[];
  preferences: string[];
  session: string[];
  sessionId: string;
  turns: number;
}

export interface MemoryStoreLike {
  readonly persistent?: boolean;
  load(): Promise<void>;
  snapshot(): MemorySnapshot;
  addFact(text: string): Promise<{ ok: true; changed: boolean } | { ok: false; reason: "secret" | "empty" }>;
  replaceFact(index: number, text: string): Promise<{ ok: boolean; reason?: "secret" | "empty" | "missing" }>;
  removeFact(index: number): Promise<boolean>;
  clearFacts(): Promise<void>;
  addPreference(text: string): Promise<{ ok: true; changed: boolean } | { ok: false; reason: "secret" | "empty" }>;
  replacePreference(index: number, text: string): Promise<{ ok: boolean; reason?: "secret" | "empty" | "missing" }>;
  removePreference(index: number): Promise<boolean>;
  clearPreferences(): Promise<void>;
  clearAll(): Promise<void>;
  startNewSession(): Promise<void>;
  appendEntry(role: MemoryRole, text: string): Promise<void>;
  setLimits(limits: MemoryLimits): void;
  context(turns: number): MemoryContext;
}

const MEMORY_FORMAT = "skyfall-memory";
const MEMORY_VERSION = 1;
const MEMORY_ALG = "safeStorage";
const MAX_FACT_CHARS = 400;
const MAX_PREFERENCE_CHARS = 200;
const MAX_ENTRY_CHARS = 600;
const MAX_SESSION_ENTRIES = 80;
const MAX_CONTEXT_CHARS = 1600;

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampText(text: string, max: number): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

// Drops anything that looks like a credential: explicit secret labels with a
// value, bearer headers and long mixed alphanumeric tokens (API keys). Memory
// must never become a place secrets leak into planner prompts.
// Unicode-aware boundaries so Turkish labels starting with non-ASCII letters
// (e.g. "şifre") are caught just like ASCII ones.
const SECRET_LABEL =
  /(?<![\p{L}\p{N}_])(?:password|passwd|parola|şifre|sifre|api[\s_-]?key|apikey|secret|token|bearer|private[\s_-]?key|access[\s_-]?key|kimlik[\s_-]?doğrulama)(?![\p{L}\p{N}_])\s*[:=]?\s*\S+/iu;
const SECRET_TOKEN = /\b(?=[A-Za-z0-9_\-+/=]{24,})(?=[A-Za-z0-9_\-+/=]*[A-Za-z])(?=[A-Za-z0-9_\-+/=]*\d)[A-Za-z0-9_\-+/=]{24,}\b/;

export function containsSecret(text: string): boolean {
  return SECRET_LABEL.test(text) || SECRET_TOKEN.test(text);
}

export function sanitizeMemoryText(input: string, max = MAX_FACT_CHARS): string | null {
  if (typeof input !== "string") return null;
  const clean = clampText(input, max);
  if (!clean) return null;
  if (containsSecret(clean)) return null;
  return clean;
}

function emptyData(now = Date.now()): MemoryData {
  return {
    version: 1,
    facts: [],
    preferences: [],
    session: {
      id: randomUUID(),
      startedAt: now,
      updatedAt: now,
      turns: 0,
      entries: [],
    },
    updatedAt: now,
  };
}

function normalizeLoaded(raw: unknown, limits: MemoryLimits): MemoryData {
  if (!isRecord(raw) || raw.version !== 1) throw new MemoryError("Hafıza içeriği geçersiz.");
  const facts: string[] = [];
  for (const item of Array.isArray(raw.facts) ? raw.facts : []) {
    if (typeof item !== "string") continue;
    const clean = sanitizeMemoryText(item, MAX_FACT_CHARS);
    if (clean && !facts.includes(clean)) facts.push(clean);
  }
  const preferences: string[] = [];
  for (const item of Array.isArray(raw.preferences) ? raw.preferences : []) {
    if (typeof item !== "string") continue;
    const clean = sanitizeMemoryText(item, MAX_PREFERENCE_CHARS);
    if (clean && !preferences.includes(clean)) preferences.push(clean);
  }
  const sessionRaw = isRecord(raw.session) ? raw.session : {};
  const entries: MemoryEntry[] = [];
  for (const item of Array.isArray(sessionRaw.entries) ? sessionRaw.entries : []) {
    if (!isRecord(item)) continue;
    const role = item.role === "assistant" ? "assistant" : item.role === "user" ? "user" : null;
    if (!role || typeof item.text !== "string") continue;
    const clean = sanitizeMemoryText(item.text, MAX_ENTRY_CHARS);
    if (!clean) continue;
    entries.push({
      role,
      text: clean,
      at: typeof item.at === "number" && Number.isFinite(item.at) ? item.at : Date.now(),
    });
  }
  const now = Date.now();
  return {
    version: 1,
    facts: facts.slice(-limits.maxFacts),
    preferences: preferences.slice(-limits.maxPreferences),
    session: {
      id:
        typeof sessionRaw.id === "string" && sessionRaw.id.length > 0
          ? sessionRaw.id.slice(0, 80)
          : randomUUID(),
      startedAt:
        typeof sessionRaw.startedAt === "number" && Number.isFinite(sessionRaw.startedAt)
          ? sessionRaw.startedAt
          : now,
      updatedAt:
        typeof sessionRaw.updatedAt === "number" && Number.isFinite(sessionRaw.updatedAt)
          ? sessionRaw.updatedAt
          : now,
      turns:
        typeof sessionRaw.turns === "number" && Number.isFinite(sessionRaw.turns)
          ? Math.max(0, Math.round(sessionRaw.turns))
          : 0,
      entries: entries.slice(-MAX_SESSION_ENTRIES),
    },
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now,
  };
}

function cloneData(data: MemoryData): MemoryData {
  return {
    version: 1,
    facts: [...data.facts],
    preferences: [...data.preferences],
    session: {
      ...data.session,
      entries: data.session.entries.map((entry) => ({ ...entry })),
    },
    updatedAt: data.updatedAt,
  };
}

export class FileMemoryStore implements MemoryStoreLike {
  // A null path/cipher makes the store process-local (RAM only): nothing is
  // written to disk. The desktop host injects an OS-encrypted file store.
  readonly persistent: boolean;
  private readonly path: string | null;
  private readonly cipher: VaultCipher | null;
  private readonly now: () => number;
  private limits: MemoryLimits;
  private data: MemoryData;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private mutations: Promise<void> = Promise.resolve();

  constructor(
    path: string | null,
    cipher: VaultCipher | null,
    options: { limits?: MemoryLimits; now?: () => number } = {},
  ) {
    if ((path === null) !== (cipher === null)) {
      throw new MemoryError("Şifreli hafıza için dosya yolu ve şifreleyici birlikte gerekli.");
    }
    this.persistent = path !== null;
    this.path = path;
    this.cipher = cipher;
    this.now = options.now ?? (() => Date.now());
    this.limits = {
      maxFacts: Math.max(4, Math.min(100, options.limits?.maxFacts ?? 24)),
      maxPreferences: Math.max(4, Math.min(50, options.limits?.maxPreferences ?? 12)),
    };
    this.data = emptyData(this.now());
  }

  setLimits(limits: MemoryLimits): void {
    this.limits = {
      maxFacts: Math.max(4, Math.min(100, Math.round(limits.maxFacts))),
      maxPreferences: Math.max(4, Math.min(50, Math.round(limits.maxPreferences))),
    };
    if (this.data.facts.length > this.limits.maxFacts) {
      this.data.facts = this.data.facts.slice(-this.limits.maxFacts);
    }
    if (this.data.preferences.length > this.limits.maxPreferences) {
      this.data.preferences = this.data.preferences.slice(-this.limits.maxPreferences);
    }
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    if (!this.loading) {
      this.loading = this.readFromDisk().then(
        (data) => {
          this.data = data;
          this.loaded = true;
          this.loading = null;
        },
        (error: unknown) => {
          this.loading = null;
          throw error;
        },
      );
    }
    await this.loading;
  }

  snapshot(): MemorySnapshot {
    const clone = cloneData(this.data);
    return {
      facts: clone.facts,
      preferences: clone.preferences,
      session: clone.session,
      updatedAt: clone.updatedAt,
    };
  }

  async addFact(text: string): Promise<{ ok: true; changed: boolean } | { ok: false; reason: "secret" | "empty" }> {
    const clean = sanitizeMemoryText(text, MAX_FACT_CHARS);
    if (!clean) {
      const raw = typeof text === "string" ? text.trim() : "";
      return { ok: false, reason: raw && containsSecret(raw) ? "secret" : "empty" };
    }
    await this.load();
    return this.mutate((data) => {
      const existing = data.facts.indexOf(clean);
      if (existing >= 0) {
        if (existing === data.facts.length - 1) return false;
        data.facts.splice(existing, 1);
        data.facts.push(clean);
        return true;
      }
      data.facts.push(clean);
      if (data.facts.length > this.limits.maxFacts) {
        data.facts.splice(0, data.facts.length - this.limits.maxFacts);
      }
      return true;
    }).then((changed) => ({ ok: true as const, changed }));
  }

  async replaceFact(
    index: number,
    text: string,
  ): Promise<{ ok: boolean; reason?: "secret" | "empty" | "missing" }> {
    const clean = sanitizeMemoryText(text, MAX_FACT_CHARS);
    if (!clean) {
      const raw = typeof text === "string" ? text.trim() : "";
      return { ok: false, reason: raw && containsSecret(raw) ? "secret" : "empty" };
    }
    await this.load();
    if (!Number.isInteger(index) || index < 0 || index >= this.data.facts.length) {
      return { ok: false, reason: "missing" };
    }
    await this.mutate((data) => {
      if (index >= data.facts.length) return false;
      const duplicate = data.facts.indexOf(clean);
      if (duplicate >= 0 && duplicate !== index) data.facts.splice(duplicate, 1);
      const target = Math.min(index, data.facts.length - 1);
      data.facts[target] = clean;
      return true;
    });
    return { ok: true };
  }

  async removeFact(index: number): Promise<boolean> {
    await this.load();
    if (!Number.isInteger(index) || index < 0 || index >= this.data.facts.length) return false;
    return this.mutate((data) => {
      if (index >= data.facts.length) return false;
      data.facts.splice(index, 1);
      return true;
    });
  }

  async clearFacts(): Promise<void> {
    await this.load();
    await this.mutate((data) => {
      if (data.facts.length === 0) return false;
      data.facts = [];
      return true;
    });
  }

  async addPreference(
    text: string,
  ): Promise<{ ok: true; changed: boolean } | { ok: false; reason: "secret" | "empty" }> {
    const clean = sanitizeMemoryText(text, MAX_PREFERENCE_CHARS);
    if (!clean) {
      const raw = typeof text === "string" ? text.trim() : "";
      return { ok: false, reason: raw && containsSecret(raw) ? "secret" : "empty" };
    }
    await this.load();
    return this.mutate((data) => {
      const existing = data.preferences.indexOf(clean);
      if (existing >= 0) {
        if (existing === data.preferences.length - 1) return false;
        data.preferences.splice(existing, 1);
        data.preferences.push(clean);
        return true;
      }
      data.preferences.push(clean);
      if (data.preferences.length > this.limits.maxPreferences) {
        data.preferences.splice(0, data.preferences.length - this.limits.maxPreferences);
      }
      return true;
    }).then((changed) => ({ ok: true as const, changed }));
  }

  async replacePreference(
    index: number,
    text: string,
  ): Promise<{ ok: boolean; reason?: "secret" | "empty" | "missing" }> {
    const clean = sanitizeMemoryText(text, MAX_PREFERENCE_CHARS);
    if (!clean) {
      const raw = typeof text === "string" ? text.trim() : "";
      return { ok: false, reason: raw && containsSecret(raw) ? "secret" : "empty" };
    }
    await this.load();
    if (!Number.isInteger(index) || index < 0 || index >= this.data.preferences.length) {
      return { ok: false, reason: "missing" };
    }
    await this.mutate((data) => {
      if (index >= data.preferences.length) return false;
      const duplicate = data.preferences.indexOf(clean);
      if (duplicate >= 0 && duplicate !== index) data.preferences.splice(duplicate, 1);
      const target = Math.min(index, data.preferences.length - 1);
      data.preferences[target] = clean;
      return true;
    });
    return { ok: true };
  }

  async removePreference(index: number): Promise<boolean> {
    await this.load();
    if (!Number.isInteger(index) || index < 0 || index >= this.data.preferences.length) return false;
    return this.mutate((data) => {
      if (index >= data.preferences.length) return false;
      data.preferences.splice(index, 1);
      return true;
    });
  }

  async clearPreferences(): Promise<void> {
    await this.load();
    await this.mutate((data) => {
      if (data.preferences.length === 0) return false;
      data.preferences = [];
      return true;
    });
  }

  async clearAll(): Promise<void> {
    await this.load();
    const run = this.mutations.then(async () => {
      const now = this.now();
      const empty = emptyData(now);
      if (this.path) {
        for (const target of [this.path, `${this.path}.bak`]) {
          try {
            await unlink(target);
          } catch (error) {
            if (!isNotFound(error)) {
              throw new MemoryError("Şifreli hafıza silinemedi.");
            }
          }
        }
      }
      this.data = empty;
      this.loaded = true;
    });
    this.mutations = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  async startNewSession(): Promise<void> {
    await this.load();
    await this.mutate((data) => {
      const now = this.now();
      data.session = {
        id: randomUUID(),
        startedAt: now,
        updatedAt: now,
        turns: 0,
        entries: [],
      };
      return true;
    });
  }

  async appendEntry(role: MemoryRole, text: string): Promise<void> {
    const clean = sanitizeMemoryText(text, MAX_ENTRY_CHARS);
    if (!clean) return;
    await this.load();
    await this.mutate((data) => {
      const last = data.session.entries[data.session.entries.length - 1];
      if (last && last.role === role && last.text === clean) return false;
      const now = this.now();
      data.session.entries.push({ role, text: clean, at: now });
      if (data.session.entries.length > MAX_SESSION_ENTRIES) {
        data.session.entries.splice(0, data.session.entries.length - MAX_SESSION_ENTRIES);
      }
      if (role === "user") data.session.turns++;
      data.session.updatedAt = now;
      data.session.startedAt = data.session.startedAt || now;
      return true;
    });
  }

  context(turns: number): MemoryContext {
    const snapshot = this.data;
    const maxEntries = Math.max(2, Math.min(40, Math.round(turns) * 2));
    const recent = snapshot.session.entries.slice(-maxEntries);
    const lines: string[] = [];
    let total = 0;
    // Prefer the most recent exchanges when the char budget is tight.
    for (let index = recent.length - 1; index >= 0; index--) {
      const entry = recent[index]!;
      const line = `${entry.role === "user" ? "Kullanıcı" : "Skyfall"}: ${clipForContext(entry.text)}`;
      if (total + line.length > MAX_CONTEXT_CHARS && lines.length > 0) break;
      lines.unshift(line);
      total += line.length;
    }
    return {
      facts: [...snapshot.facts],
      preferences: [...snapshot.preferences],
      session: lines,
      sessionId: snapshot.session.id,
      turns: snapshot.session.turns,
    };
  }

  private async mutate(fn: (data: MemoryData) => boolean): Promise<boolean> {
    const run = this.mutations.then(async () => {
      await this.load();
      const next = cloneData(this.data);
      const changed = fn(next);
      if (!changed) return false;
      next.updatedAt = this.now();
      await this.write(next);
      this.data = next;
      return true;
    });
    this.mutations = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readFromDisk(): Promise<MemoryData> {
    if (!this.path || !this.cipher) return emptyData(this.now());
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (isNotFound(error)) return emptyData(this.now());
      throw new MemoryError("Şifreli hafıza okunamadı.");
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(raw);
    } catch {
      throw new MemoryError("Şifreli hafıza bozuk.");
    }
    if (
      !isRecord(envelope) ||
      envelope.format !== MEMORY_FORMAT ||
      envelope.version !== MEMORY_VERSION ||
      envelope.alg !== MEMORY_ALG ||
      typeof envelope.data !== "string"
    ) {
      throw new MemoryError("Şifreli hafıza biçimi desteklenmiyor.");
    }
    let plaintext: string;
    try {
      plaintext = await this.cipher.decrypt(envelope.data);
    } catch {
      throw new MemoryError("Şifreli hafıza çözülemedi.");
    }
    if (typeof plaintext !== "string") throw new MemoryError("Şifreli hafıza çözülemedi.");
    let decoded: unknown;
    try {
      decoded = JSON.parse(plaintext);
    } catch {
      throw new MemoryError("Hafıza içeriği bozuk.");
    }
    return normalizeLoaded(decoded, this.limits);
  }

  private async write(data: MemoryData): Promise<void> {
    if (!this.path || !this.cipher) return;
    let dataEncoded: string;
    try {
      dataEncoded = await this.cipher.encrypt(JSON.stringify(data));
    } catch {
      throw new MemoryError("Şifreli hafıza yazılamadı.");
    }
    if (typeof dataEncoded !== "string") throw new MemoryError("Şifreli hafıza yazılamadı.");
    const payload = `${JSON.stringify({
      format: MEMORY_FORMAT,
      version: MEMORY_VERSION,
      alg: MEMORY_ALG,
      data: dataEncoded,
    })}\n`;
    const temp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      await mkdir(dirname(this.path), { recursive: true });
      handle = await open(temp, "w", 0o600);
      await handle.writeFile(payload, { encoding: "utf8" });
      await handle.sync();
      await handle.close();
      handle = null;
      try {
        await copyFile(this.path, `${this.path}.bak`);
      } catch (error) {
        if (!isNotFound(error)) {
          // Best-effort rolling backup; never fail a valid save.
        }
      }
      await rename(temp, this.path);
    } catch {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Ignore close error.
        }
      }
      try {
        await unlink(temp);
      } catch {
        // Ignore cleanup error.
      }
      throw new MemoryError("Şifreli hafıza kaydedilemedi.");
    }
  }
}

function clipForContext(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 180 ? `${clean.slice(0, 179)}…` : clean;
}

export type MemoryCommand =
  | { kind: "teach"; text: string }
  | { kind: "overwrite"; from: string; to: string }
  | { kind: "forget"; text: string; all: boolean }
  | { kind: "show" }
  | { kind: "new_session" }
  | { kind: "preference"; text: string };

const SHOW_PHRASES = [
  "neler hatırlıyorsun",
  "neler hatırlıyorsun?",
  "ne hatırlıyorsun",
  "hafızanı göster",
  "hafızamı göster",
  "hafızanda ne var",
  "what do you remember",
  "what do you remember?",
  "show memory",
  "show your memory",
];
const NEW_SESSION_PHRASES = [
  "yeni oturum",
  "yeni sohbet",
  "oturumu sıfırla",
  "sohbeti sıfırla",
  "new session",
  "new chat",
  "reset session",
];
const ALL_FORGET_WORDS = new Set([
  "hepsi",
  "hepsini",
  "her şey",
  "her şeyi",
  "tümü",
  "tümünü",
  "all",
  "everything",
]);

function normalizeCommandInput(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function lowerTr(text: string): string {
  return text.toLocaleLowerCase("tr");
}

const TEACH_PREFIXES = [
  "bunu unutma:",
  "unutma:",
  "bunu unutma ",
  "unutma ",
  "bunu öğren:",
  "öğren:",
  "bunu öğren ",
  "öğren ",
  "aklında tut:",
  "aklında tut ",
  "hafızana kaydet:",
  "hafızana ekle:",
  "hatırla:",
  "hatırla ",
  "kaydet:",
  "remember that ",
  "remember:",
  "remember ",
  "learn:",
  "learn ",
  "keep in mind:",
  "keep in mind ",
];
const PREFERENCE_PREFIXES = [
  "tercihim:",
  "tercihim ",
  "tercih:",
  "tercihen ",
  "preference:",
  "preference ",
  "my preference is ",
];
const FORGET_PREFIXES = [
  "hafızandan sil:",
  "hafızandan sil ",
  "unut:",
  "unut ",
  "forget about ",
  "forget:",
  "forget ",
  "remove from memory:",
  "remove from memory ",
];
const OVERWRITE_PREFIXES = [
  "güncelle:",
  "güncelle ",
  "değiştir:",
  "değiştir ",
  "overwrite:",
  "overwrite ",
  "replace:",
  "replace ",
];

function startsWithAny(normalized: string, prefixes: readonly string[]): string | null {
  const lower = lowerTr(normalized);
  for (const prefix of prefixes) {
    if (lower.startsWith(prefix)) {
      return normalized.slice(prefix.length).trim();
    }
  }
  return null;
}

function splitOverwrite(value: string): { from: string; to: string } | null {
  for (const separator of ["=>", "->", "→", "="]) {
    const index = value.indexOf(separator);
    if (index > 0) {
      const from = value.slice(0, index).trim();
      const to = value.slice(index + separator.length).trim();
      if (from && to) return { from, to };
    }
  }
  return null;
}

// Recognizes explicit user memory commands in Turkish and English. Ordinary
// tasks return null and go to the provider unchanged.
export function parseMemoryCommand(input: string): MemoryCommand | null {
  const text = normalizeCommandInput(input);
  if (!text) return null;
  const lower = lowerTr(text);
  if (SHOW_PHRASES.includes(lower)) return { kind: "show" };
  if (NEW_SESSION_PHRASES.includes(lower)) return { kind: "new_session" };

  const overwrite = startsWithAny(text, OVERWRITE_PREFIXES);
  if (overwrite !== null) {
    const pair = splitOverwrite(overwrite);
    if (pair) return { kind: "overwrite", from: pair.from, to: pair.to };
    return null;
  }
  const prefer = startsWithAny(text, PREFERENCE_PREFIXES);
  if (prefer) {
    if (!prefer) return null;
    return { kind: "preference", text: prefer };
  }
  // Forgetting must be checked before teaching because "unutma" starts with
  // the substring "unut"; the prefixes themselves are unambiguous.
  const forget = startsWithAny(text, FORGET_PREFIXES);
  if (forget !== null) {
    const arg = forget.replace(/[.!?]+$/u, "").trim();
    if (!arg) return null;
    return { kind: "forget", text: arg, all: ALL_FORGET_WORDS.has(lowerTr(arg)) };
  }
  const teach = startsWithAny(text, TEACH_PREFIXES);
  if (teach) return { kind: "teach", text: teach };
  return null;
}

export interface PreferenceExtraction {
  text: string;
}

const PREFERENCE_PATTERNS: RegExp[] = [
  /\b(?:bundan sonra|artık|her zaman)\b.+$/iu,
  /\b(?:bana|cevaplarında|yanıtlarında)\s+her zaman\b.+$/iu,
  /\b(?:kısaca|kısa)\s+(?:cevap|yanıt)\s+ver\b/iu,
  /\b(?:türkçe|ingilizce)\s+(?:cevap|yanıt)\s+ver\b/iu,
  /\b(?:from now on|always)\b.+$/iu,
  /\bi prefer\b.+$/iu,
  /\b(?:reply|answer|respond)\s+(?:briefly|shortly|in\s+(?:turkish|english))\b/iu,
  /\bkeep\s+(?:answers|replies)\s+short\b/iu,
];

// Extracts short, durable user preferences from ordinary task text when the
// user explicitly says "always/from now on/kısaca cevap ver" etc.
export function extractPreference(input: string): PreferenceExtraction | null {
  const text = normalizeCommandInput(input);
  if (text.length < 6 || text.length > 200) return null;
  for (const pattern of PREFERENCE_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const start = Math.max(0, match.index);
    const snippet = text.slice(start).replace(/[.!?]+$/u, "").trim();
    const clean = sanitizeMemoryText(snippet, MAX_PREFERENCE_CHARS);
    if (clean && clean.length >= 6) return { text: clean };
  }
  return null;
}

// Builds the JSON context passed into the planner prompt. Kept compact so the
// planner stays focused on the current screen and task.
export function buildMemoryPromptContext(
  context: MemoryContext,
  options: { includeFacts?: boolean; includePreferences?: boolean; includeSession?: boolean } = {},
): { facts?: string[]; preferences?: string[]; session?: string[]; sessionId?: string } {
  const out: { facts?: string[]; preferences?: string[]; session?: string[]; sessionId?: string } = {};
  if (options.includeFacts !== false && context.facts.length > 0) {
    out.facts = context.facts.slice(-40);
  }
  if (options.includePreferences !== false && context.preferences.length > 0) {
    out.preferences = context.preferences.slice(-20);
  }
  if (options.includeSession !== false && context.session.length > 0) {
    out.session = context.session;
    out.sessionId = context.sessionId;
  }
  return out;
}

// Human-readable summary for local memory commands ("neler hatırlıyorsun").
export function formatMemorySummary(snapshot: MemorySnapshot): string {
  const facts = snapshot.facts;
  const preferences = snapshot.preferences;
  if (facts.length === 0 && preferences.length === 0) {
    return "Hafızamda kayıtlı bilgi yok.";
  }
  const lines: string[] = [];
  if (facts.length > 0) {
    lines.push("Bildiklerim:");
    facts.forEach((fact, index) => lines.push(`${index + 1}. ${fact}`));
  }
  if (preferences.length > 0) {
    lines.push("Tercihlerin:");
    preferences.forEach((preference, index) => lines.push(`${index + 1}. ${preference}`));
  }
  return lines.join("\n");
}
