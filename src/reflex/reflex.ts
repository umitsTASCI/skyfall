import type { Target, WorldState } from "../core/world.ts";
import type { Action, ScrollDirection } from "../protocol/actions.ts";

// A reflex plan is a deterministic, locally derived action list for simple
// direct commands. It never bypasses the safety gate; the session still runs
// every action through policy, approval, fresh-frame target resolution and the
// executor. When a command is not recognized with high confidence the planner
// is used instead.
export interface ReflexPlan {
  rule: string;
  actions: Action[];
  // Safe to show/log: never contains typed text or secrets.
  message: string;
}

const MAX_TYPED_TEXT = 4000;
const MAX_QUERY_LENGTH = 120;

function foldChar(ch: string): string {
  switch (ch) {
    case "İ":
    case "I":
    case "ı":
      return "i";
    case "Ç":
    case "ç":
      return "c";
    case "Ğ":
    case "ğ":
      return "g";
    case "Ö":
    case "ö":
      return "o";
    case "Ş":
    case "ş":
      return "s";
    case "Ü":
    case "ü":
      return "u";
    case "’":
    case "‘":
    case "`":
      return "'";
    default:
      return ch.toLowerCase();
  }
}

// Case/diacritic-insensitive folding with a map back to the original string so
// payloads (typed text, app names, window titles) keep their original casing.
export function foldWithMap(value: string): { folded: string; map: number[] } {
  let folded = "";
  const map: number[] = [];
  for (let index = 0; index < value.length; index++) {
    const ch = value[index]!;
    if (/\s/.test(ch)) {
      if (folded.length === 0 || folded.endsWith(" ")) continue;
      folded += " ";
      map.push(index);
      continue;
    }
    const out = foldChar(ch);
    for (let k = 0; k < out.length; k++) {
      folded += out[k];
      map.push(index);
    }
  }
  if (folded.endsWith(" ")) {
    folded = folded.slice(0, -1);
    map.pop();
  }
  return { folded, map };
}

export function foldText(value: string): string {
  return foldWithMap(value).folded;
}

const SCROLL_DIRECTIONS: Record<string, ScrollDirection> = {
  yukari: "up",
  up: "up",
  asagi: "down",
  down: "down",
  saga: "right",
  right: "right",
  sola: "left",
  left: "left",
};

const KEY_ALIASES: Record<string, string> = {
  enter: "enter",
  giris: "enter",
  space: "space",
  bosluk: "space",
  tab: "tab",
  sekme: "tab",
  escape: "escape",
  esc: "escape",
  backspace: "backspace",
  sil: "backspace",
  delete: "delete",
  del: "delete",
  home: "home",
  end: "end",
  up: "up",
  yukari: "up",
  down: "down",
  asagi: "down",
  left: "left",
  sol: "left",
  right: "right",
  sag: "right",
  pageup: "pageup",
  pagedown: "pagedown",
};

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function targetLabelKey(label: string): string {
  return foldText(label)
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .replace(/[.!?…:;,]+$/g, "")
    .trim();
}

