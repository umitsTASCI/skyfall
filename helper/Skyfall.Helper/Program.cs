using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Windows.Automation;

namespace Skyfall.Helper;

internal static class Program
{
    private static readonly object WriteGate = new();
    private static StreamWriter _stdout;
    private static readonly Version HelperVersion = new(2, 0, 0);
    private static readonly JsonSerializerOptions JsonOpts = new() { WriteIndented = false };

    private static readonly HashSet<string> AllowedExecutables = new(StringComparer.OrdinalIgnoreCase)
    {
        "notepad.exe", "calc.exe", "mspaint.exe", "explorer.exe", "msedge.exe", "chrome.exe", "firefox.exe",
        "winword.exe", "excel.exe", "powerpnt.exe", "outlook.exe", "code"
    };
    private static readonly HashSet<string> AllowedExplorerArgs = new(StringComparer.OrdinalIgnoreCase)
    {
        "shell:Downloads", "shell:Personal", "shell:My Pictures", "shell:Desktop", "ms-settings:"
    };

    [STAThread]
    private static int Main(string[] args)
    {
        try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { } // PER_MONITOR_AWARE_V2
        _stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        AppDomain.CurrentDomain.UnhandledException += (_, e) => Log("fatal: " + e.ExceptionObject);

        HotkeyHook.Start((name, data) => WriteEvent(name, data));
        WriteEvent("ready", new Dictionary<string, object> { ["version"] = HelperVersion.ToString(3), ["pid"] = Environment.ProcessId });

        string line;
        while ((line = stdin.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            HandleLine(line);
        }
        return 0;
    }

    private static void Log(string message)
    {
        try { Console.Error.WriteLine("[helper] " + message); } catch { }
    }

    private static void WriteRaw(string json)
    {
        lock (WriteGate)
        {
            try { _stdout.WriteLine(json); } catch { }
        }
    }

    private static void WriteEvent(string name, object data)
    {
        WriteRaw(JsonSerializer.Serialize(new Dictionary<string, object> { ["event"] = name, ["data"] = data }, JsonOpts));
    }

    private static void HandleLine(string line)
    {
        JsonElement id = default;
        bool hasId = false;
        try
        {
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            if (root.TryGetProperty("id", out var idEl)) { id = idEl.Clone(); hasId = true; }
            string cmd = root.TryGetProperty("cmd", out var c) ? (c.GetString() ?? "") : "";
            var result = Dispatch(cmd, root);
            var response = new Dictionary<string, object> { ["id"] = hasId ? (object)id : null, ["ok"] = true };
            if (result != null) foreach (var kv in result) response[kv.Key] = kv.Value;
            WriteRaw(JsonSerializer.Serialize(response, JsonOpts));
        }
        catch (HelperException ex)
        {
            WriteError(hasId, id, ex.Code, ex.Message);
        }
        catch (InputException ex)
        {
            WriteError(hasId, id, ex.Code, ex.Message);
        }
        catch (Exception ex)
        {
            Log("command error: " + ex);
            WriteError(hasId, id, "helper-error", ex.Message);
        }
    }

    private static void WriteError(bool hasId, JsonElement id, string code, string message)
    {
        var response = new Dictionary<string, object>
        {
            ["id"] = hasId ? (object)id : null, ["ok"] = false, ["code"] = code ?? "helper-error", ["error"] = message ?? "Unknown helper error"
        };
        WriteRaw(JsonSerializer.Serialize(response, JsonOpts));
    }

    // ---- argument helpers -----------------------------------------------------

    private static string Str(JsonElement e, string name, string def = null)
        => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : def;

    private static int Int(JsonElement e, string name, int def)
    {
        if (!e.TryGetProperty(name, out var v)) return def;
        if (v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out int i)) return i;
        if (v.ValueKind == JsonValueKind.String && int.TryParse(v.GetString(), out int j)) return j;
        return def;
    }

    private static bool Bool(JsonElement e, string name, bool def)
    {
        if (!e.TryGetProperty(name, out var v)) return def;
        if (v.ValueKind == JsonValueKind.True) return true;
        if (v.ValueKind == JsonValueKind.False) return false;
        return def;
    }

