import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const copies = [
  ["src/desktop/renderer/index.html", "dist/desktop/renderer/index.html"],
  ["src/desktop/renderer/styles.css", "dist/desktop/renderer/styles.css"],
  ["src/desktop/renderer/panel.html", "dist/desktop/renderer/panel.html"],
  ["src/desktop/renderer/panel.css", "dist/desktop/renderer/panel.css"],
  ["src/desktop/renderer/overlay.html", "dist/desktop/renderer/overlay.html"],
  ["src/desktop/renderer/overlay.css", "dist/desktop/renderer/overlay.css"],
  ["src/desktop/assets/tray.png", "dist/desktop/assets/tray.png"],
  ["src/desktop/assets/tray@2x.png", "dist/desktop/assets/tray@2x.png"],
  ["src/desktop/assets/skyfall.ico", "dist/desktop/assets/skyfall.ico"],
  ["src/vision/ocr-bridge.ps1", "dist/vision/ocr-bridge.ps1"],
  ["src/voice/tts-bridge.ps1", "dist/voice/tts-bridge.ps1"],
  ["src/voice/stt-bridge.ps1", "dist/voice/stt-bridge.ps1"],
];

for (const [from, to] of copies) {
  const target = join(root, to);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(join(root, from), target);
}
