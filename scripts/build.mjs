// Builds main, preload, all renderer bundles, CSS and static HTML into dist/.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'src');
const dist = path.join(root, 'dist');
const args = new Set(process.argv.slice(2));
const dev = args.has('--dev');

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, 'main'), { recursive: true });
fs.mkdirSync(path.join(dist, 'preload'), { recursive: true });
fs.mkdirSync(path.join(dist, 'renderer'), { recursive: true });

const common = {
  bundle: true,
  logLevel: 'info',
  sourcemap: dev ? 'inline' : false,
  minify: !dev,
  legalComments: 'none',
};

await build({
  ...common,
  entryPoints: [path.join(src, 'main', 'index.ts')],
  outfile: path.join(dist, 'main', 'index.js'),
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
});

await build({
  ...common,
  entryPoints: [path.join(src, 'preload', 'index.ts')],
  outfile: path.join(dist, 'preload', 'index.cjs'),
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
});

const pages = ['main', 'overlay', 'confirm', 'bar', 'voice'];
for (const page of pages) {
  const entry = path.join(src, 'renderer', `${page}.ts`);
  if (fs.existsSync(entry)) {
    await build({
      ...common,
      entryPoints: [entry],
      outfile: path.join(dist, 'renderer', `${page}.js`),
      platform: 'browser',
      format: 'iife',
      target: 'chrome128',
    });
  }
  const css = path.join(src, 'renderer', `${page}.css`);
  if (fs.existsSync(css)) {
    await build({
      ...common,
      entryPoints: [css],
      outfile: path.join(dist, 'renderer', `${page}.css`),
      platform: 'browser',
    });
  }
  const html = path.join(src, 'renderer', `${page}.html`);
  if (fs.existsSync(html)) fs.copyFileSync(html, path.join(dist, 'renderer', `${page}.html`));
}

// Local brand assets used by the renderers (safe to ship; user's own logo).
fs.mkdirSync(path.join(dist, 'renderer', 'assets'), { recursive: true });
for (const file of ['logo.svg', 'tray.png', 'tray@2x.png', 'skyfall.ico', 'icon.png']) {
  const from = path.join(root, 'assets', file);
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dist, 'renderer', 'assets', file));
}

const size = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, e) => {
    const p = path.join(dir, e.name);
    return sum + (e.isDirectory() ? size(p) : fs.statSync(p).size);
  }, 0);
console.log(`Built ${pages.length} renderer pages into dist/ (${(size(dist) / 1024).toFixed(1)} KB)`);
