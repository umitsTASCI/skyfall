import { randomUUID } from "node:crypto";
import { access, copyFile, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

export class VaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultError";
  }
}

// Raised when the envelope is well-formed but the current OS cipher cannot
// decrypt it (for example after Electron's per-userData safeStorage key
// changed). Callers may back up the unreadable file and start a fresh vault.
export class VaultDecryptError extends VaultError {
  constructor() {
    super("Encrypted vault could not be decrypted.");
    this.name = "VaultDecryptError";
  }
}

export type MaybePromise<T> = T | Promise<T>;

export interface VaultCipher {
  encrypt(plaintext: string): MaybePromise<string>;
  decrypt(ciphertext: string): MaybePromise<string>;
}

export interface SecretVault {
  readonly persistent: boolean;
  load(): MaybePromise<Record<string, string>>;
  set(providerId: string, key: string): MaybePromise<void>;
  clear(providerId: string): MaybePromise<void>;
  // Preserve an unreadable vault file as a backup and continue with a fresh
  // empty vault so later saves can succeed.
  recoverUnreadable?(): MaybePromise<string | null>;
  // Permanently remove vault files (including rolling backups) for local data erasure.
  clearAll?(): MaybePromise<void>;
}

const VAULT_FORMAT = "skyfall-vault";
const VAULT_VERSION = 1;
const VAULT_ALG = "safeStorage";

function parseKeyMap(raw: unknown): Record<string, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new VaultError("Encrypted vault has an invalid key map.");
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== VAULT_VERSION) {
    throw new VaultError("Encrypted vault version is not supported.");
  }
  if (typeof record.keys !== "object" || record.keys === null || Array.isArray(record.keys)) {
    throw new VaultError("Encrypted vault has an invalid key map.");
  }
  const keys: Record<string, string> = {};
  for (const [providerId, value] of Object.entries(record.keys as Record<string, unknown>)) {
    if (!providerId || typeof value !== "string" || !value.trim()) {
      throw new VaultError("Encrypted vault contains an invalid entry.");
    }
    keys[providerId] = value;
  }
  return keys;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

// Stores per-provider API keys as one encrypted envelope. The cipher is
// injected: the Electron shell passes Windows DPAPI via safeStorage, while
// tests use a deterministic fake. Plaintext keys never touch the vault file
// and never appear in error messages.
export class FileSecretVault implements SecretVault {
  readonly persistent = true;
  private readonly path: string;
  private readonly cipher: VaultCipher;
  private keys: Record<string, string> = {};
  private loaded = false;
  private loading: Promise<void> | null = null;
  private mutations: Promise<void> = Promise.resolve();

  constructor(path: string, cipher: VaultCipher) {
    this.path = path;
    this.cipher = cipher;
  }

  async load(): Promise<Record<string, string>> {
    await this.ensureLoaded();
    return { ...this.keys };
  }

  async set(providerId: string, key: string): Promise<void> {
    if (!providerId || !key.trim()) throw new VaultError("API key is empty.");
    await this.ensureLoaded();
    await this.enqueue(async () => {
      const next = { ...this.keys, [providerId]: key };
      await this.write(next);
      this.keys = next;
    });
  }

  async clear(providerId: string): Promise<void> {
    await this.ensureLoaded();
    await this.enqueue(async () => {
      if (!(providerId in this.keys)) return;
      const next = { ...this.keys };
      delete next[providerId];
      await this.write(next);
      this.keys = next;
    });
  }

  // Serializes read-modify-write cycles so concurrent key edits cannot drop
  // each other's entries or collide on the temp file.
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutations.then(task, task);
    this.mutations = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // Keep the undecryptable envelope on disk under a backup name instead of
  // deleting it, then continue with an empty vault encrypted by the current
  // cipher. The next save rewrites vault.bin with the fresh key.
  async recoverUnreadable(): Promise<string | null> {
    return this.enqueue(async () => {
      let backup: string | null = null;
      try {
        const candidate = await this.freeBackupPath();
        await rename(this.path, candidate);
        backup = candidate;
      } catch (error) {
        if (!isNotFound(error)) {
          throw new VaultError("Encrypted vault could not be backed up.");
        }
      }
      this.keys = {};
      this.loaded = true;
      this.loading = null;
      return backup;
    });
  }

  async clearAll(): Promise<void> {
    return this.enqueue(async () => {
      for (const target of [this.path, `${this.path}.bak`]) {
        try {
          await unlink(target);
        } catch (error) {
          if (!isNotFound(error)) {
            throw new VaultError("Encrypted vault could not be deleted.");
          }
        }
      }
      this.keys = {};
      this.loaded = true;
      this.loading = null;
    });
  }

  private async freeBackupPath(): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const base = `${this.path}.unreadable-${stamp}`;
    let candidate = base;
    for (let suffix = 1; ; suffix += 1) {
      try {
        await access(candidate);
      } catch {
        return candidate;
      }
      candidate = `${base}-${suffix}`;
    }
  }

  private ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (!this.loading) {
      this.loading = this.readFromDisk().then(
        (keys) => {
          this.keys = keys;
          this.loaded = true;
          this.loading = null;
        },
        (error: unknown) => {
          this.loading = null;
          throw error;
        },
      );
    }
    return this.loading;
  }

  private async readFromDisk(): Promise<Record<string, string>> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (isNotFound(error)) return {};
      throw new VaultError("Encrypted vault could not be read.");
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(raw);
    } catch {
      throw new VaultError("Encrypted vault is corrupt.");
    }
    if (
      typeof envelope !== "object" ||
      envelope === null ||
      Array.isArray(envelope) ||
      (envelope as Record<string, unknown>).format !== VAULT_FORMAT ||
      (envelope as Record<string, unknown>).version !== VAULT_VERSION ||
      (envelope as Record<string, unknown>).alg !== VAULT_ALG ||
      typeof (envelope as Record<string, unknown>).data !== "string"
    ) {
      throw new VaultError("Encrypted vault format is not supported.");
    }
    const data = (envelope as { data: string }).data;
    let plaintext: string;
    try {
      plaintext = await this.cipher.decrypt(data);
    } catch {
      throw new VaultDecryptError();
    }
    if (typeof plaintext !== "string") {
      throw new VaultDecryptError();
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(plaintext);
    } catch {
      throw new VaultError("Encrypted vault contents are corrupt.");
    }
    return parseKeyMap(decoded);
  }

  private async write(keys: Record<string, string>): Promise<void> {
    let data: string;
    try {
      data = await this.cipher.encrypt(JSON.stringify({ version: VAULT_VERSION, keys }));
    } catch {
      throw new VaultError("Encrypted vault could not be written.");
    }
    if (typeof data !== "string") {
      throw new VaultError("Encrypted vault could not be written.");
    }
    const payload = `${JSON.stringify({
      format: VAULT_FORMAT,
      version: VAULT_VERSION,
      alg: VAULT_ALG,
      data,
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
          // Ignore close failure.
        }
      }
      try {
        await unlink(temp);
      } catch {
        // Ignore cleanup failure.
      }
      throw new VaultError("Encrypted vault could not be saved.");
    }
  }
}
