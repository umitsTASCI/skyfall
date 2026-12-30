// Local, deterministic commands that run without any AI provider.
// A whole sentence must match; anything else goes to the agent untouched.

import { resolveOpenTarget, type OpenTarget } from './apps.ts';

export type ScrollDirection = 'up' | 'down' | 'left' | 'right';

export type LocalCommand =
  | { kind: 'stop' }
  | { kind: 'show_numbers' }
  | { kind: 'hide_numbers' }
  | { kind: 'click_number'; num: number; count: number; button: 'left' | 'right' }
  | { kind: 'type'; text: string }
  | { kind: 'press'; keys: string }
  | { kind: 'scroll'; direction: ScrollDirection; amount: number }
  | { kind: 'open'; target: OpenTarget }
  | { kind: 'screenshot' }
  | { kind: 'help' };

const GREETING_RE = /^(?:(?:hey|ok|okay|hi|selam|merhaba)[\s,]+)?(?:skyfall|skayfal)[\s,!.:]+/i;
const GREETING_ONLY_RE = /^(?:(?:hey|ok|okay|hi|selam|merhaba)[\s,]+)?(?:skyfall)[\s!.]*$/i;
const PLEASE_SUFFIX_RE = /(?:[\s,]+(?:please|lütfen|ltfen))$/i;
const TRAILING_PUNCT_RE = /[\s.!?]+$/;

const STOP_WORDS = new Set(['stop', 'stop it', 'stop now', 'stop skyfall', 'cancel', 'abort', 'dur', 'durdur', 'iptal', 'iptal et', 'kes']);
const SHOW_NUMBER_WORDS = new Set([
  'show numbers', 'numbers', 'show control numbers', 'show the numbers', 'show number labels',
  'numara göster', 'numaraları göster', 'numaralar', 'sayıları göster', 'numaraları çıkar',
]);
const HIDE_NUMBER_WORDS = new Set([
  'hide numbers', 'clear numbers', 'hide the numbers', 'hide control numbers', 'remove numbers',
  'numaraları gizle', 'numaraları kaldır', 'numaraları sil', 'gizle',
]);
const HELP_WORDS = new Set(['help', 'commands', 'what can you do', 'yardım', 'komutlar', 'komutlar neler']);
const SCREENSHOT_WORDS = new Set([
  'screenshot', 'take a screenshot', 'take screenshot', 'capture screen', 'capture the screen',
  'ekran görüntüsü', 'ekran görüntüsü al', 'ekran resmi', 'ekran resmi çek', 'ekran görüntüsü çek',
]);

const MODIFIER_MAP: Record<string, string> = {
  ctrl: 'ctrl', control: 'ctrl', ctl: 'ctrl', kontrol: 'ctrl',
  alt: 'alt', option: 'alt', shift: 'shift',
  win: 'win', windows: 'win', cmd: 'win', command: 'win', meta: 'win', super: 'win',
};

const NAMED_KEYS: Record<string, string> = {
  enter: 'enter', return: 'enter', tab: 'tab', esc: 'esc', escape: 'esc', space: 'space', spacebar: 'space',
  backspace: 'backspace', delete: 'delete', del: 'delete', insert: 'insert', ins: 'insert',
  up: 'up', down: 'down', left: 'left', right: 'right', arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right',
  home: 'home', end: 'end', pageup: 'pageup', pagedown: 'pagedown', pgup: 'pageup', pgdn: 'pagedown',
  printscreen: 'printscreen', prtsc: 'printscreen', pause: 'pause', capslock: 'capslock',
  plus: '+', minus: '-', comma: ',', period: '.', dot: '.', slash: '/', backslash: '\\',
  semicolon: ';', apostrophe: "'", grave: '`', equals: '=', tab_key: 'tab',
};
for (let i = 1; i <= 24; i++) NAMED_KEYS[`f${i}`] = `f${i}`;

