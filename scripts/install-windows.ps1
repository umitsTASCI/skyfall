# Installs Skyfall for every Windows account on this PC using zero-data-loss
# transactional staging with automatic rollback on failure:
#   - verifies no Skyfall / Skyfall.Helper process runs from $InstallDir
#   - stages Electron runtime, built app and native helper in a sibling folder
#   - excludes sensitive/personal/debug files and verifies staged payload hygiene
#   - swaps into $InstallDir with automatic backup rollback if any step fails
#   - creates Skyfall shortcuts in the Start Menu and on the Public Desktop
#   - NEVER touches %LOCALAPPDATA%\Skyfall or %APPDATA%\skyfall user data
[CmdletBinding()]
param(
  [string]$SourceRoot = '',
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'Skyfall'),
  [string]$StartMenuDir = (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
  [string]$DesktopDir = ''
)

$ErrorActionPreference = 'Stop'
if (-not $SourceRoot) { $SourceRoot = Split-Path -Parent $PSScriptRoot }
if (-not $DesktopDir) {
  $DesktopDir = [Environment]::GetFolderPath('CommonDesktopDirectory')
  if (-not $DesktopDir) { $DesktopDir = Join-Path $env:PUBLIC 'Desktop' }
}
$DesktopDir = [IO.Path]::GetFullPath($DesktopDir).TrimEnd('\', '/')

function New-SkyfallShortcut([string]$path, [string]$exePath, [string]$installDir, [string]$iconLocation) {
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($path)
  $shortcut.TargetPath = $exePath
  $shortcut.Arguments = ''
  $shortcut.WorkingDirectory = $installDir
  $shortcut.IconLocation = "$iconLocation,0"
  $shortcut.Description = 'Skyfall - local-first voice and screen desktop agent'
  $shortcut.WindowStyle = 1
  $shortcut.Save()
}

function Test-SafeInstallDir([string]$path) {
  if (-not $path) { return $false }
  $full = [IO.Path]::GetFullPath($path).TrimEnd('\', '/')
  $parts = $full -split '[\\/]+' | Where-Object { $_ -ne '' }
  if ($parts.Count -lt 3) { return $false }
  if ([IO.Path]::GetFileName($full) -ine 'Skyfall') { return $false }
  if (Test-Path -LiteralPath (Join-Path $full '.git')) { return $false }
  if (Test-Path -LiteralPath $full) {
    $item = Get-Item -LiteralPath $full -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
  }
  return $true
}

function Copy-FilteredTree([string]$srcDir, [string]$dstDir, [string[]]$excludeRegexes) {
  $srcFull = (Resolve-Path -LiteralPath $srcDir).Path.TrimEnd('\', '/')
  New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
  Get-ChildItem -LiteralPath $srcFull -Recurse -Force | ForEach-Object {
    $rel = $_.FullName.Substring($srcFull.Length).TrimStart('\', '/')
    if (-not $rel) { return }
    foreach ($rx in $excludeRegexes) {
      if ($rel -match $rx -or $_.Name -match $rx) { return }
    }
    $target = Join-Path $dstDir $rel
    if ($_.PSIsContainer) {
      New-Item -ItemType Directory -Force -Path $target | Out-Null
    } else {
      $parent = Split-Path -Parent $target
      if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
      }
      Copy-Item -LiteralPath $_.FullName -Destination $target -Force
    }
  }
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Error 'Skyfall installation must run elevated (Administrator). Approve the UAC prompt or run from an elevated PowerShell.'
  exit 1
}

$SourceRoot = (Resolve-Path -LiteralPath $SourceRoot).Path
$InstallDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\', '/')
if (-not (Test-SafeInstallDir $InstallDir)) {
  Write-Error "Refusing unsafe install directory: $InstallDir"
  exit 1
}

$installPrefix = $InstallDir + '\'
$running = Get-Process -Name 'Skyfall', 'Skyfall.Helper' -ErrorAction SilentlyContinue | Where-Object {
  try { $_.Path -and ($_.Path.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase)) } catch { $false }
}
if ($running) {
  $names = ($running | Select-Object -ExpandProperty Name -Unique) -join ', '
  Write-Error "Skyfall ($names) is running from $InstallDir. Close it and run setup again."
  exit 1
}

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

$excludePatterns = @(
  '(?i)^\.env($|\.)',
  '(?i)\.env$',
  '(?i)vault\.bin',
  '(?i)memory\.bin',
  '(?i)^config\.json$',
  '(?i)\.(key|pem|pfx|p12|log|pdb|bak|tmp)$',
  '(?i)\.js\.map$'
)

$forbiddenNameRegex = '(?i)(^\.env($|\.)|vault\.bin|memory\.bin|^config\.json$|\.(key|pem|pfx|p12)$)'

$installParent = Split-Path -Parent $InstallDir
New-Item -ItemType Directory -Force -Path $installParent | Out-Null
New-Item -ItemType Directory -Force -Path $StartMenuDir | Out-Null
New-Item -ItemType Directory -Force -Path $DesktopDir | Out-Null

$stamp = [Guid]::NewGuid().ToString('N')
$stagingDir = "$InstallDir.staging-$stamp"
$backupDir = "$InstallDir.backup-$stamp"

try {
  New-Item -ItemType Directory -Force -Path $stagingDir | Out-Null

  # 1. Electron runtime; the executable becomes Skyfall.exe.
  Get-ChildItem -LiteralPath $electronDist -Force | ForEach-Object {
    if ($_.Name -ieq 'electron.exe') {
      Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $stagingDir 'Skyfall.exe') -Force
      return
    }
    Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $stagingDir $_.Name) -Recurse -Force
  }

  # 2. Application payload (package.json + filtered dist) in resources\app.
  $appDir = Join-Path $stagingDir 'resources\app'
  $appDist = Join-Path $appDir 'dist'
  New-Item -ItemType Directory -Force -Path $appDir | Out-Null
  Copy-Item -LiteralPath $packageJson -Destination (Join-Path $appDir 'package.json') -Force
  Copy-FilteredTree $sourceDist $appDist $excludePatterns

  # 3. Native helper at the project-relative path defaultHelperPath() resolves.
  $helperTarget = Join-Path $appDir 'native\Skyfall.Helper\bin\Release\net10.0-windows'
  Copy-FilteredTree $helperDir $helperTarget $excludePatterns

  # 4. Window/shortcut icon.
  Copy-Item -LiteralPath $iconPath -Destination (Join-Path $stagingDir 'skyfall.ico') -Force
  if (-not (Test-Path -LiteralPath $iconTarget -PathType Leaf)) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $iconTarget) | Out-Null
    Copy-Item -LiteralPath $iconPath -Destination $iconTarget -Force
  }

  # 5. Post-stage hygiene gate: reject any accidental personal data or secret files.
  $forbidden = Get-ChildItem -LiteralPath $appDir -Recurse -File -Force | Where-Object {
    $_.Name -match $forbiddenNameRegex
  }
  if ($forbidden) {
    $list = ($forbidden | ForEach-Object { $_.FullName }) -join ', '
    throw "Refusing to install: forbidden sensitive file(s) detected in staged payload: $list"
  }

  # 6. Verify all required staged files exist and are non-empty before touching $InstallDir.
  foreach ($stagedRequired in @(
    (Join-Path $stagingDir 'Skyfall.exe'),
    (Join-Path $appDir 'package.json'),
    (Join-Path $appDist 'desktop\main.js'),
    (Join-Path $helperTarget 'Skyfall.Helper.exe'),
    (Join-Path $stagingDir 'skyfall.ico')
  )) {
    if (-not (Test-Path -LiteralPath $stagedRequired -PathType Leaf)) {
      throw "Staged payload incomplete: missing $stagedRequired"
    }
    if ((Get-Item -LiteralPath $stagedRequired).Length -le 0) {
      throw "Staged payload invalid: empty file $stagedRequired"
    }
  }

  # 7. Atomic backup + swap with automatic rollback.
  $swapped = $false
  try {
    if (Test-Path -LiteralPath $InstallDir) {
      Move-Item -LiteralPath $InstallDir -Destination $backupDir
    }
    Move-Item -LiteralPath $stagingDir -Destination $InstallDir
    $swapped = $true

    $exePath = Join-Path $InstallDir 'Skyfall.exe'
    $shortcutPath = Join-Path $StartMenuDir 'Skyfall.lnk'
    $desktopShortcutPath = Join-Path $DesktopDir 'Skyfall.lnk'
    $iconLocation = Join-Path $InstallDir 'skyfall.ico'
    New-SkyfallShortcut $shortcutPath $exePath $InstallDir $iconLocation
    New-SkyfallShortcut $desktopShortcutPath $exePath $InstallDir $iconLocation

    foreach ($finalRequired in @(
      $exePath,
      (Join-Path $InstallDir 'resources\app\dist\desktop\main.js'),
      (Join-Path $InstallDir 'resources\app\native\Skyfall.Helper\bin\Release\net10.0-windows\Skyfall.Helper.exe'),
      $shortcutPath,
      $desktopShortcutPath
    )) {
      if (-not (Test-Path -LiteralPath $finalRequired -PathType Leaf)) {
        throw "Final installation verification failed: missing $finalRequired"
      }
    }

    if (Test-Path -LiteralPath $backupDir) {
      Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    Write-Output "SKYFALL_INSTALL_OK exe=$exePath shortcut=$shortcutPath desktopShortcut=$desktopShortcutPath userDataUntouched=true"
  } catch {
    if ((Test-Path -LiteralPath $backupDir) -and (-not (Test-Path -LiteralPath $InstallDir) -or $swapped)) {
      if ($swapped -and (Test-Path -LiteralPath $InstallDir)) {
        Remove-Item -LiteralPath $InstallDir -Recurse -Force -ErrorAction SilentlyContinue
      }
      if (-not (Test-Path -LiteralPath $InstallDir)) {
        Move-Item -LiteralPath $backupDir -Destination $InstallDir -ErrorAction SilentlyContinue
      }
    }
    throw
  }
} finally {
  if (Test-Path -LiteralPath $stagingDir) {
    Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
