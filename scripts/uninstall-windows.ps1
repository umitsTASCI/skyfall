# Completely uninstalls Skyfall from this Windows PC:
#   - stops running Skyfall and Skyfall.Helper processes
#   - removes the autostart registry value (HKCU Run\Skyfall)
#   - deletes Start Menu and Desktop Skyfall.lnk shortcuts
#   - removes C:\Program Files\Skyfall
#   - removes %LOCALAPPDATA%\Skyfall and %APPDATA%\skyfall (unless -KeepUserData)
# Refuses to delete any folder containing a .git directory.
[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$KeepUserData,
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'Skyfall'),
  [string]$StartMenuDir = (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
  [string]$DesktopDir = '',
  [string]$LocalDataDir = (Join-Path $env:LOCALAPPDATA 'Skyfall'),
  [string]$RoamingDataDir = (Join-Path $env:APPDATA 'skyfall')
)

$ErrorActionPreference = 'Stop'
if (-not $DesktopDir) {
  $DesktopDir = [Environment]::GetFolderPath('CommonDesktopDirectory')
  if (-not $DesktopDir) { $DesktopDir = Join-Path $env:PUBLIC 'Desktop' }
}

function Test-SafeSkyfallDir([string]$path) {
  if (-not $path) { return $false }
  $full = [IO.Path]::GetFullPath($path).TrimEnd('\', '/')
  $parts = $full -split '[\\/]+' | Where-Object { $_ -ne '' }
  if ($parts.Count -lt 3) { return $false }
  if ([IO.Path]::GetFileName($full) -ine 'Skyfall') { return $false }
  if (Test-Path -LiteralPath (Join-Path $full '.git')) { return $false }
  return $true
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $DryRun -and -not $isAdmin) {
  $argList = @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"",
    '-InstallDir', "`"$InstallDir`"",
    '-StartMenuDir', "`"$StartMenuDir`"",
    '-DesktopDir', "`"$DesktopDir`"",
    '-LocalDataDir', "`"$LocalDataDir`"",
    '-RoamingDataDir', "`"$RoamingDataDir`""
  )
  if ($KeepUserData) { $argList += '-KeepUserData' }
  $elevated = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -ArgumentList ($argList -join ' ') -PassThru
  $elevated.WaitForExit()
  exit $elevated.ExitCode
}

$shortcuts = @(
  (Join-Path $StartMenuDir 'Skyfall.lnk'),
  (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Skyfall.lnk'),
  (Join-Path $env:USERPROFILE 'Desktop\Skyfall.lnk'),
  (Join-Path $DesktopDir 'Skyfall.lnk')
)
$dirs = @($InstallDir)
if (-not $KeepUserData) {
  $dirs += $LocalDataDir
  $dirs += $RoamingDataDir
}

if ($DryRun) {
  Write-Output 'SKYFALL_UNINSTALL_DRY_RUN'
  foreach ($s in $shortcuts) {
    Write-Output "SHORTCUT $s exists=$(Test-Path -LiteralPath $s)"
  }
  foreach ($d in $dirs) {
    Write-Output "DIR $d safe=$(Test-SafeSkyfallDir $d) exists=$(Test-Path -LiteralPath $d)"
  }
  exit 0
}

Get-Process -Name 'Skyfall', 'Skyfall.Helper' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 350

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (Test-Path -LiteralPath $runKey) {
  Remove-ItemProperty -LiteralPath $runKey -Name 'Skyfall' -ErrorAction SilentlyContinue
}

foreach ($s in $shortcuts) {
  if ((Test-Path -LiteralPath $s) -and ([IO.Path]::GetFileName($s) -ieq 'Skyfall.lnk')) {
    Remove-Item -LiteralPath $s -Force -ErrorAction SilentlyContinue
  }
}

foreach ($d in $dirs) {
  if (-not (Test-SafeSkyfallDir $d)) {
    Write-Output "SKYFALL_UNINSTALL_SKIP_UNSAFE $d"
    continue
  }
  if (-not (Test-Path -LiteralPath $d)) { continue }
  for ($i = 0; $i -lt 10; $i++) {
    try {
      Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction Stop
      if (-not (Test-Path -LiteralPath $d)) { break }
    } catch {
      Start-Sleep -Milliseconds 350
    }
  }
}

Write-Output 'SKYFALL_UNINSTALL_OK'
exit 0
