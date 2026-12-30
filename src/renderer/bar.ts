// Quick bar: a small floating composer above other apps (global shortcut).
import type { AppEvent, AppStatus, Bootstrap, TaskRun, UiLanguage, VoiceState } from '../shared/types.ts';
import { translate } from '../shared/i18n.ts';
import { cleanError, icon } from './dom.ts';
import { call, onEvent } from './api.ts';

const root = document.getElementById('bar') as HTMLElement;

root.innerHTML = `<div class="bar-card" id="card">
  <div class="bar-aurora" aria-hidden="true"></div>
  <div class="bar-main">
    <span class="bar-mark"><img src="assets/logo.svg" alt=""></span>
    <input id="bar-input" class="bar-input" type="text" autocomplete="off" spellcheck="false" maxlength="4000" />
    <button type="button" class="bar-mic" id="bar-mic"></button>
    <button type="button" class="bar-send" id="bar-send"></button>
  </div>
  <div class="bar-foot">
    <span class="bar-dot" id="bar-dot"></span>
    <span class="bar-status" id="bar-status"></span>
    <div class="bar-foot-right">
      <button type="button" class="bar-stop" id="bar-stop" hidden></button>
      <kbd class="bar-esc" id="bar-esc">Esc</kbd>
    </div>
  </div>
</div>`;

const card = document.getElementById('card') as HTMLElement;
const input = document.getElementById('bar-input') as HTMLInputElement;
const mic = document.getElementById('bar-mic') as HTMLButtonElement;
const sendBtn = document.getElementById('bar-send') as HTMLButtonElement;
const statusEl = document.getElementById('bar-status') as HTMLElement;
const dot = document.getElementById('bar-dot') as HTMLElement;
const stopBtn = document.getElementById('bar-stop') as HTMLButtonElement;
const escKbd = document.getElementById('bar-esc') as HTMLElement;

let language: UiLanguage = navigator.language.toLowerCase().startsWith('tr') ? 'tr' : 'en';
let armed = true;
let running = false;
let runningPrompt = '';
let listening = false;
let transcribing = false;
let busySend = false;
let flashText = '';
let flashKind: 'info' | 'error' = 'error';
let flashTimer = 0;

function t(key: string, vars?: Record<string, string | number>): string {
  return translate(language, key, vars);
}

function applyTheme(): void {
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

function sync(): void {
  card.classList.toggle('listening', listening);
  card.classList.toggle('transcribing', transcribing);
  card.classList.toggle('disarmed', !armed);
  card.classList.toggle('running', running && !listening && !transcribing);

  const locked = !armed || listening || transcribing;
  input.disabled = locked;
  input.placeholder = listening
    ? t('bar.listening')
    : transcribing
      ? t('bar.transcribing')
      : !armed
        ? t('bar.disarmed')
        : t('bar.placeholder');

  mic.disabled = transcribing || !armed;
  mic.classList.toggle('live', listening);
  mic.innerHTML = transcribing ? '<span class="spinner"></span>' : icon(listening ? 'stop' : 'mic', 18);
  mic.title = listening ? t('bar.stop') : t('composer.mic');

  sendBtn.disabled = locked || busySend || !input.value.trim();
  sendBtn.title = t('bar.send');
  sendBtn.innerHTML = busySend ? '<span class="spinner"></span>' : icon('send', 17);

  stopBtn.hidden = !running || listening || transcribing;
  stopBtn.textContent = t('bar.stop');
  escKbd.textContent = 'Esc';

  let text = '';
  let cls = '';
  if (flashText) {
    text = flashText;
    cls = flashKind === 'error' ? 'error' : 'info';
  } else if (listening) {
    text = t('bar.listening');
    cls = 'live';
  } else if (transcribing) {
    text = t('bar.transcribing');
    cls = 'live';
  } else if (!armed) {
    text = t('bar.disarmed');
    cls = 'warn';
  } else if (running) {
    text = runningPrompt ? `${t('bar.running')} · ${runningPrompt}` : t('bar.running');
    cls = 'running';
  }
  statusEl.textContent = text;
  statusEl.className = `bar-status ${cls}`;
  dot.className = `bar-dot ${cls}`;
  dot.hidden = !cls;
}

function flash(kind: 'info' | 'error', text: string): void {
  flashKind = kind;
  flashText = text;
  window.clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => {
    flashText = '';
    sync();
  }, 5200);
  sync();
}

