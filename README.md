# OpenCode TinyASR

![Illustration of speech turning into text](docs/tinyasr-cover.png)

Local speech-to-text for the OpenCode Desktop composer on Windows x64. Dictation uses Telegram's TinyASR models. Persian is included and selected by default.

OpenCode TinyASR is an independent plugin and is unaffiliated with the OpenCode team.

## Install

Tested with **OpenCode Desktop 2.6.7 Stable on Windows x64**. The plugin uses the desktop plugin API and starts with the Windows system default microphone.

1. Download the Windows x64 ZIP from [GitHub Releases](https://github.com/ahmadkhanloo/opencode-tinyasr/releases) and extract it. The release page also provides a SHA-256 checksum.
2. Quit OpenCode Desktop. Open PowerShell in the extracted folder and run `.\install.ps1`. The ZIP includes the engine, Persian, voice activity detection, language identification and paragraph models. The engine is built with a statically linked C runtime.
3. Reopen OpenCode Desktop and enable **OpenCode TinyASR** when asked. It requests microphone access and permission to run the local engine.

Click **Dictate** in the composer toolbar. Wait until **Stop** appears before speaking. Click **Stop** to transcribe and insert the result into your draft. The loading animation may be absent on some desktop installations. Use the adjacent waveform to start another recording. During capture, **Cancel** discards the recording. A single recording can last up to three minutes. Change the input under **Settings → OpenCode TinyASR → Microphone**. Click **Refresh** after plugging in a device.

## Languages

Open **Settings → OpenCode TinyASR**, select a language or writing variant and click **Install and use**. Installed languages are listed first and can be selected offline with **Set default**. The catalog offers 94 choices across 37 upstream packs. The first download needs access to [TelegramMessenger/TinyASR on Hugging Face](https://huggingface.co/TelegramMessenger/TinyASR). The engine verifies the size and SHA-256 of downloaded models. Existing packs are reused and can run offline.

The selected language or writing variant is used by default. Enable **Automatically detect the language** when your installed packs offer at least two spoken languages. Short or uncertain recordings use the selected language. To use Persian as the fallback, select **Persian** and click **Set default** after adding another pack. When a language has more than one script, you can select the script you prefer as the fallback. Mixed-language speech uses a single recognition language for the whole recording.

Audio stays on the device. The capture helper starts on the first click of **Dictate**. The microphone is closed between recordings. Audio is passed in memory to the speech engine. Model installation downloads weights from Hugging Face. This keeps recording independent from model startup and allows the next recording to begin while an earlier transcript is still queued.

### Recording

TinyASR opens the microphone on demand and prepares the model after capture begins. Only **Stop** or automatic completion sends the full recording to the local decoder. The composer receives only the final text.

If transcription fails or returns empty text, **Retry** reprocesses the original recording and **Discard** releases it. If the composer is unavailable, **Insert transcript** lets you retry insertion in the original chat. Pending audio and text are kept in memory only until the window closes.

Click **Cancel** while opening to cancel. Switching chats stops recording and keeps the result in memory for the original chat while the window stays open. After upgrading, reselect any previously saved non-default microphone in Settings to use its Windows device ID.

## Transcript options

- **Glossary** gives the model a hint for project names, people and technical terms. Add one phrase per line, up to 32 phrases of 100 characters each. Recognition depends on the active model's vocabulary.
- **Persian programming terms** is opt-in. It biases recognition toward the first listed pronunciation of each term and maps common Persian pronunciations and recognition variants to English spellings such as `FastAPI` and `package.json` in the final text. Custom aliases override an identical phrase. The preset applies only to Persian.
- A line such as `پکیج دات جیسون => package.json` rewrites that spoken phrase in the final text. Add a separate alias for alternate pronunciations.
- **Format longer transcripts into paragraphs** uses TinyPar to add line breaks where the model finds appropriate boundaries.

If a model download fails, verify access to Hugging Face and retry. If the toolbar button is missing, verify that the plugin is enabled in **Settings → Extensions → Plugins**. If recording fails, check the selected input and Windows desktop microphone access. See the [Windows recording checks](docs/recording-checks.md).

## Build and test

Use the Visual Studio x64 developer shell with Rust stable and the Windows SDK.

```powershell
cargo build --release --locked --target x86_64-pc-windows-msvc
cargo test --locked --target x86_64-pc-windows-msvc
node --test 'tests/*.test.cjs'
.\install.ps1
```

The release ZIP includes Cargo dependencies and the models needed for an offline build and installation. In a Git checkout, Cargo fetches locked dependencies and the installer fetches any missing bundled models. Windows includes the `curl.exe` used for model downloads.

To build the release archive and its checksum from a checkout, run `.\scripts\package-release.ps1` with Node.js and Python 3.11 or later installed.

A local Windows helper captures audio. If the helper fails before sending a start command, the default microphone can use the OpenCode Audio service. Explicit device selections never fall back to another input. The worker starts once the microphone is ready and keeps the selected model loaded. Auto mode also keeps the most recently used alternative pack warm. The Composer service inserts the transcript.

## Sources and license

The plugin, Rust wrapper and vendored [TinyASR engine](https://github.com/dkaraush/tinyasr/tree/39021c5372df3d311c9968583c60331e03ab097b) are distributed under **GPL-3.0-or-later**. [Model weights](https://huggingface.co/TelegramMessenger/TinyASR/tree/7a22af6ecb5b28aab96afb92be6b528b079a4d7d/models) are from the pinned Telegram Messenger TinyASR release and retain their upstream license and attribution.

The release archive includes the corresponding application source, build configuration and dependency sources. [Silero VAD](https://github.com/snakers4/silero-vad) is MIT licensed. Its copyright and license are in `licenses/Silero-VAD-MIT.txt`. Cargo dependencies retain their license and notice files under `vendor/crates` in the release archive.