    private static double? Num(JsonElement e, string name)
    {
        if (!e.TryGetProperty(name, out var v)) return null;
        if (v.ValueKind == JsonValueKind.Number) return v.GetDouble();
        if (v.ValueKind == JsonValueKind.String && double.TryParse(v.GetString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double d)) return d;
        return null;
    }

    private static IntPtr HwndArg(JsonElement e, string name)
    {
        string s = Str(e, name);
        if (string.IsNullOrWhiteSpace(s)) return IntPtr.Zero;
        if (s.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) s = s[2..];
        if (long.TryParse(s, System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture, out long h)) return new IntPtr(h);
        if (long.TryParse(s, out h)) return new IntPtr(h);
        return IntPtr.Zero;
    }

    private static Dictionary<string, object> WindowDict(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return null;
        uint pid = Input.WindowPid(hwnd);
        var r = Native.GetWindowFrameBounds(hwnd);
        return new Dictionary<string, object>
        {
            ["hwnd"] = "0x" + hwnd.ToInt64().ToString("X"),
            ["title"] = Native.GetWindowTitle(hwnd),
            ["process"] = Native.GetProcessName(pid),
            ["pid"] = (int)pid,
            ["bounds"] = RectDict(r.Left, r.Top, r.Width, r.Height)
        };
    }

    private static Dictionary<string, object> RectDict(int x, int y, int w, int h)
        => new() { ["x"] = x, ["y"] = y, ["width"] = w, ["height"] = h };

    private static Dictionary<string, object> ForegroundResult()
    {
        var fg = Input.ForegroundWindow();
        return new Dictionary<string, object>
        {
            ["window"] = WindowDict(fg),
            ["focused"] = Uia.FocusedInfoDict()
        };
    }

    // ---- dispatcher -----------------------------------------------------------

