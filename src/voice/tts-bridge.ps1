# Skyfall local TTS bridge (Windows PowerShell 5.1, stdio JSON lines).
# Supports:
#   - In-memory WAV playback (for Piper neural TTS) via System.Media.SoundPlayer
#   - Windows OneCore (WinRT Windows.Media.SpeechSynthesis) with auto-language voice matching
#   - Windows SAPI5 (System.Speech) fallback with culture-aware voice matching
# Nothing is written to disk and nothing leaves the machine.
#
# Protocol (one JSON object per line on stdin/stdout):
#   {id, op:"speak", text, voice?, lang?, rate?, volume?} -> {id, ok:true, result:{engine, voice, elapsedMs, skipped, cancelled}}
#   {id, op:"play_wav", wavBase64}                        -> {id, ok:true, result:{engine:"wav", elapsedMs, skipped, cancelled}}
#   {id, op:"stop"}                                       -> {id, ok:true, result:{stopped:true}}
#   {id, op:"voices"}                                     -> {id, ok:true, result:{voices:[{name, culture, gender, enabled}]}}
#   {id, op:"ping"}                                       -> {id, ok:true, result:{engine:"sapi", ready, voices:[...]}}
# Errors: {id, ok:false, error:{code, message}}
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

$bridgeCode = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Media;
using System.Speech.Synthesis;
using System.Text;
using System.Threading;

public static class SkyfallTtsBridge
{
    private class Job
    {
        public string Id;
        public string Op;
        public string Text;
        public string Voice;
        public string Lang;
        public int Rate;
        public int Volume;
        public byte[] WavBytes;
        public bool Cancelled;
    }

    public class ExtraVoice
    {
        public string Name;
        public string Culture;
        public string Gender;
    }

    private static readonly object OutLock = new object();
    private static readonly object QueueLock = new object();
    private static readonly Queue<Job> Jobs = new Queue<Job>();
    private static readonly List<ExtraVoice> OneCoreVoices = new List<ExtraVoice>();
    private static volatile SpeechSynthesizer synth;
    private static volatile SoundPlayer activePlayer;
    private static volatile bool cancelWavRequested;
    private static Job current;
    private static bool started;

    public static void RegisterOneCoreVoice(string name, string culture, string gender)
    {
        if (string.IsNullOrEmpty(name)) return;
        lock (QueueLock)
        {
            foreach (ExtraVoice existing in OneCoreVoices)
            {
                if (string.Equals(existing.Name, name, StringComparison.OrdinalIgnoreCase)) return;
            }
            ExtraVoice v = new ExtraVoice();
            v.Name = name;
            v.Culture = culture == null ? "" : culture;
            v.Gender = gender == null ? "" : gender;
            OneCoreVoices.Add(v);
        }
    }

    public static void Start()
    {
        lock (QueueLock)
        {
            if (started) return;
            started = true;
            Thread worker = new Thread(WorkerLoop);
            worker.IsBackground = true;
            worker.Name = "skyfall-tts";
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
        }
    }

    public static void Enqueue(string id, string op, string text, string voice, string lang, int rate, int volume)
    {
        Job job = new Job();
        job.Id = id;
        job.Op = string.IsNullOrEmpty(op) ? "speak" : op;
        job.Text = text == null ? "" : text;
        job.Voice = voice == null ? "" : voice;
        job.Lang = lang == null ? "" : lang;
        job.Rate = rate;
        job.Volume = volume;
        lock (QueueLock)
        {
            Jobs.Enqueue(job);
            Monitor.PulseAll(QueueLock);
        }
    }

    public static void EnqueueWav(string id, byte[] wavBytes, string voiceName)
    {
        Job job = new Job();
        job.Id = id;
        job.Op = "play_wav";
        job.WavBytes = wavBytes;
        job.Voice = voiceName == null ? "" : voiceName;
        lock (QueueLock)
        {
            Jobs.Enqueue(job);
            Monitor.PulseAll(QueueLock);
        }
    }

