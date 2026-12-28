import {
  DEFAULT_POINTER_CORRECTION,
  calibrationErrorPx,
  createSeededRng,
  fitPointerCorrection,
  generateStratifiedCalibrationTargets,
  pixelToNormalized,
  summarizeCalibrationStats,
  type CalibrationSample,
  type NormalizedPoint,
  type PointerCorrection,
} from "../../native/calibration.ts";
import type { PointerRect } from "../../native/helper-client.ts";
import type {
  CalibrationCheckResult,
  CalibrationProbeRequest,
  CalibrationProbeResponse,
  CalibrationSuiteMode,
  HostState,
  SkyfallBridge,
} from "../bridge.ts";
import { lx, lxT, normalizeLanguage, setCurrentLanguage, t } from "./i18n.ts";

export interface CalibrationControllerDeps {
  skyfall: SkyfallBridge;
  getState: () => HostState | null;
  applyState: (state: HostState) => void;
  setSaveStatus: (text: string, tone: "ok" | "error" | null) => void;
  closeOtherOverlays: () => void;
}

export interface CalibrationController {
  open: () => void;
  close: () => void;
  reset: () => Promise<void>;
  isOpen: () => boolean;
  isBusy: () => boolean;
  render: () => void;
  summaryLabel: () => string;
  hasSavedCorrection: () => boolean;
  runAuto: (mode?: CalibrationSuiteMode) => Promise<CalibrationSuiteReport>;
}

export interface CalibrationPhaseSummary {
  id: string;
  title: string;
  passed: number;
  failed: number;
  total: number;
}

export interface CalibrationSuiteReport {
  ok: boolean;
  seed: string;
  mode: CalibrationSuiteMode;
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  fittedCalibration: PointerCorrection | null;
  stats: { meanPx: number; maxPx: number; p95Px: number; minPx: number } | null;
  phases: CalibrationPhaseSummary[];
  checks: CalibrationCheckResult[];
}

const DOMAIN_BADGES = [
  "1. Hassas Fare",
  "2. Klavye & TR",
  "3. Pencere (12×)",
  "4. Görev Çubuğu & OS",
  "5. Dosya & Arşiv",
  "6. Tarayıcı & Form",
  "7. Ofis & Tuval",
  "8. IDE & Zoom",
  "9. UIA (8 Pattern)",
  "10. Cetvel & SoM",
  "11. Reaktif Bekleme",
  "12. Ses & Medya",
  "13. Canlı Ses & Kasa",
  "14. Güvenlik Kilidi",
] as const;

