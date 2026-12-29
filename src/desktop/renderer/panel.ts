import { installCursorLayer } from "./cursor-layer.ts";
import { applyDomTranslations, lx, lxT, normalizeLanguage, setCurrentLanguage, t, type AppLanguage } from "./i18n.ts";
import { applyThemeToDocument } from "./theme.ts";

type HostState = import("../bridge.ts").HostState;
type AgentEventView = import("../bridge.ts").AgentEventView;
type SkyfallBridge = import("../bridge.ts").SkyfallBridge;
type ProviderSummary = import("../bridge.ts").ProviderSummary;
type VoicePhase = import("../bridge.ts").VoicePhase;
type AgentMode = import("../../config/schema.ts").AgentMode;

const skyfall = (window as unknown as { skyfall: SkyfallBridge }).skyfall;

const PANEL_POSITION_KEY = "skyfall.panel.position.v1";

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const root = byId<HTMLDivElement>("panel-root");
const shell = byId<HTMLElement>("panel-shell");
const content = byId<HTMLDivElement>("panel-content");
const statusPill = byId<HTMLSpanElement>("panel-status-pill");
const statusText = byId<HTMLSpanElement>("panel-status-text");
const launcher = byId<HTMLButtonElement>("panel-launcher");
const openMainButton = byId<HTMLButtonElement>("panel-open-main");
const quickButton = byId<HTMLButtonElement>("panel-quick");
const settingsButton = byId<HTMLButtonElement>("panel-settings");
const hideButton = byId<HTMLButtonElement>("panel-hide");
const providerLabel = byId<HTMLSpanElement>("panel-provider");
const modeLabel = byId<HTMLButtonElement>("panel-mode");
const modePicker = byId<HTMLDivElement>("panel-mode-picker");
const modeConfirmBox = byId<HTMLDivElement>("panel-mode-confirm");
const modeConfirmText = byId<HTMLSpanElement>("panel-mode-confirm-text");
const modeConfirmCancel = byId<HTMLButtonElement>("panel-mode-confirm-cancel");
const modeConfirmOk = byId<HTMLButtonElement>("panel-mode-confirm-ok");
const modeOptionButtons = [...modePicker.querySelectorAll<HTMLButtonElement>("[data-mode-option]")];
const statusLine = byId<HTMLDivElement>("panel-status-line");
const telemetry = byId<HTMLDivElement>("panel-telemetry");
const activityBox = byId<HTMLDivElement>("panel-activity");
const activityText = byId<HTMLSpanElement>("panel-activity-text");
const form = byId<HTMLFormElement>("panel-form");
const taskInput = byId<HTMLInputElement>("panel-task-input");
const micButton = byId<HTMLButtonElement>("panel-mic-button");
const runButton = byId<HTMLButtonElement>("panel-run-button");
const moreButton = byId<HTMLButtonElement>("panel-more");
const sheet = byId<HTMLDivElement>("panel-sheet");
const menuProvider = byId<HTMLButtonElement>("panel-menu-provider");
const menuVoice = byId<HTMLButtonElement>("panel-menu-voice");
const menuAuthority = byId<HTMLButtonElement>("panel-menu-authority");
const menuVoiceValue = byId<HTMLSpanElement>("panel-menu-voice-value");
const replyModeValue = byId<HTMLSpanElement>("panel-reply-mode-value");
const menuHotkey = byId<HTMLSpanElement>("panel-menu-hotkey");
const memoryLabel = byId<HTMLSpanElement>("panel-memory");
const replyModeButton = byId<HTMLButtonElement>("panel-reply-mode");
const newSessionButton = byId<HTMLButtonElement>("panel-new-session");
const replyBox = byId<HTMLDivElement>("panel-reply");
const replyText = byId<HTMLSpanElement>("panel-voice-reply");
const errorBox = byId<HTMLDivElement>("panel-error");
const blockerBox = byId<HTMLDivElement>("panel-blocker");
const blockerText = byId<HTMLSpanElement>("panel-blocker-text");
const blockerAction = byId<HTMLButtonElement>("panel-blocker-action");
const approvalBox = byId<HTMLDivElement>("panel-approval");
const approvalCountdown = byId<HTMLSpanElement>("panel-approval-countdown");
const approvalAction = byId<HTMLDivElement>("panel-approval-action");
const denyButton = byId<HTMLButtonElement>("panel-deny");
const approveButton = byId<HTMLButtonElement>("panel-approve");
const killBox = byId<HTMLDivElement>("panel-kill");
const rearmButton = byId<HTMLButtonElement>("panel-rearm");
const panelVoice = byId<HTMLDivElement>("panel-voice");
const panelVoicePhase = byId<HTMLSpanElement>("panel-voice-phase");
const panelVoicePartial = byId<HTMLSpanElement>("panel-voice-partial");
const panelVoiceWhisper = byId<HTMLSpanElement>("panel-voice-whisper");
const panelVoiceDuck = byId<HTMLSpanElement>("panel-voice-duck");
const panelVoiceBar = byId<HTMLProgressElement>("panel-voice-bar");
const panelVoiceStop = byId<HTMLButtonElement>("panel-voice-stop");

const MODE_LABELS: Record<string, string> = {
  dry_run: "Dry run",
  guide: "Guide",
  background: "Background",
  drive: "Drive",
  live: "Live",
};

function panelLocale(lang: AppLanguage): string {
  switch (lang) {
    case "tr":
      return "tr-TR";
    case "de":
      return "de-DE";
    case "es":
      return "es-ES";
    case "fr":
      return "fr-FR";
    case "ru":
      return "ru-RU";
    default:
      return "en-US";
  }
}

function panelModeLabel(mode: string): string {
  return lx(MODE_LABELS[mode] ?? mode).toLocaleUpperCase(panelLocale(panelLang()));
}

