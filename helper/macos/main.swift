// Skyfall Helper for macOS. Speaks the same NDJSON protocol on stdin/stdout as the Windows helper:
// one JSON request per line, one JSON response per line, plus asynchronous {"event": ...} lines.
// Built with swiftc (universal binary) in CI / on a Mac; no third-party dependencies.

import Foundation
import AppKit
import ApplicationServices
import CoreGraphics

let HELPER_VERSION = "2.0.0"

struct HelperError: Error {
    let code: String
    let message: String
    init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }
}

let outputLock = NSLock()

func writeLine(_ obj: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(obj),
          let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          var text = String(data: data, encoding: .utf8) else { return }
    text += "\n"
    if let out = text.data(using: .utf8) {
        outputLock.lock()
        FileHandle.standardOutput.write(out)
        outputLock.unlock()
    }
}

func emitEvent(_ name: String, _ data: [String: Any]) {
    writeLine(["event": name, "data": data])
}

func logErr(_ message: String) {
    if let d = ("[helper] " + message + "\n").data(using: .utf8) {
        FileHandle.standardError.write(d)
    }
}

// ---- Argument helpers ------------------------------------------------------------------------

func strArg(_ e: [String: Any], _ name: String, _ def: String? = nil) -> String? {
    if let s = e[name] as? String { return s }
    return def
}
func intArg(_ e: [String: Any], _ name: String, _ def: Int) -> Int {
    if let n = e[name] as? NSNumber { return n.intValue }
    if let s = e[name] as? String, let n = Int(s) { return n }
    return def
}
func boolArg(_ e: [String: Any], _ name: String, _ def: Bool) -> Bool {
    if let n = e[name] as? NSNumber { return n.boolValue }
    if let b = e[name] as? Bool { return b }
    return def
}
func numArg(_ e: [String: Any], _ name: String) -> Double? {
    if let n = e[name] as? NSNumber { return n.doubleValue }
    if let s = e[name] as? String { return Double(s) }
    return nil
}
func dictArg(_ e: [String: Any], _ name: String) -> [String: Any]? {
    return e[name] as? [String: Any]
}
func argArray(_ e: [String: Any], _ name: String) -> [Any]? {
    return e[name] as? [Any]
}

func clean(_ raw: String, _ max: Int = 200) -> String {
    if raw.isEmpty { return "" }
    let collapsed = raw.replacingOccurrences(of: "\r", with: " ")
        .replacingOccurrences(of: "\n", with: " ")
        .replacingOccurrences(of: "\t", with: " ")
        .split(separator: " ", omittingEmptySubsequences: true)
        .joined(separator: " ")
    if collapsed.count <= max { return collapsed }
    return String(collapsed.prefix(max - 1)) + "…"
}

func parseHwnd(_ s: String?) -> UInt32? {
    guard var t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
    if t.hasPrefix("0x") || t.hasPrefix("0X") { t = String(t.dropFirst(2)) }
    return UInt32(t, radix: 16)
}

func hwndString(_ id: UInt32) -> String {
    return "0x" + String(id, radix: 16).uppercased()
}

// ---- Process runner ---------------------------------------------------------------------------

func runProcess(_ path: String, _ args: [String], timeout: Double = 20, cwd: String? = nil) -> (code: Int32, stdout: String, stderr: String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = args
    if let cwd = cwd { p.currentDirectoryURL = URL(fileURLWithPath: cwd) }
    let outPipe = Pipe()
    let errPipe = Pipe()
    p.standardOutput = outPipe
    p.standardError = errPipe
    p.standardInput = FileHandle.nullDevice
    let sem = DispatchSemaphore(value: 0)
    p.terminationHandler = { _ in sem.signal() }
    do {
        try p.run()
    } catch {
        return (-1, "", error.localizedDescription)
    }
    if sem.wait(timeout: .now() + timeout) == .timedOut {
        p.terminate()
        _ = sem.wait(timeout: .now() + 1)
    }
    let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
    let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
    return (p.terminationStatus, String(data: outData, encoding: .utf8) ?? "", String(data: errData, encoding: .utf8) ?? "")
}

// ---- Accessibility helpers --------------------------------------------------------------------

func axRaw(_ el: AXUIElement, _ attr: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
    return err == .success ? value : nil
}

func cfString(_ v: CFTypeRef?) -> String {
    guard let v = v else { return "" }
    let tid = CFGetTypeID(v)
    if tid == CFStringGetTypeID() { return (v as! String) }
    if tid == CFNumberGetTypeID() { return (v as! NSNumber).stringValue }
    if tid == CFBooleanGetTypeID() { return (v as! NSNumber).boolValue ? "1" : "0" }
    return ""
}

func axString(_ el: AXUIElement, _ attr: String) -> String {
    return cfString(axRaw(el, attr))
}

func axBool(_ el: AXUIElement, _ attr: String, _ def: Bool) -> Bool {
    guard let v = axRaw(el, attr) else { return def }
    let tid = CFGetTypeID(v)
    if tid == CFBooleanGetTypeID() { return (v as! NSNumber).boolValue }
    if tid == CFNumberGetTypeID() { return (v as! NSNumber).boolValue }
    return def
}

func axArray(_ v: CFTypeRef?) -> [AXUIElement] {
    guard let v = v, CFGetTypeID(v) == CFArrayGetTypeID() else { return [] }
    let arr = v as! [AnyObject]
    var out: [AXUIElement] = []
    for item in arr {
        if CFGetTypeID(item) == AXUIElementGetTypeID() {
            out.append(item as! AXUIElement)
        }
    }
    return out
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    return axArray(axRaw(el, kAXChildrenAttribute as String))
}

func axPointAttr(_ el: AXUIElement, _ attr: String) -> CGPoint? {
    guard let v = axRaw(el, attr), CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    var p = CGPoint.zero
    if AXValueGetValue(v as! AXValue, .cgPoint, &p) { return p }
    return nil
}

func axSizeAttr(_ el: AXUIElement, _ attr: String) -> CGSize? {
    guard let v = axRaw(el, attr), CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    var s = CGSize.zero
    if AXValueGetValue(v as! AXValue, .cgSize, &s) { return s }
    return nil
}

func axFrame(_ el: AXUIElement) -> CGRect? {
    guard let p = axPointAttr(el, kAXPositionAttribute as String),
          let s = axSizeAttr(el, kAXSizeAttribute as String) else { return nil }
    if s.width <= 0 || s.height <= 0 { return nil }
    return CGRect(x: p.x, y: p.y, width: s.width, height: s.height)
}

func axActionNames(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    if AXUIElementCopyActionNames(el, &names) == .success, let list = names as? [String] {
        return list
    }
    return []
}

func axValueSettable(_ el: AXUIElement) -> Bool {
    var settable: DarwinBoolean = false
    let err = AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable)
    return err == .success && settable.boolValue
}

func axValueString(_ el: AXUIElement) -> String {
    guard let v = axRaw(el, kAXValueAttribute as String) else { return "" }
    let tid = CFGetTypeID(v)
    if tid == CFStringGetTypeID() { return v as! String }
    if tid == CFNumberGetTypeID() { return (v as! NSNumber).stringValue }
    return ""
}

func rawRole(_ el: AXUIElement) -> String {
    return axString(el, kAXRoleAttribute as String)
}

func normRole(_ axRole: String) -> String {
    switch axRole {
    case "AXButton": return "Button"
    case "AXCheckBox": return "CheckBox"
    case "AXRadioButton": return "RadioButton"
    case "AXPopUpButton": return "ComboBox"
    case "AXComboBox": return "ComboBox"
    case "AXMenuButton": return "ComboBox"
    case "AXTextField", "AXTextArea", "AXSecureTextField": return "Edit"
    case "AXLink": return "Hyperlink"
    case "AXMenuItem", "AXMenuBarItem": return "MenuItem"
    case "AXTab": return "TabItem"
    case "AXSlider": return "Slider"
    case "AXIncrementor": return "Spinner"
    case "AXStaticText": return "Text"
    case "AXImage": return "Image"
    case "AXGroup": return "Group"
    case "AXScrollArea", "AXSplitGroup", "AXSheet": return "Pane"
    case "AXRow": return "ListItem"
    default:
        return axRole.hasPrefix("AX") ? String(axRole.dropFirst(2)) : axRole
    }
}

