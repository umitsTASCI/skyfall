type HostState = import("../bridge.ts").HostState;
type AgentEventView = import("../bridge.ts").AgentEventView;
type SkyfallBridge = import("../bridge.ts").SkyfallBridge;
type ProviderSummary = import("../bridge.ts").ProviderSummary;
type VoicePhase = import("../bridge.ts").VoicePhase;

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
const openMainButton = byId<HTMLButtonElement>("panel-open-main");
const settingsButton = byId<HTMLButtonElement>("panel-settings");
const hideButton = byId<HTMLButtonElement>("panel-hide");
const providerLabel = byId<HTMLSpanElement>("panel-provider");
const modeLabel = byId<HTMLSpanElement>("panel-mode");
const statusLine = byId<HTMLDivElement>("panel-status-line");
const form = byId<HTMLFormElement>("panel-form");
const taskInput = byId<HTMLInputElement>("panel-task-input");
const micButton = byId<HTMLButtonElement>("panel-mic-button");
const runButton = byId<HTMLButtonElement>("panel-run-button");
const memoryLabel = byId<HTMLSpanElement>("panel-memory");
const newSessionButton = byId<HTMLButtonElement>("panel-new-session");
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
const panelVoiceBar = byId<HTMLProgressElement>("panel-voice-bar");

const MODE_LABELS: Record<string, string> = {
  dry_run: "DRY RUN",
  guide: "GUIDE",
  background: "BACKGROUND",
  drive: "DRIVE",
  live: "LIVE",
};

let state: HostState | null = null;
let busy = false;
let pendingApproval: { requestId: string; expiresAt: number } | null = null;
let lastOutcome: { label: string; detail?: string; tone: "ok" | "warn" | "danger" } | null = null;
let lastKillTs = 0;
let lastSubmittedTask = "";
let lastError = "";
let liveCaption = "";
let smoothedVoiceLevel = 0;

function livePhaseShortLabel(phase: VoicePhase): string {
  switch (phase) {
    case "starting":
      return "Hazırlanıyor";
    case "listening":
      return "Dinliyor";
    case "hearing":
      return "Sizi duyuyorum";
    case "thinking":
      return "Düşünüyor";
    case "speaking":
      return "Yanıtlıyor";
    default:
      return "Hazır";
  }
}

function whisperSetupText(whisper: HostState["voice"]["whisper"]): { text: string; active: boolean } {
  const step = whisper.step === "engine" ? "motor" : whisper.step === "model" ? "model" : "hazırlık";
  switch (whisper.phase) {
    case "downloading":
      return {
        text: `Yerel Whisper indiriliyor · ${step} · %${Math.round(whisper.percent)}`,
        active: true,
      };
    case "verifying":
      return { text: "Yerel Whisper doğrulanıyor…", active: true };
    case "extracting":
      return { text: "Yerel Whisper açılıyor…", active: true };
    case "starting":
      return { text: "Yerel Whisper başlatılıyor…", active: true };
    case "error":
      return { text: `Whisper hazır değil: ${whisper.error ?? "bilinmeyen hata"}`, active: false };
    default:
      return { text: "", active: false };
  }
}

