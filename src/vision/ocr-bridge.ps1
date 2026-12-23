# Skyfall local Windows OCR bridge (Windows PowerShell 5.1, stdio JSON lines).
# Frames arrive base64-chunked over stdin and are processed in memory only via
# Windows.Media.Ocr. Nothing is written to disk and nothing leaves the machine.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

$asTask = $null
$engine = $null
$engineError = $null
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Foundation, ContentType = WindowsRuntime]
  [void][Windows.Storage.Streams.IBuffer, Windows.Storage.Streams, ContentType = WindowsRuntime]
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and
      $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $engine) {
    $engineError = 'Windows OCR has no recognizer for the current user languages.'
  }
} catch {
  $engineError = $_.Exception.Message
}

$copyFromBuffer = [Windows.Graphics.Imaging.SoftwareBitmap].GetMethod(
  'CopyFromBuffer',
  [type[]]@([Windows.Storage.Streams.IBuffer])
)

function Write-Response($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}

function Send-Failure($id, [string]$code, [string]$message) {
  if ($message.Length -gt 300) { $message = $message.Substring(0, 300) }
  Write-Response ([ordered]@{
      id    = $id
      ok    = $false
      error = [ordered]@{ code = $code; message = $message }
    })
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }

  $req = $null
  try {
    $req = $line | ConvertFrom-Json
  } catch {
    Send-Failure $null 'ocr_bad_request' 'Invalid JSON request header.'
    continue
  }
  $id = $null
  if ($null -ne $req.id) { $id = [string]$req.id }
  $chunks = 0
  try { $chunks = [int]$req.chunks } catch { $chunks = 0 }

  # Always consume the announced payload chunks so the stream stays framed.
  $payload = New-Object System.Text.StringBuilder
  $streamBroken = $false
  for ($i = 0; $i -lt $chunks; $i++) {
    $chunk = [Console]::In.ReadLine()
    if ($null -eq $chunk) { $streamBroken = $true; break }
    [void]$payload.Append($chunk)
  }
  if ($streamBroken) { break }

  if ($null -ne $engineError) {
    Send-Failure $id 'ocr_unavailable' ([string]$engineError)
    continue
  }

  try {
    $width = [int]$req.width
    $height = [int]$req.height
    if ($width -le 0 -or $height -le 0 -or $width -gt 10000 -or $height -gt 10000) {
      throw 'Frame dimensions are out of range.'
    }
    $bytes = [Convert]::FromBase64String($payload.ToString())
    if ($bytes.Length -ne ($width * $height * 4)) {
      throw 'Frame byte length does not match width * height * 4.'
    }

    $buffer = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($bytes)
    $bitmap = New-Object Windows.Graphics.Imaging.SoftwareBitmap (
      [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8), $width, $height, (
      [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore)
    try {
      $copyFromBuffer.Invoke($bitmap, @($buffer)) | Out-Null
      $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
      $operation = $engine.RecognizeAsync($bitmap)
      $netTask = $asTask.MakeGenericMethod([Windows.Media.Ocr.OcrResult]).Invoke($null, @($operation))
      $result = $netTask.GetAwaiter().GetResult()
      $stopwatch.Stop()

      $lines = New-Object System.Collections.ArrayList
      $texts = New-Object System.Collections.ArrayList
      foreach ($ocrLine in $result.Lines) {
        $minX = [double]::MaxValue
        $minY = [double]::MaxValue
        $maxX = -1.0
        $maxY = -1.0
        $words = New-Object System.Collections.ArrayList
        foreach ($word in $ocrLine.Words) {
          $rect = $word.BoundingRect
          if ($rect.X -lt $minX) { $minX = [double]$rect.X }
          if ($rect.Y -lt $minY) { $minY = [double]$rect.Y }
          if (($rect.X + $rect.Width) -gt $maxX) { $maxX = [double]$rect.X + [double]$rect.Width }
          if (($rect.Y + $rect.Height) -gt $maxY) { $maxY = [double]$rect.Y + [double]$rect.Height }
          [void]$words.Add([string]$word.Text)
        }
        $text = (($words -join ' ').Trim())
        if ($text.Length -eq 0) { continue }
        if ($text.Length -gt 200) { $text = $text.Substring(0, 200) }
        [void]$texts.Add($text)
        if ($maxX -gt $minX -and $maxY -gt $minY) {
          [void]$lines.Add([ordered]@{
              text   = $text
              x      = [Math]::Round($minX, 1)
              y      = [Math]::Round($minY, 1)
              width  = [Math]::Round($maxX - $minX, 1)
              height = [Math]::Round($maxY - $minY, 1)
            })
        }
      }

      Write-Response ([ordered]@{
          id     = $id
          ok     = $true
          result = [ordered]@{
            engine     = 'windows-ocr'
            language   = [string]$engine.RecognizerLanguage.LanguageTag
            width      = $width
            height     = $height
            text       = ($texts -join "`n")
            lines      = $lines
            elapsedMs  = [Math]::Round($stopwatch.Elapsed.TotalMilliseconds, 2)
          }
        })
    } finally {
      try { $bitmap.Dispose() } catch { }
    }
  } catch {
    Send-Failure $id 'ocr_failed' ([string]$_.Exception.Message)
  }
}
