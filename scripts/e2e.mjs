// End-to-end smoke + visual test for Skyfall using Playwright's Electron driver.
// Runs the real app against an isolated data folder and a local mock AI provider.
// Usage: node scripts/e2e.mjs [--shots <dir>]
import { _electron as electron } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const tmpRoot = process.env.TEMP || process.env.TMP || process.env.TMPDIR || os.tmpdir();
const shotsDir = (() => {
  const i = args.indexOf('--shots');
  if (i >= 0 && args[i + 1]) return path.resolve(args[i + 1]);
  return path.join(tmpRoot, 'skyfall-shots');
})();
fs.mkdirSync(shotsDir, { recursive: true });

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const dataDir = path.join(tmpRoot, 'skyfall-e2e', `run-${stamp}-${process.pid}`);
fs.mkdirSync(dataDir, { recursive: true });
const picturesDir = path.join(dataDir, 'pictures');
fs.mkdirSync(picturesDir, { recursive: true });

const results = [];
function check(name, ok, extra = '') {
  results.push({ name, ok: Boolean(ok), extra });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  — ${extra}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Mock OpenAI-compatible provider ---------------------------------------------------------

const mockLog = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const url = req.url || '';
    if (req.method === 'GET' && /\/models$/.test(url)) {
      return send(200, { object: 'list', data: [{ id: 'skyfall-mock-1' }, { id: 'skyfall-mock-2' }] });
    }
    if (req.method === 'POST' && /\/chat\/completions$/.test(url)) {
      let payload = {};
      try {
        payload = JSON.parse(body);
      } catch {
        /* ignore */
      }
      mockLog.push(payload);
      const msgs = Array.isArray(payload.messages) ? payload.messages : [];
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
      const userText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? '');
      const toolMsgs = msgs.filter((m) => m.role === 'tool');
      const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;

      const reply = (content, toolCalls) => {
        const message = { role: 'assistant', content: content ?? null };
        if (toolCalls && toolCalls.length) {
          message.tool_calls = toolCalls.map((tc, idx) => ({
            id: `call_mock_${mockLog.length}_${idx}`,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
          }));
          return send(200, { id: 'mock', choices: [{ index: 0, message, finish_reason: 'tool_calls' }] });
        }
        return send(200, { id: 'mock', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
      };

      if (!hasTools) return reply('Mock connection OK.');
      if (/MOCK_REPLY_DIRECT/.test(userText)) return reply('Direct reply from the mock model.');
      if (/MOCK_REMEMBER/.test(userText)) {
        if (toolMsgs.length === 0) return reply('', [{ name: 'remember', args: { text: 'Mock favourite colour is teal.' } }]);
        return reply('', [{ name: 'finish', args: { success: true, summary: 'Saved the note to memory.' } }]);
      }
      if (/MOCK_PLAN/.test(userText)) {
        if (toolMsgs.length === 0)
          return reply('', [
            { name: 'update_plan', args: { steps: [{ title: 'Open the page' }, { title: 'Read the form' }, { title: 'Report back' }] } },
          ]);
        return reply('', [{ name: 'finish', args: { success: true, summary: 'Plan finished in mock mode.' } }]);
      }
      if (/MOCK_ASK/.test(userText)) {
        if (toolMsgs.length === 0)
          return reply('', [{ name: 'ask_user', args: { question: 'Which colour should I use?', options: ['Teal', 'Amber'] } }]);
        const m = /answered: "([^"]*)"/.exec(String(toolMsgs[0]?.content ?? ''));
        return reply('', [{ name: 'finish', args: { success: true, summary: `You chose: ${m ? m[1] : 'nothing'}` } }]);
      }
      if (/MOCK_RISKY/.test(userText)) {
        if (toolMsgs.length === 0) return reply('', [{ name: 'type_text', args: { text: 'send the invoice' } }]);
        const denied = /denied|not performed/i.test(String(toolMsgs[0]?.content ?? ''));
        return reply('', [{ name: 'finish', args: { success: true, summary: denied ? 'Risky action denied safely.' : 'Risky action was allowed.' } }]);
      }
      return reply(`Mock reply to: ${userText}`);
    }
    send(404, { error: 'not found' });
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const mockPort = server.address().port;
const baseUrl = `http://127.0.0.1:${mockPort}/v1`;

