import path from 'node:path';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  type AnnotationKind,
  type AppEvent,
  type HistoryEntry,
  type LlmMessage,
  type LlmToolCall,
  type Mode,
  type PlanStep,
  type TaskEvent,
  type TaskRun,
  type TaskStartInput,
  type TaskStatus,
  type UiElement,
  type UiSnapshot,
  type WindowInfo,
} from '../shared/types.ts';
import { parseLocalCommand, normalizeKeyCombo, commandExamples, type LocalCommand } from '../shared/commands.ts';
import { resolveOpenTarget } from '../shared/apps.ts';
import { evaluateToolGate, describeAction, type GateDecision } from '../shared/safety.ts';
import { buildSystemPrompt } from '../shared/prompts.ts';
import { TOOL_SPECS, TOOL_LABELS } from '../shared/tools.ts';
import { isLocalUrl } from '../shared/presets.ts';
import { chat, ProviderError } from './providers.ts';
import type { HelperClient } from './helper.ts';
import type { Store } from './store.ts';
import type { OverlayController } from './overlay.ts';
import type { ConfirmController } from './confirm.ts';
import { picturesDir } from './paths.ts';

export interface EngineDeps {
  helper: HelperClient;
  store: Store;
  overlay: OverlayController;
  confirm: ConfirmController;
  toast: (kind: 'info' | 'success' | 'error', text: string) => void;
  emitTask: (task: TaskRun | null) => void;
  emitStatus: () => void;
  emitScreenshot: (dataUrl: string | null) => void;
  speak: (text: string) => void;
  onChanged: () => void;
  minimizeMain: () => void;
  isTest: () => boolean;
}

interface PendingResume {
  messages: LlmMessage[];
  plan: PlanStep[];
  mode: Mode;
  boundWindow: WindowInfo | null;
  originalPrompt: string;
}

interface TurnContext {
  run: TaskRun;
  messages: LlmMessage[];
  visionMode: 'available' | 'needs-consent' | 'none';
  pendingImage: { text: string; mime: string; data: string } | null;
}

interface ToolOutcome {
  text: string;
  isError?: boolean;
  finish?: boolean;
}

const MODE_LABEL: Record<Mode, string> = {
  'dry-run': 'Dry run',
  guide: 'Guide',
  background: 'Background',
  drive: 'Drive',
  live: 'Live',
};

const CONTINUE_RE = /^(?:continue|keep going|go on|resume|carry on|devam|devam et|devam edebilirsin|kaldığın yerden devam et|kaldığın yerden devam)[\s.!]*$/i;
const MAX_TOOL_CALLS_PER_TURN = 8;
const APPROVAL_TIMEOUT_MS = 45_000;
const QUESTION_TIMEOUT_MS = 180_000;

