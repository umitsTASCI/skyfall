// Unit tests for the pure shared modules: local commands, safety gate, presets, app allowlist, updater and i18n.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeKeyCombo, parseLocalCommand, commandExamples } from '../src/shared/commands.ts';
import { evaluateToolGate, isRiskyText, isRiskyKeyCombo, elementAtPoint, describeAction, truncate } from '../src/shared/safety.ts';
import { PROVIDER_PRESETS, presetById, isLocalUrl } from '../src/shared/presets.ts';
import { resolveOpenTarget, normalizeOpenText, appDisplayList } from '../src/shared/apps.ts';
import { compareSemver, checkForUpdate } from '../src/main/updater.ts';
import { TOOL_SPECS, TOOL_LABELS } from '../src/shared/tools.ts';
import { translate, dictKeys } from '../src/shared/i18n.ts';
import { MODES, type Mode, type UiElement } from '../src/shared/types.ts';

// ---- Local commands -------------------------------------------------------------------------

test('stop-like phrases in English and Turkish', () => {
  for (const phrase of ['stop', 'Stop!', 'stop now', 'cancel', 'dur', 'DURDUR!', 'iptal et', 'Hey Skyfall, stop please', 'skyfall, dur.']) {
    assert.deepEqual(parseLocalCommand(phrase), { kind: 'stop' }, phrase);
  }
});

test('numbers, help and screenshot commands', () => {
  assert.deepEqual(parseLocalCommand('show numbers'), { kind: 'show_numbers' });
  assert.deepEqual(parseLocalCommand('numaraları göster'), { kind: 'show_numbers' });
  assert.deepEqual(parseLocalCommand('hide numbers'), { kind: 'hide_numbers' });
  assert.deepEqual(parseLocalCommand('Numaraları gizle.'), { kind: 'hide_numbers' });
  assert.deepEqual(parseLocalCommand('help'), { kind: 'help' });
  assert.deepEqual(parseLocalCommand('yardım'), { kind: 'help' });
  assert.deepEqual(parseLocalCommand('take a screenshot'), { kind: 'screenshot' });
  assert.deepEqual(parseLocalCommand('ekran görüntüsü al'), { kind: 'screenshot' });
});

test('typing commands preserve the typed text and strip a polite suffix', () => {
  assert.deepEqual(parseLocalCommand('type Hello world'), { kind: 'type', text: 'Hello world' });
  assert.deepEqual(parseLocalCommand('yaz: Merhaba dünya'), { kind: 'type', text: 'Merhaba dünya' });
  assert.deepEqual(parseLocalCommand('yaz Merhaba dünya lütfen'), { kind: 'type', text: 'Merhaba dünya' });
  assert.deepEqual(parseLocalCommand('Skyfall, type: a, b, c'), { kind: 'type', text: 'a, b, c' });
  assert.equal(parseLocalCommand('type'), null);
  assert.equal(parseLocalCommand('types something else'), null);
});

test('key combinations are normalized and invalid ones rejected', () => {
  assert.equal(normalizeKeyCombo('Ctrl + Shift + S'), 'ctrl+shift+s');
  assert.equal(normalizeKeyCombo('press'), null);
  assert.equal(normalizeKeyCombo('ctrl shift s'), 'ctrl+shift+s');
  assert.equal(normalizeKeyCombo('page up'), 'pageup');
  assert.equal(normalizeKeyCombo('Page Down'), 'pagedown');
  assert.equal(normalizeKeyCombo('win+r'), 'win+r');
  assert.equal(normalizeKeyCombo('ctrl+ctrl+a'), 'ctrl+a');
  assert.equal(normalizeKeyCombo('f12'), 'f12');
  assert.equal(normalizeKeyCombo('ctrl+shift'), null);
  assert.equal(normalizeKeyCombo('a+ctrl'), null);
  assert.equal(normalizeKeyCombo('ctrl+a+b'), null);
  assert.equal(normalizeKeyCombo('ctrl++'), null);
  assert.equal(normalizeKeyCombo(''), null);
  assert.deepEqual(parseLocalCommand('press ctrl+shift+s'), { kind: 'press', keys: 'ctrl+shift+s' });
  assert.deepEqual(parseLocalCommand('bas Ctrl + S'), { kind: 'press', keys: 'ctrl+s' });
  assert.equal(parseLocalCommand('press not-a-key'), null);
});

