// Top-level rendering for the main window: shell, pages, modals and onboarding.
import type { WindowInfo } from '../shared/types.ts';
import { MODES } from '../shared/types.ts';
import { commandExamples } from '../shared/commands.ts';
import { esc, icon } from './dom.ts';
import { renderConnForm } from './components.ts';
import { activeConnection, applyTheme, isArmed, isRunning, lang, showOnboarding, state, t } from './state.ts';
import type { Page } from './state.ts';
import { renderActivity, renderHome, renderMemory, renderRoutines } from './views.ts';
import { renderSettings } from './settingsView.ts';
import { renderOnboarding } from './onboardingView.ts';

// ---- Shell ------------------------------------------------------------------------------

const NAV_WORKSPACE: { page: Page; icon: string; key: string }[] = [
  { page: 'home', icon: 'home', key: 'nav.home' },
  { page: 'activity', icon: 'clock', key: 'nav.activity' },
  { page: 'memory', icon: 'memory', key: 'nav.memory' },
  { page: 'routines', icon: 'routines', key: 'nav.routines' },
];

function navButton(page: Page, iconName: string, key: string): string {
  const active = state.page === page;
  return `<button type="button" class="nav-item ${active ? 'active' : ''}" data-action="nav" data-page="${page}" ${active ? 'aria-current="page"' : ''}>${icon(iconName, 18)}<span>${esc(t(key))}</span></button>`;
}

function renderSidebar(): string {
  const armed = isArmed();
  const version = state.status?.version ?? '2.0.0';
  return `<aside class="sidebar">
    <div class="brand">
      <span class="brand-mark"><img src="assets/logo.svg" alt=""></span>
      <div class="brand-text"><div class="brand-name">Skyfall</div><div class="brand-tag">${esc(t('app.tagline'))}</div></div>
    </div>
    <nav class="nav" aria-label="Main">
      <div class="nav-label">${esc(t('nav.workspace'))}</div>
      ${NAV_WORKSPACE.map((n) => navButton(n.page, n.icon, n.key)).join('')}
      <div class="nav-label nav-label-second">${esc(t('nav.preferences'))}</div>
      ${navButton('settings', 'settings', 'nav.settings')}
    </nav>
    <div class="sidebar-foot">
      <div class="privacy-card">
        <span class="privacy-ico">${icon('lock', 15)}</span>
        <div><div class="privacy-title">${esc(t('sidebar.private.title'))}</div><div class="privacy-sub">${esc(t('sidebar.private.sub'))}</div></div>
      </div>
      ${armed
        ? `<div class="arm-card armed"><span class="arm-dot"></span><div class="arm-text"><div class="arm-title">${esc(t('sidebar.armed'))}</div><div class="arm-sub">${esc(t('sidebar.armHint'))}</div></div></div>`
        : `<button type="button" class="arm-card disarmed" data-action="arm"><span class="arm-dot"></span><div class="arm-text"><div class="arm-title">${esc(t('sidebar.disarmed'))}</div><div class="arm-sub">${esc(t('sidebar.rearm'))}</div></div>${icon('power', 18)}</button>`}
      <div class="side-version">${esc(t('sidebar.version', { v: version }))}</div>
    </div>
  </aside>`;
}

function renderTopbar(): string {
  const conn = activeConnection();
  const bound = state.status?.boundWindow ?? null;
  const helperReady = Boolean(state.status?.helperReady);
  const voice = state.voice;
  const chips: string[] = [];
  if (voice.listening) chips.push(`<span class="top-chip voice"><span class="pulse-dot"></span><span>${esc(t('topbar.voice.listening'))}</span></span>`);
  else if (voice.transcribing) chips.push(`<span class="top-chip voice"><span class="spinner"></span><span>${esc(t('topbar.voice.transcribing'))}</span></span>`);
  if (bound) chips.push(`<span class="top-chip">${icon('window', 14)}<span class="truncate">${esc(t('topbar.bound', { app: bound.title || bound.process }))}</span></span>`);
  chips.push(`<button type="button" class="top-chip clickable ${conn ? '' : 'warn'}" data-action="goto-ai" title="${esc(t('sec.ai.title'))}">${icon(conn ? (conn.isLocal ? 'cpu' : 'sparkle') : 'sparkle', 14)}<span class="truncate">${esc(conn ? t('topbar.ai', { name: conn.name, model: conn.model }) : t('topbar.noAi'))}</span></button>`);
  chips.push(`<span class="top-chip helper ${helperReady ? 'ok' : 'off'}" title="${esc(state.status?.helperError ?? '')}"><span class="helper-dot"></span><span>${esc(helperReady ? t('topbar.helper') : t('topbar.helperOff'))}</span></span>`);
  return `<header class="topbar"><div class="topbar-chips">${chips.join('')}</div></header>`;
}

