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

  // Launch app: "aç notepad", "open notepad", "notepad uygulamasını aç"
  match = /^(?:ac|baslat|launch|open|start|uygulama ac)\s+(.+)$/.exec(folded);
  let appName = "";
  if (match && match[1]) appName = groupAtEnd(match, match[1]);
  else {
    const suffix = /^(.+?)\s+(?:uygulamasini|programini|uygulamayi)\s+(?:ac|baslat|launch|open)$/.exec(
      folded,
    );
    if (suffix && suffix[1]) appName = groupAtStart(suffix, suffix[1]);
  }
  if (appName.length > 0) {
    // Multi-step phrasing is not a single launch command; leave it to the planner.
    if (/\s+(?:ve|and|sonra|then)\s+/.test(` ${folded} `)) return null;
    if (appName.length > 120 || /[\r\n]/.test(appName)) return null;
    return {
      rule: "launch_app",
      actions: [{ action: "launch_app", name: appName }],
      message: "Yerel refleks · uygulama başlatma",
    };
  }

  return null;
}

