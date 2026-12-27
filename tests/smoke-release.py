"""Verify an extracted release in an empty OpenCode profile directory."""

import argparse
import json
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("archive", type=Path)
parser.add_argument("--pcm", type=Path, help="Optional 16 kHz mono Persian PCM16 fixture")
parser.add_argument("--download-language", help="Optional non-bundled language to install")
args = parser.parse_args()

with tempfile.TemporaryDirectory(prefix="opencode-tinyasr-") as scratch:
    root = Path(scratch)
    with zipfile.ZipFile(args.archive) as source:
        source.extractall(root)
    installer, = root.glob("*/install.ps1")
    profile = root / "profile"
    subprocess.run(
        ["pwsh", "-NoProfile", "-File", str(installer), "-ProfileRoot", str(profile)],
        check=True, timeout=60,
    )
    assert (profile / "plugins/opencode-tinyasr/plugin.toml").is_file()
    engine = profile / "plugin-data/opencode-tinyasr/opencode-tinyasr.exe"

    def recognize(language, pcm):
        response = subprocess.run(
            [engine, "serve", language],
            input=struct.pack("<I", len(pcm)) + pcm,
            capture_output=True, check=True, timeout=60,
        )
        ready, result = response.stdout.splitlines()
        assert ready == b"READY"
        return json.loads(result)

    assert recognize("fa", bytes(32000)) == ""
    if args.pcm:
        assert recognize("fa", args.pcm.read_bytes()).strip()
        print("Bundled Persian model transcribed the speech fixture.")
    if args.download_language:
        subprocess.run([engine, "install", args.download_language], check=True, timeout=210)
        assert recognize(args.download_language, bytes(32000)) == ""
        print(f"Downloaded and initialized {args.download_language}.")

print("Fresh-profile smoke test passed.")
