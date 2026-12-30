#!/usr/bin/env node
// Skyfall POSIX helper (Linux/X11). Speaks the same NDJSON protocol on stdin/stdout as
// the Windows helper and is started through Electron with ELECTRON_RUN_AS_NODE=1.
// It uses only system tools that ship with (or are commonly installed on) Linux desktops:
// xdotool, wmctrl, ImageMagick import/convert, python3 + pyatspi (AT-SPI), spd-say/espeak.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const VERSION = '2.0.0';
const IS_MAC = process.platform === 'darwin';

class HelperError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function logErr(message) {
  try {
    process.stderr.write(`[helper] ${message}\n`);
  } catch {
    /* ignore */
  }
}

function writeLine(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + '\n');
  } catch {
    /* ignore */
  }
}

function emitEvent(name, data) {
  writeLine({ event: name, data: data ?? {} });
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: opts.timeout ?? 5000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...(opts.env || {}) },
    input: opts.input,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? -1,
    stdout: res.stdout == null ? '' : String(res.stdout),
    stderr: res.stderr == null ? '' : String(res.stderr),
    error: res.error ? res.error.message : null,
  };
}

function tryRun(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      child = spawn(cmd, args, { windowsHide: true, env: { ...process.env, ...(opts.env || {}) } });
    } catch (e) {
      done({ ok: false, status: -1, stdout: '', stderr: '', error: e.message });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      done({ ok: false, status: -1, stdout, stderr, error: 'timeout' });
    }, opts.timeout ?? 5000);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c) => (stdout += c));
    child.stderr?.on('data', (c) => (stderr += c));
    child.on('error', (e) => {
      clearTimeout(timer);
      done({ ok: false, status: -1, stdout, stderr, error: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ ok: code === 0, status: code ?? -1, stdout, stderr, error: null });
    });
    if (opts.input != null) {
      try {
        child.stdin.end(opts.input);
      } catch {
        /* ignore */
      }
    } else {
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
    }
  });
}

function which(bin) {
  if (!bin) return null;
  if (bin.includes('/')) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      return null;
    }
  }
  const dirs = (process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':');
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d, bin);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- argument helpers ---------------------------------------------------------

const strArg = (e, name, def = null) => (typeof e[name] === 'string' ? e[name] : def);

function intArg(e, name, def) {
  const v = e[name];
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return parseInt(v, 10);
  return def;
}

function numArg(e, name) {
  const v = e[name];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function boolArg(e, name, def) {
  return typeof e[name] === 'boolean' ? e[name] : def;
}

function normalizeHwnd(value) {
  if (value == null) return '';
  let s = String(value).trim();
  if (!s) return '';
  let n = null;
  if (/^0x[0-9a-f]+$/i.test(s)) n = parseInt(s.slice(2), 16);
  else if (/^\d+$/.test(s)) n = parseInt(s, 10);
  if (n == null || !Number.isFinite(n)) return '';
  return '0x' + n.toString(16).toUpperCase();
}

function hwndToDec(hwnd) {
  const s = normalizeHwnd(hwnd);
  if (!s) return 0;
  return parseInt(s.slice(2), 16);
}

const rect = (x, y, width, height) => ({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });

// ---- Windows (X11) -------------------------------------------------------------

function procName(pid) {
  if (!pid || pid <= 0) return '';
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch {
    const r = run('ps', ['-p', String(pid), '-o', 'comm='], { timeout: 1500 });
    return r.ok ? r.stdout.trim() : '';
  }
}

let cachedVirtualScreen = null;

function virtualScreen() {
  if (cachedVirtualScreen) return cachedVirtualScreen;
  let w = 0;
  let h = 0;
  const xrandr = run('xrandr', ['--current'], { timeout: 2000 });
  if (xrandr.ok) {
    // "Screen 0: minimum 1 x 1, current 1920 x 1080, maximum ..."
    const m = /current\s+(\d+)\s*x\s*(\d+)/.exec(xrandr.stdout);
    if (m) {
      w = parseInt(m[1], 10);
      h = parseInt(m[2], 10);
    }
  }
  if (!w || !h) {
    const disp = process.env.DISPLAY || ':0';
    const m = /(\d+)x(\d+)/.exec(disp);
    if (m) {
      w = parseInt(m[1], 10);
      h = parseInt(m[2], 10);
    }
  }
  if (!w || !h) {
    w = 1920;
    h = 1080;
  }
  cachedVirtualScreen = rect(0, 0, w, h);
  return cachedVirtualScreen;
}

function listMonitors() {
  const vs = virtualScreen();
  const screens = [];
  const xrandr = run('xrandr', ['--listmonitors'], { timeout: 2000 });
  if (xrandr.ok) {
    for (const line of xrandr.stdout.split(/\r?\n/)) {
      // " 0: +*screen 1920/508x1080/286+0+0  screen"
      const m = /^\s*\d+:\s+[+*]*(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)/.exec(line);
      if (m) {
        screens.push({ label: m[1], primary: line.includes('*'), bounds: rect(parseInt(m[4], 10), parseInt(m[5], 10), parseInt(m[2], 10), parseInt(m[3], 10)) });
      }
    }
  }
  if (screens.length === 0) screens.push({ label: 'screen', primary: true, bounds: { ...vs } });
  return screens;
}

let wmctrlAvailable = null;
function hasWmctrl() {
  if (wmctrlAvailable !== null) return wmctrlAvailable;
  wmctrlAvailable = Boolean(which('wmctrl'));
  return wmctrlAvailable;
}

function windowFromXdotool(decId) {
  const idHex = '0x' + (Number(decId) >>> 0).toString(16);
  const nameRes = run('xdotool', ['getwindowname', String(decId)], { timeout: 1500 });
  const title = nameRes.ok ? nameRes.stdout.trim() : '';
  const pidRes = run('xdotool', ['getwindowpid', String(decId)], { timeout: 1500 });
  const pid = pidRes.ok ? parseInt(pidRes.stdout.trim(), 10) || 0 : 0;
  const geoRes = run('xdotool', ['getwindowgeometry', '--shell', String(decId)], { timeout: 1500 });
  if (!geoRes.ok || !title) return null;
  const kv = {};
  for (const line of geoRes.stdout.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const width = parseInt(kv.WIDTH, 10) || 0;
  const height = parseInt(kv.HEIGHT, 10) || 0;
  const x = parseInt(kv.X, 10) || 0;
  const y = parseInt(kv.Y, 10) || 0;
  return { hwnd: '0x' + (Number(decId) >>> 0).toString(16).toUpperCase(), title, process: procName(pid), pid, bounds: rect(x, y, width, height) };
}

function listWindows(excludePid = 0) {
  const out = [];
  const seen = new Set();
  if (hasWmctrl()) {
    const r = run('wmctrl', ['-lGp'], { timeout: 2500 });
    if (r.ok) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const m = /^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+\S+\s*(.*)$/.exec(line.trim());
        if (!m) continue;
        const hwnd = '0x' + parseInt(m[1].slice(2), 16).toString(16).toUpperCase();
        const pid = parseInt(m[3], 10) || 0;
        const x = parseInt(m[4], 10);
        const y = parseInt(m[5], 10);
        const width = parseInt(m[6], 10);
        const height = parseInt(m[7], 10);
        const title = m[8].trim();
        seen.add(hwnd);
        out.push({ hwnd, title, process: procName(pid), pid, bounds: rect(x, y, width, height) });
      }
    }
  }
  if (out.length === 0) {
    // Fallback for bare X servers (no EWMH window manager, e.g. plain Xvfb).
    const r = run('xdotool', ['search', '--onlyvisible', '--name', '.*'], { timeout: 2500 });
    if (r.ok) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const dec = parseInt(line.trim(), 10);
        if (!dec) continue;
        const w = windowFromXdotool(dec);
        if (!w) continue;
        if (seen.has(w.hwnd)) continue;
        seen.add(w.hwnd);
        out.push(w);
      }
    }
  }
  const ownPid = process.pid;
  const filtered = [];
  for (const w of out) {
    if (!w.title || !w.title.trim()) continue;
    if (!w.pid || w.pid === ownPid) continue;
    if (excludePid > 0 && w.pid === excludePid) continue;
    if (w.bounds.width < 90 || w.bounds.height < 60) continue;
    if (!w.process) continue;
    if (w.process === 'skyfall-helper' || w.process === 'electron') continue;
    if (/^(Program Manager|Windows Input Experience)$/i.test(w.title)) continue;
    filtered.push(w);
    if (filtered.length >= 60) break;
  }
  return filtered;
}