function applyVoiceLevel(level: { rms: number; peak: number; speaking: boolean }): void {
  const rms = Number.isFinite(level.rms) ? Math.max(0, level.rms) : 0;
  const target = Math.min(1, Math.sqrt(rms * 5));
  smoothedVoiceLevel =
    target > smoothedVoiceLevel ? target : smoothedVoiceLevel * 0.8 + target * 0.2;
  document.documentElement.style.setProperty("--voice-level", smoothedVoiceLevel.toFixed(3));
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

function resolveTheme(theme: "dark" | "light" | "system"): "dark" | "light" {
  if (theme === "light" || theme === "dark") return theme;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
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
  if (!state) {
    statusText.textContent = "Bağlanıyor";
    statusPill.dataset.tone = "idle";
    statusLine.textContent = "Skyfall'a bağlanılıyor…";
    statusLine.dataset.tone = "idle";
    return;
  }

  const active = activeProvider();
  const voice = state.voice;
  const killShowing = !killBox.hidden;

  providerLabel.textContent = active ? `${active.name} · ${active.model}` : "Sağlayıcı yok";
  providerLabel.title = active ? `${active.id} / ${active.model}` : "";
  const mode = state.config.agent.mode;
  modeLabel.textContent = MODE_LABELS[mode] ?? mode.toUpperCase();
  modeLabel.dataset.mode = mode;

  // Pill
  let pillTone: "idle" | "active" | "warn" | "danger" | "ok" = "idle";
  let pillLabel = "HAZIR";
  if (killShowing) {
    pillTone = "danger";
    pillLabel = "DURDURULDU";
  } else if (pendingApproval) {
    pillTone = "warn";
    pillLabel = "ONAY";
  } else if (voice.listening) {
    pillTone = "active";
    pillLabel = voice.live.active
      ? livePhaseShortLabel(voice.live.phase).toLocaleUpperCase("tr-TR")
      : "DİNLİYOR";
  } else if (busy) {
    pillTone = "active";
    pillLabel = "ÇALIŞIYOR";
  } else if (lastOutcome?.tone === "ok") {
    pillTone = "ok";
    pillLabel = "TAMAM";
  }
  statusText.textContent = pillLabel;
  statusPill.dataset.tone = pillTone;

  // Status line
  let line = "Hazır — bir görev yazın.";
  let lineTone: "idle" | "active" | "warn" | "danger" | "ok" = "idle";
  const blockers = active?.blockers ?? [];
  if (killShowing) {
    line = "Acil durdurma tetiklendi — tüm eylemler kesildi.";
    lineTone = "danger";
  } else if (pendingApproval) {
    line = "Onay bekleniyor — eylem askıda.";
    lineTone = "warn";
  } else if (busy) {
    const task = state.agent.currentTask ?? lastSubmittedTask;
    line = task ? `Çalışıyor: ${truncate(task, 96)}` : "Görev çalışıyor…";
    lineTone = "active";
  } else if (lastOutcome) {
    line = `${lastOutcome.label}${lastOutcome.detail ? ` · ${truncate(lastOutcome.detail, 110)}` : ""}`;
    lineTone = lastOutcome.tone;
  } else if (voice.listening) {
    line = "Dinleniyor — konuşun.";
    lineTone = "active";
  } else if (!active) {
    line = "Etkin sağlayıcı yok — Ayarlar'dan bir profil seçin.";
    lineTone = "warn";
  } else if (blockers.length > 0) {
    line = "Hazır değil — engelleri gidermek için Ayarlar'a gidin.";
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
    const first = blockers[0]?.message ?? "Sağlayıcı hazır değil.";
    blockerText.textContent =
      blockers.length > 1 ? `${first} (+${blockers.length - 1})` : first;
  }

  // Composer state
  runButton.textContent = busy ? "Durdur" : "Çalıştır";
  runButton.classList.toggle("is-busy", busy);
  runButton.title = busy ? "Çalışan görevi durdur" : "Görevi çalıştır";
  runButton.disabled = !busy && !active;
  taskInput.disabled = busy;

  const micDisabled = !voice.enabled || voice.stt.mode === "off";
  micButton.disabled = micDisabled;
  micButton.setAttribute("aria-pressed", String(voice.listening));
  micButton.title = micDisabled
    ? "Sesli komut kapalı (Ayarlar → Ses)"
    : voice.listening
      ? voice.live.active
        ? "Canlı dinlemeyi durdur"
        : "Dinlemeyi durdur"
      : `Sesli komut başlat${voice.hotkey ? ` · ${voice.hotkey}` : ""}`;
  micButton.setAttribute("aria-label", micButton.title);

  // Live voice bar: phase, partial caption, local Whisper setup progress.
  const live = voice.live;
  const phase: VoicePhase = live.active ? live.phase : voice.listening ? "listening" : "off";
  document.documentElement.dataset.voicePhase = phase;
  if (phase === "off") {
    smoothedVoiceLevel = 0;
    document.documentElement.style.setProperty("--voice-level", "0");
  }
  panelVoice.hidden = !live.active;
  if (live.active) {
    panelVoicePhase.textContent = livePhaseShortLabel(live.phase);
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

  // Memory + session footer
  const memory = state.memory;
  const memoryCount = memory.facts.length + memory.preferences.length;
  const sessionCount = memory.session.entries.length;
  if (!memory.enabled) {
    memoryLabel.textContent = "Hafıza kapalı";
    memoryLabel.title = "Hafıza kapalı (Ayarlar → Ajan Davranışı)";
  } else {
    memoryLabel.textContent =
      memoryCount > 0
        ? `Hafıza · ${memoryCount}`
        : memory.persistent
          ? "Hafıza · yerel"
          : "Hafıza · oturum";
    memoryLabel.title = `${memory.persistent ? "Şifreli yerel hafıza" : "Oturum belleği"} · ${memoryCount} öğretilen${
      sessionCount > 0 ? ` · ${sessionCount} mesaj` : ""
    }`;
  }
  newSessionButton.disabled = busy || !memory.enabled;
  newSessionButton.title = !memory.enabled
    ? "Hafıza kapalı (Ayarlar → Ajan Davranışı)"
    : busy
      ? "Görev çalışırken yeni oturum başlatılamaz"
      : "Yeni oturum başlat; önceki sohbet bağlamdan çıkar";

  // Approval card
  approvalBox.hidden = !pendingApproval;
  if (pendingApproval) {
    const remaining = Math.max(0, Math.ceil((pendingApproval.expiresAt - Date.now()) / 1000));
    approvalCountdown.textContent = remaining > 0 ? `${remaining} sn içinde` : "süre doldu";
  } else {
    approveButton.disabled = false;
    denyButton.disabled = false;
  }
}

function tickApproval(): void {
  if (!pendingApproval || approvalBox.hidden) return;
  const remaining = Math.max(0, Math.ceil((pendingApproval.expiresAt - Date.now()) / 1000));
  approvalCountdown.textContent = remaining > 0 ? `${remaining} sn içinde` : "süre doldu";
  if (remaining === 0) {
    approveButton.disabled = true;
    denyButton.disabled = true;
  }
}

/* ---------- State + events ---------- */

function applyState(next: HostState): void {
  state = next;
  busy = next.agent.running;
  liveCaption = next.voice.live.active ? (next.voice.live.partial ?? "") : "";
  document.documentElement.dataset.theme = resolveTheme(next.config.general.theme);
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

function showKill(ts: number): void {
  if (lastKillTs === ts && !killBox.hidden) return;
  lastKillTs = ts;
  pendingApproval = null;
  approveButton.disabled = false;
  denyButton.disabled = false;
  killBox.hidden = false;
  render();
}

function handleAgentEvent(event: AgentEventView): void {
  switch (event.type) {
    case "run_started":
      busy = true;
      lastSubmittedTask = event.task;
      lastOutcome = null;
      lastError = "";
      pendingApproval = null;
      render();
      return;
    case "provider_fallback":
      lastOutcome = {
        label: "Yedek sağlayıcıya geçildi",
        detail: `${event.to}${event.reason ? ` · ${event.reason}` : ""}`,
        tone: "warn",
      };
      render();
      return;
    case "approval_request":
      pendingApproval = { requestId: event.requestId, expiresAt: event.expiresAt };
      approvalAction.textContent = formatAction(event.action);
      approveButton.disabled = false;
      denyButton.disabled = false;
      lastError = "";
      render();
      tickApproval();
      return;
    case "approval_resolved":
      if (pendingApproval?.requestId === event.requestId) {
        pendingApproval = null;
        render();
      }
      return;
    case "finished": {
      busy = false;
      pendingApproval = null;
      approveButton.disabled = false;
      denyButton.disabled = false;
      const status = event.status;
      if (status === "done") {
        lastOutcome = { label: "Tamamlandı", detail: event.message, tone: "ok" };
      } else if (status === "aborted") {
        lastOutcome = { label: "Durduruldu", detail: event.message, tone: "warn" };
      } else if (status === "blocked") {
        lastOutcome = {
          label: "Engellendi",
          detail: event.message ?? event.error,
          tone: "warn",
        };
      } else {
        lastOutcome = {
          label: "Başarısız",
          detail: event.error ?? event.message ?? `${event.executed} adım`,
          tone: "danger",
        };
      }
      render();
      return;
    }
    case "session": {
      const inner = event.event;
      if (inner.type === "error") {
        lastOutcome = { label: "Hata", detail: inner.message, tone: "danger" };
        render();
      }
      return;
    }
    case "voice": {
      const voiceEvent = event.event;
      if (voiceEvent.kind === "error") {
        lastError = voiceEvent.message;
      } else if (voiceEvent.kind === "partial") {
        liveCaption = voiceEvent.text;
      } else if (
        voiceEvent.kind === "listening" ||
        voiceEvent.kind === "stopped" ||
        voiceEvent.kind === "transcript" ||
        voiceEvent.kind === "phase" ||
        voiceEvent.kind === "barge_in"
      ) {
        liveCaption = "";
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
      setError(error instanceof Error ? error.message : "Görev durdurulamadı.");
    }
    return;
  }
  const text = taskInput.value.trim();
  if (!text) {
    setError("Önce bir görev yazın.");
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
      render();
    } else {
      busy = false;
      setError(result.message || "Görev başlatılamadı.");
    }
  } catch (error) {
    setError(error instanceof Error ? error.message : "Görev başlatılamadı.");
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
    setError(error instanceof Error ? error.message : "Ana pencere açılamadı.");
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
    if (state.voice.listening) {
      void skyfall.stopListening();
      return;
    }
    void skyfall
      .startListening()
      .then((result) => {
        if (!result.ok) setError(result.message);
      })
      .catch((error: unknown) => {
        setError(error instanceof Error ? error.message : "Sesli komut başlatılamadı.");
      });
  });
  approveButton.addEventListener("click", () => resolveApproval(true));
  denyButton.addEventListener("click", () => resolveApproval(false));
  openMainButton.addEventListener("click", () => openMain());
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
          setError(result.errors.join(" · ") || "Yardımcı yeniden kurulamadı.");
        }
      })
      .catch((error: unknown) => {
        rearmButton.disabled = false;
        setError(error instanceof Error ? error.message : "Yardımcı yeniden kurulamadı.");
      });
  });
  newSessionButton.addEventListener("click", () => {
    if (!state || busy || !state.memory.enabled) return;
    newSessionButton.disabled = true;
    void skyfall
      .updateMemory({ op: "new_session" })
      .then((result) => {
        if (result.ok) {
          lastOutcome = {
            label: "Yeni oturum",
            detail: "Önceki sohbet bağlamdan çıkarıldı.",
            tone: "ok",
          };
          lastError = "";
          applyState(result.state);
        } else {
          setError(result.errors[0] ?? "Yeni oturum başlatılamadı.");
        }
      })
      .catch((error: unknown) => {
        setError(error instanceof Error ? error.message : "Yeni oturum başlatılamadı.");
      });
  });
  // Clicking empty panel chrome focuses the task field for quick typing.
  shell.addEventListener("mousedown", (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, a, .panel-approval-action")) return;
    if (window.getSelection()?.toString()) return;
    event.preventDefault();
    taskInput.focus();
  });
}

