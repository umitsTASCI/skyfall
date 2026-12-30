# Skyfall v2.0.0 — Quiet Horizon

**A rebuilt, local-first AI computer-use agent — now officially on Windows, macOS, and Linux.**

<p align="center">
  <img src="https://raw.githubusercontent.com/umitsTASCI/skyfall/main/docs/media/demo-tour.gif" alt="Skyfall v2.0 Interactive Tour" width="90%" />
</p>

Skyfall 2.0 introduces the calm **Quiet Horizon** interface, native accessibility & input helpers on all three desktop platforms, five graduated safety modes, 17 AI provider presets (cloud or 100% offline), and built-in local Whisper voice — with zero telemetry.

---

## Downloads

| Platform | Package | Size | Direct Download |
| --- | --- | ---: | --- |
| **Windows 10/11 (x64)** | Installer (per-user, no admin) | 168.6 MB | [Skyfall-Setup-2.0.0.exe](https://github.com/umitsTASCI/skyfall/releases/download/v2.0.0/Skyfall-Setup-2.0.0.exe) |
| **Windows 10/11 (x64)** | Portable ZIP | 210.3 MB | [Skyfall-2.0.0-win-x64.zip](https://github.com/umitsTASCI/skyfall/releases/download/v2.0.0/Skyfall-2.0.0-win-x64.zip) |
| **macOS 11+ (Apple Silicon)** | DMG Installer (`arm64`) | 117.6 MB | [Skyfall-2.0.0-mac-arm64.dmg](https://github.com/umitsTASCI/skyfall/releases/download/v2.0.0/Skyfall-2.0.0-mac-arm64.dmg) |
| **macOS 11+ (Apple Silicon)** | ZIP Archive (`arm64`) | 114.0 MB | [Skyfall-2.0.0-mac-arm64.zip](https://github.com/umitsTASCI/skyfall/releases/download/v2.0.0/Skyfall-2.0.0-mac-arm64.zip) |
| **macOS 11+ (Intel)** | DMG Installer (`x64`) | 121.6 MB | [Skyfall-2.0.0-mac-x64.dmg](https://github.com/umitsTASCI/skyfall/releases/download/v2.0.0/Skyfall-2.0.0-mac-x64.dmg) |
| **macOS 11+ (Intel)** | ZIP Archive (`x64`) | 118.0 MB | [Skyfall-2.0.0-mac-x64.zip](https://github.com/umitsTASCI/skyfall/releases/download/v2.0.0/Skyfall-2.0.0-mac-x64.zip) |
| **Linux (x64)** | Debian / Ubuntu (`.deb`) | 98.6 MB | [Skyfall-2.0.0-linux-amd64.deb](https://github.com/umitsTASCI/skyfall/releases/download/v2.0.0/Skyfall-2.0.0-linux-amd64.deb) |
| **Linux (x64)** | AppImage | 121.9 MB | [Skyfall-2.0.0-linux-x86_64.AppImage](https://github.com/umitsTASCI/skyfall/releases/download/v2.0.0/Skyfall-2.0.0-linux-x86_64.AppImage) |

---

## Preview

<p align="center">
  <img src="https://raw.githubusercontent.com/umitsTASCI/skyfall/main/docs/media/gallery-overview.png" alt="Skyfall v2.0 Quiet Horizon Gallery" width="94%" />
</p>

---

## What's New in Skyfall 2.0

- **Five graduated run modes** — `Dry-run`, `Guide`, `Background` (accessibility-only inside one bound app), `Drive`, and `Live`.
- **17 AI provider presets** — OpenAI, Anthropic (Claude), Google Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI (Grok), Together AI, Fireworks AI, Cerebras, NVIDIA NIM, Perplexity, local **Ollama / LM Studio / llama.cpp**, or any custom OpenAI-compatible endpoint.
- **Native cross-platform helpers** — C# .NET 10 UI Automation helper (Windows), universal `arm64 + x86_64` Swift Accessibility helper (macOS), and zero-compile X11/AT-SPI Node helper (Linux).
- **Offline voice built in** — Push-to-talk (`Ctrl+Space`), one-click local `whisper.cpp` (`ggml-base-q5_1`) download on Windows & Linux (Homebrew `whisper-cpp` on macOS), optional OpenAI-compatible cloud transcription, and native spoken replies.
- **Instant zero-AI local commands** — Everyday actions (`open`, `show numbers`, `click`, `type`, `press`, `scroll`, `screenshot`, `stop`, `help`) run instantly in English & Turkish without calling an LLM.
- **Quiet Horizon interface** — Warm Ivory Light & Deep Ink Navy Dark themes, 4 accents (`azure`, `violet`, `aqua`, `rose`), English & Turkish UI, Floating Quick Bar (`Ctrl+Shift+Space`), Routines, persistent Memory, and Activity log.

## Safety & Privacy

- **Zero telemetry, no analytics, no accounts.**
- **Deny-by-default confirmations** with auto-deny countdown and `Esc` to deny; **password fields always ask** in every mode, including `Live`.
- **Double-`Esc` instant disarm** from anywhere on your system.
- **OS-encrypted API keys** via Electron `safeStorage` (DPAPI / Keychain / Secret Service).
- **Local-only mode** blocks all non-loopback network calls, including cloud transcription.
- **Transient screenshots** are sent for that step only and never saved to history or logs.

## Upgrading from v1.x

Skyfall 2.0 stores settings, routines, memory, history, and Whisper in a dedicated **`Skyfall2`** folder so it runs cleanly alongside older Skyfall 1.x installs without profile conflicts:
- Windows: `%APPDATA%\Skyfall2`
- macOS: `~/Library/Application Support/Skyfall2`
- Linux: `~/.config/Skyfall2`

## Install Notes (Unsigned Builds)

- **Windows:** If SmartScreen appears, choose *More info → Run anyway*.
- **macOS:** Open once via right-click → *Open*, or run `xattr -dr com.apple.quarantine /Applications/Skyfall.app`. Grant **Accessibility** access when prompted (required for screen reading, guidance, background control, and push-to-talk).
- **Linux:** Install via `sudo apt install ./Skyfall-2.0.0-linux-amd64.deb` or `chmod +x Skyfall-2.0.0-linux-x86_64.AppImage && ./Skyfall-2.0.0-linux-x86_64.AppImage`. On Ubuntu 24.04+, prefer `.deb` (or pass `--no-sandbox` for AppImage). Optional tools: `xdotool`, `wmctrl`, `xinput`, `xmodmap`, `at-spi2-core`, `python3-pyatspi`, ImageMagick / `scrot`, `speech-dispatcher` / `espeak-ng`.
- *Check for updates* only compares versions with the latest GitHub release and shows a link.

Full documentation, local commands reference, and build instructions are in the [README](https://github.com/umitsTASCI/skyfall#readme) and [CHANGELOG](https://github.com/umitsTASCI/skyfall/blob/main/CHANGELOG.md).