let state: HostState | null = null;
let busy = false;
let pendingApproval: { requestId: string; expiresAt: number } | null = null;
let lastOutcome: { label: string; detail?: string; tone: "ok" | "warn" | "danger" } | null = null;
let lastKillTs = 0;
let lastSubmittedTask = "";
let lastError = "";
let lastLiveStep = "";
let liveCaption = "";
// Last written assistant reply (streamed voice, tool say, done or finished).
let liveReplyText = "";
let smoothedVoiceLevel = 0;
let panelOpen = false;
let sheetOpen = false;
let modePickerOpen = false;
let pendingPanelMode: AgentMode | null = null;

type ActivityTone = "idle" | "active" | "thought" | "warn" | "danger" | "ok";
let activityLine = "";
let activityTone: ActivityTone = "idle";
let activityHistory: string[] = [];

function panelLang(): AppLanguage {
  return normalizeLanguage(state?.config.general.language);
}

function actionKindLabel(kind: string): string {
  const key = `action.${kind}`;
  const label = t(panelLang(), key);
  return label === key ? kind : label;
}

// Compact, safe activity summary. It only ever includes the action kind and
// normalized target coordinates — never typed text, clipboard data, shell
// commands, URLs or provider reasoning content.
function describeActivityAction(
  record: { action?: unknown; target?: { x: number; y: number }; executed?: boolean },
  prefix?: string,
): string {
  const raw = record.action as { action?: unknown } | null | undefined;
  const kind = typeof raw?.action === "string" ? raw.action : "action";
  let line = actionKindLabel(kind);
  if (
    record.target &&
    Number.isFinite(record.target.x) &&
    Number.isFinite(record.target.y)
  ) {
    line += ` (${Math.round(record.target.x)}, ${Math.round(record.target.y)})`;
  }
  const mode = state?.config.agent.mode;
  const lang = panelLang();
  if (record.executed === false) {
    line += ` · ${t(lang, mode === "dry_run" || mode === "guide" ? "panel.activity.planned" : "panel.activity.failed")}`;
  }
  return prefix ? `${prefix} · ${line}` : line;
}

function renderActivity(): void {
  const hasLine = activityLine.length > 0;
  activityBox.hidden = !hasLine;
  activityBox.dataset.tone = hasLine ? activityTone : "idle";
  activityBox.dataset.busy = String(busy);
  activityText.textContent = activityLine;
  activityBox.title = activityHistory.length > 0 ? activityHistory.join("\n") : activityLine;
  activityBox.setAttribute("aria-label", t(panelLang(), "panel.activity_label"));
}

function setActivity(text: string, tone: ActivityTone = "active"): void {
  const next = text.length > 0 ? truncate(text, 160) : "";
  if (next === activityLine && tone === activityTone) {
    renderActivity();
    return;
  }
  activityLine = next;
  activityTone = next ? tone : "idle";
  if (next.length > 0) {
    if (activityHistory[activityHistory.length - 1] !== next) {
      activityHistory.push(next);
      if (activityHistory.length > 12) activityHistory.shift();
    }
    activityBox.classList.remove("is-fresh");
    void activityBox.offsetWidth;
    activityBox.classList.add("is-fresh");
  }
  renderActivity();
}

function setPanelOpen(open: boolean, focusInput = false): void {
  if (panelOpen === open) {
    if (open && focusInput) {
      taskInput.focus();
      taskInput.select();
    }
    return;
  }
  panelOpen = open;
  shell.dataset.open = String(open);
  launcher.hidden = open;
  form.hidden = !open;
  telemetry.hidden = !open;
  launcher.setAttribute("aria-expanded", String(open));
  if (!open) {
    if (modePickerOpen) setModePickerOpen(false);
    if (sheetOpen) setSheetOpen(false);
  }
  shell.classList.remove("is-opening", "is-closing");
  void shell.offsetWidth;
  shell.classList.add(open ? "is-opening" : "is-closing");
  render();
  if (open && focusInput) {
    window.requestAnimationFrame(() => {
      if (!panelOpen) return;
      taskInput.focus();
      taskInput.select();
    });
  }
  reportHeight();
}

function setModePickerOpen(open: boolean): void {
  modePickerOpen = open;
  modePicker.hidden = !open;
  modeLabel.setAttribute("aria-expanded", String(open));
  if (!open) {
    pendingPanelMode = null;
    modeConfirmBox.hidden = true;
  }
  reportHeight();
}

function needsModeConfirm(mode: AgentMode): boolean {
  return mode === "background" || mode === "drive" || mode === "live";
}

function commitPanelMode(mode: AgentMode): void {
  void skyfall
    .setMode(mode)
    .then((result) => {
      if (result.ok) {
        lastError = "";
        setModePickerOpen(false);
        applyState(result.state);
      } else {
        setError(result.errors[0] ?? lx("Mod değiştirilemedi."));
      }
    })
    .catch((error: unknown) => {
      setError(error instanceof Error ? error.message : lx("Mod değiştirilemedi."));
    });
}

function setSheetOpen(open: boolean): void {
  sheetOpen = open;
  sheet.hidden = !open;
  shell.dataset.expanded = String(open);
  moreButton.setAttribute("aria-expanded", String(open));
  moreButton.classList.toggle("is-open", open);
  const lang = panelLang();
  moreButton.title = t(lang, open ? "panel.controls_close" : "panel.controls_open");
  moreButton.setAttribute("aria-label", moreButton.title);
}

function livePhaseShortLabel(phase: VoicePhase): string {
  const lang = panelLang();
  switch (phase) {
    case "starting":
      return t(lang, "panel.voice.starting");
    case "listening":
      return t(lang, "panel.voice.listening");
    case "hearing":
      return t(lang, "panel.voice.hearing");
    case "thinking":
      return t(lang, "panel.voice.thinking");
    case "speaking":
      return t(lang, "panel.voice.speaking");
    default:
      return t(lang, "panel.ready");
  }
}

