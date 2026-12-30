using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

namespace Skyfall.Helper;

internal static class Capture
{
    public static Dictionary<string, object> Screenshot(IntPtr hwnd, int? rx, int? ry, int? rw, int? rh, int maxWidth, int quality, string format, string path)
    {
        var (vx, vy, vw, vh) = Input.VirtualScreen();
        int x = vx, y = vy, w = vw, h = vh;

        if (hwnd != IntPtr.Zero)
        {
            if (!Native.IsWindow(hwnd)) throw new InvalidOperationException("Window is no longer open.");
            if (Native.IsIconic(hwnd)) throw new InvalidOperationException("The window is minimized.");
            var r = Native.GetWindowFrameBounds(hwnd);
            x = r.Left; y = r.Top; w = r.Width; h = r.Height;
        }
        else if (rx.HasValue && ry.HasValue && rw.HasValue && rh.HasValue)
        {
            x = rx.Value; y = ry.Value; w = rw.Value; h = rh.Value;
        }

        // Clip to the virtual screen for normal captures (never for raw region clipping beyond it).
        int cx1 = Math.Max(x, vx), cy1 = Math.Max(y, vy);
        int cx2 = Math.Min(x + w, vx + vw), cy2 = Math.Min(y + h, vy + vh);
        if (cx2 - cx1 < 2 || cy2 - cy1 < 2) throw new InvalidOperationException("The capture region is empty or outside the screen.");
        int cx = cx1, cy = cy1, cw = cx2 - cx1, ch = cy2 - cy1;

        using var full = new Bitmap(cw, ch, PixelFormat.Format24bppRgb);
        using (var g = Graphics.FromImage(full))
        {
            g.CopyFromScreen(cx, cy, 0, 0, new Size(cw, ch), CopyPixelOperation.SourceCopy);
        }

        if (!string.IsNullOrWhiteSpace(path))
        {
            var dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            full.Save(path, ImageFormat.Png);
            return new Dictionary<string, object>
            {
                ["path"] = path, ["width"] = cw, ["height"] = ch,
                ["region"] = new Dictionary<string, object> { ["x"] = cx, ["y"] = cy, ["width"] = cw, ["height"] = ch }
            };
        }

        int outW = cw, outH = ch;
        if (maxWidth > 0 && cw > maxWidth)
        {
            outW = maxWidth;
            outH = Math.Max(1, (int)Math.Round((double)ch * maxWidth / cw));
        }

        Bitmap target = full;
        Bitmap scaled = null;
        if (outW != cw || outH != ch)
        {
            scaled = new Bitmap(outW, outH, PixelFormat.Format24bppRgb);
            using var g = Graphics.FromImage(scaled);
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.DrawImage(full, new Rectangle(0, 0, outW, outH));
            target = scaled;
        }

        try
        {
            bool png = string.Equals(format, "png", StringComparison.OrdinalIgnoreCase);
            string mime = png ? "image/png" : "image/jpeg";
            using var ms = new MemoryStream();
            if (png)
            {
                target.Save(ms, ImageFormat.Png);
            }
            else
            {
                var codec = Array.Find(ImageCodecInfo.GetImageEncoders(), c => c.MimeType == "image/jpeg") ?? ImageCodecInfo.GetImageEncoders()[1];
                using var encParams = new EncoderParameters(1);
                encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Clamp(quality, 20, 100));
                target.Save(ms, codec, encParams);
            }
            return new Dictionary<string, object>
            {
                ["mime"] = mime,
                ["base64"] = Convert.ToBase64String(ms.ToArray()),
                ["width"] = outW,
                ["height"] = outH,
                ["region"] = new Dictionary<string, object> { ["x"] = cx, ["y"] = cy, ["width"] = cw, ["height"] = ch }
            };
        }
        finally
        {
            scaled?.Dispose();
        }
    }
}
