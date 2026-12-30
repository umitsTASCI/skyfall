# Changelog

All notable changes to Skyfall are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [2.0.0] — 2026-12-30

**Quiet Horizon** — A complete architectural rewrite bringing Skyfall to **Windows, macOS, and Linux** with a calm new interface, native per-OS accessibility helpers, 5 graduated safety modes, and zero-telemetry local-first AI.

### Added
- **Cross-platform native releases**:
  - Windows 10/11 (`x64`): NSIS installer (`Skyfall-Setup-2.0.0.exe`) & portable ZIP (`Skyfall-2.0.0-win-x64.zip`).
  - macOS 11+ (Apple Silicon `arm64` & Intel `x64`): `.dmg` and `.zip` builds.
  - Linux (`x64`): `.AppImage` and Debian/Ubuntu `.deb` packages.
- **Native OS helper architecture**:
  - Windows: C# .NET 10 WPF helper (`Skyfall.Helper.exe`) using UI Automation, SendInput, GDI, `RegisterHotKey`, and SAPI.
  - macOS: Universal (`arm64` + `x86_64`) Swift helper (`Skyfall.Helper`) using Accessibility (AX), CoreGraphics, `CGEventTap`, and `say`.
  - Linux: Zero-compile Node helper (`skyfall-helper.mjs`) using X11 (`xdotool`, `wmctrl`, `xinput`), AT-SPI (`python3-pyatspi`), ImageMagick/`scrot`, and `spd-say`/`espeak-ng`.
- **Quiet Horizon interface**: Light (Warm Ivory) and Dark (Deep Ink Navy) themes, 4 accents (`azure`, `violet`, `aqua`, `rose`), English and Turkish UI, Floating Quick Bar (`Ctrl+Shift+Space`), Routines, persistent Memory, Activity log, and Window Binding.
- **Five graduated run modes**: `Dry-run`, `Guide`, `Background` (accessibility-only on a single bound window), `Drive`, and `Live`.
- **17 AI provider presets**:
  - Native protocols: OpenAI, Anthropic (Claude), Google Gemini.
  - Cloud OpenAI-compatible: OpenRouter, Groq, DeepSeek, Mistral, xAI (Grok), Together AI, Fireworks AI, Cerebras, NVIDIA NIM, Perplexity.
  - Local: Ollama, LM Studio, `llama.cpp` server.
  - Custom OpenAI-compatible `/chat/completions` endpoints.
- **Voice & offline Whisper**: Push-to-talk (`Ctrl+Space`), one-click local `whisper.cpp` (`ggml-base-q5_1`) download on Windows & Linux (Homebrew `whisper-cpp` on macOS), optional OpenAI-compatible cloud transcription, and system spoken replies.
- **Instant zero-AI local commands**: Bilingual English & Turkish commands (`open`, `show numbers`, `click`, `type`, `press`, `scroll`, `screenshot`, `stop`, `help`) that run without calling any LLM.
- **Safety & privacy hardening**:
  - Deny-by-default always-on-top confirmation dialog with visible auto-deny countdown and `Esc` to deny.
  - Password / secure fields always require confirmation in every mode, including `Live`.
  - Double-tap `Esc` globally disarms Skyfall instantly.
  - API keys encrypted with the OS secret store via Electron `safeStorage` (DPAPI / Keychain / Secret Service).
  - *Local-only mode* blocks all non-local network calls.
  - Transient screenshots are never saved to task history or logs.
  - Dedicated `Skyfall2` data directory so v2 can run alongside v1.x installs without profile conflicts.
- **Automated CI & Playwright E2E**: GitHub Actions release pipeline building and packaging all three platforms on `v*` tags, plus 24 unit tests and a Playwright Electron smoke test suite.

### Changed
- Replaced the Skyfall 1.x interface and configuration layout with the rebuilt Quiet Horizon architecture.
- Isolated user data in `Skyfall2` (`%APPDATA%\Skyfall2`, `~/Library/Application Support/Skyfall2`, `~/.config/Skyfall2`).

---

## [1.1.1] — 2026-12-29
- Windows Setup Installer polish and final 1.x maintenance release.

## [1.0.4 – 1.0.8] — 2026-12-28 to 2026-12-29
- Iterative Windows stability, packaging, and voice fixes.

## [1.0.3] — 2026-12-28
- Multi-provider stability improvements, microphone shortcut updates, and pointer performance optimizations.

## [1.0.2] — 2026-12-28
- Live voice reliability fixes.

## [1.0.1] — 2026-12-28
- Initial Windows release with Desktop and Start Menu shortcuts.
