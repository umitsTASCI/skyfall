using System.Diagnostics;
using System.Windows.Automation;

namespace Skyfall.Helper;

internal sealed class HelperException : Exception
{
    public string Code { get; }
    public HelperException(string code, string message) : base(message) { Code = code; }
}

internal sealed class CachedEl
{
    public string Id = "";
    public int Num;
    public AutomationElement Element = null!;
    public string Role = "";
    public string Name = "";
    public string Value = "";
    public int X, Y, W, H;
    public bool Enabled, Focused, Password, IsReadOnly;
    public List<string> Patterns = new();
}

internal static class Uia
{
    private static readonly List<CachedEl> _cache = new();
    private static readonly Dictionary<string, CachedEl> _byId = new(StringComparer.OrdinalIgnoreCase);

    private static readonly HashSet<string> InteractiveRoles = new(StringComparer.OrdinalIgnoreCase)
    {
        "Button", "CheckBox", "RadioButton", "ComboBox", "Edit", "Hyperlink", "ListItem", "MenuItem",
        "TabItem", "TreeItem", "Slider", "Spinner", "SplitButton", "DataItem", "Thumb"
    };
    private static readonly HashSet<string> ProbeRoles = new(StringComparer.OrdinalIgnoreCase) { "Custom", "Pane", "Group", "Image" };

    public static List<CachedEl> Cache => _cache;

    private static string RoleOf(ControlType ct)
    {
        var n = ct?.ProgrammaticName ?? "Custom";
        if (n.StartsWith("ControlType.", StringComparison.Ordinal)) n = n["ControlType.".Length..];
        return n;
    }

    private static string Clean(string s, int max = 200)
    {
        if (string.IsNullOrEmpty(s)) return "";
        s = s.Replace("\r", " ").Replace("\n", " ").Replace("\t", " ");
        s = string.Join(" ", s.Split(' ', StringSplitOptions.RemoveEmptyEntries));
        return s.Length > max ? s[..(max - 1)] + "…" : s;
    }

