using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace Skyfall.Helper;

// Windows Core Audio bridge used for "smart ducking": while Skyfall speaks, or
// while Skyfall is listening to the user over loud media, the default render
// endpoint volume is lowered with a short smooth fade and restored exactly
// afterwards. Nothing is recorded: only the endpoint volume scalar and the
// render peak meter are read.
internal static class SystemAudio
{
    private const int ClsCtxAll = 23;
    private const int EDataFlowRender = 0;
    private const int ERoleMultimedia = 1;
    private const float UserChangeTolerance = 0.035f;
    private const int FadeStepMs = 28;

    private static readonly object Gate = new();
    private static bool _ducked;
    private static bool _fading;
    private static float _savedVolume = 1f;
    private static float _duckTarget;
    private static float _fadeFrom;
    private static int _generation;

    private static readonly Guid ClsidMmDeviceEnumerator = new("BCDE0395-E52F-467C-8E3D-C4579291692E");
    private static readonly Guid IidAudioEndpointVolume = new("5CDF2C82-841E-4546-9722-0CF74078229A");
    private static readonly Guid IidAudioMeterInformation = new("C02216F6-8C67-4B5B-9D00-D008E73E0064");

    [ComImport]
    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
        [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
        [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
        [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
    }

    [ComImport]
    [Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
        [PreserveSig] int OpenPropertyStore(int access, out IntPtr store);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetState(out int state);
    }

    [ComImport]
    [Guid("5CDF2C82-841E-4546-9722-0CF74078229A")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioEndpointVolume
    {
        [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
        [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
        [PreserveSig] int GetChannelCount(out int count);
        [PreserveSig] int SetMasterVolumeLevel(float levelDb, ref Guid context);
        [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid context);
        [PreserveSig] int GetMasterVolumeLevel(out float levelDb);
        [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
        [PreserveSig] int SetChannelVolumeLevel(uint channel, float levelDb, ref Guid context);
        [PreserveSig] int SetChannelVolumeLevelScalar(uint channel, float level, ref Guid context);
        [PreserveSig] int GetChannelVolumeLevel(uint channel, out float levelDb);
        [PreserveSig] int GetChannelVolumeLevelScalar(uint channel, out float level);
        [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid context);
        [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
        [PreserveSig] int GetVolumeStepInfo(out uint step, out uint stepCount);
        [PreserveSig] int VolumeStepUp(ref Guid context);
        [PreserveSig] int VolumeStepDown(ref Guid context);
        [PreserveSig] int QueryHardwareSupport(out uint mask);
        [PreserveSig] int GetVolumeRange(out float min, out float max, out float inc);
    }

    [ComImport]
    [Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioMeterInformation
    {
        [PreserveSig] int GetPeakValue(out float peak);
        [PreserveSig] int GetMeteringChannelCount(out int count);
        [PreserveSig] int GetChannelsPeakValues(int count, [Out] float[] peaks);
        [PreserveSig] int QueryHardwareSupport(out int mask);
    }

    private sealed class Endpoint : IDisposable
    {
        public IAudioEndpointVolume? Volume;
        public IAudioMeterInformation? Meter;
        public IMMDevice? Device;
        public IMMDeviceEnumerator? Enumerator;

        public void Dispose()
        {
            Release(Meter);
            Release(Volume);
            Release(Device);
            Release(Enumerator);
            Meter = null;
            Volume = null;
            Device = null;
            Enumerator = null;
        }

        private static void Release(object? value)
        {
            if (value is null) return;
            try
            {
                if (Marshal.IsComObject(value)) Marshal.ReleaseComObject(value);
            }
            catch
            {
                // Teardown is best effort.
            }
        }
    }

    private static Endpoint? OpenEndpoint()
    {
        try
        {
            Type? coclass = Type.GetTypeFromCLSID(ClsidMmDeviceEnumerator);
            if (coclass is null) return null;
            IMMDeviceEnumerator? enumerator = Activator.CreateInstance(coclass) as IMMDeviceEnumerator;
            if (enumerator is null) return null;
            IMMDevice? device = null;
            try
            {
                int hr = enumerator.GetDefaultAudioEndpoint(EDataFlowRender, ERoleMultimedia, out device);
                if (hr != 0 || device is null)
                {
                    ReleaseCom(enumerator);
                    return null;
                }
                object? volumeObj = null;
                Guid iidVolume = IidAudioEndpointVolume;
                if (device.Activate(ref iidVolume, ClsCtxAll, IntPtr.Zero, out volumeObj) != 0 || volumeObj is null)
                {
                    ReleaseCom(device);
                    ReleaseCom(enumerator);
                    return null;
                }
                IAudioEndpointVolume? volume = volumeObj as IAudioEndpointVolume;
                if (volume is null)
                {
                    ReleaseCom(volumeObj);
                    ReleaseCom(device);
                    ReleaseCom(enumerator);
                    return null;
                }
                object? meterObj = null;
                Guid iidMeter = IidAudioMeterInformation;
                if (device.Activate(ref iidMeter, ClsCtxAll, IntPtr.Zero, out meterObj) != 0)
                {
                    meterObj = null;
                }
                return new Endpoint
                {
                    Volume = volume,
                    Meter = meterObj as IAudioMeterInformation,
                    Device = device,
                    Enumerator = enumerator,
                };
            }
            catch
            {
                if (device is not null) ReleaseCom(device);
                ReleaseCom(enumerator);
                return null;
            }
        }
        catch
        {
            return null;
        }
    }

    private static void ReleaseCom(object? value)
    {
        if (value is null) return;
        try
        {
            if (Marshal.IsComObject(value)) Marshal.ReleaseComObject(value);
        }
        catch
        {
            // Ignore teardown races.
        }
    }

    private static bool TryReadState(out float volume, out bool muted, out float peak)
    {
        volume = 0f;
        muted = false;
        peak = 0f;
        using Endpoint? endpoint = OpenEndpoint();
        if (endpoint?.Volume is null) return false;
        if (endpoint.Volume.GetMasterVolumeLevelScalar(out volume) != 0) return false;
        if (endpoint.Volume.GetMute(out muted) != 0) muted = false;
        if (endpoint.Meter is not null && endpoint.Meter.GetPeakValue(out float rawPeak) == 0)
        {
            peak = Math.Clamp(rawPeak, 0f, 1f);
        }
        volume = Math.Clamp(volume, 0f, 1f);
        return true;
    }

    private static bool ApplyVolume(float value)
    {
        using Endpoint? endpoint = OpenEndpoint();
        if (endpoint?.Volume is null) return false;
        Guid context = Guid.Empty;
        return endpoint.Volume.SetMasterVolumeLevelScalar(Math.Clamp(value, 0f, 1f), ref context) == 0;
    }

    private static double Round(float value) => Math.Round(value, 4);

    public static object Status(bool dryRun)
    {
        if (dryRun) return new { available = false, volume = 0.0, muted = false, ducked = false, peak = 0.0, dryRun = true };
        lock (Gate)
        {
            bool available = TryReadState(out float volume, out bool muted, out float peak);
            return new
            {
                available,
                volume = Round(volume),
                muted,
                ducked = _ducked,
                peak = Round(peak),
                dryRun = false,
            };
        }
    }

    public static object Control(string op, double? level, double? delta, bool dryRun)
    {
        string action = (op ?? "get").Trim().ToLowerInvariant();
        if (dryRun)
        {
            return new { performed = false, op = action, volume = 0.0, percent = 0, muted = false, dryRun = true };
        }
        lock (Gate)
        {
            using Endpoint? endpoint = OpenEndpoint();
            if (endpoint?.Volume is null)
                return new { performed = false, op = action, volume = 0.0, percent = 0, muted = false, error = "audio_unavailable", dryRun = false };

            Guid ctx = Guid.Empty;
            float current = 0f;
            bool muted = false;
            endpoint.Volume.GetMasterVolumeLevelScalar(out current);
            endpoint.Volume.GetMute(out muted);
            current = Math.Clamp(current, 0f, 1f);

            switch (action)
            {
                case "get":
                    break;
                case "set":
                {
                    float target = Math.Clamp((float)((level ?? (current * 100.0)) / 100.0), 0f, 1f);
                    endpoint.Volume.SetMasterVolumeLevelScalar(target, ref ctx);
                    current = target;
                    break;
                }
                case "step":
                {
                    float step = (float)((delta ?? 0.0) / 100.0);
                    float target = Math.Clamp(current + step, 0f, 1f);
                    endpoint.Volume.SetMasterVolumeLevelScalar(target, ref ctx);
                    current = target;
                    break;
                }
                case "mute":
                    endpoint.Volume.SetMute(true, ref ctx);
                    muted = true;
                    break;
                case "unmute":
                    endpoint.Volume.SetMute(false, ref ctx);
                    muted = false;
                    break;
                default:
                    throw new HelperException("invalid_action", "volume op must be get, set, step, mute or unmute.");
            }
            return new
            {
                performed = action != "get",
                op = action,
                volume = Round(current),
                percent = (int)Math.Round(current * 100f),
                muted,
                dryRun = false,
            };
        }
    }

    public static object Duck(double factor, int fadeMs, bool dryRun)
    {
        factor = Math.Clamp(double.IsFinite(factor) ? factor : 0.25, 0.02, 1.0);
        fadeMs = Math.Clamp(fadeMs, 0, 1500);
        if (dryRun)
        {
            return new { ducked = true, before = 0.5, target = Round((float)(0.5 * factor)), volume = 0.5, reason = "", dryRun = true };
        }
        lock (Gate)
        {
            if (!TryReadState(out float current, out bool muted, out _))
            {
                return new { ducked = _ducked, before = 0.0, target = 0.0, volume = 0.0, reason = "unavailable", dryRun = false };
            }
            if (muted)
            {
                return new { ducked = _ducked, before = Round(_savedVolume), target = Round(_duckTarget), volume = Round(current), reason = "muted", dryRun = false };
            }
            if (!_ducked)
            {
                if (current <= 0.02f)
                {
                    return new { ducked = false, before = Round(current), target = Round(current), volume = Round(current), reason = "silent", dryRun = false };
                }
                _savedVolume = current;
                _ducked = true;
            }
            else if (!_fading && Math.Abs(current - _duckTarget) > UserChangeTolerance)
            {
                // The user moved the volume knob while ducked: respect the new
                // baseline and duck relative to it instead of snapping back.
                _savedVolume = current;
            }
            _duckTarget = Math.Clamp(_savedVolume * (float)factor, 0f, 1f);
            StartFadeLocked(current, _duckTarget, fadeMs);
            PersistDuckState();
            return new
            {
                ducked = true,
                before = Round(_savedVolume),
                target = Round(_duckTarget),
                volume = Round(current),
                reason = "",
                dryRun = false,
            };
        }
    }

    public static object Restore(int fadeMs, bool dryRun)
    {
        fadeMs = Math.Clamp(fadeMs, 0, 2000);
        if (dryRun)
        {
            return new { restored = false, ducked = false, volume = 0.5, reason = "", dryRun = true };
        }
        lock (Gate)
        {
            if (!_ducked)
            {
                bool ok = TryReadState(out float volume, out _, out _);
                return new { restored = false, ducked = false, volume = ok ? Round(volume) : 0.0, reason = "", dryRun = false };
            }
            bool readable = TryReadState(out float current, out _, out _);
            _ducked = false;
            if (readable && !_fading && Math.Abs(current - _duckTarget) > UserChangeTolerance)
            {
                // The user changed the volume themselves; never overwrite it.
                _generation++;
                _fading = false;
                ClearDuckState();
                return new { restored = false, ducked = false, volume = Round(current), reason = "user_changed", dryRun = false };
            }
            float from = readable ? current : _duckTarget;
            StartFadeLocked(from, _savedVolume, fadeMs);
            ClearDuckState();
            return new { restored = true, ducked = false, volume = Round(_savedVolume), reason = "", dryRun = false };
        }
    }

    private static void StartFadeLocked(float from, float to, int durationMs)
    {
        int generation = ++_generation;
        _fadeFrom = from;
        if (durationMs <= 0 || Math.Abs(to - from) <= 0.001f)
        {
            _fading = false;
            _duckTarget = to;
            ApplyVolume(to);
            return;
        }
        _fading = true;
        _duckTarget = to;
        _ = Task.Run(() => FadeLoop(generation, from, to, durationMs));
    }

    private static void FadeLoop(int generation, float from, float to, int durationMs)
    {
        try
        {
            long started = Environment.TickCount64;
            while (true)
            {
                float t = Math.Clamp((float)(Environment.TickCount64 - started) / durationMs, 0f, 1f);
                float eased = t * t * (3f - 2f * t);
                float value = from + (to - from) * eased;
                lock (Gate)
                {
                    if (generation != _generation) return;
                    if (t >= 1f)
                    {
                        ApplyVolume(to);
                        _fading = false;
                        return;
                    }
                    ApplyVolume(value);
                }
                Thread.Sleep(FadeStepMs);
            }
        }
        catch
        {
            lock (Gate)
            {
                if (generation == _generation) _fading = false;
            }
        }
    }

    // Called on stdin close / process exit so a duck never outlives Skyfall.
    public static void RestoreOnExit()
    {
        bool any;
        float saved;
        float target;
        lock (Gate)
        {
            any = _ducked;
            saved = _savedVolume;
            _ducked = false;
            _generation++;
            _fading = false;
            target = _duckTarget;
        }
        if (!any) return;
        try
        {
            if (TryReadState(out float current, out _, out _))
            {
                // Mid-fade exit: restore unless the user clearly replaced the level.
                if (Math.Abs(current - target) <= UserChangeTolerance || Math.Abs(current - saved) < Math.Abs(current - target))
                {
                    ApplyVolume(saved);
                }
            }
            ClearDuckState();
        }
        catch
        {
            // Process teardown is best effort.
        }
    }

    // If a previous helper was killed before restoring (crash, power cut),
    // put the user's volume back on startup when the current level still looks
    // like our ducked level. A tiny local state file holds only two numbers.
    public static void RecoverStaleDuck()
    {
        try
        {
            string? path = StatePath();
            if (path is null || !File.Exists(path)) return;
            string text = File.ReadAllText(path);
            File.Delete(path);
            using JsonDocument doc = JsonDocument.Parse(text);
            if (!doc.RootElement.TryGetProperty("saved", out JsonElement savedEl) ||
                !doc.RootElement.TryGetProperty("target", out JsonElement targetEl))
                return;
            float saved = Math.Clamp((float)savedEl.GetDouble(), 0f, 1f);
            float target = Math.Clamp((float)targetEl.GetDouble(), 0f, 1f);
            if (saved <= 0.02f || saved <= target) return;
            if (!TryReadState(out float current, out bool muted, out _) || muted) return;
            if (Math.Abs(current - target) <= Math.Abs(current - saved))
            {
                ApplyVolume(saved);
            }
        }
        catch
        {
            // Recovery is best effort; never block startup.
        }
    }

    private static string? StatePath()
    {
        try
        {
            string baseDir = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(baseDir)) return null;
            string dir = Path.Combine(baseDir, "Skyfall");
            Directory.CreateDirectory(dir);
            return Path.Combine(dir, "audio-duck-state.json");
        }
        catch
        {
            return null;
        }
    }

    private static void PersistDuckState()
    {
        try
        {
            string? path = StatePath();
            if (path is null) return;
            File.WriteAllText(path, JsonSerializer.Serialize(new { saved = Math.Round(_savedVolume, 4), target = Math.Round(_duckTarget, 4) }));
        }
        catch
        {
            // State persistence is optional.
        }
    }

    private static void ClearDuckState()
    {
        try
        {
            string? path = StatePath();
            if (path is not null && File.Exists(path)) File.Delete(path);
        }
        catch
        {
            // Best effort cleanup of our own tiny state file.
        }
    }
}
