<div align="center">

<img src="docs/media/hero-banner.svg" alt="Skyfall v2.0 — Quiet Horizon: The Local-First AI Computer-Use Agent" width="100%" />

<br />

### **Your computer, controlled by AI — on your terms.**

Open-source, local-first desktop agent for **Windows, macOS & Linux**. Sees your screen, guides every click, automates apps in the background, runs offline with **Ollama + Whisper**, and never takes a risky action without your explicit approval.

<p>
  <a href="https://github.com/umitsTASCI/skyfall/releases/latest">
    <img src="https://img.shields.io/github/v/release/umitsTASCI/skyfall?style=for-the-badge&color=3a66dc&label=Release" alt="Latest Release" />
  </a>
  <a href="https://github.com/umitsTASCI/skyfall/releases">
    <img src="https://img.shields.io/github/downloads/umitsTASCI/skyfall/total?style=for-the-badge&color=21855a" alt="Total Downloads" />
  </a>
  <a href="https://github.com/umitsTASCI/skyfall/stargazers">
    <img src="https://img.shields.io/github/stars/umitsTASCI/skyfall?style=for-the-badge&color=e8b05c" alt="GitHub Stars" />
  </a>
  <img src="https://img.shields.io/badge/Windows%20%7C%20macOS%20%7C%20Linux-0f1625?style=for-the-badge" alt="Platforms" />
  <a href="LICENSE">
    <img src="https://img.shields.io/github/license/umitsTASCI/skyfall?style=for-the-badge&color=6d52e6" alt="MIT License" />
  </a>
  <a href="https://github.com/umitsTASCI/skyfall/actions/workflows/release.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/umitsTASCI/skyfall/release.yml?style=for-the-badge&label=Release%20CI" alt="Release CI" />
  </a>
</p>

<p>
  <a href="#-download-skyfall-v200"><b>Download v2.0.0</b></a> ·
  <a href="#-why-skyfall-v2">Why Skyfall</a> ·
  <a href="#-five-graduated-run-modes">5 Run Modes</a> ·
  <a href="#-human-in-the-loop-safety--privacy">Safety Model</a> ·
  <a href="#-17-ai-providers--cloud-or-100-local">17 AI Providers</a> ·
  <a href="#-offline-voice--instant-local-commands">Voice &amp; Commands</a> ·
  <a href="#-build-from-source">Build from Source</a> ·
  <a href="#-türkçe-özet">Türkçe</a>
</p>

<br />

<img src="docs/media/demo-tour.gif" alt="Skyfall v2.0 Interactive Tour — Plan, Check-in, Deny-by-Default Safety Gate, Quick Bar, 17 AI Providers, Offline Whisper & Routines" width="92%" />

</div>

> **Like the idea of local-first, human-in-the-loop computer use?** Star this repo to support development and help others discover Skyfall.

---

## Why Skyfall v2?

Most AI agents either lock you into a single cloud subscription, stay trapped inside a browser tab, or hijack your mouse and keyboard with zero guardrails. **Skyfall 2.0** (*Quiet Horizon*) is built from the ground up as a calm, native, local-first desktop agent where *you* always hold the wheel.