    public static Dictionary<string, object> Scan(IntPtr hwnd, int maxElements, bool includeText)
    {
        var sw = Stopwatch.StartNew();
        if (hwnd == IntPtr.Zero) hwnd = Input.ForegroundWindow();
        if (hwnd != IntPtr.Zero) hwnd = Native.GetAncestor(hwnd, Native.GA_ROOT);

        string title = hwnd != IntPtr.Zero ? Native.GetWindowTitle(hwnd) : "";
        uint pid = hwnd != IntPtr.Zero ? Input.WindowPid(hwnd) : 0;
        string process = pid != 0 ? Native.GetProcessName(pid) : "";

        AutomationElement root = null;
        if (hwnd != IntPtr.Zero)
        {
            if (!Native.IsWindow(hwnd)) throw new HelperException("window-gone", "The window is no longer open.");
            if (Native.IsIconic(hwnd)) throw new HelperException("window-minimized", "The window is minimized. Restore it first, or unbind it and act on the visible app.");
            try { root = AutomationElement.FromHandle(hwnd); } catch { root = null; }
            if (root == null) throw new HelperException("window-gone", "The window could not be read through accessibility.");
        }
        else
        {
            try { root = AutomationElement.RootElement; } catch { root = null; }
        }

        _cache.Clear();
        _byId.Clear();
        var texts = new List<string>();
        var textSet = new HashSet<string>(StringComparer.Ordinal);
        var candidates = new List<CachedEl>();
        bool truncated = false;

        if (root == null)
        {
            return Snapshot(hwnd, title, process, truncated, texts, sw.ElapsedMilliseconds);
        }

        var (vx, vy, vw, vh) = Input.VirtualScreen();
        var walker = TreeWalker.ControlViewWalker;
        var stack = new Stack<(AutomationElement el, int depth)>();
        var rootChildren = new List<AutomationElement>();
        try
        {
            var c = walker.GetFirstChild(root);
            while (c != null && rootChildren.Count < 120) { rootChildren.Add(c); try { c = walker.GetNextSibling(c); } catch { break; } }
            for (int i = rootChildren.Count - 1; i >= 0; i--) stack.Push((rootChildren[i], 1));
        }
        catch { }

        // Window rectangle for relative-size heuristics.
        double rootW = 0, rootH = 0;
        try
        {
            var rr = root.Current.BoundingRectangle;
            if (!rr.IsEmpty) { rootW = rr.Width; rootH = rr.Height; }
        }
        catch { }

        int visited = 0;
        const int maxVisited = 1500;
        const int maxDepth = 16;
        const long budgetMs = 1300;
        bool stopProbing = false;
        string docText = null;

        while (stack.Count > 0)
        {
            if (visited >= maxVisited || sw.ElapsedMilliseconds > budgetMs) { truncated = true; break; }
            var (el, depth) = stack.Pop();
            visited++;

            ControlType ct = null;
            System.Windows.Rect r = System.Windows.Rect.Empty;
            bool offscreen = false;
            try { ct = el.Current.ControlType; } catch { continue; }
            try { r = el.Current.BoundingRectangle; } catch { continue; }
            try { offscreen = el.Current.IsOffscreen; } catch { offscreen = false; }

            string role = RoleOf(ct);
            bool validBounds = !r.IsEmpty && !double.IsInfinity(r.X) && !double.IsInfinity(r.Y) && r.Width >= 2 && r.Height >= 2 &&
                               r.X + r.Width > vx && r.X < vx + vw && r.Y + r.Height > vy && r.Y < vy + vh;

            if (!offscreen && validBounds)
            {
                bool interactive = false;
                string name = "";
                try { name = Clean(el.Current.Name ?? ""); } catch { }

                if (InteractiveRoles.Contains(role)) interactive = true;
                else if (role == "Document")
                {
                    // Read document text once for context (read-only models rely on it).
                    if (includeText && docText == null && el.TryGetCurrentPattern(TextPattern.Pattern, out var tpObj))
                    {
                        try
                        {
                            var tp = (TextPattern)tpObj;
                            docText = tp.DocumentRange.GetText(2500);
                        }
                        catch { }
                    }
                }
                else if (ProbeRoles.Contains(role) && !stopProbing && name.Length > 0 && r.Width >= 10 && r.Height >= 10)
                {
                    double frac = rootW > 0 && rootH > 0 ? (r.Width * r.Height) / (rootW * rootH) : 0;
                    if (frac < 0.7 && name.Length > 0)
                    {
                        if (el.TryGetCurrentPattern(InvokePattern.Pattern, out _) ||
                            el.TryGetCurrentPattern(TogglePattern.Pattern, out _) ||
                            el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out _) ||
                            el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out _))
                        {
                            interactive = true;
                        }
                    }
                    if (sw.ElapsedMilliseconds > budgetMs / 2) stopProbing = true;
                }

                if (interactive)
                {
                    var c = new CachedEl
                    {
                        Element = el, Role = role, Name = name,
                        X = (int)Math.Round(r.X), Y = (int)Math.Round(r.Y), W = (int)Math.Round(r.Width), H = (int)Math.Round(r.Height)
                    };
                    try { c.Enabled = el.Current.IsEnabled; } catch { c.Enabled = true; }
                    try { c.Focused = el.Current.HasKeyboardFocus; } catch { c.Focused = false; }
                    try { c.Password = el.Current.IsPassword; } catch { c.Password = false; }
                    c.Patterns = PatternsOf(el, role);
                    if (el.TryGetCurrentPattern(ValuePattern.Pattern, out var vpObj))
                    {
                        try
                        {
                            var vp = (ValuePattern)vpObj;
                            c.IsReadOnly = vp.Current.IsReadOnly;
                            if (!c.Password) c.Value = Clean(vp.Current.Value ?? "", 240);
                        }
                        catch { }
                    }
                    candidates.Add(c);
                }
                else if (includeText && (role == "Text" || role == "Heading" || role == "Header" || role == "ToolTip"))
                {
                    if (name.Length >= 1 && name.Length <= 160 && textSet.Add(name) && texts.Count < 90)
                        texts.Add(name);
                }
            }

