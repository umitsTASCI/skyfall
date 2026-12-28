using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows.Automation;
using Microsoft.Win32;

namespace Skyfall.Helper;

internal sealed class HelperException : Exception
{
    public string Code { get; }

    public HelperException(string code, string message) : base(message)
    {
        Code = code;
    }
}

internal static class Program
{
    private const string Version = "0.9.0";
    private const int WH_KEYBOARD_LL = 13;
    private const int WH_MOUSE_LL = 14;
    private const int WM_KEYDOWN = 0x0100;
    private const int WM_SYSKEYDOWN = 0x0104;
    private const int VK_ESCAPE = 0x1B;
    // Every mouse event Skyfall injects carries this private dwExtraInfo tag.
    // While the pointer lock is active the low-level mouse hook swallows every
    // untagged event, so the user's physical mouse cannot fight Skyfall's
    // pointer; tagged input from this helper still passes through. Keyboard
    // input (including the Esc x2 kill switch) is never blocked.
    private const uint SkyfallInputTag = 0x534B5946; // "SKYF"

    private static readonly object OutLock = new();
    private static readonly object KillLock = new();
    private static readonly object HookLock = new();
    private static bool _armed = true;
    private static int _escapeCount;
    private static long _lastEscapeMs;
    private static long _killWindowMs = 600;
    private static bool _hookActive;
    private static IntPtr _hookHandle = IntPtr.Zero;
    private static LowLevelKeyboardProc? _hookDelegate;
    private static bool _mouseHookActive;
    private static IntPtr _mouseHookHandle = IntPtr.Zero;
    private static LowLevelMouseProc? _mouseHookDelegate;
    private static bool _pointerLocked;
    private static bool _dryRun;
    private static bool _jpegCodecMissing;
    private static bool _noDxgi;
    private static DxgiCapture? _dxgi;
    private static long _dxgiNextRetryMs;
    private static readonly object CaptureGate = new();
    private static readonly object CursorLock = new();
    private static readonly object HeldKeysLock = new();
    private static readonly HashSet<ushort> _heldKeys = new();
    private static bool _systemCursorHidden;
    private const uint SPI_SETCURSORS = 0x0057;
    // Every OCR_* system cursor slot: normal, I-beam, wait, cross, up, size,
    // icon, the four diagonal/axis resize arrows, move, unavailable, hand,
    // app-starting and help. All are swapped to a transparent cursor while
    // Skyfall drives the desktop, then reloaded from the user's scheme.
    private static readonly uint[] SystemCursorIds =
    {
        32512, 32513, 32514, 32515, 32516, 32640, 32641, 32642,
        32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651,
    };

