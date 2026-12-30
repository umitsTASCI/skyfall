// Settings page: AI connections, behaviour, voice, privacy, appearance and about.
import type { Accent, ConnectionView, Mode, SttEngine, UiLanguage } from '../shared/types.ts';
import { MODES } from '../shared/types.ts';
import { PROVIDER_PRESETS } from '../shared/presets.ts';
import { esc, icon } from './dom.ts';
import { badge, modeCards, modeIcon, prettyKeys, switchRow } from './components.ts';
import { state, t } from './state.ts';
import type { SettingsSection } from './state.ts';

const TABS: { id: SettingsSection; icon: string; key: string }[] = [
  { id: 'ai', icon: 'sparkle', key: 'tab.ai' },
  { id: 'behaviour', icon: 'settings', key: 'tab.behaviour' },
  { id: 'voice', icon: 'mic', key: 'tab.voice' },
  { id: 'privacy', icon: 'shield', key: 'tab.privacy' },
  { id: 'look', icon: 'sun', key: 'tab.look' },
  { id: 'about', icon: 'info', key: 'tab.about' },
];

export function settingsTabs(): string {
  return `<div class="tabs" role="tablist">
    ${TABS.map(
      (tab) => `<button type="button" role="tab" aria-selected="${state.settingsSection === tab.id}" class="tab ${state.settingsSection === tab.id ? 'active' : ''}" data-action="settings-tab" data-tab="${tab.id}">${icon(tab.icon, 15)}<span>${esc(t(tab.key))}</span></button>`,
    ).join('')}
  </div>`;
}

function sectionHead(titleKey: string, subKey: string, right = ''): string {
  return `<div class="section-head"><div><h2>${esc(t(titleKey))}</h2><p>${esc(t(subKey))}</p></div>${right ? `<div class="section-head-right">${right}</div>` : ''}</div>`;
}

// ---- AI --------------------------------------------------------------------------------

function renderConnCard(c: ConnectionView): string {
  const active = state.boot!.settings.activeConnectionId === c.id;
  const testing = state.connTesting === c.id;
  const test = state.connTest && state.connTest.id === c.id ? state.connTest : null;
  return `<article class="card conn-card ${active ? 'is-active' : ''}">
    <div class="conn-main">
      <div class="conn-ico">${icon(c.isLocal ? 'cpu' : 'sparkle', 20)}</div>
      <div class="conn-info">
        <div class="conn-title-row">
          <span class="conn-name">${esc(c.name)}</span>
          ${active ? badge(t('ai.active'), 'accent') : ''}
          ${c.isLocal ? badge(t('ai.local'), 'info') : ''}
          ${c.vision ? badge(t('ai.vision'), 'neutral') : badge(t('ai.visionOff'), 'neutral')}
          ${c.hasKey ? badge(t('ai.keySaved'), 'success') : badge(t('ai.noKey'), 'neutral')}
        </div>
        <div class="conn-sub"><span class="mono">${esc(c.model)}</span><span class="sep">·</span><span class="mono">${esc(c.baseUrl)}</span></div>
        ${test ? `<div class="test-result ${test.ok ? 'ok' : 'fail'}">${icon(test.ok ? 'check' : 'alert', 14)}<span>${esc(test.ok ? t('ai.testOk', { text: test.text }) : t('conn.testFail', { msg: test.text }))}</span></div>` : ''}
      </div>
    </div>
    <div class="conn-actions">
      ${!active ? `<button type="button" class="btn subtle small" data-action="conn-use" data-id="${esc(c.id)}">${esc(t('ai.use'))}</button>` : ''}
      <button type="button" class="btn ghost small" data-action="conn-test" data-id="${esc(c.id)}" ${testing ? 'disabled' : ''}>${testing ? `<span class="spinner"></span> ${esc(t('ai.testing'))}` : `${icon('wave', 14)} ${esc(t('ai.test'))}`}</button>
      <button type="button" class="icon-btn small" data-action="conn-edit" data-id="${esc(c.id)}" title="${esc(t('ai.edit'))}">${icon('edit', 16)}</button>
      <button type="button" class="icon-btn small danger" data-action="conn-delete" data-id="${esc(c.id)}" title="${esc(t('ai.delete'))}">${icon('trash', 16)}</button>
    </div>
  </article>`;
}