/** Normalize a key combination like "Ctrl + Shift + S" to "ctrl+shift+s". Returns null when invalid. */
export function normalizeKeyCombo(input: string): string | null {
  let s = input.trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/\b(page)\s+(up|down)\b/g, '$1$2');
  // "ctrl shift s" (no plus signs) and "ctrl+shift+s" are both accepted.
  const rawTokens = s.includes('+') ? s.split('+') : s.split(/\s+/);
  const tokens = rawTokens.map((t) => t.trim()).filter((t) => t.length > 0);
  if (tokens.length === 0 || tokens.length !== rawTokens.length) return null;
  const mods: string[] = [];
  let key: string | null = null;
  for (const tok of tokens) {
    if (MODIFIER_MAP[tok]) {
      if (key !== null) return null; // modifier after the main key
      const m = MODIFIER_MAP[tok];
      if (!mods.includes(m)) mods.push(m);
      continue;
    }
    if (key !== null) return null; // more than one non-modifier key
    if (/^[a-z0-9]$/.test(tok)) key = tok;
    else if (NAMED_KEYS[tok]) key = NAMED_KEYS[tok];
    else return null;
  }
  if (!key) return null;
  return [...mods, key].join('+');
}

export function parseLocalCommand(input: string): LocalCommand | null {
  if (typeof input !== 'string') return null;
  let s = input.replace(/\s+/g, ' ').trim();
  if (!s) return null;

  // Strip an optional greeting like "Hey Skyfall, …" (keeping original case for typed text).
  if (GREETING_ONLY_RE.test(s)) return null;
  const greeting = s.match(GREETING_RE);
  let hadGreeting = false;
  if (greeting) {
    s = s.slice(greeting[0].length).trim();
    hadGreeting = true;
  }
  if (!s) return null;

  const matchable = s.replace(PLEASE_SUFFIX_RE, '').replace(TRAILING_PUNCT_RE, '').trim();
  const lower = matchable.toLowerCase();
  const lowerPunct = lower.replace(TRAILING_PUNCT_RE, '').trim();

  if (STOP_WORDS.has(lower) || STOP_WORDS.has(lowerPunct)) return { kind: 'stop' };
  if (SHOW_NUMBER_WORDS.has(lower) || SHOW_NUMBER_WORDS.has(lowerPunct)) return { kind: 'show_numbers' };
  if (HIDE_NUMBER_WORDS.has(lower) || HIDE_NUMBER_WORDS.has(lowerPunct)) return { kind: 'hide_numbers' };
  if (HELP_WORDS.has(lower) || HELP_WORDS.has(lowerPunct)) return { kind: 'help' };
  if (SCREENSHOT_WORDS.has(lower) || SCREENSHOT_WORDS.has(lowerPunct)) return { kind: 'screenshot' };

  // --- type / write / yaz -------------------------------------------------
  const typeMatch = s.match(/^(?:type|yaz|yazdır|yazdir)\b\s*[:\-]?\s+([\s\S]+)$/i) ?? s.match(/^(?:type|yaz|yazdır|yazdir)\s*:\s*([\s\S]+)$/i);
  if (typeMatch) {
    let text = typeMatch[1];
    text = text.replace(/\s+(?:please|lütfen)$/i, '').trimEnd();
    if (!text) return null;
    return { kind: 'type', text };
  }

  // --- press / hit / bas / tuşla -----------------------------------------
  const pressMatch = matchable.match(/^(?:press|hit|bas|tuşla|tusla)\b\s*[:\-]?\s+(.+)$/i);
  if (pressMatch) {
    const combo = normalizeKeyCombo(pressMatch[1]);
    if (combo) return { kind: 'press', keys: combo };
  }

  // --- click <n> / double click <n> / right click <n> ---------------------
  const clickPrefix = matchable.match(/^(double[\s-]?click|right[\s-]?click|click|tap|çift\s+tıkla|sağ\s+tıkla|tıkla|seç)\s+(?:on\s+)?(?:#|number\s+|no\.?\s*|numara\s*)?(\d{1,3})$/i);
  if (clickPrefix) {
    const verb = clickPrefix[1].toLowerCase();
    const num = Number(clickPrefix[2]);
    if (num >= 1) {
      return {
        kind: 'click_number',
        num,
        count: verb.startsWith('double') || verb.startsWith('çift') ? 2 : 1,
        button: verb.startsWith('right') || verb.startsWith('sağ') ? 'right' : 'left',
      };
    }
  }
  // --- "3'e tıkla", "3 e bas", "3 tıkla", "3'ü seç" -----------------------
  const clickSuffix = matchable.match(/^(\d{1,3})\s*(?:['’]\s*\S+|(?:e|a|ye|ya|ı|i|u|ü|ne|na|nı|ni|e\.|a\.))?\s+(tıkla|bas|çift\s+tıkla|sağ\s+tıkla)$/i);
  if (clickSuffix) {
    const num = Number(clickSuffix[1]);
    const verb = clickSuffix[2].toLowerCase().replace(/\s+/g, ' ');
    if (num >= 1) {
      return {
        kind: 'click_number',
        num,
        count: verb === 'çift tıkla' ? 2 : 1,
        button: verb === 'sağ tıkla' ? 'right' : 'left',
      };
    }
  }

  // --- scroll -------------------------------------------------------------
  let dir: ScrollDirection | null = null;
  let amount = 3;
  const trDir = (w: string): ScrollDirection => {
    const first = w.charAt(0).toLowerCase();
    if (first === 'y') return 'up';
    if (first === 'a') return 'down';
    return w.charAt(1).toLowerCase() === 'a' ? 'right' : 'left';
  };
  const scrollEn = matchable.match(/^scroll(?:\s+(up|down|left|right))?(?:\s+(?:by\s+)?(\d{1,3}))?(?:\s+clicks?)?$/i);
  if (scrollEn) {
    dir = (scrollEn[1]?.toLowerCase() as ScrollDirection | undefined) ?? 'down';
    if (scrollEn[2]) amount = Number(scrollEn[2]);
  }
  if (!dir) {
    const scrollTr1 = matchable.match(/^(yukarı|aşağı|sağa|sola)\s+kaydır(?:\s+(\d{1,3}))?$/i);
    const scrollTr2 = matchable.match(/^kaydır\s+(yukarı|aşağı|sağa|sola)(?:\s+(\d{1,3}))?$/i);
    const m = scrollTr1 ?? scrollTr2;
    if (m) {
      dir = trDir(m[1]);
      if (m[2]) amount = Number(m[2]);
    }
  }
  if (dir) {
    if (!Number.isFinite(amount) || amount < 1) amount = 3;
    amount = Math.min(30, Math.round(amount));
    return { kind: 'scroll', direction: dir, amount };
  }

  // --- open / launch / aç -------------------------------------------------
  // No \b after "aç": JS word boundaries are ASCII-only and ç is not a word character.
  const openMatch = matchable.match(/^(?:open|launch|start|aç)\s+(.+)$/i);
  if (openMatch) {
    const target = resolveOpenTarget(openMatch[1]);
    if (target) return { kind: 'open', target };
  }

  // A greeting on its own with none of the above is not a command.
  void hadGreeting;
  return null;
}

/** Human-readable examples shown in the commands sheet / settings. */
export function commandExamples(lang: 'en' | 'tr'): { group: string; items: string[] }[] {
  if (lang === 'tr') {
    return [
      { group: 'Uygulama ve web', items: ['aç not defteri', 'aç hesap makinesi', 'aç youtube.com', 'aç indirilenler'] },
      { group: 'Görme ve rehberlik', items: ['numaraları göster', 'numaraları gizle', 'ekran görüntüsü al'] },
      { group: 'Klavye ve fare', items: ['3\'e tıkla', '3\'e çift tıkla', 'yaz Merhaba dünya', 'bas ctrl+s', 'aşağı kaydır 5', 'yukarı kaydır'] },
      { group: 'Kontrol', items: ['dur', 'yardım'] },
    ];
  }
  return [
    { group: 'Apps & web', items: ['open notepad', 'open calculator', 'open youtube.com', 'open downloads'] },
    { group: 'Seeing & guidance', items: ['show numbers', 'hide numbers', 'screenshot'] },
    { group: 'Keyboard & mouse', items: ['click 3', 'double click 3', 'type Hello world', 'press ctrl+s', 'scroll down 5', 'scroll up'] },
    { group: 'Control', items: ['stop', 'help'] },
  ];
}