            if (depth < maxDepth)
            {
                List<AutomationElement> kids = null;
                try
                {
                    var first = walker.GetFirstChild(el);
                    if (first != null)
                    {
                        kids = new List<AutomationElement>();
                        var k = first;
                        while (k != null && kids.Count < 80)
                        {
                            kids.Add(k);
                            try { k = walker.GetNextSibling(k); } catch { break; }
                        }
                    }
                }
                catch { kids = null; }
                if (kids != null)
                {
                    for (int i = kids.Count - 1; i >= 0; i--) stack.Push((kids[i], depth + 1));
                }
            }
        }

        // Spatial (top-left to bottom-right) ordering makes numbering predictable for people and models.
        candidates.Sort((a, b) =>
        {
            int ay = a.Y / 12, by = b.Y / 12;
            int cmp = ay.CompareTo(by);
            if (cmp != 0) return cmp;
            cmp = a.X.CompareTo(b.X);
            if (cmp != 0) return cmp;
            return a.Y.CompareTo(b.Y);
        });

        // Remove exact duplicates (same role/name/position).
        var seen = new HashSet<string>(StringComparer.Ordinal);
        int num = 0;
        int limit = Math.Clamp(maxElements, 10, 260);
        foreach (var c in candidates)
        {
            string key = $"{c.Role}|{c.Name}|{c.X}|{c.Y}|{c.W}|{c.H}";
            if (!seen.Add(key)) continue;
            if (num >= limit) { truncated = true; break; }
            num++;
            c.Num = num;
            c.Id = "n" + num.ToString();
            _cache.Add(c);
            _byId[c.Id] = c;
        }

        if (!string.IsNullOrWhiteSpace(docText))
        {
            string cleaned = Clean(docText, 2500);
            if (cleaned.Length > 0) texts.Insert(0, "[Document] " + cleaned);
        }

        return Snapshot(hwnd, title, process, truncated, texts, sw.ElapsedMilliseconds);
    }

    private static Dictionary<string, object> Snapshot(IntPtr hwnd, string title, string process, bool truncated, List<string> texts, long ms)
    {
        var list = new List<Dictionary<string, object>>();
        foreach (var c in _cache)
        {
            var d = new Dictionary<string, object>
            {
                ["id"] = c.Id, ["num"] = c.Num, ["role"] = c.Role, ["name"] = c.Name,
                ["bounds"] = new Dictionary<string, object> { ["x"] = c.X, ["y"] = c.Y, ["width"] = c.W, ["height"] = c.H },
                ["enabled"] = c.Enabled, ["focused"] = c.Focused, ["password"] = c.Password, ["patterns"] = c.Patterns
            };
            if (!string.IsNullOrEmpty(c.Value)) d["value"] = c.Value;
            list.Add(d);
        }
        var result = new Dictionary<string, object>
        {
            ["hwnd"] = hwnd != IntPtr.Zero ? "0x" + hwnd.ToInt64().ToString("X") : null,
            ["title"] = title, ["process"] = process,
            ["elements"] = list, ["texts"] = texts,
            ["focused"] = FocusedInfoDict(),
            ["truncated"] = truncated, ["scanMs"] = ms,
        };
        return result;
    }

    private static List<string> PatternsOf(AutomationElement el, string role)
    {
        var list = new List<string>();
        void Check(AutomationPattern p, string name)
        {
            try { if (el.TryGetCurrentPattern(p, out _)) list.Add(name); } catch { }
        }
        Check(InvokePattern.Pattern, "invoke");
        Check(ValuePattern.Pattern, "value");
        Check(TogglePattern.Pattern, "toggle");
        Check(SelectionItemPattern.Pattern, "select");
        Check(ExpandCollapsePattern.Pattern, "expand");
        Check(ScrollItemPattern.Pattern, "scrollItem");
        Check(ScrollPattern.Pattern, "scroll");
        return list;
    }

    public static Dictionary<string, object> FocusedInfoDict()
    {
        try
        {
            var f = AutomationElement.FocusedElement;
            if (f == null) return null;
            string role = RoleOf(f.Current.ControlType);
            bool pw = false;
            try { pw = f.Current.IsPassword; } catch { }
            string value = null;
            if (f.TryGetCurrentPattern(ValuePattern.Pattern, out var vpObj))
            {
                try
                {
                    var vp = (ValuePattern)vpObj;
                    value = pw ? "••••" : Clean(vp.Current.Value ?? "", 160);
                }
                catch { }
            }
            string hwnd = null;
            try { hwnd = "0x" + f.Current.NativeWindowHandle.ToString("X"); } catch { }
            return new Dictionary<string, object>
            {
                ["role"] = role, ["name"] = Clean(f.Current.Name ?? "", 120), ["value"] = value,
                ["password"] = pw, ["hwnd"] = hwnd
            };
        }
        catch
        {
            return null;
        }
    }

    public static CachedEl Resolve(string id)
    {
        if (string.IsNullOrWhiteSpace(id)) throw new HelperException("bad-element", "No element id was given.");
        if (!_byId.TryGetValue(id.Trim(), out var c))
            throw new HelperException("stale-element", $"Element '{id}' is not in the latest scan. Call look again and use a fresh id.");
        return c;
    }

    public static (int x, int y, int w, int h) BoundsOf(CachedEl c)
    {
        try
        {
            var r = c.Element.Current.BoundingRectangle;
            if (!r.IsEmpty && r.Width >= 1 && r.Height >= 1)
                return ((int)Math.Round(r.X), (int)Math.Round(r.Y), (int)Math.Round(r.Width), (int)Math.Round(r.Height));
        }
        catch
        {
            throw new HelperException("stale-element", $"Element '{c.Id}' is no longer available. Call look again.");
        }
        return (c.X, c.Y, c.W, c.H);
    }

    public static (int x, int y) CenterOf(CachedEl c)
    {
        var (x, y, w, h) = BoundsOf(c);
        return (x + w / 2, y + h / 2);
    }

    // ---- Background (accessibility pattern) actions ---------------------------

    public static Dictionary<string, object> InvokeElement(CachedEl c)
    {
        string method = null;
        try
        {
            if (c.Element.TryGetCurrentPattern(InvokePattern.Pattern, out var invokeObj))
            {
                ((InvokePattern)invokeObj).Invoke();
                method = "invoke";
            }
            else if (c.Element.TryGetCurrentPattern(TogglePattern.Pattern, out var toggleObj))
            {
                ((TogglePattern)toggleObj).Toggle();
                method = "toggle";
            }
            else if (c.Element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var selObj))
            {
                ((SelectionItemPattern)selObj).Select();
                method = "select";
            }
            else if (c.Element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out var expObj))
            {
                var ec = (ExpandCollapsePattern)expObj;
                if (ec.Current.ExpandCollapseState == ExpandCollapseState.Expanded) ec.Collapse(); else ec.Expand();
                method = "expand";
            }
            else if (c.Element.TryGetCurrentPattern(ValuePattern.Pattern, out _))
            {
                throw new HelperException("no-background-action", $"'{c.Name}' is a text field, not a button. Use type_text to fill it.");
            }
            else
            {
                throw new HelperException("no-background-action", $"'{c.Name}' ({c.Role}) does not support a background action. Switch to Drive mode to click it directly.");
            }
        }
        catch (HelperException) { throw; }
        catch (ElementNotAvailableException) { throw new HelperException("stale-element", "The control changed or disappeared. Call look again."); }
        catch (Exception ex) { throw new HelperException("action-failed", $"The control did not accept the action: {ex.Message}"); }
        return new Dictionary<string, object> { ["method"] = method, ["element"] = c.Id, ["name"] = c.Name };
    }

    public static Dictionary<string, object> SetValue(CachedEl c, string text)
    {
        if (c.Password) throw new HelperException("secure-field", "Skyfall never fills password fields on its own in the background.");
        if (!c.Element.TryGetCurrentPattern(ValuePattern.Pattern, out var vpObj))
            throw new HelperException("no-background-action", $"'{c.Name}' ({c.Role}) does not accept text through accessibility. Switch to Drive mode to type into it.");
        try
        {
            var vp = (ValuePattern)vpObj;
            if (vp.Current.IsReadOnly) throw new HelperException("read-only", $"'{c.Name}' is read-only.");
            vp.SetValue(text);
        }
        catch (HelperException) { throw; }
        catch (ElementNotAvailableException) { throw new HelperException("stale-element", "The control changed or disappeared. Call look again."); }
        catch (Exception ex) { throw new HelperException("action-failed", $"Could not set the text: {ex.Message}"); }

        string readBack = null;
        try { readBack = ((ValuePattern)vpObj).Current.Value; } catch { }
        return new Dictionary<string, object> { ["method"] = "value", ["element"] = c.Id, ["value"] = Clean(readBack ?? "", 160) };
    }

    public static Dictionary<string, object> ScrollBackground(string direction, int amount, CachedEl target)
    {
        AutomationElement el = target?.Element ?? null;
        if (el == null)
        {
            IntPtr fg = Input.ForegroundWindow();
            if (fg == IntPtr.Zero) throw new HelperException("no-window", "No foreground window to scroll.");
            el = AutomationElement.FromHandle(Native.GetAncestor(fg, Native.GA_ROOT));
        }
        // Climb to the nearest ancestor that can scroll.
        AutomationElement scrollable = null;
        AutomationElement cur = el;
        for (int i = 0; i < 7 && cur != null; i++)
        {
            if (cur.TryGetCurrentPattern(ScrollPattern.Pattern, out _)) { scrollable = cur; break; }
            try { cur = TreeWalker.ControlViewWalker.GetParent(cur); } catch { break; }
        }
        if (scrollable == null || !scrollable.TryGetCurrentPattern(ScrollPattern.Pattern, out var spObj))
            throw new HelperException("no-background-action", "No scrollable control was found for this target. Switch to Drive mode to scroll with the mouse wheel.");
        var sp = (ScrollPattern)spObj;
        bool vertical = direction == "up" || direction == "down";
        bool positive = direction == "down" || direction == "right";
        ScrollAmount amt = amount <= 2 ? ScrollAmount.SmallIncrement : ScrollAmount.LargeIncrement;
        if (amount <= 2)
        {
            for (int i = 0; i < amount; i++)
                sp.Scroll(vertical ? ScrollAmount.NoAmount : (positive ? amt : (amt == ScrollAmount.SmallIncrement ? ScrollAmount.SmallDecrement : ScrollAmount.LargeDecrement)),
                          vertical ? (positive ? amt : (amt == ScrollAmount.SmallIncrement ? ScrollAmount.SmallDecrement : ScrollAmount.LargeDecrement)) : ScrollAmount.NoAmount);
        }
        else
        {
            ScrollAmount big = positive ? ScrollAmount.LargeIncrement : ScrollAmount.LargeDecrement;
            sp.Scroll(vertical ? ScrollAmount.NoAmount : big, vertical ? big : ScrollAmount.NoAmount);
        }
        return new Dictionary<string, object> { ["method"] = "scroll-pattern", ["direction"] = direction };
    }
}