    public static void HandleStop(string id)
    {
        lock (QueueLock)
        {
            foreach (Job queued in Jobs) queued.Cancelled = true;
            if (current != null) current.Cancelled = true;
            cancelWavRequested = true;
        }
        SpeechSynthesizer s = synth;
        if (s != null)
        {
            try { s.SpeakAsyncCancelAll(); } catch { }
        }
        SoundPlayer p = activePlayer;
        if (p != null)
        {
            try { p.Stop(); } catch { }
        }
        WriteRaw("{\"id\":" + Quote(id) + ",\"ok\":true,\"result\":{\"stopped\":true}}");
    }

    public static void WriteFailure(string id, string code, string message)
    {
        if (message == null) message = "";
        if (message.Length > 300) message = message.Substring(0, 300);
        WriteRaw("{\"id\":" + Quote(id) + ",\"ok\":false,\"error\":{\"code\":" + Quote(code) + ",\"message\":" + Quote(message) + "}}");
    }

    public static void ScalePcm16Wav(byte[] wav, int volumePercent)
    {
        if (wav == null || wav.Length < 44) return;
        if (volumePercent >= 100) return;
        double gain = Math.Max(0.0, Math.Min(1.0, volumePercent / 100.0));
        int pos = 12;
        int dataStart = -1;
        int dataLen = 0;
        while (pos + 8 <= wav.Length)
        {
            string chunkId = Encoding.ASCII.GetString(wav, pos, 4);
            int chunkSize = BitConverter.ToInt32(wav, pos + 4);
            if (chunkSize < 0) break;
            if (chunkId == "data")
            {
                dataStart = pos + 8;
                dataLen = Math.Min(chunkSize, wav.Length - dataStart);
                break;
            }
            pos += 8 + chunkSize;
            if ((chunkSize & 1) == 1) pos++;
        }
        if (dataStart < 0) return;
        if (gain <= 0.0)
        {
            Array.Clear(wav, dataStart, dataLen);
            return;
        }
        int end = dataStart + (dataLen & ~1);
        for (int i = dataStart; i < end; i += 2)
        {
            short sample = (short)(wav[i] | (wav[i + 1] << 8));
            int scaled = (int)Math.Round(sample * gain);
            if (scaled > 32767) scaled = 32767;
            if (scaled < -32768) scaled = -32768;
            wav[i] = (byte)(scaled & 0xff);
            wav[i + 1] = (byte)((scaled >> 8) & 0xff);
        }
    }

    private static int EstimateWavDurationMs(byte[] wav)
    {
        if (wav == null || wav.Length < 44) return 0;
        int pos = 12;
        int byteRate = 0;
        int dataLen = 0;
        while (pos + 8 <= wav.Length)
        {
            string chunkId = Encoding.ASCII.GetString(wav, pos, 4);
            int chunkSize = BitConverter.ToInt32(wav, pos + 4);
            if (chunkSize < 0) break;
            if (chunkId == "fmt " && pos + 8 + 12 <= wav.Length)
            {
                byteRate = BitConverter.ToInt32(wav, pos + 8 + 8);
            }
            else if (chunkId == "data")
            {
                dataLen = Math.Min(chunkSize, wav.Length - (pos + 8));
            }
            pos += 8 + chunkSize;
            if ((chunkSize & 1) == 1) pos++;
        }
        if (byteRate <= 0 || dataLen <= 0) return 0;
        return Math.Max(20, (int)Math.Ceiling((dataLen * 1000.0) / byteRate));
    }

    private static string Quote(string value)
    {
        if (value == null) return "null";
        StringBuilder sb = new StringBuilder(value.Length + 8);
        sb.Append('"');
        foreach (char c in value)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < ' ' || c == '\u007f')
                    {
                        sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    }
                    else
                    {
                        sb.Append(c);
                    }
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static void WriteRaw(string json)
    {
        lock (OutLock)
        {
            Console.Out.WriteLine(json);
            Console.Out.Flush();
        }
    }

