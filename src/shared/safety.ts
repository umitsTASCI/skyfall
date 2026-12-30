// Risk heuristics shared by the approval gate and tests.
// Errs on the side of asking: a false positive costs one click, a false negative can cost data.

import type { Mode, UiElement } from './types.ts';

const RISKY_PATTERNS: RegExp[] = [
  // English
  /\b(send|submit|post|publish|share|tweet|reply|forward|comment)\b/i,
  /\b(delete|remove|erase|discard|destroy|wipe|clear|purge|format|reset|restore)\b/i,
  /\b(buy|purchase|pay|checkout|check out|order|bid|donate|subscribe|unsubscribe|transfer|withdraw)\b/i,
  /\b(confirm|accept|agree|allow|approve|grant|authorize|authorise|consent|enable)\b/i,
  /\b(install|uninstall|update now|upgrade|run|execute|open terminal|disable|turn off|block|report|ban|deactivate)\b/i,
  /\b(close|quit|exit|shut ?down|restart|reboot|sign out|log out|log off|lock|sleep|hibernate)\b/i,
  /\b(password|passcode|pin code|2fa|two-factor|verification code|recovery code|credit card|cvv|bank|invoice|payment)\b/i,
  /\b(overwrite|replace|save changes|save as|move to|rename|compress|extract|upload)\b/i,
  // Turkish
  /\b(gönder|yolla|paylaş|yayınla|yanıtla|ilet)\b/i,
  /\b(sil|kaldır|temizle|sıfırla|biçimlendir|geri yükle)\b/i,
  /\b(satın al|öde|ödeme|sipariş|abone ol|abonelikten çık|havale|transfer et|para çek)\b/i,
  /\b(onayla|kabul et|izin ver|bağışla|yetkilendir|etkinleştir)\b/i,
  /\b(yükle|kur|kaldır|çalıştır|terminal aç|devre dışı bırak|kapat|engelle|şikayet et)\b/i,
  /\b(çık|oturumu kapat|kapat|kilit|uyut|yeniden başlat|bilgisayarı kapat)\b/i,
  /\b(şifre|parola|doğrulama kodu|kredi kartı|banka|fatura|ödeme)\b/i,
  /\b(üzerine yaz|değiştir|kaydet|adını değiştir|taşı|arşivle|yükle)\b/i,
];

export function isRiskyText(text: string | undefined | null): boolean {
  if (!text) return false;
  return RISKY_PATTERNS.some((re) => re.test(text));
}

const RISKY_KEY_COMBOS: RegExp[] = [
  /(?:^|\+)enter$/,
  /(?:^|\+)delete$/,
  /(?:^|\+)backspace$/,
  /ctrl\+shift\+esc/,
  /ctrl\+alt\+delete/,
  /ctrl\+shift\+delete/,
  /shift\+delete/,
  /alt\+f4/,
  /^win\+r$/,
  /^win\+l$/,
  /^win\+x$/,
  /^ctrl\+w$/,
  /^ctrl\+shift\+w$/,
  /^ctrl\+q$/,
  /^alt\+f4$/,
  /^f5$/,
  /^ctrl\+r$/,
];

export function isRiskyKeyCombo(keys: string): boolean {
  const normalized = keys.toLowerCase().split('+').map((k) => k.trim()).filter(Boolean);
  const canonical = [...normalized.filter((k) => ['ctrl', 'alt', 'shift', 'win'].includes(k)).sort(), ...normalized.filter((k) => !['ctrl', 'alt', 'shift', 'win'].includes(k))].join('+');
  return RISKY_KEY_COMBOS.some((re) => re.test(canonical));
}

/** Find the smallest interactive element whose bounds contain the point; used to label raw-coordinate clicks. */
export function elementAtPoint(elements: UiElement[], x: number, y: number): UiElement | null {
  let best: UiElement | null = null;
  let bestArea = Infinity;
  for (const el of elements) {
    const b = el.bounds;
    if (x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height) {
      const area = b.width * b.height;
      if (area > 0 && area < bestArea) {
        best = el;
        bestArea = area;
      }
    }
  }
  return best;
}