    private static Dictionary<string, object> Dispatch(string cmd, JsonElement e)
    {
        int parentPid = Int(e, "parentPid", 0);
        IntPtr boundHwnd = HwndArg(e, "hwnd");
        switch (cmd)
        {
            case "ping":
                return new Dictionary<string, object> { ["pong"] = true, ["version"] = HelperVersion.ToString(3), ["pid"] = Environment.ProcessId };

            case "info":
            {
                var screens = new List<Dictionary<string, object>>();
                foreach (var s in System.Windows.Forms.Screen.AllScreens)
                {
                    var b = s.Bounds;
                    screens.Add(new Dictionary<string, object>
                    {
                        ["label"] = s.DeviceName, ["primary"] = s.Primary,
                        ["bounds"] = RectDict(b.X, b.Y, b.Width, b.Height)
                    });
                }
                var (vx, vy, vw, vh) = Input.VirtualScreen();
                return new Dictionary<string, object>
                {
                    ["version"] = HelperVersion.ToString(3),
                    ["os"] = Environment.OSVersion.VersionString,
                    ["user"] = Environment.UserName,
                    ["machine"] = Environment.MachineName,
                    ["screens"] = screens,
                    ["virtualScreen"] = RectDict(vx, vy, vw, vh),
                    ["locale"] = System.Globalization.CultureInfo.CurrentUICulture.Name
                };
            }

            case "list_windows":
            {
                int excludePid = Int(e, "excludePid", 0);
                var list = new List<Dictionary<string, object>>();
                Native.EnumWindows((h, l) =>
                {
                    if (list.Count >= 60) return false;
                    if (!Native.IsWindowVisible(h) || Native.IsCloaked(h)) return true;
                    if (Native.GetWindow(h, Native.GW_OWNER) != IntPtr.Zero) return true;
                    long ex = Native.GetWindowLong(h, Native.GWL_EXSTYLE);
                    if ((ex & Native.WS_EX_TOOLWINDOW) != 0) return true;
                    string title = Native.GetWindowTitle(h);
                    if (string.IsNullOrWhiteSpace(title)) return true;
                    uint pid = Input.WindowPid(h);
                    if (pid == 0 || (excludePid > 0 && pid == (uint)excludePid)) return true;
                    var r = Native.GetWindowFrameBounds(h);
                    if (r.Width < 90 || r.Height < 60) return true;
                    string proc = Native.GetProcessName(pid);
                    if (proc.Length == 0) return true;
                    if (proc.Equals("ShellExperienceHost", StringComparison.OrdinalIgnoreCase) ||
                        proc.Equals("StartMenuExperienceHost", StringComparison.OrdinalIgnoreCase) ||
                        proc.Equals("SearchHost", StringComparison.OrdinalIgnoreCase) ||
                        proc.Equals("LockApp", StringComparison.OrdinalIgnoreCase)) return true;
                    if (title is "Program Manager" or "Windows Input Experience" or "Microsoft Text Input Application") return true;
                    list.Add(new Dictionary<string, object>
                    {
                        ["hwnd"] = "0x" + h.ToInt64().ToString("X"), ["title"] = title, ["process"] = proc,
                        ["pid"] = (int)pid, ["bounds"] = RectDict(r.Left, r.Top, r.Width, r.Height)
                    });
                    return true;
                }, IntPtr.Zero);
                return new Dictionary<string, object> { ["windows"] = list };
            }

            case "foreground":
                return ForegroundResult();

            case "uia_scan":
            {
                int maxElements = Int(e, "maxElements", 160);
                bool includeText = Bool(e, "includeText", true);
                return new Dictionary<string, object> { ["snapshot"] = Uia.Scan(boundHwnd, maxElements, includeText) };
            }

            case "screenshot":
            {
                int? rx = (int?)Num(e, "x"), ry = (int?)Num(e, "y"), rw = (int?)Num(e, "w"), rh = (int?)Num(e, "h");
                return Capture.Screenshot(boundHwnd, rx, ry, rw, rh, Int(e, "maxWidth", 1280), Int(e, "quality", 72), Str(e, "format", "jpeg"), Str(e, "path", null));
            }

            case "click":
            {
                string mode = Str(e, "mode", "physical");
                string button = Str(e, "button", "left");
                int count = Int(e, "count", 1);
                string elementId = Str(e, "elementId", null);
                if (mode == "uia")
                {
                    var c = Uia.Resolve(elementId);
                    var res = Uia.InvokeElement(c);
                    Thread.Sleep(120);
                    res["focused"] = Uia.FocusedInfoDict();
                    res["window"] = WindowDict(Input.ForegroundWindow());
                    return res;
                }
                double? nx = Num(e, "x"), ny = Num(e, "y");
                CachedEl el = elementId != null ? Uia.Resolve(elementId) : null;
                Input.PrepareFocus(boundHwnd, parentPid);
                int x, y;
                if (el != null) (x, y) = Uia.CenterOf(el);
                else if (nx.HasValue && ny.HasValue) { x = (int)Math.Round(nx.Value); y = (int)Math.Round(ny.Value); }
                else throw new HelperException("bad-args", "click needs an element id or x/y coordinates.");
                Input.Click(x, y, button, count);
                Thread.Sleep(120);
                return new Dictionary<string, object>
                {
                    ["method"] = "physical-click", ["x"] = x, ["y"] = y, ["button"] = button, ["count"] = count,
                    ["focused"] = Uia.FocusedInfoDict(), ["window"] = WindowDict(Input.ForegroundWindow())
                };
            }

            case "type":
            {
                string mode = Str(e, "mode", "physical");
                string text = Str(e, "text", "");
                string elementId = Str(e, "elementId", null);
                bool allowPassword = Bool(e, "allowPassword", false);
                bool submit = Bool(e, "submit", false);
                if (mode == "uia")
                {
                    if (string.IsNullOrEmpty(elementId)) throw new HelperException("bad-args", "Background typing needs an element id.");
                    var c = Uia.Resolve(elementId);
                    var res = Uia.SetValue(c, text);
                    Thread.Sleep(100);
                    res["focused"] = Uia.FocusedInfoDict();
                    return res;
                }
                Input.PrepareFocus(boundHwnd, parentPid);
                if (!string.IsNullOrEmpty(elementId))
                {
                    var c = Uia.Resolve(elementId);
                    var (cx, cy) = Uia.CenterOf(c);
                    Input.Click(cx, cy, "left", 1);
                    Thread.Sleep(90);
                }
                var focused = Uia.FocusedInfoDict();
                bool isPw = focused != null && focused.TryGetValue("password", out var pwObj) && pwObj is bool b && b;
                if (isPw && !allowPassword)
                    throw new HelperException("secure-field", "The focused field is a password field. It needs explicit approval before typing.");
                Input.TypeText(text);
                if (submit)
                {
                    Input.PressCombo("enter");
                }
                Thread.Sleep(110);
                var after = Uia.FocusedInfoDict();
                var res2 = new Dictionary<string, object>
                {
                    ["method"] = "physical-type", ["chars"] = text.Length, ["submitted"] = submit,
                    ["focused"] = after, ["window"] = WindowDict(Input.ForegroundWindow())
                };
                // Read-back of what the field now contains (when it exposes a value).
                try
                {
                    var fe = AutomationElement.FocusedElement;
                    if (fe != null && fe.TryGetCurrentPattern(ValuePattern.Pattern, out var vpObj))
                    {
                        var vp = (ValuePattern)vpObj;
                        string val = vp.Current.Value;
                        bool fpw = false;
                        try { fpw = fe.Current.IsPassword; } catch { }
                        if (!fpw && val != null)
                        {
                            val = val.Replace("\r", " ").Replace("\n", " ");
                            res2["readback"] = val.Length > 160 ? val[..160] : val;
                        }
                    }
                }
                catch { }
                return res2;
            }

            case "press_keys":
            {
                string keys = Str(e, "keys", "");
                if (string.IsNullOrWhiteSpace(keys)) throw new HelperException("bad-args", "No keys were given.");
                Input.PrepareFocus(boundHwnd, parentPid);
                Input.PressCombo(keys);
                Thread.Sleep(110);
                return new Dictionary<string, object> { ["method"] = "physical-keys", ["keys"] = keys, ["window"] = WindowDict(Input.ForegroundWindow()), ["focused"] = Uia.FocusedInfoDict() };
            }

            case "scroll":
            {
                string mode = Str(e, "mode", "physical");
                string direction = Str(e, "direction", "down");
                int amount = Int(e, "amount", 3);
                string elementId = Str(e, "elementId", null);
                if (mode == "uia")
                {
                    CachedEl c = string.IsNullOrEmpty(elementId) ? null : Uia.Resolve(elementId);
                    var res = Uia.ScrollBackground(direction, amount, c);
                    Thread.Sleep(100);
                    return res;
                }
                Input.PrepareFocus(boundHwnd, parentPid);
                int x, y;
                CachedEl el = string.IsNullOrEmpty(elementId) ? null : Uia.Resolve(elementId);
                double? nx = Num(e, "x"), ny = Num(e, "y");
                if (el != null) (x, y) = Uia.CenterOf(el);
                else if (nx.HasValue && ny.HasValue) { x = (int)Math.Round(nx.Value); y = (int)Math.Round(ny.Value); }
                else (x, y) = Input.CursorPos();
                Input.ScrollAt(x, y, direction, amount);
                return new Dictionary<string, object> { ["method"] = "physical-scroll", ["x"] = x, ["y"] = y, ["direction"] = direction, ["amount"] = amount };
            }

            case "hover":
            {
                string elementId = Str(e, "elementId", null);
                double? nx = Num(e, "x"), ny = Num(e, "y");
                Input.PrepareFocus(boundHwnd, parentPid);
                int x, y;
                if (!string.IsNullOrEmpty(elementId)) (x, y) = Uia.CenterOf(Uia.Resolve(elementId));
                else if (nx.HasValue && ny.HasValue) { x = (int)Math.Round(nx.Value); y = (int)Math.Round(ny.Value); }
                else throw new HelperException("bad-args", "hover needs an element id or x/y coordinates.");
                Input.MoveTo(x, y);
                Thread.Sleep(160);
                return new Dictionary<string, object> { ["method"] = "physical-move", ["x"] = x, ["y"] = y };
            }

            case "drag":
            {
                if (!e.TryGetProperty("from", out var from) || !e.TryGetProperty("to", out var to))
                    throw new HelperException("bad-args", "drag needs 'from' and 'to'.");
                Input.PrepareFocus(boundHwnd, parentPid);
                (int fx, int fy) = ResolvePoint(from);
                (int tx, int ty) = ResolvePoint(to);
                Input.Drag(fx, fy, tx, ty);
                Thread.Sleep(100);
                return new Dictionary<string, object> { ["method"] = "physical-drag", ["from"] = RectDict(fx, fy, 0, 0), ["to"] = RectDict(tx, ty, 0, 0) };
            }

            case "open":
            {
                string kind = Str(e, "kind", "");
                string file, args = "";
                if (kind == "url")
                {
                    file = Str(e, "url", "");
                    if (!Uri.TryCreate(file, UriKind.Absolute, out var u) || (u.Scheme != "http" && u.Scheme != "https"))
                        throw new HelperException("bad-target", "Only http and https links can be opened.");
                }
                else if (kind == "app")
                {
                    file = Str(e, "file", "");
                    if (!AllowedExecutables.Contains(file)) throw new HelperException("bad-target", "That app is not in the allowlist.");
                    if (e.TryGetProperty("args", out var arr) && arr.ValueKind == JsonValueKind.Array)
                    {
                        var parts = new List<string>();
                        foreach (var a in arr.EnumerateArray())
                        {
                            string s = a.GetString() ?? "";
                            if (!AllowedExplorerArgs.Contains(s)) throw new HelperException("bad-target", "That launch argument is not allowed.");
                            parts.Add(s);
                        }
                        args = string.Join(" ", parts);
                    }
                }
                else throw new HelperException("bad-target", "Unknown open target.");
                var psi = new ProcessStartInfo { FileName = file, UseShellExecute = true };
                if (args.Length > 0) psi.Arguments = args;
                Process.Start(psi);
                return new Dictionary<string, object> { ["method"] = "shell-open", ["target"] = file };
            }

            case "set_hotkeys":
            {
                string acc = Str(e, "pttAccelerator", "");
                int ms = Int(e, "doubleEscMs", 700);
                HotkeyHook.Configure(acc, ms);
                return new Dictionary<string, object> { ["ptt"] = acc ?? "", ["doubleEscMs"] = ms };
            }

            case "speak":
            {
                Speech.Speak(Str(e, "text", ""), Str(e, "voice", ""), Int(e, "rate", 0));
                return new Dictionary<string, object> { ["speaking"] = true };
            }

            case "stop_speaking":
                Speech.Stop();
                return new Dictionary<string, object> { ["speaking"] = false };

            case "voices":
                return new Dictionary<string, object> { ["voices"] = Speech.Voices() };

            case "quit":
                new Thread(() => { Thread.Sleep(60); Environment.Exit(0); }) { IsBackground = true }.Start();
                return new Dictionary<string, object> { ["bye"] = true };

            default:
                throw new HelperException("unknown-command", $"Unknown command: {cmd}");
        }
    }

    private static (int x, int y) ResolvePoint(JsonElement p)
    {
        string elementId = p.TryGetProperty("element", out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() : null;
        if (!string.IsNullOrEmpty(elementId))
        {
            return Uia.CenterOf(Uia.Resolve(elementId));
        }
        double? x = p.TryGetProperty("x", out var xv) && xv.ValueKind == JsonValueKind.Number ? xv.GetDouble() : null;
        double? y = p.TryGetProperty("y", out var yv) && yv.ValueKind == JsonValueKind.Number ? yv.GetDouble() : null;
        if (!x.HasValue || !y.HasValue) throw new HelperException("bad-args", "A point needs x and y, or an element id.");
        return ((int)Math.Round(x.Value), (int)Math.Round(y.Value));
    }
}
