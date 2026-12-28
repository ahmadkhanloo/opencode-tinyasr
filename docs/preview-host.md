# Build the OpenCode preview host

The Windows plugin works with stock OpenCode Desktop 2.6.7. The optional host patch enables live audio chunks through the same OpenCode capture service. The patch targets the official OpenCode tag `v2.6.7` and is a source patch under the upstream MIT license.

From a Visual Studio x64 developer PowerShell with the Windows SDK and rustup installed, download `opencode-2.6.7-audio-chunks.patch` from the plugin's [v1.2.0 release](https://github.com/ahmadkhanloo/opencode-tinyasr/releases/tag/v1.2.0). Run the following in the directory containing the patch.

```powershell
git clone --branch v2.6.7 --depth 1 https://github.com/anomalyco/opencode.git opencode-preview
Set-Location opencode-preview
git apply --check ..\opencode-2.6.7-audio-chunks.patch
git apply ..\opencode-2.6.7-audio-chunks.patch
Set-Location packages\desktop
cargo build --locked --profile dev-fast -p opencode-desktop -j 2
```

For a separate Windows profile, use an absolute scratch directory. The dev build uses the same bundled CLI as OpenCode Desktop 2.6.7. Copy `opencode-cli.exe` and `opencode-cli.version` from that installation to `target\dev-fast` if they are available there.

```powershell
$previewRoot = Join-Path $env:LOCALAPPDATA 'opencode-tinyasr-preview'
$env:RUNE_DIRS_ROOT = $previewRoot
$env:OPENCODE_CONFIG_DIR = Join-Path $previewRoot 'config'
$profile = Join-Path $previewRoot 'data\rune-opencode'
& 'C:\path\to\opencode-tinyasr-1.2.0-windows-x64\install.ps1' -ProfileRoot $profile
$plugin = Join-Path $profile 'plugins\opencode-tinyasr'
& .\target\dev-fast\opencode-desktop.exe --plugin-dir $plugin
```

Select Persian or another installed language manually in **Settings → OpenCode TinyASR**. Click **Dictate** to view the preview. Click **Stop** to put the final transcript in your draft.
