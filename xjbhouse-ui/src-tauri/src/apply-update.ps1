param(
    [int]$ParentPid = 0,
    [Parameter(Mandatory=$true)][string]$PayloadDir,
    [Parameter(Mandatory=$true)][string]$TargetDir,
    [string]$DataDir = "",
    [string]$StagingDir = "",
    [string]$DriverTarget = "",
    [string]$CurrentHash = "",
    [string]$StockHash = "",
    [string]$PayloadHash = ""
)

$ErrorActionPreference = "Stop"

function Normalize-PathKey {
    param([string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($PathValue)) { return "" }
    return [System.IO.Path]::GetFullPath($PathValue).TrimEnd('\', '/').ToLowerInvariant()
}

$targetKey = Normalize-PathKey $TargetDir
$dataKey = Normalize-PathKey $DataDir

function Get-LingeringXjbProcesses {
    $out = @()
    $procs = Get-Process -Name "xjbhouse" -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
        if ($p.Id -eq $PID) { continue }
        $pKey = ""
        try {
            if ($p.Path) {
                $pKey = Normalize-PathKey (Split-Path -Path $p.Path -Parent)
            }
        } catch {}
        if ([string]::IsNullOrWhiteSpace($pKey)) { continue }
        $matchTarget = (-not [string]::IsNullOrWhiteSpace($targetKey)) -and ($pKey -eq $targetKey -or $pKey.StartsWith("$targetKey\"))
        $matchData = (-not [string]::IsNullOrWhiteSpace($dataKey)) -and ($pKey -eq $dataKey -or $pKey.StartsWith("$dataKey\"))
        if ($matchTarget -or $matchData) {
            $out += $p
        }
    }
    return $out
}

$script:OldSuffixSeq = 0
function Get-OldSuffixStamp {
    $script:OldSuffixSeq++
    if ([Environment].GetProperty("TickCount64")) {
        return "$([Environment]::TickCount64)$($script:OldSuffixSeq)"
    }
    return "$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())$($script:OldSuffixSeq)"
}

function Clear-ReadOnlyAttribute {
    param([string]$FilePath)
    if (Test-Path -LiteralPath $FilePath) {
        $existingItem = Get-Item -LiteralPath $FilePath -Force -ErrorAction SilentlyContinue
        if ($existingItem -and ($existingItem.Attributes -band [System.IO.FileAttributes]::ReadOnly)) {
            $existingItem.Attributes = $existingItem.Attributes -bxor [System.IO.FileAttributes]::ReadOnly
        }
    }
}

function Test-IsReparsePoint {
    param([System.IO.FileSystemInfo]$Item)
    if ($null -eq $Item) { return $true }
    return (($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Test-StaleOldArtifactName {
    param(
        [string]$Name,
        [string]$Scope = ""
    )
    if ([string]::IsNullOrWhiteSpace($Name)) { return $false }
    $m = [regex]::Match($Name, '^(?<base>.+)\.old-(?<digits>[0-9]+)$', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    if (-not $m.Success) { return $false }
    $base = $m.Groups['base'].Value.ToLowerInvariant()
    $knownExact = @(
        "xjbhouse.exe", "xjbhouse_bridge.dll", "driver_lighthouse.dll", "lighthouse.dll",
        "openhouse-basestations.exe", "lhtool.exe", "lhcapture.exe", "lhsession.exe",
        "cosign.exe", "sigstore-trusted-root.json", "version.txt", "build.json", "build.txt",
        "license.txt", "openhouse-overlay.exe", "openhouse-overlay.vrmanifest",
        "doorman-dongle-manager.exe", "openhouse-installer.exe", "update-checker.exe", "openhouse-check.exe"
    )
    if ($knownExact -contains $base) { return $true }
    if ($base.StartsWith("xjbhouse") -or $base.StartsWith("openhouse") -or
        $base.StartsWith("driver_lighthouse") -or $base.StartsWith("lighthouse") -or
        $base.StartsWith("doorman-") -or $base.StartsWith("lhbs-") -or $base.StartsWith("liblh")) {
        return $true
    }
    if ($Scope -eq "lh-libs" -and ($base.EndsWith(".dll") -or $base.EndsWith(".so"))) {
        return $true
    }
    if ($Scope -eq "firmwares" -and ($base.EndsWith(".bin") -or $base.EndsWith(".uf2") -or $base.EndsWith(".zip") -or $base.EndsWith(".fw") -or $base.EndsWith(".hex") -or $base.EndsWith(".json"))) {
        return $true
    }
    return $false
}

function Remove-StaleOldArtifactsInSubdir {
    param(
        [string]$DirPath,
        [string]$Scope,
        [int]$Depth = 1
    )
    if ($Depth -gt 4 -or [string]::IsNullOrWhiteSpace($DirPath) -or -not (Test-Path -LiteralPath $DirPath)) { return }
    $dirInfo = Get-Item -LiteralPath $DirPath -Force -ErrorAction SilentlyContinue
    if ($null -eq $dirInfo -or (Test-IsReparsePoint $dirInfo)) { return }
    foreach ($entry in @(Get-ChildItem -LiteralPath $DirPath -Force -ErrorAction SilentlyContinue)) {
        if (Test-IsReparsePoint $entry) { continue }
        if ($entry.PSIsContainer) {
            Remove-StaleOldArtifactsInSubdir -DirPath $entry.FullName -Scope $Scope -Depth ($Depth + 1)
        } elseif (Test-StaleOldArtifactName -Name $entry.Name -Scope $Scope) {
            Remove-Item -LiteralPath $entry.FullName -Force -ErrorAction SilentlyContinue
        }
    }
}

function Remove-StaleOldArtifacts {
    param([string]$RootDir)
    if ([string]::IsNullOrWhiteSpace($RootDir) -or -not (Test-Path -LiteralPath $RootDir)) { return }
    $knownSubdirs = @("lh-libs", "firmwares", "apps")
    foreach ($entry in @(Get-ChildItem -LiteralPath $RootDir -Force -ErrorAction SilentlyContinue)) {
        if (Test-IsReparsePoint $entry) { continue }
        if ($entry.PSIsContainer) {
            $lower = $entry.Name.ToLowerInvariant()
            if ($knownSubdirs -contains $lower) {
                Remove-StaleOldArtifactsInSubdir -DirPath $entry.FullName -Scope $lower -Depth 1
            }
        } elseif (Test-StaleOldArtifactName -Name $entry.Name -Scope "") {
            Remove-Item -LiteralPath $entry.FullName -Force -ErrorAction SilentlyContinue
        }
    }
}

function Copy-FileWithFallback {
    param(
        [Parameter(Mandatory=$true)][string]$SrcFile,
        [Parameter(Mandatory=$true)][string]$DstFile,
        [System.Collections.ArrayList]$Records = $null
    )
    $parent = Split-Path -Path $DstFile -Parent
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }

    if ($null -ne $Records) {
        if (Test-Path -LiteralPath $DstFile) {
            $oldPath = "$DstFile.old-$(Get-OldSuffixStamp)"
            $movedToOld = $false
            for ($attempt = 0; $attempt -lt 8; $attempt++) {
                try {
                    Clear-ReadOnlyAttribute $DstFile
                    Move-Item -LiteralPath $DstFile -Destination $oldPath -Force -ErrorAction Stop
                    $movedToOld = $true
                    break
                } catch {
                    Start-Sleep -Milliseconds 350
                }
            }
            if (-not $movedToOld) {
                throw "无法替换被占用的文件: $DstFile"
            }
            # Journal the move immediately. A copy failure must use the same checked rollback.
            [void]$Records.Add(@{ Dst = $DstFile; Backup = $oldPath; Existed = $true })
        } else {
            [void]$Records.Add(@{ Dst = $DstFile; Backup = $null; Existed = $false })
        }
        for ($attempt = 0; $attempt -lt 8; $attempt++) {
            try {
                Copy-Item -LiteralPath $SrcFile -Destination $DstFile -Force -ErrorAction Stop
                return
            } catch {
                Start-Sleep -Milliseconds 250
            }
        }
        throw "复制更新文件失败: $DstFile"
    }

    $copied = $false
    for ($attempt = 0; $attempt -lt 8; $attempt++) {
        try {
            Clear-ReadOnlyAttribute $DstFile
            Copy-Item -LiteralPath $SrcFile -Destination $DstFile -Force -ErrorAction Stop
            $copied = $true
            break
        } catch {
            Start-Sleep -Milliseconds 350
        }
    }
    if (-not $copied -and (Test-Path -LiteralPath $DstFile)) {
        $oldPath = "$DstFile.old-$(Get-OldSuffixStamp)"
        $movedToOld = $false
        try {
            Clear-ReadOnlyAttribute $DstFile
            Move-Item -LiteralPath $DstFile -Destination $oldPath -Force -ErrorAction Stop
            $movedToOld = $true
            Copy-Item -LiteralPath $SrcFile -Destination $DstFile -Force -ErrorAction Stop
            $copied = $true
        } catch {
            if ($movedToOld -and (Test-Path -LiteralPath $oldPath)) {
                try {
                    if (Test-Path -LiteralPath $DstFile) {
                        Remove-Item -LiteralPath $DstFile -Force -ErrorAction SilentlyContinue
                    }
                    Move-Item -LiteralPath $oldPath -Destination $DstFile -Force -ErrorAction SilentlyContinue
                } catch {}
            }
        }
    }
    if (-not $copied) {
        throw "Failed to copy $SrcFile to $DstFile"
    }
}

function Copy-PayloadTree {
    param(
        [Parameter(Mandatory=$true)][string]$Src,
        [Parameter(Mandatory=$true)][string]$Dst,
        [System.Collections.ArrayList]$Records = $null
    )
    if (-not (Test-Path -LiteralPath $Dst)) {
        New-Item -ItemType Directory -Path $Dst -Force | Out-Null
    }
    try {
        Remove-StaleOldArtifacts -RootDir $Dst
    } catch {}
    $srcRoot = [System.IO.Path]::GetFullPath($Src).TrimEnd('\', '/')
    $items = @(Get-ChildItem -LiteralPath $srcRoot -Recurse -Force)
    foreach ($item in $items) {
        if (-not $item.PSIsContainer) { continue }
        $rel = $item.FullName.Substring($srcRoot.Length).TrimStart('\', '/')
        if ([string]::IsNullOrWhiteSpace($rel)) { continue }
        $destPath = Join-Path $Dst $rel
        if (-not (Test-Path -LiteralPath $destPath)) {
            New-Item -ItemType Directory -Path $destPath -Force | Out-Null
        }
    }
    $stampNames = @("VERSION.txt", "BUILD.json", "BUILD.txt")
    $fileItems = @($items | Where-Object { -not $_.PSIsContainer })
    $regularFiles = @()
    $stampFiles = @()
    foreach ($item in $fileItems) {
        $rel = $item.FullName.Substring($srcRoot.Length).TrimStart('\', '/')
        if ([string]::IsNullOrWhiteSpace($rel)) { continue }
        if ($stampNames -contains $rel) {
            $stampFiles += $item
        } else {
            $regularFiles += $item
        }
    }
    foreach ($item in ($regularFiles + $stampFiles)) {
        $rel = $item.FullName.Substring($srcRoot.Length).TrimStart('\', '/')
        if ([string]::IsNullOrWhiteSpace($rel)) { continue }
        $destPath = Join-Path $Dst $rel
        Copy-FileWithFallback -SrcFile $item.FullName -DstFile $destPath -Records $Records
    }
}

function Write-OtaLastError {
    param([string]$Message)
    if ([string]::IsNullOrWhiteSpace($DataDir)) { return }
    try {
        if (-not (Test-Path -LiteralPath $DataDir)) {
            New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
        }
        $errFile = Join-Path $DataDir "ota-last-error.txt"
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($errFile, $Message, $utf8NoBom)
    } catch {}
}

$legacyFiles = @(
    "openhouse-overlay.exe",
    "openhouse-overlay.vrmanifest",
    "doorman-dongle-manager.exe",
    "openhouse-installer.exe",
    "update-checker.exe",
    "openhouse-check.exe"
)

function Remove-LegacyBinariesInDir {
    param([string]$DirPath)
    if ([string]::IsNullOrWhiteSpace($DirPath) -or -not (Test-Path -LiteralPath $DirPath)) { return }
    foreach ($lf in $legacyFiles) {
        $cand = Join-Path $DirPath $lf
        if (Test-Path -LiteralPath $cand) {
            Remove-Item -LiteralPath $cand -Force -ErrorAction SilentlyContinue
        }
    }
}

function Lock-InstallDirectory([string]$Directory) {
    $path = Join-Path $Directory ".xjbhouse-install.lock"
    return [IO.FileStream]::new($path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite,
                                [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
}

function Assert-ImageHash([string]$Path, [string]$Expected) {
    $file = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ((Test-IsReparsePoint $file) -or $Expected -notmatch '^[a-f0-9]{64}$' -or
        (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash -ne $Expected) {
        throw "驱动文件校验失败，已停止更新 $Path"
    }
}

function Assert-DriverIdle {
    $hostsToCheck = @(
        "steam", "steamwebhelper", "vrserver", "vrmonitor", "vrcompositor", "vrdashboard",
        "vrwebhelper", "vrstartup", "vrservice", "monado-service", "lhsession",
        "doorman-dongle-manager", "openhouse-installer", "openhouse-overlay",
        "update-checker", "openhouse-check"
    )
    $processes = @(Get-Process -ErrorAction Stop)
    if (!$processes.Count) { throw "无法确认 SteamVR 和刷写工具已退出" }
    foreach ($process in $processes) {
        if ($process.ProcessName -eq "lighthouse_watchman_update" -or
            ($DriverTarget -and $hostsToCheck -contains $process.ProcessName)) {
            throw "检测到进程 $($process.ProcessName) 正在运行，请退出后重新确认更新"
        }
    }
}

function Assert-DriverUnchanged {
    Assert-ImageHash $DriverTarget $CurrentHash
    Assert-ImageHash "$DriverTarget.stock" $StockHash
    # A mapped image can outlive its host. Require exclusive write access before swapping.
    $probe = [IO.File]::Open($DriverTarget, 'Open', 'ReadWrite', 'None')
    $probe.Dispose()
}

$installation = $flash = $driverLock = $packageLock = $nextDriver = $null
$updateFailed = $false
$maintenance = $null
$replacedRecords = New-Object System.Collections.ArrayList

try {
    if ($ParentPid -gt 0) {
        try {
            $ev = [System.Threading.EventWaitHandle]::OpenExisting("Local\XJBHouseVrOverlayStop")
            if ($ev) {
                $null = $ev.Set()
                $ev.Dispose()
            }
        } catch {}
        $deadline = (Get-Date).AddSeconds(15)
        while ((Get-Date) -lt $deadline) {
            $proc = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
            if (-not $proc) { break }
            Start-Sleep -Milliseconds 200
        }
        if (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue) { throw "应用仍在退出，已停止更新" }
    }

    $overlayWaitDeadline = (Get-Date).AddMilliseconds(1500)
    while ((Get-Date) -lt $overlayWaitDeadline) {
        $lingering = @(Get-LingeringXjbProcesses)
        if ($lingering.Count -eq 0) { break }
        Start-Sleep -Milliseconds 150
    }
    if (@(Get-LingeringXjbProcesses).Count -gt 0) { throw "仍有活动进程，已停止替换文件" }

    if (-not [string]::IsNullOrWhiteSpace($DataDir)) {
        if (-not (Test-Path -LiteralPath $DataDir)) {
            New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
        }
        # All opens are non-blocking. Fail if a flash or installer won the handoff after parent exit.
        $installation = [IO.File]::Open((Join-Path $DataDir "driver-install.lock"), 'OpenOrCreate', 'ReadWrite', 'None')
        $flash = [IO.File]::Open((Join-Path $DataDir "firmware_flash.lock"), 'OpenOrCreate', 'ReadWrite', 'None')
        $maintenance = [IO.File]::Open((Join-Path $DataDir "maintenance.lock"), 'OpenOrCreate', 'ReadWrite', 'None')
        if ($DriverTarget) {
            $driverLock = Lock-InstallDirectory (Split-Path -LiteralPath $DriverTarget)
        }
        $packageLock = Lock-InstallDirectory $DataDir
    }

    if (!$DriverTarget -and ($CurrentHash -or $StockHash -or $PayloadHash)) {
        throw "驱动更新目录缺失，已停止更新"
    }
    Assert-DriverIdle
    if ($DriverTarget) {
        if (!$driverLock -or !$maintenance -or !$flash) { throw "无法独占驱动更新目录" }
        Assert-DriverUnchanged
        $payloadDriver = Join-Path $PayloadDir "driver_lighthouse.dll"
        Assert-ImageHash $payloadDriver $PayloadHash
        # Prepare a complete replacement on the same volume, away from the active DLL.
        $nextDriver = "$DriverTarget.next-$([guid]::NewGuid().ToString('N'))"
        [IO.File]::Copy($payloadDriver, $nextDriver, $false)
        Assert-ImageHash $nextDriver $PayloadHash
    }

    $destinations = @($TargetDir)
    if ($dataKey) {
        if ($targetKey -ne $dataKey) { $destinations += $DataDir }
        $savedPkg = Join-Path $DataDir "package"
        if ((Test-Path -LiteralPath $savedPkg) -and (Normalize-PathKey $savedPkg) -ne $targetKey) {
            $destinations += $savedPkg
        }
    }
    foreach ($dest in $destinations) {
        Copy-PayloadTree -Src $PayloadDir -Dst $dest -Records $replacedRecords
        if ($DriverTarget) {
            Assert-ImageHash (Join-Path $dest "driver_lighthouse.dll") $PayloadHash
        }
    }

    if ($DriverTarget) {
        Assert-DriverUnchanged
        Assert-DriverIdle
        $previousDriver = "$DriverTarget.old-$(Get-OldSuffixStamp)"
        [IO.File]::Replace($nextDriver, $DriverTarget, $previousDriver)
        $nextDriver = $null
        [void]$replacedRecords.Add(@{ Dst = $DriverTarget; Backup = $previousDriver; Existed = $true })
        Assert-ImageHash $previousDriver $CurrentHash
        Assert-ImageHash $DriverTarget $PayloadHash
        Assert-ImageHash "$DriverTarget.stock" $StockHash
        Assert-DriverIdle
    }

    # Commit only after all copies and the installed driver pass readback.
    foreach ($rec in $replacedRecords) {
        if ($rec.Backup) {
            Remove-Item -LiteralPath $rec.Backup -Force -ErrorAction SilentlyContinue
        }
    }
    $replacedRecords.Clear()

    if ($dataKey) {
        try {
            $bsHelperSrc = Join-Path $PayloadDir "apps\openhouse-basestations.exe"
            if (Test-Path -LiteralPath $bsHelperSrc) {
                Copy-FileWithFallback -SrcFile $bsHelperSrc -DstFile (Join-Path $DataDir "openhouse-basestations.exe")
            }
        } catch {}
    }

    try {
        Remove-LegacyBinariesInDir $TargetDir
        Remove-LegacyBinariesInDir (Join-Path $TargetDir "apps")
        if (-not [string]::IsNullOrWhiteSpace($DataDir)) {
            Remove-LegacyBinariesInDir $DataDir
            Remove-LegacyBinariesInDir (Join-Path $DataDir "package")
        }
        if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
            $legacyOh = Join-Path $env:LOCALAPPDATA "openhouse"
            if (Test-Path -LiteralPath $legacyOh) {
                Remove-LegacyBinariesInDir $legacyOh
                $legacyOhPkg = Join-Path $legacyOh "package"
                if (Test-Path -LiteralPath $legacyOhPkg) {
                    Remove-LegacyBinariesInDir $legacyOhPkg
                    Remove-Item -LiteralPath $legacyOhPkg -Recurse -Force -ErrorAction SilentlyContinue
                }
            }
        }
    } catch {}

    try {
        if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
            $programsDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
            $xjbMenu = Join-Path $programsDir "XJBHouse"
            $legacyMenu = Join-Path $programsDir "openhouse"
            $hadMenu = (Test-Path -LiteralPath $xjbMenu) -or (Test-Path -LiteralPath $legacyMenu)
            if (Test-Path -LiteralPath $legacyMenu) {
                Remove-Item -LiteralPath $legacyMenu -Recurse -Force -ErrorAction SilentlyContinue
            }
            $rootStudioLnk = Join-Path $programsDir "XJBHouse Studio.lnk"
            if (Test-Path -LiteralPath $rootStudioLnk) {
                Remove-Item -LiteralPath $rootStudioLnk -Force -ErrorAction SilentlyContinue
            }
            if ($hadMenu) {
                if (-not (Test-Path -LiteralPath $xjbMenu)) {
                    New-Item -ItemType Directory -Path $xjbMenu -Force | Out-Null
                }
                $staleLnk = Join-Path $xjbMenu "XJBHouse Studio.lnk"
                if (Test-Path -LiteralPath $staleLnk) {
                    Remove-Item -LiteralPath $staleLnk -Force -ErrorAction SilentlyContinue
                }
                $dataExe = if (-not [string]::IsNullOrWhiteSpace($DataDir)) { Join-Path $DataDir "xjbhouse.exe" } else { "" }
                $lnkTarget = if (-not [string]::IsNullOrWhiteSpace($dataExe) -and (Test-Path -LiteralPath $dataExe)) {
                    $dataExe
                } else {
                    Join-Path $TargetDir "xjbhouse.exe"
                }
                if (Test-Path -LiteralPath $lnkTarget) {
                    $wsh = New-Object -ComObject WScript.Shell
                    $sc = $wsh.CreateShortcut((Join-Path $xjbMenu "XJBHouse.lnk"))
                    $sc.TargetPath = $lnkTarget
                    $sc.WorkingDirectory = Split-Path -Path $lnkTarget -Parent
                    $sc.Description = "XJBHouse: SteamVR Lighthouse tracking, 3D room, Doorman RF & firmware tools"
                    $sc.IconLocation = "$lnkTarget,0"
                    $sc.Save()
                }
            }
        }
    } catch {}

    if (-not [string]::IsNullOrWhiteSpace($DataDir)) {
        $prevErr = Join-Path $DataDir "ota-last-error.txt"
        if (Test-Path -LiteralPath $prevErr) {
            Remove-Item -LiteralPath $prevErr -Force -ErrorAction SilentlyContinue
        }
    }
} catch {
    $updateFailed = $true
    $errMsg = if ($_.Exception -and -not [string]::IsNullOrWhiteSpace($_.Exception.Message)) {
        $_.Exception.Message
    } else {
        "桌面端更新过程中发生未知错误，已自动回滚至旧版本"
    }
    for ($i = $replacedRecords.Count - 1; $i -ge 0; $i--) {
        $rec = $replacedRecords[$i]
        for ($rb = 0; $rb -lt 4; $rb++) {
            try {
                if ($rec.Existed) {
                    if (Test-Path -LiteralPath $rec.Dst) {
                        Clear-ReadOnlyAttribute $rec.Dst
                        # Windows PowerShell converts a null backup path to an invalid empty string.
                        $discard = "$($rec.Backup).discard"
                        [IO.File]::Replace($rec.Backup, $rec.Dst, $discard)
                        Remove-Item -LiteralPath $discard -Force -ErrorAction SilentlyContinue
                    } else {
                        [IO.File]::Move($rec.Backup, $rec.Dst)
                    }
                } elseif (Test-Path -LiteralPath $rec.Dst) {
                    Clear-ReadOnlyAttribute $rec.Dst
                    Remove-Item -LiteralPath $rec.Dst -Force -ErrorAction Stop
                }
                break
            } catch {
                if ($rb -eq 3) { $errMsg += " 回滚未完成，请检查 $($rec.Dst) 和备份 $($rec.Backup)" }
                Start-Sleep -Milliseconds 200
            }
        }
    }
    Write-OtaLastError -Message $errMsg
} finally {
    if ($nextDriver) { Remove-Item -LiteralPath $nextDriver -Force -ErrorAction SilentlyContinue }
    foreach ($lock in @($packageLock, $driverLock)) {
        if ($null -ne $lock) { try { $lock.Dispose() } catch {} }
    }
    if ($null -ne $maintenance) {
        try { $maintenance.Dispose() } catch {}
        $maintenance = $null
    }
    foreach ($lock in @($flash, $installation)) {
        if ($null -ne $lock) { try { $lock.Dispose() } catch {} }
    }
    if (-not [string]::IsNullOrWhiteSpace($StagingDir) -and (Test-Path -LiteralPath $StagingDir)) {
        try {
            Start-Sleep -Milliseconds 200
            Remove-Item -LiteralPath $StagingDir -Recurse -Force -ErrorAction SilentlyContinue
        } catch {}
    }
    $parentExited = ($ParentPid -le 0) -or -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)
    $exePath = Join-Path $TargetDir "xjbhouse.exe"
    if ($parentExited -and (Test-Path -LiteralPath $exePath)) {
        try {
            if ($updateFailed) {
                Start-Process -FilePath $exePath -WorkingDirectory $TargetDir | Out-Null
            } else {
                Start-Process -FilePath $exePath -ArgumentList "--open-tab","firmware","--post-ota" -WorkingDirectory $TargetDir | Out-Null
            }
        } catch {}
    }
}
