# Skyfall local TTS bridge (Windows PowerShell 5.1, stdio JSON lines).
# Uses the built-in System.Speech (SAPI) synthesizer. Text stays in memory and
# is spoken through the local audio device; nothing is written to disk and
# nothing leaves the machine.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

$synth = $null
$initError = $null
try {
  Add-Type -AssemblyName System.Speech
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $synth.Volume = 100
  $synth.Rate = 0
} catch {
  $initError = $_.Exception.Message
}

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
    Send-Failure $null 'tts_bad_request' 'Invalid JSON request.'
    continue
  }
  $id = $null
  if ($null -ne $req.id) { $id = [string]$req.id }

  if ($null -ne $initError) {
    Send-Failure $id 'tts_unavailable' ([string]$initError)
    continue
  }

  $op = 'speak'
  if ($null -ne $req.op) { $op = [string]$req.op }

  try {
    if ($op -eq 'stop') {
      try { $synth.SpeakAsyncCancelAll() } catch { }
      Write-Response ([ordered]@{ id = $id; ok = $true; result = [ordered]@{ stopped = $true } })
      continue
    }
    if ($op -ne 'speak') {
      Send-Failure $id 'tts_bad_request' 'Unknown operation.'
      continue
    }

    $text = ''
    if ($null -ne $req.text) { $text = [string]$req.text }
    $text = ($text -replace '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]', ' ')
    $text = ($text -replace '\s+', ' ').Trim()
    if ($text.Length -gt 1200) { $text = $text.Substring(0, 1200) }

    $volume = 100
    try { if ($null -ne $req.volume) { $volume = [int]$req.volume } } catch { $volume = 100 }
    if ($volume -lt 0) { $volume = 0 }
    if ($volume -gt 100) { $volume = 100 }
    $synth.Volume = $volume

    $rate = 0
    try { if ($null -ne $req.rate) { $rate = [int]$req.rate } } catch { $rate = 0 }
    if ($rate -lt -10) { $rate = -10 }
    if ($rate -gt 10) { $rate = 10 }
    $synth.Rate = $rate

    if ($null -ne $req.voice -and ([string]$req.voice).Length -gt 0) {
      $wanted = [string]$req.voice
      $match = $null
      try {
        $match = $synth.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Name -eq $wanted } | Select-Object -First 1
      } catch {
        $match = $null
      }
      if ($null -ne $match -and $match.Enabled) {
        try { $synth.SelectVoice($wanted) } catch { }
      }
    }

    if ($text.Length -eq 0) {
      Write-Response ([ordered]@{
          id     = $id
          ok     = $true
          result = [ordered]@{
            engine    = 'sapi'
            voice     = [string]$synth.Voice.Name
            elapsedMs = 0
            skipped   = $true
          }
        })
      continue
    }

    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    $synth.Speak($text)
    $stopwatch.Stop()

    Write-Response ([ordered]@{
        id     = $id
        ok     = $true
        result = [ordered]@{
          engine    = 'sapi'
          voice     = [string]$synth.Voice.Name
          elapsedMs = [Math]::Round($stopwatch.Elapsed.TotalMilliseconds, 2)
          skipped   = $false
        }
      })
  } catch {
    Send-Failure $id 'tts_failed' ([string]$_.Exception.Message)
  }
}