    private static string VoicesJson(SpeechSynthesizer s)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append('[');
        HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        bool first = true;
        lock (QueueLock)
        {
            foreach (ExtraVoice v in OneCoreVoices)
            {
                if (!seen.Add(v.Name)) continue;
                if (!first) sb.Append(',');
                first = false;
                sb.Append("{\"name\":").Append(Quote(v.Name));
                sb.Append(",\"culture\":").Append(Quote(v.Culture));
                sb.Append(",\"gender\":").Append(Quote(v.Gender));
                sb.Append(",\"enabled\":true}");
            }
        }
        try
        {
            foreach (InstalledVoice installed in s.GetInstalledVoices())
            {
                VoiceInfo info = installed.VoiceInfo;
                if (!seen.Add(info.Name)) continue;
                if (!first) sb.Append(',');
                first = false;
                sb.Append("{\"name\":").Append(Quote(info.Name));
                sb.Append(",\"culture\":").Append(Quote(info.Culture == null ? "" : info.Culture.Name));
                sb.Append(",\"gender\":").Append(Quote(info.Gender.ToString()));
                sb.Append(",\"enabled\":").Append(installed.Enabled ? "true" : "false");
                sb.Append('}');
            }
        }
        catch { }
        sb.Append(']');
        return sb.ToString();
    }

    private static void RespondCancelled(Job job)
    {
        if (job.Op == "speak" || job.Op == "play_wav")
        {
            string engine = job.Op == "play_wav" ? "wav" : "sapi";
            WriteRaw("{\"id\":" + Quote(job.Id) + ",\"ok\":true,\"result\":{\"engine\":\"" + engine + "\",\"voice\":\"\",\"elapsedMs\":0,\"skipped\":false,\"cancelled\":true}}");
        }
        else
        {
            WriteFailure(job.Id, "tts_stopped", "Speech was interrupted.");
        }
    }

    private static void TrySelectVoice(SpeechSynthesizer s, string wanted, string lang)
    {
        try
        {
            if (!string.IsNullOrEmpty(wanted))
            {
                foreach (InstalledVoice installed in s.GetInstalledVoices())
                {
                    if (installed.Enabled && string.Equals(installed.VoiceInfo.Name, wanted, StringComparison.OrdinalIgnoreCase))
                    {
                        s.SelectVoice(installed.VoiceInfo.Name);
                        return;
                    }
                }
            }
            if (!string.IsNullOrEmpty(lang))
            {
                string prefix = lang.ToLowerInvariant().Split('-', '_')[0];
                foreach (InstalledVoice installed in s.GetInstalledVoices())
                {
                    if (!installed.Enabled || installed.VoiceInfo.Culture == null) continue;
                    string c = installed.VoiceInfo.Culture.Name.ToLowerInvariant();
                    if (c.StartsWith(prefix + "-") || c == prefix)
                    {
                        s.SelectVoice(installed.VoiceInfo.Name);
                        return;
                    }
                }
            }
        }
        catch { }
    }

    private static void WorkerLoop()
    {
        string initError = null;
        try
        {
            SpeechSynthesizer created = new SpeechSynthesizer();
            created.Volume = 100;
            created.Rate = 0;
            try { created.SetOutputToDefaultAudioDevice(); } catch { }
            synth = created;
        }
        catch (Exception ex)
        {
            initError = ex.Message;
            synth = null;
        }

        while (true)
        {
            Job job;
            lock (QueueLock)
            {
                while (Jobs.Count == 0) Monitor.Wait(QueueLock);
                job = Jobs.Dequeue();
            }

            if (job.Cancelled)
            {
                RespondCancelled(job);
                continue;
            }
            if (job.Op != "play_wav" && (initError != null || synth == null))
            {
                WriteFailure(job.Id, "tts_unavailable", initError == null ? "Speech synthesizer unavailable." : initError);
                continue;
            }
            lock (QueueLock) { current = job; cancelWavRequested = false; }

            try
            {
                if (job.Op == "play_wav") RunPlayWav(job);
                else if (job.Op == "speak") RunSpeak(job);
                else if (job.Op == "voices") WriteRaw("{\"id\":" + Quote(job.Id) + ",\"ok\":true,\"result\":{\"voices\":" + VoicesJson(synth) + "}}");
                else if (job.Op == "ping") WriteRaw("{\"id\":" + Quote(job.Id) + ",\"ok\":true,\"result\":{\"engine\":\"sapi\",\"ready\":true,\"voices\":" + VoicesJson(synth) + "}}");
                else WriteFailure(job.Id, "tts_bad_request", "Unknown operation.");
            }
            catch (Exception ex)
            {
                WriteFailure(job.Id, "tts_failed", ex.Message);
            }
            finally
            {
                lock (QueueLock) { if (current == job) current = null; }
            }
        }
    }

    private static void RunPlayWav(Job job)
    {
        byte[] wav = job.WavBytes;
        if (wav == null || wav.Length < 44)
        {
            WriteFailure(job.Id, "tts_invalid_wav", "Invalid WAV audio buffer.");
            return;
        }
        bool cancelBefore;
        lock (QueueLock) { cancelBefore = job.Cancelled || cancelWavRequested; }
        if (cancelBefore)
        {
            RespondCancelled(job);
            return;
        }

        int durationMs = EstimateWavDurationMs(wav);
        Stopwatch sw = Stopwatch.StartNew();
        bool cancelled = false;
        using (MemoryStream ms = new MemoryStream(wav, false))
        using (SoundPlayer player = new SoundPlayer(ms))
        {
            activePlayer = player;
            try
            {
                player.Load();
                player.Play();
                int waitMs = durationMs > 0 ? durationMs + 60 : 500;
                int elapsed = 0;
                while (elapsed < waitMs)
                {
                    bool shouldStop;
                    lock (QueueLock) { shouldStop = job.Cancelled || cancelWavRequested; }
                    if (shouldStop)
                    {
                        cancelled = true;
                        try { player.Stop(); } catch { }
                        break;
                    }
                    Thread.Sleep(15);
                    elapsed += 15;
                }
            }
            finally
            {
                activePlayer = null;
            }
        }
        sw.Stop();
        string elapsedStr = sw.Elapsed.TotalMilliseconds.ToString("0.##", CultureInfo.InvariantCulture);
        WriteRaw("{\"id\":" + Quote(job.Id) + ",\"ok\":true,\"result\":{\"engine\":\"wav\",\"voice\":" + Quote(job.Voice) + ",\"elapsedMs\":" + elapsedStr + ",\"skipped\":false,\"cancelled\":" + (cancelled ? "true" : "false") + "}}");
    }

    private static void RunSpeak(Job job)
    {
        SpeechSynthesizer s = synth;
        string text = job.Text == null ? "" : job.Text;
        if (text.Length == 0)
        {
            WriteRaw("{\"id\":" + Quote(job.Id) + ",\"ok\":true,\"result\":{\"engine\":\"sapi\",\"voice\":" + Quote(SafeVoiceName(s)) + ",\"elapsedMs\":0,\"skipped\":true,\"cancelled\":false}}");
            return;
        }
        bool cancelBefore;
        lock (QueueLock) { cancelBefore = job.Cancelled; }
        if (cancelBefore)
        {
            RespondCancelled(job);
            return;
        }

        try
        {
            s.Volume = job.Volume;
            s.Rate = job.Rate;
            TrySelectVoice(s, job.Voice, job.Lang);
        }
        catch (Exception ex)
        {
            WriteFailure(job.Id, "tts_failed", ex.Message);
            return;
        }

        ManualResetEvent done = new ManualResetEvent(false);
        SpeakCompletedEventArgs args = null;
        EventHandler<SpeakCompletedEventArgs> handler = delegate(object sender, SpeakCompletedEventArgs e)
        {
            args = e;
            try { done.Set(); } catch { }
        };
        s.SpeakCompleted += handler;
        Stopwatch sw = Stopwatch.StartNew();
        try
        {
            s.SpeakAsync(text);
        }
        catch (Exception ex)
        {
            s.SpeakCompleted -= handler;
            done.Close();
            WriteFailure(job.Id, "tts_failed", ex.Message);
            return;
        }
        bool cancelAfter;
        lock (QueueLock) { cancelAfter = job.Cancelled; }
        if (cancelAfter)
        {
            try { s.SpeakAsyncCancelAll(); } catch { }
        }
        bool signalled = done.WaitOne(180000);
        try { s.SpeakCompleted -= handler; } catch { }
        sw.Stop();
        if (!signalled)
        {
            try { s.SpeakAsyncCancelAll(); } catch { }
            done.Close();
            WriteFailure(job.Id, "tts_timeout", "Speech synthesis timed out.");
            return;
        }
        bool cancelled = job.Cancelled || (args != null && args.Cancelled);
        string voiceName = SafeVoiceName(s);
        done.Close();
        if (args != null && args.Error != null && !cancelled)
        {
            WriteFailure(job.Id, "tts_failed", args.Error.Message);
            return;
        }
        string elapsed = sw.Elapsed.TotalMilliseconds.ToString("0.##", CultureInfo.InvariantCulture);
        WriteRaw("{\"id\":" + Quote(job.Id) + ",\"ok\":true,\"result\":{\"engine\":\"sapi\",\"voice\":" + Quote(voiceName) + ",\"elapsedMs\":" + elapsed + ",\"skipped\":false,\"cancelled\":" + (cancelled ? "true" : "false") + "}}");
    }

    private static string SafeVoiceName(SpeechSynthesizer s)
    {
        try { return s.Voice == null ? "" : s.Voice.Name; } catch { return ""; }
    }
}
'@

