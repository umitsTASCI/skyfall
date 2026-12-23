using System.Runtime.InteropServices;
using SharpGen.Runtime;
using Vortice.Direct3D;
using Vortice.Direct3D11;
using Vortice.DXGI;
using D3D11MapFlags = Vortice.Direct3D11.MapFlags;
using DxgiResultCode = Vortice.DXGI.ResultCode;

namespace Skyfall.Helper;

internal sealed class DxgiLostException : Exception
{
    public DxgiLostException(string message) : base(message) { }
}

// Desktop Duplication (DXGI) capture backend. Copies the latest presented
// desktop frame to a staging texture, maps it once and scales directly from
// the mapped GPU row (BGRA) into a reusable target buffer. The last scaled
// frame is kept so a static or slow-changing desktop costs no GPU work.
internal sealed class DxgiCapture : IDisposable
{
    private static readonly FeatureLevel[] FeatureLevels =
    {
        FeatureLevel.Level_11_1,
        FeatureLevel.Level_11_0,
        FeatureLevel.Level_10_1,
        FeatureLevel.Level_10_0,
    };

    private ID3D11Device? _device;
    private ID3D11DeviceContext? _context;
    private IDXGIOutputDuplication? _duplication;
    private ID3D11Texture2D? _staging;
    private int _frameW;
    private int _frameH;
    private bool _hasFrame;

    private byte[]? _scaled;
    private int _scaledW;
    private int _scaledH;
    private double _scaledScale = -1;

    private int _mapDstW = -1;
    private int _mapDstH = -1;
    private int _mapSrcW = -1;
    private int[] _x0 = Array.Empty<int>();
    private int[] _x1 = Array.Empty<int>();
    private int[] _xf = Array.Empty<int>();

    public bool HasFrame => _hasFrame;
    public int FrameWidth => _frameW;
    public int FrameHeight => _frameH;
    public int OutputWidth => _scaledW;
    public int OutputHeight => _scaledH;

    public static DxgiCapture? TryCreate()
    {
        IDXGIFactory1? factory = null;
        try
        {
            factory = DXGI.CreateDXGIFactory1<IDXGIFactory1>();
            for (uint a = 0; a < 16; a++)
            {
                IDXGIAdapter1? adapter = null;
                Result adapterResult;
                try
                {
                    adapterResult = factory.EnumAdapters1(a, out adapter);
                }
                catch
                {
                    break;
                }
                if (adapterResult.Failure || adapter is null) break;
                try
                {
                    for (uint o = 0; o < 8; o++)
                    {
                        IDXGIOutput? output = null;
                        Result outputResult;
                        try
                        {
                            outputResult = adapter.EnumOutputs(o, out output);
                        }
                        catch
                        {
                            break;
                        }
                        if (outputResult.Failure || output is null) break;
                        try
                        {
                            ID3D11Device? device = null;
                            try
                            {
                                Result deviceResult = D3D11.D3D11CreateDevice(
                                    adapter,
                                    DriverType.Unknown,
                                    DeviceCreationFlags.BgraSupport,
                                    FeatureLevels,
                                    out device);
                                if (deviceResult.Failure || device is null) continue;
                                using IDXGIOutput1 output1 = output.QueryInterface<IDXGIOutput1>();
                                IDXGIOutputDuplication duplication;
                                try
                                {
                                    duplication = output1.DuplicateOutput(device);
                                }
                                catch
                                {
                                    continue;
                                }
                                DxgiCapture capture = new()
                                {
                                    _device = device,
                                    _context = device.ImmediateContext,
                                    _duplication = duplication,
                                };
                                device = null;
                                return capture;
                            }
                            finally
                            {
                                device?.Dispose();
                            }
                        }
                        catch
                        {
                            // Try the next output/adapter.
                        }
                        finally
                        {
                            output.Dispose();
                        }
                    }
                }
                finally
                {
                    adapter.Dispose();
                }
            }
        }
        catch
        {
            // Fall back to GDI capture.
        }
        finally
        {
            factory?.Dispose();
        }
        return null;
    }

