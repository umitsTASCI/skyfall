import type { VaultCipher } from "../src/config/vault.ts";

// Deterministic, non-weak-on-purpose fake cipher for unit tests. It mimics
// safeStorage's contract (base64 string in/out) on every platform.
export function createTestCipher(): VaultCipher {
  const mask = (data: Buffer): Buffer =>
    Buffer.from(data.map((byte) => byte ^ 0xa5));
  return {
    encrypt(plaintext) {
      return `test:${mask(Buffer.from(plaintext, "utf8")).toString("base64")}`;
    },
    decrypt(encoded) {
      if (!encoded.startsWith("test:")) {
        throw new Error("Unsupported test ciphertext.");
      }
      return mask(Buffer.from(encoded.slice(5), "base64")).toString("utf8");
    },
  };
}
