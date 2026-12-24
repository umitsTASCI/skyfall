# Skyfall local TTS bridge (Windows PowerShell 5.1, stdio JSON lines).
# Uses the built-in System.Speech (SAPI) synthesizer asynchronously so speech
# can be interrupted instantly (barge-in). Text stays in memory and is spoken
# through the local audio device; nothing is written to disk and nothing leaves
# the machine.
#
# Protocol (one JSON object per line on stdin/stdout):
#   {id, op:"speak", text, voice?, rate?, volume?}  -> {id, ok:true, result:{engine, voice, elapsedMs, skipped, cancelled}}
#   {id, op:"stop"}                                 -> {id, ok:true, result:{stopped:true}}
#   {id, op:"voices"}                               -> {id, ok:true, result:{voices:[{name, culture, gender, enabled}]}}
#   {id, op:"ping"}                                 -> {id, ok:true, result:{engine:"sapi", ready, voices:[...]}}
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
        public int Rate;
        public int Volume;
        public bool Cancelled;
    }

    private static readonly object OutLock = new object();
    private static readonly object QueueLock = new object();
    private static readonly Queue<Job> Jobs = new Queue<Job>();
    private static volatile SpeechSynthesizer synth;
    private static Job current;
    private static bool started;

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

    public static void Enqueue(string id, string op, string text, string voice, int rate, int volume)
    {
        Job job = new Job();
        job.Id = id;
        job.Op = string.IsNullOrEmpty(op) ? "speak" : op;
        job.Text = text == null ? "" : text;
        job.Voice = voice == null ? "" : voice;
        job.Rate = rate;
        job.Volume = volume;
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
        }
        SpeechSynthesizer s = synth;
        if (s != null)
        {
            try { s.SpeakAsyncCancelAll(); } catch { }
        }
        WriteRaw("{\"id\":" + Quote(id) + ",\"ok\":true,\"result\":{\"stopped\":true}}");
    }

    public static void WriteFailure(string id, string code, string message)
    {
        if (message == null) message = "";
        if (message.Length > 300) message = message.Substring(0, 300);
        WriteRaw("{\"id\":" + Quote(id) + ",\"ok\":false,\"error\":{\"code\":" + Quote(code) + ",\"message\":" + Quote(message) + "}}");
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
        bool first = true;
        try
        {
            foreach (InstalledVoice installed in s.GetInstalledVoices())
            {
                VoiceInfo info = installed.VoiceInfo;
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
        if (job.Op == "speak")
        {
            WriteRaw("{\"id\":" + Quote(job.Id) + ",\"ok\":true,\"result\":{\"engine\":\"sapi\",\"voice\":\"\",\"elapsedMs\":0,\"skipped\":false,\"cancelled\":true}}");
        }
        else
        {
            WriteFailure(job.Id, "tts_stopped", "Speech was interrupted.");
        }
    }

    private static void TrySelectVoice(SpeechSynthesizer s, string wanted)
    {
        if (string.IsNullOrEmpty(wanted)) return;
        try
        {
            foreach (InstalledVoice installed in s.GetInstalledVoices())
            {
                if (installed.Enabled && installed.VoiceInfo.Name == wanted)
                {
                    s.SelectVoice(wanted);
                    return;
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
            if (initError != null || synth == null)
            {
                WriteFailure(job.Id, "tts_unavailable", initError == null ? "Speech synthesizer unavailable." : initError);
                continue;
            }
            lock (QueueLock) { current = job; }

            try
            {
                if (job.Op == "speak") RunSpeak(job);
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
            TrySelectVoice(s, job.Voice);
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
        // Close the start/cancel race: a stop that arrived right after the
        // pre-check may have cancelled nothing yet, so check again now.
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
  if ($speechAsm) {
    $coreDir = [System.IO.Path]::GetDirectoryName([System.Speech.Synthesis.SpeechSynthesizer].Assembly.Location)
  }
  Add-Type -TypeDefinition $bridgeCode -ReferencedAssemblies $refs -Language CSharp
  [SkyfallTtsBridge]::Start()
  $bridgeReady = $true
} catch {
  $bridgeError = $_.Exception.Message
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

      [SkyfallTtsBridge]::Enqueue($id, 'speak', $text, $voice, $rate, $volume)
      continue
    }
    if ($op -eq 'voices' -or $op -eq 'ping') {
      [SkyfallTtsBridge]::Enqueue($id, $op, '', '', 0, 100)
      continue
    }
    [SkyfallTtsBridge]::WriteFailure($id, 'tts_bad_request', 'Unknown operation.')
  } catch {
    [SkyfallTtsBridge]::WriteFailure($id, 'tts_failed', [string]$_.Exception.Message)
  }
}