function whisperSetupText(whisper: HostState["voice"]["whisper"]): { text: string; active: boolean } {
  const step = whisper.step === "engine" ? lx("motor") : whisper.step === "model" ? lx("model") : lx("hazırlık");
  switch (whisper.phase) {
    case "downloading":
      return {
        text: lxT("Yerel Whisper indiriliyor · {{0}} · %{{1}}", [step, Math.round(whisper.percent)]),
        active: true,
      };
    case "verifying":
      return { text: lx("Yerel Whisper doğrulanıyor…"), active: true };
    case "extracting":
      return { text: lx("Yerel Whisper açılıyor…"), active: true };
    case "starting":
      return { text: lx("Yerel Whisper başlatılıyor…"), active: true };
    case "error":
      return { text: lxT("Whisper hazır değil: {{0}}", [(whisper.error ?? lx("bilinmeyen hata"))]), active: false };
    default:
      return { text: "", active: false };
  }
}

function applyVoiceLevel(level: { rms: number; peak: number; speaking: boolean }): void {
  const rms = Number.isFinite(level.rms) ? Math.max(0, level.rms) : 0;
  const target = Math.min(1, Math.sqrt(rms * 5));
  smoothedVoiceLevel =
    target > smoothedVoiceLevel ? target : smoothedVoiceLevel * 0.8 + target * 0.2;
  panelVoice.style.setProperty("--voice-level", smoothedVoiceLevel.toFixed(3));
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

function formatAction(action: unknown): string {
  try {
    const text = JSON.stringify(action);
    return text && text.length > 320 ? `${text.slice(0, 319)}…` : (text ?? String(action));
  } catch {
    return String(action);
  }
}

let appliedPanelThemeKey = "";

function applyPanelTheme(next: HostState): void {
  const theme = next.config.general.theme;
  const custom = next.config.general.customTheme;
  const light = window.matchMedia("(prefers-color-scheme: light)").matches;
  const image = typeof custom.backgroundImage === "string" ? custom.backgroundImage : "";
  const rest = { ...custom, backgroundImage: "" };
  const key =
    theme === "custom"
      ? `custom|${light ? 1 : 0}|${JSON.stringify(rest)}|${image.length}|${image.slice(0, 48)}|${image.slice(-48)}`
      : `${theme}|${light ? 1 : 0}`;
  if (key === appliedPanelThemeKey) return;
  appliedPanelThemeKey = key;
  applyThemeToDocument(document.documentElement, theme, custom, light);
}

function setError(message: string): void {
  lastError = message;
  render();
}

function activeProvider(): ProviderSummary | undefined {
  return state?.providers.find((provider) => provider.active);
}

/* ---------- Rendering ---------- */

function render(): void {
  renderActivity();
  if (!state) {
    statusText.textContent = lx("Bağlanıyor");
    statusPill.dataset.tone = "idle";
    statusLine.textContent = lx("Skyfall'a bağlanılıyor…");
    statusLine.dataset.tone = "idle";
    return;
  }

  const active = activeProvider();
  const voice = state.voice;
  const killShowing = !killBox.hidden;

  providerLabel.textContent = (active ? `${active.name} · ${active.model}` : lx("Sağlayıcı yok"));
  providerLabel.title = active ? `${active.id} / ${active.model}` : "";
  providerLabel.classList.add("panel-provider-btn");
  const mode = state.config.agent.mode;
  modeLabel.textContent = panelModeLabel(mode);
  modeLabel.dataset.mode = mode;
  for (const btn of modeOptionButtons) {
    const optMode = btn.dataset.modeOption;
    const isActive = optMode === mode;
    btn.classList.toggle("is-active", isActive);
    btn.setAttribute("aria-pressed", String(isActive));
  }

  // Pill
  const lang = panelLang();
  let pillTone: "idle" | "active" | "warn" | "danger" | "ok" = "idle";
  let pillLabel = t(lang, "panel.ready");
  if (killShowing) {
    pillTone = "danger";
    pillLabel = t(lang, "panel.pill.stopped");
  } else if (pendingApproval) {
    pillTone = "warn";
    pillLabel = t(lang, "panel.pill.approval");
  } else if (voice.listening) {
    pillTone = voice.live.active && voice.live.muted ? "warn" : "active";
    pillLabel = voice.live.active
      ? voice.live.muted
        ? t(lang, "panel.pill.muted")
        : livePhaseShortLabel(voice.live.phase)
      : t(lang, "panel.voice.listening");
  } else if (busy) {
    pillTone = "active";
    pillLabel = t(lang, "panel.pill.running");
  } else if (lastOutcome?.tone === "ok") {
    pillTone = "ok";
    pillLabel = t(lang, "panel.pill.done");
  }
  statusText.textContent = pillLabel;
  statusPill.dataset.tone = pillTone;
  launcher.dataset.tone = pillTone;
  launcher.title = t(lang, "panel.launcher_open");
  launcher.setAttribute("aria-label", launcher.title);
  quickButton.title = t(lang, "panel.quick_settings");
  quickButton.setAttribute("aria-label", quickButton.title);

  // Status line
  let line = t(lang, "panel.status_idle");
  let lineTone: "idle" | "active" | "warn" | "danger" | "ok" = "idle";
  const blockers = active?.blockers ?? [];
  if (killShowing) {
    line = t(lang, "panel.line.kill");
    lineTone = "danger";
  } else if (pendingApproval) {
    line = t(lang, "panel.line.approval");
    lineTone = "warn";
  } else if (busy) {
    if (lastLiveStep) {
      line = lastLiveStep;
    } else {
      const task = state.agent.currentTask ?? lastSubmittedTask;
      line = task
        ? t(lang, "panel.line.running_task", { task: truncate(task, 96) })
        : t(lang, "panel.line.running");
    }
    lineTone = "active";
  } else if (lastOutcome) {
    line = `${lastOutcome.label}${lastOutcome.detail ? ` · ${truncate(lastOutcome.detail, 110)}` : ""}`;
    lineTone = lastOutcome.tone;
  } else if (voice.listening) {
    if (voice.live.active && voice.live.muted) {
      line = t(lang, "panel.line.muted");
      lineTone = "warn";
    } else {
      line = t(lang, "panel.line.listening");
      lineTone = "active";
    }
  } else if (!active) {
    line = t(lang, "panel.line.no_provider");
    lineTone = "warn";
  } else if (blockers.length > 0) {
    line = t(lang, "panel.line.blocked");
    lineTone = "warn";
  }
  statusLine.textContent = line;
  statusLine.dataset.tone = lineTone;
  statusLine.title = line;

  // Error + blocker banners
  const showBlocker = !killShowing && !pendingApproval && !busy && blockers.length > 0;
  const duplicateBlockerError =
    showBlocker &&
    lastError.length > 0 &&
    (lastError === blockers[0]?.message || blockers.some((blocker) => blocker.message === lastError));
  errorBox.hidden = lastError.length === 0 || duplicateBlockerError;
  errorBox.textContent = duplicateBlockerError ? "" : lastError;

  blockerBox.hidden = !showBlocker;
  if (showBlocker) {
    const first = blockers[0]?.message ?? lx("Sağlayıcı hazır değil.");
    blockerText.textContent =
      blockers.length > 1 ? `${first} (+${blockers.length - 1})` : first;
  }

  // Composer state
  runButton.textContent = t(lang, busy ? "panel.stop" : "panel.run");
  runButton.classList.toggle("is-busy", busy);
  runButton.title = busy ? t(lang, "panel.stop") : t(lang, "panel.run");
  runButton.disabled = !busy && !active;
  taskInput.disabled = busy;

  const micDisabled = !voice.enabled || voice.stt.mode === "off";
  const micMuted = voice.live.active && voice.live.muted;
  micButton.disabled = micDisabled;
  micButton.classList.toggle("is-muted", micMuted);
  micButton.setAttribute("aria-pressed", String(micMuted ? false : voice.listening));
  micButton.title = (micDisabled ? lx("Sesli komut kapalı (Ayarlar → Ses)") : (voice.listening ? (voice.live.active ? (micMuted ? lx("Mikrofonu aç") : lx("Mikrofonu kapat (sessiz)")) : lx("Dinlemeyi durdur")) : lx("Sesli komut başlat")));
  micButton.setAttribute("aria-label", micButton.title);

  // Live voice bar: phase, partial caption, local Whisper setup progress.
  const live = voice.live;
  const phase: VoicePhase =
    live.active && !live.muted ? live.phase : voice.listening && !live.active ? "listening" : "off";
  document.documentElement.dataset.voicePhase = phase;
  if (phase === "off") {
    smoothedVoiceLevel = 0;
    panelVoice.style.setProperty("--voice-level", "0");
  }
  panelVoice.hidden = !live.active;
  panelVoiceStop.disabled = !live.active;
  if (live.active) {
    panelVoicePhase.textContent = (live.muted ? lx("Sessiz") : livePhaseShortLabel(live.phase));
    const caption = liveCaption.trim();
    panelVoicePartial.hidden = caption.length === 0;
    panelVoicePartial.textContent = caption;
    const whisper = whisperSetupText(voice.whisper);
    panelVoiceWhisper.hidden = whisper.text.length === 0;
    panelVoiceWhisper.textContent = whisper.text;
    panelVoiceBar.hidden = !whisper.active;
    if (whisper.active) {
      panelVoiceBar.value = Math.max(0, Math.min(100, voice.whisper.percent));
    }
  }
  // Smart PC audio ducking badge: small, monochrome, and only while a duck is
  // actually holding the Windows render volume down.
  const duck = voice.duck;
  const duckShown = live.active && duck.enabled && duck.ducked;
  panelVoiceDuck.hidden = !duckShown;
  panelVoiceDuck.textContent = (duckShown ? lxT("PC sesi kısıldı · %{{0}}", [Math.round(duck.volume * 100)]) : "");
  document.documentElement.dataset.voiceDuck = duckShown ? "on" : "off";

  // Written assistant reply (bottom rail; grows downward with the message).
  const reply = liveReplyText.trim();
  replyBox.hidden = reply.length === 0;
  if (replyText.textContent !== reply) {
    replyText.textContent = reply;
    if (reply.length > 0) {
      // Once the panel reaches its height cap the shell scrolls; keep the
      // newest streamed lines visible at the bottom.
      window.requestAnimationFrame(() => {
        if (shell.scrollHeight > shell.clientHeight + 1) {
          shell.scrollTop = shell.scrollHeight;
        }
      });
    }
  }

  // Reply mode: written by default; switch to voice when the user wants it.
  const speak = state.config.voice.speakReplies === true;
  const ttsOff = state.config.voice.tts === "off";
  const replySpoken = speak && !ttsOff;
  replyModeValue.textContent = t(panelLang(), replySpoken ? "panel.voice_mode" : "panel.text_mode");
  replyModeButton.setAttribute("aria-pressed", String(replySpoken));
  replyModeButton.disabled = ttsOff;
  replyModeButton.title = (ttsOff ? lx("Seslendirme kapalı (Ayarlar → Ses)") : (speak ? lx("Yanıtlar sesli okunuyor; yazılıya geçmek için tıklayın") : lx("Yanıtlar yazılı; sesli okunması için tıklayın")));

  // Control sheet summary rows.
  const backendLabel =
    state.config.voice.liveBackend === "gemini"
      ? "Gemini Live"
      : state.config.voice.liveBackend === "openai_realtime"
        ? "OpenAI Realtime"
        : state.config.voice.liveBackend === "local_whisper"
          ? "Yerel Whisper"
          : "Otomatik";
  menuVoiceValue.textContent = !voice.enabled
    ? t(lang, "panel.off")
    : live.active
      ? `${backendLabel} · ${live.muted ? t(lang, "panel.pill.muted") : livePhaseShortLabel(live.phase)}`
      : backendLabel;
  menuHotkey.textContent = voice.micHotkey ? `${voice.hotkey} · ${voice.micHotkey}` : voice.hotkey || "—";

  // Memory + session footer
  const memory = state.memory;
  const memoryCount = memory.facts.length + memory.preferences.length;
  const sessionCount = memory.session.entries.length;
  if (!memory.enabled) {
    memoryLabel.textContent = t(lang, "panel.memory_off");
    memoryLabel.title = t(lang, "panel.memory_off");
  } else {
    memoryLabel.textContent =
      memoryCount > 0
        ? `${t(lang, "panel.memory")} · ${memoryCount}`
        : memory.persistent
          ? t(lang, "panel.memory_local")
          : t(lang, "panel.memory_session");
    memoryLabel.title = lxT("{{0}} · {{1}} öğretilen{{2}}", [(memory.persistent ? lx("Şifreli yerel hafıza") : lx("Oturum belleği")), memoryCount, (sessionCount > 0 ? lxT(" · {{0}} mesaj", [sessionCount]) : "")]);
  }
  newSessionButton.disabled = busy || !memory.enabled;
  newSessionButton.title = (!memory.enabled ? lx("Hafıza kapalı (Ayarlar → Ajan Davranışı)") : (busy ? lx("Görev çalışırken yeni oturum başlatılamaz") : lx("Yeni oturum başlat; önceki sohbet bağlamdan çıkar")));

  // Approval card
  approvalBox.hidden = !pendingApproval;
  if (pendingApproval) {
    const remaining = Math.max(0, Math.ceil((pendingApproval.expiresAt - Date.now()) / 1000));
    approvalCountdown.textContent = (remaining > 0 ? lxT("{{0}} sn içinde", [remaining]) : lx("süre doldu"));
  } else {
    approveButton.disabled = false;
    denyButton.disabled = false;
  }
}

function tickApproval(): void {
  if (!pendingApproval || approvalBox.hidden) return;
  const remaining = Math.max(0, Math.ceil((pendingApproval.expiresAt - Date.now()) / 1000));
  approvalCountdown.textContent = (remaining > 0 ? lxT("{{0}} sn içinde", [remaining]) : lx("süre doldu"));
  if (remaining === 0) {
    approveButton.disabled = true;
    denyButton.disabled = true;
  }
}

/* ---------- State + events ---------- */

let appliedPanelLang: AppLanguage | null = null;
let pendingPanelState: HostState | null = null;
let panelRenderRaf: number | null = null;

function flushPanelState(): void {
  panelRenderRaf = null;
  const next = pendingPanelState;
  if (!next) return;
  pendingPanelState = null;
  state = next;
  busy = next.agent.running;
  liveCaption = next.voice.live.active ? (next.voice.live.partial ?? "") : "";
  applyPanelTheme(next);
  const lang = setCurrentLanguage(normalizeLanguage(next.config.general.language));
  if (appliedPanelLang !== lang) {
    appliedPanelLang = lang;
    applyDomTranslations(document, lang);
  }
  if (!next.agent.running) {
    pendingApproval = null;
    approveButton.disabled = false;
    denyButton.disabled = false;
  }
  if (next.killSwitch.armed) {
    killBox.hidden = true;
  } else if (next.killSwitch.lastTriggeredAt !== undefined) {
    lastKillTs = next.killSwitch.lastTriggeredAt;
    killBox.hidden = false;
  }
  render();
}

function applyState(next: HostState): void {
  pendingPanelState = next;
  if (state === null) {
    flushPanelState();
    return;
  }
  if (panelRenderRaf === null) {
    panelRenderRaf = window.requestAnimationFrame(flushPanelState);
  }
}

function showKill(ts: number): void {
  if (lastKillTs === ts && !killBox.hidden) return;
  lastKillTs = ts;
  pendingApproval = null;
  approveButton.disabled = false;
  denyButton.disabled = false;
  killBox.hidden = false;
  setActivity(t(panelLang(), "panel.activity.kill"), "danger");
  render();
}

function handleAgentEvent(event: AgentEventView): void {
  switch (event.type) {
    case "run_started": {
      busy = true;
      lastSubmittedTask = event.task;
      lastOutcome = null;
      lastError = "";
      lastLiveStep = "";
      pendingApproval = null;
      // Live voice tool runs keep streaming their own transcript; any other
      // run starts a fresh answer at the bottom of the panel.
      if (event.providerId !== "gemini-live" && event.providerId !== "openai-realtime") {
        liveReplyText = "";
      }
      setActivity(t(panelLang(), "panel.activity.started"), "active");
      // Submitting a task (typed or spoken) folds the composer back down to
      // the floating icon so the panel stays out of the way while it works.
      if (panelOpen) setPanelOpen(false);
      else render();
      return;
    }
    case "provider_fallback":
      lastOutcome = {
        label: lx("Yedek sağlayıcıya geçildi"),
        detail: `${event.to}${event.reason ? ` · ${event.reason}` : ""}`,
        tone: "warn",
      };
      setActivity(
        t(panelLang(), "panel.activity.fallback", { provider: event.to }),
        "warn",
      );
      render();
      return;
    case "approval_request":
      pendingApproval = { requestId: event.requestId, expiresAt: event.expiresAt };
      approvalAction.textContent = formatAction(event.action);
      approveButton.disabled = false;
      denyButton.disabled = false;
      lastError = "";
      setActivity(
        t(panelLang(), "panel.activity.approval", {
          action: actionKindLabel(event.action.action),
        }),
        "warn",
      );
      render();
      tickApproval();
      return;
    case "approval_resolved":
      if (pendingApproval?.requestId === event.requestId) {
        pendingApproval = null;
        setActivity(
          t(panelLang(), event.approved ? "panel.activity.approved" : "panel.activity.denied"),
          event.approved ? "ok" : "warn",
        );
        render();
      }
      return;
    case "finished": {
      busy = false;
      lastLiveStep = "";
      pendingApproval = null;
      approveButton.disabled = false;
      denyButton.disabled = false;
      const status = event.status;
      if (
        status === "done" &&
        typeof event.message === "string" &&
        event.message.trim().length > 0
      ) {
        liveReplyText = event.message;
      }
      const lang = panelLang();
      if (status === "done") {
        lastOutcome = { label: lx("Tamamlandı"), detail: event.message, tone: "ok" };
        setActivity(t(lang, "panel.activity.finished_done"), "ok");
      } else if (status === "aborted") {
        lastOutcome = { label: lx("Durduruldu"), detail: event.message, tone: "warn" };
        setActivity(t(lang, "panel.activity.finished_aborted"), "warn");
      } else if (status === "blocked") {
        lastOutcome = {
          label: lx("Engellendi"),
          detail: event.message ?? event.error,
          tone: "warn",
        };
        setActivity(t(lang, "panel.activity.finished_blocked"), "warn");
      } else {
        lastOutcome = {
          label: lx("Başarısız"),
          detail: ((event.error ?? event.message) ?? lxT("{{0}} adım", [event.executed])),
          tone: "danger",
        };
        setActivity(t(lang, "panel.activity.finished_failed"), "danger");
      }
      render();
      return;
    }
    case "session": {
      const inner = event.event;
      const lang = panelLang();
      if (inner.type === "error") {
        lastOutcome = { label: lx("Hata"), detail: inner.message, tone: "danger" };
        setActivity(t(lang, "panel.activity.error"), "danger");
        render();
      } else if (inner.type === "say") {
        if (inner.text.trim().length > 0) {
          liveReplyText = inner.text;
          setActivity(t(lang, "panel.activity.reply_ready"), "ok");
          render();
        }
      } else if (inner.type === "done") {
        if (typeof inner.message === "string" && inner.message.trim().length > 0) {
          liveReplyText = inner.message;
        }
        setActivity(t(lang, "panel.activity.done"), "ok");
        render();
      } else if (inner.type === "turn_started") {
        setActivity(t(lang, "panel.activity.turn", { turn: inner.turn }), "active");
      } else if (inner.type === "thought") {
        setActivity(t(lang, "panel.activity.thinking", { turn: inner.turn }), "thought");
      } else if (inner.type === "notice") {
        setActivity(
          t(lang, "panel.activity.notice", { message: truncate(inner.message, 120) }),
          "idle",
        );
      } else if (inner.type === "blocked") {
        setActivity(
          t(lang, "panel.activity.blocked", { reason: truncate(inner.reason, 60) }),
          "warn",
        );
      } else if (inner.type === "action") {
        const record = inner.record;
        const label = describeActivityAction(record);
        lastLiveStep = label;
        setActivity(label, "active");
        render();
      }
      return;
    }
    case "voice": {
      const voiceEvent = event.event;
      const lang = panelLang();
      if (voiceEvent.kind === "error") {
        lastError = voiceEvent.message;
        setActivity(t(lang, "panel.activity.error"), "danger");
      } else if (voiceEvent.kind === "partial") {
        liveCaption = voiceEvent.text;
      } else if (voiceEvent.kind === "reply_partial") {
        liveReplyText = voiceEvent.text;
      } else if (voiceEvent.kind === "reply") {
        liveReplyText = voiceEvent.text;
        liveCaption = "";
        setActivity(t(lang, "panel.activity.reply_ready"), "ok");
      } else if (voiceEvent.kind === "listening") {
        liveCaption = "";
        liveReplyText = "";
        setActivity(t(lang, "panel.activity.listening"), "active");
      } else if (voiceEvent.kind === "transcript") {
        liveCaption = "";
        liveReplyText = "";
        setActivity(t(lang, "panel.activity.command"), "active");
      } else if (voiceEvent.kind === "barge_in") {
        liveCaption = "";
        liveReplyText = "";
        setActivity(t(lang, "panel.activity.barge_in"), "active");
      } else if (voiceEvent.kind === "stopped") {
        liveCaption = "";
        if (!busy) setActivity(t(lang, "panel.activity.voice_stopped"), "idle");
      } else if (voiceEvent.kind === "phase") {
        if (!busy && voiceEvent.phase !== "off" && voiceEvent.phase !== "error") {
          setActivity(`${livePhaseShortLabel(voiceEvent.phase)}…`, "active");
        }
      }
      render();
      return;
    }
  }
}

/* ---------- Actions ---------- */

async function submitTask(): Promise<void> {
  if (busy) {
    try {
      await skyfall.cancel();
    } catch (error) {
      setError(error instanceof Error ? error.message : lx("Görev durdurulamadı."));
    }
    return;
  }
  const text = taskInput.value.trim();
  if (!text) {
    setError(lx("Önce bir görev yazın."));
    taskInput.focus();
    return;
  }
  lastError = "";
  lastSubmittedTask = text;
  lastOutcome = null;
  render();
  try {
    const result = await skyfall.run(text);
    if (result.accepted) {
      taskInput.value = "";
      busy = true;
      setActivity(t(panelLang(), "panel.activity.started"), "active");
      if (panelOpen) setPanelOpen(false);
      else render();
    } else {
      busy = false;
      setError(result.message || lx("Görev başlatılamadı."));
    }
  } catch (error) {
    setError(error instanceof Error ? error.message : lx("Görev başlatılamadı."));
  }
}

function resolveApproval(approved: boolean): void {
  const pending = pendingApproval;
  if (!pending) return;
  approveButton.disabled = true;
  denyButton.disabled = true;
  void skyfall.approve(pending.requestId, approved).catch((error: unknown) => {
    approveButton.disabled = false;
    denyButton.disabled = false;
    setError(error instanceof Error ? error.message : "Onay iletilemedi.");
  });
}

function openMain(tab?: string): void {
  void skyfall.openMainWindow(tab).catch((error: unknown) => {
    setError(error instanceof Error ? error.message : lx("Ana pencere açılamadı."));
  });
}

function wireEvents(): void {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitTask();
  });
  taskInput.addEventListener("input", () => {
    if (lastError.length > 0) {
      lastError = "";
      render();
    }
  });
  micButton.addEventListener("click", () => {
    if (!state) return;
    if (state.voice.listening && state.voice.live.active) {
      // Live mode: the mic button mutes the outgoing audio only and keeps the
      // conversation alive; the separate stop button ends the live session.
      const nextMuted = !state.voice.live.muted;
      void skyfall
        .setVoiceMuted(nextMuted)
        .then((result) => {
          if (!result.ok) setError(result.message);
        })
        .catch((error: unknown) => {
          setError(error instanceof Error ? error.message : lx("Mikrofon değiştirilemedi."));
        });
      return;
    }
    if (state.voice.listening) {
      void skyfall.stopListening();
      return;
    }
    void skyfall
      .startListening()
      .then((result) => {
        if (!result.ok) {
          setError(result.message);
          return;
        }
        setActivity(t(panelLang(), "panel.activity.listening"), "active");
        if (panelOpen) setPanelOpen(false);
        else render();
      })
      .catch((error: unknown) => {
        setError(error instanceof Error ? error.message : lx("Sesli komut başlatılamadı."));
      });
  });
  panelVoiceStop.addEventListener("click", () => {
    if (!state?.voice.listening) return;
    void skyfall.stopListening();
  });
  replyModeButton.addEventListener("click", () => {
    if (!state || state.config.voice.tts === "off") return;
    const next = state.config.voice.speakReplies !== true;
    void skyfall
      .setVoiceReplyMode(next)
      .then((result) => {
        if (result.ok) {
          lastError = "";
          applyState(result.state);
        } else {
          setError(result.errors[0] ?? lx("Yanıt modu değiştirilemedi."));
        }
      })
      .catch((error: unknown) => {
        setError(error instanceof Error ? error.message : lx("Yanıt modu değiştirilemedi."));
      });
  });
  approveButton.addEventListener("click", () => resolveApproval(true));
  denyButton.addEventListener("click", () => resolveApproval(false));
  launcher.addEventListener("click", () => setPanelOpen(true, true));
  openMainButton.addEventListener("click", () => openMain());
  quickButton.addEventListener("click", () => openMain("general"));
  modeLabel.addEventListener("click", () => setModePickerOpen(!modePickerOpen));
  for (const btn of modeOptionButtons) {
    btn.addEventListener("click", () => {
      const target = btn.dataset.modeOption as AgentMode | undefined;
      if (!target || !state) return;
      if (target === state.config.agent.mode) {
        setModePickerOpen(false);
        return;
      }
      if (needsModeConfirm(target)) {
        pendingPanelMode = target;
        modeConfirmText.textContent = t(panelLang(), "panel.mode_confirm_title", {
          mode: panelModeLabel(target),
        });
        modeConfirmBox.hidden = false;
        reportHeight();
        return;
      }
      commitPanelMode(target);
    });
  }
  modeConfirmCancel.addEventListener("click", () => {
    pendingPanelMode = null;
    modeConfirmBox.hidden = true;
    reportHeight();
  });
  modeConfirmOk.addEventListener("click", () => {
    const target = pendingPanelMode;
    pendingPanelMode = null;
    modeConfirmBox.hidden = true;
    if (target) commitPanelMode(target);
  });
  moreButton.addEventListener("click", () => setSheetOpen(!sheetOpen));
  providerLabel.addEventListener("click", () => openMain("provider"));
  menuProvider.addEventListener("click", () => openMain("provider"));
  menuVoice.addEventListener("click", () => openMain("voice"));
  menuAuthority.addEventListener("click", () => openMain("authority"));
  settingsButton.addEventListener("click", () => openMain("general"));
  blockerAction.addEventListener("click", () => openMain("provider"));
  hideButton.addEventListener("click", () => {
    void skyfall
      .setPanelVisible(false)
      .then((result) => {
        if (!result.ok) setError(result.errors[0] ?? "Panel gizlenemedi.");
      })
      .catch((error: unknown) => {
        setError(error instanceof Error ? error.message : "Panel gizlenemedi.");
      });
  });
  rearmButton.addEventListener("click", () => {
    rearmButton.disabled = true;
    void skyfall
      .armHelper()
      .then((result) => {
        rearmButton.disabled = false;
        if (result.ok) {
          killBox.hidden = true;
          applyState(result.state);
        } else {
          setError(result.errors.join(" · ") || lx("Yardımcı yeniden kurulamadı."));
        }
      })
      .catch((error: unknown) => {
        rearmButton.disabled = false;
        setError(error instanceof Error ? error.message : lx("Yardımcı yeniden kurulamadı."));
      });
  });
  newSessionButton.addEventListener("click", () => {
    if (!state || busy || !state.memory.enabled) return;
    newSessionButton.disabled = true;
    void skyfall
      .updateMemory({ op: "new_session" })
      .then((result) => {
        if (result.ok) {
          liveReplyText = "";
          activityHistory = [];
          setActivity("", "idle");
          lastOutcome = {
            label: lx("Yeni oturum"),
            detail: lx("Önceki sohbet bağlamdan çıkarıldı."),
            tone: "ok",
          };
          lastError = "";
          applyState(result.state);
        } else {
          setError(result.errors[0] ?? lx("Yeni oturum başlatılamadı."));
        }
      })
      .catch((error: unknown) => {
        setError(error instanceof Error ? error.message : lx("Yeni oturum başlatılamadı."));
      });
  });
  // Clicking empty panel chrome focuses the task field for quick typing.
  shell.addEventListener("mousedown", (event) => {
    const target = event.target as HTMLElement | null;
    if (!panelOpen) {
      if (
        target?.closest(
          "button, .panel-approval, .panel-reply, .panel-error, .panel-banner, .panel-voice, .panel-activity",
        )
      ) {
        return;
      }
      event.preventDefault();
      setPanelOpen(true, true);
      return;
    }
    if (target?.closest("button, input, a, .panel-approval-action, .panel-sheet, .panel-reply, .panel-voice, .panel-mode-picker, .panel-activity")) return;
    if (window.getSelection()?.toString()) return;
    event.preventDefault();
    taskInput.focus();
  });
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (modePickerOpen) {
      event.preventDefault();
      setModePickerOpen(false);
      modeLabel.focus();
      return;
    }
    if (sheetOpen) {
      event.preventDefault();
      setSheetOpen(false);
      taskInput.focus();
      return;
    }
    if (panelOpen) {
      event.preventDefault();
      setPanelOpen(false);
      launcher.focus();
      return;
    }
    event.preventDefault();
    void skyfall.dismissFromScreen().catch(() => {});
  });
}