test('numbered clicks in English and Turkish', () => {
  assert.deepEqual(parseLocalCommand('click 3'), { kind: 'click_number', num: 3, count: 1, button: 'left' });
  assert.deepEqual(parseLocalCommand('double-click 2'), { kind: 'click_number', num: 2, count: 2, button: 'left' });
  assert.deepEqual(parseLocalCommand('right click 5'), { kind: 'click_number', num: 5, count: 1, button: 'right' });
  assert.deepEqual(parseLocalCommand("3'e tıkla"), { kind: 'click_number', num: 3, count: 1, button: 'left' });
  assert.deepEqual(parseLocalCommand("4'e çift tıkla"), { kind: 'click_number', num: 4, count: 2, button: 'left' });
  assert.deepEqual(parseLocalCommand("7'ye sağ tıkla"), { kind: 'click_number', num: 7, count: 1, button: 'right' });
  assert.deepEqual(parseLocalCommand('12 tıkla'), { kind: 'click_number', num: 12, count: 1, button: 'left' });
  assert.equal(parseLocalCommand('click 0'), null);
  assert.equal(parseLocalCommand('click 1234'), null);
});

test('scrolling accepts both languages and clamps the amount', () => {
  assert.deepEqual(parseLocalCommand('scroll'), { kind: 'scroll', direction: 'down', amount: 3 });
  assert.deepEqual(parseLocalCommand('scroll up 5'), { kind: 'scroll', direction: 'up', amount: 5 });
  assert.deepEqual(parseLocalCommand('scroll right by 2 clicks'), { kind: 'scroll', direction: 'right', amount: 2 });
  assert.deepEqual(parseLocalCommand('aşağı kaydır 5'), { kind: 'scroll', direction: 'down', amount: 5 });
  assert.deepEqual(parseLocalCommand('yukarı kaydır'), { kind: 'scroll', direction: 'up', amount: 3 });
  assert.deepEqual(parseLocalCommand('sağa kaydır 2'), { kind: 'scroll', direction: 'right', amount: 2 });
  assert.deepEqual(parseLocalCommand('sola kaydır 99'), { kind: 'scroll', direction: 'left', amount: 30 });
  assert.deepEqual(parseLocalCommand('kaydır aşağı 4'), { kind: 'scroll', direction: 'down', amount: 4 });
  assert.equal(parseLocalCommand('scroll sideways'), null);
});

test('open commands cover apps, URLs and Turkish verb', () => {
  assert.deepEqual(parseLocalCommand('open notepad'), {
    kind: 'open',
    target: { kind: 'app', app: 'notepad', file: 'notepad.exe', args: [], label: 'Notepad' },
  });
  assert.deepEqual(parseLocalCommand('aç not defteri'), {
    kind: 'open',
    target: { kind: 'app', app: 'notepad', file: 'notepad.exe', args: [], label: 'Notepad' },
  });
  assert.deepEqual(parseLocalCommand('Skyfall, aç youtube.com'), {
    kind: 'open',
    target: { kind: 'url', url: 'https://youtube.com', label: 'youtube.com' },
  });
  const target = resolveOpenTarget('https://example.com/path?q=1');
  assert.deepEqual(target, { kind: 'url', url: 'https://example.com/path?q=1', label: 'example.com' });
  assert.deepEqual(parseLocalCommand('aç indirilenler'), {
    kind: 'open',
    target: { kind: 'app', app: 'downloads', file: 'explorer.exe', args: ['shell:Downloads'], label: 'Downloads' },
  });
});

test('non-commands and greetings alone are left for the AI', () => {
  for (const text of ['', '   ', 'skyfall', 'Hey Skyfall!', 'hello there', 'open something unknown', 'click the blue button', 'stop the music please now']) {
    assert.equal(parseLocalCommand(text), null, text);
  }
});

test('command examples are non-empty in both languages', () => {
  for (const lang of ['en', 'tr'] as const) {
    const groups = commandExamples(lang);
    assert.ok(groups.length >= 3);
    for (const g of groups) {
      assert.ok(g.items.length > 0);
      for (const item of g.items) {
        // Every advertised example must parse as a local command (URLs/apps resolve).
        assert.ok(parseLocalCommand(item), `${lang}: ${item}`);
      }
    }
  }
});

// ---- App allowlist --------------------------------------------------------------------------

