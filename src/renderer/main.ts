// Main window entry: wires the preload event stream to the renderer state and views.
import type { AppEvent, Bootstrap } from '../shared/types.ts';
import { call, onEvent } from './api.ts';
import { applyBootstrap, applyStatus, showOnboarding, state, toast, toastError } from './state.ts';
import { renderApp } from './render.ts';
import { onChange, onClick, onInput, onKeyDown } from './actions.ts';

function handleEvent(ev: AppEvent): void {
  switch (ev.type) {
    case 'bootstrap': {
      applyBootstrap(ev.payload);
      renderApp();
      break;
    }
    case 'task': {
      const next = ev.payload;
      const isNewTask = Boolean(next && (!state.task || state.task.id !== next.id));
      if (next) {
        if (isNewTask) {
          state.screenshot = null;
          // Bring the card to the top of the home page once, so the plan, feed and result unfold in view.
          if (state.page === 'home' && !showOnboarding()) state.scrollTaskId = next.id;
        }
        state.task = next;
      } else {
        state.task = null;
      }
      // Optimistically refresh the status fields derived from the task.
      if (state.status) {
        state.status = {
          ...state.status,
          task: next,
          running: Boolean(next && (next.status === 'running' || next.status === 'awaiting-approval')),
        };
      }
      renderApp();
      break;
    }
    case 'status': {
      applyStatus(ev.payload);
      renderApp();
      break;
    }
    case 'toast': {
      toast(ev.payload.kind, ev.payload.text);
      break;
    }
    case 'voice': {
      state.voice = ev.payload;
      if (state.status) state.status = { ...state.status, voice: ev.payload };
      renderApp();
      break;
    }
    case 'transcript': {
      if (ev.payload.target === 'composer') {
        state.draft = ev.payload.text;
        if (!showOnboarding()) {
          state.page = 'home';
          state.pendingFocus = 'composer-input';
        }
        renderApp();
      } else {
        state.draft = '';
        renderApp();
      }
      break;
    }
    case 'download': {
      state.whisper = ev.payload;
      if (state.status) state.status = { ...state.status, whisper: ev.payload };
      renderApp();
      break;
    }
    case 'screenshot': {
      state.screenshot = ev.payload;
      renderApp();
      break;
    }
    default:
      // confirm / overlay / bar events belong to other windows.
      break;
  }
}

async function boot(): Promise<void> {
  try {
    document.documentElement.dataset.platform = window.skyfall?.platform ?? '';
  } catch {
    /* ignore */
  }
  onEvent(handleEvent);
  document.addEventListener('click', onClick);
  document.addEventListener('input', onInput);
  document.addEventListener('change', onChange);
  document.addEventListener('keydown', onKeyDown);
  renderApp();
  try {
    const b = await call<Bootstrap>('app.bootstrap');
    applyBootstrap(b, true);
    renderApp();
    window.setTimeout(() => {
      if (!state.boot || showOnboarding() || state.modal) return;
      if (state.page !== 'home') return;
      const input = document.getElementById('composer-input') as HTMLTextAreaElement | null;
      if (input && !input.disabled && document.activeElement === document.body) input.focus();
    }, 80);
  } catch (e) {
    toastError(e);
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => void boot());
else void boot();
