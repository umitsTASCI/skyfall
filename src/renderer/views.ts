// Page views for the main window: home (composer + task), activity, memory, routines.
import type { HistoryEntry, MemoryItem, Mode, PlanStep, Routine, TaskEvent, TaskRun } from '../shared/types.ts';
import { cleanError, esc, fmtDateTime, fmtTime, icon, relativeTime } from './dom.ts';
import { badge, emptyState, modeIcon, modeTray, pageHead, prettyKeys, statusLabel, statusTone, switchRow } from './components.ts';
import { activeConnection, isArmed, isRunning, lang, state, t } from './state.ts';

function greeting(): string {
  const h = new Date().getHours();
  if (h < 12) return t('home.greeting.morning');
  if (h < 18) return t('home.greeting.afternoon');
  return t('home.greeting.evening');
}

function examplePrompts(): string[] {
  return [t('home.ex1'), t('home.ex2'), t('home.ex3'), t('home.ex4')];
}

function renderComposer(): string {
  const s = state.boot!.settings;
  const armed = isArmed();
  const voice = state.voice;
  const listening = voice.listening;
  const transcribing = voice.transcribing;
  const bound = state.status?.boundWindow ?? null;
  const canSend = armed && !listening && !transcribing;
  const placeholder = armed ? t('composer.placeholder') : t('composer.placeholderDisarmed');
  const boundLabel = bound ? bound.title || bound.process || t('composer.anyApp') : t('composer.anyApp');
  return `<section class="composer ${armed ? '' : 'is-disarmed'} ${listening ? 'is-listening' : ''}">
    ${listening || transcribing
      ? `<div class="dictation">${listening ? '<span class="pulse-dot"></span>' : '<span class="spinner"></span>'}<span>${esc(listening ? t('composer.dictating') : t('composer.transcribing'))}</span>${listening ? `<button type="button" class="dictation-stop" data-action="mic-stop" title="${esc(t('composer.stopMic'))}">${icon('stop', 12)}</button>` : ''}</div>`
      : ''}
    <textarea id="composer-input" class="composer-input" rows="3" placeholder="${esc(placeholder)}" ${armed ? '' : 'disabled'} spellcheck="false">${esc(state.draft)}</textarea>
    <div class="composer-bar">
      <button type="button" class="bound-chip" data-action="pick-window" title="${esc(t('composer.pickApp'))}">
        ${icon('window', 15)}<span class="bound-name">${esc(bound ? t('composer.boundTo', { app: boundLabel }) : t('composer.anyApp'))}</span>${icon('chevronDown', 13)}
      </button>
      <div class="grow"></div>
      <button type="button" class="icon-btn" data-action="open-commands" title="${esc(t('composer.commands'))}">${icon('command', 18)}</button>
      <button type="button" class="icon-btn mic ${listening ? 'is-live' : ''}" data-action="mic" title="${esc(listening ? t('composer.stopMic') : t('composer.mic'))}" ${transcribing ? 'disabled' : ''}>
        ${transcribing ? '<span class="spinner"></span>' : icon(listening ? 'stop' : 'mic', 18)}
      </button>
      <button type="button" class="send-btn" data-action="send" title="${esc(t('composer.send'))}" ${canSend ? '' : 'disabled'}>${icon('send', 18)}</button>
    </div>
  </section>`;
}

function renderHints(): string {
  const s = state.boot!.settings;
  const ptt = s.pttShortcut ? `<kbd>${esc(prettyKeys(s.pttShortcut))}</kbd>` : `<span class="muted">${esc(t('home.hint.off'))}</span>`;
  const bar = s.quickBarShortcut ? `<kbd>${esc(prettyKeys(s.quickBarShortcut))}</kbd>` : `<span class="muted">${esc(t('home.hint.off'))}</span>`;
  return `<div class="hints">
    <span class="hint">${icon('mic', 13)}<span>${t('home.hint.ptt', { ptt })}</span></span>
    <span class="hint">${icon('command', 13)}<span>${t('home.hint.bar', { bar })}</span></span>
    <span class="hint">${icon('shield', 13)}<span>${esc(t('home.hint.esc'))}</span></span>
  </div>`;
}