/* ---------- Size + position persistence ---------- */

let lastRequestedHeight = -1;

function reportHeight(): void {
  const contentHeight = content.getBoundingClientRect().height;
  const shellStyle = getComputedStyle(shell);
  const rootStyle = getComputedStyle(root);
  const chrome =
    (parseFloat(shellStyle.paddingTop) || 0) +
    (parseFloat(shellStyle.paddingBottom) || 0) +
    (parseFloat(shellStyle.borderTopWidth) || 0) +
    (parseFloat(shellStyle.borderBottomWidth) || 0);
  const rootPadding = (parseFloat(rootStyle.paddingTop) || 0) + (parseFloat(rootStyle.paddingBottom) || 0);
  const desired = Math.max(1, Math.ceil(contentHeight + chrome + rootPadding));
  if (Math.abs(desired - lastRequestedHeight) < 1) return;
  lastRequestedHeight = desired;
  void skyfall.resizePanel(desired).catch(() => {});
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
  wireEvents();
  restoreSavedPosition();
  skyfall.onPanelBounds((bounds) => savePosition(bounds));
  skyfall.onState((next) => applyState(next));
  skyfall.onAgentEvent((event) => handleAgentEvent(event));
  skyfall.onKillSwitch((payload) => showKill(payload.ts));
  skyfall.onVoiceLevel((level) => applyVoiceLevel(level));
  window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    if (state) document.documentElement.dataset.theme = resolveTheme(state.config.general.theme);
  });
  window.setInterval(tickApproval, 250);

  const observer = new ResizeObserver(() => reportHeight());
  observer.observe(content);

  try {
    const initial = await skyfall.getState();
    if (initial) applyState(initial);
  } catch (error) {
    setError(error instanceof Error ? error.message : "Skyfall durumu okunamadı.");
  }
  reportHeight();
  await skyfall.panelReady();
}

void init().catch((error: unknown) => {
  setError(error instanceof Error ? error.message : "Panel başlatılamadı.");
});
