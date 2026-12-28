import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSecretVault, VaultDecryptError, VaultError, type VaultCipher } from "../src/config/vault.ts";
import { createTestCipher } from "./support.ts";

function testVaultPath(): string {
  const dir = join(tmpdir(), "opencode", "skyfall-vault-tests", randomUUID());
  mkdirSync(dir, { recursive: true });
  return join(dir, "vault.bin");
}

test("encrypted vault persists keys without plaintext on disk and reloads", async () => {
  const path = testVaultPath();
  const cipher = createTestCipher();
  const vault = new FileSecretVault(path, cipher);
  assert.deepEqual(await vault.load(), {});
  assert.equal(existsSync(path), false);

  const secret = "sk-vault-secret-123";
  await vault.set("opencode-zen", secret);
  assert.equal(existsSync(path), true);
  const raw = readFileSync(path, "utf8");
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes("opencode-zen"), false);
  const envelope = JSON.parse(raw) as Record<string, unknown>;
  assert.equal(envelope.format, "skyfall-vault");
  assert.equal(envelope.version, 1);
  assert.equal(envelope.alg, "safeStorage");
  assert.equal(typeof envelope.data, "string");

  const reloaded = new FileSecretVault(path, cipher);
  assert.deepEqual(await reloaded.load(), { "opencode-zen": secret });

  // load() returns a copy; mutating it must not mutate the vault's state.
  const copy = await reloaded.load();
  copy["opencode-zen"] = "tampered";
  assert.equal((await reloaded.load())["opencode-zen"], secret);

  await reloaded.set("deepseek", "sk-second-secret");
  const third = new FileSecretVault(path, cipher);
  assert.deepEqual(await third.load(), {
    "opencode-zen": secret,
    deepseek: "sk-second-secret",
  });

  await third.clear("opencode-zen");
  const fourth = new FileSecretVault(path, cipher);
  assert.deepEqual(await fourth.load(), { deepseek: "sk-second-secret" });
  assert.equal(readFileSync(path, "utf8").includes(secret), false);

  // Clearing an absent key is a no-op.
  await fourth.clear("missing");
  assert.deepEqual(await new FileSecretVault(path, cipher).load(), {
    deepseek: "sk-second-secret",
  });

  await assert.rejects(() => fourth.set("opencode-zen", "   "), VaultError);
});

test("vault serializes concurrent writes without dropping entries", async () => {
  const path = testVaultPath();
  const cipher = createTestCipher();
  const vault = new FileSecretVault(path, cipher);
  await Promise.all([
    vault.set("a", "key-a"),
    vault.set("b", "key-b"),
    vault.clear("a"),
    vault.set("c", "key-c"),
  ]);
  assert.deepEqual(await new FileSecretVault(path, cipher).load(), {
    b: "key-b",
    c: "key-c",
  });
  assert.equal(readFileSync(path, "utf8").includes("key-b"), false);
});

