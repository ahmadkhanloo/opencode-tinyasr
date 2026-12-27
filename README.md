# OpenCode TinyASR

Local speech-to-text for the OpenCode Desktop composer on Windows x64. Dictation uses Telegram's TinyASR models. Persian is included and selected by default.

## Install

The beta targets **OpenCode Desktop 2.6.7 Stable on Windows x64**. It uses the desktop plugin API and the Windows default microphone.

1. Download the Windows x64 ZIP from [GitHub Releases](https://github.com/ahmadkhanloo/opencode-tinyasr/releases) and extract it. The release page also provides a SHA-256 checksum.
2. Quit OpenCode Desktop. Open PowerShell in the extracted folder and run `.\install.ps1`. The ZIP includes the engine, Persian model and voice activity detector. The engine is built with a statically linked C runtime.
3. Reopen OpenCode Desktop and enable **OpenCode TinyASR** when asked. It requests microphone access and permission to run the local engine.

Click **Dictate** in the composer toolbar. Speak when the button changes to **Stop**, then click it to insert the transcript into your draft. **Cancel** discards the recording. A single recording can last up to three minutes.

## Languages

Open **Settings → OpenCode TinyASR**, select a language or writing variant and click **Install and use**. The catalog offers 94 choices across 37 upstream packs. The first download needs access to [TelegramMessenger/TinyASR on Hugging Face](https://huggingface.co/TelegramMessenger/TinyASR). The engine verifies the size and SHA-256 of downloaded models. Existing packs are reused and can run offline.

One language or writing variant is active at a time. Text appears after **Stop**. Audio stays on the device and is passed in memory to the speech engine. Model installation downloads weights from Hugging Face.

If a model download fails, verify access to Hugging Face and retry. If the toolbar button is missing, verify that the plugin is enabled in **Settings → Extensions → Plugins**. If audio is empty, check the Windows default input and desktop microphone access.

## Build and test

Use the Visual Studio x64 developer shell with Rust stable and the Windows SDK.

```powershell
cargo build --release --locked --target x86_64-pc-windows-msvc
node --test 'tests/*.test.cjs'
.\install.ps1
```

In the release ZIP, Cargo dependencies, Persian weights and the voice activity detector are included for an offline build. In a Git checkout, Cargo fetches locked dependencies and the installer fetches Persian and the voice activity detector if their files are missing. Windows includes the `curl.exe` used for those model downloads.

To build the release archive and its checksum from a checkout, run `.\scripts\package-release.ps1` with Node.js and Python 3.11 or later installed.

The OpenCode Audio service owns microphone capture. The worker starts once the microphone is ready and keeps the selected model loaded for subsequent recordings. The Composer service inserts the transcript.

## Sources and license

The plugin, Rust wrapper and vendored [TinyASR engine](https://github.com/dkaraush/tinyasr/tree/39021c5372df3d311c9968583c60331e03ab097b) are distributed under **GPL-3.0-or-later**. [Model weights](https://huggingface.co/TelegramMessenger/TinyASR/tree/7a22af6ecb5b28aab96afb92be6b528b079a4d7d/models) are from the pinned Telegram Messenger TinyASR release and retain their upstream license and attribution.

The release archive includes the corresponding application source, build configuration and dependency sources. [Silero VAD](https://github.com/snakers4/silero-vad) is MIT licensed. Its copyright and license are in `licenses/Silero-VAD-MIT.txt`. Cargo dependencies retain their license and notice files under `vendor/crates` in the release archive.