function renderPage(): string {
  switch (state.page) {
    case 'activity':
      return renderActivity();
    case 'memory':
      return renderMemory();
    case 'routines':
      return renderRoutines();
    case 'settings':
      return renderSettings();
    default:
      return renderHome();
  }
}

// ---- App rendering -------------------------------------------------------------------------

function renderKey(): string {
  if (showOnboarding()) return `onb:${state.onbStep}`;
  return `${state.page}:${state.page === 'settings' ? state.settingsSection : ''}`;
}

export function renderApp(): void {
  const app = document.getElementById('app');
  if (!app) return;
  applyTheme();
  if (!state.boot) {
    app.innerHTML = `<div class="splash"><img src="assets/logo.svg" alt="" class="splash-logo"><div class="splash-name">Skyfall</div><div class="splash-bar"><span></span></div></div>`;
    return;
  }
  const prevKey = app.dataset.renderKey ?? '';
  const prevContent = document.getElementById('content');
  const prevOnbScroll = app.querySelector<HTMLElement>('.onb-body')?.scrollTop ?? 0;
  const active = document.activeElement as HTMLElement | null;

  // Remember focus + caret + unsaved text so full re-renders never interrupt typing.
  let focusSel: string | null = null;
  let focusId: string | null = null;
  let focusValue: string | null = null;
  let focusEditable = false;
  let selStart: number | null = null;
  let selEnd: number | null = null;
  if (active && active !== document.body && app.contains(active)) {
    if (active.id) {
      focusId = active.id;
      focusSel = `#${CSS.escape(active.id)}`;
    } else {
      for (const attr of ['data-setting-text', 'data-stt-text', 'data-shortcut', 'data-field', 'data-routine', 'data-conn', 'data-stt']) {
        const v = active.getAttribute(attr);
        if (v !== null) {
          focusSel = `[${attr}="${CSS.escape(v)}"]`;
          break;
        }
      }
    }
    if (active instanceof HTMLTextAreaElement) {
      // The composer textarea mirrors state.draft: never restore a stale value after a send clears it.
      if (active.id !== 'composer-input') {
        focusEditable = true;
        focusValue = active.value;
        try {
          selStart = active.selectionStart;
          selEnd = active.selectionEnd;
        } catch {
          /* ignore */
        }
      }
    } else if (active instanceof HTMLInputElement && active.id !== 'composer-input' && ['text', 'password', 'url', 'search', ''].includes(active.type)) {
      focusEditable = true;
      focusValue = active.value;
      try {
        selStart = active.selectionStart;
        selEnd = active.selectionEnd;
      } catch {
        /* ignore */
      }
    }
  }
  const prevScroll = prevContent && !state.resetScroll ? prevContent.scrollTop : 0;
  const key = renderKey();
  const html = showOnboarding()
    ? renderOnboarding()
    : `<div class="app">${renderSidebar()}<main class="main">${renderTopbar()}<div class="content" id="content" tabindex="-1">${renderPage()}</div></main></div>`;
  app.innerHTML = html;
  app.dataset.renderKey = key;
  state.resetScroll = false;
  const newContent = document.getElementById('content');
  if (newContent) newContent.scrollTop = prevKey === key ? prevScroll : 0;
  if (showOnboarding()) {
    const body = app.querySelector<HTMLElement>('.onb-body');
    if (body && prevKey === key) body.scrollTop = prevOnbScroll;
    else if (body) body.scrollTop = 0;
  }
  if (state.scrollTaskId) {
    const wanted = state.scrollTaskId;
    state.scrollTaskId = null;
    if (newContent && !showOnboarding() && state.page === 'home' && state.task?.id === wanted) {
      app.querySelector<HTMLElement>('.task-card')?.scrollIntoView({ block: 'start' });
    }
  }
  const pending = state.pendingFocus;
  state.pendingFocus = null;

  if (pending) {
    const el = document.getElementById(pending) as HTMLElement | null;
    if (el) {
      el.focus({ preventScroll: false });
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        try {
          el.setSelectionRange(el.value.length, el.value.length);
        } catch {
          /* ignore */
        }
      }
    }
    return;
  }

  let el: HTMLElement | null = null;
  if (focusSel) {
    try {
      el = document.querySelector<HTMLElement>(focusSel);
    } catch {
      el = null;
    }
  }
  if (!el && focusId) el = document.getElementById(focusId);
  if (el) {
    if (focusEditable && focusValue !== null && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && el.value !== focusValue) {
      el.value = focusValue;
    }
    el.focus({ preventScroll: true });
    if (focusEditable && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && selStart !== null) {
      try {
        el.setSelectionRange(selStart, selEnd ?? selStart);
      } catch {
        /* ignore */
      }
    }
  }
}