func isPasswordElement(_ el: AXUIElement) -> Bool {
    let role = rawRole(el)
    let sub = axString(el, kAXSubroleAttribute as String)
    return role == "AXSecureTextField" || sub == "AXSecureTextField"
}

func isTrusted() -> Bool {
    return AXIsProcessTrusted()
}

let interactiveRoles: Set<String> = ["Button", "CheckBox", "RadioButton", "ComboBox", "Edit", "Hyperlink", "ListItem", "MenuItem", "TabItem", "Slider", "Spinner", "SplitButton"]
let probeRoles: Set<String> = ["Group", "Pane", "Image", "Custom"]

func focusedValue() -> Any {
    if let f = focusedInfo() { return f }
    return NSNull()
}

func focusedInfo() -> [String: Any]? {
    let sys = AXUIElementCreateSystemWide()
    guard let v = axRaw(sys, kAXFocusedUIElementAttribute as String), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    let el = v as! AXUIElement
    let axRole = rawRole(el)
    if axRole.isEmpty { return nil }
    let pw = isPasswordElement(el)
    let role = normRole(axRole)
    var name = clean(axString(el, kAXTitleAttribute as String), 120)
    if name.isEmpty { name = clean(axString(el, kAXDescriptionAttribute as String), 120) }
    if name.isEmpty { name = clean(axString(el, kAXPlaceholderValueAttribute as String), 120) }
    let rawValue = axValueString(el)
    let value: Any = rawValue.isEmpty ? NSNull() : clean(pw ? "••••" : rawValue, 160)
    return [
        "role": role,
        "name": name,
        "value": value,
        "password": pw,
        "hwnd": NSNull()
    ]
}

// ---- Window list ------------------------------------------------------------------------------

struct WinInfo {
    let id: UInt32
    let pid: pid_t
    let owner: String
    let title: String
    let bounds: CGRect
    let layer: Int
    let onscreen: Bool
    let alpha: Double
}