// ---- Launch -----------------------------------------------------------------------------------

const env = {
  ...process.env,
  SKYFALL_DATA_DIR: dataDir,
  SKYFALL_TEST: '1',
  SKYFALL_PICTURES_DIR: picturesDir,
};
const exeIdx = args.indexOf('--exe');
const packagedExe = exeIdx >= 0 && args[exeIdx + 1] ? path.resolve(args[exeIdx + 1]) : null;
const devElectron =
  process.platform === 'win32'
    ? path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
    : process.platform === 'darwin'
      ? path.join(root, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
      : path.join(root, 'node_modules', 'electron', 'dist', 'electron');
// Headless CI and unprivileged sandboxes cannot use the Chromium SUID sandbox on Linux,
// and CI has no desktop keyring for Electron safeStorage.
const linuxArgs = process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [];
const app = await electron.launch(
  packagedExe
    ? { executablePath: packagedExe, args: [...linuxArgs], cwd: path.dirname(packagedExe), env }
    : { executablePath: devElectron, args: [root, ...linuxArgs], cwd: root, env },
);
const consoleErrors = [];
const attachDiagnostics = (page, label) => {
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`[${label}] ${m.text()}`);
  });
  page.on('pageerror', (e) => consoleErrors.push(`[${label}] pageerror: ${e.message}`));
};

async function findWindow(match, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const w of app.windows()) {
      const url = w.url();
      if (url.includes(match)) return w;
      if (match === 'main.html') {
        const title = await w.title().catch(() => '');
        if (title === 'Skyfall' || title === 'Skyfall Quick Bar') {
          // main window is the one with main.html; title check only helps before load finishes
          if (title === 'Skyfall') return w;
        }
      }
    }
    await sleep(120);
  }
  throw new Error(`Window not found: ${match}`);
}

const win = await findWindow('main.html');
const seen = new Set();
const watch = (w, label) => {
  if (seen.has(w)) return;
  seen.add(w);
  attachDiagnostics(w, label);
};
app.on('window', (w) => {
  if (w !== win) watch(w, (w.url() || 'window').split('/').pop());
});
watch(win, 'main');
win.on('dialog', (d) => d.dismiss().catch(() => {}));
for (const w of app.windows()) {
  if (w !== win) watch(w, w.url().split('/').pop() || 'other');
}
await win.waitForLoadState('domcontentloaded').catch(() => {});
await win.setViewportSize({ width: 1220, height: 820 }).catch(() => {});

const shot = async (page, name) => {
  await sleep(180);
  return page.screenshot({ path: path.join(shotsDir, `${name}.png`) });
};

async function waitFor(fn, timeout = 12000, label = 'condition') {
  const start = Date.now();
  let lastErr = '';
  while (Date.now() - start < timeout) {
    try {
      if (await fn()) return true;
    } catch (e) {
      lastErr = String(e?.message || e);
    }
    await sleep(120);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr}` : ''}`);
}

const bodyText = (page = win) => page.evaluate(() => document.body.innerText);
const waitText = (text, timeout = 15000, page = win) =>
  waitFor(async () => (await bodyText(page)).includes(text), timeout, `text "${text}"`);

async function composeAndSend(prompt) {
  const input = win.locator('#composer-input');
  await input.waitFor({ state: 'visible' });
  await input.click();
  await input.fill(prompt);
  await input.press('Enter');
}

async function gotoPage(page) {
  await win.locator(`.nav-item[data-page="${page}"]`).click();
  await sleep(150);
}

// ---- Main flow ---------------------------------------------------------------------------------

