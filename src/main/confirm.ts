import { BrowserWindow, screen } from 'electron';
import { IPC_EVENT, type ApprovalRequest } from '../shared/types.ts';

export interface ConfirmResult {
  approved: boolean;
  text?: string;
  reason?: 'user' | 'timeout' | 'cancelled';
}

export interface ConfirmAskInput {
  kind: 'confirm' | 'question';
  title: string;
  body: string;
  detail?: string;
  approveLabel?: string;
  denyLabel?: string;
  timeoutMs?: number;
  options?: string[];
  placeholder?: string;
  tool: string;
}

interface QueueItem {
  request: ApprovalRequest;
  resolve: (r: ConfirmResult) => void;
}

const WIDTH = 500;

/**
 * A small focusable dialog that asks the user to approve an action or answer
 * the agent's question. It always defaults to "no": closing it, pressing Escape
 * or letting the countdown run out denies the action.
 */
export class ConfirmController {
  private win: BrowserWindow | null = null;
  private current: QueueItem | null = null;
  private queue: QueueItem[] = [];
  private timer: NodeJS.Timeout | null = null;
  private opts: { preload: string; html: string };

  constructor(opts: { preload: string; html: string }) {
    this.opts = opts;
  }

  getCurrent(): ApprovalRequest | null {
    return this.current?.request ?? null;
  }

  ask(input: ConfirmAskInput): Promise<ConfirmResult> {
    const timeoutMs = Math.max(5000, Math.min(300000, input.timeoutMs ?? 45000));
    const now = Date.now();
    const request: ApprovalRequest = {
      id: `ap_${now}_${Math.floor(Math.random() * 1e6)}`,
      kind: input.kind,
      title: input.title,
      body: input.body,
      detail: input.detail,
      approveLabel: input.approveLabel ?? (input.kind === 'confirm' ? 'Allow' : 'Send'),
      denyLabel: input.denyLabel ?? (input.kind === 'confirm' ? 'Deny' : 'Dismiss'),
      timeoutMs,
      options: input.options?.slice(0, 6),
      placeholder: input.placeholder,
      tool: input.tool,
      createdAt: now,
      expiresAt: now + timeoutMs,
    };
    return new Promise<ConfirmResult>((resolve) => {
      this.queue.push({ request, resolve });
      if (!this.current) this.next();
    });
  }

  private next(): void {
    this.current = this.queue.shift() ?? null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const item = this.current;
    if (!item) {
      this.hide();
      this.push();
      return;
    }
    const req = item.request;
    this.push();
    this.show(req);
    this.timer = setTimeout(() => {
      this.settle({ approved: false, reason: 'timeout' });
    }, Math.max(250, req.expiresAt - Date.now()));
  }

  private push(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send(IPC_EVENT, { type: 'confirm', payload: this.current?.request ?? null });
    }
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = new BrowserWindow({
      width: WIDTH,
      height: 320,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: false,
      hasShadow: false,
      alwaysOnTop: true,
      title: 'Skyfall',
      webPreferences: {
        preload: this.opts.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setMenuBarVisibility(false);
    win.loadFile(this.opts.html);
    win.on('close', (e) => {
      if (this.current) {
        e.preventDefault();
        this.settle({ approved: false, reason: 'user' });
      }
    });
    win.on('closed', () => {
      this.win = null;
    });
    win.webContents.on('did-finish-load', () => {
      this.push();
    });
    this.win = win;
    return win;
  }

  private show(req: ApprovalRequest): void {
    const win = this.ensureWindow();
    try {
      const cursor = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(cursor);
      const area = display.workArea;
      const height = Math.min(720, Math.max(280, win.getBounds().height));
      const x = Math.round(area.x + (area.width - WIDTH) / 2);
      const y = Math.round(area.y + Math.max(24, Math.min(area.height * 0.18, area.height - height - 24)));
      win.setBounds({ x, y, width: WIDTH, height });
    } catch {
      /* keep default position */
    }
    win.show();
    win.focus();
    win.setAlwaysOnTop(true, 'screen-saver');
    if (req.kind === 'confirm') {
      try {
        win.flashFrame(true);
      } catch {
        /* ignore */
      }
    }
    this.push();
  }

  private hide(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
    }
  }

  resize(height: number): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    try {
      const bounds = win.getBounds();
      const h = Math.min(760, Math.max(200, Math.round(height)));
      if (Math.abs(bounds.height - h) < 2) return;
      const area = screen.getDisplayNearestPoint({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }).workArea;
      let y = bounds.y;
      if (y + h > area.y + area.height - 12) y = Math.max(area.y + 12, area.y + area.height - h - 12);
      win.setBounds({ x: bounds.x, y, width: WIDTH, height: h });
    } catch {
      /* ignore */
    }
  }

  /** Called from IPC when the renderer sends the user's decision. */
  respond(reqId: unknown, approved: unknown, text: unknown): void {
    const item = this.current;
    if (!item) return;
    if (typeof reqId === 'string' && reqId !== item.request.id) return;
    const result: ConfirmResult = { approved: approved === true, reason: 'user' };
    if (typeof text === 'string' && text.trim()) result.text = text.trim();
    this.settle(result);
  }

  /** Deny the current prompt (if any) and drop everything waiting. */
  cancelAll(reason: 'cancelled' | 'timeout' = 'cancelled'): void {
    if (this.current) this.settle({ approved: false, reason });
    while (this.queue.length > 0) {
      const q = this.queue.shift()!;
      q.resolve({ approved: false, reason });
    }
  }

  private settle(result: ConfirmResult): void {
    const item = this.current;
    if (!item) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.current = null;
    item.resolve(result);
    this.next();
  }

  dispose(): void {
    this.cancelAll('cancelled');
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}