function eventIconName(ev: TaskEvent): string {
  if (ev.kind === 'user') return 'user';
  if (ev.kind === 'assistant') return 'sparkle';
  if (ev.kind === 'annotation') return 'pen';
  if (ev.kind === 'error') return 'alert';
  if (ev.kind === 'answer') return 'check';
  if (ev.kind === 'question') return 'help';
  if (ev.kind === 'approval') return 'shield';
  if (ev.kind === 'info') return 'info';
  const map: Record<string, string> = {
    look: 'eye',
    update_plan: 'routines',
    annotate: 'pen',
    click: 'arrow',
    type_text: 'pen',
    press_keys: 'command',
    scroll: 'chevronDown',
    drag: 'arrow',
    hover: 'arrow',
    open: 'external',
    wait: 'clock',
    ask_user: 'help',
    remember: 'memory',
    finish: 'check',
  };
  return map[ev.tool ?? ''] ?? 'sparkle';
}

function renderPlan(plan: PlanStep[]): string {
  if (plan.length === 0) return `<div class="muted small">${esc(t('task.noPlan'))}</div>`;
  const activeIdx = plan.findIndex((p) => p.status === 'active');
  const items = plan
    .map((p, i) => {
      const mark =
        p.status === 'done'
          ? icon('check', 12)
          : p.status === 'failed'
            ? icon('x', 12)
            : p.status === 'active'
              ? '<span class="pulse-dot"></span>'
              : String(i + 1);
      return `<li class="plan-step ${p.status}"><span class="plan-mark">${mark}</span><span class="plan-title">${esc(p.title)}</span></li>`;
    })
    .join('');
  return `<ol class="plan">${items}</ol>${activeIdx >= 0 ? `<div class="muted small plan-pos">${esc(t('task.stepOf', { n: activeIdx + 1, total: plan.length }))}</div>` : ''}`;
}

function renderFeed(events: TaskEvent[]): string {
  const shown = events.filter((e) => e.kind !== 'user').slice(-30).reverse();
  if (shown.length === 0) return `<div class="feed-empty"><span class="dots"><i></i><i></i><i></i></span></div>`;
  return `<div class="feed">${shown
    .map(
      (ev) => `<div class="feed-item ${ev.kind} ${ev.ok === false ? 'fail' : ''}">
        <span class="feed-ico">${icon(eventIconName(ev), 14)}</span>
        <div class="feed-body">
          ${ev.title ? `<span class="feed-title">${esc(ev.title)}</span>` : ''}
          <span class="feed-text">${esc(ev.text)}</span>
        </div>
        <span class="feed-time">${esc(fmtTime(ev.ts, lang()))}</span>
      </div>`,
    )
    .join('')}</div>`;
}