func cgWindows(_ option: CGWindowListOption) -> [WinInfo] {
    guard let raw = CGWindowListCopyWindowInfo(option, kCGNullWindowID) as? [[String: Any]] else { return [] }
    var out: [WinInfo] = []
    for d in raw {
        guard let number = (d[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
              let pidNum = d[kCGWindowOwnerPID as String] as? NSNumber,
              let layerNum = d[kCGWindowLayer as String] as? NSNumber,
              let bounds = d[kCGWindowBounds as String] as? [String: Any] else { continue }
        let x = (bounds["X"] as? NSNumber)?.doubleValue ?? 0
        let y = (bounds["Y"] as? NSNumber)?.doubleValue ?? 0
        let w = (bounds["Width"] as? NSNumber)?.doubleValue ?? 0
        let h = (bounds["Height"] as? NSNumber)?.doubleValue ?? 0
        let owner = d[kCGWindowOwnerName as String] as? String ?? ""
        let title = d[kCGWindowName as String] as? String ?? ""
        let onscreen = (d[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
        let alpha = (d[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
        out.append(WinInfo(id: number, pid: pid_t(pidNum.int32Value), owner: owner, title: title,
                           bounds: CGRect(x: x, y: y, width: w, height: h), layer: layerNum.intValue,
                           onscreen: onscreen, alpha: alpha))
    }
    return out
}

func findCGWindow(_ id: UInt32, includeOffscreen: Bool) -> WinInfo? {
    let opts: CGWindowListOption = includeOffscreen ? [.optionAll] : [.optionOnScreenOnly, .excludeDesktopElements]
    if let hit = cgWindows(opts).first(where: { $0.id == id }) { return hit }
    // A window may sit on another Space; CGWindowListCopyWindowInfo(.optionAll) still knows it.
    return cgWindows([.optionAll]).first(where: { $0.id == id })
}

func axAppWindows(_ pid: pid_t) -> [AXUIElement] {
    let app = AXUIElementCreateApplication(pid)
    return axArray(axRaw(app, kAXWindowsAttribute as String))
}

func findAXWindow(pid: pid_t, title: String, bounds: CGRect) -> AXUIElement? {
    let windows = axAppWindows(pid)
    if windows.isEmpty { return nil }
    var best: AXUIElement?
    var bestScore = Double.greatestFiniteMagnitude
    for w in windows {
        var score = 0.0
        if let f = axFrame(w) {
            score += abs(f.minX - bounds.minX) + abs(f.minY - bounds.minY) + abs(f.width - bounds.width) + abs(f.height - bounds.height)
        } else {
            score += 500
        }
        let t = axString(w, kAXTitleAttribute as String)
        if !title.isEmpty && !t.isEmpty && t == title { score -= 40 } else if !title.isEmpty && !t.isEmpty { score += 60 }
        // Prefer the main/focused window slightly on a tie.
        if axBool(w, kAXMainAttribute as String, false) { score -= 2 }
        if score < bestScore {
            bestScore = score
            best = w
        }
    }
    if let b = best, let f = axFrame(b) {
        let delta = abs(f.minX - bounds.minX) + abs(f.minY - bounds.minY) + abs(f.width - bounds.width) + abs(f.height - bounds.height)
        if delta > 160 && bestScore > 140 { return nil }
    }
    return best
}

func resolvedTitle(_ w: WinInfo) -> String {
    if !w.title.isEmpty { return w.title }
    // Window names are hidden without Screen Recording permission; ask the app through AX instead.
    if let axWin = findAXWindow(pid: w.pid, title: "", bounds: w.bounds) {
        let t = axString(axWin, kAXTitleAttribute as String)
        if !t.isEmpty { return t }
    }
    return ""
}

func windowDict(_ w: WinInfo) -> [String: Any] {
    let title = resolvedTitle(w)
    return [
        "hwnd": hwndString(w.id),
        "title": title,
        "process": w.owner,
        "pid": Int(w.pid),
        "bounds": ["x": Int(w.bounds.minX.rounded()), "y": Int(w.bounds.minY.rounded()), "width": Int(w.bounds.width.rounded()), "height": Int(w.bounds.height.rounded())]
    ]
}

let ignoredOwners: Set<String> = ["Window Server", "Dock", "SystemUIServer", "Control Center", "Spotlight", "Notification Center", "Skyfall", "Electron"]

func listWindows(excludePid: Int) -> [[String: Any]] {
    var out: [[String: Any]] = []
    for w in cgWindows([.optionOnScreenOnly, .excludeDesktopElements]) {
        if out.count >= 60 { break }
        if w.layer != 0 || !w.onscreen || w.alpha <= 0.01 { continue }
        if w.pid <= 0 || w.pid == pid_t(excludePid) { continue }
        if w.bounds.width < 90 || w.bounds.height < 60 { continue }
        if ignoredOwners.contains(w.owner) { continue }
        let title = resolvedTitle(w)
        if title.isEmpty { continue }
        out.append(windowDict(w))
    }
    return out
}

func foregroundInfo() -> [String: Any] {
    var win: WinInfo?
    if let app = NSWorkspace.shared.frontmostApplication {
        let pid = app.processIdentifier
        win = cgWindows([.optionOnScreenOnly, .excludeDesktopElements]).first(where: { $0.pid == pid && $0.layer == 0 && $0.onscreen && $0.bounds.width >= 90 && $0.bounds.height >= 60 })
        if win == nil {
            let vs = screenInfo().virtual
            let vx = CGFloat((vs["x"] as? Int) ?? 0)
            let vy = CGFloat((vs["y"] as? Int) ?? 0)
            let vw = CGFloat((vs["width"] as? Int) ?? 0)
            let vh = CGFloat((vs["height"] as? Int) ?? 0)
            win = WinInfo(id: 0, pid: pid, owner: app.localizedName ?? app.bundleIdentifier ?? "App", title: app.localizedName ?? "", bounds: CGRect(x: vx, y: vy, width: vw, height: vh), layer: 0, onscreen: true, alpha: 1)
        }
    }
    let winValue: Any = win.map { windowDict($0) as Any } ?? NSNull()
    return [
        "window": winValue,
        "focused": focusedValue()
    ]
}

// ---- Screen info ------------------------------------------------------------------------------

func screenInfo() -> (screens: [[String: Any]], virtual: [String: Any]) {
    let list = NSScreen.screens
    let mainH = list.first?.frame.height ?? 0
    var screens: [[String: Any]] = []
    var minX = 0.0, minY = 0.0, maxX = 0.0, maxY = 0.0
    var first = true
    for (i, s) in list.enumerated() {
        let f = s.frame
        let x = f.minX
        let y = mainH - f.maxY
        let rect: [String: Any] = ["x": Int(x.rounded()), "y": Int(y.rounded()), "width": Int(f.width.rounded()), "height": Int(f.height.rounded())]
        let name = s.localizedName ?? "Display \(i + 1)"
        screens.append(["label": name, "primary": i == 0, "bounds": rect])
        if first {
            minX = x; minY = y; maxX = x + f.width; maxY = y + f.height; first = false
        } else {
            minX = min(minX, x); minY = min(minY, y); maxX = max(maxX, x + f.width); maxY = max(maxY, y + f.height)
        }
    }
    let virtual: [String: Any] = ["x": Int(minX.rounded()), "y": Int(minY.rounded()), "width": Int((maxX - minX).rounded()), "height": Int((maxY - minY).rounded())]
    return (screens, virtual)
}

// ---- Element cache ----------------------------------------------------------------------------

struct CachedEl {
    let id: String
    let num: Int
    let el: AXUIElement
    let pid: pid_t
    let role: String
    let name: String
    let value: String
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let enabled: Bool
    let focused: Bool
    let password: Bool
    let patterns: [String]
    let winId: UInt32
}

var cache: [CachedEl] = []
var byId: [String: CachedEl] = [:]

func patternsFor(_ el: AXUIElement, role: String) -> [String] {
    let actions = axActionNames(el)
    let press = actions.contains("AXPress")
    let settable = axValueSettable(el)
    var out: [String] = []
    switch role {
    case "Button", "Link", "MenuItem":
        if press { out.append("invoke") }
    case "Hyperlink":
        if press { out.append("invoke") }
    case "CheckBox":
        if press { out.append("toggle") }
    case "RadioButton":
        if press { out.append("select") }
    case "TabItem":
        if press { out.append("select") }
    case "ComboBox":
        if actions.contains("AXShowMenu") || press { out.append("expand") }
        if settable { out.append("value") }
    case "Edit", "Slider", "Spinner":
        if settable { out.append("value") }
    case "ListItem":
        if press { out.append("invoke") }
    default:
        if press { out.append("invoke") }
    }
    if actions.contains("AXScrollToVisible") { out.append("scrollItem") }
    return out
}

func resolveElement(_ id: String?) throws -> CachedEl {
    let key = (id ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if key.isEmpty { throw HelperError("bad-element", "No element id was given.") }
    guard let hit = byId[key.lowercased()] else {
        throw HelperError("stale-element", "Element '\(key)' is not in the latest scan. Call look again and use a fresh id.")
    }
    return hit
}

func elementCenter(_ c: CachedEl) throws -> (Int, Int) {
    if let f = axFrame(c.el) {
        return (Int((f.minX + f.width / 2).rounded()), Int((f.minY + f.height / 2).rounded()))
    }
    if c.w >= 1 && c.h >= 1 {
        return (Int((c.x + c.w / 2).rounded()), Int((c.y + c.h / 2).rounded()))
    }
    throw HelperError("stale-element", "Element '\(c.id)' is no longer available. Call look again.")
}

func scanWindow(hwnd: UInt32?, maxElements: Int, includeText: Bool) throws -> [String: Any] {
    let started = Date()
    var win: WinInfo
    if let h = hwnd, h != 0 {
        guard let found = findCGWindow(h, includeOffscreen: true) else {
            throw HelperError("window-gone", "The window is no longer open.")
        }
        if !found.onscreen {
            throw HelperError("window-minimized", "The window is minimized. Restore it first, or unbind it and act on the visible app.")
        }
        win = found
    } else {
        let fg = foregroundInfo()
        guard let wd = fg["window"] as? [String: Any], let hstr = wd["hwnd"] as? String, let hid = parseHwnd(hstr), let found = findCGWindow(hid, includeOffscreen: false) else {
            throw HelperError("no-window", "No foreground window is available.")
        }
        win = found
    }
    let title = resolvedTitle(win)
    let pid = win.pid
    cache = []
    byId = [:]
    var texts: [String] = []
    var textSet: Set<String> = []
    var truncated = false

    guard let root = findAXWindow(pid: pid, title: title, bounds: win.bounds) else {
        let ms = Int(Date().timeIntervalSince(started) * 1000)
        return ["hwnd": hwndString(win.id), "title": title, "process": win.owner, "elements": [], "texts": [], "focused": focusedValue(), "truncated": false, "scanMs": ms]
    }
    let rootFrame = axFrame(root)
    let rootW = Double(rootFrame?.width ?? 0)
    let rootH = Double(rootFrame?.height ?? 0)

    struct Candidate {
        let el: AXUIElement
        let role: String
        let name: String
        let value: String
        let x: Int
        let y: Int
        let w: Int
        let h: Int
        let enabled: Bool
        let focused: Bool
        let password: Bool
        let patterns: [String]
    }

    var candidates: [Candidate] = []
    let maxVisited = 1500
    let maxDepth = 16
    let budget: TimeInterval = 1.3
    var visited = 0
    var stopProbing = false
    var stack: [(AXUIElement, Int)] = []
    let rootKids = Array(axChildren(root).prefix(120))
    for k in rootKids.reversed() { stack.append((k, 1)) }

    while let (el, depth) = stack.popLast() {
        if visited >= maxVisited || Date().timeIntervalSince(started) > budget {
            truncated = true
            break
        }
        visited += 1
        let axRole = rawRole(el)
        if axRole.isEmpty { continue }
        guard let frame = axFrame(el) else { continue }
        let x = Double(frame.minX), y = Double(frame.minY), w = Double(frame.width), h = Double(frame.height)
        if w < 2 || h < 2 { continue }
        let role = normRole(axRole)
        let sub = axString(el, kAXSubroleAttribute as String)
        let isTextRole = role == "Text" || role == "Heading"
        var name = clean(axString(el, kAXTitleAttribute as String), 200)
        if name.isEmpty { name = clean(axString(el, kAXDescriptionAttribute as String), 200) }
        if name.isEmpty && role == "Edit" { name = clean(axString(el, kAXPlaceholderValueAttribute as String), 200) }
        let pw = axRole == "AXSecureTextField" || sub == "AXSecureTextField"

        var interactive = interactiveRoles.contains(role) || role == "TextArea" || axRole == "AXTextArea"
        if axRole == "AXTextArea" { interactive = true }
        if !interactive && probeRoles.contains(role) && !stopProbing && !name.isEmpty {
            let frac = (rootW > 0 && rootH > 0) ? (w * h) / (rootW * rootH) : 0
            if frac < 0.7 {
                let actions = axActionNames(el)
                if actions.contains("AXPress") { interactive = true }
            }
            if Date().timeIntervalSince(started) > budget / 2 { stopProbing = true }
        }
        // Rows often mirror inner buttons/text; keep them only when they look clickable.
        if role == "ListItem" {
            let actions = axActionNames(el)
            if !actions.contains("AXPress") && !actions.contains("AXShowMenu") { interactive = false }
        }

        if interactive {
            let value = (role == "Edit" || role == "ComboBox" || role == "Slider" || role == "Spinner") && !pw ? clean(axValueString(el), 240) : ""
            var patterns = patternsFor(el, role: role)
            if patterns.isEmpty && role == "Edit" && !axValueSettable(el) { patterns = [] }
            let enabled = axBool(el, kAXEnabledAttribute as String, true)
            let focused = axBool(el, kAXFocusedAttribute as String, false)
            if name.isEmpty && pw { name = "Password" }
            candidates.append(Candidate(el: el, role: role, name: name, value: value, x: Int(x.rounded()), y: Int(y.rounded()), w: Int(w.rounded()), h: Int(h.rounded()), enabled: enabled, focused: focused, password: pw, patterns: patterns))
        } else if includeText && (isTextRole || role == "ToolTip" || role == "StaticText") {
            let tv = clean(axValueString(el), 200)
            let tname = name.isEmpty ? tv : name
            if tname.count >= 1 && tname.count <= 160 && !textSet.contains(tname) && texts.count < 90 {
                textSet.insert(tname)
                texts.append(tname)
            }
        }

        if depth < maxDepth {
            let kids = Array(axChildren(el).prefix(80))
            if !kids.isEmpty {
                for k in kids.reversed() { stack.append((k, depth + 1)) }
            }
        }
    }

    candidates.sort { a, b in
        let ay = a.y / 12, by = b.y / 12
        if ay != by { return ay < by }
        if a.x != b.x { return a.x < b.x }
        return a.y < b.y
    }

    var seen: Set<String> = []
    let limit = max(10, min(260, maxElements))
    var elements: [[String: Any]] = []
    var num = 0
    for c in candidates {
        let key = "\(c.role)|\(c.name)|\(c.x)|\(c.y)|\(c.w)|\(c.h)"
        if seen.contains(key) { continue }
        seen.insert(key)
        if num >= limit { truncated = true; break }
        num += 1
        let id = "n\(num)"
        let cached = CachedEl(id: id, num: num, el: c.el, pid: pid, role: c.role, name: c.name, value: c.value, x: Double(c.x), y: Double(c.y), w: Double(c.w), h: Double(c.h), enabled: c.enabled, focused: c.focused, password: c.password, patterns: c.patterns, winId: win.id)
        cache.append(cached)
        byId[id] = cached
        var d: [String: Any] = [
            "id": id, "num": num, "role": c.role, "name": c.name,
            "bounds": ["x": c.x, "y": c.y, "width": c.w, "height": c.h],
            "enabled": c.enabled, "focused": c.focused, "password": c.password, "patterns": c.patterns
        ]
        if !c.value.isEmpty { d["value"] = c.value }
        elements.append(d)
    }
    let ms = Int(Date().timeIntervalSince(started) * 1000)
    return [
        "hwnd": hwndString(win.id), "title": title, "process": win.owner,
        "elements": elements, "texts": texts,
        "focused": focusedValue(), "truncated": truncated, "scanMs": ms
    ]
}

// ---- Activation & input -----------------------------------------------------------------------

func activateWindow(_ hwnd: UInt32?, timeoutMs: useconds_t = 90_000) {
    if let h = hwnd, let w = findCGWindow(h, includeOffscreen: false), w.pid > 0 {
        if let app = NSRunningApplication(processIdentifier: w.pid) {
            if #available(macOS 14.0, *) {
                app.activate()
            } else {
                app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
            }
            usleep(timeoutMs)
        }
    }
}

func postMouse(_ type: CGEventType, _ pt: CGPoint, _ button: CGMouseButton, clickState: Int64 = 1) {
    if let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: pt, mouseButton: button) {
        ev.setIntegerValueField(.mouseEventClickState, value: clickState)
        ev.post(tap: .cghidEventTap)
    }
}

func mouseButtonTypes(_ button: String) -> (CGMouseButton, CGEventType, CGEventType) {
    switch button {
    case "right": return (.right, .rightMouseDown, .rightMouseUp)
    case "middle": return (.center, .otherMouseDown, .otherMouseUp)
    default: return (.left, .leftMouseDown, .leftMouseUp)
    }
}

func clickAt(_ x: Int, _ y: Int, button: String, count: Int) {
    let pt = CGPoint(x: x, y: y)
    CGWarpMouseCursorPosition(pt)
    let (b, down, up) = mouseButtonTypes(button)
    for i in 0..<max(1, count) {
        postMouse(down, pt, b, clickState: Int64(i + 1))
        usleep(35_000)
        postMouse(up, pt, b, clickState: Int64(i + 1))
        if i < count - 1 { usleep(70_000) }
    }
}

func scrollAt(_ x: Int, _ y: Int, direction: String, amount: Int) {
    let pt = CGPoint(x: x, y: y)
    CGWarpMouseCursorPosition(pt)
    let (b, down, up) = mouseButtonTypes("left")
    _ = b; _ = down; _ = up
    var dy: Int32 = 0
    var dx: Int32 = 0
    let n = max(1, amount)
    switch direction {
    case "up": dy = Int32(n)
    case "down": dy = -Int32(n)
    case "left": dx = -Int32(n)
    case "right": dx = Int32(n)
    default: dy = -Int32(n)
    }
    if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
        ev.post(tap: .cghidEventTap)
    }
}

func dragFromTo(_ from: CGPoint, _ to: CGPoint) {
    CGWarpMouseCursorPosition(from)
    postMouse(.leftMouseDown, from, .left)
    let steps = 12
    for i in 1...steps {
        let t = CGFloat(i) / CGFloat(steps)
        let p = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
        postMouse(.leftMouseDragged, p, .left)
        usleep(18_000)
    }
    postMouse(.leftMouseUp, to, .left)
}

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20,
    "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30,
    "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40,
    ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
    "backspace": 51, "esc": 53, "capslock": 57, "f17": 64, "f18": 79, "f19": 80, "f20": 90,
    "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103, "f13": 105,
    "f16": 106, "f14": 107, "f10": 109, "f12": 111, "f15": 113, "help": 114, "home": 115,
    "pageup": 116, "delete": 117, "f4": 118, "end": 119, "f2": 120, "pagedown": 121, "f1": 122,
    "left": 123, "right": 124, "down": 125, "up": 126
]

func parseCombo(_ combo: String) throws -> (key: CGKeyCode, flags: CGEventFlags) {
    var s = combo.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if s.isEmpty { throw HelperError("bad-key", "Empty key combination.") }
    var tokens: [String] = []
    // Keep a trailing "+" key (e.g. "ctrl++") as its own token.
    if s.hasSuffix("++") {
        s = String(s.dropLast(2))
        tokens = s.split(separator: "+").map { String($0) }
        tokens.append("+")
    } else {
        tokens = s.split(separator: "+").map { String($0) }
    }
    tokens = tokens.map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    if tokens.isEmpty { throw HelperError("bad-key", "Empty key combination.") }
    var flags: CGEventFlags = []
    var keyToken = tokens.removeLast()
    for t in tokens {
        switch t {
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "option": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        case "win", "cmd", "command", "meta", "super": flags.insert(.maskCommand)
        default: throw HelperError("bad-key", "Unknown modifier: \(t)")
        }
    }
    if keyToken == "plus" { keyToken = "+" }
    if keyToken.count >= 2 && keyToken.hasPrefix("f"), let n = Int(keyToken.dropFirst()), n >= 1, n <= 20 {
        if let code = keyCodes[keyToken] {
            return (code, flags)
        }
        _ = n
    }
    if keyToken == "+" {
        flags.insert(.maskShift)
        return (24, flags)
    }
    if let code = keyCodes[keyToken] {
        return (code, flags)
    }
    throw HelperError("bad-key", "Unknown key name: \(keyToken)")
}

func postKey(_ code: CGKeyCode, _ flags: CGEventFlags, down: Bool) {
    if let ev = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) {
        ev.flags = flags
        ev.post(tap: .cghidEventTap)
    }
}

func pressCombo(_ combo: String) throws {
    let (code, flags) = try parseCombo(combo)
    postKey(code, flags, down: true)
    usleep(18_000)
    postKey(code, flags, down: false)
}

func pasteText(_ text: String) {
    if text.isEmpty { return }
    let pb = NSPasteboard.general
    let old = pb.string(forType: .string)
    pb.clearContents()
    pb.setString(text, forType: .string)
    postKey(9, .maskCommand, down: true)
    usleep(20_000)
    postKey(9, .maskCommand, down: false)
    usleep(160_000)
    if let old = old {
        pb.clearContents()
        pb.setString(old, forType: .string)
    }
}

// ---- Shell open -------------------------------------------------------------------------------

let allowedExecutables: Set<String> = [
    "notepad.exe", "calc.exe", "mspaint.exe", "explorer.exe", "msedge.exe", "chrome.exe", "firefox.exe",
    "winword.exe", "excel.exe", "powerpnt.exe", "outlook.exe", "code"
]
let allowedExplorerArgs: Set<String> = ["shell:Downloads", "shell:Personal", "shell:My Pictures", "shell:Desktop", "ms-settings:"]

func homeSub(_ name: String) -> String {
    return (NSHomeDirectory() as NSString).appendingPathComponent(name)
}

func macAppName(_ file: String) -> String? {
    switch file {
    case "notepad.exe": return "TextEdit"
    case "calc.exe": return "Calculator"
    case "mspaint.exe": return "Preview"
    case "msedge.exe": return "Microsoft Edge"
    case "chrome.exe": return "Google Chrome"
    case "firefox.exe": return "Firefox"
    case "winword.exe": return "Microsoft Word"
    case "excel.exe": return "Microsoft Excel"
    case "powerpnt.exe": return "Microsoft PowerPoint"
    case "outlook.exe": return "Microsoft Outlook"
    case "code": return "Visual Studio Code"
    default: return nil
    }
}

func openTarget(_ e: [String: Any]) throws -> [String: Any] {
    let kind = strArg(e, "kind", "") ?? ""
    var openArgs: [String] = []
    var target = ""
    if kind == "url" {
        let raw = strArg(e, "url", "") ?? ""
        guard let u = URL(string: raw), let scheme = u.scheme?.lowercased(), (scheme == "http" || scheme == "https"), u.host != nil else {
            throw HelperError("bad-target", "Only http and https links can be opened.")
        }
        openArgs = [raw]
        target = raw
    } else if kind == "app" {
        let file = strArg(e, "file", "") ?? ""
        guard allowedExecutables.contains(file) else {
            throw HelperError("bad-target", "That app is not in the allowlist.")
        }
        var args: [String] = []
        if let arr = argArray(e, "args") {
            for a in arr {
                let s = (a as? String) ?? ""
                guard allowedExplorerArgs.contains(s) else {
                    throw HelperError("bad-target", "That launch argument is not allowed.")
                }
                args.append(s)
            }
        }
        target = file
        if file == "explorer.exe" {
            if args.isEmpty {
                openArgs = [NSHomeDirectory()]
            } else {
                let a = args[0]
                switch a {
                case "shell:Downloads": openArgs = [homeSub("Downloads")]
                case "shell:Personal": openArgs = [homeSub("Documents")]
                case "shell:My Pictures": openArgs = [homeSub("Pictures")]
                case "shell:Desktop": openArgs = [homeSub("Desktop")]
                case "ms-settings:": openArgs = ["x-apple.systempreferences:"]
                default: throw HelperError("bad-target", "That launch argument is not allowed.")
                }
            }
        } else if let appName = macAppName(file) {
            if file != "code" && !args.isEmpty { throw HelperError("bad-target", "That launch argument is not allowed.") }
            openArgs = ["-a", appName]
        } else {
            throw HelperError("bad-target", "That app is not in the allowlist.")
        }
    } else {
        throw HelperError("bad-target", "Unknown open target.")
    }
    let res = runProcess("/usr/bin/open", openArgs, timeout: 10)
    if res.code != 0 {
        let msg = (res.stderr + " " + res.stdout).trimmingCharacters(in: .whitespacesAndNewlines)
        throw HelperError("bad-target", msg.isEmpty ? "The app or link could not be opened." : clean(msg, 220))
    }
    return ["method": "shell-open", "target": target]
}

// ---- Speech -----------------------------------------------------------------------------------

var speechProcess: Process?

func stopSpeaking() {
    if let p = speechProcess, p.isRunning {
        p.terminate()
    }
    speechProcess = nil
}

func speak(_ text: String, voice: String, rate: Int) throws {
    stopSpeaking()
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/say")
    var args: [String] = []
    if !voice.isEmpty { args += ["-v", voice] }
    let wpm = max(80, min(400, 180 + rate * 15))
    args += ["-r", String(wpm), trimmed]
    p.arguments = args
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    p.standardInput = FileHandle.nullDevice
    do {
        try p.run()
    } catch {
        throw HelperError("no-tts", "macOS speech is not available: \(error.localizedDescription)")
    }
    speechProcess = p
}

func listVoices() -> [String] {
    let res = runProcess("/usr/bin/say", ["-v", "?"], timeout: 8)
    if res.code != 0 { return [] }
    var out: [String] = []
    var seen: Set<String> = []
    for line in res.stdout.split(separator: "\n") {
        let raw = String(line)
        if raw.hasPrefix("Name") { continue }
        guard let hash = raw.firstIndex(of: "#") else { continue }
        let left = String(raw[..<hash]).trimmingCharacters(in: .whitespaces)
        // The locale column looks like en_US or en-US; everything before it is the voice name.
        let parts = left.split(separator: " ", omittingEmptySubsequences: true).map(String.init)
        guard parts.count >= 2 else { continue }
        let locale = parts.last!
        let isLocale = locale.range(of: "^[A-Za-z]{2,3}[_-][A-Za-z]{2,4}$", options: .regularExpression) != nil
        let name = isLocale ? parts.dropLast().joined(separator: " ") : parts.joined(separator: " ")
        if name.isEmpty || seen.contains(name) { continue }
        seen.insert(name)
        out.append(name)
    }
    return out
}

// ---- Screenshot -------------------------------------------------------------------------------

func tempShotPath(_ tag: String) -> String {
    let dir = (NSTemporaryDirectory() as NSString).appendingPathComponent("skyfall-helper-\(getpid())")
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: nil)
    return (dir as NSString).appendingPathComponent("shot-\(tag).png")
}

func imageSize(_ path: String) -> (Int, Int) {
    let res = runProcess("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", path], timeout: 10)
    var w = 0, h = 0
    for line in res.stdout.split(separator: "\n") {
        let s = line.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("pixelWidth:") { w = Int(s.replacingOccurrences(of: "pixelWidth:", with: "").trimmingCharacters(in: .whitespaces)) ?? 0 }
        if s.hasPrefix("pixelHeight:") { h = Int(s.replacingOccurrences(of: "pixelHeight:", with: "").trimmingCharacters(in: .whitespaces)) ?? 0 }
    }
    if w == 0 || h == 0 {
        // Fall back to the PNG IHDR header.
        if let data = try? Data(contentsOf: URL(fileURLWithPath: path)), data.count >= 24 {
            let bytes = [UInt8](data)
            if bytes[0] == 0x89 && bytes[1] == 0x50 {
                w = (Int(bytes[16]) << 24) | (Int(bytes[17]) << 16) | (Int(bytes[18]) << 8) | Int(bytes[19])
                h = (Int(bytes[20]) << 24) | (Int(bytes[21]) << 16) | (Int(bytes[22]) << 8) | Int(bytes[23])
            }
        }
    }
    return (w, h)
}

