# Builds Skyfall and installs it for all users:
#   - npm install when dependencies are missing
#   - native helper + app builds
#   - copies the Electron runtime, app and native helper to C:\Program Files\Skyfall
#   - creates Skyfall shortcuts in the all-users Start Menu and on the Desktop
# Runs from a normal PowerShell (asks for UAC once) or an elevated one. Every
# run overwrites the installed copy in place; nothing is deleted.
[CmdletBinding()]
param(
  [string]$SourceRoot = '',
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'Skyfall'),
  [string]$StartMenuDir = (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
  [string]$DesktopDir = '',
  [string]$LogPath = ''
)

$ErrorActionPreference = 'Stop'
if (-not $SourceRoot) { $SourceRoot = Split-Path -Parent $PSScriptRoot }
$SourceRoot = (Resolve-Path -LiteralPath $SourceRoot).Path
if (-not $DesktopDir) {
  $DesktopDir = [Environment]::GetFolderPath('CommonDesktopDirectory')
  if (-not $DesktopDir) { $DesktopDir = Join-Path $env:PUBLIC 'Desktop' }
}

function Quote-Arg([string]$value) {
  if ($value -match '[\s"]') { return '"' + ($value -replace '"', '\"') + '"' }
  return $value
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $isAdmin) {
  if (-not $LogPath) { $LogPath = Join-Path $env:TEMP ("skyfall-setup-" + [Guid]::NewGuid().ToString('N') + ".log") }
  $argLine = @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Quote-Arg $PSCommandPath),
    '-SourceRoot', (Quote-Arg $SourceRoot), '-InstallDir', (Quote-Arg $InstallDir),
    '-StartMenuDir', (Quote-Arg $StartMenuDir), '-DesktopDir', (Quote-Arg $DesktopDir),
    '-LogPath', (Quote-Arg $LogPath)
  ) -join ' '
  try {
    # Wait only for the elevated PowerShell itself: `Start-Process -Wait` would
    # also wait for leftover MSBuild/Roslyn build-server descendants.
    $elevated = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -ArgumentList $argLine -PassThru
    $elevated.WaitForExit()
    $code = $elevated.ExitCode
  } catch {
    Write-Error "Skyfall setup needs Administrator approval (UAC): $($_.Exception.Message)"
    exit 1
  }
  if (Test-Path -LiteralPath $LogPath) {
    Get-Content -LiteralPath $LogPath -Encoding UTF8
  } else {
    Write-Host "Skyfall setup failed with exit code $code and wrote no log."
  }
  exit $code
}

function Write-Log([string]$text) {
  Write-Host $text
  if ($LogPath) { Add-Content -LiteralPath $LogPath -Value $text -Encoding UTF8 }
}

function Invoke-Native([string]$title, [string]$file, [string[]]$arguments) {
  Write-Log "== $title"
  $lines = & $file @arguments 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE
  foreach ($line in $lines) { Write-Log $line }
  if ($code -ne 0) { throw "$title failed (exit code $code)." }
}

try {
  Write-Log "SKYFALL_SETUP source=$SourceRoot install=$InstallDir shortcut=$StartMenuDir desktop=$DesktopDir"
  $npm = (Get-Command npm.cmd -ErrorAction Stop).Source

  # Only block when the installation being updated has Skyfall or its native
  # helper currently running from inside $InstallDir; other folders stay untouched.
  $installPrefix = $InstallDir.TrimEnd('\', '/') + '\'
  $running = Get-Process -Name 'Skyfall', 'Skyfall.Helper' -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -and ($_.Path.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase)) } catch { $false }
  }
  if ($running) {
    $names = ($running | Select-Object -ExpandProperty Name -Unique) -join ', '
    throw "Skyfall ($names) is running from $InstallDir. Close it and run setup again."
  }

  Set-Location -LiteralPath $SourceRoot
  if (-not (Test-Path -LiteralPath (Join-Path $SourceRoot 'node_modules\electron\dist\electron.exe'))) {
    Invoke-Native 'Install dependencies (npm install)' $npm @('install')
  }
  Invoke-Native 'Build native helper' $npm @('run', 'build:helper')
  Invoke-Native 'Build app' $npm @('run', 'build')

  $installScript = Join-Path $PSScriptRoot 'install-windows.ps1'
  Invoke-Native 'Install to Program Files, Desktop and Start Menu' 'powershell.exe' @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $installScript,
    '-SourceRoot', $SourceRoot, '-InstallDir', $InstallDir, '-StartMenuDir', $StartMenuDir, '-DesktopDir', $DesktopDir
  )

  Write-Log "SKYFALL_SETUP_OK install=$InstallDir exe=$(Join-Path $InstallDir 'Skyfall.exe') shortcut=$(Join-Path $StartMenuDir 'Skyfall.lnk') desktopShortcut=$(Join-Path $DesktopDir 'Skyfall.lnk')"
  exit 0
} catch {
  Write-Log "SKYFALL_SETUP_FAIL $($_.Exception.Message)"
  exit 1
}
