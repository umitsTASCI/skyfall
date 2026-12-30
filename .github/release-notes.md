# Skyfall 2.0.0

Skyfall 2.0 introduces the calm *Quiet Horizon* interface, a rebuilt local-first agent, and — for the first time — official builds for **Windows, macOS and Linux**.

## Downloads

| Platform | Files |
| --- | --- |
| Windows 10/11 (x64) | `Skyfall-Setup-2.0.0.exe` (installer) · `Skyfall-2.0.0-win-x64.zip` (portable) |
| macOS 11+ (Apple Silicon & Intel) | `Skyfall-2.0.0-mac-arm64.dmg` / `.zip` · `Skyfall-2.0.0-mac-x64.dmg` / `.zip` |
| Linux (x64) | `Skyfall-2.0.0-linux-x86_64.AppImage` · `Skyfall-2.0.0-linux-amd64.deb` |

The Windows and macOS builds are unsigned.

- **Windows:** if SmartScreen appears, choose *More info → Run anyway*.
- **macOS:** open the app once with right-click → *Open*, or run `xattr -dr com.apple.quarantine /Applications/Skyfall.app`. Grant Accessibility access when asked (needed for screen reading, guidance and background control).
- **Linux:** `chmod +x Skyfall-2.0.0-linux-x86_64.AppImage && ./Skyfall-2.0.0-linux-x86_64.AppImage`, or `sudo apt install ./Skyfall-2.0.0-linux-amd64.deb`. For background control install `xdotool`, `wmctrl`, `at-spi2-core` and `python3-pyatspi`; for screenshots install ImageMagick or `scrot`; for spoken replies install `speech-dispatcher` or `espeak-ng`.

## Highlights

- **Five run modes** — Dry-run, Guide, Background, Drive and Live, with per-action confirmations, password-field prompts in every mode, and double-Esc to disarm instantly.
- **Any AI provider** — OpenAI, Anthropic (Claude), Google Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, Fireworks, Cerebras, NVIDIA NIM, Perplexity, local Ollama / LM Studio / llama.cpp, or any OpenAI-compatible endpoint.
- **Local-first by choice** — local models need no API key, *Local-only mode* blocks every cloud call, and cloud screenshots or audio are sent only after you allow it.
- **Voice built in** — push-to-talk and dictation with a one-click local Whisper download (on macOS with a Homebrew `whisper-cpp` install), optional OpenAI-compatible cloud transcription, and spoken replies.
- **Local commands, quick bar, tray, routines, memory and activity** — everyday actions run instantly without AI; the quiet command pill works from any app.
- **Quiet interface** — light/dark themes, four accents, Turkish and English, keyboard-friendly, zero telemetry.
- **Platform helpers** — native accessibility and input on every OS: Windows UI Automation helper, macOS Accessibility (AX) Swift helper, and a Linux X11/AT-SPI helper.

## Privacy

- No telemetry, analytics, crash reporting or accounts.
- API keys are encrypted at rest with the operating system's secret store through Electron `safeStorage` and never reach the renderer, logs or histories.
- Settings live in a dedicated Skyfall 2 folder (`%APPDATA%\Skyfall2`, `~/Library/Application Support/Skyfall2`, `~/.config/Skyfall2`) so Skyfall 2 can run alongside older Skyfall 1.x installs.

## Notes

- macOS builds run on macOS 11 or later; Apple Silicon and Intel builds are separate downloads.
- Linux builds are x64 (X11 session recommended). On Ubuntu 24.04+ AppImage sandbox restrictions may require the `.deb` package or running the AppImage with `--no-sandbox`.
- Local Whisper downloads the speech engine for Windows and Linux; on macOS install it with `brew install whisper-cpp`.
- *Check for updates* only compares versions with the latest GitHub release and shows a link.

Full documentation, local command reference and build instructions are in the [README](https://github.com/umitsTASCI/skyfall#readme).
