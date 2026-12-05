#!/usr/bin/env python3
"""Stage the pinned update verifier and trust root beside a release's applications."""
import argparse
import hashlib
import json
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("platform", choices=["linux", "windows"])
parser.add_argument("package", type=Path)
args = parser.parse_args()
manifest = json.loads(Path(__file__).with_name("update-verifiers.json").read_text(encoding="utf-8"))
for key, directory in [(args.platform, "apps"), ("root", "apps"),
                       ("license", "lh-licenses" if args.platform == "linux" else "licenses")]:
    asset = manifest[key]
    target = args.package / directory / asset["name"]
    target.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    with urllib.request.urlopen(asset["url"], timeout=120) as source, target.open("wb") as output:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
            output.write(chunk)
    if "sha256" in asset and digest.hexdigest() != asset["sha256"]:
        target.unlink()
        raise SystemExit(f"SHA-256 mismatch for {asset['name']}")
    target.chmod(0o755 if key == args.platform else 0o644)