function strArg(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function numArg(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function normalizeElementId(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return `n${Math.round(v)}`;
  const s = strArg(v);
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return `n${s}`;
  return s.toLowerCase();
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function errorMessage(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message?: unknown }).message ?? 'Unknown error');
  return String(e);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The task engine: runs the inspect → act → verify loop with an AI provider,
 * executes deterministic local commands, gates risky actions through the
 * confirmation dialog, and keeps the overlay and UI in sync.
 */
export class TaskEngine {
  private deps: EngineDeps;
  private task: TaskRun | null = null;
  private running = false;
  private disarmed = false;
  private boundWindow: WindowInfo | null = null;
  private abort: AbortController | null = null;
  private pendingResume: PendingResume | null = null;
  private latestElements: UiElement[] = [];
  private numbersVisible = false;
  private eventSeq = 0;
  lastScreenshotAt: number | null = null;

  constructor(deps: EngineDeps) {
    this.deps = deps;
  }

  // ---- State accessors ------------------------------------------------------

  getTask(): TaskRun | null {
    return this.task;
  }

  isRunning(): boolean {
    return this.running;
  }

  isDisarmed(): boolean {
    return this.disarmed;
  }

  getBoundWindow(): WindowInfo | null {
    return this.boundWindow;
  }

  hasPendingResume(): boolean {
    return this.pendingResume !== null;
  }

  // ---- Language helpers -------------------------------------------------------

  private get lang(): 'en' | 'tr' {
    return this.deps.store.getSettings().language === 'tr' ? 'tr' : 'en';
  }

  private tr(en: string, tr: string): string {
    return this.lang === 'tr' ? tr : en;
  }

  // ---- Arming / binding -------------------------------------------------------

  arm(): void {
    if (!this.disarmed) return;
    this.disarmed = false;
    this.deps.overlay.setArmed(true);
    this.deps.emitStatus();
    this.deps.toast('success', this.tr('Skyfall is armed again.', 'Skyfall yeniden etkin.'));
  }

  disarm(): void {
    if (this.disarmed) return;
    this.disarmed = true;
    this.deps.overlay.setArmed(false);
    if (this.running) this.stop();
    this.deps.emitStatus();
    this.deps.toast('info', this.tr('Skyfall is disarmed. Re-arm it when you are ready.', 'Skyfall devre dışı. Hazır olduğunda yeniden etkinleştir.'));
  }

  setBoundWindow(win: WindowInfo | null): void {
    if (this.running) {
      this.deps.toast('info', this.tr('Stop the current task before changing the bound app.', 'Bağlı uygulamayı değiştirmeden önce etkin görevi durdur.'));
      return;
    }
    this.boundWindow = win;
    this.deps.emitStatus();
  }

  toggleBoundWindow(win: WindowInfo): void {
    if (this.boundWindow?.hwnd === win.hwnd) this.setBoundWindow(null);
    else this.setBoundWindow(win);
  }

  // ---- Task start -------------------------------------------------------------

  async start(input: TaskStartInput): Promise<TaskRun | null> {
    const prompt = (input.prompt ?? '').trim();
    if (!prompt) return null;
    if (this.disarmed) {
      this.deps.toast('error', this.tr('Skyfall is disarmed. Re-arm it before starting a task.', 'Skyfall devre dışı. Görev başlatmadan önce yeniden etkinleştir.'));
      return null;
    }

    const cmd = parseLocalCommand(prompt);
    if (cmd?.kind === 'stop') {
      if (this.running) {
        this.stop();
        return null;
      }
      return this.runLocal(prompt, cmd);
    }
    if (this.running) {
      this.deps.toast('info', this.tr('Skyfall is busy. Say "stop" to end the current task first.', 'Skyfall meşgul. Önce mevcut görevi bitirmek için "dur" de.'));
      return null;
    }
    if (cmd) return this.runLocal(prompt, cmd);

    const settings = this.deps.store.getSettings();
    const mode = input.mode ?? settings.mode;
    const resume = this.pendingResume && CONTINUE_RE.test(prompt) ? this.pendingResume : null;
    if (!resume) this.pendingResume = null;
    return this.startAi(prompt, mode, resume);
  }

  private newRun(prompt: string, mode: Mode, boundWindow: WindowInfo | null): TaskRun {
    return {
      id: `t_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`,
      prompt,
      mode,
      status: 'running',
      boundWindow,
      events: [],
      plan: [],
      startedAt: Date.now(),
      turns: 0,
      toolCalls: 0,
      usage: { input: 0, output: 0 },
    };
  }

  private async startAi(prompt: string, mode: Mode, resume: PendingResume | null): Promise<TaskRun | null> {
    const settings = this.deps.store.getSettings();
    if (mode === 'background' && !this.boundWindow) {
      this.deps.toast('error', this.tr('Background mode works on one bound app. Bind an app from the app picker first, or switch to Drive mode.', 'Arka plan modu tek bir bağlı uygulamada çalışır. Önce uygulama seçiciden bir uygulama bağla veya Sürüş moduna geç.'));
      return null;
    }
    const conn = this.deps.store.getActiveConnection();
    if (!conn) {
      this.deps.toast('error', this.tr('No AI connection yet. Pick a provider in Settings or finish the setup first.', 'Henüz AI bağlantısı yok. Ayarlar\'dan bir sağlayıcı seç veya kurulumu tamamla.'));
      return null;
    }

    const run = this.newRun(prompt, mode, this.boundWindow);
    if (resume) run.plan = resume.plan.map((p) => ({ ...p }));
    this.task = run;
    this.running = true;
    this.abort = new AbortController();
    this.latestElements = [];
    this.numbersVisible = false;
    this.pendingResume = null;

    this.addEvent(run, 'user', prompt);
    this.deps.overlay.setMode(mode);
    this.deps.overlay.setActive(true);
    this.deps.overlay.setArmed(true);
    this.emitTask(run);
    this.deps.emitStatus();

    if (!this.deps.isTest()) this.deps.minimizeMain();

    let messages: LlmMessage[];
    if (resume) {
      messages = [...resume.messages, { role: 'user', text: 'Continue from where you paused and finish the task.' }];
    } else {
      messages = [{ role: 'user', text: prompt }];
    }

    void this.loop(run, messages, mode, resume?.originalPrompt ?? prompt, resume?.boundWindow ?? null);
    return run;
  }

  // ---- Event helpers ----------------------------------------------------------

  private addEvent(run: TaskRun, kind: TaskEvent['kind'], text: string, extra: Partial<TaskEvent> = {}): TaskEvent {
    this.eventSeq++;
    const ev: TaskEvent = { id: `e_${Date.now().toString(36)}_${this.eventSeq}`, ts: Date.now(), kind, text, ...extra };
    run.events.push(ev);
    if (run.events.length > 200) run.events.splice(0, run.events.length - 200);
    return ev;
  }

  private emitTask(run: TaskRun | null = this.task): void {
    this.deps.emitTask(run);
  }

  private hudText(kind: 'thinking' | 'acting'): string {
    if (kind === 'thinking') return this.lang === 'tr' ? 'Düşünüyor…' : 'Thinking…';
    return this.lang === 'tr' ? 'Çalışıyor…' : 'Working…';
  }

  // ---- Conversation hygiene ---------------------------------------------------

  private pruneImages(messages: LlmMessage[]): void {
    for (const m of messages) {
      if (m.images && m.images.length > 0) delete m.images;
    }
  }

  // ---- Main loop --------------------------------------------------------------

  private async loop(run: TaskRun, messages: LlmMessage[], mode: Mode, originalPrompt: string, initialBound: WindowInfo | null): Promise<void> {
    const signal = this.abort!.signal;
    const settings = this.deps.store.getSettings();
    const maxSteps = settings.maxSteps;
    let turns = 0;

    try {
      while (turns < maxSteps) {
        if (signal.aborted || this.task !== run) return;
        turns++;
        run.turns++;
        this.pruneImages(messages);
        this.deps.overlay.setHud({ kind: 'thinking', text: this.hudText('thinking') });

        const conn = this.deps.store.getActiveConnection();
        if (!conn) {
          this.finishTask(run, { ok: false, summary: this.tr('No AI connection is selected. Add one in Settings.', 'Seçili AI bağlantısı yok. Ayarlar\'dan bir tane ekle.'), status: 'error' });
          return;
        }
        const apiKey = this.deps.store.getKey(conn.keyId);
        const local = isLocalUrl(conn.baseUrl);
        const visionMode: TurnContext['visionMode'] = !conn.vision ? 'none' : local || settings.cloudVisionConsent ? 'available' : 'needs-consent';

        const system = buildSystemPrompt({
          mode,
          uiLanguage: settings.language,
          boundWindow: this.boundWindow,
          memories: settings.memoriesEnabled ? this.deps.store.listMemories().map((m) => m.text) : [],
          customInstructions: settings.customInstructions,
          vision: visionMode,
          approvals: settings.approvals,
          now: new Date(),
        });

        let res;
        try {
          res = await chat({ connection: conn, apiKey, system, messages, tools: TOOL_SPECS, signal, maxTokens: 2048 });
        } catch (e) {
          if (signal.aborted || this.task !== run) return;
          this.finishTask(run, { ok: false, summary: errorMessage(e), status: 'error' });
          return;
        }
        if (signal.aborted || this.task !== run) return;
        if (res.usage) {
          run.usage = run.usage ?? { input: 0, output: 0 };
          run.usage.input += res.usage.input ?? 0;
          run.usage.output += res.usage.output ?? 0;
        }

        // A plain text reply ends the task.
        if (res.toolCalls.length === 0) {
          const reply = (res.text || '').trim();
          if (!reply) {
            this.finishTask(run, {
              ok: false,
              summary: this.tr('The model returned an empty reply. Check that the selected model supports chat and tool calling.', 'Model boş yanıt döndürdü. Seçili modelin sohbet ve araç çağrısını desteklediğinden emin ol.'),
              status: 'error',
            });
            return;
          }
          this.finishTask(run, { ok: true, summary: reply, status: 'done' });
          return;
        }

        messages.push({ role: 'assistant', text: res.text && res.text.trim() ? res.text.trim() : undefined, toolCalls: res.toolCalls });
        if (res.text && res.text.trim()) this.addEvent(run, 'assistant', clip(res.text.trim(), 400));

        const ctx: TurnContext = { run, messages, visionMode, pendingImage: null };
        let finished = false;
        const calls = res.toolCalls.slice(0, MAX_TOOL_CALLS_PER_TURN);
        for (let i = 0; i < res.toolCalls.length; i++) {
          if (signal.aborted || this.task !== run) return;
          const call = res.toolCalls[i];
          if (i >= calls.length) {
            this.pushToolResult(ctx, call, 'Too many tool calls in one turn. Make at most 8 calls per turn; repeat the remaining ones after your next look.', true);
            continue;
          }
          const outcome = await this.executeCall(ctx, call, mode);
          if (signal.aborted || this.task !== run) return;
          if (outcome.finish) {
            finished = true;
            break;
          }
        }
        if (finished) return;
        if (ctx.pendingImage) {
          messages.push({
            role: 'user',
            text: ctx.pendingImage.text,
            images: [{ mime: ctx.pendingImage.mime, data: ctx.pendingImage.data }],
          });
        }
        this.emitTask(run);
      }

      // Step budget reached without a finish call: keep the conversation for "continue".
      this.pruneImages(messages);
      this.pendingResume = {
        messages: [...messages],
        plan: run.plan.map((p) => ({ ...p })),
        mode,
        boundWindow: initialBound ?? this.boundWindow,
        originalPrompt,
      };
      const summary = this.tr(
        `Paused after ${maxSteps} steps. Say "continue" (or "devam") and Skyfall will pick up where it left off.`,
        `${maxSteps} adımdan sonra duraklatıldı. "devam" de (veya "continue"), Skyfall kaldığı yerden sürdürsün.`,
      );
      this.finishTask(run, { ok: false, summary, status: 'stopped', title: this.tr('Paused', 'Duraklatıldı'), keepResume: true });
    } catch (e) {
      if (signal.aborted || this.task !== run) return;
      this.finishTask(run, { ok: false, summary: errorMessage(e), status: 'error' });
    }
  }

  // ---- Tool call handling -----------------------------------------------------

  private pushToolResult(ctx: TurnContext, call: LlmToolCall, text: string, isError: boolean): void {
    ctx.messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, text, isError });
  }

  private describeGate(gate: Extract<GateDecision, { action: 'confirm' }>): { title: string; detail: string } {
    const title = gate.risk === 'secure' ? this.tr('Type into a password field?', 'Şifre alanına yazılsın mı?') : this.tr('Allow this action?', 'Bu eylem onaylansın mı?');
    const detail =
      gate.detail ??
      (gate.risk === 'all'
        ? this.tr('Your settings ask for confirmation before every action.', 'Ayarların her eylemden önce onay istiyor.')
        : gate.risk === 'secure'
          ? this.tr('Skyfall never types passwords without your OK.', 'Skyfall şifreleri onayın olmadan asla yazmaz.')
          : this.tr('This looks like it could send, delete, pay for or close something.', 'Bu eylem bir şey gönderebilir, silebilir, satın alabilir veya kapatabilir.'));
    return { title, detail };
  }

  private async executeCall(ctx: TurnContext, call: LlmToolCall, mode: Mode): Promise<ToolOutcome> {
    const { run, messages } = ctx;
    const name = String(call.name || '').trim();
    const args = call.args && typeof call.args === 'object' ? call.args : {};
    const known = TOOL_SPECS.some((t) => t.name === name);
    if (!known) {
      const outcome: ToolOutcome = { text: `Unknown tool "${name}". Available tools: ${TOOL_SPECS.map((t) => t.name).join(', ')}.`, isError: true };
      this.pushToolResult(ctx, call, outcome.text, true);
      this.addEvent(run, 'tool', outcome.text, { tool: name, ok: false, title: 'Unknown tool' });
      this.emitTask(run);
      return outcome;
    }

    const settings = this.deps.store.getSettings();
    const gate = evaluateToolGate(
      { name, args },
      { mode, approvals: settings.approvals, screenshotVision: ctx.visionMode === 'available' },
      this.latestElements,
      { boundWindow: this.boundWindow },
    );

    let allowPassword = false;
    if (gate.action === 'block') {
      const text = `Blocked: ${gate.reason}`;
      this.pushToolResult(ctx, call, text, true);
      this.addEvent(run, 'tool', text, { tool: name, ok: false, title: this.toolTitle(name) });
      this.emitTask(run);
      return { text, isError: true };
    }
    if (gate.action === 'confirm') {
      const { title, detail } = this.describeGate(gate);
      const body = describeAction(name, args, this.latestElements);
      const pending = this.deps.confirm.ask({
        kind: 'confirm',
        title,
        body,
        detail,
        approveLabel: this.tr('Allow', 'İzin ver'),
        denyLabel: this.tr('Deny', 'Reddet'),
        timeoutMs: APPROVAL_TIMEOUT_MS,
        tool: name,
      });
      const req = this.deps.confirm.getCurrent();
      run.pendingApproval = req;
      run.status = 'awaiting-approval';
      this.addEvent(run, 'approval', body, { tool: name, title });
      this.emitTask(run);
      this.deps.emitStatus();
      const result = await pending;
      run.pendingApproval = null;
      if (run.status === 'awaiting-approval') run.status = 'running';
      this.emitTask(run);
      this.deps.emitStatus();
      if (this.abort?.signal.aborted) return { text: 'Stopped.', isError: true };
      if (!result.approved) {
        const reason = result.reason === 'timeout' ? this.tr('The confirmation timed out', 'Onay süresi doldu') : this.tr('The user denied this action', 'Kullanıcı bu eylemi reddetti');
        const text = `${reason}, so it was not performed. Do not retry it unchanged; ask the user what they want or call finish.`;
        this.pushToolResult(ctx, call, text, true);
        this.addEvent(run, 'tool', this.tr('Denied by you', 'Senin tarafından reddedildi'), { tool: name, ok: false, title: this.toolTitle(name) });
        this.emitTask(run);
        return { text, isError: true };
      }
      if (gate.risk === 'secure') allowPassword = true;
      this.addEvent(run, 'tool', this.tr('Approved by you', 'Senin tarafından onaylandı'), { tool: name, ok: true, title: this.toolTitle(name) });
    }

    run.toolCalls++;
    this.deps.overlay.setHud({ kind: 'acting', text: this.hudText('acting') });
    let outcome: ToolOutcome;
    try {
      outcome = await this.runTool(ctx, name, args, mode, allowPassword);
    } catch (e) {
      const code = (e as { code?: string }).code;
      let message = errorMessage(e);
      if (code === 'secure-field') message = `${message} Ask the user to type it themselves or confirm typing into the password field.`;
      if (code === 'stale-element' || code === 'window-gone' || code === 'window-minimized') {
        message = `${message} Call look to get a fresh view before trying again.`;
      }
      outcome = { text: `Error: ${message}`, isError: true };
    }
    if (this.abort?.signal.aborted || this.task !== run) return { text: 'Stopped.', isError: true };
    if (outcome.finish) return outcome;

    this.pushToolResult(ctx, call, outcome.text, outcome.isError === true);
    const title = this.toolTitle(name);
    const eventText = outcome.isError ? clip(outcome.text, 220) : clip(this.describeOutcome(name, args, outcome.text), 220);
    this.addEvent(run, name === 'annotate' ? 'annotation' : name === 'ask_user' ? 'question' : name === 'remember' ? 'info' : 'tool', eventText, { tool: name, ok: !outcome.isError, title });
    if (name !== 'look') this.deps.overlay.setHud({ kind: 'thinking', text: this.hudText('thinking') });
    this.emitTask(run);
    return outcome;
  }

  private toolTitle(name: string): string {
    const map: Record<string, [string, string]> = {
      look: ['Looked at the screen', 'Ekrana bakıldı'],
      update_plan: ['Updated the plan', 'Plan güncellendi'],
      annotate: ['Drew guidance', 'İşaretleme çizildi'],
      click: ['Clicked', 'Tıklandı'],
      type_text: ['Typed', 'Yazıldı'],
      press_keys: ['Pressed keys', 'Tuşlara basıldı'],
      scroll: ['Scrolled', 'Kaydırıldı'],
      drag: ['Dragged', 'Sürüklendi'],
      hover: ['Moved pointer', 'İmleç taşındı'],
      open: ['Opened', 'Açıldı'],
      wait: ['Waited', 'Beklendi'],
      ask_user: ['Asked you', 'Sana soruldu'],
      remember: ['Saved a memory', 'Hafızaya kaydedildi'],
      finish: ['Finished', 'Tamamlandı'],
    };
    const pair = map[name] ?? [TOOL_LABELS[name] ?? name, TOOL_LABELS[name] ?? name];
    return this.tr(pair[0], pair[1]);
  }

  private describeOutcome(name: string, args: Record<string, unknown>, text: string): string {
    if (name === 'look') return text.split('\n')[0] ?? this.tr('Looked at the screen', 'Ekrana bakıldı');
    return text;
  }

  // ---- Tool runner ------------------------------------------------------------

  private async runTool(ctx: TurnContext, name: string, args: Record<string, unknown>, mode: Mode, allowPassword: boolean): Promise<ToolOutcome> {
    const helper = this.deps.helper;
    const pid = process.pid;
    const boundHwnd = this.boundWindow?.hwnd ?? '';
    const settings = this.deps.store.getSettings();

    switch (name) {
      case 'look': {
        const win = this.boundWindow ?? (await this.topWindow());
        if (!win) {
          return {
            text: 'No other app window is open besides Skyfall. If the user wants to work in an app, open it with the open tool or ask them to open it; otherwise answer without tools.',
            isError: true,
          };
        }
        const res = await helper.call<{ snapshot: UiSnapshot }>('uia_scan', { hwnd: win.hwnd, maxElements: 140, includeText: true }, 20000);
        const snap: UiSnapshot = { ...res.snapshot, scannedAt: Date.now() };
        this.latestElements = snap.elements;
        if (settings.showNumbers || this.numbersVisible) {
          this.numbersVisible = true;
          this.deps.overlay.setNumbers(snap.elements, true);
        }
        if (settings.captureBorder) {
          const tone = mode === 'guide' || mode === 'dry-run' ? 'guide' : 'brand';
          const tag = mode === 'background' && this.boundWindow ? this.boundWindow.title : MODE_LABEL[mode];
          this.deps.overlay.setCapture(win, `${clip(tag, 48)}`, tone);
        }
        let text = this.formatSnapshot(snap, win, Boolean(this.boundWindow));

        let shotText: string;
        if (ctx.visionMode === 'available') {
          try {
            const shot = await helper.call<{ base64: string; mime: string; width: number; height: number; region: { x: number; y: number; width: number; height: number } }>(
              'screenshot',
              { hwnd: win.hwnd, maxWidth: 1280, quality: 72, format: 'jpeg' },
              20000,
            );
            ctx.pendingImage = { text: `Screenshot from the last look (window "${clip(snap.title || win.title, 60)}"):`, mime: shot.mime, data: shot.base64 };
            this.lastScreenshotAt = Date.now();
            shotText = `A screenshot is attached after the tool results (${shot.width}x${shot.height}, scaled from ${shot.region.width}x${shot.region.height} at screen origin ${shot.region.x},${shot.region.y}). Use it together with the control list.`;
          } catch (e) {
            shotText = `No screenshot could be taken: ${errorMessage(e)}`;
          }
        } else if (ctx.visionMode === 'needs-consent') {
          shotText = 'No screenshot: the selected model supports images, but sending screenshots to a cloud provider is turned off in Settings → Privacy. Rely on the controls and text above.';
        } else {
          shotText = 'No screenshot: the selected model does not support images. Rely on the controls and text above.';
        }
        return { text: `${text}\n${shotText}` };
      }

      case 'update_plan': {
        const rawSteps = Array.isArray(args.steps) ? args.steps : [];
        const titles = rawSteps
          .map((s) => (typeof s === 'string' ? s : s && typeof s === 'object' ? String((s as { title?: unknown; step?: unknown }).title ?? (s as { step?: unknown }).step ?? '') : ''))
          .map((s) => clip(s, 90))
          .filter(Boolean)
          .slice(0, 8);
        if (titles.length === 0) return { text: 'update_plan needs a non-empty steps array of short step titles.', isError: true };
        const prev = ctx.run.plan;
        let current = numArg(args.current);
        if (current === undefined) {
          const prevActive = prev.findIndex((p) => p.status === 'active');
          current = prevActive >= 0 && prevActive < titles.length ? prevActive : 0;
        }
        current = Math.round(current);
        ctx.run.plan = titles.map((title, i) => ({
          title,
          status: i < current ? 'done' : i === current ? 'active' : 'pending',
        }));
        this.deps.overlay.clearAnnotations(['step']);
        return { text: `Plan updated (${titles.length} steps). Current step: ${current < titles.length ? `"${titles[current]}"` : 'all steps done'}.` };
      }

      case 'annotate': {
        return this.runAnnotate(ctx, args);
      }

      case 'click': {
        const elementId = normalizeElementId(args.element);
        const x = numArg(args.x);
        const y = numArg(args.y);
        const button = strArg(args.button)?.toLowerCase() ?? 'left';
        if (!['left', 'right', 'middle'].includes(button)) return { text: 'button must be left, right or middle.', isError: true };
        const countRaw = numArg(args.count);
        const count = countRaw === undefined ? 1 : Math.min(3, Math.max(1, Math.round(countRaw)));
        if (!elementId && (x === undefined || y === undefined)) {
          return { text: 'click needs an element id from the latest look (for example {"element":"n3"}) or x and y screen coordinates.', isError: true };
        }
        const el = elementId ? this.latestElements.find((e) => e.id === elementId) : undefined;
        const label = elementId ? `${el?.role ?? 'element'} "${clip(el?.name ?? elementId, 50)}"` : `(${Math.round(x!)}, ${Math.round(y!)})`;
        if (mode === 'background') {
          const res = await helper.call<{ method: string; name?: string; focused?: unknown; window?: WindowInfo | null }>('click', { mode: 'uia', hwnd: boundHwnd, elementId }, 15000);
          const fg = res.window?.title ? ` Active window: "${res.window.title}".` : '';
          return { text: `Activated ${label} through its ${res.method} pattern.${fg} Call look to verify the result.` };
        }
        const res = await helper.call<Record<string, unknown>>('click', {
          mode: 'physical', hwnd: boundHwnd, parentPid: pid, elementId, x, y, button, count,
        }, 20000);
        const pos = typeof res.x === 'number' ? ` at (${res.x}, ${res.y})` : '';
        const verb = button === 'right' ? 'Right-clicked' : count > 1 ? `Clicked ${count} times on` : 'Clicked';
        const fg = (res.window as WindowInfo | null | undefined)?.title;
        const focused = this.describeFocused(res.focused);
        return { text: `${verb} ${label}${pos}.${fg ? ` Active window: "${fg}".` : ''}${focused ? ` ${focused}` : ''} Call look to verify the result.` };
      }

      case 'type_text': {
        const text = typeof args.text === 'string' ? args.text : '';
        if (!text) return { text: 'type_text needs non-empty text.', isError: true };
        const elementId = normalizeElementId(args.element);
        const submit = args.submit === true;
        const el = elementId ? this.latestElements.find((e) => e.id === elementId) : undefined;
        const label = elementId ? `${el?.role ?? 'field'} "${clip(el?.name ?? elementId, 50)}"` : 'the focused field';
        if (mode === 'background') {
          if (!elementId) return { text: 'Background mode types into a control by element id (for example {"element":"n5","text":"..."}).', isError: true };
          const res = await helper.call<{ method: string; value?: string }>('type', { mode: 'uia', hwnd: boundHwnd, elementId, text }, 15000);
          return { text: `Set ${label} to the text through its value pattern. Read back: "${clip(res.value ?? '', 120)}". Call look to verify the result.` };
        }
        const res = await helper.call<Record<string, unknown>>('type', {
          mode: 'physical', hwnd: boundHwnd, parentPid: pid, elementId, text, allowPassword, submit,
        }, 30000);
        const readback = typeof res.readback === 'string' ? ` Read back: "${clip(res.readback, 140)}".` : '';
        const fg = (res.window as WindowInfo | null | undefined)?.title;
        return { text: `Typed ${text.length} character${text.length === 1 ? '' : 's'} into ${label}${submit ? ' and pressed Enter' : ''}.${readback}${fg ? ` Active window: "${fg}".` : ''} Call look to verify the result.` };
      }

      case 'press_keys': {
        const raw = strArg(args.keys) ?? (Array.isArray(args.keys) ? args.keys.join('+') : '');
        const combo = normalizeKeyCombo(raw);
        if (!combo) return { text: `"${clip(raw, 40)}" is not a key combination I can press. Use names like enter, tab, esc, delete, up, f5, ctrl+s, ctrl+shift+esc, alt+tab.`, isError: true };
        const res = await helper.call<{ window?: WindowInfo | null; focused?: unknown }>('press_keys', { hwnd: boundHwnd, parentPid: pid, keys: combo }, 15000);
        const fg = res.window?.title;
        const focused = this.describeFocused(res.focused);
        return { text: `Pressed ${combo.replace(/\+/g, ' + ')}.${fg ? ` Active window: "${fg}".` : ''}${focused ? ` ${focused}` : ''} Call look to verify the result.` };
      }

      case 'scroll': {
        const direction = (strArg(args.direction)?.toLowerCase() ?? 'down') as 'up' | 'down' | 'left' | 'right';
        if (!['up', 'down', 'left', 'right'].includes(direction)) return { text: 'direction must be up, down, left or right.', isError: true };
        const amountRaw = numArg(args.amount);
        const amount = amountRaw === undefined ? 3 : Math.min(30, Math.max(1, Math.round(amountRaw)));
        const elementId = normalizeElementId(args.element);
        const x = numArg(args.x);
        const y = numArg(args.y);
        if (mode === 'background') {
          const res = await helper.call<{ method: string }>('scroll', { mode: 'uia', hwnd: boundHwnd, elementId, direction, amount }, 15000);
          return { text: `Scrolled ${direction} by ${amount} through the ${res.method}. Call look to verify the result.` };
        }
        await helper.call('scroll', { mode: 'physical', hwnd: boundHwnd, parentPid: pid, elementId, x, y, direction, amount }, 25000);
        return { text: `Scrolled ${direction} by ${amount} wheel notch${amount === 1 ? '' : 'es'}. Call look to verify the result.` };
      }

      case 'hover': {
        const elementId = normalizeElementId(args.element);
        const x = numArg(args.x);
        const y = numArg(args.y);
        if (!elementId && (x === undefined || y === undefined)) return { text: 'hover needs an element id or x and y coordinates.', isError: true };
        await helper.call('hover', { hwnd: boundHwnd, parentPid: pid, elementId, x, y }, 15000);
        return { text: `Moved the pointer over ${elementId ? `element ${elementId}` : `(${Math.round(x!)}, ${Math.round(y!)})`}. Call look to see if anything changed.` };
      }

      case 'drag': {
        const from = this.normalizePoint(args.from);
        const to = this.normalizePoint(args.to);
        if (!from || !to) return { text: 'drag needs "from" and "to", each with an element id or x and y coordinates.', isError: true };
        await helper.call('drag', { hwnd: boundHwnd, parentPid: pid, from, to }, 25000);
        return { text: 'Dragged with the left mouse button. Call look to verify the result.' };
      }

      case 'open': {
        const raw = typeof args.target === 'string' ? args.target : '';
        const target = resolveOpenTarget(raw);
        if (!target) {
          return {
            text: `"${clip(raw, 60)}" is not an allowlisted app, folder or web link. Allowed apps: notepad, calculator, paint, explorer, downloads, documents, pictures, desktop, settings, edge, chrome, firefox, word, excel, powerpoint, outlook, vscode — or an http(s) URL.`,
            isError: true,
          };
        }
        if (target.kind === 'url') await helper.call('open', { kind: 'url', url: target.url }, 10000);
        else await helper.call('open', { kind: 'app', file: target.file, args: target.args }, 10000);
        await sleep(900, this.abort?.signal);
        return { text: `Opened ${target.label}. Call look to see it.` };
      }

      case 'wait': {
        const msRaw = numArg(args.ms) ?? 800;
        const ms = Math.min(10000, Math.max(100, Math.round(msRaw)));
        await sleep(ms, this.abort?.signal);
        if (this.abort?.signal.aborted) return { text: 'Stopped.', isError: true };
        return { text: `Waited ${ms} ms.` };
      }

      case 'ask_user': {
        const question = strArg(args.question);
        if (!question) return { text: 'ask_user needs a question.', isError: true };
        const options = Array.isArray(args.options) ? args.options.map((o) => clip(String(o), 60)).filter(Boolean).slice(0, 6) : undefined;
        const pending = this.deps.confirm.ask({
          kind: 'question',
          title: this.tr('Skyfall needs your input', 'Skyfall senin yanıtına ihtiyaç duyuyor'),
          body: question,
          options,
          placeholder: strArg(args.placeholder),
          approveLabel: this.tr('Send', 'Gönder'),
          denyLabel: this.tr('Skip', 'Atla'),
          timeoutMs: QUESTION_TIMEOUT_MS,
          tool: 'ask_user',
        });
        const req = this.deps.confirm.getCurrent();
        ctx.run.pendingApproval = req;
        ctx.run.status = 'awaiting-approval';
        this.addEvent(ctx.run, 'question', question, { tool: 'ask_user', title: this.toolTitle('ask_user') });
        this.emitTask(ctx.run);
        this.deps.emitStatus();
        const result = await pending;
        ctx.run.pendingApproval = null;
        if (ctx.run.status === 'awaiting-approval') ctx.run.status = 'running';
        this.emitTask(ctx.run);
        this.deps.emitStatus();
        if (result.text) return { text: `The user answered: "${result.text}". Continue with this answer.` };
        if (result.reason === 'timeout') return { text: 'The user did not answer in time. Continue with your best judgment or finish and explain what you need.', isError: false };
        return { text: 'The user skipped the question without answering. Continue with your best judgment or finish and explain what you need.', isError: false };
      }

      case 'remember': {
        const text = strArg(args.text);
        if (!text) return { text: 'remember needs non-empty text.', isError: true };
        if (!settings.memoriesEnabled) return { text: 'Memory is turned off in Settings, so nothing was saved. Tell the user if it matters.', isError: true };
        const item = this.deps.store.addMemory(text);
        this.deps.onChanged();
        return { text: `Remembered: "${clip(item.text, 120)}". It is stored only on this PC.` };
      }

      case 'finish': {
        const success = args.success !== false;
        const summary = strArg(args.summary) ?? strArg(args.text) ?? strArg(args.result) ?? (success ? this.tr('Done.', 'Tamamlandı.') : this.tr('Could not finish the task.', 'Görev tamamlanamadı.'));
        this.finishTask(ctx.run, { ok: success, summary, status: 'done' });
        return { text: 'Task finished.', finish: true };
      }

      default:
        return { text: `Unknown tool "${name}".`, isError: true, finish: false };
    }
  }

  private normalizePoint(v: unknown): Record<string, unknown> | null {
    if (!v || typeof v !== 'object') return null;
    const p = v as Record<string, unknown>;
    const element = normalizeElementId(p.element);
    if (element) return { element };
    const x = numArg(p.x);
    const y = numArg(p.y);
    if (x === undefined || y === undefined) return null;
    return { x, y };
  }

  private describeFocused(focused: unknown): string {
    if (!focused || typeof focused !== 'object') return '';
    const f = focused as { role?: string; name?: string; value?: string; password?: boolean };
    const name = f.name ? ` "${clip(f.name, 50)}"` : '';
    const value = f.password ? ' (password field)' : f.value ? ` value "${clip(f.value, 80)}"` : '';
    return `Focused: ${f.role ?? 'control'}${name}${value}.`;
  }

  private formatSnapshot(snap: UiSnapshot, win: WindowInfo, isBound: boolean): string {
    const lines: string[] = [];
    const title = snap.title || win.title || '(untitled)';
    const proc = snap.process || win.process || 'unknown';
    lines.push(`Window: "${title}" (${proc}) — ${isBound ? 'bound app' : 'topmost app window'}, ${win.bounds.width}x${win.bounds.height} at (${win.bounds.x}, ${win.bounds.y}).`);
    const f = snap.focused;
    if (f) {
      const value = f.password ? ' (password field — value hidden)' : f.value ? ` value="${clip(f.value, 100)}"` : '';
      lines.push(`Focused control: ${f.role}${f.name ? ` "${clip(f.name, 60)}"` : ''}${value}${f.hwnd ? ` [window ${f.hwnd}]` : ''}`);
    }
    lines.push(`Controls (${snap.elements.length}${snap.truncated ? ', truncated' : ''}) — address them by id; ids reset after the next look:`);
    if (snap.elements.length === 0) {
      lines.push('(no accessible controls were found; use the screenshot or visible text)');
    } else {
      for (const el of snap.elements) {
        const parts: string[] = [el.id, el.role, `"${clip(el.name, 70)}"`];
        if (el.value !== undefined && el.value !== '') parts.push(`value="${clip(el.value, 70)}"`);
        if (el.password) parts.push('[password field]');
        if (el.focused) parts.push('[focused]');
        parts.push(`@${Math.round(el.bounds.x)},${Math.round(el.bounds.y)} ${Math.round(el.bounds.width)}x${Math.round(el.bounds.height)}`);
        if (el.patterns.length > 0) parts.push(`[${el.patterns.join(',')}]`);
        if (!el.enabled) parts.push('[disabled]');
        lines.push(parts.join(' '));
      }
    }
    if (snap.texts.length > 0) {
      let joined = '';
      const chunks: string[] = [];
      for (const t of snap.texts) {
        const next = chunks.length === 0 ? t : ` | ${t}`;
        if (joined.length + next.length > 1600) break;
        chunks.push(t);
        joined += next;
      }
      lines.push(`Visible text: ${joined}`);
    }
    if (snap.truncated) lines.push('Note: the control list was truncated. Use the screenshot or scroll to find more targets.');
    return lines.join('\n');
  }

  private async topWindow(): Promise<WindowInfo | null> {
    try {
      const res = await this.deps.helper.call<{ windows: WindowInfo[] }>('list_windows', { excludePid: process.pid }, 8000);
      return res.windows?.[0] ?? null;
    } catch {
      return null;
    }
  }

  // ---- Annotation -------------------------------------------------------------

  private async runAnnotate(ctx: TurnContext, args: Record<string, unknown>): Promise<ToolOutcome> {
    const kinds: AnnotationKind[] = ['ring', 'box', 'arrow', 'label', 'spotlight', 'step'];
    const kind = strArg(args.kind)?.toLowerCase() as AnnotationKind | undefined;
    if (!kind || !kinds.includes(kind)) return { text: 'annotate needs kind: ring, box, arrow, label, spotlight or step.', isError: true };
    const elementId = normalizeElementId(args.element);
    const el = elementId ? this.latestElements.find((e) => e.id === elementId) : undefined;
    const x = numArg(args.x), y = numArg(args.y), w = numArg(args.width), h = numArg(args.height);
    const label = strArg(args.label);
    const text = strArg(args.text) ?? strArg(args.label);
    const durationRaw = numArg(args.duration_ms);
    const defaultDuration = kind === 'step' ? 0 : 6000;
    const durationMs = durationRaw === undefined ? defaultDuration : Math.min(60000, Math.max(1000, Math.round(durationRaw)));

    // Physical pixel rectangle of the target, if any.
    let phys: { x: number; y: number; width: number; height: number } | null = null;
    if (el) phys = { ...el.bounds };
    else if (x !== undefined && y !== undefined) {
      const isPointOnly = w === undefined || h === undefined;
      if (isPointOnly) phys = { x, y, width: 0, height: 0 };
      else phys = { x, y, width: w!, height: h! };
    }

    if ((kind === 'ring' || kind === 'box' || kind === 'spotlight' || kind === 'arrow') && !phys) {
      return { text: 'annotate needs an element id from the latest look or x/y coordinates (with width/height for box, ring or spotlight).', isError: true };
    }
    if (kind === 'step' && !text) return { text: 'annotate kind "step" needs text for the step card.', isError: true };
    if ((kind === 'label') && !text) return { text: 'annotate kind "label" needs text.', isError: true };

    const tone: 'brand' | 'warm' | 'danger' = kind === 'spotlight' ? 'warm' : 'brand';
    const ov = this.deps.overlay;
    let targetDesc = 'the screen';

    if (kind === 'arrow') {
      let fromPt: { x: number; y: number };
      let toPt: { x: number; y: number };
      const tx = numArg(args.to_x), ty = numArg(args.to_y);
      if (tx !== undefined && ty !== undefined && !el) {
        fromPt = ov.toOverlayPoint(phys!.x, phys!.y);
        toPt = ov.toOverlayPoint(tx, ty);
        targetDesc = `(${Math.round(phys!.x)}, ${Math.round(phys!.y)}) → (${Math.round(tx)}, ${Math.round(ty)})`;
      } else {
        const rect = ov.toOverlayRect({ x: phys!.x, y: phys!.y, width: Math.max(8, phys!.width), height: Math.max(8, phys!.height) });
        const tip = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        const tail = { x: tip.x - 84, y: tip.y - 72 };
        fromPt = tail;
        toPt = tx !== undefined && ty !== undefined ? ov.toOverlayPoint(tx, ty) : tip;
        if (el) targetDesc = `${el.role} "${clip(el.name || el.role, 50)}"`;
      }
      ov.addAnnotation({ kind, from: fromPt, to: toPt, label, tone, durationMs });
    } else if (kind === 'step') {
      ov.addAnnotation({
        kind,
        rect: phys && phys.width > 0 ? ov.toOverlayRect(phys) : undefined,
        text, label,
        index: numArg(args.index) !== undefined ? Math.max(1, Math.round(numArg(args.index)!)) : undefined,
        total: numArg(args.total) !== undefined ? Math.max(1, Math.round(numArg(args.total)!)) : undefined,
        tone, durationMs,
      });
      targetDesc = el ? `${el.role} "${clip(el.name || el.role, 50)}"` : 'the task';
    } else if (kind === 'label') {
      let rect: { x: number; y: number; width: number; height: number };
      if (phys && phys.width > 0) {
        const r = ov.toOverlayRect(phys);
        rect = { x: r.x, y: r.y, width: r.width, height: r.height };
        targetDesc = el ? `${el.role} "${clip(el.name || el.role, 50)}"` : 'the target';
      } else if (phys) {
        const p = ov.toOverlayPoint(phys.x, phys.y);
        rect = { x: p.x, y: p.y, width: 0, height: 0 };
        targetDesc = `(${Math.round(phys.x)}, ${Math.round(phys.y)})`;
      } else {
        // Free-floating label near the top center of the primary screen.
        rect = { x: 40, y: 40, width: 0, height: 0 };
      }
      ov.addAnnotation({ kind, rect, text, label, tone, durationMs });
    } else {
      // ring / box / spotlight
      let rect = ov.toOverlayRect({ x: phys!.x, y: phys!.y, width: Math.max(24, phys!.width), height: Math.max(24, phys!.height) });
      if (phys!.width === 0 && phys!.height === 0) {
        rect = { x: rect.x - 24, y: rect.y - 24, width: 48, height: 48 };
      }
      ov.addAnnotation({ kind, rect, label, tone, durationMs });
      targetDesc = el ? `${el.role} "${clip(el.name || el.role, 50)}"` : 'the target';
    }

    const secs = durationMs > 0 ? ` for ${Math.round(durationMs / 1000)}s` : '';
    const labelPart = label ? `: "${clip(label, 60)}"` : text && kind === 'step' ? `: "${clip(text, 80)}"` : '';
    return { text: `Annotation shown (${kind}) on ${targetDesc}${labelPart}${secs}.` };
  }

  // ---- Finishing --------------------------------------------------------------

  private finishTask(
    run: TaskRun,
    opts: { ok: boolean; summary: string; status: TaskStatus; title?: string; keepResume?: boolean },
  ): void {
    if (this.task !== run) return;
    run.pendingApproval = null;
    run.endedAt = Date.now();
    run.status = opts.status;
    const summary = opts.summary.trim();
    if (opts.ok) {
      run.result = summary || this.tr('Done.', 'Tamamlandı.');
      run.error = undefined;
    } else {
      run.error = summary || this.tr('Something went wrong.', 'Bir şeyler ters gitti.');
      run.result = undefined;
    }
    if (!opts.keepResume) this.pendingResume = null;
    this.running = false;
    this.abort = null;
    this.numbersVisible = false;
    if (opts.status === 'error' || opts.status === 'stopped') {
      // Leave plan as-is; the run is over.
    }

    const answerText = summary || (opts.ok ? this.tr('Done.', 'Tamamlandı.') : this.tr('Something went wrong.', 'Bir şeyler ters gitti.'));
    const answerTitle = opts.title ?? (opts.ok ? this.tr('Done', 'Tamamlandı') : opts.status === 'stopped' ? this.tr('Stopped', 'Durduruldu') : this.tr('Not finished', 'Tamamlanamadı'));

    this.deps.overlay.endTask(true);
    this.deps.overlay.setAnswer({ ok: opts.ok, title: answerTitle, text: clip(answerText, 420), ttlMs: 15000 });
    if (opts.ok && answerText) this.deps.speak(clip(answerText, 600));

    const entry: HistoryEntry = {
      id: `h_${run.id}`,
      prompt: clip(run.prompt, 300),
      mode: run.mode,
      status: run.status,
      result: run.result,
      error: run.error,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      turns: run.turns,
      toolCalls: run.toolCalls,
      boundApp: run.boundWindow?.title,
    };
    this.deps.store.addHistory(entry);
    this.emitTask(run);
    this.deps.emitStatus();
    this.deps.onChanged();
  }

  stop(): void {
    if (!this.running) return;
    const run = this.task;
    this.abort?.abort();
    this.deps.confirm.cancelAll('cancelled');
    if (run && (run.status === 'running' || run.status === 'awaiting-approval')) {
      run.pendingApproval = null;
      this.finishTask(run, { ok: false, summary: this.tr('Stopped by you.', 'Senin tarafından durduruldu.'), status: 'stopped' });
    }
  }

  // ---- Local (no-AI) commands ---------------------------------------------------

  private async runLocal(prompt: string, cmd: LocalCommand): Promise<TaskRun | null> {
    const settings = this.deps.store.getSettings();
    const run = this.newRun(prompt, settings.mode, null);
    this.task = run;
    this.running = true;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.addEvent(run, 'user', prompt);
    this.deps.overlay.setMode(settings.mode);
    this.deps.overlay.setActive(true);
    this.emitTask(run);
    this.deps.emitStatus();

    let ok = true;
    let summary = '';
    let eventText = '';
    let toolTitle = '';
    let isError = false;

    const helper = this.deps.helper;
    const pid = process.pid;
    const hwnd = this.boundWindow?.hwnd ?? '';
    const es = (en: string, tr: string) => (this.lang === 'tr' ? tr : en);

    try {
      switch (cmd.kind) {
        case 'stop': {
          summary = es('Nothing is running right now.', 'Şu anda çalışan bir şey yok.');
          toolTitle = es('Checked', 'Kontrol edildi');
          eventText = summary;
          break;
        }
        case 'help': {
          const groups = commandExamples(this.lang);
          summary = groups.map((g) => `${g.group}: ${g.items.join(' · ')}`).join('\n');
          toolTitle = es('Listed commands', 'Komutlar listelendi');
          eventText = es('Showed the local command list.', 'Yerel komut listesi gösterildi.');
          break;
        }
        case 'show_numbers':
        case 'hide_numbers': {
          if (cmd.kind === 'hide_numbers') {
            this.numbersVisible = false;
            this.deps.overlay.setNumbers([], false);
            summary = es('Numbers hidden.', 'Numaralar gizlendi.');
            toolTitle = es('Hid numbers', 'Numaralar gizlendi');
            eventText = summary;
            break;
          }
          const target = this.boundWindow ?? (await this.topWindow());
          if (!target) throw new Error(es('No other app window is open to scan.', 'Taranacak başka açık uygulama penceresi yok.'));
          const snap = await this.scanWindow(target, settings.showNumbers || this.numbersVisible);
          this.numbersVisible = true;
          this.deps.overlay.setNumbers(snap.elements, true);
          summary = snap.elements.length > 0
            ? es(`Showing ${snap.elements.length} numbers on "${clip(target.title, 40)}". Say which number to use.`, `"${clip(target.title, 40)}" üzerinde ${snap.elements.length} numara gösteriliyor. Hangi numarayı kullanacağını söyle.`)
            : es('No numbered controls were found in that window. Try a different app or mode.', 'O pencerede numaralandırılacak denetim bulunamadı. Başka bir uygulama veya mod dene.');
          toolTitle = es('Showed numbers', 'Numaralar gösterildi');
          eventText = summary;
          break;
        }
        case 'click_number': {
          let elements = this.latestElements;
          if (!this.numbersVisible || elements.length === 0) {
            const target = this.boundWindow ?? (await this.topWindow());
            if (!target) throw new Error(es('No other app window is open.', 'Başka açık uygulama penceresi yok.'));
            const snap = await this.scanWindow(target, true);
            elements = snap.elements;
            this.numbersVisible = true;
            this.deps.overlay.setNumbers(snap.elements, true);
          }
          const el = elements.find((e) => e.num === cmd.num);
          if (!el) throw new Error(es(`There is no number ${cmd.num} on screen. Say "show numbers" and look again.`, `Ekranda ${cmd.num} numarası yok. "Numaraları göster" de ve tekrar bak.`));
          const res = await helper.call<{ x: number; y: number }>('click', {
            mode: 'physical', hwnd, parentPid: pid, elementId: el.id, button: cmd.button, count: cmd.count,
          }, 20000);
          const verb = cmd.button === 'right' ? es('Right-clicked', 'Sağ tıklandı') : cmd.count > 1 ? es('Double-clicked', 'Çift tıklandı') : es('Clicked', 'Tıklandı');
          summary = es(`${verb} ${el.role} "${clip(el.name || el.role, 40)}" (#${cmd.num}) at (${Math.round(res.x)}, ${Math.round(res.y)}).`, `#${cmd.num} ${el.role} "${clip(el.name || el.role, 40)}" (${Math.round(res.x)}, ${Math.round(res.y)}) ${verb.toLowerCase()}.`);
          toolTitle = es('Clicked', 'Tıklandı');
          eventText = summary;
          break;
        }
        case 'type': {
          const res = await helper.call<{ readback?: string }>('type', { mode: 'physical', hwnd, parentPid: pid, text: cmd.text, allowPassword: false }, 30000);
          const rb = res.readback ? es(` Read back: "${clip(res.readback, 80)}".`, ` Geri okunan: "${clip(res.readback, 80)}".`) : '';
          summary = es(`Typed ${cmd.text.length} characters.${rb}`, `${cmd.text.length} karakter yazıldı.${rb}`);
          toolTitle = es('Typed', 'Yazıldı');
          eventText = es(`Typed "${clip(cmd.text, 60)}".`, `"${clip(cmd.text, 60)}" yazıldı.`);
          break;
        }
        case 'press': {
          await helper.call('press_keys', { hwnd, parentPid: pid, keys: cmd.keys }, 15000);
          summary = es(`Pressed ${cmd.keys.replace(/\+/g, ' + ')}.`, `${cmd.keys.replace(/\+/g, ' + ')} tuşlarına basıldı.`);
          toolTitle = es('Pressed keys', 'Tuşlara basıldı');
          eventText = summary;
          break;
        }
        case 'scroll': {
          await helper.call('scroll', { mode: 'physical', hwnd, parentPid: pid, direction: cmd.direction, amount: cmd.amount }, 25000);
          summary = es(`Scrolled ${cmd.direction} by ${cmd.amount}.`, `${cmd.amount} adım ${cmd.direction === 'up' ? 'yukarı' : cmd.direction === 'down' ? 'aşağı' : cmd.direction === 'left' ? 'sola' : 'sağa'} kaydırıldı.`);
          toolTitle = es('Scrolled', 'Kaydırıldı');
          eventText = summary;
          break;
        }
        case 'open': {
          if (cmd.target.kind === 'url') await helper.call('open', { kind: 'url', url: cmd.target.url }, 10000);
          else await helper.call('open', { kind: 'app', file: cmd.target.file, args: cmd.target.args }, 10000);
          await sleep(500, signal);
          summary = es(`Opened ${cmd.target.label}.`, `${cmd.target.label} açıldı.`);
          toolTitle = es('Opened', 'Açıldı');
          eventText = summary;
          break;
        }
        case 'screenshot': {
          const stamp = new Date();
          const pad = (n: number, l = 2) => String(n).padStart(l, '0');
          const name = `Skyfall-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.png`;
          const file = path.join(picturesDir(), name);
          const res = await helper.call<{ path: string; width: number; height: number }>('screenshot', { path: file, format: 'png' }, 20000);
          try {
            const b64 = fs.readFileSync(res.path).toString('base64');
            this.deps.emitScreenshot(`data:image/png;base64,${b64}`);
          } catch {
            /* preview is optional */
          }
          summary = es(`Screenshot saved to ${res.path} (${res.width}x${res.height}).`, `Ekran görüntüsü kaydedildi: ${res.path} (${res.width}x${res.height}).`);
          toolTitle = es('Took a screenshot', 'Ekran görüntüsü alındı');
          eventText = summary;
          break;
        }
        default:
          break;
      }
    } catch (e) {
      ok = false;
      isError = true;
      const msg = errorMessage(e);
      summary = msg;
      eventText = msg;
      toolTitle = es('Could not do that', 'Bu yapılamadı');
    }

    if (this.task !== run) return run;
    run.toolCalls = 1;
    run.turns = 1;
    this.addEvent(run, 'tool', clip(eventText, 240), { ok: !isError, title: toolTitle, tool: cmd.kind });
    this.emitTask(run);
    this.finishTask(run, { ok, summary, status: ok ? 'done' : 'done' });
    return run;
  }

  private async scanWindow(win: WindowInfo, showNumbersIfSet: boolean): Promise<UiSnapshot> {
    const res = await this.deps.helper.call<{ snapshot: UiSnapshot }>('uia_scan', { hwnd: win.hwnd, maxElements: 140, includeText: false }, 20000).catch(async () => {
      // Bound or listed window may be stale; fall back to the topmost other window.
      const top = await this.topWindow();
      if (!top) throw new Error('No other app window is open to scan.');
      return this.deps.helper.call<{ snapshot: UiSnapshot }>('uia_scan', { hwnd: top.hwnd, maxElements: 140, includeText: false }, 20000);
    });
    const snap: UiSnapshot = { ...res.snapshot, scannedAt: Date.now() };
    this.latestElements = snap.elements;
    if (this.deps.store.getSettings().captureBorder) {
      this.deps.overlay.setCapture(win, clip(win.title || win.process || 'Window', 48), 'brand');
    }
    void showNumbersIfSet;
    return snap;
  }
}

export type { AppEvent, ProviderError };