$bridgeReady = $false
$bridgeError = $null
try {
  Add-Type -AssemblyName System.Speech
  $speechAsm = [System.Speech.Synthesis.SpeechSynthesizer].Assembly.Location
  $refs = @($speechAsm)
  Add-Type -TypeDefinition $bridgeCode -ReferencedAssemblies $refs -Language CSharp
  [SkyfallTtsBridge]::Start()
  $bridgeReady = $true
} catch {
  $bridgeError = $_.Exception.Message
}

# Optional Windows OneCore (WinRT) multilingual synthesizer (e.g. Microsoft Tolga tr-TR).
$oneCoreReady = $false
$oneCoreVoices = @()
$oneCoreSynth = $null
$asTaskGeneric = $null
if ($bridgeReady) {
  try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime] | Out-Null
    $oneCoreVoices = @([Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices)
    foreach ($ov in $oneCoreVoices) {
      [SkyfallTtsBridge]::RegisterOneCoreVoice([string]$ov.DisplayName, [string]$ov.Language, [string]$ov.Gender)
    }
    $oneCoreSynth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    }) | Select-Object -First 1
    if ($null -ne $oneCoreSynth -and $null -ne $asTaskGeneric -and $oneCoreVoices.Count -gt 0) {
      $oneCoreReady = $true
    }
  } catch {
    $oneCoreReady = $false
  }
}

