[CmdletBinding()]
param(
    [string] $ProfileRoot = (Join-Path $env:APPDATA 'rune-opencode.stable')
)

$ErrorActionPreference = 'Stop'
$root = $ProfileRoot
$plugin = Join-Path $root 'plugins\opencode-tinyasr'
$data = Join-Path $root 'plugin-data\opencode-tinyasr'
$models = Join-Path $data 'models'

$engine = Join-Path $PSScriptRoot 'opencode-tinyasr.exe'
if (!(Test-Path -LiteralPath $engine)) {
    $engine = Join-Path $PSScriptRoot 'target\x86_64-pc-windows-msvc\release\opencode-tinyasr.exe'
}
if (!(Test-Path -LiteralPath $engine)) {
    throw 'Download the Windows Release ZIP or build with cargo build --release --locked --target x86_64-pc-windows-msvc.'
}

New-Item -ItemType Directory -Force -Path $plugin,$models | Out-Null
foreach ($name in @('fa.tzf.gz', 'silero_vad.onnx.gz', 'tinylid.bin.gz', 'tinypar.tpar.gz')) {
    $bundled = Join-Path $PSScriptRoot "models\$name"
    if (Test-Path -LiteralPath $bundled) {
        Copy-Item -LiteralPath $bundled -Destination $models
    }
}
Copy-Item -LiteralPath $engine -Destination $data
$installedEngine = Join-Path $data 'opencode-tinyasr.exe'
& $installedEngine install fa
if ($LASTEXITCODE -ne 0) { throw 'Persian model setup failed.' }
& $installedEngine install-extras
if ($LASTEXITCODE -ne 0) { throw 'Language detection and paragraph model setup failed.' }

foreach ($name in @('init.js','engine.js','capture.js','catalog.js','plugin.toml')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $plugin
}

$legacy = Join-Path $root 'plugins\tinyasr-fa\plugin.toml'
$disabled = Join-Path (Split-Path -Parent $legacy) 'plugin.toml.disabled'
if ((Test-Path -LiteralPath $legacy) -and !(Test-Path -LiteralPath $disabled)) {
    Rename-Item -LiteralPath $legacy -NewName 'plugin.toml.disabled'
}

Write-Output "Installed OpenCode TinyASR at $plugin"
