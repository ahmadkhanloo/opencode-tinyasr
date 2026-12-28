[CmdletBinding()]
param(
    [string] $Destination = (Join-Path $PSScriptRoot '..\dist')
)

$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
    cargo build --release --locked --target x86_64-pc-windows-msvc
    if ($LASTEXITCODE -ne 0) { throw 'Windows x64 build failed.' }
    cargo test --release --locked --target x86_64-pc-windows-msvc
    if ($LASTEXITCODE -ne 0) { throw 'Speech engine tests failed.' }
    node --test 'tests/*.test.cjs'
    if ($LASTEXITCODE -ne 0) { throw 'Plugin tests failed.' }
    cargo vendor --locked --versioned-dirs vendor/crates | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not collect Cargo dependency sources.' }
    $engine = 'target\x86_64-pc-windows-msvc\release\opencode-tinyasr.exe'
    New-Item -ItemType Directory -Force -Path 'target\x86_64-pc-windows-msvc\release\models' | Out-Null
    & $engine install fa
    if ($LASTEXITCODE -ne 0) { throw 'Persian model setup failed.' }
    & $engine install-extras
    if ($LASTEXITCODE -ne 0) { throw 'Language detection and paragraph model setup failed.' }
    New-Item -ItemType Directory -Force -Path models | Out-Null
    foreach ($asset in @('fa.tzf.gz','silero_vad.onnx.gz','tinylid.bin.gz','tinypar.tpar.gz')) {
        Copy-Item -LiteralPath "target\x86_64-pc-windows-msvc\release\models\$asset" -Destination models
    }
    python scripts/package.py $Destination
    if ($LASTEXITCODE -ne 0) { throw 'ZIP packaging failed.' }
} finally {
    Pop-Location
}
