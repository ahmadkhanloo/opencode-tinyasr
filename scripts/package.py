"""Package a Windows x64 release after building and running cargo vendor."""

import argparse
import hashlib
import tomllib
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
manifest = tomllib.loads((root / "plugin.toml").read_text(encoding="utf-8"))
version = manifest["version"]
prefix = f"opencode-tinyasr-{version}-windows-x64"

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("destination", type=Path)
args = parser.parse_args()
destination = args.destination
destination.mkdir(parents=True, exist_ok=True)
archive = destination / (prefix + ".zip")
binary = root / "target/x86_64-pc-windows-msvc/release/opencode-tinyasr.exe"

files = [
    root / name
    for name in (
        "README.md", "LICENSE", "install.ps1", "plugin.toml", "init.js",
        "engine.js", "capture.js", "catalog.js", "Cargo.toml", "Cargo.lock",
        "models/fa.tzf.gz", "models/silero_vad.onnx.gz", "models/tinylid.bin.gz", "models/tinypar.tpar.gz",
    )
]
for folder in ("src", "tests", "scripts", "docs", "licenses", "vendor/tinyasr", "vendor/crates"):
    source = root / folder
    if not source.is_dir():
        raise FileNotFoundError(source)
    files.extend(path for path in sorted(source.rglob("*")) if path.is_file())

config = (root / ".cargo/config.toml").read_text(encoding="utf-8")
config += """
[source.crates-io]
replace-with = "vendored-sources"

[source.vendored-sources]
directory = "vendor/crates"
"""
temporary = archive.with_suffix(".part")
try:
    with ZipFile(temporary, "w", ZIP_DEFLATED, compresslevel=6, strict_timestamps=False) as out:
        for path in files:
            out.write(path, f"{prefix}/{path.relative_to(root).as_posix()}")
        out.writestr(f"{prefix}/.cargo/config.toml", config)
        out.write(binary, f"{prefix}/opencode-tinyasr.exe")
    with ZipFile(temporary) as out:
        if out.testzip() is not None:
            raise RuntimeError("The generated archive did not pass its integrity check")
    temporary.replace(archive)
finally:
    temporary.unlink(missing_ok=True)

with archive.open("rb") as stream:
    digest = hashlib.file_digest(stream, "sha256").hexdigest()
(destination / "SHA256SUMS.txt").write_text(f"{digest}  {archive.name}\n", encoding="ascii")
print(archive)
