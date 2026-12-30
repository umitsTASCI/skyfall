using System.Runtime.InteropServices;
using System.Text;

namespace Skyfall.Helper;

internal sealed class InputException : Exception
{
    public string Code { get; }
    public InputException(string code, string message) : base(message) { Code = code; }
}

internal static class Input
{
    public static (int vx, int vy, int vw, int vh) VirtualScreen()
    {
        return (
            Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN),
            Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN),
            Math.Max(1, Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN)),
            Math.Max(1, Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN))
        );
    }

    public static void SendMouse(uint flags, int dx = 0, int dy = 0, uint data = 0)
    {
        var inputs = new Native.INPUT[1];
        inputs[0].type = Native.INPUT_MOUSE;
        inputs[0].u.mi = new Native.MOUSEINPUT { dx = dx, dy = dy, mouseData = data, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero };
        Native.SendInput(1, inputs, Marshal.SizeOf<Native.INPUT>());
    }

    public static void SendKey(ushort vk, bool up, bool extended = false)
    {
        var inputs = new Native.INPUT[1];
        inputs[0].type = Native.INPUT_KEYBOARD;
        uint flags = up ? Native.KEYEVENTF_KEYUP : 0;
        if (extended) flags |= Native.KEYEVENTF_EXTENDEDKEY;
        inputs[0].u.ki = new Native.KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero };
        Native.SendInput(1, inputs, Marshal.SizeOf<Native.INPUT>());
    }

    public static void MoveTo(int x, int y)
    {
        var (vx, vy, vw, vh) = VirtualScreen();
        x = Math.Clamp(x, vx, vx + vw - 1);
        y = Math.Clamp(y, vy, vy + vh - 1);
        int nx = (int)Math.Round((double)(x - vx) * 65535.0 / Math.Max(1, vw - 1));
        int ny = (int)Math.Round((double)(y - vy) * 65535.0 / Math.Max(1, vh - 1));
        SendMouse(Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK, nx, ny);
        Thread.Sleep(12);
        if (Native.GetCursorPos(out var p) && (Math.Abs(p.X - x) > 1 || Math.Abs(p.Y - y) > 1))
        {
            Native.SetCursorPos(x, y);
            Thread.Sleep(8);
        }
    }

    public static (int x, int y) CursorPos()
    {
        Native.GetCursorPos(out var p);
        return (p.X, p.Y);
    }

    public static void Click(int x, int y, string button = "left", int count = 1)
    {
        count = Math.Clamp(count, 1, 3);
        MoveTo(x, y);
        uint down, up;
        switch ((button ?? "left").ToLowerInvariant())
        {
            case "right": down = Native.MOUSEEVENTF_RIGHTDOWN; up = Native.MOUSEEVENTF_RIGHTUP; break;
            case "middle": down = Native.MOUSEEVENTF_MIDDLEDOWN; up = Native.MOUSEEVENTF_MIDDLEUP; break;
            default: down = Native.MOUSEEVENTF_LEFTDOWN; up = Native.MOUSEEVENTF_LEFTUP; break;
        }
        for (int i = 0; i < count; i++)
        {
            SendMouse(down);
            Thread.Sleep(35);
            SendMouse(up);
            if (i < count - 1) Thread.Sleep(70);
        }
        Thread.Sleep(60);
    }

    public static void ScrollAt(int x, int y, string direction, int amount)
    {
        MoveTo(x, y);
        Thread.Sleep(15);
        amount = Math.Clamp(amount, 1, 30);
        switch ((direction ?? "down").ToLowerInvariant())
        {
            case "up":
                for (int i = 0; i < amount; i++) { SendMouse(Native.MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)120)); Thread.Sleep(18); }
                break;
            case "left":
                for (int i = 0; i < amount; i++) { SendMouse(Native.MOUSEEVENTF_HWHEEL, 0, 0, unchecked((uint)120)); Thread.Sleep(18); }
                break;
            case "right":
                for (int i = 0; i < amount; i++) { SendMouse(Native.MOUSEEVENTF_HWHEEL, 0, 0, unchecked((uint)(-120))); Thread.Sleep(18); }
                break;
            default:
                for (int i = 0; i < amount; i++) { SendMouse(Native.MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)(-120))); Thread.Sleep(18); }
                break;
        }
        Thread.Sleep(60);
    }

    public static void Drag(int x1, int y1, int x2, int y2)
    {
        MoveTo(x1, y1);
        Thread.Sleep(40);
        SendMouse(Native.MOUSEEVENTF_LEFTDOWN);
        Thread.Sleep(50);
        int steps = 14;
        for (int i = 1; i <= steps; i++)
        {
            double t = (double)i / steps;
            MoveTo((int)Math.Round(x1 + (x2 - x1) * t), (int)Math.Round(y1 + (y2 - y1) * t));
            Thread.Sleep(14);
        }
        Thread.Sleep(50);
        SendMouse(Native.MOUSEEVENTF_LEFTUP);
        Thread.Sleep(60);
    }

    private static readonly Dictionary<string, int> SpecialKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        ["enter"] = 0x0D, ["return"] = 0x0D, ["tab"] = 0x09, ["esc"] = 0x1B, ["escape"] = 0x1B,
        ["space"] = 0x20, ["backspace"] = 0x08, ["delete"] = 0x2E, ["del"] = 0x2E, ["insert"] = 0x2D, ["ins"] = 0x2D,
        ["up"] = 0x26, ["down"] = 0x28, ["left"] = 0x25, ["right"] = 0x27,
        ["home"] = 0x24, ["end"] = 0x23, ["pageup"] = 0x21, ["pagedown"] = 0x22,
        ["printscreen"] = 0x2C, ["pause"] = 0x13, ["capslock"] = 0x14,
        ["+"] = 0xBB, ["plus"] = 0xBB, ["="] = 0xBB, ["equals"] = 0xBB,
        ["-"] = 0xBD, ["minus"] = 0xBD, [","] = 0xBC, ["comma"] = 0xBC,
        ["."] = 0xBE, ["period"] = 0xBE, ["/"] = 0xBF, ["slash"] = 0xBF,
        ["\\"] = 0xDC, ["backslash"] = 0xDC, [";"] = 0xBA, ["semicolon"] = 0xBA,
        ["'"] = 0xDE, ["apostrophe"] = 0xDE, ["`"] = 0xC0, ["grave"] = 0xC0,
        ["["] = 0xDB, ["]"] = 0xDD,
        ["win"] = 0x5B, ["windows"] = 0x5B, ["cmd"] = 0x5B, ["meta"] = 0x5B,
    };

    private static readonly HashSet<int> ExtendedVks = new() { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2C, 0x2D, 0x2E, 0x5B, 0x5C };

    public static (ushort vk, bool extended) KeyNameToVk(string name)
    {
        name = name.Trim();
        if (name.Length == 1)
        {
            char c = char.ToUpperInvariant(name[0]);
            if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return ((ushort)c, false);
        }
        if (SpecialKeys.TryGetValue(name, out int vk))
            return ((ushort)vk, ExtendedVks.Contains(vk));
        if (name.Length >= 2 && (name[0] == 'f' || name[0] == 'F') && int.TryParse(name[1..], out int fn) && fn >= 1 && fn <= 24)
            return ((ushort)(0x70 + fn - 1), false);
        throw new InputException("bad-key", $"Unknown key name: {name}");
    }

    public static (List<ushort> mods, ushort key, bool extended) ParseCombo(string combo)
    {
        var parts = combo.ToLowerInvariant().Split('+', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (parts.Length == 0) throw new InputException("bad-key", "Empty key combination");
        var mods = new List<ushort>();
        for (int i = 0; i < parts.Length - 1; i++)
        {
            switch (parts[i])
            {
                case "ctrl": case "control": mods.Add(0xA2); break; // VK_LCONTROL
                case "alt": mods.Add(0xA4); break; // VK_LMENU
                case "shift": mods.Add(0xA0); break; // VK_LSHIFT
                case "win": case "windows": mods.Add(0x5B); break;
                default: throw new InputException("bad-key", $"Unknown modifier: {parts[i]}");
            }
        }
        var (vk, ext) = KeyNameToVk(parts[^1]);
        return (mods, vk, ext);
    }

    public static void PressCombo(string combo)
    {
        var (mods, key, ext) = ParseCombo(combo);
        foreach (var m in mods) { SendKey(m, false, m == 0x5B); Thread.Sleep(8); }
        Thread.Sleep(12);
        SendKey(key, false, ext);
        Thread.Sleep(28);
        SendKey(key, true, ext);
        Thread.Sleep(10);
        for (int i = mods.Count - 1; i >= 0; i--) { SendKey(mods[i], true, mods[i] == 0x5B); Thread.Sleep(8); }
        Thread.Sleep(40);
    }

    public static void TypeText(string text)
    {
        if (string.IsNullOrEmpty(text)) return;
        foreach (char ch in text)
        {
            if (ch == '\r') continue;
            if (ch == '\n')
            {
                SendKey(0x0D, false);
                Thread.Sleep(18);
                SendKey(0x0D, true);
                Thread.Sleep(25);
                continue;
            }
            var inputs = new Native.INPUT[2];
            inputs[0].type = Native.INPUT_KEYBOARD;
            inputs[0].u.ki = new Native.KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = Native.KEYEVENTF_UNICODE, time = 0, dwExtraInfo = IntPtr.Zero };
            inputs[1].type = Native.INPUT_KEYBOARD;
            inputs[1].u.ki = new Native.KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP, time = 0, dwExtraInfo = IntPtr.Zero };
            Native.SendInput(2, inputs, Marshal.SizeOf<Native.INPUT>());
            Thread.Sleep(3);
        }
        Thread.Sleep(70);
    }

    // ---- Window focus helpers ------------------------------------------------

    public static IntPtr ForegroundWindow() => Native.GetForegroundWindow();

    public static uint WindowPid(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return 0;
        Native.GetWindowThreadProcessId(hwnd, out uint pid);
        return pid;
    }

    public static bool ActivateWindow(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd)) return false;
        if (Native.GetForegroundWindow() == hwnd) return true;
        if (Native.IsIconic(hwnd)) Native.ShowWindow(hwnd, Native.SW_RESTORE);
        uint fgThread = Native.GetWindowThreadProcessId(Native.GetForegroundWindow(), out _);
        uint targetThread = Native.GetWindowThreadProcessId(hwnd, out _);
        uint curThread = Native.GetCurrentThreadId();
        if (fgThread != 0) Native.AttachThreadInput(curThread, fgThread, true);
        if (targetThread != 0) Native.AttachThreadInput(curThread, targetThread, true);
        Native.BringWindowToTop(hwnd);
        Native.SetForegroundWindow(hwnd);
        if (fgThread != 0) Native.AttachThreadInput(curThread, fgThread, false);
        if (targetThread != 0) Native.AttachThreadInput(curThread, targetThread, false);
        Thread.Sleep(80);
        if (Native.GetForegroundWindow() == hwnd) return true;

        // Foreground lock workaround: a synthetic Alt tap lets SetForegroundWindow succeed.
        SendKey(0x12, false); Thread.Sleep(12); SendKey(0x12, true); Thread.Sleep(30);
        Native.ShowWindow(hwnd, 5);
        Native.SetForegroundWindow(hwnd);
        Native.BringWindowToTop(hwnd);
        Thread.Sleep(100);
        return Native.GetForegroundWindow() == hwnd;
    }

    /// <summary>Finds the topmost visible, non-minimized window owned by another process than excludePid.</summary>
    public static IntPtr TopWindowOfOtherProcess(int excludePid)
    {
        IntPtr found = IntPtr.Zero;
        Native.EnumWindows((h, l) =>
        {
            if (!Native.IsWindowOnScreen(h)) return true;
            if (Native.GetWindow(h, Native.GW_OWNER) != IntPtr.Zero) return true;
            long ex = Native.GetWindowLong(h, Native.GWL_EXSTYLE);
            if ((ex & Native.WS_EX_TOOLWINDOW) != 0) return true;
            if (Native.GetWindowTitle(h).Length == 0) return true;
            uint pid = WindowPid(h);
            if (pid == 0 || pid == excludePid) return true;
            found = h;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    /// <summary>
    /// Prepares focus before physical input. A bound window is brought forward; otherwise,
    /// if Skyfall itself is in front, focus is handed to the topmost other app so Skyfall
    /// never types into its own interface.
    /// </summary>
    public static void PrepareFocus(IntPtr boundHwnd, int excludePid)
    {
        if (boundHwnd != IntPtr.Zero)
        {
            var root = Native.GetAncestor(boundHwnd, Native.GA_ROOT);
            if (root != IntPtr.Zero) boundHwnd = root;
            if (!Native.IsWindow(boundHwnd)) throw new InputException("window-gone", "The bound window is no longer open.");
            if (!ActivateWindow(boundHwnd))
                throw new InputException("focus-failed", "Could not bring the bound window to the foreground.");
            return;
        }
        if (excludePid > 0)
        {
            var fg = ForegroundWindow();
            uint fgPid = WindowPid(fg);
            if (fgPid == (uint)excludePid)
            {
                var target = TopWindowOfOtherProcess(excludePid);
                if (target != IntPtr.Zero)
                {
                    ActivateWindow(target);
                    Thread.Sleep(60);
                }
            }
        }
        // Never send physical input into Skyfall's own interface.
        if (excludePid > 0 && WindowPid(ForegroundWindow()) == (uint)excludePid)
            throw new InputException("self-focus", "Skyfall's own window is in front. Open or focus the app you want to act on first.");
    }
}