func takeScreenshot(_ e: [String: Any]) throws -> [String: Any] {
    let screens = screenInfo()
    let vs = screens.virtual
    var vx = Double(vs["x"] as? Int ?? 0), vy = Double(vs["y"] as? Int ?? 0)
    var vw = Double(vs["width"] as? Int ?? 0), vh = Double(vs["height"] as? Int ?? 0)
    if vw < 2 || vh < 2 {
        vx = 0; vy = 0; vw = 1280; vh = 720
    }
    var region = CGRect(x: vx, y: vy, width: vw, height: vh)
    var windowId: UInt32?

    if let h = parseHwnd(strArg(e, "hwnd")), h != 0 {
        guard let w = findCGWindow(h, includeOffscreen: true) else {
            throw HelperError("window-gone", "Window is no longer open.")
        }
        if !w.onscreen {
            throw HelperError("window-minimized", "The window is minimized.")
        }
        region = w.bounds
        windowId = h
    } else if let rx = numArg(e, "x"), let ry = numArg(e, "y"), let rw = numArg(e, "w"), let rh = numArg(e, "h") {
        region = CGRect(x: rx, y: ry, width: rw, height: rh)
    }

    // Clip to the virtual screen.
    let cx1 = max(region.minX, vx), cy1 = max(region.minY, vy)
    let cx2 = min(region.maxX, vx + vw), cy2 = min(region.maxY, vy + vh)
    if cx2 - cx1 < 2 || cy2 - cy1 < 2 {
        throw HelperError("capture-failed", "The capture region is empty or outside the screen.")
    }
    let cx = cx1.rounded(.down), cy = cy1.rounded(.down)
    let cw = max(2, (cx2 - cx1).rounded()), ch = max(2, (cy2 - cy1).rounded())
    let finalRegion: [String: Any] = ["x": Int(cx), "y": Int(cy), "width": Int(cw), "height": Int(ch)]

    let maxWidth = intArg(e, "maxWidth", 1280)
    let quality = max(20, min(100, intArg(e, "quality", 72)))
    let format = (strArg(e, "format", "jpeg") ?? "jpeg").lowercased()
    let outPath = strArg(e, "path", nil)

    let base = tempShotPath("base")
    var capArgs: [String] = ["-x", "-t", "png"]
    if let wid = windowId {
        capArgs += ["-o", "-l", String(wid)]
    } else if numArg(e, "x") != nil && e["hwnd"] == nil {
        capArgs += ["-R", "\(Int(cx)),\(Int(cy)),\(Int(cw)),\(Int(ch))"]
    }
    capArgs.append(base)
    try? FileManager.default.removeItem(atPath: base)
    let cap = runProcess("/usr/sbin/screencapture", capArgs, timeout: 20)
    if cap.code != 0 || !FileManager.default.fileExists(atPath: base) {
        let msg = (cap.stderr + " " + cap.stdout).trimmingCharacters(in: .whitespacesAndNewlines)
        throw HelperError("capture-failed", msg.isEmpty ? "Screen capture failed. Allow Screen Recording for Skyfall in System Settings → Privacy & Security." : clean(msg, 220))
    }

    if let path = outPath, !path.isEmpty {
        let dir = (path as NSString).deletingLastPathComponent
        if !dir.isEmpty { try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: nil) }
        if format == "png" {
            if path != base {
                try? FileManager.default.removeItem(atPath: path)
                try FileManager.default.copyItem(atPath: base, toPath: path)
            }
        } else {
            let conv = runProcess("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), base, "--out", path], timeout: 15)
            if conv.code != 0 { throw HelperError("capture-failed", "Could not save the screenshot: \(clean(conv.stderr, 180))") }
        }
        let size = imageSize(path)
        return ["path": path, "width": size.0, "height": size.1, "region": finalRegion]
    }

    var current = base
    var mime = "image/png"
    if format == "jpeg" || format == "jpg" {
        let jpg = tempShotPath("out.jpg")
        try? FileManager.default.removeItem(atPath: jpg)
        let conv = runProcess("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", String(quality), current, "--out", jpg], timeout: 15)
        if conv.code == 0 && FileManager.default.fileExists(atPath: jpg) {
            current = jpg
            mime = "image/jpeg"
        }
    } else {
        mime = "image/png"
    }
    var size = imageSize(current)
    if maxWidth > 0 && size.0 > maxWidth {
        let scaled = tempShotPath(mime == "image/jpeg" ? "scaled.jpg" : "scaled.png")
        try? FileManager.default.removeItem(atPath: scaled)
        let rs = runProcess("/usr/bin/sips", ["-Z", String(maxWidth), current, "--out", scaled], timeout: 15)
        if rs.code == 0 && FileManager.default.fileExists(atPath: scaled) {
            current = scaled
            size = imageSize(current)
        }
    }
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: current)) else {
        throw HelperError("capture-failed", "The screenshot could not be read.")
    }
    return [
        "mime": mime,
        "base64": data.base64EncodedString(),
        "width": size.0,
        "height": size.1,
        "region": finalRegion
    ]
}

