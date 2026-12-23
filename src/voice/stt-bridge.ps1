# Skyfall local speech-to-text bridge (Windows PowerShell 5.1, stdio JSON lines).
# Uses the built-in System.Speech (SAPI) desktop recognizer with a dictation
# grammar on the default audio input. Audio is processed in memory only: it is
# never written to disk and never sent over the network. The recognizer is only
# bound to the microphone while a listen request is active.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Speech

$source = @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Speech.Recognition;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace SkyfallStt
{
    public static class Bridge
    {
        static readonly object outputLock = new object();
        static readonly JavaScriptSerializer json = new JavaScriptSerializer();
        static readonly BlockingCollection<string> lines = new BlockingCollection<string>();
        static readonly object stateLock = new object();
        static readonly ManualResetEventSlim completed = new ManualResetEventSlim(false);
        static readonly List<string> deferred = new List<string>();

        static SpeechRecognitionEngine engine;
        static string initError;
        static string language = "";
        static string recognizerId = "";
        static bool audioBound;

        static string recognizedText;
        static double recognizedConfidence;
        static bool phraseDone;
        static string phraseReason;
        static bool speechDetected;

        static volatile bool stopRequested;
        static string stopId;

        public static void Run()
        {
            try
            {
                Console.InputEncoding = new UTF8Encoding(false);
                Console.OutputEncoding = new UTF8Encoding(false);
            }
            catch { }

            StreamReader reader;
            try
            {
                reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            }
            catch (Exception ex)
            {
                SendFailure(null, "stt_unavailable", "stdin could not be opened: " + ex.Message);
                return;
            }

            var readerThread = new Thread(delegate ()
            {
                try
                {
                    string line;
                    while ((line = reader.ReadLine()) != null) lines.Add(line);
                }
                catch { }
                try { lines.CompleteAdding(); } catch { }
            });
            readerThread.IsBackground = true;
            readerThread.Start();

            Init();

            while (true)
            {
                string raw;
                try
                {
                    if (!lines.TryTake(out raw, Timeout.Infinite)) break;
                }
                catch (InvalidOperationException) { break; }
                if (raw == null) break;
                ProcessLine(raw);
            }

            try
            {
                if (engine != null)
                {
                    try { engine.RecognizeAsyncCancel(); } catch { }
                    engine.Dispose();
                }
            }
            catch { }
        }

        static void Init()
        {
            try
            {
                var infos = SpeechRecognitionEngine.InstalledRecognizers();
                if (infos == null || infos.Count == 0)
                {
                    initError = "No Windows speech recognizer is installed.";
                    return;
                }
                RecognizerInfo chosen = infos[0];
                string current = CultureInfo.CurrentUICulture.Name;
                foreach (var info in infos)
                {
                    if (string.Equals(info.Culture.Name, current, StringComparison.OrdinalIgnoreCase))
                    {
                        chosen = info;
                        break;
                    }
                }
                language = chosen.Culture.Name;
                recognizerId = chosen.Id;
                engine = new SpeechRecognitionEngine(chosen);
                engine.LoadGrammar(new DictationGrammar());
                // Device binding is deferred to the first listen so the app does
                // not hold the microphone open while idle.
                engine.SpeechDetected += delegate (object s, SpeechDetectedEventArgs e)
                {
                    lock (stateLock) { speechDetected = true; }
                };
                engine.SpeechHypothesized += delegate (object s, SpeechHypothesizedEventArgs e)
                {
                    lock (stateLock) { speechDetected = true; }
                };
                engine.SpeechRecognized += delegate (object s, SpeechRecognizedEventArgs e)
                {
                    lock (stateLock)
                    {
                        if (recognizedText == null && e.Result != null)
                        {
                            string text = (e.Result.Text ?? "").Trim();
                            if (text.Length > 0)
                            {
                                if (text.Length > 1000) text = text.Substring(0, 1000);
                                recognizedText = text;
                                recognizedConfidence = e.Result.Confidence;
                                phraseReason = "recognized";
                                phraseDone = true;
                                return;
                            }
                        }
                        if (recognizedText == null)
                        {
                            phraseReason = "rejected";
                            phraseDone = true;
                        }
                    }
                };
                engine.SpeechRecognitionRejected += delegate (object s, SpeechRecognitionRejectedEventArgs e)
                {
                    lock (stateLock)
                    {
                        if (recognizedText == null)
                        {
                            phraseReason = "rejected";
                            phraseDone = true;
                        }
                    }
                };
                engine.RecognizeCompleted += delegate (object s, RecognizeCompletedEventArgs e)
                {
                    try { completed.Set(); } catch { }
                };
            }
            catch (Exception ex)
            {
                initError = ex.Message;
                try { if (engine != null) engine.Dispose(); } catch { }
                engine = null;
            }
        }

        static void ProcessLine(string raw)
        {
            if (raw == null) return;
            if (raw.Trim().Length == 0) return;
            var req = Parse(raw);
            if (req == null)
            {
                SendFailure(null, "stt_bad_request", "Invalid JSON request.");
                return;
            }
            string id = GetString(req, "id");
            string op = GetString(req, "op");
            if (op == null) op = "listen";

            if (op == "ping")
            {
                var info = new Dictionary<string, object>();
                info["engine"] = "system.speech";
                info["language"] = language;
                info["recognizer"] = recognizerId;
                info["available"] = initError == null;
                if (initError != null) info["error"] = initError;
                WriteResult(id, info);
                return;
            }
            if (op == "stop")
            {
                var stopped = new Dictionary<string, object>();
                stopped["stopped"] = true;
                stopped["idle"] = true;
                WriteResult(id, stopped);
                return;
            }
            if (op != "listen")
            {
                SendFailure(id, "stt_bad_request", "Unknown operation.");
                return;
            }
            int startTimeoutMs = Clamp(GetInt(req, "startTimeoutMs", 6000), 500, 60000);
            int maxMs = Clamp(GetInt(req, "maxMs", 15000), 500, 120000);
            RunListen(id, startTimeoutMs, maxMs);
        }

        static void RunListen(string id, int startTimeoutMs, int maxMs)
        {
            stopRequested = false;
            stopId = null;
            deferred.Clear();
            string errorCode;
            string errorMessage;
            var result = Listen(startTimeoutMs, maxMs, out errorCode, out errorMessage);
            if (errorCode != null)
            {
                SendFailure(id, errorCode, errorMessage);
            }
            else
            {
                WriteResult(id, result);
            }
            if (stopId != null)
            {
                var stopped = new Dictionary<string, object>();
                stopped["stopped"] = true;
                WriteResult(stopId, stopped);
                stopId = null;
            }
            stopRequested = false;
            if (deferred.Count > 0)
            {
                var pending = new List<string>(deferred);
                deferred.Clear();
                foreach (var raw in pending) ProcessLine(raw);
            }
        }

        static void PollControl()
        {
            while (true)
            {
                string raw;
                try
                {
                    if (!lines.TryTake(out raw, 0)) return;
                }
                catch (InvalidOperationException)
                {
                    // stdin closed (host shutting down): treat as stop.
                    stopRequested = true;
                    return;
                }
                if (raw == null)
                {
                    stopRequested = true;
                    return;
                }
                if (raw.Trim().Length == 0) continue;
                var req = Parse(raw);
                if (req == null)
                {
                    deferred.Add(raw);
                    continue;
                }
                string op = GetString(req, "op");
                if (op == "stop")
                {
                    stopRequested = true;
                    if (stopId == null) stopId = GetString(req, "id");
                }
                else
                {
                    deferred.Add(raw);
                }
            }
        }

        static Dictionary<string, object> Listen(int startTimeoutMs, int maxMs, out string errorCode, out string errorMessage)
        {
            errorCode = null;
            errorMessage = null;
            if (initError != null)
            {
                errorCode = "stt_unavailable";
                errorMessage = initError;
                return null;
            }
            if (engine == null)
            {
                errorCode = "stt_unavailable";
                errorMessage = "Speech recognizer is not initialized.";
                return null;
            }
            if (!audioBound)
            {
                try
                {
                    engine.SetInputToDefaultAudioDevice();
                    audioBound = true;
                }
                catch (Exception ex)
                {
                    errorCode = "stt_audio_unavailable";
                    errorMessage = "Default microphone is unavailable: " + ex.Message;
                    return null;
                }
            }
            lock (stateLock)
            {
                recognizedText = null;
                recognizedConfidence = 0;
                phraseDone = false;
                phraseReason = null;
                speechDetected = false;
            }
            completed.Reset();
            try
            {
                engine.RecognizeAsync(RecognizeMode.Multiple);
            }
            catch (Exception ex)
            {
                errorCode = "stt_failed";
                errorMessage = ex.Message;
                return null;
            }

            var started = DateTime.UtcNow;
            string reason = "timeout";
            int effectiveStart = Math.Min(startTimeoutMs, maxMs);
            while (true)
            {
                PollControl();
                bool done;
                bool detected;
                string doneReason;
                string textNow;
                lock (stateLock)
                {
                    done = phraseDone;
                    detected = speechDetected;
                    doneReason = phraseReason;
                    textNow = recognizedText;
                }
                if (done)
                {
                    reason = textNow != null ? "recognized" : (doneReason ?? "rejected");
                    break;
                }
                if (stopRequested)
                {
                    reason = textNow != null ? "recognized" : "stopped";
                    break;
                }
                double elapsed = (DateTime.UtcNow - started).TotalMilliseconds;
                if (elapsed >= maxMs)
                {
                    reason = textNow != null ? "recognized" : "timeout";
                    break;
                }
                if (!detected && elapsed >= effectiveStart)
                {
                    reason = "no_speech";
                    break;
                }
                Thread.Sleep(20);
            }

            try { engine.RecognizeAsyncCancel(); } catch { }
            // Give the engine a brief moment to settle the cancellation; the
            // next RecognizeAsync call fails if the previous one is still active.
            try { completed.Wait(80); } catch { }

            string finalText = "";
            double confidence = 0;
            lock (stateLock)
            {
                if (recognizedText != null)
                {
                    finalText = recognizedText;
                    confidence = recognizedConfidence;
                    reason = "recognized";
                }
                else if (reason == "recognized")
                {
                    reason = "rejected";
                }
            }
            PollControl();
            var result = new Dictionary<string, object>();
            result["engine"] = "system.speech";
            result["backend"] = "windows-speech";
            result["language"] = language;
            result["recognizer"] = recognizerId;
            result["text"] = finalText;
            result["confidence"] = Math.Round(confidence, 4);
            result["reason"] = reason;
            result["elapsedMs"] = Math.Round((DateTime.UtcNow - started).TotalMilliseconds, 2);
            return result;
        }

        static void WriteResult(string id, Dictionary<string, object> result)
        {
            var payload = new Dictionary<string, object>();
            payload["id"] = id;
            payload["ok"] = true;
            payload["result"] = result;
            WriteLine(payload);
        }

        static void SendFailure(string id, string code, string message)
        {
            if (message == null) message = "Speech recognition failed.";
            if (message.Length > 300) message = message.Substring(0, 300);
            var payload = new Dictionary<string, object>();
            payload["id"] = id;
            payload["ok"] = false;
            payload["error"] = new Dictionary<string, object>
            {
                { "code", code },
                { "message", message }
            };
            WriteLine(payload);
        }

        static void WriteLine(object obj)
        {
            string line = json.Serialize(obj);
            lock (outputLock)
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        }

        static Dictionary<string, object> Parse(string raw)
        {
            try { return json.Deserialize<Dictionary<string, object>>(raw); }
            catch { return null; }
        }

        static string GetString(Dictionary<string, object> d, string key)
        {
            object value;
            if (d != null && d.TryGetValue(key, out value) && value != null)
            {
                return Convert.ToString(value, CultureInfo.InvariantCulture);
            }
            return null;
        }

        static int GetInt(Dictionary<string, object> d, string key, int fallback)
        {
            object value;
            if (d != null && d.TryGetValue(key, out value) && value != null)
            {
                try { return Convert.ToInt32(value, CultureInfo.InvariantCulture); } catch { }
            }
            return fallback;
        }

        static int Clamp(int value, int min, int max)
        {
            if (value < min) return min;
            if (value > max) return max;
            return value;
        }
    }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies 'System.Speech', 'System.Web.Extensions'
[SkyfallStt.Bridge]::Run()