test("vault rejects corrupt, tampered and wrongly encrypted files", async () => {
  const path = testVaultPath();
  const cipher = createTestCipher();

  writeFileSync(path, "{not-json", "utf8");
  await assert.rejects(() => new FileSecretVault(path, cipher).load(), /corrupt/i);

  writeFileSync(
    path,
    JSON.stringify({ format: "other", version: 1, alg: "safeStorage", data: "test:e30=" }),
    "utf8",
  );
  await assert.rejects(() => new FileSecretVault(path, cipher).load(), /format/i);

  writeFileSync(
    path,
    JSON.stringify({ format: "skyfall-vault", version: 2, alg: "safeStorage", data: "test:e30=" }),
    "utf8",
  );
  await assert.rejects(() => new FileSecretVault(path, cipher).load(), /format/i);

  writeFileSync(
    path,
    JSON.stringify({ format: "skyfall-vault", version: 1, alg: "safeStorage" }),
    "utf8",
  );
  await assert.rejects(() => new FileSecretVault(path, cipher).load(), /format/i);

  const validPath = testVaultPath();
  const good = new FileSecretVault(validPath, cipher);
  // Recreate a valid envelope written by a known cipher, then fail decrypt.
  await good.set("opencode-zen", "sk-never-leak");
  const before = readFileSync(validPath, "utf8");
  assert.equal(before.includes("sk-never-leak"), false);
  const brokenCipher: VaultCipher = {
    encrypt: () => {
      throw new Error("unused");
    },
    decrypt: () => {
      throw new Error("sk-never-leak should not appear in errors");
    },
  };
  await assert.rejects(
    () => new FileSecretVault(validPath, brokenCipher).load(),
    (error: unknown) => {
      assert.ok(error instanceof VaultError);
      assert.match(error.message, /could not be decrypted/i);
      assert.equal(error.message.includes("sk-never-leak"), false);
      return true;
    },
  );

  // Decrypted JSON that is malformed or has an invalid shape is rejected.
  const badPlaintext: VaultCipher = {
    encrypt: (plaintext) => `raw:${plaintext}`,
    decrypt: () => "{not-json",
  };
  writeFileSync(
    path,
    JSON.stringify({ format: "skyfall-vault", version: 1, alg: "safeStorage", data: "raw:x" }),
    "utf8",
  );
  await assert.rejects(() => new FileSecretVault(path, badPlaintext).load(), /corrupt/i);

  const emptyKey: VaultCipher = {
    encrypt: (plaintext) => `raw:${plaintext}`,
    decrypt: () => JSON.stringify({ version: 1, keys: { "opencode-zen": "  " } }),
  };
  await assert.rejects(() => new FileSecretVault(path, emptyKey).load(), /invalid entry/i);

  const badMap: VaultCipher = {
    encrypt: (plaintext) => `raw:${plaintext}`,
    decrypt: () => JSON.stringify({ version: 1, keys: ["nope"] }),
  };
  await assert.rejects(() => new FileSecretVault(path, badMap).load(), /invalid key map/i);

  // Unsupported encrypted payload versions are rejected.
  const wrongVersion: VaultCipher = {
    encrypt: (plaintext) => `raw:${plaintext}`,
    decrypt: () => JSON.stringify({ version: 99, keys: {} }),
  };
  await assert.rejects(() => new FileSecretVault(path, wrongVersion).load(), /version/i);

  // A failing cipher on write must not create or corrupt the envelope.
  const noWritePath = testVaultPath();
  const failingCipher: VaultCipher = {
    encrypt: () => {
      throw new Error("cipher unavailable");
    },
    decrypt: () => {
      throw new Error("unused");
    },
  };
  await assert.rejects(
    () => new FileSecretVault(noWritePath, failingCipher).set("opencode-zen", "sk-x"),
    /could not be written/i,
  );
  assert.equal(existsSync(noWritePath), false);
});

test("vault: recoverUnreadable backs up an undecryptable file and allows fresh saves", async () => {
  const path = testVaultPath();
  const oldSecret = "sk-old-secret-123";
  const oldVault = new FileSecretVault(path, createTestCipher());
  await oldVault.set("opencode-zen", oldSecret);
  const before = readFileSync(path, "utf8");
  assert.equal(before.includes(oldSecret), false);

  const otherCipher: VaultCipher = {
    encrypt: (plaintext) => `other:${Buffer.from(plaintext, "utf8").toString("base64")}`,
    decrypt: (encoded) => {
      if (!encoded.startsWith("other:")) throw new Error("wrong key");
      return Buffer.from(encoded.slice(6), "base64").toString("utf8");
    },
  };
  const broken = new FileSecretVault(path, otherCipher);
  await assert.rejects(
    () => broken.load(),
    (error: unknown) => {
      assert.ok(error instanceof VaultDecryptError);
      assert.match(error.message, /could not be decrypted/i);
      return true;
    },
  );

  const backup = await broken.recoverUnreadable();
  assert.ok(backup);
  assert.equal(existsSync(backup), true);
  assert.equal(readFileSync(backup, "utf8"), before);
  assert.equal(existsSync(path), false);
  assert.deepEqual(await broken.load(), {});

  const newSecret = "sk-new-secret-456";
  await broken.set("opencode-zen", newSecret);
  assert.deepEqual(await new FileSecretVault(path, otherCipher).load(), {
    "opencode-zen": newSecret,
  });
  assert.equal(readFileSync(path, "utf8").includes(newSecret), false);

  // A missing vault needs no backup and is immediately writable.
  const missingPath = testVaultPath();
  const missing = new FileSecretVault(missingPath, otherCipher);
  assert.equal(await missing.recoverUnreadable(), null);
  await missing.set("opencode-zen", newSecret);
  assert.deepEqual(await new FileSecretVault(missingPath, otherCipher).load(), {
    "opencode-zen": newSecret,
  });
});

test("vault: creates rolling backup and clearAll erases both vault and backup", async () => {
  const path = testVaultPath();
  const cipher = createTestCipher();
  const vault = new FileSecretVault(path, cipher);
  await vault.set("openai", "sk-first-1");
  await vault.set("openai", "sk-second-2");
  assert.equal(existsSync(path), true);
  assert.equal(existsSync(`${path}.bak`), true);

  await vault.clearAll();
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(`${path}.bak`), false);
  assert.deepEqual(await vault.load(), {});
});
