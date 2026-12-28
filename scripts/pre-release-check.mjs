import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));

const REQUIRED_FILES = ["LICENSE", "PRIVACY.md", "SECURITY.md", ".gitignore", "README.md"];
const REQUIRED_GITIGNORE_TOKENS = [
  "vault.bin",
  "memory.bin",
  "config.json",
  ".env",
  "*.key",
  "*.pem",
  "*.pfx",
  "*.bak",
  "*.tmp",
];

const FORBIDDEN_TRACKED_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|vault\.bin(?:\.[^/]*)?|memory\.bin(?:\.[^/]*)?|config\.json|.*\.(?:key|pem|pfx|p12|sqlite|db))$/i;

const SECRET_VALUE_RE =
  /(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{24,}|sk-ant-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9_-]{20,}|nvapi-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[0-9A-Za-z-]{12,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/;

const PERSONAL_PATH_RE =
  /\b[A-Za-z]:\\Users\\(?!<|Public\b|Default\b|user\b|username\b)[^\\\s"'`]+\\/i;

const errors = [];

for (const rel of REQUIRED_FILES) {
  if (!existsSync(join(ROOT, rel))) {
    errors.push(`Missing required release file: ${rel}`);
  }
}

const gitignorePath = join(ROOT, ".gitignore");
if (existsSync(gitignorePath)) {
  const gitignore = readFileSync(gitignorePath, "utf8");
  for (const token of REQUIRED_GITIGNORE_TOKENS) {
    if (!gitignore.includes(token)) {
      errors.push(`.gitignore missing protection rule: ${token}`);
    }
  }
}

const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean);

for (const rel of tracked) {
  if (FORBIDDEN_TRACKED_RE.test(rel)) {
    errors.push(`Forbidden sensitive file tracked in git: ${rel}`);
    continue;
  }
  const isTest = rel.startsWith("test/") || rel.endsWith(".test.ts");
  const isSelf = rel === "scripts/pre-release-check.mjs";
  if (isSelf) continue;
  let content;
  try {
    content = readFileSync(join(ROOT, rel), "utf8");
  } catch {
    continue;
  }
  if (content.includes("\0")) continue;
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!isTest && SECRET_VALUE_RE.test(line)) {
      errors.push(`Potential secret pattern in ${rel}:${i + 1}`);
    }
    if (!isTest && PERSONAL_PATH_RE.test(line)) {
      errors.push(`Personal Windows user path in ${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
    }
  }
}

if (errors.length > 0) {
  console.error("SKYFALL_RELEASE_HYGIENE_FAIL");
  for (const err of errors) console.error(` - ${err}`);
  process.exit(1);
}

console.log(`SKYFALL_RELEASE_HYGIENE_OK tracked=${tracked.length}`);