async function main() {
  // ===== Onboarding =====
  await win.locator('.onb').waitFor({ timeout: 15000 });
  await waitText('Skyfall');
  check('onboarding step 1 renders', (await win.locator('.onb-feature').count()) === 3);
  await shot(win, '01-onboarding-welcome');

  await win.locator('[data-action="onb-next"]').click();
  await win.locator('[data-action="onb-pick"][data-preset="custom"]').click();
  await win.locator('[data-field="name"]').fill('Mock Lab');
  await win.locator('[data-field="baseUrl"]').fill(baseUrl);
  // Headless Linux CI has no OS keyring; Skyfall deliberately refuses to persist API keys
  // without real OS encryption, so the keyless loopback mock connection is saved there.
  if (process.platform !== 'linux') await win.locator('[data-field="apiKey"]').fill('sk-mock-key');
  await win.locator('[data-field="model"]').fill('skyfall-mock-1');
  await win.locator('[data-action="conn-fetch"]').click();
  await win.locator('[data-field="model-select"]').waitFor({ timeout: 8000 });
  const modelOptions = await win.locator('[data-field="model-select"] option').allInnerTexts();
  check('model fetch lists mock models', modelOptions.includes('skyfall-mock-2'), modelOptions.join(', '));
  await shot(win, '02-onboarding-ai-form');

  await win.locator('[data-action="conn-save"]').click();
  await win.locator('.onb-connected').waitFor({ timeout: 8000 });
  check('connection saved in onboarding', (await bodyText()).includes('Mock Lab'));
  await shot(win, '03-onboarding-connected');

  await win.locator('[data-action="onb-next"]').click();
  await win.locator('.onb-perms').waitFor();
  await shot(win, '04-onboarding-privacy');

  await win.locator('[data-action="onb-next"]').click();
  await win.locator('.onb-try').waitFor();
  await shot(win, '05-onboarding-ready');

  await win.locator('[data-action="onb-finish"]').click();
  await win.locator('.sidebar').waitFor({ timeout: 10000 });
  await sleep(500);
  check('main shell after onboarding', (await win.locator('.nav-item').count()) === 5);
  await waitFor(() => win.evaluate(() => window.skyfall.invoke('app.status').then((s) => Boolean(s.helperReady)).catch(() => false)), 12000, 'helper ready');
  const nativeInfo = await win.evaluate(() => window.skyfall.invoke('app.info'));
  check(
    'native helper is running',
    nativeInfo.helperReady === true && nativeInfo.packaged === Boolean(packagedExe),
    `version=${nativeInfo.version} packaged=${nativeInfo.packaged} helper=${nativeInfo.helperPath}`,
  );
  await shot(win, '06-home-light');

  // ===== Direct reply =====
  await composeAndSend('MOCK_REPLY_DIRECT');
  await waitText('Direct reply from the mock model.');
  await sleep(300);
  check('direct reply shown as task result', (await bodyText()).includes('Direct reply from the mock model.'));
  await shot(win, '07-home-reply');

  // ===== Memory via remember tool =====
  await composeAndSend('MOCK_REMEMBER');
  await waitText('Saved the note to memory.');
  await gotoPage('memory');
  await waitText('teal');
  check('remember tool stored memory; memory page lists it', (await bodyText()).includes('teal'));
  await shot(win, '08-memory');

  // ===== Plan =====
  await gotoPage('home');
  await composeAndSend('MOCK_PLAN');
  await waitText('Plan finished in mock mode.');
  await waitText('Open the page');
  check('plan steps visible in task card', (await bodyText()).includes('Read the form'));
  await shot(win, '09-home-plan');

  // ===== ask_user question dialog =====
  await composeAndSend('MOCK_ASK');
  const confirmWin = await findWindow('confirm.html');
  await confirmWin.locator('.dlg-question').waitFor({ timeout: 10000 });
  check('ask_user opens question dialog with options', (await confirmWin.locator('.q-option').count()) === 2);
  await shot(confirmWin, '10-confirm-question');
  await confirmWin.locator('.q-option').first().click();
  await waitText('You chose: Teal');
  check('question answer reaches the model and finishes task', (await bodyText()).includes('You chose: Teal'));
  await shot(win, '11-home-answered');

  // ===== Risky action confirmation =====
  await win.locator('[data-action="mode"][data-mode="drive"]').click();
  await sleep(250);
  await composeAndSend('MOCK_RISKY');
  await confirmWin.locator('.dlg-confirm').waitFor({ timeout: 10000 });
  const denyFocused = await confirmWin.evaluate(() => document.activeElement?.getAttribute('data-resp') === 'deny');
  check('approval dialog defaults focus to Deny', denyFocused);
  await shot(confirmWin, '12-confirm-approval');
  await confirmWin.locator('[data-resp="deny"]').click();
  await waitText('Risky action denied safely.');
  check('denied risky action continues and finishes', (await bodyText()).includes('Risky action denied safely.'));
  await shot(win, '13-home-denied');
  // A second risky task: Escape denies too.
  await composeAndSend('MOCK_RISKY');
  await confirmWin.locator('.dlg-confirm').waitFor({ timeout: 10000 });
  await confirmWin.keyboard.press('Escape');
  await win.waitForFunction(() => document.body.innerText.includes('Risky action denied safely.'), null, { timeout: 10000 });
  check('Escape denies the approval dialog', true);
  // Back to dry-run mode.
  await win.locator('[data-action="mode"][data-mode="dry-run"]').click();
  await sleep(200);

  // ===== Local commands (no AI) =====
  const callsBefore = mockLog.length;
  await composeAndSend('screenshot');
  await waitFor(() => fs.readdirSync(picturesDir).some((f) => /\.png$/i.test(f)), 12000, 'screenshot file');
  check('local "screenshot" command saves a PNG without calling AI', mockLog.length === callsBefore, fs.readdirSync(picturesDir).join(', '));
  await sleep(400);
  await shot(win, '14-home-local-screenshot');

  // ===== Voice guard: no consent yet =====
  await win.locator('[data-action="mic"]').click();
  await sleep(500);
  check('mic without consent shows a message and does not start listening', (await win.locator('.toast').count()) > 0 || (await bodyText()).includes('izin') || (await bodyText()).includes('consent'));
  await shot(win, '15-home-mic-guard');

  // ===== Quick bar =====
  await win.evaluate(() => window.skyfall.invoke('bar.toggle'));
  const barWin = await findWindow('bar.html');
  await barWin.waitForLoadState('domcontentloaded').catch(() => {});
  await barWin.locator('#bar-input').waitFor({ timeout: 8000 });
  await sleep(600);
  await shot(barWin, '16-bar-light');
  await barWin.locator('#bar-input').fill('MOCK_REPLY_DIRECT');
  await barWin.locator('#bar-input').press('Enter');
  await sleep(600);
  check('quick bar hides after sending', !(await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.getTitle() === 'Skyfall Quick Bar');
    return w ? w.isVisible() : false;
  })));
  await win.evaluate(() => window.skyfall.invoke('bar.toggle'));
  await sleep(500);
  await win.evaluate(() => window.skyfall.invoke('bar.toggle'));
  await sleep(400);
  check('quick bar toggles closed', !(await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.getTitle() === 'Skyfall Quick Bar');
    return w ? w.isVisible() : false;
  })));

  // ===== Activity, Routines, Memory, Settings =====
  await gotoPage('activity');
  await sleep(300);
  await shot(win, '17-activity');

  await gotoPage('routines');
  await win.locator('[data-action="routine-new"]').first().click();
  await win.locator('.modal').waitFor();
  await shot(win, '18-routine-modal');
  await win.locator('.modal [data-routine="name"]').fill('Morning check');
  await win.locator('.modal [data-routine="prompt"]').fill('MOCK_REPLY_DIRECT morning');
  await win.locator('[data-action="routine-save"]').click();
  await waitText('Morning check');
  check('routine saved and listed', (await bodyText()).includes('Morning check'));
  await win.locator('[data-action="routine-run"]').first().click();
  await waitText('Direct reply from the mock model.');
  check('routine runs as a task', true);
  await gotoPage('routines');
  await sleep(300);
  await shot(win, '19-routines');
  await win.locator('[data-action="routine-delete"]').first().click();
  await win.locator('.modal [data-action="confirm-yes"]').waitFor();
  await shot(win, '20-routine-delete-confirm');
  await win.locator('.modal [data-action="confirm-yes"]').click();
  await sleep(500);
  check('routine delete confirm removes it', !(await bodyText()).includes('Morning check'));

  await gotoPage('settings');
  await win.locator('.tabs').waitFor();
  await sleep(250);
  await shot(win, '21-settings-ai');
  for (const tab of ['behaviour', 'voice', 'privacy', 'look', 'about']) {
    await win.locator(`[data-action="settings-tab"][data-tab="${tab}"]`).click();
    await sleep(350);
    await shot(win, `22-settings-${tab}`);
  }

  // Language switch, dark theme, accent.
  await win.locator('[data-action="settings-tab"][data-tab="look"]').click();
  await win.locator('[data-action="set-theme"][data-value="dark"]').click();
  await sleep(500);
  await shot(win, '23-settings-look-dark');
  await win.locator('[data-action="set-accent"][data-value="aqua"]').click();
  await sleep(400);
  await gotoPage('home');
  await sleep(500);
  await shot(win, '24-home-dark-aqua');
  const darkTheme = await win.evaluate(() => document.documentElement.dataset.theme);
  check('dark theme applies to document', darkTheme === 'dark', darkTheme);

  await gotoPage('settings');
  await win.locator('[data-action="settings-tab"][data-tab="look"]').click();
  await win.locator('[data-action="set-lang"][data-value="en"]').click();
  await sleep(400);
  await gotoPage('home');
  await sleep(500);
  await shot(win, '25-home-dark-en');
  check('English switch updates UI text', (await bodyText()).includes('Home'));

  // Restore Turkish, light, azure.
  await gotoPage('settings');
  await win.locator('[data-action="settings-tab"][data-tab="look"]').click();
  await win.locator('[data-action="set-lang"][data-value="tr"]').click();
  await sleep(300);
  await win.locator('[data-action="set-theme"][data-value="light"]').click();
  await sleep(300);
  await win.locator('[data-action="set-accent"][data-value="azure"]').click();
  await sleep(300);

  // ===== Commands modal =====
  await gotoPage('home');
  await win.locator('[data-action="open-commands"]').click();
  await win.locator('.modal .cmd-chip').first().waitFor();
  await shot(win, '26-commands-modal');
  await win.keyboard.press('Escape');
  await sleep(250);

  // ===== Window picker =====
  await win.locator('[data-action="pick-window"]').click();
  await win.locator('.modal').waitFor();
  await sleep(1200);
  await shot(win, '27-window-picker');
  await win.keyboard.press('Escape');
  await sleep(250);

  // ===== Overlay window sanity =====
  const overlayWin = await findWindow('overlay.html');
  const overlayState = await overlayWin.evaluate(() => window.skyfall.invoke('overlay.state').catch(() => null));
  check('overlay page loads and answers overlay.state', overlayState !== undefined && overlayState !== null, JSON.stringify(overlayState)?.slice(0, 120));

  // ===== Diagnostics =====
  const realErrors = consoleErrors.filter((l) => !/Autofill|DevTools|Failed to load resource/i.test(l));
  check('no renderer console errors during the run', realErrors.length === 0, realErrors.slice(0, 3).join(' | ').slice(0, 400));

  await shot(win, '28-home-final');
}

try {
  await main();
} catch (e) {
  console.error('E2E error:', e);
  results.push({ name: 'unexpected error', ok: false, extra: String(e?.message || e).slice(0, 300) });
  await shot(win, '99-error-state').catch(() => {});
  try {
    const pageText = (await win.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').trim();
    console.log('Visible page text at failure:', pageText.slice(0, 1200));
  } catch {}
} finally {
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed. Screenshots: ${shotsDir}`);
  console.log(`Data dir: ${dataDir}`);
  if (consoleErrors.length) {
    console.log('Console errors:');
    for (const l of consoleErrors.slice(0, 15)) console.log('  ' + l);
  }
  await app.close().catch(() => {});
  server.close();
  if (failed > 0) process.exitCode = 1;
}