| Capability | **Skyfall v2.0** | Cloud-Locked OS Agents | Browser-Only Agents |
| --- | :---: | :---: | :---: |
| **Native OS control** (Windows, macOS & Linux) | ✅ Native helpers per OS | ⚠️ Usually single OS | ❌ Browser tabs only |
| **100% offline mode** (Ollama + local Whisper) | ✅ Zero cloud calls | ❌ Cloud required | ❌ Cloud required |
| **Model-agnostic** (BYOK across 17 presets) | ✅ OpenAI to llama.cpp | ❌ Locked vendor | ⚠️ Limited |
| **Background Mode** (doesn't steal mouse/keyboard) | ✅ UIA / AX / AT-SPI | ❌ Hijacks cursor | ❌ Active tab only |
| **Deny-by-default safety gate & password lock** | ✅ Built into every mode | ⚠️ Varies / opt-in | ⚠️ Basic |
| **Double-`Esc` global instant disarm** | ✅ Hardware-level kill switch | ❌ Rarely built-in | ❌ N/A |
| **Instant zero-AI local commands** (EN & TR) | ✅ Runs in milliseconds | ❌ Burns LLM tokens | ❌ Burns LLM tokens |
| **Zero telemetry, OS-encrypted keys & MIT** | ✅ 100% open & private | ❌ Closed / telemetry | ⚠️ Often closed |

---

## At a Glance

<div align="center">
  <img src="docs/media/gallery-overview.png" alt="Skyfall v2.0 Quiet Horizon — Home & Live Plan, Safety Gate, 17 AI Providers & Offline Whisper, Light Theme & Quick Bar" width="100%" />
</div>

---

## Five Graduated Run Modes

Start completely read-only and grant autonomy only when you want it — switch modes with a single click right from the sidebar or home screen.

| Mode | What Skyfall can do | Human approval |
| --- | --- | --- |
| **Dry-run** | Sees the screen, builds a plan, and draws on-screen guidance. Never touches mouse or keyboard. | — |
| **Guide** | Highlights controls with rings, arrows, spotlights, and numbered labels; *you* click. | — |
| **Background** | Acts strictly inside **one bound app** via the OS accessibility API (UIA / AX / AT-SPI) — your cursor stays free. | Risky or every action |
| **Drive** | Controls real mouse and keyboard across the desktop with safety checks. | Risky or every action; password fields **always** ask |
| **Live** | Autonomous mouse and keyboard control without step or risky prompts. | Password fields **always** ask |

```mermaid
flowchart LR
    U["User (Text / Voice / Quick Bar)"] --> R{"Local Command?"}
    R -- "Yes (0 ms, no LLM)" --> H["Native Platform Helper"]
    R -- "No" --> E["Agent Loop (look -> plan -> act)"]
    E --> P["17 AI Providers (Local or Cloud)"]
    P --> E
    E --> S{"Safety Gate (Mode + Risk + Secure Field)"}
    S -- "Risky / Password / Confirm All" --> C["Deny-by-Default Dialog (Countdown + Esc)"]
    C -- "Allow" --> H
    C -- "Deny / Timeout / Esc" --> E
    S -- "Allowed" --> H
    H --> OS["Windows UIA · macOS AX · Linux X11/AT-SPI"]
```

---

## Human-in-the-Loop Safety & Privacy

<div align="center">
  <img src="docs/media/demo-safety.gif" alt="Skyfall v2.0 Safety Modes, Deny-by-Default Confirmation Dialog, and Privacy Controls" width="88%" />
</div>

- **Deny-by-default approvals** — Confirmation and question dialogs open as small always-on-top windows, default focus to **Deny**, show an auto-deny countdown, and immediately deny/skip on `Esc`.
- **Password fields always ask** — Secure/password inputs require explicit confirmation in *every* mode, including `Live`.
- **Double-`Esc` instant disarm** — Tap `Esc` twice from anywhere on your system to disarm Skyfall immediately. Re-arm from the sidebar whenever you're ready.
- **OS-encrypted secrets** — API keys are encrypted at rest via Electron `safeStorage` (**DPAPI** on Windows, **Keychain** on macOS, **Secret Service** on Linux). Plaintext keys never reach the renderer, logs, or histories.
- **Local-only firewall** — Enable *Local-only mode* to hard-block every non-loopback network call, including cloud transcription.
- **Transient screenshots** — Images attached to an agent `look` step are sent for that turn only, never written to history or logs, and discarded on the next step. (Manual local `screenshot` commands save to `Pictures/Skyfall`.)
- **Zero telemetry & no accounts** — No analytics, no crash reporting, no background pings. *Check for updates* only compares against the latest GitHub release and displays a link.
- **Side-by-side v2 isolation** — Settings, routines, memory, and Whisper live in a dedicated `Skyfall2` folder (`%APPDATA%\Skyfall2`, `~/Library/Application Support/Skyfall2`, `~/.config/Skyfall2`), leaving older 1.x installs untouched.

---

## Quiet Horizon Interface

<div align="center">
  <img src="docs/media/demo-themes.gif" alt="Skyfall v2.0 Themes (Dark Deep Ink Navy & Light Warm Ivory), 4 Accents, Turkish UI, and Zero-AI Local Commands" width="88%" />
</div>

- **Warm Ivory Light & Deep Ink Navy Dark** themes designed to stay calm and readable over long sessions.
- **Four curated accents** — `Azure`, `Violet`, `Aqua`, and `Rose`.
- **Full bilingual interface** — Switch seamlessly between **English** and **Türkçe** (every label, prompt, safety rule, and local command).
- **Floating Quick Bar** — Summon a lightweight command pill from any app with `Ctrl+Shift+Space`.
- **Routines, Memory & Activity** — Save repeatable workflows as one-click routines, persist helpful notes the agent remembers, and inspect a clear audit trail of every run.
- **Zero runtime npm bloat** — Bundled cleanly into `dist/` plus the native OS helper with zero runtime npm dependencies.

---

## 17 AI Providers — Cloud or 100% Local

Connect a cloud frontier model, a blazing-fast inference API, or a completely offline local server — Skyfall speaks native protocols and `/chat/completions`, fetches available models automatically, and only sends screenshots when Vision is enabled and explicitly allowed.

| Category | Built-in Presets |
| --- | --- |
| **Native Protocols** | OpenAI · Anthropic (Claude) · Google Gemini |
| **Cloud OpenAI-Compatible** | OpenRouter · Groq · DeepSeek · Mistral · xAI (Grok) · Together AI · Fireworks AI · Cerebras · NVIDIA NIM · Perplexity |
| **100% Local (No API Key)** | Ollama (`127.0.0.1:11434`) · LM Studio (`127.0.0.1:1234`) · `llama.cpp` server (`127.0.0.1:8080`) |
| **Custom** | Any endpoint speaking `/chat/completions` |

> **Vision tip:** Enable *"model accepts images"* on vision-capable models (e.g. `qwen2.5-vl`, `gpt-4o`, Claude, Gemini) so `look` can pair screenshots with the OS accessibility tree. Local providers always receive images; cloud providers require the *Send screenshots to cloud* toggle.

---

## Offline Voice & Instant Local Commands

### Voice built in
- **Push-to-talk (`Ctrl+Space`)** — Hold to speak, release to transcribe (composer fills the input; Quick Bar starts the task).
- **One-click offline Whisper** — Download `whisper.cpp` + the multilingual `ggml-base-q5_1` model directly inside *Settings → Voice* (fully offline afterwards; supports auto-detect or 12 languages; on macOS install via `brew install whisper-cpp`).
- **Optional cloud STT** — Point at any OpenAI-compatible transcription endpoint if preferred.
- **Spoken replies** — Read short task results aloud using the native system voice (SAPI / `say` / Speech Dispatcher / `espeak-ng`).

### Instant zero-AI local commands
Everyday actions execute locally in milliseconds without calling any LLM — in both **English** and **Türkçe** (optional greeting like `"Hey Skyfall,"` is supported).

<details>
<summary><b>Click to expand the bilingual Local Commands table</b></summary>

<br />

| Group | English | Türkçe |
| --- | --- | --- |
| **Apps & web** | `open notepad`, `open calculator`, `open youtube.com`, `open downloads` | `aç not defteri`, `aç hesap makinesi`, `aç youtube.com`, `aç indirilenler` |
| **Seeing & guidance** | `show numbers`, `hide numbers`, `screenshot` | `numaraları göster`, `numaraları gizle`, `ekran görüntüsü al` |
| **Keyboard & mouse** | `click 3`, `double click 3`, `type Hello world`, `press ctrl+s`, `scroll down 5`, `scroll up` | `3'e tıkla`, `3'e çift tıkla`, `yaz Merhaba dünya`, `bas ctrl+s`, `aşağı kaydır 5`, `yukarı kaydır` |
| **Control** | `stop`, `help` | `dur`, `yardım` |

- `open` uses a strict allowlist of common apps, user folders, and non-loopback `http(s)` URLs.
- `screenshot` saves a PNG directly to `Pictures/Skyfall` (or `SKYFALL_PICTURES_DIR`).
- While an AI task is running, only `stop` / `dur` is accepted as a local command to cancel immediately.
- Browse clickable examples anytime via the **Local commands** button in the composer.

</details>

---

## Download Skyfall v2.0.0

Official cross-platform binaries built natively on GitHub Actions runners and published to the [**v2.0.0 Release**](https://github.com/umitsTASCI/skyfall/releases/tag/v2.0.0).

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

<details>
<summary><b>OS-specific install notes & permissions (unsigned builds)</b></summary>

<br />

- **Windows:** Builds are unsigned. If SmartScreen appears, choose *More info → Run anyway*.
- **macOS:** Builds are unsigned. Open once via right-click → *Open*, or clear quarantine:
  ```bash
  xattr -dr com.apple.quarantine /Applications/Skyfall.app
  ```
  On first launch, grant **Accessibility** permission (*System Settings → Privacy & Security → Accessibility*) so Skyfall can read screen controls, draw guidance, and register push-to-talk.
- **Linux:**
  - `.deb`: `sudo apt install ./Skyfall-2.0.0-linux-amd64.deb`
  - AppImage: `chmod +x Skyfall-2.0.0-linux-x86_64.AppImage && ./Skyfall-2.0.0-linux-x86_64.AppImage` *(On Ubuntu 24.04+, prefer the `.deb` package or pass `--no-sandbox` if AppArmor blocks user namespaces.)*
  - Optional tools used when installed: `xdotool` & `wmctrl` (X11 focus/input), `xinput` & `xmodmap` (X11 global hotkeys), `python3-pyatspi` & `at-spi2-core` (Background mode), ImageMagick or `scrot` (screenshots), `speech-dispatcher` or `espeak-ng` (spoken replies).

</details>

---

## Native Platform Architecture

| Component | Windows | macOS | Linux |
| --- | --- | --- | --- |
| **Helper Binary** | `Skyfall.Helper.exe` (C# .NET 10, self-contained) | `Skyfall.Helper` (Swift universal `arm64` + `x86_64`) | `skyfall-helper.mjs` (Node via Electron) |
| **Screen Tree & Background** | UI Automation (UIA) | Accessibility (AX) | AT-SPI (`python3-pyatspi`) |
| **Input & Capture** | `SendInput`, GDI | CoreGraphics, `screencapture` | `xdotool`, ImageMagick / `scrot` |
| **Global Push-to-Talk** | `RegisterHotKey` | `CGEventTap` | `xinput` polling (X11) |
| **Spoken Replies** | SAPI | `say` | `spd-say` / `espeak-ng` |

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Enter` / `Shift+Enter` | Send message / new line in composer |
| `Ctrl+Space` *(hold)* | Push-to-talk dictation *(configurable)* |
| `Ctrl+Shift+Space` | Toggle Floating Quick Bar *(configurable)* |
| `Esc` | Close Quick Bar, deny confirmation, or skip question |
| `Esc` `Esc` *(double-tap)* | **Disarm Skyfall instantly from anywhere** |

---

## Build from Source

Requires **Node.js 22+** and **npm**. Platform extras: **.NET 10 SDK** on Windows, **Xcode CLI tools** (`swiftc`, `lipo`) on macOS, none on Linux.

```bash
git clone https://github.com/umitsTASCI/skyfall.git
cd skyfall
npm install

npm run build          # Bundle main, preload, renderer into dist/
npm start              # Build and launch Skyfall
npm run typecheck      # TypeScript check
npm test               # 24 unit tests (commands, safety gates, providers, updater, i18n)
npm run test:e2e       # Playwright Electron smoke test with local mock AI server
```

Package installers:

```bash
npm run package:win    # Windows: .NET helper + NSIS installer + portable ZIP
npm run package:mac    # macOS: universal Swift helper + x64/arm64 DMG & ZIP
npm run package:linux  # Linux: AppImage + .deb (x64)
```

<details>
<summary><b>Project layout</b></summary>

```text
.github/                 Release CI workflow, release notes, issue & PR templates
assets/                  Brand logo, app icons, tray icons
docs/media/              Hero banner, animated GIFs, gallery collage & social preview
helper/Skyfall.Helper/   Windows C# .NET 10 WPF helper (UIA, input, capture, hotkeys, SAPI)
helper/macos/            macOS Swift universal helper (AX, input, capture, hotkeys, say)
helper/posix/            Linux Node helper (X11 tools, AT-SPI, capture, hotkeys, TTS)
scripts/                 Build, helper publish, and Playwright E2E scripts
src/shared/              Types, 17 presets, commands, safety rules, tools, prompts, i18n
src/main/                Electron main process: windows, overlay, engine, providers, voice
src/preload/             Minimal contextBridge API
src/renderer/            Quiet Horizon vanilla TypeScript UI, styles & secondary windows
tests/                   Node unit tests (24 passing)
```

</details>

---

## Türkçe Özet

<details>
<summary><b>Skyfall v2.0.0 — Türkçe tanıtım ve hızlı başlangıç</b></summary>

<br />

**Skyfall v2.0 (*Quiet Horizon*)**, **Windows, macOS ve Linux** için geliştirilmiş açık kaynaklı, yerel öncelikli (local-first) bir yapay zekâ masaüstü asistanıdır. Ekranınızı görür, adım adım rehberlik eder, arka planda uygulamaları kontrol eder ve **riskli hiçbir işlemi onayınız olmadan yapmaz**.

- **5 güvenlik modu:** *Dry-run*, *Guide*, *Background* (fare/klavyeyi çalmadan erişilebilirlik API'si ile), *Drive* ve *Live*.
- **17 AI sağlayıcı:** OpenAI, Claude, Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Ollama, LM Studio, llama.cpp ve özel OpenAI uyumlu uç noktalar.
- **Çevrimdışı ses (Whisper):** Tek tıkla yerel `whisper.cpp` kurulumu, `Ctrl+Space` bas-konuş ve sesli yanıt.
- **Anlık yerel komutlar (AI'sız):** `aç hesap makinesi`, `numaraları göster`, `3'e tıkla`, `ekran görüntüsü al`, `dur` gibi komutlar milisaniyeler içinde çalışır.
- **Tam gizlilik:** Sıfır telemetri, OS tarafından şifrelenmiş API anahtarları (`safeStorage`), şifre alanlarında her modda zorunlu onay ve çift `Esc` ile anında devre dışı bırakma.
- **İndirme:** Yukarıdaki [Download Skyfall v2.0.0](#-download-skyfall-v200) tablosundan işletim sisteminize uygun sürümü doğrudan indirebilirsiniz.

</details>

---

## Contributing, Changelog & Security

- **[CONTRIBUTING.md](CONTRIBUTING.md)** — Setup, verification checklist, and PR workflow
- **[CHANGELOG.md](CHANGELOG.md)** — Full version history (`v2.0.0` down to `v1.0.1`)
- **[SECURITY.md](SECURITY.md)** — Built-in threat model and private vulnerability reporting
- **[Discussions](https://github.com/umitsTASCI/skyfall/discussions)** — Share routines, ask questions, and propose ideas

---

## Star History

<a href="https://star-history.com/#umitsTASCI/skyfall&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=umitsTASCI/skyfall&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=umitsTASCI/skyfall&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=umitsTASCI/skyfall&type=Date" width="100%" />
  </picture>
</a>

---

## License

Released under the [MIT License](LICENSE) — © 2026 [umitsTASCI](https://github.com/umitsTASCI).

<div align="center">
  <sub>If Skyfall saves you time or respects your privacy better than cloud-locked agents, consider leaving a ⭐ on GitHub.</sub>
</div>
