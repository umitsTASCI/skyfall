# Installs Skyfall for every Windows account on this PC:
#   - copies the Electron runtime as C:\Program Files\Skyfall\Skyfall.exe
#   - copies the built app and native helper into resources\app
#   - creates the all-users Start Menu shortcut Skyfall.lnk
# Run from an elevated PowerShell (UAC). Re-run after rebuilding to update the
# installed copy. Existing files are overwritten in place; nothing is deleted.
[CmdletBinding()]
param(
  [string]$SourceRoot = '',
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'Skyfall'),
  [string]$StartMenuDir = (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
)

$ErrorActionPreference = 'Stop'
if (-not $SourceRoot) { $SourceRoot = Split-Path -Parent $PSScriptRoot }

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Error 'Skyfall installation must run elevated (Administrator). Approve the UAC prompt or run from an elevated PowerShell.'
  exit 1
}

$SourceRoot = (Resolve-Path -LiteralPath $SourceRoot).Path
$electronDist = Join-Path $SourceRoot 'node_modules\electron\dist'
$electronExe = Join-Path $electronDist 'electron.exe'
$sourceDist = Join-Path $SourceRoot 'dist'
$mainEntry = Join-Path $sourceDist 'desktop\main.js'
$helperDir = Join-Path $SourceRoot 'native\Skyfall.Helper\bin\Release\net10.0-windows'
$helperExe = Join-Path $helperDir 'Skyfall.Helper.exe'
$iconPath = Join-Path $SourceRoot 'src\desktop\assets\skyfall.ico'
$iconTarget = Join-Path $SourceRoot 'dist\desktop\assets\skyfall.ico'
$packageJson = Join-Path $SourceRoot 'package.json'

foreach ($required in @($electronExe, $mainEntry, $helperExe, $iconPath, $packageJson)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
    Write-Error "Missing $required. Run 'npm run build' and 'npm run build:helper' before installing."
    exit 1
  }
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $StartMenuDir | Out-Null

# 1. Electron runtime; the executable becomes Skyfall.exe.
Get-ChildItem -LiteralPath $electronDist -Force | ForEach-Object {
  if ($_.Name -ieq 'electron.exe') {
    Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $InstallDir 'Skyfall.exe') -Force
    return
  }
  Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $InstallDir $_.Name) -Recurse -Force
}

# 2. Application payload (package.json + built dist) in resources\app.
$appDir = Join-Path $InstallDir 'resources\app'
$appDist = Join-Path $appDir 'dist'
New-Item -ItemType Directory -Force -Path $appDist | Out-Null
Copy-Item -LiteralPath $packageJson -Destination (Join-Path $appDir 'package.json') -Force
Copy-Item -Path (Join-Path $sourceDist '*') -Destination $appDist -Recurse -Force

# 3. Native helper at the project-relative path defaultHelperPath() resolves.
$helperTarget = Join-Path $appDir 'native\Skyfall.Helper\bin\Release\net10.0-windows'
New-Item -ItemType Directory -Force -Path $helperTarget | Out-Null
Copy-Item -Path (Join-Path $helperDir '*') -Destination $helperTarget -Recurse -Force

# 4. Window/shortcut icon.
Copy-Item -LiteralPath $iconPath -Destination (Join-Path $InstallDir 'skyfall.ico') -Force
if (-not (Test-Path -LiteralPath $iconTarget -PathType Leaf)) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $iconTarget) | Out-Null
  Copy-Item -LiteralPath $iconPath -Destination $iconTarget -Force
}

# 5. Start Menu shortcut visible to every account (ProgramData).
$exePath = Join-Path $InstallDir 'Skyfall.exe'
$shortcutPath = Join-Path $StartMenuDir 'Skyfall.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $exePath
$shortcut.Arguments = ''
$shortcut.WorkingDirectory = $InstallDir
$shortcut.IconLocation = "$(Join-Path $InstallDir 'skyfall.ico'),0"
$shortcut.Description = 'Skyfall - local-first voice and screen desktop agent'
$shortcut.WindowStyle = 1
$shortcut.Save()

if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) {
  Write-Error 'Skyfall.exe was not found after installation.'
  exit 1
}
if (-not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) {
  Write-Error 'The Start Menu shortcut was not created.'
  exit 1
}

Write-Output "SKYFALL_INSTALL_OK exe=$exePath shortcut=$shortcutPath"
