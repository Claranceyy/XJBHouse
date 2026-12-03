<#
.SYNOPSIS
  Syncs the local openhouse workspace to PVE Ubuntu 24.04 (pve-openhouse / <your-build-host>),
  builds firmware + Windows/Linux packages, runs ctest, and pulls artifacts back to ./dist/.

.EXAMPLE
  .\scripts\pve-build.ps1 -Target windows
  Fast dev build (firmware + Windows package), unpacked into .\dist\openhouse-windows-x64\

.EXAMPLE
  .\scripts\pve-build.ps1 -Target all -Release
  Full release build (clean version string without commit suffix, runs ctest, pulls Windows .zip & Linux .tar.gz)
#>
param(
  [ValidateSet("all", "windows", "linux")]
  [string]$Target = "all",
  [switch]$Release,
  [switch]$SkipTests,
  [string]$HostAlias = "pve-openhouse",
  [int]$Jobs = 3
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DistDir  = Join-Path $RepoRoot "dist"
$TarExe   = Join-Path $env:SystemRoot "System32\tar.exe"

Write-Host "==> [1/3] Syncing workspace to ${HostAlias}:/root/workspace/openhouse ..." -ForegroundColor Cyan
$TempTar = Join-Path $env:TEMP ("openhouse-sync-" + [guid]::NewGuid().ToString("N") + ".tar")
try {
  Push-Location $RepoRoot
  $TopEntries = Get-ChildItem -Path $RepoRoot -Force |
    Where-Object { $_.Name -ne "dist" -and $_.Name -ne "build" -and $_.Name -notlike "build-*" } |
    Select-Object -ExpandProperty Name
  & $TarExe --exclude="xjbhouse-ui/node_modules" --exclude="xjbhouse-ui/dist" --exclude="xjbhouse-ui/src-tauri/target" --exclude="xjbhouse-ui/src-tauri/gen" -cf $TempTar @TopEntries
  if ($LASTEXITCODE -ne 0) { throw "tar archive failed" }
  Pop-Location

  & ssh $HostAlias "mkdir -p /root/workspace/openhouse && find /root/workspace/openhouse -mindepth 1 -maxdepth 1 ! -name 'build*' ! -name 'dist' -exec rm -rf {} +"
  if ($LASTEXITCODE -ne 0) { throw "remote workspace prep failed" }

  & scp -q $TempTar "${HostAlias}:/tmp/openhouse-sync.tar"
  if ($LASTEXITCODE -ne 0) { throw "scp sync archive failed" }

  & ssh $HostAlias "tar --warning=no-unknown-keyword -xf /tmp/openhouse-sync.tar -C /root/workspace/openhouse && rm -f /tmp/openhouse-sync.tar && chmod +x /root/workspace/openhouse/scripts/*.sh /root/workspace/openhouse/scripts/*.py && git -C /root/workspace/openhouse config core.filemode false"
  if ($LASTEXITCODE -ne 0) { throw "remote tar extract failed" }
} finally {
  if (Test-Path $TempTar) { Remove-Item $TempTar -Force -ErrorAction SilentlyContinue }
}

$ReleaseFlag = if ($Release) { "--release" } else { "" }
$RunTests    = if ($SkipTests) { "0" } else { "1" }

Write-Host "==> [2/3] Building ($Target) on ${HostAlias} (Jobs=$Jobs, Release=$Release) ..." -ForegroundColor Cyan
$RemoteScript = @"
set -euo pipefail
export LIGHTHOUSE_INCLUDE_DIR=/opt/openhouse-sdk/lighthouse-abi
export LH_VCPKG_ROOT=/opt/openhouse-sdk/vcpkg
export VCPKG_DEFAULT_BINARY_CACHE=/opt/openhouse-sdk/vcpkg-cache
export VCPKG_MAX_CONCURRENCY=$Jobs
mkdir -p "`$VCPKG_DEFAULT_BINARY_CACHE"

cd /root/workspace/openhouse
rm -rf dist /tmp/openhouse-fw-stage && mkdir -p dist /tmp/openhouse-fw-stage

python3 doorman/tools/boards.py check-cpp src/common/doorman_boards.hpp
fw_hash=`$( (git rev-parse --short HEAD 2>/dev/null || echo local; find basestation_firmware doorman scripts/stage-firmwares.py -type f ! -path '*/build*' -print0 | sort -z | xargs -0 sha256sum) | sha256sum | cut -d' ' -f1 )
fw_cache="/opt/openhouse-sdk/fw-cache/`$fw_hash/firmwares"
if [[ -d "`$fw_cache/dongle" ]]; then
  echo "Using cached firmwares (`${fw_hash:0:12})"
  export OPENHOUSE_FIRMWARES="`$fw_cache"
else
  bash scripts/build-firmware.sh
  python3 scripts/stage-firmwares.py /tmp/openhouse-fw-stage
  mkdir -p "`$(dirname "`$fw_cache")"
  cp -a /tmp/openhouse-fw-stage/firmwares "`$fw_cache"
  export OPENHOUSE_FIRMWARES="`$fw_cache"
fi

if [[ "$Target" == "all" || "$Target" == "linux" ]]; then
  bash scripts/build-linux.sh $ReleaseFlag
  if [[ "$RunTests" == "1" ]]; then
    ctest --test-dir build-release --output-on-failure
  fi
fi

if [[ "$Target" == "all" || "$Target" == "windows" ]]; then
  bash scripts/build-windows.sh $ReleaseFlag
fi
"@ -replace "`r`n", "`n"

$TempSh = Join-Path $env:TEMP ("openhouse-build-" + [guid]::NewGuid().ToString("N") + ".sh")
try {
  [System.IO.File]::WriteAllText($TempSh, $RemoteScript, (New-Object System.Text.UTF8Encoding($false)))
  & scp -q $TempSh "${HostAlias}:/tmp/run-openhouse-build.sh"
  & ssh $HostAlias "bash /tmp/run-openhouse-build.sh && rm -f /tmp/run-openhouse-build.sh"
  if ($LASTEXITCODE -ne 0) { throw "Remote build failed" }
} finally {
  if (Test-Path $TempSh) { Remove-Item $TempSh -Force -ErrorAction SilentlyContinue }
}

Write-Host "==> [3/3] Pulling build artifacts into $DistDir ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

if ($Target -eq "all" -or $Target -eq "windows") {
  $WinZip = Join-Path $DistDir "xjbhouse-windows-x64.zip"
  $WinDir = Join-Path $DistDir "xjbhouse-windows-x64"
  & scp "${HostAlias}:/root/workspace/openhouse/dist/xjbhouse-windows-x64.zip" $WinZip
  if ($LASTEXITCODE -ne 0) { throw "Failed to download xjbhouse-windows-x64.zip" }
  if (Test-Path $WinDir) { Remove-Item $WinDir -Recurse -Force }
  & $TarExe -xf $WinZip -C $DistDir

  # Bundle locally compiled Rust/Tauri XJBHouse Studio executable if present
  $RustExe = Join-Path $RepoRoot "xjbhouse-ui\src-tauri\target\release\xjbhouse.exe"
  if (Test-Path $RustExe) {
    Copy-Item $RustExe (Join-Path $WinDir "xjbhouse.exe") -Force
    Remove-Item $WinZip -Force -ErrorAction SilentlyContinue
    Compress-Archive -Path $WinDir -DestinationPath $WinZip -Force
    Write-Host "  [OK] Bundled Rust/Tauri xjbhouse.exe into $WinDir" -ForegroundColor Cyan
  }
  Write-Host "  [OK] Windows package: $WinZip" -ForegroundColor Green
  Write-Host "  [OK] Unpacked ready-to-run folder: $WinDir" -ForegroundColor Green
}

if ($Target -eq "all" -or $Target -eq "linux") {
  $LinTar = Join-Path $DistDir "xjbhouse-linux-x64.tar.gz"
  & scp "${HostAlias}:/root/workspace/openhouse/dist/xjbhouse-linux-x64.tar.gz" $LinTar
  if ($LASTEXITCODE -ne 0) { throw "Failed to download xjbhouse-linux-x64.tar.gz" }
  Write-Host "  [OK] Linux package:   $LinTar" -ForegroundColor Green
}

Write-Host "Build completed successfully!" -ForegroundColor Green