test('open targets: allowlist, URL rules and blocked hosts', () => {
  assert.equal(resolveOpenTarget('not defteri')?.kind, 'app');
  assert.equal(resolveOpenTarget('  Calculator. ')?.kind, 'app');
  assert.equal(resolveOpenTarget('w.youtube.com/watch?v=1')?.kind, 'url');
  assert.equal(resolveOpenTarget('http://example.com')?.kind, 'url');
  for (const bad of ['', 'file:///C:/Windows/System32/cmd.exe', 'javascript:alert(1)', 'cmd.exe /c calc', 'C:\\Windows\\System32\\calc.exe', 'localhost', 'http://localhost:3000', 'http://127.0.0.1', 'http://[::1]/', 'ftp://example.com', 'not-a-real-app']) {
    assert.equal(resolveOpenTarget(bad), null, bad);
  }
  assert.equal(normalizeOpenText('  "notepad".  '), 'notepad');
  assert.ok(appDisplayList().some((a) => a.app === 'notepad'));
});

// ---- Safety gate ----------------------------------------------------------------------------

const el = (over: Partial<UiElement> & { id: string }): UiElement => ({
  num: 1,
  role: 'Button',
  name: 'OK',
  bounds: { x: 0, y: 0, width: 100, height: 40 },
  enabled: true,
  focused: false,
  password: false,
  patterns: ['invoke'],
  ...over,
});

const elements: UiElement[] = [
  el({ id: 'n1', num: 1, role: 'Button', name: 'Save', bounds: { x: 10, y: 10, width: 100, height: 40 } }),
  el({ id: 'n2', num: 2, role: 'Button', name: 'Delete account', bounds: { x: 200, y: 10, width: 120, height: 40 } }),
  el({ id: 'n3', num: 3, role: 'Edit', name: 'Password', password: true, bounds: { x: 10, y: 80, width: 120, height: 30 } }),
  el({ id: 'n4', num: 4, role: 'Button', name: 'Submit invoice', bounds: { x: 50, y: 20, width: 40, height: 20 } }),
];

const ctx = (mode: Mode, approvals: 'risky' | 'all' = 'risky') => ({ mode, approvals, screenshotVision: false });
const gate = (name: string, args: Record<string, unknown>, mode: Mode, extra: Partial<{ approvals: 'risky' | 'all'; boundWindow: { title?: string } | null }> = {}) =>
  evaluateToolGate({ name, args }, ctx(mode, extra.approvals ?? 'risky'), elements, { boundWindow: extra.boundWindow ?? null });

test('risk heuristics for text and key combos', () => {
  assert.ok(isRiskyText('Delete account'));
  assert.ok(isRiskyText('Siparişi gönder'));
  assert.ok(isRiskyText('Parolamı kaydet'));
  assert.ok(!isRiskyText('Hello world'));
  assert.ok(!isRiskyText(undefined));
  for (const combo of ['alt+f4', 'Alt+F4', 'win+r', 'ctrl+shift+delete', 'shift+delete', 'enter', 'ctrl+enter', 'f5', 'ctrl+r', 'ctrl+w']) {
    assert.ok(isRiskyKeyCombo(combo), combo);
  }
  for (const combo of ['ctrl+s', 'ctrl+c', 'ctrl+v', 'a', 'shift+a', 'alt+tab', 'ctrl+shift+s']) {
    assert.ok(!isRiskyKeyCombo(combo), combo);
  }
});

test('read-only tools are allowed everywhere; acting tools are blocked in dry-run and guide', () => {
  for (const mode of MODES) {
    for (const [name, args] of [['look', {}], ['update_plan', { steps: ['a'] }], ['annotate', {}], ['wait', { ms: 500 }], ['ask_user', { question: 'Which?' }], ['finish', { success: true }], ['remember', { text: 'Likes tea' }]] as const) {
      assert.deepEqual(gate(name, args as Record<string, unknown>, mode), { action: 'allow' }, `${name} in ${mode}`);
    }
  }
  for (const mode of ['dry-run', 'guide'] as const) {
    for (const [name, args] of [['click', { element: 'n1' }], ['type_text', { text: 'hi', element: 'n1' }], ['press_keys', { keys: 'ctrl+s' }], ['open', { target: 'notepad' }], ['scroll', {}]] as const) {
      const decision = gate(name, args as Record<string, unknown>, mode);
      assert.equal(decision.action, 'block', `${name} in ${mode}`);
    }
  }
});

test('background mode needs a bound window and element ids', () => {
  const click = { element: 'n1' };
  assert.equal(gate('click', click, 'background').action, 'block');
  assert.equal(gate('click', click, 'background', { boundWindow: { title: 'Notepad' } }).action, 'allow');
  assert.equal(gate('click', { x: 20, y: 20 }, 'background', { boundWindow: { title: 'Notepad' } }).action, 'block');
  assert.equal(gate('type_text', { text: 'hello' }, 'background', { boundWindow: { title: 'Notepad' } }).action, 'block');
  assert.equal(gate('type_text', { text: 'hello', element: 'n1' }, 'background', { boundWindow: { title: 'Notepad' } }).action, 'allow');
  assert.equal(gate('scroll', {}, 'background', { boundWindow: { title: 'Notepad' } }).action, 'allow');
  for (const name of ['open', 'press_keys', 'drag', 'hover']) {
    assert.equal(gate(name, { target: 'notepad', keys: 'a', from: { x: 1, y: 1 }, to: { x: 2, y: 2 } }, 'background', { boundWindow: { title: 'Notepad' } }).action, 'block', name);
  }
});

