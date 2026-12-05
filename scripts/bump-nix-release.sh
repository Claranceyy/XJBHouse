#!/usr/bin/env bash
# Points the Nix flake's default package (nix/package-bin.nix) at a published release: downloads
# its Linux tarball and writes the version and the tarball's SHA-256 to nix/release.json.
#   scripts/bump-nix-release.sh v1.0.5      (or 1.0.5)
# Run after the release is published, then commit nix/release.json.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
version=${1:?usage: $0 vX.Y.Z}
version=${version#v}
[[ $version =~ ^[0-9]+([.][0-9]+){2,3}(-[A-Za-z0-9.-]+)?$ ]] || { echo "Invalid release version: $version" >&2; exit 2; }
asset=xjbhouse-linux-x64.tar.gz
base="https://github.com/Claranceyy/XJBHouse/releases/download/v$version"
url="$base/$asset"
work=$(mktemp -d)
meta=$(mktemp "$repo/nix/.release.XXXXXXXX")
trap 'rm -rf "$work"; rm -f "$meta"' EXIT
curl -fsSL -o "$work/$asset" "$url"
curl -fsSL -o "$work/SHA256SUMS.txt" "$base/SHA256SUMS.txt"
sha=$(sha256sum "$work/$asset" | cut -d' ' -f1)
published=$(awk -v name="$asset" '$2 == name || $2 == ("*" name) {print $1}' "$work/SHA256SUMS.txt")
[[ $sha == "$published" ]] || { echo "Release checksum mismatch for $asset" >&2; exit 1; }
printf '{\n  "version": "%s",\n  "url": "%s",\n  "sha256": "%s"\n}\n' "$version" "$url" "$sha" > "$meta"
chmod 644 "$meta"
mv "$meta" "$repo/nix/release.json"
echo "nix/release.json: v$version, sha256 $sha"
