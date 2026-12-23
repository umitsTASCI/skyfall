import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(root, "src", "desktop", "renderer");
const outDir = join(root, "dist", "desktop", "renderer");
const assets = ["index.html", "styles.css"];

await mkdir(outDir, { recursive: true });
await Promise.all(assets.map((name) => copyFile(join(srcDir, name), join(outDir, name))));