    // Returns the latest scaled BGRA frame, or null when no frame has been
    // captured yet. On a timeout the previously scaled frame is returned and
    // 'fresh' is false. Throws DxgiLostException when duplicateOutput must be
    // recreated (display change, lock screen, GPU reset).
    public byte[]? CaptureFrame(double scale, int timeoutMs, out bool fresh)
    {
        fresh = false;
        if (_duplication is null || _context is null || _device is null)
            throw new DxgiLostException("DXGI capture is not initialized.");

        uint waitMs = (uint)Math.Max(0, timeoutMs);

        IDXGIResource? resource = null;
        bool acquired = false;
        try
        {
            Result result;
            try
            {
                result = _duplication.AcquireNextFrame(waitMs, out OutduplFrameInfo _, out resource);
            }
            catch (Exception error)
            {
                throw new DxgiLostException($"AcquireNextFrame threw: {error.Message}");
            }

            if (result.Code == DxgiResultCode.WaitTimeout.Code)
            {
                // No new desktop frame arrived. Reuse the cached scaled buffer
                // when it matches the requested scale; otherwise re-scale from
                // the staging texture that still holds the last desktop frame.
                // This keeps scale switches (e.g. a preview probe followed by
                // the preview loop) from stalling on the compositor or falling
                // back to GDI on a static desktop.
                if (_hasFrame && _scaled is not null && Math.Abs(_scaledScale - scale) <= 0.0000001)
                    return _scaled;
                if (_hasFrame && _staging is not null && _frameW > 0 && _frameH > 0)
                {
                    Result cachedMap = _context.Map(
                        _staging,
                        0,
                        MapMode.Read,
                        D3D11MapFlags.None,
                        out MappedSubresource cached);
                    if (cachedMap.Failure)
                        throw new DxgiLostException($"ID3D11DeviceContext.Map (cached) failed: 0x{cachedMap.Code:X8}");
                    try
                    {
                        return CopyScaled(cached.DataPointer, (long)cached.RowPitch, _frameW, _frameH, scale);
                    }
                    finally
                    {
                        _context.Unmap(_staging, 0);
                    }
                }
                return null;
            }
            if (result.Failure)
                throw new DxgiLostException($"AcquireNextFrame failed: 0x{result.Code:X8}");
            acquired = true;
            if (resource is null) throw new DxgiLostException("AcquireNextFrame returned no resource.");

            using ID3D11Texture2D texture = resource.QueryInterface<ID3D11Texture2D>();
            Texture2DDescription description = texture.Description;
            int width = (int)description.Width;
            int height = (int)description.Height;
            if (width <= 0 || height <= 0)
                throw new DxgiLostException("DXGI frame has invalid dimensions.");

            if (_staging is null || _frameW != width || _frameH != height)
            {
                _staging?.Dispose();
                Texture2DDescription stagingDescription = new()
                {
                    Width = description.Width,
                    Height = description.Height,
                    MipLevels = 1,
                    ArraySize = 1,
                    Format = description.Format,
                    SampleDescription = new SampleDescription { Count = 1, Quality = 0 },
                    Usage = ResourceUsage.Staging,
                    BindFlags = BindFlags.None,
                    CPUAccessFlags = CpuAccessFlags.Read,
                    MiscFlags = ResourceOptionFlags.None,
                };
                _staging = _device.CreateTexture2D(in stagingDescription);
                _frameW = width;
                _frameH = height;
            }

            _context.CopyResource(_staging, texture);
            Result mapResult = _context.Map(
                _staging,
                0,
                MapMode.Read,
                D3D11MapFlags.None,
                out MappedSubresource mapped);
            if (mapResult.Failure)
                throw new DxgiLostException($"ID3D11DeviceContext.Map failed: 0x{mapResult.Code:X8}");

            byte[] scaled;
            try
            {
                scaled = CopyScaled(mapped.DataPointer, (long)mapped.RowPitch, width, height, scale);
            }
            finally
            {
                _context.Unmap(_staging, 0);
            }

            _hasFrame = true;
            fresh = true;
            return scaled;
        }
        finally
        {
            resource?.Dispose();
            if (acquired)
            {
                try
                {
                    _duplication?.ReleaseFrame();
                }
                catch
                {
                    // Ignore a duplicate ReleaseFrame failure.
                }
            }
        }
    }