// ---- Modals ----------------------------------------------------------------------------------

function filteredWindows(filter: string): WindowInfo[] {
  const m = state.modal;
  if (!m || m.kind !== 'windows') return [];
  const q = filter.trim().toLowerCase();
  if (!q) return m.windows;
  return m.windows.filter((w) => (w.title || '').toLowerCase().includes(q) || (w.process || '').toLowerCase().includes(q));
}

function windowsListHtml(filter: string): string {
  const m = state.modal;
  if (!m || m.kind !== 'windows') return '';
  if (m.loading) return `<div class="modal-loading"><span class="spinner"></span><span>${esc(t('conn.loadingModels'))}</span></div>`;
  if (m.error) return `<div class="form-error">${icon('alert', 15)}<span>${esc(m.error)}</span></div>`;
  if (m.windows.length === 0) return `<div class="muted modal-note">${esc(t('composer.noWindows'))}</div>`;
  const list = filteredWindows(filter);
  if (list.length === 0) return `<div class="muted modal-note">${esc(t('composer.noMatch'))}</div>`;
  return list
    .map(
      (w) => `<button type="button" class="window-item" data-action="bind-window" data-hwnd="${esc(w.hwnd)}">
        <span class="window-item-ico">${icon(w.process.toLowerCase().includes('explorer') ? 'folder' : 'window', 18)}</span>
        <span class="window-item-text"><span class="window-item-title">${esc(w.title || w.process)}</span><span class="window-item-sub">${esc(w.process)} · ${w.bounds.width}×${w.bounds.height}</span></span>
        ${icon('arrow', 15)}
      </button>`,
    )
    .join('');
}

function renderWindowsBody(m: Extract<NonNullable<typeof state.modal>, { kind: 'windows' }>): string {
  return `<div class="modal-head"><div><h3>${esc(t('composer.pickApp'))}</h3><p class="modal-sub">${esc(t('composer.pickAppSub'))}</p></div><button type="button" class="icon-btn" data-action="modal-close" title="${esc(t('common.close'))}">${icon('x', 18)}</button></div>
    <div class="modal-body">
      <div class="search-box">${icon('search', 15)}<input id="window-filter" class="input" type="text" placeholder="${esc(t('composer.windowSearch'))}" value="${esc(m.filter)}" autocomplete="off" spellcheck="false"></div>
      <div class="window-list" id="window-list">${windowsListHtml(m.filter)}</div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-action="unbind-window">${icon('window', 15)} ${esc(t('composer.useAny'))}</button>
      <button type="button" class="btn subtle" data-action="modal-close">${esc(t('common.close'))}</button>
    </div>`;
}

function renderRoutineModal(m: Extract<NonNullable<typeof state.modal>, { kind: 'routine' }>): string {
  const f = m.form;
  const modes = MODES;
  return `<div class="modal">
    <div class="modal-head"><h3>${esc(f.id ? t('routines.editor.editTitle') : t('routines.editor.newTitle'))}</h3><button type="button" class="icon-btn" data-action="modal-close" title="${esc(t('common.close'))}">${icon('x', 18)}</button></div>
    <div class="modal-body">
      <label class="field"><span class="field-label">${esc(t('routines.editor.name'))}</span>
        <input class="input" type="text" data-routine="name" value="${esc(f.name)}" placeholder="${esc(t('routines.editor.namePh'))}" maxlength="80" autocomplete="off">
      </label>
      <label class="field"><span class="field-label">${esc(t('routines.editor.prompt'))}</span>
        <textarea class="input" data-routine="prompt" rows="4" maxlength="2000" placeholder="${esc(t('routines.editor.promptPh'))}">${esc(f.prompt)}</textarea>
      </label>
      <div class="field"><span class="field-label">${esc(t('routines.editor.mode'))}</span>
        <div class="mode-tray compact">
          ${modes.map((md) => `<button type="button" class="mode-pill ${md === f.mode ? 'active' : ''}" data-action="routine-mode" data-mode="${md}" title="${esc(t('mode.' + md + '.desc'))}">${icon(md === 'dry-run' ? 'eye' : md === 'guide' ? 'pen' : md === 'background' ? 'cpu' : md === 'drive' ? 'drive' : 'sparkle', 14)}<span>${esc(t('mode.' + md + '.short'))}</span></button>`).join('')}
        </div>
        <div class="muted small">${esc(t('mode.' + f.mode + '.desc'))}</div>
      </div>
      ${f.error ? `<div class="form-error">${icon('alert', 15)}<span>${esc(f.error)}</span></div>` : ''}
    </div>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-action="modal-close">${esc(t('common.cancel'))}</button>
      <button type="button" class="btn primary" data-action="routine-save">${esc(t('routines.editor.save'))}</button>
    </div>
  </div>`;
}