// ---- Background (AX) actions ------------------------------------------------------------------

func invokeElement(_ c: CachedEl) throws -> [String: Any] {
    let actions = axActionNames(c.el)
    var method: String
    switch c.role {
    case "Edit":
        throw HelperError("no-background-action", "'\(c.name)' is a text field, not a button. Use type_text to fill it.")
    case "Button", "Link", "Hyperlink", "MenuItem", "ListItem", "SplitButton":
        guard actions.contains("AXPress") else {
            throw HelperError("no-background-action", "'\(c.name)' (\(c.role)) does not support a background action. Switch to Drive mode to click it directly.")
        }
        let err = AXUIElementPerformAction(c.el, kAXPressAction as CFString)
        if err != .success { throw HelperError("action-failed", "The control did not accept the action (AX error \(err.rawValue)).") }
        method = "invoke"
    case "CheckBox":
        guard actions.contains("AXPress") else {
            throw HelperError("no-background-action", "'\(c.name)' does not support a background action. Switch to Drive mode to click it directly.")
        }
        let err = AXUIElementPerformAction(c.el, kAXPressAction as CFString)
        if err != .success { throw HelperError("action-failed", "The control did not accept the action (AX error \(err.rawValue)).") }
        method = "toggle"
    case "RadioButton", "TabItem":
        if actions.contains("AXPress") {
            let err = AXUIElementPerformAction(c.el, kAXPressAction as CFString)
            if err != .success { throw HelperError("action-failed", "The control did not accept the action (AX error \(err.rawValue)).") }
        } else if axValueSettable(c.el) {
            let err = AXUIElementSetAttributeValue(c.el, kAXValueAttribute as CFString, NSNumber(value: 1))
            if err != .success { throw HelperError("action-failed", "The control did not accept the action (AX error \(err.rawValue)).") }
        } else {
            throw HelperError("no-background-action", "'\(c.name)' does not support a background action. Switch to Drive mode to click it directly.")
        }
        method = "select"
    case "ComboBox":
        if actions.contains("AXShowMenu") {
            let err = AXUIElementPerformAction(c.el, "AXShowMenu" as CFString)
            if err != .success { throw HelperError("action-failed", "The control did not open (AX error \(err.rawValue)).") }
            method = "expand"
        } else if actions.contains("AXPress") {
            let err = AXUIElementPerformAction(c.el, kAXPressAction as CFString)
            if err != .success { throw HelperError("action-failed", "The control did not accept the action (AX error \(err.rawValue)).") }
            method = "expand"
        } else {
            throw HelperError("no-background-action", "'\(c.name)' (\(c.role)) does not support a background action. Switch to Drive mode to click it directly.")
        }
    default:
        throw HelperError("no-background-action", "'\(c.name)' (\(c.role)) does not support a background action. Switch to Drive mode to click it directly.")
    }
    return ["method": method, "element": c.id, "name": c.name]
}

