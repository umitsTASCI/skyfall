// Boots the real Electron shell hidden with SKYFALL_SMOKE_TEST=1, waits for
// the renderer to report ready, then requires SKYFALL_SMOKE_OK on stdout.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mainFile = join(root, "dist", "desktop", "main.js");
const require = createRequire(import.meta.url);
const electronPath = require("electron");

if (typeof electronPath !== "string" || !existsSync(electronPath)) {
  console.error("SKYFALL_SMOKE_FAIL Electron binary is not installed. Run npm install.");
  process.exit(1);
}
if (!existsSync(mainFile)) {
  console.error("SKYFALL_SMOKE_FAIL dist/desktop/main.js is missing. Run npm run build first.");
  process.exit(1);
}

const timeoutMs = Number(process.env.SKYFALL_SMOKE_TIMEOUT_MS ?? 45000);
const child = spawn(electronPath, [mainFile], {
  cwd: root,
  env: { ...process.env, SKYFALL_SMOKE_TEST: "1", ELECTRON_ENABLE_LOGGING: "0" },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let stdout = "";
let stderr = "";
let settled = false;
const timer = setTimeout(() => {
  if (settled) return;
  settled = true;
  try {
    child.kill();
  } catch {
    // Ignore kill failures on an already-exited process.
  }
  console.error(`SKYFALL_SMOKE_FAIL timed out after ${timeoutMs} ms`);
  if (stdout.trim()) console.error(stdout.trim());
  if (stderr.trim()) console.error(stderr.trim());
  process.exit(1);
}, timeoutMs);

child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  stdout += chunk;
});
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});
child.once("error", (error) => {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  console.error(`SKYFALL_SMOKE_FAIL could not launch Electron: ${error.message}`);
  process.exit(1);
});
child.once("exit", (code, signal) => {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  const ok = /^SKYFALL_SMOKE_OK\b/m.test(stdout) && code === 0;
  const marker = stdout
    .split(/\r?\n/)
    .find((line) => line.startsWith("SKYFALL_SMOKE_"));
  const noise = stdout
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith("SKYFALL_SMOKE_"))
    .join("\n");
  if (noise) console.log(noise);
  if (stderr.trim()) console.error(stderr.trim());
  if (marker) console.log(marker);
  if (!ok) {
    console.error(`SKYFALL_SMOKE_FAIL exit code=${code ?? "null"} signal=${signal ?? "none"}`);
    process.exit(1);
  }
  process.exit(0);
});
