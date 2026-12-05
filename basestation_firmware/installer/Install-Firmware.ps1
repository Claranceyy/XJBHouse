# Installs the lhbs firmware on a 1.0 base station (Windows).
#
#   Install-Firmware.bat                       back up the base station, then install
#   Install-Firmware.bat -Restore BACKUP.bin   put a backup back
param([string]$Restore = "")

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

function Fail([string]$text) {
  Write-Host ""
  Write-Host "Error: $text" -ForegroundColor Red
  exit 1
}

if ($Restore) {
  $image = $Restore
} else {
  $found = Get-ChildItem -Path (Join-Path $here "firmware") -Filter *.bin -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $found) { Fail "no firmware file in $here\firmware" }
  $image = $found.FullName
}
if (-not (Test-Path $image)) { Fail "$image not found" }
$imageBytes = [IO.File]::ReadAllBytes((Resolve-Path $image))

# The LPC11U37 refuses to boot an image whose first 8 words don't add up to zero.
function Test-Vectors([byte[]]$bytes) {
  if ($bytes.Length -lt 1024) { return $false }
  [uint64]$sum = 0
  for ($i = 0; $i -lt 8; $i++) { $sum = ($sum + [BitConverter]::ToUInt32($bytes, $i * 4)) % 4294967296 }
  return $sum -eq 0
}
if (-not (Test-Vectors $imageBytes)) { Fail "$image is not a valid firmware image (bad checksum)" }
# A code read protection word at 0x2FC would lock out the USB bootloader for good
# (NO_ISP, CRP1-3): such an image is never written.
if ($imageBytes.Length -ge 0x300) {
  $crp = [BitConverter]::ToUInt32($imageBytes, 0x2FC)
  # As text: PowerShell types 0x87654321 as a negative Int32, so CRP2 never matched (#58).
  if (@('4e697370', '12345678', '87654321', '43218765') -contains $crp.ToString('x8')) { Fail "$image would lock the base station's bootloader; refusing to write it" }
}
if ($imageBytes.Length -gt 131072) { Fail "$image is larger than the base station's 128 KB flash" }