function windowInfo(hwnd) {
  const norm = normalizeHwnd(hwnd);
  if (!norm) return null;
  const found = listWindows(0).find((w) => w.hwnd === norm);
  if (found) return found;
  const dec = hwndToDec(norm);
  if (!dec) return null;
  const direct = windowFromXdotool(dec);
  if (direct) direct.hwnd = norm;
  return direct;
}

function foregroundWindow() {
  const r = run('xdotool', ['getactivewindow'], { timeout: 1500 });
  let dec = r.ok ? parseInt(r.stdout.trim(), 10) : 0;
  if (!dec) {
    const r2 = run('xdotool', ['getwindowfocus'], { timeout: 1500 });
    dec = r2.ok ? parseInt(r2.stdout.trim(), 10) : 0;
  }
  if (!dec) return null;
  const info = windowInfo('0x' + (dec >>> 0).toString(16));
  return info;
}

function cursorPos() {
  const r = run('xdotool', ['getmouselocation', '--shell'], { timeout: 1500 });
  const kv = {};
  if (r.ok) {
    for (const line of r.stdout.split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return { x: parseInt(kv.X, 10) || 0, y: parseInt(kv.Y, 10) || 0 };
}

// ---- AT-SPI (python3 + pyatspi) -------------------------------------------------

const ROLE_MAP_PY = `
ROLE_MAP = {
    "push button": "Button", "toggle button": "CheckBox", "check box": "CheckBox", "radio button": "RadioButton",
    "combo box": "ComboBox", "entry": "Edit", "password text": "Edit", "link": "Hyperlink", "list item": "ListItem",
    "menu item": "MenuItem", "check menu item": "MenuItem", "radio menu item": "MenuItem", "page tab": "TabItem",
    "tree item": "TreeItem", "slider": "Slider", "spin button": "Spinner", "table cell": "DataItem", "text": "Text",
    "label": "Text", "heading": "Text", "paragraph": "Text", "static": "Text", "section": "Pane", "panel": "Pane",
    "filler": "Pane", "frame": "Pane", "scroll pane": "Pane", "status bar": "Pane", "tool bar": "Pane", "dialog": "Pane",
    "window": "Pane", "application": "Pane", "grouping": "Group", "image": "Image", "icon": "Image", "list": "List",
    "table": "Table", "tree table": "Table", "document web": "Document", "document frame": "Document", "menu": "Menu",
    "menu bar": "MenuBar", "separator": "Separator", "tool tip": "ToolTip", "alert": "Pane", "notification": "Pane",
    "page tab list": "Pane", "color chooser": "Pane", "file chooser": "Pane", "terminal": "Document", "scroll bar": "Thumb",
}
def role_of(acc):
    try:
        r = acc.getRoleName() or ""
    except Exception:
        return "Unknown"
    if r in ROLE_MAP:
        return ROLE_MAP[r]
    return "".join(w.capitalize() for w in r.replace("-", " ").split()) or "Unknown"
def clean(s, mx=200):
    if not s:
        return ""
    s = str(s).replace("\\r", " ").replace("\\n", " ").replace("\\t", " ")
    s = " ".join(s.split())
    return s[: mx - 1] + "\\u2026" if len(s) > mx else s
`;

const PY_SCAN = `
import sys, json, time
def out(o):
    print(json.dumps(o))
try:
    import pyatspi
except Exception as e:
    out({"unavailable": True, "reason": str(e)})
    sys.exit(0)
${ROLE_MAP_PY}
INTERACTIVE = {"Button", "CheckBox", "RadioButton", "ComboBox", "Edit", "Hyperlink", "ListItem", "MenuItem", "TabItem", "TreeItem", "Slider", "Spinner", "SplitButton", "DataItem", "Thumb"}
PROBE = {"Pane", "Group", "Image"}
TEXT_ROLES = {"Text", "Heading", "Header", "ToolTip"}
def state_has(st, name):
    try:
        return st is not None and st.contains(getattr(pyatspi, name))
    except Exception:
        return False
def main():
    pid = int(sys.argv[1]); max_elements = int(sys.argv[2]); include_text = sys.argv[3] == "1"
    t0 = time.time()
    try:
        desktop = pyatspi.Registry.getDesktop(0)
    except Exception as e:
        out({"unavailable": True, "reason": str(e)}); return
    app = None; active = None
    try:
        for i in range(desktop.childCount):
            try:
                a = desktop.getChildAtIndex(i)
            except Exception:
                continue
            if a is None:
                continue
            try:
                if pid > 0 and a.get_process_id() == pid:
                    app = a; break
            except Exception:
                pass
            if active is None:
                try:
                    if a.getState().contains(pyatspi.STATE_ACTIVE):
                        active = a
                except Exception:
                    pass
    except Exception:
        pass
    if app is None:
        app = active
    if app is None:
        out({"elements": [], "texts": [], "focused": None, "truncated": False, "docText": None}); return
    def build_info(el, role, name, pw, value):
        return {"role": role, "name": name, "value": ("\\u2022\\u2022\\u2022\\u2022" if pw else value), "password": pw, "hwnd": None}
    rootw = rooth = 0
    try:
        re = app.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
        rootw, rooth = re[2], re[3]
    except Exception:
        pass
    elements = []; texts = []; text_set = set(); focused = None; doc_text = None
    visited = 0; truncated = False; stop_probing = False
    stack = []
    try:
        for i in range(min(app.childCount, 120) - 1, -1, -1):
            c = app.getChildAtIndex(i)
            if c is not None:
                stack.append((c, str(i), 1))
    except Exception:
        pass
    while stack:
        if visited >= 1400 or time.time() - t0 > 1.25:
            truncated = True; break
        el, pth, depth = stack.pop()
        visited += 1
        try:
            role = role_of(el)
            name = clean(el.name or "", 200)
            st = el.getState()
        except Exception:
            continue
        if not state_has(st, "STATE_SHOWING"):
            continue
        try:
            e = el.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
            x, y, w, h = int(e[0]), int(e[1]), int(e[2]), int(e[3])
        except Exception:
            x = y = w = h = 0
        visible = w >= 2 and h >= 2
        interactive = False
        patterns = []
        raw_role = ""
        try:
            raw_role = (el.getRoleName() or "").lower()
        except Exception:
            pass
        n_actions = 0
        action_names = []
        def probe_actions():
            nonlocal n_actions, action_names
            try:
                act = el.queryAction()
                n_actions = act.nActions
                action_names = [str(act.getName(i) or "").lower() for i in range(min(n_actions, 4))]
            except Exception:
                n_actions = 0; action_names = []
        if raw_role in ("label", "heading", "paragraph", "static", "text", "entry", "password text") or role == "Edit":
            try:
                if raw_role not in ("label", "heading", "paragraph", "static"):
                    probe_actions()
            except Exception:
                pass
        if role in INTERACTIVE:
            interactive = True
            probe_actions()
        elif role in PROBE and not stop_probing and name and w >= 10 and h >= 10:
            frac = (w * h) / float(rootw * rooth) if rootw > 0 and rooth > 0 else 0.0
            if frac < 0.7:
                probe_actions()
                if n_actions > 0:
                    interactive = True
            if time.time() - t0 > 0.62:
                stop_probing = True
        elif role == "Document" and include_text and doc_text is None:
            try:
                doc_text = clean(el.queryText().getText(0, 2500), 2500)
            except Exception:
                pass
        has_value_iface = False
        try:
            el.queryValue()
            has_value_iface = True
        except Exception:
            pass
        has_editable = False
        try:
            el.queryEditableText()
            has_editable = True
        except Exception:
            pass
        is_pw = raw_role == "password text" or state_has(st, "STATE_PROTECTED")
        val = ""
        if interactive and (role == "Edit" or has_editable or has_value_iface):
            patterns.append("value")
            if not is_pw:
                try:
                    val = clean(el.queryText().getText(0, -1), 240)
                except Exception:
                    try:
                        val = clean(el.queryValue().currentValue, 240)
                    except Exception:
                        val = ""
        if interactive and n_actions > 0:
            joined = " ".join(action_names)
            if any(k in joined for k in ("click", "press", "activate", "toggle", "check", "open", "expand", "menu", "select")):
                patterns.append("invoke")
            if role in ("CheckBox", "RadioButton") or ("check" in raw_role):
                patterns.append("toggle")
            if role in ("ListItem", "TabItem", "TreeItem", "RadioButton"):
                patterns.append("select")
            if role == "MenuItem" and ("menu" in joined):
                patterns.append("expand")
        if interactive and (role in INTERACTIVE or (n_actions > 0 and patterns)):
            enabled = state_has(st, "STATE_ENABLED") or state_has(st, "STATE_SENSITIVE")
            is_focused = state_has(st, "STATE_FOCUSED")
            el_info = {"path": pth, "role": role, "name": name, "bounds": [x, y, w, h], "enabled": enabled, "focused": is_focused, "password": is_pw, "patterns": patterns}
            if val:
                el_info["value"] = val
            elements.append(el_info)
            if is_focused and focused is None:
                focused = build_info(el, role, name, is_pw, clean(val, 160))
        elif include_text and role in TEXT_ROLES and (raw_role in ("label", "heading", "paragraph", "static") or role in ("Heading", "ToolTip")):
            if 1 <= len(name) <= 160 and name not in text_set and len(texts) < 90:
                text_set.add(name); texts.append(name)
        if depth < 16:
            try:
                cnt = min(el.childCount, 80)
                for i in range(cnt - 1, -1, -1):
                    k = el.getChildAtIndex(i)
                    if k is not None:
                        stack.append((k, pth + "." + str(i), depth + 1))
            except Exception:
                pass
    if include_text and doc_text:
        texts.insert(0, "[Document] " + doc_text)
    out({"elements": elements, "texts": texts, "focused": focused, "truncated": truncated, "docText": None})
main()
`;

const PY_ACTION = `
import sys, json
def out(o):
    print(json.dumps(o))
try:
    import pyatspi
except Exception as e:
    out({"ok": False, "code": "no-background-action", "error": "Accessibility (AT-SPI) is not available: " + str(e)})
    sys.exit(0)
${ROLE_MAP_PY}
def main():
    mode = sys.argv[1]; pid = int(sys.argv[2]); pth = sys.argv[3]; value = sys.argv[4] if len(sys.argv) > 4 else ""
    try:
        desktop = pyatspi.Registry.getDesktop(0)
    except Exception as e:
        out({"ok": False, "code": "no-background-action", "error": "Accessibility bus is not available: " + str(e)}); return
    app = None; active = None
    try:
        for i in range(desktop.childCount):
            a = desktop.getChildAtIndex(i)
            if a is None:
                continue
            try:
                if pid > 0 and a.get_process_id() == pid:
                    app = a; break
            except Exception:
                pass
            if active is None:
                try:
                    if a.getState().contains(pyatspi.STATE_ACTIVE):
                        active = a
                except Exception:
                    pass
    except Exception:
        pass
    if app is None:
        app = active
    if app is None:
        out({"ok": False, "code": "stale-element", "error": "The app is no longer open. Call look again."}); return
    if mode == "focused":
        res = None; visited = 0; stack = [(app, 0)]
        while stack and visited < 600 and res is None:
            n, d = stack.pop(); visited += 1
            try:
                st = n.getState()
            except Exception:
                continue
            if st.contains(pyatspi.STATE_FOCUSED):
                role = role_of(n); raw = ""
                try: raw = (n.getRoleName() or "").lower()
                except Exception: pass
                pw = raw == "password text" or st.contains(pyatspi.STATE_PROTECTED)
                name = clean(n.name or "", 120); val = None
                try:
                    v = n.queryText().getText(0, -1)
                    val = "\\u2022\\u2022\\u2022\\u2022" if pw else clean(v, 160)
                except Exception:
                    try:
                        v = n.queryValue().currentValue
                        val = "\\u2022\\u2022\\u2022\\u2022" if pw else clean(v, 160)
                    except Exception:
                        val = "\\u2022\\u2022\\u2022\\u2022" if pw else None
                res = {"role": role, "name": name, "value": val, "password": pw, "hwnd": None}
                break
            if d < 12:
                try:
                    for i in range(min(n.childCount, 40) - 1, -1, -1):
                        c = n.getChildAtIndex(i)
                        if c is not None:
                            stack.append((c, d + 1))
                except Exception:
                    pass
        out({"ok": True, "focused": res}); return
    node = app
    if pth:
        for part in pth.split("."):
            try:
                node = node.getChildAtIndex(int(part))
            except Exception:
                node = None; break
            if node is None:
                break
    if node is None:
        out({"ok": False, "code": "stale-element", "error": "The control is no longer available. Call look again."}); return
    if mode == "invoke":
        try:
            act = node.queryAction()
        except Exception:
            out({"ok": False, "code": "no-background-action", "error": "The control does not support a background action. Switch to Drive mode to click it directly."}); return
        role = ""; raw = ""
        try: raw = (node.getRoleName() or "").lower(); role = role_of(node)
        except Exception: pass
        last = None
        for i in range(act.nActions):
            try: nm = (act.getName(i) or "").lower()
            except Exception: continue
            if nm in ("click", "press", "activate", "toggle", "check", "uncheck", "open", "expand", "menu"):
                try:
                    act.doAction(i)
                    method = "toggle" if (raw in ("check box", "toggle button") and nm in ("toggle", "check", "uncheck")) else "invoke"
                    out({"ok": True, "method": method}); return
                except Exception as e:
                    last = str(e)
        out({"ok": False, "code": "action-failed", "error": "The control did not accept the action: " + (last or "no supported action")}); return
    if mode == "setvalue":
        try:
            node.queryEditableText().setTextContents(value)
        except Exception as e:
            out({"ok": False, "code": "no-background-action", "error": "This field does not accept text through accessibility. Switch to Drive mode to type into it. (" + str(e) + ")"}); return
        rb = ""
        try: rb = clean(node.queryText().getText(0, -1), 160)
        except Exception: pass
        out({"ok": True, "method": "value", "value": rb}); return
    out({"ok": False, "code": "no-background-action", "error": "Unsupported accessibility action."})
main()
`;

const PY_QUIT = `
try:
    import pyatspi
    pyatspi.Registry.getDesktop(0)
except Exception:
    pass
`;

let pythonBin;
let atspiUnavailableUntil = 0;
let atspiUnavailableReason = '';

function pythonPath() {
  if (pythonBin !== undefined) return pythonBin;
  pythonBin = which('python3') || which('python');
  return pythonBin;
}

function atspiCoolingDown() {
  return Date.now() < atspiUnavailableUntil;
}

function parseLastJson(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (!t.startsWith('{')) continue;
    try {
      return JSON.parse(t);
    } catch {
      /* keep looking */
    }
  }
  return null;
}

const ATSPI_TIMEOUT_MS = Math.max(4000, intArg(process.env, 'SKYFALL_ATSPI_TIMEOUT_MS', 4500) || 4500);

async function pyCall(script, args, timeoutMs = ATSPI_TIMEOUT_MS) {
  const py = pythonPath();
  if (!py) throw new HelperError('no-background-action', 'Accessibility (AT-SPI) needs python3 on Linux. Switch to Drive mode to act with the mouse and keyboard.');
  const res = await tryRun(py, ['-c', script, ...args], {
    timeout: timeoutMs,
    env: { PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
  });
  const parsed = parseLastJson(res.stdout);
  if (!parsed) {
    const detail = res.error || (res.stderr || '').trim().split(/\r?\n/).slice(-1)[0] || 'no response';
    throw new HelperError('no-background-action', 'Accessibility (AT-SPI) did not answer: ' + detail);
  }
  return parsed;
}

async function focusedInfo() {
  if (IS_MAC || atspiCoolingDown()) return null;
  try {
    const res = await pyCall(PY_ACTION, ['focused', '0', '', ''], 3000);
    if (!res.ok) return null;
    return res.focused ?? null;
  } catch {
    return null;
  }
}

// ---- element cache ---------------------------------------------------------------

let cache = [];
let byId = new Map();

function resolveElement(id) {
  const key = String(id || '').trim().toLowerCase();
  if (!key) throw new HelperError('bad-element', 'No element id was given.');
  const c = byId.get(key);
  if (!c) throw new HelperError('stale-element', `Element '${id}' is not in the latest scan. Call look again and use a fresh id.`);
  return c;
}

function elementCenter(c) {
  return { x: c.x + Math.floor(c.w / 2), y: c.y + Math.floor(c.h / 2) };
}

function buildSnapshot(hwnd, info, elements, texts, focused, truncated, scanMs) {
  const list = cache.map((c) => {
    const d = {
      id: c.id,
      num: c.num,
      role: c.role,
      name: c.name,
      bounds: rect(c.x, c.y, c.w, c.h),
      enabled: c.enabled,
      focused: c.focused,
      password: c.password,
      patterns: c.patterns,
    };
    if (c.value) d.value = c.value;
    return d;
  });
  return {
    hwnd: hwnd || null,
    title: info?.title || '',
    process: info?.process || '',
    elements: list,
    texts: Array.isArray(texts) ? texts : [],
    focused: focused ?? null,
    truncated: Boolean(truncated),
    scanMs: Math.max(0, Math.round(scanMs)),
  };
}

async function uiaScan(e) {
  const started = Date.now();
  let norm = normalizeHwnd(e.hwnd);
  let info = null;
  if (norm) {
    info = windowInfo(norm);
    if (!info) throw new HelperError('window-gone', 'The window is no longer open.');
  } else {
    info = foregroundWindow();
    norm = info?.hwnd || '';
  }
  const maxElements = Math.min(260, Math.max(10, intArg(e, 'maxElements', 160)));
  const includeText = boolArg(e, 'includeText', true);
  cache = [];
  byId = new Map();
  if (IS_MAC || atspiCoolingDown() || !pythonPath()) {
    return { snapshot: buildSnapshot(norm, info, [], [], null, false, Date.now() - started) };
  }
  let raw;
  try {
    raw = await pyCall(PY_SCAN, [String(info?.pid || 0), String(maxElements), includeText ? '1' : '0'], 4000);
  } catch (err) {
    atspiUnavailableUntil = Date.now() + 20000;
    atspiUnavailableReason = err.message;
    logErr('at-spi scan unavailable: ' + err.message);
    return { snapshot: buildSnapshot(norm, info, [], [], null, false, Date.now() - started) };
  }
  if (raw.unavailable) {
    atspiUnavailableUntil = Date.now() + 60000;
    atspiUnavailableReason = String(raw.reason || 'unavailable');
    logErr('at-spi unavailable: ' + atspiUnavailableReason);
    return { snapshot: buildSnapshot(norm, info, [], [], null, false, Date.now() - started) };
  }
  const candidates = [];
  const texts = Array.isArray(raw.texts) ? raw.texts : [];
  for (const el of Array.isArray(raw.elements) ? raw.elements : []) {
    const b = Array.isArray(el.bounds) ? el.bounds : [0, 0, 0, 0];
    const x = Math.round(Number(b[0]) || 0);
    const y = Math.round(Number(b[1]) || 0);
    const w = Math.round(Number(b[2]) || 0);
    const h = Math.round(Number(b[3]) || 0);
    if (w < 2 || h < 2) continue;
    candidates.push({
      id: '',
      num: 0,
      path: String(el.path ?? ''),
      pid: Number(info?.pid || 0),
      role: String(el.role || 'Custom'),
      name: String(el.name || ''),
      value: typeof el.value === 'string' ? el.value : '',
      x,
      y,
      w,
      h,
      enabled: el.enabled !== false,
      focused: el.focused === true,
      password: el.password === true,
      patterns: Array.isArray(el.patterns) ? el.patterns.filter((p) => typeof p === 'string') : [],
    });
  }
  candidates.sort((a, b) => {
    const ay = Math.floor(a.y / 12);
    const by = Math.floor(b.y / 12);
    if (ay !== by) return ay - by;
    if (a.x !== b.x) return a.x - b.x;
    return a.y - b.y;
  });
  let truncated = Boolean(raw.truncated);
  const seen = new Set();
  let num = 0;
  for (const c of candidates) {
    const key = `${c.role}|${c.name}|${c.x}|${c.y}|${c.w}|${c.h}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (num >= maxElements) {
      truncated = true;
      break;
    }
    num += 1;
    c.num = num;
    c.id = 'n' + num;
    cache.push(c);
    byId.set(c.id, c);
  }
  const focused = raw.focused && typeof raw.focused === 'object' ? raw.focused : null;
  return { snapshot: buildSnapshot(norm, info, cache, texts, focused, truncated, Date.now() - started) };
}

// ---- screenshot ---------------------------------------------------------------------

let shotSeq = 0;
const IMG_FORMATS = new Set(['png', 'jpg', 'jpeg', 'webp']);

function tmpFile(tag, ext) {
  const dir = path.join(os.tmpdir(), 'skyfall-helper');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* ignore */
  }
  return path.join(dir, `${tag}-${process.pid}-${++shotSeq}.${ext}`);
}

function rootCapture(outFile) {
  const attempts = [];
  const imp = which('import') || which('magick');
  if (imp) attempts.push([imp, path.basename(imp) === 'magick' ? ['x:', outFile] : ['-window', 'root', outFile]]);
  const scrot = which('scrot');
  if (scrot) attempts.push([scrot, ['-o', outFile]]);
  const xwd = which('xwd');
  const conv = which('convert') || which('magick');
  if (xwd && conv) {
    const raw = outFile.replace(/\.[a-z0-9]+$/i, '.xwd');
    const r = run(xwd, ['-root', '-silent', '-out', raw], { timeout: 8000 });
    if (r.ok) {
      const c = run(conv, [raw, outFile], { timeout: 12000 });
      if (c.ok && fs.existsSync(outFile) && fs.statSync(outFile).size > 0) return true;
    }
  }
  for (const [cmd, args] of attempts) {
    const r = run(cmd, args, { timeout: 12000 });
    try {
      if (r.ok && fs.existsSync(outFile) && fs.statSync(outFile).size > 100) return true;
    } catch {
      /* try next */
    }
  }
  const ffmpeg = which('ffmpeg');
  if (ffmpeg) {
    const vs = virtualScreen();
    const disp = process.env.DISPLAY || ':0';
    const r = run(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'x11grab', '-video_size', `${vs.width}x${vs.height}`, '-i', disp, '-frames:v', '1', outFile], { timeout: 15000 });
    try {
      if (r.ok && fs.existsSync(outFile) && fs.statSync(outFile).size > 100) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

function imageTool() {
  const magick = which('magick');
  if (magick) return { cmd: magick, magick: true };
  const conv = which('convert');
  if (conv) return { cmd: conv, magick: false };
  return null;
}

function imageArgs(tool, args) {
  return tool.magick ? args : args;
}

function screenshot(e) {
  const norm = normalizeHwnd(e.hwnd);
  let region = null;
  const rx = numArg(e, 'x');
  const ry = numArg(e, 'y');
  const rw = numArg(e, 'w');
  const rh = numArg(e, 'h');
  if (rx != null && ry != null && rw != null && rh != null && rw > 0 && rh > 0) {
    region = rect(rx, ry, rw, rh);
  } else if (norm) {
    const info = windowInfo(norm);
    if (!info) throw new HelperError('window-gone', 'The window is no longer open.');
    region = rect(info.bounds.x, info.bounds.y, info.bounds.width, info.bounds.height);
  } else {
    region = { ...virtualScreen() };
  }
  const vs = virtualScreen();
  // Clip the region to the virtual screen so crops never fail at the edges.
  const x0 = Math.max(vs.x, region.x);
  const y0 = Math.max(vs.y, region.y);
  const x1 = Math.min(vs.x + vs.width, region.x + region.width);
  const y1 = Math.min(vs.y + vs.height, region.y + region.height);
  region = rect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));

  if (!which('import') && !which('magick') && !which('scrot') && !which('xwd') && !which('ffmpeg')) {
    throw new HelperError('capture-failed', 'No screenshot tool was found. Install ImageMagick (import) or scrot.');
  }
  const rawFile = tmpFile('capture', 'png');
  if (!rootCapture(rawFile)) throw new HelperError('capture-failed', 'The screen could not be captured.');

  let fmt = String(strArg(e, 'format', 'jpeg') || 'jpeg').toLowerCase();
  if (fmt === 'jpg') fmt = 'jpeg';
  if (!['jpeg', 'png', 'webp'].includes(fmt)) fmt = 'jpeg';
  const maxWidth = Math.max(64, intArg(e, 'maxWidth', 1280));
  const quality = Math.min(100, Math.max(20, intArg(e, 'quality', 72)));
  const savePath = strArg(e, 'path', null);
  const outExt = fmt === 'jpeg' ? 'jpg' : fmt;
  const outFile = savePath && savePath.trim() ? path.resolve(savePath.trim()) : tmpFile('shot', outExt);
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
  } catch {
    /* ignore */
  }

  const tool = imageTool();
  let width = region.width;
  let height = region.height;
  if (tool) {
    const args = [];
    if (tool.magick) args.push(rawFile); else args.push(rawFile);
    args.push('-crop', `${region.width}x${region.height}+${region.x - vs.x}+${region.y - vs.y}`, '+repage');
    if (region.width > maxWidth) {
      args.push('-resize', `${maxWidth}x`);
      height = Math.round((region.height * maxWidth) / region.width);
      width = maxWidth;
    }
    if (fmt === 'jpeg') args.push('-quality', String(quality), '-background', 'white', '-flatten');
    if (fmt === 'webp') args.push('-quality', String(quality));
    args.push(`${fmt === 'jpeg' ? 'jpg' : fmt}:${outFile}`);
    const r = run(tool.cmd, tool.magick ? ['convert', ...args.slice(0, 1), ...args.slice(1)] : args, { timeout: 20000 });
    if (!r.ok) throw new HelperError('capture-failed', `The screenshot could not be prepared (${(r.stderr || r.error || '').trim().split(/\r?\n/).slice(-1)[0] || 'convert failed'}).`);
    const idBin = which('identify');
    const idCmd = idBin || tool.cmd;
    const idArgs = idBin
      ? ['-format', '%w %h', outFile]
      : tool.magick
        ? ['identify', '-format', '%w %h', outFile]
        : [outFile, '-format', '%w %h', 'info:'];
    const id = run(idCmd, idArgs, { timeout: 4000 });
    if (id.ok) {
      const m = /^(\d+)\s+(\d+)/.exec(id.stdout.trim());
      if (m) {
        width = parseInt(m[1], 10);
        height = parseInt(m[2], 10);
      }
    }
  } else if (region.x === vs.x && region.y === vs.y && region.width === vs.width && region.height === vs.height && fmt === 'png' && !savePath) {
    // No ImageMagick: use the raw full-screen capture as-is.
    fs.copyFileSync(rawFile, outFile);
  } else {
    // Without ImageMagick only full-screen PNG captures are possible.
    throw new HelperError('capture-failed', 'Cropping and resizing screenshots needs ImageMagick (convert).');
  }

  let buf;
  try {
    buf = fs.readFileSync(outFile);
  } catch (err) {
    throw new HelperError('capture-failed', 'The screenshot file could not be read: ' + err.message);
  }
  const result = {
    mime: fmt === 'jpeg' ? 'image/jpeg' : `image/${fmt}`,
    width,
    height,
    region,
  };
  if (savePath && savePath.trim()) {
    result.path = outFile;
  } else {
    result.base64 = buf.toString('base64');
  }
  return result;
}

// ---- input (xdotool) -----------------------------------------------------------------

function requireXdotool() {
  const x = which('xdotool');
  if (!x) throw new HelperError('action-failed', 'xdotool is required for mouse and keyboard control on Linux. Install the xdotool package.');
  return x;
}

function xdo(args, timeout = 5000) {
  const r = run(requireXdotool(), args, { timeout });
  return r;
}

async function prepareFocus(hwnd) {
  const norm = normalizeHwnd(hwnd);
  if (!norm) return;
  const dec = String(hwndToDec(norm));
  xdo(['windowraise', dec], 1500);
  xdo(['windowactivate', '--sync', dec], 1500);
  xdo(['windowfocus', '--sync', dec], 1200);
  await sleep(50);
}

const XKEY_MAP = {
  enter: 'Return', return: 'Return', tab: 'Tab', esc: 'Escape', escape: 'Escape', space: 'space', spacebar: 'space',
  backspace: 'BackSpace', delete: 'Delete', del: 'Delete', insert: 'Insert', ins: 'Insert',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right',
  home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next', pgup: 'Prior', pgdn: 'Next',
  printscreen: 'Print', prtsc: 'Print', pause: 'Pause', capslock: 'Caps_Lock',
  plus: 'plus', minus: 'minus', comma: 'comma', period: 'period', dot: 'period', slash: 'slash', backslash: 'backslash',
  semicolon: 'semicolon', apostrophe: 'apostrophe', grave: 'grave', equals: 'equal',
};

function xKeyName(token) {
  const t = String(token).trim().toLowerCase();
  if (XKEY_MAP[t]) return XKEY_MAP[t];
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(t)) return 'F' + t.slice(1);
  return t;
}

function comboToXdotool(keys) {
  const tokens = String(keys || '').toLowerCase().split('+').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) throw new HelperError('bad-args', 'No keys were given.');
  const parts = [];
  for (const tk of tokens) {
    if (['ctrl', 'control', 'ctl'].includes(tk)) parts.push('ctrl');
    else if (['alt', 'option'].includes(tk)) parts.push('alt');
    else if (tk === 'shift') parts.push('shift');
    else if (['win', 'windows', 'cmd', 'command', 'meta', 'super'].includes(tk)) parts.push('super');
    else parts.push(xKeyName(tk));
  }
  return parts.join('+');
}

let savedTextBuffer = null;

function typeWithXdotool(text) {
  // xdotool type handles newlines as Return; tabs as Tab.
  const r = xdo(['type', '--delay', '12', '--', text], 20000);
  if (r.ok) return true;
  // Fallback via clipboard for unusual characters (requires xclip/xsel).
  const xclip = which('xclip');
  const xsel = which('xsel');
  if (xclip) {
    const wp = run(xclip, ['-selection', 'clipboard'], { timeout: 3000, input: text });
    if (wp.ok) {
      xdo(['key', '--clearmodifiers', 'ctrl+v'], 3000);
      return true;
    }
  } else if (xsel) {
    const wp = run(xsel, ['--clipboard', '--input'], { timeout: 3000, input: text });
    if (wp.ok) {
      xdo(['key', '--clearmodifiers', 'ctrl+v'], 3000);
      return true;
    }
  }
  return false;
}

function pointFrom(p, cacheIdDefault) {
  if (p && typeof p === 'object') {
    const eid = strArg(p, 'element', null);
    if (eid) {
      const c = resolveElement(eid);
      return elementCenter(c);
    }
    const nx = numArg(p, 'x');
    const ny = numArg(p, 'y');
    if (nx != null && ny != null) return { x: Math.round(nx), y: Math.round(ny) };
  }
  throw new HelperError('bad-args', 'A point needs x and y, or an element id.');
}

// ---- open allowlist (mirrors the Windows helper) ---------------------------------------

const APP_CANDIDATES = {
  'notepad.exe': ['gedit', 'gnome-text-editor', 'kate', 'mousepad', 'xed', 'pluma', 'leafpad'],
  'calc.exe': ['gnome-calculator', 'kcalc', 'galculator', 'qalculate-gtk', 'mate-calc'],
  'mspaint.exe': ['gimp', 'krita', 'pinta', 'drawing', 'gimp-2.10'],
  'explorer.exe': ['xdg-open'],
  'msedge.exe': ['microsoft-edge', 'microsoft-edge-stable', 'microsoft-edge-beta'],
  'chrome.exe': ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
  'firefox.exe': ['firefox', 'firefox-esr'],
  'winword.exe': ['libreoffice', 'soffice', 'lowriter'],
  'excel.exe': ['libreoffice', 'soffice', 'localc'],
  'powerpnt.exe': ['libreoffice', 'soffice', 'loimpress'],
  'outlook.exe': ['thunderbird', 'evolution'],
  code: ['code', 'codium', 'vscodium', 'code-insiders'],
};
const ALLOWED_EXPLORER_ARGS = new Set(['shell:Downloads', 'shell:Personal', 'shell:My Pictures', 'shell:Desktop', 'ms-settings:']);

function folderForArg(arg) {
  const home = os.homedir();
  switch (arg) {
    case 'shell:Downloads':
      return path.join(home, 'Downloads');
    case 'shell:Personal':
      return path.join(home, 'Documents');
    case 'shell:My Pictures':
      return path.join(home, 'Pictures');
    case 'shell:Desktop':
      return path.join(home, 'Desktop');
    default:
      return null;
  }
}

function spawnDetached(cmd, args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    } catch (e) {
      reject(e);
      return;
    }
    child.on('error', (e) => reject(e));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

async function openTarget(e) {
  const kind = strArg(e, 'kind', '');
  if (kind === 'url') {
    const raw = String(strArg(e, 'url', '') || '').trim();
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new HelperError('bad-target', 'Only http and https links can be opened.');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HelperError('bad-target', 'Only http and https links can be opened.');
    const opener = which('xdg-open') || which('gio');
    if (!opener) throw new HelperError('action-failed', 'No URL opener (xdg-open) was found.');
    try {
      if (path.basename(opener) === 'gio') await spawnDetached(opener, ['open', u.href]);
      else await spawnDetached(opener, [u.href]);
    } catch (err) {
      throw new HelperError('action-failed', `The link could not be opened: ${err.message}`);
    }
    return { method: 'shell-open', target: raw };
  }
  if (kind !== 'app') throw new HelperError('bad-target', 'Unknown open target.');
  const file = String(strArg(e, 'file', '') || '');
  const candidates = APP_CANDIDATES[file];
  if (!candidates) throw new HelperError('bad-target', 'That app is not in the allowlist.');
  const rawArgs = Array.isArray(e.args) ? e.args : [];
  const args = [];
  for (const a of rawArgs) {
    const s = String(a ?? '');
    if (!ALLOWED_EXPLORER_ARGS.has(s)) throw new HelperError('bad-target', 'That launch argument is not allowed.');
    args.push(s);
  }
  const xdg = which('xdg-open');
  let cmd = null;
  let cmdArgs = [];
  if (file === 'explorer.exe') {
    const first = args[0] || '';
    if (first === 'ms-settings:') {
      const settings = ['gnome-control-center', 'systemsettings', 'mate-control-center', 'xfce4-settings-manager'].map(which).find(Boolean);
      if (settings) {
        cmd = settings;
        cmdArgs = [];
      } else if (xdg) {
        cmd = xdg;
        cmdArgs = [os.homedir()];
      }
    } else {
      let folder = os.homedir();
      if (first) {
        const mapped = folderForArg(first);
        if (!mapped) throw new HelperError('bad-target', 'That launch argument is not allowed.');
        folder = fs.existsSync(mapped) ? mapped : os.homedir();
      }
      if (xdg) {
        cmd = xdg;
        cmdArgs = [folder];
      }
    }
  } else {
    if (file === 'winword.exe' || file === 'excel.exe' || file === 'powerpnt.exe') {
      const lo = candidates.map(which).find(Boolean);
      if (lo) {
        cmd = lo;
        cmdArgs = path.basename(lo).startsWith('lo') ? [] : [file === 'winword.exe' ? '--writer' : file === 'excel.exe' ? '--calc' : '--impress'];
      }
    } else {
      const found = candidates.map(which).find(Boolean);
      if (found) {
        cmd = found;
        cmdArgs = [];
      }
    }
  }
  if (!cmd) {
    // Browser-type apps may be registered only as desktop entries; xdg-open can still resolve them by name.
    const desktopName = file.replace(/\.exe$/i, '');
    if (xdg && desktopName && ['msedge', 'chrome', 'firefox'].includes(desktopName)) {
      cmd = xdg;
      cmdArgs = [desktopName === 'msedge' ? 'microsoft-edge' : desktopName === 'chrome' ? 'google-chrome' : 'firefox'];
    }
  }
  if (!cmd) throw new HelperError('action-failed', 'The app is not installed on this computer. Install it, or open it yourself and bind its window.');
  try {
    await spawnDetached(cmd, cmdArgs);
  } catch (err) {
    throw new HelperError('action-failed', `The app could not be started: ${err.message}`);
  }
  return { method: 'shell-open', target: file };
}

// ---- speech ----------------------------------------------------------------------------

let speechProc = null;

function localeForSpeech() {
  const l = (process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en_US').toLowerCase();
  if (l.startsWith('tr')) return 'tr';
  return 'en';
}

async function speak(e) {
  const text = String(strArg(e, 'text', '') || '');
  const voice = String(strArg(e, 'voice', '') || '').trim();
  const rate = Math.max(-10, Math.min(10, intArg(e, 'rate', 0)));
  if (!text.trim()) return { speaking: false };
  const spd = which('spd-say');
  if (spd) {
    const args = ['-r', String(Math.round(rate * 8)), '-l', localeForSpeech()];
    // Speech Dispatcher accepts voice names from "spd-say -L"; unknown names are ignored by the daemon.
    const runSpd = (a) =>
      new Promise((resolve) => {
        const p = spawn(spd, a, { stdio: 'ignore', windowsHide: true });
        p.on('error', () => resolve(false));
        p.on('exit', (code) => resolve(code === 0 || code === null));
      });
    const ok = voice ? await runSpd([...args, '-y', voice, text]) : await runSpd([...args, text]);
    if (ok) return { speaking: true };
  }
  const espeakBin = which('espeak-ng') || which('espeak');
  if (espeakBin) {
    if (speechProc) {
      try {
        speechProc.kill();
      } catch {
        /* ignore */
      }
      speechProc = null;
    }
    const args = ['-s', String(Math.round(175 + rate * 15)), '-v', voice || (localeForSpeech() === 'tr' ? 'tr' : 'en'), text];
    try {
      const p = spawn(espeakBin, args, { stdio: 'ignore', windowsHide: true });
      speechProc = p;
      p.on('error', () => {});
      p.on('exit', () => {
        if (speechProc === p) speechProc = null;
      });
    } catch {
      /* fall through to error below */
    }
    if (speechProc) return { speaking: true };
  }
  if (spd) return { speaking: true };
  throw new HelperError('no-tts', 'Speech output needs speech-dispatcher (spd-say) or espeak-ng on Linux.');
}

function stopSpeaking() {
  const spd = which('spd-say');
  if (spd) run(spd, ['-S'], { timeout: 3000 });
  if (speechProc) {
    try {
      speechProc.kill();
    } catch {
      /* ignore */
    }
    speechProc = null;
  }
}

function listVoices() {
  const voices = [];
  const spd = which('spd-say');
  if (spd) {
    const r = run(spd, ['-L'], { timeout: 3000 });
    if (r.ok) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        const cols = t.split(/\t+/).map((c) => c.trim()).filter(Boolean);
        const name = cols.length > 1 ? cols[0] : t;
        if (name && !/^name$/i.test(name)) voices.push(name);
      }
    }
  }
  const espeakBin = which('espeak-ng') || which('espeak');
  if (voices.length === 0 && espeakBin) {
    const r = run(espeakBin, ['--voices'], { timeout: 3000 });
    if (r.ok) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const cols = line.trim().split(/\s+/);
        if (cols.length >= 4 && cols[0] !== 'Pty') {
          const name = cols[3];
          if (name && !voices.includes(name)) voices.push(name);
        }
      }
    }
  }
  return voices.slice(0, 100);
}

// ---- global keys (push-to-talk / double Esc) via xinput --------------------------------

let hotkeyAccelerator = '';
let hotkeyDoubleEscMs = 700;
let hkTimer = null;
let hkBusy = false;
let hkKeyboardId = null;
let hkKeymap = null;
let hkPrev = {};
let hkEscapeDown = false;
let hkLastEscapeUp = 0;

function buildKeymap() {
  const map = {};
  const r = run('xmodmap', ['-pk'], { timeout: 2500 });
  if (!r.ok) return map;
  for (const line of r.stdout.split(/\r?\n/)) {
    const head = /^\s*(\d+)\s+/.exec(line);
    if (!head) continue;
    const code = head[1];
    const re = /\(([^)]+)\)/g;
    let m;
    while ((m = re.exec(line))) {
      const name = m[1].trim();
      if (name && !(name in map)) map[name] = code;
    }
  }
  return map;
}

function findKeyboardId() {
  const xinput = which('xinput');
  if (!xinput) return null;
  const r = run(xinput, ['--list', '--short'], { timeout: 2500 });
  if (r.ok) {
    const line = r.stdout.split(/\r?\n/).find((l) => /keyboard/i.test(l) && !/slave\s+keyboard/i.test(l));
    if (line) {
      const m = /id=(\d+)/.exec(line);
      if (m) return m[1];
    }
  }
  return null;
}

function pttKeycodes(acc) {
  const map = hkKeymap || {};
  const tokens = String(acc || '').toLowerCase().split('+').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return null;
  const mods = { ctrl: [], shift: [], alt: [], super: [] };
  const modNames = {
    ctrl: ['Control_L', 'Control_R'],
    shift: ['Shift_L', 'Shift_R'],
    alt: ['Alt_L', 'Alt_R', 'Meta_L', 'ISO_Level3_Shift'],
    super: ['Super_L', 'Super_R'],
  };
  let main = null;
  for (const tk of tokens) {
    let mod = null;
    if (['ctrl', 'control', 'ctl', 'commandorcontrol', 'cmdorctrl', 'cmd', 'command'].includes(tk)) mod = tk === 'cmd' || tk === 'command' ? 'super' : 'ctrl';
    else if (['alt', 'option'].includes(tk)) mod = 'alt';
    else if (tk === 'shift') mod = 'shift';
    else if (['win', 'windows', 'meta', 'super'].includes(tk)) mod = 'super';
    if (mod) {
      for (const n of modNames[mod]) if (map[n]) mods[mod].push(map[n]);
      continue;
    }
    const xname = xKeyName(tk);
    const candidates = [xname, xname.charAt(0).toLowerCase() + xname.slice(1), tk];
    for (const c of candidates) {
      if (map[c]) {
        main = map[c];
        break;
      }
    }
    if (!main) {
      // xmodmap prints keysym names like "space", "Return", "a"; uppercase letters are "A".
      const upper = tk.length === 1 ? tk.toUpperCase() : null;
      if (upper && map[upper]) main = map[upper];
    }
  }
  if (!main) return null;
  return { main, ctrl: mods.ctrl, shift: mods.shift, alt: mods.alt, super: mods.super };
}

function pressedSet(stdout) {
  const set = new Set();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^key\[(\d+)\]=(\w+)/.exec(line.trim());
    if (m && m[2].toLowerCase() === 'down') set.add(m[1]);
  }
  return set;
}

async function hotkeyTick() {
  if (hkBusy || !hkKeyboardId || hkTimer === null) return;
  hkBusy = true;
  try {
    const xinput = which('xinput');
    if (!xinput) return;
    const res = await tryRun(xinput, ['query-state', hkKeyboardId], { timeout: 900 });
    if (!res.ok) return;
    const down = pressedSet(res.stdout);
    const anyOf = (codes) => codes.some((c) => down.has(c));
    const map = hkKeymap || {};
    // Double Esc works regardless of push-to-talk setup.
    const escCode = map.Escape || map.Esc;
    if (escCode) {
      const isDown = down.has(escCode);
      if (isDown && !hkEscapeDown) {
        const now = Date.now();
        if (hkLastEscapeUp > 0 && now - hkLastEscapeUp <= hotkeyDoubleEscMs) {
          hkLastEscapeUp = 0;
          emitEvent('double_escape', {});
        }
      } else if (!isDown && hkEscapeDown) {
        hkLastEscapeUp = Date.now();
      }
      hkEscapeDown = isDown;
    }
    if (hotkeyAccelerator) {
      const spec = pttKeycodes(hotkeyAccelerator);
      if (spec) {
        const modsOk = (spec.ctrl.length === 0 || anyOf(spec.ctrl)) && (spec.shift.length === 0 || anyOf(spec.shift)) && (spec.alt.length === 0 || anyOf(spec.alt)) && (spec.super.length === 0 || anyOf(spec.super));
        const isDown = modsOk && down.has(spec.main);
        if (isDown && !hkPrev.ptt) emitEvent('ptt_down', {});
        else if (!isDown && hkPrev.ptt) emitEvent('ptt_up', {});
        hkPrev.ptt = isDown;
      }
    } else if (hkPrev.ptt) {
      hkPrev.ptt = false;
      emitEvent('ptt_up', {});
    }
  } catch {
    /* keep polling quietly */
  } finally {
    hkBusy = false;
  }
}

function ensureHotkeyWatcher() {
  if (IS_MAC || hkTimer !== null) return;
  if (!which('xinput') || !which('xmodmap')) return;
  hkKeyboardId = findKeyboardId();
  if (!hkKeyboardId) return;
  hkKeymap = buildKeymap();
  if (!hkKeymap || Object.keys(hkKeymap).length === 0) return;
  hkTimer = setInterval(() => {
    void hotkeyTick();
  }, 70);
  if (typeof hkTimer.unref === 'function') hkTimer.unref();
}

// ---- dispatch --------------------------------------------------------------------------

async function dispatch(cmd, e) {
  switch (cmd) {
    case 'ping':
      return { pong: true, version: VERSION, pid: process.pid };

    case 'info': {
      return {
        version: VERSION,
        os: `${os.type()} ${os.release()}`,
        user: os.userInfo().username,
        machine: os.hostname(),
        screens: listMonitors(),
        virtualScreen: { ...virtualScreen() },
        locale: Intl.DateTimeFormat().resolvedOptions().locale || process.env.LANG || 'en-US',
      };
    }

    case 'list_windows': {
      const excludePid = intArg(e, 'excludePid', 0);
      return { windows: listWindows(excludePid) };
    }

    case 'foreground': {
      return { window: foregroundWindow(), focused: await focusedInfo() };
    }

    case 'uia_scan':
      return uiaScan(e);

    case 'screenshot':
      return screenshot(e);

    case 'click': {
      const mode = strArg(e, 'mode', 'physical');
      const button = strArg(e, 'button', 'left');
      const count = Math.max(1, Math.min(3, intArg(e, 'count', 1)));
      const elementId = strArg(e, 'elementId', null);
      if (mode === 'uia') {
        const c = resolveElement(elementId);
        const res = await pyCall(PY_ACTION, ['invoke', String(c.pid), c.path, '']);
        if (!res.ok) throw new HelperError(res.code || 'action-failed', res.error || 'The control did not accept the action.');
        await sleep(120);
        const out = { method: res.method || 'invoke', element: c.id, name: c.name };
        out.focused = await focusedInfo();
        out.window = foregroundWindow();
        return out;
      }
      let x;
      let y;
      if (elementId) {
        const c = resolveElement(elementId);
        ({ x, y } = elementCenter(c));
      } else {
        const nx = numArg(e, 'x');
        const ny = numArg(e, 'y');
        if (nx == null || ny == null) throw new HelperError('bad-args', 'click needs an element id or x/y coordinates.');
        x = Math.round(nx);
        y = Math.round(ny);
      }
      await prepareFocus(e.hwnd);
      const btn = button === 'right' ? 3 : button === 'middle' ? 2 : 1;
      const r1 = xdo(['mousemove', '--sync', String(x), String(y)]);
      if (!r1.ok) throw new HelperError('action-failed', `The mouse could not be moved: ${(r1.stderr || r1.error || '').trim()}`);
      const r2 = xdo(['click', '--repeat', String(count), '--delay', '80', String(btn)]);
      if (!r2.ok) throw new HelperError('action-failed', `The click failed: ${(r2.stderr || r2.error || '').trim()}`);
      await sleep(120);
      return {
        method: 'physical-click',
        x,
        y,
        button: button === 'right' || button === 'middle' ? button : 'left',
        count,
        focused: await focusedInfo(),
        window: foregroundWindow(),
      };
    }

    case 'type': {
      const mode = strArg(e, 'mode', 'physical');
      const text = String(strArg(e, 'text', '') ?? '');
      const elementId = strArg(e, 'elementId', null);
      const allowPassword = boolArg(e, 'allowPassword', false);
      const submit = boolArg(e, 'submit', false);
      if (mode === 'uia') {
        if (!elementId) throw new HelperError('bad-args', 'Background typing needs an element id.');
        const c = resolveElement(elementId);
        if (c.password) throw new HelperError('secure-field', 'Skyfall never fills password fields on its own in the background.');
        const res = await pyCall(PY_ACTION, ['setvalue', String(c.pid), c.path, text]);
        if (!res.ok) throw new HelperError(res.code || 'action-failed', res.error || 'Could not set the text.');
        await sleep(100);
        return { method: 'value', element: c.id, value: String(res.value || ''), focused: await focusedInfo() };
      }
      await prepareFocus(e.hwnd);
      if (elementId) {
        const c = resolveElement(elementId);
        const p = elementCenter(c);
        xdo(['mousemove', '--sync', String(p.x), String(p.y)]);
        xdo(['click', '1']);
        await sleep(90);
      }
      const before = await focusedInfo();
      if (before && before.password && !allowPassword) {
        throw new HelperError('secure-field', 'The focused field is a password field. It needs explicit approval before typing.');
      }
      if (!typeWithXdotool(text)) throw new HelperError('action-failed', 'xdotool could not type the text.');
      if (submit) xdo(['key', '--clearmodifiers', 'Return']);
      await sleep(110);
      const after = await focusedInfo();
      const out = { method: 'physical-type', chars: text.length, submitted: submit, focused: after, window: foregroundWindow() };
      if (after && !after.password && typeof after.value === 'string' && after.value) {
        const rb = after.value.replace(/[\r\n]+/g, ' ').slice(0, 160);
        if (rb) out.readback = rb;
      }
      return out;
    }

    case 'press_keys': {
      const keys = String(strArg(e, 'keys', '') || '');
      if (!keys.trim()) throw new HelperError('bad-args', 'No keys were given.');
      await prepareFocus(e.hwnd);
      const combo = comboToXdotool(keys);
      const r = xdo(['key', '--clearmodifiers', combo], 8000);
      if (!r.ok) throw new HelperError('action-failed', `The key combination failed: ${(r.stderr || r.error || '').trim()}`);
      await sleep(110);
      return { method: 'physical-keys', keys, window: foregroundWindow(), focused: await focusedInfo() };
    }

    case 'scroll': {
      const mode = strArg(e, 'mode', 'physical');
      const direction = strArg(e, 'direction', 'down');
      const amount = Math.max(1, Math.min(50, intArg(e, 'amount', 3)));
      const elementId = strArg(e, 'elementId', null);
      if (mode === 'uia') {
        resolveElement(elementId);
        throw new HelperError('no-background-action', 'Scrolling through accessibility is not available on Linux. Switch to Drive mode to scroll with the mouse wheel.');
      }
      await prepareFocus(e.hwnd);
      let x;
      let y;
      if (elementId) {
        const c = resolveElement(elementId);
        ({ x, y } = elementCenter(c));
      } else {
        const nx = numArg(e, 'x');
        const ny = numArg(e, 'y');
        if (nx != null && ny != null) {
          x = Math.round(nx);
          y = Math.round(ny);
        } else {
          ({ x, y } = cursorPos());
        }
      }
      const btn = direction === 'up' ? 4 : direction === 'down' ? 5 : direction === 'left' ? 6 : 7;
      xdo(['mousemove', '--sync', String(x), String(y)]);
      const r = xdo(['click', '--repeat', String(amount), '--delay', '35', String(btn)], 10000);
      if (!r.ok) throw new HelperError('action-failed', `Scrolling failed: ${(r.stderr || r.error || '').trim()}`);
      return { method: 'physical-scroll', x, y, direction, amount };
    }

    case 'hover': {
      const elementId = strArg(e, 'elementId', null);
      const nx = numArg(e, 'x');
      const ny = numArg(e, 'y');
      await prepareFocus(e.hwnd);
      let x;
      let y;
      if (elementId) ({ x, y } = elementCenter(resolveElement(elementId)));
      else if (nx != null && ny != null) {
        x = Math.round(nx);
        y = Math.round(ny);
      } else throw new HelperError('bad-args', 'hover needs an element id or x/y coordinates.');
      const r = xdo(['mousemove', '--sync', String(x), String(y)]);
      if (!r.ok) throw new HelperError('action-failed', `The pointer could not be moved: ${(r.stderr || r.error || '').trim()}`);
      await sleep(160);
      return { method: 'physical-move', x, y };
    }

    case 'drag': {
      if (!e.from || !e.to || typeof e.from !== 'object' || typeof e.to !== 'object') throw new HelperError('bad-args', "drag needs 'from' and 'to'.");
      await prepareFocus(e.hwnd);
      const from = pointFrom(e.from);
      const to = pointFrom(e.to);
      xdo(['mousemove', '--sync', String(from.x), String(from.y)]);
      await sleep(40);
      xdo(['mousedown', '1']);
      const steps = 10;
      for (let i = 1; i <= steps; i++) {
        const x = Math.round(from.x + ((to.x - from.x) * i) / steps);
        const y = Math.round(from.y + ((to.y - from.y) * i) / steps);
        xdo(['mousemove', '--sync', String(x), String(y)], 1500);
        await sleep(15);
      }
      xdo(['mouseup', '1']);
      await sleep(100);
      return { method: 'physical-drag', from: rect(from.x, from.y, 0, 0), to: rect(to.x, to.y, 0, 0) };
    }

    case 'open':
      return openTarget(e);

    case 'set_hotkeys': {
      const acc = String(strArg(e, 'pttAccelerator', '') || '');
      const ms = intArg(e, 'doubleEscMs', 700);
      hotkeyAccelerator = acc;
      hotkeyDoubleEscMs = ms;
      if (!acc && hkPrev.ptt) {
        hkPrev.ptt = false;
        emitEvent('ptt_up', {});
      }
      ensureHotkeyWatcher();
      return { ptt: acc, doubleEscMs: ms };
    }

    case 'speak':
      return speak(e);

    case 'stop_speaking':
      stopSpeaking();
      return { speaking: false };

    case 'voices':
      return { voices: listVoices() };

    case 'quit':
      stopSpeaking();
      return { bye: true, __quit: true };

    default:
      throw new HelperError('unknown-command', `Unknown command: ${cmd}`);
  }
}

async function handleLine(line) {
  let id = null;
  let hasId = false;
  let quitAfter = false;
  try {
    let root;
    try {
      root = JSON.parse(line);
    } catch {
      throw new HelperError('bad-json', 'Request must be JSON.');
    }
    if (!root || typeof root !== 'object' || Array.isArray(root)) throw new HelperError('bad-json', 'Request must be a JSON object.');
    if ('id' in root) {
      id = root.id;
      hasId = true;
    }
    const cmd = typeof root.cmd === 'string' ? root.cmd : '';
    const result = await dispatch(cmd, root);
    if (result && result.__quit) {
      quitAfter = true;
      delete result.__quit;
    }
    const response = { id: hasId ? id : null, ok: true, ...result };
    if (quitAfter) {
      process.stdout.write(JSON.stringify(response) + '\n', () => process.exit(0));
      return;
    }
    writeLine(response);
  } catch (err) {
    if (err instanceof HelperError) {
      writeLine({ id: hasId ? id : null, ok: false, code: err.code, error: err.message });
    } else {
      logErr('command error: ' + (err && err.stack ? err.stack : String(err)));
      writeLine({ id: hasId ? id : null, ok: false, code: 'helper-error', error: (err && err.message) || String(err) });
    }
  }
}

function main() {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    logErr('no DISPLAY is set; window and input commands will fail');
  }
  emitEvent('ready', { version: VERSION, pid: process.pid, platform: process.platform });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(() => handleLine(trimmed)).catch((err) => logErr('queue error: ' + err));
  });
  rl.on('close', () => {
    void chain.finally(() => {
      stopSpeaking();
      if (hkTimer) clearInterval(hkTimer);
      process.exit(0);
    });
  });
  process.on('uncaughtException', (err) => logErr('uncaught: ' + (err && err.stack ? err.stack : String(err))));
  process.on('unhandledRejection', (err) => logErr('unhandled: ' + (err && err.stack ? err.stack : String(err))));
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
}

main();
