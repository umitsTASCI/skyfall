// Reusable HTML fragments for the main renderer.
import type { Mode, TaskStatus } from '../shared/types.ts';
import { MODES } from '../shared/types.ts';
import { PROVIDER_PRESETS } from '../shared/presets.ts';
import { esc, icon } from './dom.ts';
import { lang, state, t } from './state.ts';

export function prettyKeys(accel: string): string {
  if (!accel.trim()) return '';
  return accel
    .split('+')
    .map((raw) => {
      const k = raw.trim().toLowerCase();
      if (k === 'control' || k === 'ctrl' || k === 'commandorcontrol' || k === 'cmdorctrl') return 'Ctrl';
      if (k === 'command' || k === 'cmd' || k === 'super' || k === 'meta' || k === 'win') return 'Win';
      if (k === 'alt' || k === 'option') return 'Alt';
      if (k === 'shift') return 'Shift';
      if (k === 'space') return 'Space';
      if (k === 'return' || k === 'enter') return 'Enter';
      if (k === 'escape' || k === 'esc') return 'Esc';
      if (k === 'backspace') return 'Backspace';
      if (k === 'delete' || k === 'del') return 'Del';
      if (k === 'up' || k === 'down' || k === 'left' || k === 'right') return k[0].toUpperCase() + k.slice(1);
      return raw.trim().length === 1 ? raw.trim().toUpperCase() : raw.trim().charAt(0).toUpperCase() + raw.trim().slice(1);
    })
    .join(' + ');
}

export function modeIcon(mode: Mode): string {
  switch (mode) {
    case 'dry-run':
      return 'eye';
    case 'guide':
      return 'pen';
    case 'background':
      return 'cpu';
    case 'drive':
      return 'drive';
    case 'live':
      return 'sparkle';
    default:
      return 'eye';
  }
}

export function badge(text: string, tone: 'neutral' | 'accent' | 'success' | 'warning' | 'error' | 'info' = 'neutral'): string {
  return `<span class="badge tone-${tone}">${esc(text)}</span>`;
}

export function statusLabel(status: TaskStatus): string {
  return t(`task.status.${status}`);
}

export function statusTone(status: TaskStatus): 'accent' | 'success' | 'warning' | 'error' | 'neutral' {
  switch (status) {
    case 'running':
      return 'accent';
    case 'awaiting-approval':
      return 'warning';
    case 'done':
      return 'success';
    case 'error':
      return 'error';
    default:
      return 'neutral';
  }
}

export function pageHead(title: string, sub: string, right = ''): string {
  return `<div class="page-head"><div><h1>${esc(title)}</h1><p>${esc(sub)}</p></div>${right ? `<div class="page-head-right">${right}</div>` : ''}</div>`;
}

export function emptyState(iconName: string, title: string, sub: string, action = ''): string {
  return `<div class="empty"><div class="empty-ico">${icon(iconName, 26)}</div><h3>${esc(title)}</h3><p>${esc(sub)}</p>${action ? `<div class="empty-action">${action}</div>` : ''}</div>`;
}

export function switchRow(title: string, sub: string, attrs: string, checked: boolean): string {
  return `<label class="row setting-row">
    <span class="row-text"><span class="row-title">${esc(title)}</span><span class="row-sub">${esc(sub)}</span></span>
    <span class="switch"><input type="checkbox" ${attrs} ${checked ? 'checked' : ''}><span class="track"></span></span>
  </label>`;
}

export function modeCards(selected: Mode, action: string): string {
  return `<div class="mode-cards">${MODES.map(
    (m) => `<button type="button" class="mode-card ${m === selected ? 'selected' : ''}" data-action="${action}" data-mode="${m}" aria-pressed="${m === selected}">
      <span class="mode-card-ico">${icon(modeIcon(m), 18)}</span>
      <span class="mode-card-text"><span class="mode-card-name">${esc(t(`mode.${m}.name`))}</span><span class="mode-card-desc">${esc(t(`mode.${m}.desc`))}</span></span>
    </button>`,
  ).join('')}</div>`;
}

export function modeTray(selected: Mode, compact = false): string {
  return `<div class="mode-tray ${compact ? 'compact' : ''}" role="group" aria-label="${esc(t('composer.modeLabel'))}">
    ${MODES.map(
      (m) => `<button type="button" class="mode-pill ${m === selected ? 'active' : ''}" data-action="mode" data-mode="${m}" title="${esc(t(`mode.${m}.desc`))}" aria-pressed="${m === selected}">${icon(modeIcon(m), 14)}<span>${esc(t(`mode.${m}.short`))}</span></button>`,
    ).join('')}
  </div>`;
}