func setElementValue(_ c: CachedEl, _ text: String) throws -> [String: Any] {
    if c.password { throw HelperError("secure-field", "Skyfall never fills password fields on its own in the background.") }
    guard axValueSettable(c.el) else {
        throw HelperError("no-background-action", "'\(c.name)' (\(c.role)) does not accept text through accessibility. Switch to Drive mode to type into it.")
    }
    let err = AXUIElementSetAttributeValue(c.el, kAXValueAttribute as CFString, text as CFString)
    if err != .success {
        if err == .cannotComplete || err == .invalidUIElement {
            throw HelperError("stale-element", "The control changed or disappeared. Call look again.")
        }
        if err == .attributeUnsupported || err == .illegalArgument {
            throw HelperError("read-only", "'\(c.name)' is read-only.")
        }
        throw HelperError("action-failed", "Could not set the text (AX error \(err.rawValue)).")
    }
    let readBack = clean(axValueString(c.el), 160)
    return ["method": "value", "element": c.id, "value": readBack]
}

func resolvePoint(_ p: [String: Any]) throws -> (Int, Int) {
    if let eid = p["element"] as? String, !eid.isEmpty {
        let c = try resolveElement(eid)
        return try elementCenter(c)
    }
    if let x = numArg(p, "x"), let y = numArg(p, "y") {
        return (Int(x.rounded()), Int(y.rounded()))
    }
    throw HelperError("bad-args", "A point needs x and y, or an element id.")
}

