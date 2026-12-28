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
parser.add_argument("--english-pcm", type=Path, help="Optional English fixture for Auto mode after installing en")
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

    def recognize(language, pcm, *, options=None, flags=()):
        frame = struct.pack("<I", len(pcm)) + pcm
        command = "serve"
        if options is not None:
            data = json.dumps(options).encode()
            frame = struct.pack("<I", len(data)) + data + frame
            command = "dictate"
        response = subprocess.run(
            [engine, command, language, *flags],
            input=frame,
            capture_output=True, check=True, timeout=60,
        )
        ready, result = response.stdout.splitlines()
        assert ready == b"READY"
        return json.loads(result)

    assert recognize("fa", bytes(32000)) == ""
    quiet = recognize("fa", bytes(32000), options={}, flags=("--auto", "--paragraphs"))
    assert quiet == {"text": "", "language": "fa"}
    if args.pcm:
        pcm = args.pcm.read_bytes()
        manual = recognize("fa", pcm)
        timed = recognize("fa", pcm, options={"timings": True})
        assert manual.strip() and manual == timed["text"] and timed["language"] == "fa"
        assert timed["words"] and all(0 <= word["start"] <= word["end"] for word in timed["words"])
        print("Bundled Persian model transcribed the speech fixture.")
    if args.download_language:
        subprocess.run([engine, "install", args.download_language], check=True, timeout=210)
        assert recognize(args.download_language, bytes(32000)) == ""
        print(f"Downloaded and initialized {args.download_language}.")
    if args.english_pcm:
        assert args.download_language == "en"
        pcm = args.english_pcm.read_bytes()
        detected = recognize("fa", pcm, options={}, flags=("--auto",))
        assert detected["text"].strip() and detected["language"] == "en"
        short = recognize("fa", pcm[:16000], options={}, flags=("--auto",))
        assert short["language"] == "fa"
        print("Auto mode selected English and used the Persian fallback for short audio.")

print("Fresh-profile smoke test passed.")