export function renderTaskCard(task: TaskRun): string {
  const running = task.status === 'running' || task.status === 'awaiting-approval';
  const canResume = task.status === 'stopped' && Boolean(state.status?.canResume);
  const boundLabel = task.boundWindow ? task.boundWindow.title || task.boundWindow.process : t('task.noBound');
  const showPlan = task.plan.length > 0;
  const showFeed = task.events.some((e) => e.kind !== 'user');
  const gridClass = showPlan && showFeed ? '' : ' single';
  const meta = [
    `<span class="meta-item">${icon('window', 13)} ${esc(boundLabel)}</span>`,
    `<span class="meta-item">${icon('routines', 13)} ${esc(t('mode.' + task.mode + '.name'))}</span>`,
    `<span class="meta-item">${esc(t('task.turns', { n: task.turns }))}</span>`,
    `<span class="meta-item">${esc(t('task.actions', { n: task.toolCalls }))}</span>`,
    `<span class="meta-item">${icon('clock', 13)} ${esc(fmtTime(task.startedAt, lang()))}</span>`,
  ].join('');
  return `<section class="card task-card status-${task.status}" aria-live="polite">
    <header class="task-head">
      <div class="task-head-left">
        <span class="status-orb ${task.status}"></span>
        <div class="task-heading">
          <div class="task-kicker">${esc(t('task.title'))}</div>
          <div class="task-prompt">${esc(task.prompt)}</div>
        </div>
      </div>
      <div class="task-head-right">
        ${badge(statusLabel(task.status), statusTone(task.status))}
        ${running ? `<button type="button" class="btn subtle small" data-action="stop-task">${icon('stop', 12)} ${esc(t('task.stop'))}</button>` : ''}
        ${canResume ? `<button type="button" class="btn primary small" data-action="continue-task">${icon('play', 13)} ${esc(t('task.continue'))}</button>` : ''}
        ${!running ? `<button type="button" class="icon-btn small" data-action="dismiss-task" title="${esc(t('task.dismiss'))}">${icon('x', 16)}</button>` : ''}
      </div>
    </header>
    ${task.status === 'awaiting-approval' ? `<div class="notice warm">${icon('shield', 16)}<span>${esc(t('task.waitingApproval'))}</span></div>` : ''}
    <div class="task-meta">${meta}</div>
    ${showPlan || showFeed ? `<div class="task-grid${gridClass}">
      ${showPlan ? `<div class="task-col">
        <div class="col-title">${esc(t('task.plan'))}</div>
        ${renderPlan(task.plan)}
      </div>` : ''}
      ${showFeed ? `<div class="task-col">
        <div class="col-title">${esc(t('task.activity'))}</div>
        ${renderFeed(task.events)}
      </div>` : ''}
    </div>` : running ? `<div class="task-thinking"><span class="dots"><i></i><i></i><i></i></span><span>${esc(t('task.noPlan'))}</span></div>` : ''}
    ${task.result ? `<div class="task-result ${task.status === 'error' ? 'is-error' : ''}"><div class="col-title">${esc(t('task.result'))}</div><p>${esc(task.result)}</p></div>` : ''}
    ${task.error && !task.result ? `<div class="task-result is-error"><div class="col-title">${esc(t('task.error'))}</div><p>${esc(task.error)}</p></div>` : ''}
    ${task.error && task.result ? `<div class="task-result is-error"><div class="col-title">${esc(t('task.error'))}</div><p>${esc(task.error)}</p></div>` : ''}
    ${state.screenshot ? `<figure class="task-shot"><figcaption>${icon('eye', 14)} <span>${esc(t('task.lookSub', { time: fmtTime(state.screenshot.ts, lang()) }))}</span></figcaption><img src="${esc(state.screenshot.dataUrl)}" alt="${esc(t('task.look'))}"></figure>` : ''}
  </section>`;
}

export function renderHome(): string {
  const s = state.boot!.settings;
  const task = state.task && state.dismissedTaskId !== state.task.id ? state.task : null;
  return `<div class="page home-page">
    <section class="hero">
      <div class="eyebrow">${esc(greeting())}</div>
      <h1>${esc(t('home.title'))}</h1>
      <p class="lede">${esc(t('home.sub'))}</p>
    </section>
    <section class="composer-zone">
      ${renderComposer()}
      <div class="mode-row">
        ${modeTray(s.mode)}
        <span class="mode-desc">${esc(t('mode.' + s.mode + '.desc'))}</span>
      </div>
      ${renderHints()}
    </section>
    <section class="examples">
      <div class="examples-label">${esc(t('home.examples.label'))}</div>
      <div class="chips">
        ${examplePrompts().map((p) => `<button type="button" class="chip" data-action="example" data-prompt="${esc(p)}"><span>${esc(p)}</span>${icon('arrow', 13)}</button>`).join('')}
      </div>
    </section>
    ${task ? renderTaskCard(task) : ''}
  </div>`;
}