export interface RiskContext {
  mode: Mode;
  approvals: 'risky' | 'all';
  screenshotVision: boolean; // whether the active model may receive images
}

export interface ToolCallLike {
  name: string;
  args: Record<string, unknown>;
}

export type GateDecision =
  | { action: 'allow' }
  | { action: 'block'; reason: string }
  | { action: 'confirm'; risk: 'risky' | 'all' | 'secure'; summary: string; detail?: string };

// ---- Tool descriptions for confirmation cards ------------------------------

export function describeAction(tool: string, args: Record<string, unknown>, elements: UiElement[]): string {
  const elementLabel = (id: unknown): string | null => {
    if (typeof id !== 'string') return null;
    const el = elements.find((e) => e.id === id);
    if (!el) return null;
    const name = el.name || el.role;
    return `${el.role} "${truncate(name, 60)}"`;
  };
  switch (tool) {
    case 'click': {
      const el = elementLabel(args.element);
      const label = el ?? (typeof args.x === 'number' && typeof args.y === 'number' ? pointLabel(elements, args.x, args.y) : null);
      const verb = args.button === 'right' ? 'Right-click' : args.count === 2 || (typeof args.count === 'number' && args.count > 1) ? 'Double-click' : 'Click';
      return `${verb} ${label ?? 'on the screen'}`;
    }
    case 'type_text': {
      const text = typeof args.text === 'string' ? args.text : '';
      const target = elementLabel(args.element);
      const submit = args.submit === true;
      const preview = truncate(text.replace(/\s+/g, ' '), 120);
      return submit
        ? `Type "${preview}"${target ? ` into ${target}` : ''} and press Enter`
        : `Type "${preview}"${target ? ` into ${target}` : ''}`;
    }
    case 'press_keys':
      return `Press ${String(args.keys ?? '').replace(/\+/g, ' + ')}`;
    case 'scroll': {
      const target = elementLabel(args.element);
      return `Scroll ${args.direction ?? 'down'}${target ? ` in ${target}` : ''}`;
    }
    case 'drag':
      return `Drag ${targetText(args.from, elements)} to ${targetText(args.to, elements)}`;
    case 'hover':
      return `Move the pointer to ${targetText(args, elements)}`;
    case 'open': {
      const target = args.target;
      return `Open ${typeof target === 'string' ? target : JSON.stringify(target)}`;
    }
    default:
      return `Use ${tool}`;
  }
}

function targetText(target: unknown, elements: UiElement[]): string {
  if (!target || typeof target !== 'object') return 'a point';
  const t = target as Record<string, unknown>;
  if (typeof t.element === 'string') {
    const el = elements.find((e) => e.id === t.element);
    if (el) return `${el.role} "${truncate(el.name || el.role, 50)}"`;
    return `element ${t.element}`;
  }
  if (typeof t.x === 'number' && typeof t.y === 'number') {
    return pointLabel(elements, t.x, t.y) ?? `(${Math.round(t.x)}, ${Math.round(t.y)})`;
  }
  return 'a point';
}

