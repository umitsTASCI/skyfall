// First-run setup: welcome, AI connection, privacy & default mode, ready.
import { esc, icon } from './dom.ts';
import { modeCards, prettyKeys, renderConnForm, switchRow } from './components.ts';
import { activeConnection, settings, state, t } from './state.ts';

const PRESET_CHOICES: { id: string; name: string; icon: string; note: string; noteKey?: string }[] = [
  { id: 'openai', name: 'OpenAI', icon: 'sparkle', note: 'GPT models' },
  { id: 'anthropic', name: 'Anthropic', icon: 'cpu', note: 'Claude models' },
  { id: 'gemini', name: 'Google Gemini', icon: 'globe', note: 'Gemini models' },
  { id: 'openrouter', name: 'OpenRouter', icon: 'arrow', note: 'Many models, one key' },
  { id: 'ollama', name: 'Ollama (local)', icon: 'monitor', note: '127.0.0.1:11434', noteKey: 'onb.w2.useLocal' },
  { id: 'custom', name: 'Custom', icon: 'key', note: 'OpenAI-compatible' },
];

function stepWelcome(): string {
  const features = [
    { icon: 'mic', title: t('onb.w1.f1t'), sub: t('onb.w1.f1d') },
    { icon: 'eye', title: t('onb.w1.f2t'), sub: t('onb.w1.f2d') },
    { icon: 'shield', title: t('onb.w1.f3t'), sub: t('onb.w1.f3d') },
  ];
  return `<div class="onb-eyebrow">${esc(t('onb.w1.eyebrow'))}</div>
    <h1 class="onb-title">${esc(t('onb.w1.title'))}</h1>
    <p class="onb-sub">${esc(t('onb.w1.sub'))}</p>
    <div class="onb-features">
      ${features
        .map(
          (f) => `<div class="onb-feature"><div class="onb-feature-ico">${icon(f.icon, 19)}</div><div><div class="onb-feature-title">${esc(f.title)}</div><div class="onb-feature-sub">${esc(f.sub)}</div></div></div>`,
        )
        .join('')}
    </div>`;
}

function stepAi(): string {
  const active = activeConnection();
  let body = '';
  if (state.connCtx === 'onboarding' && state.connForm) {
    body = `<div class="onb-setup">
      <div class="onb-setup-head">${icon('sparkle', 15)}<span>${esc(t('onb.w2.quick'))}</span></div>
      ${renderConnForm()}
    </div>`;
  } else if (active && !state.onbPickAgain) {
    body = `<div class="onb-connected">
        <div class="onb-connected-ico">${icon('check', 24)}</div>
        <div>
          <div class="onb-connected-name">${esc(t('onb.w2.saved', { name: active.name }))}</div>
          <div class="onb-connected-sub">${esc(t('onb.w2.connectedSub', { model: active.model }))}</div>
        </div>
      </div>
      <div class="onb-connected-actions">
        <button type="button" class="btn subtle small" data-action="onb-add-another">${icon('plus', 14)} ${esc(t('onb.w2.addAnother'))}</button>
      </div>`;
  } else {
    body = `<div class="onb-pick-title">${esc(t('onb.w2.pickTitle'))}</div>
      <p class="onb-pick-sub">${esc(t('onb.w2.pickSub'))}</p>
      <div class="provider-grid">
        ${PRESET_CHOICES.map((item) => {
          const name = item.id === 'ollama' ? t('onb.w2.useLocal') : item.name;
          return `<button type="button" class="provider-tile" data-action="onb-pick" data-preset="${item.id}">
              <span class="provider-tile-ico">${icon(item.icon, 19)}</span>
              <span class="provider-tile-name">${esc(name)}</span>
              <span class="provider-tile-note">${esc(item.note)}</span>
            </button>`;
        }).join('')}
      </div>
      ${!active ? `<div class="onb-later-row"><button type="button" class="link-btn" data-action="onb-later">${esc(t('onb.w2.later'))}</button></div>` : ''}`;
  }
  return `<div class="onb-eyebrow">${esc(t('onb.w2.eyebrow'))}</div>
    <h1 class="onb-title">${esc(t('onb.w2.title'))}</h1>
    <p class="onb-sub">${esc(t('onb.w2.sub'))}</p>
    ${body}`;
}

