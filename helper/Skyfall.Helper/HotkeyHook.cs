using System.Runtime.InteropServices;

namespace Skyfall.Helper;

/// <summary>
/// Low-level keyboard hook. It never blocks ordinary keys except the configured
/// push-to-talk combination (so it can detect press-and-hold and release), and
/// reports a double-Escape to the app without consuming Escape.
/// </summary>
internal static class HotkeyHook
{
    private static Native.LowLevelKeyboardProc _proc = HookProc;
    private static IntPtr _hook = IntPtr.Zero;
    private static uint _threadId;
    private static Action<string, Dictionary<string, object>> _emit = (_, _) => { };

    private static volatile bool _pttEnabled;
    private static volatile int _pttVk;
    private static volatile bool _pttCtrl, _pttAlt, _pttShift;
    private static bool _pttHeld;
    private static DateTime _lastEsc = DateTime.MinValue;
    private static int _doubleEscMs = 700;

    public static void Start(Action<string, Dictionary<string, object>> emit)
    {
        _emit = emit;
        var t = new Thread(Run) { IsBackground = true, Name = "SkyfallHotkeyHook" };
        t.Start();
    }

    private static void Run()
    {
        _threadId = Native.GetCurrentThreadId();
        _hook = Native.SetWindowsHookEx(Native.WH_KEYBOARD_LL, _proc, Native.GetModuleHandle(null), 0);
        if (_hook == IntPtr.Zero) return;
        while (Native.GetMessage(out var msg, IntPtr.Zero, 0, 0) > 0) { }
        Native.UnhookWindowsHookEx(_hook);
    }

    public static void Configure(string accelerator, int doubleEscMs)
    {
        lock (typeof(HotkeyHook))
        {
            _doubleEscMs = Math.Clamp(doubleEscMs, 250, 1500);
            _pttEnabled = false; _pttVk = 0; _pttCtrl = _pttAlt = _pttShift = false;
            if (string.IsNullOrWhiteSpace(accelerator)) return;
            var parts = accelerator.Split('+', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            if (parts.Length == 0) return;
            bool ctrl = false, alt = false, shift = false;
            for (int i = 0; i < parts.Length - 1; i++)
            {
                switch (parts[i].ToLowerInvariant())
                {
                    case "control": case "ctrl": ctrl = true; break;
                    case "alt": case "option": alt = true; break;
                    case "shift": shift = true; break;
                    default: return; // unsupported modifier (e.g. Super) -> leave disabled
                }
            }
            int vk = AcceleratorKeyToVk(parts[^1]);
            if (vk == 0) return;
            _pttCtrl = ctrl; _pttAlt = alt; _pttShift = shift; _pttVk = vk; _pttEnabled = true;
        }
    }

    private static int AcceleratorKeyToVk(string key)
    {
        string k = key.Trim();
        if (k.Length == 1)
        {
            char c = char.ToUpperInvariant(k[0]);
            if (c >= 'A' && c <= 'Z') return c;
            if (c >= '0' && c <= '9') return c;
            return c switch
            {
                ' ' => 0x20, '`' => 0xC0, '-' => 0xBD, '=' => 0xBB, '[' => 0xDB, ']' => 0xDD,
                '\\' => 0xDC, ';' => 0xBA, '\'' => 0xDE, ',' => 0xBC, '.' => 0xBE, '/' => 0xBF,
                _ => 0
            };
        }
        return k.ToLowerInvariant() switch
        {
            "space" or "spacebar" => 0x20,
            "tab" => 0x09,
            "enter" or "return" => 0x0D,
            "esc" or "escape" => 0x1B,
            "backspace" => 0x08,
            "delete" or "del" => 0x2E,
            "insert" or "ins" => 0x2D,
            "up" => 0x26, "down" => 0x28, "left" => 0x25, "right" => 0x27,
            "home" => 0x24, "end" => 0x23, "pageup" => 0x21, "pagedown" => 0x22,
            "printscreen" => 0x2C, "pause" => 0x13,
            _ when k.Length >= 2 && (k[0] == 'f' || k[0] == 'F') && int.TryParse(k[1..], out int fn) && fn >= 1 && fn <= 24 => 0x70 + fn - 1,
            _ => 0
        };
    }

    private static bool Down(int vk) => (Native.GetAsyncKeyState(vk) & 0x8000) != 0;

    private static bool ModifiersMatch()
    {
        bool ctrl = Down(Native.VK_CONTROL);
        bool alt = Down(Native.VK_MENU);
        bool shift = Down(Native.VK_SHIFT);
        bool win = Down(Native.VK_LWIN) || Down(Native.VK_RWIN);
        return ctrl == _pttCtrl && alt == _pttAlt && shift == _pttShift && !win;
    }

    private static bool IsModifierVk(uint vk) => vk is 0x10 or 0x11 or 0x12 or 0x5B or 0x5C or 0xA0 or 0xA1 or 0xA2 or 0xA3 or 0xA4 or 0xA5;

    private static IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            var k = Marshal.PtrToStructure<Native.KBDLLHOOKSTRUCT>(lParam);
            int msg = wParam.ToInt32();
            bool isDown = msg == Native.WM_KEYDOWN || msg == Native.WM_SYSKEYDOWN;
            bool isUp = msg == Native.WM_KEYUP || msg == Native.WM_SYSKEYUP;
            bool injected = (k.flags & 0x10) != 0; // LLKHF_INJECTED
            if (!injected)
            {
                try
                {
                    if (_pttEnabled)
                    {
                        if (isDown && k.vkCode == (uint)_pttVk && !_pttHeld && ModifiersMatch())
                        {
                            _pttHeld = true;
                            _emit("ptt_down", new Dictionary<string, object>());
                            return (IntPtr)1;
                        }
                        if (isUp && k.vkCode == (uint)_pttVk && _pttHeld)
                        {
                            _pttHeld = false;
                            _emit("ptt_up", new Dictionary<string, object>());
                            return (IntPtr)1;
                        }
                    }

                    if (isDown)
                    {
                        bool repeat = (k.flags & 0x01) != 0;
                        if (!repeat)
                        {
                            if (k.vkCode == Native.VK_ESCAPE)
                            {
                                var now = DateTime.UtcNow;
                                if ((now - _lastEsc).TotalMilliseconds <= _doubleEscMs)
                                {
                                    _lastEsc = DateTime.MinValue;
                                    _emit("double_escape", new Dictionary<string, object>());
                                }
                                else _lastEsc = now;
                            }
                            else if (!IsModifierVk(k.vkCode))
                            {
                                _lastEsc = DateTime.MinValue;
                            }
                        }
                    }
                }
                catch { /* never break the hook chain */ }
            }
        }
        return Native.CallNextHookEx(_hook, nCode, wParam, lParam);
    }
}