function renderAiSection(): string {
  const conns = state.boot!.connections;
  return `<section class="section">
    ${sectionHead('sec.ai.title', 'sec.ai.sub', `<button type="button" class="btn primary" data-action="conn-add">${icon('plus', 16)} ${esc(t('ai.add'))}</button>`)}
    ${conns.length === 0
      ? `<div class="empty"><div class="empty-ico">${icon('sparkle', 26)}</div><h3>${esc(t('ai.none.title'))}</h3><p>${esc(t('ai.none.sub'))}</p><div class="empty-action"><button type="button" class="btn primary" data-action="conn-add">${icon('plus', 16)} ${esc(t('ai.add'))}</button></div></div>`
      : `<div class="stack">${conns.map(renderConnCard).join('')}</div>`}
  </section>`;
}

// ---- Behaviour ---------------------------------------------------------------------------

function renderUpdateRow(): string {
  const upd = state.boot!.status.update ?? null;
  let text = t('beh.updatesSub');
  if (state.checkingUpdate) text = t('beh.checking');
  else if (upd?.available) text = t('beh.updateAvailable', { latest: upd.latest });
  else if (state.updateResult === 'ok') text = t('beh.upToDate');
  else if (state.updateResult === 'fail') text = t('beh.checkFailed');
  return `<div class="row setting-row">
    <div class="row-text"><div class="row-title">${esc(t('beh.updates'))}</div><div class="row-sub">${esc(text)}</div></div>
    <div class="row-buttons">
      ${upd?.available ? `<button type="button" class="btn subtle small" data-action="open-update">${icon('external', 14)} ${esc(t('beh.openRelease'))}</button>` : ''}
      <button type="button" class="btn subtle small" data-action="check-update" ${state.checkingUpdate ? 'disabled' : ''}>${icon('refresh', 14)} ${esc(t('beh.checkNow'))}</button>
    </div>
  </div>`;
}

function renderBehaviourSection(): string {
  const s = state.boot!.settings;
  const budgets = Array.from(new Set([8, 12, 16, 24, 32, 48, 64, s.maxSteps])).sort((a, b) => a - b);
  return `<section class="section">
    ${sectionHead('sec.behaviour.title', 'sec.behaviour.sub')}
    <div class="card">
      <div class="row column">
        <div class="row-text"><div class="row-title">${esc(t('beh.defaultMode'))}</div><div class="row-sub">${esc(t('beh.defaultModeSub'))}</div></div>
        ${modeCards(s.mode, 'mode')}
      </div>
      <div class="divider"></div>
      <div class="row column">
        <div class="row-text"><div class="row-title">${esc(t('beh.approvals'))}</div></div>
        <div class="choice-grid">
          <button type="button" class="choice ${s.approvals === 'risky' ? 'selected' : ''}" data-action="set-approvals" data-value="risky" aria-pressed="${s.approvals === 'risky'}">
            <span class="choice-title">${icon('shield', 15)} ${esc(t('beh.approvals.risky'))}</span><span class="choice-sub">${esc(t('beh.approvals.riskySub'))}</span>
          </button>
          <button type="button" class="choice ${s.approvals === 'all' ? 'selected' : ''}" data-action="set-approvals" data-value="all" aria-pressed="${s.approvals === 'all'}">
            <span class="choice-title">${icon('lock', 15)} ${esc(t('beh.approvals.all'))}</span><span class="choice-sub">${esc(t('beh.approvals.allSub'))}</span>
          </button>
        </div>
      </div>
      <div class="divider"></div>
      <div class="row setting-row">
        <div class="row-text"><div class="row-title">${esc(t('beh.maxSteps'))}</div><div class="row-sub">${esc(t('beh.maxStepsSub'))}</div></div>
        <select class="input compact-input" data-setting-number="maxSteps">
          ${budgets.map((n) => `<option value="${n}" ${n === s.maxSteps ? 'selected' : ''}>${n}</option>`).join('')}
        </select>
      </div>
      <div class="divider"></div>
      ${switchRow(t('beh.showNumbers'), t('beh.showNumbersSub'), 'data-setting="showNumbers"', s.showNumbers)}
      <div class="divider"></div>
      ${switchRow(t('beh.captureBorder'), t('beh.captureBorderSub'), 'data-setting="captureBorder"', s.captureBorder)}
      <div class="divider"></div>
      <div class="row column">
        <div class="row-text"><div class="row-title">${esc(t('beh.custom'))}</div><div class="row-sub">${esc(t('beh.customSub'))}</div></div>
        <textarea class="input" rows="3" maxlength="1200" data-setting-text="customInstructions" placeholder="${esc(t('beh.customPh'))}">${esc(s.customInstructions)}</textarea>
      </div>
    </div>
    <div class="card">
      ${switchRow(t('beh.tray'), t('beh.traySub'), 'data-setting="minimizeToTray"', s.minimizeToTray)}
      <div class="divider"></div>
      ${switchRow(t('beh.launch'), t('beh.launchSub'), 'data-setting="launchAtLogin"', s.launchAtLogin)}
      <div class="divider"></div>
      ${renderUpdateRow()}
    </div>
  </section>`;
}

