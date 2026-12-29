import {
  CONFIG_LEVEL_DESCRIPTIONS,
  CONFIG_LEVEL_LABELS,
  CONFIG_LEVEL_ORDER,
  isConfigLevel,
  levelAtLeast,
  matchesSettingsQuery,
  searchTokens as settingsSearchTokens,
  tabMinLevel,
  type ConfigLevel,
} from "./config-ux.ts";
import { VoiceAudioEngine, type VoiceAudioSettings } from "./audio.ts";
import { LivePcmPlayer } from "./playback.ts";
import { installCursorLayer } from "./cursor-layer.ts";
import { createCalibrationController } from "./calibration-ui.ts";
import {
  LANGUAGE_NAMES,
  SUPPORTED_LANGUAGES,
  applyDomTranslations,
  lx,
  lxT,
  normalizeLanguage,
  setCurrentLanguage,
  t,
  trPhrase,
  type AppLanguage,
} from "./i18n.ts";
import {
  REASONING_EFFORTS,
  describeReasoningSupport,
  isReasoningEffort,
  type ReasoningEffort,
} from "./reasoning-ui.ts";
import {
  THEME_GALLERY,
  applyThemeToDocument,
  customThemeSwatches,
  type CustomThemeLike,
  type ThemeGalleryEntry,
} from "./theme.ts";
import {
  nextSnippetId,
  sanitizeSnippetPrompt,
  sanitizeSnippetTitle,
  type AgentSnippet,
} from "../../agents/snippets.ts";
import { rankPaletteItems } from "./palette-search.ts";
import { catalogProviderFor } from "./provider-models.ts";

type HostState = import("../bridge.ts").HostState;
type AgentEventView = import("../bridge.ts").AgentEventView;
type VoiceEvent = Extract<AgentEventView, { type: "voice" }>["event"];
type VoicePhase = import("../bridge.ts").VoicePhase;
type VoiceCaptureCommand = import("../bridge.ts").VoiceCaptureCommand;
type TtsVoiceInfo = import("../../voice/tts.ts").TtsVoiceInfo;
type HelperSummary = import("../bridge.ts").HelperSummary;
type SkyfallBridge = import("../bridge.ts").SkyfallBridge;
type ProviderSummary = import("../bridge.ts").ProviderSummary;
type AddProviderInput = import("../bridge.ts").AddProviderInput;
type ProviderCapabilityResult = import("../../providers/capabilities.ts").ProviderCapabilityResult;
type DiscoveredModel = import("../../providers/discovery.ts").DiscoveredModel;
type DiscoveredProvider = import("../../providers/discovery.ts").DiscoveredProvider;
type AgentMode = import("../../config/schema.ts").AgentMode;
type ProviderTransport = import("../../config/schema.ts").ProviderTransport;
type SkyfallConfig = import("../../config/schema.ts").SkyfallConfig;
type ActionKind = import("../../protocol/actions.ts").ActionKind;
type UpdateState = import("../bridge.ts").UpdateState;

const skyfall = (window as unknown as { skyfall: SkyfallBridge }).skyfall;

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const modePill = byId<HTMLSpanElement>("mode-pill");
const updatePill = byId<HTMLButtonElement>("update-pill");
const helperPill = byId<HTMLSpanElement>("helper-pill");
const pinButton = byId<HTMLButtonElement>("pin-button");
const panelButton = byId<HTMLButtonElement>("panel-button");
const settingsButton = byId<HTMLButtonElement>("settings-button");
const minimizeButton = byId<HTMLButtonElement>("minimize-button");
const closeButton = byId<HTMLButtonElement>("close-button");
const modeRail = byId<HTMLDivElement>("mode-rail");
const killBanner = byId<HTMLDivElement>("kill-banner");
const killBannerDetail = byId<HTMLSpanElement>("kill-banner-detail");
const rearmButton = byId<HTMLButtonElement>("rearm-button");
const approvalPanel = byId<HTMLDivElement>("approval-panel");
const approvalCountdown = byId<HTMLSpanElement>("approval-countdown");
const approvalAction = byId<HTMLDivElement>("approval-action");
const approveButton = byId<HTMLButtonElement>("approve-button");
const denyButton = byId<HTMLButtonElement>("deny-button");
const composerModeNote = byId<HTMLSpanElement>("composer-mode-note");
const composerProviderSelect = byId<HTMLSelectElement>("composer-provider-select");
const composerReasoningSelect = byId<HTMLSelectElement>("composer-reasoning-select");
const runTelemetryStrip = byId<HTMLDivElement>("run-telemetry-strip");
const runTelemetryModel = byId<HTMLSpanElement>("run-telemetry-model");
const runTelemetryStep = byId<HTMLSpanElement>("run-telemetry-step");
const runTelemetryElapsed = byId<HTMLSpanElement>("run-telemetry-elapsed");
const sessionQuickPrompts = byId<HTMLDivElement>("session-quick-prompts");
const taskInput = byId<HTMLTextAreaElement>("task-input");
const runBlockers = byId<HTMLDivElement>("run-blockers");
const composerError = byId<HTMLDivElement>("composer-error");
const runButton = byId<HTMLButtonElement>("run-button");
const micButton = byId<HTMLButtonElement>("mic-button");
const sessionStatus = byId<HTMLSpanElement>("session-status");
const voiceLive = byId<HTMLDivElement>("voice-live");
const voicePhase = byId<HTMLSpanElement>("voice-phase");
const voiceModeTag = byId<HTMLSpanElement>("voice-mode-tag");
const voiceStopButton = byId<HTMLButtonElement>("voice-stop-button");
const voicePartial = byId<HTMLSpanElement>("voice-partial");
const voiceWhisper = byId<HTMLSpanElement>("voice-whisper");
const voiceWhisperBar = byId<HTMLProgressElement>("voice-whisper-bar");
const clearLogButton = byId<HTMLButtonElement>("clear-log-button");
const activity = byId<HTMLDivElement>("activity");
const activityEmpty = byId<HTMLDivElement>("activity-empty");
const activityPanel = byId<HTMLDivElement>("activity-panel");
const sessionEntries = byId<HTMLDivElement>("session-entries");
const sessionEmpty = byId<HTMLDivElement>("session-empty");
const sessionMeta = byId<HTMLSpanElement>("session-meta");
const sessionTimeline = byId<HTMLDivElement>("session-timeline");
const memoryStrip = byId<HTMLDivElement>("memory-strip");
const memoryButton = byId<HTMLButtonElement>("memory-button");
const newSessionButton = byId<HTMLButtonElement>("new-session-button");
const sessionExportButton = byId<HTMLButtonElement>("session-export-button");
const voiceReplyToggle = byId<HTMLButtonElement>("voice-reply-toggle");
const detailsToggle = byId<HTMLButtonElement>("details-toggle");
const railProviderBadge = byId<HTMLSpanElement>("rail-provider-badge");
const railProvider = byId<HTMLDivElement>("rail-provider");
const railPrivacy = byId<HTMLDivElement>("rail-privacy");
const railCaptureBadge = byId<HTMLSpanElement>("rail-capture-badge");
const railCapture = byId<HTMLDivElement>("rail-capture");
const railSafety = byId<HTMLDivElement>("rail-safety");
const modeDesc = byId<HTMLSpanElement>("mode-desc");
const statusSummary = byId<HTMLSpanElement>("status-summary");
const statusButton = byId<HTMLButtonElement>("status-button");
const statusBackdrop = byId<HTMLDivElement>("status-backdrop");
const statusSheet = byId<HTMLElement>("status-sheet");
const statusClose = byId<HTMLButtonElement>("status-close");
const settingsBackdrop = byId<HTMLDivElement>("settings-backdrop");
const settingsDrawer = byId<HTMLElement>("settings-drawer");
const settingsClose = byId<HTMLButtonElement>("settings-close");
const settingsTabs = byId<HTMLElement>("settings-tabs");
const settingsPanel = byId<HTMLDivElement>("settings-panel");
const settingsSearchInput = byId<HTMLInputElement>("settings-search");
const settingsSearchClear = byId<HTMLButtonElement>("settings-search-clear");
const settingsLevelSwitch = byId<HTMLDivElement>("settings-level-switch");
const configPath = byId<HTMLParagraphElement>("config-path");
const saveStatus = byId<HTMLSpanElement>("save-status");
const keyStorageNote = byId<HTMLSpanElement>("key-storage-note");
const confirmModal = byId<HTMLDivElement>("confirm-modal");
const confirmTitle = byId<HTMLHeadingElement>("confirm-title");
const confirmText = byId<HTMLParagraphElement>("confirm-text");
const confirmCancel = byId<HTMLButtonElement>("confirm-cancel");
const confirmOk = byId<HTMLButtonElement>("confirm-ok");
const onboardingOverlay = byId<HTMLDivElement>("onboarding-overlay");
const onboardingCard = byId<HTMLDivElement>("onboarding-card");
const paletteButton = byId<HTMLButtonElement>("palette-button");
const paletteLayer = byId<HTMLDivElement>("palette-layer");
const paletteScrim = byId<HTMLDivElement>("palette-scrim");
const commandPalette = byId<HTMLElement>("command-palette");
const paletteSearchIcon = byId<HTMLSpanElement>("palette-search-icon");
const paletteInput = byId<HTMLInputElement>("palette-command");
const paletteRunButton = byId<HTMLButtonElement>("palette-run");
const paletteSettingsButton = byId<HTMLButtonElement>("palette-settings");
const paletteCloseButton = byId<HTMLButtonElement>("palette-close");
const paletteList = byId<HTMLDivElement>("palette-list");
const calibrationButton = byId<HTMLButtonElement>("calibration-button");
const calibrationBackdrop = byId<HTMLDivElement>("calibration-backdrop");
const authorityButton = byId<HTMLButtonElement>("authority-button");
const authorityBackdrop = byId<HTMLDivElement>("authority-backdrop");
const authorityDialog = byId<HTMLElement>("authority-dialog");
const authorityClose = byId<HTMLButtonElement>("authority-close");
const authorityCloseBtn = byId<HTMLButtonElement>("authority-close-btn");
const authoritySummary = byId<HTMLDivElement>("authority-summary");
const authorityNoticeBox = byId<HTMLDivElement>("authority-notice");
const authorityBody = byId<HTMLDivElement>("authority-body");
const authoritySettings = byId<HTMLButtonElement>("authority-settings");
const authorityCalibration = byId<HTMLButtonElement>("authority-calibration");

const MODES: AgentMode[] = ["dry_run", "guide", "background", "drive", "live"];

const MODE_INFO: Record<AgentMode, { label: string; desc: string; confirm?: string }> = {
  dry_run: { label: "Dry run", desc: "Plan only · sıfır girdi" },
  guide: { label: "Guide", desc: "Adımları gösterir" },
  background: {
    label: "Background",
    desc: "Arka planda uygular",
    confirm:
      "Eylemler arka planda fare ve klavye enjekte edilerek çalıştırılır. Onay gerektiren adımlar yine sorulur; her eylem yerel güvenlik kapısından geçer.",
  },
  drive: {
    label: "Drive",
    desc: "Doğrudan fare/klavye",
    confirm:
      "Skyfall fare ve klavyeyi doğrudan kullanır. Yıkıcı kısayollar ve izin isteyen eylemler onay bekler; Esc ×2 her an durdurur.",
  },
  live: {
    label: "Live",
    desc: "Tam canlı kontrol",
    confirm:
      "Tam canlı kontrol: politika izin verdiği eylemler gecikmeden uygulanır. Yalnızca güvendiğiniz görevlerde kullanın; Esc ×2 acil durdurma her zaman aktiftir.",
  },
};

const ACTION_KINDS: ActionKind[] = [
  "look",
  "zoom",
  "move",
  "click",
  "double_click",
  "triple_click",
  "right_click",
  "middle_click",
  "mouse_down",
  "mouse_up",
  "drag",
  "stroke",
  "scroll",
  "type",
  "press",
  "key_down",
  "key_up",
  "hotkey",
  "wait",
  "wait_for",
  "focus_window",
  "window",
  "launch_app",
  "open",
  "clipboard_read",
  "clipboard_write",
  "invoke",
  "set_value",
  "uia_action",
  "list_windows",
  "run_shell",
  "list_dir",
  "read_file",
  "write_file",
  "file_ops",
  "search_files",
  "system_info",
  "volume",
  "say",
  "done",
];

const DEFAULT_RULES: Record<ActionKind, "allow" | "ask" | "deny"> = {
  look: "allow",
  zoom: "allow",
  move: "allow",
  click: "allow",
  double_click: "allow",
  triple_click: "allow",
  right_click: "allow",
  middle_click: "allow",
  mouse_down: "allow",
  mouse_up: "allow",
  drag: "allow",
  stroke: "allow",
  scroll: "allow",
  type: "allow",
  press: "allow",
  key_down: "allow",
  key_up: "allow",
  hotkey: "allow",
  wait: "allow",
  wait_for: "allow",
  focus_window: "allow",
  window: "allow",
  launch_app: "ask",
  open: "ask",
  clipboard_read: "ask",
  clipboard_write: "allow",
  invoke: "allow",
  set_value: "allow",
  uia_action: "allow",
  list_windows: "allow",
  run_shell: "ask",
  list_dir: "ask",
  read_file: "ask",
  write_file: "ask",
  file_ops: "ask",
  search_files: "ask",
  system_info: "allow",
  volume: "allow",
  say: "allow",
  done: "allow",
};

interface SettingsTab {
  id: string;
  label: string;
}

const SETTINGS_TABS: SettingsTab[] = [
  { id: "general", label: "Genel" },
  { id: "provider", label: "Sağlayıcı & Model" },
  { id: "capture", label: "Yakalama" },
  { id: "vision", label: "Görü & Hedefler" },
  { id: "voice", label: "Ses" },
  { id: "agent", label: "Ajan Davranışı" },
  { id: "safety", label: "Güvenlik & Onay" },
  { id: "privacy", label: "Gizlilik & Veri" },
  { id: "network", label: "Ağ & Proxy" },
  { id: "integrations", label: "Entegrasyonlar" },
  { id: "performance", label: "Performans" },
  { id: "developer", label: "Geliştirici" },
];

let state: HostState | null = null;
let updateState: UpdateState | null = null;
let activeTab = "general";
let busy = false;
let currentRunDry = true;
let pendingApproval: { requestId: string; expiresAt: number } | null = null;
let pendingMode: AgentMode | null = null;
let pendingConfirmAction: (() => void) | null = null;
let alwaysOnTop = false;
let lastKillTs: number | undefined;
let configWarningShown = false;
let fieldSeq = 0;
let onboardingStep = 0;
let onboardingNotice: { text: string; tone: "ok" | "error" } | null = null;
let integrationTokenReveal: string | null = null;
let integrationNotice: { text: string; tone: "ok" | "error" } | null = null;
let integrationBusy = false;
let modelSearchQuery = "";
let modelQueryProvider: string | null = null;
let catalogRefreshing = false;
let modelsFetchingFor: string | null = null;
let settingsSearch = "";
let settingsBuildAllLevels = false;
let configTransferNotice: { text: string; tone: "ok" | "error" } | null = null;
let lastCommand = "";
let recentTasks: string[] = [];
let paletteActions: PaletteAction[] = [];
let paletteItems: PaletteItem[] = [];
let paletteSelectedIndex = 0;
let sessionExportBusy = false;
let sessionExportFlash: string | null = null;
let sessionExportFlashTimer: number | null = null;
let liveCaption = "";
let voiceNotice: { text: string; tone: "ok" | "error" } | null = null;
let whisperInstallBusy = false;
let ttsVoices: TtsVoiceInfo[] | null = null;
let ttsVoicesBusy = false;
let voiceAudioEngine: VoiceAudioEngine | null = null;
let livePcmPlayer: LivePcmPlayer | null = null;
let liveReply = "";
let smoothedVoiceLevel = 0;
let memoryStripOpen = false;
let memoryNotice: { text: string; tone: "ok" | "error" } | null = null;
let memoryBusy = false;
let memoryEditing: { kind: "fact" | "preference"; index: number } | null = null;
let sessionSignature = "";
let geminiKeyNotice: { text: string; tone: "ok" | "error" } | null = null;
let geminiKeyBusy = false;
let authorityNotice: { text: string; tone: "ok" | "error" } | null = null;
let authoritySignatureCache = "";
let appliedLang: AppLanguage | null = null;

function activeLang(): AppLanguage {
  return normalizeLanguage(state?.config.general.language);
}

function uiLocale(lang: AppLanguage): string {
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

function modeLabel(mode: AgentMode): string {
  return lx(MODE_INFO[mode].label);
}

function modeDescription(mode: AgentMode): string {
  return t(activeLang(), `mode.${mode}.desc`);
}

const ONBOARDING_STEPS = [
  {
    title: "Skyfall'a hoş geldiniz",
    lead: "Windows için yerel öncelikli, modelden bağımsız ses ve ekran ajanı. Verileriniz bu bilgisayarda kalır.",
  },
  {
    title: "Gizlilik ve veri",
    lead: "Varsayılanlar en az veri paylaşımıyla çalışır; bulut paylaşımı her katmanda ayrıca onay ister.",
  },
  {
    title: "Sağlayıcı ve model",
    lead: "Algılanan sağlayıcılardan birini seçin; gerekiyorsa API anahtarını girip modeli seçin. Görüntü destekli modeller ekran görüntüsü alabilir, diğerleri metin/OCR ve UIA ile çalışır.",
  },
  {
    title: "Güvenlik ve acil durdurma",
    lead: "Her eylem yerel güvenlik kapısından geçer; Esc ×2 her yerde tüm eylemleri keser.",
  },
  {
    title: "Yerel entegrasyonlar",
    lead: "MCP ve CLI köprüsü isteğe bağlıdır ve kapalı gelir. Açtığınızda yalnızca 127.0.0.1 üzerinde dinler.",
  },
] as const;

/* ---------- Small view helpers ---------- */

function timeLabel(ts: number): string {
  return new Date(ts).toLocaleTimeString(uiLocale(activeLang()), { hour12: false });
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatAction(action: unknown): string {
  try {
    const text = JSON.stringify(action);
    return text && text.length > 220 ? `${text.slice(0, 219)}…` : (text ?? String(action));
  } catch {
    return String(action);
  }
}

function kv(k: string, v: string): HTMLDivElement {
  const row = h("div", "kv");
  row.append(h("span", "k", k), h("span", "v", v));
  return row;
}

function badge(text: string, tone: "mint" | "amber" | "danger" | "info" | "muted"): HTMLSpanElement {
  return h("span", `badge badge-${tone}`, text);
}

function statRow(items: [string, string][]): HTMLDivElement {
  const row = h("div", "stat-row");
  for (const [value, label] of items) {
    const stat = h("div", "stat");
    stat.append(h("span", "n", value), h("span", "l", label));
    row.append(stat);
  }
  return row;
}

function blockedReasonLabel(reason: string): string {
  switch (reason) {
    case "safety_denied":
      return lx("güvenlik politikası");
    case "approval_declined":
      return lx("onay verilmedi");
    default:
      return reason;
  }
}

function statusLabel(status: string): string {
  switch (status) {
    case "done":
      return "TAMAMLANDI";
    case "blocked":
      return lx("ENGELLENDİ");
    case "failed":
      return "HATA";
    case "incomplete":
      return lx("EKSİK");
    case "max_steps":
      return lx("ADIM LİMİTİ");
    case "aborted":
      return "DURDURULDU";
    default:
      return status.toUpperCase();
  }
}

/* ---------- Activity log ---------- */

type ActivityKind = "info" | "action" | "success" | "warn" | "danger" | "say" | "approval";

function appendActivity(kind: ActivityKind, title: string, detail?: string, time = Date.now()): void {
  activityEmpty.hidden = true;
  const item = h("article", `log-item log-${kind}`);
  const body = h("div", "log-body");
  body.append(h("div", "log-title", title));
  if (detail) body.append(h("div", "log-detail mono", detail));
  item.append(h("span", "log-time", timeLabel(time)), body);
  activity.append(item);
  while (activity.children.length > 300) activity.firstElementChild?.remove();
  activity.scrollTop = activity.scrollHeight;
}

function clearActivity(): void {
  activity.replaceChildren();
  activityEmpty.hidden = false;
}

/* ---------- Persistent session, memory and details ---------- */

function sessionTimeLabel(ts: number): string {
  return new Date(ts).toLocaleTimeString(uiLocale(activeLang()), { hour: "2-digit", minute: "2-digit", hour12: false });
}

function transcriptTimeLabel(ts: number): string {
  const date = new Date(ts);
  const locale = uiLocale(activeLang());
  const day = date.toLocaleDateString(locale, { year: "numeric", month: "2-digit", day: "2-digit" });
  const time = date.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return `${day} ${time}`;
}

function buildSessionTranscript(): string | null {
  const entries = state?.memory.session.entries ?? [];
  if (!state || entries.length === 0) return null;
  const lang = activeLang();
  const session = state.memory.session;
  const first = entries[0];
  if (!first) return null;
  const started = transcriptTimeLabel(session.startedAt || first.at);
  const lines = [
    `# ${t(lang, "session.export_heading")}`,
    "",
    `- ${t(lang, "session.export_started_label")}: ${started}`,
    `- ${t(lang, "session.export_messages_label")}: ${entries.length}`,
    "",
  ];
  for (const entry of entries) {
    const role = entry.role === "user" ? t(lang, "session.export_user") : "Skyfall";
    lines.push(`## ${role} — ${transcriptTimeLabel(entry.at)}`, "", entry.text, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function flashSessionExportButton(text: string): void {
  sessionExportFlash = text;
  if (sessionExportFlashTimer !== null) window.clearTimeout(sessionExportFlashTimer);
  renderSession();
  sessionExportFlashTimer = window.setTimeout(() => {
    sessionExportFlashTimer = null;
    sessionExportFlash = null;
    renderSession();
  }, 2600);
}

async function exportSessionThroughDialog(): Promise<void> {
  if (!state || sessionExportBusy) return;
  const lang = activeLang();
  const entries = state.memory.session.entries;
  if (entries.length === 0) {
    appendActivity("warn", t(lang, "session.export_none"));
    return;
  }
  const payload = buildSessionTranscript();
  if (!payload) return;
  sessionExportBusy = true;
  sessionExportFlash = null;
  if (sessionExportFlashTimer !== null) {
    window.clearTimeout(sessionExportFlashTimer);
    sessionExportFlashTimer = null;
  }
  renderSession();
  appendActivity(
    "info",
    t(lang, "session.export_started"),
    `${t(lang, "session.export_messages_label")}: ${entries.length}`,
  );
  let flash: string | null = null;
  try {
    const result = await skyfall.exportSessionFile(payload);
    if (result.ok) {
      const message = t(lang, "session.export_saved", { file: result.fileName });
      flash = t(lang, "session.export_saved_button");
      appendActivity("success", message);
      setSaveStatus(message, "ok");
    } else if (result.canceled) {
      appendActivity("info", t(lang, "session.export_canceled"));
    } else {
      const message = result.errors?.[0] ?? t(lang, "session.export_failed");
      flash = t(lang, "session.export_failed_button");
      appendActivity("warn", t(lang, "session.export_failed"), message);
      setSaveStatus(message, "error");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : t(lang, "session.export_failed");
    flash = t(lang, "session.export_failed_button");
    appendActivity("warn", t(lang, "session.export_failed"), message);
    setSaveStatus(message, "error");
  } finally {
    sessionExportBusy = false;
    if (flash) flashSessionExportButton(flash);
    else renderSession();
  }
}

async function copySessionEntryText(text: string, button: HTMLButtonElement): Promise<void> {
  let copied = false;
  try {
    copied = await skyfall.copyText(text);
  } catch {
    copied = false;
  }
  const label = copied
    ? t(activeLang(), "session.entry_copied")
    : t(activeLang(), "session.entry_copy_failed");
  button.textContent = label;
  button.title = label;
  button.classList.toggle("is-on", copied);
  window.setTimeout(() => {
    if (!button.isConnected) return;
    const reset = t(activeLang(), "session.entry_copy");
    button.textContent = reset;
    button.title = reset;
    button.classList.remove("is-on");
  }, 1600);
}

async function speakSessionEntry(text: string): Promise<void> {
  const lang = activeLang();
  try {
    // Keep parity with the main-process speech guard; TTS itself caps at 1200 chars.
    const result = await skyfall.speak(text.length > 4000 ? text.slice(0, 4000) : text);
    if (!result.ok) {
      appendActivity(
        "warn",
        t(lang, "session.entry_speak_failed"),
        `${result.code}: ${result.message}`,
      );
    }
  } catch (error) {
    appendActivity(
      "warn",
      t(lang, "session.entry_speak_failed"),
      error instanceof Error ? error.message : String(error),
    );
  }
}

function renderSession(): void {
  if (!state) return;
  const mem = state.memory;
  const session = mem.session;
  const entries = session.entries;
  const totalMemory = mem.facts.length + mem.preferences.length;
  const metaParts: string[] = [];
  if (!mem.enabled) metaParts.push(lx("hafıza kapalı"));
  else {
    metaParts.push(mem.persistent ? lx("kalıcı yerel hafıza") : lx("oturum belleği"));
    if (totalMemory > 0) metaParts.push(lxT("{{0}} öğretilen", [totalMemory]));
    if (mem.error) metaParts.push(lx("hafıza hatası"));
  }
  if (entries.length > 0) metaParts.push(lxT("{{0}} mesaj", [entries.length]));
  const meta = metaParts.join(" · ");
  if (sessionMeta.textContent !== meta) sessionMeta.textContent = meta;
  sessionEmpty.hidden = entries.length > 0;
  newSessionButton.disabled = !mem.enabled || memoryBusy;
  const newSessionTitle = !mem.enabled
    ? lx("Hafıza kapalı (Ayarlar → Ajan Davranışı)")
    : lx("Yeni oturum başlat; önceki sohbet bağlamdan çıkar");
  if (newSessionButton.title !== newSessionTitle) newSessionButton.title = newSessionTitle;

  const lang = activeLang();
  sessionExportButton.disabled = entries.length === 0 || sessionExportBusy;
  const exportTitle = entries.length === 0 ? t(lang, "session.export_empty") : t(lang, "session.export_hint");
  if (sessionExportButton.title !== exportTitle) sessionExportButton.title = exportTitle;
  const exportLabel = sessionExportFlash ?? t(lang, "session.export_button");
  if (sessionExportButton.textContent !== exportLabel) sessionExportButton.textContent = exportLabel;
  sessionExportButton.classList.toggle("is-on", sessionExportFlash !== null);

  const signature = `${lang}|${mem.enabled ? "1" : "0"}|${session.id}|${entries
    .map((entry) => `${entry.role}:${entry.at}:${entry.text}`)
    .join("\u0001")}`;
  if (signature === sessionSignature) return;
  sessionSignature = signature;
  sessionEntries.replaceChildren();
  const copyLabel = t(lang, "session.entry_copy");
  const speakLabel = t(lang, "session.entry_speak");
  for (const entry of entries) {
    const item = h("article", `session-entry session-entry-${entry.role}`);
    const head = h("div", "session-entry-meta");
    head.append(
      h("span", "session-entry-role", (entry.role === "user" ? lx("Siz") : lx("Skyfall"))),
      h("span", "session-entry-time", sessionTimeLabel(entry.at)),
    );
    const actions = h("div", "session-entry-actions");
    const copyButton = h("button", "session-entry-action", copyLabel);
    copyButton.type = "button";
    copyButton.title = copyLabel;
    copyButton.addEventListener("click", () => {
      void copySessionEntryText(entry.text, copyButton);
    });
    const speakButton = h("button", "session-entry-action", speakLabel);
    speakButton.type = "button";
    speakButton.title = speakLabel;
    speakButton.addEventListener("click", () => {
      void speakSessionEntry(entry.text);
    });
    actions.append(copyButton, speakButton);
    item.append(head, h("div", "session-entry-text", entry.text), actions);
    sessionEntries.append(item);
  }
  sessionTimeline.scrollTop = sessionTimeline.scrollHeight;
}

function memorySuccessText(op: string): string {
  switch (op) {
    case "add_fact":
      return lx("Bilgi hafızaya eklendi.");
    case "replace_fact":
      return lx("Bilgi güncellendi.");
    case "remove_fact":
      return lx("Bilgi hafızadan silindi.");
    case "clear_facts":
      return lx("Bilgiler temizlendi.");
    case "add_preference":
      return lx("Tercih kaydedildi.");
    case "replace_preference":
      return lx("Tercih güncellendi.");
    case "remove_preference":
      return lx("Tercih silindi.");
    case "clear_preferences":
      return lx("Tercihler temizlendi.");
    case "new_session":
      return lx("Yeni oturum başladı.");
    case "clear_all":
      return lx("Hafıza tamamen temizlendi.");
    default:
      return lx("Hafıza güncellendi.");
  }
}

function memoryStripEditing(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !memoryStrip.contains(active)) return false;
  const tag = active.tagName;
  return tag === "INPUT" || tag === "TEXTAREA";
}

async function runMemoryAction(action: Record<string, unknown>): Promise<boolean> {
  if (!state || memoryBusy) return false;
  const op = typeof action.op === "string" ? action.op : "";
  memoryBusy = true;
  memoryNotice = null;
  renderMemoryStrip(true);
  try {
    const result = await skyfall.updateMemory(action);
    if (!result.ok) {
      memoryNotice = { text: (result.errors[0] ?? lx("Hafıza işlemi başarısız.")), tone: "error" };
      return false;
    }
    memoryEditing = null;
    applyState(result.state);
    memoryNotice = { text: memorySuccessText(op), tone: "ok" };
    if (op === "new_session") {
      appendActivity("info", lx("Yeni oturum başlatıldı."), lx("Önceki sohbet bağlamdan çıkarıldı."));
    }
    return true;
  } catch (error) {
    memoryNotice = {
      text: (error instanceof Error ? error.message : lx("Hafıza işlemi başarısız.")),
      tone: "error",
    };
    return false;
  } finally {
    memoryBusy = false;
    renderMemoryStrip(true);
    renderSession();
  }
}

function renderMemoryStrip(force = false): void {
  if (!state) return;
  memoryStrip.hidden = !memoryStripOpen;
  memoryButton.setAttribute("aria-expanded", String(memoryStripOpen));
  memoryButton.classList.toggle("is-open", memoryStripOpen);
  const mem = state.memory;
  const total = mem.facts.length + mem.preferences.length;
  const label = total > 0 ? lxT("Hafıza · {{0}}", [total]) : lx("Hafıza");
  if (memoryButton.textContent !== label) memoryButton.textContent = label;
  if (!memoryStripOpen) return;
  if (!force && memoryStripEditing()) return;

  memoryStrip.replaceChildren();
  const head = h("div", "memory-head");
  head.append(
    h("span", "memory-title", lx("Yerel hafıza")),
    h(
      "span",
      "memory-sub",
      (mem.enabled ? (mem.persistent ? lx("şifreli · bu bilgisayarda") : lx("oturum belleği")) : lx("kapalı")),
    ),
  );
  memoryStrip.append(head);
  if (!mem.enabled) {
    memoryStrip.append(
      h("p", "memory-note memory-note-warn", lx("Hafıza kapalı. Açmak için Ayarlar → Ajan Davranışı → Hafıza.")),
    );
  }
  if (mem.error) memoryStrip.append(h("p", "memory-note memory-note-error", mem.error));
  if (memoryNotice) {
    memoryStrip.append(
      h(
        "p",
        `memory-note ${memoryNotice.tone === "error" ? "memory-note-error" : "memory-note-ok"}`,
        memoryNotice.text,
      ),
    );
  }

  const buildSection = (
    kind: "fact" | "preference",
    title: string,
    emptyText: string,
    placeholder: string,
    items: string[],
    maxLength: number,
  ): void => {
    const section = h("section", "memory-section");
    const heading = h("div", "memory-section-head");
    heading.append(h("span", "memory-section-title", title), h("span", "memory-count", String(items.length)));
    section.append(heading);
    const list = h("div", "memory-list");
    if (items.length === 0) list.append(h("div", "memory-empty", emptyText));
    items.forEach((text, index) => {
      const editing = memoryEditing?.kind === kind && memoryEditing.index === index;
      const row = h("div", editing ? "memory-row is-editing" : "memory-row");
      if (editing) {
        const input = h("input", "inp memory-input memory-edit-input");
        input.type = "text";
        input.value = text;
        input.maxLength = maxLength;
        input.spellcheck = false;
        input.disabled = memoryBusy;
        input.setAttribute("aria-label", lxT("{{0}} kaydını düzenle", [title]));
        const save = h("button", "btn btn-sm btn-primary", lx("Kaydet"));
        save.type = "button";
        save.disabled = memoryBusy;
        const cancel = h("button", "text-btn", lx("Vazgeç"));
        cancel.type = "button";
        cancel.disabled = memoryBusy;
        const commit = (): void => {
          const next = input.value.trim();
          if (!next) {
            memoryNotice = { text: lx("Kaydedilecek metin boş."), tone: "error" };
            renderMemoryStrip(true);
            return;
          }
          void runMemoryAction({
            op: kind === "fact" ? "replace_fact" : "replace_preference",
            index,
            text: next,
          });
        };
        save.addEventListener("click", commit);
        cancel.addEventListener("click", () => {
          memoryEditing = null;
          renderMemoryStrip(true);
        });
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            memoryEditing = null;
            renderMemoryStrip(true);
          }
        });
        row.append(input, save, cancel);
      } else {
        row.append(h("span", "memory-text", text));
        const edit = h("button", "memory-action", lx("Düzenle"));
        edit.type = "button";
        edit.title = lx("Bu kaydı güncelle");
        edit.disabled = memoryBusy || !mem.enabled;
        edit.addEventListener("click", () => {
          memoryEditing = { kind, index };
          memoryNotice = null;
          renderMemoryStrip(true);
          const field = memoryStrip.querySelector<HTMLInputElement>(".memory-edit-input");
          field?.focus();
          field?.select();
        });
        const remove = h("button", "memory-action memory-action-danger", lx("Sil"));
        remove.type = "button";
        remove.title = lx("Bu kaydı hafızadan sil");
        remove.disabled = memoryBusy || !mem.enabled;
        remove.addEventListener("click", () => {
          void runMemoryAction({
            op: kind === "fact" ? "remove_fact" : "remove_preference",
            index,
          });
        });
        row.append(edit, remove);
      }
      list.append(row);
    });
    section.append(list);

    const addRow = h("div", "memory-add");
    const addInput = h("input", "inp memory-input");
    addInput.type = "text";
    addInput.placeholder = placeholder;
    addInput.maxLength = maxLength;
    addInput.spellcheck = false;
    addInput.disabled = !mem.enabled || memoryBusy;
    addInput.setAttribute("aria-label", placeholder);
    const addButton = h("button", "btn btn-sm", lx("Ekle"));
    addButton.type = "button";
    addButton.disabled = !mem.enabled || memoryBusy;
    const add = (): void => {
      if (memoryBusy) return;
      const value = addInput.value.trim();
      if (!value) {
        memoryNotice = { text: lx("Kaydedilecek metin boş."), tone: "error" };
        renderMemoryStrip(true);
        return;
      }
      memoryEditing = null;
      void runMemoryAction({ op: kind === "fact" ? "add_fact" : "add_preference", text: value });
    };
    addButton.addEventListener("click", add);
    addInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        add();
      }
    });
    addRow.append(addInput, addButton);
    section.append(addRow);
    memoryStrip.append(section);
  };

  buildSection("fact", lx("Bilgiler"), lx("Henüz öğretilmiş bilgi yok."), lx("Yeni bilgi ekle…"), mem.facts, 400);
  buildSection(
    "preference",
    lx("Tercihler"),
    lx("Henüz tercih yok."),
    lx("Yeni tercih ekle… (örn. Kısa yanıt ver)"),
    mem.preferences,
    200,
  );

  const foot = h("div", "memory-foot");
  const hint = h("span", "memory-foot-hint", lx("Komutla: “hatırla: …” · “unut: …” · “güncelle: eski => yeni”"));
  const clear = h("button", "text-btn memory-clear", lx("Tümünü temizle"));
  clear.type = "button";
  clear.disabled = memoryBusy || !mem.enabled;
  clear.addEventListener("click", () => {
    if (!state) return;
    openConfirm(
      lx("Hafıza tamamen temizlensin mi?"),
      lx("Tüm bilgiler, tercihler ve oturum geçmişi bu bilgisayardaki şifreli hafızadan silinir. Bu işlem geri alınamaz."),
      lx("Temizle"),
      () => {
        void runMemoryAction({ op: "clear_all" });
      },
    );
  });
  foot.append(hint, clear);
  memoryStrip.append(foot);
}

function renderVoiceReplyToggle(): void {
  if (!state) return;
  const on = state.config.voice.speakReplies === true;
  const ttsOff = state.config.voice.tts === "off";
  voiceReplyToggle.setAttribute("aria-pressed", String(on));
  voiceReplyToggle.classList.toggle("is-on", on);
  voiceReplyToggle.disabled = ttsOff;
  voiceReplyToggle.title = (ttsOff ? lx("Seslendirme kapalı (Ayarlar → Ses)") : (on ? lx("Otomatik sesli yanıtlar açık; kapatmak için tıklayın") : lx("Otomatik sesli yanıtlar kapalı; açmak için tıklayın")));
}

function syncDetailsToggle(): void {
  const open = !activityPanel.hidden;
  detailsToggle.setAttribute("aria-expanded", String(open));
  detailsToggle.classList.toggle("is-open", open);
  const label = open ? lx("Ayrıntıları gizle") : lx("Ayrıntılar");
  if (detailsToggle.textContent !== label) detailsToggle.textContent = label;
}

function toggleDetails(): void {
  activityPanel.hidden = !activityPanel.hidden;
  syncDetailsToggle();
  if (!activityPanel.hidden) activity.scrollTop = activity.scrollHeight;
}

/* ---------- Mode handling ---------- */

function renderTitlebar(): void {
  if (!state) return;
  const mode = state.config.agent.mode;
  modePill.textContent = modeLabel(mode).toLocaleUpperCase(uiLocale(activeLang()));
  modePill.className = `pill ${
    mode === "dry_run"
      ? "pill-mint"
      : mode === "guide"
        ? "pill-info"
        : mode === "live"
          ? "pill-danger"
          : "pill-amber"
  }`;

  const helper: HelperSummary = state.helper;
  const lang = activeLang();
  if (helper.running) {
    helperPill.textContent = t(lang, helper.dryRun ? "helper.dry" : "helper.active");
    helperPill.className = `pill ${helper.dryRun ? "pill-amber" : "pill-mint"}`;
    helperPill.title = lxT("PID {{0}} · hook {{1}} · v{{2}}", [(helper.pid ?? "?"), (helper.hookActive ? lx("on") : lx("off")), (helper.version ?? "?")]);
  } else {
    helperPill.textContent = t(lang, "helper.off");
    helperPill.className = "pill pill-danger";
    helperPill.title = helper.lastError ?? "";
  }

  const closeLabel = t(lang, state.config.general.showTray ? "win.close_tray" : "win.close");
  if (closeButton.title !== closeLabel) {
    closeButton.title = closeLabel;
    closeButton.setAttribute("aria-label", closeLabel);
  }

  const panelOn = state.config.general.floatingPanel === true;
  panelButton.setAttribute("aria-pressed", String(panelOn));
  const panelLabel = t(lang, panelOn ? "win.panel_on" : "win.panel_off");
  if (panelButton.title !== panelLabel) {
    panelButton.title = panelLabel;
    panelButton.setAttribute("aria-label", panelLabel);
  }
  renderUpdateUi();
}

const modeButtons = new Map<
  AgentMode,
  { btn: HTMLButtonElement; name: HTMLSpanElement; desc: HTMLSpanElement }
>();

function reasoningLabel(lang: AppLanguage, effort: ReasoningEffort): string {
  return t(lang, `reasoning.${effort}`);
}

function reasoningOptions(lang: AppLanguage): SelectOption[] {
  return REASONING_EFFORTS.map((effort) => ({
    value: effort,
    label: reasoningLabel(lang, effort),
  }));
}

function populateReasoningOptions(
  select: HTMLSelectElement,
  lang: AppLanguage,
  current: ReasoningEffort,
): void {
  const sig = `${lang}`;
  if (select.dataset.lang !== sig || select.options.length !== REASONING_EFFORTS.length) {
    select.replaceChildren();
    for (const effort of REASONING_EFFORTS) {
      const option = h("option", "", reasoningLabel(lang, effort));
      option.value = effort;
      select.append(option);
    }
    select.dataset.lang = sig;
  }
  if (select.value !== current) select.value = current;
}

async function saveReasoningEffort(providerId: string, effort: ReasoningEffort): Promise<void> {
  if (!state) return;
  const lang = activeLang();
  try {
    const result = await skyfall.updateConfig({
      providers: { profiles: { [providerId]: { reasoningEffort: effort } } },
    });
    if (!result.ok) {
      const msg = result.errors[0] ?? lx("Could not update thinking level.");
      setSaveStatus(msg, "error");
      showComposerError(msg);
      appendActivity("danger", lx("Thinking level failed"), msg);
      return;
    }
    applyState(result.state);
    showComposerError(null);
    setSaveStatus(t(lang, "reasoning.saved", { level: reasoningLabel(lang, effort) }), "ok");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    setSaveStatus(msg, "error");
    showComposerError(msg);
    appendActivity("danger", lx("Thinking level failed"), msg);
  }
}

async function commitModeSwitch(mode: AgentMode): Promise<void> {
  if (!state) return;
  setSaveStatus(lx("Switching mode…"), null);
  try {
    const result = await skyfall.setMode(mode);
    if (!result.ok) {
      const msg = result.errors[0] ?? lx("Could not switch mode.");
      setSaveStatus(msg, "error");
      showComposerError(msg);
      appendActivity("danger", lx("Mode switch failed"), msg);
      renderModes();
      return;
    }
    applyState(result.state);
    showComposerError(null);
    setSaveStatus(lxT("{{0}} active.", [modeLabel(mode)]), "ok");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    setSaveStatus(msg, "error");
    showComposerError(msg);
    appendActivity("danger", lx("Mode switch failed"), msg);
    renderModes();
  }
}

function renderModes(): void {
  if (!state) return;
  const lang = activeLang();
  if (modeButtons.size === 0) {
    modeRail.replaceChildren();
    for (const mode of MODES) {
      const info = MODE_INFO[mode];
      const btn = h("button", "mode-btn");
      btn.type = "button";
      btn.dataset.mode = mode;
      const name = h("span", "mode-name", modeLabel(mode));
      const desc = h("span", "mode-desc", "");
      btn.append(name, desc);
      btn.addEventListener("click", () => requestMode(mode));
      modeRail.append(btn);
      modeButtons.set(mode, { btn, name, desc });
    }
  }
  for (const mode of MODES) {
    const entry = modeButtons.get(mode);
    if (!entry) continue;
    const desc = t(lang, `mode.${mode}.desc`);
    const active = state.config.agent.mode === mode;
    entry.btn.classList.toggle("active", active);
    entry.btn.setAttribute("aria-pressed", String(active));
    entry.btn.title = desc;
    if (entry.name.textContent !== modeLabel(mode)) entry.name.textContent = modeLabel(mode);
    if (entry.desc.textContent !== desc) entry.desc.textContent = desc;
  }
  const currentMode = state.config.agent.mode;
  modeDesc.textContent = `${modeLabel(currentMode)} · ${modeDescription(currentMode)}`;
  composerModeNote.textContent = `${modeLabel(currentMode).toLocaleUpperCase(uiLocale(lang))} · ${
    currentRunDry || state.config.agent.mode === "dry_run" || state.config.agent.mode === "guide"
      ? t(lang, "mode.input_disabled")
      : t(lang, "mode.input_enabled")
  }`;
}

function openConfirm(
  title: string,
  text: string,
  okLabel: string,
  action?: () => void,
  opts?: { danger?: boolean; cancelLabel?: string },
): void {
  if (action) pendingMode = null;
  pendingConfirmAction = action ?? null;
  confirmTitle.textContent = title;
  confirmText.textContent = text;
  confirmOk.textContent = okLabel;
  confirmOk.classList.toggle("btn-danger", opts?.danger === true);
  confirmOk.classList.toggle("btn-primary", opts?.danger !== true);
  confirmCancel.textContent = opts?.cancelLabel ?? t(activeLang(), "confirm.cancel");
  confirmModal.hidden = false;
  confirmCancel.focus();
}

function requestMode(mode: AgentMode): void {
  if (!state || mode === state.config.agent.mode) return;
  const info = MODE_INFO[mode];
  const lang = activeLang();
  if (info.confirm) {
    openConfirm(
      t(lang, "mode.confirm_title", { mode: modeLabel(mode) }),
      t(lang, `mode.${mode}.confirm`),
      t(lang, "mode.enable"),
      () => {
        void commitModeSwitch(mode);
      },
    );
    return;
  }
  void commitModeSwitch(mode);
}

function closeConfirm(): void {
  pendingMode = null;
  pendingConfirmAction = null;
  confirmOk.classList.remove("btn-danger");
  confirmOk.classList.add("btn-primary");
  confirmCancel.textContent = t(activeLang(), "confirm.cancel");
  confirmModal.hidden = true;
}

function promptUninstall(): void {
  const lang = activeLang();
  openConfirm(
    t(lang, "uninstall.confirm_title"),
    t(lang, "uninstall.confirm_body"),
    t(lang, "uninstall.confirm_yes"),
    () => {
      void (async () => {
        try {
          const res = await skyfall.uninstallApp({ confirmed: true });
          if (!res.ok) {
            setSaveStatus(
              res.code === "uac_cancelled"
                ? t(lang, "uninstall.uac_cancelled")
                : res.message || t(lang, "uninstall.failed"),
              "error",
            );
            return;
          }
          setSaveStatus(t(lang, "uninstall.running"), "ok");
        } catch (error) {
          setSaveStatus(
            error instanceof Error ? error.message : t(lang, "uninstall.failed"),
            "error",
          );
        }
      })();
    },
    { danger: true, cancelLabel: t(lang, "uninstall.confirm_cancel") },
  );
}

function promptWipeLocalData(): void {
  const lang = activeLang();
  openConfirm(
    t(lang, "privacy_rights.wipe_confirm_title"),
    t(lang, "privacy_rights.wipe_confirm_body"),
    t(lang, "privacy_rights.wipe_confirm_yes"),
    () => {
      void (async () => {
        try {
          const res = await skyfall.wipeLocalData({ confirmed: true });
          if (!res.ok) {
            setSaveStatus(res.message || t(lang, "privacy_rights.wipe_failed"), "error");
            return;
          }
          applyState(res.state);
          setSaveStatus(t(lang, "privacy_rights.wipe_done"), "ok");
        } catch (error) {
          setSaveStatus(
            error instanceof Error ? error.message : t(lang, "privacy_rights.wipe_failed"),
            "error",
          );
        }
      })();
    },
    { danger: true, cancelLabel: t(lang, "confirm.cancel") },
  );
}

/* ---------- In-app update ---------- */

function clampPercent(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function updateErrorText(lang: AppLanguage, code: string | undefined): string {
  if (code === "uac_cancelled") return t(lang, "update.error_uac");
  if (code === "busy") return t(lang, "update.error_busy");
  if (code === "unsupported") return t(lang, "update.error_unsupported");
  if (code === "network" || code === "timeout" || code === "http" || code === "download") {
    return t(lang, "update.error_network");
  }
  if (
    code === "invalid_manifest" ||
    code === "too_large" ||
    code === "size_mismatch" ||
    code === "hash_mismatch" ||
    code === "write_failed" ||
    code === "version_mismatch"
  ) {
    return t(lang, "update.error_verify");
  }
  return t(lang, "update.error_apply");
}

interface UpdateView {
  pillVisible: boolean;
  pillText: string;
  pillTone: "info" | "mint";
  pillDisabled: boolean;
  statusText: string;
  statusTone: "ok" | "error" | null;
  progressVisible: boolean;
  progressValue: number;
  checkDisabled: boolean;
  installVisible: boolean;
  installDisabled: boolean;
  installLabel: string;
  notesText: string;
  noticeText: string;
  noticeTone: "ok" | "error" | null;
}

function describeUpdateView(lang: AppLanguage, u: UpdateState): UpdateView {
  const view: UpdateView = {
    pillVisible: false,
    pillText: "",
    pillTone: "info",
    pillDisabled: true,
    statusText: "",
    statusTone: null,
    progressVisible: false,
    progressValue: 0,
    checkDisabled: u.canCheck !== true,
    installVisible: false,
    installDisabled: true,
    installLabel: t(lang, "update.install"),
    notesText: "",
    noticeText: "",
    noticeTone: null,
  };
  const latest = u.latestVersion ?? "";
  switch (u.phase) {
    case "disabled":
      view.statusText = t(lang, "update.disabled");
      break;
    case "idle":
      view.statusText = t(lang, "update.idle");
      break;
    case "checking":
      view.statusText = t(lang, "update.checking");
      view.pillVisible = true;
      view.pillText = t(lang, "update.pill_checking");
      break;
    case "up_to_date":
      view.statusText = t(lang, "update.up_to_date", { version: u.currentVersion });
      view.statusTone = "ok";
      break;
    case "available":
      view.statusText = t(lang, "update.available", { version: latest, current: u.currentVersion });
      view.statusTone = "ok";
      view.installVisible = true;
      view.installDisabled = u.canInstall !== true;
      view.pillVisible = true;
      view.pillText = t(lang, "update.pill_available", { version: latest });
      view.pillDisabled = false;
      view.notesText = u.notes ? `${t(lang, "update.notes_title")}: ${u.notes}` : "";
      break;
    case "downloading": {
      const percent = clampPercent(u.progress?.percent);
      view.statusText = t(lang, "update.downloading", { percent });
      view.progressVisible = true;
      view.progressValue = percent;
      view.installVisible = true;
      view.installDisabled = true;
      view.pillVisible = true;
      view.pillText = t(lang, "update.pill_downloading", { percent });
      break;
    }
    case "ready":
      view.statusText = u.errorCode
        ? updateErrorText(lang, u.errorCode)
        : t(lang, "update.ready", { version: latest });
      view.statusTone = u.errorCode ? "error" : "ok";
      view.progressVisible = true;
      view.progressValue = 100;
      view.installVisible = true;
      view.installDisabled = u.canInstall !== true;
      view.pillVisible = true;
      view.pillText = t(lang, "update.pill_ready");
      view.pillTone = "mint";
      view.pillDisabled = u.canInstall !== true;
      view.notesText = u.notes ? `${t(lang, "update.notes_title")}: ${u.notes}` : "";
      break;
    case "installing":
      view.statusText = t(lang, "update.installing");
      view.statusTone = "ok";
      view.progressVisible = true;
      view.progressValue = 100;
      view.installVisible = true;
      view.installDisabled = true;
      view.pillVisible = true;
      view.pillText = t(lang, "update.pill_installing");
      break;
    case "error":
      view.statusText = updateErrorText(lang, u.errorCode);
      view.statusTone = "error";
      break;
  }
  if (u.notice) {
    if (u.notice.kind === "updated") {
      view.noticeText = t(lang, "update.notice_updated", {
        version: u.notice.version ?? u.currentVersion,
      });
      view.noticeTone = "ok";
    } else {
      view.noticeText = t(lang, "update.notice_failed", { code: u.notice.message ?? "" });
      view.noticeTone = "error";
    }
  }
  return view;
}

function renderUpdateUi(): void {
  const lang = activeLang();
  const u = updateState;
  const view = u ? describeUpdateView(lang, u) : null;
  if (!view) {
    updatePill.hidden = true;
  } else {
    updatePill.hidden = !view.pillVisible;
    if (view.pillVisible) {
      if (updatePill.textContent !== view.pillText) updatePill.textContent = view.pillText;
      updatePill.className = `pill pill-${view.pillTone} update-pill`;
      updatePill.disabled = view.pillDisabled;
      updatePill.title = view.pillText;
      updatePill.setAttribute("aria-label", view.pillText);
    }
  }
  const status = document.getElementById("update-status");
  if (!status || !view) return;
  status.textContent = view.statusText;
  status.className = view.statusTone
    ? `tab-note update-status integration-${view.statusTone}`
    : "tab-note update-status";
  status.title = u?.errorMessage ?? "";
  const progress = document.getElementById("update-progress") as HTMLProgressElement | null;
  if (progress) {
    progress.hidden = !view.progressVisible;
    progress.value = view.progressValue;
  }
  const check = document.getElementById("update-check-button") as HTMLButtonElement | null;
  if (check) {
    check.disabled = view.checkDisabled;
    check.textContent = t(lang, "update.check");
  }
  const install = document.getElementById("update-install-button") as HTMLButtonElement | null;
  if (install) {
    install.hidden = !view.installVisible;
    install.disabled = view.installDisabled;
    install.textContent = view.installLabel;
  }
  const notes = document.getElementById("update-notes");
  if (notes) {
    notes.hidden = !view.notesText;
    notes.textContent = view.notesText;
  }
  const notice = document.getElementById("update-notice");
  if (notice) {
    notice.hidden = !view.noticeText;
    notice.textContent = view.noticeText;
    notice.className = view.noticeTone
      ? `tab-note update-notice integration-${view.noticeTone}`
      : "tab-note update-notice";
  }
}

function buildUpdateGroup(panel: HTMLElement): void {
  const lang = activeLang();
  const group = h("section", "settings-group");
  group.dataset.groupTitle = `${t(lang, "general.group.update")} ${t(lang, "update.label")}`;
  group.append(h("div", "settings-group-title", t(lang, "general.group.update")));
  const row = h("div", "field");
  const info = h("div", "field-info");
  info.append(
    h("span", "field-label", t(lang, "update.label")),
    h("span", "field-help", t(lang, "update.help")),
  );
  const actions = h("div", "update-actions");
  const checkBtn = h("button", "btn btn-ghost btn-sm", t(lang, "update.check"));
  checkBtn.type = "button";
  checkBtn.id = "update-check-button";
  checkBtn.addEventListener("click", () => {
    void runManualUpdateCheck();
  });
  const installBtn = h("button", "btn btn-primary btn-sm", t(lang, "update.install"));
  installBtn.type = "button";
  installBtn.id = "update-install-button";
  installBtn.addEventListener("click", () => promptUpdate());
  actions.append(checkBtn, installBtn);
  row.append(info, actions);
  group.append(row);
  const progress = document.createElement("progress");
  progress.id = "update-progress";
  progress.className = "update-progress";
  progress.max = 100;
  progress.value = 0;
  progress.hidden = true;
  group.append(progress);
  const status = h("p", "tab-note update-status", "");
  status.id = "update-status";
  group.append(status);
  const notes = h("p", "tab-note update-notes", "");
  notes.id = "update-notes";
  notes.hidden = true;
  group.append(notes);
  const notice = h("p", "tab-note update-notice", "");
  notice.id = "update-notice";
  notice.hidden = true;
  group.append(notice);
  panel.append(group);
  renderUpdateUi();
}

async function runManualUpdateCheck(): Promise<void> {
  if (!updateState || !updateState.canCheck) return;
  try {
    const res = await skyfall.checkForUpdates();
    if (res.state) {
      updateState = res.state;
      renderUpdateUi();
    }
    if (!res.ok) setSaveStatus(updateErrorText(activeLang(), res.code), "error");
  } catch (error) {
    setSaveStatus(
      error instanceof Error ? error.message : t(activeLang(), "update.error_apply"),
      "error",
    );
  }
}

function promptUpdate(): void {
  const lang = activeLang();
  const u = updateState;
  if (!u || !u.latestVersion) return;
  if (u.phase !== "available" && u.phase !== "ready") return;
  openConfirm(
    t(lang, "update.confirm_title"),
    t(lang, "update.confirm_body", { version: u.latestVersion, current: u.currentVersion }),
    t(lang, "update.confirm_yes"),
    () => {
      void (async () => {
        try {
          const res = await skyfall.installUpdate({ confirmed: true });
          if (res.state) {
            updateState = res.state;
            renderUpdateUi();
          }
          if (!res.ok) {
            setSaveStatus(updateErrorText(lang, res.code), "error");
            if (res.code !== "busy") openSettings("general");
            return;
          }
          setSaveStatus(t(lang, "update.installing"), "ok");
        } catch (error) {
          setSaveStatus(
            error instanceof Error ? error.message : t(lang, "update.error_apply"),
            "error",
          );
        }
      })();
    },
    { cancelLabel: t(lang, "update.confirm_cancel") },
  );
}

/* ---------- Composer ---------- */

function computeBlockers(): { code: string; message: string }[] {
  if (!state) return [];
  const active = state.providers.find((provider) => provider.active);
  const list = active
    ? [...active.blockers]
    : [{ code: "provider_missing", message: lx("Etkin sağlayıcı profili bulunamadı.") }];
  const mode = state.config.agent.mode;
  if (mode === "background" || mode === "drive" || mode === "live") {
    if (!state.helper.running) {
      list.push({ code: "helper_unavailable", message: lx("Yardımcı çalışmıyor; girdi modları kullanılamaz.") });
    } else if (!state.killSwitch.armed) {
      list.push({
        code: "helper_disarmed",
        message: lx("Acil durdurma tetiklendi; yardımcıyı yeniden kurmadan girdi modları kullanılamaz."),
      });
    }
  }
  return list;
}

function showComposerError(message: string | null): void {
  if (!message) {
    composerError.hidden = true;
    composerError.textContent = "";
    return;
  }
  composerError.hidden = false;
  composerError.textContent = message;
}

function livePhaseLabel(phase: VoicePhase): string {
  switch (phase) {
    case "starting":
      return lx("Hazırlanıyor…");
    case "listening":
      return lx("Dinliyor — konuşabilirsiniz");
    case "hearing":
      return lx("Sizi duyuyorum…");
    case "thinking":
      return lx("Düşünüyor…");
    case "speaking":
      return lx("Yanıtlıyor…");
    case "error":
      return lx("Ses hatası");
    default:
      return lx("Canlı ses kapalı");
  }
}

function livePhaseShort(phase: VoicePhase): string {
  switch (phase) {
    case "starting":
      return "HAZIRLANIYOR";
    case "listening":
    case "hearing":
      return lx("DİNLİYOR");
    case "thinking":
      return lx("DÜŞÜNÜYOR");
    case "speaking":
      return lx("KONUŞUYOR");
    default:
      return "HAZIR";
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
      return { text: lx("Yerel Whisper doğrulanıyor (SHA-256)…"), active: true };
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

let lastSettingsSignature = "";
let pendingStateFrame: number | null = null;
let queuedState: HostState | null = null;

function scheduleApplyState(next: HostState): void {
  queuedState = next;
  if (pendingStateFrame !== null) return;
  pendingStateFrame = window.requestAnimationFrame(() => {
    pendingStateFrame = null;
    const latest = queuedState;
    queuedState = null;
    if (latest) applyState(latest);
  });
}

function settingsRenderSignature(): string {
  if (!state) return "";
  const cfg = state.config;
  const active = state.providers.find((p) => p.active);
  const perceptionPart =
    activeTab === "capture" || activeTab === "vision" || activeTab === "performance"
      ? `${state.perception.active}:${state.perception.achievedFps}:${state.perception.frames}:${state.perception.targets}:${state.perception.ocrRuns}`
      : `${state.perception.active}:${state.perception.captureError ?? ""}`;
  return JSON.stringify([
    activeTab,
    activeLang(),
    currentConfigLevel(),
    settingsSearch,
    settingsBuildAllLevels,
    catalogRefreshing,
    modelsFetchingFor,
    whisperInstallBusy,
    geminiKeyBusy,
    integrationBusy,
    integrationTokenReveal !== null,
    active?.id ?? "",
    active?.model ?? "",
    active?.baseUrl ?? "",
    active?.apiFormat ?? "",
    active?.transport ?? "",
    active?.vision ?? false,
    active?.reasoningEffort ?? "",
    active?.apiKeyConfigured ?? false,
    active?.consentGiven ?? false,
    active?.framesAllowed ?? false,
    active?.online ?? null,
    active?.blockers?.length ?? 0,
    active?.capability?.checkedAt ?? 0,
    active?.modelsSource ?? "",
    active?.fetchError ?? "",
    state.providers.length,
    state.catalog.generatedAt,
    state.catalog.providers.length,
    state.catalog.error ?? "",
    cfg.general,
    cfg.privacy.localOnly,
    cfg.privacy.shareFramesWithCloud,
    cfg.privacy.shareAudioWithCloud,
    cfg.privacy.providerConsent,
    cfg.agent,
    cfg.voice.tts,
    cfg.voice.stt,
    cfg.voice.speakReplies,
    cfg.voice.liveMode,
    cfg.voice.liveBackend,
    cfg.network,
    cfg.integrations,
    state.voice.listening,
    state.voice.live.phase,
    state.voice.whisper.phase,
    state.voice.whisper.percent,
    state.memory.updatedAt,
    state.integrations.running,
    state.integrations.error ?? "",
    perceptionPart,
    updateState?.phase ?? "",
    updateState?.progress?.percent ?? 0,
  ]);
}

function renderComposer(): void {
  if (!state) return;
  const blockers = computeBlockers();
  runBlockers.replaceChildren();
  runBlockers.hidden = blockers.length === 0;
  const activeForBlocker = state.providers.find((provider) => provider.active);
  for (const blocker of blockers) {
    const row = h("div", "blocker");
    row.append(h("span", "", blocker.message));
    if (blocker.code === "consent_required" && activeForBlocker) {
      const quick = h("button", "btn btn-sm blocker-quick-btn", lx("Bulut iznini aç"));
      quick.type = "button";
      quick.addEventListener("click", () => {
        void savePatch({ privacy: { providerConsent: { [activeForBlocker.id]: true } } });
      });
      row.append(quick);
    }
    runBlockers.append(row);
  }
  runButton.disabled = busy || blockers.length > 0;
  runButton.textContent = (busy ? lx("Durdur") : lx("Çalıştır"));
  runButton.className = busy ? "btn btn-danger" : "btn btn-primary";

  const activeProv = state.providers.find((provider) => provider.active);
  const lang = activeLang();
  renderComposerProviderSelect(activeProv?.id ?? "");
  composerReasoningSelect.disabled = !activeProv;
  composerReasoningSelect.title = t(lang, "reasoning.composer_title");
  if (activeProv) {
    if (document.activeElement !== composerReasoningSelect) {
      populateReasoningOptions(composerReasoningSelect, lang, activeProv.reasoningEffort);
    }
  }

  const voice = state.voice;
  const live = voice.live;
  const phase: VoicePhase = live.active ? live.phase : voice.listening ? "listening" : "off";
  document.documentElement.dataset.voicePhase = phase;
  if (phase === "off") {
    smoothedVoiceLevel = 0;
    voiceLive.style.setProperty("--voice-level", "0");
  }

  micButton.disabled = !voice.enabled || voice.stt.mode === "off";
  const micMuted = live.active && live.muted;
  micButton.className = voice.listening
    ? live.active
      ? micMuted
        ? "btn btn-ghost btn-listening btn-live btn-muted"
        : "btn btn-ghost btn-listening btn-live"
      : "btn btn-ghost btn-listening"
    : "btn btn-ghost";
  micButton.setAttribute("aria-pressed", String(micMuted ? false : voice.listening));
  let micLabel = lx("Sesli komut");
  if (voice.listening) {
    if (live.active) {
      if (live.muted) {
        micLabel = "Sessiz";
      } else {
        switch (live.phase) {
          case "starting":
            micLabel = lx("Hazırlanıyor…");
            break;
          case "thinking":
            micLabel = lx("Düşünüyor…");
            break;
          case "speaking":
            micLabel = lx("Konuşuyor…");
            break;
          default:
            micLabel = lx("Dinliyorum…");
        }
      }
    } else {
      micLabel = lx("Dinliyorum…");
    }
  }
  micButton.textContent = micLabel;
  micButton.title = (!voice.enabled ? lx("Sesli komut kapalı (Ayarlar → Ses)") : (voice.stt.mode === "off" ? lx("Konuşma tanıma kapalı (Ayarlar → Ses)") : (voice.stt.mode === "provider" ? lx("Sağlayıcı konuşma tanıma bağlı değil; yerel Whisper'ı seçin") : (voice.listening ? (live.active ? (live.muted ? lx("Mikrofonu aç") : lx("Mikrofonu kapat (sessiz)")) : lx("Dinlemeyi durdur")) : lx("Sesli komut başlat")))));

  // Live voice bar: phase, waveform (level driven from host IPC), partial
  // caption and local Whisper setup progress.
  voiceLive.hidden = !live.active;
  voiceStopButton.disabled = !live.active;
  if (live.active) {
    voicePhase.textContent = (live.muted ? lx("Sessiz") : livePhaseLabel(live.phase));
    voiceModeTag.textContent = (live.muted ? lx("SESSİZ") : lx("CANLI"));
    const caption = live.muted
      ? ""
      : liveCaption.trim() || (live.phase === "speaking" || live.phase === "thinking" ? liveReply.trim() : "");
    voicePartial.hidden = caption.length === 0;
    voicePartial.textContent = caption;
    const whisper = whisperSetupText(voice.whisper);
    voiceWhisper.hidden = whisper.text.length === 0;
    voiceWhisper.textContent = whisper.text;
    voiceWhisperBar.hidden = !whisper.active;
    if (whisper.active) {
      voiceWhisperBar.value = Math.max(0, Math.min(100, voice.whisper.percent));
    }
  }

  taskInput.disabled = busy;
  sessionStatus.textContent = (busy ? lx("ÇALIŞIYOR") : (live.active ? (live.muted ? lx("SESSİZ") : livePhaseShort(live.phase)) : (voice.listening ? lx("DİNLİYOR") : lx("HAZIR"))));
}

function applyVoiceLevel(level: { rms: number; peak: number; speaking: boolean }): void {
  const rms = Number.isFinite(level.rms) ? Math.max(0, level.rms) : 0;
  const target = Math.min(1, Math.sqrt(rms * 5));
  smoothedVoiceLevel =
    target > smoothedVoiceLevel
      ? target
      : smoothedVoiceLevel * 0.8 + target * 0.2;
  voiceLive.style.setProperty("--voice-level", smoothedVoiceLevel.toFixed(3));
}

function ensureVoiceAudioEngine(): VoiceAudioEngine {
  if (voiceAudioEngine) return voiceAudioEngine;
  voiceAudioEngine = new VoiceAudioEngine({
    onLevel: (level) => {
      skyfall.sendVoiceCaptureEvent({ type: "level", rms: level.rms, peak: level.peak, speaking: level.speaking });
    },
    onSpeechStart: () => {
      skyfall.sendVoiceCaptureEvent({ type: "speech_start" });
    },
    onPartial: (wavBase64, durationMs) => {
      skyfall.sendVoiceCaptureEvent({ type: "partial", wavBase64, durationMs });
    },
    onUtterance: (wavBase64, durationMs, reason) => {
      skyfall.sendVoiceCaptureEvent({ type: "utterance", wavBase64, durationMs, reason });
    },
    onAudioChunk: (pcmBase64) => {
      skyfall.sendVoiceCaptureEvent({ type: "audio", pcmBase64 });
    },
    onError: (code, message) => {
      skyfall.sendVoiceCaptureEvent({ type: "error", code, message });
    },
    onStopped: () => {
      livePcmPlayer?.stop();
      skyfall.sendVoiceCaptureEvent({ type: "stopped" });
    },
  });
  return voiceAudioEngine;
}

function ensureLivePcmPlayer(): LivePcmPlayer {
  if (livePcmPlayer) return livePcmPlayer;
  livePcmPlayer = new LivePcmPlayer({
    onStateChange: (playing) => {
      // Keep the mic→cloud stream gated for exactly as long as a reply chunk
      // is scheduled, so the server VAD never hears Skyfall's own voice.
      voiceAudioEngine?.setPlaybackActive(playing);
      skyfall.sendVoiceCaptureEvent({ type: "playback", playing });
    },
  });
  return livePcmPlayer;
}

function handleLiveAudioEvent(event: import("../bridge.ts").LiveAudioEvent): void {
  const player = ensureLivePcmPlayer();
  switch (event.kind) {
    case "audio":
      // Gate synchronously on the audio message itself; the player's state
      // callback and the host's tts flag arrive a round-trip later.
      if (player.enqueue(event.data, event.mimeType)) {
        voiceAudioEngine?.setPlaybackActive(true);
      }
      return;
    case "flush":
      player.flush();
      return;
    case "stop":
      player.stop();
      voiceAudioEngine?.setPlaybackActive(false);
      return;
  }
}

function handleVoiceCaptureCommand(command: VoiceCaptureCommand): void {
  const engine = ensureVoiceAudioEngine();
  switch (command.op) {
    case "start": {
      const settings: VoiceAudioSettings = command.settings;
      void engine.start(settings).then(
        () => {
          skyfall.sendVoiceCaptureEvent({ type: "started" });
        },
        (error: unknown) => {
          const code =
            typeof (error as { code?: unknown } | null)?.code === "string"
              ? String((error as { code: string }).code)
              : "mic_failed";
          // A superseded start (stopped or restarted mid-open) is not an error.
          if (code === "mic_stopped") return;
          const message = error instanceof Error ? error.message : lx("Mikrofon açılamadı.");
          skyfall.sendVoiceCaptureEvent({ type: "error", code, message });
        },
      );
      return;
    }
    case "update":
      engine.updateSettings(command.settings);
      return;
    case "mute":
      engine.setMuted(command.muted);
      return;
    case "stop":
      engine.stop();
      livePcmPlayer?.stop();
      engine.setPlaybackActive(false);
      return;
    case "tts":
      engine.setTtsSpeaking(command.speaking);
      return;
  }
}

function rememberRecentTask(task: string): void {
  const clean = task.trim();
  if (!clean) return;
  const lowered = clean.toLocaleLowerCase("tr");
  recentTasks = [
    clean,
    ...recentTasks.filter((entry) => entry.toLocaleLowerCase("tr") !== lowered),
  ].slice(0, 8);
}

async function runTask(): Promise<void> {
  if (!state) return;
  if (busy) {
    await skyfall.cancel();
    return;
  }
  const task = taskInput.value.trim();
  if (!task) {
    showComposerError(lx("Önce bir görev yazın."));
    taskInput.focus();
    return;
  }
  showComposerError(null);
  lastCommand = task;
  const result = await skyfall.run(task);
  if (result.accepted) {
    rememberRecentTask(task);
    taskInput.value = "";
    busy = true;
    renderComposer();
    renderPaletteIfVisible();
  } else {
    showComposerError(result.message);
    appendActivity("warn", lx("Çalıştırma başlatılamadı."), `${result.code}: ${result.message}`);
  }
}

function resolveApproval(approved: boolean): void {
  const pending = pendingApproval;
  if (!pending) return;
  approveButton.disabled = true;
  denyButton.disabled = true;
  void skyfall.approve(pending.requestId, approved);
}

function updateApprovalCountdown(): void {
  if (!pendingApproval) return;
  const remaining = Math.max(0, Math.ceil((pendingApproval.expiresAt - Date.now()) / 1000));
  approvalCountdown.textContent =
    (remaining > 0 ? lxT("{{0}} sn içinde yanıtlayın", [remaining]) : lx("süre doldu"));
}

/* ---------- Status rail ---------- */

function renderRail(force = false): void {
  if (!state) return;
  const cfg: SkyfallConfig = state.config;
  const active = state.providers.find((provider) => provider.active);
  const perception = state.perception;
  const live = perception.active;
  const ks = cfg.safety.killSwitch;

  const summary = [
    active ? `${active.id} · ${active.model}` : lx("sağlayıcı yok"),
    cfg.privacy.localOnly
      ? lx("yalnızca yerel")
      : cfg.privacy.shareFramesWithCloud
        ? lx("bulut kare paylaşımı açık")
        : lx("kareler RAM'de"),
    live ? lxT("{{0}} FPS canlı", [perception.achievedFps.toFixed(0)]) : lxT("{{0}} FPS hedef", [cfg.capture.targetFps]),
    state.killSwitch.armed ? lxT("Esc ×{{0}} hazır", [ks.presses]) : lx("acil durdurma devrede"),
  ].join(" · ");
  if (statusSummary.textContent !== summary) {
    statusSummary.textContent = summary;
    statusSummary.title = summary;
  }
  if (!force && statusSheet.hidden) return;

  railProviderBadge.replaceChildren(
    active
      ? badge((active.local ? lx("YEREL") : lx("BULUT")), active.local ? "mint" : "amber")
      : badge(lx("YOK"), "danger"),
  );
  railProvider.replaceChildren();
  if (!active) {
    railProvider.append(h("div", "rail-main", lx("Sağlayıcı profili bulunamadı.")));
  } else {
    railProvider.append(
      h("div", "rail-main", `${active.id} · ${active.model}`),
      h("div", "rail-sub mono", active.baseUrl),
      kv(lx("İzin"), (active.consentRequired ? ((active.consentGiven ? lx("verildi") : lx("gerekli"))) : lx("yerel (gerekmez)"))),
      kv(
        lx("API anahtarı"),
        (active.apiKeyConfigured ? (state.vault.persistent ? lx("şifreli kasada") : lx("oturumda")) : lx("tanımsız")),
      ),
      kv(lx("Kare paylaşımı"), (active.framesAllowed ? lx("izinli") : lx("kapalı"))),
    );
    if (active.blockers.length > 0) {
      const list = h("ul", "blocker-list");
      for (const blocker of active.blockers) list.append(h("li", "", blocker.message));
      railProvider.append(list);
    }
  }

  const consentValues = Object.values(cfg.privacy.providerConsent);
  const consentCount = consentValues.filter(Boolean).length;
  railPrivacy.replaceChildren(
    statRow([
      ["0", lx("Telemetri")],
      [lx("RAM"), lx("Kareler")],
      [(cfg.privacy.shareFramesWithCloud ? lx("AÇIK") : lx("KAPALI")), lx("Bulut kare")],
    ]),
    kv(lx("Yazılan metin"), (cfg.privacy.storeTypedText ? lx("depolanır") : lx("maskeli"))),
    kv(lx("Ekran görüntüsü"), (cfg.privacy.storeScreenshots ? lx("kaydedilir") : lx("RAM'de"))),
    kv(lx("Bulut ses"), (cfg.privacy.shareAudioWithCloud ? lx("açık") : lx("kapalı"))),
    kv(lx("Yerel mod"), (cfg.privacy.localOnly ? lx("açık · yalnız loopback") : lx("kapalı"))),
    kv(lx("Sağlayıcı izni"), lxT("{{0}}/{{1}} açık", [consentCount, consentValues.length])),
  );

  railCaptureBadge.replaceChildren(
    badge(
      (live ? lx("CANLI") : cfg.capture.backend.toUpperCase()),
      live
        ? "mint"
        : cfg.capture.backend === "auto" || cfg.capture.backend === "dxgi"
          ? "mint"
          : "amber",
    ),
  );
  const captureRows: HTMLDivElement[] = [
    statRow([
      [live ? perception.achievedFps.toFixed(0) : String(cfg.capture.targetFps), lx("FPS")],
      [
        (live ? lxT("{{0}}ms", [perception.avgFrameMs.toFixed(1)]) : lxT("{{0}}ms", [cfg.capture.frameBudgetMs])),
        (live ? lx("Ort. kare") : lx("Bütçe")),
      ],
      [
        live
          ? `${perception.ringSize}/${perception.ringCapacity}`
          : String(cfg.capture.ringBufferFrames),
        lx("Ring"),
      ],
    ]),
    kv(lx("Çözünürlük sınırı"), `${cfg.capture.maxWidth}×${cfg.capture.maxHeight}`),
    kv(
      lx("Hedefler"),
      (perception.frames > 0 ? lxT("{{0}} hedef · {{1}} tarama{{2}}", [perception.targets, perception.scans, (perception.lastScanMs !== undefined ? lxT(" · {{0}}ms", [perception.lastScanMs]) : "")]) : (cfg.vision.somEnabled ? lxT("SoM · {{0}}", [cfg.vision.somMaxTargets]) : lx("kapalı"))),
    ),
    kv(
      lx("OCR"),
      (!cfg.vision.ocrEnabled || cfg.vision.ocrBackend === "off" ? lx("kapalı") : (perception.ocrRuns > 0 ? lxT("{{0}} · {{1}} tur · {{2}} satır{{3}}", [(perception.ocrBackend ?? cfg.vision.ocrBackend), perception.ocrRuns, perception.ocrLines, (perception.ocrMs !== undefined ? lxT(" · {{0}}ms", [perception.ocrMs]) : "")]) : (live && perception.active ? lxT("{{0}} · ilk tur bekleniyor", [cfg.vision.ocrBackend]) : lxT("{{0}} · hazır", [cfg.vision.ocrBackend])))),
    ),
  ];
  if (perception.captureError) captureRows.push(kv(lx("Yakalama hatası"), perception.captureError));
  else if (live) captureRows.push(kv(lx("Kare bütçesi"), lxT("{{0}} aşım", [perception.overBudgetFrames])));
  if (perception.scanError) captureRows.push(kv(lx("Tarama hatası"), perception.scanError));
  if (perception.ocrError) captureRows.push(kv(lx("OCR hatası"), perception.ocrError));
  railCapture.replaceChildren(...captureRows);

  railSafety.replaceChildren(
    h("div", "rail-main", lxT("Esc ×{{0}} · {{1}} ms", [ks.presses, ks.windowMs])),
    h(
      "div",
      "rail-sub",
      (state.killSwitch.armed ? lx("Hazır: iki Esc basışı tüm eylemleri keser.") : lx("Devre dışı: yardımcı kapalı ya da acil durdurma tetiklendi.")),
    ),
    kv(lx("Onay zaman aşımı"), lxT("{{0}} sn", [Math.round(cfg.safety.approvalTimeoutMs / 1000)])),
    kv(lx("Güvenli alanlar"), lx("kilitli · asla yazılmaz")),
  );
}

/* ---------- Status sheet ---------- */

function openStatusSheet(): void {
  if (!statusSheet.hidden) return;
  if (!authorityBackdrop.hidden) closeAuthority();
  if (!settingsDrawer.hidden) closeSettings();
  closePalette();
  renderRail(true);
  statusBackdrop.hidden = false;
  statusSheet.hidden = false;
  statusButton.setAttribute("aria-expanded", "true");
}

function closeStatusSheet(): void {
  if (statusSheet.hidden) return;
  statusSheet.hidden = true;
  statusBackdrop.hidden = true;
  statusButton.setAttribute("aria-expanded", "false");
}

function renderKillBanner(): void {
  if (state?.killSwitch.armed) killBanner.hidden = true;
}

function showKillBanner(ts: number): void {
  if (lastKillTs === ts) return;
  lastKillTs = ts;
  killBanner.hidden = false;
  const presses = state?.config.safety.killSwitch.presses ?? 2;
  killBannerDetail.textContent = lxT("Esc ×{{0}} algılandı ({{1}}); tüm eylemler durduruldu ve yardımcı devre dışı bırakıldı.", [presses, timeLabel(ts)]);
  appendActivity("danger", lx("Acil durdurma tetiklendi — tüm eylemler kesildi."), lxT("Esc ×{{0}} · {{1}}", [presses, timeLabel(ts)]), ts);
}

/* ---------- State application ---------- */

function prefersLightScheme(): boolean {
  return window.matchMedia("(prefers-color-scheme: light)").matches;
}

let appliedThemeKey = "";

function themeFingerprint(theme: string, custom: CustomThemeLike, light: boolean): string {
  if (theme !== "custom") return `${theme}|${light ? 1 : 0}`;
  const image = typeof custom.backgroundImage === "string" ? custom.backgroundImage : "";
  const rest = { ...custom, backgroundImage: "" };
  return `custom|${light ? 1 : 0}|${JSON.stringify(rest)}|${image.length}|${image.slice(0, 48)}|${image.slice(-48)}`;
}

function applyThemeCandidate(theme: string, custom: CustomThemeLike): void {
  // Preview writes bypass the cache so the next state sync always repaints.
  appliedThemeKey = "";
  applyThemeToDocument(document.documentElement, theme, custom, prefersLightScheme());
}

function applyTheme(): void {
  if (!state) return;
  const theme = state.config.general.theme;
  const custom = state.config.general.customTheme;
  const light = prefersLightScheme();
  const key = themeFingerprint(theme, custom, light);
  if (key === appliedThemeKey) return;
  appliedThemeKey = key;
  applyThemeToDocument(document.documentElement, theme, custom, light);
}

function applyState(next: HostState): void {
  state = next;
  const lang = setCurrentLanguage(activeLang());
  const langChanged = appliedLang !== lang;
  if (langChanged) {
    appliedLang = lang;
    applyDomTranslations(document, lang);
  }
  applyTheme();
  busy = next.agent.running;
  liveCaption = next.voice.live.partial ?? "";
  if (!next.voice.live.active) liveReply = "";
  if (!next.integrations.enabled) {
    // Hide any revealed token as soon as the bridge is disabled.
    integrationTokenReveal = null;
    if (integrationNotice && integrationNotice.tone !== "error") integrationNotice = null;
  }
  if (next.configLoadError && !configWarningShown) {
    configWarningShown = true;
    appendActivity("warn", lx("Ayar dosyası okunamadı; varsayılanlar kullanılıyor."), next.configLoadError);
  }
  configPath.textContent = next.configPath;
  keyStorageNote.textContent = (next.vault.persistent ? t(lang, "settings.vault_note") : lx("Kasa kullanılamıyor: API anahtarları yalnızca oturum belleğinde tutulur."));
  keyStorageNote.title = next.vault.error ?? "";
  renderAll(langChanged);
  if (
    !next.killSwitch.armed &&
    next.killSwitch.lastTriggeredAt !== undefined &&
    next.killSwitch.lastTriggeredAt !== lastKillTs
  ) {
    showKillBanner(next.killSwitch.lastTriggeredAt);
  }
}

function renderAll(forceLang = false): void {
  renderTitlebar();
  renderModes();
  renderSession();
  renderMemoryStrip();
  renderVoiceReplyToggle();
  syncDetailsToggle();
  renderComposer();
  renderRail();
  renderKillBanner();
  renderSettingsTab(forceLang);
  calibration.render();
  renderAuthority(forceLang);
  renderOnboarding(forceLang);
  renderPaletteIfVisible();
}

/* ---------- Agent events ---------- */

function voiceStopReasonLabel(reason: Extract<VoiceEvent, { kind: "stopped" }>["reason"]): string {
  switch (reason) {
    case "no_speech":
      return lx("Konuşma algılanmadı.");
    case "timeout":
      return lx("Zaman aşımı.");
    case "rejected":
      return lx("Konuşma anlaşılamadı.");
    case "wake_word":
      return lx("Uyandırma kelimesi duyulmadı; komut yok sayıldı.");
    case "empty":
      return lx("Komut boş.");
    case "disabled":
      return lx("Ses kapalı.");
    default:
      return lx("Dinleme durduruldu.");
  }
}

function handleVoiceEvent(event: VoiceEvent, at: number): void {
  switch (event.kind) {
    case "listening":
      liveCaption = "";
      liveReply = "";
      appendActivity(
        "info",
        (event.source === "hotkey" ? lx("Dinleniyor…") : (state?.voice.live.available ? lx("Canlı ses başlatıldı.") : lx("Dinleniyor…"))),
        (event.source === "hotkey" ? lxT("Kısayol: {{0}}", [(state?.config.voice.micHotkey ?? "")]) : (state?.voice.live.available ? lx("Mikrofon açık; konuşmaya hazır.") : lx("Mikrofon düğmesi"))),
        at,
      );
      renderComposer();
      return;
    case "stopped":
      liveCaption = "";
      liveReply = "";
      appendActivity("info", lx("Dinleme bitti."), voiceStopReasonLabel(event.reason), at);
      renderComposer();
      return;
    case "transcript":
      liveCaption = "";
      liveReply = "";
      appendActivity(
        "info",
        lx("Sesli komut"),
        `${event.wake ? lx("uyandırma kelimesiyle · ") : ""}${truncate(event.text, 160)}`,
        at,
      );
      renderComposer();
      return;
    case "partial":
      liveCaption = event.text;
      renderComposer();
      return;
    case "reply_partial":
      liveReply = event.text;
      renderComposer();
      return;
    case "reply":
      liveReply = "";
      appendActivity("say", lxT("Skyfall: {{0}}", [truncate(event.text, 200)]), undefined, at);
      renderComposer();
      return;
    case "phase":
      liveCaption = "";
      if (event.phase === "listening" || event.phase === "starting" || event.phase === "off") {
        liveReply = "";
      }
      renderComposer();
      return;
    case "barge_in":
      liveCaption = "";
      liveReply = "";
      appendActivity("info", lx("Söz kesildi."), lx("Skyfall sustu; yeni komut dinleniyor."), at);
      renderComposer();
      return;
    case "speech":
      return;
    case "error":
      appendActivity(
        "warn",
        (event.scope === "stt" ? lx("Ses tanıma hatası") : lx("Seslendirme hatası")),
        `${event.code}: ${event.message}`,
        at,
      );
      return;
  }
}

let lastComposerProviderSig = "";

function renderComposerProviderSelect(activeId: string): void {
  if (!state) return;
  const sig = state.providers
    .map((p) => `${p.id}|${p.name}|${p.model}|${p.local ? 1 : 0}|${p.blockers.length}|${activeId === p.id ? 1 : 0}`)
    .join(";");
  composerProviderSelect.disabled = state.providers.length === 0 || busy;
  if (sig === lastComposerProviderSig && document.activeElement !== composerProviderSelect) {
    composerProviderSelect.value = activeId;
    return;
  }
  if (document.activeElement === composerProviderSelect) return;
  lastComposerProviderSig = sig;
  composerProviderSelect.replaceChildren();
  for (const prov of state.providers) {
    const opt = document.createElement("option");
    opt.value = prov.id;
    const statusMark = prov.blockers.length === 0 ? "●" : "○";
    const modelShort = prov.model ? prov.model.split("/").pop() ?? prov.model : lx("model yok");
    opt.textContent = `${statusMark} ${prov.name} · ${modelShort}`;
    opt.title = `${prov.id} · ${prov.model || lx("model yok")}`;
    composerProviderSelect.append(opt);
  }
  if (activeId) composerProviderSelect.value = activeId;
}

let runStartedAt = 0;
let runTurnCount = 0;
let runStepCount = 0;
let runModelLabel = "";
let runLastActionLabel = "";
let runTelemetryTimer: number | null = null;

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function renderRunTelemetry(): void {
  runTelemetryStrip.hidden = !busy;
  if (!busy) return;
  runTelemetryModel.textContent = runModelLabel;
  const parts: string[] = [];
  if (runTurnCount > 0) parts.push(lxT("Tur {{0}}", [runTurnCount]));
  if (runStepCount > 0) parts.push(lxT("{{0}} adım", [runStepCount]));
  if (runLastActionLabel) parts.push(runLastActionLabel);
  runTelemetryStep.textContent = parts.join(" · ");
  runTelemetryElapsed.textContent = formatElapsed(Date.now() - runStartedAt);
}

function startRunTelemetry(modelLabel: string): void {
  runStartedAt = Date.now();
  runTurnCount = 0;
  runStepCount = 0;
  runModelLabel = modelLabel;
  runLastActionLabel = lx("Başlatılıyor");
  if (runTelemetryTimer === null) {
    runTelemetryTimer = window.setInterval(renderRunTelemetry, 1000);
  }
  renderRunTelemetry();
}

function stopRunTelemetry(): void {
  if (runTelemetryTimer !== null) {
    window.clearInterval(runTelemetryTimer);
    runTelemetryTimer = null;
  }
  runTelemetryStrip.hidden = true;
}

function handleAgentEvent(event: AgentEventView): void {
  switch (event.type) {
    case "run_started":
      busy = true;
      currentRunDry = event.mode === "dry_run" || event.mode === "guide";
      lastCommand = event.task;
      paletteActions = [];
      showComposerError(null);
      startRunTelemetry(`${event.providerId} · ${event.model}`);
      appendActivity(
        "info",
        lxT("Görev başlatıldı · {{0}}", [modeLabel(event.mode)]),
        `${event.providerId} / ${event.model} — ${truncate(event.task, 160)}`,
        event.at,
      );
      renderComposer();
      renderModes();
      renderPaletteIfVisible();
      return;
    case "provider_fallback":
      appendActivity(
        "warn",
        lxT("Sağlayıcı yedeğe geçti · {{0}} → {{1}}", [event.from, event.to]),
        `${event.model ? `${event.model} · ` : ""}${event.reason}`,
        event.at,
      );
      return;
    case "approval_request":
      pendingApproval = { requestId: event.requestId, expiresAt: event.expiresAt };
      approvalAction.textContent = formatAction(event.action);
      approveButton.disabled = false;
      denyButton.disabled = false;
      approvalPanel.hidden = false;
      updateApprovalCountdown();
      appendActivity("approval", lx("Onay bekleniyor."), formatAction(event.action), event.at);
      return;
    case "approval_resolved": {
      if (pendingApproval?.requestId === event.requestId) {
        pendingApproval = null;
        approvalPanel.hidden = true;
      }
      const label = event.approved
        ? lx("Onay verildi.")
        : event.reason === "timeout"
          ? lx("Onay zaman aşımına uğradı; eylem reddedildi.")
          : event.reason === "cancelled"
            ? lx("Onay iptal edildi.")
            : lx("Onay reddedildi.");
      appendActivity(event.approved ? "success" : "warn", label, undefined, event.at);
      return;
    }
    case "finished": {
      busy = false;
      stopRunTelemetry();
      pendingApproval = null;
      approvalPanel.hidden = true;
      const parts = [lxT("{{0}} adım", [event.executed]), lxT("{{0}} tur", [event.turns])];
      if (event.message) parts.push(event.message);
      if (event.error) parts.push(event.error);
      appendActivity(
        event.status === "done" ? "success" : event.status === "aborted" || event.status === "blocked" ? "warn" : "danger",
        lxT("Oturum bitti · {{0}}", [statusLabel(event.status)]),
        parts.join(" · "),
        event.at,
      );
      renderComposer();
      renderModes();
      renderPaletteIfVisible();
      return;
    }
    case "session": {
      const inner = event.event;
      switch (inner.type) {
        case "turn_started":
          runTurnCount = inner.turn;
          runLastActionLabel = lx("Hazırlanıyor");
          renderRunTelemetry();
          appendActivity("info", lxT("Tur {{0}} başladı.", [inner.turn]), undefined, event.at);
          return;
        case "thought":
          runTurnCount = Math.max(runTurnCount, inner.turn);
          runLastActionLabel = lx("Düşünüyor");
          renderRunTelemetry();
          appendActivity("info", lxT("Düşünüyor · tur {{0}}", [inner.turn]), undefined, event.at);
          return;
        case "action": {
          const record = inner.record;
          runStepCount += 1;
          runLastActionLabel = record.action.action;
          renderRunTelemetry();
          const prefix = currentRunDry ? lx("Planlandı (girdi yok)") : lx("Uygulandı");
          const target = record.target
            ? ` → (${Math.round(record.target.x)}, ${Math.round(record.target.y)})`
            : "";
          appendActivity(
            record.decision === "ask" ? "warn" : "action",
            `${prefix} · ${record.action.action}`,
            `${formatAction(record.action)}${target}${record.note ? ` · ${record.note}` : ""}`,
            event.at,
          );
          pushPaletteAction(
            record.action.action,
            paletteActionTitle(record.action.action),
            formatAction(record.action),
          );
          return;
        }
        case "say":
          appendActivity("say", lxT("Skyfall: {{0}}", [inner.text]), undefined, event.at);
          pushPaletteAction("say", lx("Skyfall konuşur"), truncate(inner.text, 180));
          return;
        case "blocked":
          appendActivity(
            "danger",
            lxT("Engellendi · {{0}}", [blockedReasonLabel(inner.reason)]),
            formatAction(inner.action),
            event.at,
          );
          return;
        case "done":
          appendActivity("success", lx("Tamamlandı."), inner.message, event.at);
          pushPaletteAction("done", lx("Görev tamamlandı"), (inner.message ?? lx("Tamamlandı")));
          return;
        case "notice":
          appendActivity("info", lx("Bilgi"), inner.message, event.at);
          return;
        case "error":
          appendActivity("danger", lx("Hata"), inner.message, event.at);
          return;
        case "approval_required":
          return;
      }
      return;
    }
    case "voice":
      handleVoiceEvent(event.event, event.at);
      return;
  }
}

/* ---------- Settings: descriptors ---------- */

interface SelectOption {
  value: string;
  label: string;
}

interface FieldDef {
  label: string;
  help?: string;
  type: "toggle" | "number" | "text" | "select" | "lines" | "readonly";
  get: () => unknown;
  patch: (value: unknown) => unknown;
  options?: SelectOption[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  locked?: boolean;
  placeholder?: string;
  level?: ConfigLevel;
}

function currentConfigLevel(): ConfigLevel {
  const value = state?.config.general.configLevel;
  return isConfigLevel(value) ? value : "basic";
}

// Search builds every tab with all levels visible so a Basic user can still
// find an Expert setting; normal tab rendering honors the active level.
function effectiveSettingsLevel(): ConfigLevel {
  return settingsBuildAllLevels ? "expert" : currentConfigLevel();
}

function fieldLevel(def: FieldDef): ConfigLevel {
  return def.level ?? "basic";
}

function readPath(config: SkyfallConfig, path: string): unknown {
  let current: unknown = config;
  for (const key of path.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function buildPatch(path: string, value: unknown): Record<string, unknown> {
  const keys = path.split(".");
  const root: Record<string, unknown> = {};
  let current = root;
  keys.forEach((key, index) => {
    if (index === keys.length - 1) {
      current[key] = value;
    } else {
      const next: Record<string, unknown> = {};
      current[key] = next;
      current = next;
    }
  });
  return root;
}

function fToggle(
  label: string,
  path: string,
  opts: { help?: string; locked?: boolean; level?: ConfigLevel } = {},
): FieldDef {
  const lang = activeLang();
  return {
    label: trPhrase(lang, label),
    type: "toggle",
    ...(opts.help ? { help: trPhrase(lang, opts.help) } : {}),
    ...(opts.locked ? { locked: true } : {}),
    ...(opts.level ? { level: opts.level } : {}),
    get: () => (state ? readPath(state.config, path) === true : false),
    patch: (value) => buildPatch(path, value),
  };
}

function fNumber(
  label: string,
  path: string,
  opts: {
    help?: string;
    min?: number;
    max?: number;
    step?: number;
    unit?: string;
    level?: ConfigLevel;
  },
): FieldDef {
  const lang = activeLang();
  return {
    label: trPhrase(lang, label),
    type: "number",
    ...opts,
    ...(opts.help ? { help: trPhrase(lang, opts.help) } : {}),
    get: () => {
      const value = state ? readPath(state.config, path) : undefined;
      return typeof value === "number" ? value : 0;
    },
    patch: (value) => buildPatch(path, value),
  };
}

function fText(
  label: string,
  path: string,
  opts: { help?: string; placeholder?: string; level?: ConfigLevel } = {},
): FieldDef {
  const lang = activeLang();
  return {
    label: trPhrase(lang, label),
    type: "text",
    ...opts,
    ...(opts.help ? { help: trPhrase(lang, opts.help) } : {}),
    get: () => {
      const value = state ? readPath(state.config, path) : undefined;
      return typeof value === "string" ? value : "";
    },
    patch: (value) => buildPatch(path, value),
  };
}

function fSelect(
  label: string,
  path: string,
  options: SelectOption[],
  opts: { help?: string; level?: ConfigLevel } = {},
): FieldDef {
  const lang = activeLang();
  return {
    label: trPhrase(lang, label),
    type: "select",
    options: options.map((opt) => ({ value: opt.value, label: trPhrase(lang, opt.label) })),
    ...opts,
    ...(opts.help ? { help: trPhrase(lang, opts.help) } : {}),
    get: () => {
      const value = state ? readPath(state.config, path) : undefined;
      return typeof value === "string" ? value : "";
    },
    patch: (value) => buildPatch(path, value),
  };
}

function fLines(
  label: string,
  path: string,
  opts: { help?: string; placeholder?: string; level?: ConfigLevel } = {},
): FieldDef {
  const lang = activeLang();
  return {
    label: trPhrase(lang, label),
    type: "lines",
    ...opts,
    ...(opts.help ? { help: trPhrase(lang, opts.help) } : {}),
    get: () => {
      const value = state ? readPath(state.config, path) : undefined;
      return Array.isArray(value) ? value.map(String) : [];
    },
    patch: (value) => buildPatch(path, value),
  };
}

function fInfo(label: string, value: string): FieldDef {
  const lang = activeLang();
  return { label: trPhrase(lang, label), type: "readonly", get: () => trPhrase(lang, value), patch: () => ({}) };
}

function renderFieldDef(def: FieldDef): HTMLElement {
  if (def.type === "readonly") {
    const row = h("div", "field field-wide field-readonly");
    const info = h("div", "field-info");
    info.append(h("span", "field-label", def.label));
    row.append(info, h("span", "readonly-value", String(def.get() ?? "")));
    return row;
  }
  const wide = def.type === "lines";
  const row = h("div", wide ? "field field-wide" : "field");
  const level = fieldLevel(def);
  row.dataset.level = level;
  const info = h("div", "field-info");
  const id = `f-${++fieldSeq}`;
  const labelEl = h("label", "field-label", def.label);
  labelEl.htmlFor = id;
  if (level !== "basic") {
    const labelRow = h("span", "field-label-row");
    labelRow.append(labelEl, h("span", "field-level-tag", t(activeLang(), `level.${level}`)));
    info.append(labelRow);
  } else {
    info.append(labelEl);
  }
  if (def.help) info.append(h("span", "field-help", def.help));

  if (def.type === "lines") {
    const area = h("textarea", "inp");
    area.id = id;
    area.rows = 4;
    area.spellcheck = false;
    area.placeholder = def.placeholder ?? "";
    const current = def.get();
    area.value = Array.isArray(current) ? current.join("\n") : "";
    area.addEventListener("change", () => {
      const list = area.value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      void savePatch(def.patch(list));
    });
    row.append(info, area);
    return row;
  }

  const control = h("div", "field-control");
  if (def.type === "toggle") {
    const wrap = h("label", "switch");
    const input = h("input");
    input.type = "checkbox";
    input.id = id;
    input.checked = def.get() === true;
    input.disabled = def.locked === true;
    input.addEventListener("change", () => {
      void savePatch(def.patch(input.checked));
    });
    wrap.append(input, h("span", "track"));
    control.append(wrap);
  } else if (def.type === "select") {
    const select = h("select", "inp inp-select");
    select.id = id;
    for (const option of def.options ?? []) {
      const opt = h("option");
      opt.value = option.value;
      opt.textContent = option.label;
      select.append(opt);
    }
    const current = def.get();
    select.value = typeof current === "string" ? current : "";
    select.addEventListener("change", () => {
      void savePatch(def.patch(select.value));
    });
    control.append(select);
  } else if (def.type === "number") {
    const input = h("input", "inp inp-num");
    input.type = "number";
    input.id = id;
    input.step = String(def.step ?? 1);
    if (def.min !== undefined) input.min = String(def.min);
    if (def.max !== undefined) input.max = String(def.max);
    const current = def.get();
    input.value = typeof current === "number" ? String(current) : "";
    input.addEventListener("change", () => {
      const raw = input.value.trim();
      const parsed = Number(raw);
      if (!raw || !Number.isFinite(parsed)) {
        setSaveStatus(lx("Geçerli bir sayı girin."), "error");
        renderSettingsTab(true);
        return;
      }
      void savePatch(def.patch(parsed));
    });
    control.append(input);
    if (def.unit) control.append(h("span", "inp-unit", def.unit));
  } else if (def.type === "text") {
    const input = h("input", "inp inp-text");
    input.type = "text";
    input.id = id;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = def.placeholder ?? "";
    const current = def.get();
    input.value = typeof current === "string" ? current : "";
    input.addEventListener("change", () => {
      void savePatch(def.patch(input.value.trim()));
    });
    control.append(input);
  }
  row.append(info, control);
  return row;
}

function addIntro(panel: HTMLElement, text: string, level: ConfigLevel = "basic"): void {
  if (!levelAtLeast(effectiveSettingsLevel(), level)) return;
  panel.append(h("p", "tab-intro", trPhrase(activeLang(), text)));
}

function addNote(panel: HTMLElement, text: string, level: ConfigLevel = "basic"): void {
  if (!levelAtLeast(effectiveSettingsLevel(), level)) return;
  panel.append(h("p", "tab-note", trPhrase(activeLang(), text)));
}

function addGroup(
  panel: HTMLElement,
  title: string,
  fields: FieldDef[],
  opts: { level?: ConfigLevel } = {},
): void {
  const active = effectiveSettingsLevel();
  if (opts.level && !levelAtLeast(active, opts.level)) return;
  const visible = fields.filter((field) => levelAtLeast(active, fieldLevel(field)));
  if (visible.length === 0) return;
  const localizedTitle = trPhrase(activeLang(), title);
  const group = h("section", "settings-group");
  group.dataset.groupTitle = localizedTitle;
  group.append(h("div", "settings-group-title", localizedTitle));
  for (const field of visible) group.append(renderFieldDef(field));
  panel.append(group);
}

function setSaveStatus(text: string, tone: "ok" | "error" | null): void {
  saveStatus.textContent = text;
  saveStatus.className = tone === "ok" ? "ok" : tone === "error" ? "error" : "muted";
}

async function savePatch(patch: unknown): Promise<void> {
  if (!state) return;
  setSaveStatus(lx("Kaydediliyor…"), null);
  try {
    const result = await skyfall.updateConfig(patch);
    if (!result.ok) {
      const msg = result.errors[0] ?? lx("Kayıt başarısız.");
      setSaveStatus(msg, "error");
      if (settingsDrawer.hidden) {
        showComposerError(msg);
        appendActivity("danger", lx("Ayar kaydedilemedi"), msg);
      }
      renderSettingsTab(true);
      return;
    }
    applyState(result.state);
    setSaveStatus(lx("Kaydedildi."), "ok");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    setSaveStatus(msg, "error");
    if (settingsDrawer.hidden) {
      showComposerError(msg);
      appendActivity("danger", lx("Ayar kaydedilemedi"), msg);
    }
  }
}

/* ---------- Settings: drawer ---------- */

function isEditingSettings(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  if (!active.closest("#settings-panel")) return false;
  // The theme image picker is a hidden file input that keeps focus after the
  // native dialog closes; it is not text editing and must not block the
  // re-render that shows the new thumbnail and enables "Remove image".
  if (active instanceof HTMLInputElement && active.type === "file") return false;
  const tag = active.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function clearIntegrationView(): void {
  integrationTokenReveal = null;
  integrationNotice = null;
  voiceNotice = null;
  geminiKeyNotice = null;
}

function openSettings(tab?: string): void {
  if (tab) activeTab = tab;
  if (calibration.isOpen() && !calibration.isBusy()) calibration.close();
  if (!authorityBackdrop.hidden) closeAuthority();
  closeStatusSheet();
  closePalette();
  if (settingsDrawer.hidden) {
    clearIntegrationView();
    configTransferNotice = null;
  }
  settingsBackdrop.hidden = false;
  settingsDrawer.hidden = false;
  configPath.textContent = state?.configPath ?? "";
  setSaveStatus(t(activeLang(), "settings.save_status"), null);
  syncConfigUxControls();
  renderSettingsTab(true, true);
}

function closeSettings(): void {
  settingsDrawer.hidden = true;
  settingsBackdrop.hidden = true;
  clearIntegrationView();
  clearSettingsSearch();
  configTransferNotice = null;
}

/* ---------- Pointer & Full-Capability Calibration ---------- */

const calibration = createCalibrationController({
  skyfall,
  getState: () => state,
  applyState,
  setSaveStatus,
  closeOtherOverlays: () => {
    if (!authorityBackdrop.hidden) closeAuthority();
    if (!settingsDrawer.hidden) closeSettings();
    closeStatusSheet();
    closePalette();
  },
});

function calibrationSummaryLabel(): string {
  return calibration.summaryLabel();
}

function appendCalibrationControls(panel: HTMLElement): void {
  const group = h("section", "settings-group");
  group.dataset.groupTitle = lx("TAM KALİBRASYON");
  group.append(h("div", "settings-group-title", lx("TAM KALİBRASYON")));
  const row = h("div", "field");
  const info = h("div", "field-info");
  info.append(
    h("span", "field-label", lx("14 Alanlı rastgele doğrulama ve koordinat düzeltmesi")),
    h(
      "span",
      "field-help",
      lxT("{{0}} Eski kalibrasyonu temizler, rastgele tohumla yeni koordinat düzeltmesi çıkarır ve fare, sürükleme, klavye, pencere, dosya, UIA, görsel/OCR, ses ve güvenlik dahil 80+ testi canlı çalıştırır.", [calibrationSummaryLabel()]),
    ),
  );
  const control = h("div", "field-control calibration-settings-actions");
  const open = h("button", "btn btn-sm", lx("Tam kalibrasyonu aç"));
  open.type = "button";
  open.addEventListener("click", () => calibration.open());
  const reset = h("button", "btn btn-ghost btn-sm", lx("Sıfırla"));
  reset.type = "button";
  reset.disabled = !calibration.hasSavedCorrection();
  reset.addEventListener("click", () => {
    void calibration.reset();
  });
  control.append(open, reset);
  row.append(info, control);
  group.append(row);
  panel.append(group);
}

/* ---------- Authority center (Tüm yetkiler) ---------- */

type AuthorityDecision = "allow" | "ask" | "deny";
type AuthorityTone = "mint" | "amber" | "danger" | "muted" | "info";

const AUTHORITY_DECISION_LABELS: Record<AuthorityDecision, string> = {
  allow: "İzin ver",
  ask: "Onay iste",
  deny: "Engelle",
};

const AUTHORITY_KIND_LABELS: Record<ActionKind, string> = {
  look: "Ekranı ve hedefleri oku",
  zoom: "Bölgeye yakınlaştır (zoom)",
  move: "İşaretçiyi taşı",
  click: "Sol tıkla",
  double_click: "Çift tıkla",
  triple_click: "Üçlü tıkla",
  right_click: "Sağ tıkla",
  middle_click: "Orta tıkla",
  mouse_down: "Fare tuşunu basılı tut",
  mouse_up: "Fare tuşunu bırak",
  drag: "Sürükle",
  stroke: "Serbest çizim (stroke)",
  scroll: "Kaydır",
  type: "Metin yaz",
  press: "Tuşa bas",
  key_down: "Klavye tuşunu basılı tut",
  key_up: "Klavye tuşunu bırak",
  hotkey: "Kısayol tuşla",
  wait: "Bekle",
  wait_for: "Değişim / pencere bekle",
  focus_window: "Pencereyi öne getir",
  window: "Pencereyi yönet",
  launch_app: "Uygulama başlat",
  open: "Bağlantı / uygulama aç",
  clipboard_read: "Panoyu oku",
  clipboard_write: "Panoya yaz",
  invoke: "Arayüz öğesini çalıştır",
  set_value: "Arayüz öğesine değer yaz",
  uia_action: "Arayüz öğesi eylemi (toggle/select/expand)",
  list_windows: "Pencereleri listele",
  run_shell: "Kabuk komutu çalıştır (PowerShell)",
  list_dir: "Klasör içeriğini listele",
  read_file: "Dosya oku (salt okunur)",
  write_file: "Dosya yaz / ekle",
  file_ops: "Dosya işlemleri (mkdir/copy/move/recycle)",
  search_files: "Dosya ara",
  system_info: "Sistem bilgisini oku",
  volume: "Sistem sesini ayarla",
  say: "Sesli yanıt oluştur",
  done: "Görevi bitir",
};

const AUTHORITY_RULE_GROUPS: Array<{ title: string; kinds: ActionKind[] }> = [
  {
    title: "FARE VE İŞARETÇİ",
    kinds: ["move", "click", "double_click", "triple_click", "right_click", "middle_click", "mouse_down", "mouse_up", "drag", "stroke", "scroll"],
  },
  { title: "KLAVYE", kinds: ["type", "press", "key_down", "key_up", "hotkey"] },
  {
    title: "UYGULAMALAR, PENCERELER, PANO VE ARAYÜZ",
    kinds: [
      "launch_app",
      "open",
      "focus_window",
      "window",
      "list_windows",
      "clipboard_read",
      "clipboard_write",
      "invoke",
      "set_value",
      "uia_action",
    ],
  },
  { title: "EKRAN", kinds: ["look", "zoom"] },
  { title: "DİĞER EYLEMLER", kinds: ["wait", "wait_for", "say", "done"] },
  { title: "SİSTEM VE DOSYA", kinds: ["system_info", "volume", "run_shell", "list_dir", "read_file", "write_file", "file_ops", "search_files"] },
];

const AUTHORITY_DUCK_REASONS: Record<HostState["voice"]["duck"]["reason"], string> = {
  off: "kapalı",
  speaking: "Skyfall konuşuyor",
  listening: "mikrofon dinliyor / görev sürüyor",
  pc_audio: "PC sesi algılandı",
  restoring: "önceki ses düzeyine dönülüyor",
  idle: "beklemede",
};

function authorityEffectiveRule(kind: ActionKind): AuthorityDecision {
  const override = state?.config.safety.rules[kind];
  if (override === "allow" || override === "ask" || override === "deny") return override;
  return DEFAULT_RULES[kind];
}

function authorityRuleHelp(kind: ActionKind): string {
  const trBase = lxT("Varsayılan: {{0}}", [lx(AUTHORITY_DECISION_LABELS[DEFAULT_RULES[kind]])]);
  if (kind === "hotkey") return lxT("{{0}} · Yıkıcı kısayollar her zaman onay ister; şifre alanında her zaman engellenir.", [trBase]);
  if (kind === "window") return lxT("{{0}} · Pencere kapatma her zaman onay ister.", [trBase]);
  if (
    kind === "type" ||
    kind === "press" ||
    kind === "set_value" ||
    kind === "clipboard_read" ||
    kind === "clipboard_write"
  ) {
    return lxT("{{0}} · Şifre alanı odaktayken her zaman engellenir.", [trBase]);
  }
  return trBase;
}

function authorityGroup(title: string, note: string | null, rows: HTMLElement[]): HTMLElement {
  const group = h("section", "authority-group");
  const head = h("div", "authority-group-head");
  head.append(h("h4", "authority-group-title", title));
  if (note) head.append(h("p", "authority-group-note", note));
  group.append(head, ...rows);
  return group;
}

function authorityStatusBadge(text: string, tone: AuthorityTone, detail?: string): HTMLElement {
  const wrap = h("div", "authority-state");
  wrap.append(badge(text, tone));
  if (detail) wrap.append(h("span", "authority-state-text", detail));
  return wrap;
}

function authorityInfoRow(
  label: string,
  help: string,
  status: string | HTMLElement,
): HTMLElement {
  const row = h("div", "authority-row");
  const info = h("div", "authority-row-info");
  info.append(h("span", "authority-row-label", label), h("span", "authority-row-help", help));
  const control = h("div", "authority-row-control");
  if (typeof status === "string") {
    const stateWrap = h("div", "authority-state");
    stateWrap.append(h("span", "authority-state-text", status));
    control.append(stateWrap);
  } else {
    control.append(status);
  }
  row.append(info, control);
  return row;
}

function authoritySwitchButton(
  label: string,
  checked: boolean,
  ariaLabel: string,
  title: string,
  onToggle: (next: boolean) => void,
  disabled = false,
  key?: string,
): HTMLButtonElement {
  const button = h("button", "authority-switch", label);
  button.type = "button";
  button.setAttribute("role", "switch");
  button.setAttribute("aria-checked", String(checked));
  button.setAttribute("aria-label", ariaLabel);
  button.title = title;
  button.disabled = disabled;
  if (key) button.dataset.authorityKey = key;
  button.addEventListener("click", () => {
    if (!disabled) onToggle(!checked);
  });
  return button;
}

function authorityToggleRow(
  label: string,
  help: string,
  checked: boolean,
  key: string,
  onToggle: (next: boolean) => void,
): HTMLElement {
  const row = h("div", "authority-row");
  const info = h("div", "authority-row-info");
  info.append(h("span", "authority-row-label", label), h("span", "authority-row-help", help));
  const control = h("div", "authority-row-control authority-switches");
  control.append(
    authoritySwitchButton(
      (checked ? lx("Açık") : lx("Kapalı")),
      checked,
      label,
      `${label}: ${checked ? lx("açık") : lx("kapalı")}`,
      onToggle,
      false,
      key,
    ),
  );
  row.append(info, control);
  return row;
}

function authorityRuleRow(kind: ActionKind): HTMLElement {
  const lang = activeLang();
  const label = t(lang, `action.${kind}`);
  const row = h("div", "authority-row");
  const info = h("div", "authority-row-info");
  info.append(h("span", "authority-row-label", label), h("span", "authority-row-help", authorityRuleHelp(kind)));
  const seg = h("div", "authority-seg");
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", `${label}`);
  const current = authorityEffectiveRule(kind);
  for (const decision of ["allow", "ask", "deny"] as const) {
    const decLabel = t(lang, `authority.decision.${decision}`);
    const button = h("button", "authority-choice", decLabel);
    button.type = "button";
    button.dataset.decision = decision;
    button.dataset.authorityKey = `rule:${kind}:${decision}`;
    button.setAttribute("aria-pressed", String(current === decision));
    button.setAttribute("aria-label", `${label}: ${decLabel}`);
    button.addEventListener("click", () => {
      if (authorityEffectiveRule(kind) === decision) return;
      void applyAuthorityPatch(
        buildPatch(`safety.rules.${kind}`, decision),
        `${label}: ${decLabel}`,
      );
    });
    seg.append(button);
  }
  row.append(info, seg);
  return row;
}

function authorityProviderRow(s: HostState, provider: HostState["providers"][number]): HTMLElement {
  const row = h("div", "authority-row authority-provider-row");
  const info = h("div", "authority-row-info");
  info.append(
    h(
      "span",
      "authority-row-label",
      `${provider.name} (${provider.id})${provider.active ? lx(" · etkin") : ""}`,
    ),
  );
  const frameConsent = s.config.providers.profiles[provider.id]?.consentToSendFrames === true;
  const blocker = provider.blockers[0]?.message;
  const helpText = provider.local
    ? !provider.vision
      ? lx("Yerel uç nokta; bu profil görüntü kabul etmiyor.")
      : provider.framesAllowed
        ? lx("Yerel uç nokta; ekran kareleri bu sağlayıcıya gönderilebilir.")
        : lx("Yerel uç nokta; ekran kareleri için kare izni gerekir.")
    : blocker
      ? blocker
      : provider.framesAllowed
        ? lx("Metin isteği ve ekran kareleri bu sağlayıcıya gönderilebilir.")
        : lx("Metin izni açık; ekran kareleri için kare izni ve bulut paylaşımı da gerekir.");
  info.append(h("span", "authority-row-help", helpText));
  const control = h("div", "authority-row-control authority-switches");
  if (provider.local) {
    control.append(
      badge(lx("YEREL"), "mint"),
      authoritySwitchButton(
        lx("Kare"),
        frameConsent,
        lxT("{{0}} kare izni", [provider.name]),
        (provider.vision ? lxT("{{0}} ekran karesi izni: {{1}}", [provider.name, (frameConsent ? lx("açık") : lx("kapalı"))]) : lxT("{{0}} görüntü kabul etmiyor", [provider.name])),
        (next) => {
          void applyAuthorityPatch(
            { providers: { profiles: { [provider.id]: { consentToSendFrames: next } } } },
            lxT("{{0}}: ekran karesi izni {{1}}.", [provider.name, (next ? lx("açıldı") : lx("kapatıldı"))]),
          );
        },
        !provider.vision,
        `provider:${provider.id}:frames`,
      ),
    );
  } else {
    const textConsent = s.config.privacy.providerConsent[provider.id] === true;
    control.append(
      authoritySwitchButton(
        lx("Metin"),
        textConsent,
        lxT("{{0}} metin izni", [provider.name]),
        lxT("{{0}} metin izni: {{1}}", [provider.name, (textConsent ? lx("açık") : lx("kapalı"))]),
        (next) => {
          void applyAuthorityPatch(
            { privacy: { providerConsent: { [provider.id]: next } } },
            lxT("{{0}}: metin izni {{1}}.", [provider.name, (next ? lx("açıldı") : lx("kapatıldı"))]),
          );
        },
        false,
        `provider:${provider.id}:text`,
      ),
      authoritySwitchButton(
        lx("Kare"),
        frameConsent,
        lxT("{{0}} kare izni", [provider.name]),
        (provider.vision ? lxT("{{0}} ekran karesi izni: {{1}}", [provider.name, (frameConsent ? lx("açık") : lx("kapalı"))]) : lxT("{{0}} görüntü kabul etmiyor", [provider.name])),
        (next) => {
          void applyAuthorityPatch(
            { providers: { profiles: { [provider.id]: { consentToSendFrames: next } } } },
            lxT("{{0}}: ekran karesi izni {{1}}.", [provider.name, (next ? lx("açıldı") : lx("kapatıldı"))]),
          );
        },
        !provider.vision,
        `provider:${provider.id}:frames`,
      ),
    );
  }
  row.append(info, control);
  return row;
}

function authorityHelperStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  if (!s.helper.running) {
    return {
      text: lx("KAPALI"),
      tone: "danger",
      detail: (s.helper.lastError ?? lx("Yerel yardımcı çalışmıyor; gerçek tıklama ve tuş girdisi yok.")),
    };
  }
  if (s.helper.dryRun === true) {
    return {
      text: lx("DRY-RUN"),
      tone: "amber",
      detail: lx("Yardımcı gerçek girdi uygulamıyor; yalnızca plan ve yerel algı çalışır."),
    };
  }
  if (s.helper.armed === false) {
    return {
      text: lx("DEVRE DIŞI"),
      tone: "amber",
      detail: lx("Acil durdurma sonrası yardımcı yeniden etkinleştirilmedi; girdi uygulanmaz."),
    };
  }
  return {
    text: lx("ETKİN"),
    tone: "mint",
    detail: lxT("Yerel yardımcı çalışıyor{{0}}.", [(s.helper.version ? lxT(" · sürüm {{0}}", [s.helper.version]) : "")]),
  };
}

function authorityPerceptionStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  const p = s.perception;
  if (p.captureError) return { text: lx("HATA"), tone: "danger", detail: p.captureError };
  if (p.active) {
    return {
      text: lx("AKTİF"),
      tone: "mint",
      detail: lxT("{{0}}/{{1}} FPS · {{2}} kare · {{3}} hedef · yerel, buluta gönderilmez", [Math.round(p.achievedFps), Math.round(p.targetFps), p.frames, p.targets]),
    };
  }
  return { text: lx("PASİF"), tone: "muted", detail: lx("Ekran algısı etkin değil.") };
}

function authorityDuckStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  const d = s.voice.duck;
  const percent = Math.round(d.volume * 100);
  const reason = lx(AUTHORITY_DUCK_REASONS[d.reason] ?? d.reason);
  if (!d.available) {
    return {
      text: lx("KULLANILAMIYOR"),
      tone: "muted",
      detail: (d.error ?? lx("Yerel yardımcı sistem sesi denetimini sunmuyor.")),
    };
  }
  if (!d.enabled) {
    return { text: lx("KAPALI"), tone: "muted", detail: lx("Kısma kapalı; PC sesi izlenmiyor.") };
  }
  if (d.ducked) {
    return {
      text: lx("KISILDI"),
      tone: "info",
      detail: lxT("PC sesi %{{0}}{{1}} · neden: {{2}}. Skyfall sesi asla açmaz; elle değiştirirseniz ona uyar.", [percent, (d.muted ? lx(" (sistem sessiz)") : ""), reason]),
    };
  }
  if (d.active) {
    return { text: lx("İZLENİYOR"), tone: "mint", detail: lxT("PC sesi %{{0}} · neden: {{1}}.", [percent, reason]) };
  }
  return { text: lx("BEKLEMEDE"), tone: "muted", detail: lxT("PC sesi %{{0}} · neden: {{1}}.", [percent, reason]) };
}

function authorityMicStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  const v = s.voice;
  const hotkey = `${v.hotkey} · ${v.hotkeyRegistered ? lx("kısayol kayıtlı") : lxT("kısayol kayıtlı değil{{0}}", [(v.hotkeyError ? ` (${v.hotkeyError})` : "")])}`;
  const micHotkey = `${v.micHotkey} · ${v.micHotkeyRegistered ? lx("kısayol kayıtlı") : lxT("kısayol kayıtlı değil{{0}}", [(v.micHotkeyError ? ` (${v.micHotkeyError})` : "")])}`;
  const shortcuts = `${hotkey} · ${micHotkey}`;
  if (!v.enabled) {
    return { text: lx("KAPALI"), tone: "muted", detail: lxT("Ses özelliği kapalı · {{0}}", [shortcuts]) };
  }
  if (v.live.active) {
    return {
      text: lx("CANLI"),
      tone: v.live.muted ? "amber" : "mint",
      detail: lxT("Canlı oturum{{0}} · {{1}}", [(v.live.muted ? lx(" · mikrofon sessize alındı") : ""), shortcuts]),
    };
  }
  if (v.listening) return { text: lx("DİNLİYOR"), tone: "info", detail: lxT("Mikrofon açık · {{0}}", [shortcuts]) };
  if (v.speaking) return { text: lx("KONUŞUYOR"), tone: "info", detail: lxT("Yanıt seslendiriliyor · {{0}}", [shortcuts]) };
  return { text: lx("HAZIR"), tone: "muted", detail: lxT("Mikrofon kapalı; kısayol veya düğmeyle açılır · {{0}}", [shortcuts]) };
}

function authorityGeminiStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  const g = s.voice.gemini;
  const permitted = g.permitted;
  const key = g.keyConfigured ? lx("anahtar hazır") : lx("anahtar yok");
  if (!permitted) {
    return {
      text: lx("İZİNSİZ"),
      tone: "muted",
      detail: lxT("{{0}} · {{1}} · bulut ses paylaşımı veya Google/Gemini ses izni kapalı.", [g.model, key]),
    };
  }
  if (!g.keyConfigured) {
    return {
      text: lx("İZİNLİ"),
      tone: "amber",
      detail: lxT("{{0}} · izin açık ama {{1}}; Ayarlar → Ses bölümünden ekleyin.", [g.model, key]),
    };
  }
  return {
    text: (g.active ? lx("ETKİN") : lx("HAZIR")),
    tone: "mint",
    detail: `${g.model} · ${key}${g.error ? ` · ${g.error}` : ""}`,
  };
}

function authorityIntegrationStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  const info = s.integrations;
  const where = `${info.host}:${info.port}`;
  const parts = [
    lxT("MCP {{0}}", [(info.mcpEnabled ? lx("açık") : lx("kapalı"))]),
    lxT("CLI {{0}}", [(info.cliEnabled ? lx("açık") : lx("kapalı"))]),
    lxT("token {{0}}", [(info.tokenAvailable ? lx("hazır") : lx("yok"))]),
  ];
  if (info.error) {
    return { text: lx("HATA"), tone: "danger", detail: `${info.error} · ${where} · ${parts.join(" · ")}` };
  }
  if (info.running) {
    return { text: lx("ÇALIŞIYOR"), tone: "mint", detail: `${where} · ${parts.join(" · ")}` };
  }
  if (info.mcpEnabled || info.cliEnabled) {
    return { text: lx("BAŞLATILIYOR"), tone: "amber", detail: `${where} · ${parts.join(" · ")}` };
  }
  return { text: lx("KAPALI"), tone: "muted", detail: lx("Yerel köprü kapalı; dış erişim yok.") };
}

function authoritySummaryBadges(s: HostState): HTMLSpanElement[] {
  const mode = s.config.agent.mode;
  const modeTone: AuthorityTone =
    mode === "live" ? "mint" : mode === "drive" || mode === "background" ? "info" : "muted";
  const helper = authorityHelperStatus(s);
  const helperTone: AuthorityTone = !s.helper.running
    ? "danger"
    : s.helper.dryRun === true
      ? "amber"
      : s.helper.armed === false
        ? "amber"
        : "mint";
  const helperLabel = !s.helper.running
    ? lx("Yardımcı: kapalı")
    : s.helper.dryRun === true
      ? lx("Yardımcı: dry-run")
      : s.helper.armed === false
        ? lx("Yardımcı: devre dışı")
        : lx("Yardımcı: etkin");
  const badges: HTMLSpanElement[] = [
    badge(lxT("Mod: {{0}}", [modeLabel(mode)]), modeTone),
    badge(helperLabel, helperTone),
    badge(
      (s.killSwitch.armed ? lx("Acil durdurma: etkin") : lx("Acil durdurma: devrede")),
      s.killSwitch.armed ? "mint" : "danger",
    ),
  ];
  if (s.agent.running) badges.push(badge(lx("Görev sürüyor"), "info"));
  const anyFrames = s.providers.some((provider) => provider.framesAllowed);
  if (s.config.privacy.localOnly) {
    badges.push(badge(lx("Yalnızca yerel mod"), "mint"));
  } else if (anyFrames || s.voice.gemini.permitted) {
    badges.push(badge(lx("Bulut paylaşımı açık"), "amber"));
  } else {
    badges.push(badge(lx("Bulut paylaşımı kapalı"), "muted"));
  }
  return badges;
}

function authoritySignatureOf(s: HostState): string {
  const d = s.voice.duck;
  return JSON.stringify({
    cfg: [
      s.config.agent.mode,
      s.config.mouse,
      s.config.voice.enabled,
      s.config.voice.duck,
      s.config.voice.hotkey,
      s.config.voice.micHotkey,
      s.config.voice.liveMode,
      s.config.privacy.localOnly,
      s.config.privacy.shareFramesWithCloud,
      s.config.privacy.shareAudioWithCloud,
      s.config.privacy.providerConsent,
      s.config.privacy.storeTypedText,
      s.config.privacy.storeScreenshots,
      s.config.safety.rules,
      s.config.safety.killSwitch,
      s.config.memory.enabled,
      s.config.integrations,
    ],
    helper: [s.helper.running, s.helper.dryRun, s.helper.armed, s.helper.version, s.helper.lastError],
    kill: [s.killSwitch.armed, s.killSwitch.lastTriggeredAt],
    agent: s.agent.running,
    voice: [
      s.voice.enabled,
      s.voice.listening,
      s.voice.speaking,
      s.voice.live.active,
      s.voice.live.muted,
      s.voice.live.phase,
      s.voice.hotkeyRegistered,
      s.voice.hotkeyError,
      s.voice.micHotkeyRegistered,
      s.voice.micHotkeyError,
      s.voice.gemini.permitted,
      s.voice.gemini.keyConfigured,
      s.voice.gemini.model,
      s.voice.gemini.active,
      s.voice.gemini.error,
    ],
    duck: [
      d.enabled,
      d.available,
      d.active,
      d.ducked,
      d.pcAudio,
      d.muted,
      Math.round(d.volume * 100),
      d.reason,
      d.error,
    ],
    perception: [
      s.perception.active,
      s.perception.frames,
      Math.round(s.perception.achievedFps),
      Math.round(s.perception.targetFps),
      s.perception.targets,
      s.perception.captureError,
    ],
    integrations: [
      s.integrations.running,
      s.integrations.error,
      s.integrations.port,
      s.integrations.host,
      s.integrations.tokenAvailable,
      s.integrations.mcpEnabled,
      s.integrations.cliEnabled,
    ],
    providers: s.providers.map((provider) => [
      provider.id,
      provider.name,
      provider.local,
      provider.vision,
      provider.active,
      provider.framesAllowed,
      provider.blockers.map((item) => item.message),
      s.config.providers.profiles[provider.id]?.consentToSendFrames === true,
      s.config.privacy.providerConsent[provider.id] === true,
    ]),
    memory: [
      s.memory.enabled,
      s.memory.persistent,
      s.memory.facts.length,
      s.memory.preferences.length,
      s.memory.error,
    ],
    vault: [s.vault.persistent, s.vault.error],
    notice: authorityNotice,
  });
}

async function applyAuthorityPatch(patch: unknown, okText: string): Promise<void> {
  if (!state) return;
  authorityNotice = null;
  const result = await skyfall.updateConfig(patch);
  if (!result.ok) {
    authorityNotice = { text: (result.errors[0] ?? lx("Yetki güncellenemedi.")), tone: "error" };
    renderAuthority(true);
    return;
  }
  authorityNotice = { text: okText, tone: "ok" };
  applyState(result.state);
  renderAuthority(true);
}

function renderAuthority(force = false): void {
  if (authorityBackdrop.hidden) {
    authoritySignatureCache = "";
    return;
  }
  const s = state;
  if (!s) {
    authoritySummary.replaceChildren();
    authorityNoticeBox.hidden = true;
    authorityBody.replaceChildren(h("p", "authority-group-note", lx("Durum yükleniyor…")));
    authoritySignatureCache = "";
    return;
  }
  const signature = authoritySignatureOf(s);
  if (!force && signature === authoritySignatureCache) return;
  authoritySignatureCache = signature;

  if (authorityNotice) {
    authorityNoticeBox.hidden = false;
    authorityNoticeBox.textContent = authorityNotice.text;
    authorityNoticeBox.className =
      authorityNotice.tone === "ok"
        ? "authority-notice authority-notice-ok"
        : "authority-notice authority-notice-error";
  } else {
    authorityNoticeBox.hidden = true;
    authorityNoticeBox.textContent = "";
    authorityNoticeBox.className = "authority-notice";
  }

  const scrollTop = authorityBody.scrollTop;
  const activeEl = document.activeElement;
  const focusedKey =
    activeEl instanceof HTMLElement && authorityBody.contains(activeEl)
      ? (activeEl.dataset.authorityKey ?? null)
      : null;

  authoritySummary.replaceChildren(...authoritySummaryBadges(s));

  const ruleGroup = (title: string, kindList: ActionKind[]): HTMLElement =>
    authorityGroup(trPhrase(activeLang(), title), null, kindList.map((kind) => authorityRuleRow(kind)));

  const groups: HTMLElement[] = [];

  // 1. Mouse and pointer
  const mouseRows: HTMLElement[] = [
    authorityToggleRow(
      lx("Fare denetimi"),
      lx("Kapatılırsa işaretçi hareketi, tıklama, sürükleme ve kaydırma yapılamaz."),
      s.config.mouse.enabled,
      "toggle:mouse.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("mouse.enabled", next),
          lxT("Fare denetimi {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
    ...AUTHORITY_RULE_GROUPS[0]!.kinds.map((kind) => authorityRuleRow(kind)),
    authorityInfoRow(
      lx("Kalibrasyon"),
      lx("14 alanlı rastgele doğrulama eski kalibrasyonu temizler, yeni koordinat düzeltmesini kaydeder ve 80+ yeteneği canlı test eder."),
      calibrationSummaryLabel(),
    ),
    authorityInfoRow(
      lx("Yavaş fare"),
      lx("Açıkken işaretçi hareketi ve tıklama öncesi oturma süresi yavaşlatılır; tıklama doğruluğu değişmez."),
      (s.config.mouse.slowMode ? lxT("Açık · ×{{0}} yavaş hareket", [s.config.mouse.slowFactor]) : lx("Kapalı · normal hız")),
    ),
  ];
  groups.push(
    authorityGroup(
      trPhrase(activeLang(), "FARE VE İŞARETÇİ"),
      lx("Her eylem türü için yerel kural geçerlidir. 'Engelle' seçilen eylem model ne isterse istesin çalışmaz."),
      mouseRows,
    ),
  );

  // 2. Keyboard
  const keyboardRows: HTMLElement[] = [
    ...AUTHORITY_RULE_GROUPS[1]!.kinds.map((kind) => authorityRuleRow(kind)),
    authorityInfoRow(
      lx("Şifre alanı kilidi"),
      lx("Şifre alanı odaktayken yazma, tuş, kısayol, pano ve değer atama her zaman engellenir; bu kilit config'ten kapatılamaz."),
      authorityStatusBadge(lx("KİLİTLİ"), "mint", "blockSecureFields = true"),
    ),
    authorityInfoRow(
      lx("Yıkıcı kısayollar"),
      lx("Kural 'İzin ver' olsa bile her zaman onay istenir."),
      "Alt+F4 · Ctrl+Alt+Del · Ctrl+Shift+Esc · Win+L",
    ),
  ];
  groups.push(
    authorityGroup(trPhrase(activeLang(), "KLAVYE"), lx("Klavye girdisi gerçek yardımcı üzerinden gönderilir; dry-run modunda uygulanmaz."), keyboardRows),
  );

  // 3. Apps, windows, clipboard, UIA
  const appRows: HTMLElement[] = AUTHORITY_RULE_GROUPS[2]!.kinds.map((kind) => authorityRuleRow(kind));
  groups.push(
    authorityGroup(
      trPhrase(activeLang(), "UYGULAMALAR, PENCERELER, PANO VE ARAYÜZ"),
      lx("Pencere kapatma her zaman onay ister. UIA invoke/set_value erişilebilirlik ağacı üzerinden tıklama ve değer yazma yetkisidir; şifre alanlarında engellenir."),
      appRows,
    ),
  );

  // 4. Screen, perception and cloud sharing
  const activeProvider = s.providers.find((provider) => provider.active);
  const shareRows: HTMLElement[] = [
    ...AUTHORITY_RULE_GROUPS[3]!.kinds.map((kind) => authorityRuleRow(kind)),
    (() => {
      const status = authorityPerceptionStatus(s);
      return authorityInfoRow(
        lx("Yerel ekran algısı"),
        lx("Ekran kareleri ve arayüz öğeleri bu bilgisayarda işlenir. Kareler buluta ancak aşağıdaki izinlerle gider."),
        authorityStatusBadge(status.text, status.tone, status.detail),
      );
    })(),
    authorityToggleRow(
      lx("Yalnızca yerel mod"),
      lx("Açıkken hiçbir bulut sağlayıcıya istek, ekran karesi veya mikrofon sesi gönderilmez; yalnızca 127.0.0.1 / localhost profilleri çalışır."),
      s.config.privacy.localOnly,
      "toggle:privacy.localOnly",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("privacy.localOnly", next),
          lxT("Yalnızca yerel mod {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
    authorityToggleRow(
      lx("Bulutla ekran karesi paylaş"),
      lx("Küresel anahtar. Kare gönderimi için ayrıca sağlayıcının metin izni, kare izni ve yerel modun kapalı olması gerekir."),
      s.config.privacy.shareFramesWithCloud,
      "toggle:privacy.shareFramesWithCloud",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("privacy.shareFramesWithCloud", next),
          lxT("Bulutla ekran karesi paylaşımı {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
    authorityToggleRow(
      lx("Bulutla mikrofon sesi paylaş"),
      lx("Gemini Live bulut sesi için ortak anahtar. Ayrıca Google/Gemini ses izni ve Gemini API anahtarı gerekir; varsayılan kapalıdır."),
      s.config.privacy.shareAudioWithCloud,
      "toggle:privacy.shareAudioWithCloud",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("privacy.shareAudioWithCloud", next),
          lxT("Bulutla mikrofon sesi paylaşımı {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
    (() => {
      const status = authorityGeminiStatus(s);
      return authorityInfoRow(
        lx("Gemini Live sesi"),
        lx("Bulut sesi yalnızca yerel mod kapalıyken, bulut ses paylaşımı ve Google/Gemini ses izni açıkken ve anahtar varken kullanılabilir."),
        authorityStatusBadge(status.text, status.tone, status.detail),
      );
    })(),
    (() => {
      if (!activeProvider) {
        return authorityInfoRow(
          lx("Etkin sağlayıcı"),
          lx("Sağlayıcı seçilmedi."),
          authorityStatusBadge(lx("YOK"), "muted", lx("Ayarlar → Sağlayıcı & Model bölümünden seçin.")),
        );
      }
      const frameDetail = activeProvider.framesAllowed ? lx("kareler izinli") : lx("kareler engelli");
      const blocker = activeProvider.blockers[0]?.message;
      return authorityInfoRow(
        lx("Etkin sağlayıcı"),
        (blocker ?? lx("Kare izni; sağlayıcı izni, küresel kare anahtarı ve yerel modun kapalı olmasıyla birlikte değerlendirilir.")),
        authorityStatusBadge((activeProvider.framesAllowed ? lx("İZİNLİ") : lx("ENGELLİ")), activeProvider.framesAllowed ? "mint" : activeProvider.local ? "muted" : "amber", `${activeProvider.name} — ${activeProvider.model} · ${frameDetail}`),
      );
    })(),
  ];
  groups.push(
    authorityGroup(
      trPhrase(activeLang(), "EKRAN, ALGI VE BULUT PAYLAŞIMI"),
      lx("Yerel algı 45–60 FPS hedefiyle bu bilgisayarda çalışır. Bulut paylaşımı varsayılan kapalıdır ve her sağlayıcı için ayrı izin ister."),
      shareRows,
    ),
  );

  // 5. Provider permissions
  const providerRows: HTMLElement[] = s.providers.map((provider) => authorityProviderRow(s, provider));
  if (providerRows.length === 0) {
    providerRows.push(h("p", "authority-group-note", lx("Tanımlı sağlayıcı yok.")));
  }
  groups.push(
    authorityGroup(
      lx("SAĞLAYICI İZİNLERİ"),
      lx("Bulut sağlayıcıları için metin izni ve ekran karesi izni ayrı ayrı verilir. Yerel sağlayıcılar bulut izni gerektirmez."),
      providerRows,
    ),
  );

  // 6. Microphone, voice and ducking
  const micStatus = authorityMicStatus(s);
  const duckStatus = authorityDuckStatus(s);
  const duck = s.config.voice.duck;
  const voiceRows: HTMLElement[] = [
    authorityToggleRow(
      lx("Mikrofon ve sesli komutlar"),
      lx("Kapatılırsa Skyfall mikrofonu açmaz; sesli komut, dikte ve canlı ses oturumu çalışmaz."),
      s.config.voice.enabled,
      "toggle:voice.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("voice.enabled", next),
          lxT("Mikrofon ve sesli komutlar {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
    authorityInfoRow(
      lx("Mikrofon durumu"),
      lx("Mikrofon yalnızca siz kısayolu veya düğmeyi kullandığınızda açılır; kayıt diske yazılmaz."),
      authorityStatusBadge(micStatus.text, micStatus.tone, micStatus.detail),
    ),
    authorityToggleRow(
      lx("Akıllı PC sesi kısma"),
      lx("Skyfall konuşurken veya mikrofonla dinlerken PC çıkış sesi kısılır; asla sesi açmaz, elle değiştirirseniz ona uyar ve durunca önceki ses düzeyini aynen geri yükler."),
      duck.enabled,
      "toggle:voice.duck.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("voice.duck.enabled", next),
          lxT("Akıllı PC sesi kısma {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
    authorityInfoRow(
      lx("PC sesi (canlı)"),
      lx("Kısma yalnızca gerçekten çalan ses varken devreye girer; sistem sessizken veya ses kısıkken dokunmaz."),
      authorityStatusBadge(duckStatus.text, duckStatus.tone, duckStatus.detail),
    ),
    authorityInfoRow(
      lx("Kısma ayarı"),
      lx("Ayrıntılı kısma düzeyi, eşik ve süreler Ayarlar → Ses bölümünden değiştirilir."),
      lxT("Hedef: %{{0}} kısma · eşik: %{{1}} · geri yükleme: {{2}} ms · bekleme: {{3}} ms{{4}}", [duck.level, duck.threshold, duck.restoreDelayMs, duck.cooldownMs, (duck.enabled ? "" : lx(" · şu an kapalı"))]),
    ),
  ];
  groups.push(
    authorityGroup(
      lx("MİKROFON, SES VE AKILLI PC SESİ KISMA"),
      lx("Ses işleme yerel önceliklidir; bulut sesi yalnızca yukarıdaki izinler açıkken kullanılır."),
      voiceRows,
    ),
  );

  // 7. Memory and local data
  const memoryBadge = s.memory.error
    ? authorityStatusBadge(lx("HATA"), "danger", s.memory.error)
    : authorityStatusBadge(
        (s.memory.enabled ? lx("AÇIK") : lx("KAPALI")),
        s.memory.enabled ? "mint" : "muted",
        lxT("{{0}} bilgi · {{1}} tercih · {{2}}", [s.memory.facts.length, s.memory.preferences.length, (s.memory.persistent ? lx("şifreli dosyada") : lx("yalnız oturum belleğinde"))]),
      );
  const memoryRows: HTMLElement[] = [
    authorityToggleRow(
      lx("Sürekli hafıza"),
      lx("Öğretilen bilgiler ve tercihler bu bilgisayarda şifreli yerel hafızada saklanır; sağlayıcılara yalnızca göreve ilgili bağlam eklenir."),
      s.config.memory.enabled,
      "toggle:memory.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("memory.enabled", next),
          lxT("Sürekli hafıza {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
    authorityInfoRow(
      lx("Hafıza içeriği"),
      lx("Hafızayı düzenlemek, silmek veya sıfırlamak için kenar çubuğundaki Hafıza düğmesini kullanın."),
      memoryBadge,
    ),
    authorityInfoRow(
      lx("Yerel kasa"),
      lx("API anahtarları Windows DPAPI ile şifrelenmiş yerel kasada tutulur; düz metin yedek yoktur."),
      (s.vault.persistent ? authorityStatusBadge(lx("ETKİN"), "mint", lx("DPAPI kasası bu oturumda kullanılabilir.")) : authorityStatusBadge(lx("KULLANILAMIYOR"), "danger", (s.vault.error ?? lx("Kasa yok; API anahtarları yalnızca oturum belleğinde tutulur.")))),
    ),
    authorityToggleRow(
      lx("Yazılan metni sakla"),
      lx("Kapalıyken görev kaydında yazılan metin yalnızca karakter sayısıyla görünür."),
      s.config.privacy.storeTypedText,
      "toggle:privacy.storeTypedText",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("privacy.storeTypedText", next),
          lxT("Yazılan metni saklama {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
    authorityToggleRow(
      lx("Ekran görüntülerini sakla"),
      lx("Kapalıyken kareler yalnızca RAM'deki halka tamponda tutulur, diske yazılmaz."),
      s.config.privacy.storeScreenshots,
      "toggle:privacy.storeScreenshots",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("privacy.storeScreenshots", next),
          lxT("Ekran görüntülerini saklama {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
  ];
  groups.push(
    authorityGroup(
      lx("HAFIZA VE YEREL VERİ"),
      lx("Telemetri ve çökme raporları kilitli olarak kapalıdır; hiçbir kullanım verisi gönderilmez."),
      memoryRows,
    ),
  );

  // 8. Local integrations
  const integrationStatus = authorityIntegrationStatus(s);
  const webhooks = s.config.integrations.webhooks;
  const integrationRows: HTMLElement[] = [
    authorityToggleRow(
      lx("Yerel MCP köprüsü"),
      lx("Yalnızca 127.0.0.1 üzerinde dinler. Her istek bearer token ister; onay istemleri bu uçtan yanıtlanamaz."),
      s.config.integrations.mcp.enabled,
      "toggle:integrations.mcp.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("integrations.mcp.enabled", next),
          lxT("Yerel MCP köprüsü {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
    authorityToggleRow(
      lx("Yerel CLI köprüsü"),
      lx("Yerel komut satırı köprüsü (/v1/status, /v1/run, /v1/cancel); yalnızca 127.0.0.1 ve bearer token ile çalışır."),
      s.config.integrations.cli.enabled,
      "toggle:integrations.cli.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("integrations.cli.enabled", next),
          lxT("Yerel CLI köprüsü {{0}}.", [(next ? lx("açıldı") : lx("kapatıldı"))]),
        );
      },
    ),
    authorityInfoRow(
      lx("Yerel köprü durumu"),
      lx("Köprü kapalıyken dışarıdan Skyfall'a istek gönderilemez."),
      authorityStatusBadge(integrationStatus.text, integrationStatus.tone, integrationStatus.detail),
    ),
    authorityInfoRow(
      lx("Giden webhook adresleri"),
      lx("Webhook yapılandırması Ayarlar → Entegrasyonlar bölümünde yönetilir; adresler ağ izin listesine tabidir."),
      lxT("{{0}} · {{1}} adres", [(webhooks.enabled ? lx("Açık") : lx("Kapalı")), webhooks.endpoints.length]),
    ),
  ];
  groups.push(
    authorityGroup(
      lx("YEREL ENTEGRASYONLAR (MCP / CLI)"),
      lx("Yerel köprü kapalı gelir; açıldığında yalnızca loopback arayüzünde dinler ve bearer token doğrular."),
      integrationRows,
    ),
  );

  // 9. System / file tools + remaining control actions
  groups.push(ruleGroup(lx("SİSTEM VE DOSYA"), AUTHORITY_RULE_GROUPS[5]!.kinds));
  groups.push(ruleGroup(lx("DİĞER EYLEMLER"), AUTHORITY_RULE_GROUPS[4]!.kinds));

  // 10. Kill switch and helper
  const helperStatus = authorityHelperStatus(s);
  const killDetail = s.killSwitch.armed
    ? lxT("Esc ×{{0}} · {{1}} ms içinde · her uygulamada çalışır.", [s.config.safety.killSwitch.presses, s.config.safety.killSwitch.windowMs])
    : lxT("Son tetiklenme: {{0}} · girdi kesildi; yardımcı yeniden etkinleştirilene kadar tıklama/yazma yok.", [(s.killSwitch.lastTriggeredAt !== undefined ? timeLabel(s.killSwitch.lastTriggeredAt) : lx("bilinmiyor"))]);
  const safetyRows: HTMLElement[] = [
    authorityInfoRow(
      lx("Acil durdurma"),
      lx("İki kez Esc tüm eylemleri keser, basılı tuşları bırakır ve yardımcıyı devre dışı bırakır. Sonrasında kalibrasyon dahil gerçek girdi için yardımcı yeniden etkinleştirilmelidir."),
      authorityStatusBadge((s.killSwitch.armed ? lx("ETKİN") : lx("DEVREDE")), s.killSwitch.armed ? "mint" : "danger", killDetail),
    ),
    authorityInfoRow(
      lx("Yerel yardımcı"),
      lx("Gerçek tıklama, klavye, pencere ve ses denetimi bu yardımcı üzerinden yapılır; dry-run modunda girdi uygulamaz."),
      authorityStatusBadge(helperStatus.text, helperStatus.tone, helperStatus.detail),
    ),
  ];
  groups.push(
    authorityGroup(
      lx("ACİL DURDURMA VE YARDIMCI"),
      lx("Güvenlik katmanı model çıktısından önce çalışır; model kuralları değiştiremez."),
      safetyRows,
    ),
  );

  // Append groups into a fragment to avoid reflow on each append.
  const fragment = document.createDocumentFragment();
  for (const group of groups) fragment.append(group);
  authorityBody.replaceChildren(fragment);
  authorityBody.scrollTop = scrollTop;
  if (focusedKey) {
    const next = authorityBody.querySelector<HTMLElement>(
      `[data-authority-key="${CSS.escape(focusedKey)}"]`,
    );
    next?.focus({ preventScroll: true });
  }
}

function openAuthority(): void {
  if (calibration.isBusy()) return;
  if (calibration.isOpen()) calibration.close();
  if (!settingsDrawer.hidden) closeSettings();
  closeStatusSheet();
  closePalette();
  authorityNotice = null;
  authoritySignatureCache = "";
  authorityBackdrop.hidden = false;
  renderAuthority(true);
}

function closeAuthority(): void {
  if (authorityBackdrop.hidden) return;
  authorityBackdrop.hidden = true;
  authorityNotice = null;
  authoritySignatureCache = "";
}

function canShowLevel(level: ConfigLevel): boolean {
  return levelAtLeast(effectiveSettingsLevel(), level);
}

function syncConfigUxControls(): void {
  const level = currentConfigLevel();
  const lang = activeLang();
  for (const btn of settingsLevelSwitch.querySelectorAll<HTMLButtonElement>("[data-config-level]")) {
    const btnLevel = btn.dataset.configLevel;
    if (btnLevel) btn.textContent = t(lang, `level.${btnLevel}`);
    btn.setAttribute("aria-pressed", String(btnLevel === level));
  }
  if (settingsSearchInput.value !== settingsSearch) settingsSearchInput.value = settingsSearch;
  settingsSearchClear.hidden = settingsSearch.length === 0;
}

function clearSettingsSearch(): void {
  settingsSearch = "";
  settingsSearchInput.value = "";
  settingsSearchClear.hidden = true;
}

function groupTitleOf(group: HTMLElement): string {
  return (
    group.dataset.groupTitle ??
    group.querySelector(".settings-group-title")?.textContent ??
    ""
  ).trim();
}

function fieldInfoText(field: HTMLElement): string {
  return (field.querySelector(".field-info") ?? field).textContent ?? "";
}

interface SearchTabEntry {
  tab: SettingsTab;
  minLevel: ConfigLevel;
  groups: HTMLElement[];
  hitCount: number;
}

interface SearchResults {
  element: HTMLElement;
  counts: Map<string, number>;
  totalHits: number;
  totalTabs: number;
}

// Builds every tab with all levels enabled, then keeps only matching groups or
// matching field rows. Moving live field nodes keeps their change handlers and
// lets a Basic user edit an Advanced/Expert setting right from the results.
function buildSearchResults(tokens: string[]): SearchResults {
  const counts = new Map<string, number>();
  const entries: SearchTabEntry[] = [];
  let totalHits = 0;
  const previousAll = settingsBuildAllLevels;
  settingsBuildAllLevels = true;
  try {
    for (const tab of SETTINGS_TABS) {
      const temp = document.createElement("div");
      buildSettingsTab(tab.id, temp);
      const groups: HTMLElement[] = [];
      let hitCount = 0;
      for (const group of Array.from(temp.querySelectorAll<HTMLElement>(".settings-group"))) {
        const title = groupTitleOf(group);
        const titleMatches = matchesSettingsQuery(title, tokens);
        const fields = Array.from(group.querySelectorAll<HTMLElement>(".field"));
        if (fields.length === 0) {
          if (titleMatches || matchesSettingsQuery(group.textContent ?? "", tokens)) {
            groups.push(group);
            hitCount += 1;
          }
          continue;
        }
        if (titleMatches) {
          group.classList.add("search-group-hit");
          groups.push(group);
          hitCount += fields.length;
          continue;
        }
        const matched = fields.filter((field) =>
          matchesSettingsQuery(fieldInfoText(field), tokens),
        );
        if (matched.length === 0) continue;
        const filtered = h("section", "settings-group search-group-hit");
        filtered.dataset.groupTitle = title;
        filtered.append(h("div", "settings-group-title", title));
        for (const field of matched) {
          field.classList.add("search-hit");
          filtered.append(field);
        }
        groups.push(filtered);
        hitCount += matched.length;
      }
      const localizedTabLabel = t(activeLang(), `tab.${tab.id}`);
      if (groups.length === 0 && (matchesSettingsQuery(tab.label, tokens) || matchesSettingsQuery(localizedTabLabel, tokens))) {
        for (const group of Array.from(temp.querySelectorAll<HTMLElement>(".settings-group"))) {
          groups.push(group);
          hitCount += Math.max(1, group.querySelectorAll(".field").length);
        }
      }
      if (groups.length === 0) continue;
      entries.push({ tab, minLevel: tabMinLevel(tab.id), groups, hitCount });
      counts.set(tab.id, hitCount);
      totalHits += hitCount;
    }
  } finally {
    settingsBuildAllLevels = previousAll;
  }

  const lang = activeLang();
  const element = h("div", "settings-results");
  if (entries.length === 0) {
    const empty = h("div", "search-empty");
    const title = h("p", "search-empty-title", t(lang, "settings.search_empty"));
    const help = h(
      "p",
      "search-empty-help",
      t(lang, "settings.search_empty_help"),
    );
    const clearButton = h("button", "btn btn-sm", t(lang, "settings.search_clear"));
    clearButton.type = "button";
    clearButton.addEventListener("click", () => {
      clearSettingsSearch();
      renderSettingsTab(true, true);
      settingsSearchInput.focus();
    });
    empty.append(title, help, clearButton);
    element.append(empty);
    return { element, counts, totalHits: 0, totalTabs: 0 };
  }

  element.append(
    h(
      "p",
      "search-summary",
      `${totalHits} · ${entries.length}`,
    ),
  );
  for (const entry of entries) {
    const section = h("section", "search-result-tab");
    const head = h("button", "search-result-tab-head");
    head.type = "button";
    head.append(
      h("span", "search-result-tab-name", t(lang, `tab.${entry.tab.id}`)),
      h("span", "search-result-tab-count", String(entry.hitCount)),
    );
    if (entry.minLevel !== "basic") {
      head.append(
        h("span", "search-result-tab-level", t(lang, `level.${entry.minLevel}`)),
      );
    }
    head.append(h("span", "search-result-tab-go", t(lang, "settings.open_tab")));
    head.addEventListener("click", () => {
      clearSettingsSearch();
      clearIntegrationView();
      activeTab = entry.tab.id;
      renderSettingsTab(true, true);
    });
    section.append(head);
    for (const group of entry.groups) section.append(group);
    element.append(section);
  }
  return { element, counts, totalHits, totalTabs: entries.length };
}

function renderSettingsSidebar(
  currentLevel: ConfigLevel,
  searchResults: SearchResults | null,
): void {
  const lang = activeLang();
  settingsTabs.replaceChildren();
  SETTINGS_TABS.forEach((tab, index) => {
    const minLevel = tabMinLevel(tab.id);
    const hits = searchResults?.counts.get(tab.id) ?? 0;
    const locked = !searchResults && !levelAtLeast(currentLevel, minLevel);
    const tabLabel = t(lang, `tab.${tab.id}`);
    const levelLabel = t(lang, `level.${minLevel}`);
    const btn = h("button", "settings-tab");
    if (locked) btn.classList.add("tab-locked");
    if (searchResults && hits > 0) btn.classList.add("has-search-hits");
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.dataset.settingsTab = tab.id;
    btn.setAttribute("aria-selected", String(!searchResults && tab.id === activeTab));
    btn.title = locked ? `${tabLabel} · ${levelLabel}` : tabLabel;
    btn.append(
      h("span", "idx", String(index + 1).padStart(2, "0")),
      h("span", "settings-tab-label", tabLabel),
    );
    if (searchResults) {
      if (hits > 0) btn.append(h("span", "tab-hit-count", String(hits)));
    } else if (minLevel !== "basic") {
      btn.append(h("span", "tab-level-tag", levelLabel));
    }
    btn.addEventListener("click", () => {
      if (activeTab === tab.id && !settingsSearch) return;
      clearSettingsSearch();
      clearIntegrationView();
      activeTab = tab.id;
      renderSettingsTab(true, true);
    });
    settingsTabs.append(btn);
  });
}

function renderLevelGate(panel: HTMLElement, tabId: string, required: ConfigLevel): void {
  const lang = activeLang();
  const tabLabel = t(lang, `tab.${tabId}`);
  const levelLabel = t(lang, `level.${required}`);
  const gate = h("section", "level-gate");
  gate.append(
    h("h3", "level-gate-title", `${tabLabel} · ${levelLabel}`),
    h("p", "level-gate-text", t(lang, `level.${required}.desc`)),
  );
  const upgrade = h("button", "btn btn-primary btn-sm", levelLabel);
  upgrade.type = "button";
  upgrade.addEventListener("click", () => {
    void savePatch({ general: { configLevel: required } });
  });
  gate.append(upgrade);
  panel.append(gate);
}

function renderSettingsTab(force: boolean, resetScroll = false): void {
  if (!state || settingsDrawer.hidden) return;
  if (!force && isEditingSettings()) return;
  if (!SETTINGS_TABS.some((tab) => tab.id === activeTab)) activeTab = "general";
  const sig = settingsRenderSignature();
  if (!force && !resetScroll && sig === lastSettingsSignature) return;
  lastSettingsSignature = sig;
  syncConfigUxControls();

  const tokens = settingsSearchTokens(settingsSearch);
  const searching = tokens.length > 0;
  const searchResults = searching ? buildSearchResults(tokens) : null;
  renderSettingsSidebar(currentConfigLevel(), searchResults);

  const scroll = settingsPanel.scrollTop;
  settingsPanel.replaceChildren();
  if (searchResults) settingsPanel.append(searchResults.element);
  else buildSettingsTab(activeTab, settingsPanel, { ignoreLevel: false });
  settingsPanel.scrollTop = resetScroll ? 0 : scroll;
}

function buildSettingsTab(
  tabId: string,
  panel: HTMLElement,
  opts: { ignoreLevel?: boolean } = {},
): void {
  if (!state) return;
  if (opts.ignoreLevel !== true) {
    const required = tabMinLevel(tabId);
    if (!levelAtLeast(effectiveSettingsLevel(), required)) {
      renderLevelGate(panel, tabId, required);
      return;
    }
  }
  switch (tabId) {
    case "general":
      buildGeneralTab(panel);
      return;
    case "provider":
      buildProviderTab(panel);
      return;
    case "capture":
      buildCaptureTab(panel);
      return;
    case "vision":
      buildVisionTab(panel);
      return;
    case "voice":
      buildVoiceTab(panel);
      return;
    case "agent":
      buildAgentTab(panel);
      return;
    case "safety":
      buildSafetyTab(panel);
      return;
    case "privacy":
      buildPrivacyTab(panel);
      return;
    case "network":
      buildNetworkTab(panel);
      return;
    case "integrations":
      buildIntegrationsTab(panel);
      return;
    case "performance":
      buildPerformanceTab(panel);
      return;
    case "developer":
      buildDeveloperTab(panel);
      return;
    default:
      buildGeneralTab(panel);
  }
}

type CustomThemeConfig = SkyfallConfig["general"]["customTheme"];

const CUSTOM_THEME_RESET: CustomThemeConfig = {
  name: "My Theme",
  base: "dark",
  accent: "#6ea8ff",
  background: "#0e1420",
  backgroundAccent: "#3a2a6b",
  gradientStrength: 70,
  pattern: "aurora",
  patternOpacity: 26,
  backgroundImage: "",
  backgroundFit: "cover",
  backgroundBlur: 0,
  backgroundDim: 42,
  surfaceOpacity: 82,
  radius: 14,
  font: "system",
  glow: 45,
  shadow: 55,
};

function themeBaseLabel(entry: ThemeGalleryEntry): string {
  if (entry.id === "system") return lx("Otomatik");
  if (entry.id === "custom") {
    return state?.config.general.customTheme.base === "light" ? lx("Açık taban") : lx("Koyu taban");
  }
  return entry.base === "light" ? lx("Açık") : lx("Koyu");
}

function previewCustomTheme(patch: Partial<CustomThemeConfig>): void {
  if (!state) return;
  applyThemeCandidate("custom", { ...state.config.general.customTheme, ...patch });
}

function commitCustomTheme(patch: Partial<CustomThemeConfig>): void {
  void savePatch({ general: { theme: "custom", customTheme: patch } });
}

function appendCustomThemeEditor(container: HTMLElement): void {
  if (!state) return;
  const custom = state.config.general.customTheme;
  const editor = h("div", "theme-editor");

  const head = h("div", "theme-editor-head");
  head.append(h("div", "theme-editor-title", lx("Özel tema tasarımı")));
  const headActions = h("div", "theme-editor-actions");
  const resetButton = h("button", "btn btn-ghost btn-sm", lx("Varsayılana sıfırla"));
  resetButton.type = "button";
  resetButton.addEventListener("click", () => {
    commitCustomTheme({ ...CUSTOM_THEME_RESET });
  });
  headActions.append(resetButton);
  head.append(headActions);
  editor.append(head);
  editor.append(
    h(
      "p",
      "field-help",
      lx("Değişiklikler anında iki pencerede de canlı önizlenir ve kaydedilir. Arka plan görseli yalnızca bu bilgisayardaki ayar dosyasına base64 olarak eklenir; hiçbir yere yüklenmez."),
    ),
  );

  editor.append(h("div", "theme-editor-section", lx("KİMLİK")));
  const nameRow = h("div", "field");
  const nameInfo = h("div", "field-info");
  nameInfo.append(
    h("span", "field-label", lx("Tema adı")),
    h("span", "field-help", lx("Galeride görünen ad (en fazla 60 karakter).")),
  );
  const nameControl = h("div", "field-control");
  const nameInput = h("input", "inp inp-text");
  nameInput.type = "text";
  nameInput.maxLength = 60;
  nameInput.value = custom.name;
  nameInput.autocomplete = "off";
  nameInput.spellcheck = false;
  nameInput.addEventListener("change", () => {
    const value = nameInput.value.trim();
    if (!value) {
      setSaveStatus(lx("Tema adı boş olamaz."), "error");
      nameInput.value = custom.name;
      return;
    }
    commitCustomTheme({ name: value.slice(0, 60) });
  });
  nameControl.append(nameInput);
  nameRow.append(nameInfo, nameControl);
  editor.append(nameRow);

  const baseRow = h("div", "field");
  const baseInfo = h("div", "field-info");
  baseInfo.append(
    h("span", "field-label", lx("Taban ton")),
    h("span", "field-help", lx("Metin, çerçeve ve gölgelerin açık mı koyu mu hesaplanacağını belirler.")),
  );
  const baseControl = h("div", "field-control");
  const baseSelect = h("select", "inp inp-select");
  for (const [value, label] of [
    ["dark", lx("Koyu taban")],
    ["light", lx("Açık taban")],
  ] as const) {
    const opt = h("option", "", label);
    opt.value = value;
    baseSelect.append(opt);
  }
  baseSelect.value = custom.base;
  baseSelect.addEventListener("change", () => {
    const value = baseSelect.value === "light" ? "light" : "dark";
    previewCustomTheme({ base: value });
    commitCustomTheme({ base: value });
  });
  baseControl.append(baseSelect);
  baseRow.append(baseInfo, baseControl);
  editor.append(baseRow);

  editor.append(h("div", "theme-editor-section", lx("RENKLER")));
  const colorRow = h("div", "field field-wide");
  const colorInfo = h("div", "field-info");
  colorInfo.append(
    h("span", "field-label", lx("Palet")),
    h("span", "field-help", lx("Vurgu rengi butonları ve odak halkasını, arka plan ana zemini, ikincil ton ise degrade ve desen ışığını belirler.")),
  );
  const colorGrid = h("div", "theme-color-grid");
  const colorFields: { key: "accent" | "background" | "backgroundAccent"; label: string }[] = [
    { key: "accent", label: lx("Vurgu rengi") },
    { key: "background", label: lx("Arka plan rengi") },
    { key: "backgroundAccent", label: lx("İkincil ton") },
  ];
  for (const field of colorFields) {
    const label = h("label", "theme-color-field");
    const input = h("input", "theme-color-input");
    input.type = "color";
    input.value = custom[field.key];
    const hex = h("span", "theme-color-value", custom[field.key].toUpperCase());
    input.addEventListener("input", () => {
      hex.textContent = input.value.toUpperCase();
      previewCustomTheme({ [field.key]: input.value } as Partial<CustomThemeConfig>);
    });
    input.addEventListener("change", () => {
      commitCustomTheme({ [field.key]: input.value } as Partial<CustomThemeConfig>);
    });
    label.append(input, h("span", "theme-color-label", field.label), hex);
    colorGrid.append(label);
  }
  colorRow.append(colorInfo, colorGrid);
  editor.append(colorRow);

  editor.append(h("div", "theme-editor-section", lx("ARKA PLAN")));
  const imageRow = h("div", "field field-wide");
  const imageInfo = h("div", "field-info");
  imageInfo.append(
    h("span", "field-label", lx("Arka plan görseli")),
    h("span", "field-help", lx("PNG, JPEG, WebP veya GIF; en fazla 1.8 MB. Görsel yalnızca yerel ayar dosyasında saklanır.")),
  );
  const imageControls = h("div", "theme-image-row");
  const fileLabel = h("label", "btn btn-ghost btn-sm", lx("Görsel seç"));
  const fileInput = h("input", "theme-image-input");
  fileInput.type = "file";
  fileInput.accept = "image/png,image/jpeg,image/webp,image/gif";
  fileInput.id = "theme-image-file";
  fileLabel.htmlFor = "theme-image-file";
  const removeImage = h("button", "btn btn-ghost btn-sm", lx("Görseli kaldır"));
  removeImage.type = "button";
  removeImage.disabled = custom.backgroundImage.length === 0;
  removeImage.addEventListener("click", () => {
    commitCustomTheme({ backgroundImage: "" });
  });
  imageControls.append(fileLabel, fileInput);
  if (custom.backgroundImage.length > 0) {
    const thumb = h("img", "theme-image-preview");
    thumb.alt = lx("Arka plan görseli önizlemesi");
    thumb.src = custom.backgroundImage;
    imageControls.append(thumb);
  }
  imageControls.append(removeImage);
  imageRow.append(imageInfo, imageControls);
  editor.append(imageRow);

  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const allowedTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
    if (!allowedTypes.has(file.type)) {
      setSaveStatus(lx("Desteklenmeyen görsel türü. PNG, JPEG, WebP veya GIF seçin."), "error");
      fileInput.value = "";
      return;
    }
    if (file.size > 1_800_000) {
      setSaveStatus(lx("Görsel çok büyük (en fazla 1.8 MB)."), "error");
      fileInput.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      if (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(result) || result.length > 2_500_000) {
        setSaveStatus(lx("Görsel okunamadı."), "error");
        fileInput.value = "";
        return;
      }
      previewCustomTheme({ backgroundImage: result });
      commitCustomTheme({ backgroundImage: result });
      fileInput.value = "";
    };
    reader.onerror = () => {
      setSaveStatus(lx("Görsel okunamadı."), "error");
      fileInput.value = "";
    };
    reader.readAsDataURL(file);
  });

  const fitRow = h("div", "field");
  const fitInfo = h("div", "field-info");
  fitInfo.append(
    h("span", "field-label", lx("Görsel yerleşimi")),
    h("span", "field-help", lx("Kapla tüm alanı doldurur, sığdır tamamını gösterir, döşe ise desen gibi tekrarlar.")),
  );
  const fitControl = h("div", "field-control");
  const fitSelect = h("select", "inp inp-select");
  for (const [value, label] of [
    ["cover", lx("Kapla")],
    ["contain", lx("Sığdır")],
    ["tile", lx("Döşe (tekrar)")],
  ] as const) {
    const opt = h("option", "", label);
    opt.value = value;
    fitSelect.append(opt);
  }
  fitSelect.value = custom.backgroundFit;
  fitSelect.addEventListener("change", () => {
    const value = fitSelect.value === "contain" ? "contain" : fitSelect.value === "tile" ? "tile" : "cover";
    previewCustomTheme({ backgroundFit: value });
    commitCustomTheme({ backgroundFit: value });
  });
  fitControl.append(fitSelect);
  fitRow.append(fitInfo, fitControl);
  editor.append(fitRow);

  const patternRow = h("div", "field");
  const patternInfo = h("div", "field-info");
  patternInfo.append(
    h("span", "field-label", lx("Arka plan deseni")),
    h("span", "field-help", lx("Arka planın üzerine ince bir doku katmanı ekler.")),
  );
  const patternControl = h("div", "field-control");
  const patternSelect = h("select", "inp inp-select");
  for (const [value, label] of [
    ["none", lx("Desen yok")],
    ["grid", lx("Izgara")],
    ["dots", lx("Noktalar")],
    ["noise", lx("Gren")],
    ["waves", lx("Dalgalar")],
    ["scanlines", lx("Tarama çizgileri")],
    ["aurora", lx("Kutup ışığı")],
  ] as const) {
    const opt = h("option", "", label);
    opt.value = value;
    patternSelect.append(opt);
  }
  patternSelect.value = custom.pattern;
  patternSelect.addEventListener("change", () => {
    const value = patternSelect.value;
    const pattern = ["none", "grid", "dots", "noise", "waves", "scanlines", "aurora"].includes(value)
      ? (value as CustomThemeConfig["pattern"])
      : "none";
    previewCustomTheme({ pattern });
    commitCustomTheme({ pattern });
  });
  patternControl.append(patternSelect);
  patternRow.append(patternInfo, patternControl);
  editor.append(patternRow);

  editor.append(h("div", "theme-editor-section", lx("YÜZEY, TİPOGRAFİ VE DERİNLİK")));
  const fontRow = h("div", "field");
  const fontInfo = h("div", "field-info");
  fontInfo.append(
    h("span", "field-label", lx("Yazı tipi")),
    h("span", "field-help", lx("Başlıklar, gövde metni ve monospace alanlar bu aileye göre yeniden kurulur.")),
  );
  const fontControl = h("div", "field-control");
  const fontSelect = h("select", "inp inp-select");
  for (const [value, label] of [
    ["system", lx("Sistem (Segoe UI)")],
    ["rounded", lx("Yuvarlak")],
    ["serif", lx("Serif (kitap)")],
    ["mono", lx("Monospace (terminal)")],
    ["condensed", lx("Dar (Bahnschrift)")],
  ] as const) {
    const opt = h("option", "", label);
    opt.value = value;
    fontSelect.append(opt);
  }
  fontSelect.value = custom.font;
  fontSelect.addEventListener("change", () => {
    const value = fontSelect.value;
    const font = ["system", "rounded", "serif", "mono", "condensed"].includes(value)
      ? (value as CustomThemeConfig["font"])
      : "system";
    previewCustomTheme({ font });
    commitCustomTheme({ font });
  });
  fontControl.append(fontSelect);
  fontRow.append(fontInfo, fontControl);
  editor.append(fontRow);

  const sliders: {
    key: "gradientStrength" | "patternOpacity" | "backgroundBlur" | "backgroundDim" | "surfaceOpacity" | "radius" | "glow" | "shadow";
    label: string;
    help: string;
    min: number;
    max: number;
  }[] = [
    { key: "gradientStrength", label: lx("Renk geçişi gücü"), help: lx("Vurgu ve ikincil tonun arka planda ne kadar parlayacağı."), min: 0, max: 100 },
    { key: "patternOpacity", label: lx("Desen yoğunluğu"), help: lx("Seçilen doku deseninin görünürlüğü."), min: 0, max: 60 },
    { key: "backgroundBlur", label: lx("Arka plan bulanıklığı"), help: lx("Arka plan görselini yumuşatır (piksel)."), min: 0, max: 24 },
    { key: "backgroundDim", label: lx("Arka plan karartması"), help: lx("Görselin üzerine taban renginden ne kadar perde ineceği."), min: 0, max: 90 },
    { key: "surfaceOpacity", label: lx("Yüzey opaklığı"), help: lx("Kenar çubuğu ve panellerin arka planı ne kadar örteceği."), min: 40, max: 100 },
    { key: "radius", label: lx("Köşe yuvarlaklığı"), help: lx("Buton, kart ve panellerin köşe yarıçapı (piksel)."), min: 0, max: 28 },
    { key: "glow", label: lx("Parıltı yoğunluğu"), help: lx("Vurgu renginden yayılan ışıma şiddeti."), min: 0, max: 100 },
    { key: "shadow", label: lx("Gölge derinliği"), help: lx("Kart, çekmece ve panellerin gölge ağırlığı."), min: 0, max: 100 },
  ];
  for (const slider of sliders) {
    const row = h("div", "field");
    const info = h("div", "field-info");
    info.append(
      h("span", "field-label", slider.label),
      h("span", "field-help", slider.help),
    );
    const control = h("div", "field-control theme-range-control");
    const range = h("input", "theme-range-input");
    range.type = "range";
    range.min = String(slider.min);
    range.max = String(slider.max);
    range.step = "1";
    range.value = String(custom[slider.key]);
    range.setAttribute("aria-label", slider.label);
    const valueLabel = h("span", "theme-range-value", String(custom[slider.key]));
    range.addEventListener("input", () => {
      const value = Number(range.value);
      valueLabel.textContent = String(value);
      previewCustomTheme({ [slider.key]: value } as Partial<CustomThemeConfig>);
    });
    range.addEventListener("change", () => {
      const value = Number(range.value);
      valueLabel.textContent = String(value);
      commitCustomTheme({ [slider.key]: value } as Partial<CustomThemeConfig>);
    });
    control.append(range, valueLabel);
    row.append(info, control);
    editor.append(row);
  }

  container.append(editor);
}

function appendThemeGallery(panel: HTMLElement): void {
  if (!state) return;
  const group = h("section", "settings-group theme-group");
  const title = lx("TEMA GALERİSİ");
  group.dataset.groupTitle = title;
  group.append(h("div", "settings-group-title", title));
  group.append(
    h(
      "p",
      "field-help theme-group-help",
      lx("Her tema yalnızca renkleri değil; yazı tiplerini, köşe şekillerini, gölgeleri, arka plan dokusunu ve hareketi de değiştirir. Karta tıklayınca anında uygulanır."),
    ),
  );
  const grid = h("div", "theme-grid");
  const currentTheme = state.config.general.theme;
  const custom = state.config.general.customTheme;
  for (const entry of THEME_GALLERY) {
    const selected = currentTheme === entry.id;
    const card = h("button", "theme-card");
    card.type = "button";
    card.dataset.themeId = entry.id;
    card.setAttribute("aria-pressed", String(selected));
    card.classList.toggle("is-selected", selected);
    const swatches = entry.id === "custom" ? customThemeSwatches(custom) : entry.swatches;
    card.style.setProperty("--sw-bg", swatches.bg);
    card.style.setProperty("--sw-surface", swatches.surface);
    card.style.setProperty("--sw-accent", swatches.accent);
    card.style.setProperty("--sw-accent2", swatches.accent2);
    card.style.setProperty("--sw-text", swatches.text);

    const preview = h("span", "theme-preview");
    preview.append(h("span", "theme-preview-side"));
    const previewMain = h("span", "theme-preview-main");
    const row1 = h("span", "theme-preview-row");
    row1.append(h("span", "theme-preview-line"), h("span", "theme-preview-line theme-preview-line-short"));
    const row2 = h("span", "theme-preview-row");
    row2.append(h("span", "theme-preview-pill"), h("span", "theme-preview-dot"));
    previewMain.append(row1, row2);
    preview.append(previewMain);

    const meta = h("span", "theme-card-meta");
    const head = h("span", "theme-card-head");
    head.append(
      h("span", "theme-card-name", entry.localizeName ? lx(entry.name) : entry.name),
      h("span", "theme-card-base", themeBaseLabel(entry)),
    );
    meta.append(head, h("span", "theme-card-desc", lx(entry.description)));
    card.append(preview, meta);
    card.addEventListener("click", () => {
      if (!state || state.config.general.theme === entry.id) return;
      void savePatch({ general: { theme: entry.id } });
    });
    grid.append(card);
  }
  group.append(grid);
  if (currentTheme === "custom") appendCustomThemeEditor(group);
  panel.append(group);
}

function buildGeneralTab(panel: HTMLElement): void {
  if (!state) return;
  addIntro(panel, lx("Uygulama dili, görünüm ve başlangıç davranışı."));
  addGroup(panel, lx("ARAYÜZ"), [
    fSelect(
      "Dil",
      "general.language",
      SUPPORTED_LANGUAGES.map((code) => ({ value: code, label: LANGUAGE_NAMES[code] })),
      { help: t(activeLang(), "general.lang.help") },
    ),
    fSelect(
      lx("Ayar düzeyi"),
      "general.configLevel",
      CONFIG_LEVEL_ORDER.map((level) => ({
        value: level,
        label: t(activeLang(), `level.${level}`),
      })),
      {
        help: lx("Temel günlük ayarları, Gelişmiş yakalama/görü/ağ/seçenekleri, Uzman tanılama ve eylem kurallarını gösterir. Arama her düzeyde çalışır."),
      },
    ),
    fToggle(lx("Sistem tepsisi simgesi"), "general.showTray", {
      help: lx("Açıkken pencereyi kapatmak Skyfall'u sistem tepsisine gizler; tepsi simgesine tıklayarak geri açabilirsiniz."),
    }),
    fToggle(lx("Yüzen panel (her zaman üstte)"), "general.floatingPanel", {
      help: lx("Kurulum tamamlandıktan sonra ekranın sağ üstünde kalan, diğer uygulamaların üzerinde duran kompakt paneli gösterir. Başlık çubuğundaki panel düğmesi ve tepsi menüsü aynı ayarı değiştirir."),
    }),
  ]);
  appendThemeGallery(panel);
  addGroup(panel, lx("BAŞLANGIÇ"), [
    fToggle(lx("Windows açılışında başlat"), "general.startOnLogin", {
      help: lx("Windows oturum açıldığında Skyfall otomatik olarak başlar."),
    }),
    fToggle(lx("Küçültülmüş başlat"), "general.startMinimized", {
      help: lx("Tepsi simgesi açıksa pencere tepside bekler; kapalıysa görev çubuğuna küçültülür."),
    }),
    fToggle(lx("İlk kurulum tamamlandı"), "general.onboardingComplete", {
      level: "advanced",
      help: lx("Kapalıyken kurulum sihirbazı açılır; kapatmak için sihirbazı tamamlayın veya atlayın."),
    }),
  ]);
  const generalLang = activeLang();
  const wizardGroup = h("section", "settings-group");
  wizardGroup.dataset.groupTitle = t(generalLang, "general.wizard_group");
  wizardGroup.append(h("div", "settings-group-title", t(generalLang, "general.wizard_group")));
  const wizardRow = h("div", "field");
  const wizardInfo = h("div", "field-info");
  wizardInfo.append(
    h("span", "field-label", t(generalLang, "general.wizard_label")),
    h(
      "span",
      "field-help",
      t(generalLang, "general.wizard_help"),
    ),
  );
  const wizardButton = h(
    "button",
    "btn btn-sm",
    state.config.general.onboardingComplete === true
      ? t(generalLang, "general.wizard_open")
      : t(generalLang, "general.wizard_already_open"),
  );
  wizardButton.type = "button";
  wizardButton.id = "reopen-onboarding";
  wizardButton.disabled = state.config.general.onboardingComplete !== true;
  wizardButton.addEventListener("click", () => {
    onboardingStep = 0;
    onboardingNotice = null;
    closeSettings();
    void applyOnboardingPatch({ general: { onboardingComplete: false } });
  });
  wizardRow.append(wizardInfo, wizardButton);
  wizardGroup.append(wizardRow);
  if (canShowLevel("advanced")) panel.append(wizardGroup);
  addGroup(panel, lx("UYGULAMA BİLGİSİ"), [
    fInfo(lx("Sürüm"), state.appVersion),
    fInfo(lx("Ayar dosyası"), state.configPath),
    fInfo(lx("Veri akışı"), lx("Yerel · telemetri yok")),
  ]);

  // Backup and migration is always visible; the exported JSON never contains
  // API keys or proxy credentials and imports are validated atomically.
  const backupGroup = h("section", "settings-group");
  backupGroup.dataset.groupTitle = t(generalLang, "general.backup_group");
  backupGroup.append(h("div", "settings-group-title", t(generalLang, "general.backup_group")));
  const backupField = h("div", "field field-wide");
  const backupInfo = h("div", "field-info");
  backupInfo.append(
    h("span", "field-label", t(generalLang, "general.backup_label")),
    h(
      "span",
      "field-help",
      t(generalLang, "general.backup_help"),
    ),
  );
  const backupRow = h("div", "key-row config-transfer-row");
  const exportButton = h("button", "btn btn-sm", t(generalLang, "general.export"));
  exportButton.type = "button";
  exportButton.id = "config-export";
  exportButton.addEventListener("click", () => {
    void exportConfigThroughDialog();
  });
  const importButton = h("button", "btn btn-ghost btn-sm", t(generalLang, "general.import"));
  importButton.type = "button";
  importButton.id = "config-import";
  importButton.disabled = state.agent.running;
  importButton.title = state.agent.running
    ? t(generalLang, "general.import_busy_title")
    : "";
  importButton.addEventListener("click", () => {
    void importConfigThroughDialog();
  });
  backupRow.append(exportButton, importButton);
  backupField.append(backupInfo, backupRow);
  backupGroup.append(backupField);
  if (configTransferNotice) {
    backupGroup.append(
      h(
        "p",
        `tab-note config-transfer-note ${
          configTransferNotice.tone === "error" ? "integration-error" : "integration-ok"
        }`,
        configTransferNotice.text,
      ),
    );
  }
  panel.append(backupGroup);

  buildUpdateGroup(panel);

  const lang = activeLang();
  const uninstallGroup = h("section", "settings-group uninstall-group");
  uninstallGroup.dataset.groupTitle = t(lang, "general.group.uninstall");
  uninstallGroup.append(h("div", "settings-group-title", t(lang, "general.group.uninstall")));
  const uninstallRow = h("div", "field");
  const uninstallInfo = h("div", "field-info");
  uninstallInfo.append(
    h("span", "field-label", t(lang, "uninstall.label")),
    h("span", "field-help", t(lang, "uninstall.help")),
  );
  const uninstallBtn = h("button", "btn btn-danger btn-sm", t(lang, "uninstall.button"));
  uninstallBtn.type = "button";
  uninstallBtn.id = "uninstall-app-button";
  uninstallBtn.addEventListener("click", () => promptUninstall());
  uninstallRow.append(uninstallInfo, uninstallBtn);
  uninstallGroup.append(uninstallRow);
  panel.append(uninstallGroup);
}

async function exportConfigThroughDialog(): Promise<void> {
  setSaveStatus(lx("Dışa aktarma penceresi açılıyor…"), null);
  try {
    const result = await skyfall.exportConfigFile();
    if (result.ok) {
      configTransferNotice = {
        text: lxT("{{0}} kaydedildi. API anahtarları ve kimlik bilgileri dışa aktarılmadı.", [result.fileName]),
        tone: "ok",
      };
      setSaveStatus(lx("Yapılandırma dışa aktarıldı."), "ok");
    } else if (result.canceled) {
      setSaveStatus(lx("Dışa aktarma iptal edildi."), null);
    } else {
      const message = result.errors?.[0] ?? lx("Yapılandırma dışa aktarılamadı.");
      configTransferNotice = { text: message, tone: "error" };
      setSaveStatus(message, "error");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : lx("Yapılandırma dışa aktarılamadı.");
    configTransferNotice = { text: message, tone: "error" };
    setSaveStatus(message, "error");
  } finally {
    renderSettingsTab(true);
  }
}

async function importConfigThroughDialog(): Promise<void> {
  if (!state || state.agent.running) {
    setSaveStatus(lx("Görev çalışırken yapılandırma içe aktarılamaz."), "error");
    return;
  }
  setSaveStatus(lx("İçe aktarma penceresi açılıyor…"), null);
  try {
    const result = await skyfall.importConfigFile();
    if (result.ok) {
      configTransferNotice = {
        text: lxT("{{0}} içe aktarıldı. Eksik alanlar varsayılanlarla tamamlandı; API anahtarları kasada kaldı.", [result.fileName]),
        tone: "ok",
      };
      applyState(result.state);
      setSaveStatus(lx("Yapılandırma içe aktarıldı."), "ok");
    } else if (result.canceled) {
      setSaveStatus(lx("İçe aktarma iptal edildi."), null);
    } else {
      const message = result.errors?.[0] ?? lx("Yapılandırma içe aktarılamadı.");
      configTransferNotice = { text: message, tone: "error" };
      setSaveStatus(message, "error");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : lx("Yapılandırma içe aktarılamadı.");
    configTransferNotice = { text: message, tone: "error" };
    setSaveStatus(message, "error");
  } finally {
    renderSettingsTab(true);
  }
}

function capabilityShort(cap: ProviderCapabilityResult): string {
  if (cap.blocked) {
    return lxT("Test: engelli ({{0}})", [cap.errors[0] ?? lx("izin yok")]);
  }
  const parts = [cap.ok ? lx("Test: geçti") : lx("Test: başarısız")];
  if (cap.visionSupported === true) parts.push(lx("görüntü destekli"));
  else if (cap.visionSupported === false) parts.push(lx("görüntü yok"));
  else if (cap.textOk) parts.push(lx("görüntü bilinmiyor"));
  if (cap.latencyMs !== null) parts.push(`${cap.latencyMs} ms`);
  return parts.join(" · ");
}

function transportLabel(transport: ProviderTransport): string {
  switch (transport) {
    case "gateway":
      return "OpenCode gateway";
    case "auto":
      return lx("Otomatik (doğrudan → gateway)");
    case "direct":
      return lx("Doğrudan HTTP");
  }
}

const PROVIDER_BLOCKER_HINTS: Record<string, string> = {
  consent_required:
    "Bulut sağlayıcı izni kapalı; aşağıdaki “İZİNLER” bölümünden “Bulut sağlayıcı izni”ni açın.",
  missing_api_key: "API anahtarı tanımlı değil; API anahtarı alanına girip kaydedin.",
  host_not_allowed: "Alan adı ağ listesinde değil; Ağ ve Proxy sekmesinden ekleyin.",
  invalid_url: "Base URL geçerli bir http(s) adresi değil.",
  local_only: "Yalnızca yerel mod açık; Gizlilik sekmesinden kapatın.",
  missing_model: "Bu sağlayıcı için model seçilmedi; listeden veya elle bir model kimliği seçin.",
};

function providerBlockerHint(blockers: readonly { code: string }[]): string {
  const parts: string[] = [];
  for (const blocker of blockers) {
    const rawHint = PROVIDER_BLOCKER_HINTS[blocker.code];
    const hint = rawHint ? lx(rawHint) : undefined;
    if (hint && !parts.includes(hint)) parts.push(hint);
  }
  return parts.length > 0 ? lxT(" Kalan engel: {{0}}", [parts.join(" ")]) : "";
}

function providerSelectDisabled(_provider: ProviderSummary): boolean {
  // Keep offline local servers selectable so users can edit URL/port or fetch models.
  return false;
}

interface ProviderListEntry {
  profileId: string;
  summary?: ProviderSummary;
  discovered?: DiscoveredProvider;
}

function buildProviderEntries(): ProviderListEntry[] {
  if (!state) return [];
  const entries: ProviderListEntry[] = [];
  const seen = new Set<string>();
  const summaries = state.providers;
  for (const discovered of state.catalog.providers) {
    // Synthetic entries merged from a custom profile's fetched live list are
    // listed under that profile id, never aliased onto a catalog profile.
    if (discovered.profileId) {
      const owner = summaries.find((item) => item.id === discovered.profileId);
      if (owner && !seen.has(owner.id)) {
        seen.add(owner.id);
        const resolved = catalogProviderFor(owner, state.catalog);
        entries.push({
          profileId: owner.id,
          summary: owner,
          ...(resolved === undefined ? {} : { discovered: resolved }),
        });
      }
      continue;
    }
    const profileId =
      discovered.id === "opencode" && summaries.some((item) => item.id === "opencode-zen")
        ? "opencode-zen"
        : discovered.id;
    const matched = summaries.find((item) => item.id === profileId);
    // A user-added base-URL profile keeps its own model; the catalog entry
    // with the same id must not turn it into a catalog-gated provider.
    if (matched?.preset === "custom") continue;
    seen.add(profileId);
    entries.push({
      profileId,
      ...(matched === undefined ? {} : { summary: matched }),
      discovered,
    });
  }
  const rest = summaries
    .filter((provider) => !seen.has(provider.id))
    .sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      const aKnown = a.discovered ? 0 : 1;
      const bKnown = b.discovered ? 0 : 1;
      if (aKnown !== bKnown) return aKnown - bKnown;
      if (a.imageModels !== b.imageModels) return b.imageModels - a.imageModels;
      return a.name.localeCompare(b.name, "tr");
    });
  for (const provider of rest) {
    const discovered = catalogProviderFor(provider, state.catalog);
    entries.push({
      profileId: provider.id,
      summary: provider,
      ...(discovered === undefined ? {} : { discovered }),
    });
  }
  return entries;
}

async function chooseProviderFromCatalog(providerId: string): Promise<void> {
  setSaveStatus(lx("Sağlayıcı seçiliyor…"), null);
  try {
    const result = await skyfall.selectProvider(providerId);
    if (!result.ok) {
      setSaveStatus((result.errors[0] ?? lx("Sağlayıcı seçilemedi.")), "error");
      return;
    }
    modelSearchQuery = "";
    modelQueryProvider = null;
    applyState(result.state);
    setSaveStatus(lx("Sağlayıcı seçildi. Gerekiyorsa API anahtarını girip bir model seçin."), "ok");
  } catch (error) {
    setSaveStatus((error instanceof Error ? error.message : lx("Sağlayıcı seçilemedi.")), "error");
  }
}

async function chooseModelFromCatalog(providerId: string, modelId: string): Promise<void> {
  setSaveStatus(lx("Model seçiliyor…"), null);
  try {
    const result = await skyfall.selectModel(providerId, modelId);
    if (!result.ok) {
      setSaveStatus((result.errors[0] ?? lx("Model seçilemedi.")), "error");
      return;
    }
    applyState(result.state);
    setSaveStatus(lx("Model seçildi."), "ok");
  } catch (error) {
    setSaveStatus((error instanceof Error ? error.message : lx("Model seçilemedi.")), "error");
  }
}

async function refreshProviderModels(providerId: string, providerName: string): Promise<void> {
  modelsFetchingFor = providerId;
  setSaveStatus(lxT("{{0}} modelleri çekiliyor…", [providerName]), null);
  renderSettingsTab(true);
  try {
    const result = await skyfall.fetchProviderModels(providerId);
    applyState(result.state);
    if (!result.ok) {
      setSaveStatus((result.error ?? lx("Modeller çekilemedi.")), "error");
    } else {
      setSaveStatus(lxT("{{0}} model alındı.", [result.count]), "ok");
    }
  } catch (error) {
    setSaveStatus(
      (error instanceof Error ? error.message : lx("Modeller çekilemedi.")),
      "error",
    );
  } finally {
    modelsFetchingFor = null;
    renderSettingsTab(true);
  }
}

async function refreshCatalogFromUi(): Promise<void> {
  if (catalogRefreshing) return;
  catalogRefreshing = true;
  setSaveStatus(lx("OpenCode sağlayıcıları taranıyor…"), null);
  renderSettingsTab(true);
  try {
    const result = await skyfall.refreshCatalog();
    if (result.state) applyState(result.state);
    if (!result.ok) {
      setSaveStatus((result.errors[0] ?? lx("Sağlayıcı kataloğu yenilenemedi.")), "error");
    } else {
      setSaveStatus(lx("Sağlayıcı kataloğu güncellendi."), "ok");
    }
  } catch (error) {
    setSaveStatus(
      (error instanceof Error ? error.message : lx("Sağlayıcı kataloğu yenilenemedi.")),
      "error",
    );
  } finally {
    catalogRefreshing = false;
    renderSettingsTab(true);
  }
}

function buildProviderTab(panel: HTMLElement): void {
  if (!state) return;
  addIntro(
    panel,
    lx("OpenAI, Anthropic, Google Gemini, OpenRouter, NVIDIA, Groq, DeepSeek, Ollama, LM Studio veya özel Base URL ile çalışır. Yerleşik sağlayıcılar Skyfall anahtarı yoksa OpenCode gateway'i, varsa önce doğrudan bağlantıyı kullanır. API anahtarınızı kaydedin ve 'Modelleri çek' ile canlı model listesini alın; görüntü destekli modeller ekran görüntüsü alabilir, metin modelleri yerel OCR ve UIA ile çalışır."),
  );

  const catalog = state.catalog;
  const catalogGroup = h("section", "settings-group");
  const catalogBar = h("div", "catalog-bar");
  const catalogBarText = h("div", "catalog-bar-text");
  catalogBarText.append(
    h("div", "settings-group-title", lx("SAĞLAYICILAR · OPENCODE KATALOĞU")),
    h(
      "span",
      "catalog-meta",
      (catalog.providers.length > 0 ? lxT("{{0}} sağlayıcı · {{1}}", [catalog.providers.length, new Date(catalog.generatedAt).toLocaleString("tr-TR")]) : (catalog.error ? lx("Katalog alınamadı.") : lx("Katalog henüz yüklenmedi."))),
    ),
  );
  const refreshButton = h(
    "button",
    "btn btn-sm catalog-refresh",
    (catalogRefreshing ? lx("Taranıyor…") : lx("Kataloğu yenile")),
  );
  refreshButton.type = "button";
  refreshButton.id = "provider-refresh-catalog";
  refreshButton.disabled = catalogRefreshing;
  refreshButton.addEventListener("click", () => {
    void refreshCatalogFromUi();
  });
  catalogBar.append(catalogBarText, refreshButton);
  catalogGroup.append(catalogBar);
  if (catalog.error) {
    catalogGroup.append(h("p", "tab-note integration-error catalog-error", catalog.error));
  }
  const entries = buildProviderEntries();
  const providerList = h("div", "provider-list");
  if (entries.length === 0) {
    providerList.append(
      h(
        "p",
        "tab-note provider-empty",
        lx("Henüz sağlayıcı profili yok. OpenCode kurulumundaki sağlayıcıları ve modellerini almak için “Kataloğu yenile”ye basın."),
      ),
    );
  }
  for (const entry of entries) {
    const summary = entry.summary;
    const discovered = entry.discovered;
    if (!summary) {
      const card = h("button", "provider-card");
      card.type = "button";
      card.disabled = true;
      const top = h("div", "provider-card-top");
      const title = h("span", "provider-card-title");
      title.append(
        h("span", "provider-card-name", discovered?.name ?? entry.profileId),
        h("span", "provider-card-id mono", entry.profileId),
      );
      const flags = h("span", "provider-card-badges");
      flags.append(badge(lx("PROFİL YOK"), "danger"));
      top.append(title, flags);
      card.append(
        top,
        h(
          "span",
          "provider-card-meta",
          lxT("{{0}} model · Profil oluşturulamadı; “Kataloğu yenile”yi deneyin.", [(discovered?.models.length ?? 0)]),
        ),
      );
      providerList.append(card);
      continue;
    }
    const selectable = !providerSelectDisabled(summary);
    const card = h("button", `provider-card${summary.active ? " active" : ""}`);
    card.type = "button";
    card.dataset.providerId = summary.id;
    card.disabled = !summary.active && !selectable;
    card.setAttribute("aria-pressed", String(summary.active));
    const top = h("div", "provider-card-top");
    const title = h("span", "provider-card-title");
    title.append(
      h("span", "provider-card-name", summary.name),
      h("span", "provider-card-id mono", summary.id),
    );
    const flags = h("span", "provider-card-badges");
    if (summary.active) flags.append(badge(lx("ETKİN"), "info"));
    flags.append(badge((summary.local ? lx("YEREL") : lx("BULUT")), summary.local ? "mint" : "amber"));
    if (summary.vision) flags.append(badge(lx("GÖRÜŞ"), "info"));
    if (summary.capability?.latencyMs != null && summary.capability.ok) {
      flags.append(badge(`${Math.round(summary.capability.latencyMs)} ms`, "muted"));
    }
    if (discovered) {
      flags.append(
        badge(
          lxT("{{0}} MODEL", [discovered.models.length]),
          discovered.models.length > 0 ? "muted" : "amber",
        ),
      );
    }
    top.append(title, flags);
    card.append(top);
    const metaParts = [
      transportLabel(summary.transport),
      discovered
        ? summary.model
          ? lxT("seçili model: {{0}}", [summary.model])
          : lx("model seçilmedi")
        : lx("katalog dışı özel profil"),
    ];
    if (summary.local && discovered) {
      metaParts.push(
        summary.online === true
          ? lx("yerel sunucu çevrimiçi")
          : summary.online === false
            ? lx("yerel sunucu çevrimdışı")
            : lx("yerel sunucu bilinmiyor"),
      );
    }
    card.append(h("span", "provider-card-meta", metaParts.join(" · ")));
    if (discovered && discovered.models.length === 0) {
      card.append(
        h(
          "span",
          "provider-card-flag",
          lx("No catalog models yet — you can fetch models or type any model ID manually."),
        ),
      );
    } else if (summary.online === false) {
      card.append(
        h(
          "span",
          "provider-card-flag danger",
          lx("Local server is offline; start it and refresh."),
        ),
      );
    } else if (discovered && summary.modelImageCapable === false) {
      card.append(
        h(
          "span",
          "provider-card-flag",
          lx("Selected model runs in text/OCR mode (local Windows OCR + UIA targets)."),
        ),
      );
    } else if (!discovered) {
      card.append(
        h(
          "span",
          "provider-card-flag",
          lx("OpenCode kataloğunda yok; model adı profil ayarlarından elle girilir."),
        ),
      );
    }
    if (!summary.active && selectable) {
      card.addEventListener("click", () => {
        void chooseProviderFromCatalog(summary.id);
      });
    }
    providerList.append(card);
  }
  catalogGroup.append(providerList);
  panel.append(catalogGroup);

  const addGroupEl = h("section", "settings-group");
  addGroupEl.dataset.groupTitle = lx("SAĞLAYICI EKLE · BASE URL");
  addGroupEl.append(h("div", "settings-group-title", lx("SAĞLAYICI EKLE · BASE URL")));
  addGroupEl.append(
    h(
      "p",
      "tab-note",
      lx("Listede olmayan OpenAI veya Anthropic uyumlu bir sağlayıcıyı base URL'siyle ekleyin (yerel sunucu, proxy veya farklı bir API). Eklendiğinde etkin sağlayıcı olur ve alan adı ağ listesine eklenir. Bulut izni ve ekran karesi paylaşımı yalnızca siz işaretlerseniz verilir."),
    ),
  );
  const addFormRow = (label: string, help: string, control: HTMLElement): HTMLElement => {
    const row = h("div", "field field-wide");
    const info = h("div", "field-info");
    info.append(h("span", "field-label", label), h("span", "field-help", help));
    row.append(info, control);
    return row;
  };
  const addIdInput = h("input", "inp inp-text");
  addIdInput.id = "provider-add-id";
  addIdInput.type = "text";
  addIdInput.autocomplete = "off";
  addIdInput.spellcheck = false;
  addIdInput.placeholder = lx("örn. my-server veya nvidia-proxy");
  addIdInput.setAttribute("aria-label", lx("Sağlayıcı adı"));
  const addApiFormatSelect = h("select", "inp inp-select");
  addApiFormatSelect.id = "provider-add-api-format";
  addApiFormatSelect.setAttribute("aria-label", lx("API biçimi"));
  for (const [value, label] of [
    ["openai", lx("OpenAI uyumlu (/chat/completions)")],
    ["anthropic", lx("Anthropic Messages (/messages)")],
  ] as const) {
    const opt = h("option", "", label);
    opt.value = value;
    addApiFormatSelect.append(opt);
  }
  const addBaseUrlInput = h("input", "inp inp-text");
  addBaseUrlInput.id = "provider-add-base-url";
  addBaseUrlInput.type = "text";
  addBaseUrlInput.autocomplete = "off";
  addBaseUrlInput.spellcheck = false;
  addBaseUrlInput.placeholder = "https://api.example.com/v1";
  addBaseUrlInput.setAttribute("aria-label", lx("Sağlayıcı base URL"));
  const addModelInput = h("input", "inp inp-text");
  addModelInput.id = "provider-add-model";
  addModelInput.type = "text";
  addModelInput.autocomplete = "off";
  addModelInput.spellcheck = false;
  addModelInput.placeholder = lx("örn. gpt-4.1-mini veya qwen2.5vl:7b");
  addModelInput.setAttribute("aria-label", lx("Sağlayıcı modeli"));
  const addFetchModelsBtn = h("button", "btn btn-sm", lx("Modelleri çek"));
  addFetchModelsBtn.type = "button";
  addFetchModelsBtn.id = "provider-add-fetch-models";
  const addModelListSelect = h("select", "inp inp-select");
  addModelListSelect.id = "provider-add-model-list";
  addModelListSelect.hidden = true;
  addModelListSelect.setAttribute("aria-label", lx("Alınan modeller"));
  const addFetchStatus = h("span", "provider-fetch-status");
  addFetchStatus.hidden = true;
  const addModelWrap = h("div", "provider-add-fetch-row");
  addModelWrap.append(addModelInput, addFetchModelsBtn);
  const addModelStack = h("div", "provider-add-model-stack");
  addModelStack.append(addModelWrap, addModelListSelect, addFetchStatus);
  addModelListSelect.addEventListener("change", () => {
    if (addModelListSelect.value) {
      addModelInput.value = addModelListSelect.value;
    }
  });
  addFetchModelsBtn.addEventListener("click", () => {
    const baseUrl = addBaseUrlInput.value.trim();
    if (!baseUrl) {
      addFetchStatus.textContent = lx("Önce Base URL girin.");
      addFetchStatus.hidden = false;
      return;
    }
    addFetchModelsBtn.disabled = true;
    addFetchStatus.textContent = lx("Modeller alınıyor…");
    addFetchStatus.hidden = false;
    const apiKey = addApiKeyInput.value.trim();
    const apiFormat = addApiFormatSelect.value === "anthropic" ? "anthropic" : "openai";
    void skyfall
      .fetchModelsPreview({
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
        apiFormat,
      })
      .then((res) => {
        addFetchModelsBtn.disabled = false;
        if (!res.ok) {
          addModelListSelect.hidden = true;
          addFetchStatus.textContent = res.error ?? lx("Modeller alınamadı.");
          return;
        }
        if (res.models.length === 0) {
          addModelListSelect.hidden = true;
          addFetchStatus.textContent = lx("Sunucu model listesi döndürmedi.");
          return;
        }
        addModelListSelect.replaceChildren();
        for (const m of res.models) {
          const opt = document.createElement("option");
          opt.value = m.id;
          const tags: string[] = [];
          if (m.vision) tags.push("VISION");
          if (m.free) tags.push("FREE");
          opt.textContent = tags.length > 0 ? `${m.id} [${tags.join(" · ")}]` : m.id;
          addModelListSelect.append(opt);
        }
        addModelListSelect.hidden = false;
        if (!addModelInput.value.trim()) {
          const preferred = res.models.find((m) => m.vision) ?? res.models[0]!;
          addModelInput.value = preferred.id;
          addModelListSelect.value = preferred.id;
        }
        addFetchStatus.textContent = lxT("{{0}} model bulundu.", [res.models.length]);
      })
      .catch((err: unknown) => {
        addFetchModelsBtn.disabled = false;
        addModelListSelect.hidden = true;
        addFetchStatus.textContent = err instanceof Error ? err.message : lx("Modeller alınamadı.");
      });
  });
  const addApiKeyInput = h("input", "inp inp-text");
  addApiKeyInput.id = "provider-add-api-key";
  addApiKeyInput.type = "password";
  addApiKeyInput.autocomplete = "off";
  addApiKeyInput.spellcheck = false;
  addApiKeyInput.placeholder = (state.vault.persistent ? lx("Opsiyonel — DPAPI kasasına şifreli kaydedilir") : lx("Opsiyonel — oturum belleğinde tutulur"));
  addApiKeyInput.setAttribute("aria-label", lx("Sağlayıcı API anahtarı (opsiyonel)"));
  const addReasoningSelect = h("select", "inp inp-select");
  addReasoningSelect.id = "provider-add-reasoning-effort";
  addReasoningSelect.setAttribute("aria-label", t(activeLang(), "reasoning.label"));
  populateReasoningOptions(addReasoningSelect, activeLang(), "auto");

  const quickPresets: ReadonlyArray<{
    id: string;
    label: string;
    baseUrl: string;
    model: string;
    apiFormat: "openai" | "anthropic";
  }> = [
    { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1-mini", apiFormat: "openai" },
    { id: "anthropic", label: "Anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-20250514", apiFormat: "anthropic" },
    { id: "google", label: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-flash", apiFormat: "openai" },
    { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-2.5-flash", apiFormat: "openai" },
    { id: "nvidia", label: "NVIDIA", baseUrl: "https://integrate.api.nvidia.com/v1", model: "nvidia/nemotron-nano-12b-v2-vl", apiFormat: "openai" },
    { id: "groq", label: "Groq", baseUrl: "https://api.groq.com/openai/v1", model: "meta-llama/llama-4-scout-17b-16e-instruct", apiFormat: "openai" },
    { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", apiFormat: "openai" },
    { id: "mistral", label: "Mistral", baseUrl: "https://api.mistral.ai/v1", model: "pixtral-large-latest", apiFormat: "openai" },
    { id: "xai", label: "xAI", baseUrl: "https://api.x.ai/v1", model: "grok-2-vision-latest", apiFormat: "openai" },
    { id: "together", label: "Together", baseUrl: "https://api.together.xyz/v1", model: "meta-llama/Llama-4-Scout-17B-16E-Instruct", apiFormat: "openai" },
    { id: "fireworks", label: "Fireworks", baseUrl: "https://api.fireworks.ai/inference/v1", model: "accounts/fireworks/models/llama4-scout-instruct-basic", apiFormat: "openai" },
    { id: "cerebras", label: "Cerebras", baseUrl: "https://api.cerebras.ai/v1", model: "llama-3.3-70b", apiFormat: "openai" },
    { id: "huggingface", label: "HuggingFace", baseUrl: "https://router.huggingface.co/v1", model: "Qwen/Qwen2.5-VL-72B-Instruct", apiFormat: "openai" },
    { id: "ollama", label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5vl:7b", apiFormat: "openai" },
    { id: "lmstudio", label: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1", model: "", apiFormat: "openai" },
    { id: "custom", label: "Custom", baseUrl: "", model: "", apiFormat: "openai" },
  ];
  const presetBar = h("div", "provider-preset-bar");
  const existingIds = new Set(state.providers.map((p) => p.id));
  const uniqueIdFor = (base: string): string => {
    if (!existingIds.has(base)) return base;
    for (let i = 2; i < 100; i++) {
      const candidate = `${base}-${i}`;
      if (!existingIds.has(candidate)) return candidate;
    }
    return `${base}-${Date.now().toString(36)}`;
  };
  for (const preset of quickPresets) {
    const chip = h("button", "provider-preset-chip", preset.label);
    chip.type = "button";
    chip.dataset.presetTemplate = preset.id;
    chip.addEventListener("click", () => {
      addIdInput.value = uniqueIdFor(preset.id);
      addBaseUrlInput.value = preset.baseUrl;
      addModelInput.value = preset.model;
      addApiFormatSelect.value = preset.apiFormat;
      if (preset.baseUrl) addModelInput.focus();
      else addBaseUrlInput.focus();
    });
    presetBar.append(chip);
  }
  addGroupEl.append(presetBar);
  addGroupEl.append(
    addFormRow(
      lx("Sağlayıcı adı (kimlik)"),
      lx("Küçük harf, rakam, tire ve alt çizgi; örn. nvidia-proxy. Var olan bir kimlik kullanılamaz."),
      addIdInput,
    ),
    addFormRow(
      lx("API biçimi"),
      lx("OpenAI uyumlu sunucular (/chat/completions) veya Anthropic Messages (/messages)."),
      addApiFormatSelect,
    ),
    addFormRow(
      lx("Base URL"),
      lx("OpenAI/Anthropic uyumlu API kökü: örn. https://api.example.com/v1 veya http://127.0.0.1:11434/v1. Eksik /v1 otomatik denenir."),
      addBaseUrlInput,
    ),
    addFormRow(
      lx("Model"),
      lx("Sağlayıcının beklediği model kimliği; örn. gpt-4.1-mini veya qwen2.5vl:7b."),
      addModelStack,
    ),
    addFormRow(
      t(activeLang(), "reasoning.label"),
      t(activeLang(), "reasoning.help"),
      addReasoningSelect,
    ),
    addFormRow(
      lx("API anahtarı (opsiyonel)"),
      lx("Boş bırakılabilir; yerel sunucular çoğunlukla anahtar istemez. Girilirse düz metin diske yazılmaz, DPAPI kasasına kaydedilir."),
      addApiKeyInput,
    ),
  );
  const addConsentInput = h("input");
  addConsentInput.type = "checkbox";
  addConsentInput.id = "provider-add-consent";
  const addConsentSwitch = h("label", "switch");
  addConsentSwitch.append(addConsentInput, h("span", "track"));
  const addConsentRow = h("div", "field");
  const addConsentInfo = h("div", "field-info");
  addConsentInfo.append(
    h("span", "field-label", lx("Bulut sağlayıcı izni")),
    h(
      "span",
      "field-help",
      lx("Adres bulut (loopback dışı) ise istek gönderilmesine açıkça izin verir. İşaretlemezseniz sağlayıcı eklenir ama siz izin verene kadar çalıştırma engellenir."),
    ),
  );
  const addConsentControl = h("div", "field-control");
  addConsentControl.append(addConsentSwitch);
  addConsentRow.append(addConsentInfo, addConsentControl);
  addGroupEl.append(addConsentRow);
  const addFrameConsentInput = h("input");
  addFrameConsentInput.type = "checkbox";
  addFrameConsentInput.id = "provider-add-frames";
  const addFrameConsentSwitch = h("label", "switch");
  addFrameConsentSwitch.append(addFrameConsentInput, h("span", "track"));
  const addFrameConsentRow = h("div", "field");
  const addFrameConsentInfo = h("div", "field-info");
  addFrameConsentInfo.append(
    h("span", "field-label", lx("Ekran karelerini bu sağlayıcıya gönder")),
    h(
      "span",
      "field-help",
      lx("Ekran karelerini bu sağlayıcıya gönderir. Yerel (loopback) adreslerde yalnızca bu onay yeterlidir; bulut adreslerinde \"Bulut sağlayıcı izni\" de işaretlenmelidir. Bulut adresinde ikisi birlikte işaretlenirse Gizlilik sekmesindeki \"Bulutla kare paylaş\" da açılır."),
    ),
  );
  const addFrameConsentControl = h("div", "field-control");
  addFrameConsentControl.append(addFrameConsentSwitch);
  addFrameConsentRow.append(addFrameConsentInfo, addFrameConsentControl);
  addGroupEl.append(addFrameConsentRow);
  const addError = h("p", "tab-note integration-error");
  addError.hidden = true;
  addGroupEl.append(addError);
  const addActions = h("div", "key-row");
  const addSubmitButton = h("button", "btn btn-primary btn-sm", lx("Sağlayıcıyı ekle ve seç"));
  addSubmitButton.type = "button";
  addSubmitButton.id = "provider-add-submit";
  addActions.append(addSubmitButton);
  addGroupEl.append(addActions);
  const showAddError = (message: string): void => {
    addError.textContent = message;
    addError.hidden = false;
    setSaveStatus(message, "error");
  };
  const submitAddProvider = async (): Promise<void> => {
    addError.hidden = true;
    addError.textContent = "";
    const id = addIdInput.value.trim();
    const baseUrl = addBaseUrlInput.value.trim();
    const model = addModelInput.value.trim();
    if (!id) {
      showAddError(lx("Sağlayıcı adı gerekli."));
      addIdInput.focus();
      return;
    }
    if (!baseUrl) {
      showAddError(lx("Base URL gerekli."));
      addBaseUrlInput.focus();
      return;
    }
    if (!model) {
      showAddError(lx("Model adı gerekli."));
      addModelInput.focus();
      return;
    }
    const key = addApiKeyInput.value.trim();
    const chosenEffort: ReasoningEffort = isReasoningEffort(addReasoningSelect.value)
      ? addReasoningSelect.value
      : "auto";
    const apiFormat = addApiFormatSelect.value === "anthropic" ? "anthropic" : "openai";
    const input: AddProviderInput = {
      id,
      baseUrl,
      model,
      apiFormat,
      consent: addConsentInput.checked,
      consentToSendFrames: addFrameConsentInput.checked,
      reasoningEffort: chosenEffort,
      ...(key ? { apiKey: key } : {}),
    };
    addSubmitButton.disabled = true;
    addSubmitButton.textContent = lx("Ekleniyor…");
    try {
      const result = await skyfall.addProvider(input);
      if (!result.ok) {
        addSubmitButton.disabled = false;
        addSubmitButton.textContent = lx("Sağlayıcıyı ekle ve seç");
        showAddError((result.errors[0] ?? lx("Sağlayıcı eklenemedi.")));
        return;
      }
      addApiKeyInput.value = "";
      const added = result.state.providers.find((provider) => provider.active);
      applyState(result.state);
      modelSearchQuery = "";
      modelQueryProvider = null;
      renderSettingsTab(true);
      const hint = providerBlockerHint(added?.blockers ?? []);
      setSaveStatus(
        (hint ? lxT("Sağlayıcı eklendi ve etkinleştirildi.{{0}}", [hint]) : lx("Sağlayıcı eklendi ve etkinleştirildi. Bağlantıyı test edip çalıştırabilirsiniz.")),
        hint ? null : "ok",
      );
      // Populate the model list right away for a newly saved Base URL profile
      // when its endpoint is local, or cloud access is explicitly consented
      // and allowed. Unconsented cloud profiles stay untouched until the user
      // permits them and triggers "Modelleri çek".
      if (
        added &&
        added.preset === "custom" &&
        (added.local ||
          (addConsentInput.checked && !result.state.config.privacy.localOnly))
      ) {
        void refreshProviderModels(added.id, added.name);
      }
    } catch (error) {
      addSubmitButton.disabled = false;
      addSubmitButton.textContent = lx("Sağlayıcıyı ekle ve seç");
      showAddError((error instanceof Error ? error.message : lx("Sağlayıcı eklenemedi.")));
    }
  };
  addSubmitButton.addEventListener("click", () => {
    void submitAddProvider();
  });
  for (const input of [addIdInput, addBaseUrlInput, addModelInput, addApiKeyInput]) {
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      void submitAddProvider();
    });
  }
  panel.append(addGroupEl);

  const active = state.providers.find((provider) => provider.active);
  if (!active) {
    addNote(panel, lx("Etkin sağlayıcı profili bulunamadı."));
    return;
  }
  const discovered = catalogProviderFor(active, state.catalog);

  const summaryGroup = h("section", "settings-group");
  summaryGroup.append(h("div", "settings-group-title", lx("SEÇİLİ SAĞLAYICI")));
  const summaryWrap = h("div", "provider-summary-wrap");
  const summaryCard = h("div", "provider-card active provider-summary");
  const summaryTop = h("div", "provider-card-top");
  const summaryTitle = h("span", "provider-card-title");
  summaryTitle.append(
    h("span", "provider-card-name", active.name),
    h("span", "provider-card-id mono", active.id),
  );
  const summaryFlags = h("span", "provider-card-badges");
  summaryFlags.append(
    badge((active.local ? lx("YEREL") : lx("BULUT")), active.local ? "mint" : "amber"),
    badge(transportLabel(active.transport), active.transport === "gateway" ? "info" : "muted"),
  );
  if (active.reasoningEffort !== "auto") {
    summaryFlags.append(
      badge(lxT("THINKING · {{0}}", [active.reasoningEffort.toUpperCase()]), "info"),
    );
  }
  summaryTop.append(summaryTitle, summaryFlags);
  summaryCard.append(
    summaryTop,
    h(
      "span",
      "provider-card-meta",
      lxT("Model: {{0}} · {{1}}", [(active.model || lx("seçilmedi")), (active.baseUrl || lx("baseUrl yok (gateway)"))]),
    ),
  );
  if (active.blockers.length > 0) {
    const list = h("ul", "blocker-list padded");
    for (const blocker of active.blockers) {
      const li = h("li", "", blocker.message);
      if (blocker.code === "consent_required") {
        const quick = h("button", "btn btn-sm blocker-quick-btn", lx("Bulut iznini aç"));
        quick.type = "button";
        quick.addEventListener("click", () => {
          void savePatch({ privacy: { providerConsent: { [active.id]: true } } });
        });
        li.append(" ", quick);
      }
      list.append(li);
    }
    summaryCard.append(list);
  }
  if (active.preset === "custom") {
    const deleteRow = h("div", "key-row");
    const deleteButton = h("button", "btn btn-ghost btn-sm", lx("Sağlayıcıyı sil"));
    deleteButton.type = "button";
    deleteButton.id = "provider-remove-button";
    deleteButton.addEventListener("click", () => {
      const providerId = active.id;
      const providerName = active.name;
      openConfirm(
        lxT("{{0}} sağlayıcısı silinsin mi?", [providerName]),
        lx("Özel sağlayıcı profili, kayıtlı API anahtarı ve test sonucu kaldırılır. Bu işlem geri alınamaz."),
        lx("Sil"),
        () => {
          void (async () => {
            try {
              const result = await skyfall.removeProvider(providerId);
              if (!result.ok) {
                setSaveStatus((result.errors[0] ?? lx("Sağlayıcı silinemedi.")), "error");
                return;
              }
              applyState(result.state);
              renderSettingsTab(true);
              setSaveStatus(lx("Sağlayıcı silindi."), "ok");
            } catch (error) {
              setSaveStatus(
                (error instanceof Error ? error.message : lx("Sağlayıcı silinemedi.")),
                "error",
              );
            }
          })();
        },
      );
    });
    deleteRow.append(deleteButton);
    summaryCard.append(deleteRow);
  }
  summaryWrap.append(summaryCard);
  summaryGroup.append(summaryWrap);
  panel.append(summaryGroup);

  const keyGroup = h("section", "settings-group");
  keyGroup.append(h("div", "settings-group-title", lx("API ANAHTARI · DPAPI KASASI")));
  const keyVaultAvailable = state.vault.persistent === true;
  const keyVaultNote = keyVaultAvailable
    ? lx("Anahtar Windows DPAPI ile şifrelenmiş yerel kasada (vault.bin) saklanır; düz metin diske yazılmaz, ayar dosyasına veya günlüklere girmez.")
    : lx("Şifreli kasa kullanılamıyor; anahtar yalnızca bu oturumun belleğinde tutulur ve uygulama kapanınca silinir.");
  const isGoogleProfile = active.id === "google" || active.preset === "google";
  const autoBuiltin = active.transport === "auto" && active.preset !== "custom";
  const keyTransportNote =
    active.transport === "gateway"
      ? lx("Bu profil OpenCode gateway üzerinden çalışır ve OpenCode'un kendi kimlik bilgilerini kullanır; Skyfall kasasında anahtar gerekmez. İsterseniz yine de kaydedebilirsiniz. ")
      : autoBuiltin && !active.apiKeyConfigured
        ? lx("Skyfall kasasında anahtar yok; bu profil OpenCode gateway üzerinden OpenCode'un kimlik bilgileriyle çalışır. Doğrudan bağlantı için anahtar kaydedebilirsiniz. ")
        : isGoogleProfile
          ? lx("Google AI Studio anahtarı doğrudan Gemini API'ye (generativelanguage.googleapis.com/v1beta/openai) gider; aynı anahtar Gemini Live için de kullanılır. ")
          : active.local
            ? lx("Yerel sağlayıcılar çoğunlukla anahtar istemez; gerekirse ekleyebilirsiniz. ")
            : autoBuiltin
              ? lx("Otomatik aktarım: önce doğrudan sağlayıcı, başarısız olursa OpenCode gateway denenir. ")
              : "";
  const keyField = h("div", "field field-wide");
  const keyInfo = h("div", "field-info");
  const keyLabel = h(
    "span",
    "field-label",
    (isGoogleProfile ? lxT("{{0}} API anahtarı (AI Studio)", [active.name]) : lxT("{{0}} API anahtarı", [active.name])),
  );
  keyInfo.append(keyLabel, h("span", "field-help", `${keyTransportNote}${keyVaultNote}`));
  const keyRow = h("div", "key-row");
  const keyInput = h("input", "inp");
  keyInput.id = "provider-api-key-input";
  keyInput.type = "password";
  keyInput.autocomplete = "off";
  keyInput.spellcheck = false;
  keyInput.setAttribute("aria-label", lxT("{{0}} API anahtarı", [active.id]));
  keyInput.placeholder = (active.apiKeyConfigured ? lx("Yeni anahtar gir (mevcut anahtar gizli)") : (isGoogleProfile ? lx("AIza… (Google AI Studio API anahtarı)") : (keyVaultAvailable ? lx("API anahtarı (DPAPI kasasına şifreli kaydedilir)") : lx("Oturumluk anahtar (kaydedilmez)"))));
  const saveKeyButton = h(
    "button",
    "btn btn-sm",
    (active.apiKeyConfigured ? lx("Değiştir") : lx("Kaydet")),
  );
  saveKeyButton.type = "button";
  saveKeyButton.id = "provider-api-key-save";
  const clearKeyButton = h("button", "btn btn-ghost btn-sm", lx("Sil"));
  clearKeyButton.type = "button";
  clearKeyButton.id = "provider-api-key-clear";
  clearKeyButton.disabled = !active.apiKeyConfigured;

  const saveKey = async (): Promise<void> => {
    const raw = keyInput.value;
    keyInput.value = "";
    if (!raw.trim()) {
      setSaveStatus(lx("API anahtarı boş olamaz."), "error");
      return;
    }
    const providerId = active.id;
    try {
      const result = await skyfall.setApiKey(providerId, raw);
      if (!result.ok) {
        setSaveStatus((result.errors[0] ?? lx("Anahtar kaydedilemedi.")), "error");
        return;
      }
      applyState(result.state);
      const savedProvider = result.state.providers.find((provider) => provider.id === providerId);
      const keyHint = providerBlockerHint(savedProvider?.blockers ?? []);
      setSaveStatus(
        `${
          result.state.vault.persistent
            ? lx("Anahtar DPAPI kasasına kaydedildi.")
            : lx("Anahtar oturum belleğine alındı.")
        }${keyHint}`,
        keyHint ? null : "ok",
      );
      if (isEditingSettings()) renderSettingsTab(true);
    } catch (error) {
      setSaveStatus((error instanceof Error ? error.message : lx("Anahtar kaydedilemedi.")), "error");
    }
  };
  saveKeyButton.addEventListener("click", () => {
    void saveKey();
  });
  keyInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void saveKey();
    }
  });
  clearKeyButton.addEventListener("click", () => {
    const providerId = active.id;
    void skyfall
      .clearApiKey(providerId)
      .then((result) => {
        if (!result.ok) {
          setSaveStatus((result.errors[0] ?? lx("Anahtar silinemedi.")), "error");
          return;
        }
        applyState(result.state);
        setSaveStatus(
          (result.state.vault.persistent ? lx("Anahtar kasadan silindi.") : lx("Anahtar bellekten silindi.")),
          "ok",
        );
      })
      .catch((error: unknown) => {
        setSaveStatus(
          (error instanceof Error ? error.message : lx("Anahtar silinemedi.")),
          "error",
        );
      });
  });
  keyRow.append(keyInput, saveKeyButton, clearKeyButton);
  keyField.append(keyInfo, keyRow);
  keyGroup.append(keyField);
  const statusField = h("div", "field");
  const statusInfo = h("div", "field-info");
  statusInfo.append(
    h("span", "field-label", lx("Durum")),
    h(
      "span",
      "field-help",
      (active.apiKeyConfigured ? (state.vault.persistent ? lx("Anahtar şifreli kasada tanımlı.") : lx("Anahtar oturumda tanımlı.")) : (state.vault.error ? lxT("Kasa hatası: {{0}}", [state.vault.error]) : (active.transport === "gateway" || autoBuiltin ? lx("Anahtar tanımlı değil; OpenCode gateway kullanılır.") : lx("Anahtar tanımlı değil.")))),
    ),
  );
  statusField.append(statusInfo);
  keyGroup.append(statusField);
  panel.append(keyGroup);

  const modelGroup = h("section", "settings-group");
  const modelBar = h("div", "catalog-bar");
  const modelBarText = h("div", "catalog-bar-text");
  const modelsSourceLabel =
    active.modelsSource === "fetched"
      ? lx("canlı API")
      : active.modelsSource === "catalog"
        ? "katalog"
        : "";
  modelBarText.append(
    h(
      "div",
      "settings-group-title",
      (discovered ? lxT("MODELS · {{0}}", [discovered.models.length]) : lx("MODELS")),
    ),
    h(
      "span",
      "catalog-meta",
      (discovered ? lxT("{{0}}{{1}} chat models (vision & text/OCR)", [(modelsSourceLabel ? `${modelsSourceLabel} · ` : ""), discovered.models.length]) : lx("Fetch live models from the provider API or enter any model ID below.")),
    ),
  );
  const fetchingModels = modelsFetchingFor === active.id;
  const fetchModelsButton = h(
    "button",
    "btn btn-sm catalog-refresh",
    (fetchingModels ? lx("Çekiliyor…") : lx("Modelleri çek")),
  );
  fetchModelsButton.type = "button";
  fetchModelsButton.id = "provider-fetch-models";
  fetchModelsButton.disabled = fetchingModels;
  fetchModelsButton.addEventListener("click", () => {
    void refreshProviderModels(active.id, active.name);
  });
  modelBar.append(modelBarText, fetchModelsButton);
  modelGroup.append(modelBar);
  if (active.fetchError) {
    modelGroup.append(h("p", "tab-note integration-error", active.fetchError));
  }
  if (!discovered) {
    if (active.preset === "custom") {
      modelGroup.append(
        h(
          "p",
          "tab-note model-empty",
          lx("Özel sağlayıcı: model adını ve base URL'yi elle girip kaydedin. Görüntü desteği varsayılan olarak açıktır; kapatmak için gelişmiş profil ayarlarını kullanın."),
        ),
      );
    } else {
      modelGroup.append(
        h(
          "p",
          "tab-note model-empty",
          (state.catalog.error ? lxT("Katalog alınamadı: {{0}} Özel profillerde model alanını aşağıdaki profil ayarlarından düzenleyebilirsiniz.", [state.catalog.error]) : (active.id === "google" || active.preset === "google" ? lxT("Google Gemini doğrudan API ile çalışır; varsayılan model {{0}}. Görüntü destekli model listesini görmek için “Kataloğu yenile”ye basın; modeli gelişmiş profil ayarlarından da değiştirebilirsiniz.", [(active.model || lx("gemini-flash-latest"))]) : lx("Bu profil OpenCode kataloğunda bulunamadı. Görüntü destekli modelleri otomatik listelemek için “Kataloğu yenile”ye basın; özel profillerde model alanı aşağıdaki profil ayarlarındadır."))),
        ),
      );
    }
  } else if (discovered.models.length === 0) {
    modelGroup.append(
      h(
        "p",
        "tab-note model-empty",
        lx("No models listed yet. Click Fetch Models or enter any model ID below."),
      ),
    );
  } else {
    if (active.modelImageCapable === true) {
      modelGroup.append(
        h("div", "model-current", lxT("Selected model (vision): {{0}}", [active.model])),
      );
    } else {
      modelGroup.append(
        h(
          "div",
          "model-current",
          (active.model ? lxT("Selected model (text/OCR + UIA): {{0}}", [active.model]) : lx("Select a model below or enter any model ID manually.")),
        ),
      );
    }
    if (modelQueryProvider !== active.id) {
      modelSearchQuery = "";
      modelQueryProvider = active.id;
    }
    const searchRow = h("div", "model-search-row");
    const searchInput = h("input", "inp model-search");
    searchInput.id = "provider-model-search";
    searchInput.type = "text";
    searchInput.autocomplete = "off";
    searchInput.spellcheck = false;
    searchInput.placeholder = lxT("Search {{0}} models…", [discovered.models.length]);
    searchInput.setAttribute("aria-label", lx("Search models"));
    searchInput.value = modelSearchQuery;
    searchRow.append(searchInput);
    modelGroup.append(searchRow);
    const listWrap = h("div", "model-list");
    const renderModels = (): void => {
      listWrap.replaceChildren();
      const needle = modelSearchQuery.trim().toLocaleLowerCase("tr");
      const filtered = discovered.models.filter((model: DiscoveredModel) => {
        if (!needle) return true;
        return `${model.name} ${model.id}`.toLocaleLowerCase("tr").includes(needle);
      });
      if (filtered.length === 0) {
        listWrap.append(
          h("p", "tab-note model-empty", lx("No matching models found.")),
        );
        return;
      }
      for (const model of filtered) {
        const selected = active.model === model.id;
        const row = h("button", `model-row${selected ? " selected" : ""}`);
        row.type = "button";
        row.dataset.modelId = model.id;
        row.setAttribute("aria-pressed", String(selected));
        const mark = h("span", "model-mark", selected ? "✓" : "");
        const info = h("span", "model-info");
        info.append(h("span", "model-name", model.name), h("span", "model-id mono", model.id));
        const tags = h("span", "model-tags");
        if (model.vision !== false) tags.append(badge(lx("VISION"), "info"));
        else tags.append(badge(lx("TEXT"), "muted"));
        if (model.free) tags.append(badge(lx("FREE"), "mint"));
        if (selected) tags.append(badge(lx("SELECTED"), "info"));
        row.append(mark, info, tags);
        row.addEventListener("click", () => {
          if (selected) return;
          void chooseModelFromCatalog(active.id, model.id);
        });
        listWrap.append(row);
      }
    };
    searchInput.addEventListener("input", () => {
      modelSearchQuery = searchInput.value;
      modelQueryProvider = active.id;
      renderModels();
    });
    renderModels();
    modelGroup.append(listWrap);
  }
  if (active.preset === "custom") {
    const customModelRow = h("div", "model-search-row key-row");
    const customModelInput = h("input", "inp");
    customModelInput.id = "provider-custom-model-input";
    customModelInput.type = "text";
    customModelInput.autocomplete = "off";
    customModelInput.spellcheck = false;
    customModelInput.placeholder = lx("Model kimliği (örn. gpt-4o-mini)");
    customModelInput.setAttribute("aria-label", lx("Özel sağlayıcı modeli"));
    customModelInput.value = active.model;
    const customModelSave = h("button", "btn btn-sm", lx("Modeli kaydet"));
    customModelSave.type = "button";
    customModelSave.id = "provider-custom-model-save";
    const saveCustomModel = async (): Promise<void> => {
      const value = customModelInput.value.trim();
      if (!value) {
        setSaveStatus(lx("Model adı gerekli."), "error");
        return;
      }
      customModelSave.disabled = true;
      try {
        const result = await skyfall.selectModel(active.id, value);
        customModelSave.disabled = false;
        if (!result.ok) {
          setSaveStatus((result.errors[0] ?? lx("Model kaydedilemedi.")), "error");
          return;
        }
        applyState(result.state);
        renderSettingsTab(true);
        setSaveStatus(lx("Model kaydedildi."), "ok");
      } catch (error) {
        customModelSave.disabled = false;
        setSaveStatus((error instanceof Error ? error.message : lx("Model kaydedilemedi.")), "error");
      }
    };
    customModelSave.addEventListener("click", () => {
      void saveCustomModel();
    });
    customModelInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      void saveCustomModel();
    });
    customModelRow.append(customModelInput, customModelSave);
    modelGroup.append(customModelRow);
    const customUrlRow = h("div", "model-search-row key-row");
    const customUrlInput = h("input", "inp");
    customUrlInput.id = "provider-custom-base-url-input";
    customUrlInput.type = "text";
    customUrlInput.autocomplete = "off";
    customUrlInput.spellcheck = false;
    customUrlInput.placeholder = "https://api.example.com/v1";
    customUrlInput.setAttribute("aria-label", lx("Özel sağlayıcı base URL"));
    customUrlInput.value = active.baseUrl;
    const customUrlSave = h("button", "btn btn-ghost btn-sm", lx("Base URL kaydet"));
    customUrlSave.type = "button";
    customUrlSave.id = "provider-custom-base-url-save";
    customUrlSave.addEventListener("click", () => {
      const value = customUrlInput.value.trim();
      if (!value) {
        setSaveStatus(lx("Base URL gerekli."), "error");
        return;
      }
      const providerId = active.id;
      customUrlSave.disabled = true;
      void savePatch({ providers: { profiles: { [providerId]: { baseUrl: value } } } }).then(
        () => {
          renderSettingsTab(true);
        },
      );
    });
    customUrlRow.append(customUrlInput, customUrlSave);
    modelGroup.append(customUrlRow);
  } else {
    const manualModelRow = h("div", "model-search-row key-row");
    const manualModelInput = h("input", "inp");
    manualModelInput.id = "provider-manual-model-input";
    manualModelInput.type = "text";
    manualModelInput.autocomplete = "off";
    manualModelInput.spellcheck = false;
    manualModelInput.placeholder = lx("Any model ID (e.g. gpt-4o, deepseek-chat, llama-4-scout…)");
    manualModelInput.setAttribute("aria-label", lx("Manual model ID"));
    manualModelInput.value = active.model;
    const manualModelSave = h("button", "btn btn-ghost btn-sm", lx("Set model"));
    manualModelSave.type = "button";
    manualModelSave.id = "provider-manual-model-save";
    const saveManualModel = async (): Promise<void> => {
      const value = manualModelInput.value.trim();
      if (!value) {
        setSaveStatus(lx("Model ID is required."), "error");
        return;
      }
      manualModelSave.disabled = true;
      try {
        const result = await skyfall.selectModel(active.id, value);
        manualModelSave.disabled = false;
        if (!result.ok) {
          setSaveStatus((result.errors[0] ?? lx("Could not save model.")), "error");
          return;
        }
        applyState(result.state);
        renderSettingsTab(true);
        setSaveStatus(lxT("Model set: {{0}}", [value]), "ok");
      } catch (error) {
        manualModelSave.disabled = false;
        setSaveStatus((error instanceof Error ? error.message : lx("Could not save model.")), "error");
      }
    };
    manualModelSave.addEventListener("click", () => {
      void saveManualModel();
    });
    manualModelInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      void saveManualModel();
    });
    manualModelRow.append(manualModelInput, manualModelSave);
    modelGroup.append(manualModelRow);
  }
  panel.append(modelGroup);

  const reasoningLang = activeLang();
  const reasoningSupport = describeReasoningSupport({
    id: active.id,
    preset: active.preset,
    baseUrl: active.baseUrl,
    model: active.model,
  });
  const reasoningGroup = h("section", "settings-group");
  reasoningGroup.dataset.groupTitle = t(reasoningLang, "reasoning.title");
  reasoningGroup.append(h("div", "settings-group-title", t(reasoningLang, "reasoning.title")));
  const reasoningField = h("div", "field field-wide");
  const reasoningInfo = h("div", "field-info");
  reasoningInfo.append(
    h("span", "field-label", t(reasoningLang, "reasoning.label")),
    h("span", "field-help", t(reasoningLang, "reasoning.help")),
  );
  const reasoningSelect = h("select", "inp inp-select");
  reasoningSelect.id = "provider-reasoning-effort";
  reasoningSelect.setAttribute("aria-label", t(reasoningLang, "reasoning.label"));
  populateReasoningOptions(reasoningSelect, reasoningLang, active.reasoningEffort);
  reasoningSelect.addEventListener("change", () => {
    const nextEffort = reasoningSelect.value;
    if (!isReasoningEffort(nextEffort)) return;
    void saveReasoningEffort(active.id, nextEffort);
  });
  reasoningField.append(reasoningInfo, reasoningSelect);
  reasoningGroup.append(
    reasoningField,
    h("p", "tab-note", t(reasoningLang, reasoningSupport.hintKey)),
  );
  panel.append(reasoningGroup);

  const capGroup = h("section", "settings-group");
  capGroup.append(h("div", "settings-group-title", lx("BAĞLANTI VE YETENEK TESTİ")));
  const cap = active.capability;
  if (cap) {
    const tristate = (value: boolean | null, yes: string, no: string): string =>
      value === true ? yes : value === false ? no : lx("Bilinmiyor");
    const rows: Array<[string, string]> = [
      [lx("Son test"), new Date(cap.checkedAt).toLocaleString(uiLocale(activeLang()))],
      [lx("Sonuç"), cap.blocked ? lx("Engelli") : cap.ok ? lx("Başarılı") : lx("Başarısız")],
      [lx("Erişim"), tristate(cap.reachable, lx("Açık"), lx("Kapalı (ağ hatası)"))],
      [lx("Kimlik doğrulama"), tristate(cap.authOk, lx("Kabul edildi"), lx("Reddedildi"))],
      [lx("Metin akışı"), cap.textOk ? lx("Çalışıyor") : lx("Başarısız")],
      [lx("Görüntü (vision)"), tristate(cap.visionSupported, lx("Destekliyor"), lx("Desteklemiyor"))],
      [lx("Model listede"), tristate(cap.modelListed, lx("Evet"), lx("Hayır"))],
      [lx("İlk yanıt gecikmesi"), cap.latencyMs !== null ? `${cap.latencyMs} ms` : "—"],
      [lx("Toplam süre"), `${cap.durationMs} ms`],
    ];
    for (const [label, value] of rows) {
      const row = h("div", "field field-wide field-readonly");
      const info = h("div", "field-info");
      info.append(h("span", "field-label", label));
      if (label === lx("Sonuç") && cap.blockers.length > 0) {
        info.append(h("span", "field-help", cap.blockers.map((b) => b.message).join(" · ")));
      }
      row.append(info, h("span", "readonly-value", value));
      capGroup.append(row);
    }
    if (cap.errors.length > 0) {
      capGroup.append(h("p", "tab-note cap-note", lxT("Hatalar: {{0}}", [cap.errors.join(" · ")])));
    }
    if (cap.visionError && cap.visionSupported !== true) {
      capGroup.append(h("p", "tab-note cap-note", lxT("Görüntü testi: {{0}}", [cap.visionError])));
    }
  } else {
    capGroup.append(
      h(
        "p",
        "tab-note cap-note",
        lx("Bu profil için henüz test çalıştırılmadı. Test yalnızca sabit bir metin istemi ve sentetik 64×64 PNG gönderir; göreviniz, ekran kareleriniz veya yazdıklarınız gönderilmez. Bulut profilleri için izin, API anahtarı ve ağ listesi kuralları önce yerelde denetlenir."),
      ),
    );
  }
  const testBtn = h(
    "button",
    "btn btn-sm cap-test-btn",
    (cap ? lx("Yeniden test et") : lx("Bağlantıyı test et")),
  );
  testBtn.type = "button";
  testBtn.id = "provider-test-button";
  testBtn.addEventListener("click", () => {
    const providerId = active.id;
    testBtn.disabled = true;
    testBtn.textContent = lx("Test ediliyor…");
    void skyfall
      .testProvider(providerId)
      .then((result) => {
        if (result.state) {
          applyState(result.state);
        } else {
          testBtn.disabled = false;
          testBtn.textContent = lx("Bağlantıyı test et");
        }
        if (result.ok) {
          setSaveStatus(lx("Sağlayıcı testi geçti."), "ok");
        } else {
          const capHint = result.capability?.blocked
            ? providerBlockerHint(result.capability.blockers)
            : "";
          setSaveStatus(
            `${result.errors[0] ?? lx("Sağlayıcı testi başarısız.")}${capHint}`,
            "error",
          );
        }
      })
      .catch((error: unknown) => {
        testBtn.disabled = false;
        testBtn.textContent = lx("Bağlantıyı test et");
        setSaveStatus((error instanceof Error ? error.message : lx("Test çalıştırılamadı.")), "error");
      });
  });
  capGroup.append(testBtn);
  panel.append(capGroup);

  addGroup(panel, lx("İZİNLER"), [
    {
      label: lx("Bulut sağlayıcı izni"),
      help: (active.consentRequired ? lx("Bu sağlayıcıya istek gönderilmesine açıkça izin verir. İzin verilmeden çalıştırma engellenir.") : lx("Yerel uç nokta için bulut izni gerekmez; yine de kayıt tutulur.")),
      type: "toggle",
      get: () =>
        state ? readPath(state.config, `privacy.providerConsent.${active.id}`) === true : false,
      patch: (value) => buildPatch(`privacy.providerConsent.${active.id}`, value),
    },
    fToggle(lx("Ekran karelerini bu sağlayıcıya gönder"), `providers.profiles.${active.id}.consentToSendFrames`, {
      help: active.local
        ? lxT("Yerel (loopback) sağlayıcıda ekran kareleri için yalnızca bu izin gerekir. Şu an: {{0}}.", [(active.framesAllowed ? lx("paylaşım izinli") : lx("paylaşım kapalı"))])
        : lxT("Etkili olması için \"Bulut sağlayıcı izni\", Gizlilik sekmesindeki \"Bulutla kare paylaş\" ve açık alan adı gerekir. Şu an: {{0}}.", [(active.framesAllowed ? lx("paylaşım izinli") : lx("paylaşım kapalı"))]),
    }),
  ]);

  addGroup(panel, lx("YEDEKLEME"), [
    fLines(lx("Yedek sağlayıcılar (sırayla)"), "providers.fallback", {
      level: "advanced",
      placeholder: "ollama\ndeepseek",
      help: lx("Aktif sağlayıcı ilk yanıt gelmeden başarısız olursa (ağ hatası, HTTP hatası, zaman aşımı) bu profiller sırayla denenir. Yalnızca yerel mod, izin, API anahtarı ve ağ listesi kurallarını geçen profiller kullanılabilir. Boşsa yedek denenmez."),
    }),
  ], { level: "advanced" });

  const base = `providers.profiles.${active.id}`;
  const presetOptions: SelectOption[] = [
    { value: "opencode-zen", label: lx("OpenCode Zen") },
    { value: "deepseek", label: lx("DeepSeek") },
    { value: "ollama", label: lx("Ollama (yerel)") },
    { value: "google", label: lx("Google Gemini (AI Studio)") },
    { value: "custom", label: lx("Özel (OpenAI uyumlu)") },
  ];
  if (!presetOptions.some((option) => option.value === active.preset)) {
    presetOptions.unshift({
      value: active.preset,
      label: `${discovered?.name ?? active.name} (${active.preset})`,
    });
  }
  addGroup(panel, lxT("PROFİL AYARLARI · {{0}}", [active.name.toLocaleUpperCase(uiLocale(activeLang()))]), [
    fSelect(lx("Taşıma"), `${base}.transport`, [
      { value: "auto", label: lx("Otomatik (doğrudan → gateway)") },
      { value: "direct", label: lx("Doğrudan HTTP") },
      { value: "gateway", label: lx("OpenCode gateway") },
    ], {
      level: "advanced",
      help: lx("Doğrudan HTTP, sağlayıcıya Skyfall API anahtarıyla gider. OpenCode gateway, OpenCode'un kendi kimlik bilgilerini kullanır ve Skyfall kasasında anahtar istemez. Otomatik önce doğrudanı dener, ilk parça gelmeden hata olursa gateway'e düşer; yerleşik profillerde Skyfall anahtarı yoksa doğrudan gateway'den başlar."),
    }),
    {
      label: lx("API biçimi"),
      help: lx("OpenAI uyumlu uç noktalar veya Anthropic Messages API biçimi."),
      type: "select",
      level: "basic",
      options: [
        { value: "openai", label: lx("OpenAI uyumlu (/chat/completions)") },
        { value: "anthropic", label: lx("Anthropic Messages (/messages)") },
      ],
      get: () =>
        active.apiFormat === "anthropic" ||
        active.preset === "anthropic" ||
        active.id === "anthropic"
          ? "anthropic"
          : "openai",
      patch: (value) => buildPatch(`${base}.apiFormat`, value === "anthropic" ? "anthropic" : "openai"),
    },
    fSelect(lx("Ön ayar"), `${base}.preset`, presetOptions, {
      level: "expert",
      help: lx("Profilin sağlayıcı ailesi; katalog eşlemesi ve varsayılan alanlar bu ön ayardan türetilir."),
    }),
    fText(lx("Base URL"), `${base}.baseUrl`, {
      level: "basic",
      help: lx("Sürüm segmentini içermeli: örn. https://api.openai.com/v1, https://api.anthropic.com/v1, https://generativelanguage.googleapis.com/v1beta/openai veya http://127.0.0.1:11434/v1"),
    }),
    fText(lx("Model"), `${base}.model`, {
      level: "basic",
      help: lx("İstediğiniz herhangi bir model kimliğini doğrudan yazabilirsiniz."),
    }),
    fToggle(lx("Yerel uç nokta"), `${base}.local`, {
      level: "advanced",
      help: lx("Yalnızca loopback (127.0.0.1 / localhost) adresleri gerçekten yerel sayılır; uzak adres bulut kuralına tabidir."),
    }),
    fToggle(lx("Görüntü (vision) desteği"), `${base}.vision`, {
      level: "advanced",
      help: lx("Katalog veya canlı API modeli görüntü girdisini destekliyorsa otomatik açılır. Kapatılırsa planlayıcı yalnızca metin ve yerel algı durumunu kullanır."),
    }),
    fSelect(t(activeLang(), "reasoning.label"), `${base}.reasoningEffort`, reasoningOptions(activeLang()), {
      level: "basic",
      help: t(activeLang(), "reasoning.help"),
    }),
    fNumber(lx("Maks. çıktı token"), `${base}.maxTokens`, { level: "expert", min: 64, max: 32768, step: 1 }),
    fNumber(lx("Sıcaklık"), `${base}.temperature`, { level: "expert", min: 0, max: 2, step: 0.05 }),
  ], { level: "basic" });

  if (active.blockers.length > 0) {
    const warn = h("section", "settings-group");
    warn.append(h("div", "settings-group-title", lx("AKTİF ENGELLER")));
    const list = h("ul", "blocker-list padded");
    for (const blocker of active.blockers) list.append(h("li", "", blocker.message));
    warn.append(list);
    panel.append(warn);
  }
}

function buildCaptureTab(panel: HTMLElement): void {
  addIntro(
    panel,
    lx("Yakalama hattı 45–60 FPS için yerel çalışır; kareler halka tamponda RAM'de tutulur ve karar modellerine ham 60 FPS akış gönderilmez."),
  );
  addGroup(panel, lx("YAKALAMA ARKA UCU"), [
    fSelect(
      lx("Arka uç"),
      "capture.backend",
      [
        { value: "auto", label: lx("Otomatik (DXGI → GDI)") },
        { value: "dxgi", label: lx("DXGI Desktop Duplication") },
        { value: "gdi", label: lx("GDI BitBlt (yedek)") },
        { value: "desktop_capturer", label: lx("Desktop Capturer (P1)") },
      ],
      { level: "advanced", help: lx("DXGI önerilir; kilit ekranı veya GPU kaybında GDI'ya düşer.") },
    ),
    fNumber(lx("Hedef FPS"), "capture.targetFps", {
      level: "advanced",
      min: 1,
      max: 120,
      step: 1,
      unit: "FPS",
      help: lx("Yerel yakalama hedefi (P0 doğrulaması 60 FPS)."),
    }),
    fNumber(lx("Kare bütçesi"), "capture.frameBudgetMs", {
      level: "advanced",
      min: 1,
      max: 100,
      step: 1,
      unit: "ms",
      help: lx("16 ms = 60 FPS bütçesi."),
    }),
    fNumber(lx("Azami genişlik"), "capture.maxWidth", { level: "expert", min: 160, max: 7680, step: 1, unit: "px" }),
    fNumber(lx("Azami yükseklik"), "capture.maxHeight", { level: "expert", min: 120, max: 4320, step: 1, unit: "px" }),
  ], { level: "advanced" });
  addGroup(panel, lx("TAMPON VE KALİTE"), [
    fNumber(lx("JPEG kalitesi"), "capture.jpegQuality", { level: "expert", min: 10, max: 100, step: 1 }),
    fNumber(lx("Değişim eşiği"), "capture.diffThreshold", {
      level: "expert",
      min: 0,
      max: 1,
      step: 0.005,
      help: lx("İki kare arasındaki fark bu oranın altındaysa değişmemiş sayılır."),
    }),
    fNumber(lx("Halka tampon kare"), "capture.ringBufferFrames", { level: "expert", min: 1, max: 240, step: 1 }),
    fToggle(lx("Kareleri diske kaydet"), "capture.saveFrames", {
      level: "expert",
      help: lx("Varsayılan kapalı. Açılsa bile kayıt yalnızca açık rıza ile ve şifreli kasada yapılır (P1)."),
    }),
  ], { level: "expert" });
}

function buildVisionTab(panel: HTMLElement): void {
  addIntro(
    panel,
    lx("Set-of-Mark hedef kimlikleri ve yerel OCR ayarları. Bulut modeller yalnızca özet durum ve hedef listesi görür."),
  );
  addGroup(panel, lx("HEDEFLER"), [
    fToggle(lx("Set-of-Mark hedef kimlikleri"), "vision.somEnabled", {
      level: "advanced",
      help: lx("Hedeflere e1, e2… kimlikleri atanır; tıklamalar taze karede yeniden doğrulanır."),
    }),
    fToggle(lx("Görsel hedef etiketleri (Set-of-Mark)"), "vision.somOverlay", {
      level: "advanced",
      help: lx("Ekran görüntüsüne yüksek kontrastlı numara rozetleri çizerek modelin doğru düğmeyi seçmesini hızlandırır."),
    }),
    fNumber(lx("Azami hedef sayısı"), "vision.somMaxTargets", { level: "expert", min: 1, max: 500, step: 1 }),
  ], { level: "advanced" });
  addGroup(panel, lx("YEREL METİN TANIMA"), [
    fToggle(lx("OCR etkin"), "vision.ocrEnabled", {
      level: "advanced",
      help: lx("Windows OCR yerel çalışır; ekran görüntüsü diskine yazılmaz ve buluta gönderilmez."),
    }),
    fSelect(lx("OCR arka ucu"), "vision.ocrBackend", [
      { value: "off", label: lx("Kapalı") },
      { value: "windows", label: lx("Windows OCR (yerel)") },
      { value: "tesseract", label: lx("Tesseract (yerel · bağlı değil)") },
    ], { level: "expert" }),
    fNumber(lx("Analiz sıklığı"), "vision.analyzeHz", {
      level: "advanced",
      min: 0.1,
      max: 30,
      step: 0.1,
      unit: "Hz",
      help: lx("Bulut planlayıcı sıklığından bağımsız yerel görü analizi."),
    }),
  ], { level: "advanced" });
  addNote(panel, lx("Güvenli alan (şifre) tespiti OCR'dan bağımsızdır; güvenli alan işaretlendiğinde yazma eylemleri yerel politikayla engellenir. OCR metni yalnızca hedef listesi ve ekran metnine eklenir; bulut sağlayıcıya çerçeve gönderilmez."));
}

async function submitGeminiKey(input: HTMLInputElement): Promise<void> {
  if (geminiKeyBusy) return;
  const key = input.value.trim();
  input.value = "";
  if (!key) {
    geminiKeyNotice = { text: lx("API anahtarı boş olamaz."), tone: "error" };
    renderSettingsTab(true);
    return;
  }
  geminiKeyBusy = true;
  geminiKeyNotice = null;
  renderSettingsTab(true);
  try {
    const result = await skyfall.setVoiceKey(key);
    if (!result.ok) {
      geminiKeyNotice = {
        text: (result.errors[0] ?? lx("Gemini API anahtarı kaydedilemedi.")),
        tone: "error",
      };
    } else {
      applyState(result.state);
      geminiKeyNotice = {
        text: (result.state.vault.persistent ? lx("Gemini API anahtarı DPAPI kasasına kaydedildi.") : lx("Gemini API anahtarı oturum belleğine alındı (kasa yok).")),
        tone: "ok",
      };
    }
  } catch (error) {
    geminiKeyNotice = {
      text: (error instanceof Error ? error.message : lx("Gemini API anahtarı kaydedilemedi.")),
      tone: "error",
    };
  } finally {
    geminiKeyBusy = false;
    renderSettingsTab(true);
  }
}

async function clearGeminiKey(): Promise<void> {
  if (geminiKeyBusy) return;
  geminiKeyBusy = true;
  geminiKeyNotice = null;
  renderSettingsTab(true);
  try {
    const result = await skyfall.clearVoiceKey();
    if (!result.ok) {
      geminiKeyNotice = {
        text: (result.errors[0] ?? lx("Gemini API anahtarı silinemedi.")),
        tone: "error",
      };
    } else {
      applyState(result.state);
      geminiKeyNotice = { text: lx("Gemini API anahtarı kasadan silindi."), tone: "ok" };
    }
  } catch (error) {
    geminiKeyNotice = {
      text: (error instanceof Error ? error.message : lx("Gemini API anahtarı silinemedi.")),
      tone: "error",
    };
  } finally {
    geminiKeyBusy = false;
    renderSettingsTab(true);
  }
}

function buildVoiceTab(panel: HTMLElement): void {
  if (!state) return;
  const voice = state.voice;
  const live = voice.live;
  const whisper = voice.whisper;
  const gem = voice.gemini;
  const activeLevel = effectiveSettingsLevel();
  const sttStatus = `${voice.stt.backend} · ${voice.stt.mode}${voice.stt.available ? "" : lx(" · kullanılamıyor")}`;
  const ttsStatus = `${voice.tts.backend} · ${voice.tts.mode}${voice.tts.available ? "" : lx(" · kapalı")}`;
  const liveStatus = !voice.enabled
    ? lx("kapalı")
    : live.active
      ? lxT("etkin · {{0}}{{1}}", [livePhaseLabel(live.phase).replace("…", ""), (live.backend === "gemini" ? lx(" · Gemini Live") : live.backend === "local" ? lx(" · yerel Whisper") : "")])
      : live.available
        ? lx("hazır")
        : !voice.liveMode
          ? lx("kapalı (tek seferlik sesli komut)")
          : state.config.voice.liveBackend === "gemini" || state.config.voice.liveBackend === "auto"
            ? !gem.permitted && !gem.keyConfigured
              ? lx("Gemini için API anahtarı ve bulut ses izni gerekli")
              : !gem.keyConfigured
                ? lx("Gemini API anahtarı yok")
                : !gem.permitted
                  ? lx("Gemini bulut ses izni yok")
                  : lx("kullanılamıyor")
            : voice.stt.mode !== "local_whisper"
              ? lx("yerel Whisper seçili değil")
              : lx("kullanılamıyor");
  const geminiStatus = gem.active
    ? lxT("etkin · {{0}}", [gem.model])
    : gem.error
      ? lxT("hazır değil · {{0}}", [gem.error])
      : gem.permitted && gem.keyConfigured
        ? lxT("hazır · {{0}}", [gem.model])
        : !gem.keyConfigured && !gem.permitted
          ? lx("API anahtarı yok · bulut ses izni yok")
          : !gem.keyConfigured
            ? lx("API anahtarı yok")
            : lx("bulut ses izni yok");
  const whisperProgress = whisperSetupText(whisper);
  const whisperStatus = whisper.ready
    ? lxT("hazır · {{0}}", [whisper.model])
    : whisper.installed
      ? lx("kurulu · ilk komutta başlatılır")
      : whisperProgress.text
        ? whisperProgress.text.replace("Yerel Whisper ", "")
        : lx("kurulu değil (ilk canlı oturumda otomatik kurulur)");
  const mb = (bytes: number) => (Math.max(0, bytes) / 1048576).toFixed(1);
  const duckInfo = voice.duck;
  const duckPercent = Math.round(duckInfo.volume * 100);
  const duckReasonText =
    duckInfo.reason === "speaking"
      ? lx("Skyfall konuşuyor")
      : duckInfo.reason === "pc_audio"
        ? lx("PC sesi duymayı engelliyor")
        : duckInfo.reason === "listening"
          ? lx("komut işleniyor")
          : duckInfo.reason === "restoring"
            ? lx("geri açılıyor")
            : "";
  const duckStatus = !duckInfo.enabled
    ? lx("kapalı")
    : duckInfo.ducked
      ? lxT("PC sesi kısıldı · %{{0}}{{1}}", [duckPercent, (duckReasonText ? ` · ${duckReasonText}` : "")])
      : duckInfo.error
        ? lxT("kısılamadı · {{0}}", [duckInfo.error])
        : duckInfo.active
          ? duckInfo.available
            ? duckInfo.reason === "pc_audio"
              ? lx("kısma hazırlanıyor…")
              : duckReasonText
                ? lxT("kısma sırası bekliyor · {{0}}", [duckReasonText])
                : lx("kısma sırası bekliyor")
            : lx("yardımcı hazır değil")
          : duckInfo.available
            ? lx("izleniyor")
            : lx("yardımcı hazır değil");

  addIntro(
    panel,
    lx("Canlı ses tüm modellerde çalışır. Yerel modda mikrofon sesi bu bilgisayarda Whisper ile yazıya çevrilir ve ajan yanıtı seslendirilir; ses ve metin bilgisayardan çıkmaz. Gemini Live seçilip izin verildiğinde ses canlı akış olarak Google'a gider."),
  );
  const statusFields: FieldDef[] = [
    fInfo(
      lx("Dinleme"),
      live.active
        ? livePhaseLabel(live.phase).replace("…", "")
        : voice.listening
          ? lx("dinliyor (tek seferlik)")
          : voice.enabled
            ? lx("bekliyor")
            : lx("kapalı"),
    ),
    fInfo(lx("Canlı ses"), liveStatus),
    fInfo(lx("Gemini Live"), geminiStatus),
    fInfo(lx("Yerel Whisper"), whisperStatus),
    fInfo(lx("Konuşma tanıma motoru"), sttStatus),
    fInfo(lx("Seslendirme motoru"), voice.speaking ? lxT("{{0}} · konuşuyor", [ttsStatus]) : ttsStatus),
    fInfo(lx("Akıllı PC sesi kısma"), duckStatus),
    fInfo(
      lx("Bas-konuş kısayolu"),
      `${voice.hotkey} · ${voice.hotkeyRegistered ? lx("kayıtlı") : lx("kayıtlı değil")}${
        voice.hotkeyError ? ` · ${voice.hotkeyError}` : ""
      }`,
    ),
    fInfo(
      lx("Mikrofon aç/kapat kısayolu"),
      `${voice.micHotkey} · ${voice.micHotkeyRegistered ? lx("kayıtlı") : lx("kayıtlı değil")}${
        voice.micHotkeyError ? ` · ${voice.micHotkeyError}` : ""
      }`,
    ),
  ];
  if (voice.stt.error) statusFields.push(fInfo(lx("STT hatası"), voice.stt.error));
  if (voice.tts.error) statusFields.push(fInfo(lx("TTS hatası"), voice.tts.error));
  addGroup(panel, lx("CANLI DURUM"), statusFields);

  addGroup(panel, lx("CANLI SES"), [
    fToggle(lx("Canlı ses modu (sürekli dinleme)"), "voice.liveMode", {
      help: lx("Tüm modellerde çalışır: konuşmanız yerel Whisper ile yazıya dökülür, ajan yanıtlar, yanıt seslendirilir ve siz durdurana kadar mikrofon açık kalır."),
    }),
    fToggle(lx("Otomatik sesli yanıt"), "voice.speakReplies", {
      help: lx("Yanıtlar otomatik seslendirilir; kapatırsanız yalnızca yazılı yanıt görürsünüz. Ana ekrandaki 'Sesli yanıt' düğmesi de bu ayarı değiştirir."),
    }),
    fToggle(lx("Mikrofon açıkken efektler"), "voice.effects", {
      help: lx("Mikrofon açılışında, konuşma algılanınca ve komut gönderilince yumuşak sesli ipuçları; canlı dalga ve ışık geri bildirimi."),
    }),
    fToggle(lx("Söz kesme (barge-in)"), "voice.bargeIn", {
      level: "advanced",
      help: lx("Skyfall konuşurken siz konuşmaya başlarsanız seslendirme durur, çalışan görev iptal edilir ve yeni komut dinlenir."),
    }),
    fToggle(lx("Anlık altyazı (partial)"), "voice.livePartials", {
      level: "advanced",
      help: lx("Konuşurken son 5 saniyeden ara metin yakalanır; yazı akışı canlı görünür."),
    }),
  ]);

  addGroup(panel, lx("AKILLI PC SESİ KISMA"), [
    fToggle(lx("Akıllı PC sesi kısma"), "voice.duck.enabled", {
      help: lx("Müzik/video sesi Skyfall'un sizi duymasını ya da Skyfall'un sesini duymanızı engellediğinde Windows ana ses düzeyini geçici olarak kısar, sonra tam eski düzeyine geri getirir. Sesi asla açmaz; elle değiştirdiğiniz düzeyi ezmez."),
    }),
    fToggle(lx("Skyfall konuşurken PC sesini kıs"), "voice.duck.speaking", {
      help: lx("Skyfall sesli yanıt verirken (Gemini Live PCM oynatma veya yerel SAPI) arka plandaki müzik/video sesi kısılır; konuşma bitince yumuşakça geri açılır."),
    }),
    fToggle(lx("Dinlerken PC sesi duymayı engelliyorsa kıs"), "voice.duck.listening", {
      help: lx("Canlı dinleme açıkken PC çıkışı eşiğin üzerinde iki ölçüm üst üste gelirse (tek bir bildirim sesi yetmez) ses kısılır. Komutunuz işlenip yanıt bittikten sonra ses geri açılır; bir sonraki komut için müzik yeniden kısılabilir. Video/müzik kendiliğinden susarsa kısma beklemeden kalkar."),
    }),
    fNumber(lx("Kısma düzeyi"), "voice.duck.level", {
      min: 1,
      max: 100,
      step: 1,
      unit: "%",
      help: lx("Kısılmış sesin özgün düzeye oranı. %25 = sesin dörtte biri. Değiştirirken kısma sürüyorsa yeni oran eski düzeye göre hemen uygulanır."),
    }),
    fNumber(lx("Algılama eşiği"), "voice.duck.threshold", {
      min: 1,
      max: 100,
      step: 1,
      unit: "%",
      help: lx("Canlı dinlemede PC çıkışının 'duymayı engelliyor' sayılması için tepe ölçümünün aşması gereken eşik. Yükseltirseniz yalnızca daha yüksek sesler kısmayı tetikler."),
    }),
    fNumber(lx("Geri açma gecikmesi"), "voice.duck.restoreDelayMs", {
      level: "advanced",
      min: 0,
      max: 10000,
      step: 100,
      unit: "ms",
      help: lx("Kısma nedeni kalmadıktan sonra sesin eski düzeyine dönmesini bekleyen süre. Bu süre içinde yeniden konuşmaya başlarsanız geri açma iptal olur."),
    }),
    fNumber(lx("Yumuşatma süresi"), "voice.duck.fadeMs", {
      level: "advanced",
      min: 0,
      max: 1500,
      step: 10,
      unit: "ms",
      help: lx("Sesin kısılma ve geri açılma rampası; sıçrama yerine yumuşak geçiş sağlar."),
    }),
    fNumber(lx("Bekleme süresi (cooldown)"), "voice.duck.cooldownMs", {
      level: "advanced",
      min: 0,
      max: 30000,
      step: 100,
      unit: "ms",
      help: lx("Bir komut tamamlandıktan sonra müziğin geri açık kalma süresi. Bu süre dolmadan PC sesi yeniden kısmayı tetiklemez; sonraki komut için tekrar kısar."),
    }),
    fNumber(lx("Sessizlik onay süresi"), "voice.duck.quietReleaseMs", {
      level: "advanced",
      min: 500,
      max: 30000,
      step: 100,
      unit: "ms",
      help: lx("Kısılmışken PC çıkışı bu süre boyunca sessiz kalırsa (video/müzik durdu) kısma kendiliğinden kalkar; kısa sessiz aralıklar kısmayı bozmaz."),
    }),
    fInfo(
      lx("Kısma durumu"),
      duckInfo.ducked
        ? lxT("etkin · %{{0}}{{1}}", [duckPercent, duckReasonText ? lxT(" · {{0}}", [duckReasonText]) : ""])
        : duckInfo.error
          ? lxT("kısılamadı · {{0}}", [duckInfo.error])
          : duckInfo.available
            ? duckInfo.enabled
              ? lx("hazır · ses düzeyi izleniyor")
              : lx("kapalı")
            : lx("yardımcı hazır değil"),
    ),
  ]);

  addGroup(panel, lx("CANLI SES (GEMINI LIVE · OPENAI REALTIME)"), [
    fSelect(
      lx("Canlı ses arka ucu"),
      "voice.liveBackend",
      [
        { value: "auto", label: lx("Otomatik — Gemini Live → OpenAI Realtime → Yerel Whisper") },
        { value: "local_whisper", label: lx("Yalnızca yerel Whisper — ses buluta gitmez") },
        { value: "gemini", label: lx("Gemini Live — bulut ses") },
        { value: "openai_realtime", label: lx("OpenAI Realtime — bulut ses") },
      ],
      {
        help: lx("Bulut canlı ses yalnızca API anahtarı, 'Bulutla ses paylaş' ve ilgili sağlayıcı izni açıkken çalışır. Başlatılamazsa yerel Whisper'a düşülür. Ekran kareleri yalnızca 'Bulutla kare paylaş' da açıksa gönderilir."),
      },
    ),
    fText(lx("Gemini Live modeli"), "voice.geminiModel", {
      level: "advanced",
      placeholder: "gemini-4-live",
      help: lx("Gemini Live oturumunda kullanılan model kimliği."),
    }),
    fText(lx("Gemini sesi"), "voice.geminiVoice", {
      level: "advanced",
      placeholder: "Zephyr",
      help: lx("Gemini Live seslendirme sesi (örn. Zephyr, Puck, Charon, Kore, Fenrir, Aoede)."),
    }),
    fText(lx("OpenAI Realtime modeli"), "voice.openaiRealtimeModel", {
      level: "advanced",
      placeholder: "gpt-realtime",
      help: lx("OpenAI Realtime oturumunda kullanılan model kimliği."),
    }),
    fText(lx("OpenAI Realtime sesi"), "voice.openaiRealtimeVoice", {
      level: "advanced",
      placeholder: "alloy",
      help: lx("OpenAI Realtime seslendirme sesi (örn. alloy, ash, ballad, coral, echo, sage, shimmer, verse)."),
    }),
  ]);

  const gemGroup = h("section", "settings-group");
  gemGroup.dataset.groupTitle = lx("GEMINI LIVE BAĞLANTISI");
  gemGroup.append(h("div", "settings-group-title", lx("GEMINI LIVE BAĞLANTISI")));
  const gemField = h("div", "field field-wide");
  const gemInfo = h("div", "field-info");
  gemInfo.append(
    h("span", "field-label", lx("Gemini API anahtarı")),
    h(
      "span",
      "field-help",
      (gem.keyConfigured ? lx("Anahtar şifreli yerel kasada (vault.bin) kayıtlı; düz metin diske yazılmaz ve arayüze geri okunmaz. Sağlayıcı anahtarı (google / gemini) da kullanılabilir.") : lx("Google AI Studio anahtarı yalnızca ana süreçte kullanılır ve DPAPI ile şifrelenmiş yerel kasaya yazılır. Google sağlayıcı anahtarı da varsa otomatik kullanılır.")),
    ),
  );
  const gemRow = h("div", "key-row");
  const gemInput = h("input", "inp");
  gemInput.id = "voice-gemini-key-input";
  gemInput.type = "password";
  gemInput.autocomplete = "off";
  gemInput.spellcheck = false;
  gemInput.disabled = geminiKeyBusy;
  gemInput.setAttribute("aria-label", lx("Gemini API anahtarı"));
  gemInput.placeholder = (gem.keyConfigured ? lx("Yeni anahtar gir (mevcut anahtar gizli)") : lx("AIza…"));
  const gemSave = h(
    "button",
    "btn btn-sm",
    (geminiKeyBusy ? lx("Kaydediliyor…") : (gem.keyConfigured ? lx("Değiştir") : lx("Kaydet"))),
  );
  gemSave.type = "button";
  gemSave.id = "voice-gemini-key-save";
  gemSave.disabled = geminiKeyBusy;
  const gemClear = h("button", "btn btn-ghost btn-sm", lx("Sil"));
  gemClear.type = "button";
  gemClear.id = "voice-gemini-key-clear";
  gemClear.disabled = !gem.keyConfigured || geminiKeyBusy;
  gemSave.addEventListener("click", () => {
    void submitGeminiKey(gemInput);
  });
  gemInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void submitGeminiKey(gemInput);
    }
  });
  gemClear.addEventListener("click", () => {
    void clearGeminiKey();
  });
  gemRow.append(gemInput, gemSave, gemClear);
  gemField.append(gemInfo, gemRow);
  gemGroup.append(gemField);

  const gemStatusRow = h("div", "field field-wide field-readonly");
  const gemStatusInfo = h("div", "field-info");
  gemStatusInfo.append(
    h("span", "field-label", lx("Gemini Live durumu")),
    h(
      "span",
      "field-help",
      lx("Anahtar ve izinler burada doğrulanır; gerçek bağlantı mikrofon açıldığında kurulur."),
    ),
  );
  gemStatusRow.append(gemStatusInfo, h("span", "readonly-value", geminiStatus));
  gemGroup.append(gemStatusRow);

  const gemNotes: string[] = [];
  if (gem.error) gemNotes.push(lxT("Gemini hatası: {{0}}", [gem.error]));
  if (state.config.privacy.localOnly) {
    gemNotes.push(lx("Yalnızca yerel mod açık; bulut ses ve Gemini Live engellenir (Gizlilik & Veri → Yerel mod)."));
  }
  if (!state.config.privacy.shareAudioWithCloud) {
    gemNotes.push(lx("Bulut ses paylaşımı kapalı: Gizlilik & Veri → Paylaşım → 'Bulutla ses paylaş' seçeneğini açın."));
  }
  if (!gem.permitted) {
    gemNotes.push(lx("Google/Gemini sağlayıcı izni yok: Gizlilik & Veri → Sağlayıcı izinleri → google anahtarını açın."));
  }
  for (const line of gemNotes) gemGroup.append(h("p", "tab-note cap-note", line));
  if (geminiKeyNotice) {
    gemGroup.append(
      h(
        "p",
        `tab-note cap-note ${geminiKeyNotice.tone === "error" ? "integration-error" : "integration-ok"}`,
        geminiKeyNotice.text,
      ),
    );
  }
  gemGroup.append(
    h(
      "p",
      "tab-note cap-note",
      lx("Gemini Live seçildiğinde mikrofon sesi canlı akış olarak Google'a gider. Ekran kareleri bu izinden ayrıdır ve yalnızca 'Bulutla kare paylaş' da açıksa paylaşılır; sağlayıcı izni olmadan hiçbir bulut isteği yapılmaz."),
    ),
  );
  panel.append(gemGroup);

  const whisperGroupNeeded =
    levelAtLeast(activeLevel, "advanced") ||
    !whisper.installed ||
    whisper.phase === "error" ||
    whisperProgress.active ||
    whisperInstallBusy ||
    voiceNotice !== null;
  if (whisperGroupNeeded) {
    const whisperGroup = h("section", "settings-group");
    whisperGroup.dataset.groupTitle = lx("YEREL WHISPER (STT)");
    whisperGroup.append(h("div", "settings-group-title", lx("YEREL WHISPER (STT)")));
    const field = h("div", "field field-wide");
    const info = h("div", "field-info");
    info.append(
      h("span", "field-label", lx("Yerel Whisper motoru ve modeli")),
      h(
        "span",
        "field-help",
        lxT("{{0}} · {{1}} · {{2}}. Motor ve model indirildikten sonra SHA-256 ile doğrulanır; ses yalnızca 127.0.0.1 üzerindeki yerel sunucuya gider.", [whisper.engine, whisper.model, whisperStatus]),
      ),
    );
    const row = h("div", "key-row config-transfer-row");
    const installButton = h(
      "button",
      "btn btn-sm",
      (whisperInstallBusy ? lx("Kuruluyor…") : (whisper.installed ? lx("Yeniden kur / onar") : lx("Yerel Whisper'ı kur"))),
    );
    installButton.type = "button";
    installButton.id = "voice-whisper-install";
    installButton.disabled = whisperInstallBusy;
    installButton.addEventListener("click", () => {
      if (whisperInstallBusy) return;
      whisperInstallBusy = true;
      voiceNotice = null;
      renderSettingsTab(true);
      void skyfall
        .installWhisper()
        .then((result) => {
          whisperInstallBusy = false;
          voiceNotice = result.ok
            ? { text: lx("Yerel Whisper hazır."), tone: "ok" }
            : { text: lxT("Kurulamadı: {{0}}", [result.message]), tone: "error" };
          renderSettingsTab(true);
        })
        .catch((error: unknown) => {
          whisperInstallBusy = false;
          voiceNotice = {
            text: (error instanceof Error ? error.message : lx("Yerel Whisper kurulamadı.")),
            tone: "error",
          };
          renderSettingsTab(true);
        });
    });
    row.append(installButton);
    field.append(info, row);
    if (whisperProgress.active) {
      const progress = h("progress", "voice-progress") as HTMLProgressElement;
      progress.max = 100;
      progress.value = Math.max(0, Math.min(100, whisper.percent));
      field.append(progress);
      field.append(
        h(
          "p",
          "tab-note voice-whisper-progress",
          lxT("{{0}} · {{1}} / {{2}} MB", [whisperProgress.text, mb(whisper.receivedBytes), mb(whisper.totalBytes)]),
        ),
      );
    }
    if (voiceNotice) {
      field.append(
        h(
          "p",
          `tab-note ${voiceNotice.tone === "error" ? "integration-error" : "integration-ok"}`,
          voiceNotice.text,
        ),
      );
    }
    whisperGroup.append(field);
    panel.append(whisperGroup);
  }

  addGroup(panel, lx("GİRİŞ"), [
    fToggle(lx("Sesli komut etkin"), "voice.enabled"),
    fToggle(lx("Bas-konuş"), "voice.pushToTalk", {
      help: lx("Canlı modda odadaki sesler yok sayılır: komutlar uyandırma kelimesiyle başlar. Bas-konuş açıkken mikrofonu açtıktan sonraki ilk komut, kapalıyken uyandırma sonrası takip komutu uyandırma kelimesi olmadan kabul edilir."),
    }),
    fText(lx("Skyfall'ı ekrana getir kısayolu"), "voice.hotkey", {
      help: lx("Varsayılan Ctrl+Shift+Space. Skyfall'ı ekrana geri getirir, mikrofonu açmaz. Esc ekrandan gizler."),
    }),
    fText(lx("Mikrofon aç/kapat kısayolu"), "voice.micHotkey", {
      help: lx("Varsayılan Alt+Space. Mikrofonu açar/kapatır: boştayken dinlemeyi başlatır, canlı oturumda mikrofonu sessize alır/açar."),
    }),
    fText(lx("Uyandırma kelimesi"), "voice.wakeWord", { level: "advanced" }),
    fSelect(
      lx("Konuşma tanıma"),
      "voice.stt",
      [
        { value: "local_whisper", label: lx("Yerel Whisper (whisper.cpp)") },
        { value: "provider", label: lx("Sağlayıcı (bulut) — bağlı değil") },
        { value: "off", label: lx("Kapalı") },
      ],
      {
        level: "advanced",
        help: lx("Yerel Whisper sesi bu bilgisayarda yazar; motor ve model ilk canlı oturumda otomatik indirilir. Ses buluta gönderilmez."),
      },
    ),
  ]);

  addGroup(
    panel,
    lx("WHISPER MOTORU"),
    [
      fSelect(
        lx("Yerel Whisper modeli"),
        "voice.localWhisperModel",
        [{ value: "base", label: lx("Base · çok dilli · ~60 MB") }],
        {
          help: lx("Yerel STT modeli; ilk canlı oturumda otomatik indirilir ve SHA-256 ile doğrulanır."),
        },
      ),
      fSelect(
        lx("Konuşma dili"),
        "voice.language",
        [
          { value: "auto", label: lx("Otomatik algıla") },
          { value: "tr", label: lx("Türkçe") },
          { value: "en", label: lx("English") },
        ],
        { help: lx("Whisper için dil ipucu; otomatik algılama çok dillidir.") },
      ),
      fNumber(lx("Whisper iş parçacığı"), "voice.whisperThreads", {
        min: 1,
        max: 32,
        step: 1,
        help: lx("Yerel çıkarım için CPU iş parçacığı sayısı."),
      }),
    ],
    { level: "advanced" },
  );

  addGroup(
    panel,
    lx("ZAMANLAMA VE MİKROFON"),
    [
      fNumber(lx("Sessizlik eşiği"), "voice.silenceMs", {
        min: 300,
        max: 3000,
        step: 50,
        unit: "ms",
        help: lx("Konuşma bittikten sonra komutun tamamlanması için beklenen sessizlik süresi."),
      }),
      fNumber(lx("En kısa konuşma"), "voice.minSpeechMs", {
        min: 100,
        max: 1500,
        step: 50,
        unit: "ms",
        help: lx("Bundan kısa ses parçaları yok sayılır."),
      }),
      fNumber(lx("En uzun komut"), "voice.maxUtteranceMs", {
        min: 2000,
        max: 30000,
        step: 500,
        unit: "ms",
        help: lx("Tek komutun azami süresi; dolunca kesilip gönderilir."),
      }),
      fNumber(lx("Takip penceresi"), "voice.followUpMs", {
        min: 0,
        max: 120000,
        step: 1000,
        unit: "ms",
        help: lx("Uyandırma kelimesinden sonra ek komutların uyandırma kelimesi aranmadan kabul edildiği süre."),
      }),
    ],
    { level: "advanced" },
  );

  addGroup(panel, lx("ÇIKIŞ"), [
    fToggle(lx("Yanıtları otomatik seslendir"), "voice.speakReplies", {
      help: lx("Açıkken Skyfall her görev yanıtını ve 'say' mesajını otomatik olarak sesli okur."),
    }),
    fSelect(
      "Seslendirme",
      "voice.tts",
      [
        { value: "neural", label: t(activeLang(), "tts.engine.neural") },
        { value: "system", label: t(activeLang(), "tts.engine.system") },
        { value: "local", label: t(activeLang(), "tts.engine.local") },
        { value: "off", label: t(activeLang(), "tts.engine.off") },
      ],
      { help: lx("Her dilde doğal ses: dil otomatik algılanır (Türkçe, İngilizce, Almanca, Arapça, Rusça, Çince ve 60+ dil). İnternet veya yerel model yoksa otomatik olarak Windows OneCore / SAPI sesine düşer.") },
    ),
    fText(lx("Seslendirme sesi (isteğe bağlı)"), "voice.ttsVoice", {
      level: "advanced",
      placeholder: lx("Otomatik (dile göre seçilir)"),
      help: lx("Boş bırakılırsa metnin diline göre en iyi neural/Windows sesi otomatik seçilir. Örn. tr_TR-dfki-medium veya Microsoft Tolga."),
    }),
    fNumber(lx("Konuşma hızı"), "voice.ttsRate", {
      level: "advanced",
      min: -10,
      max: 10,
      step: 1,
      help: lx("-10 en yavaş, +10 en hızlı; 0 normal hızdır."),
    }),
    fNumber(lx("Ses düzeyi"), "voice.ttsVolume", {
      level: "advanced",
      min: 0,
      max: 100,
      step: 5,
      unit: "%",
      help: lx("Seslendirme çıkış yüzdesi."),
    }),
  ]);

  {
    const pickerGroup = h("section", "settings-group");
    pickerGroup.dataset.groupTitle = lx("SES SEÇİCİ");
    pickerGroup.append(h("div", "settings-group-title", lx("SES SEÇİCİ")));
    const field = h("div", "field field-wide");
    const info = h("div", "field-info");
    info.append(
      h("span", "field-label", lx("Çok dilli Neural & Windows sesleri")),
      h("span", "field-help", lx("Boş bırakırsanız her cümle kendi dilinde otomatik okunur. İstediğiniz sesi seçebilir veya tek tıkla deneyebilirsiniz.")),
    );
    const row = h("div", "key-row config-transfer-row");
    const loadButton = h(
      "button",
      "btn btn-sm",
      (ttsVoicesBusy ? lx("Getiriliyor…") : (ttsVoices ? lx("Yenile") : lx("Sesleri listele"))),
    );
    loadButton.type = "button";
    loadButton.id = "voice-voices-load";
    loadButton.disabled = ttsVoicesBusy;
    loadButton.addEventListener("click", () => {
      if (ttsVoicesBusy) return;
      ttsVoicesBusy = true;
      voiceNotice = null;
      renderSettingsTab(true);
      void skyfall
        .listTtsVoices()
        .then((voices) => {
          ttsVoicesBusy = false;
          ttsVoices = voices;
          renderSettingsTab(true);
        })
        .catch(() => {
          ttsVoicesBusy = false;
          voiceNotice = { text: lx("Kurulu sesler alınamadı."), tone: "error" };
          renderSettingsTab(true);
        });
    });
    const testSpeakButton = h("button", "btn btn-primary btn-sm", t(activeLang(), "tts.test_button"));
    testSpeakButton.type = "button";
    testSpeakButton.id = "voice-test-speak";
    testSpeakButton.disabled = !voice.enabled || voice.tts.mode === "off";
    testSpeakButton.addEventListener("click", () => {
      testSpeakButton.disabled = true;
      testSpeakButton.textContent = lx("Konuşuyor…");
      const sample = t(activeLang(), "tts.test_sample");
      void skyfall
        .speak(sample)
        .then((res) => {
          testSpeakButton.disabled = !voice.enabled || voice.tts.mode === "off";
          testSpeakButton.textContent = t(activeLang(), "tts.test_button");
          if (!res.ok) {
            voiceNotice = { text: res.message, tone: "error" };
            renderSettingsTab(true);
          } else {
            voiceNotice = { text: lx("Ses testi tamamlandı."), tone: "ok" };
            renderSettingsTab(true);
          }
        })
        .catch((error: unknown) => {
          testSpeakButton.disabled = !voice.enabled || voice.tts.mode === "off";
          testSpeakButton.textContent = t(activeLang(), "tts.test_button");
          voiceNotice = {
            text: (error instanceof Error ? error.message : lx("Ses testi başarısız.")),
            tone: "error",
          };
          renderSettingsTab(true);
        });
    });
    row.append(testSpeakButton, loadButton);
    field.append(info, row);
    if (voiceNotice) {
      field.append(
        h(
          "p",
          `tab-note ${voiceNotice.tone === "error" ? "integration-error" : "integration-ok"}`,
          voiceNotice.text,
        ),
      );
    }
    if (ttsVoices) {
      const choices = h("div", "voice-choices");
      const defaultChoice = h("button", "btn btn-sm", lx("Otomatik (dile göre)"));
      defaultChoice.type = "button";
      defaultChoice.setAttribute("aria-pressed", String(!voice.ttsVoice));
      if (!voice.ttsVoice) defaultChoice.classList.add("btn-primary");
      defaultChoice.addEventListener("click", () => {
        voiceNotice = null;
        void savePatch({ voice: { ttsVoice: "" } });
      });
      choices.append(defaultChoice);
      if (ttsVoices.length === 0) {
        choices.append(h("span", "field-help", lx("Ses bulunamadı.")));
      }
      for (const item of ttsVoices) {
        const choice = h(
          "button",
          "btn btn-sm",
          `${item.name}${item.culture ? ` · ${item.culture}` : ""}`,
        );
        choice.type = "button";
        choice.setAttribute("aria-pressed", String(voice.ttsVoice === item.name));
        if (voice.ttsVoice === item.name) choice.classList.add("btn-primary");
        choice.addEventListener("click", () => {
          voiceNotice = null;
          void savePatch({ voice: { ttsVoice: item.name } });
        });
        choices.append(choice);
      }
      field.append(choices);
    }
    pickerGroup.append(field);
    panel.append(pickerGroup);
  }

  addNote(
    panel,
    lx("Neural modda 67+ dil desteklenir (Piper ONNX yerelde çalışır, API anahtarı gerekmez). Metnin dili otomatik algılanır; çevrimdışı modda veya yerel model henüz inmediğinde Windows OneCore (örn. Microsoft Tolga) / SAPI sesi anında devreye girer. Ctrl+Shift+Space Skyfall'ı ekrana getirir (mikrofon açmaz); Esc ekrandan gizler."),
  );
}

const AGENT_PRESET_UI_LIMIT = 40;
const AGENT_PRESET_NAME_LIMIT = 80;
const AGENT_PRESET_INSTRUCTIONS_LIMIT = 4000;

function appendAgentPresets(panel: HTMLElement): void {
  if (!state) return;
  const presets = state.config.agent.presets;
  const activePreset = state.config.agent.activePreset;
  const group = h("section", "settings-group preset-group");
  const title = lx("AJAN PROFİLLERİ");
  group.dataset.groupTitle = title;
  group.append(h("div", "settings-group-title", title));
  group.append(
    h(
      "p",
      "field-help",
      lx("Profil, ajanın sistem istemine eklenen kendi talimatlarınızdır. Örneğin “kısa ve net yanıt ver”, “önce kodu oku, sonra değiştir” veya “her adımda durumu tek satırda özetle”. Talimatlar güvenlik, onay ve gizlilik kurallarının üzerinde değildir."),
    ),
  );

  const commitPresets = (nextPresets: { id: string; name: string; instructions: string }[], nextActive: string): void => {
    void savePatch({ agent: { presets: nextPresets, activePreset: nextActive } });
  };

  const toolbar = h("div", "preset-toolbar");
  toolbar.append(h("span", "preset-count", `${presets.length} / ${AGENT_PRESET_UI_LIMIT}`));
  const newButton = h("button", "btn btn-ghost btn-sm", lx("Yeni profil"));
  newButton.type = "button";
  newButton.disabled = presets.length >= AGENT_PRESET_UI_LIMIT;
  toolbar.append(newButton);
  group.append(toolbar);

  const list = h("div", "preset-list");
  if (presets.length === 0) {
    list.append(
      h(
        "p",
        "preset-empty",
        lx("Henüz özel profil yok. Yeni bir profil oluşturarak ajanın üslubunu ve çalışma tarzını yönlendirebilirsiniz."),
      ),
    );
  }
  for (const preset of presets) {
    const isActive = preset.id === activePreset;
    const card = h("article", "preset-card");
    if (isActive) card.classList.add("preset-card-active");
    const head = h("div", "preset-card-head");
    const titleRow = h("div", "preset-card-title-row");
    titleRow.append(h("div", "preset-card-title", preset.name));
    if (isActive) titleRow.append(h("span", "badge badge-mint", lx("Etkin")));
    const actions = h("div", "preset-card-actions");
    const toggleActive = h("button", "btn btn-ghost btn-sm", isActive ? lx("Devre dışı bırak") : lx("Etkinleştir"));
    toggleActive.type = "button";
    toggleActive.addEventListener("click", () => {
      commitPresets(
        presets.map((entry) => ({ id: entry.id, name: entry.name, instructions: entry.instructions })),
        isActive ? "" : preset.id,
      );
    });
    const editButton = h("button", "btn btn-ghost btn-sm", lx("Düzenle"));
    editButton.type = "button";
    const deleteButton = h("button", "btn btn-ghost btn-sm preset-danger", lx("Sil"));
    deleteButton.type = "button";
    deleteButton.addEventListener("click", () => {
      const remaining = presets
        .filter((entry) => entry.id !== preset.id)
        .map((entry) => ({ id: entry.id, name: entry.name, instructions: entry.instructions }));
      commitPresets(remaining, isActive ? "" : activePreset);
    });
    actions.append(toggleActive, editButton, deleteButton);
    head.append(titleRow, actions);
    card.append(head);
    card.append(h("p", "preset-card-text", preset.instructions));
    list.append(card);

    editButton.addEventListener("click", () => openEditor(preset));
  }
  group.append(list);

  const closeEditor = (): void => {
    const existing = group.querySelector(".preset-editor");
    if (existing) existing.remove();
  };

  const openEditor = (preset: { id: string; name: string; instructions: string } | null): void => {
    closeEditor();
    const editing = preset !== null;
    const editor = h("div", "preset-editor");
    const editorHead = h("div", "preset-editor-head");
    editorHead.append(
      h("div", "preset-editor-title", editing ? lx("Ajan profilini düzenle") : lx("Yeni ajan profili")),
    );
    editor.append(editorHead);

    const nameLabel = h("label", "preset-field");
    nameLabel.append(h("span", "preset-field-label", lx("Profil adı")));
    const nameInput = h("input", "inp inp-text preset-input");
    nameInput.type = "text";
    nameInput.maxLength = AGENT_PRESET_NAME_LIMIT;
    nameInput.value = preset ? preset.name : "";
    nameInput.autocomplete = "off";
    nameInput.spellcheck = false;
    nameInput.placeholder = lx("Örn. Kısa yanıt uzmanı");
    nameLabel.append(nameInput);
    editor.append(nameLabel);

    const instructionsLabel = h("label", "preset-field");
    instructionsLabel.append(h("span", "preset-field-label", lx("Talimatlar")));
    const instructionsInput = h("textarea", "inp preset-textarea");
    instructionsInput.rows = 7;
    instructionsInput.maxLength = AGENT_PRESET_INSTRUCTIONS_LIMIT;
    instructionsInput.value = preset ? preset.instructions : "";
    instructionsInput.spellcheck = false;
    instructionsInput.placeholder = lx("Örn. Kısa ve net yanıt ver; kod değiştirmeden önce ilgili dosyayı oku; her adımda ne yaptığını tek cümleyle açıkla.");
    instructionsLabel.append(instructionsInput);
    editor.append(instructionsLabel);

    const metaRow = h("div", "preset-editor-meta");
    const counter = h("span", "preset-counter", `${instructionsInput.value.length} / ${AGENT_PRESET_INSTRUCTIONS_LIMIT}`);
    instructionsInput.addEventListener("input", () => {
      counter.textContent = `${instructionsInput.value.length} / ${AGENT_PRESET_INSTRUCTIONS_LIMIT}`;
    });
    metaRow.append(h("span", "field-help", lx("Talimatlar sistem istemine eklenir; güvenlik, onay ve gizlilik kurallarını değiştiremez.")), counter);
    editor.append(metaRow);

    const activateLabel = h("label", "preset-check");
    const activateInput = h("input");
    activateInput.type = "checkbox";
    activateInput.checked = editing ? preset.id === activePreset : true;
    activateLabel.append(activateInput, h("span", "", lx("Kaydedince bu profili etkinleştir")));
    editor.append(activateLabel);

    const editorActions = h("div", "preset-editor-actions");
    const cancelButton = h("button", "btn btn-ghost btn-sm", lx("Vazgeç"));
    cancelButton.type = "button";
    cancelButton.addEventListener("click", closeEditor);
    const saveButton = h("button", "btn btn-primary btn-sm", lx("Kaydet"));
    saveButton.type = "button";
    saveButton.addEventListener("click", () => {
      const name = nameInput.value.trim();
      const instructions = instructionsInput.value.trim();
      if (!name) {
        setSaveStatus(lx("Profil adı boş olamaz."), "error");
        nameInput.focus();
        return;
      }
      if (!instructions) {
        setSaveStatus(lx("Profil talimatları boş olamaz."), "error");
        instructionsInput.focus();
        return;
      }
      if (name.length > AGENT_PRESET_NAME_LIMIT || instructions.length > AGENT_PRESET_INSTRUCTIONS_LIMIT) {
        setSaveStatus(lx("Profil adı en fazla 80, talimatlar en fazla 4000 karakter olabilir."), "error");
        return;
      }
      const baseList = presets.map((entry) => ({ id: entry.id, name: entry.name, instructions: entry.instructions }));
      let nextPresets: { id: string; name: string; instructions: string }[];
      let targetId: string;
      if (editing) {
        targetId = preset.id;
        nextPresets = baseList.map((entry) => (entry.id === targetId ? { id: targetId, name, instructions } : entry));
      } else {
        if (baseList.length >= AGENT_PRESET_UI_LIMIT) {
          setSaveStatus(lx("En fazla 40 profil oluşturabilirsiniz."), "error");
          return;
        }
        let index = 1;
        while (baseList.some((entry) => entry.id === `preset-${index}`)) index += 1;
        targetId = `preset-${index}`;
        nextPresets = [...baseList, { id: targetId, name, instructions }];
      }
      const nextActive = activateInput.checked ? targetId : activePreset === targetId ? "" : activePreset;
      // Leave the editor before the config round-trip so the panel re-renders
      // with the saved profile instead of being skipped as "still editing".
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      commitPresets(nextPresets, nextActive);
    });
    editorActions.append(saveButton, cancelButton);
    editor.append(editorActions);
    group.append(editor);
    nameInput.focus();
  };

  newButton.addEventListener("click", () => openEditor(null));
  panel.append(group);
}

const AGENT_SNIPPET_UI_LIMIT = 40;
const AGENT_SNIPPET_TITLE_LIMIT = 60;
const AGENT_SNIPPET_PROMPT_LIMIT = 4000;

function appendAgentSnippets(panel: HTMLElement): void {
  if (!state) return;
  const lang = activeLang();
  const snippets = state.config.agent.snippets;
  const group = h("section", "settings-group preset-group");
  const title = t(lang, "agent.snippets.title");
  group.dataset.groupTitle = title;
  group.append(h("div", "settings-group-title", title));
  group.append(h("p", "field-help", t(lang, "agent.snippets.help")));

  const commitSnippets = (nextSnippets: AgentSnippet[]): void => {
    void savePatch({ agent: { snippets: nextSnippets } });
  };

  const toolbar = h("div", "preset-toolbar");
  toolbar.append(h("span", "preset-count", `${snippets.length} / ${AGENT_SNIPPET_UI_LIMIT}`));
  const newButton = h("button", "btn btn-ghost btn-sm", t(lang, "agent.snippets.new"));
  newButton.type = "button";
  newButton.disabled = snippets.length >= AGENT_SNIPPET_UI_LIMIT;
  toolbar.append(newButton);
  group.append(toolbar);

  const list = h("div", "preset-list");
  if (snippets.length === 0) {
    list.append(h("p", "preset-empty", t(lang, "agent.snippets.empty")));
  }
  for (const snippet of snippets) {
    const card = h("article", "preset-card");
    const head = h("div", "preset-card-head");
    const titleRow = h("div", "preset-card-title-row");
    titleRow.append(h("div", "preset-card-title", snippet.title));
    const actions = h("div", "preset-card-actions");
    const editButton = h("button", "btn btn-ghost btn-sm", t(lang, "agent.snippets.edit"));
    editButton.type = "button";
    const deleteButton = h("button", "btn btn-ghost btn-sm preset-danger", t(lang, "agent.snippets.delete"));
    deleteButton.type = "button";
    deleteButton.addEventListener("click", () => {
      commitSnippets(
        snippets
          .filter((entry) => entry.id !== snippet.id)
          .map((entry) => ({ id: entry.id, title: entry.title, prompt: entry.prompt })),
      );
    });
    actions.append(editButton, deleteButton);
    head.append(titleRow, actions);
    card.append(head, h("p", "preset-card-text", snippet.prompt));
    list.append(card);
    editButton.addEventListener("click", () => openEditor(snippet));
  }
  group.append(list);

  const closeEditor = (): void => {
    const existing = group.querySelector(".preset-editor");
    if (existing) existing.remove();
  };

  const openEditor = (snippet: AgentSnippet | null): void => {
    closeEditor();
    const editing = snippet !== null;
    const editor = h("div", "preset-editor");
    const editorHead = h("div", "preset-editor-head");
    editorHead.append(
      h("div", "preset-editor-title", editing ? t(lang, "agent.snippets.editor_edit") : t(lang, "agent.snippets.editor_new")),
    );
    editor.append(editorHead);

    const titleLabel = h("label", "preset-field");
    titleLabel.append(h("span", "preset-field-label", t(lang, "agent.snippets.title_label")));
    const titleInput = h("input", "inp inp-text preset-input");
    titleInput.type = "text";
    titleInput.maxLength = AGENT_SNIPPET_TITLE_LIMIT;
    titleInput.value = snippet ? snippet.title : "";
    titleInput.autocomplete = "off";
    titleInput.spellcheck = false;
    titleInput.placeholder = t(lang, "agent.snippets.title_placeholder");
    titleLabel.append(titleInput);
    editor.append(titleLabel);

    const promptLabel = h("label", "preset-field");
    promptLabel.append(h("span", "preset-field-label", t(lang, "agent.snippets.prompt_label")));
    const promptInput = h("textarea", "inp preset-textarea");
    promptInput.rows = 6;
    promptInput.maxLength = AGENT_SNIPPET_PROMPT_LIMIT;
    promptInput.value = snippet ? snippet.prompt : "";
    promptInput.spellcheck = false;
    promptInput.placeholder = t(lang, "agent.snippets.prompt_placeholder");
    promptLabel.append(promptInput);
    editor.append(promptLabel);

    const metaRow = h("div", "preset-editor-meta");
    const counter = h("span", "preset-counter", `${promptInput.value.length} / ${AGENT_SNIPPET_PROMPT_LIMIT}`);
    promptInput.addEventListener("input", () => {
      counter.textContent = `${promptInput.value.length} / ${AGENT_SNIPPET_PROMPT_LIMIT}`;
    });
    metaRow.append(h("span", "field-help", t(lang, "agent.snippets.prompt_help")), counter);
    editor.append(metaRow);

    const editorActions = h("div", "preset-editor-actions");
    const cancelButton = h("button", "btn btn-ghost btn-sm", t(lang, "confirm.cancel"));
    cancelButton.type = "button";
    cancelButton.addEventListener("click", closeEditor);
    const saveButton = h("button", "btn btn-primary btn-sm", t(lang, "agent.snippets.save"));
    saveButton.type = "button";
    saveButton.addEventListener("click", () => {
      const rawTitle = titleInput.value;
      const rawPrompt = promptInput.value;
      const nextTitle = sanitizeSnippetTitle(rawTitle);
      const nextPrompt = sanitizeSnippetPrompt(rawPrompt);
      if (!nextTitle) {
        setSaveStatus(t(lang, "agent.snippets.error_title_empty"), "error");
        titleInput.focus();
        return;
      }
      if (!nextPrompt) {
        setSaveStatus(t(lang, "agent.snippets.error_prompt_empty"), "error");
        promptInput.focus();
        return;
      }
      if (rawTitle.trim().length > AGENT_SNIPPET_TITLE_LIMIT || rawPrompt.trim().length > AGENT_SNIPPET_PROMPT_LIMIT) {
        setSaveStatus(t(lang, "agent.snippets.error_too_long"), "error");
        return;
      }
      const baseList = snippets.map((entry) => ({ id: entry.id, title: entry.title, prompt: entry.prompt }));
      let nextSnippets: AgentSnippet[];
      if (editing) {
        nextSnippets = baseList.map((entry) =>
          entry.id === snippet.id ? { id: entry.id, title: nextTitle, prompt: nextPrompt } : entry,
        );
      } else {
        if (baseList.length >= AGENT_SNIPPET_UI_LIMIT) {
          setSaveStatus(t(lang, "agent.snippets.error_limit"), "error");
          return;
        }
        nextSnippets = [...baseList, { id: nextSnippetId(baseList), title: nextTitle, prompt: nextPrompt }];
      }
      // Leave the editor before the config round-trip so the panel re-renders
      // with the saved command instead of being skipped as "still editing".
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      commitSnippets(nextSnippets);
    });
    editorActions.append(saveButton, cancelButton);
    editor.append(editorActions);
    group.append(editor);
    titleInput.focus();
  };

  newButton.addEventListener("click", () => openEditor(null));
  panel.append(group);
}

function buildAgentTab(panel: HTMLElement): void {
  if (!state) return;
  addIntro(panel, lx("Planlayıcı hızı, tur ve adım limitleri. Mod üstteki mod şeridinden onaylı olarak değiştirilir."));
  const activeLangNow = activeLang();
  const modeGroup = h("section", "settings-group");
  modeGroup.dataset.groupTitle = "MOD";
  modeGroup.append(h("div", "settings-group-title", lx("MOD")));
  const modeRow = h("div", "field");
  const modeInfoEl = h("div", "field-info");
  modeInfoEl.append(
    h("span", "field-label", lx("Etkin mod")),
    h("span", "field-help", t(activeLangNow, `mode.${state.config.agent.mode}.desc`)),
  );
  const modeSelect = h("select", "inp inp-select");
  modeSelect.id = "agent-mode-select";
  modeSelect.setAttribute("aria-label", lx("Etkin mod"));
  for (const mode of MODES) {
    const opt = h("option", "", modeLabel(mode));
    opt.value = mode;
    modeSelect.append(opt);
  }
  modeSelect.value = state.config.agent.mode;
  modeSelect.addEventListener("change", () => {
    if (!state) return;
    const chosen = modeSelect.value as AgentMode;
    modeSelect.value = state.config.agent.mode;
    requestMode(chosen);
  });
  modeRow.append(modeInfoEl, modeSelect);
  modeGroup.append(modeRow);
  panel.append(modeGroup);
  appendAgentPresets(panel);
  appendAgentSnippets(panel);
  addGroup(panel, lx("OTURUM"), [
    fNumber(lx("Planlayıcı sıklığı"), "agent.plannerHz", {
      level: "advanced",
      min: 0.1,
      max: 10,
      step: 0.1,
      unit: "Hz",
      help: lx("Bulut planlayıcı çağrı hızı (tipik 0.5–2 Hz). 60 FPS akıştan bağımsızdır."),
    }),
    fNumber(lx("Azami tur"), "agent.maxTurns", {
      min: 0,
      max: 1000,
      step: 1,
      help: lx("0 = sınırsız. Görev bitene kadar devam eder; bağlam dolunca eski turlar otomatik özetlenir."),
    }),
    fNumber(lx("Görev başına azami adım"), "agent.maxStepsPerTask", {
      min: 0,
      max: 5000,
      step: 1,
      help: lx("0 = sınırsız. Görev bitene kadar devam eder."),
    }),
    fNumber(lx("Adım zaman aşımı"), "agent.stepTimeoutMs", {
      level: "advanced",
      min: 1000,
      max: 300000,
      step: 1000,
      unit: "ms",
      help: lx("Tek sağlayıcı isteği için üst sınır."),
    }),
  ]);
  addGroup(panel, lx("DOĞRULAMA"), [
    fToggle(lx("Eylem sonrası doğrula"), "agent.verifyAfterAction", {
      level: "advanced",
      help: lx("Her eylemden sonra taze kare ve durum kontrolü (P1 algı hattıyla etkin)."),
    }),
    fToggle(lx("Geri alınamaz eylemleri onaylat"), "agent.confirmIrreversible", {
      help: lx("Yıkıcı kısayollar ve izin isteyen eylemler her zaman yerel onay ister."),
    }),
  ]);
  addGroup(panel, lx("FARE DENETİMİ"), [
    fToggle(lx("Fare denetimi"), "mouse.enabled", {
      help: lx("Skyfall tıklama, sürükleme, kaydırma ve tekerlek eylemlerini gerçek Windows fare girişiyle uygular; yerel güvenlik kapısı ve onay kuralları aynen geçerlidir."),
    }),
    fToggle(lx("İnsanlaştırılmış fare (Humanized)"), "mouse.humanized", {
      help: lx("Fare robot gibi ışınlanmaz: insan bileği gibi hafif kavisli, doğal hızlanıp yavaşlayan, tıklamadan önce kısa bekleyen ve yumuşak kaydıran hareketler yapar."),
    }),
    fSelect(lx("Fare hız profili"), "mouse.speedProfile", [
      { value: "human", label: lx("İnsan gibi (Önerilen)") },
      { value: "slow", label: lx("Sakin / Yavaş (takip etmesi çok kolay)") },
      { value: "fast", label: lx("Hızlı / Pro (insandan hızlı)") },
    ], {
      help: lx("Tek seçimle fare hızını ayarlar; milisaniye değerleriyle uğraşmanıza gerek kalmaz."),
    }),
    fToggle(lx("Yumuşak imleç hareketi"), "mouse.smoothMove", {
      level: "advanced",
      help: lx("İmleç hedefe tek sıçramayla değil, kısa yumuşak bir yörüngeyle gider."),
    }),
    fNumber(lx("Hareket süresi"), "mouse.moveDurationMs", {
      level: "advanced",
      min: 20,
      max: 3000,
      step: 10,
      unit: "ms",
      help: lx("Yumuşak imleç hareketinin süresi."),
    }),
    fToggle(lx("Yavaş fare modu"), "mouse.slowMode", {
      help: lx("İmleç hedefe daha yavaş ve sakin gider; tıklamadan önce kısa bir oturma beklemesi eklenir. Kalabalık arayüzlerde hedefi takip etmeyi kolaylaştırır."),
    }),
    fNumber(lx("Yavaşlık çarpanı"), "mouse.slowFactor", {
      level: "advanced",
      min: 1,
      max: 10,
      step: 1,
      unit: "x",
      help: lx("Yavaş fare modu açıkken hareket, tıklama aralığı ve tekerlek beklemesi bu kat kadar uzar (ör. 3x: 180 ms → 540 ms)."),
    }),
    fToggle(lx("Bitince imleci eski yerine döndür"), "mouse.restoreCursor", {
      level: "advanced",
      help: lx("Eylem başlamadan önceki imleç konumu hatırlanır ve iş bitince geri yüklenir."),
    }),
    fToggle(lx("Kullanıcı sürüklerse bırak"), "mouse.guardUserDrag", {
      level: "advanced",
      help: lx("Skyfall hareket ederken siz fareyi kullanırsanız denetim size geçer ve otomasyon durur."),
    }),
    fNumber(lx("Devralma mesafesi"), "mouse.takeoverDistancePx", {
      level: "advanced",
      min: 20,
      max: 2000,
      step: 10,
      unit: "px",
      help: lx("Gerçek imleç istenen konumdan bu kadar uzaklaşırsa hareket iptal edilir."),
    }),
    fNumber(lx("Tekerlek beklemesi"), "mouse.wheelRestMs", {
      level: "advanced",
      min: 0,
      max: 2000,
      step: 10,
      unit: "ms",
      help: lx("Tekerlek kaydırmasından sonra arayüzün oturması için beklenen süre."),
    }),
    fToggle(lx("Hassas kaydırma (mikro adım)"), "mouse.precisionScroll", {
      help: lx("Tekerlek kaydırmasını tek seferde büyük sıçrama yerine yüksek çözünürlüklü mikro adımlara böler; dikey ve yatayda tam gerektiği kadar kaydırır."),
    }),
    fNumber(lx("Dikey kaydırma hassasiyeti"), "mouse.scrollSensitivity", {
      min: 0.2,
      max: 3,
      step: 0.1,
      unit: "x",
      help: lx("Yukarı/aşağı tekerlek kaydırma mesafesi çarpanı (1.0x varsayılan; daha az kaydırmak için 0.5x–0.8x yapın)."),
    }),
    fNumber(lx("Yatay kaydırma hassasiyeti"), "mouse.horizontalScrollSensitivity", {
      min: 0.2,
      max: 3,
      step: 0.1,
      unit: "x",
      help: lx("Sola/sağa yatay kaydırma mesafesi çarpanı (1.0x varsayılan; tablolar ve yan kaydırma için bağımsız ayarlanır)."),
    }),
  ]);
  appendCalibrationControls(panel);
  addGroup(panel, lx("HAFIZA VE SÜREKLİ OTURUM"), [
    fToggle(lx("Sürekli hafıza"), "memory.enabled", {
      help: lx("Aynı oturum siz durdurana kadar açık kalır; öğretilen bilgiler, tercihler ve son sohbet bağlamı sonraki görevlere eklenir. Veriler bu bilgisayarda şifreli saklanır."),
    }),
    fToggle(lx("Oturum geçmişini şifreli sakla"), "memory.persistSession", {
      level: "advanced",
      help: lx("Kapatılırsa sohbet geçmişi ve öğretilenler yalnızca bu oturumun belleğinde tutulur, diske yazılmaz."),
    }),
    fNumber(lx("Bağlama eklenecek son tur"), "memory.sessionContextTurns", {
      level: "advanced",
      min: 1,
      max: 20,
      step: 1,
      unit: lx("tur"),
      help: lx("Her görevde modele bağlam olarak verilecek son sohbet turu sayısı."),
    }),
    fNumber(lx("Azami bilgi sayısı"), "memory.maxFacts", {
      level: "advanced",
      min: 4,
      max: 100,
      step: 1,
      help: lx("Hafızada tutulacak en fazla öğretilmiş bilgi."),
    }),
    fNumber(lx("Azami tercih sayısı"), "memory.maxPreferences", {
      level: "advanced",
      min: 4,
      max: 50,
      step: 1,
      help: lx("Hafızada tutulacak en fazla tercih."),
    }),
    fToggle(lx("Tercihleri otomatik çıkar"), "memory.autoExtractPreferences", {
      level: "advanced",
      help: lx("Görev metninde açıkça belirttiğiniz tercihler (örn. 'kısa yanıt ver') yerel olarak hafızaya eklenir."),
    }),
  ]);
  addNote(
    panel,
    lx("Hafızayı düzenlemek, silmek veya sıfırlamak için oturum başlığındaki 'Hafıza' düğmesini kullanın. Komutla da öğretebilirsiniz: “hatırla: …”, “unut: …”, “güncelle: eski => yeni”, “yeni oturum”. Gizli bilgiye benzeyen metinler hafızaya kaydedilmez."),
  );
}

function buildSafetyTab(panel: HTMLElement): void {
  addIntro(
    panel,
    lx("Yerel güvenlik politikası model çıktısından önce uygulanır. Kurallar model tarafından değiştirilemez; şifre alanlarına yazma kilitli olarak engellenir."),
  );
  addGroup(panel, lx("ACİL DURDURMA"), [
    fInfo(lx("Tetikleyici"), lx("Esc ×2 (her uygulamada)")),
    fNumber(lx("Basış sayısı"), "safety.killSwitch.presses", {
      level: "advanced",
      min: 1,
      max: 5,
      step: 1,
      help: lx("Yardımcının tekrar başlatılmasıyla etkinleşir."),
    }),
    fNumber(lx("Zaman penceresi"), "safety.killSwitch.windowMs", {
      level: "advanced",
      min: 100,
      max: 3000,
      step: 50,
      unit: "ms",
      help: lx("Basışlar bu süre içinde yapılmalıdır."),
    }),
    fToggle(lx("Güvenli alanlarda yazmayı engelle"), "safety.blockSecureFields", {
      locked: true,
      help: lx("Kilitli true: şifre alanlarında type/press/hotkey her zaman reddedilir."),
    }),
    fNumber(lx("Onay zaman aşımı"), "safety.approvalTimeoutMs", {
      level: "advanced",
      min: 1000,
      max: 600000,
      step: 1000,
      unit: "ms",
      help: lx("Süre dolunca onay bekleyen eylem reddedilir (varsayılan 60 sn)."),
    }),
  ]);

  const ruleFields: FieldDef[] = ACTION_KINDS.map((kind) => ({
    label: kind,
    help: lxT("Yerleşik varsayılan: {{0}}", [DEFAULT_RULES[kind]]),
    type: "select" as const,
    level: "expert" as const,
    options: [
      { value: "allow", label: lx("İzin ver") },
      { value: "ask", label: lx("Onay iste") },
      { value: "deny", label: lx("Engelle") },
    ],
    get: () => {
      const override = state ? readPath(state.config, `safety.rules.${kind}`) : undefined;
      return typeof override === "string" ? override : DEFAULT_RULES[kind];
    },
    patch: (value: unknown) => buildPatch(`safety.rules.${kind}`, value),
  }));
  addGroup(panel, lx("EYLEM KURALLARI"), ruleFields, { level: "expert" });
  addNote(panel, lx("Yıkıcı kısayollar (Alt+F4, Ctrl+Alt+Del vb.) politika 'izin ver' dese bile her zaman onay ister."), "expert");
}

function buildPrivacyTab(panel: HTMLElement): void {
  const lang = activeLang();
  addIntro(panel, t(lang, "privacy.intro"));
  addGroup(panel, lx("YEREL MOD"), [
    fToggle(lx("Yalnızca yerel mod"), "privacy.localOnly", {
      help: lx("Açıkken bulut sağlayıcılara hiçbir istek veya kare gönderilmez. Sağlayıcı izni ve anahtar olsa bile bulut profilleri engellenir; yalnızca loopback (127.0.0.1 / localhost) profilleri çalışır."),
    }),
  ]);
  addGroup(panel, lx("TELEMETRİ (KİLİTLİ)"), [
    fToggle(lx("Telemetri"), "privacy.telemetry", {
      locked: true,
      help: lx("Kilitli false: Skyfall hiçbir kullanım verisi toplamaz veya göndermez."),
    }),
    fToggle(lx("Çökme raporları"), "privacy.crashReports", {
      locked: true,
      help: lx("Kilitli false: çökme raporu hiçbir yere gönderilmez."),
    }),
  ]);

  const consentFields: FieldDef[] = state
    ? state.providers.map((provider) => ({
        label: `${provider.id} ${provider.local ? t(lang, "privacy.local_tag") : t(lang, "privacy.cloud_tag")}`,
        help: provider.local
          ? t(lang, "privacy.local_consent_help")
          : t(lang, "privacy.cloud_consent_help"),
        type: "toggle" as const,
        get: () =>
          state ? readPath(state.config, `privacy.providerConsent.${provider.id}`) === true : false,
        patch: (value: unknown) =>
          buildPatch(`privacy.providerConsent.${provider.id}`, value),
      }))
    : [];
  addGroup(panel, lx("SAĞLAYICI İZİNLERİ"), consentFields);

  addGroup(panel, lx("PAYLAŞIM"), [
    fToggle(lx("Bulutla kare paylaş"), "privacy.shareFramesWithCloud", {
      help: lx("Küresel ana anahtar. Kapalıyken hiçbir bulut sağlayıcı kare almaz."),
    }),
    fToggle(lx("Bulutla ses paylaş"), "privacy.shareAudioWithCloud", { help: lx("Varsayılan kapalı.") }),
    fToggle(lx("Yazılan metni sakla"), "privacy.storeTypedText", {
      level: "advanced",
      help: lx("Kapalıyken yazılan metin yalnızca uzunluk olarak kaydedilir."),
    }),
    fToggle(lx("Ekran görüntülerini sakla"), "privacy.storeScreenshots", {
      level: "advanced",
      help: lx("Kapalıyken kareler yalnızca RAM halka tamponunda tutulur."),
    }),
  ]);
  addGroup(panel, lx("GÜNLÜKLER"), [
    fSelect(lx("Günlük seviyesi"), "privacy.logLevel", [
      { value: "debug", label: lx("debug") },
      { value: "info", label: lx("info") },
      { value: "warn", label: lx("warn") },
      { value: "error", label: lx("error") },
    ], { level: "advanced" }),
    fNumber(lx("Günlük saklama"), "privacy.logRetentionDays", {
      level: "advanced",
      min: 1,
      max: 365,
      step: 1,
      unit: lx("gün"),
    }),
    fNumber(lx("Kare saklama"), "privacy.frameRetentionSeconds", {
      level: "expert",
      min: 0,
      max: 3600,
      step: 1,
      unit: lx("sn"),
      help: lx("0 = kareler yalnızca RAM'de."),
    }),
  ]);

  const privacyGroup = h("section", "settings-group uninstall-group");
  privacyGroup.dataset.groupTitle = t(lang, "privacy_rights.group");
  privacyGroup.append(h("div", "settings-group-title", t(lang, "privacy_rights.group")));
  privacyGroup.append(
    renderFieldDef(fInfo(t(lang, "privacy_rights.account_label"), t(lang, "privacy_rights.account_val"))),
    renderFieldDef(fInfo(t(lang, "privacy_rights.processing_label"), t(lang, "privacy_rights.processing_val"))),
    renderFieldDef(fInfo(t(lang, "privacy_rights.rights_label"), t(lang, "privacy_rights.rights_val"))),
  );
  const wipeRow = h("div", "field");
  const wipeInfo = h("div", "field-info");
  wipeInfo.append(
    h("span", "field-label", t(lang, "privacy_rights.wipe_label")),
    h("span", "field-help", t(lang, "privacy_rights.wipe_help")),
  );
  const wipeBtn = h("button", "btn btn-danger btn-sm", t(lang, "privacy_rights.wipe_button"));
  wipeBtn.type = "button";
  wipeBtn.id = "privacy-wipe-data-button";
  wipeBtn.addEventListener("click", () => promptWipeLocalData());
  wipeRow.append(wipeInfo, wipeBtn);
  privacyGroup.append(wipeRow);
  panel.append(privacyGroup);
}

function buildNetworkTab(panel: HTMLElement): void {
  addIntro(panel, lx("Çıkış kısıtları. Varsayılan olarak yalnızca izin listesindeki host'lara bağlantı açılır."));
  addGroup(panel, lx("PROXY"), [
    fSelect(lx("Proxy modu"), "network.proxyMode", [
      { value: "system", label: lx("Sistem proxy'si") },
      { value: "none", label: lx("Proxy yok") },
      { value: "manual", label: lx("Elle") },
    ], { level: "advanced" }),
    fText(lx("Proxy URL"), "network.proxyUrl", { level: "advanced", placeholder: "http://127.0.0.1:7890" }),
  ], { level: "advanced" });
  addGroup(panel, lx("ÇIKIŞ İZİN LİSTESİ"), [
    fToggle(lx("Yalnızca izin verilen host'lara çıkış"), "network.allowlistOnly", {
      level: "advanced",
      help: lx("Kapalıyken bile sağlayıcı izni ve yerel politika geçerlidir."),
    }),
    fLines(lx("İzinli host'lar (satır başına bir tane)"), "network.allowedHosts", {
      level: "expert",
      help: lx("Alt alan adları da eşleşir. Yerel sağlayıcılar için 127.0.0.1 ve localhost satırlarını koruyun."),
      placeholder: "opencode.ai\napi.deepseek.com\n127.0.0.1\nlocalhost",
    }),
  ], { level: "advanced" });
}

function buildIntegrationsTab(panel: HTMLElement): void {
  if (!state) return;
  const info = state.integrations;
  addIntro(
    panel,
    lx("Yerel MCP ve CLI köprüsü kapalı gelir. Açıldığında yalnızca 127.0.0.1 üzerinde dinler; her istek bearer token ister, onay istemleri bu uçlardan yanıtlanamaz; token config.json'a, olaylara veya günlüklere yazılmaz."),
  );
  addGroup(panel, lx("MCP SUNUCUSU"), [
    fToggle(lx("Yerel MCP köprüsü"), "integrations.mcp.enabled", {
      level: "advanced",
      help: lx("Yalnızca 127.0.0.1 üzerinde dinler; varsayılan kapalı."),
    }),
    fNumber(lx("Port"), "integrations.mcp.port", { level: "expert", min: 1024, max: 65535, step: 1 }),
    { ...fInfo(lx("Bağlama adresi"), lx("127.0.0.1 (sabit)")), level: "advanced" as const },
  ], { level: "advanced" });
  addGroup(panel, lx("CLI VE WEBHOOK"), [
    fToggle(lx("CLI köprüsü"), "integrations.cli.enabled", {
      level: "advanced",
      help: lx("Yerel komut satırı köprüsü (/v1/status, /v1/run, /v1/cancel); varsayılan kapalı."),
    }),
    fToggle(lx("Giden webhook'lar"), "integrations.webhooks.enabled", {
      level: "advanced",
      help: lx("Varsayılan kapalı."),
    }),
    fLines(lx("Webhook uç noktaları"), "integrations.webhooks.endpoints", {
      level: "expert",
      placeholder: "https://…",
      help: lx("Yalnızca webhook'lar etkinse ve izin listesi uygunsa çağrılır."),
    }),
  ], { level: "advanced" });

  const statusGroup = h("section", "settings-group");
  statusGroup.append(h("div", "settings-group-title", lx("YEREL KÖPRÜ DURUMU")));
  const appendInfoRow = (label: string, value: string | Node): void => {
    const row = h("div", "field field-wide field-readonly");
    const rowInfo = h("div", "field-info");
    rowInfo.append(h("span", "field-label", label));
    if (typeof value === "string") {
      row.append(rowInfo, h("span", "readonly-value", value));
    } else {
      const wrap = h("span", "readonly-value");
      wrap.append(value);
      row.append(rowInfo, wrap);
    }
    statusGroup.append(row);
  };
  if (info.error) appendInfoRow(lx("Durum"), badge(lx("HATA"), "danger"));
  else if (info.running) appendInfoRow(lx("Durum"), badge(lx("ÇALIŞIYOR"), "mint"));
  else if (info.enabled) appendInfoRow(lx("Durum"), badge(lx("BAŞLATILIYOR"), "amber"));
  else appendInfoRow(lx("Durum"), badge(lx("KAPALI"), "muted"));
  appendInfoRow(lx("Bağlama"), lx("127.0.0.1 (sabit) · yalnızca loopback"));
  appendInfoRow(lx("MCP uç noktası"), (info.mcpEnabled ? info.mcpUrl : lxT("{{0}} (kapalı)", [info.mcpUrl])));
  appendInfoRow(
    lx("CLI adresi"),
    (info.cliEnabled ? info.cliBaseUrl : lxT("{{0}} (kapalı)", [info.cliBaseUrl])),
  );
  appendInfoRow(
    lx("Bearer token"),
    (!info.tokenAvailable ? lx("henüz oluşturulmadı") : (info.tokenStored === "vault" ? lx("şifreli kasada (vault.bin)") : lx("yalnızca bu oturumda (kasa yok veya erişilemez)"))),
  );
  if (info.error) {
    statusGroup.append(h("p", "tab-note cap-note integration-error", lxT("Köprü hatası: {{0}}", [info.error])));
  }
  statusGroup.append(
    h(
      "p",
      "tab-note cap-note",
      lx("Köprüyü açtığınızda 32 rastgele baytlık bearer token üretilir; kasa kullanılabiliyorsa DPAPI ile şifrelenmiş vault.bin içinde saklanır. Token'ı yalnızca güvendiğiniz yerel istemcilere verin."),
    ),
  );
  if (canShowLevel("advanced")) panel.append(statusGroup);

  const tokenGroup = h("section", "settings-group");
  tokenGroup.append(h("div", "settings-group-title", lx("BEARER TOKEN · İSTEMCİ BAĞLANTISI")));
  const tokenRow = h("div", "field field-wide");
  const tokenInfo = h("div", "field-info");
  tokenInfo.append(
    h("span", "field-label", lx("Entegrasyon token'ı")),
    h(
      "span",
      "field-help",
      lx("Token yalnızca buradaki düğmelerle açığa çıkar; sekmeden ayrılınca veya ayarlar kapanınca arayüzden silinir. CLI için SKYFALL_TOKEN ortam değişkenine kopyalayın."),
    ),
  );
  const tokenControls = h("div", "key-row integration-token-row");
  const revealButton = h(
    "button",
    "btn btn-sm",
    (integrationTokenReveal ? lx("Token'ı gizle") : lx("Token'ı göster")),
  );
  revealButton.type = "button";
  revealButton.id = "integration-reveal-token";
  revealButton.disabled = !info.tokenAvailable || integrationBusy;
  revealButton.addEventListener("click", () => {
    if (integrationTokenReveal) {
      integrationTokenReveal = null;
      integrationNotice = null;
      renderSettingsTab(true);
    } else {
      void revealIntegrationToken();
    }
  });
  const copyButton = h("button", "btn btn-sm", lx("Kopyala"));
  copyButton.type = "button";
  copyButton.id = "integration-copy-token";
  copyButton.disabled = !info.tokenAvailable || integrationBusy;
  copyButton.addEventListener("click", () => {
    void copyIntegrationToken();
  });
  const rotateButton = h("button", "btn btn-ghost btn-sm", lx("Token'ı yenile"));
  rotateButton.type = "button";
  rotateButton.id = "integration-rotate-token";
  rotateButton.disabled = !info.enabled || integrationBusy;
  rotateButton.addEventListener("click", () => {
    if (!state?.integrations.enabled || integrationBusy) return;
    openConfirm(
      lx("Entegrasyon token'ı yenilensin mi?"),
      lx("Mevcut bearer token hemen geçersiz olur; bağlı MCP/CLI istemcilerinin yeni token ile güncellenmesi gerekir. Yeni token yalnızca kasa/oturum belleğinde tutulur ve burada bir kez açığa çıkarılabilir."),
      lx("Yenile"),
      () => {
        void rotateIntegrationTokenNow();
      },
    );
  });
  tokenControls.append(revealButton, copyButton, rotateButton);
  tokenRow.append(tokenInfo, tokenControls);
  if (integrationTokenReveal) {
    const tokenOutput = h("input", "inp mono integration-token-output");
    tokenOutput.type = "text";
    tokenOutput.readOnly = true;
    tokenOutput.spellcheck = false;
    tokenOutput.autocomplete = "off";
    tokenOutput.id = "integration-token-value";
    tokenOutput.setAttribute("aria-label", lx("Entegrasyon bearer token"));
    tokenOutput.value = integrationTokenReveal;
    tokenRow.append(tokenOutput);
  }
  tokenGroup.append(tokenRow);
  if (integrationNotice) {
    tokenGroup.append(
      h(
        "p",
        `tab-note integration-notice ${
          integrationNotice.tone === "error" ? "integration-error" : "integration-ok"
        }`,
        integrationNotice.text,
      ),
    );
  }
  if (canShowLevel("advanced")) panel.append(tokenGroup);
}

async function revealIntegrationToken(): Promise<void> {
  if (!state || integrationBusy) return;
  integrationBusy = true;
  integrationNotice = null;
  try {
    const result = await skyfall.getIntegrationToken();
    if (!result.ok) {
      integrationNotice = {
        text: (result.errors[0] ?? lx("Entegrasyon token'ı alınamadı.")),
        tone: "error",
      };
      return;
    }
    integrationTokenReveal = result.token;
    applyState(result.state);
  } catch (error) {
    integrationNotice = {
      text: (error instanceof Error ? error.message : lx("Entegrasyon token'ı alınamadı.")),
      tone: "error",
    };
  } finally {
    integrationBusy = false;
    renderSettingsTab(true);
  }
}

async function copyIntegrationToken(): Promise<void> {
  if (!state || integrationBusy) return;
  integrationBusy = true;
  try {
    let token = integrationTokenReveal;
    if (!token) {
      const result = await skyfall.getIntegrationToken();
      if (!result.ok) {
        integrationNotice = {
          text: (result.errors[0] ?? lx("Entegrasyon token'ı alınamadı.")),
          tone: "error",
        };
        return;
      }
      token = result.token;
      integrationTokenReveal = token;
      applyState(result.state);
    }
    const copied = await skyfall.copyText(token);
    integrationNotice = copied
      ? { text: lx("Token panoya kopyalandı."), tone: "ok" }
      : { text: lx("Token panoya kopyalanamadı."), tone: "error" };
  } catch (error) {
    integrationNotice = {
      text: (error instanceof Error ? error.message : lx("Token panoya kopyalanamadı.")),
      tone: "error",
    };
  } finally {
    integrationBusy = false;
    renderSettingsTab(true);
  }
}

async function rotateIntegrationTokenNow(): Promise<void> {
  if (!state || integrationBusy) return;
  integrationBusy = true;
  integrationTokenReveal = null;
  try {
    const result = await skyfall.rotateIntegrationToken();
    if (!result.ok) {
      integrationNotice = {
        text: (result.errors[0] ?? lx("Entegrasyon token'ı yenilenemedi.")),
        tone: "error",
      };
      return;
    }
    integrationTokenReveal = result.token;
    integrationNotice = { text: lx("Token yenilendi; eski token artık geçersiz."), tone: "ok" };
    applyState(result.state);
  } catch (error) {
    integrationNotice = {
      text: (error instanceof Error ? error.message : lx("Entegrasyon token'ı yenilenemedi.")),
      tone: "error",
    };
  } finally {
    integrationBusy = false;
    renderSettingsTab(true);
  }
}

/* ---------- Onboarding wizard ---------- */

function onboardingVisible(): boolean {
  return state !== null && state.config.general.onboardingComplete !== true;
}

function isEditingOnboarding(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLInputElement) || !onboardingCard.contains(active)) return false;
  return active.type !== "checkbox";
}

async function applyOnboardingPatch(patch: unknown, okMessage?: string): Promise<boolean> {
  if (!state) return false;
  const result = await skyfall.updateConfig(patch);
  if (!result.ok) {
    onboardingNotice = {
      text: (result.errors[0] ?? lx("Ayar kaydedilemedi.")),
      tone: "error",
    };
    renderOnboarding(true);
    return false;
  }
  if (okMessage) onboardingNotice = { text: okMessage, tone: "ok" };
  applyState(result.state);
  renderOnboarding(true);
  return true;
}

function onboardingBullets(items: string[]): HTMLUListElement {
  const list = h("ul", "onboarding-list");
  for (const item of items) list.append(h("li", "", item));
  return list;
}

function onboardingToggleRow(
  label: string,
  help: string,
  checked: boolean,
  onChange: (checked: boolean) => void | Promise<void>,
): HTMLDivElement {
  const row = h("div", "field onboarding-field");
  const info = h("div", "field-info");
  info.append(h("span", "field-label", label), h("span", "field-help", help));
  const control = h("div", "field-control");
  const wrap = h("label", "switch");
  const input = h("input");
  input.type = "checkbox";
  input.checked = checked;
  input.setAttribute("aria-label", label);
  input.addEventListener("change", () => {
    void onChange(input.checked);
  });
  wrap.append(input, h("span", "track"));
  control.append(wrap);
  row.append(info, control);
  return row;
}

function onboardingReadonlyRow(label: string, value: string | Node): HTMLDivElement {
  const row = h("div", "field field-wide field-readonly onboarding-field");
  const info = h("div", "field-info");
  info.append(h("span", "field-label", label));
  if (typeof value === "string") {
    row.append(info, h("span", "readonly-value", value));
  } else {
    const wrap = h("span", "readonly-value");
    wrap.append(value);
    row.append(info, wrap);
  }
  return row;
}

function renderOnboardingStepBody(body: HTMLDivElement, step: number): void {
  if (!state) return;
  const cfg = state.config;
  const lang = activeLang();
  if (step === 0) {
    const langRow = h("div", "onboarding-lang-row");
    const langLabel = h("label", "onboarding-lang-label", t(lang, "onboarding.lang_label"));
    const langSelect = h("select", "inp inp-select");
    langSelect.id = "onboarding-language-select";
    langLabel.htmlFor = langSelect.id;
    for (const code of SUPPORTED_LANGUAGES) {
      const opt = h("option");
      opt.value = code;
      opt.textContent = LANGUAGE_NAMES[code];
      if (code === lang) opt.selected = true;
      langSelect.append(opt);
    }
    langSelect.value = lang;
    langSelect.addEventListener("change", () => {
      void applyOnboardingPatch({ general: { language: langSelect.value } });
    });
    langRow.append(langLabel, langSelect);
    body.append(
      langRow,
      statRow([
        [t(lang, "onboarding.stat.local_val"), t(lang, "onboarding.stat.local_label")],
        ["0", t(lang, "onboarding.stat.telemetry_label")],
        [lx("RAM"), t(lang, "onboarding.stat.frames_label")],
      ]),
      onboardingBullets([
        t(lang, "onboarding.bullet.ram"),
        t(lang, "onboarding.bullet.dpapi"),
        t(lang, "onboarding.bullet.egress"),
        t(lang, "onboarding.bullet.safety"),
      ]),
    );
    return;
  }
  if (step === 1) {
    body.append(
      onboardingToggleRow(
        t(lang, "onboarding.local_only.label"),
        t(lang, "onboarding.local_only.help"),
        cfg.privacy.localOnly,
        async (checked) => {
          await applyOnboardingPatch(
            { privacy: { localOnly: checked } },
            t(lang, checked ? "onboarding.local_only.on" : "onboarding.local_only.off"),
          );
        },
      ),
      onboardingReadonlyRow(
        t(lang, "onboarding.telemetry.label"),
        badge(t(lang, "onboarding.telemetry.badge"), "mint"),
      ),
      onboardingReadonlyRow(
        t(lang, "onboarding.frames.label"),
        t(lang, "onboarding.frames.val", {
          frames: cfg.capture.ringBufferFrames,
          fps: cfg.capture.targetFps,
        }),
      ),
      onboardingReadonlyRow(
        t(lang, "onboarding.typed.label"),
        t(lang, cfg.privacy.storeTypedText ? "onboarding.typed.stored" : "onboarding.typed.masked"),
      ),
      onboardingReadonlyRow(
        t(lang, "onboarding.screenshots.label"),
        t(
          lang,
          cfg.privacy.storeScreenshots
            ? "onboarding.screenshots.stored"
            : "onboarding.screenshots.ram",
        ),
      ),
      h("p", "tab-note", t(lang, "onboarding.consent_note")),
    );
    return;
  }
  if (step === 2) {
    const active = state.providers.find((provider) => provider.active);
    if (!active) {
      body.append(h("p", "tab-note integration-error", t(lang, "onboarding.provider.missing")));
      return;
    }
    const selectRow = h("div", "field onboarding-field");
    const selectInfo = h("div", "field-info");
    selectInfo.append(
      h("span", "field-label", t(lang, "onboarding.provider.label")),
      h("span", "field-help", t(lang, "onboarding.provider.help")),
    );
    const selectControl = h("div", "field-control");
    const select = h("select", "inp inp-select");
    select.id = "onboarding-provider-select";
    select.setAttribute("aria-label", t(lang, "onboarding.provider.label"));
    for (const entry of buildProviderEntries()) {
      const summary = entry.summary;
      if (!summary) continue;
      const option = h("option");
      option.value = summary.id;
      const flags: string[] = [];
      if (summary.active) flags.push(t(lang, "onboarding.provider.flag_active"));
      if (summary.online === false) flags.push(t(lang, "onboarding.provider.flag_offline"));
      else if (entry.discovered) {
        flags.push(
          entry.discovered.models.length > 0
            ? t(lang, "onboarding.provider.flag_models", { count: entry.discovered.models.length })
            : t(lang, "onboarding.provider.flag_no_vision"),
        );
      } else if (summary.discovered) flags.push(t(lang, "onboarding.provider.flag_no_vision"));
      else flags.push(t(lang, "onboarding.provider.flag_custom"));
      option.textContent = `${summary.name} · ${summary.id} · ${flags.join(" · ")}`;
      option.disabled = !summary.active && providerSelectDisabled(summary);
      if (summary.id === active.id) option.selected = true;
      select.append(option);
    }
    select.value = active.id;
    select.addEventListener("change", () => {
      const providerId = select.value;
      void (async () => {
        const result = await skyfall.selectProvider(providerId);
        if (!result.ok) {
          onboardingNotice = {
            text: result.errors[0] ?? t(lang, "onboarding.provider.select_failed"),
            tone: "error",
          };
          renderOnboarding(true);
          return;
        }
        applyState(result.state);
        onboardingNotice = { text: t(lang, "onboarding.provider.selected"), tone: "ok" };
        renderOnboarding(true);
      })();
    });
    selectControl.append(select);
    selectRow.append(selectInfo, selectControl);
    body.append(selectRow);

    const providerCard = h("div", "onboarding-provider");
    const providerTop = h("div", "provider-card-top");
    providerTop.append(
      h("span", "provider-name", `${active.id} · ${active.model}`),
      badge(
        t(lang, active.local ? "onboarding.provider.local_badge" : "onboarding.provider.cloud_badge"),
        active.local ? "mint" : "amber",
      ),
    );
    providerCard.append(
      providerTop,
      h(
        "span",
        "provider-model mono",
        (active.baseUrl || ((active.transport === "gateway" ? lx("OpenCode gateway") : t(lang, "onboarding.provider.no_baseurl")))),
      ),
      h(
        "span",
        "provider-model",
        active.blockers.length === 0
          ? t(lang, "onboarding.provider.ready")
          : t(lang, "onboarding.provider.blocker_prefix", {
              msg: active.blockers.map((blocker) => blocker.message).join(" · "),
            }),
      ),
    );
    body.append(providerCard);

    if (active.consentRequired) {
      body.append(
        onboardingToggleRow(
          t(lang, "onboarding.provider.consent_label"),
          t(
            lang,
            cfg.privacy.localOnly
              ? "onboarding.provider.consent_help_local_only"
              : "onboarding.provider.consent_help",
          ),
          active.consentGiven,
          async (checked) => {
            await applyOnboardingPatch(
              { privacy: { providerConsent: { [active.id]: checked } } },
              t(lang, checked ? "onboarding.provider.consent_on" : "onboarding.provider.consent_off", {
                id: active.id,
              }),
            );
          },
        ),
      );
    } else {
      body.append(h("p", "tab-note", t(lang, "onboarding.provider.local_note")));
    }

    const keyRow = h("div", "onboarding-key");
    const keyInfo = h("div", "field-info");
    const keyStatus = h("div", "onboarding-key-status");
    keyStatus.append(h("span", "field-label", t(lang, "onboarding.key.label")));
    if (active.apiKeyConfigured) keyStatus.append(badge(t(lang, "onboarding.key.saved_badge"), "mint"));
    keyInfo.append(
      keyStatus,
      h(
        "span",
        "field-help",
        `${
          active.transport === "gateway"
            ? t(lang, "onboarding.key.gateway_prefix")
            : active.transport === "auto" && active.preset !== "custom" && !active.apiKeyConfigured
              ? t(lang, "onboarding.key.auto_prefix")
              : ""
        }${t(
          lang,
          state.vault.persistent
            ? "onboarding.key.help_persistent"
            : "onboarding.key.help_session",
        )}`,
      ),
    );
    const keyControls = h("div", "key-row");
    const keyInput = h("input", "inp");
    keyInput.type = "password";
    keyInput.autocomplete = "off";
    keyInput.spellcheck = false;
    keyInput.id = "onboarding-api-key-input";
    keyInput.setAttribute("aria-label", t(lang, "onboarding.key.aria", { id: active.id }));
    keyInput.placeholder = active.apiKeyConfigured
      ? t(lang, "onboarding.key.placeholder_replace")
      : state.vault.persistent
        ? t(lang, "onboarding.key.placeholder_vault")
        : t(lang, "onboarding.key.placeholder_session");
    const saveKeyButton = h(
      "button",
      "btn btn-sm",
      t(lang, active.apiKeyConfigured ? "onboarding.key.replace" : "onboarding.key.save"),
    );
    saveKeyButton.type = "button";
    saveKeyButton.id = "onboarding-save-key";
    saveKeyButton.addEventListener("click", () => {
      void saveOnboardingKey(active.id, keyInput);
    });
    keyInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      void saveOnboardingKey(active.id, keyInput);
    });
    keyControls.append(keyInput, saveKeyButton);
    if (active.apiKeyConfigured) {
      const clearButton = h("button", "btn btn-ghost btn-sm", t(lang, "onboarding.key.clear"));
      clearButton.type = "button";
      clearButton.addEventListener("click", () => {
        void clearOnboardingKey(active.id);
      });
      keyControls.append(clearButton);
    }
    keyRow.append(keyInfo, keyControls);
    body.append(keyRow);
    if (active.local) {
      body.append(h("p", "tab-note", t(lang, "onboarding.key.local_note")));
    }

    const discovered = catalogProviderFor(active, state.catalog);
    if (discovered && discovered.models.length > 0) {
      const modelField = h("div", "field onboarding-field");
      const modelInfo = h("div", "field-info");
      modelInfo.append(
        h("span", "field-label", t(lang, "onboarding.model.label", { count: discovered.models.length })),
        h(
          "span",
          "field-help",
          t(lang, active.modelImageCapable === true ? "onboarding.model.help_ok" : "onboarding.model.help_filter"),
        ),
      );
      const modelControl = h("div", "field-control");
      const modelSelect = h("select", "inp inp-select");
      modelSelect.id = "onboarding-model-select";
      modelSelect.setAttribute("aria-label", t(lang, "onboarding.model.aria"));
      const hasSelected = discovered.models.some((model) => model.id === active.model);
      if (!hasSelected) {
        const placeholder = h("option");
        placeholder.value = "";
        placeholder.textContent = active.model
          ? t(lang, "onboarding.model.placeholder_bad", { model: active.model })
          : t(lang, "onboarding.model.placeholder");
        placeholder.disabled = true;
        placeholder.selected = true;
        modelSelect.append(placeholder);
      }
      for (const model of discovered.models) {
        const option = h("option");
        option.value = model.id;
        const kindTag = t(
          lang,
          model.vision !== false ? "onboarding.model.tag_vision" : "onboarding.model.tag_text",
        );
        option.textContent = `${model.name}${model.free ? t(lang, "onboarding.model.free_tag") : ""}${kindTag}`;
        if (hasSelected && model.id === active.model) option.selected = true;
        modelSelect.append(option);
      }
      modelSelect.addEventListener("change", () => {
        const modelId = modelSelect.value;
        if (!modelId) return;
        const providerId = active.id;
        void (async () => {
          const result = await skyfall.selectModel(providerId, modelId);
          if (!result.ok) {
            onboardingNotice = {
              text: result.errors[0] ?? t(lang, "onboarding.model.select_failed"),
              tone: "error",
            };
            renderOnboarding(true);
            return;
          }
          applyState(result.state);
          onboardingNotice = { text: t(lang, "onboarding.model.selected"), tone: "ok" };
          renderOnboarding(true);
        })();
      });
      modelControl.append(modelSelect);
      modelField.append(modelInfo, modelControl);
      body.append(modelField);
    } else if (discovered) {
      body.append(h("p", "tab-note integration-error", t(lang, "onboarding.model.none")));
    } else {
      const missingWrap = h("div", "onboarding-catalog-missing");
      missingWrap.append(
        h(
          "p",
          "tab-note",
          state.catalog.error
            ? t(lang, "onboarding.catalog.error", { error: state.catalog.error })
            : t(lang, "onboarding.catalog.empty"),
        ),
      );
      const refreshBtn = h(
        "button",
        "btn btn-sm",
        t(lang, catalogRefreshing ? "onboarding.catalog.refreshing" : "onboarding.catalog.refresh"),
      );
      refreshBtn.type = "button";
      refreshBtn.disabled = catalogRefreshing;
      refreshBtn.addEventListener("click", () => {
        void refreshCatalogFromOnboarding();
      });
      missingWrap.append(refreshBtn);
      body.append(missingWrap);
    }
    return;
  }
  if (step === 3) {
    const ks = cfg.safety.killSwitch;
    body.append(
      onboardingReadonlyRow(
        t(lang, "onboarding.safety.kill_label"),
        `Esc ×${ks.presses} · ${ks.windowMs} ms · ${t(lang, state.killSwitch.armed ? "onboarding.safety.kill_armed" : "onboarding.safety.kill_disarmed")}`,
      ),
      onboardingReadonlyRow(
        t(lang, "onboarding.safety.timeout_label"),
        t(lang, "onboarding.safety.timeout_val", { sec: Math.round(cfg.safety.approvalTimeoutMs / 1000) }),
      ),
      onboardingReadonlyRow(
        t(lang, "onboarding.safety.secure_label"),
        t(lang, "onboarding.safety.secure_val"),
      ),
      onboardingReadonlyRow(t(lang, "onboarding.safety.mode_label"), modeLabel(cfg.agent.mode)),
      onboardingBullets([
        t(lang, "onboarding.safety.b1"),
        t(lang, "onboarding.safety.b2"),
        t(lang, "onboarding.safety.b3"),
        t(lang, "onboarding.safety.b4"),
      ]),
    );
    return;
  }

  const integrations = state.integrations;
  body.append(
    h("p", "tab-note", t(lang, "onboarding.bridge.note")),
    onboardingToggleRow(
      t(lang, "onboarding.bridge.mcp_label"),
      t(lang, "onboarding.bridge.mcp_help", { port: cfg.integrations.mcp.port }),
      cfg.integrations.mcp.enabled,
      async (checked) => {
        await applyOnboardingPatch(
          { integrations: { mcp: { enabled: checked } } },
          t(lang, checked ? "onboarding.bridge.mcp_on" : "onboarding.bridge.mcp_off"),
        );
      },
    ),
    onboardingToggleRow(
      t(lang, "onboarding.bridge.cli_label"),
      t(lang, "onboarding.bridge.cli_help"),
      cfg.integrations.cli.enabled,
      async (checked) => {
        await applyOnboardingPatch(
          { integrations: { cli: { enabled: checked } } },
          t(lang, checked ? "onboarding.bridge.cli_on" : "onboarding.bridge.cli_off"),
        );
      },
    ),
  );
  let bridgeStatus = t(lang, "onboarding.bridge.off");
  if (integrations.error) bridgeStatus = t(lang, "onboarding.bridge.error", { error: integrations.error });
  else if (integrations.running) bridgeStatus = t(lang, "onboarding.bridge.running", { url: integrations.cliBaseUrl });
  else if (integrations.enabled) bridgeStatus = t(lang, "onboarding.bridge.starting");
  body.append(
    onboardingReadonlyRow(t(lang, "onboarding.bridge.status_label"), bridgeStatus),
    onboardingReadonlyRow(
      t(lang, "onboarding.bridge.token_label"),
      !integrations.tokenAvailable
        ? t(lang, "onboarding.bridge.token_none")
        : integrations.tokenStored === "vault"
          ? t(lang, "onboarding.bridge.token_vault")
          : t(lang, "onboarding.bridge.token_session"),
    ),
    h("p", "tab-note", t(lang, "onboarding.bridge.foot")),
  );
}

async function refreshCatalogFromOnboarding(): Promise<void> {
  if (catalogRefreshing) return;
  const lang = activeLang();
  catalogRefreshing = true;
  renderOnboarding(true);
  try {
    const result = await skyfall.refreshCatalog();
    if (result.state) applyState(result.state);
    onboardingNotice = result.ok
      ? { text: t(lang, "onboarding.catalog.updated"), tone: "ok" }
      : { text: result.errors[0] ?? t(lang, "onboarding.catalog.failed"), tone: "error" };
  } catch (error) {
    onboardingNotice = {
      text: error instanceof Error ? error.message : t(lang, "onboarding.catalog.failed"),
      tone: "error",
    };
  } finally {
    catalogRefreshing = false;
    renderOnboarding(true);
  }
}

async function saveOnboardingKey(providerId: string, input: HTMLInputElement): Promise<boolean> {
  const lang = activeLang();
  const raw = input.value;
  if (!raw.trim()) {
    onboardingNotice = { text: t(lang, "onboarding.key.empty"), tone: "error" };
    renderOnboarding(true);
    return false;
  }
  const result = await skyfall.setApiKey(providerId, raw);
  if (!result.ok) {
    onboardingNotice = {
      text: result.errors[0] ?? t(lang, "onboarding.key.save_failed"),
      tone: "error",
    };
    renderOnboarding(true);
    return false;
  }
  input.value = "";
  applyState(result.state);
  const savedProvider = result.state.providers.find((provider) => provider.id === providerId);
  const hint = providerBlockerHint(savedProvider?.blockers ?? []);
  if (!result.state.vault.persistent) {
    onboardingNotice = { text: lx("Kasa kullanılamıyor; anahtar yalnızca bu oturumda tutuluyor."), tone: "error" };
  } else if (hint) {
    onboardingNotice = {
      text: lxT("API anahtarı DPAPI kasasına kaydedildi.{{0}}", [hint]),
      tone: "error",
    };
  } else {
    onboardingNotice = { text: lx("API anahtarı DPAPI kasasına kaydedildi."), tone: "ok" };
  }
  renderOnboarding(true);
  return true;
}

async function clearOnboardingKey(providerId: string): Promise<void> {
  const result = await skyfall.clearApiKey(providerId);
  if (!result.ok) {
    onboardingNotice = {
      text: (result.errors[0] ?? lx("API anahtarı silinemedi.")),
      tone: "error",
    };
    renderOnboarding(true);
    return;
  }
  applyState(result.state);
  onboardingNotice = { text: lx("API anahtarı silindi."), tone: "ok" };
  renderOnboarding(true);
}

function renderOnboarding(force: boolean): void {
  if (!state || !onboardingVisible()) {
    onboardingOverlay.hidden = true;
    if (onboardingCard.childElementCount > 0) onboardingCard.replaceChildren();
    return;
  }
  if (!force && isEditingOnboarding()) return;
  const wasHidden = onboardingOverlay.hidden;
  const focusWasInside = onboardingCard.contains(document.activeElement);
  const step = Math.min(Math.max(onboardingStep, 0), ONBOARDING_STEPS.length - 1);
  onboardingStep = step;
  const info = ONBOARDING_STEPS[step];
  if (!info) return;

  const lang = activeLang();
  onboardingCard.replaceChildren();
  const top = h("div", "onboarding-top");
  top.append(
    h(
      "span",
      "onboarding-kicker",
      t(lang, "onboarding.kicker", { step: step + 1, total: ONBOARDING_STEPS.length }),
    ),
  );
  const skipButton = h("button", "btn btn-ghost btn-sm", t(lang, "onboarding.skip"));
  skipButton.type = "button";
  skipButton.id = "onboarding-skip";
  skipButton.title = t(lang, "onboarding.skip");
  skipButton.addEventListener("click", () => {
    onboardingNotice = null;
    void applyOnboardingPatch({ general: { onboardingComplete: true } });
  });
  top.append(skipButton);

  const title = h("h2", "onboarding-title", t(lang, `onboarding.step${step + 1}.title`));
  title.id = "onboarding-title";
  const lead = h("p", "onboarding-lead", t(lang, `onboarding.step${step + 1}.lead`));
  const body = h("div", "onboarding-body");
  renderOnboardingStepBody(body, step);

  const footer = h("div", "onboarding-foot");
  const dots = h("div", "onboarding-dots");
  dots.setAttribute("aria-hidden", "true");
  for (let index = 0; index < ONBOARDING_STEPS.length; index++) {
    const dot = h("span", `onboarding-dot${index === step ? " active" : index < step ? " done" : ""}`);
    dots.append(dot);
  }
  const backButton = h("button", "btn btn-sm", t(lang, "onboarding.back"));
  backButton.type = "button";
  backButton.id = "onboarding-back";
  backButton.disabled = step === 0;
  backButton.addEventListener("click", () => {
    if (onboardingStep <= 0) return;
    onboardingStep--;
    onboardingNotice = null;
    renderOnboarding(true);
  });
  const primary = h(
    "button",
    "btn btn-primary btn-sm",
    t(lang, step === ONBOARDING_STEPS.length - 1 ? "onboarding.finish" : "onboarding.next"),
  );
  primary.type = "button";
  if (step === ONBOARDING_STEPS.length - 1) primary.id = "onboarding-finish";
  else primary.id = "onboarding-next";
  primary.addEventListener("click", () => {
    // Step 2 owns the provider API key. A key typed but not explicitly saved
    // must be persisted before advancing so "İleri" never silently drops it.
    if (step === 2) {
      const keyInput = document.getElementById("onboarding-api-key-input") as HTMLInputElement | null;
      const providerId = state?.providers.find((provider) => provider.active)?.id;
      if (keyInput && keyInput.value.trim().length > 0 && providerId) {
        if (primary.disabled) return;
        primary.disabled = true;
        void saveOnboardingKey(providerId, keyInput).then((saved) => {
          if (!saved) return;
          onboardingStep = step + 1;
          renderOnboarding(true);
        });
        return;
      }
    }
    if (onboardingStep < ONBOARDING_STEPS.length - 1) {
      onboardingStep++;
      onboardingNotice = null;
      renderOnboarding(true);
    } else {
      onboardingNotice = null;
      void applyOnboardingPatch({ general: { onboardingComplete: true } });
    }
  });
  const spacer = h("span", "spacer");
  footer.append(dots, spacer, backButton, primary);

  onboardingCard.append(
    top,
    title,
    lead,
    body,
    ...(onboardingNotice
      ? [
          h(
            "p",
            `onboarding-notice ${
              onboardingNotice.tone === "error" ? "integration-error" : "integration-ok"
            }`,
            onboardingNotice.text,
          ),
        ]
      : []),
    footer,
  );
  onboardingOverlay.hidden = false;
  onboardingOverlay.dataset.step = String(step);
  if (wasHidden || focusWasInside) primary.focus();
}

function buildPerformanceTab(panel: HTMLElement): void {
  addIntro(panel, lx("Yerel yakalama ve algı iş parçacığı önceliği. 60 FPS hedefi için 16 ms kare bütçesi korunur."));
  addGroup(panel, lx("İŞ PARÇACIKLARI"), [
    fSelect(lx("Yakalama önceliği"), "performance.capturePriority", [
      { value: "normal", label: lx("Normal") },
      { value: "high", label: lx("Yüksek") },
    ], { level: "advanced" }),
    fToggle(lx("GPU kullan"), "performance.useGpu", {
      level: "advanced",
      help: lx("DXGI Desktop Duplication donanım yolunu tercih eder."),
    }),
    fNumber(lx("Bütçe uyarı eşiği"), "performance.budgetWarningMs", {
      level: "expert",
      min: 1,
      max: 1000,
      step: 1,
      unit: "ms",
      help: lx("Aşıldığında geliştirici katmanında uyarı üretilir."),
    }),
  ], { level: "advanced" });
}

function buildDeveloperTab(panel: HTMLElement): void {
  addIntro(panel, lx("Geliştirici ve tanılama seçenekleri. Replay bellek içi halka tamponu kullanır; kareler diske yazılmaz."));
  addGroup(panel, lx("TANILAMA"), [
    fToggle(lx("Geliştirici modu"), "developer.devMode", {
      level: "expert",
      help: lx("Ayrıntılı günlük ve DevTools erişimi (paketlenmiş sürümde sınırlı)."),
    }),
    fToggle(lx("Durum katmanı gösterimi"), "developer.showOverlay", {
      level: "expert",
      help: lx("Hedef kutuları ve kare süresi katmanı (P1 algı hattıyla)."),
    }),
    fToggle(lx("Halka tampon tekrar oynatma"), "developer.replay.enabled", {
      level: "expert",
      help: lx("Yalnızca RAM'de son kareleri tutar (P1)."),
    }),
    fNumber(lx("Azami tekrar süresi"), "developer.replay.maxSeconds", {
      level: "expert",
      min: 1,
      max: 300,
      step: 1,
      unit: lx("sn"),
    }),
    fToggle(lx("Açılışta yakalama ölçümü"), "developer.benchOnStart", {
      level: "expert",
      help: lx("Yardımcı açılır açılmaz kısa FPS ölçümü çalıştırır."),
    }),
  ], { level: "expert" });
}

/* ---------- Wiring ---------- */

/* ---------- Command palette (Skydive-style) ---------- */

type PaletteIconName =
  | "search"
  | "run"
  | "stop"
  | "settings"
  | "close"
  | "status"
  | "shield"
  | "eye"
  | "cursor"
  | "app"
  | "terminal"
  | "mic"
  | "check"
  | "say"
  | "keyboard"
  | "clipboard"
  | "globe"
  | "spark";

interface IconSpec {
  tag: "path" | "circle" | "rect" | "line";
  attrs: Record<string, string>;
}

const PALETTE_ICONS: Record<PaletteIconName, IconSpec[]> = {
  search: [
    { tag: "circle", attrs: { cx: "7", cy: "7", r: "4.2" } },
    { tag: "path", attrs: { d: "M10.2 10.2 13.6 13.6" } },
  ],
  run: [{ tag: "path", attrs: { d: "M5 3.2 12.2 8 5 12.8Z", fill: "currentColor", stroke: "none" } }],
  stop: [
    {
      tag: "rect",
      attrs: { x: "4", y: "4", width: "8", height: "8", rx: "1.6", fill: "currentColor", stroke: "none" },
    },
  ],
  settings: [
    { tag: "circle", attrs: { cx: "8", cy: "8", r: "2" } },
    {
      tag: "path",
      attrs: {
        d: "M8 1.6v1.7M8 12.7v1.7M1.6 8h1.7M12.7 8h1.7M3.5 3.5l1.2 1.2M11.3 11.3l1.2 1.2M12.5 3.5l-1.2 1.2M4.7 11.3l-1.2 1.2",
      },
    },
  ],
  close: [{ tag: "path", attrs: { d: "M4 4l8 8M12 4l-8 8" } }],
  status: [{ tag: "path", attrs: { d: "M2.6 4.2h10.8M2.6 8h10.8M2.6 11.8h6.6" } }],
  shield: [{ tag: "path", attrs: { d: "M8 2 13 3.8v3.7c0 3-2.1 5.2-5 6.5-2.9-1.3-5-3.5-5-6.5V3.8Z" } }],
  eye: [
    {
      tag: "path",
      attrs: {
        d: "M1.5 8s2.4-4.1 6.5-4.1S14.5 8 14.5 8s-2.4 4.1-6.5 4.1S1.5 8 1.5 8Z",
      },
    },
    { tag: "circle", attrs: { cx: "8", cy: "8", r: "1.7" } },
  ],
  cursor: [{ tag: "path", attrs: { d: "M4 2.3 11.6 9l-3.3.4 2 3.8-1.5.8-2-3.8L4 12.4Z" } }],
  app: [
    { tag: "rect", attrs: { x: "2.2", y: "3", width: "11.6", height: "10", rx: "2" } },
    { tag: "path", attrs: { d: "M2.2 6.1h11.6" } },
  ],
  terminal: [{ tag: "path", attrs: { d: "M3 4.6 6.4 8 3 11.4M7.4 11.4h5.2" } }],
  mic: [
    {
      tag: "path",
      attrs: { d: "M6.1 2.4a1.9 1.9 0 0 1 3.8 0V7a1.9 1.9 0 0 1-3.8 0ZM3.8 7.4a4.2 4.2 0 0 0 8.4 0M8 11.6V14" },
    },
  ],
  check: [{ tag: "path", attrs: { d: "M3.2 8.4 6.5 11.5 12.8 4.8" } }],
  say: [{ tag: "path", attrs: { d: "M2.6 3.4h10.8v7.3H7.2L4 13.4v-2.7H2.6Z" } }],
  keyboard: [
    { tag: "rect", attrs: { x: "1.8", y: "4", width: "12.4", height: "8", rx: "1.8" } },
    { tag: "path", attrs: { d: "M4.3 6.6h.01M6.5 6.6h.01M8.7 6.6h.01M10.9 6.6h.01M5.2 9.4h5.6" } },
  ],
  clipboard: [
    { tag: "rect", attrs: { x: "3.2", y: "3", width: "9.6", height: "10.8", rx: "1.8" } },
    { tag: "path", attrs: { d: "M5.8 3V2.2h4.4V3M5.6 7.2h4.8M5.6 9.6h3.2" } },
  ],
  globe: [
    { tag: "circle", attrs: { cx: "8", cy: "8", r: "5.7" } },
    { tag: "path", attrs: { d: "M2.4 8h11.2M8 2.3c2.2 2 2.2 9.4 0 11.4-2.2-2-2.2-9.4 0-11.4Z" } },
  ],
  spark: [{ tag: "path", attrs: { d: "M8.8 1.6 3.6 8.8h3.3L6.6 14.4l5.9-7.4H9.1Z" } }],
};

function svgIcon(name: PaletteIconName): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const spec of PALETTE_ICONS[name] ?? PALETTE_ICONS.spark) {
    const shape = document.createElementNS(ns, spec.tag);
    for (const [key, value] of Object.entries(spec.attrs)) shape.setAttribute(key, value);
    svg.append(shape);
  }
  return svg;
}

interface PaletteAction {
  icon: PaletteIconName;
  title: string;
  detail: string;
}

interface PaletteItem {
  icon: PaletteIconName;
  title: string;
  subtitle: string;
  section?: string;
  side?: string;
  sideTone?: "mint" | "amber" | "danger" | "info" | "muted";
  /** Extra text used only by palette filtering (for example a full prompt). */
  search?: string;
  run?: () => void;
}

let paletteDirty = false;

function paletteIconForAction(action: string): PaletteIconName {
  switch (action) {
    case "open":
    case "launch_app":
    case "focus_window":
    case "window":
      return "app";
    case "click":
    case "double_click":
    case "right_click":
    case "middle_click":
    case "move":
    case "drag":
    case "stroke":
    case "scroll":
    case "invoke":
    case "set_value":
      return "cursor";
    case "type":
    case "press":
    case "hotkey":
      return "keyboard";
    case "clipboard_read":
    case "clipboard_write":
      return "clipboard";
    case "look":
    case "list_windows":
      return "eye";
    case "say":
      return "say";
    case "done":
      return "check";
    default:
      return "terminal";
  }
}

function paletteActionTitle(action: string): string {
  switch (action) {
    case "look":
      return lx("Ekrana bakar");
    case "move":
      return lx("İmleci taşır");
    case "click":
      return lx("Tıklar");
    case "double_click":
      return lx("Çift tıklar");
    case "right_click":
      return lx("Sağ tıklar");
    case "middle_click":
      return lx("Orta tıklar");
    case "drag":
      return lx("Sürükler");
    case "stroke":
      return lx("Serbest çizer");
    case "scroll":
      return lx("Kaydırır");
    case "type":
      return "Yazar";
    case "press":
      return lx("Tuşa basar");
    case "hotkey":
      return lx("Kısayol kullanır");
    case "wait":
      return "Bekler";
    case "focus_window":
      return lx("Pencereye odaklanır");
    case "window":
      return lx("Pencereyi yönetir");
    case "launch_app":
      return lx("Uygulama açar");
    case "open":
      return lx("Açar");
    case "clipboard_read":
      return lx("Panoyu okur");
    case "clipboard_write":
      return lx("Panoya yazar");
    case "invoke":
      return lx("Öğeye tıklar");
    case "set_value":
      return lx("Değer yazar");
    case "list_windows":
      return lx("Pencereleri listeler");
    case "say":
      return lx("Konuşur");
    case "done":
      return lx("Görevi bitirir");
    default:
      return action;
  }
}

function pushPaletteAction(action: string, title: string, detail: string): void {
  paletteActions.unshift({ icon: paletteIconForAction(action), title, detail });
  if (paletteActions.length > 8) paletteActions.length = 8;
}

function paletteCurrentCommand(): string {
  if (state?.agent.currentTask) return state.agent.currentTask;
  return lastCommand || taskInput.value.trim();
}

function runPaletteCommand(text: string): void {
  if (busy) return;
  taskInput.value = text;
  closePalette();
  void runTask();
}

// Loads a prompt/command into the composer for review and editing; it never
// starts a run on its own.
function insertPalettePrompt(text: string): void {
  if (busy) return;
  taskInput.value = text;
  lastCommand = text;
  showComposerError(null);
  closePalette();
  if (!taskInput.disabled) {
    taskInput.focus();
    const end = text.length;
    taskInput.setSelectionRange(end, end);
  }
}

function paletteIconForSettingsTab(tabId: string): PaletteIconName {
  switch (tabId) {
    case "provider":
    case "network":
      return "globe";
    case "capture":
    case "vision":
      return "eye";
    case "voice":
      return "mic";
    case "agent":
      return "spark";
    case "safety":
    case "privacy":
      return "shield";
    case "integrations":
      return "terminal";
    case "performance":
      return "status";
    case "developer":
      return "keyboard";
    default:
      return "settings";
  }
}

function paletteBuildItems(): { items: PaletteItem[]; filtering: boolean } {
  const raw = paletteInput.value.trim();
  const current = paletteCurrentCommand().trim();
  const filtering = paletteDirty && raw.toLocaleLowerCase("tr") !== current.toLocaleLowerCase("tr");

  const runItem: PaletteItem | null = busy
    ? {
        icon: "stop",
        title: lx("Çalışmayı durdur"),
        subtitle: ((raw || current) || lx("Çalışan görev iptal edilir")),
        side: lx("DURDUR"),
        sideTone: "danger",
        run: () => {
          void skyfall.cancel().finally(() => closePalette());
        },
      }
    : raw
      ? {
          icon: "run",
          title: lx("Görevi çalıştır"),
          subtitle: raw.length > 110 ? `${raw.slice(0, 107)}…` : raw,
          ...(state
            ? {
                side: modeLabel(state.config.agent.mode).toLocaleUpperCase(uiLocale(activeLang())),
                sideTone: "info" as const,
              }
            : {}),
          run: () => runPaletteCommand(raw),
        }
      : null;

  const actions: PaletteItem[] = [
    {
      icon: "settings",
      title: lx("Ayarları aç"),
      subtitle: lx("Sağlayıcı, model, güvenlik ve gizlilik panelleri"),
      section: lx("EYLEMLER"),
      run: () => {
        closePalette();
        openSettings();
      },
    },
    {
      icon: "status",
      title: lx("Durum panosunu aç"),
      subtitle: lx("Sağlayıcı, yakalama, güvenlik ve ses özeti"),
      section: lx("EYLEMLER"),
      run: () => {
        closePalette();
        openStatusSheet();
      },
    },
    {
      icon: "mic",
      title: (state?.voice.listening ? lx("Mikrofonu durdur") : lx("Sesli komut başlat")),
      subtitle: lx("Push-to-talk ve ses girişi"),
      section: lx("EYLEMLER"),
      run: () => {
        closePalette();
        micButton.click();
      },
    },
  ];
  if (state && !state.killSwitch.armed) {
    actions.push({
      icon: "shield",
      title: lx("Acil durdurmayı yeniden kur"),
      subtitle: lxT("Esc ×{{0}} kemerini tekrar etkinleştir", [state.config.safety.killSwitch.presses]),
      section: lx("EYLEMLER"),
      run: () => {
        closePalette();
        rearmButton.click();
      },
    });
  }

  const modeItems: PaletteItem[] = MODES.map((mode) => {
    const active = state?.config.agent.mode === mode;
    const item: PaletteItem = {
      icon: mode === "live" ? "cursor" : mode === "dry_run" || mode === "guide" ? "eye" : "shield",
      title: lxT("Mod: {{0}}", [modeLabel(mode)]),
      subtitle: modeDescription(mode),
      section: lx("MODLAR"),
      run: () => {
        closePalette();
        requestMode(mode);
      },
    };
    if (active) {
      item.side = lx("ETKİN");
      item.sideTone = "info";
    }
    return item;
  });

  const activeProvPalette = state?.providers.find((provider) => provider.active);
  const reasoningItems: PaletteItem[] = activeProvPalette
    ? REASONING_EFFORTS.map((effort) => {
        const isCurrent = activeProvPalette.reasoningEffort === effort;
        const item: PaletteItem = {
          icon: "eye",
          title: lxT("Thinking: {{0}}", [reasoningLabel(activeLang(), effort)]),
          subtitle: `${activeProvPalette.name} · ${activeProvPalette.model}`,
          section: lx("THINKING"),
          run: () => {
            closePalette();
            void saveReasoningEffort(activeProvPalette.id, effort);
          },
        };
        if (isCurrent) {
          item.side = lx("ETKİN");
          item.sideTone = "info";
        }
        return item;
      })
    : [];

  const lang = activeLang();
  const quickSpecs: Array<{ key: string; icon: PaletteIconName }> = [
    { key: "summarize", icon: "eye" },
    { key: "explain", icon: "say" },
    { key: "fix", icon: "terminal" },
    { key: "translate", icon: "clipboard" },
    { key: "plan", icon: "check" },
  ];
  const quickItems: PaletteItem[] = quickSpecs.map(({ key, icon }) => {
    const title = t(lang, `palette.quick.${key}.title`);
    const prompt = t(lang, `palette.quick.${key}.prompt`);
    return {
      icon,
      title,
      subtitle: truncate(prompt.replace(/\s+/g, " ").trim(), 110),
      section: t(lang, "palette.section.quick"),
      search: prompt,
      ...(busy ? {} : { run: () => insertPalettePrompt(prompt) }),
    };
  });

  const snippetItems: PaletteItem[] = (state?.config.agent.snippets ?? []).map((snippet) => ({
    icon: "spark",
    title: snippet.title,
    subtitle: truncate(snippet.prompt.replace(/\s+/g, " ").trim(), 110),
    section: t(lang, "palette.section.snippets"),
    search: snippet.prompt,
    ...(busy ? {} : { run: () => insertPalettePrompt(snippet.prompt) }),
  }));

  const settingsTabItems: PaletteItem[] = SETTINGS_TABS.map((tab) => ({
    icon: paletteIconForSettingsTab(tab.id),
    title: t(lang, `tab.${tab.id}`),
    subtitle: t(lang, "palette.settings_hint"),
    section: t(lang, "palette.section.settings"),
    // English labels and tab ids keep navigation searchable from any UI language.
    search: `${tab.id} settings ${t("en", `tab.${tab.id}`)}`,
    run: () => {
      closePalette();
      openSettings(tab.id);
    },
  }));

  const recentTaskItems: PaletteItem[] = recentTasks.map((task) => ({
    icon: "run",
    title: truncate(task.replace(/\s+/g, " ").trim(), 72),
    subtitle: t(lang, "palette.recent_hint"),
    section: t(lang, "palette.section.recent_tasks"),
    search: task,
    ...(busy ? {} : { run: () => insertPalettePrompt(task) }),
  }));

  const recent: PaletteItem[] = paletteActions.map((action) => ({
    icon: action.icon,
    title: action.title,
    subtitle: action.detail || "—",
    section: lx("SON ADIMLAR"),
  }));

  const candidates: PaletteItem[] = [
    ...quickItems,
    ...snippetItems,
    ...actions,
    ...settingsTabItems,
    ...modeItems,
    ...reasoningItems,
    ...recentTaskItems,
    ...recent,
  ];
  const ordered: PaletteItem[] = filtering
    ? rankPaletteItems(raw, candidates, (item) => ({
        title: item.title,
        subtitle: item.subtitle,
        search: item.search,
      })).map((entry) => entry.item)
    : candidates;

  const items: PaletteItem[] = [];
  if (busy && runItem) items.push(runItem);
  else if (!filtering && runItem) items.push(runItem);
  for (const item of ordered) items.push(item);
  if (!busy && filtering && runItem) items.push(runItem);
  return { items, filtering };
}

function normalizePaletteSelection(): void {
  if (paletteItems.length === 0) {
    paletteSelectedIndex = -1;
    return;
  }
  const current = paletteItems[paletteSelectedIndex];
  if (current?.run && paletteSelectedIndex >= 0) return;
  let next = -1;
  for (let i = Math.max(0, paletteSelectedIndex); i < paletteItems.length; i += 1) {
    if (paletteItems[i]?.run) {
      next = i;
      break;
    }
  }
  if (next === -1) {
    for (let i = Math.min(paletteItems.length - 1, Math.max(0, paletteSelectedIndex) - 1); i >= 0; i -= 1) {
      if (paletteItems[i]?.run) {
        next = i;
        break;
      }
    }
  }
  paletteSelectedIndex = next;
}

function syncPaletteSelection(): void {
  paletteList.querySelectorAll<HTMLElement>(".palette-row").forEach((row) => {
    const index = Number(row.dataset.paletteIndex ?? "-1");
    const selected = index === paletteSelectedIndex;
    row.classList.toggle("selected", selected);
    if (row.getAttribute("role") === "option") row.setAttribute("aria-selected", String(selected));
  });
  paletteList.querySelector<HTMLElement>(".palette-row.selected")?.scrollIntoView({ block: "nearest" });
}

function movePaletteSelection(delta: number): void {
  const selectable: number[] = [];
  paletteItems.forEach((item, index) => {
    if (item.run) selectable.push(index);
  });
  if (selectable.length === 0) return;
  let pos = selectable.indexOf(paletteSelectedIndex);
  if (pos === -1) pos = delta > 0 ? -1 : 0;
  pos = (pos + delta + selectable.length) % selectable.length;
  paletteSelectedIndex = selectable[pos] ?? selectable[0] ?? -1;
  syncPaletteSelection();
}

function renderPalette(): void {
  const { items, filtering } = paletteBuildItems();
  paletteItems = items;
  normalizePaletteSelection();
  paletteList.replaceChildren();
  let lastSection = "";
  items.forEach((item, index) => {
    if (!filtering && item.section && item.section !== lastSection) {
      paletteList.append(h("div", "palette-section", item.section));
      lastSection = item.section;
    }
    const selectable = item.run !== undefined;
    const row: HTMLElement = document.createElement(selectable ? "button" : "div");
    row.className = selectable ? "palette-row" : "palette-row palette-row-static";
    row.dataset.paletteIndex = String(index);
    if (row instanceof HTMLButtonElement) {
      row.type = "button";
      row.tabIndex = -1;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(index === paletteSelectedIndex));
      row.addEventListener("mousedown", (event) => {
        event.preventDefault();
      });
      row.addEventListener("mouseenter", () => {
        if (paletteSelectedIndex === index) return;
        paletteSelectedIndex = index;
        syncPaletteSelection();
      });
      row.addEventListener("click", () => {
        item.run?.();
      });
    }
    if (index === paletteSelectedIndex) row.classList.add("selected");

    const iconBox = h("span", "palette-row-icon");
    iconBox.append(svgIcon(item.icon));
    const main = h("span", "palette-row-main");
    main.append(h("span", "palette-row-title", item.title), h("span", "palette-row-sub", item.subtitle));
    row.append(iconBox, main);
    if (item.side) {
      const side = h("span", "palette-row-side");
      side.append(badge(item.side, item.sideTone ?? "muted"));
      row.append(side);
    }
    paletteList.append(row);
  });
  if (items.length === 0) {
    paletteList.append(
      h(
        "p",
        "palette-empty",
        (filtering ? lx("Eşleşen komut yok. Yazdığın metni görev olarak çalıştırmak için listedeki “Görevi çalıştır” satırını seç.") : lx("Henüz komut yok. Yukarıdaki alana bir görev yaz veya listeden bir eylem seç.")),
      ),
    );
  }

  const canRun = busy || paletteInput.value.trim().length > 0;
  paletteRunButton.replaceChildren(svgIcon(busy ? "stop" : "run"));
  paletteRunButton.classList.toggle("is-stop", busy);
  paletteRunButton.disabled = !canRun;
  paletteRunButton.title = (busy ? lx("Çalışmayı durdur") : lx("Komutu çalıştır"));
  paletteRunButton.setAttribute("aria-label", (busy ? lx("Çalışmayı durdur") : lx("Komutu çalıştır")));
  syncPaletteSelection();
}

function renderPaletteIfVisible(): void {
  if (commandPalette.hidden) return;
  renderPalette();
}

function openPalette(): void {
  if (!confirmModal.hidden || onboardingVisible()) return;
  if (!commandPalette.hidden) {
    paletteInput.focus();
    return;
  }
  if (!authorityBackdrop.hidden) closeAuthority();
  closeStatusSheet();
  if (!settingsDrawer.hidden) closeSettings();
  paletteLayer.hidden = false;
  commandPalette.hidden = false;
  paletteButton.setAttribute("aria-expanded", "true");
  paletteInput.value = paletteCurrentCommand();
  paletteDirty = false;
  paletteSelectedIndex = 0;
  renderPalette();
  paletteInput.focus();
  paletteInput.setSelectionRange(0, paletteInput.value.length);
}

function closePalette(restoreFocus = false): void {
  if (commandPalette.hidden) return;
  commandPalette.hidden = true;
  paletteLayer.hidden = true;
  paletteButton.setAttribute("aria-expanded", "false");
  paletteDirty = false;
  if (restoreFocus && settingsDrawer.hidden && statusSheet.hidden) paletteButton.focus();
}

function wireEvents(): void {
  paletteSearchIcon.append(svgIcon("search"));
  paletteSettingsButton.append(svgIcon("settings"));
  paletteCloseButton.append(svgIcon("close"));
  paletteRunButton.append(svgIcon("run"));
  paletteButton.addEventListener("click", () => {
    if (commandPalette.hidden) openPalette();
    else closePalette(true);
  });
  paletteScrim.addEventListener("click", () => closePalette(true));
  paletteCloseButton.addEventListener("click", () => closePalette(true));
  paletteSettingsButton.addEventListener("click", () => {
    closePalette();
    openSettings();
  });
  paletteRunButton.addEventListener("click", () => {
    if (busy) {
      void skyfall.cancel().finally(() => closePalette(true));
      return;
    }
    const text = paletteInput.value.trim();
    if (text) runPaletteCommand(text);
  });
  paletteInput.addEventListener("input", () => {
    paletteDirty = true;
    paletteSelectedIndex = 0;
    renderPalette();
  });
  paletteInput.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      movePaletteSelection(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      movePaletteSelection(-1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = paletteItems[paletteSelectedIndex];
      item?.run?.();
    }
  });

  settingsButton.addEventListener("click", () => {
    if (settingsDrawer.hidden) openSettings();
    else closeSettings();
  });
  settingsClose.addEventListener("click", closeSettings);
  settingsBackdrop.addEventListener("click", closeSettings);

  settingsLevelSwitch.addEventListener("click", (event) => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>(
      "[data-config-level]",
    );
    if (!target || !settingsLevelSwitch.contains(target)) return;
    const level = target.dataset.configLevel;
    if (!isConfigLevel(level) || level === currentConfigLevel()) return;
    void savePatch({ general: { configLevel: level } });
  });
  settingsSearchInput.addEventListener("input", () => {
    settingsSearch = settingsSearchInput.value;
    settingsSearchClear.hidden = settingsSearch.length === 0;
    renderSettingsTab(true, true);
  });
  settingsSearchInput.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || (!settingsSearch && !settingsSearchInput.value)) return;
    event.preventDefault();
    event.stopPropagation();
    clearSettingsSearch();
    renderSettingsTab(true, true);
  });
  settingsSearchClear.addEventListener("click", () => {
    clearSettingsSearch();
    renderSettingsTab(true, true);
    settingsSearchInput.focus();
  });

  statusButton.addEventListener("click", () => {
    if (statusSheet.hidden) openStatusSheet();
    else closeStatusSheet();
  });
  statusClose.addEventListener("click", closeStatusSheet);
  statusBackdrop.addEventListener("click", closeStatusSheet);
  const colorScheme = window.matchMedia("(prefers-color-scheme: light)");
  colorScheme.addEventListener("change", applyTheme);
  settingsPanel.addEventListener("focusout", () => {
    window.setTimeout(() => {
      if (!isEditingSettings()) renderSettingsTab(false);
    }, 0);
  });

  pinButton.addEventListener("click", () => {
    alwaysOnTop = !alwaysOnTop;
    pinButton.setAttribute("aria-pressed", String(alwaysOnTop));
    pinButton.title = (alwaysOnTop ? lx("Her zaman üstte: açık") : lx("Her zaman üstte"));
    void skyfall.setAlwaysOnTop(alwaysOnTop);
  });
  panelButton.addEventListener("click", () => {
    if (!state) return;
    const next = state.config.general.floatingPanel !== true;
    void skyfall
      .setPanelVisible(next)
      .then((result) => {
        if (result.ok) {
          applyState(result.state);
          setSaveStatus(
            (result.state.config.general.floatingPanel ? lx("Yüzen panel açık.") : lx("Yüzen panel gizlendi.")),
            "ok",
          );
        } else {
          setSaveStatus((result.errors[0] ?? lx("Panel durumu kaydedilemedi.")), "error");
        }
      })
      .catch((error: unknown) => {
        setSaveStatus(
          (error instanceof Error ? error.message : lx("Panel durumu değiştirilemedi.")),
          "error",
        );
      });
  });
  minimizeButton.addEventListener("click", () => {
    void skyfall.minimize();
  });
  closeButton.addEventListener("click", () => {
    void skyfall.close();
  });

  runButton.addEventListener("click", () => {
    void runTask();
  });
  micButton.addEventListener("click", () => {
    if (!state) return;
    if (state.voice.listening && state.voice.live.active) {
      // Live mode: mute/unmute outgoing audio while the conversation stays open.
      const nextMuted = !state.voice.live.muted;
      void skyfall
        .setVoiceMuted(nextMuted)
        .then((result) => {
          if (!result.ok) {
            showComposerError(result.message);
            appendActivity("warn", lx("Mikrofon değiştirilemedi."), `${result.code}: ${result.message}`);
          }
        })
        .catch((error: unknown) => {
          appendActivity(
            "warn",
            lx("Mikrofon değiştirilemedi."),
            error instanceof Error ? error.message : String(error),
          );
        });
      return;
    }
    if (state.voice.listening) {
      void skyfall.stopListening();
      return;
    }
    showComposerError(null);
    void skyfall
      .startListening()
      .then((result) => {
        if (!result.ok) {
          showComposerError(result.message);
          appendActivity("warn", lx("Sesli komut başlatılamadı."), `${result.code}: ${result.message}`);
        }
      })
      .catch((error: unknown) => {
        appendActivity(
          "warn",
          lx("Sesli komut başlatılamadı."),
          error instanceof Error ? error.message : String(error),
        );
      });
  });
  voiceStopButton.addEventListener("click", () => {
    if (!state?.voice.listening) return;
    void skyfall.stopListening();
  });
  taskInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void runTask();
    }
  });
  taskInput.addEventListener("input", () => {
    if (!composerError.hidden) showComposerError(null);
  });
  clearLogButton.addEventListener("click", clearActivity);
  detailsToggle.addEventListener("click", toggleDetails);
  memoryButton.addEventListener("click", () => {
    memoryStripOpen = !memoryStripOpen;
    memoryNotice = null;
    memoryEditing = null;
    renderMemoryStrip(true);
  });
  newSessionButton.addEventListener("click", () => {
    if (!state || memoryBusy) return;
    void runMemoryAction({ op: "new_session" }).then((ok) => {
      if (!ok) {
        memoryStripOpen = true;
        renderMemoryStrip(true);
      }
    });
  });
  sessionExportButton.addEventListener("click", () => {
    void exportSessionThroughDialog();
  });
  voiceReplyToggle.addEventListener("click", () => {
    if (!state || state.config.voice.tts === "off") return;
    const next = state.config.voice.speakReplies !== true;
    void savePatch({ voice: { speakReplies: next } });
  });
  composerProviderSelect.addEventListener("change", () => {
    const nextId = composerProviderSelect.value;
    if (!nextId || !state) return;
    const current = state.providers.find((provider) => provider.active);
    if (current?.id === nextId) return;
    composerProviderSelect.disabled = true;
    void skyfall
      .selectProvider(nextId)
      .then((result) => {
        if (result.ok) {
          applyState(result.state);
        } else {
          appendActivity("danger", lx("Sağlayıcı değiştirilemedi."), result.errors.join(" · "));
          renderComposer();
        }
      })
      .catch((error: unknown) => {
        appendActivity(
          "danger",
          lx("Sağlayıcı değiştirilemedi."),
          error instanceof Error ? error.message : String(error),
        );
        renderComposer();
      });
  });
  sessionQuickPrompts.addEventListener("click", (event) => {
    const card = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-quick-prompt-key]");
    if (!card) return;
    const key = card.dataset.quickPromptKey;
    const promptMap: Record<string, string> = {
      "quick.screen": lx("Şu an ekranımda açık olanları özetle."),
      "quick.system": lx("Sistem durumunu kontrol et: CPU, bellek ve açık pencereler."),
      "quick.files": lx("Masaüstündeki dosyaları listele ve düzenli bir özet ver."),
      "quick.note": lx("hatırla: "),
    };
    const prompt = key ? promptMap[key] : undefined;
    if (!prompt) return;
    taskInput.value = prompt;
    taskInput.focus();
    taskInput.setSelectionRange(prompt.length, prompt.length);
  });
  composerReasoningSelect.addEventListener("change", () => {
    const activeProv = state?.providers.find((provider) => provider.active);
    if (!activeProv) return;
    const value = composerReasoningSelect.value;
    if (!isReasoningEffort(value)) return;
    void saveReasoningEffort(activeProv.id, value);
  });
  approveButton.addEventListener("click", () => resolveApproval(true));
  denyButton.addEventListener("click", () => resolveApproval(false));
  rearmButton.addEventListener("click", () => {
    rearmButton.disabled = true;
    void skyfall
      .armHelper()
      .then((result) => {
        rearmButton.disabled = false;
        if (result.ok) {
          applyState(result.state);
          appendActivity("success", lx("Acil durdurma yeniden kuruldu."), lx("Esc ×2 tekrar etkin."));
        } else {
          appendActivity("danger", lx("Yardımcı yeniden kurulamadı."), result.errors.join(" · "));
        }
      })
      .catch((error: unknown) => {
        rearmButton.disabled = false;
        appendActivity(
          "danger",
          lx("Yardımcı yeniden kurulamadı."),
          error instanceof Error ? error.message : String(error),
        );
      });
  });

  updatePill.addEventListener("click", () => {
    if (!updateState) return;
    if (updateState.phase === "available" || updateState.phase === "ready") promptUpdate();
    else openSettings("general");
  });
  confirmCancel.addEventListener("click", closeConfirm);
  calibrationButton.addEventListener("click", () => calibration.open());
  authorityButton.addEventListener("click", () => {
    if (authorityBackdrop.hidden) openAuthority();
    else closeAuthority();
  });
  authorityClose.addEventListener("click", () => closeAuthority());
  authorityCloseBtn.addEventListener("click", () => closeAuthority());
  authorityBackdrop.addEventListener("click", (event) => {
    if (event.target === authorityBackdrop) closeAuthority();
  });
  authoritySettings.addEventListener("click", () => openSettings("safety"));
  authorityCalibration.addEventListener("click", () => calibration.open());
  confirmOk.addEventListener("click", () => {
    const mode = pendingMode;
    const action = pendingConfirmAction;
    pendingMode = null;
    pendingConfirmAction = null;
    confirmOk.classList.remove("btn-danger");
    confirmOk.classList.add("btn-primary");
    confirmCancel.textContent = t(activeLang(), "confirm.cancel");
    confirmModal.hidden = true;
    if (action) action();
    else if (mode) void savePatch({ agent: { mode } });
  });
  confirmModal.addEventListener("click", (event) => {
    if (event.target === confirmModal) closeConfirm();
  });

  document.addEventListener("keydown", (event) => {
    if (
      (event.ctrlKey || event.metaKey) &&
      event.key.toLowerCase() === "f" &&
      !settingsDrawer.hidden
    ) {
      event.preventDefault();
      settingsSearchInput.focus();
      settingsSearchInput.select();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      if (onboardingVisible()) return;
      event.preventDefault();
      if (commandPalette.hidden) openPalette();
      else closePalette(true);
      return;
    }
    if (event.key !== "Escape") return;
    if (calibration.isOpen()) {
      if (!calibration.isBusy()) calibration.close();
      event.preventDefault();
      return;
    }
    if (!authorityBackdrop.hidden) {
      closeAuthority();
      event.preventDefault();
      return;
    }
    if (!confirmModal.hidden) {
      closeConfirm();
      event.preventDefault();
      return;
    }
    if (!commandPalette.hidden) {
      closePalette(true);
      event.preventDefault();
      return;
    }
    if (!statusSheet.hidden) {
      closeStatusSheet();
      event.preventDefault();
      return;
    }
    if (!settingsDrawer.hidden) {
      closeSettings();
      event.preventDefault();
      return;
    }
    if (!onboardingVisible()) {
      event.preventDefault();
      void skyfall.dismissFromScreen().catch(() => {});
    }
  });

  window.setInterval(updateApprovalCountdown, 250);
}

async function init(): Promise<void> {
  installCursorLayer();
  skyfall.onOverlayCursor((state) => {
    document.documentElement.dataset.overlayCursor = state.active === true ? "true" : "false";
  });
  wireEvents();
  skyfall.onState((next) => scheduleApplyState(next));
  skyfall.onUpdate((next) => {
    updateState = next;
    renderUpdateUi();
  });
  skyfall.onAgentEvent((event) => handleAgentEvent(event));
  skyfall.onKillSwitch((payload) => showKillBanner(payload.ts));
  skyfall.onOpenSettings((tab) => {
    if (tab === "authority") openAuthority();
    else if (tab === "__uninstall__") {
      openSettings("general");
      promptUninstall();
    } else openSettings(tab);
  });
  skyfall.onVoiceCaptureCommand((command) => handleVoiceCaptureCommand(command));
  skyfall.onVoiceLevel((level) => applyVoiceLevel(level));
  skyfall.onLiveAudio((event) => handleLiveAudioEvent(event));
  skyfall.onFocusInput(() => {
    taskInput.focus();
  });
  void skyfall.voiceCaptureReady().catch(() => {});
  const initial = await skyfall.getState();
  if (initial) applyState(initial);
  try {
    updateState = await skyfall.getUpdateState();
    renderUpdateUi();
  } catch {
    // Update status is optional when the host bridge is unavailable.
  }
  await skyfall.uiReady();
}

void init().catch((error: unknown) => {
  console.error(lx("Skyfall arayüzü başlatılamadı:"), error);
  appendActivity("danger", lx("Arayüz başlatılamadı."), error instanceof Error ? error.message : String(error));
});