/* ---------- Size + position persistence ---------- */

// Expanded width requested from the main process. The collapsed window hugs
// the icon (or whichever activity/reply rail is visible) so its transparent
// margins never swallow desktop clicks.
const PANEL_OPEN_WIDTH = 440;
let lastRequestedWidth = -1;
let lastRequestedHeight = -1;

function reportHeight(): void {
  const contentRect = content.getBoundingClientRect();
  const shellStyle = getComputedStyle(shell);
  const rootStyle = getComputedStyle(root);
  const chromeY =
    (parseFloat(shellStyle.paddingTop) || 0) +
    (parseFloat(shellStyle.paddingBottom) || 0) +
    (parseFloat(shellStyle.borderTopWidth) || 0) +
    (parseFloat(shellStyle.borderBottomWidth) || 0);
  const chromeX =
    (parseFloat(shellStyle.paddingLeft) || 0) +
    (parseFloat(shellStyle.paddingRight) || 0) +
    (parseFloat(shellStyle.borderLeftWidth) || 0) +
    (parseFloat(shellStyle.borderRightWidth) || 0);
  const rootPadY = (parseFloat(rootStyle.paddingTop) || 0) + (parseFloat(rootStyle.paddingBottom) || 0);
  const rootPadX = (parseFloat(rootStyle.paddingLeft) || 0) + (parseFloat(rootStyle.paddingRight) || 0);
  // Measure the content box, not the shell: an overflow scrollbar transiently
  // widens/narrows the shell while the window is still the old size, which
  // would make the reported width overshoot and leave dead space beside the pod.
  const desiredHeight = Math.max(1, Math.ceil(contentRect.height + chromeY + rootPadY));
  const desiredWidth = panelOpen
    ? PANEL_OPEN_WIDTH
    : Math.max(1, Math.ceil(contentRect.width + chromeX + rootPadX));
  if (
    Math.abs(desiredWidth - lastRequestedWidth) < 1 &&
    Math.abs(desiredHeight - lastRequestedHeight) < 1
  ) {
    return;
  }
  lastRequestedWidth = desiredWidth;
  lastRequestedHeight = desiredHeight;
  void skyfall.resizePanel(desiredWidth, desiredHeight).catch(() => {});
}

