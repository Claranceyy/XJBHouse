#!/usr/bin/env bash
# Installs the lhbs firmware on a 1.0 base station (Linux).
#
#   ./install-firmware.sh                 back up the base station, then install
#   ./install-firmware.sh --restore FILE  put a backup back
#
# Needs: udisks2 (udisksctl), util-linux (lsblk, findmnt), coreutils. No root.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
label="CRP DISABLD"
restore=""
if [[ ${1:-} == --restore ]]; then
  restore=${2:?"usage: $0 --restore BACKUP.bin"}
fi

fail() { printf '\nError: %s\n' "$*" >&2; exit 1; }

for tool in lsblk findmnt udisksctl dd od cmp stat readlink; do
  command -v "$tool" >/dev/null || fail "'$tool' is missing. Install udisks2 and util-linux, then try again."
done

if [[ -n $restore ]]; then
  image=$restore
else
  image=$(ls "$here"/firmware/*.bin 2>/dev/null | head -n1 || true)
  [[ -n $image ]] || fail "no firmware file in $here/firmware"
fi
[[ -f $image ]] || fail "$image not found"

# The LPC11U37 refuses to boot an image whose first 8 words don't add up to zero.
vector_ok() {
  local sum
  sum=$(od -An -v -tu4 -N32 "$1" | tr -s ' ' '\n' | awk 'NF {s = (s + $1) % 4294967296} END {print s + 0}')
  [[ $sum == 0 ]]
}
size=$(stat -c %s "$image")
(( size >= 1024 && size <= 131072 )) || fail "firmware size is outside the 1–128 KiB range"
vector_ok "$image" || fail "$image is not a valid firmware image (bad checksum)"
# A code read protection word at 0x2FC would lock out the USB bootloader for good
# (NO_ISP, CRP1-3): such an image is never written.
crp=$(od -An -v -tx4 -j 764 -N4 "$image" | tr -d ' ')
case $crp in
  4e697370|12345678|87654321|43218765) fail "$image would lock the base station's bootloader; refusing to write it" ;;
esac
# Keep the physical USB port and the bus address assigned on this connection. A disk
# node, volume label and mount point may all be reused by a different device.
scan_base() {
  local listing path name node bus address count=0
  dev=""; usb_serial=""; usb_port=""; arrival=""
  listing=$(lsblk -rno PATH,LABEL) || fail "could not list USB disks"
  while read -r path name; do
    [[ $name == 'CRP\x20DISABLD' || $name == "$label" ]] || continue
    dev=$path
    count=$((count + 1))
  done <<< "$listing"
  (( count <= 1 )) || fail "multiple bootloader drives found; connect only the intended base station"
  (( count == 1 )) || return 1
  node=$(readlink -f "/sys/class/block/${dev##*/}") || fail "cannot identify $dev"
  while [[ $node != / && ! -f $node/idVendor ]]; do node=${node%/*}; [[ -n $node ]] || break; done
  [[ -n $node && -f $node/idVendor ]] || fail "no physical USB identity for $dev"
  usb_port=$node
  [[ ! -r $node/serial ]] || IFS= read -r usb_serial < "$node/serial"
  IFS= read -r bus < "$node/busnum" && IFS= read -r address < "$node/devnum" || fail "cannot identify this USB connection"
  arrival="$bus-$address"
}

mount_base() {
  local targets
  targets=$(findmnt -rn -o TARGET -S "$dev") || {
    udisksctl mount -b "$dev" >/dev/null || fail "could not mount $dev"
    targets=$(findmnt -rn -o TARGET -S "$dev") || fail "could not locate the mounted base station"
  }
  [[ -n $targets && $targets != *$'\n'* ]] || fail "ambiguous mount points for $dev"
  printf -v mnt '%b' "$targets"
  [[ -f $mnt/firmware.bin && ! -L $mnt/firmware.bin &&
      $(stat -c %s "$mnt/firmware.bin") == 131072 ]] || fail "not a 128 KiB Lighthouse 1.0 bootloader"
}

assert_attached() {
  scan_base || fail "the base station disconnected"
  [[ $dev == "$expected_dev" && $usb_serial == "$expected_serial" &&
     $usb_port == "$expected_port" && $arrival == "$expected_arrival" ]] ||
    fail "the selected USB connection changed; start again"
}

# Pin the mount before opening firmware.bin so that a later reuse of its path
# cannot redirect the read or write onto a replacement volume.
pin_mount() {
  assert_attached
  exec {root_fd}< "$mnt" || fail "could not open the selected mount"
  pinned="/proc/self/fd/$root_fd"
  [[ $(stat -Lc %d "$pinned") == "$(stat -Lc %r "$dev")" &&
     ! -L $pinned/firmware.bin && $(stat -Lc %s "$pinned/firmware.bin") == 131072 ]] ||
    fail "selected mount no longer belongs to the base station"
  assert_attached
}

eject() {
  assert_attached
  udisksctl unmount -b "$dev" >/dev/null || fail "could not unmount the base station"
}

wait_for_replug() {
  [[ -n $expected_serial ]] || fail "cannot identify a serial-less base station after reconnecting"
  while :; do
    if scan_base; then
      [[ $usb_serial == "$expected_serial" && ( -n $expected_serial || $usb_port == "$expected_port" ) ]] ||
        fail "a different base station appeared during verification"
      if [[ $arrival != "$expected_arrival" || $usb_port != "$expected_port" ]]; then
        expected_dev=$dev; expected_arrival=$arrival; expected_port=$usb_port
        mount_base
        return
      fi
    fi
    sleep 1
  done
}

# Writes in place, sector by sector, straight to the device. Copying the file over
# (or dragging it in a file manager) can scramble the flash; this doesn't.
write_image() {
  local padded
  padded=$(mktemp)
  cp "$1" "$padded"
  local pad=$(( (512 - size % 512) % 512 ))
  (( pad )) && head -c "$pad" /dev/zero | tr '\0' '\377' >> "$padded"
  dd if="$padded" of="$2/firmware.bin" bs=512 conv=notrunc,nocreat oflag=direct status=none
  sync
  rm -f "$padded"
}

red=$'\e[1;37;41m' yellow=$'\e[1;33m' reset=$'\e[0m'
[[ -t 1 ]] || red="" yellow="" reset=""
cat <<TXT

${red}                                                                              ${reset}
${red}   !!!  WARNING: ONLY FOR LIGHTHOUSE 1.0 BASE STATIONS (HTC VIVE, 2016)  !!!   ${reset}
${red}                                                                              ${reset}

${yellow}  This firmware is ONLY for Lighthouse 1.0 base stations: the HTC ones that came
  with the original Vive (model 1.0, a mode button and channel letter on the back).

  NEVER use it on a Lighthouse 2.0 base station (Valve Index / SteamVR Base
  Station 2.0, or HTC's Base Station 2.0). It will BRICK a 2.0 base station.

  If you're not sure which one you have, STOP and close this window.${reset}

TXT
read -r -p "Type 1.0 to confirm this is a Lighthouse 1.0 base station: " generation
[[ $generation == "1.0" ]] || { echo "Stopped. Nothing was changed."; exit 0; }
echo

echo "lhbs base station firmware installer"
echo
if [[ -n $restore ]]; then
  echo "This puts back: $(basename "$image")"
else
  echo "This installs: $(basename "$image")"
  echo "Your base station's current firmware is saved first, so you can always go back."
fi
echo

echo "Waiting for the base station in bootloader mode. Use the same USB port when reconnecting it."
until scan_base; do sleep 1; done
expected_dev=$dev; expected_serial=$usb_serial; expected_port=$usb_port; expected_arrival=$arrival
mount_base
echo "Found the base station on $usb_port ${usb_serial:+($usb_serial)}."

if [[ -z $restore ]]; then
  echo
  echo "Type the serial number from the sticker on the base station (it looks like"
  read -r -p "LHB-1A2B3C4D), or just press Enter to skip: " serial
  serial=$(printf '%s' "$serial" | tr '[:lower:]' '[:upper:]' | tr -cd 'A-Z0-9-')
  [[ -z $serial ]] && serial="basestation"
  [[ $serial =~ ^[0-9A-F]{8}$ ]] && serial="LHB-$serial"
  mkdir -p "$here/backups"
  backup=$(mktemp "$here/backups/$serial-$(date +%Y%m%d-%H%M%S)-XXXXXX.bin")
  pin_mount
  dd if="$pinned/firmware.bin" of="$backup" bs=512 iflag=direct status=none
  exec {root_fd}<&-
  [[ $(stat -c %s "$backup") == 131072 ]] || fail "could not read the current firmware"
  echo "Saved the current firmware to backups/$(basename "$backup")"
  if cmp -s -n "$size" "$image" "$backup"; then
    echo
    echo "This firmware is already installed. Nothing to do."
    eject
    exit 0
  fi
fi

echo
read -r -p "Write it now? [y/N] " answer
[[ $answer =~ ^[Yy] ]] || { echo "Nothing written."; eject; exit 0; }

pin_mount
write_image "$image" "$pinned"
if [[ -z $expected_serial ]]; then
  # Keep the original mount pinned through the last read. A USB port alone cannot
  # identify the same physical unit once it has been disconnected.
  assert_attached
  check=$(mktemp)
  dd if="$pinned/firmware.bin" of="$check" bs=512 iflag=direct status=none
  exec {root_fd}<&-
  if ! cmp -s -n "$size" "$image" "$check"; then
    rm -f "$check"
    fail "read-back on the original connection failed"
  fi
  rm -f "$check"
  eject
  echo "Written and verified on this USB connection. The bootloader has no unique serial for a post-replug identity check."
  echo "Unplug the USB cable and power cycle the base station."
  exit 0
fi
exec {root_fd}<&-
eject
echo "Written."
echo
echo "Now check it: unplug the base station, hold the button again and plug it back in."
wait_for_replug
check=$(mktemp)
pin_mount
dd if="$pinned/firmware.bin" of="$check" bs=512 iflag=direct status=none
exec {root_fd}<&-
if cmp -s -n "$size" "$image" "$check"; then
  rm -f "$check"
  eject
  echo
  echo "All good. Unplug the base station and plug its power back in (without holding"
  echo "the button). It starts with the new firmware."
else
  rm -f "$check"
  eject
  echo
  echo "The check failed: the base station doesn't have the right firmware."
  [[ -z $restore ]] && echo "Run it again, or put your backup back with:  $0 --restore \"$backup\""
  exit 2
fi
