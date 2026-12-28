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
  normalizeLanguage,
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
const composerReasoningSelect = byId<HTMLSelectElement>("composer-reasoning-select");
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
let paletteActions: PaletteAction[] = [];
let paletteItems: PaletteItem[] = [];
let paletteSelectedIndex = 0;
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
  return new Date(ts).toLocaleTimeString("tr-TR", { hour12: false });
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
      return "güvenlik politikası";
    case "approval_declined":
      return "onay verilmedi";
    default:
      return reason;
  }
}

function statusLabel(status: string): string {
  switch (status) {
    case "done":
      return "TAMAMLANDI";
    case "blocked":
      return "ENGELLENDİ";
    case "failed":
      return "HATA";
    case "incomplete":
      return "EKSİK";
    case "max_steps":
      return "ADIM LİMİTİ";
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
  return new Date(ts).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function renderSession(): void {
  if (!state) return;
  const mem = state.memory;
  const session = mem.session;
  const entries = session.entries;
  const totalMemory = mem.facts.length + mem.preferences.length;
  const metaParts: string[] = [];
  if (!mem.enabled) metaParts.push("hafıza kapalı");
  else {
    metaParts.push(mem.persistent ? "kalıcı yerel hafıza" : "oturum belleği");
    if (totalMemory > 0) metaParts.push(`${totalMemory} öğretilen`);
    if (mem.error) metaParts.push("hafıza hatası");
  }
  if (entries.length > 0) metaParts.push(`${entries.length} mesaj`);
  const meta = metaParts.join(" · ");
  if (sessionMeta.textContent !== meta) sessionMeta.textContent = meta;
  sessionEmpty.hidden = entries.length > 0;
  newSessionButton.disabled = !mem.enabled || memoryBusy;
  const newSessionTitle = !mem.enabled
    ? "Hafıza kapalı (Ayarlar → Ajan Davranışı)"
    : "Yeni oturum başlat; önceki sohbet bağlamdan çıkar";
  if (newSessionButton.title !== newSessionTitle) newSessionButton.title = newSessionTitle;

  const signature = `${mem.enabled ? "1" : "0"}|${session.id}|${entries
    .map((entry) => `${entry.role}:${entry.at}:${entry.text}`)
    .join("\u0001")}`;
  if (signature === sessionSignature) return;
  sessionSignature = signature;
  sessionEntries.replaceChildren();
  for (const entry of entries) {
    const item = h("article", `session-entry session-entry-${entry.role}`);
    const head = h("div", "session-entry-meta");
    head.append(
      h("span", "session-entry-role", entry.role === "user" ? "Siz" : "Skyfall"),
      h("span", "session-entry-time", sessionTimeLabel(entry.at)),
    );
    item.append(head, h("div", "session-entry-text", entry.text));
    sessionEntries.append(item);
  }
  sessionTimeline.scrollTop = sessionTimeline.scrollHeight;
}

function memorySuccessText(op: string): string {
  switch (op) {
    case "add_fact":
      return "Bilgi hafızaya eklendi.";
    case "replace_fact":
      return "Bilgi güncellendi.";
    case "remove_fact":
      return "Bilgi hafızadan silindi.";
    case "clear_facts":
      return "Bilgiler temizlendi.";
    case "add_preference":
      return "Tercih kaydedildi.";
    case "replace_preference":
      return "Tercih güncellendi.";
    case "remove_preference":
      return "Tercih silindi.";
    case "clear_preferences":
      return "Tercihler temizlendi.";
    case "new_session":
      return "Yeni oturum başladı.";
    case "clear_all":
      return "Hafıza tamamen temizlendi.";
    default:
      return "Hafıza güncellendi.";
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
      memoryNotice = { text: result.errors[0] ?? "Hafıza işlemi başarısız.", tone: "error" };
      return false;
    }
    memoryEditing = null;
    applyState(result.state);
    memoryNotice = { text: memorySuccessText(op), tone: "ok" };
    if (op === "new_session") {
      appendActivity("info", "Yeni oturum başlatıldı.", "Önceki sohbet bağlamdan çıkarıldı.");
    }
    return true;
  } catch (error) {
    memoryNotice = {
      text: error instanceof Error ? error.message : "Hafıza işlemi başarısız.",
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
  const label = total > 0 ? `Hafıza · ${total}` : "Hafıza";
  if (memoryButton.textContent !== label) memoryButton.textContent = label;
  if (!memoryStripOpen) return;
  if (!force && memoryStripEditing()) return;

  memoryStrip.replaceChildren();
  const head = h("div", "memory-head");
  head.append(
    h("span", "memory-title", "Yerel hafıza"),
    h(
      "span",
      "memory-sub",
      mem.enabled
        ? mem.persistent
          ? "şifreli · bu bilgisayarda"
          : "oturum belleği"
        : "kapalı",
    ),
  );
  memoryStrip.append(head);
  if (!mem.enabled) {
    memoryStrip.append(
      h("p", "memory-note memory-note-warn", "Hafıza kapalı. Açmak için Ayarlar → Ajan Davranışı → Hafıza."),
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
        input.setAttribute("aria-label", `${title} kaydını düzenle`);
        const save = h("button", "btn btn-sm btn-primary", "Kaydet");
        save.type = "button";
        save.disabled = memoryBusy;
        const cancel = h("button", "text-btn", "Vazgeç");
        cancel.type = "button";
        cancel.disabled = memoryBusy;
        const commit = (): void => {
          const next = input.value.trim();
          if (!next) {
            memoryNotice = { text: "Kaydedilecek metin boş.", tone: "error" };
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
        const edit = h("button", "memory-action", "Düzenle");
        edit.type = "button";
        edit.title = "Bu kaydı güncelle";
        edit.disabled = memoryBusy || !mem.enabled;
        edit.addEventListener("click", () => {
          memoryEditing = { kind, index };
          memoryNotice = null;
          renderMemoryStrip(true);
          const field = memoryStrip.querySelector<HTMLInputElement>(".memory-edit-input");
          field?.focus();
          field?.select();
        });
        const remove = h("button", "memory-action memory-action-danger", "Sil");
        remove.type = "button";
        remove.title = "Bu kaydı hafızadan sil";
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
    const addButton = h("button", "btn btn-sm", "Ekle");
    addButton.type = "button";
    addButton.disabled = !mem.enabled || memoryBusy;
    const add = (): void => {
      if (memoryBusy) return;
      const value = addInput.value.trim();
      if (!value) {
        memoryNotice = { text: "Kaydedilecek metin boş.", tone: "error" };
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

  buildSection("fact", "Bilgiler", "Henüz öğretilmiş bilgi yok.", "Yeni bilgi ekle…", mem.facts, 400);
  buildSection(
    "preference",
    "Tercihler",
    "Henüz tercih yok.",
    "Yeni tercih ekle… (örn. Kısa yanıt ver)",
    mem.preferences,
    200,
  );

  const foot = h("div", "memory-foot");
  const hint = h("span", "memory-foot-hint", "Komutla: “hatırla: …” · “unut: …” · “güncelle: eski => yeni”");
  const clear = h("button", "text-btn memory-clear", "Tümünü temizle");
  clear.type = "button";
  clear.disabled = memoryBusy || !mem.enabled;
  clear.addEventListener("click", () => {
    if (!state) return;
    openConfirm(
      "Hafıza tamamen temizlensin mi?",
      "Tüm bilgiler, tercihler ve oturum geçmişi bu bilgisayardaki şifreli hafızadan silinir. Bu işlem geri alınamaz.",
      "Temizle",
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
  voiceReplyToggle.title = ttsOff
    ? "Seslendirme kapalı (Ayarlar → Ses)"
    : on
      ? "Otomatik sesli yanıtlar açık; kapatmak için tıklayın"
      : "Otomatik sesli yanıtlar kapalı; açmak için tıklayın";
}

function syncDetailsToggle(): void {
  const open = !activityPanel.hidden;
  detailsToggle.setAttribute("aria-expanded", String(open));
  detailsToggle.classList.toggle("is-open", open);
  const label = open ? "Ayrıntıları gizle" : "Ayrıntılar";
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
  modePill.textContent = MODE_INFO[mode].label.toUpperCase();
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
    helperPill.title = `PID ${helper.pid ?? "?"} · hook ${helper.hookActive ? "on" : "off"} · v${helper.version ?? "?"}`;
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
      const msg = result.errors[0] ?? "Could not update thinking level.";
      setSaveStatus(msg, "error");
      showComposerError(msg);
      appendActivity("danger", "Thinking level failed", msg);
      return;
    }
    applyState(result.state);
    showComposerError(null);
    setSaveStatus(t(lang, "reasoning.saved", { level: reasoningLabel(lang, effort) }), "ok");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    setSaveStatus(msg, "error");
    showComposerError(msg);
    appendActivity("danger", "Thinking level failed", msg);
  }
}

async function commitModeSwitch(mode: AgentMode): Promise<void> {
  if (!state) return;
  setSaveStatus("Switching mode…", null);
  try {
    const result = await skyfall.setMode(mode);
    if (!result.ok) {
      const msg = result.errors[0] ?? "Could not switch mode.";
      setSaveStatus(msg, "error");
      showComposerError(msg);
      appendActivity("danger", "Mode switch failed", msg);
      renderModes();
      return;
    }
    applyState(result.state);
    showComposerError(null);
    setSaveStatus(`${MODE_INFO[mode].label} active.`, "ok");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    setSaveStatus(msg, "error");
    showComposerError(msg);
    appendActivity("danger", "Mode switch failed", msg);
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
      const name = h("span", "mode-name", info.label);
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
    if (entry.desc.textContent !== desc) entry.desc.textContent = desc;
  }
  const modeInfo = MODE_INFO[state.config.agent.mode];
  modeDesc.textContent = `${modeInfo.label} · ${t(lang, `mode.${state.config.agent.mode}.desc`)}`;
  composerModeNote.textContent = `${modeInfo.label.toUpperCase()} · ${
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
      t(lang, "mode.confirm_title", { mode: info.label }),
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

/* ---------- Composer ---------- */

function computeBlockers(): { code: string; message: string }[] {
  if (!state) return [];
  const active = state.providers.find((provider) => provider.active);
  const list = active
    ? [...active.blockers]
    : [{ code: "provider_missing", message: "Etkin sağlayıcı profili bulunamadı." }];
  const mode = state.config.agent.mode;
  if (mode === "background" || mode === "drive" || mode === "live") {
    if (!state.helper.running) {
      list.push({ code: "helper_unavailable", message: "Yardımcı çalışmıyor; girdi modları kullanılamaz." });
    } else if (!state.killSwitch.armed) {
      list.push({
        code: "helper_disarmed",
        message: "Acil durdurma tetiklendi; yardımcıyı yeniden kurmadan girdi modları kullanılamaz.",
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
      return "Hazırlanıyor…";
    case "listening":
      return "Dinliyor — konuşabilirsiniz";
    case "hearing":
      return "Sizi duyuyorum…";
    case "thinking":
      return "Düşünüyor…";
    case "speaking":
      return "Yanıtlıyor…";
    case "error":
      return "Ses hatası";
    default:
      return "Canlı ses kapalı";
  }
}

function livePhaseShort(phase: VoicePhase): string {
  switch (phase) {
    case "starting":
      return "HAZIRLANIYOR";
    case "listening":
    case "hearing":
      return "DİNLİYOR";
    case "thinking":
      return "DÜŞÜNÜYOR";
    case "speaking":
      return "KONUŞUYOR";
    default:
      return "HAZIR";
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
      return { text: "Yerel Whisper doğrulanıyor (SHA-256)…", active: true };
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

function renderComposer(): void {
  if (!state) return;
  const blockers = computeBlockers();
  runBlockers.replaceChildren();
  runBlockers.hidden = blockers.length === 0;
  for (const blocker of blockers) {
    runBlockers.append(h("div", "blocker", blocker.message));
  }
  runButton.disabled = busy || blockers.length > 0;
  runButton.textContent = busy ? "Durdur" : "Çalıştır";
  runButton.className = busy ? "btn btn-danger" : "btn btn-primary";

  const activeProv = state.providers.find((provider) => provider.active);
  const lang = activeLang();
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
    document.documentElement.style.setProperty("--voice-level", "0");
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
  let micLabel = "Sesli komut";
  if (voice.listening) {
    if (live.active) {
      if (live.muted) {
        micLabel = "Sessiz";
      } else {
        switch (live.phase) {
          case "starting":
            micLabel = "Hazırlanıyor…";
            break;
          case "thinking":
            micLabel = "Düşünüyor…";
            break;
          case "speaking":
            micLabel = "Konuşuyor…";
            break;
          default:
            micLabel = "Dinliyorum…";
        }
      }
    } else {
      micLabel = "Dinliyorum…";
    }
  }
  micButton.textContent = micLabel;
  micButton.title = !voice.enabled
    ? "Sesli komut kapalı (Ayarlar → Ses)"
    : voice.stt.mode === "off"
      ? "Konuşma tanıma kapalı (Ayarlar → Ses)"
      : voice.stt.mode === "provider"
        ? "Sağlayıcı konuşma tanıma bağlı değil; yerel Whisper'ı seçin"
        : voice.listening
          ? live.active
            ? live.muted
              ? "Mikrofonu aç"
              : "Mikrofonu kapat (sessiz)"
            : "Dinlemeyi durdur"
          : "Sesli komut başlat";

  // Live voice bar: phase, waveform (level driven from host IPC), partial
  // caption and local Whisper setup progress.
  voiceLive.hidden = !live.active;
  voiceStopButton.disabled = !live.active;
  if (live.active) {
    voicePhase.textContent = live.muted ? "Sessiz" : livePhaseLabel(live.phase);
    voiceModeTag.textContent = live.muted ? "SESSİZ" : "CANLI";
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
  sessionStatus.textContent = busy
    ? "ÇALIŞIYOR"
    : live.active
      ? live.muted
        ? "SESSİZ"
        : livePhaseShort(live.phase)
      : voice.listening
        ? "DİNLİYOR"
        : "HAZIR";
}

function applyVoiceLevel(level: { rms: number; peak: number; speaking: boolean }): void {
  const rms = Number.isFinite(level.rms) ? Math.max(0, level.rms) : 0;
  const target = Math.min(1, Math.sqrt(rms * 5));
  smoothedVoiceLevel =
    target > smoothedVoiceLevel
      ? target
      : smoothedVoiceLevel * 0.8 + target * 0.2;
  document.documentElement.style.setProperty("--voice-level", smoothedVoiceLevel.toFixed(3));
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
          const message = error instanceof Error ? error.message : "Mikrofon açılamadı.";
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

async function runTask(): Promise<void> {
  if (!state) return;
  if (busy) {
    await skyfall.cancel();
    return;
  }
  const task = taskInput.value.trim();
  if (!task) {
    showComposerError("Önce bir görev yazın.");
    taskInput.focus();
    return;
  }
  showComposerError(null);
  lastCommand = task;
  const result = await skyfall.run(task);
  if (result.accepted) {
    taskInput.value = "";
    busy = true;
    renderComposer();
    renderPaletteIfVisible();
  } else {
    showComposerError(result.message);
    appendActivity("warn", "Çalıştırma başlatılamadı.", `${result.code}: ${result.message}`);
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
    remaining > 0 ? `${remaining} sn içinde yanıtlayın` : "süre doldu";
}

/* ---------- Status rail ---------- */

function renderRail(): void {
  if (!state) return;
  const cfg: SkyfallConfig = state.config;
  const active = state.providers.find((provider) => provider.active);

  railProviderBadge.replaceChildren(
    active
      ? badge(active.local ? "YEREL" : "BULUT", active.local ? "mint" : "amber")
      : badge("YOK", "danger"),
  );
  railProvider.replaceChildren();
  if (!active) {
    railProvider.append(h("div", "rail-main", "Sağlayıcı profili bulunamadı."));
  } else {
    railProvider.append(
      h("div", "rail-main", `${active.id} · ${active.model}`),
      h("div", "rail-sub mono", active.baseUrl),
      kv("İzin", active.consentRequired ? (active.consentGiven ? "verildi" : "gerekli") : "yerel (gerekmez)"),
      kv(
        "API anahtarı",
        active.apiKeyConfigured
          ? state.vault.persistent
            ? "şifreli kasada"
            : "oturumda"
          : "tanımsız",
      ),
      kv("Kare paylaşımı", active.framesAllowed ? "izinli" : "kapalı"),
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
      ["0", "Telemetri"],
      ["RAM", "Kareler"],
      [cfg.privacy.shareFramesWithCloud ? "AÇIK" : "KAPALI", "Bulut kare"],
    ]),
    kv("Yazılan metin", cfg.privacy.storeTypedText ? "depolanır" : "maskeli"),
    kv("Ekran görüntüsü", cfg.privacy.storeScreenshots ? "kaydedilir" : "RAM'de"),
    kv("Bulut ses", cfg.privacy.shareAudioWithCloud ? "açık" : "kapalı"),
    kv("Yerel mod", cfg.privacy.localOnly ? "açık · yalnız loopback" : "kapalı"),
    kv("Sağlayıcı izni", `${consentCount}/${consentValues.length} açık`),
  );

  const perception = state.perception;
  const live = perception.active;
  railCaptureBadge.replaceChildren(
    badge(
      live ? "CANLI" : cfg.capture.backend.toUpperCase(),
      live
        ? "mint"
        : cfg.capture.backend === "auto" || cfg.capture.backend === "dxgi"
          ? "mint"
          : "amber",
    ),
  );
  const captureRows: HTMLDivElement[] = [
    statRow([
      [live ? perception.achievedFps.toFixed(0) : String(cfg.capture.targetFps), "FPS"],
      [
        live ? `${perception.avgFrameMs.toFixed(1)}ms` : `${cfg.capture.frameBudgetMs}ms`,
        live ? "Ort. kare" : "Bütçe",
      ],
      [
        live
          ? `${perception.ringSize}/${perception.ringCapacity}`
          : String(cfg.capture.ringBufferFrames),
        "Ring",
      ],
    ]),
    kv("Çözünürlük sınırı", `${cfg.capture.maxWidth}×${cfg.capture.maxHeight}`),
    kv(
      "Hedefler",
      perception.frames > 0
        ? `${perception.targets} hedef · ${perception.scans} tarama${
            perception.lastScanMs !== undefined ? ` · ${perception.lastScanMs}ms` : ""
          }`
        : cfg.vision.somEnabled
          ? `SoM · ${cfg.vision.somMaxTargets}`
          : "kapalı",
    ),
    kv(
      "OCR",
      !cfg.vision.ocrEnabled || cfg.vision.ocrBackend === "off"
        ? "kapalı"
        : perception.ocrRuns > 0
          ? `${perception.ocrBackend ?? cfg.vision.ocrBackend} · ${perception.ocrRuns} tur · ${perception.ocrLines} satır${
              perception.ocrMs !== undefined ? ` · ${perception.ocrMs}ms` : ""
            }`
          : live && perception.active
            ? `${cfg.vision.ocrBackend} · ilk tur bekleniyor`
            : `${cfg.vision.ocrBackend} · hazır`,
    ),
  ];
  if (perception.captureError) captureRows.push(kv("Yakalama hatası", perception.captureError));
  else if (live) captureRows.push(kv("Kare bütçesi", `${perception.overBudgetFrames} aşım`));
  if (perception.scanError) captureRows.push(kv("Tarama hatası", perception.scanError));
  if (perception.ocrError) captureRows.push(kv("OCR hatası", perception.ocrError));
  railCapture.replaceChildren(...captureRows);

  const ks = cfg.safety.killSwitch;
  railSafety.replaceChildren(
    h("div", "rail-main", `Esc ×${ks.presses} · ${ks.windowMs} ms`),
    h(
      "div",
      "rail-sub",
      state.killSwitch.armed
        ? "Hazır: iki Esc basışı tüm eylemleri keser."
        : "Devre dışı: yardımcı kapalı ya da acil durdurma tetiklendi.",
    ),
    kv("Onay zaman aşımı", `${Math.round(cfg.safety.approvalTimeoutMs / 1000)} sn`),
    kv("Güvenli alanlar", "kilitli · asla yazılmaz"),
  );

  const summary = [
    active ? `${active.id} · ${active.model}` : "sağlayıcı yok",
    cfg.privacy.localOnly
      ? "yalnızca yerel"
      : cfg.privacy.shareFramesWithCloud
        ? "bulut kare paylaşımı açık"
        : "kareler RAM'de",
    live ? `${perception.achievedFps.toFixed(0)} FPS canlı` : `${cfg.capture.targetFps} FPS hedef`,
    state.killSwitch.armed ? `Esc ×${ks.presses} hazır` : "acil durdurma devrede",
  ].join(" · ");
  statusSummary.textContent = summary;
  statusSummary.title = summary;
}

/* ---------- Status sheet ---------- */

function openStatusSheet(): void {
  if (!statusSheet.hidden) return;
  if (!authorityBackdrop.hidden) closeAuthority();
  if (!settingsDrawer.hidden) closeSettings();
  closePalette();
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
  killBannerDetail.textContent = `Esc ×${presses} algılandı (${timeLabel(ts)}); tüm eylemler durduruldu ve yardımcı devre dışı bırakıldı.`;
  appendActivity("danger", "Acil durdurma tetiklendi — tüm eylemler kesildi.", `Esc ×${presses} · ${timeLabel(ts)}`, ts);
}

/* ---------- State application ---------- */

function resolveTheme(theme: "dark" | "light" | "system"): "dark" | "light" {
  if (theme === "light") return "light";
  if (theme === "dark") return "dark";
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyTheme(): void {
  if (!state) return;
  const theme = resolveTheme(state.config.general.theme);
  if (document.documentElement.dataset.theme !== theme) {
    document.documentElement.dataset.theme = theme;
  }
}

function applyState(next: HostState): void {
  state = next;
  const lang = activeLang();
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
    appendActivity("warn", "Ayar dosyası okunamadı; varsayılanlar kullanılıyor.", next.configLoadError);
  }
  configPath.textContent = next.configPath;
  keyStorageNote.textContent = next.vault.persistent
    ? t(lang, "settings.vault_note")
    : "Kasa kullanılamıyor: API anahtarları yalnızca oturum belleğinde tutulur.";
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
      return "Konuşma algılanmadı.";
    case "timeout":
      return "Zaman aşımı.";
    case "rejected":
      return "Konuşma anlaşılamadı.";
    case "wake_word":
      return "Uyandırma kelimesi duyulmadı; komut yok sayıldı.";
    case "empty":
      return "Komut boş.";
    case "disabled":
      return "Ses kapalı.";
    default:
      return "Dinleme durduruldu.";
  }
}

function handleVoiceEvent(event: VoiceEvent, at: number): void {
  switch (event.kind) {
    case "listening":
      liveCaption = "";
      liveReply = "";
      appendActivity(
        "info",
        event.source === "hotkey"
          ? "Dinleniyor…"
          : state?.voice.live.available
            ? "Canlı ses başlatıldı."
            : "Dinleniyor…",
        event.source === "hotkey"
          ? `Kısayol: ${state?.config.voice.hotkey ?? ""}`
          : state?.voice.live.available
            ? "Mikrofon açık; konuşmaya hazır."
            : "Mikrofon düğmesi",
        at,
      );
      renderComposer();
      return;
    case "stopped":
      liveCaption = "";
      liveReply = "";
      appendActivity("info", "Dinleme bitti.", voiceStopReasonLabel(event.reason), at);
      renderComposer();
      return;
    case "transcript":
      liveCaption = "";
      liveReply = "";
      appendActivity(
        "info",
        "Sesli komut",
        `${event.wake ? "uyandırma kelimesiyle · " : ""}${truncate(event.text, 160)}`,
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
      appendActivity("say", `Skyfall: ${truncate(event.text, 200)}`, undefined, at);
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
      appendActivity("info", "Söz kesildi.", "Skyfall sustu; yeni komut dinleniyor.", at);
      renderComposer();
      return;
    case "speech":
      return;
    case "error":
      appendActivity(
        "warn",
        event.scope === "stt" ? "Ses tanıma hatası" : "Seslendirme hatası",
        `${event.code}: ${event.message}`,
        at,
      );
      return;
  }
}

function handleAgentEvent(event: AgentEventView): void {
  switch (event.type) {
    case "run_started":
      busy = true;
      currentRunDry = event.mode === "dry_run" || event.mode === "guide";
      lastCommand = event.task;
      paletteActions = [];
      showComposerError(null);
      appendActivity(
        "info",
        `Görev başlatıldı · ${MODE_INFO[event.mode].label}`,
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
        `Sağlayıcı yedeğe geçti · ${event.from} → ${event.to}`,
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
      appendActivity("approval", "Onay bekleniyor.", formatAction(event.action), event.at);
      return;
    case "approval_resolved": {
      if (pendingApproval?.requestId === event.requestId) {
        pendingApproval = null;
        approvalPanel.hidden = true;
      }
      const label = event.approved
        ? "Onay verildi."
        : event.reason === "timeout"
          ? "Onay zaman aşımına uğradı; eylem reddedildi."
          : event.reason === "cancelled"
            ? "Onay iptal edildi."
            : "Onay reddedildi.";
      appendActivity(event.approved ? "success" : "warn", label, undefined, event.at);
      return;
    }
    case "finished": {
      busy = false;
      pendingApproval = null;
      approvalPanel.hidden = true;
      const parts = [`${event.executed} adım`, `${event.turns} tur`];
      if (event.message) parts.push(event.message);
      if (event.error) parts.push(event.error);
      appendActivity(
        event.status === "done" ? "success" : event.status === "aborted" || event.status === "blocked" ? "warn" : "danger",
        `Oturum bitti · ${statusLabel(event.status)}`,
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
          appendActivity("info", `Tur ${inner.turn} başladı.`, undefined, event.at);
          return;
        case "thought":
          appendActivity("info", `Düşünüyor · tur ${inner.turn}`, undefined, event.at);
          return;
        case "reflex":
          appendActivity(
            "info",
            `Yerel refleks · ${inner.rule}`,
            `${inner.actions} eylem · planlayıcı çağrılmadı`,
            event.at,
          );
          return;
        case "action": {
          const record = inner.record;
          const prefix = currentRunDry ? "Planlandı (girdi yok)" : "Uygulandı";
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
          appendActivity("say", `Skyfall: ${inner.text}`, undefined, event.at);
          pushPaletteAction("say", "Skyfall konuşur", truncate(inner.text, 180));
          return;
        case "blocked":
          appendActivity(
            "danger",
            `Engellendi · ${blockedReasonLabel(inner.reason)}`,
            formatAction(inner.action),
            event.at,
          );
          return;
        case "done":
          appendActivity("success", "Tamamlandı.", inner.message, event.at);
          pushPaletteAction("done", "Görev tamamlandı", inner.message ?? "Tamamlandı");
          return;
        case "notice":
          appendActivity("info", "Bilgi", inner.message, event.at);
          return;
        case "error":
          appendActivity("danger", "Hata", inner.message, event.at);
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
        setSaveStatus("Geçerli bir sayı girin.", "error");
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
  setSaveStatus("Kaydediliyor…", null);
  try {
    const result = await skyfall.updateConfig(patch);
    if (!result.ok) {
      const msg = result.errors[0] ?? "Kayıt başarısız.";
      setSaveStatus(msg, "error");
      if (settingsDrawer.hidden) {
        showComposerError(msg);
        appendActivity("danger", "Ayar kaydedilemedi", msg);
      }
      renderSettingsTab(true);
      return;
    }
    applyState(result.state);
    setSaveStatus("Kaydedildi.", "ok");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    setSaveStatus(msg, "error");
    if (settingsDrawer.hidden) {
      showComposerError(msg);
      appendActivity("danger", "Ayar kaydedilemedi", msg);
    }
  }
}

/* ---------- Settings: drawer ---------- */

function isEditingSettings(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  if (!active.closest("#settings-panel")) return false;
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
  group.dataset.groupTitle = "TAM KALİBRASYON";
  group.append(h("div", "settings-group-title", "TAM KALİBRASYON"));
  const row = h("div", "field");
  const info = h("div", "field-info");
  info.append(
    h("span", "field-label", "14 Alanlı rastgele doğrulama ve koordinat düzeltmesi"),
    h(
      "span",
      "field-help",
      `${calibrationSummaryLabel()} Eski kalibrasyonu temizler, rastgele tohumla yeni koordinat düzeltmesi çıkarır ve fare, sürükleme, klavye, pencere, dosya, UIA, görsel/OCR, ses ve güvenlik dahil 80+ testi canlı çalıştırır.`,
    ),
  );
  const control = h("div", "field-control calibration-settings-actions");
  const open = h("button", "btn btn-sm", "Tam kalibrasyonu aç");
  open.type = "button";
  open.addEventListener("click", () => calibration.open());
  const reset = h("button", "btn btn-ghost btn-sm", "Sıfırla");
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
  const lang = activeLang();
  const base = `${t(lang, `authority.decision.${DEFAULT_RULES[kind]}`)}`;
  if (lang !== "tr") return base;
  const trBase = `Varsayılan: ${AUTHORITY_DECISION_LABELS[DEFAULT_RULES[kind]]}`;
  if (kind === "hotkey") return `${trBase} · Yıkıcı kısayollar her zaman onay ister; şifre alanında her zaman engellenir.`;
  if (kind === "window") return `${trBase} · Pencere kapatma her zaman onay ister.`;
  if (
    kind === "type" ||
    kind === "press" ||
    kind === "set_value" ||
    kind === "clipboard_read" ||
    kind === "clipboard_write"
  ) {
    return `${trBase} · Şifre alanı odaktayken her zaman engellenir.`;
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
      checked ? "Açık" : "Kapalı",
      checked,
      label,
      `${label}: ${checked ? "açık" : "kapalı"}`,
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
      `${provider.name} (${provider.id})${provider.active ? " · etkin" : ""}`,
    ),
  );
  const frameConsent = s.config.providers.profiles[provider.id]?.consentToSendFrames === true;
  const blocker = provider.blockers[0]?.message;
  const helpText = provider.local
    ? "Yerel uç nokta; bulut izni gerekmez."
    : blocker
      ? blocker
      : provider.framesAllowed
        ? "Metin isteği ve ekran kareleri bu sağlayıcıya gönderilebilir."
        : "Metin izni açık; ekran kareleri için kare izni ve bulut paylaşımı da gerekir.";
  info.append(h("span", "authority-row-help", helpText));
  const control = h("div", "authority-row-control authority-switches");
  if (provider.local) {
    control.append(badge("YEREL", "mint"));
  } else {
    const textConsent = s.config.privacy.providerConsent[provider.id] === true;
    control.append(
      authoritySwitchButton(
        "Metin",
        textConsent,
        `${provider.name} metin izni`,
        `${provider.name} metin izni: ${textConsent ? "açık" : "kapalı"}`,
        (next) => {
          void applyAuthorityPatch(
            { privacy: { providerConsent: { [provider.id]: next } } },
            `${provider.name}: metin izni ${next ? "açıldı" : "kapatıldı"}.`,
          );
        },
        false,
        `provider:${provider.id}:text`,
      ),
      authoritySwitchButton(
        "Kare",
        frameConsent,
        `${provider.name} kare izni`,
        provider.vision
          ? `${provider.name} ekran karesi izni: ${frameConsent ? "açık" : "kapalı"}`
          : `${provider.name} görüntü kabul etmiyor`,
        (next) => {
          void applyAuthorityPatch(
            { providers: { profiles: { [provider.id]: { consentToSendFrames: next } } } },
            `${provider.name}: ekran karesi izni ${next ? "açıldı" : "kapatıldı"}.`,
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
      text: "KAPALI",
      tone: "danger",
      detail: s.helper.lastError ?? "Yerel yardımcı çalışmıyor; gerçek tıklama ve tuş girdisi yok.",
    };
  }
  if (s.helper.dryRun === true) {
    return {
      text: "DRY-RUN",
      tone: "amber",
      detail: "Yardımcı gerçek girdi uygulamıyor; yalnızca plan ve yerel algı çalışır.",
    };
  }
  if (s.helper.armed === false) {
    return {
      text: "DEVRE DIŞI",
      tone: "amber",
      detail: "Acil durdurma sonrası yardımcı yeniden etkinleştirilmedi; girdi uygulanmaz.",
    };
  }
  return {
    text: "ETKİN",
    tone: "mint",
    detail: `Yerel yardımcı çalışıyor${s.helper.version ? ` · sürüm ${s.helper.version}` : ""}.`,
  };
}

function authorityPerceptionStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  const p = s.perception;
  if (p.captureError) return { text: "HATA", tone: "danger", detail: p.captureError };
  if (p.active) {
    return {
      text: "AKTİF",
      tone: "mint",
      detail: `${Math.round(p.achievedFps)}/${Math.round(p.targetFps)} FPS · ${p.frames} kare · ${p.targets} hedef · yerel, buluta gönderilmez`,
    };
  }
  return { text: "PASİF", tone: "muted", detail: "Ekran algısı etkin değil." };
}

function authorityDuckStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  const d = s.voice.duck;
  const percent = Math.round(d.volume * 100);
  const reason = AUTHORITY_DUCK_REASONS[d.reason] ?? d.reason;
  if (!d.available) {
    return {
      text: "KULLANILAMIYOR",
      tone: "muted",
      detail: d.error ?? "Yerel yardımcı sistem sesi denetimini sunmuyor.",
    };
  }
  if (!d.enabled) {
    return { text: "KAPALI", tone: "muted", detail: "Kısma kapalı; PC sesi izlenmiyor." };
  }
  if (d.ducked) {
    return {
      text: "KISILDI",
      tone: "info",
      detail: `PC sesi %${percent}${d.muted ? " (sistem sessiz)" : ""} · neden: ${reason}. Skyfall sesi asla açmaz; elle değiştirirseniz ona uyar.`,
    };
  }
  if (d.active) {
    return { text: "İZLENİYOR", tone: "mint", detail: `PC sesi %${percent} · neden: ${reason}.` };
  }
  return { text: "BEKLEMEDE", tone: "muted", detail: `PC sesi %${percent} · neden: ${reason}.` };
}

function authorityMicStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  const v = s.voice;
  const hotkey = `${v.hotkey} · ${v.hotkeyRegistered ? "kısayol kayıtlı" : `kısayol kayıtlı değil${v.hotkeyError ? ` (${v.hotkeyError})` : ""}`}`;
  if (!v.enabled) {
    return { text: "KAPALI", tone: "muted", detail: `Ses özelliği kapalı · ${hotkey}` };
  }
  if (v.live.active) {
    return {
      text: "CANLI",
      tone: v.live.muted ? "amber" : "mint",
      detail: `Canlı oturum${v.live.muted ? " · mikrofon sessize alındı" : ""} · ${hotkey}`,
    };
  }
  if (v.listening) return { text: "DİNLİYOR", tone: "info", detail: `Mikrofon açık · ${hotkey}` };
  if (v.speaking) return { text: "KONUŞUYOR", tone: "info", detail: `Yanıt seslendiriliyor · ${hotkey}` };
  return { text: "HAZIR", tone: "muted", detail: `Mikrofon kapalı; kısayol veya düğmeyle açılır · ${hotkey}` };
}

function authorityGeminiStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  const g = s.voice.gemini;
  const permitted = g.permitted;
  const key = g.keyConfigured ? "anahtar hazır" : "anahtar yok";
  if (!permitted) {
    return {
      text: "İZİNSİZ",
      tone: "muted",
      detail: `${g.model} · ${key} · bulut ses paylaşımı veya Google/Gemini ses izni kapalı.`,
    };
  }
  if (!g.keyConfigured) {
    return {
      text: "İZİNLİ",
      tone: "amber",
      detail: `${g.model} · izin açık ama ${key}; Ayarlar → Ses bölümünden ekleyin.`,
    };
  }
  return {
    text: g.active ? "ETKİN" : "HAZIR",
    tone: "mint",
    detail: `${g.model} · ${key}${g.error ? ` · ${g.error}` : ""}`,
  };
}

function authorityIntegrationStatus(s: HostState): { text: string; tone: AuthorityTone; detail: string } {
  const info = s.integrations;
  const where = `${info.host}:${info.port}`;
  const parts = [
    `MCP ${info.mcpEnabled ? "açık" : "kapalı"}`,
    `CLI ${info.cliEnabled ? "açık" : "kapalı"}`,
    `token ${info.tokenAvailable ? "hazır" : "yok"}`,
  ];
  if (info.error) {
    return { text: "HATA", tone: "danger", detail: `${info.error} · ${where} · ${parts.join(" · ")}` };
  }
  if (info.running) {
    return { text: "ÇALIŞIYOR", tone: "mint", detail: `${where} · ${parts.join(" · ")}` };
  }
  if (info.mcpEnabled || info.cliEnabled) {
    return { text: "BAŞLATILIYOR", tone: "amber", detail: `${where} · ${parts.join(" · ")}` };
  }
  return { text: "KAPALI", tone: "muted", detail: "Yerel köprü kapalı; dış erişim yok." };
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
    ? "Yardımcı: kapalı"
    : s.helper.dryRun === true
      ? "Yardımcı: dry-run"
      : s.helper.armed === false
        ? "Yardımcı: devre dışı"
        : "Yardımcı: etkin";
  const badges: HTMLSpanElement[] = [
    badge(`Mod: ${MODE_INFO[mode].label}`, modeTone),
    badge(helperLabel, helperTone),
    badge(
      s.killSwitch.armed ? "Acil durdurma: etkin" : "Acil durdurma: devrede",
      s.killSwitch.armed ? "mint" : "danger",
    ),
  ];
  if (s.agent.running) badges.push(badge("Görev sürüyor", "info"));
  const anyFrames = s.providers.some((provider) => provider.framesAllowed);
  if (s.config.privacy.localOnly) {
    badges.push(badge("Yalnızca yerel mod", "mint"));
  } else if (anyFrames || s.voice.gemini.permitted) {
    badges.push(badge("Bulut paylaşımı açık", "amber"));
  } else {
    badges.push(badge("Bulut paylaşımı kapalı", "muted"));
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
    authorityNotice = { text: result.errors[0] ?? "Yetki güncellenemedi.", tone: "error" };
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
    authorityBody.replaceChildren(h("p", "authority-group-note", "Durum yükleniyor…"));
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
      "Fare denetimi",
      "Kapatılırsa işaretçi hareketi, tıklama, sürükleme ve kaydırma yapılamaz.",
      s.config.mouse.enabled,
      "toggle:mouse.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("mouse.enabled", next),
          `Fare denetimi ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
    ...AUTHORITY_RULE_GROUPS[0]!.kinds.map((kind) => authorityRuleRow(kind)),
    authorityInfoRow(
      "Kalibrasyon",
      "14 alanlı rastgele doğrulama eski kalibrasyonu temizler, yeni koordinat düzeltmesini kaydeder ve 80+ yeteneği canlı test eder.",
      calibrationSummaryLabel(),
    ),
    authorityInfoRow(
      "Yavaş fare",
      "Açıkken işaretçi hareketi ve tıklama öncesi oturma süresi yavaşlatılır; tıklama doğruluğu değişmez.",
      s.config.mouse.slowMode
        ? `Açık · ×${s.config.mouse.slowFactor} yavaş hareket`
        : "Kapalı · normal hız",
    ),
  ];
  groups.push(
    authorityGroup(
      trPhrase(activeLang(), "FARE VE İŞARETÇİ"),
      "Her eylem türü için yerel kural geçerlidir. 'Engelle' seçilen eylem model ne isterse istesin çalışmaz.",
      mouseRows,
    ),
  );

  // 2. Keyboard
  const keyboardRows: HTMLElement[] = [
    ...AUTHORITY_RULE_GROUPS[1]!.kinds.map((kind) => authorityRuleRow(kind)),
    authorityInfoRow(
      "Şifre alanı kilidi",
      "Şifre alanı odaktayken yazma, tuş, kısayol, pano ve değer atama her zaman engellenir; bu kilit config'ten kapatılamaz.",
      authorityStatusBadge("KİLİTLİ", "mint", "blockSecureFields = true"),
    ),
    authorityInfoRow(
      "Yıkıcı kısayollar",
      "Kural 'İzin ver' olsa bile her zaman onay istenir.",
      "Alt+F4 · Ctrl+Alt+Del · Ctrl+Shift+Esc · Win+L",
    ),
  ];
  groups.push(
    authorityGroup(trPhrase(activeLang(), "KLAVYE"), "Klavye girdisi gerçek yardımcı üzerinden gönderilir; dry-run modunda uygulanmaz.", keyboardRows),
  );

  // 3. Apps, windows, clipboard, UIA
  const appRows: HTMLElement[] = AUTHORITY_RULE_GROUPS[2]!.kinds.map((kind) => authorityRuleRow(kind));
  groups.push(
    authorityGroup(
      trPhrase(activeLang(), "UYGULAMALAR, PENCERELER, PANO VE ARAYÜZ"),
      "Pencere kapatma her zaman onay ister. UIA invoke/set_value erişilebilirlik ağacı üzerinden tıklama ve değer yazma yetkisidir; şifre alanlarında engellenir.",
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
        "Yerel ekran algısı",
        "Ekran kareleri ve arayüz öğeleri bu bilgisayarda işlenir. Kareler buluta ancak aşağıdaki izinlerle gider.",
        authorityStatusBadge(status.text, status.tone, status.detail),
      );
    })(),
    authorityToggleRow(
      "Yalnızca yerel mod",
      "Açıkken hiçbir bulut sağlayıcıya istek, ekran karesi veya mikrofon sesi gönderilmez; yalnızca 127.0.0.1 / localhost profilleri çalışır.",
      s.config.privacy.localOnly,
      "toggle:privacy.localOnly",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("privacy.localOnly", next),
          `Yalnızca yerel mod ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
    authorityToggleRow(
      "Bulutla ekran karesi paylaş",
      "Küresel anahtar. Kare gönderimi için ayrıca sağlayıcının metin izni, kare izni ve yerel modun kapalı olması gerekir.",
      s.config.privacy.shareFramesWithCloud,
      "toggle:privacy.shareFramesWithCloud",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("privacy.shareFramesWithCloud", next),
          `Bulutla ekran karesi paylaşımı ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
    authorityToggleRow(
      "Bulutla mikrofon sesi paylaş",
      "Gemini Live bulut sesi için ortak anahtar. Ayrıca Google/Gemini ses izni ve Gemini API anahtarı gerekir; varsayılan kapalıdır.",
      s.config.privacy.shareAudioWithCloud,
      "toggle:privacy.shareAudioWithCloud",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("privacy.shareAudioWithCloud", next),
          `Bulutla mikrofon sesi paylaşımı ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
    (() => {
      const status = authorityGeminiStatus(s);
      return authorityInfoRow(
        "Gemini Live sesi",
        "Bulut sesi yalnızca yerel mod kapalıyken, bulut ses paylaşımı ve Google/Gemini ses izni açıkken ve anahtar varken kullanılabilir.",
        authorityStatusBadge(status.text, status.tone, status.detail),
      );
    })(),
    (() => {
      if (!activeProvider) {
        return authorityInfoRow(
          "Etkin sağlayıcı",
          "Sağlayıcı seçilmedi.",
          authorityStatusBadge("YOK", "muted", "Ayarlar → Sağlayıcı & Model bölümünden seçin."),
        );
      }
      const frameDetail = activeProvider.framesAllowed ? "kareler izinli" : "kareler engelli";
      const blocker = activeProvider.blockers[0]?.message;
      return authorityInfoRow(
        "Etkin sağlayıcı",
        blocker ?? "Kare izni; sağlayıcı izni, küresel kare anahtarı ve yerel modun kapalı olmasıyla birlikte değerlendirilir.",
        authorityStatusBadge(
          activeProvider.framesAllowed ? "İZİNLİ" : "ENGELLİ",
          activeProvider.framesAllowed ? "mint" : activeProvider.local ? "muted" : "amber",
          `${activeProvider.name} — ${activeProvider.model} · ${frameDetail}`,
        ),
      );
    })(),
  ];
  groups.push(
    authorityGroup(
      trPhrase(activeLang(), "EKRAN, ALGI VE BULUT PAYLAŞIMI"),
      "Yerel algı 45–60 FPS hedefiyle bu bilgisayarda çalışır. Bulut paylaşımı varsayılan kapalıdır ve her sağlayıcı için ayrı izin ister.",
      shareRows,
    ),
  );

  // 5. Provider permissions
  const providerRows: HTMLElement[] = s.providers.map((provider) => authorityProviderRow(s, provider));
  if (providerRows.length === 0) {
    providerRows.push(h("p", "authority-group-note", "Tanımlı sağlayıcı yok."));
  }
  groups.push(
    authorityGroup(
      "SAĞLAYICI İZİNLERİ",
      "Bulut sağlayıcıları için metin izni ve ekran karesi izni ayrı ayrı verilir. Yerel sağlayıcılar bulut izni gerektirmez.",
      providerRows,
    ),
  );

  // 6. Microphone, voice and ducking
  const micStatus = authorityMicStatus(s);
  const duckStatus = authorityDuckStatus(s);
  const duck = s.config.voice.duck;
  const voiceRows: HTMLElement[] = [
    authorityToggleRow(
      "Mikrofon ve sesli komutlar",
      "Kapatılırsa Skyfall mikrofonu açmaz; sesli komut, dikte ve canlı ses oturumu çalışmaz.",
      s.config.voice.enabled,
      "toggle:voice.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("voice.enabled", next),
          `Mikrofon ve sesli komutlar ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
    authorityInfoRow(
      "Mikrofon durumu",
      "Mikrofon yalnızca siz kısayolu veya düğmeyi kullandığınızda açılır; kayıt diske yazılmaz.",
      authorityStatusBadge(micStatus.text, micStatus.tone, micStatus.detail),
    ),
    authorityToggleRow(
      "Akıllı PC sesi kısma",
      "Skyfall konuşurken veya mikrofonla dinlerken PC çıkış sesi kısılır; asla sesi açmaz, elle değiştirirseniz ona uyar ve durunca önceki ses düzeyini aynen geri yükler.",
      duck.enabled,
      "toggle:voice.duck.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("voice.duck.enabled", next),
          `Akıllı PC sesi kısma ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
    authorityInfoRow(
      "PC sesi (canlı)",
      "Kısma yalnızca gerçekten çalan ses varken devreye girer; sistem sessizken veya ses kısıkken dokunmaz.",
      authorityStatusBadge(duckStatus.text, duckStatus.tone, duckStatus.detail),
    ),
    authorityInfoRow(
      "Kısma ayarı",
      "Ayrıntılı kısma düzeyi, eşik ve süreler Ayarlar → Ses bölümünden değiştirilir.",
      `Hedef: %${duck.level} kısma · eşik: %${duck.threshold} · geri yükleme: ${duck.restoreDelayMs} ms · bekleme: ${duck.cooldownMs} ms${duck.enabled ? "" : " · şu an kapalı"}`,
    ),
  ];
  groups.push(
    authorityGroup(
      "MİKROFON, SES VE AKILLI PC SESİ KISMA",
      "Ses işleme yerel önceliklidir; bulut sesi yalnızca yukarıdaki izinler açıkken kullanılır.",
      voiceRows,
    ),
  );

  // 7. Memory and local data
  const memoryBadge = s.memory.error
    ? authorityStatusBadge("HATA", "danger", s.memory.error)
    : authorityStatusBadge(
        s.memory.enabled ? "AÇIK" : "KAPALI",
        s.memory.enabled ? "mint" : "muted",
        `${s.memory.facts.length} bilgi · ${s.memory.preferences.length} tercih · ${s.memory.persistent ? "şifreli dosyada" : "yalnız oturum belleğinde"}`,
      );
  const memoryRows: HTMLElement[] = [
    authorityToggleRow(
      "Sürekli hafıza",
      "Öğretilen bilgiler ve tercihler bu bilgisayarda şifreli yerel hafızada saklanır; sağlayıcılara yalnızca göreve ilgili bağlam eklenir.",
      s.config.memory.enabled,
      "toggle:memory.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("memory.enabled", next),
          `Sürekli hafıza ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
    authorityInfoRow(
      "Hafıza içeriği",
      "Hafızayı düzenlemek, silmek veya sıfırlamak için kenar çubuğundaki Hafıza düğmesini kullanın.",
      memoryBadge,
    ),
    authorityInfoRow(
      "Yerel kasa",
      "API anahtarları Windows DPAPI ile şifrelenmiş yerel kasada tutulur; düz metin yedek yoktur.",
      s.vault.persistent
        ? authorityStatusBadge("ETKİN", "mint", "DPAPI kasası bu oturumda kullanılabilir.")
        : authorityStatusBadge(
            "KULLANILAMIYOR",
            "danger",
            s.vault.error ?? "Kasa yok; API anahtarları yalnızca oturum belleğinde tutulur.",
          ),
    ),
    authorityToggleRow(
      "Yazılan metni sakla",
      "Kapalıyken görev kaydında yazılan metin yalnızca karakter sayısıyla görünür.",
      s.config.privacy.storeTypedText,
      "toggle:privacy.storeTypedText",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("privacy.storeTypedText", next),
          `Yazılan metni saklama ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
    authorityToggleRow(
      "Ekran görüntülerini sakla",
      "Kapalıyken kareler yalnızca RAM'deki halka tamponda tutulur, diske yazılmaz.",
      s.config.privacy.storeScreenshots,
      "toggle:privacy.storeScreenshots",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("privacy.storeScreenshots", next),
          `Ekran görüntülerini saklama ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
  ];
  groups.push(
    authorityGroup(
      "HAFIZA VE YEREL VERİ",
      "Telemetri ve çökme raporları kilitli olarak kapalıdır; hiçbir kullanım verisi gönderilmez.",
      memoryRows,
    ),
  );

  // 8. Local integrations
  const integrationStatus = authorityIntegrationStatus(s);
  const webhooks = s.config.integrations.webhooks;
  const integrationRows: HTMLElement[] = [
    authorityToggleRow(
      "Yerel MCP köprüsü",
      "Yalnızca 127.0.0.1 üzerinde dinler. Her istek bearer token ister; onay istemleri bu uçtan yanıtlanamaz.",
      s.config.integrations.mcp.enabled,
      "toggle:integrations.mcp.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("integrations.mcp.enabled", next),
          `Yerel MCP köprüsü ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
    authorityToggleRow(
      "Yerel CLI köprüsü",
      "Yerel komut satırı köprüsü (/v1/status, /v1/run, /v1/cancel); yalnızca 127.0.0.1 ve bearer token ile çalışır.",
      s.config.integrations.cli.enabled,
      "toggle:integrations.cli.enabled",
      (next) => {
        void applyAuthorityPatch(
          buildPatch("integrations.cli.enabled", next),
          `Yerel CLI köprüsü ${next ? "açıldı" : "kapatıldı"}.`,
        );
      },
    ),
    authorityInfoRow(
      "Yerel köprü durumu",
      "Köprü kapalıyken dışarıdan Skyfall'a istek gönderilemez.",
      authorityStatusBadge(integrationStatus.text, integrationStatus.tone, integrationStatus.detail),
    ),
    authorityInfoRow(
      "Giden webhook adresleri",
      "Webhook yapılandırması Ayarlar → Entegrasyonlar bölümünde yönetilir; adresler ağ izin listesine tabidir.",
      `${webhooks.enabled ? "Açık" : "Kapalı"} · ${webhooks.endpoints.length} adres`,
    ),
  ];
  groups.push(
    authorityGroup(
      "YEREL ENTEGRASYONLAR (MCP / CLI)",
      "Yerel köprü kapalı gelir; açıldığında yalnızca loopback arayüzünde dinler ve bearer token doğrular.",
      integrationRows,
    ),
  );

  // 9. System / file tools + remaining control actions
  groups.push(ruleGroup("SİSTEM VE DOSYA", AUTHORITY_RULE_GROUPS[5]!.kinds));
  groups.push(ruleGroup("DİĞER EYLEMLER", AUTHORITY_RULE_GROUPS[4]!.kinds));

  // 10. Kill switch and helper
  const helperStatus = authorityHelperStatus(s);
  const killDetail = s.killSwitch.armed
    ? `Esc ×${s.config.safety.killSwitch.presses} · ${s.config.safety.killSwitch.windowMs} ms içinde · her uygulamada çalışır.`
    : `Son tetiklenme: ${s.killSwitch.lastTriggeredAt !== undefined ? timeLabel(s.killSwitch.lastTriggeredAt) : "bilinmiyor"} · girdi kesildi; yardımcı yeniden etkinleştirilene kadar tıklama/yazma yok.`;
  const safetyRows: HTMLElement[] = [
    authorityInfoRow(
      "Acil durdurma",
      "İki kez Esc tüm eylemleri keser, basılı tuşları bırakır ve yardımcıyı devre dışı bırakır. Sonrasında kalibrasyon dahil gerçek girdi için yardımcı yeniden etkinleştirilmelidir.",
      authorityStatusBadge(
        s.killSwitch.armed ? "ETKİN" : "DEVREDE",
        s.killSwitch.armed ? "mint" : "danger",
        killDetail,
      ),
    ),
    authorityInfoRow(
      "Yerel yardımcı",
      "Gerçek tıklama, klavye, pencere ve ses denetimi bu yardımcı üzerinden yapılır; dry-run modunda girdi uygulamaz.",
      authorityStatusBadge(helperStatus.text, helperStatus.tone, helperStatus.detail),
    ),
  ];
  groups.push(
    authorityGroup(
      "ACİL DURDURMA VE YARDIMCI",
      "Güvenlik katmanı model çıktısından önce çalışır; model kuralları değiştiremez.",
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

function buildGeneralTab(panel: HTMLElement): void {
  if (!state) return;
  addIntro(panel, "Uygulama dili, görünüm ve başlangıç davranışı.");
  addGroup(panel, "ARAYÜZ", [
    fSelect(
      "Dil",
      "general.language",
      SUPPORTED_LANGUAGES.map((code) => ({ value: code, label: LANGUAGE_NAMES[code] })),
      { help: t(activeLang(), "general.lang.help") },
    ),
    fSelect(
      "Tema",
      "general.theme",
      [
        { value: "dark", label: "Koyu" },
        { value: "light", label: "Açık" },
        { value: "system", label: "Sistem" },
      ],
      { help: "Koyu, açık ya da işletim sistemi görünümünü izler." },
    ),
    fSelect(
      "Ayar düzeyi",
      "general.configLevel",
      CONFIG_LEVEL_ORDER.map((level) => ({
        value: level,
        label: t(activeLang(), `level.${level}`),
      })),
      {
        help: "Temel günlük ayarları, Gelişmiş yakalama/görü/ağ/seçenekleri, Uzman tanılama ve eylem kurallarını gösterir. Arama her düzeyde çalışır.",
      },
    ),
    fToggle("Sistem tepsisi simgesi", "general.showTray", {
      help: "Açıkken pencereyi kapatmak Skyfall'u sistem tepsisine gizler; tepsi simgesine tıklayarak geri açabilirsiniz.",
    }),
    fToggle("Yüzen panel (her zaman üstte)", "general.floatingPanel", {
      help: "Kurulum tamamlandıktan sonra ekranın sağ üstünde kalan, diğer uygulamaların üzerinde duran kompakt paneli gösterir. Başlık çubuğundaki panel düğmesi ve tepsi menüsü aynı ayarı değiştirir.",
    }),
  ]);
  addGroup(panel, "BAŞLANGIÇ", [
    fToggle("Windows açılışında başlat", "general.startOnLogin", {
      help: "Windows oturum açıldığında Skyfall otomatik olarak başlar.",
    }),
    fToggle("Küçültülmüş başlat", "general.startMinimized", {
      help: "Tepsi simgesi açıksa pencere tepside bekler; kapalıysa görev çubuğuna küçültülür.",
    }),
    fToggle("İlk kurulum tamamlandı", "general.onboardingComplete", {
      level: "advanced",
      help: "Kapalıyken kurulum sihirbazı açılır; kapatmak için sihirbazı tamamlayın veya atlayın.",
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
  addGroup(panel, "UYGULAMA BİLGİSİ", [
    fInfo("Sürüm", state.appVersion),
    fInfo("Ayar dosyası", state.configPath),
    fInfo("Veri akışı", "Yerel · telemetri yok"),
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
  setSaveStatus("Dışa aktarma penceresi açılıyor…", null);
  try {
    const result = await skyfall.exportConfigFile();
    if (result.ok) {
      configTransferNotice = {
        text: `${result.fileName} kaydedildi. API anahtarları ve kimlik bilgileri dışa aktarılmadı.`,
        tone: "ok",
      };
      setSaveStatus("Yapılandırma dışa aktarıldı.", "ok");
    } else if (result.canceled) {
      setSaveStatus("Dışa aktarma iptal edildi.", null);
    } else {
      const message = result.errors?.[0] ?? "Yapılandırma dışa aktarılamadı.";
      configTransferNotice = { text: message, tone: "error" };
      setSaveStatus(message, "error");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Yapılandırma dışa aktarılamadı.";
    configTransferNotice = { text: message, tone: "error" };
    setSaveStatus(message, "error");
  } finally {
    renderSettingsTab(true);
  }
}

async function importConfigThroughDialog(): Promise<void> {
  if (!state || state.agent.running) {
    setSaveStatus("Görev çalışırken yapılandırma içe aktarılamaz.", "error");
    return;
  }
  setSaveStatus("İçe aktarma penceresi açılıyor…", null);
  try {
    const result = await skyfall.importConfigFile();
    if (result.ok) {
      configTransferNotice = {
        text: `${result.fileName} içe aktarıldı. Eksik alanlar varsayılanlarla tamamlandı; API anahtarları kasada kaldı.`,
        tone: "ok",
      };
      applyState(result.state);
      setSaveStatus("Yapılandırma içe aktarıldı.", "ok");
    } else if (result.canceled) {
      setSaveStatus("İçe aktarma iptal edildi.", null);
    } else {
      const message = result.errors?.[0] ?? "Yapılandırma içe aktarılamadı.";
      configTransferNotice = { text: message, tone: "error" };
      setSaveStatus(message, "error");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Yapılandırma içe aktarılamadı.";
    configTransferNotice = { text: message, tone: "error" };
    setSaveStatus(message, "error");
  } finally {
    renderSettingsTab(true);
  }
}

function capabilityShort(cap: ProviderCapabilityResult): string {
  if (cap.blocked) {
    return `Test: engelli (${cap.errors[0] ?? "izin yok"})`;
  }
  const parts = [cap.ok ? "Test: geçti" : "Test: başarısız"];
  if (cap.visionSupported === true) parts.push("görüntü destekli");
  else if (cap.visionSupported === false) parts.push("görüntü yok");
  else if (cap.textOk) parts.push("görüntü bilinmiyor");
  if (cap.latencyMs !== null) parts.push(`${cap.latencyMs} ms`);
  return parts.join(" · ");
}

function transportLabel(transport: ProviderTransport): string {
  switch (transport) {
    case "gateway":
      return "OpenCode gateway";
    case "auto":
      return "Otomatik (doğrudan → gateway)";
    case "direct":
      return "Doğrudan HTTP";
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
    const hint = PROVIDER_BLOCKER_HINTS[blocker.code];
    if (hint && !parts.includes(hint)) parts.push(hint);
  }
  return parts.length > 0 ? ` Kalan engel: ${parts.join(" ")}` : "";
}

function catalogProviderFor(provider: ProviderSummary): DiscoveredProvider | undefined {
  if (!state) return undefined;
  // Custom base-URL profiles never inherit catalog model gating.
  if (provider.preset === "custom") return undefined;
  const direct = state.catalog.providers.find((item) => item.id === provider.id);
  if (direct) return direct;
  if (provider.preset === "opencode-zen") {
    return state.catalog.providers.find((item) => item.id === "opencode");
  }
  return undefined;
}

function providerSelectDisabled(provider: ProviderSummary): boolean {
  return provider.online === false;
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
    const discovered = catalogProviderFor(provider);
    entries.push({
      profileId: provider.id,
      summary: provider,
      ...(discovered === undefined ? {} : { discovered }),
    });
  }
  return entries;
}

async function chooseProviderFromCatalog(providerId: string): Promise<void> {
  setSaveStatus("Sağlayıcı seçiliyor…", null);
  try {
    const result = await skyfall.selectProvider(providerId);
    if (!result.ok) {
      setSaveStatus(result.errors[0] ?? "Sağlayıcı seçilemedi.", "error");
      return;
    }
    modelSearchQuery = "";
    modelQueryProvider = null;
    applyState(result.state);
    setSaveStatus("Sağlayıcı seçildi. Gerekiyorsa API anahtarını girip bir model seçin.", "ok");
  } catch (error) {
    setSaveStatus(error instanceof Error ? error.message : "Sağlayıcı seçilemedi.", "error");
  }
}

async function chooseModelFromCatalog(providerId: string, modelId: string): Promise<void> {
  setSaveStatus("Model seçiliyor…", null);
  try {
    const result = await skyfall.selectModel(providerId, modelId);
    if (!result.ok) {
      setSaveStatus(result.errors[0] ?? "Model seçilemedi.", "error");
      return;
    }
    applyState(result.state);
    setSaveStatus("Model seçildi.", "ok");
  } catch (error) {
    setSaveStatus(error instanceof Error ? error.message : "Model seçilemedi.", "error");
  }
}

async function refreshCatalogFromUi(): Promise<void> {
  if (catalogRefreshing) return;
  catalogRefreshing = true;
  setSaveStatus("OpenCode sağlayıcıları taranıyor…", null);
  renderSettingsTab(true);
  try {
    const result = await skyfall.refreshCatalog();
    if (result.state) applyState(result.state);
    if (!result.ok) {
      setSaveStatus(result.errors[0] ?? "Sağlayıcı kataloğu yenilenemedi.", "error");
    } else {
      setSaveStatus("Sağlayıcı kataloğu güncellendi.", "ok");
    }
  } catch (error) {
    setSaveStatus(
      error instanceof Error ? error.message : "Sağlayıcı kataloğu yenilenemedi.",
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
    "OpenAI, Anthropic, Google Gemini, OpenRouter, NVIDIA, Groq, DeepSeek, Ollama, LM Studio veya özel Base URL ile çalışır. Yerleşik sağlayıcılar Skyfall anahtarı yoksa OpenCode gateway'i, varsa önce doğrudan bağlantıyı kullanır. API anahtarınızı kaydedin ve 'Modelleri çek' ile canlı model listesini alın; görüntü destekli modeller ekran görüntüsü alabilir, metin modelleri yerel OCR ve UIA ile çalışır.",
  );

  const catalog = state.catalog;
  const catalogGroup = h("section", "settings-group");
  const catalogBar = h("div", "catalog-bar");
  const catalogBarText = h("div", "catalog-bar-text");
  catalogBarText.append(
    h("div", "settings-group-title", "SAĞLAYICILAR · OPENCODE KATALOĞU"),
    h(
      "span",
      "catalog-meta",
      catalog.providers.length > 0
        ? `${catalog.providers.length} sağlayıcı · ${new Date(catalog.generatedAt).toLocaleString("tr-TR")}`
        : catalog.error
          ? "Katalog alınamadı."
          : "Katalog henüz yüklenmedi.",
    ),
  );
  const refreshButton = h(
    "button",
    "btn btn-sm catalog-refresh",
    catalogRefreshing ? "Taranıyor…" : "Kataloğu yenile",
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
        "Henüz sağlayıcı profili yok. OpenCode kurulumundaki sağlayıcıları ve modellerini almak için “Kataloğu yenile”ye basın.",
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
      flags.append(badge("PROFİL YOK", "danger"));
      top.append(title, flags);
      card.append(
        top,
        h(
          "span",
          "provider-card-meta",
          `${discovered?.models.length ?? 0} model · Profil oluşturulamadı; “Kataloğu yenile”yi deneyin.`,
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
    if (summary.active) flags.append(badge("ETKİN", "info"));
    flags.append(badge(summary.local ? "YEREL" : "BULUT", summary.local ? "mint" : "amber"));
    if (discovered) {
      flags.append(
        badge(
          `${discovered.models.length} MODEL`,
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
          ? `seçili model: ${summary.model}`
          : "model seçilmedi"
        : "katalog dışı özel profil",
    ];
    if (summary.local && discovered) {
      metaParts.push(
        summary.online === true
          ? "yerel sunucu çevrimiçi"
          : summary.online === false
            ? "yerel sunucu çevrimdışı"
            : "yerel sunucu bilinmiyor",
      );
    }
    card.append(h("span", "provider-card-meta", metaParts.join(" · ")));
    if (discovered && discovered.models.length === 0) {
      card.append(
        h(
          "span",
          "provider-card-flag",
          "No catalog models yet — you can fetch models or type any model ID manually.",
        ),
      );
    } else if (summary.online === false) {
      card.append(
        h(
          "span",
          "provider-card-flag danger",
          "Local server is offline; start it and refresh.",
        ),
      );
    } else if (discovered && summary.modelImageCapable === false) {
      card.append(
        h(
          "span",
          "provider-card-flag",
          "Selected model runs in text/OCR mode (local Windows OCR + UIA targets).",
        ),
      );
    } else if (!discovered) {
      card.append(
        h(
          "span",
          "provider-card-flag",
          "OpenCode kataloğunda yok; model adı profil ayarlarından elle girilir.",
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
  addGroupEl.dataset.groupTitle = "SAĞLAYICI EKLE · BASE URL";
  addGroupEl.append(h("div", "settings-group-title", "SAĞLAYICI EKLE · BASE URL"));
  addGroupEl.append(
    h(
      "p",
      "tab-note",
      "Listede olmayan OpenAI uyumlu bir sağlayıcıyı base URL'siyle ekleyin (yerel sunucu, proxy veya farklı bir API). Eklendiğinde etkin sağlayıcı olur ve alan adı ağ listesine eklenir. Bulut izni yalnızca siz işaretlerseniz verilir.",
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
  addIdInput.placeholder = "örn. my-server veya nvidia-proxy";
  addIdInput.setAttribute("aria-label", "Sağlayıcı adı");
  const addBaseUrlInput = h("input", "inp inp-text");
  addBaseUrlInput.id = "provider-add-base-url";
  addBaseUrlInput.type = "text";
  addBaseUrlInput.autocomplete = "off";
  addBaseUrlInput.spellcheck = false;
  addBaseUrlInput.placeholder = "https://api.example.com/v1";
  addBaseUrlInput.setAttribute("aria-label", "Sağlayıcı base URL");
  const addModelInput = h("input", "inp inp-text");
  addModelInput.id = "provider-add-model";
  addModelInput.type = "text";
  addModelInput.autocomplete = "off";
  addModelInput.spellcheck = false;
  addModelInput.placeholder = "örn. gpt-4o-mini veya qwen2.5vl:7b";
  addModelInput.setAttribute("aria-label", "Sağlayıcı modeli");
  const addApiKeyInput = h("input", "inp inp-text");
  addApiKeyInput.id = "provider-add-api-key";
  addApiKeyInput.type = "password";
  addApiKeyInput.autocomplete = "off";
  addApiKeyInput.spellcheck = false;
  addApiKeyInput.placeholder = state.vault.persistent
    ? "Opsiyonel — DPAPI kasasına şifreli kaydedilir"
    : "Opsiyonel — oturum belleğinde tutulur";
  addApiKeyInput.setAttribute("aria-label", "Sağlayıcı API anahtarı (opsiyonel)");
  const addReasoningSelect = h("select", "inp inp-select");
  addReasoningSelect.id = "provider-add-reasoning-effort";
  addReasoningSelect.setAttribute("aria-label", t(activeLang(), "reasoning.label"));
  populateReasoningOptions(addReasoningSelect, activeLang(), "auto");
  addGroupEl.append(
    addFormRow(
      "Sağlayıcı adı (kimlik)",
      "Küçük harf, rakam, tire ve alt çizgi; örn. nvidia-proxy. Var olan bir kimlik kullanılamaz.",
      addIdInput,
    ),
    addFormRow(
      "Base URL",
      "OpenAI uyumlu API kökü ya da tam uç nokta: örn. https://api.example.com/v1 veya http://127.0.0.1:11434/v1. Loopback adresler yerel sayılır.",
      addBaseUrlInput,
    ),
    addFormRow(
      "Model",
      "Sağlayıcının beklediği model kimliği; örn. gpt-4o-mini, z-ai/glm-5.3-flash veya qwen2.5vl:7b.",
      addModelInput,
    ),
    addFormRow(
      t(activeLang(), "reasoning.label"),
      t(activeLang(), "reasoning.help"),
      addReasoningSelect,
    ),
    addFormRow(
      "API anahtarı (opsiyonel)",
      "Boş bırakılabilir; yerel sunucular çoğunlukla anahtar istemez. Girilirse düz metin diske yazılmaz, DPAPI kasasına kaydedilir.",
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
    h("span", "field-label", "Bulut sağlayıcı izni"),
    h(
      "span",
      "field-help",
      "Adres bulut (loopback dışı) ise istek gönderilmesine açıkça izin verir. İşaretlemezseniz sağlayıcı eklenir ama siz izin verene kadar çalıştırma engellenir.",
    ),
  );
  const addConsentControl = h("div", "field-control");
  addConsentControl.append(addConsentSwitch);
  addConsentRow.append(addConsentInfo, addConsentControl);
  addGroupEl.append(addConsentRow);
  const addError = h("p", "tab-note integration-error");
  addError.hidden = true;
  addGroupEl.append(addError);
  const addActions = h("div", "key-row");
  const addSubmitButton = h("button", "btn btn-primary btn-sm", "Sağlayıcıyı ekle ve seç");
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
      showAddError("Sağlayıcı adı gerekli.");
      addIdInput.focus();
      return;
    }
    if (!baseUrl) {
      showAddError("Base URL gerekli.");
      addBaseUrlInput.focus();
      return;
    }
    if (!model) {
      showAddError("Model adı gerekli.");
      addModelInput.focus();
      return;
    }
    const key = addApiKeyInput.value.trim();
    const chosenEffort: ReasoningEffort = isReasoningEffort(addReasoningSelect.value)
      ? addReasoningSelect.value
      : "auto";
    const input: AddProviderInput = {
      id,
      baseUrl,
      model,
      consent: addConsentInput.checked,
      reasoningEffort: chosenEffort,
      ...(key ? { apiKey: key } : {}),
    };
    addSubmitButton.disabled = true;
    addSubmitButton.textContent = "Ekleniyor…";
    try {
      const result = await skyfall.addProvider(input);
      if (!result.ok) {
        addSubmitButton.disabled = false;
        addSubmitButton.textContent = "Sağlayıcıyı ekle ve seç";
        showAddError(result.errors[0] ?? "Sağlayıcı eklenemedi.");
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
        hint
          ? `Sağlayıcı eklendi ve etkinleştirildi.${hint}`
          : "Sağlayıcı eklendi ve etkinleştirildi. Bağlantıyı test edip çalıştırabilirsiniz.",
        hint ? null : "ok",
      );
    } catch (error) {
      addSubmitButton.disabled = false;
      addSubmitButton.textContent = "Sağlayıcıyı ekle ve seç";
      showAddError(error instanceof Error ? error.message : "Sağlayıcı eklenemedi.");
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
    addNote(panel, "Etkin sağlayıcı profili bulunamadı.");
    return;
  }
  const discovered = catalogProviderFor(active);

  const summaryGroup = h("section", "settings-group");
  summaryGroup.append(h("div", "settings-group-title", "SEÇİLİ SAĞLAYICI"));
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
    badge(active.local ? "YEREL" : "BULUT", active.local ? "mint" : "amber"),
    badge(transportLabel(active.transport), active.transport === "gateway" ? "info" : "muted"),
  );
  if (active.reasoningEffort !== "auto") {
    summaryFlags.append(
      badge(`THINKING · ${active.reasoningEffort.toUpperCase()}`, "info"),
    );
  }
  summaryTop.append(summaryTitle, summaryFlags);
  summaryCard.append(
    summaryTop,
    h(
      "span",
      "provider-card-meta",
      `Model: ${active.model || "seçilmedi"} · ${active.baseUrl || "baseUrl yok (gateway)"}`,
    ),
  );
  if (active.blockers.length > 0) {
    const list = h("ul", "blocker-list padded");
    for (const blocker of active.blockers) list.append(h("li", "", blocker.message));
    summaryCard.append(list);
  }
  if (active.preset === "custom") {
    const deleteRow = h("div", "key-row");
    const deleteButton = h("button", "btn btn-ghost btn-sm", "Sağlayıcıyı sil");
    deleteButton.type = "button";
    deleteButton.id = "provider-remove-button";
    deleteButton.addEventListener("click", () => {
      const providerId = active.id;
      const providerName = active.name;
      openConfirm(
        `${providerName} sağlayıcısı silinsin mi?`,
        "Özel sağlayıcı profili, kayıtlı API anahtarı ve test sonucu kaldırılır. Bu işlem geri alınamaz.",
        "Sil",
        () => {
          void (async () => {
            try {
              const result = await skyfall.removeProvider(providerId);
              if (!result.ok) {
                setSaveStatus(result.errors[0] ?? "Sağlayıcı silinemedi.", "error");
                return;
              }
              applyState(result.state);
              renderSettingsTab(true);
              setSaveStatus("Sağlayıcı silindi.", "ok");
            } catch (error) {
              setSaveStatus(
                error instanceof Error ? error.message : "Sağlayıcı silinemedi.",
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
  keyGroup.append(h("div", "settings-group-title", "API ANAHTARI · DPAPI KASASI"));
  const keyVaultAvailable = state.vault.persistent === true;
  const keyVaultNote = keyVaultAvailable
    ? "Anahtar Windows DPAPI ile şifrelenmiş yerel kasada (vault.bin) saklanır; düz metin diske yazılmaz, ayar dosyasına veya günlüklere girmez."
    : "Şifreli kasa kullanılamıyor; anahtar yalnızca bu oturumun belleğinde tutulur ve uygulama kapanınca silinir.";
  const isGoogleProfile = active.id === "google" || active.preset === "google";
  const autoBuiltin = active.transport === "auto" && active.preset !== "custom";
  const keyTransportNote =
    active.transport === "gateway"
      ? "Bu profil OpenCode gateway üzerinden çalışır ve OpenCode'un kendi kimlik bilgilerini kullanır; Skyfall kasasında anahtar gerekmez. İsterseniz yine de kaydedebilirsiniz. "
      : autoBuiltin && !active.apiKeyConfigured
        ? "Skyfall kasasında anahtar yok; bu profil OpenCode gateway üzerinden OpenCode'un kimlik bilgileriyle çalışır. Doğrudan bağlantı için anahtar kaydedebilirsiniz. "
        : isGoogleProfile
          ? "Google AI Studio anahtarı doğrudan Gemini API'ye (generativelanguage.googleapis.com/v1beta/openai) gider; aynı anahtar Gemini Live için de kullanılır. "
          : active.local
            ? "Yerel sağlayıcılar çoğunlukla anahtar istemez; gerekirse ekleyebilirsiniz. "
            : autoBuiltin
              ? "Otomatik aktarım: önce doğrudan sağlayıcı, başarısız olursa OpenCode gateway denenir. "
              : "";
  const keyField = h("div", "field field-wide");
  const keyInfo = h("div", "field-info");
  const keyLabel = h(
    "span",
    "field-label",
    isGoogleProfile ? `${active.name} API anahtarı (AI Studio)` : `${active.name} API anahtarı`,
  );
  keyInfo.append(keyLabel, h("span", "field-help", `${keyTransportNote}${keyVaultNote}`));
  const keyRow = h("div", "key-row");
  const keyInput = h("input", "inp");
  keyInput.id = "provider-api-key-input";
  keyInput.type = "password";
  keyInput.autocomplete = "off";
  keyInput.spellcheck = false;
  keyInput.setAttribute("aria-label", `${active.id} API anahtarı`);
  keyInput.placeholder = active.apiKeyConfigured
    ? "Yeni anahtar gir (mevcut anahtar gizli)"
    : isGoogleProfile
      ? "AIza… (Google AI Studio API anahtarı)"
      : keyVaultAvailable
        ? "API anahtarı (DPAPI kasasına şifreli kaydedilir)"
        : "Oturumluk anahtar (kaydedilmez)";
  const saveKeyButton = h(
    "button",
    "btn btn-sm",
    active.apiKeyConfigured ? "Değiştir" : "Kaydet",
  );
  saveKeyButton.type = "button";
  saveKeyButton.id = "provider-api-key-save";
  const clearKeyButton = h("button", "btn btn-ghost btn-sm", "Sil");
  clearKeyButton.type = "button";
  clearKeyButton.id = "provider-api-key-clear";
  clearKeyButton.disabled = !active.apiKeyConfigured;

  const saveKey = async (): Promise<void> => {
    const raw = keyInput.value;
    keyInput.value = "";
    if (!raw.trim()) {
      setSaveStatus("API anahtarı boş olamaz.", "error");
      return;
    }
    const providerId = active.id;
    try {
      const result = await skyfall.setApiKey(providerId, raw);
      if (!result.ok) {
        setSaveStatus(result.errors[0] ?? "Anahtar kaydedilemedi.", "error");
        return;
      }
      applyState(result.state);
      const savedProvider = result.state.providers.find((provider) => provider.id === providerId);
      const keyHint = providerBlockerHint(savedProvider?.blockers ?? []);
      setSaveStatus(
        `${
          result.state.vault.persistent
            ? "Anahtar DPAPI kasasına kaydedildi."
            : "Anahtar oturum belleğine alındı."
        }${keyHint}`,
        keyHint ? null : "ok",
      );
      if (isEditingSettings()) renderSettingsTab(true);
    } catch (error) {
      setSaveStatus(error instanceof Error ? error.message : "Anahtar kaydedilemedi.", "error");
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
          setSaveStatus(result.errors[0] ?? "Anahtar silinemedi.", "error");
          return;
        }
        applyState(result.state);
        setSaveStatus(
          result.state.vault.persistent ? "Anahtar kasadan silindi." : "Anahtar bellekten silindi.",
          "ok",
        );
      })
      .catch((error: unknown) => {
        setSaveStatus(
          error instanceof Error ? error.message : "Anahtar silinemedi.",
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
    h("span", "field-label", "Durum"),
    h(
      "span",
      "field-help",
      active.apiKeyConfigured
        ? state.vault.persistent
          ? "Anahtar şifreli kasada tanımlı."
          : "Anahtar oturumda tanımlı."
        : state.vault.error
          ? `Kasa hatası: ${state.vault.error}`
          : active.transport === "gateway" || autoBuiltin
            ? "Anahtar tanımlı değil; OpenCode gateway kullanılır."
            : "Anahtar tanımlı değil.",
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
      ? "canlı API"
      : active.modelsSource === "catalog"
        ? "katalog"
        : "";
  modelBarText.append(
    h(
      "div",
      "settings-group-title",
      discovered
        ? `MODELS · ${discovered.models.length}`
        : "MODELS",
    ),
    h(
      "span",
      "catalog-meta",
      discovered
        ? `${modelsSourceLabel ? `${modelsSourceLabel} · ` : ""}${discovered.models.length} chat models (vision & text/OCR)`
        : "Fetch live models from the provider API or enter any model ID below.",
    ),
  );
  const fetchingModels = modelsFetchingFor === active.id;
  const fetchModelsButton = h(
    "button",
    "btn btn-sm catalog-refresh",
    fetchingModels ? "Çekiliyor…" : "Modelleri çek",
  );
  fetchModelsButton.type = "button";
  fetchModelsButton.id = "provider-fetch-models";
  fetchModelsButton.disabled = fetchingModels;
  fetchModelsButton.addEventListener("click", () => {
    void (async () => {
      modelsFetchingFor = active.id;
      setSaveStatus(`${active.name} modelleri çekiliyor…`, null);
      renderSettingsTab(true);
      try {
        const result = await skyfall.fetchProviderModels(active.id);
        applyState(result.state);
        if (!result.ok) {
          setSaveStatus(result.error ?? "Modeller çekilemedi.", "error");
        } else {
          setSaveStatus(`${result.count} model alındı.`, "ok");
        }
      } catch (error) {
        setSaveStatus(
          error instanceof Error ? error.message : "Modeller çekilemedi.",
          "error",
        );
      } finally {
        modelsFetchingFor = null;
        renderSettingsTab(true);
      }
    })();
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
          "Özel sağlayıcı: model adını ve base URL'yi elle girip kaydedin. Görüntü desteği varsayılan olarak açıktır; kapatmak için gelişmiş profil ayarlarını kullanın.",
        ),
      );
      const customModelRow = h("div", "model-search-row key-row");
      const customModelInput = h("input", "inp");
      customModelInput.id = "provider-custom-model-input";
      customModelInput.type = "text";
      customModelInput.autocomplete = "off";
      customModelInput.spellcheck = false;
      customModelInput.placeholder = "Model kimliği (örn. gpt-4o-mini)";
      customModelInput.setAttribute("aria-label", "Özel sağlayıcı modeli");
      customModelInput.value = active.model;
      const customModelSave = h("button", "btn btn-sm", "Modeli kaydet");
      customModelSave.type = "button";
      customModelSave.id = "provider-custom-model-save";
      const saveCustomModel = async (): Promise<void> => {
        const value = customModelInput.value.trim();
        if (!value) {
          setSaveStatus("Model adı gerekli.", "error");
          return;
        }
        customModelSave.disabled = true;
        try {
          const result = await skyfall.selectModel(active.id, value);
          customModelSave.disabled = false;
          if (!result.ok) {
            setSaveStatus(result.errors[0] ?? "Model kaydedilemedi.", "error");
            return;
          }
          applyState(result.state);
          renderSettingsTab(true);
          setSaveStatus("Model kaydedildi.", "ok");
        } catch (error) {
          customModelSave.disabled = false;
          setSaveStatus(error instanceof Error ? error.message : "Model kaydedilemedi.", "error");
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
      customUrlInput.setAttribute("aria-label", "Özel sağlayıcı base URL");
      customUrlInput.value = active.baseUrl;
      const customUrlSave = h("button", "btn btn-ghost btn-sm", "Base URL kaydet");
      customUrlSave.type = "button";
      customUrlSave.id = "provider-custom-base-url-save";
      customUrlSave.addEventListener("click", () => {
        const value = customUrlInput.value.trim();
        if (!value) {
          setSaveStatus("Base URL gerekli.", "error");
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
      modelGroup.append(
        h(
          "p",
          "tab-note model-empty",
          state.catalog.error
            ? `Katalog alınamadı: ${state.catalog.error} Özel profillerde model alanını aşağıdaki profil ayarlarından düzenleyebilirsiniz.`
            : active.id === "google" || active.preset === "google"
              ? `Google Gemini doğrudan API ile çalışır; varsayılan model ${active.model || "gemini-flash-latest"}. Görüntü destekli model listesini görmek için “Kataloğu yenile”ye basın; modeli gelişmiş profil ayarlarından da değiştirebilirsiniz.`
              : "Bu profil OpenCode kataloğunda bulunamadı. Görüntü destekli modelleri otomatik listelemek için “Kataloğu yenile”ye basın; özel profillerde model alanı aşağıdaki profil ayarlarındadır.",
        ),
      );
    }
  } else if (discovered.models.length === 0) {
    modelGroup.append(
      h(
        "p",
        "tab-note model-empty",
        "No models listed yet. Click Fetch Models or enter any model ID below.",
      ),
    );
  } else {
    if (active.modelImageCapable === true) {
      modelGroup.append(
        h("div", "model-current", `Selected model (vision): ${active.model}`),
      );
    } else {
      modelGroup.append(
        h(
          "div",
          "model-current",
          active.model
            ? `Selected model (text/OCR + UIA): ${active.model}`
            : "Select a model below or enter any model ID manually.",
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
    searchInput.placeholder = `Search ${discovered.models.length} models…`;
    searchInput.setAttribute("aria-label", "Search models");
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
          h("p", "tab-note model-empty", "No matching models found."),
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
        if (model.vision !== false) tags.append(badge("VISION", "info"));
        else tags.append(badge("TEXT", "muted"));
        if (model.free) tags.append(badge("FREE", "mint"));
        if (selected) tags.append(badge("SELECTED", "info"));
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
  if (active.preset !== "custom") {
    const manualModelRow = h("div", "model-search-row key-row");
    const manualModelInput = h("input", "inp");
    manualModelInput.id = "provider-manual-model-input";
    manualModelInput.type = "text";
    manualModelInput.autocomplete = "off";
    manualModelInput.spellcheck = false;
    manualModelInput.placeholder = "Any model ID (e.g. gpt-4o, deepseek-chat, llama-4-scout…)";
    manualModelInput.setAttribute("aria-label", "Manual model ID");
    manualModelInput.value = active.model;
    const manualModelSave = h("button", "btn btn-ghost btn-sm", "Set model");
    manualModelSave.type = "button";
    manualModelSave.id = "provider-manual-model-save";
    const saveManualModel = async (): Promise<void> => {
      const value = manualModelInput.value.trim();
      if (!value) {
        setSaveStatus("Model ID is required.", "error");
        return;
      }
      manualModelSave.disabled = true;
      try {
        const result = await skyfall.selectModel(active.id, value);
        manualModelSave.disabled = false;
        if (!result.ok) {
          setSaveStatus(result.errors[0] ?? "Could not save model.", "error");
          return;
        }
        applyState(result.state);
        renderSettingsTab(true);
        setSaveStatus(`Model set: ${value}`, "ok");
      } catch (error) {
        manualModelSave.disabled = false;
        setSaveStatus(error instanceof Error ? error.message : "Could not save model.", "error");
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
  capGroup.append(h("div", "settings-group-title", "BAĞLANTI VE YETENEK TESTİ"));
  const cap = active.capability;
  if (cap) {
    const tristate = (value: boolean | null, yes: string, no: string): string =>
      value === true ? yes : value === false ? no : "Bilinmiyor";
    const rows: Array<[string, string]> = [
      ["Son test", new Date(cap.checkedAt).toLocaleString("tr-TR")],
      ["Sonuç", cap.blocked ? "Engelli" : cap.ok ? "Başarılı" : "Başarısız"],
      ["Erişim", tristate(cap.reachable, "Açık", "Kapalı (ağ hatası)")],
      ["Kimlik doğrulama", tristate(cap.authOk, "Kabul edildi", "Reddedildi")],
      ["Metin akışı", cap.textOk ? "Çalışıyor" : "Başarısız"],
      ["Görüntü (vision)", tristate(cap.visionSupported, "Destekliyor", "Desteklemiyor")],
      ["Model listede", tristate(cap.modelListed, "Evet", "Hayır")],
      ["İlk yanıt gecikmesi", cap.latencyMs !== null ? `${cap.latencyMs} ms` : "—"],
      ["Toplam süre", `${cap.durationMs} ms`],
    ];
    for (const [label, value] of rows) {
      const row = h("div", "field field-wide field-readonly");
      const info = h("div", "field-info");
      info.append(h("span", "field-label", label));
      if (label === "Sonuç" && cap.blockers.length > 0) {
        info.append(h("span", "field-help", cap.blockers.map((b) => b.message).join(" · ")));
      }
      row.append(info, h("span", "readonly-value", value));
      capGroup.append(row);
    }
    if (cap.errors.length > 0) {
      capGroup.append(h("p", "tab-note cap-note", `Hatalar: ${cap.errors.join(" · ")}`));
    }
    if (cap.visionError && cap.visionSupported !== true) {
      capGroup.append(h("p", "tab-note cap-note", `Görüntü testi: ${cap.visionError}`));
    }
  } else {
    capGroup.append(
      h(
        "p",
        "tab-note cap-note",
        "Bu profil için henüz test çalıştırılmadı. Test yalnızca sabit bir metin istemi ve sentetik 1×1 PNG gönderir; göreviniz, ekran kareleriniz veya yazdıklarınız gönderilmez. Bulut profilleri için izin, API anahtarı ve ağ listesi kuralları önce yerelde denetlenir.",
      ),
    );
  }
  const testBtn = h(
    "button",
    "btn btn-sm cap-test-btn",
    cap ? "Yeniden test et" : "Bağlantıyı test et",
  );
  testBtn.type = "button";
  testBtn.id = "provider-test-button";
  testBtn.addEventListener("click", () => {
    const providerId = active.id;
    testBtn.disabled = true;
    testBtn.textContent = "Test ediliyor…";
    void skyfall
      .testProvider(providerId)
      .then((result) => {
        if (result.state) {
          applyState(result.state);
        } else {
          testBtn.disabled = false;
          testBtn.textContent = "Bağlantıyı test et";
        }
        if (result.ok) {
          setSaveStatus("Sağlayıcı testi geçti.", "ok");
        } else {
          const capHint = result.capability?.blocked
            ? providerBlockerHint(result.capability.blockers)
            : "";
          setSaveStatus(
            `${result.errors[0] ?? "Sağlayıcı testi başarısız."}${capHint}`,
            "error",
          );
        }
      })
      .catch((error: unknown) => {
        testBtn.disabled = false;
        testBtn.textContent = "Bağlantıyı test et";
        setSaveStatus(error instanceof Error ? error.message : "Test çalıştırılamadı.", "error");
      });
  });
  capGroup.append(testBtn);
  panel.append(capGroup);

  addGroup(panel, "İZİNLER", [
    {
      label: "Bulut sağlayıcı izni",
      help: active.consentRequired
        ? "Bu sağlayıcıya istek gönderilmesine açıkça izin verir. İzin verilmeden çalıştırma engellenir."
        : "Yerel uç nokta için bulut izni gerekmez; yine de kayıt tutulur.",
      type: "toggle",
      get: () =>
        state ? readPath(state.config, `privacy.providerConsent.${active.id}`) === true : false,
      patch: (value) => buildPatch(`privacy.providerConsent.${active.id}`, value),
    },
    fToggle("Ekran karelerini bu sağlayıcıya gönder", `providers.profiles.${active.id}.consentToSendFrames`, {
      help: `Etkili olması için Gizlilik sekmesinde "Bulutla kare paylaş" da açık olmalı. Şu an: ${active.framesAllowed ? "paylaşım izinli" : "paylaşım kapalı"}.`,
    }),
  ]);

  addGroup(panel, "YEDEKLEME", [
    fLines("Yedek sağlayıcılar (sırayla)", "providers.fallback", {
      level: "advanced",
      placeholder: "ollama\ndeepseek",
      help: "Aktif sağlayıcı ilk yanıt gelmeden başarısız olursa (ağ hatası, HTTP hatası, zaman aşımı) bu profiller sırayla denenir. Yalnızca yerel mod, izin, API anahtarı ve ağ listesi kurallarını geçen profiller kullanılabilir. Boşsa yedek denenmez.",
    }),
  ], { level: "advanced" });

  const base = `providers.profiles.${active.id}`;
  const presetOptions: SelectOption[] = [
    { value: "opencode-zen", label: "OpenCode Zen" },
    { value: "deepseek", label: "DeepSeek" },
    { value: "ollama", label: "Ollama (yerel)" },
    { value: "google", label: "Google Gemini (AI Studio)" },
    { value: "custom", label: "Özel (OpenAI uyumlu)" },
  ];
  if (!presetOptions.some((option) => option.value === active.preset)) {
    presetOptions.unshift({
      value: active.preset,
      label: `${discovered?.name ?? active.name} (${active.preset})`,
    });
  }
  addGroup(panel, `PROFİL AYARLARI · ${active.name.toLocaleUpperCase("tr")}`, [
    fSelect("Taşıma", `${base}.transport`, [
      { value: "auto", label: "Otomatik (doğrudan → gateway)" },
      { value: "direct", label: "Doğrudan HTTP" },
      { value: "gateway", label: "OpenCode gateway" },
    ], {
      level: "advanced",
      help: "Doğrudan HTTP, sağlayıcıya Skyfall API anahtarıyla gider. OpenCode gateway, OpenCode'un kendi kimlik bilgilerini kullanır ve Skyfall kasasında anahtar istemez. Otomatik önce doğrudanı dener, ilk parça gelmeden hata olursa gateway'e düşer; yerleşik profillerde Skyfall anahtarı yoksa doğrudan gateway'den başlar.",
    }),
    fSelect("Ön ayar", `${base}.preset`, presetOptions, {
      level: "expert",
      help: "Profilin sağlayıcı ailesi; katalog eşlemesi ve varsayılan alanlar bu ön ayardan türetilir.",
    }),
    fText("Base URL", `${base}.baseUrl`, {
      level: "advanced",
      help: "Sürüm segmentini içermeli: örn. https://opencode.ai/zen/v1, https://generativelanguage.googleapis.com/v1beta/openai veya http://127.0.0.1:11434/v1",
    }),
    fText("Model", `${base}.model`, {
      level: "advanced",
      help: "Katalogdaki sağlayıcılar için modeli yukarıdaki model listesinden seçin. Bu alan yalnızca katalog dışı özel profiller içindir.",
    }),
    fToggle("Yerel uç nokta", `${base}.local`, {
      level: "advanced",
      help: "Yalnızca loopback (127.0.0.1 / localhost) adresleri gerçekten yerel sayılır; uzak adres bulut kuralına tabidir.",
    }),
    fToggle("Görüntü (vision) desteği", `${base}.vision`, {
      level: "advanced",
      help: "Katalog veya canlı API modeli görüntü girdisini destekliyorsa otomatik açılır. Kapatılırsa planlayıcı yalnızca metin ve yerel algı durumunu kullanır.",
    }),
    fSelect(t(activeLang(), "reasoning.label"), `${base}.reasoningEffort`, reasoningOptions(activeLang()), {
      level: "basic",
      help: t(activeLang(), "reasoning.help"),
    }),
    fNumber("Maks. çıktı token", `${base}.maxTokens`, { level: "expert", min: 64, max: 32768, step: 1 }),
    fNumber("Sıcaklık", `${base}.temperature`, { level: "expert", min: 0, max: 2, step: 0.05 }),
  ], { level: "advanced" });

  if (active.blockers.length > 0) {
    const warn = h("section", "settings-group");
    warn.append(h("div", "settings-group-title", "AKTİF ENGELLER"));
    const list = h("ul", "blocker-list padded");
    for (const blocker of active.blockers) list.append(h("li", "", blocker.message));
    warn.append(list);
    panel.append(warn);
  }
}

function buildCaptureTab(panel: HTMLElement): void {
  addIntro(
    panel,
    "Yakalama hattı 45–60 FPS için yerel çalışır; kareler halka tamponda RAM'de tutulur ve karar modellerine ham 60 FPS akış gönderilmez.",
  );
  addGroup(panel, "YAKALAMA ARKA UCU", [
    fSelect(
      "Arka uç",
      "capture.backend",
      [
        { value: "auto", label: "Otomatik (DXGI → GDI)" },
        { value: "dxgi", label: "DXGI Desktop Duplication" },
        { value: "gdi", label: "GDI BitBlt (yedek)" },
        { value: "desktop_capturer", label: "Desktop Capturer (P1)" },
      ],
      { level: "advanced", help: "DXGI önerilir; kilit ekranı veya GPU kaybında GDI'ya düşer." },
    ),
    fNumber("Hedef FPS", "capture.targetFps", {
      level: "advanced",
      min: 1,
      max: 120,
      step: 1,
      unit: "FPS",
      help: "Yerel yakalama hedefi (P0 doğrulaması 60 FPS).",
    }),
    fNumber("Kare bütçesi", "capture.frameBudgetMs", {
      level: "advanced",
      min: 1,
      max: 100,
      step: 1,
      unit: "ms",
      help: "16 ms = 60 FPS bütçesi.",
    }),
    fNumber("Azami genişlik", "capture.maxWidth", { level: "expert", min: 160, max: 7680, step: 1, unit: "px" }),
    fNumber("Azami yükseklik", "capture.maxHeight", { level: "expert", min: 120, max: 4320, step: 1, unit: "px" }),
  ], { level: "advanced" });
  addGroup(panel, "TAMPON VE KALİTE", [
    fNumber("JPEG kalitesi", "capture.jpegQuality", { level: "expert", min: 10, max: 100, step: 1 }),
    fNumber("Değişim eşiği", "capture.diffThreshold", {
      level: "expert",
      min: 0,
      max: 1,
      step: 0.005,
      help: "İki kare arasındaki fark bu oranın altındaysa değişmemiş sayılır.",
    }),
    fNumber("Halka tampon kare", "capture.ringBufferFrames", { level: "expert", min: 1, max: 240, step: 1 }),
    fToggle("Kareleri diske kaydet", "capture.saveFrames", {
      level: "expert",
      help: "Varsayılan kapalı. Açılsa bile kayıt yalnızca açık rıza ile ve şifreli kasada yapılır (P1).",
    }),
  ], { level: "expert" });
}

function buildVisionTab(panel: HTMLElement): void {
  addIntro(
    panel,
    "Set-of-Mark hedef kimlikleri ve yerel OCR ayarları. Bulut modeller yalnızca özet durum ve hedef listesi görür.",
  );
  addGroup(panel, "HEDEFLER", [
    fToggle("Set-of-Mark hedef kimlikleri", "vision.somEnabled", {
      level: "advanced",
      help: "Hedeflere e1, e2… kimlikleri atanır; tıklamalar taze karede yeniden doğrulanır.",
    }),
    fToggle("Görsel hedef etiketleri (Set-of-Mark)", "vision.somOverlay", {
      level: "advanced",
      help: "Ekran görüntüsüne yüksek kontrastlı numara rozetleri çizerek modelin doğru düğmeyi seçmesini hızlandırır.",
    }),
    fNumber("Azami hedef sayısı", "vision.somMaxTargets", { level: "expert", min: 1, max: 500, step: 1 }),
  ], { level: "advanced" });
  addGroup(panel, "YEREL METİN TANIMA", [
    fToggle("OCR etkin", "vision.ocrEnabled", {
      level: "advanced",
      help: "Windows OCR yerel çalışır; ekran görüntüsü diskine yazılmaz ve buluta gönderilmez.",
    }),
    fSelect("OCR arka ucu", "vision.ocrBackend", [
      { value: "off", label: "Kapalı" },
      { value: "windows", label: "Windows OCR (yerel)" },
      { value: "tesseract", label: "Tesseract (yerel · bağlı değil)" },
    ], { level: "expert" }),
    fNumber("Analiz sıklığı", "vision.analyzeHz", {
      level: "advanced",
      min: 0.1,
      max: 30,
      step: 0.1,
      unit: "Hz",
      help: "Bulut planlayıcı sıklığından bağımsız yerel görü analizi.",
    }),
  ], { level: "advanced" });
  addNote(panel, "Güvenli alan (şifre) tespiti OCR'dan bağımsızdır; güvenli alan işaretlendiğinde yazma eylemleri yerel politikayla engellenir. OCR metni yalnızca hedef listesi ve ekran metnine eklenir; bulut sağlayıcıya çerçeve gönderilmez.");
}

async function submitGeminiKey(input: HTMLInputElement): Promise<void> {
  if (geminiKeyBusy) return;
  const key = input.value.trim();
  input.value = "";
  if (!key) {
    geminiKeyNotice = { text: "API anahtarı boş olamaz.", tone: "error" };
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
        text: result.errors[0] ?? "Gemini API anahtarı kaydedilemedi.",
        tone: "error",
      };
    } else {
      applyState(result.state);
      geminiKeyNotice = {
        text: result.state.vault.persistent
          ? "Gemini API anahtarı DPAPI kasasına kaydedildi."
          : "Gemini API anahtarı oturum belleğine alındı (kasa yok).",
        tone: "ok",
      };
    }
  } catch (error) {
    geminiKeyNotice = {
      text: error instanceof Error ? error.message : "Gemini API anahtarı kaydedilemedi.",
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
        text: result.errors[0] ?? "Gemini API anahtarı silinemedi.",
        tone: "error",
      };
    } else {
      applyState(result.state);
      geminiKeyNotice = { text: "Gemini API anahtarı kasadan silindi.", tone: "ok" };
    }
  } catch (error) {
    geminiKeyNotice = {
      text: error instanceof Error ? error.message : "Gemini API anahtarı silinemedi.",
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
  const sttStatus = `${voice.stt.backend} · ${voice.stt.mode}${voice.stt.available ? "" : " · kullanılamıyor"}`;
  const ttsStatus = `${voice.tts.backend} · ${voice.tts.mode}${voice.tts.available ? "" : " · kapalı"}`;
  const liveStatus = !voice.enabled
    ? "kapalı"
    : live.active
      ? `etkin · ${livePhaseLabel(live.phase).replace("…", "")}${
          live.backend === "gemini"
            ? " · Gemini Live"
            : live.backend === "local"
              ? " · yerel Whisper"
              : ""
        }`
      : live.available
        ? "hazır"
        : !voice.liveMode
          ? "kapalı (tek seferlik sesli komut)"
          : state.config.voice.liveBackend === "gemini" || state.config.voice.liveBackend === "auto"
            ? !gem.permitted && !gem.keyConfigured
              ? "Gemini için API anahtarı ve bulut ses izni gerekli"
              : !gem.keyConfigured
                ? "Gemini API anahtarı yok"
                : !gem.permitted
                  ? "Gemini bulut ses izni yok"
                  : "kullanılamıyor"
            : voice.stt.mode !== "local_whisper"
              ? "yerel Whisper seçili değil"
              : "kullanılamıyor";
  const geminiStatus = gem.active
    ? `etkin · ${gem.model}`
    : gem.error
      ? `hazır değil · ${gem.error}`
      : gem.permitted && gem.keyConfigured
        ? `hazır · ${gem.model}`
        : !gem.keyConfigured && !gem.permitted
          ? "API anahtarı yok · bulut ses izni yok"
          : !gem.keyConfigured
            ? "API anahtarı yok"
            : "bulut ses izni yok";
  const whisperProgress = whisperSetupText(whisper);
  const whisperStatus = whisper.ready
    ? `hazır · ${whisper.model}`
    : whisper.installed
      ? "kurulu · ilk komutta başlatılır"
      : whisperProgress.text
        ? whisperProgress.text.replace("Yerel Whisper ", "")
        : "kurulu değil (ilk canlı oturumda otomatik kurulur)";
  const mb = (bytes: number) => (Math.max(0, bytes) / 1048576).toFixed(1);
  const duckInfo = voice.duck;
  const duckPercent = Math.round(duckInfo.volume * 100);
  const duckReasonText =
    duckInfo.reason === "speaking"
      ? "Skyfall konuşuyor"
      : duckInfo.reason === "pc_audio"
        ? "PC sesi duymayı engelliyor"
        : duckInfo.reason === "listening"
          ? "komut işleniyor"
          : duckInfo.reason === "restoring"
            ? "geri açılıyor"
            : "";
  const duckStatus = !duckInfo.enabled
    ? "kapalı"
    : duckInfo.ducked
      ? `PC sesi kısıldı · %${duckPercent}${duckReasonText ? ` · ${duckReasonText}` : ""}`
      : duckInfo.error
        ? `kısılamadı · ${duckInfo.error}`
        : duckInfo.active
          ? duckInfo.available
            ? duckInfo.reason === "pc_audio"
              ? "kısma hazırlanıyor…"
              : duckReasonText
                ? `kısma sırası bekliyor · ${duckReasonText}`
                : "kısma sırası bekliyor"
            : "yardımcı hazır değil"
          : duckInfo.available
            ? "izleniyor"
            : "yardımcı hazır değil";

  addIntro(
    panel,
    "Canlı ses tüm modellerde çalışır. Yerel modda mikrofon sesi bu bilgisayarda Whisper ile yazıya çevrilir ve ajan yanıtı seslendirilir; ses ve metin bilgisayardan çıkmaz. Gemini Live seçilip izin verildiğinde ses canlı akış olarak Google'a gider.",
  );
  const statusFields: FieldDef[] = [
    fInfo(
      "Dinleme",
      live.active
        ? livePhaseLabel(live.phase).replace("…", "")
        : voice.listening
          ? "dinliyor (tek seferlik)"
          : voice.enabled
            ? "bekliyor"
            : "kapalı",
    ),
    fInfo("Canlı ses", liveStatus),
    fInfo("Gemini Live", geminiStatus),
    fInfo("Yerel Whisper", whisperStatus),
    fInfo("Konuşma tanıma motoru", sttStatus),
    fInfo("Seslendirme motoru", voice.speaking ? `${ttsStatus} · konuşuyor` : ttsStatus),
    fInfo("Akıllı PC sesi kısma", duckStatus),
    fInfo(
      "Bas-konuş kısayolu",
      `${voice.hotkey} · ${voice.hotkeyRegistered ? "kayıtlı" : "kayıtlı değil"}${
        voice.hotkeyError ? ` · ${voice.hotkeyError}` : ""
      }`,
    ),
  ];
  if (voice.stt.error) statusFields.push(fInfo("STT hatası", voice.stt.error));
  if (voice.tts.error) statusFields.push(fInfo("TTS hatası", voice.tts.error));
  addGroup(panel, "CANLI DURUM", statusFields);

  addGroup(panel, "CANLI SES", [
    fToggle("Canlı ses modu (sürekli dinleme)", "voice.liveMode", {
      help: "Tüm modellerde çalışır: konuşmanız yerel Whisper ile yazıya dökülür, ajan yanıtlar, yanıt seslendirilir ve siz durdurana kadar mikrofon açık kalır.",
    }),
    fToggle("Otomatik sesli yanıt", "voice.speakReplies", {
      help: "Yanıtlar otomatik seslendirilir; kapatırsanız yalnızca yazılı yanıt görürsünüz. Ana ekrandaki 'Sesli yanıt' düğmesi de bu ayarı değiştirir.",
    }),
    fToggle("Mikrofon açıkken efektler", "voice.effects", {
      help: "Mikrofon açılışında, konuşma algılanınca ve komut gönderilince yumuşak sesli ipuçları; canlı dalga ve ışık geri bildirimi.",
    }),
    fToggle("Söz kesme (barge-in)", "voice.bargeIn", {
      level: "advanced",
      help: "Skyfall konuşurken siz konuşmaya başlarsanız seslendirme durur, çalışan görev iptal edilir ve yeni komut dinlenir.",
    }),
    fToggle("Anlık altyazı (partial)", "voice.livePartials", {
      level: "advanced",
      help: "Konuşurken son 5 saniyeden ara metin yakalanır; yazı akışı canlı görünür.",
    }),
  ]);

  addGroup(panel, "AKILLI PC SESİ KISMA", [
    fToggle("Akıllı PC sesi kısma", "voice.duck.enabled", {
      help: "Müzik/video sesi Skyfall'un sizi duymasını ya da Skyfall'un sesini duymanızı engellediğinde Windows ana ses düzeyini geçici olarak kısar, sonra tam eski düzeyine geri getirir. Sesi asla açmaz; elle değiştirdiğiniz düzeyi ezmez.",
    }),
    fToggle("Skyfall konuşurken PC sesini kıs", "voice.duck.speaking", {
      help: "Skyfall sesli yanıt verirken (Gemini Live PCM oynatma veya yerel SAPI) arka plandaki müzik/video sesi kısılır; konuşma bitince yumuşakça geri açılır.",
    }),
    fToggle("Dinlerken PC sesi duymayı engelliyorsa kıs", "voice.duck.listening", {
      help: "Canlı dinleme açıkken PC çıkışı eşiğin üzerinde iki ölçüm üst üste gelirse (tek bir bildirim sesi yetmez) ses kısılır. Komutunuz işlenip yanıt bittikten sonra ses geri açılır; bir sonraki komut için müzik yeniden kısılabilir. Video/müzik kendiliğinden susarsa kısma beklemeden kalkar.",
    }),
    fNumber("Kısma düzeyi", "voice.duck.level", {
      min: 1,
      max: 100,
      step: 1,
      unit: "%",
      help: "Kısılmış sesin özgün düzeye oranı. %25 = sesin dörtte biri. Değiştirirken kısma sürüyorsa yeni oran eski düzeye göre hemen uygulanır.",
    }),
    fNumber("Algılama eşiği", "voice.duck.threshold", {
      min: 1,
      max: 100,
      step: 1,
      unit: "%",
      help: "Canlı dinlemede PC çıkışının 'duymayı engelliyor' sayılması için tepe ölçümünün aşması gereken eşik. Yükseltirseniz yalnızca daha yüksek sesler kısmayı tetikler.",
    }),
    fNumber("Geri açma gecikmesi", "voice.duck.restoreDelayMs", {
      level: "advanced",
      min: 0,
      max: 10000,
      step: 100,
      unit: "ms",
      help: "Kısma nedeni kalmadıktan sonra sesin eski düzeyine dönmesini bekleyen süre. Bu süre içinde yeniden konuşmaya başlarsanız geri açma iptal olur.",
    }),
    fNumber("Yumuşatma süresi", "voice.duck.fadeMs", {
      level: "advanced",
      min: 0,
      max: 1500,
      step: 10,
      unit: "ms",
      help: "Sesin kısılma ve geri açılma rampası; sıçrama yerine yumuşak geçiş sağlar.",
    }),
    fNumber("Bekleme süresi (cooldown)", "voice.duck.cooldownMs", {
      level: "advanced",
      min: 0,
      max: 30000,
      step: 100,
      unit: "ms",
      help: "Bir komut tamamlandıktan sonra müziğin geri açık kalma süresi. Bu süre dolmadan PC sesi yeniden kısmayı tetiklemez; sonraki komut için tekrar kısar.",
    }),
    fNumber("Sessizlik onay süresi", "voice.duck.quietReleaseMs", {
      level: "advanced",
      min: 500,
      max: 30000,
      step: 100,
      unit: "ms",
      help: "Kısılmışken PC çıkışı bu süre boyunca sessiz kalırsa (video/müzik durdu) kısma kendiliğinden kalkar; kısa sessiz aralıklar kısmayı bozmaz.",
    }),
    fInfo(
      "Kısma durumu",
      duckInfo.ducked
        ? `etkin · %${duckPercent}${duckReasonText ? ` · ${duckReasonText}` : ""}`
        : duckInfo.error
          ? `kısılamadı · ${duckInfo.error}`
          : duckInfo.available
            ? duckInfo.enabled
              ? "hazır · ses düzeyi izleniyor"
              : "kapalı"
            : "yardımcı hazır değil",
    ),
  ]);

  addGroup(panel, "CANLI SES (GEMINI LIVE · OPENAI REALTIME)", [
    fSelect(
      "Canlı ses arka ucu",
      "voice.liveBackend",
      [
        { value: "auto", label: "Otomatik — Gemini Live → OpenAI Realtime → Yerel Whisper" },
        { value: "local_whisper", label: "Yalnızca yerel Whisper — ses buluta gitmez" },
        { value: "gemini", label: "Gemini Live — bulut ses" },
        { value: "openai_realtime", label: "OpenAI Realtime — bulut ses" },
      ],
      {
        help: "Bulut canlı ses yalnızca API anahtarı, 'Bulutla ses paylaş' ve ilgili sağlayıcı izni açıkken çalışır. Başlatılamazsa yerel Whisper'a düşülür. Ekran kareleri yalnızca 'Bulutla kare paylaş' da açıksa gönderilir.",
      },
    ),
    fText("Gemini Live modeli", "voice.geminiModel", {
      level: "advanced",
      placeholder: "gemini-4-live",
      help: "Gemini Live oturumunda kullanılan model kimliği.",
    }),
    fText("Gemini sesi", "voice.geminiVoice", {
      level: "advanced",
      placeholder: "Zephyr",
      help: "Gemini Live seslendirme sesi (örn. Zephyr, Puck, Charon, Kore, Fenrir, Aoede).",
    }),
    fText("OpenAI Realtime modeli", "voice.openaiRealtimeModel", {
      level: "advanced",
      placeholder: "gpt-realtime",
      help: "OpenAI Realtime oturumunda kullanılan model kimliği.",
    }),
    fText("OpenAI Realtime sesi", "voice.openaiRealtimeVoice", {
      level: "advanced",
      placeholder: "alloy",
      help: "OpenAI Realtime seslendirme sesi (örn. alloy, ash, ballad, coral, echo, sage, shimmer, verse).",
    }),
  ]);

  const gemGroup = h("section", "settings-group");
  gemGroup.dataset.groupTitle = "GEMINI LIVE BAĞLANTISI";
  gemGroup.append(h("div", "settings-group-title", "GEMINI LIVE BAĞLANTISI"));
  const gemField = h("div", "field field-wide");
  const gemInfo = h("div", "field-info");
  gemInfo.append(
    h("span", "field-label", "Gemini API anahtarı"),
    h(
      "span",
      "field-help",
      gem.keyConfigured
        ? "Anahtar şifreli yerel kasada (vault.bin) kayıtlı; düz metin diske yazılmaz ve arayüze geri okunmaz. Sağlayıcı anahtarı (google / gemini) da kullanılabilir."
        : "Google AI Studio anahtarı yalnızca ana süreçte kullanılır ve DPAPI ile şifrelenmiş yerel kasaya yazılır. Google sağlayıcı anahtarı da varsa otomatik kullanılır.",
    ),
  );
  const gemRow = h("div", "key-row");
  const gemInput = h("input", "inp");
  gemInput.id = "voice-gemini-key-input";
  gemInput.type = "password";
  gemInput.autocomplete = "off";
  gemInput.spellcheck = false;
  gemInput.disabled = geminiKeyBusy;
  gemInput.setAttribute("aria-label", "Gemini API anahtarı");
  gemInput.placeholder = gem.keyConfigured
    ? "Yeni anahtar gir (mevcut anahtar gizli)"
    : "AIza…";
  const gemSave = h(
    "button",
    "btn btn-sm",
    geminiKeyBusy ? "Kaydediliyor…" : gem.keyConfigured ? "Değiştir" : "Kaydet",
  );
  gemSave.type = "button";
  gemSave.id = "voice-gemini-key-save";
  gemSave.disabled = geminiKeyBusy;
  const gemClear = h("button", "btn btn-ghost btn-sm", "Sil");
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
    h("span", "field-label", "Gemini Live durumu"),
    h(
      "span",
      "field-help",
      "Anahtar ve izinler burada doğrulanır; gerçek bağlantı mikrofon açıldığında kurulur.",
    ),
  );
  gemStatusRow.append(gemStatusInfo, h("span", "readonly-value", geminiStatus));
  gemGroup.append(gemStatusRow);

  const gemNotes: string[] = [];
  if (gem.error) gemNotes.push(`Gemini hatası: ${gem.error}`);
  if (state.config.privacy.localOnly) {
    gemNotes.push("Yalnızca yerel mod açık; bulut ses ve Gemini Live engellenir (Gizlilik & Veri → Yerel mod).");
  }
  if (!state.config.privacy.shareAudioWithCloud) {
    gemNotes.push("Bulut ses paylaşımı kapalı: Gizlilik & Veri → Paylaşım → 'Bulutla ses paylaş' seçeneğini açın.");
  }
  if (!gem.permitted) {
    gemNotes.push("Google/Gemini sağlayıcı izni yok: Gizlilik & Veri → Sağlayıcı izinleri → google anahtarını açın.");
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
      "Gemini Live seçildiğinde mikrofon sesi canlı akış olarak Google'a gider. Ekran kareleri bu izinden ayrıdır ve yalnızca 'Bulutla kare paylaş' da açıksa paylaşılır; sağlayıcı izni olmadan hiçbir bulut isteği yapılmaz.",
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
    whisperGroup.dataset.groupTitle = "YEREL WHISPER (STT)";
    whisperGroup.append(h("div", "settings-group-title", "YEREL WHISPER (STT)"));
    const field = h("div", "field field-wide");
    const info = h("div", "field-info");
    info.append(
      h("span", "field-label", "Yerel Whisper motoru ve modeli"),
      h(
        "span",
        "field-help",
        `${whisper.engine} · ${whisper.model} · ${whisperStatus}. Motor ve model indirildikten sonra SHA-256 ile doğrulanır; ses yalnızca 127.0.0.1 üzerindeki yerel sunucuya gider.`,
      ),
    );
    const row = h("div", "key-row config-transfer-row");
    const installButton = h(
      "button",
      "btn btn-sm",
      whisperInstallBusy
        ? "Kuruluyor…"
        : whisper.installed
          ? "Yeniden kur / onar"
          : "Yerel Whisper'ı kur",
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
            ? { text: "Yerel Whisper hazır.", tone: "ok" }
            : { text: `Kurulamadı: ${result.message}`, tone: "error" };
          renderSettingsTab(true);
        })
        .catch((error: unknown) => {
          whisperInstallBusy = false;
          voiceNotice = {
            text: error instanceof Error ? error.message : "Yerel Whisper kurulamadı.",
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
          `${whisperProgress.text} · ${mb(whisper.receivedBytes)} / ${mb(whisper.totalBytes)} MB`,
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

  addGroup(panel, "GİRİŞ", [
    fToggle("Sesli komut etkin", "voice.enabled"),
    fToggle("Bas-konuş", "voice.pushToTalk", {
      help: "Bas-konuş kapalıyken her komut uyandırma kelimesiyle başlamalıdır; canlı modda uyandırma sonrası takip penceresi açılır.",
    }),
    fText("Skyfall'ı ekrana getir kısayolu", "voice.hotkey", {
      help: "Varsayılan Ctrl+Shift+Space. Skyfall'ı ekrana geri getirir, mikrofonu açmaz. Esc ekrandan gizler.",
    }),
    fText("Uyandırma kelimesi", "voice.wakeWord", { level: "advanced" }),
    fSelect(
      "Konuşma tanıma",
      "voice.stt",
      [
        { value: "local_whisper", label: "Yerel Whisper (whisper.cpp)" },
        { value: "provider", label: "Sağlayıcı (bulut) — bağlı değil" },
        { value: "off", label: "Kapalı" },
      ],
      {
        level: "advanced",
        help: "Yerel Whisper sesi bu bilgisayarda yazar; motor ve model ilk canlı oturumda otomatik indirilir. Ses buluta gönderilmez.",
      },
    ),
  ]);

  addGroup(
    panel,
    "WHISPER MOTORU",
    [
      fSelect(
        "Yerel Whisper modeli",
        "voice.localWhisperModel",
        [{ value: "base", label: "Base · çok dilli · ~60 MB" }],
        {
          help: "Yerel STT modeli; ilk canlı oturumda otomatik indirilir ve SHA-256 ile doğrulanır.",
        },
      ),
      fSelect(
        "Konuşma dili",
        "voice.language",
        [
          { value: "auto", label: "Otomatik algıla" },
          { value: "tr", label: "Türkçe" },
          { value: "en", label: "English" },
        ],
        { help: "Whisper için dil ipucu; otomatik algılama çok dillidir." },
      ),
      fNumber("Whisper iş parçacığı", "voice.whisperThreads", {
        min: 1,
        max: 32,
        step: 1,
        help: "Yerel çıkarım için CPU iş parçacığı sayısı.",
      }),
    ],
    { level: "advanced" },
  );

  addGroup(
    panel,
    "ZAMANLAMA VE MİKROFON",
    [
      fNumber("Sessizlik eşiği", "voice.silenceMs", {
        min: 300,
        max: 3000,
        step: 50,
        unit: "ms",
        help: "Konuşma bittikten sonra komutun tamamlanması için beklenen sessizlik süresi.",
      }),
      fNumber("En kısa konuşma", "voice.minSpeechMs", {
        min: 100,
        max: 1500,
        step: 50,
        unit: "ms",
        help: "Bundan kısa ses parçaları yok sayılır.",
      }),
      fNumber("En uzun komut", "voice.maxUtteranceMs", {
        min: 2000,
        max: 30000,
        step: 500,
        unit: "ms",
        help: "Tek komutun azami süresi; dolunca kesilip gönderilir.",
      }),
      fNumber("Takip penceresi", "voice.followUpMs", {
        min: 0,
        max: 120000,
        step: 1000,
        unit: "ms",
        help: "Uyandırma kelimesinden sonra ek komutların uyandırma kelimesi aranmadan kabul edildiği süre.",
      }),
    ],
    { level: "advanced" },
  );

  addGroup(panel, "ÇIKIŞ", [
    fToggle("Yanıtları otomatik seslendir", "voice.speakReplies", {
      help: "Açıkken Skyfall her görev yanıtını ve 'say' mesajını otomatik olarak sesli okur.",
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
      { help: "Her dilde doğal ses: dil otomatik algılanır (Türkçe, İngilizce, Almanca, Arapça, Rusça, Çince ve 60+ dil). İnternet veya yerel model yoksa otomatik olarak Windows OneCore / SAPI sesine düşer." },
    ),
    fText("Seslendirme sesi (isteğe bağlı)", "voice.ttsVoice", {
      level: "advanced",
      placeholder: "Otomatik (dile göre seçilir)",
      help: "Boş bırakılırsa metnin diline göre en iyi neural/Windows sesi otomatik seçilir. Örn. tr_TR-dfki-medium veya Microsoft Tolga.",
    }),
    fNumber("Konuşma hızı", "voice.ttsRate", {
      level: "advanced",
      min: -10,
      max: 10,
      step: 1,
      help: "-10 en yavaş, +10 en hızlı; 0 normal hızdır.",
    }),
    fNumber("Ses düzeyi", "voice.ttsVolume", {
      level: "advanced",
      min: 0,
      max: 100,
      step: 5,
      unit: "%",
      help: "Seslendirme çıkış yüzdesi.",
    }),
  ]);

  {
    const pickerGroup = h("section", "settings-group");
    pickerGroup.dataset.groupTitle = "SES SEÇİCİ";
    pickerGroup.append(h("div", "settings-group-title", "SES SEÇİCİ"));
    const field = h("div", "field field-wide");
    const info = h("div", "field-info");
    info.append(
      h("span", "field-label", "Çok dilli Neural & Windows sesleri"),
      h("span", "field-help", "Boş bırakırsanız her cümle kendi dilinde otomatik okunur. İstediğiniz sesi seçebilir veya tek tıkla deneyebilirsiniz."),
    );
    const row = h("div", "key-row config-transfer-row");
    const loadButton = h(
      "button",
      "btn btn-sm",
      ttsVoicesBusy ? "Getiriliyor…" : ttsVoices ? "Yenile" : "Sesleri listele",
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
          voiceNotice = { text: "Kurulu sesler alınamadı.", tone: "error" };
          renderSettingsTab(true);
        });
    });
    const testSpeakButton = h("button", "btn btn-primary btn-sm", t(activeLang(), "tts.test_button"));
    testSpeakButton.type = "button";
    testSpeakButton.id = "voice-test-speak";
    testSpeakButton.disabled = !voice.enabled || voice.tts.mode === "off";
    testSpeakButton.addEventListener("click", () => {
      testSpeakButton.disabled = true;
      testSpeakButton.textContent = "Konuşuyor…";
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
            voiceNotice = { text: "Ses testi tamamlandı.", tone: "ok" };
            renderSettingsTab(true);
          }
        })
        .catch((error: unknown) => {
          testSpeakButton.disabled = !voice.enabled || voice.tts.mode === "off";
          testSpeakButton.textContent = t(activeLang(), "tts.test_button");
          voiceNotice = {
            text: error instanceof Error ? error.message : "Ses testi başarısız.",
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
      const defaultChoice = h("button", "btn btn-sm", "Otomatik (dile göre)");
      defaultChoice.type = "button";
      defaultChoice.setAttribute("aria-pressed", String(!voice.ttsVoice));
      if (!voice.ttsVoice) defaultChoice.classList.add("btn-primary");
      defaultChoice.addEventListener("click", () => {
        voiceNotice = null;
        void savePatch({ voice: { ttsVoice: "" } });
      });
      choices.append(defaultChoice);
      if (ttsVoices.length === 0) {
        choices.append(h("span", "field-help", "Ses bulunamadı."));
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
    "Neural modda 67+ dil desteklenir (Piper ONNX yerelde çalışır, API anahtarı gerekmez). Metnin dili otomatik algılanır; çevrimdışı modda veya yerel model henüz inmediğinde Windows OneCore (örn. Microsoft Tolga) / SAPI sesi anında devreye girer. Ctrl+Shift+Space Skyfall'ı ekrana getirir (mikrofon açmaz); Esc ekrandan gizler.",
  );
}

function buildAgentTab(panel: HTMLElement): void {
  if (!state) return;
  addIntro(panel, "Planlayıcı hızı, tur ve adım limitleri. Mod üstteki mod şeridinden onaylı olarak değiştirilir.");
  const activeLangNow = activeLang();
  const modeGroup = h("section", "settings-group");
  modeGroup.dataset.groupTitle = "MOD";
  modeGroup.append(h("div", "settings-group-title", "MOD"));
  const modeRow = h("div", "field");
  const modeInfoEl = h("div", "field-info");
  modeInfoEl.append(
    h("span", "field-label", "Etkin mod"),
    h("span", "field-help", t(activeLangNow, `mode.${state.config.agent.mode}.desc`)),
  );
  const modeSelect = h("select", "inp inp-select");
  modeSelect.id = "agent-mode-select";
  modeSelect.setAttribute("aria-label", "Etkin mod");
  for (const mode of MODES) {
    const opt = h("option", "", MODE_INFO[mode].label);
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
  addGroup(panel, "OTURUM", [
    fNumber("Planlayıcı sıklığı", "agent.plannerHz", {
      level: "advanced",
      min: 0.1,
      max: 10,
      step: 0.1,
      unit: "Hz",
      help: "Bulut planlayıcı çağrı hızı (tipik 0.5–2 Hz). 60 FPS akıştan bağımsızdır.",
    }),
    fNumber("Azami tur", "agent.maxTurns", {
      min: 0,
      max: 1000,
      step: 1,
      help: "0 = sınırsız. Görev bitene kadar devam eder; bağlam dolunca eski turlar otomatik özetlenir.",
    }),
    fNumber("Görev başına azami adım", "agent.maxStepsPerTask", {
      min: 0,
      max: 5000,
      step: 1,
      help: "0 = sınırsız. Görev bitene kadar devam eder.",
    }),
    fNumber("Adım zaman aşımı", "agent.stepTimeoutMs", {
      level: "advanced",
      min: 1000,
      max: 300000,
      step: 1000,
      unit: "ms",
      help: "Tek sağlayıcı isteği için üst sınır.",
    }),
  ]);
  addGroup(panel, "YEREL REFLEKS", [
    fToggle("Yerel refleks hızlı yolu", "agent.reflexEnabled", {
      help: "Basit doğrudan komutlar (tıkla, yaz, kaydır, aç, kısayol) bulut planlayıcıya gitmeden yerelde çalışır; güvenlik kapısı ve taze hedef doğrulaması aynen uygulanır.",
    }),
  ]);
  addGroup(panel, "DOĞRULAMA", [
    fToggle("Eylem sonrası doğrula", "agent.verifyAfterAction", {
      level: "advanced",
      help: "Her eylemden sonra taze kare ve durum kontrolü (P1 algı hattıyla etkin).",
    }),
    fToggle("Geri alınamaz eylemleri onaylat", "agent.confirmIrreversible", {
      help: "Yıkıcı kısayollar ve izin isteyen eylemler her zaman yerel onay ister.",
    }),
  ]);
  addGroup(panel, "FARE DENETİMİ", [
    fToggle("Fare denetimi", "mouse.enabled", {
      help: "Skyfall tıklama, sürükleme, kaydırma ve tekerlek eylemlerini gerçek Windows fare girişiyle uygular; yerel güvenlik kapısı ve onay kuralları aynen geçerlidir.",
    }),
    fToggle("İnsanlaştırılmış fare (Humanized)", "mouse.humanized", {
      help: "Fare robot gibi ışınlanmaz: insan bileği gibi hafif kavisli, doğal hızlanıp yavaşlayan, tıklamadan önce kısa bekleyen ve yumuşak kaydıran hareketler yapar.",
    }),
    fSelect("Fare hız profili", "mouse.speedProfile", [
      { value: "human", label: "İnsan gibi (Önerilen)" },
      { value: "slow", label: "Sakin / Yavaş (takip etmesi çok kolay)" },
      { value: "fast", label: "Hızlı / Pro (insandan hızlı)" },
    ], {
      help: "Tek seçimle fare hızını ayarlar; milisaniye değerleriyle uğraşmanıza gerek kalmaz.",
    }),
    fToggle("Yumuşak imleç hareketi", "mouse.smoothMove", {
      level: "advanced",
      help: "İmleç hedefe tek sıçramayla değil, kısa yumuşak bir yörüngeyle gider.",
    }),
    fNumber("Hareket süresi", "mouse.moveDurationMs", {
      level: "advanced",
      min: 20,
      max: 3000,
      step: 10,
      unit: "ms",
      help: "Yumuşak imleç hareketinin süresi.",
    }),
    fToggle("Yavaş fare modu", "mouse.slowMode", {
      help: "İmleç hedefe daha yavaş ve sakin gider; tıklamadan önce kısa bir oturma beklemesi eklenir. Kalabalık arayüzlerde hedefi takip etmeyi kolaylaştırır.",
    }),
    fNumber("Yavaşlık çarpanı", "mouse.slowFactor", {
      level: "advanced",
      min: 1,
      max: 10,
      step: 1,
      unit: "x",
      help: "Yavaş fare modu açıkken hareket, tıklama aralığı ve tekerlek beklemesi bu kat kadar uzar (ör. 3x: 180 ms → 540 ms).",
    }),
    fToggle("Bitince imleci eski yerine döndür", "mouse.restoreCursor", {
      level: "advanced",
      help: "Eylem başlamadan önceki imleç konumu hatırlanır ve iş bitince geri yüklenir.",
    }),
    fToggle("Kullanıcı sürüklerse bırak", "mouse.guardUserDrag", {
      level: "advanced",
      help: "Skyfall hareket ederken siz fareyi kullanırsanız denetim size geçer ve otomasyon durur.",
    }),
    fNumber("Devralma mesafesi", "mouse.takeoverDistancePx", {
      level: "advanced",
      min: 20,
      max: 2000,
      step: 10,
      unit: "px",
      help: "Gerçek imleç istenen konumdan bu kadar uzaklaşırsa hareket iptal edilir.",
    }),
    fNumber("Tekerlek beklemesi", "mouse.wheelRestMs", {
      level: "advanced",
      min: 0,
      max: 2000,
      step: 10,
      unit: "ms",
      help: "Tekerlek kaydırmasından sonra arayüzün oturması için beklenen süre.",
    }),
    fToggle("Hassas kaydırma (mikro adım)", "mouse.precisionScroll", {
      help: "Tekerlek kaydırmasını tek seferde büyük sıçrama yerine yüksek çözünürlüklü mikro adımlara böler; dikey ve yatayda tam gerektiği kadar kaydırır.",
    }),
    fNumber("Dikey kaydırma hassasiyeti", "mouse.scrollSensitivity", {
      min: 0.2,
      max: 3,
      step: 0.1,
      unit: "x",
      help: "Yukarı/aşağı tekerlek kaydırma mesafesi çarpanı (1.0x varsayılan; daha az kaydırmak için 0.5x–0.8x yapın).",
    }),
    fNumber("Yatay kaydırma hassasiyeti", "mouse.horizontalScrollSensitivity", {
      min: 0.2,
      max: 3,
      step: 0.1,
      unit: "x",
      help: "Sola/sağa yatay kaydırma mesafesi çarpanı (1.0x varsayılan; tablolar ve yan kaydırma için bağımsız ayarlanır).",
    }),
  ]);
  appendCalibrationControls(panel);
  addGroup(panel, "HAFIZA VE SÜREKLİ OTURUM", [
    fToggle("Sürekli hafıza", "memory.enabled", {
      help: "Aynı oturum siz durdurana kadar açık kalır; öğretilen bilgiler, tercihler ve son sohbet bağlamı sonraki görevlere eklenir. Veriler bu bilgisayarda şifreli saklanır.",
    }),
    fToggle("Oturum geçmişini şifreli sakla", "memory.persistSession", {
      level: "advanced",
      help: "Kapatılırsa sohbet geçmişi ve öğretilenler yalnızca bu oturumun belleğinde tutulur, diske yazılmaz.",
    }),
    fNumber("Bağlama eklenecek son tur", "memory.sessionContextTurns", {
      level: "advanced",
      min: 1,
      max: 20,
      step: 1,
      unit: "tur",
      help: "Her görevde modele bağlam olarak verilecek son sohbet turu sayısı.",
    }),
    fNumber("Azami bilgi sayısı", "memory.maxFacts", {
      level: "advanced",
      min: 4,
      max: 100,
      step: 1,
      help: "Hafızada tutulacak en fazla öğretilmiş bilgi.",
    }),
    fNumber("Azami tercih sayısı", "memory.maxPreferences", {
      level: "advanced",
      min: 4,
      max: 50,
      step: 1,
      help: "Hafızada tutulacak en fazla tercih.",
    }),
    fToggle("Tercihleri otomatik çıkar", "memory.autoExtractPreferences", {
      level: "advanced",
      help: "Görev metninde açıkça belirttiğiniz tercihler (örn. 'kısa yanıt ver') yerel olarak hafızaya eklenir.",
    }),
  ]);
  addNote(
    panel,
    "Hafızayı düzenlemek, silmek veya sıfırlamak için oturum başlığındaki 'Hafıza' düğmesini kullanın. Komutla da öğretebilirsiniz: “hatırla: …”, “unut: …”, “güncelle: eski => yeni”, “yeni oturum”. Gizli bilgiye benzeyen metinler hafızaya kaydedilmez.",
  );
}

function buildSafetyTab(panel: HTMLElement): void {
  addIntro(
    panel,
    "Yerel güvenlik politikası model çıktısından önce uygulanır. Kurallar model tarafından değiştirilemez; şifre alanlarına yazma kilitli olarak engellenir.",
  );
  addGroup(panel, "ACİL DURDURMA", [
    fInfo("Tetikleyici", "Esc ×2 (her uygulamada)"),
    fNumber("Basış sayısı", "safety.killSwitch.presses", {
      level: "advanced",
      min: 1,
      max: 5,
      step: 1,
      help: "Yardımcının tekrar başlatılmasıyla etkinleşir.",
    }),
    fNumber("Zaman penceresi", "safety.killSwitch.windowMs", {
      level: "advanced",
      min: 100,
      max: 3000,
      step: 50,
      unit: "ms",
      help: "Basışlar bu süre içinde yapılmalıdır.",
    }),
    fToggle("Güvenli alanlarda yazmayı engelle", "safety.blockSecureFields", {
      locked: true,
      help: "Kilitli true: şifre alanlarında type/press/hotkey her zaman reddedilir.",
    }),
    fNumber("Onay zaman aşımı", "safety.approvalTimeoutMs", {
      level: "advanced",
      min: 1000,
      max: 600000,
      step: 1000,
      unit: "ms",
      help: "Süre dolunca onay bekleyen eylem reddedilir (varsayılan 60 sn).",
    }),
  ]);

  const ruleFields: FieldDef[] = ACTION_KINDS.map((kind) => ({
    label: kind,
    help: `Yerleşik varsayılan: ${DEFAULT_RULES[kind]}`,
    type: "select" as const,
    level: "expert" as const,
    options: [
      { value: "allow", label: "İzin ver" },
      { value: "ask", label: "Onay iste" },
      { value: "deny", label: "Engelle" },
    ],
    get: () => {
      const override = state ? readPath(state.config, `safety.rules.${kind}`) : undefined;
      return typeof override === "string" ? override : DEFAULT_RULES[kind];
    },
    patch: (value: unknown) => buildPatch(`safety.rules.${kind}`, value),
  }));
  addGroup(panel, "EYLEM KURALLARI", ruleFields, { level: "expert" });
  addNote(panel, "Yıkıcı kısayollar (Alt+F4, Ctrl+Alt+Del vb.) politika 'izin ver' dese bile her zaman onay ister.", "expert");
}

function buildPrivacyTab(panel: HTMLElement): void {
  const lang = activeLang();
  addIntro(panel, t(lang, "privacy.intro"));
  addGroup(panel, "YEREL MOD", [
    fToggle("Yalnızca yerel mod", "privacy.localOnly", {
      help: "Açıkken bulut sağlayıcılara hiçbir istek veya kare gönderilmez. Sağlayıcı izni ve anahtar olsa bile bulut profilleri engellenir; yalnızca loopback (127.0.0.1 / localhost) profilleri çalışır.",
    }),
  ]);
  addGroup(panel, "TELEMETRİ (KİLİTLİ)", [
    fToggle("Telemetri", "privacy.telemetry", {
      locked: true,
      help: "Kilitli false: Skyfall hiçbir kullanım verisi toplamaz veya göndermez.",
    }),
    fToggle("Çökme raporları", "privacy.crashReports", {
      locked: true,
      help: "Kilitli false: çökme raporu hiçbir yere gönderilmez.",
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
  addGroup(panel, "SAĞLAYICI İZİNLERİ", consentFields);

  addGroup(panel, "PAYLAŞIM", [
    fToggle("Bulutla kare paylaş", "privacy.shareFramesWithCloud", {
      help: "Küresel ana anahtar. Kapalıyken hiçbir bulut sağlayıcı kare almaz.",
    }),
    fToggle("Bulutla ses paylaş", "privacy.shareAudioWithCloud", { help: "Varsayılan kapalı." }),
    fToggle("Yazılan metni sakla", "privacy.storeTypedText", {
      level: "advanced",
      help: "Kapalıyken yazılan metin yalnızca uzunluk olarak kaydedilir.",
    }),
    fToggle("Ekran görüntülerini sakla", "privacy.storeScreenshots", {
      level: "advanced",
      help: "Kapalıyken kareler yalnızca RAM halka tamponunda tutulur.",
    }),
  ]);
  addGroup(panel, "GÜNLÜKLER", [
    fSelect("Günlük seviyesi", "privacy.logLevel", [
      { value: "debug", label: "debug" },
      { value: "info", label: "info" },
      { value: "warn", label: "warn" },
      { value: "error", label: "error" },
    ], { level: "advanced" }),
    fNumber("Günlük saklama", "privacy.logRetentionDays", {
      level: "advanced",
      min: 1,
      max: 365,
      step: 1,
      unit: "gün",
    }),
    fNumber("Kare saklama", "privacy.frameRetentionSeconds", {
      level: "expert",
      min: 0,
      max: 3600,
      step: 1,
      unit: "sn",
      help: "0 = kareler yalnızca RAM'de.",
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
  addIntro(panel, "Çıkış kısıtları. Varsayılan olarak yalnızca izin listesindeki host'lara bağlantı açılır.");
  addGroup(panel, "PROXY", [
    fSelect("Proxy modu", "network.proxyMode", [
      { value: "system", label: "Sistem proxy'si" },
      { value: "none", label: "Proxy yok" },
      { value: "manual", label: "Elle" },
    ], { level: "advanced" }),
    fText("Proxy URL", "network.proxyUrl", { level: "advanced", placeholder: "http://127.0.0.1:7890" }),
  ], { level: "advanced" });
  addGroup(panel, "ÇIKIŞ İZİN LİSTESİ", [
    fToggle("Yalnızca izin verilen host'lara çıkış", "network.allowlistOnly", {
      level: "advanced",
      help: "Kapalıyken bile sağlayıcı izni ve yerel politika geçerlidir.",
    }),
    fLines("İzinli host'lar (satır başına bir tane)", "network.allowedHosts", {
      level: "expert",
      help: "Alt alan adları da eşleşir. Yerel sağlayıcılar için 127.0.0.1 ve localhost satırlarını koruyun.",
      placeholder: "opencode.ai\napi.deepseek.com\n127.0.0.1\nlocalhost",
    }),
  ], { level: "advanced" });
}

function buildIntegrationsTab(panel: HTMLElement): void {
  if (!state) return;
  const info = state.integrations;
  addIntro(
    panel,
    "Yerel MCP ve CLI köprüsü kapalı gelir. Açıldığında yalnızca 127.0.0.1 üzerinde dinler; her istek bearer token ister, onay istemleri bu uçlardan yanıtlanamaz; token config.json'a, olaylara veya günlüklere yazılmaz.",
  );
  addGroup(panel, "MCP SUNUCUSU", [
    fToggle("Yerel MCP köprüsü", "integrations.mcp.enabled", {
      level: "advanced",
      help: "Yalnızca 127.0.0.1 üzerinde dinler; varsayılan kapalı.",
    }),
    fNumber("Port", "integrations.mcp.port", { level: "expert", min: 1024, max: 65535, step: 1 }),
    { ...fInfo("Bağlama adresi", "127.0.0.1 (sabit)"), level: "advanced" as const },
  ], { level: "advanced" });
  addGroup(panel, "CLI VE WEBHOOK", [
    fToggle("CLI köprüsü", "integrations.cli.enabled", {
      level: "advanced",
      help: "Yerel komut satırı köprüsü (/v1/status, /v1/run, /v1/cancel); varsayılan kapalı.",
    }),
    fToggle("Giden webhook'lar", "integrations.webhooks.enabled", {
      level: "advanced",
      help: "Varsayılan kapalı.",
    }),
    fLines("Webhook uç noktaları", "integrations.webhooks.endpoints", {
      level: "expert",
      placeholder: "https://…",
      help: "Yalnızca webhook'lar etkinse ve izin listesi uygunsa çağrılır.",
    }),
  ], { level: "advanced" });

  const statusGroup = h("section", "settings-group");
  statusGroup.append(h("div", "settings-group-title", "YEREL KÖPRÜ DURUMU"));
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
  if (info.error) appendInfoRow("Durum", badge("HATA", "danger"));
  else if (info.running) appendInfoRow("Durum", badge("ÇALIŞIYOR", "mint"));
  else if (info.enabled) appendInfoRow("Durum", badge("BAŞLATILIYOR", "amber"));
  else appendInfoRow("Durum", badge("KAPALI", "muted"));
  appendInfoRow("Bağlama", "127.0.0.1 (sabit) · yalnızca loopback");
  appendInfoRow("MCP uç noktası", info.mcpEnabled ? info.mcpUrl : `${info.mcpUrl} (kapalı)`);
  appendInfoRow(
    "CLI adresi",
    info.cliEnabled ? info.cliBaseUrl : `${info.cliBaseUrl} (kapalı)`,
  );
  appendInfoRow(
    "Bearer token",
    !info.tokenAvailable
      ? "henüz oluşturulmadı"
      : info.tokenStored === "vault"
        ? "şifreli kasada (vault.bin)"
        : "yalnızca bu oturumda (kasa yok veya erişilemez)",
  );
  if (info.error) {
    statusGroup.append(h("p", "tab-note cap-note integration-error", `Köprü hatası: ${info.error}`));
  }
  statusGroup.append(
    h(
      "p",
      "tab-note cap-note",
      "Köprüyü açtığınızda 32 rastgele baytlık bearer token üretilir; kasa kullanılabiliyorsa DPAPI ile şifrelenmiş vault.bin içinde saklanır. Token'ı yalnızca güvendiğiniz yerel istemcilere verin.",
    ),
  );
  if (canShowLevel("advanced")) panel.append(statusGroup);

  const tokenGroup = h("section", "settings-group");
  tokenGroup.append(h("div", "settings-group-title", "BEARER TOKEN · İSTEMCİ BAĞLANTISI"));
  const tokenRow = h("div", "field field-wide");
  const tokenInfo = h("div", "field-info");
  tokenInfo.append(
    h("span", "field-label", "Entegrasyon token'ı"),
    h(
      "span",
      "field-help",
      "Token yalnızca buradaki düğmelerle açığa çıkar; sekmeden ayrılınca veya ayarlar kapanınca arayüzden silinir. CLI için SKYFALL_TOKEN ortam değişkenine kopyalayın.",
    ),
  );
  const tokenControls = h("div", "key-row integration-token-row");
  const revealButton = h(
    "button",
    "btn btn-sm",
    integrationTokenReveal ? "Token'ı gizle" : "Token'ı göster",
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
  const copyButton = h("button", "btn btn-sm", "Kopyala");
  copyButton.type = "button";
  copyButton.id = "integration-copy-token";
  copyButton.disabled = !info.tokenAvailable || integrationBusy;
  copyButton.addEventListener("click", () => {
    void copyIntegrationToken();
  });
  const rotateButton = h("button", "btn btn-ghost btn-sm", "Token'ı yenile");
  rotateButton.type = "button";
  rotateButton.id = "integration-rotate-token";
  rotateButton.disabled = !info.enabled || integrationBusy;
  rotateButton.addEventListener("click", () => {
    if (!state?.integrations.enabled || integrationBusy) return;
    openConfirm(
      "Entegrasyon token'ı yenilensin mi?",
      "Mevcut bearer token hemen geçersiz olur; bağlı MCP/CLI istemcilerinin yeni token ile güncellenmesi gerekir. Yeni token yalnızca kasa/oturum belleğinde tutulur ve burada bir kez açığa çıkarılabilir.",
      "Yenile",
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
    tokenOutput.setAttribute("aria-label", "Entegrasyon bearer token");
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
        text: result.errors[0] ?? "Entegrasyon token'ı alınamadı.",
        tone: "error",
      };
      return;
    }
    integrationTokenReveal = result.token;
    applyState(result.state);
  } catch (error) {
    integrationNotice = {
      text: error instanceof Error ? error.message : "Entegrasyon token'ı alınamadı.",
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
          text: result.errors[0] ?? "Entegrasyon token'ı alınamadı.",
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
      ? { text: "Token panoya kopyalandı.", tone: "ok" }
      : { text: "Token panoya kopyalanamadı.", tone: "error" };
  } catch (error) {
    integrationNotice = {
      text: error instanceof Error ? error.message : "Token panoya kopyalanamadı.",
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
        text: result.errors[0] ?? "Entegrasyon token'ı yenilenemedi.",
        tone: "error",
      };
      return;
    }
    integrationTokenReveal = result.token;
    integrationNotice = { text: "Token yenilendi; eski token artık geçersiz.", tone: "ok" };
    applyState(result.state);
  } catch (error) {
    integrationNotice = {
      text: error instanceof Error ? error.message : "Entegrasyon token'ı yenilenemedi.",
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
      text: result.errors[0] ?? "Ayar kaydedilemedi.",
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
        ["RAM", t(lang, "onboarding.stat.frames_label")],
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
        active.baseUrl || (active.transport === "gateway" ? "OpenCode gateway" : t(lang, "onboarding.provider.no_baseurl")),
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

    const discovered = catalogProviderFor(active);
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
      onboardingReadonlyRow(t(lang, "onboarding.safety.mode_label"), MODE_INFO[cfg.agent.mode].label),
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
    onboardingNotice = { text: "Kasa kullanılamıyor; anahtar yalnızca bu oturumda tutuluyor.", tone: "error" };
  } else if (hint) {
    onboardingNotice = {
      text: `API anahtarı DPAPI kasasına kaydedildi.${hint}`,
      tone: "error",
    };
  } else {
    onboardingNotice = { text: "API anahtarı DPAPI kasasına kaydedildi.", tone: "ok" };
  }
  renderOnboarding(true);
  return true;
}

async function clearOnboardingKey(providerId: string): Promise<void> {
  const result = await skyfall.clearApiKey(providerId);
  if (!result.ok) {
    onboardingNotice = {
      text: result.errors[0] ?? "API anahtarı silinemedi.",
      tone: "error",
    };
    renderOnboarding(true);
    return;
  }
  applyState(result.state);
  onboardingNotice = { text: "API anahtarı silindi.", tone: "ok" };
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
  addIntro(panel, "Yerel yakalama ve algı iş parçacığı önceliği. 60 FPS hedefi için 16 ms kare bütçesi korunur.");
  addGroup(panel, "İŞ PARÇACIKLARI", [
    fSelect("Yakalama önceliği", "performance.capturePriority", [
      { value: "normal", label: "Normal" },
      { value: "high", label: "Yüksek" },
    ], { level: "advanced" }),
    fToggle("GPU kullan", "performance.useGpu", {
      level: "advanced",
      help: "DXGI Desktop Duplication donanım yolunu tercih eder.",
    }),
    fNumber("Bütçe uyarı eşiği", "performance.budgetWarningMs", {
      level: "expert",
      min: 1,
      max: 1000,
      step: 1,
      unit: "ms",
      help: "Aşıldığında geliştirici katmanında uyarı üretilir.",
    }),
  ], { level: "advanced" });
}

function buildDeveloperTab(panel: HTMLElement): void {
  addIntro(panel, "Geliştirici ve tanılama seçenekleri. Replay bellek içi halka tamponu kullanır; kareler diske yazılmaz.");
  addGroup(panel, "TANILAMA", [
    fToggle("Geliştirici modu", "developer.devMode", {
      level: "expert",
      help: "Ayrıntılı günlük ve DevTools erişimi (paketlenmiş sürümde sınırlı).",
    }),
    fToggle("Durum katmanı gösterimi", "developer.showOverlay", {
      level: "expert",
      help: "Hedef kutuları ve kare süresi katmanı (P1 algı hattıyla).",
    }),
    fToggle("Halka tampon tekrar oynatma", "developer.replay.enabled", {
      level: "expert",
      help: "Yalnızca RAM'de son kareleri tutar (P1).",
    }),
    fNumber("Azami tekrar süresi", "developer.replay.maxSeconds", {
      level: "expert",
      min: 1,
      max: 300,
      step: 1,
      unit: "sn",
    }),
    fToggle("Açılışta yakalama ölçümü", "developer.benchOnStart", {
      level: "expert",
      help: "Yardımcı açılır açılmaz kısa FPS ölçümü çalıştırır.",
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
      return "Ekrana bakar";
    case "move":
      return "İmleci taşır";
    case "click":
      return "Tıklar";
    case "double_click":
      return "Çift tıklar";
    case "right_click":
      return "Sağ tıklar";
    case "middle_click":
      return "Orta tıklar";
    case "drag":
      return "Sürükler";
    case "stroke":
      return "Serbest çizer";
    case "scroll":
      return "Kaydırır";
    case "type":
      return "Yazar";
    case "press":
      return "Tuşa basar";
    case "hotkey":
      return "Kısayol kullanır";
    case "wait":
      return "Bekler";
    case "focus_window":
      return "Pencereye odaklanır";
    case "window":
      return "Pencereyi yönetir";
    case "launch_app":
      return "Uygulama açar";
    case "open":
      return "Açar";
    case "clipboard_read":
      return "Panoyu okur";
    case "clipboard_write":
      return "Panoya yazar";
    case "invoke":
      return "Öğeye tıklar";
    case "set_value":
      return "Değer yazar";
    case "list_windows":
      return "Pencereleri listeler";
    case "say":
      return "Konuşur";
    case "done":
      return "Görevi bitirir";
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

function paletteBuildItems(): { items: PaletteItem[]; filtering: boolean } {
  const raw = paletteInput.value.trim();
  const current = paletteCurrentCommand().trim();
  const filtering = paletteDirty && raw.toLocaleLowerCase("tr") !== current.toLocaleLowerCase("tr");
  const needle = filtering ? raw.toLocaleLowerCase("tr") : "";
  const matches = (title: string, subtitle: string): boolean =>
    !filtering || `${title} ${subtitle}`.toLocaleLowerCase("tr").includes(needle);

  const runItem: PaletteItem | null = busy
    ? {
        icon: "stop",
        title: "Çalışmayı durdur",
        subtitle: raw || current || "Çalışan görev iptal edilir",
        side: "DURDUR",
        sideTone: "danger",
        run: () => {
          void skyfall.cancel().finally(() => closePalette());
        },
      }
    : raw
      ? {
          icon: "run",
          title: "Görevi çalıştır",
          subtitle: raw.length > 110 ? `${raw.slice(0, 107)}…` : raw,
          ...(state
            ? {
                side: MODE_INFO[state.config.agent.mode].label.toLocaleUpperCase("tr"),
                sideTone: "info" as const,
              }
            : {}),
          run: () => runPaletteCommand(raw),
        }
      : null;

  const actions: PaletteItem[] = [
    {
      icon: "settings",
      title: "Ayarları aç",
      subtitle: "Sağlayıcı, model, güvenlik ve gizlilik panelleri",
      section: "EYLEMLER",
      run: () => {
        closePalette();
        openSettings();
      },
    },
    {
      icon: "globe",
      title: "Sağlayıcı ve model seç",
      subtitle: "OpenCode kataloğu · görüntü ve metin/OCR modelleri",
      section: "EYLEMLER",
      run: () => {
        closePalette();
        openSettings("provider");
      },
    },
    {
      icon: "status",
      title: "Durum panosunu aç",
      subtitle: "Sağlayıcı, yakalama, güvenlik ve ses özeti",
      section: "EYLEMLER",
      run: () => {
        closePalette();
        openStatusSheet();
      },
    },
    {
      icon: "mic",
      title: state?.voice.listening ? "Mikrofonu durdur" : "Sesli komut başlat",
      subtitle: "Push-to-talk ve ses girişi",
      section: "EYLEMLER",
      run: () => {
        closePalette();
        micButton.click();
      },
    },
  ];
  if (state && !state.killSwitch.armed) {
    actions.push({
      icon: "shield",
      title: "Acil durdurmayı yeniden kur",
      subtitle: `Esc ×${state.config.safety.killSwitch.presses} kemerini tekrar etkinleştir`,
      section: "EYLEMLER",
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
      title: `Mod: ${MODE_INFO[mode].label}`,
      subtitle: MODE_INFO[mode].desc,
      section: "MODLAR",
      run: () => {
        closePalette();
        requestMode(mode);
      },
    };
    if (active) {
      item.side = "ETKİN";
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
          title: `Thinking: ${reasoningLabel(activeLang(), effort)}`,
          subtitle: `${activeProvPalette.name} · ${activeProvPalette.model}`,
          section: "THINKING",
          run: () => {
            closePalette();
            void saveReasoningEffort(activeProvPalette.id, effort);
          },
        };
        if (isCurrent) {
          item.side = "ETKİN";
          item.sideTone = "info";
        }
        return item;
      })
    : [];

  const recent: PaletteItem[] = paletteActions.map((action) => ({
    icon: action.icon,
    title: action.title,
    subtitle: action.detail || "—",
    section: "SON ADIMLAR",
  }));

  const items: PaletteItem[] = [];
  if (busy && runItem) items.push(runItem);
  else if (!filtering && runItem) items.push(runItem);

  for (const item of [...actions, ...modeItems, ...reasoningItems, ...recent]) {
    if (matches(item.title, item.subtitle)) items.push(item);
  }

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
        filtering
          ? "Eşleşen komut yok. Yazdığın metni görev olarak çalıştırmak için listedeki “Görevi çalıştır” satırını seç."
          : "Henüz komut yok. Yukarıdaki alana bir görev yaz veya listeden bir eylem seç.",
      ),
    );
  }

  const canRun = busy || paletteInput.value.trim().length > 0;
  paletteRunButton.replaceChildren(svgIcon(busy ? "stop" : "run"));
  paletteRunButton.classList.toggle("is-stop", busy);
  paletteRunButton.disabled = !canRun;
  paletteRunButton.title = busy ? "Çalışmayı durdur" : "Komutu çalıştır";
  paletteRunButton.setAttribute("aria-label", busy ? "Çalışmayı durdur" : "Komutu çalıştır");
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
    pinButton.title = alwaysOnTop ? "Her zaman üstte: açık" : "Her zaman üstte";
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
            result.state.config.general.floatingPanel
              ? "Yüzen panel açık."
              : "Yüzen panel gizlendi.",
            "ok",
          );
        } else {
          setSaveStatus(result.errors[0] ?? "Panel durumu kaydedilemedi.", "error");
        }
      })
      .catch((error: unknown) => {
        setSaveStatus(
          error instanceof Error ? error.message : "Panel durumu değiştirilemedi.",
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
            appendActivity("warn", "Mikrofon değiştirilemedi.", `${result.code}: ${result.message}`);
          }
        })
        .catch((error: unknown) => {
          appendActivity(
            "warn",
            "Mikrofon değiştirilemedi.",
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
          appendActivity("warn", "Sesli komut başlatılamadı.", `${result.code}: ${result.message}`);
        }
      })
      .catch((error: unknown) => {
        appendActivity(
          "warn",
          "Sesli komut başlatılamadı.",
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
  voiceReplyToggle.addEventListener("click", () => {
    if (!state || state.config.voice.tts === "off") return;
    const next = state.config.voice.speakReplies !== true;
    void savePatch({ voice: { speakReplies: next } });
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
          appendActivity("success", "Acil durdurma yeniden kuruldu.", "Esc ×2 tekrar etkin.");
        } else {
          appendActivity("danger", "Yardımcı yeniden kurulamadı.", result.errors.join(" · "));
        }
      })
      .catch((error: unknown) => {
        rearmButton.disabled = false;
        appendActivity(
          "danger",
          "Yardımcı yeniden kurulamadı.",
          error instanceof Error ? error.message : String(error),
        );
      });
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
  skyfall.onState((next) => applyState(next));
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
  await skyfall.uiReady();
}

void init().catch((error: unknown) => {
  console.error("Skyfall arayüzü başlatılamadı:", error);
  appendActivity("danger", "Arayüz başlatılamadı.", error instanceof Error ? error.message : String(error));
});
