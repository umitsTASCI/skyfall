// Transparent click-through overlay: capture border, numbered badges, annotations, HUD and answer card.
import type { OverlayAnnotation, OverlayState } from '../shared/types.ts';
import { esc } from './dom.ts';
import { call, onEvent } from './api.ts';

const stage = document.getElementById('stage') as HTMLElement;

function px(n: number): string {
  return `${Math.round(n * 10) / 10}px`;
}

function toneClass(tone: string | undefined): string {
  return tone === 'warm' ? 'warm' : tone === 'danger' ? 'danger' : 'brand';
}

function labelPill(text: string, tone: string, extraStyle: string, extraClass = ''): string {
  return `<div class="ann-label tone-${tone} ${extraClass}" style="${extraStyle}"><span>${esc(text)}</span></div>`;
}

function renderCapture(s: OverlayState): string {
  const c = s.capture;
  if (!c) return '';
  const { rect } = c;
  const labelInside = rect.y < 44;
  const labelStyle = labelInside
    ? `left:${px(rect.x + 10)};top:${px(rect.y + 10)};`
    : `left:${px(rect.x)};top:${px(Math.max(4, rect.y - 34))};`;
  return `<div class="capture tone-${c.tone}" style="left:${px(rect.x)};top:${px(rect.y)};width:${px(Math.max(2, rect.width))};height:${px(Math.max(2, rect.height))}">
    <i class="corner tl"></i><i class="corner tr"></i><i class="corner bl"></i><i class="corner br"></i>
  </div>${labelPill(c.label, c.tone === 'guide' ? 'guide' : c.tone, labelStyle, 'capture-label')}`;
}

function renderNumbers(s: OverlayState): string {
  return s.numbers
    .map((n) => {
      const left = Math.max(2, n.rect.x + 2);
      const top = Math.max(2, n.rect.y + 2);
      return `<div class="num" style="left:${px(left)};top:${px(top)}">${n.num}</div>`;
    })
    .join('');
}

function annLabelPos(rect: { x: number; y: number; width: number; height: number } | undefined, fallback?: { x: number; y: number }): string {
  if (rect) {
    const cx = rect.x + rect.width / 2;
    const above = rect.y > 44;
    const top = above ? rect.y - 10 : rect.y + rect.height + 12;
    const left = Math.max(60, Math.min(window.innerWidth - 60, cx));
    return `left:${px(left)};top:${px(top)};transform:translate(-50%, ${above ? '-100%' : '0'});`;
  }
  if (fallback) {
    return `left:${px(Math.max(60, Math.min(window.innerWidth - 60, fallback.x)))};top:${px(Math.max(8, fallback.y - 16))};transform:translate(-50%, -100%);`;
  }
  return 'left:50%;top:12px;transform:translateX(-50%);';
}

