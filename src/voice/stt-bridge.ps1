# Skyfall local speech-to-text bridge (Windows PowerShell 5.1, stdio JSON lines).
# Uses the built-in System.Speech (SAPI) desktop recognizer on the default audio
# input. Audio is processed in memory only: never written to disk, never sent
# over the network.
#
# Protocol (one JSON object per line):
#   -> {"id":"1","op":"ping"}
#   <- {"id":"1","ok":true,"result":{...}}
#   -> {"id":"2","op":"listen","startTimeoutMs":8000,"maxMs":15000}
#   <- {"id":"2","ok":true,"result":{text,reason,confidence,elapsedMs,...}}
#   -> {"id":"3","op":"start","startTimeoutMs":0,"maxMs":0}   (continuous session)
#   <- {"id":"3","ok":true,"result":{"started":true,...}}
#   <- {"event":"stt","session":"3","type":"speech"|"partial"|"final"|"rejected"|"stopped"|"error",...}
#   -> {"id":"4","op":"stop"}
#   <- {"id":"4","ok":true,"result":{"stopped":true,...}}
#
# Design notes:
# - SpeechRecognitionRejected never ends a continuous session; noise or an
#   unrecognized phrase simply resets the utterance state and keeps listening.
# - Cancellation waits for RecognizeCompleted (with a hard fallback that
#   recreates the recognizer) so a new RecognizeAsync call never races a busy
#   engine ("Cannot start recognition while another session is active").
# - Events are written from SAPI callback threads through a single output lock.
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
        static readonly object stateLock = new object();
        static readonly JavaScriptSerializer json = new JavaScriptSerializer();
        static readonly BlockingCollection<string> lines = new BlockingCollection<string>();
        static readonly ManualResetEventSlim recognizeCompleted = new ManualResetEventSlim(false);

        static SpeechRecognitionEngine engine;
        static string initError;
        static string language = "";
        static string recognizerId = "";
        static bool audioBound;

        // Session state shared with the SAPI callback threads.
        static bool sessionActive;
        static bool continuous;
        static string sessionId;
        static DateTime sessionStart;
        static bool speechDetected;
        static DateTime lastPartialAt = DateTime.MinValue;
        static string lastPartialText = "";
        static string finalText;
        static double finalConfidence;
        static bool singleDone;
        static string singleReason;
        static bool cancelRequested;

        // Single-shot listen loop control (main thread only).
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
                CancelSessionAndWait(800);
                if (engine != null) engine.Dispose();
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
                CreateEngine(chosen);
            }
            catch (Exception ex)
            {
                initError = ex.Message;
                TryDisposeEngine();
            }
        }

        static void CreateEngine(RecognizerInfo info)
        {
            TryDisposeEngine();
            var next = new SpeechRecognitionEngine(info);
            next.LoadGrammar(new DictationGrammar());
            next.SpeechDetected += OnSpeechDetected;
            next.SpeechHypothesized += OnSpeechHypothesized;
            next.SpeechRecognized += OnSpeechRecognized;
            next.SpeechRecognitionRejected += OnSpeechRejected;
            next.RecognizeCompleted += OnRecognizeCompleted;
            engine = next;
            audioBound = false;
        }

        static void TryDisposeEngine()
        {
            try
            {
                if (engine != null)
                {
                    try { engine.RecognizeAsyncCancel(); } catch { }
                    engine.Dispose();
                }
            }
            catch { }
            engine = null;
            audioBound = false;
        }

        static void RecreateEngine()
        {
            var infos = SpeechRecognitionEngine.InstalledRecognizers();
            if (infos == null || infos.Count == 0)
            {
                initError = "No Windows speech recognizer is installed.";
                return;
            }
            RecognizerInfo chosen = infos[0];
            foreach (var info in infos)
            {
                if (string.Equals(info.Culture.Name, language, StringComparison.OrdinalIgnoreCase))
                {
                    chosen = info;
                    break;
                }
            }
            try
            {
                CreateEngine(chosen);
            }
            catch (Exception ex)
            {
                initError = ex.Message;
                engine = null;
                audioBound = false;
            }
        }

        static void OnSpeechDetected(object s, SpeechDetectedEventArgs e)
        {
            bool emit = false;
            string sid = null;
            lock (stateLock)
            {
                if (!sessionActive) return;
                if (!speechDetected)
                {
                    speechDetected = true;
                    emit = true;
                    sid = sessionId;
                }
            }
            if (emit)
            {
                EmitEvent(sid, "speech", null, 0, "speech");
            }
        }

        static void OnSpeechHypothesized(object s, SpeechHypothesizedEventArgs e)
        {
            string text = "";
            try
            {
                if (e.Result != null) text = (e.Result.Text ?? "").Trim();
            }
            catch { return; }
            if (text.Length == 0) return;
            if (text.Length > 1000) text = text.Substring(0, 1000);
            bool emit = false;
            string sid = null;
            lock (stateLock)
            {
                if (!sessionActive) return;
                speechDetected = true;
                double since = (DateTime.UtcNow - lastPartialAt).TotalMilliseconds;
                if (!string.Equals(text, lastPartialText, StringComparison.Ordinal) && since >= 90)
                {
                    lastPartialAt = DateTime.UtcNow;
                    lastPartialText = text;
                    emit = true;
                    sid = sessionId;
                }
            }
            if (emit)
            {
                EmitEvent(sid, "partial", text, 0, "partial");
            }
        }

        static void OnSpeechRecognized(object s, SpeechRecognizedEventArgs e)
        {
            string text = "";
            double confidence = 0;
            try
            {
                if (e.Result != null)
                {
                    text = (e.Result.Text ?? "").Trim();
                    confidence = e.Result.Confidence;
                }
            }
            catch { }
            if (text.Length > 1000) text = text.Substring(0, 1000);

            bool emitFinal = false;
            bool singleRejected = false;
            string sid = null;
            lock (stateLock)
            {
                if (!sessionActive) return;
                sid = sessionId;
                if (text.Length > 0)
                {
                    if (continuous)
                    {
                        speechDetected = false;
                        lastPartialText = "";
                        emitFinal = true;
                    }
                    else if (finalText == null)
                    {
                        finalText = text;
                        finalConfidence = confidence;
                        singleReason = "recognized";
                        singleDone = true;
                    }
                }
                else if (!continuous && finalText == null)
                {
                    singleReason = "rejected";
                    singleDone = true;
                    singleRejected = true;
                }
            }
            if (emitFinal)
            {
                EmitEvent(sid, "final", text, confidence, "recognized");
            }
            else if (singleRejected)
            {
                EmitEvent(sid, "rejected", "", 0, "rejected");
            }
        }

        static void OnSpeechRejected(object s, SpeechRecognitionRejectedEventArgs e)
        {
            bool emitRejected = false;
            string sid = null;
            lock (stateLock)
            {
                if (!sessionActive) return;
                sid = sessionId;
                if (continuous)
                {
                    // Noise or an unrecognized phrase: keep the session alive.
                    speechDetected = false;
                    lastPartialText = "";
                    emitRejected = true;
                }
                else if (finalText == null)
                {
                    singleReason = "rejected";
                    singleDone = true;
                }
            }
            if (emitRejected)
            {
                EmitEvent(sid, "rejected", "", 0, "rejected");
            }
        }

        static void OnRecognizeCompleted(object s, RecognizeCompletedEventArgs e)
        {
            try { recognizeCompleted.Set(); } catch { }
            bool emitError = false;
            string sid = null;
            string message = null;
            lock (stateLock)
            {
                if (sessionActive && !cancelRequested)
                {
                    // Recognition ended without a stop request (device removed,
                    // audio problem, ...). Tell the host so it can restart.
                    sessionActive = false;
                    emitError = true;
                    sid = sessionId;
                    if (e != null && e.Error != null) message = e.Error.Message;
                }
            }
            if (emitError)
            {
                EmitEvent(sid, "error", null, 0, "stt_stream_ended", message ?? "Speech recognition stream ended.");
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
                info["backend"] = "windows-speech";
                info["language"] = language;
                info["recognizer"] = recognizerId;
                info["available"] = initError == null;
                if (initError != null) info["error"] = initError;
                WriteResult(id, info);
                return;
            }
            if (op == "stop")
            {
                StopSession(id);
                return;
            }
            if (op == "start")
            {
                string errorCode;
                string errorMessage;
                bool started = StartSession(id, true, 0, 0, out errorCode, out errorMessage);
                if (!started)
                {
                    SendFailure(id, errorCode, errorMessage);
                    return;
                }
                var ack = new Dictionary<string, object>();
                ack["started"] = true;
                ack["engine"] = "system.speech";
                ack["backend"] = "windows-speech";
                ack["language"] = language;
                ack["recognizer"] = recognizerId;
                WriteResult(id, ack);
                return;
            }
            if (op != "listen")
            {
                SendFailure(id, "stt_bad_request", "Unknown operation.");
                return;
            }
            int startTimeoutMs = Clamp(GetInt(req, "startTimeoutMs", 6000), 500, 60000);
            int maxMs = Clamp(GetInt(req, "maxMs", 15000), 500, 120000);
            RunSingleListen(id, startTimeoutMs, maxMs);
        }

        static void StopSession(string replyId)
        {
            bool hadSession;
            string sid;
            lock (stateLock)
            {
                hadSession = sessionActive;
                sid = sessionId;
            }
            bool cancelled = CancelSessionAndWait(1200);
            if (hadSession)
            {
                EmitEvent(sid, "stopped", null, 0, "stopped");
            }
            var stopped = new Dictionary<string, object>();
            stopped["stopped"] = true;
            stopped["idle"] = !hadSession;
            stopped["clean"] = cancelled;
            WriteResult(replyId, stopped);
        }

        static bool StartSession(string id, bool isContinuous, int startTimeoutMs, int maxMs, out string errorCode, out string errorMessage)
        {
            errorCode = null;
            errorMessage = null;
            if (initError != null || engine == null)
            {
                // One recovery attempt: a prior cancellation may have disposed
                // the recognizer. Recreate it before giving up.
                if (initError == null)
                {
                    RecreateEngine();
                }
                if (initError != null || engine == null)
                {
                    errorCode = "stt_unavailable";
                    errorMessage = initError ?? "Speech recognizer is not initialized.";
                    return false;
                }
            }

            bool busy;
            lock (stateLock) { busy = sessionActive; }
            if (busy)
            {
                CancelSessionAndWait(1200);
            }

            bool recognizeStarted = false;
            for (int attempt = 0; attempt < 2 && !recognizeStarted; attempt++)
            {
                if (engine == null)
                {
                    RecreateEngine();
                    if (engine == null) break;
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
                        return false;
                    }
                }
                recognizeCompleted.Reset();
                lock (stateLock)
                {
                    sessionId = id;
                    continuous = isContinuous;
                    sessionStart = DateTime.UtcNow;
                    speechDetected = false;
                    lastPartialAt = DateTime.MinValue;
                    lastPartialText = "";
                    finalText = null;
                    finalConfidence = 0;
                    singleDone = false;
                    singleReason = null;
                    cancelRequested = false;
                    sessionActive = true;
                }
                try
                {
                    engine.RecognizeAsync(RecognizeMode.Multiple);
                    recognizeStarted = true;
                }
                catch (Exception ex)
                {
                    lock (stateLock) { sessionActive = false; }
                    if (attempt == 0)
                    {
                        // A busy/invalid engine state is recovered by a fresh
                        // recognizer instead of failing the listen request.
                        RecreateEngine();
                        if (engine != null && language.Length > 0)
                        {
                            // RecreateEngine keeps handlers; audio must be bound again.
                            audioBound = false;
                        }
                        errorCode = "stt_failed";
                        errorMessage = ex.Message;
                    }
                    else
                    {
                        errorCode = "stt_failed";
                        errorMessage = ex.Message;
                    }
                }
            }
            if (!recognizeStarted) return false;
            errorCode = null;
            errorMessage = null;
            return true;
        }

        static bool CancelSessionAndWait(int waitMs)
        {
            SpeechRecognitionEngine current;
            bool wasActive;
            lock (stateLock)
            {
                wasActive = sessionActive;
                cancelRequested = true;
                current = engine;
                sessionActive = false;
            }
            if (current == null) return true;
            if (!wasActive)
            {
                // Nothing is running; make sure a stale engine is not mid-start.
                return true;
            }
            try { current.RecognizeAsyncCancel(); } catch { }
            bool settled = false;
            try { settled = recognizeCompleted.Wait(waitMs); } catch { }
            if (!settled)
            {
                // The engine did not acknowledge cancellation in time. Drop it
                // so the next session starts on a fresh recognizer instead of
                // racing a busy one.
                lock (stateLock) { engine = null; }
                try { current.Dispose(); } catch { }
                audioBound = false;
                return false;
            }
            return true;
        }

        static void RunSingleListen(string id, int startTimeoutMs, int maxMs)
        {
            stopRequested = false;
            stopId = null;
            string errorCode;
            string errorMessage;
            bool started = StartSession(id, false, startTimeoutMs, maxMs, out errorCode, out errorMessage);
            Dictionary<string, object> result = null;
            if (!started)
            {
                SendFailure(id, errorCode, errorMessage);
                if (stopId != null)
                {
                    var stoppedAck = new Dictionary<string, object>();
                    stoppedAck["stopped"] = true;
                    stoppedAck["idle"] = true;
                    WriteResult(stopId, stoppedAck);
                    stopId = null;
                }
                stopRequested = false;
                return;
            }

            var begin = DateTime.UtcNow;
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
                    done = singleDone;
                    detected = speechDetected;
                    doneReason = singleReason;
                    textNow = finalText;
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
                double elapsed = (DateTime.UtcNow - begin).TotalMilliseconds;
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

            CancelSessionAndWait(1200);

            string text = "";
            double confidence = 0;
            lock (stateLock)
            {
                if (finalText != null)
                {
                    text = finalText;
                    confidence = finalConfidence;
                    reason = "recognized";
                }
                else if (reason == "recognized")
                {
                    reason = "rejected";
                }
            }
            PollControl();
            result = new Dictionary<string, object>();
            result["engine"] = "system.speech";
            result["backend"] = "windows-speech";
            result["language"] = language;
            result["recognizer"] = recognizerId;
            result["text"] = text;
            result["confidence"] = Math.Round(confidence, 4);
            result["reason"] = reason;
            result["elapsedMs"] = Math.Round((DateTime.UtcNow - begin).TotalMilliseconds, 2);
            WriteResult(id, result);

            if (stopId != null)
            {
                var stopped = new Dictionary<string, object>();
                stopped["stopped"] = true;
                stopped["idle"] = false;
                WriteResult(stopId, stopped);
                stopId = null;
            }
            stopRequested = false;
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
                if (req == null) continue;
                string op = GetString(req, "op");
                if (op == "stop")
                {
                    stopRequested = true;
                    if (stopId == null) stopId = GetString(req, "id");
                }
                else if (op == "ping")
                {
                    var info = new Dictionary<string, object>();
                    info["engine"] = "system.speech";
                    info["backend"] = "windows-speech";
                    info["language"] = language;
                    info["recognizer"] = recognizerId;
                    info["available"] = initError == null;
                    WriteResult(GetString(req, "id"), info);
                }
                // Other requests (start/listen) are intentionally ignored while
                // a single-shot listen is active; Node serializes listen calls.
            }
        }

        static void EmitEvent(string session, string type, string text, double confidence, string reason)
        {
            EmitEvent(session, type, text, confidence, reason, null);
        }

        static void EmitEvent(string session, string type, string text, double confidence, string reason, string message)
        {
            var payload = new Dictionary<string, object>();
            payload["event"] = "stt";
            payload["session"] = session;
            payload["type"] = type;
            payload["engine"] = "system.speech";
            payload["backend"] = "windows-speech";
            payload["language"] = language;
            if (text != null) payload["text"] = text;
            if (type == "final") payload["confidence"] = Math.Round(confidence, 4);
            if (reason != null) payload["reason"] = reason;
            if (message != null) payload["message"] = message;
            if (sessionStart != default(DateTime) && (type == "final" || type == "rejected"))
            {
                payload["elapsedMs"] = Math.Round((DateTime.UtcNow - sessionStart).TotalMilliseconds, 2);
            }
            WriteLine(payload);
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
                try
                {
                    Console.Out.WriteLine(line);
                    Console.Out.Flush();
                }
                catch { }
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