// ---- Voice ---------------------------------------------------------------------------------

function renderWhisperCard(): string {
  const w = state.whisper;
  const status = w.downloading
    ? badge(t('voice.whisper.downloading', { p: w.progress }), 'accent')
    : w.installed
      ? badge(t('voice.whisper.installed'), 'success')
      : badge(t('voice.whisper.notInstalled'), 'neutral');
  return `<div class="whisper-card">
    <div class="whisper-top">
      <div class="whisper-info">
        <div class="row-title">${esc(t('voice.whisper.title'))}</div>
        <div class="row-sub">${esc(t('voice.whisper.note'))}</div>
      </div>
      ${status}
    </div>
    ${w.downloading
      ? `<div class="progress"><div class="progress-bar" style="width:${Math.max(2, Math.min(100, w.progress))}%"></div></div><div class="muted small">${esc(w.message || t('voice.whisper.downloading', { p: w.progress }))}</div>`
      : w.installed
        ? ''
        : `<div class="whisper-actions"><button type="button" class="btn subtle" data-action="whisper-install">${icon('download', 15)} ${esc(t('voice.whisper.download'))}</button></div>`}
    ${w.message && !w.downloading && !w.installed ? `<div class="form-error">${icon('alert', 14)}<span>${esc(t('voice.whisper.failed', { msg: w.message }))}</span></div>` : ''}
  </div>`;
}