// ---- Activity -------------------------------------------------------------------------

function statusLabelForHistory(h: HistoryEntry): string {
  return statusLabel(h.status);
}

function renderHistoryCard(h: HistoryEntry): string {
  const meta = [fmtDateTime(h.startedAt, lang()), t('mode.' + h.mode + '.name'), t('activity.turns', { n: h.turns }), t('activity.actions', { n: h.toolCalls })];
  return `<article class="card hist-card">
    <div class="hist-top">
      <div class="hist-prompt">${esc(h.prompt)}</div>
      ${badge(statusLabelForHistory(h), statusTone(h.status))}
    </div>
    <div class="hist-meta">${meta.map((m) => `<span>${esc(m)}</span>`).join('<span class="sep">·</span>')}${h.boundApp ? `<span class="sep">·</span><span>${esc(t('activity.boundApp', { app: h.boundApp }))}</span>` : ''}</div>
    ${h.result ? `<div class="hist-block"><div class="hist-label">${esc(t('activity.result'))}</div><p>${esc(h.result)}</p></div>` : ''}
    ${h.error ? `<div class="hist-block error"><div class="hist-label">${esc(t('activity.error'))}</div><p>${esc(h.error)}</p></div>` : ''}
  </article>`;
}

export function renderActivity(): string {
  const all = state.boot!.history;
  const filter = state.activityFilter;
  const list = all.filter((h) => {
    if (filter === 'all') return true;
    if (filter === 'done') return h.status === 'done';
    if (filter === 'stopped') return h.status === 'stopped';
    return h.status === 'error';
  });
  const filters: { id: typeof filter; key: string; count: number }[] = [
    { id: 'all', key: 'activity.filter.all', count: all.length },
    { id: 'done', key: 'activity.filter.done', count: all.filter((h) => h.status === 'done').length },
    { id: 'stopped', key: 'activity.filter.stopped', count: all.filter((h) => h.status === 'stopped').length },
    { id: 'error', key: 'activity.filter.error', count: all.filter((h) => h.status === 'error').length },
  ];
  const head = pageHead(
    t('page.activity.title'),
    t('page.activity.sub'),
    all.length > 0
      ? `<button type="button" class="btn ghost small danger" data-action="clear-history">${icon('trash', 15)} ${esc(t('activity.clear'))}</button>`
      : '',
  );
  if (all.length === 0) {
    return `<div class="page">${head}${emptyState('clock', t('activity.empty.title'), t('activity.empty.sub'))}</div>`;
  }
  return `<div class="page">
    ${head}
    <div class="filter-row">
      <div class="segmented">
        ${filters.map((f) => `<button type="button" class="seg ${filter === f.id ? 'active' : ''}" data-action="activity-filter" data-filter="${f.id}">${esc(t(f.key))}<span class="seg-count">${f.count}</span></button>`).join('')}
      </div>
    </div>
    ${list.length === 0 ? `<div class="empty small-empty"><p>${esc(t('activity.empty.title'))}</p></div>` : `<div class="stack">${list.map(renderHistoryCard).join('')}</div>`}
  </div>`;
}

// ---- Memory ---------------------------------------------------------------------------

function renderMemoryCard(m: MemoryItem): string {
  if (state.editMemoryId === m.id) {
    return `<article class="card memory-card is-editing">
      <textarea id="memory-edit-input" class="input" rows="2" maxlength="500">${esc(state.editMemoryText)}</textarea>
      <div class="card-actions">
        <button type="button" class="btn ghost small" data-action="memory-edit-cancel">${esc(t('common.cancel'))}</button>
        <button type="button" class="btn primary small" data-action="memory-edit-save" data-id="${esc(m.id)}">${esc(t('memory.save'))}</button>
      </div>
    </article>`;
  }
  return `<article class="card memory-card">
    <p class="memory-text">${esc(m.text)}</p>
    <div class="memory-foot">
      <span class="muted small">${esc(relativeTime(m.createdAt, lang()))}</span>
      <div class="card-actions">
        <button type="button" class="btn ghost small" data-action="memory-edit" data-id="${esc(m.id)}">${icon('edit', 14)} ${esc(t('memory.edit'))}</button>
        <button type="button" class="btn ghost small danger" data-action="memory-delete" data-id="${esc(m.id)}">${icon('trash', 14)} ${esc(t('memory.delete'))}</button>
      </div>
    </div>
  </article>`;
}