function Find-OneCoreVoice([string]$wanted, [string]$lang) {
  if (-not $oneCoreReady) { return $null }
  if ($wanted) {
    foreach ($ov in $oneCoreVoices) {
      if ($ov.DisplayName -eq $wanted -or $ov.Id -eq $wanted) { return $ov }
    }
  }
  if ($lang) {
    $prefix = ($lang.ToLowerInvariant() -split '[-_]')[0]
    foreach ($ov in $oneCoreVoices) {
      $vc = ([string]$ov.Language).ToLowerInvariant()
      if ($vc.StartsWith($prefix + '-') -or $vc -eq $prefix) { return $ov }
    }
  }
  return $null
}

function Try-SynthesizeOneCoreWav([string]$text, $voiceInfo, [int]$rate, [int]$volume) {
  if (-not $oneCoreReady -or $null -eq $voiceInfo) { return $null }
  try {
    $oneCoreSynth.Voice = $voiceInfo
    # Map SAPI rate (-10..10) to WinRT speaking rate (0.5..2.0)
    $speakingRate = [Math]::Max(0.5, [Math]::Min(2.0, 1.0 + ($rate * 0.08)))
    $oneCoreSynth.Options.SpeakingRate = $speakingRate
    $op = $oneCoreSynth.SynthesizeTextToStreamAsync($text)
    $netTask = $asTaskGeneric.MakeGenericMethod([Windows.Media.SpeechSynthesis.SpeechSynthesisStream]).Invoke($null, @($op))
    $netTask.Wait(15000) | Out-Null
    if (-not $netTask.IsCompleted -or $netTask.IsFaulted) { return $null }
    $winStream = $netTask.Result
    $netStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($winStream)
    $ms = New-Object System.IO.MemoryStream
    try {
      $netStream.CopyTo($ms)
      $bytes = $ms.ToArray()
    } finally {
      $ms.Dispose()
      $netStream.Dispose()
      $winStream.Dispose()
    }
    if ($bytes.Length -lt 44) { return $null }
    [SkyfallTtsBridge]::ScalePcm16Wav($bytes, $volume)
    return $bytes
  } catch {
    return $null
  }
}