    private static async Task<int> Main(string[] args)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);

        string? token = Environment.GetEnvironmentVariable("SKYFALL_HELPER_TOKEN");
        if (string.IsNullOrEmpty(token))
        {
            Console.Error.WriteLine("SKYFALL_HELPER_TOKEN is required.");
            return 2;
        }

        bool noHook = false;
        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--dry-run":
                    _dryRun = true;
                    break;
                case "--no-hook":
                    noHook = true;
                    break;
                case "--no-dxgi":
                    _noDxgi = true;
                    break;
                case "--kill-window-ms":
                    if (i + 1 < args.Length && long.TryParse(args[++i], out long window))
                        _killWindowMs = Math.Clamp(window, 100, 5000);
                    break;
            }
        }

        // Consume the process's first ShowWindow call on the console window.
        // Windows overrides a process's first ShowWindow with the launching
        // STARTUPINFO show state (SW_HIDE when spawned from a background
        // client), which would otherwise hide the very window we focus.
        IntPtr consoleWindow = GetConsoleWindow();
        if (consoleWindow != IntPtr.Zero) ShowWindow(consoleWindow, SW_HIDE);
        TryEnableDpiAwareness();
        if (!noHook) StartKeyboardHook();
        if (!_dryRun)
        {
            // A previous helper may have been killed before restoring the
            // system cursor; reload the user's cursor scheme on every real
            // startup so a hidden cursor can never outlive the helper.
            try { SystemParametersInfoW(SPI_SETCURSORS, 0, IntPtr.Zero, 0); } catch { }
            // Same crash-safety for the render volume: if a previous helper
            // died mid-duck, restore the user's volume before serving commands.
            SystemAudio.RecoverStaleDuck();
            AppDomain.CurrentDomain.ProcessExit += (_, _) => RestoreProcessStateOnExit();
            AppDomain.CurrentDomain.UnhandledException += (_, _) => RestoreProcessStateOnExit();
            Console.CancelKeyPress += (_, _) => RestoreProcessStateOnExit();
        }

        WriteJson(new
        {
            @event = "hello",
            version = Version,
            pid = Environment.ProcessId,
            dryRun = _dryRun,
            hook = _hookActive,
        });
        // Warm the capture backend off the request path so the first capture
        // command does not pay D3D device creation cost.
        _ = Task.Run(() =>
        {
            try
            {
                lock (CaptureGate)
                {
                    EnsureDxgi();
                    _dxgi?.CaptureFrame(0.5, 100, out _);
                }
            }
            catch
            {
                // Capture commands retry and fall back to GDI on their own.
            }
        });

        string? line;
        while ((line = await Console.In.ReadLineAsync()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            JsonElement id = default;
            try
            {
                using JsonDocument doc = JsonDocument.Parse(line);
                JsonElement root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object)
                {
                    WriteError(null, "invalid_request", "Request must be a JSON object.");
                    continue;
                }
                if (root.TryGetProperty("id", out JsonElement idElement)) id = idElement.Clone();

                if (!root.TryGetProperty("token", out JsonElement tokenElement) ||
                    tokenElement.ValueKind != JsonValueKind.String ||
                    !FixedTimeEquals(tokenElement.GetString() ?? string.Empty, token))
                {
                    WriteError(ToIdObject(id), "unauthorized", "Invalid helper token.");
                    continue;
                }
                if (!root.TryGetProperty("cmd", out JsonElement cmdElement) ||
                    cmdElement.ValueKind != JsonValueKind.String)
                {
                    WriteError(ToIdObject(id), "invalid_request", "Missing cmd.");
                    continue;
                }

                try
                {
                    string command = cmdElement.GetString()!;
                    if (command == "uia_targets")
                    {
                        // UIA tree walks can take tens of milliseconds; run them off
                        // the request loop so 60 FPS capture keeps its cadence.
                        JsonElement scanId = id.ValueKind == JsonValueKind.Undefined ? id : id.Clone();
                        JsonElement scanPayload = root.TryGetProperty("payload", out JsonElement scanEl) &&
                            scanEl.ValueKind == JsonValueKind.Object
                            ? scanEl.Clone()
                            : default;
                        _ = Task.Run(() =>
                        {
                            try
                            {
                                WriteOk(ToIdObject(scanId), ScanTargets(scanPayload));
                            }
                            catch (HelperException ex)
                            {
                                WriteError(ToIdObject(scanId), ex.Code, ex.Message);
                            }
                            catch (Exception ex)
                            {
                                WriteError(ToIdObject(scanId), "uia_failed", ex.Message);
                            }
                        });
                        continue;
                    }
                    object result = await HandleAsync(command, root);
                    WriteOk(ToIdObject(id), result);
                }
                catch (HelperException ex)
                {
                    WriteError(ToIdObject(id), ex.Code, ex.Message);
                }
                catch (Exception ex)
                {
                    WriteError(ToIdObject(id), "internal_error", ex.Message);
                }
            }
            catch (JsonException)
            {
                WriteError(null, "invalid_json", "Request is not valid JSON.");
            }
        }
        // Normal stdin close (app quit / dispose): always put the user's
        // system cursors and render volume back before the process exits.
        RestoreProcessStateOnExit();
        return 0;
    }

    private static async Task<object> HandleAsync(string command, JsonElement root)
    {
        JsonElement payload = root.TryGetProperty("payload", out JsonElement p) && p.ValueKind == JsonValueKind.Object
            ? p
            : root;

        switch (command)
        {
            case "ping":
                return new
                {
                    pong = true,
                    pid = Environment.ProcessId,
                    version = Version,
                    dryRun = _dryRun,
                    hookActive = Volatile.Read(ref _hookActive),
                    mouseHookActive = Volatile.Read(ref _mouseHookActive),
                    pointerLocked = Volatile.Read(ref _pointerLocked),
                    armed = IsArmed(),
                };
            case "arm":
                SetArmed(true);
                return new { armed = true };
            case "status":
                return new
                {
                    armed = IsArmed(),
                    hookActive = Volatile.Read(ref _hookActive),
                    mouseHookActive = Volatile.Read(ref _mouseHookActive),
                    pointerLocked = Volatile.Read(ref _pointerLocked),
                    dryRun = _dryRun,
                };
            case "pointer_lock":
                return PointerLock();
            case "pointer_unlock":
                return PointerUnlock();
            case "input":
                return await Task.Run(() => PerformInput(payload));
            case "pointer_state":
                return PointerState();
            case "pointer_move_px":
                return await Task.Run(() => PointerMovePx(payload));
            case "pointer_move_smooth":
                return await Task.Run(() => PointerMoveSmooth(payload));
            case "pointer_click_smooth":
                return await Task.Run(() => PointerClickSmooth(payload));
            case "pointer_drag_smooth":
                return await Task.Run(() => PointerDragSmooth(payload));
            case "pointer_stroke_smooth":
                return await Task.Run(() => PointerStrokeSmooth(payload));
            case "pointer_button":
                return await Task.Run(() => PointerButton(payload));
            case "pointer_pressing":
                return PointerPressing();
            case "pointer_release_all":
                return await Task.Run(() => PointerReleaseAll());
            case "pointer_wheel":
                return await Task.Run(() => PointerWheel(payload));
            case "pointer_wheel_smooth":
                return await Task.Run(() => PointerWheelSmooth(payload));
            case "cursor_hide":
                return await Task.Run(() => CursorHide());
            case "cursor_restore":
                return await Task.Run(() => CursorRestore());
            case "audio_status":
                return await Task.Run(() => SystemAudio.Status(_dryRun));
            case "audio_duck":
                return await Task.Run(() => SystemAudio.Duck(
                    OptionalNumber(payload, "factor", 0.25),
                    (int)OptionalNumber(payload, "fadeMs", 220),
                    _dryRun));
            case "audio_restore":
                return await Task.Run(() => SystemAudio.Restore(
                    (int)OptionalNumber(payload, "fadeMs", 260),
                    _dryRun));
            case "capture":
                return CapturePayload(payload);
            case "bench_capture":
                return BenchCapture(payload);
            case "focus_window":
                return FocusWindow(payload);
            case "launch_app":
                return LaunchApp(payload);
            case "open_target":
                return OpenTarget(payload);
            case "window_control":
                return WindowControl(payload);
            case "list_windows":
                return ListWindows();
            case "clipboard_read":
                return ClipboardRead();
            case "clipboard_write":
                return ClipboardWrite(payload);
            case "uia_invoke":
                return UiaInvoke(payload);
            case "uia_set_value":
                return UiaSetValue(payload);
            case "uia_action":
                return UiaAction(payload);
            case "wait_for":
                return await Task.Run(() => WaitFor(payload));
            case "system_info":
                return await Task.Run(() => SystemInfo());
            case "volume_control":
                return await Task.Run(() => VolumeControl(payload));
            case "capture_image":
                return CaptureImagePayload(payload);
            case "shell_exec":
                return await Task.Run(() => ShellExec(payload));
            case "fs_list":
                return await Task.Run(() => FsList(payload));
            case "fs_read":
                return await Task.Run(() => FsRead(payload));
            case "fs_write":
                return await Task.Run(() => FsWrite(payload));
            case "fs_ops":
                return await Task.Run(() => FsOps(payload));
            case "fs_search":
                return await Task.Run(() => FsSearch(payload));
            case "probe_secure_field":
                return ProbeSecureField();
            case "uia_targets":
                return ScanTargets(payload);
            default:
                throw new HelperException("unknown_command", $"Unknown command: {command}");
        }
    }

    private static object? ToIdObject(JsonElement id)
    {
        if (id.ValueKind == JsonValueKind.Undefined) return null;
        return id;
    }

    private static void WriteOk(object? id, object result)
    {
        WriteJson(new Dictionary<string, object?> { ["id"] = id, ["ok"] = true, ["result"] = result });
    }

    private static void WriteError(object? id, string code, string message)
    {
        WriteJson(new Dictionary<string, object?>
        {
            ["id"] = id,
            ["ok"] = false,
            ["error"] = new Dictionary<string, object?> { ["code"] = code, ["message"] = message },
        });
    }

    private static void WriteEvent(string name)
    {
        WriteJson(new Dictionary<string, object?>
        {
            ["event"] = name,
            ["ts"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        });
    }

    private static void WriteJson(object value)
    {
        lock (OutLock)
        {
            try
            {
                Console.Out.WriteLine(JsonSerializer.Serialize(value));
                Console.Out.Flush();
            }
            catch (IOException)
            {
                // The parent closed our stdout pipe; the stdin loop ends on EOF.
            }
            catch (ObjectDisposedException)
            {
                // stdout was torn down while a background event was being sent.
            }
        }
    }

    private static bool FixedTimeEquals(string a, string b)
    {
        byte[] left = Encoding.UTF8.GetBytes(a);
        byte[] right = Encoding.UTF8.GetBytes(b);
        if (left.Length != right.Length) return false;
        int diff = 0;
        for (int i = 0; i < left.Length; i++) diff |= left[i] ^ right[i];
        return diff == 0;
    }

    // ---------- Kill switch ----------

    private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);
    private delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);

    private static bool IsArmed()
    {
        lock (KillLock) return _armed;
    }

    private static void SetArmed(bool armed)
    {
        lock (KillLock)
        {
            _armed = armed;
            _escapeCount = 0;
            // A disarmed helper (kill switch tripped) must never keep the
            // user's mouse locked.
            if (!armed) Volatile.Write(ref _pointerLocked, false);
        }
    }

    private static void StartKeyboardHook()
    {
        Thread thread = new(() =>
        {
            try
            {
                _hookDelegate = HookCallback;
                _hookHandle = SetWindowsHookExW(WH_KEYBOARD_LL, _hookDelegate, GetModuleHandleW(null), 0);
                if (_hookHandle == IntPtr.Zero)
                {
                    Volatile.Write(ref _hookActive, false);
                    return;
                }
                Volatile.Write(ref _hookActive, true);
                // The mouse lock shares this hook thread's message pump. A
                // failure to install it only disables the pointer lock; the
                // kill switch stays active.
                try
                {
                    _mouseHookDelegate = MouseHookCallback;
                    _mouseHookHandle = SetWindowsHookExW(WH_MOUSE_LL, _mouseHookDelegate, GetModuleHandleW(null), 0);
                    Volatile.Write(ref _mouseHookActive, _mouseHookHandle != IntPtr.Zero);
                }
                catch
                {
                    Volatile.Write(ref _mouseHookActive, false);
                }
                while (GetMessageW(out MSG msg, IntPtr.Zero, 0, 0) > 0)
                {
                    TranslateMessage(ref msg);
                    DispatchMessageW(ref msg);
                }
            }
            catch
            {
                Volatile.Write(ref _hookActive, false);
                Volatile.Write(ref _mouseHookActive, false);
            }
        })
        {
            IsBackground = true,
            Name = "SkyfallKeyboardHook",
        };
        thread.Start();
        Thread.Sleep(60);
    }

    private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0 && (wParam == (IntPtr)WM_KEYDOWN || wParam == (IntPtr)WM_SYSKEYDOWN))
        {
            int vk = Marshal.ReadInt32(lParam);
            if (vk == VK_ESCAPE)
            {
                long now = Environment.TickCount64;
                lock (KillLock)
                {
                    if (_escapeCount > 0 && now - _lastEscapeMs <= _killWindowMs)
                    {
                        _escapeCount = 0;
                        if (_armed)
                        {
                            _armed = false;
                            // Release the pointer lock and held keys before the host
                            // even hears about the kill switch.
                            Volatile.Write(ref _pointerLocked, false);
                            _ = Task.Run(() =>
                            {
                                ReleaseAllHeldKeys();
                                try { RawSend(new[] { MouseButton(MOUSEEVENTF_LEFTUP), MouseButton(MOUSEEVENTF_RIGHTUP), MouseButton(MOUSEEVENTF_MIDDLEUP) }); } catch { }
                                WriteEvent("kill_switch");
                            });
                        }
                    }
                    else
                    {
                        _escapeCount = 1;
                        _lastEscapeMs = now;
                    }
                }
            }
        }
        return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
    }

    private static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0 && Volatile.Read(ref _pointerLocked))
        {
            MSLLHOOKSTRUCT info = Marshal.PtrToStructure<MSLLHOOKSTRUCT>(lParam);
            // Swallow every physical / untagged mouse event (move, buttons,
            // wheel) while Skyfall owns the pointer. Only Skyfall's own tagged
            // SendInput events reach the desktop.
            if (info.dwExtraInfo != (IntPtr)SkyfallInputTag) return (IntPtr)1;
        }
        return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
    }

    private static object PointerLock()
    {
        if (_dryRun) return new { locked = false, dryRun = true, mouseHookActive = Volatile.Read(ref _mouseHookActive) };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before locking the pointer.");
        if (!Volatile.Read(ref _mouseHookActive))
            throw new HelperException("mouse_hook_unavailable", "Mouse lock hook is not active.");
        lock (KillLock)
        {
            if (!_armed)
                throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before locking the pointer.");
            Volatile.Write(ref _pointerLocked, true);
        }
        return new { locked = true, dryRun = false, mouseHookActive = true };
    }

    private static object PointerUnlock()
    {
        // Unlocking must always succeed — even after the kill switch tripped,
        // while disarmed, or in dry-run mode — so the user can never be left
        // with a frozen mouse.
        Volatile.Write(ref _pointerLocked, false);
        return new
        {
            locked = false,
            dryRun = _dryRun,
            mouseHookActive = Volatile.Read(ref _mouseHookActive),
        };
    }

    // ---------- Skyfall Pointer (physical pixel primitives) ----------
    // Shared by the TS SkyfallPointer orchestrator: SetCursorPos gives exact
    // per-monitor physical pixels at any DPI, while button/wheel events use
    // SendInput so they go through the normal Windows input queue.

    private static bool PointerButtonDown(int vk)
    {
        return (GetAsyncKeyState(vk) & 0x8000) != 0;
    }

    private static object PointerButtonsState()
    {
        bool left = PointerButtonDown(VK_LBUTTON);
        bool right = PointerButtonDown(VK_RBUTTON);
        bool middle = PointerButtonDown(VK_MBUTTON);
        bool x1 = PointerButtonDown(VK_XBUTTON1);
        bool x2 = PointerButtonDown(VK_XBUTTON2);
        return new { left, right, middle, x1, x2, any = left || right || middle || x1 || x2 };
    }

    private static object PointerState()
    {
        POINT cursor = new();
        bool ok = GetCursorPos(out cursor);
        if (!ok) throw new HelperException("pointer_state_failed", $"GetCursorPos failed (error {Marshal.GetLastWin32Error()}).");
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        int pw = Math.Max(1, GetSystemMetrics(SM_CXSCREEN));
        int ph = Math.Max(1, GetSystemMetrics(SM_CYSCREEN));
        object primaryRect = new Dictionary<string, object?> { ["x"] = 0, ["y"] = 0, ["width"] = pw, ["height"] = ph };
        object virtualRect = new Dictionary<string, object?> { ["x"] = vx, ["y"] = vy, ["width"] = vw, ["height"] = vh };
        return new
        {
            x = cursor.X,
            y = cursor.Y,
            primary = primaryRect,
            @virtual = virtualRect,
            buttons = PointerButtonsState(),
            pointerLocked = Volatile.Read(ref _pointerLocked),
            mouseHookActive = Volatile.Read(ref _mouseHookActive),
            dryRun = _dryRun,
        };
    }

    private static void EmitMouseMovePx(int px, int py)
    {
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        int cx = Math.Clamp(px, vx, vx + vw - 1);
        int cy = Math.Clamp(py, vy, vy + vh - 1);
        if (_dryRun) return;
        int dx = (int)Math.Round((cx - vx) * 65535.0 / Math.Max(1, vw - 1));
        int dy = (int)Math.Round((cy - vy) * 65535.0 / Math.Max(1, vh - 1));
        INPUT move = new()
        {
            type = INPUT_MOUSE,
            u = new INPUTUNION
            {
                mi = new MOUSEINPUT
                {
                    dx = Math.Clamp(dx, 0, 65535),
                    dy = Math.Clamp(dy, 0, 65535),
                    dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    dwExtraInfo = (IntPtr)SkyfallInputTag,
                },
            },
        };
        RawSend(new[] { move });
        if (GetCursorPos(out POINT actual))
        {
            if (Math.Abs(actual.X - cx) > 1 || Math.Abs(actual.Y - cy) > 1)
            {
                SetCursorPos(cx, cy);
            }
        }
    }

    private static double EaseInOutCubic(double t)
    {
        double c = Math.Clamp(t, 0.0, 1.0);
        return c < 0.5 ? 4.0 * c * c * c : 1.0 - Math.Pow(-2.0 * c + 2.0, 3.0) / 2.0;
    }

    private static double MinimumJerk(double t)
    {
        double c = Math.Clamp(t, 0.0, 1.0);
        return c * c * c * (10.0 + c * (-15.0 + 6.0 * c));
    }

    private static int FittsDurationMs(int baseMs, double dist)
    {
        if (baseMs <= 0) return 0;
        if (dist < 6.0) return Math.Min(baseMs, 35);
        double factor = 0.55 + 0.60 * Math.Log2(1.0 + dist / 140.0);
        return (int)Math.Clamp(Math.Round(baseMs * factor), 60, 3000);
    }

    private static bool OptionalBool(JsonElement obj, string name, bool fallback)
    {
        if (!obj.TryGetProperty(name, out JsonElement el)) return fallback;
        if (el.ValueKind == JsonValueKind.True) return true;
        if (el.ValueKind == JsonValueKind.False) return false;
        return fallback;
    }

    private static void SmoothMoveSegmentPx(
        int fromX,
        int fromY,
        int toX,
        int toY,
        int durationMs,
        bool checkArmed = true,
        bool humanized = true)
    {
        double dx = toX - fromX;
        double dy = toY - fromY;
        double dist = Math.Sqrt(dx * dx + dy * dy);
        if (_dryRun || durationMs <= 0 || dist < 3.0)
        {
            if (checkArmed && !IsArmed())
                throw new HelperException("kill_switch_active", "Kill switch interrupted pointer move.");
            EmitMouseMovePx(toX, toY);
            return;
        }

        int effectiveMs = humanized ? FittsDurationMs(durationMs, dist) : durationMs;
        int steps = Math.Clamp(effectiveMs / 4, 5, 220);

        // Organic cubic Bezier control points perpendicular to the travel vector.
        double nx = -dy / dist;
        double ny = dx / dist;
        double sign = Random.Shared.Next(2) == 0 ? 1.0 : -1.0;
        double arcMag = humanized && dist >= 24.0
            ? Math.Min(48.0, dist * (0.04 + Random.Shared.NextDouble() * 0.05)) * sign
            : 0.0;
        double c1Shift = arcMag * (0.75 + Random.Shared.NextDouble() * 0.4);
        double c2Shift = arcMag * (0.35 + Random.Shared.NextDouble() * 0.55);
        double c1x = fromX + dx * 0.28 + nx * c1Shift;
        double c1y = fromY + dy * 0.28 + ny * c1Shift;
        double c2x = fromX + dx * 0.72 + nx * c2Shift;
        double c2y = fromY + dy * 0.72 + ny * c2Shift;

        // Subtle natural overshoot on long sweeps, pulling back smoothly to exact target.
        bool overshoot = humanized && dist > 360.0;
        double overPx = overshoot ? (3.0 + Random.Shared.NextDouble() * 2.5) : 0.0;
        double overX = toX + (dx / dist) * overPx;
        double overY = toY + (dy / dist) * overPx;
        double jitterAmp = humanized && dist >= 40.0 ? 0.9 : 0.0;

        Stopwatch sw = Stopwatch.StartNew();
        for (int i = 1; i <= steps; i++)
        {
            if (checkArmed && !IsArmed())
                throw new HelperException("kill_switch_active", "Kill switch interrupted pointer move.");
            double rawT = (double)i / steps;
            double t = humanized ? MinimumJerk(rawT) : EaseInOutCubic(rawT);
            double px;
            double py;
            if (overshoot && rawT > 0.88)
            {
                double backT = MinimumJerk((rawT - 0.88) / 0.12);
                px = overX + (toX - overX) * backT;
                py = overY + (toY - overY) * backT;
            }
            else
            {
                double endX = overshoot ? overX : toX;
                double endY = overshoot ? overY : toY;
                double u = 1.0 - t;
                px = u * u * u * fromX + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * endX;
                py = u * u * u * fromY + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * endY;
            }
            // Physiological micro-jitter strictly tapers to 0.0 at start & landing.
            if (jitterAmp > 0.0 && i < steps)
            {
                double envelope = Math.Sin(Math.PI * rawT);
                px += (Random.Shared.NextDouble() * 2.0 - 1.0) * jitterAmp * envelope;
                py += (Random.Shared.NextDouble() * 2.0 - 1.0) * jitterAmp * envelope;
            }
            EmitMouseMovePx((int)Math.Round(px), (int)Math.Round(py));
            double targetMs = effectiveMs * rawT;
            double remaining = targetMs - sw.Elapsed.TotalMilliseconds;
            if (remaining >= 1.5) Thread.Sleep((int)Math.Floor(remaining));
            else if (remaining > 0.15) Thread.SpinWait(64);
        }
        // Final point is ALWAYS exact pixel target (0.0px curve/jitter bias).
        EmitMouseMovePx(toX, toY);
    }

    private static List<ushort> ParseModifierVks(JsonElement payload)
    {
        List<ushort> vks = new();
        if (!payload.TryGetProperty("modifiers", out JsonElement modsEl) || modsEl.ValueKind != JsonValueKind.Array)
            return vks;
        foreach (JsonElement item in modsEl.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) continue;
            string name = (item.GetString() ?? string.Empty).Trim();
            if (name.Length == 0) continue;
            ushort vk = ResolveKey(name);
            if (!vks.Contains(vk)) vks.Add(vk);
        }
        return vks;
    }

    private static void HoldModifiers(List<ushort> vks)
    {
        if (vks.Count == 0 || _dryRun) return;
        foreach (ushort vk in vks)
        {
            RawSend(new[] { KeyInput(vk, true) });
            lock (HeldKeysLock) _heldKeys.Add(vk);
        }
        Thread.Sleep(12);
    }

    private static void ReleaseModifiers(List<ushort> vks)
    {
        if (vks.Count == 0 || _dryRun) return;
        for (int i = vks.Count - 1; i >= 0; i--)
        {
            ushort vk = vks[i];
            try { RawSend(new[] { KeyInput(vk, false) }); } catch { }
            lock (HeldKeysLock) _heldKeys.Remove(vk);
        }
    }

    private static void ReleaseAllHeldKeys()
    {
        if (_dryRun) return;
        ushort[] keys;
        lock (HeldKeysLock)
        {
            if (_heldKeys.Count == 0) return;
            keys = _heldKeys.ToArray();
            _heldKeys.Clear();
        }
        foreach (ushort vk in keys)
        {
            try { RawSend(new[] { KeyInput(vk, false) }); } catch { }
        }
    }

    private static object PointerMovePx(JsonElement payload)
    {
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before moving the pointer.");
        if (payload.ValueKind != JsonValueKind.Object)
            throw new HelperException("invalid_action", "pointer_move_px payload must be an object.");
        int x = RequiredInt(payload, "x", -100000, 100000);
        int y = RequiredInt(payload, "y", -100000, 100000);
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        int cx = Math.Clamp(x, vx, vx + vw - 1);
        int cy = Math.Clamp(y, vy, vy + vh - 1);
        EmitMouseMovePx(cx, cy);
        POINT actual = new();
        if (!GetCursorPos(out actual))
            throw new HelperException("pointer_state_failed", $"GetCursorPos failed (error {Marshal.GetLastWin32Error()}).");
        return new { moved = true, x = actual.X, y = actual.Y, requestedX = cx, requestedY = cy, dryRun = _dryRun };
    }

    private static object PointerMoveSmooth(JsonElement payload)
    {
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before moving the pointer.");
        int x = RequiredInt(payload, "x", -100000, 100000);
        int y = RequiredInt(payload, "y", -100000, 100000);
        int durationMs = (int)Math.Clamp(OptionalNumber(payload, "durationMs", 165), 0, 3000);
        bool humanized = OptionalBool(payload, "humanized", true);
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        int cx = Math.Clamp(x, vx, vx + vw - 1);
        int cy = Math.Clamp(y, vy, vy + vh - 1);
        Stopwatch sw = Stopwatch.StartNew();
        GetCursorPos(out POINT start);
        SmoothMoveSegmentPx(start.X, start.Y, cx, cy, durationMs, checkArmed: true, humanized: humanized);
        GetCursorPos(out POINT actual);
        return new
        {
            moved = true,
            x = actual.X,
            y = actual.Y,
            requestedX = cx,
            requestedY = cy,
            humanized,
            elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2),
            dryRun = _dryRun,
        };
    }

    private static INPUT PointerButtonInput(string button, bool down)
    {
        uint flag;
        uint mouseData = 0;
        switch (button)
        {
            case "left": flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP; break;
            case "right": flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP; break;
            case "middle": flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP; break;
            case "x1": flag = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; mouseData = XBUTTON1; break;
            case "x2": flag = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP; mouseData = XBUTTON2; break;
            default: throw new HelperException("invalid_action", "button must be left, right, middle, x1 or x2.");
        }
        return new INPUT
        {
            type = INPUT_MOUSE,
            u = new INPUTUNION
            {
                mi = new MOUSEINPUT { dwFlags = flag, mouseData = mouseData, dwExtraInfo = (IntPtr)SkyfallInputTag },
            },
        };
    }

    private static object PointerClickSmooth(JsonElement payload)
    {
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before clicking.");
        int x = RequiredInt(payload, "x", -100000, 100000);
        int y = RequiredInt(payload, "y", -100000, 100000);
        string button = NormalizePointerButton(payload);
        int count = (int)Math.Clamp(OptionalNumber(payload, "count", 1), 1, 3);
        int durationMs = (int)Math.Clamp(OptionalNumber(payload, "durationMs", 165), 0, 3000);
        int holdMs = (int)Math.Clamp(OptionalNumber(payload, "holdMs", 0), 0, 10000);
        bool humanized = OptionalBool(payload, "humanized", true);
        int settleMs = (int)Math.Clamp(OptionalNumber(payload, "settleMs", humanized ? 28 : 0), 0, 1000);
        int clickHoldMs = (int)Math.Clamp(OptionalNumber(payload, "clickHoldMs", humanized ? 32 : 4), 0, 500);
        List<ushort> mods = ParseModifierVks(payload);
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        int cx = Math.Clamp(x, vx, vx + vw - 1);
        int cy = Math.Clamp(y, vy, vy + vh - 1);
        Stopwatch sw = Stopwatch.StartNew();
        GetCursorPos(out POINT start);
        SmoothMoveSegmentPx(start.X, start.Y, cx, cy, durationMs, checkArmed: true, humanized: humanized);
        if (!_dryRun)
        {
            try
            {
                if (settleMs > 0) Thread.Sleep(settleMs);
                HoldModifiers(mods);
                for (int i = 0; i < count; i++)
                {
                    if (!IsArmed()) throw new HelperException("kill_switch_active", "Kill switch interrupted click.");
                    if (i > 0) Thread.Sleep(humanized ? (40 + Random.Shared.Next(15)) : 45);
                    int pressMs = holdMs > 0
                        ? holdMs
                        : (humanized ? Math.Max(16, clickHoldMs + Random.Shared.Next(-6, 7)) : clickHoldMs);
                    if (pressMs > 0)
                    {
                        RawSend(new[] { PointerButtonInput(button, true) });
                        try
                        {
                            long end = Environment.TickCount64 + pressMs;
                            while (Environment.TickCount64 < end && IsArmed())
                                Thread.Sleep(Math.Min(15, (int)Math.Max(1, end - Environment.TickCount64)));
                        }
                        finally
                        {
                            try { RawSend(new[] { PointerButtonInput(button, false) }); } catch { }
                        }
                    }
                    else
                    {
                        RawSend(new[] { PointerButtonInput(button, true) });
                        Thread.Sleep(4);
                        RawSend(new[] { PointerButtonInput(button, false) });
                    }
                }
            }
            finally
            {
                ReleaseModifiers(mods);
            }
        }
        GetCursorPos(out POINT actual);
        return new
        {
            performed = true,
            x = actual.X,
            y = actual.Y,
            requestedX = cx,
            requestedY = cy,
            button,
            count,
            elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2),
            dryRun = _dryRun,
        };
    }

    private static object PointerDragSmooth(JsonElement payload)
    {
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before dragging.");
        if (!payload.TryGetProperty("from", out JsonElement fromEl) || fromEl.ValueKind != JsonValueKind.Object)
            throw new HelperException("invalid_action", "pointer_drag_smooth needs from {x,y}.");
        if (!payload.TryGetProperty("to", out JsonElement toEl) || toEl.ValueKind != JsonValueKind.Object)
            throw new HelperException("invalid_action", "pointer_drag_smooth needs to {x,y}.");
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        int ClampX(int v) => Math.Clamp(v, vx, vx + vw - 1);
        int ClampY(int v) => Math.Clamp(v, vy, vy + vh - 1);

        int fx = ClampX(RequiredInt(fromEl, "x", -100000, 100000));
        int fy = ClampY(RequiredInt(fromEl, "y", -100000, 100000));
        int tx = ClampX(RequiredInt(toEl, "x", -100000, 100000));
        int ty = ClampY(RequiredInt(toEl, "y", -100000, 100000));
        string button = NormalizePointerButton(payload);
        if (button == "x1" || button == "x2") button = "left";
        bool humanized = OptionalBool(payload, "humanized", true);
        int durationMs = (int)Math.Clamp(OptionalNumber(payload, "durationMs", 240), 0, 60000);
        int holdMs = (int)Math.Clamp(OptionalNumber(payload, "holdMs", 50), 0, 5000);
        int settleMs = (int)Math.Clamp(OptionalNumber(payload, "settleMs", 40), 0, 5000);
        List<ushort> mods = ParseModifierVks(payload);

        List<(int x, int y)> path = new();
        if (payload.TryGetProperty("waypoints", out JsonElement wpEl) && wpEl.ValueKind == JsonValueKind.Array)
        {
            foreach (JsonElement item in wpEl.EnumerateArray())
            {
                if (path.Count >= 4096) break;
                if (item.ValueKind != JsonValueKind.Object) continue;
                path.Add((ClampX(RequiredInt(item, "x", -100000, 100000)), ClampY(RequiredInt(item, "y", -100000, 100000))));
            }
        }
        path.Add((tx, ty));

        Stopwatch sw = Stopwatch.StartNew();
        GetCursorPos(out POINT start);
        SmoothMoveSegmentPx(start.X, start.Y, fx, fy, Math.Min(durationMs, 160), checkArmed: true, humanized: humanized);
        bool down = false;
        if (!_dryRun)
        {
            try
            {
                HoldModifiers(mods);
                RawSend(new[] { PointerButtonInput(button, true) });
                down = true;
                if (holdMs > 0) Thread.Sleep(holdMs);
                int curX = fx, curY = fy;
                int segDuration = Math.Max(16, durationMs / Math.Max(1, path.Count));
                foreach (var (wx, wy) in path)
                {
                    SmoothMoveSegmentPx(curX, curY, wx, wy, segDuration, checkArmed: true, humanized: humanized);
                    curX = wx;
                    curY = wy;
                }
                if (settleMs > 0) Thread.Sleep(settleMs);
            }
            finally
            {
                if (down)
                {
                    try { RawSend(new[] { PointerButtonInput(button, false) }); } catch { }
                }
                ReleaseModifiers(mods);
            }
        }
        GetCursorPos(out POINT actual);
        return new
        {
            performed = true,
            x = actual.X,
            y = actual.Y,
            from = new { x = fx, y = fy },
            to = new { x = tx, y = ty },
            waypoints = path.Count - 1,
            button,
            humanized,
            elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2),
            dryRun = _dryRun,
        };
    }

    // ---------- Freehand pixel-exact strokes ----------
    // Draws through the supplied control points without humanize jitter:
    // smooth = Catmull-Rom spline through every point, linear = densified
    // polyline, raw = exact points. Timing follows the requested duration so
    // drawing speed is predictable and kill-switch checks stay responsive.

    private static (double x, double y) CatmullRomPoint(
        (double x, double y) p0,
        (double x, double y) p1,
        (double x, double y) p2,
        (double x, double y) p3,
        double t)
    {
        double t2 = t * t;
        double t3 = t2 * t;
        return (
            0.5 * (2 * p1.x + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
            0.5 * (2 * p1.y + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3)
        );
    }

    private static double PointDistance((int x, int y) a, (int x, int y) b)
    {
        double dx = a.x - b.x;
        double dy = a.y - b.y;
        return Math.Sqrt(dx * dx + dy * dy);
    }

    private static List<(int x, int y)> DensifyStrokePx(
        List<(int x, int y)> points,
        string curve,
        double stepPx,
        int maxStepsPerSegment,
        int maxTotalPoints)
    {
        List<(int x, int y)> output = new();
        void Push(double x, double y)
        {
            if (output.Count >= maxTotalPoints) return;
            (int px, int py) = ((int)Math.Round(x), (int)Math.Round(y));
            if (output.Count == 0 || output[^1].x != px || output[^1].y != py)
                output.Add((px, py));
        }
        if (points.Count == 0) return output;
        if (curve == "raw")
        {
            foreach (var point in points) Push(point.x, point.y);
            return output;
        }
        int lastIndex = points.Count - 1;
        Push(points[0].x, points[0].y);
        double step = Math.Max(0.25, stepPx);
        for (int i = 0; i < lastIndex && output.Count < maxTotalPoints; i++)
        {
            var p1 = points[i];
            var p2 = points[i + 1];
            if (curve == "smooth")
            {
                var p0 = points[Math.Max(0, i - 1)];
                var p3 = points[Math.Min(lastIndex, i + 2)];
                double est = PointDistance(p0, p1) + PointDistance(p1, p2) + PointDistance(p2, p3);
                int steps = Math.Max(2, Math.Min(maxStepsPerSegment, (int)Math.Ceiling(est / step)));
                for (int k = 1; k <= steps; k++)
                {
                    if (k == steps)
                    {
                        Push(p2.x, p2.y);
                    }
                    else
                    {
                        var sample = CatmullRomPoint(p0, p1, p2, p3, (double)k / steps);
                        Push(sample.x, sample.y);
                    }
                }
            }
            else
            {
                double len = PointDistance(p1, p2);
                int steps = Math.Max(1, Math.Min(maxStepsPerSegment, (int)Math.Ceiling(len / step)));
                for (int k = 1; k <= steps; k++)
                {
                    double t = (double)k / steps;
                    if (k == steps) Push(p2.x, p2.y);
                    else Push(p1.x + (p2.x - p1.x) * t, p1.y + (p2.y - p1.y) * t);
                }
            }
        }
        return output;
    }

    private static object PointerStrokeSmooth(JsonElement payload)
    {
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before drawing.");
        if (payload.ValueKind != JsonValueKind.Object)
            throw new HelperException("invalid_action", "pointer_stroke_smooth payload must be an object.");
        if (!payload.TryGetProperty("points", out JsonElement pointsEl) || pointsEl.ValueKind != JsonValueKind.Array)
            throw new HelperException("invalid_action", "pointer_stroke_smooth needs points [{x,y}, ...].");
        string curve = payload.TryGetProperty("curve", out JsonElement curveEl) && curveEl.ValueKind == JsonValueKind.String
            ? (curveEl.GetString() ?? "smooth").Trim().ToLowerInvariant()
            : "smooth";
        if (curve != "smooth" && curve != "linear" && curve != "raw")
            throw new HelperException("invalid_action", "curve must be smooth, linear or raw.");
        string button = NormalizePointerButton(payload);
        if (button == "x1" || button == "x2") button = "left";
        int durationMs = (int)Math.Clamp(OptionalNumber(payload, "durationMs", 600), 0, 120000);
        int holdMs = (int)Math.Clamp(OptionalNumber(payload, "holdMs", 15), 0, 5000);
        int settleMs = (int)Math.Clamp(OptionalNumber(payload, "settleMs", 15), 0, 5000);
        List<ushort> mods = ParseModifierVks(payload);

        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        int ClampX(int v) => Math.Clamp(v, vx, vx + vw - 1);
        int ClampY(int v) => Math.Clamp(v, vy, vy + vh - 1);

        List<(int x, int y)> control = new();
        foreach (JsonElement item in pointsEl.EnumerateArray())
        {
            if (control.Count >= 4096) break;
            if (item.ValueKind != JsonValueKind.Object) continue;
            control.Add((
                ClampX(RequiredInt(item, "x", -100000, 100000)),
                ClampY(RequiredInt(item, "y", -100000, 100000))
            ));
        }
        if (control.Count < 2)
            throw new HelperException("invalid_action", "stroke needs at least 2 valid points.");
        List<(int x, int y)> dense = DensifyStrokePx(control, curve, 1.5, 2048, 100000);
        if (dense.Count == 0) dense.Add(control[^1]);

        int[] cum = new int[dense.Count];
        for (int i = 1; i < dense.Count; i++)
            cum[i] = cum[i - 1] + (int)Math.Round(PointDistance(dense[i - 1], dense[i]));
        int totalLen = Math.Max(0, cum[^1]);

        Stopwatch sw = Stopwatch.StartNew();
        bool down = false;
        if (!_dryRun)
        {
            try
            {
                if (!IsArmed()) throw new HelperException("kill_switch_active", "Kill switch interrupted stroke.");
                HoldModifiers(mods);
                EmitMouseMovePx(dense[0].x, dense[0].y);
                RawSend(new[] { PointerButtonInput(button, true) });
                down = true;
                if (holdMs > 0)
                {
                    long holdEnd = Environment.TickCount64 + holdMs;
                    while (Environment.TickCount64 < holdEnd)
                    {
                        if (!IsArmed()) throw new HelperException("kill_switch_active", "Kill switch interrupted stroke.");
                        Thread.Sleep((int)Math.Min(10, Math.Max(1, holdEnd - Environment.TickCount64)));
                    }
                }
                sw.Restart();
                if (durationMs <= 0 || dense.Count <= 1)
                {
                    for (int i = 0; i < dense.Count; i++)
                    {
                        if ((i & 63) == 0 && !IsArmed())
                            throw new HelperException("kill_switch_active", "Kill switch interrupted stroke.");
                        EmitMouseMovePx(dense[i].x, dense[i].y);
                    }
                }
                else
                {
                    int segIndex = 0;
                    int lastX = dense[0].x;
                    int lastY = dense[0].y;
                    while (true)
                    {
                        if (!IsArmed())
                            throw new HelperException("kill_switch_active", "Kill switch interrupted stroke.");
                        double elapsed = sw.Elapsed.TotalMilliseconds;
                        double frac = Math.Min(1.0, elapsed / durationMs);
                        double targetDist = totalLen * frac;
                        while (segIndex < dense.Count - 2 && cum[segIndex + 1] < targetDist) segIndex++;
                        int x, y;
                        if (frac >= 1.0 || dense.Count == 1)
                        {
                            (x, y) = dense[^1];
                        }
                        else
                        {
                            int next = Math.Min(dense.Count - 1, segIndex + 1);
                            int segLen = cum[next] - cum[segIndex];
                            double along = segLen > 0 ? Math.Clamp((targetDist - cum[segIndex]) / segLen, 0.0, 1.0) : 1.0;
                            x = (int)Math.Round(dense[segIndex].x + (dense[next].x - dense[segIndex].x) * along);
                            y = (int)Math.Round(dense[segIndex].y + (dense[next].y - dense[segIndex].y) * along);
                        }
                        if (x != lastX || y != lastY || frac >= 1.0)
                        {
                            EmitMouseMovePx(x, y);
                            lastX = x;
                            lastY = y;
                        }
                        if (frac >= 1.0) break;
                        double remain = durationMs - sw.Elapsed.TotalMilliseconds;
                        if (remain <= 0) continue;
                        if (remain > 1.5) Thread.Sleep(1);
                        else Thread.SpinWait(64);
                    }
                    EmitMouseMovePx(dense[^1].x, dense[^1].y);
                }
                if (settleMs > 0)
                {
                    long settleEnd = Environment.TickCount64 + settleMs;
                    while (Environment.TickCount64 < settleEnd)
                    {
                        if (!IsArmed()) throw new HelperException("kill_switch_active", "Kill switch interrupted stroke.");
                        Thread.Sleep((int)Math.Min(10, Math.Max(1, settleEnd - Environment.TickCount64)));
                    }
                }
            }
            finally
            {
                if (down)
                {
                    try { RawSend(new[] { PointerButtonInput(button, false) }); } catch { }
                }
                ReleaseModifiers(mods);
            }
        }
        GetCursorPos(out POINT actual);
        return new
        {
            performed = true,
            x = actual.X,
            y = actual.Y,
            points = dense.Count,
            controlPoints = control.Count,
            lengthPx = totalLen,
            curve,
            button,
            durationMs,
            elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2),
            dryRun = _dryRun,
        };
    }

    private static List<int> BuildScrollPulses(int totalDelta, bool humanized, int stepDelayMs)
    {
        var pulses = new List<int>();
        if (totalDelta <= 36)
        {
            if (humanized && totalDelta >= 28 && stepDelayMs > 0)
            {
                int first = totalDelta / 2;
                pulses.Add(first);
                pulses.Add(totalDelta - first);
            }
            else
            {
                pulses.Add(totalDelta);
            }
            return pulses;
        }

        int count;
        if (humanized && stepDelayMs > 0)
        {
            int chunk = totalDelta <= 180 ? 24 : totalDelta <= 600 ? 48 : 96;
            count = Math.Clamp((int)Math.Ceiling(totalDelta / (double)chunk), 2, 28);
        }
        else
        {
            count = totalDelta <= 120 ? 1 : Math.Clamp((int)Math.Ceiling(totalDelta / 120.0), 2, 24);
        }

        if (count <= 1)
        {
            pulses.Add(totalDelta);
            return pulses;
        }

        if (count >= 4 && humanized)
        {
            var weights = new double[count];
            double weightSum = 0;
            for (int i = 0; i < count; i++)
            {
                weights[i] = 0.65 + 0.7 * Math.Sin(Math.PI * (i + 0.5) / count);
                weightSum += weights[i];
            }
            int assigned = 0;
            for (int i = 0; i < count; i++)
            {
                int share = Math.Max(1, (int)Math.Floor((totalDelta * weights[i]) / weightSum));
                pulses.Add(share);
                assigned += share;
            }
            int diff = totalDelta - assigned;
            int idx = count / 2;
            while (diff != 0)
            {
                if (diff > 0)
                {
                    pulses[idx]++;
                    diff--;
                }
                else if (pulses[idx] > 1)
                {
                    pulses[idx]--;
                    diff++;
                }
                idx = (idx + 1) % count;
            }
            return pulses;
        }

        int baseShare = totalDelta / count;
        int rem = totalDelta % count;
        for (int i = 0; i < count; i++)
        {
            pulses.Add(baseShare + (i < rem ? 1 : 0));
        }
        return pulses;
    }

    private static object PointerWheelSmooth(JsonElement payload)
    {
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before scrolling.");
        string direction = RequiredString(payload, "direction").ToLowerInvariant();
        if (direction is not ("up" or "down" or "left" or "right"))
            throw new HelperException("invalid_action", "direction must be up, down, left or right.");
        int amount = (int)Math.Clamp(OptionalNumber(payload, "amount", 3), 1, 100);
        int requestedTotal = (int)Math.Round(OptionalNumber(payload, "totalDelta", 0));
        int totalDelta = requestedTotal > 0 ? Math.Clamp(requestedTotal, 10, 120000) : amount * 120;
        bool humanized = OptionalBool(payload, "humanized", true);
        int stepDelayMs = (int)Math.Clamp(OptionalNumber(payload, "stepDelayMs", humanized ? 18 : 0), 0, 500);
        bool horizontal = direction is "left" or "right";
        int sign = direction is "up" or "right" ? 1 : -1;
        List<ushort> mods = ParseModifierVks(payload);
        List<int> pulseList = BuildScrollPulses(totalDelta, humanized, stepDelayMs);

        if (!_dryRun)
        {
            try
            {
                if (mods.Count > 0) HoldModifiers(mods);
                for (int i = 0; i < pulseList.Count; i++)
                {
                    if (!IsArmed()) throw new HelperException("kill_switch_active", "Kill switch interrupted scroll.");
                    RawSend(new[] { MouseWheel(sign * pulseList[i], horizontal) });
                    if (i < pulseList.Count - 1 && stepDelayMs > 0)
                    {
                        Thread.Sleep(stepDelayMs + (humanized ? Random.Shared.Next(0, 6) : 0));
                    }
                }
            }
            finally
            {
                if (mods.Count > 0) ReleaseModifiers(mods);
            }
        }
        return new { performed = true, direction, amount, totalDelta, pulses = pulseList.Count, humanized, dryRun = _dryRun };
    }

    private static uint PointerButtonFlag(string button, bool down)
    {
        switch (button)
        {
            case "left": return down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
            case "right": return down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            case "middle": return down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            default: throw new HelperException("invalid_action", "button must be left, right or middle.");
        }
    }

    private static string NormalizePointerButton(JsonElement payload)
    {
        string button = payload.TryGetProperty("button", out JsonElement el) && el.ValueKind == JsonValueKind.String
            ? (el.GetString() ?? "left").ToLowerInvariant()
            : "left";
        if (button != "left" && button != "right" && button != "middle" && button != "x1" && button != "x2")
            throw new HelperException("invalid_action", "button must be left, right, middle, x1 or x2.");
        return button;
    }

    private static object PointerButton(JsonElement payload)
    {
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before clicking.");
        if (payload.ValueKind != JsonValueKind.Object)
            throw new HelperException("invalid_action", "pointer_button payload must be an object.");
        string button = NormalizePointerButton(payload);
        string op = RequiredString(payload, "op").ToLowerInvariant();
        if (op != "down" && op != "up" && op != "click")
            throw new HelperException("invalid_action", "op must be down, up or click.");
        if (op == "click")
            Emit(PointerButtonInput(button, true), PointerButtonInput(button, false));
        else
            Emit(PointerButtonInput(button, op == "down"));
        return new { performed = true, button, op, dryRun = _dryRun, buttons = PointerButtonsState() };
    }

    private static object PointerPressing()
    {
        return PointerButtonsState();
    }

    private static object PointerReleaseAll()
    {
        // Releasing buttons must work even after the kill switch fires so a
        // drag started by Skyfall can never leave the user's mouse stuck down.
        bool emitted = false;
        if (!_dryRun)
        {
            try
            {
                RawSend(new[]
                {
                    MouseButton(MOUSEEVENTF_LEFTUP),
                    MouseButton(MOUSEEVENTF_RIGHTUP),
                    MouseButton(MOUSEEVENTF_MIDDLEUP),
                });
                emitted = true;
            }
            catch
            {
                emitted = false;
            }
        }
        return new { released = new[] { "left", "right", "middle" }, emitted, dryRun = _dryRun, buttons = PointerButtonsState() };
    }

    private static object PointerWheel(JsonElement payload)
    {
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before scrolling.");
        if (payload.ValueKind != JsonValueKind.Object)
            throw new HelperException("invalid_action", "pointer_wheel payload must be an object.");
        string direction = RequiredString(payload, "direction").ToLowerInvariant();
        if (direction is not ("up" or "down" or "left" or "right"))
            throw new HelperException("invalid_action", "direction must be up, down, left or right.");
        int amount = (int)Math.Clamp(OptionalNumber(payload, "amount", 3), 1, 10000);
        int requestedTotal = (int)Math.Round(OptionalNumber(payload, "totalDelta", 0));
        int wheelDelta = requestedTotal > 0 ? Math.Clamp(requestedTotal, 10, 120000) : Math.Abs(120 * amount);
        bool horizontal = direction is "left" or "right";
        int sign = direction is "up" or "right" ? 1 : -1;
        List<ushort> mods = ParseModifierVks(payload);
        INPUT wheel = MouseWheel(sign * wheelDelta, horizontal);
        try
        {
            if (!_dryRun && mods.Count > 0) HoldModifiers(mods);
            Emit(wheel);
        }
        finally
        {
            if (!_dryRun && mods.Count > 0) ReleaseModifiers(mods);
        }
        return new { performed = true, direction, amount, totalDelta = wheelDelta, dryRun = _dryRun };
    }

    // ---------- System cursor visibility (desktop ring cursor) ----------
    // While Skyfall drives the real desktop it swaps every system cursor for
    // a fully transparent one and draws its own ring overlay from Electron.
    // cursor_restore reloads the user's cursor scheme via SPI_SETCURSORS.

    private static IntPtr CreateBlankCursor()
    {
        const int size = 32;
        const int maskStride = ((size + 31) / 32) * 4;
        // A monochrome cursor bitmap is two masks stacked vertically: the AND
        // mask (top) and XOR mask (bottom). AND=1, XOR=0 leaves every screen
        // pixel untouched, producing an invisible cursor.
        byte[] bits = new byte[maskStride * size * 2];
        Array.Fill(bits, (byte)0xFF, 0, maskStride * size);
        IntPtr mask = CreateBitmap(size, size * 2, 1, 1, bits);
        if (mask == IntPtr.Zero) return IntPtr.Zero;
        ICONINFO info = new()
        {
            fIcon = false,
            xHotspot = 0,
            yHotspot = 0,
            hbmMask = mask,
            hbmColor = IntPtr.Zero,
        };
        IntPtr cursor = CreateIconIndirect(ref info);
        DeleteObject(mask);
        return cursor;
    }

    private static object CursorHide()
    {
        if (_dryRun) return new { hidden = false, active = false, replaced = 0, dryRun = true };
        lock (CursorLock)
        {
            if (_systemCursorHidden)
                return new { hidden = true, active = true, replaced = SystemCursorIds.Length, dryRun = false };
            int replaced = 0;
            foreach (uint id in SystemCursorIds)
            {
                // SetSystemCursor consumes the handle it is given, so each slot
                // needs its own freshly created transparent cursor.
                IntPtr cursor = CreateBlankCursor();
                if (cursor == IntPtr.Zero) continue;
                if (SetSystemCursor(cursor, id)) replaced++;
            }
            _systemCursorHidden = replaced > 0;
            if (_systemCursorHidden)
            {
                // Nudge the pointer so the window underneath reloads its cursor
                // immediately instead of keeping the old arrow until next move.
                POINT point = new();
                if (GetCursorPos(out point)) SetCursorPos(point.X, point.Y);
            }
            return new { hidden = _systemCursorHidden, active = _systemCursorHidden, replaced, dryRun = false };
        }
    }

    private static object CursorRestore()
    {
        if (_dryRun) return new { restored = false, active = false, dryRun = true };
        lock (CursorLock)
        {
            bool wasHidden = _systemCursorHidden;
            bool ok = SystemParametersInfoW(SPI_SETCURSORS, 0, IntPtr.Zero, 0);
            _systemCursorHidden = false;
            return new { restored = ok, active = false, wasHidden, dryRun = false };
        }
    }

    private static void RestoreProcessStateOnExit()
    {
        // Never leave the user's mouse swallowed or keys stuck down on exit.
        Volatile.Write(ref _pointerLocked, false);
        ReleaseAllHeldKeys();
        RestoreSystemCursorsOnExit();
        SystemAudio.RestoreOnExit();
    }

    private static void RestoreSystemCursorsOnExit()
    {
        bool hidden;
        lock (CursorLock) hidden = _systemCursorHidden;
        if (!hidden) return;
        try
        {
            SystemParametersInfoW(SPI_SETCURSORS, 0, IntPtr.Zero, 0);
            lock (CursorLock) _systemCursorHidden = false;
        }
        catch
        {
            // Process teardown is best effort.
        }
    }

    // ---------- Input injection ----------

    private static object PerformInput(JsonElement action)
    {
        if (action.ValueKind != JsonValueKind.Object)
            throw new HelperException("invalid_action", "input payload must be an object.");
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before injecting input.");

        string kind = RequiredString(action, "action");
        switch (kind)
        {
            case "move":
            {
                int x = Normalized(action, "x");
                int y = Normalized(action, "y");
                Emit(MouseAbsMove(x, y));
                return new { performed = true, dryRun = _dryRun };
            }
            case "click":
            case "double_click":
            case "triple_click":
            case "right_click":
            case "middle_click":
            {
                int x = Normalized(action, "x");
                int y = Normalized(action, "y");
                bool right = kind == "right_click";
                bool middle = kind == "middle_click";
                uint down = right ? MOUSEEVENTF_RIGHTDOWN : middle ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN;
                uint up = right ? MOUSEEVENTF_RIGHTUP : middle ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP;
                Emit(MouseAbsMove(x, y), MouseButton(down), MouseButton(up));
                if (kind == "double_click")
                {
                    Thread.Sleep(35);
                    Emit(MouseButton(down), MouseButton(up));
                }
                else if (kind == "triple_click")
                {
                    Thread.Sleep(35);
                    Emit(MouseButton(down), MouseButton(up));
                    Thread.Sleep(35);
                    Emit(MouseButton(down), MouseButton(up));
                }
                return new { performed = true, dryRun = _dryRun };
            }
            case "drag":
            {
                Point from = RequiredPoint(action, "from");
                Point to = RequiredPoint(action, "to");
                int durationMs = (int)Math.Clamp(OptionalNumber(action, "durationMs", 300), 0, 60000);
                int steps = Math.Max(1, Math.Min(60, durationMs / 12));
                bool downSent = false;
                try
                {
                    Emit(MouseAbsMove(from.X, from.Y));
                    Emit(MouseButton(MOUSEEVENTF_LEFTDOWN));
                    downSent = true;
                    for (int step = 1; step <= steps; step++)
                    {
                        if (!IsArmed()) throw new HelperException("kill_switch_active", "Kill switch interrupted drag.");
                        double t = (double)step / steps;
                        int nx = (int)Math.Round(from.X + (to.X - from.X) * t);
                        int ny = (int)Math.Round(from.Y + (to.Y - from.Y) * t);
                        Emit(MouseAbsMove(nx, ny));
                        if (durationMs > 0 && step < steps && !_dryRun)
                            Thread.Sleep(Math.Max(1, durationMs / steps));
                    }
                }
                finally
                {
                    if (downSent)
                    {
                        try { RawSend(new[] { MouseButton(MOUSEEVENTF_LEFTUP) }); } catch { /* best effort release */ }
                    }
                }
                return new { performed = true, dryRun = _dryRun };
            }
            case "scroll":
            {
                string direction = RequiredString(action, "direction").ToLowerInvariant();
                if (direction is not ("up" or "down" or "left" or "right"))
                    throw new HelperException("invalid_action", "direction must be up, down, left or right.");
                int amount = (int)Math.Clamp(OptionalNumber(action, "amount", 3), 1, 10000);
                int requestedTotal = (int)Math.Round(OptionalNumber(action, "totalDelta", 0));
                int wheelDelta = requestedTotal > 0 ? Math.Clamp(requestedTotal, 10, 120000) : Math.Abs(120 * amount);
                bool horizontal = direction is "left" or "right";
                int sign = direction is "up" or "right" ? 1 : -1;
                if (action.TryGetProperty("at", out JsonElement at) && at.ValueKind == JsonValueKind.Object)
                {
                    Emit(MouseAbsMove(RequiredInt(at, "x", 0, 1000), RequiredInt(at, "y", 0, 1000)));
                }
                List<ushort> mods = ParseModifierVks(action);
                try
                {
                    if (!_dryRun && mods.Count > 0) HoldModifiers(mods);
                    Emit(MouseWheel(sign * wheelDelta, horizontal));
                }
                finally
                {
                    if (!_dryRun && mods.Count > 0) ReleaseModifiers(mods);
                }
                return new { performed = true, totalDelta = wheelDelta, dryRun = _dryRun };
            }
            case "mouse_down":
            case "mouse_up":
            {
                string button = NormalizePointerButton(action);
                if (action.TryGetProperty("x", out _) && action.TryGetProperty("y", out _))
                {
                    Emit(MouseAbsMove(Normalized(action, "x"), Normalized(action, "y")));
                }
                Emit(PointerButtonInput(button, kind == "mouse_down"));
                return new { performed = true, dryRun = _dryRun };
            }
            case "key_down":
            case "key_up":
            {
                string key = RequiredString(action, "key");
                ushort vk = ResolveKey(key);
                bool down = kind == "key_down";
                Emit(KeyInput(vk, down));
                if (!_dryRun)
                {
                    lock (HeldKeysLock)
                    {
                        if (down) _heldKeys.Add(vk);
                        else _heldKeys.Remove(vk);
                    }
                }
                return new { performed = true, dryRun = _dryRun };
            }
            case "type":
            {
                string text = RequiredString(action, "text", allowEmpty: false);
                if (text.Length > 100000)
                    throw new HelperException("text_too_long", "Text exceeds 100000 characters.");
                bool clear = action.TryGetProperty("clear", out JsonElement clearEl) && clearEl.ValueKind == JsonValueKind.True;
                bool submit = action.TryGetProperty("submit", out JsonElement submitEl) && submitEl.ValueKind == JsonValueKind.True;
                bool paste = action.TryGetProperty("paste", out JsonElement pasteEl) && pasteEl.ValueKind == JsonValueKind.True;
                if (clear)
                {
                    Emit(BuildHotkeyInputs(new List<string> { "ctrl", "a" }));
                    if (!_dryRun) Thread.Sleep(20);
                    Emit(KeyInput(0x08, down: true), KeyInput(0x08, down: false));
                    if (!_dryRun) Thread.Sleep(20);
                }
                int delayMs = (int)Math.Clamp(OptionalNumber(action, "delayMs", 0), 0, 1000);
                if (paste)
                {
                    if (!_dryRun) PasteTextPreservingClipboard(text);
                }
                else if (delayMs > 0)
                {
                    if (!_dryRun)
                    {
                        for (int i = 0; i < text.Length; i++)
                        {
                            if (!IsArmed())
                                throw new HelperException("kill_switch_active", "Kill switch interrupted typing.");
                            char ch = text[i];
                            string piece;
                            if (ch == '\r' && i + 1 < text.Length && text[i + 1] == '\n')
                            {
                                piece = "\r";
                                i++;
                            }
                            else
                            {
                                piece = ch.ToString();
                            }
                            RawSend(BuildTextInputs(piece));
                            if (i < text.Length - 1) SleepArmed(delayMs, "typing");
                        }
                    }
                }
                else
                {
                    INPUT[] inputs = BuildTextInputs(text);
                    if (!_dryRun)
                    {
                        const int chunk = 64;
                        for (int i = 0; i < inputs.Length; i += chunk)
                        {
                            if (!IsArmed())
                                throw new HelperException("kill_switch_active", "Kill switch interrupted typing.");
                            int count = Math.Min(chunk, inputs.Length - i);
                            INPUT[] slice = new INPUT[count];
                            Array.Copy(inputs, i, slice, 0, count);
                            RawSend(slice);
                        }
                    }
                }
                if (submit)
                {
                    if (!_dryRun) Thread.Sleep(20);
                    Emit(KeyInput(0x0D, down: true), KeyInput(0x0D, down: false));
                }
                return new { performed = true, dryRun = _dryRun };
            }
            case "press":
            {
                string key = RequiredString(action, "key");
                ushort vk = ResolveKey(key);
                int holdMs = (int)Math.Clamp(OptionalNumber(action, "holdMs", 0), 0, 5000);
                if (holdMs > 0)
                {
                    if (_dryRun) return new { performed = true, dryRun = true };
                    Emit(KeyInput(vk, down: true));
                    try
                    {
                        SleepArmed(holdMs, "key hold");
                    }
                    finally
                    {
                        try { RawSend(new[] { KeyInput(vk, false) }); } catch { }
                    }
                }
                else
                {
                    Emit(KeyInput(vk, down: true), KeyInput(vk, down: false));
                }
                return new { performed = true, dryRun = _dryRun };
            }
            case "hotkey":
            {
                if (!action.TryGetProperty("keys", out JsonElement keysEl) || keysEl.ValueKind != JsonValueKind.Array)
                    throw new HelperException("invalid_action", "hotkey needs keys array.");
                List<string> keys = new();
                foreach (JsonElement item in keysEl.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(item.GetString()))
                        throw new HelperException("invalid_action", "hotkey keys must be non-empty strings.");
                    keys.Add(item.GetString()!);
                }
                if (keys.Count == 0 || keys.Count > 6)
                    throw new HelperException("invalid_action", "hotkey needs 1-6 keys.");
                int holdMs = (int)Math.Clamp(OptionalNumber(action, "holdMs", 0), 0, 5000);
                if (holdMs > 0)
                {
                    if (_dryRun) return new { performed = true, dryRun = true };
                    SendHotkeyHeld(keys, holdMs);
                }
                else
                {
                    Emit(BuildHotkeyInputs(keys));
                }
                return new { performed = true, dryRun = _dryRun };
            }
            default:
                throw new HelperException("invalid_action", $"Unsupported input action: {kind}");
        }
    }

    private static void SleepArmed(int ms, string label)
    {
        if (_dryRun || ms <= 0) return;
        long end = Environment.TickCount64 + ms;
        while (Environment.TickCount64 < end)
        {
            if (!IsArmed())
                throw new HelperException("kill_switch_active", $"Kill switch interrupted {label}.");
            int remain = (int)Math.Max(0, end - Environment.TickCount64);
            if (remain > 12) Thread.Sleep(Math.Min(10, remain - 4));
            else if (remain > 1) Thread.SpinWait(96);
            else Thread.SpinWait(32);
        }
    }

    private static (List<ushort> vks, int mainIndex) ResolveHotkeyVks(List<string> keys)
    {
        List<ushort> vks = keys.Select(ResolveKey).ToList();
        int mainIndex = -1;
        for (int i = vks.Count - 1; i >= 0; i--)
        {
            if (!ModifierKeys.Contains(vks[i]))
            {
                mainIndex = i;
                break;
            }
        }
        if (mainIndex >= 0)
        {
            for (int i = 0; i < vks.Count; i++)
            {
                if (i != mainIndex && !ModifierKeys.Contains(vks[i]))
                    throw new HelperException("invalid_action", "hotkey allows only one non-modifier key.");
            }
        }
        return (vks, mainIndex);
    }

    private static INPUT[] BuildHotkeyInputs(List<string> keys)
    {
        var (vks, mainIndex) = ResolveHotkeyVks(keys);
        if (mainIndex < 0)
        {
            // All keys are modifiers: hold them all briefly, release in reverse.
            INPUT[] modOnly = new INPUT[vks.Count * 2];
            for (int i = 0; i < vks.Count; i++) modOnly[i] = KeyInput(vks[i], true);
            for (int i = 0; i < vks.Count; i++) modOnly[vks.Count + i] = KeyInput(vks[vks.Count - 1 - i], false);
            return modOnly;
        }
        List<INPUT> inputs = new();
        for (int i = 0; i < vks.Count; i++)
            if (i != mainIndex) inputs.Add(KeyInput(vks[i], true));
        inputs.Add(KeyInput(vks[mainIndex], true));
        inputs.Add(KeyInput(vks[mainIndex], false));
        for (int i = vks.Count - 1; i >= 0; i--)
            if (i != mainIndex) inputs.Add(KeyInput(vks[i], false));
        return inputs.ToArray();
    }

    private static void SendHotkeyHeld(List<string> keys, int holdMs)
    {
        var (vks, mainIndex) = ResolveHotkeyVks(keys);
        List<INPUT> downs = new();
        List<INPUT> ups = new();
        if (mainIndex < 0)
        {
            for (int i = 0; i < vks.Count; i++) downs.Add(KeyInput(vks[i], true));
            for (int i = vks.Count - 1; i >= 0; i--) ups.Add(KeyInput(vks[i], false));
        }
        else
        {
            for (int i = 0; i < vks.Count; i++)
                if (i != mainIndex) { downs.Add(KeyInput(vks[i], true)); ups.Add(KeyInput(vks[i], false)); }
            downs.Add(KeyInput(vks[mainIndex], true));
            ups.Insert(0, KeyInput(vks[mainIndex], false));
        }
        bool sent = false;
        try
        {
            sent = true;
            RawSend(downs.ToArray());
            SleepArmed(holdMs, "hotkey");
        }
        finally
        {
            if (sent)
            {
                try { RawSend(ups.ToArray()); } catch { }
            }
        }
    }

    private static INPUT[] BuildTextInputs(string text)
    {
        List<INPUT> inputs = new();
        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            if (ch == '\r')
            {
                if (i + 1 < text.Length && text[i + 1] == '\n') continue;
                inputs.Add(KeyInput(0x0D, true));
                inputs.Add(KeyInput(0x0D, false));
                continue;
            }
            if (ch == '\n')
            {
                inputs.Add(KeyInput(0x0D, true));
                inputs.Add(KeyInput(0x0D, false));
                continue;
            }
            if (ch == '\t')
            {
                inputs.Add(KeyInput(0x09, true));
                inputs.Add(KeyInput(0x09, false));
                continue;
            }
            inputs.Add(UnicodeInput(ch, true));
            inputs.Add(UnicodeInput(ch, false));
        }
        return inputs.ToArray();
    }

    private static readonly HashSet<ushort> ModifierKeys = new() { 0x10, 0x11, 0x12, 0x5B };

    private static readonly Dictionary<string, ushort> KeyMap = new(StringComparer.OrdinalIgnoreCase)
    {
        ["ctrl"] = 0x11,
        ["control"] = 0x11,
        ["alt"] = 0x12,
        ["shift"] = 0x10,
        ["win"] = 0x5B,
        ["windows"] = 0x5B,
        ["meta"] = 0x5B,
        ["cmd"] = 0x5B,
        ["enter"] = 0x0D,
        ["return"] = 0x0D,
        ["tab"] = 0x09,
        ["esc"] = 0x1B,
        ["escape"] = 0x1B,
        ["space"] = 0x20,
        ["backspace"] = 0x08,
        ["back"] = 0x08,
        ["delete"] = 0x2E,
        ["del"] = 0x2E,
        ["insert"] = 0x2D,
        ["ins"] = 0x2D,
        ["home"] = 0x24,
        ["end"] = 0x23,
        ["pageup"] = 0x21,
        ["prior"] = 0x21,
        ["pagedown"] = 0x22,
        ["next"] = 0x22,
        ["up"] = 0x26,
        ["down"] = 0x28,
        ["left"] = 0x25,
        ["right"] = 0x27,
        ["arrowup"] = 0x26,
        ["arrowdown"] = 0x28,
        ["arrowleft"] = 0x25,
        ["arrowright"] = 0x27,
        ["esc"] = 0x1B,
        ["return"] = 0x0D,
        ["capslock"] = 0x14,
        ["printscreen"] = 0x2C,
        ["pause"] = 0x13,
        ["numlock"] = 0x90,
        ["scrolllock"] = 0x91,
        ["semicolon"] = 0xBA,
        ["plus"] = 0xBB,
        ["comma"] = 0xBC,
        ["minus"] = 0xBD,
        ["period"] = 0xBE,
        ["slash"] = 0xBF,
        ["backtick"] = 0xC0,
        ["lbracket"] = 0xDB,
        ["backslash"] = 0xDC,
        ["rbracket"] = 0xDD,
        ["quote"] = 0xDE,
        ["f1"] = 0x70,
        ["f2"] = 0x71,
        ["f3"] = 0x72,
        ["f4"] = 0x73,
        ["f5"] = 0x74,
        ["f6"] = 0x75,
        ["f7"] = 0x76,
        ["f8"] = 0x77,
        ["f9"] = 0x78,
        ["f10"] = 0x79,
        ["f11"] = 0x7A,
        ["f12"] = 0x7B,
        ["volume_mute"] = 0xAD,
        ["volume_down"] = 0xAE,
        ["volume_up"] = 0xAF,
        ["media_next"] = 0xB0,
        ["media_prev"] = 0xB1,
        ["media_stop"] = 0xB2,
        ["media_play_pause"] = 0xB3,
        ["browser_back"] = 0xA6,
        ["browser_forward"] = 0xA7,
        ["browser_refresh"] = 0xA8,
    };

    private static ushort ResolveKey(string raw)
    {
        string key = raw.Trim();
        if (key.Length == 0) throw new HelperException("invalid_key", "Empty key name.");
        if (KeyMap.TryGetValue(key, out ushort mapped)) return mapped;
        if (key.Length == 1)
        {
            char ch = key[0];
            if (ch >= 'a' && ch <= 'z') return (ushort)char.ToUpperInvariant(ch);
            if ((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) return (ushort)ch;
            short scan = VkKeyScanW(ch);
            if (scan != -1) return (ushort)(scan & 0xFF);
        }
        throw new HelperException("invalid_key", $"Unknown key: {key}");
    }

    private static void Emit(params INPUT[] inputs)
    {
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before injecting input.");
        if (_dryRun) return;
        RawSend(inputs);
    }

    private static void RawSend(INPUT[] inputs)
    {
        if (inputs.Length == 0) return;
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<INPUT>());
        if (sent != inputs.Length)
            throw new HelperException("input_failed", $"SendInput injected {sent}/{inputs.Length} events (error {Marshal.GetLastWin32Error()}).");
    }

    private static INPUT MouseAbsMove(int normX, int normY)
    {
        int ax = (int)Math.Round(Math.Clamp(normX, 0, 1000) * 65535.0 / 1000.0);
        int ay = (int)Math.Round(Math.Clamp(normY, 0, 1000) * 65535.0 / 1000.0);
        return new INPUT
        {
            type = INPUT_MOUSE,
            u = new INPUTUNION
            {
                mi = new MOUSEINPUT
                {
                    dx = ax,
                    dy = ay,
                    dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE,
                    dwExtraInfo = (IntPtr)SkyfallInputTag,
                },
            },
        };
    }

    private static INPUT MouseButton(uint flag)
    {
        return new INPUT
        {
            type = INPUT_MOUSE,
            u = new INPUTUNION
            {
                mi = new MOUSEINPUT { dwFlags = flag, dwExtraInfo = (IntPtr)SkyfallInputTag },
            },
        };
    }

    private static INPUT MouseWheel(int delta, bool horizontal = false)
    {
        return new INPUT
        {
            type = INPUT_MOUSE,
            u = new INPUTUNION
            {
                mi = new MOUSEINPUT
                {
                    mouseData = unchecked((uint)delta),
                    dwFlags = horizontal ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL,
                    dwExtraInfo = (IntPtr)SkyfallInputTag,
                },
            },
        };
    }

    private static readonly HashSet<ushort> ExtendedKeys = new()
    {
        0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2C, 0x2D, 0x2E, 0x90, 0xA3, 0xA5,
    };

    private static INPUT KeyInput(ushort vk, bool down)
    {
        // Physical scan codes make SendInput work in apps that ignore virtual
        // keys (games, DirectInput, some Electron/WPF controls). Extended keys
        // (arrows, navigation, right Alt/Ctrl...) need the E0 flag as well.
        uint scan = MapVirtualKeyW(vk, 0);
        uint flags = down ? 0u : KEYEVENTF_KEYUP;
        if (ExtendedKeys.Contains(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
        return new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new INPUTUNION
            {
                ki = new KEYBDINPUT { wVk = vk, wScan = (ushort)(scan & 0xFF), dwFlags = flags },
            },
        };
    }

    private static INPUT UnicodeInput(char ch, bool down)
    {
        return new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new INPUTUNION
            {
                ki = new KEYBDINPUT
                {
                    wScan = ch,
                    dwFlags = KEYEVENTF_UNICODE | (down ? 0u : KEYEVENTF_KEYUP),
                },
            },
        };
    }

    // ---------- Capture ----------

    private static object CapturePayload(JsonElement payload)
    {
        double scale = Math.Clamp(OptionalNumber(payload, "scale", 0.5), 0.05, 1.0);
        byte[] data;
        int width;
        int height;
        bool fresh;
        string backend;
        lock (CaptureGate)
        {
            data = CaptureFrame(scale, out width, out height, out fresh, out backend);
        }
        return new
        {
            width,
            height,
            stride = width * 4,
            format = "bgra",
            backend,
            fresh,
            timestampMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            dataBase64 = Convert.ToBase64String(data),
        };
    }

    private static void DrawCoordinateRuler(Bitmap bitmap, int width, int height)
    {
        if (width < 120 || height < 120) return;
        using Graphics g = Graphics.FromImage(bitmap);
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        float fontSize = Math.Clamp(height / 82f, 8.0f, 11.0f);
        using Font font = new("Segoe UI", fontSize, FontStyle.Bold, GraphicsUnit.Pixel);
        using SolidBrush stripBrush = new(Color.FromArgb(145, 8, 8, 8));
        using SolidBrush labelBrush = new(Color.FromArgb(230, 255, 255, 255));
        using Pen tickPen = new(Color.FromArgb(170, 220, 220, 220), 1.0f);
        using SolidBrush dotBrush = new(Color.FromArgb(95, 255, 255, 255));

        g.FillRectangle(stripBrush, 0, 0, width, 13);
        g.FillRectangle(stripBrush, 0, 13, 21, Math.Max(0, height - 13));

        for (int n = 100; n <= 900; n += 100)
        {
            float tx = n * width / 1000f;
            g.DrawLine(tickPen, tx, 0, tx, 12);
            g.DrawString(n.ToString(), font, labelBrush, tx + 2f, 0.5f);
            float ty = n * height / 1000f;
            g.DrawLine(tickPen, 0, ty, 20, ty);
            g.DrawString(n.ToString(), font, labelBrush, 1f, ty + 1f);
        }
        // Subtle 200-unit micro-crosshair dots for instant visual triangulation.
        for (int gx = 200; gx <= 800; gx += 200)
        {
            for (int gy = 200; gy <= 800; gy += 200)
            {
                float dx = gx * width / 1000f;
                float dy = gy * height / 1000f;
                g.FillRectangle(dotBrush, dx - 1f, dy - 1f, 2f, 2f);
            }
        }
    }

    private static void DrawSomBadges(Bitmap bitmap, int width, int height, JsonElement somTargets)
    {
        if (somTargets.ValueKind != JsonValueKind.Array) return;
        int drawn = 0;
        List<RectangleF> placed = new();
        using Graphics g = Graphics.FromImage(bitmap);
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        float fontSize = Math.Clamp(height / 76f, 8.5f, 12.0f);
        using Font font = new("Segoe UI", fontSize, FontStyle.Bold, GraphicsUnit.Pixel);
        using SolidBrush bgBrush = new(Color.FromArgb(232, 10, 10, 10));
        using SolidBrush textBrush = new(Color.FromArgb(255, 255, 255, 255));
        using SolidBrush aimBrush = new(Color.FromArgb(215, 47, 140, 255));
        using Pen boxPen = new(Color.FromArgb(145, 47, 140, 255), 1.25f);
        using Pen pillPen = new(Color.FromArgb(235, 47, 140, 255), 1.0f);

        foreach (JsonElement item in somTargets.EnumerateArray())
        {
            if (drawn >= 64) break;
            if (item.ValueKind != JsonValueKind.Object) continue;
            if (!item.TryGetProperty("id", out JsonElement idEl) || idEl.ValueKind != JsonValueKind.String) continue;
            string rawId = idEl.GetString() ?? string.Empty;
            if (rawId.Length == 0) continue;
            string label = rawId.StartsWith("e", StringComparison.OrdinalIgnoreCase) && rawId.Length > 1
                ? rawId[1..]
                : rawId;
            if (label.Length > 6) label = label[..6];

            double nx = OptionalNumber(item, "x", -1);
            double ny = OptionalNumber(item, "y", -1);
            double nw = OptionalNumber(item, "width", 0);
            double nh = OptionalNumber(item, "height", 0);
            if (nx < 0 || ny < 0 || nw < 2 || nh < 2) continue;

            float rx = (float)(Math.Clamp(nx, 0, 1000) * width / 1000.0);
            float ry = (float)(Math.Clamp(ny, 0, 1000) * height / 1000.0);
            float rw = (float)(Math.Clamp(nw, 0, 1000 - nx) * width / 1000.0);
            float rh = (float)(Math.Clamp(nh, 0, 1000 - ny) * height / 1000.0);
            if (rw < 4 || rh < 4) continue;

            SizeF measured = g.MeasureString(label, font);
            float pw = Math.Max(14f, measured.Width + 5f);
            float ph = Math.Max(12f, measured.Height + 1f);
            // Place pill just outside top-left edge so button text/icons remain unobstructed.
            float px = Math.Clamp(rx - 2f, 1f, Math.Max(1f, width - pw - 1f));
            float py = ry - ph - 1f >= 14f ? ry - ph - 1f : Math.Clamp(ry + 1f, 14f, Math.Max(14f, height - ph - 1f));
            RectangleF pill = new(px, py, pw, ph);

            bool overlaps = false;
            foreach (RectangleF prev in placed)
            {
                if (pill.IntersectsWith(prev))
                {
                    overlaps = true;
                    break;
                }
            }
            if (overlaps) continue;
            placed.Add(pill);

            g.DrawRectangle(boxPen, rx, ry, rw, rh);
            // Crisp 2px center aim dot inside compact targets.
            if (rw <= 90 && rh <= 60)
            {
                g.FillEllipse(aimBrush, rx + rw / 2f - 1.5f, ry + rh / 2f - 1.5f, 3f, 3f);
            }
            g.FillRectangle(bgBrush, pill);
            g.DrawRectangle(pillPen, pill.X, pill.Y, pill.Width, pill.Height);
            g.DrawString(
                label,
                font,
                textBrush,
                new RectangleF(pill.X, pill.Y + 0.5f, pill.Width, pill.Height),
                new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center });
            drawn++;
        }
    }

    private static object CaptureImagePayload(JsonElement payload)
    {
        double scale = Math.Clamp(OptionalNumber(payload, "scale", 0.5), 0.05, 1.0);
        int quality = (int)Math.Clamp(OptionalNumber(payload, "quality", 70), 20, 95);
        bool hasCrop = payload.TryGetProperty("crop", out JsonElement cropEl) && cropEl.ValueKind == JsonValueKind.Object;
        int cropX = 0, cropY = 0, cropW = 0, cropH = 0;
        if (hasCrop)
        {
            cropX = RequiredInt(cropEl, "x", 0, 990);
            cropY = RequiredInt(cropEl, "y", 0, 990);
            cropW = RequiredInt(cropEl, "w", 10, 1000);
            cropH = RequiredInt(cropEl, "h", 10, 1000);
            if (cropX + cropW > 1000) cropW = 1000 - cropX;
            if (cropY + cropH > 1000) cropH = 1000 - cropY;
            if (cropW < 10 || cropH < 10)
                throw new HelperException("invalid_action", "crop dimensions are too small.");
            // Capture native pixels so close-ups preserve sharp small text and icons.
            scale = 1.0;
        }
        bool forceFresh = OptionalBool(payload, "forceFresh", true);
        bool ruler = OptionalBool(payload, "ruler", true);
        JsonElement somEl = default;
        bool hasSom = !hasCrop &&
            payload.TryGetProperty("somTargets", out somEl) &&
            somEl.ValueKind == JsonValueKind.Array;

        byte[] data;
        int width;
        int height;
        bool fresh;
        string backend;
        lock (CaptureGate)
        {
            data = CaptureFrame(scale, out width, out height, out fresh, out backend, forceFresh ? 35 : 0);
        }
        if (width <= 0 || height <= 0 || data.Length < width * height * 4)
            throw new HelperException("capture_failed", "Captured frame is smaller than expected.");
        if (_jpegCodecMissing)
            throw new HelperException("encode_failed", "No JPEG encoder available.");
        try
        {
            using Bitmap fullBitmap = new(width, height, PixelFormat.Format32bppArgb);
            BitmapData locked = fullBitmap.LockBits(
                new Rectangle(0, 0, width, height),
                ImageLockMode.WriteOnly,
                PixelFormat.Format32bppArgb);
            try
            {
                int rowBytes = width * 4;
                for (int y = 0; y < height; y++)
                {
                    Marshal.Copy(data, y * rowBytes, IntPtr.Add(locked.Scan0, y * locked.Stride), rowBytes);
                }
            }
            finally
            {
                fullBitmap.UnlockBits(locked);
            }

            Bitmap outputBitmap = fullBitmap;
            Bitmap? croppedBitmap = null;
            Bitmap? scaledBitmap = null;
            int outWidth = width;
            int outHeight = height;

            try
            {
                if (hasCrop)
                {
                    int px = Math.Clamp((int)Math.Floor(cropX * width / 1000.0), 0, Math.Max(0, width - 1));
                    int py = Math.Clamp((int)Math.Floor(cropY * height / 1000.0), 0, Math.Max(0, height - 1));
                    int pw = Math.Clamp((int)Math.Ceiling(cropW * width / 1000.0), 1, width - px);
                    int ph = Math.Clamp((int)Math.Ceiling(cropH * height / 1000.0), 1, height - py);
                    croppedBitmap = fullBitmap.Clone(new Rectangle(px, py, pw, ph), PixelFormat.Format32bppArgb);
                    outputBitmap = croppedBitmap;
                    outWidth = pw;
                    outHeight = ph;
                    if (outWidth > 1280 || outHeight > 720)
                    {
                        double factor = Math.Min(1280.0 / outWidth, 720.0 / outHeight);
                        int sw = Math.Max(1, (int)Math.Round(outWidth * factor));
                        int sh = Math.Max(1, (int)Math.Round(outHeight * factor));
                        scaledBitmap = new Bitmap(sw, sh, PixelFormat.Format32bppArgb);
                        using Graphics sg = Graphics.FromImage(scaledBitmap);
                        sg.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                        sg.DrawImage(croppedBitmap, 0, 0, sw, sh);
                        outputBitmap = scaledBitmap;
                        outWidth = sw;
                        outHeight = sh;
                    }
                }
                else if (hasSom)
                {
                    DrawSomBadges(outputBitmap, outWidth, outHeight, somEl);
                }
                if (ruler)
                {
                    DrawCoordinateRuler(outputBitmap, outWidth, outHeight);
                }

                ImageCodecInfo? codec = Array.Find(
                    ImageCodecInfo.GetImageEncoders(),
                    item => item.FormatID == ImageFormat.Jpeg.Guid);
                if (codec is null)
                {
                    _jpegCodecMissing = true;
                    throw new HelperException("encode_failed", "No JPEG encoder available.");
                }
                using MemoryStream stream = new();
                using EncoderParameters parameters = new(1);
                parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                outputBitmap.Save(stream, codec, parameters);
                if (hasCrop)
                {
                    return new
                    {
                        mimeType = "image/jpeg",
                        dataBase64 = Convert.ToBase64String(stream.ToArray()),
                        width = outWidth,
                        height = outHeight,
                        backend,
                        fresh,
                        crop = new { x = cropX, y = cropY, w = cropW, h = cropH },
                    };
                }
                return new
                {
                    mimeType = "image/jpeg",
                    dataBase64 = Convert.ToBase64String(stream.ToArray()),
                    width = outWidth,
                    height = outHeight,
                    backend,
                    fresh,
                };
            }
            finally
            {
                scaledBitmap?.Dispose();
                croppedBitmap?.Dispose();
            }
        }
        catch (HelperException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw new HelperException("encode_failed", $"JPEG encoding failed: {ex.Message}");
        }
    }

    private static object BenchCapture(JsonElement payload)
    {
        int frames = (int)Math.Clamp(OptionalNumber(payload, "frames", 60), 1, 600);
        double intervalMs = Math.Clamp(OptionalNumber(payload, "intervalMs", 16.67), 0, 1000);
        double scale = Math.Clamp(OptionalNumber(payload, "scale", 0.5), 0.05, 1.0);

        List<double> times = new(frames);
        List<double> freshTimes = new(frames);
        uint hash = 2166136261;
        int freshFrames = 0;
        int reusedFrames = 0;
        int lastWidth = 0;
        int lastHeight = 0;
        string backend = "none";
        // Exclude one-time D3D device creation and first-frame staging costs.
        lock (CaptureGate)
        {
            try
            {
                CaptureFrame(scale, out _, out _, out _, out _);
                CaptureFrame(scale, out _, out _, out _, out _);
            }
            catch
            {
                // Measurement loop reports the real failure below.
            }
        }
        Thread.Sleep(40);
        Stopwatch loop = Stopwatch.StartNew();
        for (int i = 0; i < frames; i++)
        {
            double frameStart = loop.Elapsed.TotalMilliseconds;
            byte[] data;
            int width;
            int height;
            bool fresh;
            string frameBackend;
            lock (CaptureGate)
            {
                data = CaptureFrame(scale, out width, out height, out fresh, out frameBackend);
            }
            lastWidth = width;
            lastHeight = height;
            backend = frameBackend;
            if (fresh) freshFrames++;
            else reusedFrames++;
            int bytes = Math.Min(data.Length, width * height * 4);
            for (int index = 0; index < bytes; index++)
            {
                hash ^= data[index];
                hash *= 16777619;
            }
            double frameMs = loop.Elapsed.TotalMilliseconds - frameStart;
            times.Add(frameMs);
            if (fresh) freshTimes.Add(frameMs);
            if (intervalMs > 0 && i < frames - 1)
            {
                double next = (i + 1) * intervalMs;
                double remaining = next - loop.Elapsed.TotalMilliseconds;
                if (remaining > 1.5) Thread.Sleep((int)(remaining - 1.0));
                while (loop.Elapsed.TotalMilliseconds < next) Thread.SpinWait(50);
            }
        }
        double total = loop.Elapsed.TotalMilliseconds;
        times.Sort();
        freshTimes.Sort();
        double p95 = Percentile(times, 0.95);
        double freshP95 = freshTimes.Count == 0 ? 0 : Percentile(freshTimes, 0.95);
        return new
        {
            frames,
            width = lastWidth,
            height = lastHeight,
            sourceWidth = GetSystemMetrics(SM_CXSCREEN),
            sourceHeight = GetSystemMetrics(SM_CYSCREEN),
            targetFps = intervalMs > 0 ? 1000.0 / intervalMs : 0,
            achievedFps = frames > 1 && total > 0 ? (frames - 1) * 1000.0 / total : 0,
            elapsedMs = total,
            avgMs = times.Average(),
            p95Ms = p95,
            maxMs = times[^1],
            freshMsAvg = freshTimes.Count == 0 ? 0 : freshTimes.Average(),
            freshMsP95 = freshP95,
            freshFrames,
            reusedFrames,
            backend,
            hash = hash.ToString("x8"),
        };
    }

    private static double Percentile(List<double> sorted, double quantile)
    {
        if (sorted.Count == 0) return 0;
        int index = Math.Clamp((int)Math.Ceiling(sorted.Count * quantile) - 1, 0, sorted.Count - 1);
        return sorted[index];
    }

    private static byte[] CaptureFrame(double scale, out int width, out int height, out bool fresh, out string backend, int freshWaitMs = 0)
    {
        EnsureDxgi();
        if (_dxgi is not null)
        {
            try
            {
                int waitMs = _dxgi.HasFrame ? Math.Max(0, freshWaitMs) : 100;
                byte[]? frame = _dxgi.CaptureFrame(scale, waitMs, out fresh);
                if (frame is not null && _dxgi.HasFrame)
                {
                    width = _dxgi.OutputWidth;
                    height = _dxgi.OutputHeight;
                    backend = "dxgi";
                    return frame;
                }
            }
            catch (DxgiLostException)
            {
                _dxgi.Dispose();
                _dxgi = null;
            }
        }

        int sw = GetSystemMetrics(SM_CXSCREEN);
        int sh = GetSystemMetrics(SM_CYSCREEN);
        if (sw <= 0 || sh <= 0) throw new HelperException("capture_failed", "No interactive display available.");
        int gdiW = Math.Max(1, Math.Min(sw, (int)Math.Round(sw * scale)));
        int gdiH = Math.Max(1, Math.Min(sh, (int)Math.Round(sh * scale)));
        byte[] data = CaptureGdiOnce(gdiW, gdiH, out width, out height, out _);
        fresh = true;
        backend = "gdi";
        return data;
    }

    private static void EnsureDxgi()
    {
        if (_noDxgi || _dxgi is not null) return;
        long now = Environment.TickCount64;
        if (now < _dxgiNextRetryMs) return;
        _dxgi = DxgiCapture.TryCreate();
        if (_dxgi is null) _dxgiNextRetryMs = now + 3000;
    }

    private static byte[] CaptureGdiOnce(int targetW, int targetH, out int width, out int height, out int stride)
    {
        int sw = GetSystemMetrics(SM_CXSCREEN);
        int sh = GetSystemMetrics(SM_CYSCREEN);
        width = Math.Clamp(targetW, 1, sw);
        height = Math.Clamp(targetH, 1, sh);
        stride = width * 4;

        IntPtr screenDc = GetDC(IntPtr.Zero);
        if (screenDc == IntPtr.Zero) throw new HelperException("capture_failed", "GetDC failed.");
        IntPtr memDc = IntPtr.Zero;
        IntPtr bmp = IntPtr.Zero;
        IntPtr old = IntPtr.Zero;
        try
        {
            memDc = CreateCompatibleDC(screenDc);
            if (memDc == IntPtr.Zero) throw new HelperException("capture_failed", "CreateCompatibleDC failed.");
            bmp = CreateCompatibleBitmap(screenDc, width, height);
            if (bmp == IntPtr.Zero) throw new HelperException("capture_failed", "CreateCompatibleBitmap failed.");
            old = SelectObject(memDc, bmp);
            bool ok;
            if (width == sw && height == sh)
            {
                ok = BitBlt(memDc, 0, 0, width, height, screenDc, 0, 0, SRCCOPY | CAPTUREBLT);
            }
            else
            {
                SetStretchBltMode(memDc, HALFTONE);
                SetBrushOrgEx(memDc, 0, 0, IntPtr.Zero);
                ok = StretchBlt(memDc, 0, 0, width, height, screenDc, 0, 0, sw, sh, SRCCOPY | CAPTUREBLT);
            }
            if (!ok)
                throw new HelperException("capture_failed", $"GDI capture failed (error {Marshal.GetLastWin32Error()}).");
            SelectObject(memDc, old);
            old = IntPtr.Zero;

            BITMAPINFO info = new()
            {
                bmiHeader = new BITMAPINFOHEADER
                {
                    biSize = (uint)Marshal.SizeOf<BITMAPINFOHEADER>(),
                    biWidth = width,
                    biHeight = -height,
                    biPlanes = 1,
                    biBitCount = 32,
                    biCompression = 0,
                    biSizeImage = (uint)(stride * height),
                },
                bmiColors = new uint[3],
            };
            byte[] buffer = new byte[stride * height];
            int lines = GetDIBits(memDc, bmp, 0, (uint)height, buffer, ref info, 0);
            if (lines != height)
                throw new HelperException("capture_failed", $"GetDIBits returned {lines}/{height} lines.");
            return buffer;
        }
        finally
        {
            if (old != IntPtr.Zero && memDc != IntPtr.Zero) SelectObject(memDc, old);
            if (bmp != IntPtr.Zero) DeleteObject(bmp);
            if (memDc != IntPtr.Zero) DeleteDC(memDc);
            ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    // ---------- Window / app commands ----------

    private static (IntPtr handle, string title) ResolveWindowTarget(JsonElement payload, string command)
    {
        if (payload.ValueKind != JsonValueKind.Object)
            throw new HelperException("invalid_action", $"{command} payload must be an object.");
        if (payload.TryGetProperty("id", out JsonElement idEl) && idEl.ValueKind == JsonValueKind.String &&
            !string.IsNullOrWhiteSpace(idEl.GetString()))
        {
            string raw = idEl.GetString()!.Trim();
            if (raw.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) raw = raw[2..];
            if (!long.TryParse(raw, System.Globalization.NumberStyles.HexNumber, null, out long handle))
                throw new HelperException("invalid_action", $"{command} id must be a hex handle.");
            IntPtr target = new(handle);
            if (!IsWindow(target))
                throw new HelperException("window_not_found", "Window handle no longer exists.");
            return (target, ForegroundTitle(target));
        }
        string? wantedTitle = payload.TryGetProperty("title", out JsonElement titleEl) &&
            titleEl.ValueKind == JsonValueKind.String
            ? titleEl.GetString()
            : null;
        if (string.IsNullOrWhiteSpace(wantedTitle))
            throw new HelperException("invalid_action", $"{command} needs id or title.");
        string needle = wantedTitle.Trim();
        IntPtr found = IntPtr.Zero;
        string matchTitle = string.Empty;
        EnumWindows((hWnd, _) =>
        {
            if (!IsWindowVisible(hWnd)) return true;
            string title = ForegroundTitle(hWnd);
            if (title.Length > 0 && title.Contains(needle, StringComparison.OrdinalIgnoreCase))
            {
                found = hWnd;
                matchTitle = title;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        if (found == IntPtr.Zero)
            throw new HelperException("window_not_found", $"No visible window matches: {needle}");
        return (found, matchTitle);
    }

    private static string WindowHandleHex(IntPtr hwnd) => "0x" + hwnd.ToInt64().ToString("X");

    private static bool IsForegroundWindow(IntPtr target)
    {
        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) return false;
        if (foreground == target) return true;
        IntPtr fgRoot = GetAncestor(foreground, GA_ROOT);
        IntPtr targetRoot = GetAncestor(target, GA_ROOT);
        return fgRoot != IntPtr.Zero && fgRoot == targetRoot;
    }

    private static bool WaitForForeground(IntPtr target, int timeoutMs)
    {
        long deadline = Environment.TickCount64 + timeoutMs;
        do
        {
            if (IsForegroundWindow(target)) return true;
            Thread.Sleep(15);
        } while (Environment.TickCount64 < deadline);
        return IsForegroundWindow(target);
    }

    // Windows' foreground lock rejects a plain SetForegroundWindow from a
    // background process, which left the target window behind and sent every
    // following key/click to the wrong app. Try the layered techniques Windows
    // itself uses and verify the real foreground changed before reporting it.
    // SetWindowPos with SWP_SHOWWINDOW is not subject to the STARTUPINFO
    // first-ShowWindow override, so a target can never be hidden by accident.
    private static void EnsureVisible(IntPtr target)
    {
        SetWindowPos(target, IntPtr.Zero, 0, 0, 0, 0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }

    private static bool BringToForeground(IntPtr target)
    {
        if (target == IntPtr.Zero || !IsWindow(target)) return false;
        if (IsForegroundWindow(target))
        {
            EnsureVisible(target);
            return true;
        }

        // Only restore when minimized: SW_RESTORE on a maximized window would
        // un-maximize it and shift every coordinate the agent just measured.
        if (IsIconic(target)) ShowWindowAsync(target, SW_RESTORE);
        EnsureVisible(target);

        SetForegroundWindow(target);
        if (WaitForForeground(target, 70)) return true;

        uint currentThread = GetCurrentThreadId();
        IntPtr foreground = GetForegroundWindow();
        uint ignored;
        uint foregroundThread = foreground != IntPtr.Zero ? GetWindowThreadProcessId(foreground, out ignored) : 0;
        uint targetThread = GetWindowThreadProcessId(target, out ignored);
        bool attachedFg = foregroundThread != 0 && foregroundThread != currentThread &&
            AttachThreadInput(currentThread, foregroundThread, true);
        bool attachedTarget = targetThread != 0 && targetThread != currentThread && targetThread != foregroundThread &&
            AttachThreadInput(currentThread, targetThread, true);
        try
        {
            EnsureVisible(target);
            BringWindowToTop(target);
            SetForegroundWindow(target);
            try { SetFocus(target); } catch { /* different input queue is fine */ }
        }
        finally
        {
            if (attachedTarget) AttachThreadInput(currentThread, targetThread, false);
            if (attachedFg) AttachThreadInput(currentThread, foregroundThread, false);
        }
        if (WaitForForeground(target, 90)) return true;

        // An Alt tap unlocks SetForegroundWindow on most shells.
        try
        {
            RawSend(new[] { KeyInput(0x12, true), KeyInput(0x12, false) });
        }
        catch
        {
            // Best effort; the next fallback still runs.
        }
        SetForegroundWindow(target);
        if (WaitForForeground(target, 110)) return true;

        try
        {
            EnsureVisible(target);
            BringWindowToTop(target);
            SwitchToThisWindow(target, true);
        }
        catch
        {
            // Best effort.
        }
        return WaitForForeground(target, 150);
    }

    private static object FocusWindow(JsonElement payload)
    {
        (IntPtr target, string title) = ResolveWindowTarget(payload, "focus_window");
        if (_dryRun)
            return new { focused = false, dryRun = true, handle = WindowHandleHex(target), title };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before focusing windows.");
        bool focused = BringToForeground(target);
        IntPtr active = GetForegroundWindow();
        return new
        {
            focused,
            handle = WindowHandleHex(target),
            title,
            activeWindow = active != IntPtr.Zero ? ForegroundTitle(active) : string.Empty,
        };
    }

    private static void PasteTextPreservingClipboard(string text)
    {
        string? previous = null;
        bool hadText = false;
        for (int attempt = 0; attempt < 5; attempt++)
        {
            if (!OpenClipboard(IntPtr.Zero)) { Thread.Sleep(12); continue; }
            try
            {
                if (IsClipboardFormatAvailable(CF_UNICODETEXT))
                {
                    IntPtr h = GetClipboardData(CF_UNICODETEXT);
                    if (h != IntPtr.Zero)
                    {
                        IntPtr ptr = GlobalLock(h);
                        if (ptr != IntPtr.Zero)
                        {
                            try { previous = Marshal.PtrToStringUni(ptr); hadText = true; }
                            finally { GlobalUnlock(h); }
                        }
                    }
                }
            }
            finally { CloseClipboard(); }
            break;
        }
        bool wrote = false;
        for (int attempt = 0; attempt < 5; attempt++)
        {
            if (!OpenClipboard(IntPtr.Zero)) { Thread.Sleep(12); continue; }
            IntPtr mem = IntPtr.Zero;
            try
            {
                EmptyClipboard();
                byte[] bytes = Encoding.Unicode.GetBytes(text + "\0");
                mem = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes.Length);
                if (mem != IntPtr.Zero)
                {
                    IntPtr ptr = GlobalLock(mem);
                    if (ptr != IntPtr.Zero)
                    {
                        try { Marshal.Copy(bytes, 0, ptr, bytes.Length); }
                        finally { GlobalUnlock(mem); }
                        if (SetClipboardData(CF_UNICODETEXT, mem) != IntPtr.Zero)
                        {
                            mem = IntPtr.Zero;
                            wrote = true;
                        }
                    }
                }
            }
            finally
            {
                if (mem != IntPtr.Zero) GlobalFree(mem);
                CloseClipboard();
            }
            break;
        }
        if (!wrote)
        {
            // Fallback to direct Unicode SendInput if clipboard was locked.
            RawSend(BuildTextInputs(text));
            return;
        }
        Thread.Sleep(15);
        RawSend(BuildHotkeyInputs(new List<string> { "ctrl", "v" }));
        Thread.Sleep(45);
        if (hadText && previous is not null)
        {
            for (int attempt = 0; attempt < 3; attempt++)
            {
                if (!OpenClipboard(IntPtr.Zero)) { Thread.Sleep(12); continue; }
                IntPtr mem = IntPtr.Zero;
                try
                {
                    EmptyClipboard();
                    byte[] bytes = Encoding.Unicode.GetBytes(previous + "\0");
                    mem = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes.Length);
                    if (mem != IntPtr.Zero)
                    {
                        IntPtr ptr = GlobalLock(mem);
                        if (ptr != IntPtr.Zero)
                        {
                            try { Marshal.Copy(bytes, 0, ptr, bytes.Length); }
                            finally { GlobalUnlock(mem); }
                            if (SetClipboardData(CF_UNICODETEXT, mem) != IntPtr.Zero) mem = IntPtr.Zero;
                        }
                    }
                }
                finally
                {
                    if (mem != IntPtr.Zero) GlobalFree(mem);
                    CloseClipboard();
                }
                break;
            }
        }
    }

    private static object WindowControl(JsonElement payload)
    {
        string op = RequiredString(payload, "op").Trim().ToLowerInvariant();
        if (op is not (
            "minimize" or "maximize" or "restore" or "close" or "focus" or
            "move" or "resize" or "snap_left" or "snap_right" or
            "snap_top_left" or "snap_top_right" or "snap_bottom_left" or "snap_bottom_right" or
            "always_on_top"))
        {
            throw new HelperException("invalid_action", $"Unsupported window op: {op}");
        }
        (IntPtr target, string title) = ResolveWindowTarget(payload, "window");
        if (_dryRun)
            return new { performed = false, dryRun = true, op, handle = WindowHandleHex(target), title };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before controlling windows.");

        int sw = Math.Max(1, GetSystemMetrics(SM_CXSCREEN));
        int sh = Math.Max(1, GetSystemMetrics(SM_CYSCREEN));
        MONITORINFO mi = new() { cbSize = Marshal.SizeOf<MONITORINFO>() };
        IntPtr mon = MonitorFromWindow(target, 2 /* MONITOR_DEFAULTTONEAREST */);
        RECT wa = new() { left = 0, top = 0, right = sw, bottom = sh };
        if (mon != IntPtr.Zero && GetMonitorInfoW(mon, ref mi))
        {
            wa = mi.rcWork;
        }
        int waW = Math.Max(100, wa.right - wa.left);
        int waH = Math.Max(100, wa.bottom - wa.top);

        bool performed;
        switch (op)
        {
            case "minimize":
                performed = ShowWindowAsync(target, SW_MINIMIZE);
                break;
            case "maximize":
                performed = ShowWindowAsync(target, SW_MAXIMIZE);
                break;
            case "restore":
                performed = ShowWindowAsync(target, SW_RESTORE);
                break;
            case "close":
                performed = PostMessageW(target, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                break;
            case "move":
            {
                if (IsZoomed(target) || IsIconic(target)) ShowWindow(target, SW_RESTORE);
                int nx = RequiredInt(payload, "x", 0, 1000);
                int ny = RequiredInt(payload, "y", 0, 1000);
                int px = wa.left + (int)Math.Round(nx * waW / 1000.0);
                int py = wa.top + (int)Math.Round(ny * waH / 1000.0);
                performed = SetWindowPos(target, IntPtr.Zero, px, py, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_SHOWWINDOW);
                break;
            }
            case "resize":
            {
                if (IsZoomed(target) || IsIconic(target)) ShowWindow(target, SW_RESTORE);
                int nw = RequiredInt(payload, "w", 50, 1000);
                int nh = RequiredInt(payload, "h", 50, 1000);
                int pw = Math.Max(120, (int)Math.Round(nw * waW / 1000.0));
                int ph = Math.Max(80, (int)Math.Round(nh * waH / 1000.0));
                performed = SetWindowPos(target, IntPtr.Zero, 0, 0, pw, ph, SWP_NOMOVE | SWP_NOZORDER | SWP_SHOWWINDOW);
                break;
            }
            case "snap_left":
                if (IsZoomed(target) || IsIconic(target)) ShowWindow(target, SW_RESTORE);
                performed = SetWindowPos(target, IntPtr.Zero, wa.left, wa.top, waW / 2, waH, SWP_NOZORDER | SWP_SHOWWINDOW);
                break;
            case "snap_right":
                if (IsZoomed(target) || IsIconic(target)) ShowWindow(target, SW_RESTORE);
                performed = SetWindowPos(target, IntPtr.Zero, wa.left + waW / 2, wa.top, waW - waW / 2, waH, SWP_NOZORDER | SWP_SHOWWINDOW);
                break;
            case "snap_top_left":
                if (IsZoomed(target) || IsIconic(target)) ShowWindow(target, SW_RESTORE);
                performed = SetWindowPos(target, IntPtr.Zero, wa.left, wa.top, waW / 2, waH / 2, SWP_NOZORDER | SWP_SHOWWINDOW);
                break;
            case "snap_top_right":
                if (IsZoomed(target) || IsIconic(target)) ShowWindow(target, SW_RESTORE);
                performed = SetWindowPos(target, IntPtr.Zero, wa.left + waW / 2, wa.top, waW - waW / 2, waH / 2, SWP_NOZORDER | SWP_SHOWWINDOW);
                break;
            case "snap_bottom_left":
                if (IsZoomed(target) || IsIconic(target)) ShowWindow(target, SW_RESTORE);
                performed = SetWindowPos(target, IntPtr.Zero, wa.left, wa.top + waH / 2, waW / 2, waH - waH / 2, SWP_NOZORDER | SWP_SHOWWINDOW);
                break;
            case "snap_bottom_right":
                if (IsZoomed(target) || IsIconic(target)) ShowWindow(target, SW_RESTORE);
                performed = SetWindowPos(target, IntPtr.Zero, wa.left + waW / 2, wa.top + waH / 2, waW - waW / 2, waH - waH / 2, SWP_NOZORDER | SWP_SHOWWINDOW);
                break;
            case "always_on_top":
            {
                bool on = OptionalBool(payload, "on", true);
                performed = SetWindowPos(
                    target,
                    on ? new IntPtr(-1) : new IntPtr(-2),
                    0, 0, 0, 0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                break;
            }
            default:
                performed = BringToForeground(target);
                break;
        }
        return new { performed = true, requested = performed, dryRun = false, op, handle = WindowHandleHex(target), title };
    }

    private static object ListWindows()
    {
        IntPtr foreground = GetForegroundWindow();
        string activeTitle = foreground != IntPtr.Zero ? ForegroundTitle(foreground) : string.Empty;
        int sw = Math.Max(1, GetSystemMetrics(SM_CXSCREEN));
        int sh = Math.Max(1, GetSystemMetrics(SM_CYSCREEN));
        List<object> windows = new();
        EnumWindows((hWnd, _) =>
        {
            if (windows.Count >= 60) return false;
            if (!IsWindowVisible(hWnd)) return true;
            long exStyle = GetWindowLongPtrW(hWnd, GWL_EXSTYLE).ToInt64();
            if ((exStyle & WS_EX_TOOLWINDOW) != 0 && hWnd != foreground) return true;
            string title = ForegroundTitle(hWnd);
            if (string.IsNullOrWhiteSpace(title)) return true;
            if (title.Length > 160) title = title[..160];
            GetWindowThreadProcessId(hWnd, out uint pid);
            string procName = string.Empty;
            if (pid > 0)
            {
                try { using Process p = Process.GetProcessById((int)pid); procName = p.ProcessName; } catch { }
            }
            string state = IsIconic(hWnd) ? "minimized" : IsZoomed(hWnd) ? "maximized" : "normal";
            object? bounds = null;
            if (GetWindowRect(hWnd, out RECT rect))
            {
                bounds = new
                {
                    x = Math.Round(Math.Clamp(rect.left * 1000.0 / sw, 0, 1000), 1),
                    y = Math.Round(Math.Clamp(rect.top * 1000.0 / sh, 0, 1000), 1),
                    width = Math.Round(Math.Clamp((rect.right - rect.left) * 1000.0 / sw, 0, 1000), 1),
                    height = Math.Round(Math.Clamp((rect.bottom - rect.top) * 1000.0 / sh, 0, 1000), 1),
                };
            }
            windows.Add(new
            {
                id = WindowHandleHex(hWnd),
                title,
                active = hWnd == foreground,
                state,
                pid = (int)pid,
                processName = procName,
                bounds,
            });
            return true;
        }, IntPtr.Zero);
        return new { windows, activeWindow = activeTitle, count = windows.Count };
    }

    // ---------- App / URL launch resolution ----------

    private sealed record AppTarget(string Command, string? Arguments = null, string? FallbackCommand = null);

    private static readonly Dictionary<string, string> SiteAliases = new(StringComparer.OrdinalIgnoreCase)
    {
        ["youtube"] = "https://www.youtube.com",
        ["youtube music"] = "https://music.youtube.com",
        ["youtube muzik"] = "https://music.youtube.com",
        ["google"] = "https://www.google.com",
        ["gmail"] = "https://mail.google.com",
        ["google drive"] = "https://drive.google.com",
        ["drive"] = "https://drive.google.com",
        ["google docs"] = "https://docs.google.com",
        ["docs"] = "https://docs.google.com",
        ["google sheets"] = "https://docs.google.com/spreadsheets",
        ["sheets"] = "https://docs.google.com/spreadsheets",
        ["google maps"] = "https://maps.google.com",
        ["maps"] = "https://maps.google.com",
        ["harita"] = "https://maps.google.com",
        ["haritalar"] = "https://maps.google.com",
        ["google translate"] = "https://translate.google.com",
        ["translate"] = "https://translate.google.com",
        ["ceviri"] = "https://translate.google.com",
        ["gemini"] = "https://gemini.google.com",
        ["chatgpt"] = "https://chatgpt.com",
        ["claude"] = "https://claude.ai",
        ["whatsapp"] = "https://web.whatsapp.com",
        ["whatsapp web"] = "https://web.whatsapp.com",
        ["instagram"] = "https://www.instagram.com",
        ["twitter"] = "https://x.com",
        ["x"] = "https://x.com",
        ["facebook"] = "https://www.facebook.com",
        ["github"] = "https://github.com",
        ["spotify"] = "https://open.spotify.com",
        ["netflix"] = "https://www.netflix.com",
        ["twitch"] = "https://www.twitch.tv",
        ["reddit"] = "https://www.reddit.com",
        ["linkedin"] = "https://www.linkedin.com",
        ["trendyol"] = "https://www.trendyol.com",
        ["hepsiburada"] = "https://www.hepsiburada.com",
        ["amazon"] = "https://www.amazon.com.tr",
        ["yemeksepeti"] = "https://www.yemeksepeti.com",
        ["getir"] = "https://getir.com",
        ["tiktok"] = "https://www.tiktok.com",
        ["pinterest"] = "https://www.pinterest.com",
        ["discord"] = "https://discord.com/app",
        ["telegram"] = "https://web.telegram.org",
        ["eksisozluk"] = "https://eksisozluk.com",
        ["opencode"] = "https://opencode.ai",
        ["openchamber"] = "https://openchamber.dev",
    };

    private static readonly Dictionary<string, AppTarget> KnownApps = new(StringComparer.OrdinalIgnoreCase)
    {
        ["notepad"] = new("notepad.exe"),
        ["not defteri"] = new("notepad.exe"),
        ["notepad++"] = new("notepad++.exe"),
        ["calculator"] = new("calc.exe"),
        ["calc"] = new("calc.exe"),
        ["hesap makinesi"] = new("calc.exe"),
        ["hesap"] = new("calc.exe"),
        ["paint"] = new("mspaint.exe"),
        ["boya"] = new("mspaint.exe"),
        ["cmd"] = new("cmd.exe"),
        ["command prompt"] = new("cmd.exe"),
        ["komut istemi"] = new("cmd.exe"),
        ["komut satiri"] = new("cmd.exe"),
        ["powershell"] = new("powershell.exe"),
        ["windows powershell"] = new("powershell.exe"),
        ["terminal"] = new("wt.exe", null, "powershell.exe"),
        ["windows terminal"] = new("wt.exe", null, "powershell.exe"),
        ["explorer"] = new("explorer.exe"),
        ["file explorer"] = new("explorer.exe"),
        ["dosya gezgini"] = new("explorer.exe"),
        ["gezgin"] = new("explorer.exe"),
        ["settings"] = new("ms-settings:"),
        ["ayarlar"] = new("ms-settings:"),
        ["windows ayarlari"] = new("ms-settings:"),
        ["control panel"] = new("control.exe"),
        ["control"] = new("control.exe"),
        ["denetim masasi"] = new("control.exe"),
        ["task manager"] = new("taskmgr.exe"),
        ["taskmgr"] = new("taskmgr.exe"),
        ["gorev yoneticisi"] = new("taskmgr.exe"),
        ["snipping tool"] = new("snippingtool.exe"),
        ["snippingtool"] = new("snippingtool.exe"),
        ["ekran alintisi"] = new("snippingtool.exe"),
        ["ekran alintisi araci"] = new("snippingtool.exe"),
        ["registry editor"] = new("regedit.exe"),
        ["regedit"] = new("regedit.exe"),
        ["kayit defteri"] = new("regedit.exe"),
        ["system information"] = new("msinfo32.exe"),
        ["sistem bilgisi"] = new("msinfo32.exe"),
        ["device manager"] = new("devmgmt.msc"),
        ["aygit yoneticisi"] = new("devmgmt.msc"),
        ["disk management"] = new("diskmgmt.msc"),
        ["disk yonetimi"] = new("diskmgmt.msc"),
        ["services"] = new("services.msc"),
        ["hizmetler"] = new("services.msc"),
        ["event viewer"] = new("eventvwr.msc"),
        ["olay goruntuleyici"] = new("eventvwr.msc"),
        ["character map"] = new("charmap.exe"),
        ["karakter eslemesi"] = new("charmap.exe"),
        ["on-screen keyboard"] = new("osk.exe"),
        ["osk"] = new("osk.exe"),
        ["ekran klavyesi"] = new("osk.exe"),
        ["remote desktop"] = new("mstsc.exe"),
        ["uzak masaustu"] = new("mstsc.exe"),
        ["chrome"] = new("chrome.exe"),
        ["google chrome"] = new("chrome.exe"),
        ["edge"] = new("msedge.exe"),
        ["microsoft edge"] = new("msedge.exe"),
        ["firefox"] = new("firefox.exe"),
        ["brave"] = new("brave.exe"),
        ["word"] = new("winword.exe"),
        ["excel"] = new("excel.exe"),
        ["powerpoint"] = new("powerpnt.exe"),
        ["outlook"] = new("outlook.exe"),
        ["camera"] = new("microsoft.windows.camera:"),
        ["kamera"] = new("microsoft.windows.camera:"),
        ["photos"] = new("ms-photos:"),
        ["fotograflar"] = new("ms-photos:"),
        ["microsoft store"] = new("ms-windows-store:"),
        ["store"] = new("ms-windows-store:"),
        ["magaza"] = new("ms-windows-store:"),
        ["clock"] = new("ms-clock:"),
        ["alarm"] = new("ms-clock:"),
        ["saat"] = new("ms-clock:"),
        ["alarmlar"] = new("ms-clock:"),
        ["todo"] = new("ms-todo:"),
        ["yapilacaklar"] = new("ms-todo:"),
        ["your phone"] = new("ms-yourphone:"),
        ["telefonum"] = new("ms-yourphone:"),
    };

    private static readonly HashSet<string> FileLikeExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        "pdf", "txt", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "png", "jpg", "jpeg", "gif",
        "webp", "bmp", "svg", "mp3", "mp4", "wav", "mkv", "avi", "mov", "zip", "rar", "7z",
        "csv", "json", "xml", "md", "log", "exe", "msi", "lnk", "bat", "cmd", "ps1", "js", "ts",
        "html", "htm", "css",
    };

    private static readonly HashSet<string> KnownUriSchemes = new(StringComparer.OrdinalIgnoreCase)
    {
        "http", "https", "ftp", "ftps", "file", "mailto", "tel", "shell", "ms-settings",
        "ms-windows-store", "ms-photos", "ms-clock", "ms-calculator", "ms-todo", "ms-yourphone",
        "ms-callrecording", "microsoft.windows.camera", "steam", "spotify", "whatsapp", "tg",
    };

    // Folds Turkish diacritics, case and whitespace and strips a trailing
    // possessive suffix ("youtube'u" -> "youtube") for alias lookups.
    private static string FoldLookupKey(string raw)
    {
        StringBuilder sb = new(raw.Length);
        foreach (char original in raw.Trim().Trim('"', '\'', '“', '”'))
        {
            char lower;
            switch (original)
            {
                case 'İ': case 'I': case 'ı': case 'i': lower = 'i'; break;
                case 'Ç': case 'ç': lower = 'c'; break;
                case 'Ğ': case 'ğ': lower = 'g'; break;
                case 'Ö': case 'ö': lower = 'o'; break;
                case 'Ş': case 'ş': lower = 's'; break;
                case 'Ü': case 'ü': lower = 'u'; break;
                default: lower = char.ToLowerInvariant(original); break;
            }
            if (char.IsWhiteSpace(lower))
            {
                if (sb.Length > 0 && sb[^1] != ' ') sb.Append(' ');
            }
            else if (lower != '\'' && lower != '’')
            {
                sb.Append(lower);
            }
        }
        return sb.ToString().Trim();
    }

    private static bool HasKnownScheme(string value)
    {
        int colon = value.IndexOf(':');
        if (colon <= 0) return false;
        return KnownUriSchemes.Contains(value[..colon]);
    }

    private static bool LooksLikeDomain(string value)
    {
        if (value.Length == 0 || value.Any(char.IsWhiteSpace)) return false;
        string candidate = value;
        int slash = candidate.IndexOf('/');
        if (slash >= 0) candidate = candidate[..slash];
        int colon = candidate.IndexOf(':');
        if (colon >= 0) candidate = candidate[..colon];
        string[] parts = candidate.Split('.');
        if (parts.Length < 2) return false;
        string tld = parts[^1];
        if (tld.Length < 2 || tld.Length > 24 || !tld.All(char.IsLetter)) return false;
        if (FileLikeExtensions.Contains(tld)) return false;
        return parts.All(part => part.Length > 0 && part.All(c => char.IsLetterOrDigit(c) || c == '-'));
    }

    private static string NormalizeOpenTarget(string target)
    {
        string trimmed = target.Trim();
        string folded = FoldLookupKey(trimmed);
        if (SiteAliases.TryGetValue(folded, out string? aliasUrl)) return aliasUrl;
        if (trimmed.StartsWith("//", StringComparison.Ordinal)) return "https:" + trimmed;
        if (HasKnownScheme(trimmed)) return trimmed;
        if (trimmed.StartsWith("www.", StringComparison.OrdinalIgnoreCase)) return "https://" + trimmed;
        if (trimmed.StartsWith("localhost", StringComparison.OrdinalIgnoreCase) ||
            trimmed.StartsWith("127.0.0.1", StringComparison.Ordinal))
            return "http://" + trimmed;
        if (LooksLikeDomain(trimmed)) return "https://" + trimmed;
        return trimmed;
    }

    private static bool TryStartCommand(string fileName, string? arguments, out Process? process)
    {
        process = null;
        try
        {
            ProcessStartInfo info = new()
            {
                FileName = fileName,
                UseShellExecute = true,
                WindowStyle = ProcessWindowStyle.Normal,
            };
            if (!string.IsNullOrEmpty(arguments)) info.Arguments = arguments;
            process = Process.Start(info);
            return true;
        }
        catch (System.ComponentModel.Win32Exception)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    private static string? FindAppPath(string foldedName)
    {
        string[] names = foldedName.EndsWith(".exe", StringComparison.Ordinal)
            ? new[] { foldedName }
            : new[] { foldedName + ".exe", foldedName };
        string[] roots =
        {
            @"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\",
            @"HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\",
            @"HKEY_CURRENT_USER\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\",
        };
        foreach (string name in names)
        {
            foreach (string root in roots)
            {
                try
                {
                    string? value = Registry.GetValue(root + name, string.Empty, null) as string;
                    if (string.IsNullOrWhiteSpace(value)) continue;
                    string path = value.Trim().Trim('"');
                    if (File.Exists(path)) return path;
                }
                catch
                {
                    // Missing key or denied hive: continue searching.
                }
            }
        }
        return null;
    }

    private static string? FindOnPath(string name)
    {
        string exeName = name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name : name + ".exe";
        string pathVariable = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        foreach (string rawDir in pathVariable.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                string dir = rawDir.Trim().Trim('"');
                if (dir.Length == 0) continue;
                string full = Path.Combine(dir, exeName);
                if (File.Exists(full)) return full;
                string exact = Path.Combine(dir, name);
                if (File.Exists(exact)) return exact;
            }
            catch
            {
                // Invalid PATH entry.
            }
        }
        string windowsDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        foreach (string sub in new[] { "System32", "SysWOW64", "" })
        {
            try
            {
                string full = sub.Length == 0
                    ? Path.Combine(windowsDir, exeName)
                    : Path.Combine(windowsDir, sub, exeName);
                if (File.Exists(full)) return full;
            }
            catch
            {
                // Ignore.
            }
        }
        return null;
    }

    private static string? FindStartMenuShortcut(string foldedName)
    {
        if (foldedName.Length == 0) return null;
        string[] roots =
        {
            Environment.GetFolderPath(Environment.SpecialFolder.CommonStartMenu),
            Environment.GetFolderPath(Environment.SpecialFolder.StartMenu),
        };
        string? partial = null;
        foreach (string root in roots)
        {
            if (string.IsNullOrEmpty(root)) continue;
            string programs = Path.Combine(root, "Programs");
            if (!Directory.Exists(programs)) continue;
            try
            {
                foreach (string file in Directory.EnumerateFiles(programs, "*", SearchOption.AllDirectories))
                {
                    string extension = Path.GetExtension(file).ToLowerInvariant();
                    if (extension != ".lnk" && extension != ".url" && extension != ".appref-ms") continue;
                    string baseName = FoldLookupKey(Path.GetFileNameWithoutExtension(file));
                    if (baseName == foldedName) return file;
                    if (partial == null && baseName.StartsWith(foldedName + " ", StringComparison.Ordinal))
                        partial = file;
                    else if (partial == null && foldedName.Length >= 4 &&
                        baseName.Contains(foldedName, StringComparison.Ordinal))
                        partial = file;
                }
            }
            catch
            {
                // Unreadable Start Menu entry: continue with other roots.
            }
        }
        return partial;
    }

    private static HashSet<long> SnapshotTopLevelWindows()
    {
        HashSet<long> handles = new();
        EnumWindows((hWnd, _) =>
        {
            handles.Add(hWnd.ToInt64());
            return true;
        }, IntPtr.Zero);
        return handles;
    }

    private static IntPtr FindNewTopLevelWindow(HashSet<long> before, int preferredPid)
    {
        IntPtr preferred = IntPtr.Zero;
        IntPtr any = IntPtr.Zero;
        uint ownPid = (uint)Environment.ProcessId;
        EnumWindows((hWnd, _) =>
        {
            if (before.Contains(hWnd.ToInt64())) return true;
            if (!IsWindowVisible(hWnd)) return true;
            long exStyle = GetWindowLongPtrW(hWnd, GWL_EXSTYLE).ToInt64();
            if ((exStyle & WS_EX_TOOLWINDOW) != 0) return true;
            string title = ForegroundTitle(hWnd);
            if (string.IsNullOrWhiteSpace(title)) return true;
            uint ignored;
            GetWindowThreadProcessId(hWnd, out ignored);
            uint pid = ignored;
            if (pid == ownPid) return true;
            if (preferredPid > 0 && pid == (uint)preferredPid)
            {
                preferred = hWnd;
                return false;
            }
            if (any == IntPtr.Zero) any = hWnd;
            return true;
        }, IntPtr.Zero);
        return preferred != IntPtr.Zero ? preferred : any;
    }

    // Windows' foreground lock can also keep a freshly launched app behind the
    // current window. Wait briefly for a new top-level window (or a foreground
    // change made by the shell) and raise it so keyboard input reaches it.
    private static bool ActivateLaunchedWindow(
        Process? process,
        HashSet<long> windowsBefore,
        IntPtr foregroundBefore,
        int timeoutMs = 1400)
    {
        int pid = 0;
        try { pid = process?.Id ?? 0; } catch { /* exited */ }
        uint ownPid = (uint)Environment.ProcessId;
        long deadline = Environment.TickCount64 + timeoutMs;
        while (Environment.TickCount64 < deadline)
        {
            IntPtr foreground = GetForegroundWindow();
            if (foreground != IntPtr.Zero && foreground != foregroundBefore)
            {
                uint ignored;
                GetWindowThreadProcessId(foreground, out ignored);
                if (ignored != ownPid) return true;
            }
            IntPtr candidate = FindNewTopLevelWindow(windowsBefore, pid);
            if (candidate != IntPtr.Zero && BringToForeground(candidate)) return true;
            Thread.Sleep(45);
        }
        return GetForegroundWindow() != IntPtr.Zero && GetForegroundWindow() != foregroundBefore;
    }

    private static Process? StartUrlOrThrow(string url)
    {
        if (!TryStartCommand(url, null, out Process? process))
            throw new HelperException("open_failed", $"Hedef açılamadı: {url}");
        return process;
    }

    private static object OpenTarget(JsonElement payload)
    {
        string target = RequiredString(payload, "target").Trim();
        if (target.Length == 0 || target.Length > 2048 || target.Any(c => char.IsControl(c)))
            throw new HelperException("invalid_action", "open target is invalid.");
        if (_dryRun) return new { opened = false, dryRun = true };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before opening targets.");

        string resolved = NormalizeOpenTarget(target);
        bool isUrl = HasKnownScheme(resolved) ||
            resolved.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            resolved.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
            LooksLikeDomain(resolved);
        string folded = FoldLookupKey(target);

        // The planner also uses `open` for apps; route those through the same
        // friendly-name resolver as launch_app instead of shell-searching.
        if (!isUrl && !File.Exists(target) && KnownApps.TryGetValue(folded, out AppTarget? app))
            return LaunchResolvedApp(app, folded, target);

        HashSet<long> before = SnapshotTopLevelWindows();
        IntPtr foregroundBefore = GetForegroundWindow();
        IntPtr consoleBefore = IntPtr.Zero;
        Process? process;
        if (isUrl)
        {
            process = StartUrlOrThrow(resolved);
        }
        else if (!TryStartCommand(resolved, null, out process))
        {
            LaunchAppByName(folded, target, out process, out string resolvedApp);
            resolved = resolvedApp;
        }
        bool focused = ActivateLaunchedWindow(process, before, foregroundBefore, isUrl ? 900 : 1400);
        return new
        {
            opened = true,
            pid = process?.Id,
            resolved,
            focused,
        };
    }

    private static void LaunchAppByName(
        string folded,
        string rawName,
        out Process? process,
        out string resolved)
    {
        // 1) Site aliases and domains/URLs open a browser tab.
        if (SiteAliases.TryGetValue(folded, out string? siteUrl))
        {
            resolved = siteUrl;
            process = StartUrlOrThrow(siteUrl);
            return;
        }
        string normalized = NormalizeOpenTarget(rawName);
        if (HasKnownScheme(normalized) || LooksLikeDomain(normalized) ||
            normalized.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            normalized.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            resolved = normalized;
            process = StartUrlOrThrow(normalized);
            return;
        }

        // 2) Built-in friendly app names, with a fallback command for apps
        //    that do not exist on this Windows build (e.g. wt.exe on Win10).
        if (KnownApps.TryGetValue(folded, out AppTarget? known))
        {
            if (TryStartCommand(known.Command, known.Arguments, out process))
            {
                resolved = known.Command;
                return;
            }
            if (known.FallbackCommand != null && TryStartCommand(known.FallbackCommand, null, out process))
            {
                resolved = known.FallbackCommand;
                return;
            }
        }

        // 3) An existing file or path (expanding %VARS%).
        string expanded = Environment.ExpandEnvironmentVariables(rawName.Trim().Trim('"'));
        if (File.Exists(expanded) && TryStartCommand(expanded, null, out process))
        {
            resolved = expanded;
            return;
        }

        // 4) App Paths registry registrations.
        string? appPath = FindAppPath(folded);
        if (appPath != null && TryStartCommand(appPath, null, out process))
        {
            resolved = appPath;
            return;
        }

        // 5) Start Menu shortcuts, exact name first then prefix/contains.
        string? shortcut = FindStartMenuShortcut(folded);
        if (shortcut != null && TryStartCommand(shortcut, null, out process))
        {
            resolved = shortcut;
            return;
        }

        // 6) Executables on PATH / Windows system directories.
        string? onPath = FindOnPath(rawName.Trim());
        if (onPath != null && TryStartCommand(onPath, null, out process))
        {
            resolved = onPath;
            return;
        }

        // 7) Shell fallback (file associations, protocols, store aliases).
        if (TryStartCommand(rawName, null, out process) ||
            (!rawName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
             TryStartCommand(rawName + ".exe", null, out process)))
        {
            resolved = rawName;
            return;
        }

        throw new HelperException("app_not_found", $"Uygulama bulunamadı: {rawName}");
    }

    private static object LaunchResolvedApp(AppTarget app, string folded, string rawName)
    {
        HashSet<long> before = SnapshotTopLevelWindows();
        IntPtr foregroundBefore = GetForegroundWindow();
        Process? process = null;
        string resolved = app.Command;
        if (!TryStartCommand(app.Command, app.Arguments, out process))
        {
            if (app.FallbackCommand == null || !TryStartCommand(app.FallbackCommand, null, out process))
            {
                LaunchAppByName(folded, rawName, out process, out resolved);
            }
            else
            {
                resolved = app.FallbackCommand;
            }
        }
        bool focused = ActivateLaunchedWindow(process, before, foregroundBefore);
        return new
        {
            opened = true,
            launched = true,
            pid = process?.Id,
            resolved,
            focused,
        };
    }

    private static object LaunchApp(JsonElement payload)
    {
        string name = RequiredString(payload, "name").Trim().Trim('"', '\'');
        if (name.Length == 0 || name.Any(char.IsControl))
            throw new HelperException("invalid_action", "launch_app name is invalid.");
        if (_dryRun) return new { launched = false, dryRun = true };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before launching apps.");

        HashSet<long> before = SnapshotTopLevelWindows();
        IntPtr foregroundBefore = GetForegroundWindow();
        string folded = FoldLookupKey(name);
        Process? process = null;
        string resolved;
        LaunchAppByName(folded, name, out process, out resolved);
        bool focused = ActivateLaunchedWindow(process, before, foregroundBefore);
        return new
        {
            opened = true,
            launched = true,
            pid = process?.Id,
            resolved,
            focused,
        };
    }

    // ---------- Clipboard commands ----------

    private const uint CF_UNICODETEXT = 13;
    private const uint GMEM_MOVEABLE = 0x0002;

    private static object ClipboardRead()
    {
        if (_dryRun) return new { text = string.Empty, dryRun = true };
        string text = string.Empty;
        for (int attempt = 0; attempt < 6; attempt++)
        {
            if (!OpenClipboard(IntPtr.Zero))
            {
                Thread.Sleep(15);
                continue;
            }
            try
            {
                if (IsClipboardFormatAvailable(CF_UNICODETEXT))
                {
                    IntPtr handle = GetClipboardData(CF_UNICODETEXT);
                    if (handle != IntPtr.Zero)
                    {
                        UIntPtr size = GlobalSize(handle);
                        IntPtr pointer = GlobalLock(handle);
                        if (pointer != IntPtr.Zero && size.ToUInt64() >= 2)
                        {
                            try
                            {
                                // Bound the read by the global memory size; never trust the
                                // clipboard owner to provide a terminator.
                                ulong maxBytes = Math.Min(size.ToUInt64(), 400002UL);
                                text = Marshal.PtrToStringUni(pointer, (int)(maxBytes / 2)) ?? string.Empty;
                                int zero = text.IndexOf('\0');
                                if (zero >= 0) text = text[..zero];
                            }
                            finally
                            {
                                GlobalUnlock(handle);
                            }
                        }
                        else if (pointer != IntPtr.Zero)
                        {
                            GlobalUnlock(handle);
                        }
                    }
                }
            }
            finally
            {
                CloseClipboard();
            }
            break;
        }
        if (text.Length > 200000) text = text[..200000];
        return new { text };
    }

    private static object ClipboardWrite(JsonElement payload)
    {
        string text = RequiredString(payload, "text", allowEmpty: true);
        if (text.Length > 100000)
            throw new HelperException("text_too_long", "Clipboard text exceeds 100000 characters.");
        if (_dryRun) return new { written = false, dryRun = true };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before changing the clipboard.");
        for (int attempt = 0; attempt < 6; attempt++)
        {
            if (!OpenClipboard(IntPtr.Zero))
            {
                Thread.Sleep(15);
                continue;
            }
            IntPtr memory = IntPtr.Zero;
            try
            {
                EmptyClipboard();
                byte[] bytes = Encoding.Unicode.GetBytes(text + "\0");
                memory = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes.Length);
                if (memory == IntPtr.Zero)
                    throw new HelperException("clipboard_failed", "GlobalAlloc failed for clipboard text.");
                IntPtr pointer = GlobalLock(memory);
                if (pointer == IntPtr.Zero)
                    throw new HelperException("clipboard_failed", "GlobalLock failed for clipboard text.");
                try
                {
                    Marshal.Copy(bytes, 0, pointer, bytes.Length);
                }
                finally
                {
                    GlobalUnlock(memory);
                }
                if (SetClipboardData(CF_UNICODETEXT, memory) == IntPtr.Zero)
                    throw new HelperException("clipboard_failed", $"SetClipboardData failed (error {Marshal.GetLastWin32Error()}).");
                memory = IntPtr.Zero; // Clipboard now owns the memory.
                return new { written = true };
            }
            finally
            {
                if (memory != IntPtr.Zero) GlobalFree(memory);
                CloseClipboard();
            }
        }
        throw new HelperException("clipboard_busy", "Clipboard is busy; try again.");
    }

    // ---------- UI Automation element actions ----------

    private const int UiaMaxAncestors = 8;

    private static string SafeAutomationName(AutomationElement element)
    {
        try
        {
            return CollapseWhitespace(element.Current.Name);
        }
        catch
        {
            return string.Empty;
        }
    }

    private static (int px, int py) PixelFromNormalized(JsonElement payload)
    {
        int nx = RequiredInt(payload, "x", 0, 1000);
        int ny = RequiredInt(payload, "y", 0, 1000);
        int screenWidth = GetSystemMetrics(SM_CXSCREEN);
        int screenHeight = GetSystemMetrics(SM_CYSCREEN);
        if (screenWidth <= 0 || screenHeight <= 0)
            throw new HelperException("uia_failed", "No interactive display available.");
        int px = (int)Math.Clamp(Math.Round(nx * screenWidth / 1000.0), 0, screenWidth - 1);
        int py = (int)Math.Clamp(Math.Round(ny * screenHeight / 1000.0), 0, screenHeight - 1);
        return (px, py);
    }

    private static bool MatchAnyPattern(AutomationElement current, string[] patternNames, out string patternName)
    {
        patternName = string.Empty;
        foreach (string name in patternNames)
        {
            try
            {
                if (name == "invoke" && current.TryGetCurrentPattern(InvokePattern.Pattern, out _))
                {
                    patternName = name;
                    return true;
                }
                if (name == "toggle" && current.TryGetCurrentPattern(TogglePattern.Pattern, out _))
                {
                    patternName = name;
                    return true;
                }
                if (name == "select" && current.TryGetCurrentPattern(SelectionItemPattern.Pattern, out _))
                {
                    patternName = name;
                    return true;
                }
                if (name == "value" && current.TryGetCurrentPattern(ValuePattern.Pattern, out _))
                {
                    patternName = name;
                    return true;
                }
            }
            catch (Exception ex) when (ex is ElementNotAvailableException or COMException or InvalidOperationException)
            {
                // Try the next pattern.
            }
        }
        return false;
    }

    // Chromium/Electron's managed FromPoint can stop at an outer Document/Pane.
    // Descend through the foreground window's ControlView tree pruned by bounds
    // to find the smallest matching leaf element covering (px, py).
    private static AutomationElement? FindDeepestUiaAtPoint(
        int px,
        int py,
        Func<AutomationElement, bool> predicate,
        int maxNodes = 800,
        int maxMs = 600)
    {
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero) return null;
        AutomationElement? root;
        try { root = AutomationElement.FromHandle(fg); }
        catch { return null; }
        if (root is null) return null;

        Stopwatch sw = Stopwatch.StartNew();
        TreeWalker walker = TreeWalker.ControlViewWalker;
        Queue<AutomationElement> queue = new();
        queue.Enqueue(root);
        int visited = 0;
        AutomationElement? best = null;
        double bestArea = double.MaxValue;

        while (queue.Count > 0 && visited < maxNodes && sw.ElapsedMilliseconds < maxMs)
        {
            AutomationElement el = queue.Dequeue();
            visited++;

            bool hasBounds = false;
            double area = double.MaxValue;
            try
            {
                System.Windows.Rect r = el.Current.BoundingRectangle;
                if (!r.IsEmpty && r.Width > 0 && r.Height > 0 &&
                    double.IsFinite(r.Left) && double.IsFinite(r.Top) &&
                    double.IsFinite(r.Right) && double.IsFinite(r.Bottom))
                {
                    if (px < r.Left - 4 || px > r.Right + 4 || py < r.Top - 4 || py > r.Bottom + 4)
                        continue;
                    hasBounds = true;
                    area = r.Width * r.Height;
                }
            }
            catch
            {
                // Keep descending when bounds cannot be read.
            }

            if (hasBounds && area < bestArea)
            {
                try
                {
                    if (predicate(el))
                    {
                        best = el;
                        bestArea = area;
                    }
                }
                catch
                {
                    // Ignore transient COM/UIA failures while scanning.
                }
            }

            AutomationElement? child = null;
            try { child = walker.GetFirstChild(el); } catch { child = null; }
            while (child is not null && visited + queue.Count < maxNodes)
            {
                queue.Enqueue(child);
                try { child = walker.GetNextSibling(child); } catch { child = null; }
            }
        }
        return best;
    }

    private static AutomationElement? FindUiaElementWithPatterns(
        JsonElement payload,
        string[] patternNames,
        out string patternName)
    {
        patternName = string.Empty;
        (int px, int py) = PixelFromNormalized(payload);
        AutomationElement? current = null;
        try
        {
            current = AutomationElement.FromPoint(new System.Windows.Point(px, py));
        }
        catch (Exception ex) when (ex is ElementNotAvailableException or COMException or ArgumentException)
        {
            current = null;
        }
        TreeWalker walker = TreeWalker.ControlViewWalker;
        for (int depth = 0; depth <= UiaMaxAncestors && current is not null; depth++)
        {
            if (MatchAnyPattern(current, patternNames, out patternName))
                return current;
            try
            {
                current = walker.GetParent(current);
            }
            catch
            {
                current = null;
            }
        }

        AutomationElement? deep = FindDeepestUiaAtPoint(
            px,
            py,
            el => MatchAnyPattern(el, patternNames, out _));
        if (deep is not null && MatchAnyPattern(deep, patternNames, out patternName))
            return deep;
        return null;
    }

    private static object UiaInvoke(JsonElement payload)
    {
        if (_dryRun) return new { performed = false, dryRun = true, name = string.Empty };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before invoking controls.");
        AutomationElement? element = FindUiaElementWithPatterns(
            payload,
            new[] { "invoke", "toggle", "select" },
            out string pattern);
        if (element is null)
            throw new HelperException("uia_pattern_unavailable", "No invokable UI Automation control at target.");
        string name = SafeAutomationName(element);
        try
        {
            switch (pattern)
            {
                case "invoke":
                    ((InvokePattern)element.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
                    break;
                case "toggle":
                    ((TogglePattern)element.GetCurrentPattern(TogglePattern.Pattern)).Toggle();
                    break;
                default:
                    ((SelectionItemPattern)element.GetCurrentPattern(SelectionItemPattern.Pattern)).Select();
                    break;
            }
            return new { performed = true, name };
        }
        catch (Exception ex) when (ex is ElementNotAvailableException or ElementNotEnabledException or InvalidOperationException or COMException)
        {
            throw new HelperException("uia_invoke_failed", $"UI Automation invoke failed: {ex.Message}");
        }
    }

    private static object UiaSetValue(JsonElement payload)
    {
        string text = RequiredString(payload, "text", allowEmpty: true);
        if (text.Length > 100000)
            throw new HelperException("text_too_long", "Text exceeds 100000 characters.");
        if (_dryRun) return new { performed = false, dryRun = true, name = string.Empty };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before setting values.");
        AutomationElement? element = FindUiaElementWithPatterns(payload, new[] { "value" }, out _);
        if (element is null)
            throw new HelperException("uia_pattern_unavailable", "No UI Automation value control at target.");
        try
        {
            if (element.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty) is true)
                throw new HelperException("secure_field_denied", "Password fields cannot be set through UI Automation.");
        }
        catch (HelperException)
        {
            throw;
        }
        catch (Exception ex) when (ex is ElementNotAvailableException or COMException)
        {
            throw new HelperException("uia_failed", $"Could not inspect UI Automation control: {ex.Message}");
        }
        string name = SafeAutomationName(element);
        try
        {
            ValuePattern value = (ValuePattern)element.GetCurrentPattern(ValuePattern.Pattern);
            if (value.Current.IsReadOnly)
                throw new HelperException("uia_read_only", "The UI Automation value field is read-only.");
            value.SetValue(text);
            return new { performed = true, name };
        }
        catch (HelperException)
        {
            throw;
        }
        catch (Exception ex) when (ex is ElementNotAvailableException or ElementNotEnabledException or InvalidOperationException or COMException or ArgumentException)
        {
            throw new HelperException("uia_set_value_failed", $"UI Automation SetValue failed: {ex.Message}");
        }
    }

    private static object UiaAction(JsonElement payload)
    {
        string op = RequiredString(payload, "op").Trim().ToLowerInvariant();
        if (op is not ("toggle" or "select" or "expand" or "collapse" or "focus" or "scroll_into_view"))
            throw new HelperException("invalid_action", "uia_action op must be toggle, select, expand, collapse, focus or scroll_into_view.");
        if (_dryRun) return new { performed = false, op, dryRun = true, name = string.Empty };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before UIA actions.");

        (int px, int py) = PixelFromNormalized(payload);
        bool MatchesOp(AutomationElement el)
        {
            try
            {
                return op switch
                {
                    "focus" => el.Current.IsKeyboardFocusable,
                    "toggle" => el.TryGetCurrentPattern(TogglePattern.Pattern, out _),
                    "select" => el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out _),
                    "expand" or "collapse" => el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out _),
                    "scroll_into_view" => el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out _),
                    _ => false,
                };
            }
            catch
            {
                return false;
            }
        }

        AutomationElement? ExecuteOn(AutomationElement el)
        {
            if (op == "focus")
            {
                el.SetFocus();
                return el;
            }
            if (op == "toggle" && el.TryGetCurrentPattern(TogglePattern.Pattern, out object tp))
            {
                ((TogglePattern)tp).Toggle();
                return el;
            }
            if (op == "select" && el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out object sp))
            {
                ((SelectionItemPattern)sp).Select();
                return el;
            }
            if ((op == "expand" || op == "collapse") && el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out object ep))
            {
                var ecp = (ExpandCollapsePattern)ep;
                if (op == "expand") ecp.Expand();
                else ecp.Collapse();
                return el;
            }
            if (op == "scroll_into_view" && el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out object sip))
            {
                ((ScrollItemPattern)sip).ScrollIntoView();
                return el;
            }
            return null;
        }

        // For scroll_into_view prefer deepest leaf target directly so we hit the
        // inner item instead of an outer scrollable pane.
        if (op == "scroll_into_view" || op == "focus")
        {
            AutomationElement? deepFirst = FindDeepestUiaAtPoint(px, py, MatchesOp);
            if (deepFirst is not null)
            {
                string deepName = SafeAutomationName(deepFirst);
                try
                {
                    if (ExecuteOn(deepFirst) is not null)
                        return new { performed = true, op, name = deepName };
                }
                catch (Exception ex) when (ex is ElementNotAvailableException or ElementNotEnabledException or InvalidOperationException or COMException)
                {
                    throw new HelperException("uia_action_failed", $"UIA {op} failed: {ex.Message}");
                }
            }
        }

        AutomationElement? element = null;
        try { element = AutomationElement.FromPoint(new System.Windows.Point(px, py)); }
        catch (Exception ex) when (ex is ElementNotAvailableException or COMException or ArgumentException)
        {
            element = null;
        }

        TreeWalker walker = TreeWalker.ControlViewWalker;
        for (int depth = 0; depth <= UiaMaxAncestors && element is not null; depth++)
        {
            string name = SafeAutomationName(element);
            try
            {
                if (MatchesOp(element) && ExecuteOn(element) is not null)
                    return new { performed = true, op, name };
            }
            catch (Exception ex) when (ex is ElementNotAvailableException or ElementNotEnabledException or InvalidOperationException or COMException)
            {
                throw new HelperException("uia_action_failed", $"UIA {op} failed: {ex.Message}");
            }
            try { element = walker.GetParent(element); }
            catch { element = null; }
        }

        AutomationElement? fallback = FindDeepestUiaAtPoint(px, py, MatchesOp);
        if (fallback is not null)
        {
            string fbName = SafeAutomationName(fallback);
            try
            {
                if (ExecuteOn(fallback) is not null)
                    return new { performed = true, op, name = fbName };
            }
            catch (Exception ex) when (ex is ElementNotAvailableException or ElementNotEnabledException or InvalidOperationException or COMException)
            {
                throw new HelperException("uia_action_failed", $"UIA {op} failed: {ex.Message}");
            }
        }
        throw new HelperException("uia_pattern_missing", $"Control does not support UIA {op}.");
    }

    private static double MeanPixelDiff(byte[] a, byte[] b)
    {
        int len = Math.Min(a.Length, b.Length);
        if (len < 16) return 0.0;
        long sum = 0;
        int samples = 0;
        for (int i = 0; i < len; i += 64)
        {
            sum += Math.Abs(a[i] - b[i]) + Math.Abs(a[i + 1] - b[i + 1]) + Math.Abs(a[i + 2] - b[i + 2]);
            samples += 3;
        }
        return samples > 0 ? sum / (samples * 255.0) : 0.0;
    }

    private static object WaitFor(JsonElement payload)
    {
        string kind = RequiredString(payload, "kind").Trim().ToLowerInvariant();
        int timeoutMs = (int)Math.Clamp(OptionalNumber(payload, "timeoutMs", 5000), 100, 30000);
        double threshold = Math.Clamp(OptionalNumber(payload, "threshold", 0.008), 0.001, 0.5);
        int stableMs = (int)Math.Clamp(OptionalNumber(payload, "stableMs", 220), 50, 5000);
        Stopwatch sw = Stopwatch.StartNew();

        if (kind == "window")
        {
            string needle = RequiredString(payload, "title", allowEmpty: false).Trim();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                bool found = false;
                string matched = string.Empty;
                EnumWindows((hWnd, _) =>
                {
                    if (!IsWindowVisible(hWnd)) return true;
                    string t = ForegroundTitle(hWnd);
                    if (t.Length > 0 && t.Contains(needle, StringComparison.OrdinalIgnoreCase))
                    {
                        found = true;
                        matched = t;
                        return false;
                    }
                    return true;
                }, IntPtr.Zero);
                if (found) return new { matched = true, kind, title = matched, elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1) };
                Thread.Sleep(25);
            }
            return new { matched = false, kind, title = string.Empty, elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1) };
        }

        if (kind is not ("change" or "stable"))
            throw new HelperException("invalid_action", "wait_for kind must be change, window or stable.");

        byte[] prev;
        lock (CaptureGate) prev = (byte[])CaptureFrame(0.2, out _, out _, out _, out _, 0).Clone();

        long lastChangeMs = sw.ElapsedMilliseconds;
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            Thread.Sleep(25);
            byte[] curr;
            lock (CaptureGate) curr = CaptureFrame(0.2, out _, out _, out _, out _, 20);
            double diff = MeanPixelDiff(prev, curr);
            if (kind == "change" && diff >= threshold)
            {
                return new { matched = true, kind, diff = Math.Round(diff, 4), elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1) };
            }
            if (kind == "stable")
            {
                if (diff >= threshold)
                {
                    lastChangeMs = sw.ElapsedMilliseconds;
                    prev = (byte[])curr.Clone();
                }
                else if (sw.ElapsedMilliseconds - lastChangeMs >= stableMs)
                {
                    return new { matched = true, kind, diff = Math.Round(diff, 4), elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1) };
                }
            }
        }
        return new { matched = false, kind, elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1) };
    }

    private static object SystemInfo()
    {
        int sw = Math.Max(1, GetSystemMetrics(SM_CXSCREEN));
        int sh = Math.Max(1, GetSystemMetrics(SM_CYSCREEN));
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        GetCursorPos(out POINT cur);
        IntPtr fg = GetForegroundWindow();
        MEMORYSTATUSEX mem = new() { dwLength = (uint)Marshal.SizeOf<MEMORYSTATUSEX>() };
        bool hasMem = GlobalMemoryStatusEx(ref mem);
        bool hasPwr = GetSystemPowerStatus(out SYSTEM_POWER_STATUS pwr);
        object audio = SystemAudio.Status(_dryRun);
        return new
        {
            primary = new { width = sw, height = sh },
            @virtual = new { x = vx, y = vy, width = vw, height = vh },
            cursor = new
            {
                x = cur.X,
                y = cur.Y,
                nx = Math.Round(Math.Clamp(cur.X * 1000.0 / Math.Max(1, sw - 1), 0, 1000), 1),
                ny = Math.Round(Math.Clamp(cur.Y * 1000.0 / Math.Max(1, sh - 1), 0, 1000), 1),
            },
            activeWindow = fg != IntPtr.Zero ? ForegroundTitle(fg) : string.Empty,
            memoryLoadPercent = hasMem ? (int)mem.dwMemoryLoad : -1,
            totalMemoryMb = hasMem ? (long)(mem.ullTotalPhys / (1024 * 1024)) : -1,
            freeMemoryMb = hasMem ? (long)(mem.ullAvailPhys / (1024 * 1024)) : -1,
            batteryPercent = hasPwr && pwr.BatteryLifePercent <= 100 ? (int)pwr.BatteryLifePercent : -1,
            acOnline = hasPwr && pwr.ACLineStatus == 1,
            audio,
        };
    }

    private static object VolumeControl(JsonElement payload)
    {
        string op = payload.TryGetProperty("op", out JsonElement opEl) && opEl.ValueKind == JsonValueKind.String
            ? (opEl.GetString() ?? "get")
            : "get";
        double? level = payload.TryGetProperty("level", out JsonElement lvlEl) && lvlEl.ValueKind == JsonValueKind.Number
            ? lvlEl.GetDouble()
            : null;
        double? delta = payload.TryGetProperty("delta", out JsonElement dltEl) && dltEl.ValueKind == JsonValueKind.Number
            ? dltEl.GetDouble()
            : null;
        return SystemAudio.Control(op, level, delta, _dryRun);
    }

    private static object FsWrite(JsonElement payload)
    {
        string rawPath = RequiredString(payload, "path", allowEmpty: false);
        string content = RequiredString(payload, "content", allowEmpty: true);
        if (content.Length > 262144)
            throw new HelperException("text_too_long", "File content exceeds 256 KB limit.");
        bool append = OptionalBool(payload, "append", false);
        string fullPath = ResolveUserPath(rawPath);
        if (_dryRun)
            return new { performed = false, path = fullPath, bytes = Encoding.UTF8.GetByteCount(content), append, dryRun = true };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before writing files.");
        string? dir = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
        byte[] bytes = Encoding.UTF8.GetBytes(content);
        if (append)
        {
            File.AppendAllText(fullPath, content, new UTF8Encoding(false));
        }
        else
        {
            string tmp = fullPath + ".skyfall-tmp";
            File.WriteAllBytes(tmp, bytes);
            File.Move(tmp, fullPath, overwrite: true);
        }
        return new { performed = true, path = fullPath, bytes = bytes.Length, append, dryRun = false };
    }

    private static object FsOps(JsonElement payload)
    {
        string op = RequiredString(payload, "op").Trim().ToLowerInvariant();
        if (op is not ("mkdir" or "copy" or "move" or "rename" or "recycle"))
            throw new HelperException("invalid_action", "file_ops op must be mkdir, copy, move, rename or recycle.");
        string src = ResolveUserPath(RequiredString(payload, "path", allowEmpty: false));
        string? dst = payload.TryGetProperty("dest", out JsonElement dEl) && dEl.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(dEl.GetString())
            ? ResolveUserPath(dEl.GetString()!)
            : null;
        if (_dryRun)
            return new { performed = false, op, path = src, dest = dst ?? string.Empty, dryRun = true };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before file operations.");
        switch (op)
        {
            case "mkdir":
                Directory.CreateDirectory(src);
                break;
            case "copy":
                if (dst is null) throw new HelperException("invalid_action", "copy needs dest.");
                if (Directory.Exists(src)) CopyDirectoryRecursive(src, dst);
                else if (File.Exists(src))
                {
                    string? parent = Path.GetDirectoryName(dst);
                    if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                    File.Copy(src, dst, overwrite: true);
                }
                else throw new HelperException("not_found", $"Source not found: {src}");
                break;
            case "move":
            case "rename":
                if (dst is null) throw new HelperException("invalid_action", $"{op} needs dest.");
                if (Directory.Exists(src)) Directory.Move(src, dst);
                else if (File.Exists(src))
                {
                    string? parent = Path.GetDirectoryName(dst);
                    if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                    File.Move(src, dst, overwrite: true);
                }
                else throw new HelperException("not_found", $"Source not found: {src}");
                break;
            case "recycle":
            {
                if (!File.Exists(src) && !Directory.Exists(src))
                    throw new HelperException("not_found", $"Path not found: {src}");
                SHFILEOPSTRUCT opStruct = new()
                {
                    wFunc = 0x0003 /* FO_DELETE */,
                    pFrom = src + "\0\0",
                    fFlags = 0x0040 | 0x0010 | 0x0004 /* FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT */,
                };
                int rc = SHFileOperationW(ref opStruct);
                if (rc != 0) throw new HelperException("recycle_failed", $"Recycle Bin delete failed (code {rc}).");
                break;
            }
        }
        return new { performed = true, op, path = src, dest = dst ?? string.Empty, dryRun = false };
    }

    private static void CopyDirectoryRecursive(string src, string dst)
    {
        Directory.CreateDirectory(dst);
        foreach (string file in Directory.GetFiles(src))
        {
            File.Copy(file, Path.Combine(dst, Path.GetFileName(file)), overwrite: true);
        }
        foreach (string sub in Directory.GetDirectories(src))
        {
            CopyDirectoryRecursive(sub, Path.Combine(dst, Path.GetFileName(sub)));
        }
    }

    private static object FsSearch(JsonElement payload)
    {
        string root = ResolveUserPath(RequiredString(payload, "path", allowEmpty: false));
        string query = RequiredString(payload, "query", allowEmpty: false).Trim();
        int maxResults = (int)Math.Clamp(OptionalNumber(payload, "maxResults", 50), 1, 200);
        int maxMs = (int)Math.Clamp(OptionalNumber(payload, "maxMs", 2500), 100, 10000);
        if (_dryRun)
            return new { path = root, query, matches = Array.Empty<object>(), truncated = false, dryRun = true };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before searching files.");
        if (!Directory.Exists(root))
            throw new HelperException("not_found", $"Directory not found: {root}");

        Stopwatch sw = Stopwatch.StartNew();
        List<object> matches = new();
        bool truncated = false;
        Queue<string> dirs = new();
        dirs.Enqueue(root);
        while (dirs.Count > 0)
        {
            if (sw.ElapsedMilliseconds >= maxMs) { truncated = true; break; }
            string cur = dirs.Dequeue();
            try
            {
                foreach (string entry in Directory.EnumerateFileSystemEntries(cur))
                {
                    if (sw.ElapsedMilliseconds >= maxMs || matches.Count >= maxResults) { truncated = true; break; }
                    string name = Path.GetFileName(entry);
                    bool isDir = false;
                    try { isDir = (File.GetAttributes(entry) & FileAttributes.Directory) != 0; } catch { continue; }
                    if (name.Contains(query, StringComparison.OrdinalIgnoreCase))
                    {
                        long size = 0;
                        if (!isDir) { try { size = new FileInfo(entry).Length; } catch { } }
                        matches.Add(new { path = entry, name, isDir, size });
                    }
                    if (isDir && dirs.Count < 1000) dirs.Enqueue(entry);
                }
            }
            catch { /* Skip inaccessible directories */ }
            if (truncated) break;
        }
        return new { path = root, query, matches, truncated, elapsedMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1), dryRun = false };
    }

    // ---------- Secure-field probe ----------

    private const int GWL_STYLE = -16;
    private const long ES_PASSWORD = 0x0020L;
    private const int UIA_IsPasswordPropertyId = 30019;
    private const string UiaClsid = "ff48dba4-60ef-4201-aa87-54103eef594e";
    private static readonly object UiaGate = new();
    private static IUIAutomation? _uia;

    private readonly record struct UiaProbe(bool Available, bool IsPassword, bool TimedOut);

    // Read-only probe of the currently focused control. Win32 Edit/RichEdit
    // controls are checked via ES_PASSWORD; everything else (browsers,
    // Electron, WinUI) falls back to UI Automation's IsPassword property.
    private static object ProbeSecureField()
    {
        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero)
            return new { secure = false, method = "none", className = string.Empty, hwnd = "0" };

        IntPtr focused = GetFocusedControl(foreground);
        IntPtr target = focused != IntPtr.Zero ? focused : foreground;
        string className = GetWindowClassName(target);
        string handle = "0x" + target.ToInt64().ToString("X");

        if (IsWin32PasswordControl(target, className))
            return new { secure = true, method = "win32", className, hwnd = handle };

        UiaProbe uia = QueryUiaPassword();
        if (uia.TimedOut)
            return new { secure = true, method = "uia_timeout", className, hwnd = handle };
        if (uia.IsPassword)
            return new { secure = true, method = "uia", className, hwnd = handle };
        return new
        {
            secure = false,
            method = uia.Available ? "win32+uia" : "win32",
            className,
            hwnd = handle,
        };
    }

    private static IntPtr GetFocusedControl(IntPtr foreground)
    {
        uint threadId = GetWindowThreadProcessId(foreground, out _);
        if (threadId == 0) return IntPtr.Zero;
        GUITHREADINFO info = new() { cbSize = (uint)Marshal.SizeOf<GUITHREADINFO>() };
        if (!GetGUIThreadInfo(threadId, ref info)) return IntPtr.Zero;
        return info.hwndFocus != IntPtr.Zero ? info.hwndFocus : IntPtr.Zero;
    }

    private static string GetWindowClassName(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return string.Empty;
        StringBuilder builder = new(256);
        int length = GetClassNameW(hwnd, builder, builder.Capacity);
        return length > 0 ? builder.ToString(0, length) : string.Empty;
    }

    private static bool IsWin32PasswordControl(IntPtr hwnd, string className)
    {
        if (hwnd == IntPtr.Zero || className.Length == 0) return false;
        bool editLike = className.Equals("Edit", StringComparison.OrdinalIgnoreCase) ||
            className.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase);
        if (!editLike) return false;
        long style = unchecked((uint)GetWindowLongW(hwnd, GWL_STYLE));
        return (style & ES_PASSWORD) != 0;
    }

    private static UiaProbe QueryUiaPassword()
    {
        try
        {
            Task<UiaProbe> task = Task.Run(() =>
            {
                lock (UiaGate)
                {
                    try
                    {
                        IUIAutomation? uia = GetUia();
                        if (uia is null) return new UiaProbe(false, false, false);
                        int hr = uia.GetFocusedElement(out IUIAutomationElement? focused);
                        if (hr < 0 || focused is null) return new UiaProbe(true, false, false);
                        try
                        {
                            hr = focused.GetCurrentPropertyValue(UIA_IsPasswordPropertyId, out object? value);
                            if (hr < 0) return new UiaProbe(true, false, false);
                            return new UiaProbe(true, IsTrueVariant(value), false);
                        }
                        finally
                        {
                            if (Marshal.IsComObject(focused)) Marshal.ReleaseComObject(focused);
                        }
                    }
                    catch
                    {
                        return new UiaProbe(false, false, false);
                    }
                }
            });
            if (!task.Wait(400)) return new UiaProbe(true, false, true);
            return task.Result;
        }
        catch
        {
            return new UiaProbe(false, false, false);
        }
    }

    private static IUIAutomation? GetUia()
    {
        if (_uia is not null) return _uia;
        try
        {
            Type? type = Type.GetTypeFromCLSID(new Guid(UiaClsid));
            if (type is null) return null;
            _uia = Activator.CreateInstance(type) as IUIAutomation;
        }
        catch
        {
            _uia = null;
        }
        return _uia;
    }

    private static bool IsTrueVariant(object? value)
    {
        return value switch
        {
            bool flag => flag,
            short s => s != 0,
            int i => i != 0,
            long l => l != 0,
            sbyte sb => sb != 0,
            byte b => b != 0,
            ushort us => us != 0,
            uint ui => ui != 0,
            _ => false,
        };
    }

    // ---------- Opt-in shell and filesystem commands ----------

    private static string ClipOutput(string value, int maxChars)
    {
        if (string.IsNullOrEmpty(value)) return string.Empty;
        return value.Length <= maxChars ? value : value[..maxChars] + "\n[truncated]";
    }

    private static object ShellExec(JsonElement payload)
    {
        string command = RequiredString(payload, "command", allowEmpty: false);
        if (command.Length > 8000)
            throw new HelperException("invalid_action", "command exceeds 8000 characters.");
        int timeoutMs = (int)Math.Clamp(OptionalNumber(payload, "timeoutMs", 15000), 500, 60000);
        if (_dryRun)
            return new { performed = false, dryRun = true, exitCode = 0, stdout = string.Empty, stderr = string.Empty, timedOut = false };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before running commands.");

        string sysRoot = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        string psPath = Path.Combine(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        if (!File.Exists(psPath)) psPath = "powershell.exe";
        string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(command));

        ProcessStartInfo psi = new()
        {
            FileName = psPath,
            Arguments = $"-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {encoded}",
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
            WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        };
        using Process process = Process.Start(psi)
            ?? throw new HelperException("shell_failed", "Failed to start PowerShell process.");

        StringBuilder stdout = new();
        StringBuilder stderr = new();
        object outBufLock = new();
        const int maxBuffer = 16384;
        process.OutputDataReceived += (_, e) =>
        {
            if (e.Data == null) return;
            lock (outBufLock)
            {
                if (stdout.Length < maxBuffer) stdout.AppendLine(e.Data);
            }
        };
        process.ErrorDataReceived += (_, e) =>
        {
            if (e.Data == null) return;
            lock (outBufLock)
            {
                if (stderr.Length < maxBuffer) stderr.AppendLine(e.Data);
            }
        };
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();

        bool exited = process.WaitForExit(timeoutMs);
        bool timedOut = false;
        int exitCode = -1;
        if (!exited)
        {
            timedOut = true;
            try { process.Kill(entireProcessTree: true); } catch { /* best effort */ }
        }
        else
        {
            try { process.WaitForExit(200); } catch { }
            exitCode = process.ExitCode;
        }
        string outText;
        string errText;
        lock (outBufLock)
        {
            outText = ClipOutput(stdout.ToString().TrimEnd(), 8192);
            errText = ClipOutput(stderr.ToString().TrimEnd(), 8192);
        }
        return new
        {
            performed = true,
            dryRun = false,
            exitCode,
            stdout = outText,
            stderr = errText,
            timedOut,
        };
    }

    private static string ResolveUserPath(string raw)
    {
        string expanded = Environment.ExpandEnvironmentVariables(raw.Trim().Trim('"'));
        if (expanded.Length == 0 || expanded.Any(char.IsControl))
            throw new HelperException("invalid_action", "path is invalid.");
        return Path.GetFullPath(expanded);
    }

    private static object FsList(JsonElement payload)
    {
        string rawPath = RequiredString(payload, "path", allowEmpty: false);
        string fullPath = ResolveUserPath(rawPath);
        if (_dryRun)
            return new { path = fullPath, entries = Array.Empty<object>(), truncated = false, dryRun = true };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before listing directories.");
        if (!Directory.Exists(fullPath))
            throw new HelperException("not_found", $"Directory not found: {fullPath}");

        List<object> entries = new();
        bool truncated = false;
        foreach (string entryPath in Directory.EnumerateFileSystemEntries(fullPath))
        {
            if (entries.Count >= 150)
            {
                truncated = true;
                break;
            }
            try
            {
                FileAttributes attrs = File.GetAttributes(entryPath);
                bool isDir = (attrs & FileAttributes.Directory) != 0;
                long size = 0;
                if (!isDir)
                {
                    size = new FileInfo(entryPath).Length;
                }
                entries.Add(new
                {
                    name = Path.GetFileName(entryPath),
                    isDir,
                    size,
                });
            }
            catch
            {
                // Skip unreadable entries (ACL/reparse point).
            }
        }
        return new { path = fullPath, entries, truncated, dryRun = false };
    }

    private static object FsRead(JsonElement payload)
    {
        string rawPath = RequiredString(payload, "path", allowEmpty: false);
        int maxChars = (int)Math.Clamp(OptionalNumber(payload, "maxChars", 8192), 64, 16384);
        string fullPath = ResolveUserPath(rawPath);
        if (_dryRun)
            return new { path = fullPath, content = string.Empty, truncated = false, dryRun = true };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before reading files.");
        if (!File.Exists(fullPath))
            throw new HelperException("not_found", $"File not found: {fullPath}");

        int maxBytes = Math.Min(65536, maxChars * 4);
        byte[] buffer = new byte[maxBytes + 1];
        int read;
        using (FileStream fs = new(fullPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        {
            read = fs.Read(buffer, 0, buffer.Length);
        }
        bool truncated = read > maxBytes;
        int usable = Math.Min(read, maxBytes);
        for (int i = 0; i < usable; i++)
        {
            if (buffer[i] == 0)
                throw new HelperException("binary_file", "File appears to be binary and cannot be read as text.");
        }
        string text = Encoding.UTF8.GetString(buffer, 0, usable);
        if (text.Length > maxChars)
        {
            text = text[..maxChars];
            truncated = true;
        }
        return new { path = fullPath, content = text, truncated, dryRun = false };
    }

    // ---------- Read-only UI Automation target scan ----------

    private static readonly object UiaScanGate = new();
    private static readonly HashSet<string> ActionableRoles = new(StringComparer.Ordinal)
    {
        "Button", "Hyperlink", "Link", "Edit", "ComboBox", "CheckBox", "RadioButton",
        "MenuItem", "TabItem", "ListItem", "TreeItem", "Slider", "Spinner",
        "SplitButton", "DataItem", "Document",
    };
    private static readonly HashSet<string> ContainerRoles = new(StringComparer.Ordinal)
    {
        "Document", "Pane", "Window", "Group", "Custom", "List", "Tree", "Tab",
        "ToolBar", "MenuBar", "Menu", "DataGrid", "Table", "Header",
    };

    private static string CollapseWhitespace(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return string.Empty;
        StringBuilder builder = new(value.Length);
        bool pendingSpace = false;
        foreach (char ch in value.Trim())
        {
            if (char.IsWhiteSpace(ch) || char.IsControl(ch))
            {
                pendingSpace = builder.Length > 0;
                continue;
            }
            if (pendingSpace)
            {
                builder.Append(' ');
                pendingSpace = false;
            }
            builder.Append(ch);
        }
        return builder.ToString();
    }

    private static string ForegroundTitle(IntPtr hwnd)
    {
        StringBuilder builder = new(256);
        int length = GetWindowTextW(hwnd, builder, builder.Capacity);
        return length > 0 ? builder.ToString(0, length) : string.Empty;
    }

    private static AutomationElement? SafeFirstChild(
        TreeWalker walker,
        AutomationElement node,
        CacheRequest cache)
    {
        try
        {
            return walker.GetFirstChild(node, cache);
        }
        catch (ElementNotAvailableException)
        {
            return null;
        }
        catch (COMException)
        {
            return null;
        }
    }

    private static AutomationElement? SafeNextSibling(
        TreeWalker walker,
        AutomationElement node,
        CacheRequest cache)
    {
        try
        {
            return walker.GetNextSibling(node, cache);
        }
        catch (ElementNotAvailableException)
        {
            return null;
        }
        catch (COMException)
        {
            return null;
        }
    }

    // Enumerates actionable controls of the foreground window through cached
    // UI Automation properties and returns normalized 0-1000 rectangles. Only
    // control names/roles/geometry leave this method - never typed text.
    private static object ScanTargets(JsonElement payload)
    {
        bool hasPayload = payload.ValueKind == JsonValueKind.Object;
        int maxTargets = (int)Math.Clamp(
            hasPayload ? OptionalNumber(payload, "maxTargets", 96) : 96, 1, 200);
        int maxNodes = (int)Math.Clamp(
            hasPayload ? OptionalNumber(payload, "maxNodes", 1200) : 1200, 1, 3000);
        int maxMs = (int)Math.Clamp(
            hasPayload ? OptionalNumber(payload, "maxMs", 350) : 350, 50, 3000);

        Stopwatch stopwatch = Stopwatch.StartNew();
        lock (UiaScanGate)
        {
            int screenWidth = GetSystemMetrics(SM_CXSCREEN);
            int screenHeight = GetSystemMetrics(SM_CYSCREEN);
            IntPtr foreground = GetForegroundWindow();
            if (foreground == IntPtr.Zero || screenWidth <= 0 || screenHeight <= 0)
            {
                return new
                {
                    targets = Array.Empty<object>(),
                    activeWindow = string.Empty,
                    truncated = false,
                    elapsedMs = 0.0,
                };
            }

            string activeWindow = ForegroundTitle(foreground);
            List<object> targets = new();
            HashSet<string> seen = new(StringComparer.Ordinal);
            bool truncated = false;
            try
            {
                AutomationElement root = AutomationElement.FromHandle(foreground);
                CacheRequest cache = new();
                cache.Add(AutomationElement.NameProperty);
                cache.Add(AutomationElement.ControlTypeProperty);
                cache.Add(AutomationElement.BoundingRectangleProperty);
                cache.Add(AutomationElement.IsOffscreenProperty);
                cache.Add(AutomationElement.IsEnabledProperty);

                TreeWalker walker = TreeWalker.ControlViewWalker;
                int visited = 0;
                Queue<AutomationElement> pending = new();
                AutomationElement? first = SafeFirstChild(walker, root, cache);
                if (first is not null) pending.Enqueue(first);

                while (pending.Count > 0)
                {
                    if (stopwatch.ElapsedMilliseconds >= maxMs)
                    {
                        truncated = true;
                        break;
                    }
                    AutomationElement node = pending.Dequeue();
                    visited++;
                    if (visited > maxNodes)
                    {
                        truncated = true;
                        break;
                    }

                    // Queue siblings first so BFS visits every top-level pane
                    // (including Chrome/Edge web Document content) before deep
                    // toolbar subtrees.
                    AutomationElement? sibling = SafeNextSibling(walker, node, cache);
                    if (sibling is not null) pending.Enqueue(sibling);

                    string programmatic = string.Empty;
                    string role = string.Empty;
                    string label;
                    System.Windows.Rect rect;
                    bool offscreen;
                    bool enabled;
                    try
                    {
                        programmatic = node.Cached.ControlType?.ProgrammaticName ?? string.Empty;
                        role = programmatic.StartsWith("ControlType.", StringComparison.Ordinal)
                            ? programmatic["ControlType.".Length..]
                            : string.Empty;
                        offscreen = node.Cached.IsOffscreen;
                        rect = node.Cached.BoundingRectangle;
                        enabled = node.Cached.IsEnabled;
                        label = CollapseWhitespace(node.Cached.Name);
                    }
                    catch (ElementNotAvailableException)
                    {
                        continue;
                    }
                    catch (COMException)
                    {
                        continue;
                    }

                    bool isContainer = ContainerRoles.Contains(role);
                    // Skip children of offscreen or collapsed non-container nodes.
                    if (!offscreen && (isContainer || (!rect.IsEmpty && rect.Width >= 2 && rect.Height >= 2)))
                    {
                        AutomationElement? child = SafeFirstChild(walker, node, cache);
                        if (child is not null) pending.Enqueue(child);
                    }

                    if (role.Length == 0 || !ActionableRoles.Contains(role)) continue;
                    // Document nodes serve as containers; skip emitting giant
                    // full-page Document boxes as clickable targets unless named.
                    if (role == "Document" && rect.Width > screenWidth * 0.85 && rect.Height > screenHeight * 0.7)
                        continue;
                    if (offscreen || !enabled) continue;
                    if (label.Length == 0 || rect.IsEmpty) continue;
                    if (label.Length > 80) label = label[..80];
                    if (rect.Width < 4 || rect.Height < 4) continue;

                    double nx = Math.Clamp(rect.Left * 1000.0 / screenWidth, 0.0, 1000.0);
                    double ny = Math.Clamp(rect.Top * 1000.0 / screenHeight, 0.0, 1000.0);
                    double nr = Math.Clamp(rect.Right * 1000.0 / screenWidth, 0.0, 1000.0);
                    double nb = Math.Clamp(rect.Bottom * 1000.0 / screenHeight, 0.0, 1000.0);
                    double nw = nr - nx;
                    double nh = nb - ny;
                    if (nw < 2 || nh < 2) continue;

                    string key = string.Create(
                        System.Globalization.CultureInfo.InvariantCulture,
                        $"{label}|{Math.Round(nx)}|{Math.Round(ny)}|{Math.Round(nw)}|{Math.Round(nh)}");
                    if (!seen.Add(key)) continue;
                    if (targets.Count >= maxTargets)
                    {
                        truncated = true;
                        break;
                    }
                    targets.Add(new
                    {
                        label,
                        role,
                        x = Math.Round(nx, 1),
                        y = Math.Round(ny, 1),
                        width = Math.Round(nw, 1),
                        height = Math.Round(nh, 1),
                    });
                }
            }
            catch (Exception ex) when (ex is not HelperException)
            {
                throw new HelperException("uia_failed", $"UI Automation scan failed: {ex.Message}");
            }

            // Also scan the Windows Taskbar (Start/Search/pinned apps/tray) when
            // the foreground window is not fullscreen and budget remains.
            if (!truncated && targets.Count < maxTargets && stopwatch.ElapsedMilliseconds < maxMs - 30)
            {
                bool fgFullscreen = GetWindowRect(foreground, out RECT fgRect) &&
                    fgRect.left <= 0 && fgRect.top <= 0 && fgRect.right >= screenWidth && fgRect.bottom >= screenHeight;
                if (!fgFullscreen)
                {
                    IntPtr tray = FindWindowW("Shell_TrayWnd", null);
                    if (tray != IntPtr.Zero && tray != foreground)
                    {
                        try
                        {
                            AutomationElement trayRoot = AutomationElement.FromHandle(tray);
                            CacheRequest tCache = new();
                            tCache.Add(AutomationElement.NameProperty);
                            tCache.Add(AutomationElement.ControlTypeProperty);
                            tCache.Add(AutomationElement.BoundingRectangleProperty);
                            tCache.Add(AutomationElement.IsOffscreenProperty);
                            tCache.Add(AutomationElement.IsEnabledProperty);
                            TreeWalker tWalker = TreeWalker.ControlViewWalker;
                            Queue<AutomationElement> tQueue = new();
                            AutomationElement? tFirst = SafeFirstChild(tWalker, trayRoot, tCache);
                            if (tFirst is not null) tQueue.Enqueue(tFirst);
                            int tVisited = 0;
                            while (tQueue.Count > 0 && tVisited < 180 && targets.Count < maxTargets && stopwatch.ElapsedMilliseconds < maxMs)
                            {
                                AutomationElement tn = tQueue.Dequeue();
                                tVisited++;
                                AutomationElement? tSib = SafeNextSibling(tWalker, tn, tCache);
                                if (tSib is not null) tQueue.Enqueue(tSib);
                                try
                                {
                                    string prog = tn.Cached.ControlType?.ProgrammaticName ?? string.Empty;
                                    string role = prog.StartsWith("ControlType.", StringComparison.Ordinal) ? prog["ControlType.".Length..] : string.Empty;
                                    bool off = tn.Cached.IsOffscreen;
                                    var tr = tn.Cached.BoundingRectangle;
                                    bool en = tn.Cached.IsEnabled;
                                    string lbl = CollapseWhitespace(tn.Cached.Name);
                                    if (!off && (ContainerRoles.Contains(role) || (!tr.IsEmpty && tr.Width >= 2 && tr.Height >= 2)))
                                    {
                                        AutomationElement? tc = SafeFirstChild(tWalker, tn, tCache);
                                        if (tc is not null) tQueue.Enqueue(tc);
                                    }
                                    if (!ActionableRoles.Contains(role) || role == "Document" || off || !en || lbl.Length == 0 || tr.IsEmpty || tr.Width < 4 || tr.Height < 4) continue;
                                    if (lbl.Length > 80) lbl = lbl[..80];
                                    double nx = Math.Clamp(tr.Left * 1000.0 / screenWidth, 0.0, 1000.0);
                                    double ny = Math.Clamp(tr.Top * 1000.0 / screenHeight, 0.0, 1000.0);
                                    double nw = Math.Clamp(tr.Right * 1000.0 / screenWidth, 0.0, 1000.0) - nx;
                                    double nh = Math.Clamp(tr.Bottom * 1000.0 / screenHeight, 0.0, 1000.0) - ny;
                                    if (nw < 2 || nh < 2) continue;
                                    string key = string.Create(System.Globalization.CultureInfo.InvariantCulture, $"{lbl}|{Math.Round(nx)}|{Math.Round(ny)}|{Math.Round(nw)}|{Math.Round(nh)}");
                                    if (!seen.Add(key)) continue;
                                    targets.Add(new { label = lbl, role, x = Math.Round(nx, 1), y = Math.Round(ny, 1), width = Math.Round(nw, 1), height = Math.Round(nh, 1) });
                                }
                                catch { }
                            }
                        }
                        catch { /* Best effort taskbar scan */ }
                    }
                }
            }

            return new
            {
                targets,
                activeWindow,
                truncated,
                elapsedMs = Math.Round(stopwatch.Elapsed.TotalMilliseconds, 2),
            };
        }
    }

    // ---------- JSON helpers ----------

    private static string RequiredString(JsonElement obj, string name, bool allowEmpty = false)
    {
        if (!obj.TryGetProperty(name, out JsonElement el) || el.ValueKind != JsonValueKind.String)
            throw new HelperException("invalid_action", $"{name} must be a string.");
        string value = el.GetString() ?? string.Empty;
        if (!allowEmpty && value.Length == 0)
            throw new HelperException("invalid_action", $"{name} must not be empty.");
        return value;
    }

    private static double OptionalNumber(JsonElement obj, string name, double fallback)
    {
        if (!obj.TryGetProperty(name, out JsonElement el)) return fallback;
        if (el.ValueKind != JsonValueKind.Number || !el.TryGetDouble(out double value) || double.IsNaN(value) || double.IsInfinity(value))
            throw new HelperException("invalid_action", $"{name} must be a finite number.");
        return value;
    }

    private static int RequiredInt(JsonElement obj, string name, int min, int max)
    {
        if (!obj.TryGetProperty(name, out JsonElement el) || el.ValueKind != JsonValueKind.Number || !el.TryGetInt32(out int value))
            throw new HelperException("invalid_action", $"{name} must be an integer.");
        if (value < min || value > max)
            throw new HelperException("invalid_action", $"{name} must be between {min} and {max}.");
        return value;
    }

    private static int Normalized(JsonElement obj, string name) => RequiredInt(obj, name, 0, 1000);

    private readonly record struct Point(int X, int Y);

    private static Point RequiredPoint(JsonElement obj, string name)
    {
        if (!obj.TryGetProperty(name, out JsonElement el) || el.ValueKind != JsonValueKind.Object)
            throw new HelperException("invalid_action", $"{name} must be an object with x and y.");
        return new Point(RequiredInt(el, "x", 0, 1000), RequiredInt(el, "y", 0, 1000));
    }

    // ---------- DPI / P/Invoke ----------

    private static void TryEnableDpiAwareness()
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { /* older Windows */ }
    }

    private const int SM_CXSCREEN = 0;
    private const int SM_CYSCREEN = 1;
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;
    private const int VK_LBUTTON = 0x01;
    private const int VK_RBUTTON = 0x02;
    private const int VK_MBUTTON = 0x04;
    private const int VK_XBUTTON1 = 0x05;
    private const int VK_XBUTTON2 = 0x06;
    private const int SW_HIDE = 0;
    private const int SW_SHOW = 5;
    private const int SW_MINIMIZE = 6;
    private const int SW_MAXIMIZE = 3;
    private const int SW_RESTORE = 9;
    private const int WM_CLOSE = 0x0010;
    private const int GWL_EXSTYLE = -20;
    private const long WS_EX_TOOLWINDOW = 0x00000080L;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint GA_ROOT = 2;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_NOZORDER = 0x0004;
    private const uint SWP_NOACTIVATE = 0x0010;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_XDOWN = 0x0080;
    private const uint MOUSEEVENTF_XUP = 0x0100;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x1000;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    private const uint XBUTTON1 = 0x0001;
    private const uint XBUTTON2 = 0x0002;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const uint SRCCOPY = 0x00CC0020;
    private const uint CAPTUREBLT = 0x40000000;
    private const int HALFTONE = 4;

    [StructLayout(LayoutKind.Sequential)]
    private struct MSLLHOOKSTRUCT
    {
        public POINT pt;
        public uint mouseData;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public UIntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public POINT pt;
        public uint lPrivate;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER
    {
        public uint biSize;
        public int biWidth;
        public int biHeight;
        public ushort biPlanes;
        public ushort biBitCount;
        public uint biCompression;
        public uint biSizeImage;
        public int biXPelsPerMeter;
        public int biYPelsPerMeter;
        public uint biClrUsed;
        public uint biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFO
    {
        public BITMAPINFOHEADER bmiHeader;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 3)]
        public uint[] bmiColors;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int left;
        public int top;
        public int right;
        public int bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ICONINFO
    {
        [MarshalAs(UnmanagedType.Bool)]
        public bool fIcon;
        public int xHotspot;
        public int yHotspot;
        public IntPtr hbmMask;
        public IntPtr hbmColor;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct GUITHREADINFO
    {
        public uint cbSize;
        public uint flags;
        public IntPtr hwndActive;
        public IntPtr hwndFocus;
        public IntPtr hwndCapture;
        public IntPtr hwndMenuOwner;
        public IntPtr hwndMoveSize;
        public IntPtr hwndCaret;
        public RECT rcCaret;
    }

    [ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomation
    {
        [PreserveSig] int CompareElements(IntPtr first, IntPtr second, out int areSame);
        [PreserveSig] int CompareRuntimeIds(IntPtr first, IntPtr second, out int areSame);
        [PreserveSig] int GetRootElement(out IUIAutomationElement? root);
        [PreserveSig] int ElementFromHandle(IntPtr hwnd, out IUIAutomationElement? element);
        [PreserveSig] int ElementFromPoint(POINT pt, out IUIAutomationElement? element);
        [PreserveSig] int GetFocusedElement(out IUIAutomationElement? element);
    }

    [ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationElement
    {
        [PreserveSig] int SetFocus();
        [PreserveSig] int GetRuntimeId(out IntPtr runtimeId);
        [PreserveSig] int FindFirst(int scope, IntPtr condition, out IUIAutomationElement? found);
        [PreserveSig] int FindAll(int scope, IntPtr condition, out IntPtr found);
        [PreserveSig] int FindFirstBuildCache(int scope, IntPtr condition, IntPtr cacheRequest, out IUIAutomationElement? found);
        [PreserveSig] int FindAllBuildCache(int scope, IntPtr condition, IntPtr cacheRequest, out IntPtr found);
        [PreserveSig] int BuildUpdatedCache(IntPtr cacheRequest, out IUIAutomationElement? updated);
        [PreserveSig] int GetCurrentPropertyValue(int propertyId, [MarshalAs(UnmanagedType.Struct)] out object? retVal);
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetSystemCursor(IntPtr hcur, uint id);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr CreateIconIndirect(ref ICONINFO piconinfo);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern IntPtr CreateBitmap(int nWidth, int nHeight, uint nPlanes, uint nBitCount, byte[] lpBits);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SystemParametersInfoW(uint uiAction, uint uiParam, IntPtr pvParam, uint fWinIni);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookExW(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookExW(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll")]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);

    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern int GetMessageW(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessageW(ref MSG lpMsg);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandleW(string? lpModuleName);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern short VkKeyScanW(char ch);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    private static extern IntPtr SetFocus(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    private static extern uint MapVirtualKeyW(uint uCode, uint uMapType);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtrW(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool OpenClipboard(IntPtr hWndNewOwner);

    [DllImport("user32.dll")]
    private static extern bool CloseClipboard();

    [DllImport("user32.dll")]
    private static extern bool EmptyClipboard();

    [DllImport("user32.dll")]
    private static extern bool IsClipboardFormatAvailable(uint format);

    [DllImport("user32.dll")]
    private static extern IntPtr GetClipboardData(uint uFormat);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll")]
    private static extern bool GlobalUnlock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern UIntPtr GlobalSize(IntPtr hMem);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GlobalFree(IntPtr hMem);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetConsoleWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

    [DllImport("user32.dll")]
    private static extern int GetWindowLongW(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateCompatibleDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int width, int height);

    [DllImport("gdi32.dll")]
    private static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr obj);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern bool BitBlt(IntPtr hdcDest, int x, int y, int w, int h, IntPtr hdcSrc, int xSrc, int ySrc, uint rop);

    [DllImport("gdi32.dll")]
    private static extern bool StretchBlt(IntPtr hdcDest, int xDest, int yDest, int wDest, int hDest, IntPtr hdcSrc, int xSrc, int ySrc, int wSrc, int hSrc, uint rop);

    [DllImport("gdi32.dll")]
    private static extern int SetStretchBltMode(IntPtr hdc, int mode);

    [DllImport("gdi32.dll")]
    private static extern bool SetBrushOrgEx(IntPtr hdc, int x, int y, IntPtr lppt);

    [DllImport("gdi32.dll")]
    private static extern int GetDIBits(IntPtr hdc, IntPtr hbm, uint start, uint cLines, byte[] lpvBits, ref BITMAPINFO lpbmi, uint usage);

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SHFILEOPSTRUCT
    {
        public IntPtr hwnd;
        public uint wFunc;
        public string pFrom;
        public string? pTo;
        public ushort fFlags;
        public bool fAnyOperationsAborted;
        public IntPtr hNameMappings;
        public string? lpszProgressTitle;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORYSTATUSEX
    {
        public uint dwLength;
        public uint dwMemoryLoad;
        public ulong ullTotalPhys;
        public ulong ullAvailPhys;
        public ulong ullTotalPageFile;
        public ulong ullAvailPageFile;
        public ulong ullTotalVirtual;
        public ulong ullAvailVirtual;
        public ulong ullAvailExtendedVirtual;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SYSTEM_POWER_STATUS
    {
        public byte ACLineStatus;
        public byte BatteryFlag;
        public byte BatteryLifePercent;
        public byte SystemStatusFlag;
        public int BatteryLifeTime;
        public int BatteryFullLifeTime;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindowW(string? lpClassName, string? lpWindowName);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    private static extern bool IsZoomed(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

    [DllImport("user32.dll")]
    private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHFileOperationW(ref SHFILEOPSTRUCT FileOp);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX lpBuffer);

    [DllImport("kernel32.dll")]
    private static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS lpSystemPowerStatus);
}