function pointLabel(elements: UiElement[], x: number, y: number): string | null {
  const el = elementAtPoint(elements, x, y);
  if (!el) return null;
  return `${el.role} "${truncate(el.name || el.role, 50)}" at (${Math.round(x)}, ${Math.round(y)})`;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

// ---- Main gate --------------------------------------------------------------

export function evaluateToolGate(
  tool: ToolCallLike,
  ctx: RiskContext,
  elements: UiElement[],
  opts: { boundWindow?: { title?: string; process?: string } | null } = {},
): GateDecision {
  const { name, args } = tool;
  const mode = ctx.mode;

  // Read-only tools are always allowed.
  if (name === 'look' || name === 'update_plan' || name === 'annotate' || name === 'wait' || name === 'finish' || name === 'ask_user') {
    return { action: 'allow' };
  }

  const blocked = (reason: string): GateDecision => ({ action: 'block', reason });
  if (name === 'remember') return { action: 'allow' };

  if (mode === 'dry-run' || mode === 'guide') {
    return blocked(
      mode === 'dry-run'
        ? 'Dry run mode: actions are never executed. Use annotate to describe your plan, then call finish.'
        : 'Guide mode: you cannot touch the mouse or keyboard. Use annotate to point at targets and call finish with clear instructions for the user.',
    );
  }

  if (mode === 'background') {
    if (!opts.boundWindow) {
      return blocked('Background mode needs a bound app. Ask the user to bind an app from the app picker, or switch to Drive mode.');
    }
    if (name === 'click') {
      if (typeof args.element !== 'string' || !args.element) {
        return blocked('Background mode clicks accessibility controls by element id (for example {"element":"n3"}). Coordinates and physical clicks are not allowed here.');
      }
    } else if (name === 'type_text') {
      if (typeof args.element !== 'string' || !args.element) {
        return blocked('Background mode types into a control by element id (for example {"element":"n5","text":"..."}). Physical typing is not allowed here.');
      }
    } else if (name === 'scroll') {
      // element optional: scroll target may be omitted (uses document root)
    } else if (name === 'open' || name === 'press_keys' || name === 'drag' || name === 'hover') {
      return blocked('Background mode only works inside the bound app through its accessibility patterns; this action needs Drive mode.');
    }
  }

  // Secure-field rule: always confirm before typing into password fields, in any acting mode.
  if (name === 'type_text' && args.element && typeof args.element === 'string') {
    const el = elements.find((e) => e.id === args.element);
    if (el?.password) {
      return {
        action: 'confirm',
        risk: 'secure',
        summary: 'Type into a password field',
        detail: `${describeAction(name, args, elements)}. Skyfall never types passwords without your OK.`,
      };
    }
  }

  // Live mode is Drive without step prompts: risky actions flow, only the secure-field rule above still asks.
  if (mode === 'live') return { action: 'allow' };

  switch (name) {
    case 'click': {
      const el = typeof args.element === 'string' ? elements.find((e) => e.id === args.element) : null;
      const at = !el && typeof args.x === 'number' && typeof args.y === 'number' ? elementAtPoint(elements, args.x, args.y) : null;
      const label = el ? `${el.name} ${el.role}` : at ? `${at.name} ${at.role}` : '';
      const count = typeof args.count === 'number' ? args.count : 1;
      const risky = isRiskyText(label) || (args.button === 'right' && count > 1);
      if (risky) return { action: 'confirm', risk: 'risky', summary: describeAction(name, args, elements) };
      break;
    }
    case 'type_text': {
      const submit = args.submit === true;
      const text = typeof args.text === 'string' ? args.text : '';
      const risky = (submit && isRiskyText(text)) || isRiskyText(text);
      if (risky) return { action: 'confirm', risk: 'risky', summary: describeAction(name, args, elements), detail: 'This text looks like it could send, pay, delete or share something.' };
      break;
    }
    case 'press_keys': {
      const keys = String(args.keys ?? '');
      if (isRiskyKeyCombo(keys)) {
        return { action: 'confirm', risk: 'risky', summary: describeAction(name, args, elements) };
      }
      break;
    }
    case 'scroll': {
      const el = typeof args.element === 'string' ? elements.find((e) => e.id === args.element) : null;
      if (el && isRiskyText(el.name)) return { action: 'confirm', risk: 'risky', summary: describeAction(name, args, elements) };
      break;
    }
    case 'drag': {
      const from = args.from as Record<string, unknown> | undefined;
      if (from && typeof from.element === 'string') {
        const el = elements.find((e) => e.id === from.element);
        if (el && isRiskyText(el.name)) return { action: 'confirm', risk: 'risky', summary: describeAction(name, args, elements) };
      }
      break;
    }
    case 'open':
      // Allowlisted app/URL launch; still asks in Drive when approvals='all'.
      break;
    case 'remember':
      return { action: 'allow' };
    default:
      break;
  }

  const isMutating = ['click', 'type_text', 'press_keys', 'scroll', 'drag', 'hover', 'open'].includes(name);
  if (mode === 'drive') {
    if (ctx.approvals === 'all' && isMutating) {
      return { action: 'confirm', risk: 'all', summary: describeAction(name, args, elements) };
    }
    return { action: 'allow' };
  }
  return { action: 'allow' };
}