export function numberedSwitchRow(title: string, sub: string, key: string, checked: boolean): string {
  return switchRow(title, sub, `data-setting="${key}"`, checked);
}

/** The provider connection editor, shown inside a modal or embedded in onboarding. */
export function renderConnForm(): string {
  const f = state.connForm;
  if (!f) return '';
  const isCustom = f.presetId === 'custom';
  const hint = f.hint ?? (f.isLocal ? t('conn.hintLocal') : t('conn.hintCloud'));
  const keyPh = f.hasKey ? t('conn.apiKeyKeep') : f.isLocal ? t('conn.apiKeyOptional') : 'sk-…';
  return `<div class="conn-form">
    <div class="field-grid">
      <label class="field"><span class="field-label">${esc(t('conn.provider'))}</span>
        <select class="input" data-conn="preset">
          ${PROVIDER_PRESETS.map((p) => `<option value="${p.id}" ${p.id === f.presetId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
        </select>
      </label>
      <label class="field"><span class="field-label">${esc(t('conn.name'))}</span>
        <input class="input" type="text" data-field="name" value="${esc(f.name)}" placeholder="${esc(t('conn.namePh'))}" maxlength="60" autocomplete="off">
      </label>
      ${isCustom ? `<label class="field"><span class="field-label">API</span>
        <select class="input" data-conn="kind">
          <option value="openai" ${f.kind === 'openai' ? 'selected' : ''}>OpenAI-compatible</option>
          <option value="anthropic" ${f.kind === 'anthropic' ? 'selected' : ''}>Anthropic Messages</option>
          <option value="gemini" ${f.kind === 'gemini' ? 'selected' : ''}>Google Gemini</option>
        </select>
      </label>` : ''}
      <label class="field ${isCustom ? '' : 'field-wide'}"><span class="field-label">${esc(t('conn.baseUrl'))}</span>
        <input class="input mono" type="url" data-field="baseUrl" value="${esc(f.baseUrl)}" placeholder="https://…" spellcheck="false" autocomplete="off">
      </label>
      <label class="field field-wide"><span class="field-label">${esc(t('conn.apiKey'))}</span>
        <input class="input mono" type="password" data-field="apiKey" value="${esc(f.apiKey)}" placeholder="${esc(keyPh)}" spellcheck="false" autocomplete="new-password">
      </label>
      <div class="field field-wide"><span class="field-label">${esc(t('conn.model'))}</span>
        <div class="model-row">
          <input class="input mono" type="text" data-field="model" value="${esc(f.model)}" placeholder="${esc(t('conn.modelPh'))}" list="conn-models" spellcheck="false" autocomplete="off">
          <datalist id="conn-models">${f.models.map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist>
          <button type="button" class="btn subtle" data-action="conn-fetch" ${f.fetching ? 'disabled' : ''}>${icon('refresh', 15)} ${esc(f.fetching ? t('conn.fetching') : t('conn.fetch'))}</button>
        </div>
        ${f.models.length > 0 ? `<select class="input" data-field="model-select"><option value="">${esc(t('conn.chooseModel'))}</option>${f.models.map((m) => `<option value="${esc(m)}" ${m === f.model ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select>` : ''}
        ${f.fetchMsg ? `<div class="field-msg ${f.fetchOk ? 'ok' : 'warn'}">${esc(f.fetchMsg)}</div>` : ''}
      </div>
      <div class="field-wide">
        ${switchRow(t('conn.vision'), t('conn.visionSub'), 'data-conn="vision"', f.vision)}
      </div>
    </div>
    <div class="conn-hint">${icon('info', 14)}<span>${esc(hint)}</span></div>
    ${f.error ? `<div class="form-error">${icon('alert', 15)}<span>${esc(f.error)}</span></div>` : ''}
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-action="conn-cancel">${esc(t('common.cancel'))}</button>
      <button type="button" class="btn primary" data-action="conn-save" ${f.saving ? 'disabled' : ''}>${esc(f.saving ? t('conn.saving') : t('conn.save'))}</button>
    </div>
  </div>`;
}

export function localStamp(ts: number): string {
  return lang() === 'tr' ? `${new Date(ts).toLocaleString('tr-TR')}` : `${new Date(ts).toLocaleString('en-US')}`;
}