function stepPrivacy(): string {
  const s = settings();
  return `<div class="onb-eyebrow">${esc(t('onb.w3.eyebrow'))}</div>
    <h1 class="onb-title">${esc(t('onb.w3.title'))}</h1>
    <p class="onb-sub">${esc(t('onb.w3.sub'))}</p>
    <div class="card onb-perms">
      ${switchRow(t('voice.consent'), t('voice.consentSub'), 'data-setting="audioConsent"', s.audioConsent)}
      <div class="divider"></div>
      ${switchRow(t('privacy.localOnly'), t('privacy.localOnlySub'), 'data-setting="localOnly"', s.localOnly)}
      <div class="divider"></div>
      ${switchRow(t('privacy.vision'), t('privacy.visionSub'), 'data-setting="cloudVisionConsent"', s.cloudVisionConsent)}
    </div>
    <div class="onb-mode-title">${esc(t('onb.w3.modeTitle'))}</div>
    ${modeCards(s.mode, 'mode')}
    <p class="onb-tip">${icon('info', 13)} ${esc(t('onb.w3.tip'))}</p>`;
}

function stepReady(): string {
  const active = activeConnection();
  const s = settings();
  const bar = s.quickBarShortcut ? `<kbd>${esc(prettyKeys(s.quickBarShortcut))}</kbd>` : `<span class="muted">${esc(t('home.hint.off'))}</span>`;
  const examples = [t('home.ex1'), t('home.ex2'), t('home.ex3')];
  return `<div class="onb-eyebrow">${esc(t('onb.w4.eyebrow'))}</div>
    <h1 class="onb-title">${esc(t('onb.w4.title'))}</h1>
    <p class="onb-sub">${t('onb.w4.sub', { bar })}</p>
    <div class="notice ${active ? 'ok' : 'warm'}">${icon(active ? 'check' : 'info', 16)}<span>${esc(active ? t('onb.w4.aiReady', { name: active.name }) : t('onb.w4.noAi'))}</span></div>
    <div class="onb-try">
      <div class="examples-label">${esc(t('home.examples.label'))}</div>
      <div class="onb-try-list">
        ${examples.map((p) => `<button type="button" class="onb-try-item" data-action="onb-example" data-prompt="${esc(p)}"><span>${esc(p)}</span>${icon('arrow', 14)}</button>`).join('')}
      </div>
    </div>`;
}

export function renderOnboarding(): string {
  const step = Math.max(0, Math.min(3, state.onbStep));
  const active = activeConnection();
  const bodies = [stepWelcome, stepAi, stepPrivacy, stepReady];
  const body = bodies[step]();
  let footLeft = '';
  let footRight = '';
  if (step === 0) {
    footLeft = `<button type="button" class="btn ghost" data-action="onb-skip">${esc(t('onb.skip'))}</button>`;
    footRight = `<button type="button" class="btn primary" data-action="onb-next">${esc(t('onb.next'))}${icon('arrow', 15)}</button>`;
  } else {
    footLeft = `<button type="button" class="btn ghost" data-action="onb-back">${icon('arrow', 15, 'flip')} ${esc(t('onb.back'))}</button>`;
    if (step === 3) {
      footRight = `<button type="button" class="btn primary" data-action="onb-finish">${esc(t('onb.finish'))}</button>`;
    } else if (step === 1 && !active) {
      footRight = `<span class="onb-foot-hint">${esc(t('onb.w2.needOne'))}</span>`;
    } else {
      footRight = `<button type="button" class="btn primary" data-action="onb-next">${esc(t('onb.next'))}${icon('arrow', 15)}</button>`;
    }
  }
  return `<div class="onb">
    <div class="onb-aurora" aria-hidden="true"></div>
    <div class="onb-shell">
      <header class="onb-top">
        <div class="onb-brand"><span class="onb-logo"><img src="assets/logo.svg" alt=""></span><span>Skyfall</span></div>
        <div class="onb-top-right">
          <span class="onb-step-label">${esc(t('onb.step', { n: step + 1 }))}</span>
          ${step > 0 ? `<button type="button" class="link-btn subtle" data-action="onb-skip">${esc(t('onb.skip'))}</button>` : ''}
        </div>
      </header>
      <div class="onb-progress" aria-hidden="true">${[0, 1, 2, 3].map((i) => `<span class="onb-dot ${i === step ? 'active' : ''} ${i < step ? 'done' : ''}"></span>`).join('')}</div>
      <div class="onb-body">${body}</div>
      <footer class="onb-foot">
        <div class="onb-foot-left">${footLeft}</div>
        <div class="onb-foot-right">${footRight}</div>
      </footer>
    </div>
  </div>`;
}