function savePosition(bounds: { x: number; y: number }): void {
  if (!Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)) return;
  try {
    localStorage.setItem(
      PANEL_POSITION_KEY,
      JSON.stringify({ x: Math.round(bounds.x), y: Math.round(bounds.y) }),
    );
  } catch {
    // Position memory is best effort; the panel still works without storage.
  }
}

function restoreSavedPosition(): void {
  try {
    const raw = localStorage.getItem(PANEL_POSITION_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown };
    if (
      typeof parsed?.x === "number" &&
      typeof parsed?.y === "number" &&
      Number.isFinite(parsed.x) &&
      Number.isFinite(parsed.y)
    ) {
      void skyfall.restorePanelBounds({ x: parsed.x, y: parsed.y }).catch(() => {});
    }
  } catch {
    // Ignore corrupt position memory and keep the default placement.
  }
}

async function init(): Promise<void> {
  installCursorLayer();
  skyfall.onOverlayCursor((state) => {
    document.documentElement.dataset.overlayCursor = state.active === true ? "true" : "false";
  });
  wireEvents();
  restoreSavedPosition();
  skyfall.onPanelBounds((bounds) => savePosition(bounds));
  skyfall.onState((next) => applyState(next));
  skyfall.onAgentEvent((event) => handleAgentEvent(event));
  skyfall.onKillSwitch((payload) => showKill(payload.ts));
  skyfall.onVoiceLevel((level) => applyVoiceLevel(level));
  skyfall.onFocusInput(() => {
    setPanelOpen(true, true);
  });
  window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    if (state) applyPanelTheme(state);
  });
  window.setInterval(tickApproval, 250);

  const observer = new ResizeObserver(() => reportHeight());
  observer.observe(content);

  try {
    const initial = await skyfall.getState();
    if (initial) applyState(initial);
  } catch (error) {
    setError(error instanceof Error ? error.message : lx("Skyfall durumu okunamadı."));
  }
  reportHeight();
  await skyfall.panelReady();
}

void init().catch((error: unknown) => {
  setError(error instanceof Error ? error.message : lx("Panel başlatılamadı."));
});
