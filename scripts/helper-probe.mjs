// Quick manual probe for the Skyfall helper (NDJSON over stdio).
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exe = path.join(root, 'helper', 'publish', 'Skyfall.Helper.exe');
const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
const rl = createInterface({ input: child.stdout });
let nextId = 1;
const pending = new Map();
const events = [];
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { console.log('NONJSON', line); return; }
  if (msg.event) { events.push(msg); console.log('EVENT', msg.event, JSON.stringify(msg.data)); return; }
  const p = pending.get(msg.id);
  if (p) { pending.delete(msg.id); msg.ok ? p.resolve(msg) : p.reject(Object.assign(new Error(msg.error), { code: msg.code })); }
});
child.stderr.on('data', (d) => process.stderr.write('[helper-err] ' + d));
child.on('exit', (c) => console.log('helper exited', c));

function call(cmd, args = {}, timeoutMs = 20000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${cmd}`)); }, timeoutMs);
    pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    child.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n');
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mode = process.argv[2] || 'basic';
try {
  if (mode === 'basic') {
    const info = await call('info');
    console.log('info:', JSON.stringify({ os: info.os, user: info.user, screens: info.screens, virtualScreen: info.virtualScreen }));
    const wins = await call('list_windows');
    console.log('windows:', wins.windows.length, wins.windows.slice(0, 8).map((w) => `${w.process}: ${w.title.slice(0, 40)}`));
    const fg = await call('foreground');
    console.log('foreground:', JSON.stringify(fg.window && { title: fg.window.title, process: fg.window.process, bounds: fg.window.bounds }));
    const scan = await call('uia_scan', {});
    console.log('scan:', scan.snapshot.title, scan.snapshot.process, 'elements:', scan.snapshot.elements.length, 'texts:', scan.snapshot.texts.length, 'truncated:', scan.snapshot.truncated, 'ms:', scan.snapshot.scanMs);
    console.log('first elements:', scan.snapshot.elements.slice(0, 12).map((e) => `${e.id} ${e.role} "${e.name.slice(0, 30)}" ${JSON.stringify(e.bounds)} [${e.patterns.join(',')}]`));
    const shot = await call('screenshot', { maxWidth: 1280 });
    console.log('screenshot:', shot.mime, shot.width, shot.height, 'b64len:', shot.base64.length, 'region:', JSON.stringify(shot.region));
    const voices = await call('voices');
    console.log('voices:', voices.voices.slice(0, 4));
  }
} catch (e) {
  console.error('FAILED', e.code || '', e.message);
} finally {
  try { await call('quit'); } catch {}
  child.kill();
}
