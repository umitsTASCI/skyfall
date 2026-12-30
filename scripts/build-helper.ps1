$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$proj = Join-Path $root 'helper\Skyfall.Helper\Skyfall.Helper.csproj'
$out = Join-Path $root 'helper\publish'
Write-Host "Publishing Skyfall.Helper -> $out"
& dotnet publish $proj -c Release -r win-x64 --self-contained true -o $out --nologo -v minimal
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }
$exe = Join-Path $out 'Skyfall.Helper.exe'
if (-not (Test-Path $exe)) { throw "Helper executable missing after publish: $exe" }
Write-Host ("Helper ready: {0} ({1:N0} bytes)" -f $exe, (Get-Item $exe).Length)