test('secure fields always ask, even in live mode with risky-only approvals', () => {
  for (const mode of ['background', 'drive', 'live'] as const) {
    const decision = gate('type_text', { text: 'hunter2', element: 'n3' }, mode, { approvals: 'risky', boundWindow: { title: 'Login' } });
    assert.equal(decision.action, 'confirm', mode);
    if (decision.action === 'confirm') assert.equal(decision.risk, 'secure');
  }
  assert.equal(gate('type_text', { text: 'hunter2', element: 'n3' }, 'dry-run').action, 'block');
});

test('risky labels and texts ask in drive; harmless actions pass with risky-only approvals', () => {
  const del = gate('click', { element: 'n2' }, 'drive');
  assert.equal(del.action, 'confirm');
  if (del.action === 'confirm') assert.equal(del.risk, 'risky');
  assert.ok(describeAction('click', { element: 'n2' }, elements).includes('Delete account'));

  const typed = gate('type_text', { text: 'send the invoice', element: 'n1' }, 'drive');
  assert.equal(typed.action, 'confirm');

  assert.equal(gate('type_text', { text: 'hello world', element: 'n1' }, 'drive').action, 'allow');
  assert.equal(gate('click', { element: 'n1' }, 'drive').action, 'allow');
  assert.equal(gate('press_keys', { keys: 'ctrl+s' }, 'drive').action, 'allow');
  assert.equal(gate('press_keys', { keys: 'alt+f4' }, 'drive').action, 'confirm');
  assert.equal(gate('scroll', { direction: 'down' }, 'drive').action, 'allow');
});

test('coordinate clicks resolve the smallest element under the point', () => {
  // (60, 30) hits both n1 (Save) and the smaller n4 (Submit invoice); the smaller one wins.
  const hit = elementAtPoint(elements, 60, 30);
  assert.equal(hit?.id, 'n4');
  assert.equal(elementAtPoint(elements, 500, 500), null);
  const decision = gate('click', { x: 60, y: 30 }, 'drive');
  assert.equal(decision.action, 'confirm', 'Submit invoice is risky');
  const safe = gate('click', { x: 20, y: 40 }, 'drive');
  assert.equal(safe.action, 'allow', 'only Save is under this point');
});

test('approvals "all" asks before every mutating action; live mode skips step approvals', () => {
  for (const [name, args] of [['click', { element: 'n1' }], ['type_text', { text: 'hello', element: 'n1' }], ['press_keys', { keys: 'ctrl+s' }], ['scroll', {}], ['hover', { x: 1, y: 1 }], ['open', { target: 'notepad' }]] as const) {
    const d = gate(name, args as Record<string, unknown>, 'drive', { approvals: 'all' });
    assert.equal(d.action, 'confirm', name);
    if (d.action === 'confirm') assert.equal(d.risk, 'all');
  }
  // Live mode is drive without per-step approvals, but still blocks nothing and never types secrets silently.
  assert.equal(gate('click', { element: 'n2' }, 'live', { approvals: 'all' }).action, 'allow');
  assert.equal(gate('type_text', { text: 'send it', element: 'n1' }, 'live', { approvals: 'all' }).action, 'allow');
});

test('truncate helper keeps limits', () => {
  assert.equal(truncate('hello', 10), 'hello');
  assert.equal(truncate('hello world', 6), 'hello…');
});

// ---- Presets --------------------------------------------------------------------------------