# Associate a volume with its physical USB device. Disk numbers and letters can be reused.
function Get-UsbIdentity($logical) {
  $drive = [pscustomobject]@{ Root = $logical.DeviceID; Serial = ''; Port = ''; Arrival = '' }
  $part = @(Get-CimAssociatedInstance -InputObject $logical -Association Win32_LogicalDiskToPartition)
  if ($part.Count -ne 1) { return $drive }
  $disk = @(Get-CimAssociatedInstance -InputObject $part[0] -Association Win32_DiskDriveToDiskPartition)
  if ($disk.Count -ne 1) { return $drive }
  $id = $disk[0].PNPDeviceID
  while ($id) {
    if ($id -match '^USB\\VID_[^\\]+\\([^\\]+)$' -and $id -notmatch '&MI_') {
      $serial = $id.Substring($id.LastIndexOf('\') + 1)
      $caps = Get-PnpDeviceProperty -InstanceId $id -KeyName DEVPKEY_Device_Capabilities -ErrorAction SilentlyContinue
      if ($serial -notmatch '&' -and $caps -and ($caps.Data -band 16)) { $drive.Serial = $serial }
      $loc = Get-PnpDeviceProperty -InstanceId $id -KeyName DEVPKEY_Device_LocationPaths -ErrorAction SilentlyContinue
      if ($loc -and $loc.Data) { $drive.Port = @($loc.Data)[0] }
      $at = Get-PnpDeviceProperty -InstanceId $id -KeyName DEVPKEY_Device_LastArrivalDate -ErrorAction SilentlyContinue
      if ($at -and $at.Data -is [datetime] -and $at.Data -gt [datetime]::FromFileTimeUtc(0)) {
        $drive.Arrival = $at.Data.ToFileTimeUtc().ToString()
      }
      break
    }
    $parent = Get-PnpDeviceProperty -InstanceId $id -KeyName DEVPKEY_Device_Parent -ErrorAction SilentlyContinue
    if (-not $parent -or $parent.Data -eq $id) { break }
    $id = $parent.Data
  }
  return $drive
}

function Get-BaseDrives {
  foreach ($vol in Get-CimInstance Win32_LogicalDisk -Filter "VolumeName = 'CRP DISABLD'") {
    $file = Get-Item -LiteralPath "$($vol.DeviceID)\firmware.bin" -ErrorAction SilentlyContinue
    if ($file -and $file.Length -eq 131072) { Get-UsbIdentity $vol }
  }
}

function Select-Drive($drives, $expected, [bool]$replug) {
  if ($drives.Count -eq 0) { return }
  if ($drives.Count -ne 1) { Fail "more than one base station is connected; connect only the selected station" }
  $now = $drives[0]
  if (-not $now.Serial -and (-not $now.Port -or -not $now.Arrival)) {
    Fail "the base station's USB identity could not be read"
  }
  if (-not $expected) { return $now }
  if ($replug -and -not $expected.Serial) { Fail "a serial-less base station cannot be identified after replugging" }
  if ($now.Serial -ne $expected.Serial -or ((-not $expected.Serial -or -not $replug) -and
      $expected.Port -and $now.Port -ne $expected.Port)) { Fail "a different USB device was connected" }
  if (-not $replug -and ($now.Root -ne $expected.Root -or $now.Arrival -ne $expected.Arrival)) {
    Fail "the base station reconnected; start again before writing"
  }
  return $now
}

function Wait-Drive($expected = $null) {
  Write-Host "Waiting for the selected base station in bootloader mode..."
  Write-Host "Hold the rear button while reconnecting its power and USB cable. Use the same USB port."
  do {
    $candidate = Select-Drive @(Get-BaseDrives) $expected ($null -ne $expected)
    if ($candidate -and (-not $expected -or -not $expected.Arrival -or $candidate.Arrival -ne $expected.Arrival)) {
      return $candidate
    }
    Start-Sleep -Milliseconds 500
  } while ($true)
}

function Assert-Drive($expected) {
  if (-not (Select-Drive @(Get-BaseDrives) $expected $false)) { Fail "the selected base station disconnected" }
}

function Read-Image($drive) {
  Assert-Drive $drive
  $bytes = [IO.File]::ReadAllBytes("$($drive.Root)\firmware.bin")
  Assert-Drive $drive
  if ($bytes.Length -ne 131072) { Fail "could not read the complete base station image" }
  return ,$bytes
}

function Eject($drive) {
  Assert-Drive $drive
  try { (New-Object -ComObject Shell.Application).Namespace(17).ParseName($drive.Root).InvokeVerb("Eject") } catch { }
  Start-Sleep -Seconds 2
}

function Same([byte[]]$a, [byte[]]$b, [int]$count) {
  if ($a.Length -lt $count -or $b.Length -lt $count) { return $false }
  for ($i = 0; $i -lt $count; $i++) { if ($a[$i] -ne $b[$i]) { return $false } }
  return $true
}

# Writes in place, straight through to the device. Copying the file over (or dragging
# it in Explorer) replaces it, and that can scramble the flash; this doesn't.
function Write-Image([byte[]]$bytes, $drive) {
  Assert-Drive $drive
  $size = [int]([math]::Ceiling($bytes.Length / 512) * 512)
  $padded = New-Object byte[] $size
  for ($i = 0; $i -lt $size; $i++) { $padded[$i] = 0xFF }
  [Array]::Copy($bytes, $padded, $bytes.Length)
  $stream = New-Object IO.FileStream("$($drive.Root)\firmware.bin", [IO.FileMode]::Open, [IO.FileAccess]::Write,
                                     [IO.FileShare]::Read, 512, [IO.FileOptions]::WriteThrough)
  try {
    Assert-Drive $drive
    if ($stream.Length -ne 131072) { Fail "base station flash size changed" }
    $stream.Write($padded, 0, $padded.Length)
    $stream.Flush($true)
  } finally {
    $stream.Close()
  }
}

Write-Host ""
Write-Host "                                                                              " -BackgroundColor Red
Write-Host "   !!!  WARNING: ONLY FOR LIGHTHOUSE 1.0 BASE STATIONS (HTC VIVE, 2016)  !!!   " -ForegroundColor White -BackgroundColor Red
Write-Host "                                                                              " -BackgroundColor Red
Write-Host ""
Write-Host "  This firmware is ONLY for Lighthouse 1.0 base stations: the HTC ones that came" -ForegroundColor Yellow
Write-Host "  with the original Vive (model 1.0, a mode button and channel letter on the back)." -ForegroundColor Yellow
Write-Host ""
Write-Host "  NEVER use it on a Lighthouse 2.0 base station (Valve Index / SteamVR Base" -ForegroundColor Yellow
Write-Host "  Station 2.0, or HTC's Base Station 2.0). It will BRICK a 2.0 base station." -ForegroundColor Yellow
Write-Host ""
Write-Host "  If you're not sure which one you have, STOP and close this window." -ForegroundColor Yellow
Write-Host ""
$generation = Read-Host "Type 1.0 to confirm this is a Lighthouse 1.0 base station"
if ($generation.Trim() -ne "1.0") { Write-Host "Stopped. Nothing was changed."; exit 0 }
Write-Host ""

Write-Host "lhbs base station firmware installer"
Write-Host ""
if ($Restore) {
  Write-Host "This puts back: $(Split-Path -Leaf $image)"
} else {
  Write-Host "This installs: $(Split-Path -Leaf $image)"
  Write-Host "Your base station's current firmware is saved first, so you can always go back."
}
Write-Host ""

$drive = Wait-Drive
Write-Host "Found the base station ($($drive.Root), $($drive.Port), $($drive.Serial))."

$backup = ""
if (-not $Restore) {
  Write-Host ""
  Write-Host "Type the serial number from the sticker on the base station (it looks like"
  $serial = Read-Host "LHB-1A2B3C4D), or just press Enter to skip"
  $serial = ($serial.ToUpper() -replace '[^A-Z0-9-]', '')
  if (-not $serial) { $serial = "basestation" }
  if ($serial -match '^[0-9A-F]{8}$') { $serial = "LHB-$serial" }
  $folder = Join-Path $here "backups"
  New-Item -ItemType Directory -Force -Path $folder | Out-Null
  $backup = Join-Path $folder ("$serial-" + (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + [guid]::NewGuid().ToString("N") + ".bin")
  $current = Read-Image $drive
  if ($current.Length -eq 0) { Fail "could not read the current firmware" }
  [IO.File]::WriteAllBytes($backup, $current)
  Write-Host "Saved the current firmware to backups\$(Split-Path -Leaf $backup)"
  if (Same $imageBytes $current $imageBytes.Length) {
    Write-Host ""
    Write-Host "This firmware is already installed. Nothing to do."
    Eject $drive
    exit 0
  }
}

Write-Host ""
$answer = Read-Host "Write it now? [y/N]"
if ($answer -notmatch '^[Yy]') { Write-Host "Nothing written."; Eject $drive; exit 0 }

Write-Image $imageBytes $drive
if (-not $drive.Serial) {
  $check = Read-Image $drive
  $matchesImage = Same $imageBytes $check $imageBytes.Length
  Eject $drive
  if (-not $matchesImage) { Fail "read-back on the original connection failed" }
  Write-Host "Written and verified on this USB connection. The bootloader has no unique serial for a post-replug identity check."
  Write-Host "Unplug the USB cable and power cycle the base station."
  exit 0
}
Eject $drive
Write-Host "Written."
Write-Host ""
Write-Host "Now check it: unplug the base station, hold the button again and plug it back in."
# If Windows supplies no arrival time, observe an actual removal before reading back.
if (-not $drive.Arrival) { while (@(Get-BaseDrives).Count) { Start-Sleep -Milliseconds 500 } }
$drive = Wait-Drive $drive
$check = Read-Image $drive
Eject $drive
if (Same $imageBytes $check $imageBytes.Length) {
  Write-Host ""
  Write-Host "All good. Unplug the base station and plug its power back in (without holding"
  Write-Host "the button). It starts with the new firmware."
  exit 0
}
Write-Host ""
Write-Host "The check failed: the base station doesn't have the right firmware." -ForegroundColor Red
if ($backup) { Write-Host "Run it again, or put your backup back with:  Install-Firmware.bat -Restore `"$backup`"" }
exit 2