function renderAnnotation(a: OverlayAnnotation): string {
  const tone = toneClass(a.tone);
  switch (a.kind) {
    case 'ring': {
      if (!a.rect) return '';
      const r = a.rect;
      const pad = 8;
      const left = r.x - pad;
      const top = r.y - pad;
      const w = Math.max(12, r.width + pad * 2);
      const h = Math.max(12, r.height + pad * 2);
      const out = `<div class="ann ring tone-${tone}" style="left:${px(left)};top:${px(top)};width:${px(w)};height:${px(h)}"></div>`;
      const text = a.label || a.text;
      return out + (text ? labelPill(text, tone, annLabelPos({ x: left, y: top, width: w, height: h })) : '');
    }
    case 'box': {
      if (!a.rect) return '';
      const r = a.rect;
      const pad = 4;
      const box = { x: r.x - pad, y: r.y - pad, width: Math.max(10, r.width + pad * 2), height: Math.max(10, r.height + pad * 2) };
      const out = `<div class="ann box tone-${tone}" style="left:${px(box.x)};top:${px(box.y)};width:${px(box.width)};height:${px(box.height)}"></div>`;
      const text = a.label || a.text;
      return out + (text ? labelPill(text, tone, annLabelPos(box)) : '');
    }
    case 'spotlight': {
      if (!a.rect) return '';
      const r = a.rect;
      const pad = 6;
      const out = `<div class="ann spotlight" style="left:${px(r.x - pad)};top:${px(r.y - pad)};width:${px(Math.max(12, r.width + pad * 2))};height:${px(Math.max(12, r.height + pad * 2))}"></div>`;
      const text = a.label || a.text;
      return out + (text ? labelPill(text, tone, annLabelPos({ x: r.x - pad, y: r.y - pad, width: r.width + pad * 2, height: r.height + pad * 2 })) : '');
    }
    case 'arrow': {
      const from = a.from;
      const to = a.to;
      if (!from || !to) return '';
      const markerId = `arrow-${a.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
      const color = tone === 'warm' ? '#f2a83c' : tone === 'danger' ? '#f25b52' : '#5b86ff';
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const len = Math.hypot(dx, dy) || 1;
      const back = Math.min(14, len * 0.3);
      const x2 = to.x - (dx / len) * back;
      const y2 = to.y - (dy / len) * back;
      const svg = `<svg class="ann-arrow-svg" width="100%" height="100%" aria-hidden="true">
        <defs><marker id="${markerId}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="${color}"/></marker></defs>
        <line x1="${from.x}" y1="${from.y}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="3.5" stroke-linecap="round" marker-end="url(#${markerId})" />
        <circle cx="${from.x}" cy="${from.y}" r="5.5" fill="${color}" stroke="#ffffff" stroke-width="2" />
      </svg>`;
      const text = a.label || a.text;
      const mx = (from.x + to.x) / 2;
      const my = (from.y + to.y) / 2;
      return `${svg}${text ? labelPill(text, tone, `left:${px(Math.max(60, Math.min(window.innerWidth - 60, mx)))};top:${px(Math.max(30, my - 12))};transform:translate(-50%, -100%);`) : ''}`;
    }
    case 'label': {
      const text = a.text || a.label || '';
      if (!text) return '';
      return labelPill(text, tone, annLabelPos(a.rect, a.from ?? a.to));
    }
    case 'step': {
      if (!a.rect) return '';
      const r = a.rect;
      const outline = `<div class="ann box tone-${tone}" style="left:${px(r.x - 4)};top:${px(r.y - 4)};width:${px(Math.max(10, r.width + 8))};height:${px(Math.max(10, r.height + 8))}"></div>`;
      const stepText = a.label || a.text || '';
      if (!stepText && a.index === undefined) return outline;
      const cardW = 244;
      const cardH = 76;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = r.x + r.width + 16;
      let top = r.y + r.height / 2 - cardH / 2;
      if (left + cardW > vw - 10) {
        if (r.x - cardW - 16 >= 10) left = r.x - cardW - 16;
        else {
          left = Math.max(10, Math.min(vw - cardW - 10, r.x + r.width / 2 - cardW / 2));
          top = r.y + r.height + 16;
          if (top + cardH > vh - 10) top = Math.max(10, r.y - cardH - 16);
        }
      }
      top = Math.max(10, Math.min(vh - cardH - 10, top));
      const idx = a.index !== undefined ? `${a.index}${a.total ? ` / ${a.total}` : ''}` : '';
      return `${outline}<div class="ann-step tone-${tone}" style="left:${px(left)};top:${px(top)};width:${cardW}px">
        ${idx ? `<span class="ann-step-idx">${esc(idx)}</span>` : ''}
        <span class="ann-step-text">${esc(stepText)}</span>
      </div>`;
    }
    default:
      return '';
  }
}

function renderHud(s: OverlayState): string {
  const h = s.hud;
  if (!h) return '';
  return `<div class="hud hud-${h.kind}">
    <span class="hud-orb"><i></i><i></i><i></i></span>
    <span class="hud-text">${esc(h.text)}</span>
  </div>`;
}

function renderAnswer(s: OverlayState): string {
  const a = s.answer;
  if (!a) return '';
  const remaining = Math.max(0, a.expiresAt - Date.now());
  return `<div class="answer ${a.ok ? 'ok' : 'err'}" role="status">
    <span class="answer-ico">${a.ok ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8v5"/><circle cx="12" cy="16.5" r="0.6" fill="currentColor"/><path d="M12 3.5L21.5 20h-19z"/></svg>'}</span>
    <div class="answer-body">
      ${a.title ? `<div class="answer-title">${esc(a.title)}</div>` : ''}
      <div class="answer-text">${esc(a.text)}</div>
    </div>
    <div class="answer-timer"><i style="animation-duration:${remaining + 50}ms"></i></div>
  </div>`;
}

function render(s: OverlayState): void {
  if (!stage) return;
  if (!s || (!s.capture && s.numbers.length === 0 && s.annotations.length === 0 && !s.hud && !s.answer)) {
    stage.innerHTML = '';
    return;
  }
  stage.innerHTML = `${renderCapture(s)}${renderNumbers(s)}${s.annotations.map(renderAnnotation).join('')}${renderHud(s)}${renderAnswer(s)}`;
}

onEvent((ev) => {
  if (ev.type === 'overlay') render(ev.payload);
});

window.addEventListener('resize', () => {
  void call<OverlayState>('overlay.state').then(render).catch(() => {});
});

void call<OverlayState>('overlay.state')
  .then(render)
  .catch(() => {});