test('provider presets are well formed', () => {
  assert.ok(PROVIDER_PRESETS.length >= 15);
  const ids = new Set<string>();
  for (const p of PROVIDER_PRESETS) {
    assert.ok(!ids.has(p.id), `duplicate preset ${p.id}`);
    ids.add(p.id);
    assert.ok(['openai', 'anthropic', 'gemini'].includes(p.kind), p.id);
    assert.ok(p.name.length > 0, p.id);
    if (p.id !== 'custom') {
      assert.match(p.baseUrl, /^https?:\/\//, p.id);
      assert.equal(isLocalUrl(p.baseUrl), p.local, `${p.id} local flag matches URL`);
      assert.equal(Boolean(p.needsKey), !p.local, `${p.id} local presets need no key`);
    }
  }
  assert.equal(presetById('openai')?.baseUrl, 'https://api.openai.com/v1');
  assert.equal(presetById('nope'), undefined);
  assert.equal(presetById('custom')?.needsKey, false);
});

test('isLocalUrl only trusts loopback hosts', () => {
  for (const u of ['http://localhost:11434/v1', 'http://127.0.0.1:1234/v1', 'http://[::1]:8080', 'http://0.0.0.0:8000', 'http://box.localhost:11434/v1']) {
    assert.ok(isLocalUrl(u), u);
  }
  for (const u of ['https://api.openai.com/v1', 'http://192.168.1.20:11434/v1', 'http://localhost.evil.com/v1', 'not a url', '']) {
    assert.ok(!isLocalUrl(u), u);
  }
});

// ---- Updater --------------------------------------------------------------------------------

test('semver comparison', () => {
  assert.equal(compareSemver('2.0.0', '1.1.1'), 1);
  assert.equal(compareSemver('v2.0.0', '2.0.0'), 0);
  assert.equal(compareSemver('2.0.1', '2.0.0'), 1);
  assert.equal(compareSemver('1.9.9', '1.10.0'), -1);
  assert.equal(compareSemver('1.2', '1.2.0'), 0);
  assert.equal(compareSemver('2.0.0-beta.1', '2.0.0'), 0);
  assert.equal(compareSemver('junk', '0.0.1'), -1);
});

test('checkForUpdate interprets GitHub releases without downloading anything', async () => {
  const realFetch = globalThis.fetch;
  try {
    let requested = '';
    globalThis.fetch = (async (url: string | URL | Request) => {
      requested = String(url);
      return new Response(JSON.stringify({ tag_name: 'v2.1.0', html_url: 'https://github.com/umitsTASCI/skyfall/releases/tag/v2.1.0', body: 'Notes' }), { status: 200 });
    }) as typeof fetch;
    const info = await checkForUpdate('2.0.0');
    assert.ok(requested.includes('/repos/umitsTASCI/skyfall/releases/latest'));
    assert.deepEqual(info, { available: true, current: '2.0.0', latest: '2.1.0', url: 'https://github.com/umitsTASCI/skyfall/releases/tag/v2.1.0', notes: 'Notes' });

    globalThis.fetch = (async () => new Response(JSON.stringify({ tag_name: 'v2.0.0' }), { status: 200 })) as typeof fetch;
    const same = await checkForUpdate('2.0.0');
    assert.equal(same?.available, false);
    assert.equal(same?.url, 'https://github.com/umitsTASCI/skyfall/releases/latest');

    globalThis.fetch = (async () => new Response(JSON.stringify({ tag_name: 'v9.0.0', draft: true }), { status: 200 })) as typeof fetch;
    assert.equal(await checkForUpdate('2.0.0'), null);

    globalThis.fetch = (async () => new Response('no', { status: 403 })) as typeof fetch;
    assert.equal(await checkForUpdate('2.0.0'), null);

    globalThis.fetch = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    assert.equal(await checkForUpdate('2.0.0', 200), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---- Tool schema & i18n consistency ---------------------------------------------------------

test('tool specs are unique, documented and labelled', () => {
  const names = TOOL_SPECS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const expected of ['look', 'update_plan', 'annotate', 'click', 'type_text', 'press_keys', 'scroll', 'drag', 'hover', 'open', 'wait', 'ask_user', 'remember', 'finish']) {
    assert.ok(names.includes(expected), expected);
  }
  for (const t of TOOL_SPECS) {
    assert.ok(t.description.length > 20, t.name);
    assert.equal(t.parameters.type, 'object', t.name);
    assert.ok(TOOL_LABELS[t.name], `label for ${t.name}`);
  }
});

test('English and Turkish dictionaries have identical keys and placeholders', () => {
  const en = dictKeys('en').sort();
  const tr = dictKeys('tr').sort();
  assert.deepEqual(tr, en, 'key sets must match');
  const placeholders = (s: string) => [...s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
  for (const key of en) {
    const a = translate('en', key);
    const b = translate('tr', key);
    assert.ok(a.length > 0, `empty en ${key}`);
    assert.ok(b.length > 0, `empty tr ${key}`);
    assert.deepEqual(placeholders(b), placeholders(a), `placeholder mismatch for ${key}`);
  }
  assert.equal(translate('tr', 'nonexistent.key'), 'nonexistent.key');
});