function renderVoiceSection(): string {
  const s = state.boot!.settings;
  const openai = state.boot!.connections.filter((c) => c.kind === 'openai');
  const engines: SttEngine[] = ['auto', 'local', 'cloud', 'off'];
  const langs = ['auto', 'tr', 'en', 'de', 'fr', 'es', 'it', 'ru', 'pt', 'ar', 'zh', 'ja', 'ko'];
  const rate = s.speechRate;
  return `<section class="section">
    ${sectionHead('sec.voice.title', 'sec.voice.sub')}
    <div class="card">
      ${switchRow(t('voice.consent'), t('voice.consentSub'), 'data-setting="audioConsent"', s.audioConsent)}
      <div class="divider"></div>
      <div class="row two-col">
        <label class="field"><span class="field-label">${esc(t('voice.engine'))}</span>
          <select class="input" data-stt="engine">
            ${engines.map((e) => `<option value="${e}" ${s.stt.engine === e ? 'selected' : ''}>${esc(t('voice.engine.' + e))}</option>`).join('')}
          </select>
        </label>
        <label class="field"><span class="field-label">${esc(t('voice.language'))}</span>
          <select class="input" data-stt="language">
            ${langs.map((l) => `<option value="${l}" ${s.stt.language === l ? 'selected' : ''}>${esc(t('voice.lang.' + l))}</option>`).join('')}
          </select>
        </label>
      </div>
      ${s.stt.engine === 'cloud'
        ? `<div class="row two-col">
            <label class="field"><span class="field-label">${esc(t('voice.cloudConn'))}</span>
              ${openai.length === 0
                ? `<div class="muted small">${esc(t('voice.cloudConnNone'))}</div>`
                : `<select class="input" data-stt="cloudConnectionId">
                    <option value="" ${!s.stt.cloudConnectionId ? 'selected' : ''}>${esc(t('voice.cloudConnAuto'))}</option>
                    ${openai.map((c) => `<option value="${esc(c.id)}" ${s.stt.cloudConnectionId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
                  </select>`}
            </label>
            <label class="field"><span class="field-label">${esc(t('voice.cloudModel'))}</span>
              <input class="input mono" type="text" data-stt-text="cloudModel" value="${esc(s.stt.cloudModel)}" placeholder="whisper-1" spellcheck="false" autocomplete="off">
            </label>
          </div>`
        : ''}
    </div>
    <div class="card">${renderWhisperCard()}</div>
    <div class="card">
      <div class="shortcut-row">
        <div class="row-text"><div class="row-title">${esc(t('voice.ptt'))}</div><div class="row-sub">${esc(t('voice.pttSub'))}</div></div>
        <div class="shortcut-input">
          <input class="input mono" type="text" data-shortcut="pttShortcut" value="${esc(s.pttShortcut)}" placeholder="${esc(t('voice.shortcutPlaceholder'))}" spellcheck="false" autocomplete="off">
          <button type="button" class="btn ghost small" data-action="shortcut-off" data-key="pttShortcut">${esc(t('voice.shortcutOff'))}</button>
        </div>
      </div>
      <div class="divider"></div>
      <div class="shortcut-row">
        <div class="row-text"><div class="row-title">${esc(t('voice.bar'))}</div><div class="row-sub">${esc(t('voice.barSub'))}</div></div>
        <div class="shortcut-input">
          <input class="input mono" type="text" data-shortcut="quickBarShortcut" value="${esc(s.quickBarShortcut)}" placeholder="Control+Shift+Space" spellcheck="false" autocomplete="off">
          <button type="button" class="btn ghost small" data-action="shortcut-off" data-key="quickBarShortcut">${esc(t('voice.shortcutOff'))}</button>
        </div>
      </div>
    </div>
    <div class="card">
      ${switchRow(t('voice.speak'), t('voice.speakSub'), 'data-setting="speakReplies"', s.speakReplies)}
      <div class="divider"></div>
      <div class="row two-col">
        <label class="field"><span class="field-label">${esc(t('voice.voice'))}</span>
          <div class="model-row">
            <select class="input" data-speak-voice>
              <option value="" ${!s.speechVoice ? 'selected' : ''}>${esc(t('voice.voiceDefault'))}</option>
              ${state.voices.map((v) => `<option value="${esc(v)}" ${s.speechVoice === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}
              ${s.speechVoice && !state.voices.includes(s.speechVoice) ? `<option value="${esc(s.speechVoice)}" selected>${esc(s.speechVoice)}</option>` : ''}
            </select>
            <button type="button" class="btn subtle small" data-action="voice-refresh" title="${esc(t('voice.refresh'))}" ${state.voicesLoading ? 'disabled' : ''}>${icon('refresh', 15)}</button>
          </div>
        </label>
        <div class="field"><span class="field-label">${esc(t('voice.rate'))} <span class="muted" id="rate-val">${rate > 0 ? `+${rate}` : rate}</span></span>
          <input type="range" min="-5" max="5" step="1" value="${rate}" data-rate>
        </div>
      </div>
      <div class="row setting-row">
        <div class="row-sub">${esc(t('voice.test'))}</div>
        <button type="button" class="btn subtle small" data-action="voice-test" ${state.voiceTesting ? 'disabled' : ''}>${state.voiceTesting ? `<span class="spinner"></span> ${esc(t('voice.testing'))}` : `${icon('volume', 15)} ${esc(t('voice.test'))}`}</button>
      </div>
    </div>
  </section>`;
}

// ---- Privacy ---------------------------------------------------------------------------------

function renderPrivacySection(): string {
  const s = state.boot!.settings;
  const dir = state.appInfo?.dataDir ?? '';
  return `<section class="section">
    ${sectionHead('sec.privacy.title', 'sec.privacy.sub')}
    <div class="card">
      ${switchRow(t('privacy.localOnly'), t('privacy.localOnlySub'), 'data-setting="localOnly"', s.localOnly)}
      <div class="divider"></div>
      ${switchRow(t('privacy.vision'), t('privacy.visionSub'), 'data-setting="cloudVisionConsent"', s.cloudVisionConsent)}
    </div>
    <div class="card">
      <div class="row setting-row">
        <div class="row-text"><div class="row-title">${esc(t('privacy.path'))}</div><div class="row-sub mono">${esc(dir || '…')}</div></div>
        <button type="button" class="btn subtle small" data-action="open-data-dir">${icon('folder', 15)} ${esc(t('privacy.openFolder'))}</button>
      </div>
      <div class="divider"></div>
      <div class="row setting-row">
        <div class="row-text"><div class="row-title">${esc(t('privacy.export'))}</div><div class="row-sub">${esc(t('privacy.exportSub'))}</div></div>
        <button type="button" class="btn subtle small" data-action="config-export">${icon('download', 15)} ${esc(t('privacy.export'))}</button>
      </div>
      <div class="divider"></div>
      <div class="row setting-row">
        <div class="row-text"><div class="row-title">${esc(t('privacy.import'))}</div><div class="row-sub">${esc(t('privacy.importSub'))}</div></div>
        <button type="button" class="btn subtle small" data-action="config-import">${icon('folder', 15)} ${esc(t('privacy.import'))}</button>
      </div>
    </div>
    <div class="assurance-list">
      <div class="assurance">${icon('lock', 16)}<span>${esc(t('privacy.keys'))}</span></div>
      <div class="assurance">${icon('shield', 16)}<span>${esc(t('privacy.telemetry'))}</span></div>
    </div>
  </section>`;
}

// ---- Appearance ---------------------------------------------------------------------------------

function renderLookSection(): string {
  const s = state.boot!.settings;
  const themes: { id: 'system' | 'light' | 'dark'; icon: string }[] = [
    { id: 'system', icon: 'monitor' },
    { id: 'light', icon: 'sun' },
    { id: 'dark', icon: 'moon' },
  ];
  const accents: Accent[] = ['azure', 'violet', 'aqua', 'rose'];
  const langs: UiLanguage[] = ['en', 'tr'];
  return `<section class="section">
    ${sectionHead('sec.look.title', 'sec.look.sub')}
    <div class="card">
      <div class="row setting-row">
        <div class="row-text"><div class="row-title">${esc(t('look.theme'))}</div></div>
        <div class="segmented">
          ${themes.map((th) => `<button type="button" class="seg ${s.theme === th.id ? 'active' : ''}" data-action="set-theme" data-value="${th.id}">${icon(th.icon, 14)}<span>${esc(t('look.theme.' + th.id))}</span></button>`).join('')}
        </div>
      </div>
      <div class="divider"></div>
      <div class="row setting-row">
        <div class="row-text"><div class="row-title">${esc(t('look.accent'))}</div></div>
        <div class="swatches">
          ${accents.map((a) => `<button type="button" class="swatch ${s.accent === a ? 'active' : ''}" data-action="set-accent" data-value="${a}" title="${esc(t('look.accent.' + a))}" aria-label="${esc(t('look.accent.' + a))}" aria-pressed="${s.accent === a}"><span class="swatch-dot swatch-${a}"></span><span class="swatch-label">${esc(t('look.accent.' + a))}</span></button>`).join('')}
        </div>
      </div>
      <div class="divider"></div>
      <div class="row setting-row">
        <div class="row-text"><div class="row-title">${esc(t('look.language'))}</div></div>
        <div class="segmented">
          ${langs.map((l) => `<button type="button" class="seg ${s.language === l ? 'active' : ''}" data-action="set-lang" data-value="${l}">${esc(t('look.lang.' + l))}</button>`).join('')}
        </div>
      </div>
    </div>
    <div class="preview-card">
      <div class="preview-label">${esc(t('look.preview'))}</div>
      <div class="preview-surface">
        <div class="preview-orb"></div>
        <div class="preview-title">${esc(t('home.title'))}</div>
        <div class="preview-text">${esc(t('look.previewText'))}</div>
        <div class="preview-pills"><span class="preview-pill active">Skyfall</span><span class="preview-pill">${esc(t('mode.' + s.mode + '.short'))}</span><span class="preview-pill">${esc(t('sidebar.armed'))}</span></div>
      </div>
    </div>
  </section>`;
}

// ---- About ---------------------------------------------------------------------------------------

function infoRow(label: string, valueHtml: string): string {
  return `<div class="info-row"><span class="info-label">${esc(label)}</span><span class="info-value">${valueHtml}</span></div>`;
}

function renderAboutSection(): string {
  const info = state.appInfo;
  const helperBadge = state.status?.helperReady ? badge(t('about.helperReady'), 'success') : badge(t('about.helperMissing'), 'neutral');
  return `<section class="section">
    ${sectionHead('sec.about.title', 'sec.about.sub')}
    <div class="card about-card">
      <div class="about-brand"><span class="about-logo"><img src="assets/logo.svg" alt=""></span><div><div class="about-name">Skyfall</div><div class="about-tag">${esc(t('app.tagline'))}</div></div></div>
      <div class="divider"></div>
      ${infoRow(t('about.version'), `<span class="mono">${esc(info?.version ?? state.status?.version ?? '2.0.0')}</span>`)}
      ${infoRow(t('about.runtime'), `<span class="mono">Electron ${esc(info?.electron ?? '—')} · Chromium ${esc(info?.chrome ?? '—')} · Node ${esc(info?.node ?? '—')}</span>`)}
      ${infoRow(t('about.helper'), `${helperBadge}`)}
      ${infoRow(t('about.helperPath'), `<span class="mono wrap">${esc(info?.helperPath ?? '…')}</span>`)}
      ${infoRow(t('about.dataDir'), `<span class="mono wrap">${esc(info?.dataDir ?? '…')}</span>`)}
      ${infoRow(t('about.license'), `<span>${esc(t('about.licenseVal'))}</span>`)}
    </div>
    <div class="card">
      <div class="row setting-row">
        <div class="row-text"><div class="row-title">${esc(t('about.onboarding'))}</div><div class="row-sub">${esc(t('about.onboardingSub'))}</div></div>
        <button type="button" class="btn subtle small" data-action="rerun-onboarding">${icon('refresh', 15)} ${esc(t('about.rerun'))}</button>
      </div>
      <div class="divider"></div>
      ${renderUpdateRow()}
    </div>
  </section>`;
}

export function renderSettings(): string {
  let body = '';
  switch (state.settingsSection) {
    case 'ai':
      body = renderAiSection();
      break;
    case 'behaviour':
      body = renderBehaviourSection();
      break;
    case 'voice':
      body = renderVoiceSection();
      break;
    case 'privacy':
      body = renderPrivacySection();
      break;
    case 'look':
      body = renderLookSection();
      break;
    case 'about':
      body = renderAboutSection();
      break;
  }
  return `<div class="page settings-page">
    <div class="page-head"><div><h1>${esc(t('page.settings.title'))}</h1><p>${esc(t('page.settings.sub'))}</p></div></div>
    ${settingsTabs()}
    <div class="settings-body">${body}</div>
  </div>`;
}

// Re-exported so other modules can show provider hints without importing presets separately.
export { PROVIDER_PRESETS };
export type { Mode };