export function renderMemory(): string {
  const s = state.boot!.settings;
  const items = state.boot!.memories;
  const countText = items.length === 1 ? t('memory.countOne') : t('memory.count', { n: items.length });
  return `<div class="page">
    ${pageHead(t('page.memory.title'), t('page.memory.sub'), `<span class="count-pill">${esc(countText)}</span>`)}
    <div class="card memory-add-card">
      ${switchRow(t('memory.enabled'), t('memory.enabledSub'), 'data-setting="memoriesEnabled"', s.memoriesEnabled)}
      <div class="divider"></div>
      <div class="add-row">
        <input id="memory-input" class="input" type="text" placeholder="${esc(t('memory.placeholder'))}" maxlength="500" autocomplete="off">
        <button type="button" class="btn primary" data-action="memory-add">${icon('plus', 15)} ${esc(t('memory.add'))}</button>
      </div>
    </div>
    ${items.length === 0
      ? emptyState('memory', t('memory.empty.title'), t('memory.empty.sub'))
      : `<div class="stack">${items.map(renderMemoryCard).join('')}</div>`}
  </div>`;
}

// ---- Routines ---------------------------------------------------------------------------

function renderRoutineCard(r: Routine): string {
  const last = r.lastRunAt ? t('routines.lastRun', { when: relativeTime(r.lastRunAt, lang()) }) : t('routines.never');
  return `<article class="card routine-card">
    <div class="routine-top">
      <div class="routine-ico">${icon(modeIcon(r.mode), 18)}</div>
      <div class="routine-info">
        <div class="routine-name">${esc(r.name)}</div>
        <div class="routine-meta">${esc(t('routines.mode', { mode: t('mode.' + r.mode + '.name') }))} · ${esc(last)}</div>
      </div>
    </div>
    <p class="routine-prompt">${esc(r.prompt)}</p>
    <div class="routine-actions">
      <button type="button" class="btn primary small" data-action="routine-run" data-id="${esc(r.id)}">${icon('play', 13)} ${esc(t('routines.run'))}</button>
      <div class="grow"></div>
      <button type="button" class="icon-btn" data-action="routine-edit" data-id="${esc(r.id)}" title="${esc(t('routines.edit'))}">${icon('edit', 16)}</button>
      <button type="button" class="icon-btn danger" data-action="routine-delete" data-id="${esc(r.id)}" title="${esc(t('routines.delete'))}">${icon('trash', 16)}</button>
    </div>
  </article>`;
}

export function renderRoutines(): string {
  const list = state.boot!.routines;
  const running = isRunning();
  return `<div class="page">
    ${pageHead(t('page.routines.title'), t('page.routines.sub'), `<button type="button" class="btn primary" data-action="routine-new">${icon('plus', 16)} ${esc(t('routines.new'))}</button>`)}
    ${list.length === 0
      ? emptyState('routines', t('routines.empty.title'), t('routines.empty.sub'), `<button type="button" class="btn primary" data-action="routine-new">${icon('plus', 16)} ${esc(t('routines.new'))}</button>`)
      : `<div class="card-grid">${list.map(renderRoutineCard).join('')}</div>`}
    ${running ? `<div class="muted small routines-note">${icon('info', 13)} ${esc(t('bar.running'))}…</div>` : ''}
  </div>`;
}

export { activeConnection, cleanError };