if (-not $bridgeReady) {
  function Write-FallbackFailure([string]$id, [string]$code, [string]$message) {
    if ($message.Length -gt 300) { $message = $message.Substring(0, 300) }
    $idJson = if ($null -eq $id) { 'null' } else { '"' + ($id -replace '\\', '\\\\' -replace '"', '\"') + '"' }
    $msgJson = ($message -replace '\\', '\\\\' -replace '"', '\"' -replace "`r", ' ' -replace "`n", ' ')
    $codeJson = ($code -replace '\\', '\\\\' -replace '"', '\"')
    [Console]::Out.WriteLine('{"id":' + $idJson + ',"ok":false,"error":{"code":"' + $codeJson + '","message":"' + $msgJson + '"}}')
    [Console]::Out.Flush()
  }
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }

  $req = $null
  try {
    $req = $line | ConvertFrom-Json
  } catch {
    if ($bridgeReady) { [SkyfallTtsBridge]::WriteFailure($null, 'tts_bad_request', 'Invalid JSON request.') }
    else { Write-FallbackFailure $null 'tts_bad_request' 'Invalid JSON request.' }
    continue
  }

  $id = $null
  if ($null -ne $req.id) { $id = [string]$req.id }

  if (-not $bridgeReady) {
    Write-FallbackFailure $id 'tts_unavailable' ([string]$bridgeError)
    continue
  }

  $op = 'speak'
  if ($null -ne $req.op) { $op = [string]$req.op }

  try {
    if ($op -eq 'stop') {
      [SkyfallTtsBridge]::HandleStop($id)
      continue
    }
    if ($op -eq 'play_wav') {
      $b64 = ''
      if ($null -ne $req.wavBase64) { $b64 = [string]$req.wavBase64 }
      if (-not $b64) {
        [SkyfallTtsBridge]::WriteFailure($id, 'tts_invalid_wav', 'Empty WAV payload.')
        continue
      }
      $wavBytes = [Convert]::FromBase64String($b64)
      $voiceLabel = if ($null -ne $req.voice) { [string]$req.voice } else { '' }
      [SkyfallTtsBridge]::EnqueueWav($id, $wavBytes, $voiceLabel)
      continue
    }
    if ($op -eq 'speak') {
      $text = ''
      if ($null -ne $req.text) { $text = [string]$req.text }
      $text = ($text -replace '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]', ' ')
      $text = ($text -replace '\s+', ' ').Trim()
      if ($text.Length -gt 1200) { $text = $text.Substring(0, 1200) }

      $volume = 100
      try { if ($null -ne $req.volume) { $volume = [int]$req.volume } } catch { $volume = 100 }
      if ($volume -lt 0) { $volume = 0 }
      if ($volume -gt 100) { $volume = 100 }

      $rate = 0
      try { if ($null -ne $req.rate) { $rate = [int]$req.rate } } catch { $rate = 0 }
      if ($rate -lt -10) { $rate = -10 }
      if ($rate -gt 10) { $rate = 10 }

      $voice = ''
      if ($null -ne $req.voice) { $voice = [string]$req.voice }
      $lang = ''
      if ($null -ne $req.lang) { $lang = [string]$req.lang }

      # Prefer Windows OneCore voice when explicitly chosen or when matching requested language (e.g. Microsoft Tolga for tr-TR).
      if ($text.Length -gt 0 -and $oneCoreReady -and ($voice -or $lang)) {
        $oc = Find-OneCoreVoice $voice $lang
        if ($null -ne $oc) {
          $wavBytes = Try-SynthesizeOneCoreWav $text $oc $rate $volume
          if ($null -ne $wavBytes) {
            [SkyfallTtsBridge]::EnqueueWav($id, $wavBytes, [string]$oc.DisplayName)
            continue
          }
        }
      }

      [SkyfallTtsBridge]::Enqueue($id, 'speak', $text, $voice, $lang, $rate, $volume)
      continue
    }
    if ($op -eq 'voices' -or $op -eq 'ping') {
      [SkyfallTtsBridge]::Enqueue($id, $op, '', '', '', 0, 100)
      continue
    }
    [SkyfallTtsBridge]::WriteFailure($id, 'tts_bad_request', 'Unknown operation.')
  } catch {
    [SkyfallTtsBridge]::WriteFailure($id, 'tts_failed', [string]$_.Exception.Message)
  }
}