function renderCommandsModal(): string {
  const groups = commandExamples(lang());
  return `<div class="modal modal-wide">
    <div class="modal-head"><div><h3>${esc(t('commands.title'))}</h3><p class="modal-sub">${esc(t('commands.sub'))}</p></div><button type="button" class="icon-btn" data-action="modal-close" title="${esc(t('common.close'))}">${icon('x', 18)}</button></div>
    <div class="modal-body">
      ${groups
        .map(
          (g) => `<div class="cmd-group"><div class="cmd-group-title">${esc(g.group)}</div><div class="cmd-list">${g.items
            .map((item) => `<button type="button" class="cmd-chip" data-action="use-command" data-text="${esc(item)}"><span class="mono">${esc(item)}</span><span class="cmd-use">${esc(t('commands.try'))} ${icon('arrow', 12)}</span></button>`)
            .join('')}</div></div>`,
        )
        .join('')}
    </div>
    <div class="modal-actions"><button type="button" class="btn subtle" data-action="modal-close">${esc(t('common.close'))}</button></div>
  </div>`;
}

function renderConfirmModal(m: Extract<NonNullable<typeof state.modal>, { kind: 'confirm' }>): string {
  return `<div class="modal modal-small">
    <div class="confirm-head"><div class="confirm-ico ${m.danger ? 'danger' : ''}">${icon(m.danger ? 'alert' : 'help', 22)}</div><h3>${esc(m.title)}</h3></div>
    <p class="confirm-body">${esc(m.body)}</p>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-action="modal-close">${esc(t('common.cancel'))}</button>
      <button type="button" class="btn ${m.danger ? 'danger-solid' : 'primary'}" data-action="confirm-yes">${esc(m.confirmLabel)}</button>
    </div>
  </div>`;
}

export function closeModal(): void {
  const m = state.modal;
  state.modal = null;
  if (m?.kind === 'conn' && state.connCtx === 'modal') {
    state.connForm = null;
    state.connCtx = null;
  }
  const root = document.getElementById('modal-root');
  if (root) root.innerHTML = '';
}

export function renderModal(): void {
  const root = document.getElementById('modal-root');
  if (!root) return;
  const m = state.modal;
  if (!m) {
    root.innerHTML = '';
    return;
  }
  let inner = '';
  let sizeClass = '';
  switch (m.kind) {
    case 'conn': {
      const f = state.connForm;
      sizeClass = 'modal-lg';
      inner = `<div class="modal ${sizeClass}">
        <div class="modal-head"><h3>${esc(f?.id ? t('conn.editTitle') : t('conn.addTitle'))}</h3><button type="button" class="icon-btn" data-action="modal-close" title="${esc(t('common.close'))}">${icon('x', 18)}</button></div>
        <div class="modal-body">${renderConnForm()}</div>
      </div>`;
      break;
    }
    case 'routine':
      sizeClass = 'modal-md';
      inner = renderRoutineModal(m);
      break;
    case 'windows':
      sizeClass = 'modal-md';
      inner = `<div class="modal ${sizeClass}">${renderWindowsBody(m)}</div>`;
      break;
    case 'commands':
      inner = renderCommandsModal();
      break;
    case 'confirm':
      inner = renderConfirmModal(m);
      break;
  }
  root.innerHTML = `<div class="modal-backdrop" data-backdrop="1">${inner}</div>`;
  if (m.kind === 'windows') {
    const input = document.getElementById('window-filter') as HTMLInputElement | null;
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  } else if (m.kind === 'confirm') {
    const cancel = root.querySelector<HTMLElement>('.modal-actions [data-action="modal-close"]');
    cancel?.focus();
  } else if (m.kind === 'routine') {
    const name = root.querySelector<HTMLInputElement>('[data-routine="name"]');
    name?.focus();
  } else if (m.kind === 'conn') {
    const first = root.querySelector<HTMLInputElement>('[data-field="name"]');
    first?.focus();
  }
}

export function rerenderWindowsList(): void {
  const m = state.modal;
  const list = document.getElementById('window-list');
  if (!m || m.kind !== 'windows' || !list) return;
  list.innerHTML = windowsListHtml(state.modal && state.modal.kind === 'windows' ? state.modal.filter : '');
}

export { isRunning };