// ---- Dispatcher -------------------------------------------------------------------------------

// ---- Global hotkeys (push-to-talk / double Esc) via a CGEventTap -----------------------------

final class HotkeyState {
    var keyCode: CGKeyCode?
    var flags: CGEventFlags = []
    var doubleEscMs: CFTimeInterval = 700
    var pttDown = false
    var lastEscAt: CFTimeInterval = 0
    var tap: CFMachPort?
}
let hotkeyState = HotkeyState()
let hotkeyLock = NSLock()
let hotkeyMods: CGEventFlags = [.maskControl, .maskAlternate, .maskShift, .maskCommand]

var hotkeyAccelerator = ""
var hotkeyDoubleEscMs = 700
var quitAfterResponse = false

func configureHotkeys(accelerator: String, doubleEscMs: Int) {
    var acc = accelerator.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    acc = acc.replacingOccurrences(of: "commandorcontrol", with: "cmd")
    acc = acc.replacingOccurrences(of: "cmdorctrl", with: "cmd")
    var code: CGKeyCode? = nil
    var flags: CGEventFlags = []
    if !acc.isEmpty, let parsed = try? parseCombo(acc) {
        let mods = parsed.flags.intersection(hotkeyMods)
        // A global push-to-talk key always needs a modifier so a bare key is never captured.
        if !mods.isEmpty {
            code = parsed.key
            flags = mods
        }
    }
    hotkeyLock.lock()
    hotkeyState.keyCode = code
    hotkeyState.flags = flags
    hotkeyState.doubleEscMs = Double(max(250, min(2000, doubleEscMs)))
    let wasDown = hotkeyState.pttDown
    if code == nil { hotkeyState.pttDown = false }
    hotkeyLock.unlock()
    if wasDown && code == nil { emitEvent("ptt_up", [:]) }
}

func hotkeyTapCallback(proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, refcon: UnsafeMutableRawPointer?) -> Unmanaged<CGEvent>? {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        hotkeyLock.lock()
        let tap = hotkeyState.tap
        hotkeyLock.unlock()
        if let tap = tap { CGEvent.tapEnable(tap: tap, enable: true) }
        return Unmanaged.passUnretained(event)
    }
    let code = CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode))
    var emit: String? = nil
    var swallow = false
    hotkeyLock.lock()
    if type == .keyDown {
        if code == 53 {
            let now = CFAbsoluteTimeGetCurrent()
            let gapMs = (now - hotkeyState.lastEscAt) * 1000.0
            if hotkeyState.lastEscAt > 0 && gapMs <= hotkeyState.doubleEscMs {
                hotkeyState.lastEscAt = 0
                emit = "double_escape"
            } else {
                hotkeyState.lastEscAt = now
            }
        } else if let target = hotkeyState.keyCode, code == target {
            if event.flags.intersection(hotkeyMods) == hotkeyState.flags {
                if !hotkeyState.pttDown {
                    hotkeyState.pttDown = true
                    emit = "ptt_down"
                }
                swallow = true
            } else if hotkeyState.pttDown {
                hotkeyState.pttDown = false
                emit = "ptt_up"
            }
        }
    } else if type == .keyUp {
        if let target = hotkeyState.keyCode, code == target, hotkeyState.pttDown {
            hotkeyState.pttDown = false
            emit = "ptt_up"
            swallow = true
        }
    }
    hotkeyLock.unlock()
    if let name = emit { emitEvent(name, [:]) }
    return swallow ? nil : Unmanaged.passUnretained(event)
}

func startHotkeyThread() {
    let t = Thread {
        while true {
            hotkeyLock.lock()
            let existing = hotkeyState.tap
            hotkeyLock.unlock()
            if existing != nil { return }
            let mask: CGEventMask = (CGEventMask(1) << CGEventType.keyDown.rawValue)
                | (CGEventMask(1) << CGEventType.keyUp.rawValue)
                | (CGEventMask(1) << CGEventType.flagsChanged.rawValue)
            if let tap = CGEvent.tapCreate(
                tap: .cgSessionEventTap,
                place: .headInsertEventTap,
                options: .defaultTap,
                eventsOfInterest: mask,
                callback: hotkeyTapCallback,
                userInfo: nil
            ) {
                hotkeyLock.lock()
                hotkeyState.tap = tap
                hotkeyLock.unlock()
                if let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) {
                    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
                    CGEvent.tapEnable(tap: tap, enable: true)
                    CFRunLoopRun()
                    return
                }
            }
            // Accessibility permission may not be granted yet; retry until the tap can be created.
            Thread.sleep(forTimeInterval: 2.0)
        }
    }
    t.name = "skyfall-hotkeys"
    t.start()
}

