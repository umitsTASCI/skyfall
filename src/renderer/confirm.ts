// Focusable approval / question dialog shown above other apps by the main process.
import type { ApprovalRequest, Bootstrap, UiLanguage } from '../shared/types.ts';
import { translate } from '../shared/i18n.ts';
import { esc, icon } from './dom.ts';
import { call, onEvent } from './api.ts';

const root = document.getElementById('root') as HTMLElement;

let current: ApprovalRequest | null = null;
let responded = false;
let tickTimer: number | null = null;
let language: UiLanguage = navigator.language.toLowerCase().startsWith('tr') ? 'tr' : 'en';
let draft = '';
let draftFor = '';

function numberOrNull(v: number): number | null {
  return v > 0 ? v : null;
}

function t(key: string, vars?: Record<string, string | number>): string {
  return translate(language, key, vars);
}

function applyTheme(b: Bootstrap | null): void {
  const pref = b?.settings.theme ?? 'system';
  const dark = pref === 'dark' || (pref === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.accent = b?.settings.accent ?? 'azure';
  document.documentElement.lang = language;
}

const SHIELD = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5.2c0 4.4-2.9 8.2-7 9.8-4.1-1.6-7-5.4-7-9.8V6l7-3z"/><path d="M12 8.5v4"/><circle cx="12" cy="15.6" r="0.7" fill="currentColor"/></svg>';
const HELP = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.6 9.2a2.6 2.6 0 1 1 3.9 2.3c-.9.5-1.5 1-1.5 2"/><circle cx="12" cy="17" r="0.7" fill="currentColor"/></svg>';

function shell(inner: string): void {
  root.innerHTML = inner;
  requestAnimationFrame(() => resizeToContent());
}

function resizeToContent(): void {
  const dlg = root.querySelector<HTMLElement>('.dlg');
  if (!dlg) return;
  const h = Math.ceil(dlg.getBoundingClientRect().height) + 28;
  void call('confirm.resize', { height: h }).catch(() => {});
}

function timeInfo(req: ApprovalRequest): { secs: number; frac: number } {
  const remaining = Math.max(0, req.expiresAt - Date.now());
  return { secs: Math.ceil(remaining / 1000), frac: Math.max(0, Math.min(1, remaining / Math.max(1, req.timeoutMs))) };
}

function detailBlock(req: ApprovalRequest): string {
  if (!req.detail) return '';
  return `<pre class="dlg-detail">${esc(req.detail.slice(0, 1400))}</pre>`;
}

function renderConfirm(req: ApprovalRequest): void {
  const info = timeInfo(req);
  shell(`<div class="dlg dlg-confirm" role="alertdialog" aria-modal="true" aria-labelledby="dlg-title">
    <div class="dlg-head">
      <span class="dlg-ico warn">${SHIELD}</span>
      <div class="dlg-titles">
        <div class="dlg-kicker">Skyfall · ${esc(t('confirm.approval'))}</div>
        <h2 id="dlg-title">${esc(req.title)}</h2>
      </div>
    </div>
    <p class="dlg-body">${esc(req.body)}</p>
    ${detailBlock(req)}
    <div class="dlg-foot">
      <div class="dlg-hint">
        <span>${esc(t('confirm.escDeny'))}</span>
        <span class="dlg-sep">·</span>
        <span class="dlg-count" data-count>${esc(t('confirm.autoDeny', { s: info.secs }))}</span>
      </div>
      <div class="dlg-btns">
        <button type="button" class="dbtn ghost" data-resp="deny" data-autofocus>${esc(req.denyLabel || t('common.cancel'))}</button>
        <button type="button" class="dbtn primary" data-resp="approve">${esc(req.approveLabel || t('confirm.allow'))}</button>
      </div>
    </div>
    <div class="dlg-timer"><i data-bar style="transform:scaleX(${info.frac.toFixed(4)})"></i></div>
  </div>`);
  const deny = root.querySelector<HTMLButtonElement>('[data-resp="deny"]');
  deny?.focus();
}

function renderQuestion(req: ApprovalRequest): void {
  if (draftFor !== req.id) {
    draft = '';
    draftFor = req.id;
  }
  const info = timeInfo(req);
  const options = (req.options ?? []).filter((o) => typeof o === 'string' && o.trim());
  const optionsHtml = options.length > 0
    ? `<div class="q-options"><div class="q-label">${esc(t('confirm.answerOptions'))}</div>${options
        .map((o) => `<button type="button" class="q-option" data-option="${esc(o)}"><span>${esc(o)}</span>${icon('arrow', 14)}</button>`)
        .join('')}</div>
       <div class="q-or"><span>${esc(t('confirm.or'))}</span></div>`
    : '';
  shell(`<div class="dlg dlg-question" role="dialog" aria-modal="true" aria-labelledby="dlg-title">
    <div class="dlg-head">
      <span class="dlg-ico">${HELP}</span>
      <div class="dlg-titles">
        <div class="dlg-kicker">Skyfall · ${esc(t('confirm.question'))}</div>
        <h2 id="dlg-title">${esc(req.title)}</h2>
      </div>
    </div>
    <p class="dlg-body">${esc(req.body)}</p>
    ${detailBlock(req)}
    ${optionsHtml}
    <textarea class="q-input" rows="3" maxlength="2000" placeholder="${esc(req.placeholder || t('confirm.questionPlaceholder'))}" spellcheck="false">${esc(draft)}</textarea>
    <div class="dlg-foot">
      <div class="dlg-hint">
        <span>${esc(t('confirm.escSkip'))}</span>
        <span class="dlg-sep">·</span>
        <span class="dlg-count" data-count>${esc(t('confirm.autoDeny', { s: info.secs }))}</span>
      </div>
      <div class="dlg-btns">
        <button type="button" class="dbtn ghost" data-resp="deny">${esc(req.denyLabel || t('confirm.skip'))}</button>
        <button type="button" class="dbtn primary" data-resp="approve" ${draft.trim() ? '' : 'disabled'}>${esc(req.approveLabel || t('confirm.send'))}</button>
      </div>
    </div>
    <div class="dlg-timer"><i data-bar style="transform:scaleX(${info.frac.toFixed(4)})"></i></div>
  </div>`);
  const input = root.querySelector<HTMLTextAreaElement>('.q-input');
  input?.focus();
  if (input) {
    autoGrow(input);
    input.setSelectionRange(input.value.length, input.value.length);
  }
}

function autoGrow(el: HTMLTextAreaElement): void {
  el.style.height = 'auto';
  el.style.height = `${Math.min(190, Math.max(70, el.scrollHeight))}px`;
}

function render(req: ApprovalRequest | null): void {
  if (tickTimer !== null) {
    window.clearInterval(tickTimer);
    tickTimer = null;
  }
  current = req;
  responded = false;
  if (!req) {
    root.innerHTML = '';
    return;
  }
  if (req.kind === 'question') renderQuestion(req);
  else renderConfirm(req);
  tickTimer = window.setInterval(() => {
    if (!current) return;
    const info = timeInfo(current);
    const count = root.querySelector<HTMLElement>('[data-count]');
    if (count) count.textContent = t('confirm.autoDeny', { s: info.secs });
    const bar = root.querySelector<HTMLElement>('[data-bar]');
    if (bar) bar.style.transform = `scaleX(${info.frac.toFixed(4)})`;
    if (info.secs <= 0) {
      root.querySelectorAll<HTMLButtonElement>('.dbtn, .q-option').forEach((b) => (b.disabled = true));
      const input = root.querySelector<HTMLTextAreaElement>('.q-input');
      if (input) input.disabled = true;
    }
  }, 200);
}

function respond(approved: boolean, text?: string): void {
  const req = current;
  if (!req || responded) return;
  responded = true;
  root.querySelectorAll<HTMLButtonElement>('.dbtn, .q-option').forEach((b) => (b.disabled = true));
  const input = root.querySelector<HTMLTextAreaElement>('.q-input');
  if (input) input.disabled = true;
  void call('confirm.respond', { id: req.id, approved, text }).catch(() => {});
}

root.addEventListener('click', (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  const opt = target.closest<HTMLElement>('[data-option]');
  if (opt) {
    respond(true, opt.dataset.option ?? '');
    return;
  }
  const btn = target.closest<HTMLElement>('[data-resp]');
  if (!btn || (btn as HTMLButtonElement).disabled) return;
  const req = current;
  if (!req) return;
  if (btn.dataset.resp === 'approve') {
    if (req.kind === 'question') {
      const input = root.querySelector<HTMLTextAreaElement>('.q-input');
      const text = (input?.value ?? '').trim();
      if (!text) return;
      respond(true, text);
    } else {
      respond(true);
    }
  } else {
    respond(false);
  }
});

root.addEventListener('input', (e) => {
  const el = e.target as HTMLElement | null;
  if (!el || !el.classList.contains('q-input')) return;
  const input = el as HTMLTextAreaElement;
  draft = input.value;
  autoGrow(input);
  const send = root.querySelector<HTMLButtonElement>('[data-resp="approve"]');
  if (send) send.disabled = !draft.trim();
  resizeToContent();
});

root.addEventListener('keydown', (e) => {
  const req = current;
  if (!req) return;
  const target = e.target as HTMLElement | null;
  if (e.key === 'Escape') {
    e.preventDefault();
    respond(false);
    return;
  }
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    if (req.kind === 'question') {
      const input = root.querySelector<HTMLTextAreaElement>('.q-input');
      const text = (input?.value ?? draft).trim();
      if (text) {
        e.preventDefault();
        respond(true, text);
      }
    } else {
      e.preventDefault();
      respond(true);
    }
  }
});

onEvent((ev) => {
  if (ev.type === 'confirm') render(ev.payload);
});

async function boot(): Promise<void> {
  try {
    const b = await call<Bootstrap>('app.bootstrap');
    language = b.settings.language === 'tr' ? 'tr' : 'en';
    applyTheme(b);
  } catch {
    applyTheme(null);
  }
  try {
    const st = await call<ApprovalRequest | null>('confirm.state');
    if (st) render(st);
  } catch {
    /* nothing pending */
  }
}

void boot();