function applyStatusPartial(s: AppStatus): void {
  armed = s.armed;
  running = s.running;
  runningPrompt = s.task?.prompt ?? '';
  const v: VoiceState = s.voice;
  listening = Boolean(v?.listening);
  transcribing = Boolean(v?.transcribing);
}

function applyTask(task: TaskRun | null): void {
  running = Boolean(task && (task.status === 'running' || task.status === 'awaiting-approval'));
  runningPrompt = task?.prompt ?? '';
}

async function refresh(): Promise<void> {
  try {
    const b = await call<Bootstrap>('app.bootstrap');
    language = b.settings.language === 'tr' ? 'tr' : 'en';
    armed = b.status.armed;
    applyTask(b.status.task);
    running = b.status.running;
    runningPrompt = b.status.task?.prompt ?? '';
    listening = Boolean(b.status.voice?.listening);
    transcribing = Boolean(b.status.voice?.transcribing);
    applyTheme();
  } catch {
    /* keep previous state */
  }
  sync();
}

async function hide(): Promise<void> {
  try {
    await call('bar.hide');
  } catch {
    /* ignore */
  }
}

function focusInput(): void {
  window.requestAnimationFrame(() => {
    try {
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    } catch {
      /* ignore */
    }
  });
}

async function send(): Promise<void> {
  const text = input.value.trim();
  if (!text || !armed || listening || transcribing || busySend) return;
  busySend = true;
  flashText = '';
  sync();
  try {
    const run = await call<TaskRun | null>('task.start', { prompt: text });
    busySend = false;
    if (run) {
      input.value = '';
      running = run.status === 'running' || run.status === 'awaiting-approval';
      runningPrompt = run.prompt;
      sync();
      await hide();
    } else {
      sync();
    }
  } catch (e) {
    busySend = false;
    flash('error', cleanError(e));
  }
}

async function toggleMic(): Promise<void> {
  if (transcribing || !armed) return;
  try {
    if (listening) {
      await call('voice.stop');
      return;
    }
    const res = await call<{ ok: boolean; error?: string }>('voice.start', { target: 'task' });
    if (!res.ok) flash('error', res.error || t('toast.voiceNotReady'));
  } catch (e) {
    flash('error', cleanError(e));
  }
}

async function cancelVoiceAndHide(): Promise<void> {
  if (listening || transcribing) {
    try {
      await call('voice.cancel');
    } catch {
      /* ignore */
    }
  }
  await hide();
}

input.addEventListener('input', () => sync());
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void send();
  }
});
sendBtn.addEventListener('click', () => void send());
mic.addEventListener('click', () => void toggleMic());
stopBtn.addEventListener('click', () => {
  void call('task.stop').catch(() => {});
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    void cancelVoiceAndHide();
  }
});

window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

onEvent((ev: AppEvent) => {
  switch (ev.type) {
    case 'status':
      applyStatusPartial(ev.payload);
      sync();
      break;
    case 'voice':
      listening = Boolean(ev.payload.listening);
      transcribing = Boolean(ev.payload.transcribing);
      sync();
      break;
    case 'task':
      applyTask(ev.payload);
      sync();
      break;
    case 'toast':
      flash(ev.payload.kind === 'error' ? 'error' : 'info', ev.payload.text);
      break;
    case 'transcript':
      input.value = '';
      void hide();
      break;
    case 'bar':
      if (ev.payload.shown) {
        input.value = '';
        busySend = false;
        flashText = '';
        window.clearTimeout(flashTimer);
        void refresh().then(() => focusInput());
      }
      break;
    default:
      break;
  }
});

applyTheme();
void refresh().then(() => focusInput());