function queryCandidates(rawQuery: string): string[] {
  const base = foldText(rawQuery)
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .trim();
  const candidates: string[] = [];
  const add = (value: string) => {
    const cleaned = value.trim();
    if (cleaned.length >= 1 && cleaned.length <= MAX_QUERY_LENGTH && !candidates.includes(cleaned)) {
      candidates.push(cleaned);
    }
  };
  add(base.replace(/\s+(?:lutfen|please|hemen|simdi)$/g, ""));
  let current = base;
  for (let step = 0; step < 3; step++) {
    const next = current
      .replace(
        /\s+(?:butonuna|butonu|buton|dugmesine|dugmesi|dugme|button|btn|link|baglantisi|sekmesine|sekmesi|tab|penceresine|penceresi|window)$/g,
        "",
      )
      .trim();
    if (next === current) break;
    current = next;
    add(current);
  }
  for (const candidate of [...candidates]) {
    add(candidate.replace(/'[a-z]+$/, "").trim());
  }
  return candidates;
}

interface ScoredTarget {
  target: Target;
  score: number;
  key: string;
}

function scoreTargets(query: string, targets: Target[]): ScoredTarget[] {
  const candidates = queryCandidates(query);
  if (candidates.length === 0) return [];
  const scored: ScoredTarget[] = [];
  for (const target of targets) {
    if (!target.label) continue;
    const key = targetLabelKey(target.label);
    if (!key) continue;
    let best = 0;
    for (const candidate of candidates) {
      let score = 0;
      if (candidate === key) score = 100;
      else if (
        candidate.length >= 2 &&
        (key.startsWith(`${candidate} `) || candidate.startsWith(`${key} `))
      )
        score = 75;
      else if (
        candidate.length >= 3 &&
        (key.includes(candidate) || candidate.includes(key))
      )
        score = 55;
      if (score > best) best = score;
    }
    if (best > 0) scored.push({ target, score: best, key });
  }
  return scored;
}

function iou(a: Target, b: Target): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  if (intersection === 0) return 0;
  const union = a.width * a.height + b.width * b.height - intersection;
  return union <= 0 ? 0 : intersection / union;
}

function sameRegion(a: Target, b: Target): boolean {
  return a.id === b.id || iou(a, b) >= 0.3;
}

// Resolves a spoken/typed label against the current world snapshot. Confident
// only on an exact match or a unique partial match; ambiguous labels fall back
// to the planner rather than guessing. UIA wins over an OCR line covering the
// same region.
export function matchReflexTarget(
  query: string,
  targets: readonly Target[],
): Target | null {
  const list = targets as Target[];
  const scored = scoreTargets(query, list);
  if (scored.length === 0) return null;
  const bestScore = Math.max(...scored.map((item) => item.score));
  const best = scored.filter((item) => item.score === bestScore);

  // Collapse duplicate detections of the same region (UIA + OCR of one button).
  const clusters: ScoredTarget[][] = [];
  for (const item of best) {
    const cluster = clusters.find((group) =>
      group.some((member) => sameRegion(member.target, item.target)),
    );
    if (cluster) cluster.push(item);
    else clusters.push([item]);
  }
  // Prefer clusters with a UIA target when duplicates exist.
  const preferred =
    clusters.length > 1
      ? clusters.filter((group) => group.some((member) => member.target.source !== "ocr"))
      : clusters;
  const finalClusters = preferred.length > 0 ? preferred : clusters;
  if (finalClusters.length !== 1) return null;
  const cluster = finalClusters[0]!;
  const uia = cluster.find((member) => member.target.source !== "ocr");
  const chosen = uia ?? cluster[0]!;
  // Partial matches must be strong and unambiguous; exact matches are already
  // narrowed to a single region cluster above.
  if (bestScore < 100 && cluster.length > 1) return null;
  return chosen.target;
}

// Site aliases are kept in sync with SiteAliases in native/Skyfall.Helper/Program.cs.
export const KNOWN_SITES: Readonly<Record<string, string>> = {
  youtube: "https://www.youtube.com",
  "youtube music": "https://music.youtube.com",
  "youtube muzik": "https://music.youtube.com",
  google: "https://www.google.com",
  gmail: "https://mail.google.com",
  "google drive": "https://drive.google.com",
  drive: "https://drive.google.com",
  "google docs": "https://docs.google.com",
  docs: "https://docs.google.com",
  "google sheets": "https://docs.google.com/spreadsheets",
  sheets: "https://docs.google.com/spreadsheets",
  "google maps": "https://maps.google.com",
  maps: "https://maps.google.com",
  harita: "https://maps.google.com",
  haritalar: "https://maps.google.com",
  "google translate": "https://translate.google.com",
  translate: "https://translate.google.com",
  ceviri: "https://translate.google.com",
  gemini: "https://gemini.google.com",
  chatgpt: "https://chatgpt.com",
  claude: "https://claude.ai",
  whatsapp: "https://web.whatsapp.com",
  "whatsapp web": "https://web.whatsapp.com",
  instagram: "https://www.instagram.com",
  twitter: "https://x.com",
  x: "https://x.com",
  facebook: "https://www.facebook.com",
  github: "https://github.com",
  spotify: "https://open.spotify.com",
  netflix: "https://www.netflix.com",
  twitch: "https://www.twitch.tv",
  reddit: "https://www.reddit.com",
  linkedin: "https://www.linkedin.com",
  trendyol: "https://www.trendyol.com",
  hepsiburada: "https://www.hepsiburada.com",
  amazon: "https://www.amazon.com.tr",
  yemeksepeti: "https://www.yemeksepeti.com",
  getir: "https://getir.com",
  tiktok: "https://www.tiktok.com",
  pinterest: "https://www.pinterest.com",
  discord: "https://discord.com/app",
  telegram: "https://web.telegram.org",
  eksisozluk: "https://eksisozluk.com",
  opencode: "https://opencode.ai",
  openchamber: "https://openchamber.dev",
};

const KNOWN_APP_NAMES: readonly string[] = [
  "notepad", "not defteri", "notepad++", "calculator", "calc", "hesap makinesi", "hesap",
  "paint", "boya", "cmd", "command prompt", "komut istemi", "komut satiri", "powershell",
  "windows powershell", "terminal", "windows terminal", "explorer", "file explorer",
  "dosya gezgini", "gezgin", "settings", "ayarlar", "windows ayarlari", "control panel",
  "control", "denetim masasi", "task manager", "taskmgr", "gorev yoneticisi",
  "snipping tool", "snippingtool", "ekran alintisi", "ekran alintisi araci",
  "registry editor", "regedit", "kayit defteri", "system information", "sistem bilgisi",
  "device manager", "aygit yoneticisi", "disk management", "disk yonetimi", "services",
  "hizmetler", "event viewer", "olay goruntuleyici", "character map", "karakter eslemesi",
  "on-screen keyboard", "osk", "ekran klavyesi", "remote desktop", "uzak masaustu",
  "chrome", "google chrome", "edge", "microsoft edge", "firefox", "brave", "word", "excel",
  "powerpoint", "outlook", "camera", "kamera", "photos", "fotograflar", "microsoft store",
  "store", "magaza", "clock", "alarm", "saat", "alarmlar", "todo", "yapilacaklar",
  "your phone", "telefonum",
];
const KNOWN_APPS: ReadonlySet<string> = new Set(KNOWN_APP_NAMES);

const FILE_LIKE_EXTENSIONS: ReadonlySet<string> = new Set([
  "pdf", "txt", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "png", "jpg", "jpeg", "gif",
  "webp", "bmp", "svg", "mp3", "mp4", "wav", "mkv", "avi", "mov", "zip", "rar", "7z",
  "csv", "json", "xml", "md", "log", "exe", "msi", "lnk", "bat", "cmd", "ps1", "js", "ts",
  "html", "htm", "css",
]);

const KNOWN_URI_SCHEMES: ReadonlySet<string> = new Set([
  "http", "https", "ftp", "ftps", "file", "mailto", "tel", "shell", "ms-settings",
  "ms-windows-store", "ms-photos", "ms-clock", "ms-calculator", "ms-todo", "ms-yourphone",
  "ms-callrecording", "microsoft.windows.camera", "steam", "spotify", "whatsapp", "tg",
]);

function stripPossessive(value: string): string {
  return value.replace(/['’][a-zçğıöşü]{1,6}$/i, "").trim();
}

function looksLikeDomain(value: string): boolean {
  if (value.length === 0 || /\s/.test(value)) return false;
  let candidate = value;
  const slash = candidate.indexOf("/");
  if (slash >= 0) candidate = candidate.slice(0, slash);
  const colon = candidate.indexOf(":");
  if (colon >= 0) candidate = candidate.slice(0, colon);
  const parts = candidate.split(".");
  if (parts.length < 2) return false;
  const tld = parts[parts.length - 1] ?? "";
  if (tld.length < 2 || tld.length > 24 || !/^[a-z]+$/i.test(tld)) return false;
  if (FILE_LIKE_EXTENSIONS.has(tld.toLowerCase())) return false;
  return parts.every((part) => part.length > 0 && /^[a-z0-9-]+$/i.test(part));
}

// Normalizes a known site alias, URL or bare domain into a target accepted by
// the helper's open_target command. Returns null for arbitrary text so unknown
// "X aç" phrasing falls through to the planner.
export function normalizeOpenTarget(raw: string): string | null {
  const trimmed = raw.trim().replace(/^["'“”]+|["'“”]+$/g, "");
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  const key = foldText(stripPossessive(trimmed));
  const alias = KNOWN_SITES[key];
  if (alias) return alias;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme && KNOWN_URI_SCHEMES.has(scheme)) return trimmed;
  if (/^www\./i.test(trimmed)) return `https://${trimmed}`;
  if (/^localhost(?::\d+)?(?:\/|$)/i.test(trimmed) || /^127\.0\.0\.1(?::\d+)?(?:\/|$)/.test(trimmed))
    return `http://${trimmed}`;
  if (looksLikeDomain(trimmed)) return `https://${trimmed}`;
  return null;
}

const OPEN_VERB =
  "(?:ac|acar|acabilir|acsana|aciver|acabilirsen|baslat|baslatir|baslatabilir|baslatsana|launch|open|start)";
const OPEN_POLITE = "(?:\\s+(?:misin|misiniz|misin acaba|lutfen|please|sana|bakalim|hemen))?";
const OPEN_NOUN_SUFFIX =
  "(?:(?:uygulamasini|programini|uygulamayi|sitesini|sayfasini|uygulama|siteyi)\\s+)?";
// Verb-first: "aç notepad", "open youtube", "açsana youtube".
const OPEN_PREFIX_RE = new RegExp(`^${OPEN_VERB}${OPEN_POLITE}\\s+(.+)$`);
// Noun-first: "youtube aç", "YouTube'u açar mısın", "notepad uygulamasını aç".
const OPEN_SUFFIX_RE = new RegExp(`^(.+?)\\s+${OPEN_NOUN_SUFFIX}${OPEN_VERB}${OPEN_POLITE}$`);
// Navigation: "youtube'a git", "youtube'a gir", "go to youtube".
const GO_TO_PREFIX_RE = /^(?:go to|navigate to|git|gir)\s+(.+)$/;
const GO_TO_SUFFIX_RE = /^(.+?)(?:'[ae])?\s+(?:git|gir)$/;

function planOpenOrLaunch(rawName: string): ReflexPlan | null {
  const cleanedRaw = rawName
    .trim()
    .replace(/\s+(?:lutfen|please|sana|bakalim|hemen)$/i, "")
    .trim();
  const name = stripPossessive(cleanedRaw);
  if (name.length === 0 || name.length > 2048 || /[\r\n]/.test(name)) return null;
  const key = foldText(name).replace(/\s+(?:lutfen|please|sana|bakalim|hemen)$/g, "").trim();
  if (key.length === 0) return null;
  const siteUrl = KNOWN_SITES[key];
  if (siteUrl) {
    return {
      rule: "open",
      actions: [{ action: "open", target: siteUrl }],
      message: "Yerel refleks · site açma",
    };
  }
  if (KNOWN_APPS.has(key)) {
    return {
      rule: "launch_app",
      actions: [{ action: "launch_app", name }],
      message: "Yerel refleks · uygulama başlatma",
    };
  }
  const target = normalizeOpenTarget(name);
  if (target) {
    return {
      rule: "open",
      actions: [{ action: "open", target }],
      message: "Yerel refleks · bağlantı açma",
    };
  }
  return null;
}

type ClickKind = "click" | "double_click" | "right_click";

function clickPlan(kind: ClickKind, target: Target): ReflexPlan {
  return {
    rule: kind,
    actions: [{ action: kind, target: { id: target.id } }],
    message: `Yerel refleks · hedef: ${target.label ?? target.id}`,
  };
}

const TARGET_PREFIX_EN: ReadonlyArray<[RegExp, ClickKind]> = [
  [/^double[\s-]?click\s+(?:on\s+)?(.+)$/, "double_click"],
  [/^right[\s-]?click\s+(?:on\s+)?(.+)$/, "right_click"],
  [/^(?:click|tap)\s+(?:on\s+)?(.+)$/, "click"],
];

const TARGET_PREFIX_TR: ReadonlyArray<[RegExp, ClickKind]> = [
  [/^(?:cift|iki kez)\s+(?:tikla|tiklayin)\s+(.+)$/, "double_click"],
  [/^sag\s+(?:tikla|tiklayin)\s+(.+)$/, "right_click"],
  [/^(?:tikla|tiklayin)\s+(.+)$/, "click"],
];

const TARGET_SUFFIX_TR: ReadonlyArray<[RegExp, ClickKind]> = [
  [/^(.+?)\s+(?:cift|iki kez)\s+(?:tikla|tiklayin)$/, "double_click"],
  [/^(.+?)\s+sag\s+(?:tikla|tiklayin)$/, "right_click"],
  [/^(.+?)\s+(?:tikla|tiklayin)$/, "click"],
];

// Parses a direct Turkish/English imperative into a deterministic ReflexPlan.
// Returns null when the command is not a simple direct action, when the
// referenced target is missing/ambiguous, or when the world has no targets.
export function planReflex(task: string, world: WorldState | null): ReflexPlan | null {
  if (typeof task !== "string") return null;
  const raw = task.trim();
  if (raw.length === 0) return null;

  // Literal typing keeps its exact payload (no trailing punctuation stripping).
  const typeMatch = /^(yaz|type)\b\s*:?\s*([\s\S]+)$/i.exec(raw);
  if (typeMatch) {
    const payload = unquote(typeMatch[2] ?? "");
    if (payload.length === 0 || payload.length > MAX_TYPED_TEXT) return null;
    return {
      rule: "type",
      actions: [{ action: "type", text: payload }],
      message: "Yerel refleks · metin yazma",
    };
  }

  const cmdRaw = raw.replace(/[.!?…]+$/u, "").trim();
  const { folded, map } = foldWithMap(cmdRaw);
  if (folded.length === 0) return null;

  const sliceFolded = (start: number, end: number): string => {
    if (start < 0 || end <= start || start >= map.length) return "";
    const from = map[start]!;
    const to = end >= map.length ? cmdRaw.length : (map[end] ?? cmdRaw.length);
    return cmdRaw.slice(from, to).trim();
  };
  const groupAtStart = (match: RegExpExecArray, group: string): string =>
    sliceFolded(match.index, match.index + group.length);
  const groupAtEnd = (match: RegExpExecArray, group: string): string => {
    const end = match.index + match[0].length;
    return sliceFolded(end - group.length, end);
  };

  // Precision / unit scroll:
  // "biraz aşağı kaydır", "azıcık yukarı kaydır", "hafif sağa kaydır", "scroll down slightly"
  // "aşağı 40px kaydır", "40 px sağa kaydır", "2 satır aşağı kaydır", "yarım sayfa aşağı kaydır", "scroll right 60px"
  const tinyTr = /^(?:biraz|azicik|az|hafif|cok\s+az)\s+(yukari|asagi|saga|sola)\s+kaydir$/.exec(folded);
  const tinyEn = /^scroll\s+(up|down|left|right)\s+(?:slightly|a\s+bit|a\s+little)$/.exec(folded);
  const tiny = tinyTr ?? tinyEn;
  if (tiny) {
    const direction = SCROLL_DIRECTIONS[tiny[1] ?? ""];
    if (direction) {
      return {
        rule: "scroll",
        actions: [{ action: "scroll", direction, amount: 45, unit: "pixels" }],
        message: `Yerel refleks · ${direction} hassas kaydırma (45 px)`,
      };
    }
  }

  const unitMatch =
    /^(yukari|asagi|saga|sola)\s+(\d+(?:\.\d+)?)\s*(px|pixel|pixels|satir|line|lines|sayfa|page|pages)\s+kaydir$/.exec(folded) ??
    /^(\d+(?:\.\d+)?)\s*(px|pixel|pixels|satir|line|lines|sayfa|page|pages)\s+(yukari|asagi|saga|sola)\s+kaydir$/.exec(folded) ??
    /^scroll\s+(up|down|left|right)\s+(\d+(?:\.\d+)?)\s*(px|pixel|pixels|line|lines|page|pages)$/.exec(folded);
  if (unitMatch) {
    const firstIsNum = /^\d/.test(unitMatch[1] ?? "");
    const dirKey = firstIsNum ? unitMatch[3] : unitMatch[1];
    const numStr = firstIsNum ? unitMatch[1] : unitMatch[2];
    const unitRaw = (firstIsNum ? unitMatch[2] : unitMatch[3]) ?? "";
    const direction = SCROLL_DIRECTIONS[dirKey ?? ""];
    const rawNum = Number(numStr);
    const unit =
      unitRaw.startsWith("px") || unitRaw.startsWith("pixel")
        ? "pixels"
        : unitRaw.startsWith("satir") || unitRaw.startsWith("line")
          ? "lines"
          : "pages";
    if (direction && Number.isFinite(rawNum) && rawNum >= 0.1) {
      const amount = Math.min(unit === "pixels" ? 10000 : 100, rawNum);
      return {
        rule: "scroll",
        actions: [{ action: "scroll", direction, amount, unit }],
        message: `Yerel refleks · ${direction} kaydırma (${amount} ${unit})`,
      };
    }
  }

  const halfPage =
    /^yarim\s+sayfa\s+(yukari|asagi|saga|sola)\s+kaydir$/.exec(folded) ??
    /^(yukari|asagi|saga|sola)\s+yarim\s+sayfa\s+kaydir$/.exec(folded) ??
    /^scroll\s+(up|down|left|right)\s+half\s+page$/.exec(folded);
  if (halfPage) {
    const direction = SCROLL_DIRECTIONS[halfPage[1] ?? ""];
    if (direction) {
      return {
        rule: "scroll",
        actions: [{ action: "scroll", direction, amount: 0.5, unit: "pages" }],
        message: `Yerel refleks · ${direction} yarım sayfa kaydırma`,
      };
    }
  }

  // Scroll: "aşağı kaydır 3", "kaydır aşağı", "scroll down 3"
  let match = /^(yukari|asagi|saga|sola)\s+kaydir(?:\s+(\d{1,3}))?$/.exec(folded);
  if (!match) match = /^kaydir\s+(yukari|asagi|saga|sola)(?:\s+(\d{1,3}))?$/.exec(folded);
  if (!match) match = /^scroll\s+(up|down|left|right)(?:\s+(\d{1,3}))?$/.exec(folded);
  if (match) {
    const direction = SCROLL_DIRECTIONS[match[1] ?? ""];
    if (!direction) return null;
    const amountRaw = match[2] === undefined ? 3 : Number(match[2]);
    const amount = Math.min(50, Math.max(1, Number.isFinite(amountRaw) ? Math.round(amountRaw) : 3));
    return {
      rule: "scroll",
      actions: [{ action: "scroll", direction, amount }],
      message: `Yerel refleks · ${direction} kaydırma`,
    };
  }

  // Hotkey: "hotkey ctrl+c", "kısayol ctrl+shift+esc"
  match = /^(?:kisayol|hotkey|shortcut)\s+([a-z0-9+]+)$/.exec(folded);
  if (match) {
    const keys = (match[1] ?? "").split("+").map((key) => key.trim()).filter(Boolean);
    if (keys.length === 0 || keys.length > 6) return null;
    return {
      rule: "hotkey",
      actions: [{ action: "hotkey", keys }],
      message: "Yerel refleks · kısayol",
    };
  }

  // Press key: "enter'a bas", "bas enter", "press enter"
  match = /^(?:bas|press)\s+([a-z0-9]+)$/.exec(folded);
  if (!match) match = /^([a-z0-9]+)(?:'[ae])?\s+(?:bas|basin)$/.exec(folded);
  if (match) {
    const token = match[1] ?? "";
    const key = KEY_ALIASES[token] ?? (/^(?:f\d{1,2}|[a-z0-9])$/.test(token) ? token : null);
    if (!key) return null;
    return {
      rule: "press",
      actions: [{ action: "press", key }],
      message: `Yerel refleks · tuş: ${key}`,
    };
  }

  // Target clicks and double/right clicks.
  for (const [pattern, kind] of TARGET_PREFIX_EN) {
    const found = pattern.exec(folded);
    if (!found || !found[1]) continue;
    const query = groupAtEnd(found, found[1]);
    const target = matchReflexTarget(query, world?.targets ?? []);
    return target ? clickPlan(kind, target) : null;
  }
  for (const [pattern, kind] of TARGET_PREFIX_TR) {
    const found = pattern.exec(folded);
    if (!found || !found[1]) continue;
    const query = groupAtEnd(found, found[1]);
    const target = matchReflexTarget(query, world?.targets ?? []);
    return target ? clickPlan(kind, target) : null;
  }
  for (const [pattern, kind] of TARGET_SUFFIX_TR) {
    const found = pattern.exec(folded);
    if (!found || !found[1]) continue;
    const query = groupAtStart(found, found[1]);
    const target = matchReflexTarget(query, world?.targets ?? []);
    return target ? clickPlan(kind, target) : null;
  }

  // Focus window: "odakla Notepad", "focus Notepad"
  match = /^(?:odakla|focus|focus_window|pencereye gec)\s+(.+)$/.exec(folded);
  if (match && match[1]) {
    const title = groupAtEnd(match, match[1]);
    if (title.length > 0 && title.length <= 200) {
      return {
        rule: "focus_window",
        actions: [{ action: "focus_window", title }],
        message: "Yerel refleks · pencere odaklama",
      };
    }
    return null;
  }

  // Launch app / open site: "youtube aç", "YouTube'u açar mısın", "aç notepad",
  // "notepad uygulamasını aç", "example.com'a git", "open youtube". The space
  // before the trimmed command means the suffix patterns require a real object.
  if (!/\s+(?:ve|and|sonra|then)\s+/.test(` ${folded} `)) {
    let target: { raw: string; folded: string } | null = null;
    let found = OPEN_PREFIX_RE.exec(folded);
    if (found && found[1]) {
      target = { raw: groupAtEnd(found, found[1]), folded: found[1] };
    }
    if (!target) {
      found = OPEN_SUFFIX_RE.exec(folded);
      if (found && found[1]) {
        target = { raw: groupAtStart(found, found[1]), folded: found[1] };
      }
    }
    if (!target) {
      found = GO_TO_PREFIX_RE.exec(folded);
      if (found && found[1]) {
        target = { raw: groupAtEnd(found, found[1]), folded: found[1] };
      }
    }
    if (!target) {
      found = GO_TO_SUFFIX_RE.exec(folded);
      if (found && found[1]) {
        target = { raw: groupAtStart(found, found[1]), folded: found[1] };
      }
    }
    if (target) {
      if (target.raw.length > 2048 || /[\r\n]/.test(target.raw)) return null;
      return planOpenOrLaunch(target.raw);
    }
  }

  return null;
}

