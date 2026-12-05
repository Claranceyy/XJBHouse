#!/usr/bin/env bash
# Packages the Linux driver and apps from a release build:
#   scripts/package-linux.sh [BUILD_DIR]     (default build-release)
# Output: dist/openhouse-linux-x64/ and dist/openhouse-linux-x64.tar.gz
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
build="${1:-$repo/build-release}"
out="$repo/dist/xjbhouse-linux-x64"
rm -rf "$out"
mkdir -p "$out/apps"
python3 "$repo/scripts/package-driver.py" "$build/openvr/lighthouse/bin/linux64/driver_lighthouse.so" "$out" | tail -n1
# XJBHouse C ABI hardware & OpenVR bridge
if [[ -f "$build/libxjbhouse_bridge.so" ]]; then
  cp "$build/libxjbhouse_bridge.so" "$out/"
  strip "$out/libxjbhouse_bridge.so"
  patchelf --remove-rpath "$out/libxjbhouse_bridge.so" || true
fi
# The installer (driver and firmware) and the firmware it flashes.
cp "$build/openhouse-installer" "$out/"
strip "$out/openhouse-installer"
patchelf --remove-rpath "$out/openhouse-installer"
python3 "$repo/scripts/stage-firmwares.py" "$out"
# Notices: openhouse's own, the vcpkg libraries built in, and what the tools link or embed.
cp "$repo/LICENSE" "$out/LICENSE.txt"
[[ -f "$repo/i18n/zh_CN.json" ]] && cp "$repo/i18n/zh_CN.json" "$out/zh_CN.json"
cp "$build/VERSION.txt" "$out/VERSION.txt"   # the build's version (cmake/build_id.cmake)
prefix=$(sed -n 's/^VCPKG_INSTALLED_DIR:[A-Z]*=//p' "$build/CMakeCache.txt")/$(sed -n 's/^VCPKG_TARGET_TRIPLET:[A-Z]*=//p' "$build/CMakeCache.txt")
for copyright in "$prefix"/share/*/copyright; do
  [[ -f "$copyright" ]] && cp "$copyright" "$out/lh-licenses/$(basename "$(dirname "$copyright")").txt"
done
cp "$repo/third_party/hidapi/LICENSE-bsd.txt" "$out/lh-licenses/hidapi.txt"
cp "$repo/third_party/imgui/LICENSE.txt" "$out/lh-licenses/imgui.txt"
for notice in "$repo"/third_party/lighthouse-ble/*.txt; do cp "$notice" "$out/lh-licenses/lighthouse-ble-$(basename "$notice")"; done
for package in openvr glfw systemd; do
  # -L: copies of what the notices link to (systemd's MIT-0.txt is a link into /usr/share/doc)
  [[ -d /usr/share/licenses/$package ]] && { cp -rL "/usr/share/licenses/$package" "$out/lh-licenses/" 2>/dev/null || true; }
done
find "$out/lh-licenses" -xtype l -delete  # a link whose target wasn't there
# Every app stands alone (liblh's code is built in); none keeps the build directory as its RUNPATH.
while IFS= read -r app; do
  cp "$build/$app" "$out/apps/"
  strip "$out/apps/$app"
  patchelf --remove-rpath "$out/apps/$app"
done < "$repo/scripts/linux-apps.txt"
# The apps' menu logos (the installer's menu entries).
mkdir -p "$out/apps/icons"
cp "$repo/cmake/linux/openhouse.png" "$repo/cmake/linux/dongle-manager.png" "$out/apps/icons/"
# ShayBox's Lighthouse library: the overlay's channel changes over Bluetooth (installed next to it).
python3 "$repo/scripts/fetch-lighthouse-ble.py" linux "$out/apps" > /dev/null
# Runnable straight out of the archive.
chmod 755 "$out/openhouse-installer" "$out"/apps/* "$out/apps/icons"
chmod 644 "$out"/apps/icons/*.png
python3 "$repo/scripts/stage-update-verifier.py" linux "$out"
tar czf "$repo/dist/xjbhouse-linux-x64.tar.gz" -C "$repo/dist" xjbhouse-linux-x64
echo "Packaged $repo/dist/xjbhouse-linux-x64.tar.gz"
