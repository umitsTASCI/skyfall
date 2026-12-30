import { BrowserWindow, screen } from 'electron';
import { randomUUID } from 'node:crypto';
import { IPC_EVENT, type AnnotationKind, type Mode, type OverlayAnnotation, type OverlayNumber, type OverlayState, type Rect, type UiElement, type WindowInfo } from '../shared/types.ts';

export interface OverlayOptions {
  preload: string;
  html: string;
}

const EMPTY_STATE: OverlayState = {
  mode: null,
  active: false,
  capture: null,
  numbers: [],
  annotations: [],
  hud: null,
  answer: null,
  armed: true,
};

/**
 * One transparent, click-through, non-activating window spanning the whole virtual
 * screen. It draws capture borders, numbered control badges, guidance annotations,
 * the small status HUD and the result card above every other app.
 */
export class OverlayController {
  private win: BrowserWindow | null = null;
  private state: OverlayState = { ...EMPTY_STATE, numbers: [], annotations: [] };
  private pruneTimer: NodeJS.Timeout | null = null;
  private shown = false;
  private opts: OverlayOptions;

  constructor(opts: OverlayOptions) {
    this.opts = opts;
  }

  getState(): OverlayState {
    this.prune();
    return this.state;
  }

  private virtualDipRect(): Rect {
    const displays = screen.getAllDisplays();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const d of displays) {
      minX = Math.min(minX, d.bounds.x);
      minY = Math.min(minY, d.bounds.y);
      maxX = Math.max(maxX, d.bounds.x + d.bounds.width);
      maxY = Math.max(maxY, d.bounds.y + d.bounds.height);
    }
    if (!Number.isFinite(minX)) {
      const p = screen.getPrimaryDisplay().bounds;
      return { x: p.x, y: p.y, width: p.width, height: p.height };
    }
    return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
  }

  /** Convert a physical-pixel screen rect from the helper into overlay-relative DIP. */
  toOverlayRect(rect: Rect): Rect {
    let tl: { x: number; y: number };
    let br: { x: number; y: number };
    try {
      tl = screen.screenToDipPoint({ x: Math.round(rect.x), y: Math.round(rect.y) });
      br = screen.screenToDipPoint({ x: Math.round(rect.x + rect.width), y: Math.round(rect.y + rect.height) });
    } catch {
      const d = screen.getPrimaryDisplay();
      const s = d.scaleFactor || 1;
      tl = { x: rect.x / s, y: rect.y / s };
      br = { x: (rect.x + rect.width) / s, y: (rect.y + rect.height) / s };
    }
    const vs = this.virtualDipRect();
    return {
      x: Math.round((tl.x - vs.x) * 10) / 10,
      y: Math.round((tl.y - vs.y) * 10) / 10,
      width: Math.round((br.x - tl.x) * 10) / 10,
      height: Math.round((br.y - tl.y) * 10) / 10,
    };
  }

  toOverlayPoint(x: number, y: number): { x: number; y: number } {
    const r = this.toOverlayRect({ x, y, width: 0, height: 0 });
    return { x: r.x, y: r.y };
  }

  private ensureWindow(): BrowserWindow | null {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const vs = this.virtualDipRect();
    try {
      const win = new BrowserWindow({
        x: vs.x,
        y: vs.y,
        width: vs.width,
        height: vs.height,
        show: false,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        alwaysOnTop: true,
        acceptFirstMouse: false,
        webPreferences: {
          preload: this.opts.preload,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          spellcheck: false,
        },
      });
      win.setIgnoreMouseEvents(true);
      win.setAlwaysOnTop(true, 'screen-saver');
      try {
        win.setFocusable(false);
      } catch {
        /* ignore */
      }
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      win.loadFile(this.opts.html);
      win.webContents.on('did-finish-load', () => this.push());
      win.on('closed', () => {
        this.win = null;
        this.shown = false;
      });
      this.win = win;
      return win;
    } catch {
      return null;
    }
  }

  private push(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    win.webContents.send(IPC_EVENT, { type: 'overlay', payload: this.state });
  }

  private applyVisibility(): void {
    const s = this.state;
    const hasContent = Boolean(
      s.capture || s.numbers.length > 0 || s.annotations.length > 0 || s.hud || s.answer || s.active,
    );
    if (hasContent) {
      const win = this.ensureWindow();
      if (!win) return;
      if (!this.shown) {
        this.shown = true;
        win.showInactive();
        win.setAlwaysOnTop(true, 'screen-saver');
      }
    } else if (this.win && !this.win.isDestroyed() && this.shown) {
      this.shown = false;
      this.win.hide();
    }
    this.push();
    this.syncPruneTimer();
  }

  private syncPruneTimer(): void {
    const hasExpiring =
      this.state.annotations.some((a) => typeof a.expiresAt === 'number') || Boolean(this.state.answer);
    if (hasExpiring && !this.pruneTimer) {
      this.pruneTimer = setInterval(() => {
        if (this.prune()) {
          this.applyVisibility();
        }
      }, 250);
    } else if (!hasExpiring && this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
  }

  private prune(): boolean {
    const now = Date.now();
    let changed = false;
    const beforeAnn = this.state.annotations.length;
    this.state.annotations = this.state.annotations.filter((a) => typeof a.expiresAt !== 'number' || a.expiresAt > now);
    if (this.state.annotations.length !== beforeAnn) changed = true;
    if (this.state.answer && this.state.answer.expiresAt <= now) {
      this.state.answer = null;
      changed = true;
    }
    return changed;
  }

  setMode(mode: Mode | null): void {
    this.state.mode = mode;
    this.push();
  }

  setActive(active: boolean): void {
    if (this.state.active === active) return;
    this.state.active = active;
    this.applyVisibility();
  }

  setArmed(armed: boolean): void {
    this.state.armed = armed;
    this.push();
  }

  setCapture(win: WindowInfo | null, label: string, tone: 'brand' | 'guide' | 'warm'): void {
    if (!win) {
      if (this.state.capture === null) return;
      this.state.capture = null;
      this.applyVisibility();
      return;
    }
    this.state.capture = { rect: this.toOverlayRect(win.bounds), label, tone };
    this.applyVisibility();
  }

  setNumbers(elements: UiElement[], show: boolean): void {
    const numbers: OverlayNumber[] = [];
    if (show) {
      for (const el of elements) {
        const b = el.bounds;
        if (b.width < 2 || b.height < 2) continue;
        const rect = this.toOverlayRect(b);
        // Skip controls that are essentially off the overlay surface.
        const vs = this.virtualDipRect();
        if (rect.x + rect.width < 0 || rect.y + rect.height < 0 || rect.x > vs.width || rect.y > vs.height) continue;
        numbers.push({ num: el.num, rect });
      }
    }
    this.state.numbers = numbers;
    this.applyVisibility();
  }

  addAnnotation(input: {
    kind: AnnotationKind;
    rect?: Rect;
    from?: { x: number; y: number };
    to?: { x: number; y: number };
    label?: string;
    text?: string;
    index?: number;
    total?: number;
    tone?: 'brand' | 'warm' | 'danger';
    durationMs?: number;
  }): OverlayAnnotation {
    const expiresAt = input.durationMs && input.durationMs > 0 ? Date.now() + input.durationMs : undefined;
    const ann: OverlayAnnotation = {
      id: `a_${randomUUID().slice(0, 8)}`,
      kind: input.kind,
      rect: input.rect,
      from: input.from,
      to: input.to,
      label: input.label,
      text: input.text,
      index: input.index,
      total: input.total,
      tone: input.tone,
      expiresAt,
    };
    this.state.annotations.push(ann);
    if (this.state.annotations.length > 24) this.state.annotations.splice(0, this.state.annotations.length - 24);
    this.applyVisibility();
    return ann;
  }

  clearAnnotations(kinds?: AnnotationKind[]): void {
    if (kinds && kinds.length > 0) {
      this.state.annotations = this.state.annotations.filter((a) => !kinds.includes(a.kind));
    } else {
      this.state.annotations = [];
    }
    this.applyVisibility();
  }

  setHud(hud: { kind: 'listening' | 'thinking' | 'acting'; text: string } | null): void {
    this.state.hud = hud;
    this.applyVisibility();
  }

  setAnswer(answer: { ok: boolean; title: string; text: string; ttlMs?: number } | null): void {
    if (!answer) {
      this.state.answer = null;
    } else {
      const overflow: OverlayState['answer'] = {
        id: `ans_${randomUUID().slice(0, 8)}`,
        ok: answer.ok,
        title: answer.title,
        text: answer.text,
        expiresAt: Date.now() + (answer.ttlMs ?? 14000),
      };
      this.state.answer = overflow;
    }
    this.applyVisibility();
  }

  /** Clear everything transient at the end of a task but keep an optional result card. */
  endTask(keepAnswer = true): void {
    this.state.numbers = [];
    this.state.annotations = [];
    this.state.hud = null;
    this.state.capture = null;
    this.state.active = false;
    if (!keepAnswer) this.state.answer = null;
    this.applyVisibility();
  }

  dispose(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }
}
