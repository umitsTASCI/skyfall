namespace Skyfall.Helper;

/// <summary>Windows SAPI speech through COM. No extra packages; uses the installed system voices.</summary>
internal static class Speech
{
    private static readonly object Gate = new();
    private static dynamic _voice;

    private static dynamic Voice()
    {
        if (_voice == null)
        {
            var type = Type.GetTypeFromProgID("SAPI.SpVoice");
            if (type == null) throw new InvalidOperationException("Windows Speech (SAPI) is not available on this PC.");
            _voice = Activator.CreateInstance(type);
            if (_voice == null) throw new InvalidOperationException("Windows Speech (SAPI) could not start.");
        }
        return _voice;
    }

    public static List<string> Voices()
    {
        var names = new List<string>();
        lock (Gate)
        {
            dynamic v = Voice();
            dynamic tokens = v.GetVoices("", "");
            int count = (int)tokens.Count;
            for (int i = 0; i < count; i++)
            {
                dynamic tok = tokens.Item(i);
                string desc = (string)tok.GetDescription();
                if (!string.IsNullOrWhiteSpace(desc)) names.Add(desc);
            }
        }
        return names;
    }

    public static void Speak(string text, string voiceName, int rate)
    {
        if (string.IsNullOrWhiteSpace(text)) return;
        if (text.Length > 4000) text = text[..4000];
        lock (Gate)
        {
            dynamic v = Voice();
            try { v.Rate = Math.Clamp(rate, -10, 10); } catch { }
            try { v.Volume = 100; } catch { }
            if (!string.IsNullOrWhiteSpace(voiceName))
            {
                try
                {
                    dynamic tokens = v.GetVoices("", "");
                    int count = (int)tokens.Count;
                    for (int i = 0; i < count; i++)
                    {
                        dynamic tok = tokens.Item(i);
                        string desc = (string)tok.GetDescription();
                        if (string.Equals(desc, voiceName, StringComparison.OrdinalIgnoreCase))
                        {
                            v.Voice = tok;
                            break;
                        }
                    }
                }
                catch { }
            }
            v.Speak("", 3);   // SVSFPurgeBeforeSpeak | SVSFlagsAsync
            v.Speak(text, 1); // SVSFlagsAsync
        }
    }

    public static void Stop()
    {
        lock (Gate)
        {
            try { Voice().Speak("", 3); } catch { }
        }
    }
}