    private byte[] CopyScaled(IntPtr source, long rowPitch, int sourceWidth, int sourceHeight, double scale)
    {
        int targetW = Math.Max(1, Math.Min(sourceWidth, (int)Math.Round(sourceWidth * scale)));
        int targetH = Math.Max(1, Math.Min(sourceHeight, (int)Math.Round(sourceHeight * scale)));
        if (_scaled is null || _scaledW != targetW || _scaledH != targetH)
        {
            _scaled = new byte[targetW * targetH * 4];
            _scaledW = targetW;
            _scaledH = targetH;
        }
        _scaledScale = scale;
        CopyScaledFromMapped(
            source,
            rowPitch,
            sourceWidth,
            sourceHeight,
            _scaled,
            targetW,
            targetH);
        return _scaled;
    }

    private unsafe void CopyScaledFromMapped(
        IntPtr source,
        long rowPitch,
        int srcW,
        int srcH,
        byte[] dst,
        int dstW,
        int dstH)
    {
        byte* src = (byte*)source;
        fixed (byte* d = dst)
        {
            if (srcW == dstW && srcH == dstH)
            {
                int dstStride = dstW * 4;
                if (rowPitch == dstStride)
                {
                    Buffer.MemoryCopy(src, d, dst.Length, (long)dstStride * dstH);
                }
                else
                {
                    for (int y = 0; y < dstH; y++)
                        Buffer.MemoryCopy(src + y * rowPitch, d + (long)y * dstStride, dstStride, dstStride);
                }
                return;
            }

            BuildMaps(dstW, dstH, srcW);
            int srcStride = srcW * 4;
            _ = srcStride;
            int outStride = dstW * 4;
            for (int y = 0; y < dstH; y++)
            {
                double sy = (y + 0.5) * srcH / dstH - 0.5;
                if (sy < 0) sy = 0;
                int y0;
                int y1;
                int fy;
                if (sy >= srcH - 1)
                {
                    y0 = srcH - 1;
                    y1 = y0;
                    fy = 0;
                }
                else
                {
                    y0 = (int)sy;
                    y1 = y0 + 1;
                    fy = (int)((sy - y0) * 256.0);
                    if (fy < 0) fy = 0;
                    if (fy > 256) fy = 256;
                }

                byte* row0 = src + y0 * rowPitch;
                byte* row1 = src + y1 * rowPitch;
                byte* outRow = d + (long)y * outStride;
                for (int x = 0; x < dstW; x++)
                {
                    byte* p00 = row0 + _x0[x];
                    byte* p10 = row0 + _x1[x];
                    byte* p01 = row1 + _x0[x];
                    byte* p11 = row1 + _x1[x];
                    int fx = _xf[x];
                    int o = x * 4;
                    for (int c = 0; c < 4; c++)
                    {
                        int top = p00[c] + (((p10[c] - p00[c]) * fx) >> 8);
                        int bottom = p01[c] + (((p11[c] - p01[c]) * fx) >> 8);
                        outRow[o + c] = (byte)(top + (((bottom - top) * fy) >> 8));
                    }
                }
            }
        }
    }

    private void BuildMaps(int dstW, int dstH, int srcW)
    {
        if (_mapDstW == dstW && _mapDstH == dstH && _mapSrcW == srcW && _x0.Length == dstW) return;
        _mapDstW = dstW;
        _mapDstH = dstH;
        _mapSrcW = srcW;
        _x0 = new int[dstW];
        _x1 = new int[dstW];
        _xf = new int[dstW];
        for (int x = 0; x < dstW; x++)
        {
            double sx = (x + 0.5) * srcW / dstW - 0.5;
            if (sx < 0) sx = 0;
            int x0;
            int x1;
            int fx;
            if (sx >= srcW - 1)
            {
                x0 = srcW - 1;
                x1 = x0;
                fx = 0;
            }
            else
            {
                x0 = (int)sx;
                x1 = x0 + 1;
                fx = (int)((sx - x0) * 256.0);
                if (fx < 0) fx = 0;
                if (fx > 256) fx = 256;
            }
            _x0[x] = x0 * 4;
            _x1[x] = x1 * 4;
            _xf[x] = fx;
        }
    }

    public void Dispose()
    {
        _staging?.Dispose();
        _duplication?.Dispose();
        _context?.Dispose();
        _device?.Dispose();
        _staging = null;
        _duplication = null;
        _context = null;
        _device = null;
        _hasFrame = false;
        _scaled = null;
        _scaledW = 0;
        _scaledH = 0;
        _scaledScale = -1;
    }
}
