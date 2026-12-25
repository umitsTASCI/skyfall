using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows.Automation;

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
    private const string Version = "0.4.0";
    private const int WH_KEYBOARD_LL = 13;
    private const int WM_KEYDOWN = 0x0100;
    private const int WM_SYSKEYDOWN = 0x0104;
    private const int VK_ESCAPE = 0x1B;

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
    private static bool _dryRun;
    private static bool _jpegCodecMissing;
    private static bool _noDxgi;
    private static DxgiCapture? _dxgi;
    private static long _dxgiNextRetryMs;
    private static readonly object CaptureGate = new();
    private static readonly object CursorLock = new();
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

        TryEnableDpiAwareness();
        if (!noHook) StartKeyboardHook();
        if (!_dryRun)
        {
            // A previous helper may have been killed before restoring the
            // system cursor; reload the user's cursor scheme on every real
            // startup so a hidden cursor can never outlive the helper.
            try { SystemParametersInfoW(SPI_SETCURSORS, 0, IntPtr.Zero, 0); } catch { }
            AppDomain.CurrentDomain.ProcessExit += (_, _) => RestoreSystemCursorsOnExit();
            AppDomain.CurrentDomain.UnhandledException += (_, _) => RestoreSystemCursorsOnExit();
            Console.CancelKeyPress += (_, _) => RestoreSystemCursorsOnExit();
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
        // system cursors back before the process exits.
        RestoreSystemCursorsOnExit();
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
                    armed = IsArmed(),
                };
            case "arm":
                SetArmed(true);
                return new { armed = true };
            case "status":
                return new { armed = IsArmed(), hookActive = Volatile.Read(ref _hookActive), dryRun = _dryRun };
            case "input":
                return await Task.Run(() => PerformInput(payload));
            case "pointer_state":
                return PointerState();
            case "pointer_move_px":
                return await Task.Run(() => PointerMovePx(payload));
            case "pointer_button":
                return await Task.Run(() => PointerButton(payload));
            case "pointer_pressing":
                return PointerPressing();
            case "pointer_release_all":
                return await Task.Run(() => PointerReleaseAll());
            case "pointer_wheel":
                return await Task.Run(() => PointerWheel(payload));
            case "cursor_hide":
                return await Task.Run(() => CursorHide());
            case "cursor_restore":
                return await Task.Run(() => CursorRestore());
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
            case "capture_image":
                return CaptureImagePayload(payload);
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
                while (GetMessageW(out MSG msg, IntPtr.Zero, 0, 0) > 0)
                {
                    TranslateMessage(ref msg);
                    DispatchMessageW(ref msg);
                }
            }
            catch
            {
                Volatile.Write(ref _hookActive, false);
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
                            _ = Task.Run(() => WriteEvent("kill_switch"));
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
        return new { left, right, middle, any = left || right || middle };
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
            dryRun = _dryRun,
        };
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
        if (!_dryRun)
        {
            if (!SetCursorPos(cx, cy))
                throw new HelperException("pointer_move_failed", $"SetCursorPos failed (error {Marshal.GetLastWin32Error()}).");
        }
        POINT actual = new();
        if (!GetCursorPos(out actual))
            throw new HelperException("pointer_state_failed", $"GetCursorPos failed (error {Marshal.GetLastWin32Error()}).");
        return new { moved = true, x = actual.X, y = actual.Y, requestedX = cx, requestedY = cy, dryRun = _dryRun };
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
        if (button != "left" && button != "right" && button != "middle")
            throw new HelperException("invalid_action", "button must be left, right or middle.");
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
            Emit(MouseButton(PointerButtonFlag(button, true)), MouseButton(PointerButtonFlag(button, false)));
        else
            Emit(MouseButton(PointerButtonFlag(button, op == "down")));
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
        int amount = (int)Math.Clamp(OptionalNumber(payload, "amount", 3), 1, 10000);
        INPUT wheel = direction switch
        {
            "up" => MouseWheel(Math.Abs(120 * amount)),
            "down" => MouseWheel(-Math.Abs(120 * amount)),
            "right" => MouseWheel(Math.Abs(120 * amount), horizontal: true),
            "left" => MouseWheel(-Math.Abs(120 * amount), horizontal: true),
            _ => throw new HelperException("invalid_action", "direction must be up, down, left or right."),
        };
        Emit(wheel);
        return new { performed = true, direction, amount, dryRun = _dryRun };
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
                    Thread.Sleep(40);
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
                int amount = (int)Math.Clamp(OptionalNumber(action, "amount", 3), 1, 10000);
                if (action.TryGetProperty("at", out JsonElement at) && at.ValueKind == JsonValueKind.Object)
                {
                    Emit(MouseAbsMove(RequiredInt(at, "x", 0, 1000), RequiredInt(at, "y", 0, 1000)));
                }
                INPUT wheel = direction switch
                {
                    "up" => MouseWheel(Math.Abs(120 * amount)),
                    "down" => MouseWheel(-Math.Abs(120 * amount)),
                    "right" => MouseWheel(Math.Abs(120 * amount), horizontal: true),
                    "left" => MouseWheel(-Math.Abs(120 * amount), horizontal: true),
                    _ => throw new HelperException("invalid_action", "direction must be up, down, left or right."),
                };
                Emit(wheel);
                return new { performed = true, dryRun = _dryRun };
            }
            case "type":
            {
                string text = RequiredString(action, "text", allowEmpty: false);
                if (text.Length > 100000)
                    throw new HelperException("text_too_long", "Text exceeds 100000 characters.");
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
                return new { performed = true, dryRun = _dryRun };
            }
            case "press":
            {
                string key = RequiredString(action, "key");
                ushort vk = ResolveKey(key);
                Emit(KeyInput(vk, down: true), KeyInput(vk, down: false));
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
                Emit(BuildHotkeyInputs(keys));
                return new { performed = true, dryRun = _dryRun };
            }
            default:
                throw new HelperException("invalid_action", $"Unsupported input action: {kind}");
        }
    }

    private static INPUT[] BuildHotkeyInputs(List<string> keys)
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
        if (mainIndex < 0)
        {
            // All keys are modifiers: hold them all briefly, release in reverse.
            INPUT[] modOnly = new INPUT[vks.Count * 2];
            for (int i = 0; i < vks.Count; i++) modOnly[i] = KeyInput(vks[i], true);
            for (int i = 0; i < vks.Count; i++) modOnly[vks.Count + i] = KeyInput(vks[vks.Count - 1 - i], false);
            return modOnly;
        }
        for (int i = 0; i < vks.Count; i++)
        {
            if (i != mainIndex && !ModifierKeys.Contains(vks[i]))
                throw new HelperException("invalid_action", "hotkey allows only one non-modifier key.");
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
            u = new INPUTUNION { mi = new MOUSEINPUT { dx = ax, dy = ay, dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE } },
        };
    }

    private static INPUT MouseButton(uint flag)
    {
        return new INPUT { type = INPUT_MOUSE, u = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = flag } } };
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
                },
            },
        };
    }

    private static INPUT KeyInput(ushort vk, bool down)
    {
        return new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new INPUTUNION
            {
                ki = new KEYBDINPUT { wVk = vk, dwFlags = down ? 0u : KEYEVENTF_KEYUP },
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

    private static object CaptureImagePayload(JsonElement payload)
    {
        double scale = Math.Clamp(OptionalNumber(payload, "scale", 0.5), 0.05, 1.0);
        int quality = (int)Math.Clamp(OptionalNumber(payload, "quality", 70), 20, 95);
        byte[] data;
        int width;
        int height;
        bool fresh;
        string backend;
        lock (CaptureGate)
        {
            data = CaptureFrame(scale, out width, out height, out fresh, out backend);
        }
        if (width <= 0 || height <= 0 || data.Length < width * height * 4)
            throw new HelperException("capture_failed", "Captured frame is smaller than expected.");
        if (_jpegCodecMissing)
            throw new HelperException("encode_failed", "No JPEG encoder available.");
        try
        {
            using Bitmap bitmap = new(width, height, PixelFormat.Format32bppArgb);
            BitmapData locked = bitmap.LockBits(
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
                bitmap.UnlockBits(locked);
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
            bitmap.Save(stream, codec, parameters);
            return new
            {
                mimeType = "image/jpeg",
                dataBase64 = Convert.ToBase64String(stream.ToArray()),
                width,
                height,
                backend,
                fresh,
            };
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

    private static byte[] CaptureFrame(double scale, out int width, out int height, out bool fresh, out string backend)
    {
        EnsureDxgi();
        if (_dxgi is not null)
        {
            try
            {
                byte[]? frame = _dxgi.CaptureFrame(scale, _dxgi.HasFrame ? 0 : 100, out fresh);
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

    private static object FocusWindow(JsonElement payload)
    {
        (IntPtr target, string title) = ResolveWindowTarget(payload, "focus_window");
        if (_dryRun)
            return new { focused = false, dryRun = true, handle = WindowHandleHex(target), title };
        ShowWindow(target, SW_RESTORE);
        bool focused = SetForegroundWindow(target);
        if (!focused) BringWindowToTop(target);
        return new { focused, handle = WindowHandleHex(target), title };
    }

    private static object WindowControl(JsonElement payload)
    {
        string op = RequiredString(payload, "op").Trim().ToLowerInvariant();
        if (op is not ("minimize" or "maximize" or "restore" or "close" or "focus"))
            throw new HelperException("invalid_action", "window op must be minimize, maximize, restore, close or focus.");
        (IntPtr target, string title) = ResolveWindowTarget(payload, "window");
        if (_dryRun)
            return new { performed = false, dryRun = true, op, handle = WindowHandleHex(target), title };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before controlling windows.");
        bool performed;
        switch (op)
        {
            case "minimize":
                performed = ShowWindow(target, SW_MINIMIZE);
                break;
            case "maximize":
                performed = ShowWindow(target, SW_MAXIMIZE);
                break;
            case "restore":
                performed = ShowWindow(target, SW_RESTORE);
                break;
            case "close":
                performed = PostMessageW(target, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                break;
            default:
                ShowWindow(target, SW_RESTORE);
                performed = SetForegroundWindow(target);
                if (!performed) BringWindowToTop(target);
                break;
        }
        return new { performed = true, requested = performed, dryRun = false, op, handle = WindowHandleHex(target), title };
    }

    private static object ListWindows()
    {
        IntPtr foreground = GetForegroundWindow();
        string activeTitle = foreground != IntPtr.Zero ? ForegroundTitle(foreground) : string.Empty;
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
            windows.Add(new { id = WindowHandleHex(hWnd), title, active = hWnd == foreground });
            return true;
        }, IntPtr.Zero);
        return new { windows, activeWindow = activeTitle, count = windows.Count };
    }

    private static object OpenTarget(JsonElement payload)
    {
        string target = RequiredString(payload, "target").Trim();
        if (target.Length == 0 || target.Length > 2048 || target.Any(c => char.IsControl(c)))
            throw new HelperException("invalid_action", "open target is invalid.");
        if (_dryRun) return new { opened = false, dryRun = true };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before opening targets.");
        Process? process = Process.Start(new ProcessStartInfo
        {
            FileName = target,
            UseShellExecute = true,
        });
        return new { opened = process != null, pid = process?.Id };
    }

    private static object LaunchApp(JsonElement payload)
    {
        string name = RequiredString(payload, "name").Trim();
        if (name.Length == 0 || name.Any(char.IsControl))
            throw new HelperException("invalid_action", "launch_app name is invalid.");
        if (_dryRun) return new { launched = false, dryRun = true };
        if (!IsArmed())
            throw new HelperException("kill_switch_active", "Kill switch is active. Send arm before launching apps.");
        Process? process = Process.Start(new ProcessStartInfo
        {
            FileName = name,
            UseShellExecute = true,
        });
        return new { launched = process != null, pid = process?.Id };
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

    private static AutomationElement? FindUiaElementWithPatterns(
        JsonElement payload,
        string[] patternNames,
        out string patternName)
    {
        patternName = string.Empty;
        (int px, int py) = PixelFromNormalized(payload);
        AutomationElement? current;
        try
        {
            current = AutomationElement.FromPoint(new System.Windows.Point(px, py));
        }
        catch (Exception ex) when (ex is ElementNotAvailableException or COMException or ArgumentException)
        {
            return null;
        }
        TreeWalker walker = TreeWalker.ControlViewWalker;
        for (int depth = 0; depth <= UiaMaxAncestors && current is not null; depth++)
        {
            foreach (string name in patternNames)
            {
                try
                {
                    if (name == "invoke" && current.TryGetCurrentPattern(InvokePattern.Pattern, out _))
                    {
                        patternName = name;
                        return current;
                    }
                    if (name == "toggle" && current.TryGetCurrentPattern(TogglePattern.Pattern, out _))
                    {
                        patternName = name;
                        return current;
                    }
                    if (name == "select" && current.TryGetCurrentPattern(SelectionItemPattern.Pattern, out _))
                    {
                        patternName = name;
                        return current;
                    }
                    if (name == "value" && current.TryGetCurrentPattern(ValuePattern.Pattern, out _))
                    {
                        patternName = name;
                        return current;
                    }
                }
                catch (Exception ex) when (ex is ElementNotAvailableException or COMException or InvalidOperationException)
                {
                    // Try the next pattern or ancestor.
                }
            }
            try
            {
                current = walker.GetParent(current);
            }
            catch
            {
                current = null;
            }
        }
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

    // ---------- Read-only UI Automation target scan ----------

    private static readonly object UiaScanGate = new();
    private static readonly HashSet<string> ActionableRoles = new(StringComparer.Ordinal)
    {
        "Button", "Hyperlink", "Edit", "ComboBox", "CheckBox", "RadioButton",
        "MenuItem", "TabItem", "ListItem", "TreeItem", "Slider", "Spinner",
        "SplitButton", "DataItem",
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
            hasPayload ? OptionalNumber(payload, "maxTargets", 64) : 64, 1, 128);
        int maxNodes = (int)Math.Clamp(
            hasPayload ? OptionalNumber(payload, "maxNodes", 350) : 350, 1, 1500);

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
                Stack<AutomationElement> pending = new();
                AutomationElement? first = SafeFirstChild(walker, root, cache);
                if (first is not null) pending.Push(first);

                while (pending.Count > 0)
                {
                    AutomationElement node = pending.Pop();
                    visited++;
                    if (visited > maxNodes)
                    {
                        truncated = true;
                        break;
                    }

                    AutomationElement? sibling = SafeNextSibling(walker, node, cache);
                    AutomationElement? child = SafeFirstChild(walker, node, cache);
                    if (sibling is not null) pending.Push(sibling);
                    if (child is not null) pending.Push(child);

                    string programmatic = string.Empty;
                    string role = string.Empty;
                    string label;
                    System.Windows.Rect rect;
                    bool offscreen;
                    bool enabled;
                    try
                    {
                        programmatic = node.Cached.ControlType?.ProgrammaticName ?? string.Empty;
                        if (!programmatic.StartsWith("ControlType.", StringComparison.Ordinal))
                            continue;
                        role = programmatic["ControlType.".Length..];
                        if (!ActionableRoles.Contains(role)) continue;
                        offscreen = node.Cached.IsOffscreen;
                        if (offscreen) continue;
                        enabled = node.Cached.IsEnabled;
                        if (!enabled) continue;
                        rect = node.Cached.BoundingRectangle;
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
    private const int SW_MINIMIZE = 6;
    private const int SW_MAXIMIZE = 3;
    private const int SW_RESTORE = 9;
    private const int WM_CLOSE = 0x0010;
    private const int GWL_EXSTYLE = -20;
    private const long WS_EX_TOOLWINDOW = 0x00000080L;
    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x1000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const uint SRCCOPY = 0x00CC0020;
    private const uint CAPTUREBLT = 0x40000000;
    private const int HALFTONE = 4;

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
}