func dispatch(_ cmd: String, _ e: [String: Any]) throws -> [String: Any] {
    switch cmd {
    case "ping":
        return ["pong": true, "version": HELPER_VERSION, "pid": Int(getpid())]

    case "info":
        let sc = screenInfo()
        let user = NSUserName()
        let machine = ProcessInfo.processInfo.hostName
        let os = ProcessInfo.processInfo.operatingSystemVersionString
        return [
            "version": HELPER_VERSION, "os": os, "user": user, "machine": machine,
            "screens": sc.screens, "virtualScreen": sc.virtual, "locale": Locale.current.identifier
        ]

    case "list_windows":
        let exclude = intArg(e, "excludePid", 0)
        return ["windows": listWindows(excludePid: exclude)]

    case "foreground":
        return foregroundInfo()

    case "uia_scan":
        let hwnd = parseHwnd(strArg(e, "hwnd"))
        let maxElements = intArg(e, "maxElements", 160)
        let includeText = boolArg(e, "includeText", true)
        return ["snapshot": try scanWindow(hwnd: hwnd, maxElements: maxElements, includeText: includeText)]

    case "screenshot":
        return try takeScreenshot(e)

    case "click":
        let mode = strArg(e, "mode", "physical") ?? "physical"
        let button = strArg(e, "button", "left") ?? "left"
        let count = max(1, intArg(e, "count", 1))
        let elementId = strArg(e, "elementId", nil)
        if mode == "uia" {
            let c = try resolveElement(elementId)
            var res = try invokeElement(c)
            usleep(120_000)
            res["focused"] = focusedValue()
            res["window"] = foregroundWindowDict()
            return res
        }
        let bound = parseHwnd(strArg(e, "hwnd"))
        activateWindow(bound)
        var x: Int, y: Int
        if let eid = elementId, !eid.isEmpty {
            let c = try resolveElement(eid)
            (x, y) = try elementCenter(c)
        } else if let nx = numArg(e, "x"), let ny = numArg(e, "y") {
            (x, y) = (Int(nx.rounded()), Int(ny.rounded()))
        } else {
            throw HelperError("bad-args", "click needs an element id or x/y coordinates.")
        }
        clickAt(x, y, button: button, count: count)
        usleep(120_000)
        return [
            "method": "physical-click", "x": x, "y": y, "button": button, "count": count,
            "focused": focusedValue(), "window": foregroundWindowDict()
        ]

    case "type":
        let mode = strArg(e, "mode", "physical") ?? "physical"
        let text = strArg(e, "text", "") ?? ""
        let elementId = strArg(e, "elementId", nil)
        let allowPassword = boolArg(e, "allowPassword", false)
        let submit = boolArg(e, "submit", false)
        if mode == "uia" {
            guard let eid = elementId, !eid.isEmpty else {
                throw HelperError("bad-args", "Background typing needs an element id.")
            }
            let c = try resolveElement(eid)
            var res = try setElementValue(c, text)
            usleep(100_000)
            res["focused"] = focusedValue()
            return res
        }
        let bound = parseHwnd(strArg(e, "hwnd"))
        activateWindow(bound)
        if let eid = elementId, !eid.isEmpty {
            let c = try resolveElement(eid)
            let (cx, cy) = try elementCenter(c)
            clickAt(cx, cy, button: "left", count: 1)
            usleep(90_000)
        }
        let f = focusedInfo()
        let isPw = (f?["password"] as? Bool) ?? false
        if isPw && !allowPassword {
            throw HelperError("secure-field", "The focused field is a password field. It needs explicit approval before typing.")
        }
        pasteText(text)
        if submit {
            try pressCombo("enter")
        }
        usleep(110_000)
        let after = focusedInfo()
        let focusedValueAfter: Any = after.map { $0 as Any } ?? NSNull()
        var res: [String: Any] = [
            "method": "physical-type", "chars": text.count, "submitted": submit,
            "focused": focusedValueAfter, "window": foregroundWindowDict()
        ]
        if let a = after, let pw = a["password"] as? Bool, !pw, let val = a["value"] as? String {
            let flat = val.replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ")
            res["readback"] = String(flat.prefix(160))
        }
        return res

    case "press_keys":
        let keys = strArg(e, "keys", "") ?? ""
        if keys.trimmingCharacters(in: .whitespaces).isEmpty { throw HelperError("bad-args", "No keys were given.") }
        let parsed = try parseCombo(keys)
        let bound = parseHwnd(strArg(e, "hwnd"))
        activateWindow(bound)
        postKey(parsed.key, parsed.flags, down: true)
        usleep(18_000)
        postKey(parsed.key, parsed.flags, down: false)
        usleep(110_000)
        return ["method": "physical-keys", "keys": keys, "window": foregroundWindowDict(), "focused": focusedValue()]

    case "scroll":
        let mode = strArg(e, "mode", "physical") ?? "physical"
        let direction = strArg(e, "direction", "down") ?? "down"
        let amount = max(1, intArg(e, "amount", 3))
        let elementId = strArg(e, "elementId", nil)
        if mode == "uia" {
            throw HelperError("no-background-action", "Scrolling through accessibility is not available on macOS. Switch to Drive mode to scroll with the mouse wheel.")
        }
        let bound = parseHwnd(strArg(e, "hwnd"))
        activateWindow(bound, timeoutMs: 60_000)
        var x: Int, y: Int
        if let eid = elementId, !eid.isEmpty {
            let c = try resolveElement(eid)
            (x, y) = try elementCenter(c)
        } else if let nx = numArg(e, "x"), let ny = numArg(e, "y") {
            (x, y) = (Int(nx.rounded()), Int(ny.rounded()))
        } else {
            let loc = CGEvent(source: nil)?.location ?? CGPoint(x: 10, y: 10)
            (x, y) = (Int(loc.x.rounded()), Int(loc.y.rounded()))
        }
        scrollAt(x, y, direction: direction, amount: amount)
        return ["method": "physical-scroll", "x": x, "y": y, "direction": direction, "amount": amount]

    case "hover":
        let elementId = strArg(e, "elementId", nil)
        let bound = parseHwnd(strArg(e, "hwnd"))
        activateWindow(bound, timeoutMs: 60_000)
        var x: Int, y: Int
        if let eid = elementId, !eid.isEmpty {
            let c = try resolveElement(eid)
            (x, y) = try elementCenter(c)
        } else if let nx = numArg(e, "x"), let ny = numArg(e, "y") {
            (x, y) = (Int(nx.rounded()), Int(ny.rounded()))
        } else {
            throw HelperError("bad-args", "hover needs an element id or x/y coordinates.")
        }
        let pt = CGPoint(x: x, y: y)
        CGWarpMouseCursorPosition(pt)
        postMouse(.mouseMoved, pt, .left)
        usleep(160_000)
        return ["method": "physical-move", "x": x, "y": y]

    case "drag":
        guard let from = dictArg(e, "from"), let to = dictArg(e, "to") else {
            throw HelperError("bad-args", "drag needs 'from' and 'to'.")
        }
        let (fx, fy) = try resolvePoint(from)
        let (tx, ty) = try resolvePoint(to)
        let bound = parseHwnd(strArg(e, "hwnd"))
        activateWindow(bound)
        dragFromTo(CGPoint(x: fx, y: fy), CGPoint(x: tx, y: ty))
        usleep(100_000)
        return [
            "method": "physical-drag",
            "from": ["x": fx, "y": fy, "width": 0, "height": 0],
            "to": ["x": tx, "y": ty, "width": 0, "height": 0]
        ]

    case "open":
        return try openTarget(e)

    case "set_hotkeys":
        hotkeyAccelerator = strArg(e, "pttAccelerator", "") ?? ""
        hotkeyDoubleEscMs = intArg(e, "doubleEscMs", 700)
        configureHotkeys(accelerator: hotkeyAccelerator, doubleEscMs: hotkeyDoubleEscMs)
        return ["ptt": hotkeyAccelerator, "doubleEscMs": hotkeyDoubleEscMs]

    case "speak":
        try speak(strArg(e, "text", "") ?? "", voice: strArg(e, "voice", "") ?? "", rate: intArg(e, "rate", 0))
        return ["speaking": true]

    case "stop_speaking":
        stopSpeaking()
        return ["speaking": false]

    case "voices":
        return ["voices": listVoices()]

    case "quit":
        stopSpeaking()
        quitAfterResponse = true
        return ["bye": true]

    default:
        throw HelperError("unknown-command", "Unknown command: \(cmd)")
    }
}

func foregroundWindowDict() -> Any {
    if let w = foregroundInfo()["window"] { return w }
    return NSNull()
}

// ---- Main loop --------------------------------------------------------------------------------

_ = NSApplication.shared
setvbuf(stdout, nil, _IONBF, 0)
emitEvent("ready", ["version": HELPER_VERSION, "pid": Int(getpid())])

// Ask macOS once for Accessibility access so Skyfall can read and drive other apps' controls.
if !AXIsProcessTrusted() {
    let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
    let opts: [String: Any] = [promptKey: true]
    _ = AXIsProcessTrustedWithOptions(opts as CFDictionary)
}

// Global push-to-talk and double-Esc events (needs Accessibility permission, requested above).
startHotkeyThread()

var buffer = Data()
while true {
    let chunk = FileHandle.standardInput.availableData
    if chunk.isEmpty { break }
    buffer.append(chunk)
    while let nl = buffer.firstIndex(of: 0x0A) {
        let lineData = buffer.subdata(in: buffer.startIndex..<nl)
        buffer.removeSubrange(buffer.startIndex...nl)
        guard let line = String(data: lineData, encoding: .utf8) else { continue }
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        var responseId: Any = NSNull()
        do {
            guard let root = try JSONSerialization.jsonObject(with: Data(trimmed.utf8)) as? [String: Any] else {
                writeLine(["id": NSNull(), "ok": false, "code": "bad-json", "error": "Request must be a JSON object."])
                continue
            }
            responseId = root["id"] ?? NSNull()
            let cmd = (root["cmd"] as? String) ?? ""
            let result = try dispatch(cmd, root)
            var response: [String: Any] = ["id": responseId, "ok": true]
            for (k, v) in result { response[k] = v }
            writeLine(response)
            if quitAfterResponse { exit(0) }
        } catch let err as HelperError {
            writeLine(["id": responseId, "ok": false, "code": err.code, "error": err.message])
        } catch {
            writeLine(["id": responseId, "ok": false, "code": "helper-error", "error": error.localizedDescription])
        }
    }
}