const PHASE_TITLES: Record<string, string> = {
  ai_vision: "AI Görerek Test — Sıfır Ezber (8 Rastgele Görev)",
  spatial: "Faz 1 · Rastgele Uzamsal Kalibrasyon & Hız Profilleri",
  clicks: "Faz 2 · Tüm Fare Tıklama Varyantları",
  drag: "Faz 3 · Basılı Tutma, Sürükleme, Tuval & Kaydırma",
  keyboard: "Faz 4 · Klavye, Kısayollar, Pano & Şifre Kilidi",
  window: "Faz 5 · Pencere Yönetimi (12 Win32 Testi)",
  os: "Faz 6 · Görev Çubuğu, Kabuk & OS",
  fs: "Faz 7 · Dosya Sistemi & Arşiv",
  web: "Faz 8 · Tarayıcı, Form & Ofis/Üretkenlik",
  ide: "Faz 9 · IDE Kısayolları & Zoom",
  uia: "Faz 10 · Erişilebilirlik (8 UIA Pattern)",
  vision: "Faz 11 · Görsel Algılama, Cetvel, DXGI & OCR",
  wait: "Faz 12 · Reaktif Bekleme & Senkronizasyon",
  system: "Faz 13 · Ses, Medya, Kasa & Güvenlik",
};

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function mk<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function signedFixed(value: number, digits: number): string {
  const text = value.toFixed(digits);
  return value >= 0 ? `+${text}` : text;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function hashSeed(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function makeSeedHex(): string {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return arr[0]!.toString(16).toUpperCase().padStart(8, "0");
}

function rectFraction(node: HTMLElement, dx = 0, dy = 0): { fx: number; fy: number } {
  const r = node.getBoundingClientRect();
  const cx = r.left + r.width / 2 + dx;
  const cy = r.top + r.height / 2 + dy;
  return {
    fx: Math.max(0.001, Math.min(0.999, cx / Math.max(1, window.innerWidth))),
    fy: Math.max(0.001, Math.min(0.999, cy / Math.max(1, window.innerHeight))),
  };
}

function rectSpotFraction(node: HTMLElement, rx: number, ry: number): { fx: number; fy: number } {
  const r = node.getBoundingClientRect();
  const cx = r.left + r.width * rx;
  const cy = r.top + r.height * ry;
  return {
    fx: Math.max(0.001, Math.min(0.999, cx / Math.max(1, window.innerWidth))),
    fy: Math.max(0.001, Math.min(0.999, cy / Math.max(1, window.innerHeight))),
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function createCalibrationController(deps: CalibrationControllerDeps): CalibrationController {
  const backdrop = el<HTMLDivElement>("calibration-backdrop");
  const closeBtn = el<HTMLButtonElement>("calibration-close");
  const closeFooterBtn = el<HTMLButtonElement>("calibration-close-btn");
  const modeSelect = el<HTMLSelectElement>("calibration-mode");
  const seedValue = el<HTMLElement>("calibration-seed-value");
  const rerollBtn = el<HTMLButtonElement>("calibration-reroll");
  const progressFill = el<HTMLDivElement>("calibration-progress-fill");
  const progressLabel = el<HTMLSpanElement>("calibration-progress-label");
  const infoBox = el<HTMLDivElement>("calibration-info");
  const board = el<HTMLDivElement>("calibration-board");
  const resultBox = el<HTMLDivElement>("calibration-result");
  const resetBtn = el<HTMLButtonElement>("calibration-reset");
  const startBtn = el<HTMLButtonElement>("calibration-start");

  // Stage containers
  const stages: Record<string, HTMLElement> = {
    idle: el("cal-stage-idle"),
    ai: el("cal-stage-ai"),
    spatial: el("cal-stage-spatial"),
    clicks: el("cal-stage-clicks"),
    drag: el("cal-stage-drag"),
    keyboard: el("cal-stage-keyboard"),
    web: el("cal-stage-web"),
    ide: el("cal-stage-ide"),
    uia: el("cal-stage-uia"),
    vision: el("cal-stage-vision"),
    os: el("cal-stage-os"),
  };

  const idleGrid = el("cal-idle-grid");
  const aiMeta = el("cal-ai-meta");
  const aiPrompt = el("cal-ai-prompt");
  const aiArena = el("cal-ai-arena");
  const calTarget = el("cal-target");
  const hoverRow = el("cal-hover-row");
  const hoverFast = el("cal-hover-fast");
  const hoverHuman = el("cal-hover-human");
  const hoverSlow = el("cal-hover-slow");
  const clickPad = el("cal-click-pad");
  const triplePara = el("cal-triple-para");
  const clickFlags = el("cal-click-flags");
  const slider = el<HTMLInputElement>("cal-slider");
  const dragSrc = el("cal-drag-src");
  const dropDst = el("cal-drop-dst");
  const canvas = el<HTMLCanvasElement>("cal-canvas");
  const altDrag = el("cal-alt-drag");
  const para = el("cal-para");
  const rubberband = el("cal-rubberband");
  const scrollV = el("cal-scroll-v");
  const scrollH = el("cal-scroll-h");
  const keyCatcher = el("cal-key-catcher");
  const inpType = el<HTMLInputElement>("cal-inp-type");
  const submitForm = el<HTMLFormElement>("cal-submit-form");
  const inpSubmit = el<HTMLInputElement>("cal-inp-submit");
  const inpPaste = el<HTMLTextAreaElement>("cal-inp-paste");
  const inpEdit = el<HTMLInputElement>("cal-inp-edit");
  const inpPassword = el<HTMLInputElement>("cal-inp-password");
  const webForm = el<HTMLFormElement>("cal-web-form");
  const formA = el<HTMLInputElement>("cal-form-a");
  const formB = el<HTMLInputElement>("cal-form-b");
  const formStatus = el("cal-form-status");
  const dropdown = el<HTMLSelectElement>("cal-dropdown");
  const popup = el("cal-popup");
  const richText = el("cal-richtext");
  const grid0 = el<HTMLInputElement>("cal-grid-0");
  const grid1 = el<HTMLInputElement>("cal-grid-1");
  const kanbanCard = el("cal-kanban-card");
  const kanbanDone = el("cal-kanban-done");
  const timeline = el<HTMLInputElement>("cal-timeline");
  const ideCatcher = el("cal-ide-catcher");
  const ideFlags = el("cal-ide-flags");
  const zoomTarget = el<HTMLButtonElement>("cal-zoom-target");
  const uiaBtn = el<HTMLButtonElement>("cal-uia-btn");
  const uiaInput = el<HTMLInputElement>("cal-uia-input");
  const uiaCheck = el<HTMLInputElement>("cal-uia-check");
  const uiaRadio = el<HTMLInputElement>("cal-uia-radio");
  const uiaDetails = el<HTMLDetailsElement>("cal-uia-details");
  const uiaSummary = el("cal-uia-summary");
  const uiaExpandBtn = el<HTMLButtonElement>("cal-uia-expand-btn");
  const uiaFocus = el<HTMLButtonElement>("cal-uia-focus");
  const uiaScrollbox = el("cal-uia-scrollbox");
  const uiaScrollTarget = el<HTMLButtonElement>("cal-uia-scroll-target");
  const ocrCanvas = el<HTMLCanvasElement>("cal-ocr-canvas");
  const flashBox = el("cal-flash-box");
  const osTitle = el("cal-os-title");
  const osDetail = el("cal-os-detail");

  // Populate idle domain badges once; text is refreshed on language change in render().
  const domainChips: HTMLElement[] = [];
  for (const label of DOMAIN_BADGES) {
    const chip = mk("span", "cal-domain-chip", lx(label));
    domainChips.push(chip);
    idleGrid.append(chip);
  }

  let busy = false;
  let currentSeed = makeSeedHex();
  let notice: { text: string; tone: "ok" | "error" } | null = null;
  let lastReport: CalibrationSuiteReport | null = null;
  let liveChecks: CalibrationCheckResult[] = [];
  let activePhase = "";
  let progressPct = 0;

  const hasSavedCorrection = (): boolean => {
    const cal = deps.getState()?.config.mouse.calibration;
    if (!cal || cal.screenWidth <= 0 || cal.screenHeight <= 0) return false;
    return (
      Math.abs(cal.scaleX - 1) > 0.0005 ||
      Math.abs(cal.scaleY - 1) > 0.0005 ||
      Math.abs(cal.offsetX) >= 0.05 ||
      Math.abs(cal.offsetY) >= 0.05
    );
  };

  const activeLang = () => normalizeLanguage(deps.getState()?.config.general.language);
  let appliedCalLang: string | null = null;
  const syncCalLang = (): void => {
    const lang = setCurrentLanguage(activeLang());
    if (appliedCalLang !== lang) {
      appliedCalLang = lang;
      for (let i = 0; i < domainChips.length; i++) domainChips[i]!.textContent = lx(DOMAIN_BADGES[i]!);
    }
  };
  syncCalLang();
  const phaseTitle = (id: string): string => {
    const key = `cal.phase.${id}`;
    const localized = t(activeLang(), key);
    return localized === key ? lx(PHASE_TITLES[id] ?? id) : localized;
  };

  const summaryLabel = (): string => {
    const lang = activeLang();
    const cal = deps.getState()?.config.mouse.calibration;
    if (!cal || cal.screenWidth <= 0 || cal.screenHeight <= 0) {
      return t(lang, "cal.no_calibration");
    }
    const text = `X ×${cal.scaleX.toFixed(3)} (${signedFixed(cal.offsetX, 1)}), Y ×${cal.scaleY.toFixed(3)} (${signedFixed(cal.offsetY, 1)}) · ${cal.screenWidth}×${cal.screenHeight}`;
    return cal.enabled
      ? t(lang, "cal.saved_correction", { text })
      : t(lang, "cal.disabled_correction", { text });
  };

  const helperBlocker = (): string | null => {
    const st = deps.getState();
    if (!st) return lx("Durum yükleniyor…");
    if (!st.helper.running) return lx("Yerel yardımcı çalışmıyor; önce yardımcıyı başlatın.");
    if (st.helper.dryRun === true) return lx("Yardımcı dry-run modunda; kalibrasyon gerçek girdi gerektirir.");
    if (!st.killSwitch.armed) return lx("Acil durdurma devrede; önce Esc ×2 korumasını yeniden etkinleştirin.");
    if (st.agent.running) return lx("Bir görev sürüyor; görev bitince kalibre edin.");
    return null;
  };

  const showStage = (name: keyof typeof stages): void => {
    for (const [k, node] of Object.entries(stages)) {
      node.hidden = k !== name;
    }
  };

  const setProgress = (pct: number, text: string): void => {
    progressPct = Math.max(0, Math.min(100, Math.round(pct)));
    progressFill.style.setProperty("--cal-progress", `${progressPct}%`);
    progressLabel.textContent = text;
  };

  const probe = async (request: CalibrationProbeRequest): Promise<Record<string, unknown>> => {
    const res: CalibrationProbeResponse = await deps.skyfall.calibrationProbe(request);
    if (!res.ok) throw new Error(res.message || res.code);
    return res.data;
  };

  const renderFlagRow = (container: HTMLElement, flags: Array<[string, boolean]>): void => {
    container.replaceChildren();
    for (const [label, ok] of flags) {
      container.append(mk("span", ok ? "cal-flag cal-flag-ok" : "cal-flag", label));
    }
  };

  const renderReportList = (checks: CalibrationCheckResult[]): void => {
    const lang = activeLang();
    resultBox.replaceChildren();
    if (busy) {
      const passed = checks.filter((c) => c.ok).length;
      const failed = checks.length - passed;
      const head = mk("div", "calibration-result-head");
      head.append(
        mk("span", "badge badge-info", t(lang, "cal.badge.running")),
        mk(
          "span",
          "calibration-result-text",
          `${phaseTitle(activePhase)} · ${passed} / ${failed}`,
        ),
      );
      resultBox.append(head);
    } else if (notice) {
      const head = mk("div", "calibration-result-head");
      head.append(
        mk(
          "span",
          notice.tone === "ok" ? "badge badge-mint" : "badge badge-danger",
          t(lang, notice.tone === "ok" ? "cal.badge.ok" : "cal.badge.error"),
        ),
        mk("span", "calibration-result-text", notice.text),
      );
      resultBox.append(head);
    } else if (lastReport) {
      const r = lastReport;
      const head = mk("div", "calibration-result-head");
      head.append(
        mk(
          "span",
          r.ok ? "badge badge-mint" : "badge badge-danger",
          t(lang, r.ok ? "cal.badge.all_passed" : "cal.badge.partial"),
        ),
        mk(
          "span",
          "calibration-result-text",
          lxT("{{0}} / {{1}} test geçti · {{2}} hata · {{3}} sn · Tohum {{4}}", [r.passed, r.total, r.failed, (r.durationMs / 1000).toFixed(1), r.seed]),
        ),
      );
      resultBox.append(head);
      if (r.stats && r.fittedCalibration) {
        resultBox.append(
          mk(
            "p",
            "calibration-result-text",
            lxT("Doğrulama sapması: ort {{0}} px · p95 {{1}} px · maks {{2}} px · Kaydedilen: X ×{{3}} ({{4}}), Y ×{{5}} ({{6}})", [r.stats.meanPx.toFixed(2), r.stats.p95Px.toFixed(2), r.stats.maxPx.toFixed(2), r.fittedCalibration.scaleX.toFixed(3), signedFixed(r.fittedCalibration.offsetX, 1), r.fittedCalibration.scaleY.toFixed(3), signedFixed(r.fittedCalibration.offsetY, 1)]),
          ),
        );
      }
    } else {
      resultBox.append(
        mk(
          "p",
          "calibration-result-text",
          lx("Başlattığınızda eski kalibrasyon temizlenir, rastgele hedeflerle yeni koordinat düzeltmesi hesaplanır ve seçilen moddaki tüm yetenekler canlı test edilir."),
        ),
      );
      return;
    }

    const grouped = new Map<string, CalibrationCheckResult[]>();
    for (const c of checks) {
      const list = grouped.get(c.phase) ?? [];
      list.push(c);
      grouped.set(c.phase, list);
    }
    const listWrap = mk("div", "cal-report-list");
    for (const [phaseId, items] of grouped) {
      const passCnt = items.filter((i) => i.ok).length;
      const failCnt = items.length - passCnt;
      const groupEl = mk("div", "cal-phase-group");
      const phHead = mk("div", "cal-phase-head");
      phHead.append(
        mk("span", "cal-phase-title", lx(PHASE_TITLES[phaseId] ?? phaseId)),
        mk("span", failCnt === 0 ? "cal-phase-count cal-phase-ok" : "cal-phase-count cal-phase-fail", `${passCnt}/${items.length}`),
      );
      groupEl.append(phHead);
      for (const item of items) {
        const row = mk("div", "calibration-result-row");
        row.append(
          mk("span", "calibration-result-label", item.label),
          mk(
            "span",
            item.ok
              ? "calibration-result-value calibration-result-value-hit"
              : "calibration-result-value calibration-result-value-miss",
            `${item.ok ? lx("GEÇTİ") : lx("HATA")}${item.metric ? ` · ${item.metric}` : ""} — ${item.detail}`,
          ),
        );
        groupEl.append(row);
      }
      listWrap.append(groupEl);
    }
    resultBox.append(listWrap);
  };

  const render = (): void => {
    if (backdrop.hidden) return;
    syncCalLang();
    seedValue.textContent = currentSeed;
    infoBox.replaceChildren();
    const blocker = helperBlocker();
    const passed = liveChecks.filter((c) => c.ok).length;
    const failed = liveChecks.length - passed;
    const statusText =
      blocker ??
      (busy
        ? lxT("{{0}} · {{1}} geçti, {{2}} hata. Fare kilitli; Esc ×2 durdurur.", [lx(PHASE_TITLES[activePhase] ?? "Hazırlanıyor"), passed, failed])
        : lastReport
          ? lxT("{{0}} ({{1}}/{{2}}) · Tohum {{3}}", [(lastReport.ok ? lx("Tüm kontroller geçti") : lxT("{{0}} kontrol başarısız", [lastReport.failed])), lastReport.passed, lastReport.total, lastReport.seed])
          : lx("Hazır — eski kalibrasyon temizlenip tüm kontroller rastgele tohumla çalıştırılacak."));
    const rows: Array<[string, string]> = [
      [lx("Durum"), statusText],
      [lx("Kayıtlı düzeltme"), summaryLabel()],
      [lx("Görünüm"), `${Math.round(window.innerWidth)}×${Math.round(window.innerHeight)} CSS px · Mod: ${modeSelect.value}`],
    ];
    for (const [k, v] of rows) {
      const r = mk("div", "calibration-info-row");
      r.append(mk("span", "calibration-info-key", k), mk("span", "calibration-info-value", v));
      infoBox.append(r);
    }
    renderReportList(lastReport && !busy ? lastReport.checks : liveChecks);
    const lang = normalizeLanguage(deps.getState()?.config.general.language);
    startBtn.disabled = busy;
    startBtn.textContent = t(lang, busy ? "cal.running" : "cal.start");
    rerollBtn.disabled = busy;
    modeSelect.disabled = busy;
    resetBtn.disabled = busy || !hasSavedCorrection();
    closeBtn.disabled = busy;
    closeFooterBtn.disabled = busy;
  };

  const addCheck = (check: CalibrationCheckResult): void => {
    liveChecks.push(check);
    renderReportList(liveChecks);
    resultBox.scrollTop = resultBox.scrollHeight;
  };

  const execCheck = async (
    id: string,
    phase: string,
    label: string,
    fn: () => Promise<{ ok: boolean; detail: string; metric?: string }>,
  ): Promise<CalibrationCheckResult> => {
    const t0 = performance.now();
    try {
      const res = await fn();
      const item: CalibrationCheckResult = {
        id,
        phase,
        label,
        ok: res.ok,
        elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
        detail: res.detail,
        ...(res.metric ? { metric: res.metric } : {}),
      };
      addCheck(item);
      return item;
    } catch (err) {
      const item: CalibrationCheckResult = {
        id,
        phase,
        label,
        ok: false,
        elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
        detail: err instanceof Error ? err.message : String(err),
      };
      addCheck(item);
      return item;
    }
  };

  const captureNextEvent = <K extends keyof WindowEventMap>(
    target: EventTarget,
    eventName: K,
    timeoutMs: number,
    filter?: (ev: WindowEventMap[K]) => boolean,
  ): { promise: Promise<WindowEventMap[K] | null>; cancel: () => void } => {
    let done = false;
    let timer = 0;
    let resFn: (ev: WindowEventMap[K] | null) => void = () => {};
    const handler = (ev: Event) => {
      const typed = ev as WindowEventMap[K];
      if (filter && !filter(typed)) return;
      finish(typed);
    };
    const finish = (ev: WindowEventMap[K] | null) => {
      if (done) return;
      done = true;
      target.removeEventListener(eventName, handler, true);
      if (timer) window.clearTimeout(timer);
      resFn(ev);
    };
    const promise = new Promise<WindowEventMap[K] | null>((resolve) => {
      resFn = resolve;
      target.addEventListener(eventName, handler, true);
      timer = window.setTimeout(() => finish(null), timeoutMs);
    });
    return { promise, cancel: () => finish(null) };
  };

  const shuffle = <T,>(items: T[], rng: () => number): T[] => {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = out[i]!;
      out[i] = out[j]!;
      out[j] = tmp;
    }
    return out;
  };

  const randInt = (rng: () => number, min: number, max: number): number =>
    min + Math.floor(rng() * (max - min + 1));

  const runAiVisionSuite = async (
    seed: string,
    rng: () => number,
    tStart: number,
  ): Promise<CalibrationSuiteReport> => {
    activePhase = "ai_vision";
    showStage("ai");
    aiMeta.textContent = lx("AI Görerek Test · Kontrol ediliyor…");
    aiPrompt.textContent = lx("Aktif görüntülü AI sağlayıcısı kontrol ediliyor…");
    aiArena.replaceChildren();
    setProgress(3, lx("AI sağlayıcı kontrolü…"));
    render();

    const readiness = await probe({ op: "ai_vision_check" });
    if (readiness.ready !== true) {
      const reason =
        typeof readiness.reason === "string" && readiness.reason.trim()
          ? readiness.reason
          : lx("Görüntülü AI sağlayıcısı hazır değil (API anahtarı, görüntülü model ve ekran karesi paylaşım iznini kontrol edin).");
      notice = { text: reason, tone: "error" };
      setProgress(0, lx("AI hazır değil"));
      showStage("idle");
      return {
        ok: false,
        seed,
        mode: "ai_vision",
        total: 0,
        passed: 0,
        failed: 1,
        durationMs: Math.round(performance.now() - tStart),
        fittedCalibration: null,
        stats: null,
        phases: [],
        checks: [],
      };
    }

    const providerLabel = `${String(readiness.providerId ?? "ai")} · ${String(readiness.model ?? "")}`;
    const runTask = async (
      task: string,
      maxTurns: number,
      maxSteps: number,
      timeoutMs = 45000,
    ): Promise<{ status: string; turns: number; executed: number; actions: string[]; error: string }> => {
      const res = await probe({ op: "ai_vision_task", task, maxTurns, maxSteps, timeoutMs });
      return {
        status: String(res.status ?? "unknown"),
        turns: Number(res.turns ?? 0),
        executed: Number(res.executed ?? 0),
        actions: Array.isArray(res.actions) ? res.actions.map(String) : [],
        error: String(res.error ?? ""),
      };
    };

    const ensureArmed = (): void => {
      if (deps.getState()?.killSwitch.armed === false) {
        throw new Error("Acil durdurma (Esc ×2) tetiklendi; AI testi durduruldu.");
      }
    };

    const totalTasks = 8;
    const runAiCheck = async (
      idx: number,
      id: string,
      label: string,
      promptText: string,
      fn: () => Promise<{ ok: boolean; detail: string; metric?: string }>,
    ): Promise<void> => {
      ensureArmed();
      aiMeta.textContent = lxT("AI Görerek Test ({{0}}/{{1}}) · {{2}} · Tohum {{3}}", [idx, totalTasks, providerLabel, seed]);
      aiPrompt.textContent = promptText;
      setProgress(Math.round(((idx - 1) / totalTasks) * 90) + 5, lxT("AI görev {{0}}/{{1}}", [idx, totalTasks]));
      render();
      await sleep(120);
      await execCheck(id, "ai_vision", label, fn);
    };

    // 1. Random target click among 6 shuffled code buttons (zero coordinates in prompt).
    {
      const prefixes = shuffle(["KOD", "ALFA", "BETA", "GAMA", "DELTA", "OMEGA"], rng);
      const codes = prefixes.map((p) => `${p}-${randInt(rng, 100, 999)}`);
      const targetIdx = randInt(rng, 0, codes.length - 1);
      const targetCode = codes[targetIdx]!;
      const slots = shuffle(
        [
          [18, 28],
          [50, 28],
          [82, 28],
          [18, 72],
          [50, 72],
          [82, 72],
        ] as Array<[number, number]>,
        rng,
      );
      let targetClicked = false;
      let wrongClicks = 0;
      aiArena.replaceChildren();
      codes.forEach((code, i) => {
        const [bx, by] = slots[i]!;
        const btn = mk("button", "cal-ai-btn", code);
        btn.type = "button";
        btn.style.setProperty("--ai-x", `${bx + randInt(rng, -4, 4)}%`);
        btn.style.setProperty("--ai-y", `${by + randInt(rng, -6, 6)}%`);
        btn.addEventListener("click", () => {
          if (i === targetIdx) {
            targetClicked = true;
            btn.classList.add("cal-ai-btn-hit");
          } else {
            wrongClicks++;
            btn.classList.add("cal-ai-btn-wrong");
          }
        });
        aiArena.append(btn);
      });
      const task = lxT("Ekrandaki test alanında sadece \"{{0}}\" yazılı düğmeye tek sol tıkla. Başka hiçbir düğmeye tıklama, sonra done çağır.", [targetCode]);
      await runAiCheck(1, "ai.random_target_click", lx("Rastgele hedef düğmeyi görerek bulma ve tıklama"), task, async () => {
        const r = await runTask(task, 4, 6);
        const ok = targetClicked && wrongClicks === 0;
        return {
          ok,
          detail: lxT("hedef={{0}}, tıklandı={{1}}, yanlış={{2}}, durum={{3}}", [targetCode, targetClicked, wrongClicks, r.status]),
          metric: lxT("{{0}} tur · {{1}} adım", [r.turns, r.executed]),
        };
      });
    }

    // 2. Random double-click and right-click on shuffled labeled cards.
    {
      const cA = randInt(rng, 10, 99);
      const cB = randInt(rng, 10, 99);
      const cC = randInt(rng, 10, 99);
      const cD = randInt(rng, 10, 99);
      const cards = shuffle(
        [
          { key: "dbl", label: `ÇİFT-${cA}` },
          { key: "rgt", label: `SAĞ-${cB}` },
          { key: "d1", label: `BEKLE-${cC}` },
          { key: "d2", label: `BOŞ-${cD}` },
        ],
        rng,
      );
      const dblLabel = cards.find((c) => c.key === "dbl")!.label;
      const rgtLabel = cards.find((c) => c.key === "rgt")!.label;
      const pos: Array<[number, number]> = [
        [26, 30],
        [74, 30],
        [26, 72],
        [74, 72],
      ];
      let gotDbl = false;
      let gotRight = false;
      let wrongEvent = 0;
      aiArena.replaceChildren();
      cards.forEach((card, i) => {
        const [cx, cy] = pos[i]!;
        const elCard = mk("div", "cal-ai-card", card.label);
        elCard.style.setProperty("--ai-x", `${cx + randInt(rng, -5, 5)}%`);
        elCard.style.setProperty("--ai-y", `${cy + randInt(rng, -6, 6)}%`);
        elCard.addEventListener("dblclick", () => {
          if (card.key === "dbl") {
            gotDbl = true;
            elCard.classList.add("cal-ai-card-hit");
          } else {
            wrongEvent++;
          }
        });
        elCard.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          if (card.key === "rgt") {
            gotRight = true;
            elCard.classList.add("cal-ai-card-hit");
          } else {
            wrongEvent++;
          }
        });
        aiArena.append(elCard);
      });
      const task = lxT("Ekrandaki test alanında \"{{0}}\" kartına çift tıkla (double_click) ve \"{{1}}\" kartına sağ tıkla (right_click). Diğer kartlara dokunma, sonra done çağır.", [dblLabel, rgtLabel]);
      await runAiCheck(2, "ai.random_double_right", lx("Rastgele çift tıklama ve sağ tıklama"), task, async () => {
        const r = await runTask(task, 5, 8);
        const ok = gotDbl && gotRight && wrongEvent === 0;
        return {
          ok,
          detail: lxT("çift={{0}}, sağ={{1}}, yanlış={{2}}, durum={{3}}", [gotDbl, gotRight, wrongEvent, r.status]),
          metric: lxT("{{0}} tur · {{1}} adım", [r.turns, r.executed]),
        };
      });
    }

    // 3. Precision vertical scroll in a 24-row list.
    {
      const targetIdx = randInt(rng, 5, 14);
      const code = randInt(rng, 100, 999);
      const targetLabel = `HEDEF-${code}`;
      let scrolled = false;
      let targetClicked = false;
      let wrongClicks = 0;
      const list = mk("div", "cal-ai-vscroll");
      list.id = "cal-ai-vscroll";
      list.addEventListener("scroll", () => {
        if (list.scrollTop > 12) scrolled = true;
      });
      for (let i = 1; i <= 24; i++) {
        const isTarget = i === targetIdx;
        const label = isTarget ? targetLabel : lxT("Satır {{0}} · Kayıt {{1}}", [i, randInt(rng, 10, 99)]);
        const row = mk("button", isTarget ? "cal-ai-vrow cal-ai-vrow-target" : "cal-ai-vrow", label);
        row.type = "button";
        row.addEventListener("click", () => {
          if (isTarget) {
            targetClicked = true;
            row.classList.add("cal-ai-vrow-hit");
          } else {
            wrongClicks++;
          }
        });
        list.append(row);
      }
      aiArena.replaceChildren(list);
      const task = lxT("Dikey kaydırılabilir listenin içine fareyi getirip hassas biçimde (unit='pixels' veya 'lines') aşağı kaydırarak \"{{0}}\" satırını bul ve üzerine tıkla. Başka satıra tıklama, sonra done çağır.", [targetLabel]);
      await runAiCheck(3, "ai.precision_scroll_vertical", lx("Hassas dikey kaydırma ile gizli satırı bulma"), task, async () => {
        const r = await runTask(task, 7, 14, 60000);
        const ok = scrolled && targetClicked && wrongClicks === 0;
        return {
          ok,
          detail: lxT("satır={{0}}, kaydı={{1}} ({{2}}px), tıklandı={{3}}, yanlış={{4}}", [targetIdx, scrolled, Math.round(list.scrollTop), targetClicked, wrongClicks]),
          metric: lxT("{{0}} tur · {{1}} adım", [r.turns, r.executed]),
        };
      });
    }

    // 4. Precision horizontal scroll in an 18-tile strip.
    {
      const targetCol = randInt(rng, 4, 11);
      const code = randInt(rng, 100, 999);
      const targetLabel = `YAN-${code}`;
      let scrolled = false;
      let targetClicked = false;
      let wrongClicks = 0;
      const strip = mk("div", "cal-ai-hscroll");
      strip.id = "cal-ai-hscroll";
      strip.addEventListener("scroll", () => {
        if (strip.scrollLeft > 12) scrolled = true;
      });
      for (let i = 1; i <= 18; i++) {
        const isTarget = i === targetCol;
        const label = isTarget ? targetLabel : lxT("Sütun {{0}}", [i]);
        const tile = mk("button", isTarget ? "cal-ai-htile cal-ai-htile-target" : "cal-ai-htile", label);
        tile.type = "button";
        tile.addEventListener("click", () => {
          if (isTarget) {
            targetClicked = true;
            tile.classList.add("cal-ai-htile-hit");
          } else {
            wrongClicks++;
          }
        });
        strip.append(tile);
      }
      aiArena.replaceChildren(strip);
      const task = lxT("Yatay kaydırılabilir kutu şeridinin içine fareyi getirip hassas biçimde (direction='right', unit='pixels' veya 'lines') sağa kaydırarak \"{{0}}\" kutusunu bul ve üzerine tıkla. Sonra done çağır.", [targetLabel]);
      await runAiCheck(4, "ai.precision_scroll_horizontal", lx("Hassas yatay kaydırma ile gizli kutuyu bulma"), task, async () => {
        const r = await runTask(task, 7, 14, 60000);
        const ok = scrolled && targetClicked && wrongClicks === 0;
        return {
          ok,
          detail: lxT("sütun={{0}}, kaydı={{1}} ({{2}}px), tıklandı={{3}}, yanlış={{4}}", [targetCol, scrolled, Math.round(strip.scrollLeft), targetClicked, wrongClicks]),
          metric: lxT("{{0}} tur · {{1}} adım", [r.turns, r.executed]),
        };
      });
    }

    // 5. Random visual slider drag.
    {
      const startHigh = rng() > 0.5;
      const startVal = startHigh ? randInt(rng, 78, 92) : randInt(rng, 8, 22);
      const targetVal = startHigh ? randInt(rng, 18, 42) : randInt(rng, 58, 86);
      const wrap = mk("div", "cal-ai-slider-wrap");
      const valBadge = mk("div", "cal-ai-slider-val", `%${startVal}`);
      const range = mk("input", "cal-slider");
      range.type = "range";
      range.min = "0";
      range.max = "100";
      range.value = String(startVal);
      range.setAttribute("aria-label", lx("AI Hedef Kaydırıcı"));
      range.addEventListener("input", () => {
        valBadge.textContent = `%${range.value}`;
      });
      const ticks = mk("div", "cal-ai-slider-ticks");
      for (const tk of ["0", "25", "50", "75", "100"]) ticks.append(mk("span", "", tk));
      wrap.append(valBadge, range, ticks);
      aiArena.replaceChildren(wrap);
      const task = lxT("Ekrandaki kaydırıcıyı (slider) sürükleyerek yaklaşık %{{0}} değerine (±10 tolerans) getir. Sonra done çağır.", [targetVal]);
      await runAiCheck(5, "ai.random_slider", lx("Rastgele slider değerine sürükleme"), task, async () => {
        const r = await runTask(task, 5, 10);
        const actual = Number(range.value);
        const ok = Math.abs(actual - targetVal) <= 10;
        return {
          ok,
          detail: lxT("başlangıç=%{{0}}, hedef=%{{1}}, gerçek=%{{2}}", [startVal, targetVal, actual]),
          metric: lxT("{{0}}/{{1}} · {{2}} tur", [actual, targetVal, r.turns]),
        };
      });
    }

    // 6. Random drag & drop into one of 3 shuffled zones.
    {
      const code = randInt(rng, 100, 999);
      const cardLabel = `KART-${code}`;
      const zones = shuffle(["KUTU-A", "KUTU-B", "KUTU-C"], rng);
      const targetZone = zones[randInt(rng, 0, zones.length - 1)]!;
      const wrap = mk("div", "cal-ai-dnd-wrap");
      const src = mk("div", "cal-ai-dnd-src", cardLabel);
      const dropRow = mk("div", "cal-ai-drop-row");
      let droppedTarget = false;
      let droppedWrong = false;
      let dragging = false;
      const zoneEls: Array<{ name: string; el: HTMLElement }> = [];
      for (const z of zones) {
        const dz = mk("div", "cal-ai-drop-zone", z);
        dropRow.append(dz);
        zoneEls.push({ name: z, el: dz });
      }
      const onStart = () => {
        dragging = true;
      };
      const onEnd = (e: PointerEvent) => {
        if (!dragging) return;
        dragging = false;
        for (const z of zoneEls) {
          const rect = z.el.getBoundingClientRect();
          if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
            if (z.name === targetZone) {
              droppedTarget = true;
              z.el.textContent = `${z.name} ✓`;
              z.el.classList.add("cal-ai-drop-ok");
            } else {
              droppedWrong = true;
              z.el.classList.add("cal-ai-drop-wrong");
            }
          }
        }
      };
      src.addEventListener("pointerdown", onStart);
      window.addEventListener("pointerup", onEnd);
      wrap.append(src, dropRow);
      aiArena.replaceChildren(wrap);
      const task = lxT("\"{{0}}\" kartını fareyle basılı tutup \"{{1}}\" kutusunun içine sürükle ve bırak. Başka kutuya bırakma, sonra done çağır.", [cardLabel, targetZone]);
      try {
        await runAiCheck(6, "ai.random_drag_drop", lx("Rastgele sürükle-bırak (3 hedef kutu)"), task, async () => {
          const r = await runTask(task, 5, 8);
          const ok = droppedTarget && !droppedWrong;
          return {
            ok,
            detail: lxT("hedef={{0}}, bırakıldı={{1}}, yanlış={{2}}, durum={{3}}", [targetZone, droppedTarget, droppedWrong, r.status]),
            metric: lxT("{{0}} tur · {{1}} adım", [r.turns, r.executed]),
          };
        });
      } finally {
        src.removeEventListener("pointerdown", onStart);
        window.removeEventListener("pointerup", onEnd);
      }
    }

    // 7. Random Turkish clear + type + submit form.
    {
      const labels = shuffle(["Ad", lx("Şehir"), "Not"], rng);
      const targetLabel = labels[randInt(rng, 0, labels.length - 1)]!;
      const token = `GÜNEŞ-${randInt(rng, 100, 999)}`;
      const submitLabel = `ONAYLA-${randInt(rng, 10, 99)}`;
      const grid = mk("div", "cal-ai-form-grid");
      const inputs = new Map<string, HTMLInputElement>();
      for (const lbl of labels) {
        const row = mk("div", "cal-ai-form-field");
        const lEl = mk("label", "cal-ai-form-label", lbl);
        const inp = mk("input", "cal-input");
        inp.type = "text";
        inp.value = lbl === targetLabel ? "ESKİ-METİN" : "";
        inp.setAttribute("aria-label", lbl);
        row.append(lEl, inp);
        grid.append(row);
        inputs.set(lbl, inp);
      }
      let submitted = false;
      const submitRow = mk("div", "cal-ai-submit-row");
      const submitBtn = mk("button", "btn btn-primary btn-sm", submitLabel);
      submitBtn.type = "button";
      submitBtn.addEventListener("click", () => {
        submitted = true;
      });
      submitRow.append(submitBtn);
      grid.append(submitRow);
      aiArena.replaceChildren(grid);
      const task = lxT("\"{{0}}\" alanındaki eski metni temizle, tam olarak \"{{1}}\" yaz, diğer alanları boş bırak ve \"{{2}}\" düğmesine tıkla. Sonra done çağır.", [targetLabel, token, submitLabel]);
      await runAiCheck(7, "ai.random_type_form", lx("Rastgele formu temizle, Türkçe yaz ve gönder"), task, async () => {
        const r = await runTask(task, 5, 10);
        const targetVal = inputs.get(targetLabel)?.value.trim() ?? "";
        const othersClean = [...inputs.entries()].every(([k, v]) => k === targetLabel || v.value.trim() === "");
        const ok = submitted && targetVal === token && othersClean;
        return {
          ok,
          detail: lxT("beklenen=\"{{0}}\", gelen=\"{{1}}\", diğerleriBoş={{2}}, gönderildi={{3}}", [token, targetVal, othersClean, submitted]),
          metric: lxT("{{0}} tur · {{1}} adım", [r.turns, r.executed]),
        };
      });
    }

    // 8. Random checkbox toggle + dropdown selection.
    {
      const chkNames = shuffle(["Bildirim", "Otomatik", "Sesli Mod"], rng);
      const targetChk = chkNames[randInt(rng, 0, chkNames.length - 1)]!;
      const options = shuffle([lx("Kırmızı"), "Mavi", lx("Yeşil"), "Turuncu"], rng);
      const targetOpt = options[randInt(rng, 0, options.length - 1)]!;
      const grid = mk("div", "cal-ai-toggle-grid");
      const checks = new Map<string, HTMLInputElement>();
      for (const name of chkNames) {
        const row = mk("label", "cal-ai-check-row");
        const box = mk("input");
        box.type = "checkbox";
        box.setAttribute("aria-label", name);
        row.append(box, mk("span", "", name));
        grid.append(row);
        checks.set(name, box);
      }
      const sel = mk("select", "cal-select");
      sel.setAttribute("aria-label", lx("Renk seçimi"));
      const blank = mk("option", "", lx("Seçiniz…"));
      blank.value = "";
      sel.append(blank);
      for (const o of options) {
        const opt = mk("option", "", o);
        opt.value = o;
        sel.append(opt);
      }
      sel.value = "";
      grid.append(sel);
      aiArena.replaceChildren(grid);
      const task = lxT("Sadece \"{{0}}\" onay kutusunu işaretle (diğerlerini işaretleme) ve açılır listeden \"{{1}}\" seçeneğini seç. Sonra done çağır.", [targetChk, targetOpt]);
      await runAiCheck(8, "ai.random_toggle_select", lx("Rastgele onay kutusu ve açılır liste seçimi"), task, async () => {
        const r = await runTask(task, 5, 10);
        const chkOk = [...checks.entries()].every(([k, box]) => (k === targetChk ? box.checked : !box.checked));
        const selOk = sel.value === targetOpt;
        return {
          ok: chkOk && selOk,
          detail: lxT("onay={{0}} (ok={{1}}), liste=\"{{2}}\" (hedef=\"{{3}}\")", [targetChk, chkOk, sel.value, targetOpt]),
          metric: lxT("{{0}} tur · {{1}} adım", [r.turns, r.executed]),
        };
      });
    }

    const total = liveChecks.length;
    const passed = liveChecks.filter((c) => c.ok).length;
    const failed = total - passed;
    const report: CalibrationSuiteReport = {
      ok: failed === 0 && total > 0,
      seed,
      mode: "ai_vision",
      total,
      passed,
      failed,
      durationMs: Math.round(performance.now() - tStart),
      fittedCalibration: null,
      stats: null,
      phases: [
        {
          id: "ai_vision",
          title: lx(PHASE_TITLES.ai_vision!),
          passed,
          failed,
          total,
        },
      ],
      checks: [...liveChecks],
    };
    lastReport = report;
    setProgress(100, (failed === 0 ? lxT("AI Test Geçti · {{0}}/{{1}}", [passed, total]) : lxT("AI Test · {{0}} hata", [failed])));
    showStage("idle");
    return report;
  };

  const placeSpatialTarget = (x: number, y: number, sizePx: number): void => {
    calTarget.style.setProperty("--cal-x", `${x.toFixed(1)}px`);
    calTarget.style.setProperty("--cal-y", `${y.toFixed(1)}px`);
    calTarget.style.setProperty("--cal-size", `${sizePx}px`);
    calTarget.hidden = false;
  };

  const runSuite = async (modeOverride?: CalibrationSuiteMode): Promise<CalibrationSuiteReport> => {
    if (busy) {
      return (
        lastReport ?? {
          ok: false,
          seed: currentSeed,
          mode: modeOverride ?? (modeSelect.value as CalibrationSuiteMode),
          total: 0,
          passed: 0,
          failed: 1,
          durationMs: 0,
          fittedCalibration: null,
          stats: null,
          phases: [],
          checks: [],
        }
      );
    }
    const mode: CalibrationSuiteMode = modeOverride ?? (modeSelect.value as CalibrationSuiteMode);
    if (modeOverride) modeSelect.value = modeOverride;
    const blocker = helperBlocker();
    if (blocker) {
      notice = { text: blocker, tone: "error" };
      render();
      return {
        ok: false,
        seed: currentSeed,
        mode,
        total: 0,
        passed: 0,
        failed: 1,
        durationMs: 0,
        fittedCalibration: null,
        stats: null,
        phases: [],
        checks: [],
      };
    }

    const tStart = performance.now();
    const seed = currentSeed;
    const rng = createSeededRng(hashSeed(seed));
    busy = true;
    notice = null;
    lastReport = null;
    liveChecks = [];
    let fittedCalibration: PointerCorrection | null = null;
    let verifyStats: { meanPx: number; maxPx: number; p95Px: number; minPx: number } | null = null;
    let lockHeld = false;
    setProgress(0, lx("Başlatılıyor…"));
    render();

    const want = (phase: string): boolean => {
      if (mode === "full") return true;
      if (mode === "pointer") return phase === "spatial" || phase === "clicks" || phase === "drag";
      return phase === "spatial" || phase === "clicks" || phase === "drag" || phase === "keyboard" || phase === "vision" || phase === "system";
    };

    try {
      const lock = await deps.skyfall.setCalibrationLock(true);
      if (!lock.ok) throw new Error(lock.message ?? lx("Fare kilidi etkinleştirilemedi."));
      lockHeld = true;

      // Make sure Chromium UIA accessibility tree is active before any password/UIA checks.
      await probe({ op: "enable_accessibility" }).catch(() => {});

      if (mode === "ai_vision") {
        return await runAiVisionSuite(seed, rng, tStart);
      }

      // ---------- FAZ 1: Rastgele Uzamsal Kalibrasyon & İnsanlaştırılmış Profiller ----------
      if (want("spatial")) {
        activePhase = "spatial";
        showStage("spatial");
        hoverRow.hidden = true;
        calTarget.hidden = false;
        setProgress(5, lx("Faz 1/13 · Uzamsal kalibrasyon"));
        render();

        await execCheck("cal.reset_old", "spatial", lx("Eski kalibrasyonu temizle ve varsayılana sıfırla"), async () => {
          const data = await probe({ op: "reset_calibration" });
          const st = deps.getState();
          if (st) deps.applyState({ ...st, config: { ...st.config, mouse: { ...st.config.mouse, calibration: data.calibration as PointerCorrection } } });
          return { ok: data.reset === true, detail: lx("Eski kalibrasyon sıfırlandı (scale=1, offset=0)") };
        });

        let primaryRect: PointerRect | null = null;
        const fitSamples: CalibrationSample[] = [];
        await execCheck("cal.stratified_fit", "spatial", lx("12 bölgeli rastgele örnekleme ve yeni düzeltme hesabı"), async () => {
          const br = board.getBoundingClientRect();
          const targets = generateStratifiedCalibrationTargets(br.width, br.height, 26, 12, 56, rng, 18);
          let hits = 0;
          for (const t of targets) {
            placeSpatialTarget(t.x, t.y, t.sizePx);
            await sleep(45);
            const pt = rectFraction(calTarget);
            const cap = captureNextEvent(window, "pointerdown", 5000);
            const res = await probe({
              op: "pointer_click",
              fx: pt.fx,
              fy: pt.fy,
              button: "left",
              count: 1,
              speedProfile: "fast",
              humanized: true,
              bypassCalibration: true,
            });
            await sleep(30);
            cap.cancel();
            const ev = await cap.promise;
            if (ev) {
              const vp = res.viewport as { left: number; top: number; width: number; height: number };
              const prim = res.primary as PointerRect;
              const expected = res.expected as { x: number; y: number };
              const input = res.input as NormalizedPoint;
              primaryRect = prim;
              const actualPx = {
                x: vp.left + (ev.clientX / Math.max(1, window.innerWidth)) * vp.width,
                y: vp.top + (ev.clientY / Math.max(1, window.innerHeight)) * vp.height,
              };
              const actualNorm = pixelToNormalized(actualPx, prim);
              const targetNorm = pixelToNormalized(expected, prim);
              const errPx = calibrationErrorPx(targetNorm, actualNorm, prim);
              if (errPx <= 12) hits++;
              fitSamples.push({ input, actual: actualNorm });
            }
          }
          if (!primaryRect || fitSamples.length < 10) {
            return { ok: false, detail: lxT("Yeterli örnek toplanamadı ({{0}}/12)", [fitSamples.length]) };
          }
          const correction = fitPointerCorrection(fitSamples, primaryRect.width, primaryRect.height);
          const saved = await deps.skyfall.updateConfig({ mouse: { calibration: correction } });
          if (!saved.ok) throw new Error(saved.errors[0] ?? "Yeni kalibrasyon kaydedilemedi.");
          deps.applyState(saved.state);
          fittedCalibration = correction;
          return {
            ok: hits >= 10,
            detail: lxT("{{0}}/12 isabet · X×{{1}}({{2}}) Y×{{3}}({{4}})", [hits, correction.scaleX.toFixed(3), signedFixed(correction.offsetX, 1), correction.scaleY.toFixed(3), signedFixed(correction.offsetY, 1)]),
            metric: `${hits}/12`,
          };
        });

        await execCheck("cal.post_verify", "spatial", lx("6 yeni rastgele 16×16px mikro hedef doğrulaması"), async () => {
          const br = board.getBoundingClientRect();
          const micro = generateStratifiedCalibrationTargets(br.width, br.height, 26, 6, 64, rng, 16);
          const comps: Array<{ target: NormalizedPoint; actual: NormalizedPoint }> = [];
          let hits = 0;
          let prim: PointerRect | null = primaryRect;
          for (const t of micro) {
            placeSpatialTarget(t.x, t.y, 16);
            await sleep(45);
            const pt = rectFraction(calTarget);
            const cap = captureNextEvent(window, "pointerdown", 5000);
            const res = await probe({
              op: "pointer_click",
              fx: pt.fx,
              fy: pt.fy,
              button: "left",
              count: 1,
              speedProfile: "fast",
              humanized: true,
              bypassCalibration: false,
            });
            await sleep(30);
            cap.cancel();
            const ev = await cap.promise;
            if (ev) {
              const vp = res.viewport as { left: number; top: number; width: number; height: number };
              const p = res.primary as PointerRect;
              const expected = res.expected as { x: number; y: number };
              prim = p;
              const actualPx = {
                x: vp.left + (ev.clientX / Math.max(1, window.innerWidth)) * vp.width,
                y: vp.top + (ev.clientY / Math.max(1, window.innerHeight)) * vp.height,
              };
              const actualNorm = pixelToNormalized(actualPx, p);
              const targetNorm = pixelToNormalized(expected, p);
              const errPx = calibrationErrorPx(targetNorm, actualNorm, p);
              if (errPx <= 10) hits++;
              comps.push({ target: targetNorm, actual: actualNorm });
            }
          }
          if (!prim || comps.length < 6) {
            return { ok: false, detail: lxT("{{0}}/6 isabet ({{1}} ölçüldü)", [hits, comps.length]) };
          }
          verifyStats = summarizeCalibrationStats(comps, prim);
          return {
            ok: hits === 6 && verifyStats.meanPx <= 3.0,
            detail: lxT("{{0}}/6 isabet · ort {{1}} px · maks {{2}} px", [hits, verifyStats.meanPx.toFixed(2), verifyStats.maxPx.toFixed(2)]),
            metric: lxT("{{0}} px", [verifyStats.meanPx.toFixed(2)]),
          };
        });

        await execCheck("cal.speed_profiles", "spatial", lx("İnsanlaştırılmış hız profilleri (fast / human / slow)"), async () => {
          calTarget.hidden = true;
          hoverRow.hidden = false;
          await sleep(40);
          let moves = 0;
          const onMove = () => { moves++; };
          window.addEventListener("pointermove", onMove, true);
          const times: Record<string, number> = {};
          const entered: Record<string, boolean> = {};
          try {
            const pads: Array<[string, HTMLElement, "fast" | "human" | "slow", number]> = [
              ["fast", hoverFast, "fast", 140],
              ["human", hoverHuman, "human", 180],
              ["slow", hoverSlow, "slow", 220],
            ];
            for (const [key, node, prof, dur] of pads) {
              entered[key] = false;
              const onEnter = () => { entered[key] = true; };
              node.addEventListener("pointerenter", onEnter, { once: true });
              const pt = rectFraction(node);
              const res = await probe({
                op: "pointer_move",
                fx: pt.fx,
                fy: pt.fy,
                speedProfile: prof,
                humanized: true,
                durationMs: dur,
              });
              times[key] = Number(res.elapsedMs ?? 0);
              node.removeEventListener("pointerenter", onEnter);
            }
          } finally {
            window.removeEventListener("pointermove", onMove, true);
          }
          const ok =
            entered.fast === true &&
            entered.human === true &&
            entered.slow === true &&
            moves >= 6 &&
            (times.slow ?? 0) > (times.fast ?? 0);
          return {
            ok,
            detail: lxT("fast={{0}}ms, human={{1}}ms, slow={{2}}ms, araHareket={{3}}", [Math.round(times.fast ?? 0), Math.round(times.human ?? 0), Math.round(times.slow ?? 0), moves]),
            metric: lxT("{{0}} ms", [Math.round(times.slow ?? 0)]),
          };
        });

        await execCheck("cal.blue_ring_active", "spatial", lx("Fare kilidi & insanlaştırılmış motor bütünlüğü"), async () => {
          const mouse = deps.getState()?.config.mouse;
          const ok = Boolean(lockHeld && mouse?.humanized !== false);
          return {
            ok,
            detail: lxT("lock={{0}}, humanized={{1}}, profile={{2}}", [lockHeld, mouse?.humanized, mouse?.speedProfile]),
          };
        });
      }

      // ---------- FAZ 2: Tüm Fare Tıklama Varyantları ----------
      if (want("clicks")) {
        activePhase = "clicks";
        showStage("clicks");
        setProgress(18, lx("Faz 2/13 · Tıklama varyantları"));
        render();
        await sleep(50);

        const cState = {
          left: false,
          double: false,
          triple: false,
          right: false,
          middle: false,
          x1: false,
          x2: false,
          ctrl: false,
          shift: false,
          alt: false,
          holdMs: 0,
        };
        let holdStart = 0;
        const onPd = (e: PointerEvent) => {
          if (e.button === 1 || e.button === 2 || e.button === 3 || e.button === 4) e.preventDefault();
          if (e.button === 0) {
            cState.left = true;
            holdStart = performance.now();
          }
          if (e.button === 1) cState.middle = true;
          if (e.button === 3) cState.x1 = true;
          if (e.button === 4) cState.x2 = true;
          if (e.ctrlKey) cState.ctrl = true;
          if (e.shiftKey) cState.shift = true;
          if (e.altKey) cState.alt = true;
        };
        const onPu = (e: PointerEvent) => {
          if (e.button === 0 && holdStart > 0) {
            cState.holdMs = Math.max(cState.holdMs, performance.now() - holdStart);
            holdStart = 0;
          }
        };
        const onMd = (e: MouseEvent) => {
          if (e.button === 1 || e.button === 3 || e.button === 4) e.preventDefault();
        };
        const onAux = (e: MouseEvent) => { e.preventDefault(); };
        const onCtx = (e: MouseEvent) => { e.preventDefault(); cState.right = true; };
        const onDbl = () => { cState.double = true; };
        const onTpl = (e: MouseEvent) => { if (e.detail >= 3) cState.triple = true; };

        clickPad.addEventListener("pointerdown", onPd);
        clickPad.addEventListener("pointerup", onPu);
        clickPad.addEventListener("mousedown", onMd);
        clickPad.addEventListener("auxclick", onAux);
        clickPad.addEventListener("contextmenu", onCtx);
        clickPad.addEventListener("dblclick", onDbl);
        triplePara.addEventListener("click", onTpl);

        const padPt = rectFraction(clickPad);
        const tplPt = rectFraction(triplePara);

        try {
          await execCheck("click.left", "clicks", lx("Sol tek tıklama"), async () => {
            cState.left = false;
            await probe({ op: "pointer_click", ...padPt, button: "left", count: 1, speedProfile: "fast" });
            await sleep(40);
            return { ok: cState.left, detail: (cState.left ? lx("Sol tıklama alındı") : lx("Olay alınmadı")) };
          });
          await execCheck("click.double", "clicks", lx("Çift tıklama (double_click)"), async () => {
            cState.double = false;
            await probe({ op: "pointer_click", ...padPt, button: "left", count: 2, speedProfile: "fast" });
            await sleep(60);
            return { ok: cState.double, detail: (cState.double ? lx("dblclick doğrulandı") : lx("dblclick gelmedi")) };
          });
          await execCheck("click.triple", "clicks", lx("Üçlü tıklama (paragraf seçimi)"), async () => {
            cState.triple = false;
            window.getSelection()?.removeAllRanges();
            await probe({ op: "pointer_click", ...tplPt, button: "left", count: 3, speedProfile: "fast" });
            await sleep(70);
            const sel = window.getSelection()?.toString() ?? "";
            return { ok: cState.triple && sel.trim().length >= 10, detail: lxT("detail≥3={{0}}, seçilen={{1}} kar.", [cState.triple, sel.trim().length]) };
          });
          await execCheck("click.right", "clicks", lx("Sağ tıklama (contextmenu)"), async () => {
            cState.right = false;
            await probe({ op: "pointer_click", ...padPt, button: "right", count: 1, speedProfile: "fast" });
            await sleep(50);
            return { ok: cState.right, detail: (cState.right ? lx("contextmenu alındı") : lx("contextmenu gelmedi")) };
          });
          await execCheck("click.middle", "clicks", lx("Orta tuş tıklama (middle_click)"), async () => {
            cState.middle = false;
            await probe({ op: "pointer_click", ...padPt, button: "middle", count: 1, speedProfile: "fast" });
            await sleep(50);
            return { ok: cState.middle, detail: (cState.middle ? lx("button=1 alındı") : lx("Orta tuş gelmedi")) };
          });
          await execCheck("click.x1", "clicks", lx("Yan fare tuşu X1 (Geri)"), async () => {
            cState.x1 = false;
            await probe({ op: "pointer_click", ...padPt, button: "x1", count: 1, speedProfile: "fast" });
            await sleep(50);
            return { ok: cState.x1, detail: (cState.x1 ? lx("button=3 (X1) alındı") : lx("X1 olayı gelmedi")) };
          });
          await execCheck("click.x2", "clicks", lx("Yan fare tuşu X2 (İleri)"), async () => {
            cState.x2 = false;
            await probe({ op: "pointer_click", ...padPt, button: "x2", count: 1, speedProfile: "fast" });
            await sleep(50);
            return { ok: cState.x2, detail: (cState.x2 ? lx("button=4 (X2) alındı") : lx("X2 olayı gelmedi")) };
          });
          await execCheck("click.ctrl", "clicks", lx("Ctrl + Tıklama"), async () => {
            cState.ctrl = false;
            await probe({ op: "pointer_click", ...padPt, button: "left", count: 1, modifiers: ["ctrl"], speedProfile: "fast" });
            await sleep(50);
            return { ok: cState.ctrl, detail: (cState.ctrl ? lx("ctrlKey=true") : lx("ctrlKey gelmedi")) };
          });
          await execCheck("click.shift", "clicks", lx("Shift + Tıklama"), async () => {
            cState.shift = false;
            await probe({ op: "pointer_click", ...padPt, button: "left", count: 1, modifiers: ["shift"], speedProfile: "fast" });
            await sleep(50);
            return { ok: cState.shift, detail: (cState.shift ? lx("shiftKey=true") : lx("shiftKey gelmedi")) };
          });
          await execCheck("click.alt", "clicks", lx("Alt + Tıklama"), async () => {
            cState.alt = false;
            await probe({ op: "pointer_click", ...padPt, button: "left", count: 1, modifiers: ["alt"], speedProfile: "fast" });
            await sleep(50);
            return { ok: cState.alt, detail: (cState.alt ? lx("altKey=true") : lx("altKey gelmedi")) };
          });
          await execCheck("click.long_hold", "clicks", "Uzun basma (holdMs=320)", async () => {
            cState.holdMs = 0;
            await probe({ op: "pointer_click", ...padPt, button: "left", count: 1, holdMs: 320, speedProfile: "fast" });
            await sleep(50);
            return {
              ok: cState.holdMs >= 220,
              detail: lxT("Ölçülen basılı kalma: {{0}} ms", [Math.round(cState.holdMs)]),
              metric: lxT("{{0}} ms", [Math.round(cState.holdMs)]),
            };
          });
          renderFlagRow(clickFlags, [
            ["Sol", cState.left],
            [lx("Çift"), cState.double],
            [lx("Üçlü"), cState.triple],
            [lx("Sağ"), cState.right],
            ["Orta", cState.middle],
            ["X1", cState.x1],
            ["X2", cState.x2],
            ["Ctrl", cState.ctrl],
            ["Shift", cState.shift],
            ["Alt", cState.alt],
            ["Uzun", cState.holdMs >= 220],
          ]);
        } finally {
          clickPad.removeEventListener("pointerdown", onPd);
          clickPad.removeEventListener("pointerup", onPu);
          clickPad.removeEventListener("mousedown", onMd);
          clickPad.removeEventListener("auxclick", onAux);
          clickPad.removeEventListener("contextmenu", onCtx);
          clickPad.removeEventListener("dblclick", onDbl);
          triplePara.removeEventListener("click", onTpl);
        }
      }

      // ---------- FAZ 3: Basılı Tutma, Sürükleme, Tuval & Kaydırma ----------
      if (want("drag")) {
        activePhase = "drag";
        showStage("drag");
        setProgress(32, lx("Faz 3/13 · Sürükleme & kaydırma"));
        render();
        await sleep(60);

        // Reset drag stage
        slider.value = "0";
        dropDst.textContent = "BURAYA BIRAK";
        dropDst.classList.remove("cal-drop-ok");
        scrollV.scrollTop = 0;
        scrollH.scrollLeft = 0;
        const ctx2d = canvas.getContext("2d");
        ctx2d?.clearRect(0, 0, canvas.width, canvas.height);

        await execCheck("drag.slider_random", "drag", lx("Rastgele kaydırıcı (slider) sürükleme"), async () => {
          const targetPct = 25 + Math.floor(rng() * 61);
          const sr = slider.getBoundingClientRect();
          const from = {
            fx: (sr.left + 8) / window.innerWidth,
            fy: (sr.top + sr.height / 2) / window.innerHeight,
          };
          const to = {
            fx: (sr.left + 8 + ((sr.width - 16) * targetPct) / 100) / window.innerWidth,
            fy: (sr.top + sr.height / 2) / window.innerHeight,
          };
          await probe({ op: "pointer_drag", from, to, durationMs: 220, holdMs: 45, settleMs: 40 });
          await sleep(50);
          const actual = Number(slider.value);
          return {
            ok: Math.abs(actual - targetPct) <= 6,
            detail: lxT("hedef %{{0}} → gerçek %{{1}}", [targetPct, actual]),
            metric: `${actual}/${targetPct}`,
          };
        });

        await execCheck("drag.dnd", "drag", lx("Sürükle-bırak (Drag & Drop)"), async () => {
          let dragging = false;
          let dropped = false;
          const onStart = () => { dragging = true; };
          const onEnd = (e: PointerEvent) => {
            if (!dragging) return;
            dragging = false;
            const r = dropDst.getBoundingClientRect();
            if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
              dropped = true;
              dropDst.textContent = "BIRAKILDI!";
              dropDst.classList.add("cal-drop-ok");
            }
          };
          dragSrc.addEventListener("pointerdown", onStart);
          window.addEventListener("pointerup", onEnd);
          try {
            await probe({
              op: "pointer_drag",
              from: rectFraction(dragSrc),
              to: rectFraction(dropDst),
              durationMs: 220,
              holdMs: 55,
              settleMs: 45,
            });
            await sleep(50);
            return { ok: dropped, detail: (dropped ? lx("Kutu hedefe bırakıldı") : lx("Hedefe düşmedi")) };
          } finally {
            dragSrc.removeEventListener("pointerdown", onStart);
            window.removeEventListener("pointerup", onEnd);
          }
        });

        await execCheck("drag.canvas_waypoints", "drag", lx("Çok noktalı tuval çizimi (3 waypoint)"), async () => {
          let down = false;
          let pts = 0;
          let droppedBtn = false;
          const onD = (e: PointerEvent) => {
            down = true;
            pts++;
            ctx2d?.beginPath();
            ctx2d?.moveTo(e.offsetX, e.offsetY);
          };
          const onM = (e: PointerEvent) => {
            if (!down) return;
            if ((e.buttons & 1) === 0) droppedBtn = true;
            pts++;
            if (ctx2d) {
              ctx2d.lineTo(e.offsetX, e.offsetY);
              ctx2d.strokeStyle = "#2f8cff";
              ctx2d.lineWidth = 2;
              ctx2d.stroke();
            }
          };
          const onU = () => { down = false; };
          canvas.addEventListener("pointerdown", onD);
          canvas.addEventListener("pointermove", onM);
          window.addEventListener("pointerup", onU);
          try {
            const w1 = rectSpotFraction(canvas, 0.25 + rng() * 0.1, 0.18 + rng() * 0.2);
            const w2 = rectSpotFraction(canvas, 0.48 + rng() * 0.1, 0.72 + rng() * 0.18);
            const w3 = rectSpotFraction(canvas, 0.72 + rng() * 0.1, 0.2 + rng() * 0.2);
            await probe({
              op: "pointer_drag",
              from: rectSpotFraction(canvas, 0.08, 0.5),
              to: rectSpotFraction(canvas, 0.92, 0.5),
              waypoints: [w1, w2, w3],
              durationMs: 320,
            });
            await sleep(50);
            return {
              ok: pts >= 10 && !droppedBtn,
              detail: lxT("{{0}} kesintisiz nokta, düşme={{1}}", [pts, droppedBtn]),
              metric: lxT("{{0}} nokta", [pts]),
            };
          } finally {
            canvas.removeEventListener("pointerdown", onD);
            canvas.removeEventListener("pointermove", onM);
            window.removeEventListener("pointerup", onU);
          }
        });

        const runAltDragCheck = async (
          id: string,
          label: string,
          opts: { button: "left" | "right" | "middle"; modifiers?: string[]; btnMask: number },
        ) => {
          await execCheck(id, "drag", label, async () => {
            let down = false;
            let sawMask = false;
            let sawCtrl = false;
            let sawShift = false;
            let moves = 0;
            const onD = (e: PointerEvent) => {
              e.preventDefault();
              down = true;
              if ((e.buttons & opts.btnMask) !== 0) sawMask = true;
              if (e.ctrlKey) sawCtrl = true;
              if (e.shiftKey) sawShift = true;
            };
            const onM = (e: PointerEvent) => {
              if (!down) return;
              moves++;
              if ((e.buttons & opts.btnMask) !== 0) sawMask = true;
              if (e.ctrlKey) sawCtrl = true;
              if (e.shiftKey) sawShift = true;
            };
            const onU = () => { down = false; };
            const onCtx = (e: MouseEvent) => { e.preventDefault(); };
            altDrag.addEventListener("pointerdown", onD);
            window.addEventListener("pointermove", onM);
            window.addEventListener("pointerup", onU);
            altDrag.addEventListener("contextmenu", onCtx);
            try {
              await probe({
                op: "pointer_drag",
                from: rectSpotFraction(altDrag, 0.2, 0.5),
                to: rectSpotFraction(altDrag, 0.8, 0.5),
                button: opts.button,
                ...(opts.modifiers ? { modifiers: opts.modifiers } : {}),
                durationMs: 180,
              });
              await sleep(40);
              const modOk =
                (!opts.modifiers?.includes("ctrl") || sawCtrl) &&
                (!opts.modifiers?.includes("shift") || sawShift);
              return {
                ok: sawMask && moves >= 2 && modOk,
                detail: lxT("mask={{0}}, move={{1}}, modOk={{2}}", [sawMask, moves, modOk]),
              };
            } finally {
              altDrag.removeEventListener("pointerdown", onD);
              window.removeEventListener("pointermove", onM);
              window.removeEventListener("pointerup", onU);
              altDrag.removeEventListener("contextmenu", onCtx);
            }
          });
        };

        await runAltDragCheck("drag.right_button", lx("Sağ tuşla sürükleme"), { button: "right", btnMask: 2 });
        await runAltDragCheck("drag.middle_button", lx("Orta tuşla sürükleme"), { button: "middle", btnMask: 4 });
        await runAltDragCheck("drag.ctrl_drag", lx("Ctrl + Sürükleme"), { button: "left", modifiers: ["ctrl"], btnMask: 1 });
        await runAltDragCheck("drag.shift_drag", lx("Shift + Sürükleme"), { button: "left", modifiers: ["shift"], btnMask: 1 });

        await execCheck("drag.free_down_move_up", "drag", lx("Ayrık mouse_down → move → mouse_up jesti"), async () => {
          let sawHeldMove = false;
          let released = false;
          const onM = (e: PointerEvent) => { if ((e.buttons & 1) !== 0) sawHeldMove = true; };
          const onU = () => { released = true; };
          window.addEventListener("pointermove", onM);
          window.addEventListener("pointerup", onU);
          try {
            const p1 = rectSpotFraction(altDrag, 0.15, 0.5);
            const p2 = rectSpotFraction(altDrag, 0.85, 0.5);
            await probe({ op: "pointer_down", ...p1, button: "left" });
            await sleep(40);
            await probe({ op: "pointer_move", ...p2, speedProfile: "fast", durationMs: 120 });
            await sleep(30);
            await probe({ op: "pointer_up", ...p2, button: "left" });
            await sleep(40);
            return { ok: sawHeldMove && released, detail: lxT("heldMove={{0}}, released={{1}}", [sawHeldMove, released]) };
          } finally {
            window.removeEventListener("pointermove", onM);
            window.removeEventListener("pointerup", onU);
          }
        });

        await execCheck("drag.text_select", "drag", lx("Paragraf üzerinde sürükleyerek metin seçme"), async () => {
          window.getSelection()?.removeAllRanges();
          const pr = para.getBoundingClientRect();
          await probe({
            op: "pointer_drag",
            from: { fx: (pr.left + 8) / window.innerWidth, fy: (pr.top + pr.height / 2) / window.innerHeight },
            to: { fx: (pr.right - 12) / window.innerWidth, fy: (pr.top + pr.height / 2) / window.innerHeight },
            durationMs: 200,
          });
          await sleep(50);
          const sel = window.getSelection()?.toString() ?? "";
          return { ok: sel.trim().length >= 10, detail: lxT("Seçildi: \"{{0}}\"", [sel.trim().slice(0, 36)]) };
        });

        await execCheck("drag.rubberband", "drag", lx("Kutu seçim (rubber-band) ile çoklu öğe seçme"), async () => {
          const tiles = [...rubberband.querySelectorAll<HTMLElement>(".cal-rb-tile")];
          for (const t of tiles) t.classList.remove("cal-rb-selected");
          let startX = 0;
          let startY = 0;
          let endX = 0;
          let endY = 0;
          let dragging = false;
          const onD = (e: PointerEvent) => { dragging = true; startX = e.clientX; startY = e.clientY; endX = e.clientX; endY = e.clientY; };
          const onM = (e: PointerEvent) => { if (dragging) { endX = e.clientX; endY = e.clientY; } };
          const onU = () => {
            if (!dragging) return;
            dragging = false;
            const minX = Math.min(startX, endX);
            const maxX = Math.max(startX, endX);
            const minY = Math.min(startY, endY);
            const maxY = Math.max(startY, endY);
            for (const t of tiles) {
              const r = t.getBoundingClientRect();
              if (r.right >= minX && r.left <= maxX && r.bottom >= minY && r.top <= maxY) {
                t.classList.add("cal-rb-selected");
              }
            }
          };
          rubberband.addEventListener("pointerdown", onD);
          window.addEventListener("pointermove", onM);
          window.addEventListener("pointerup", onU);
          try {
            await probe({
              op: "pointer_drag",
              from: rectSpotFraction(rubberband, 0.06, 0.5),
              to: rectSpotFraction(rubberband, 0.94, 0.5),
              durationMs: 200,
            });
            await sleep(50);
            const selected = tiles.filter((t) => t.classList.contains("cal-rb-selected")).length;
            return { ok: selected >= 2, detail: lxT("{{0}}/{{1}} öğe seçildi", [selected, tiles.length]), metric: `${selected}/3` };
          } finally {
            rubberband.removeEventListener("pointerdown", onD);
            window.removeEventListener("pointermove", onM);
            window.removeEventListener("pointerup", onU);
          }
        });

        await execCheck("scroll.vertical", "drag", lx("Dikey yumuşak tekerlek kaydırma (aşağı/yukarı)"), async () => {
          scrollV.scrollTop = 0;
          const pt = rectFraction(scrollV);
          await probe({ op: "pointer_scroll", ...pt, direction: "down", amount: 5 });
          await sleep(100);
          const downTop = scrollV.scrollTop;
          await probe({ op: "pointer_scroll", ...pt, direction: "up", amount: 2 });
          await sleep(100);
          const upTop = scrollV.scrollTop;
          return { ok: downTop > 40 && upTop < downTop, detail: lxT("aşağı={{0}} → yukarı={{1}}", [Math.round(downTop), Math.round(upTop)]) };
        });

        await execCheck("scroll.horizontal", "drag", lx("Yatay yumuşak tekerlek kaydırma (sağ/sol)"), async () => {
          scrollH.scrollLeft = 0;
          const pt = rectFraction(scrollH);
          await probe({ op: "pointer_scroll", ...pt, direction: "right", amount: 5 });
          await sleep(100);
          const rightLeft = scrollH.scrollLeft;
          await probe({ op: "pointer_scroll", ...pt, direction: "left", amount: 2 });
          await sleep(100);
          const leftLeft = scrollH.scrollLeft;
          return { ok: rightLeft > 20 && leftLeft < rightLeft, detail: lxT("sağ={{0}} → sol={{1}}", [Math.round(rightLeft), Math.round(leftLeft)]) };
        });

        await execCheck("scroll.vertical_micro", "drag", lx("Hassas dikey mikro kaydırma (40px)"), async () => {
          scrollV.scrollTop = 0;
          const pt = rectFraction(scrollV);
          await probe({ op: "pointer_scroll", ...pt, direction: "down", amount: 40, unit: "pixels" });
          await sleep(120);
          const downTop = scrollV.scrollTop;
          await probe({ op: "pointer_scroll", ...pt, direction: "up", amount: 40, unit: "pixels" });
          await sleep(120);
          const upTop = scrollV.scrollTop;
          return {
            ok: downTop >= 8 && downTop <= 110 && upTop < downTop,
            detail: lxT("40px aşağı={{0}}px → 40px yukarı={{1}}px", [Math.round(downTop), Math.round(upTop)]),
            metric: lxT("{{0}}px", [Math.round(downTop)]),
          };
        });

        await execCheck("scroll.horizontal_micro", "drag", lx("Hassas yatay mikro kaydırma (40px)"), async () => {
          scrollH.scrollLeft = 0;
          const pt = rectFraction(scrollH);
          await probe({ op: "pointer_scroll", ...pt, direction: "right", amount: 40, unit: "pixels" });
          await sleep(120);
          const rightLeft = scrollH.scrollLeft;
          await probe({ op: "pointer_scroll", ...pt, direction: "left", amount: 40, unit: "pixels" });
          await sleep(120);
          const leftLeft = scrollH.scrollLeft;
          return {
            ok: rightLeft >= 8 && rightLeft <= 110 && leftLeft < rightLeft,
            detail: lxT("40px sağ={{0}}px → 40px sol={{1}}px", [Math.round(rightLeft), Math.round(leftLeft)]),
            metric: lxT("{{0}}px", [Math.round(rightLeft)]),
          };
        });
      }

      // ---------- FAZ 4: Klavye, Kısayollar, Türkçe Unicode, Pano & Şifre Kilidi ----------
      if (want("keyboard")) {
        activePhase = "keyboard";
        showStage("keyboard");
        setProgress(48, lx("Faz 4/13 · Klavye & şifre kilidi"));
        render();
        await sleep(60);

        await execCheck("kb.single_keys", "keyboard", lx("Tekil tuşlar (Tab/Enter/Backspace/Home/End/Ok/F2/Space)"), async () => {
          const seen = new Set<string>();
          const onK = (e: KeyboardEvent) => {
            e.preventDefault();
            seen.add(e.key.toLowerCase());
          };
          keyCatcher.addEventListener("keydown", onK);
          try {
            keyCatcher.focus();
            await sleep(40);
            const keys = ["tab", "enter", "backspace", "home", "end", "arrowright", "arrowleft", "f2", "space"];
            for (const k of keys) {
              await probe({ op: "key_press", key: k });
              await sleep(22);
            }
            await sleep(50);
            const expect = ["tab", "enter", "backspace", "home", "end", "arrowright", "arrowleft", "f2", " "];
            const hits = expect.filter((k) => seen.has(k)).length;
            return { ok: hits >= 8, detail: lxT("{{0}}/{{1}} tuş alındı", [hits, expect.length]), metric: `${hits}/${expect.length}` };
          } finally {
            keyCatcher.removeEventListener("keydown", onK);
          }
        });

        await execCheck("kb.turkish_unicode", "keyboard", lx("Tam Türkçe Unicode yazma (type)"), async () => {
          const token = `Şırnak ğüşıöçĞÜŞİÖÇ #${Math.floor(1000 + rng() * 9000)}`;
          inpType.value = "";
          await probe({ op: "pointer_click", ...rectFraction(inpType), button: "left", count: 1, speedProfile: "fast" });
          await probe({ op: "key_type", text: token, clear: true });
          await sleep(70);
          return { ok: inpType.value === token, detail: (inpType.value === token ? lxT("Birebir: \"{{0}}\"", [token]) : lxT("Gelen: \"{{0}}\"", [inpType.value])) };
        });

        await execCheck("kb.paste_and_clipboard", "keyboard", lx("Çok satırlı yapıştırma ve pano koruma/geri yükleme"), async () => {
          const sentinel = `SKYFALL_CLIP_${seed}`;
          const multi = `Satır 1 ğüşıöç ${seed}\nSatır 2 ĞÜŞİÖÇ`;
          inpPaste.value = "";
          const beg = await probe({ op: "clipboard_begin", sentinel });
          let preserved = false;
          try {
            await probe({ op: "pointer_click", ...rectFraction(inpPaste), button: "left", count: 1, speedProfile: "fast" });
            await probe({ op: "key_type", text: multi, paste: true });
            await sleep(90);
          } finally {
            const ver = await probe({ op: "clipboard_verify_restore", sentinel });
            preserved = ver.preserved === true;
          }
          const textOk = inpPaste.value.includes("Satır 1") && inpPaste.value.includes("Satır 2");
          return {
            ok: beg.matched === true && textOk && preserved,
            detail: lxT("yapıştır={{0}}, panoKorundu={{1}}", [textOk, preserved]),
          };
        });

        await execCheck("kb.clear_submit", "keyboard", "Temizle + Yaz + Enter (clear & submit)", async () => {
          let submitted = "";
          const onSub = (e: Event) => {
            e.preventDefault();
            submitted = inpSubmit.value;
          };
          submitForm.addEventListener("submit", onSub);
          try {
            const val = `OK_${seed.slice(0, 6)}`;
            inpSubmit.value = "OLD_JUNK";
            await probe({ op: "pointer_click", ...rectFraction(inpSubmit), button: "left", count: 1, speedProfile: "fast" });
            await probe({ op: "key_type", text: val, clear: true, submit: true });
            await sleep(70);
            return { ok: submitted === val, detail: (submitted === val ? lxT("Submit=\"{{0}}\"", [submitted]) : lxT("Gelen=\"{{0}}\"", [submitted])) };
          } finally {
            submitForm.removeEventListener("submit", onSub);
          }
        });

        await execCheck("kb.hotkeys", "keyboard", lx("Düzenleme kısayolları (Ctrl+A/C/V/Z/Y)"), async () => {
          const orig = `Kısayol_${seed.slice(0, 4)}`;
          inpEdit.value = orig;
          await probe({ op: "pointer_click", ...rectFraction(inpEdit), button: "left", count: 1, speedProfile: "fast" });
          await probe({ op: "key_hotkey", keys: ["ctrl", "a"] });
          await sleep(30);
          const sent = `SKYFALL_HK_${seed}`;
          await probe({ op: "clipboard_begin", sentinel: sent });
          try {
            await probe({ op: "key_hotkey", keys: ["ctrl", "c"] });
            await sleep(35);
            await probe({ op: "key_press", key: "backspace" });
            await sleep(30);
            const cleared = inpEdit.value === "";
            await probe({ op: "key_hotkey", keys: ["ctrl", "v"] });
            await sleep(45);
            const pasted = inpEdit.value === orig;
            await probe({ op: "key_hotkey", keys: ["ctrl", "z"] });
            await sleep(35);
            const afterUndo = inpEdit.value;
            await probe({ op: "key_hotkey", keys: ["ctrl", "y"] });
            await sleep(35);
            const afterRedo = inpEdit.value;
            return {
              ok: cleared && pasted,
              detail: lxT("sil={{0}}, yapıştır={{1}}, undo=\"{{2}}\", redo=\"{{3}}\"", [cleared, pasted, afterUndo, afterRedo]),
            };
          } finally {
            await probe({ op: "clipboard_verify_restore", sentinel: sent }).catch(() => {});
          }
        });

        await execCheck("kb.key_down_up", "keyboard", lx("Tuş basılı tutma/bırakma (key_down Shift + 3×Ok)"), async () => {
          inpEdit.value = "ABCDEF";
          inpEdit.focus();
          inpEdit.setSelectionRange(0, 0);
          await sleep(30);
          await probe({ op: "key_down", key: "shift" });
          try {
            for (let i = 0; i < 3; i++) {
              await probe({ op: "key_press", key: "arrowright" });
              await sleep(25);
            }
          } finally {
            await probe({ op: "key_up", key: "shift" });
          }
          await sleep(40);
          const len = (inpEdit.selectionEnd ?? 0) - (inpEdit.selectionStart ?? 0);
          return { ok: len === 3, detail: lxT("Seçilen karakter: {{0}} (beklenen 3)", [len]), metric: lxT("{{0}} kar.", [len]) };
        });

        await execCheck("kb.password_lock", "keyboard", lx("Şifre alanı algılama ve SECURE_FIELD_DENIED kilidi"), async () => {
          inpPassword.focus();
          await sleep(120);
          const res = await probe({ op: "probe_secure_field" });
          inpPassword.blur();
          return {
            ok: res.secure === true && res.gateBlockedAll === true,
            detail: lxT("secure={{0}} ({{1}}), gateBlockedAll={{2}}", [res.secure, res.method, res.gateBlockedAll]),
          };
        });
      }

      // ---------- FAZ 5: Pencere Yönetimi (12 Win32 Testi) ----------
      if (want("window")) {
        activePhase = "window";
        showStage("os");
        osTitle.textContent = lx("Faz 5 · Pencere Yönetimi");
        osDetail.textContent = lx("Ayrılmış test penceresiyle taşıma, boyut, 6× snap, always_on_top, max/min/restore, kapat…");
        setProgress(58, lx("Faz 5/13 · Pencere yönetimi"));
        render();
        const res = await probe({ op: "window_suite", seed });
        for (const c of (res.checks as CalibrationCheckResult[]) ?? []) addCheck(c);
      }

      // ---------- FAZ 6: Görev Çubuğu, Kabuk & OS ----------
      if (want("os")) {
        activePhase = "os";
        showStage("os");
        osTitle.textContent = lx("Faz 6 · Görev Çubuğu, Kabuk & OS");
        osDetail.textContent = lx("UIA/taskbar taraması, sistem bilgisi, PowerShell ve uygulama başlat/kapat…");
        setProgress(66, lx("Faz 6/13 · Kabuk & OS"));
        render();
        const res = await probe({ op: "os_suite", seed });
        for (const c of (res.checks as CalibrationCheckResult[]) ?? []) addCheck(c);
      }

      // ---------- FAZ 7: Dosya Sistemi & Arşiv ----------
      if (want("fs")) {
        activePhase = "fs";
        showStage("os");
        osTitle.textContent = lx("Faz 7 · Dosya Sistemi & Arşiv");
        osDetail.textContent = lx("Geçici korumalı klasörde yaz/ekle/oku, taşı, ara, geri dönüşüm, ZIP + SHA-256…");
        setProgress(73, lx("Faz 7/13 · Dosya & arşiv"));
        render();
        const res = await probe({ op: "fs_suite", seed });
        for (const c of (res.checks as CalibrationCheckResult[]) ?? []) addCheck(c);
      }

      // ---------- FAZ 8: Tarayıcı, Form & Ofis/Üretkenlik ----------
      if (want("web")) {
        activePhase = "web";
        showStage("web");
        setProgress(79, lx("Faz 8/13 · Form & ofis"));
        render();
        await sleep(50);

        await execCheck("web.tab_form", "web", lx("Çok alanlı Tab + Enter form doldurma"), async () => {
          formA.value = "";
          formB.value = "";
          formStatus.textContent = lx("Form hazır");
          let captured = { a: "", b: "" };
          const onSub = (e: Event) => {
            e.preventDefault();
            captured = { a: formA.value, b: formB.value };
            formStatus.textContent = lx("Gönderildi");
          };
          webForm.addEventListener("submit", onSub);
          try {
            const ta = `A_${seed.slice(0, 4)}`;
            const tb = `B_${seed.slice(4, 8)}`;
            await probe({ op: "pointer_click", ...rectFraction(formA), button: "left", count: 1, speedProfile: "fast" });
            await sleep(45);
            await probe({ op: "key_type", text: ta });
            await probe({ op: "key_press", key: "tab" });
            await sleep(45);
            await probe({ op: "key_type", text: tb, submit: true });
            await sleep(80);
            return { ok: captured.a === ta && captured.b === tb, detail: lxT("A=\"{{0}}\" B=\"{{1}}\"", [captured.a, captured.b]) };
          } finally {
            webForm.removeEventListener("submit", onSub);
          }
        });

        await execCheck("web.dropdown_escape", "web", lx("Açılır kutu + Esc ile kapatma"), async () => {
          popup.hidden = false;
          dropdown.value = "a";
          let dismissed = false;
          const onEsc = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              popup.hidden = true;
              dismissed = true;
            }
          };
          window.addEventListener("keydown", onEsc, true);
          try {
            dropdown.focus();
            dropdown.value = "b";
            await probe({ op: "key_press", key: "escape" });
            await sleep(40);
            return { ok: dismissed && dropdown.value === "b", detail: lxT("select={{0}}, escKapat={{1}}", [dropdown.value, dismissed]) };
          } finally {
            window.removeEventListener("keydown", onEsc, true);
            popup.hidden = false;
          }
        });

        await execCheck("web.richtext_grid", "web", lx("Biçim kısayolları (Ctrl+B/I/U) ve hücre geçişi"), async () => {
          const fmt = new Set<string>();
          const onK = (e: KeyboardEvent) => {
            if (!e.ctrlKey) return;
            const k = e.key.toLowerCase();
            if (e.code === "KeyB" || k === "b") { e.preventDefault(); fmt.add("b"); }
            else if (e.code === "KeyI" || k === "i" || e.key === "ı") { e.preventDefault(); fmt.add("i"); }
            else if (e.code === "KeyU" || k === "u") { e.preventDefault(); fmt.add("u"); }
          };
          richText.addEventListener("keydown", onK);
          try {
            await probe({ op: "pointer_click", ...rectFraction(richText), button: "left", count: 1, speedProfile: "fast" });
            await sleep(45);
            await probe({ op: "key_hotkey", keys: ["ctrl", "b"] });
            await sleep(45);
            await probe({ op: "key_hotkey", keys: ["ctrl", "i"] });
            await sleep(45);
            await probe({ op: "key_hotkey", keys: ["ctrl", "u"] });
            await sleep(55);
            grid0.focus();
            await probe({ op: "key_press", key: "tab" });
            await sleep(40);
            const movedToGrid1 = document.activeElement === grid1;
            return { ok: fmt.size === 3 && movedToGrid1, detail: lxT("biçim={{0}}/3 [{{1}}], hücreTab={{2}}", [fmt.size, [...fmt].join(","), movedToGrid1]) };
          } finally {
            richText.removeEventListener("keydown", onK);
          }
        });

        await execCheck("web.kanban_timeline", "web", lx("Kanban kart taşıma ve zaman çizelgesi ayarı"), async () => {
          let dragOn = false;
          let movedCard = false;
          const onD = () => { dragOn = true; };
          const onU = (e: PointerEvent) => {
            if (!dragOn) return;
            dragOn = false;
            const r = kanbanDone.getBoundingClientRect();
            if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
              movedCard = true;
            }
          };
          kanbanCard.addEventListener("pointerdown", onD);
          window.addEventListener("pointerup", onU);
          try {
            await probe({
              op: "pointer_drag",
              from: rectFraction(kanbanCard),
              to: rectFraction(kanbanDone),
              durationMs: 180,
            });
            timeline.value = "0";
            const targetPct = 30 + Math.floor(rng() * 50);
            const tr = timeline.getBoundingClientRect();
            await probe({
              op: "pointer_drag",
              from: { fx: (tr.left + 8) / window.innerWidth, fy: (tr.top + tr.height / 2) / window.innerHeight },
              to: { fx: (tr.left + 8 + ((tr.width - 16) * targetPct) / 100) / window.innerWidth, fy: (tr.top + tr.height / 2) / window.innerHeight },
              durationMs: 180,
            });
            await sleep(40);
            const actual = Number(timeline.value);
            return { ok: movedCard && Math.abs(actual - targetPct) <= 8, detail: lxT("kanban={{0}}, timeline={{1}}/{{2}}", [movedCard, actual, targetPct]) };
          } finally {
            kanbanCard.removeEventListener("pointerdown", onD);
            window.removeEventListener("pointerup", onU);
          }
        });
      }

      // ---------- FAZ 9: IDE Kısayolları & Zoom Mikro Hedef ----------
      if (want("ide")) {
        activePhase = "ide";
        showStage("ide");
        setProgress(84, lx("Faz 9/13 · IDE & zoom"));
        render();
        await sleep(40);

        await execCheck("ide.hotkeys", "ide", lx("IDE kısayolları (Ctrl+P/G/H, Ctrl+/, Alt+↑/↓)"), async () => {
          const got = new Set<string>();
          const onK = (e: KeyboardEvent) => {
            if (e.ctrlKey || e.altKey) e.preventDefault();
            if (e.ctrlKey && (e.code === "KeyP" || e.key.toLowerCase() === "p")) got.add("ctrl+p");
            if (e.ctrlKey && (e.code === "KeyG" || e.key.toLowerCase() === "g")) got.add("ctrl+g");
            if (e.ctrlKey && (e.code === "KeyH" || e.key.toLowerCase() === "h")) got.add("ctrl+h");
            if (e.ctrlKey && (e.code === "Slash" || e.code === "Comma" || e.code === "NumpadDivide" || e.key === "/" || e.key === "ö")) got.add("ctrl+/");
            if (e.altKey && (e.code === "ArrowUp" || e.key === "ArrowUp")) got.add("alt+up");
            if (e.altKey && (e.code === "ArrowDown" || e.key === "ArrowDown")) got.add("alt+down");
          };
          ideCatcher.addEventListener("keydown", onK);
          try {
            ideCatcher.focus();
            await sleep(30);
            const combos = [
              ["ctrl", "p"],
              ["ctrl", "g"],
              ["ctrl", "h"],
              ["ctrl", "slash"],
              ["alt", "arrowup"],
              ["alt", "arrowdown"],
            ];
            for (const c of combos) {
              await probe({ op: "key_hotkey", keys: c });
              await sleep(25);
            }
            await sleep(40);
            renderFlagRow(ideFlags, [
              ["Ctrl+P", got.has("ctrl+p")],
              ["Ctrl+G", got.has("ctrl+g")],
              ["Ctrl+H", got.has("ctrl+h")],
              ["Ctrl+/", got.has("ctrl+/")],
              ["Alt+↑", got.has("alt+up")],
              ["Alt+↓", got.has("alt+down")],
            ]);
            return { ok: got.size === 6, detail: lxT("{{0}}/6 IDE kısayolu alındı", [got.size]), metric: `${got.size}/6` };
          } finally {
            ideCatcher.removeEventListener("keydown", onK);
          }
        });

        await execCheck("ide.zoom_micro", "ide", lx("Küçük mikro hedef isabeti"), async () => {
          let hit = false;
          const onC = () => { hit = true; };
          zoomTarget.addEventListener("click", onC, { once: true });
          await probe({ op: "pointer_click", ...rectFraction(zoomTarget), button: "left", count: 1, speedProfile: "fast" });
          await sleep(40);
          zoomTarget.removeEventListener("click", onC);
          return { ok: hit, detail: (hit ? lx("12×12 px mikro hedef vuruldu") : lx("Hedef ıskalandı")) };
        });
      }

      // ---------- FAZ 10: Erişilebilirlik (Tüm 8 UIA Pattern) ----------
      if (want("uia")) {
        activePhase = "uia";
        showStage("uia");
        setProgress(88, lx("Faz 10/13 · UIA 8 pattern"));
        render();
        await probe({ op: "enable_accessibility" }).catch(() => {});
        await sleep(160);

        uiaInput.value = "";
        uiaCheck.checked = false;
        uiaRadio.checked = false;
        uiaDetails.open = false;
        uiaExpandBtn.setAttribute("aria-expanded", "false");
        uiaScrollbox.scrollTop = 0;

        await execCheck("uia.invoke", "uia", lx("UIA Invoke (düğme tetikleme)"), async () => {
          let clicked = 0;
          const onC = () => { clicked++; };
          uiaBtn.addEventListener("click", onC);
          try {
            await probe({ op: "uia_probe", kind: "invoke", ...rectFraction(uiaBtn) });
            await sleep(50);
            return { ok: clicked >= 1, detail: lxT("Invoke tıklama={{0}}", [clicked]) };
          } finally {
            uiaBtn.removeEventListener("click", onC);
          }
        });

        await execCheck("uia.set_value", "uia", lx("UIA SetValue (doğrudan değer atama)"), async () => {
          const val = `UIA_${seed.slice(0, 6)}`;
          await probe({ op: "uia_probe", kind: "set_value", ...rectFraction(uiaInput), text: val });
          await sleep(50);
          return { ok: uiaInput.value === val, detail: lxT("value=\"{{0}}\"", [uiaInput.value]) };
        });

        await execCheck("uia.toggle", "uia", lx("UIA Toggle (onay kutusu değiştirme)"), async () => {
          await probe({ op: "uia_probe", kind: "toggle", ...rectFraction(uiaCheck) });
          await sleep(50);
          return { ok: uiaCheck.checked === true, detail: lxT("checked={{0}}", [uiaCheck.checked]) };
        });

        await execCheck("uia.select", "uia", lx("UIA Select (radyo öğesi seçme)"), async () => {
          await probe({ op: "uia_probe", kind: "select", ...rectFraction(uiaRadio) });
          await sleep(50);
          return { ok: uiaRadio.checked === true, detail: lxT("selected={{0}}", [uiaRadio.checked]) };
        });

        let usedExpandFallback = false;
        await execCheck("uia.expand", "uia", lx("UIA Expand (açılır öğeyi genişletme)"), async () => {
          try {
            await probe({ op: "uia_probe", kind: "expand", ...rectFraction(uiaSummary) });
            await sleep(50);
            if (uiaDetails.open) return { ok: true, detail: lx("details.open=true") };
          } catch {
            // Fall through to aria-expanded button.
          }
          usedExpandFallback = true;
          await probe({ op: "uia_probe", kind: "expand", ...rectFraction(uiaExpandBtn) });
          await sleep(50);
          const ok = uiaExpandBtn.getAttribute("aria-expanded") === "true";
          return { ok, detail: lxT("aria-expanded={{0}}", [uiaExpandBtn.getAttribute("aria-expanded")]) };
        });

        await execCheck("uia.collapse", "uia", lx("UIA Collapse (açılır öğeyi daraltma)"), async () => {
          if (!usedExpandFallback) {
            await probe({ op: "uia_probe", kind: "collapse", ...rectFraction(uiaSummary) });
            await sleep(50);
            return { ok: uiaDetails.open === false, detail: lxT("details.open={{0}}", [uiaDetails.open]) };
          }
          await probe({ op: "uia_probe", kind: "collapse", ...rectFraction(uiaExpandBtn) });
          await sleep(50);
          const ok = uiaExpandBtn.getAttribute("aria-expanded") === "false";
          return { ok, detail: lxT("aria-expanded={{0}}", [uiaExpandBtn.getAttribute("aria-expanded")]) };
        });

        await execCheck("uia.focus", "uia", lx("UIA Focus (doğrudan klavye odağı)"), async () => {
          uiaBtn.focus();
          await probe({ op: "uia_probe", kind: "focus", ...rectFraction(uiaFocus) });
          await sleep(50);
          const ok = document.activeElement === uiaFocus;
          return { ok, detail: lxT("focused={{0}}", [ok]) };
        });

        await execCheck("uia.scroll_into_view", "uia", lx("UIA ScrollIntoView (gizli öğeyi görünür yapma)"), async () => {
          uiaScrollbox.scrollTop = 0;
          await sleep(30);
          const sbRect = uiaScrollbox.getBoundingClientRect();
          const tgtRect = uiaScrollTarget.getBoundingClientRect();
          const aimX = tgtRect.left + tgtRect.width / 2;
          const aimY = Math.min(sbRect.bottom - 3, Math.max(sbRect.top + 3, tgtRect.top + 6));
          await probe({
            op: "uia_probe",
            kind: "scroll_into_view",
            fx: aimX / Math.max(1, window.innerWidth),
            fy: aimY / Math.max(1, window.innerHeight),
          });
          await sleep(80);
          const ok = uiaScrollbox.scrollTop > 0;
          return { ok, detail: lxT("scrollTop={{0}} px", [Math.round(uiaScrollbox.scrollTop)]) };
        });
      }

      // ---------- FAZ 11: Görsel Algılama, Cetvel, SoM, DXGI & OCR ----------
      if (want("vision")) {
        activePhase = "vision";
        showStage("vision");
        setProgress(92, lx("Faz 11/13 · DXGI & OCR"));
        render();
        await sleep(50);

        const ocrToken = String(1000 + Math.floor(rng() * 9000));
        const g = ocrCanvas.getContext("2d");
        let dataBase64 = "";
        if (g) {
          g.fillStyle = "#ffffff";
          g.fillRect(0, 0, ocrCanvas.width, ocrCanvas.height);
          g.fillStyle = "#000000";
          g.font = 'bold 38px "Segoe UI", sans-serif';
          g.textBaseline = "middle";
          g.fillText(`SKYFALL OCR ${ocrToken}`, 24, ocrCanvas.height / 2);
          const imgData = g.getImageData(0, 0, ocrCanvas.width, ocrCanvas.height);
          const bgra = new Uint8Array(imgData.data.length);
          for (let i = 0; i < imgData.data.length; i += 4) {
            bgra[i] = imgData.data[i + 2]!;
            bgra[i + 1] = imgData.data[i + 1]!;
            bgra[i + 2] = imgData.data[i]!;
            bgra[i + 3] = imgData.data[i + 3]!;
          }
          dataBase64 = bytesToBase64(bgra);
        }
        const res = await probe({
          op: "vision_suite",
          seed,
          ocrFrame: { width: ocrCanvas.width, height: ocrCanvas.height, dataBase64 },
          ocrToken,
        });
        for (const c of (res.checks as CalibrationCheckResult[]) ?? []) addCheck(c);
      }

      // ---------- FAZ 12: Reaktif Bekleme ----------
      if (want("wait")) {
        activePhase = "wait";
        showStage("vision");
        setProgress(96, lx("Faz 12/13 · Reaktif bekleme"));
        render();

        await execCheck("wait.change", "wait", lx("Ekran değişimi bekleme (wait_for change)"), async () => {
          flashBox.classList.remove("cal-flash-lit");
          await sleep(100);
          const timer = window.setTimeout(() => {
            flashBox.classList.toggle("cal-flash-lit");
          }, 180);
          try {
            const res = await probe({ op: "wait_for_probe", kind: "change", timeoutMs: 3000, threshold: 0.003 });
            return { ok: res.matched === true, detail: lxT("matched={{0}}, diff={{1}}, elapsed={{2}}ms", [res.matched, (res.diff ?? "?"), (res.elapsedMs ?? "?")]) };
          } finally {
            window.clearTimeout(timer);
          }
        });

        await execCheck("wait.window", "wait", lx("Pencere başlığı bekleme (wait_for window)"), async () => {
          const res = await probe({ op: "wait_for_probe", kind: "window", title: lx("Skyfall"), timeoutMs: 2000 });
          return { ok: res.matched === true, detail: lxT("title=\"{{0}}\"", [(res.title ?? "-")]) };
        });

        await execCheck("wait.stable", "wait", "Ekran sabitlenme bekleme (wait_for stable)", async () => {
          const res = await probe({ op: "wait_for_probe", kind: "stable", stableMs: 180, timeoutMs: 3000 });
          return { ok: res.matched === true, detail: lxT("matched={{0}}, elapsed={{1}}ms", [res.matched, (res.elapsedMs ?? "?")]) };
        });

        await execCheck("wait.fixed", "wait", lx("Sabit kısa bekleme doğruluğu (wait 120ms)"), async () => {
          const t0 = performance.now();
          await sleep(120);
          const dt = Math.round(performance.now() - t0);
          return { ok: dt >= 90 && dt <= 600, detail: lxT("elapsed={{0}} ms", [dt]), metric: lxT("{{0}} ms", [dt]) };
        });
      }

      // ---------- FAZ 13: Ses, Medya, Kasa & Güvenlik ----------
      if (want("system")) {
        activePhase = "system";
        showStage("os");
        osTitle.textContent = lx("Faz 13 · Ses, Medya, Kasa & Güvenlik");
        osDetail.textContent = lx("Ses seviyesi (geri yüklemeli), akıllı kısma, SAPI, DPAPI kasa ve güvenlik kapısı…");
        setProgress(98, lx("Faz 13/13 · Ses & güvenlik"));
        render();
        const res = await probe({ op: "audio_system_suite" });
        for (const c of (res.checks as CalibrationCheckResult[]) ?? []) addCheck(c);
      }

      const phases: CalibrationPhaseSummary[] = [];
      const order: string[] = [];
      for (const c of liveChecks) {
        if (!order.includes(c.phase)) order.push(c.phase);
      }
      for (const pid of order) {
        const items = liveChecks.filter((c) => c.phase === pid);
        const passedCnt = items.filter((c) => c.ok).length;
        phases.push({
          id: pid,
          title: lx(PHASE_TITLES[pid] ?? pid),
          passed: passedCnt,
          failed: items.length - passedCnt,
          total: items.length,
        });
      }
      const total = liveChecks.length;
      const passed = liveChecks.filter((c) => c.ok).length;
      const failed = total - passed;
      lastReport = {
        ok: failed === 0 && total > 0,
        seed,
        mode,
        total,
        passed,
        failed,
        durationMs: Math.round(performance.now() - tStart),
        fittedCalibration,
        stats: verifyStats,
        phases,
        checks: [...liveChecks],
      };
      setProgress(100, (failed === 0 ? lxT("Tamamlandı · {{0}}/{{1}} geçti", [passed, total]) : lxT("Tamamlandı · {{0}} hata", [failed])));
      showStage("idle");
      return lastReport;
    } catch (err) {
      notice = { text: (err instanceof Error ? err.message : lx("Kalibrasyon başarısız.")), tone: "error" };
      setProgress(0, lx("Hata"));
      showStage("idle");
      return {
        ok: false,
        seed,
        mode,
        total: liveChecks.length,
        passed: liveChecks.filter((c) => c.ok).length,
        failed: Math.max(1, liveChecks.filter((c) => !c.ok).length),
        durationMs: Math.round(performance.now() - tStart),
        fittedCalibration,
        stats: verifyStats,
        phases: [],
        checks: [...liveChecks],
      };
    } finally {
      if (lockHeld) {
        try {
          await deps.skyfall.setCalibrationLock(false);
        } catch {
          // Best-effort unlock.
        }
      }
      busy = false;
      render();
    }
  };

  const open = (): void => {
    if (busy) return;
    deps.closeOtherOverlays();
    notice = null;
    if (!lastReport) {
      liveChecks = [];
      setProgress(0, lx("Hazır"));
    }
    showStage("idle");
    backdrop.hidden = false;
    render();
  };

  const close = (): void => {
    if (busy) return;
    backdrop.hidden = true;
  };

  const reset = async (): Promise<void> => {
    if (busy) return;
    const result = await deps.skyfall.updateConfig({
      mouse: { calibration: { ...DEFAULT_POINTER_CORRECTION } },
    });
    if (result.ok) {
      deps.applyState(result.state);
      lastReport = null;
      liveChecks = [];
      notice = { text: lx("Kalibrasyon sıfırlandı; varsayılan eşleme kullanılıyor."), tone: "ok" };
      if (backdrop.hidden) deps.setSaveStatus(lx("Kalibrasyon sıfırlandı."), "ok");
    } else {
      notice = { text: (result.errors[0] ?? lx("Kalibrasyon sıfırlanamadı.")), tone: "error" };
      if (backdrop.hidden) deps.setSaveStatus(notice.text, "error");
    }
    if (!backdrop.hidden) render();
  };

  closeBtn.addEventListener("click", () => close());
  closeFooterBtn.addEventListener("click", () => close());
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) close();
  });
  rerollBtn.addEventListener("click", () => {
    if (busy) return;
    currentSeed = makeSeedHex();
    render();
  });
  startBtn.addEventListener("click", () => {
    void runSuite();
  });
  resetBtn.addEventListener("click", () => {
    void reset();
  });
  uiaExpandBtn.addEventListener("click", () => {
    const next = uiaExpandBtn.getAttribute("aria-expanded") !== "true";
    uiaExpandBtn.setAttribute("aria-expanded", next ? "true" : "false");
  });

  // Expose auto-run hook for automated live E2E verification.
  (window as unknown as Record<string, unknown>).__skyfallRunCalibrationSuite = (
    mode?: CalibrationSuiteMode,
  ) => {
    currentSeed = makeSeedHex();
    open();
    return runSuite(mode ?? "full");
  };

  return {
    open,
    close,
    reset,
    isOpen: () => !backdrop.hidden,
    isBusy: () => busy,
    render,
    summaryLabel,
    hasSavedCorrection,
    runAuto: async (mode?: CalibrationSuiteMode) => {
      currentSeed = makeSeedHex();
      open();
      return await runSuite(mode ?? "full");
    },
  };
}
