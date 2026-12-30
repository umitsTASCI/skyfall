# Skyfall

Skyfall is a calm, local-first AI agent for Windows, macOS and Linux. Ask in plain language or by voice: Skyfall looks at your screen, explains what it sees, guides you step by step, runs tasks inside the app you choose, and takes screenshots — while leaving the final say to you.

Version **2.0.0** — a brand-new desktop app with the *Quiet Horizon* interface.

## Highlights

- **Five run modes** — from plan-only to full control: Dry-run, Guide, Background, Drive and Live.
- **Any AI provider** — OpenAI, Anthropic (Claude), Google Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, Fireworks, Cerebras, NVIDIA NIM, Perplexity, plus local Ollama, LM Studio, llama.cpp and any custom OpenAI-compatible endpoint.
- **Local-first by choice** — local models run without an API key, *Local-only mode* blocks every cloud call, and cloud screenshots or audio are sent only after you allow it.
- **Voice built in** — push-to-talk and dictation with a one-click local Whisper download (fully offline afterwards; on macOS with Homebrew `whisper-cpp`), optional OpenAI-compatible cloud transcription, and spoken replies.
- **Human in the loop** — confirmations for risky steps (or every step), a confirmation window that defaults to Deny, secure password fields that always ask, and instant disarm with a double Esc.
- **Local commands** — dozens of everyday actions (open apps, click numbered controls, type, press keys, scroll, screenshot) run instantly without any AI provider.
- **Quick bar & tray** — a floating command pill and hold-to-talk shortcut that work from any app.
- **Routines, Memory and Activity** — save repeatable tasks, keep notes the agent remembers, and review what ran.
- **Quiet interface** — light/dark themes, four accents, Turkish and English, keyboard-friendly, no clutter.
- **Zero telemetry** — no analytics, no accounts, no background pings apart from an optional update check that only shows a notice.

## Run modes

| Mode | What it can do | Confirmation |
| --- | --- | --- |
| **Dry-run** | Looks at the screen, makes a plan and draws guidance. Never touches the mouse or keyboard. | — |
| **Guide** | Draws pointers, annotations and numbered controls on screen; you do the clicks. | — |
| **Background** | Acts only inside one bound app through the system's accessibility API (UI Automation on Windows, Accessibility on macOS, AT-SPI on Linux); no mouse or keyboard. | Risky actions (or every action) |
| **Drive** | Controls mouse and keyboard. | Risky actions (or every action); password fields always ask |
| **Live** | Controls mouse and keyboard without step or risky prompts. | Password fields always ask |

`Confirmations` in Settings decides whether Drive mode asks only for risky actions (sending, deleting, paying, closing, password fields, risky shortcuts) or for every action.

## Install

Release files are attached to the GitHub Releases page. The Windows and macOS builds are unsigned.

### Windows 10/11 (x64)

- **Installer:** `Skyfall-Setup-2.0.0.exe` — per-user install, no administrator rights needed, lets you choose the folder.
- **Portable:** `Skyfall-2.0.0-win-x64.zip` — extract and run `Skyfall.exe`.
- If SmartScreen appears, choose *More info → Run anyway*.

### macOS 11+ (Apple Silicon and Intel)

- **Apple Silicon (M-series):** `Skyfall-2.0.0-mac-arm64.dmg` (or the `.zip`).
- **Intel:** `Skyfall-2.0.0-mac-x64.dmg` (or the `.zip`).
- Open the app once with right-click → *Open*, or clear the quarantine flag: `xattr -dr com.apple.quarantine /Applications/Skyfall.app`.
- On first launch, allow **Accessibility** (System Settings → Privacy & Security → Accessibility) when asked. Skyfall needs it to read screen controls, draw guidance, control input and register the hold-to-talk shortcut.

### Linux (x64)

- **AppImage:** `chmod +x Skyfall-2.0.0-linux-x86_64.AppImage && ./Skyfall-2.0.0-linux-x86_64.AppImage`
- **Debian/Ubuntu:** `sudo apt install ./Skyfall-2.0.0-linux-amd64.deb`, then launch **Skyfall** from your app menu.
- Optional tools used when present:
  - `xdotool` and `wmctrl` — window focus, click/type/key control and window listing (X11);
  - `xinput` and `xmodmap` — hold-to-talk and double-Esc detection (X11 only, not Wayland);
  - `python3` + `python3-pyatspi` and `at-spi2-core` — Background mode via AT-SPI;
  - ImageMagick (`import`/`convert`) or `scrot` — screenshots; ImageMagick also crops and resizes;
  - `speech-dispatcher` (`spd-say`) or `espeak-ng` — spoken replies.
- On Ubuntu 24.04+ the AppImage may hit the kernel's AppArmor restriction on user namespaces; use the `.deb` package in that case (or run the AppImage with `--no-sandbox`).

## Getting started

1. **First-run wizard** — pick theme and language, connect an AI provider (or skip), choose permissions and a default mode. You can change everything later in Settings.
2. **Connect a provider** — paste an API key or point at a local server. Keys are encrypted with the operating system's secret store through Electron `safeStorage` (DPAPI on Windows, Keychain on macOS, Secret Service on Linux) and never shown back to the interface.
3. **Ask** — write on the Home page and press `Enter`, open the quick bar with `Ctrl+Shift+Space`, or hold `Ctrl+Space` to talk. Press `Shift+Enter` for a new line.
4. **Bind an app (optional)** — pin a single window from the composer so Skyfall focuses on it; otherwise it works with whatever is in front.
5. **Stay in control** — press `Esc` in a confirmation window to deny or skip, and double-tap `Esc` anywhere to disarm Skyfall instantly. Re-arm it from the sidebar.

## Local commands

These phrases run instantly without AI when sent as the whole message. Both English and Turkish are understood; a leading greeting such as "Skyfall," or "Hey Skyfall," is fine.

| Group | English | Türkçe |
| --- | --- | --- |
| Apps & web | `open notepad`, `open calculator`, `open youtube.com`, `open downloads` | `aç not defteri`, `aç hesap makinesi`, `aç youtube.com`, `aç indirilenler` |
| Seeing & guidance | `show numbers`, `hide numbers`, `screenshot` | `numaraları göster`, `numaraları gizle`, `ekran görüntüsü al` |
| Keyboard & mouse | `click 3`, `double click 3`, `type Hello world`, `press ctrl+s`, `scroll down 5`, `scroll up` | `3'e tıkla`, `3'e çift tıkla`, `yaz Merhaba dünya`, `bas ctrl+s`, `aşağı kaydır 5`, `yukarı kaydır` |
| Control | `stop`, `help` | `dur`, `yardım` |

- All local commands need an armed Skyfall. While an AI task is running, only `stop` is accepted; send it as its own message to cancel the task.
- `help`, `show numbers`, `hide numbers` and `screenshot` only read or annotate the screen. `click`, `type`, `press`, `scroll` and `open` act immediately on the bound window or frontmost app with no confirmation step, so send them only when you mean them.
- `screenshot` saves a PNG to `Pictures/Skyfall` (or `SKYFALL_PICTURES_DIR`).
- `open` works only with the built-in app allowlist, common folders, and http(s) addresses; loopback hosts and unknown targets are refused. On macOS and Linux the same allowlist opens the platform's equivalent apps (TextEdit, Calculator, browsers, Office apps, Visual Studio Code) and home folders.
- The full list of clickable examples is in the app under *Local commands* in the composer.

## Voice

- **Microphone consent** — enable it in onboarding or Settings → Voice. Audio is captured only while you are recording.
- **Push-to-talk** — hold `Ctrl+Space` (configurable), speak, release. In the composer, the mic button fills the text box; the quick bar mic starts a task.
- **Local Whisper** — download whisper.cpp and the `ggml-base-q5_1` multilingual model from Settings → Voice (stored under `Skyfall2/local/whisper` in your data folder). After that, transcription works fully offline with automatic detection or any of 12 chosen languages. Windows and Linux download a prebuilt engine; on macOS install it with `brew install whisper-cpp` first.
- **Cloud transcription (optional)** — choose an OpenAI-compatible connection and model; audio is uploaded only when you select this mode.
- **Spoken replies (optional)** — short task results can be read aloud with the system voice: SAPI on Windows, `say` on macOS, Speech Dispatcher or `espeak-ng` on Linux, at your chosen rate.

## AI providers

| Type | Presets |
| --- | --- |
| Native protocols | OpenAI, Anthropic (Claude), Google Gemini |
| OpenAI-compatible (cloud) | OpenRouter, Groq, DeepSeek, Mistral, xAI (Grok), Together AI, Fireworks AI, Cerebras, NVIDIA NIM, Perplexity |
| Local | Ollama (`127.0.0.1:11434`), LM Studio (`127.0.0.1:1234`), llama.cpp server (`127.0.0.1:8080`) |
| Custom | Any endpoint that speaks `/chat/completions` |

- **Model fetch** — pull the model list from `/models` when the provider supports it.
- **Vision** — enable "model accepts images" so Skyfall can attach screenshots during `look`. Cloud screenshots need the *Send screenshots to cloud* permission; local providers always receive them.
- **Agent loop** — up to 24 steps per task by default (configurable 4–60). Tools: plan updates, annotations, click, typing, key presses, scroll, drag, hover, open, wait, asking you a question, remembering a note, and finishing. When the step budget runs out, Skyfall pauses and offers *Continue*.
- **Answers follow your interface language** — Turkish or English.

## Privacy and safety

- No telemetry, analytics, crash reporting or accounts. Skyfall only contacts the AI provider you configure (and GitHub when you ask it to check for updates or download the local Whisper model).
- API keys are encrypted at rest with the operating system's secret store through Electron `safeStorage`. Plaintext keys never reach the renderer, logs or histories.
- **Local-only mode** rejects any non-local endpoint, including cloud transcription.
- Screenshots attached to an agent step are transient: they are sent with that turn only, not written to history or logs, and cleared on the next step. Screenshots you save with the local `screenshot` command live in `Pictures/Skyfall`.
- Risky actions are classified by keyword and key-combination checks (English and Turkish). Typing into a password field always asks, in every mode.
- Confirmation and question windows open as small always-on-top dialogs and come to the front when needed; their default focus is Deny, a visible countdown denies automatically, and `Esc` denies or skips.
- No silent cloud fallback. No silent self-update: *Check for updates* only compares versions with the latest GitHub release and shows a link.
- **Data locations:** settings, routines, memory, history and Whisper live in a folder dedicated to Skyfall 2 so it can run alongside older Skyfall 1.x installs without sharing profiles or locks:
  - Windows: `%APPDATA%\Skyfall2`
  - macOS: `~/Library/Application Support/Skyfall2`
  - Linux: `~/.config/Skyfall2`

  Uninstalling keeps your data.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Enter` | Send from the composer |
| `Shift+Enter` | New line in the composer |
| `Ctrl+Space` (hold) | Push-to-talk (configurable in Settings → Voice) |
| `Ctrl+Shift+Space` | Open the quick bar (configurable) |
| `Esc` | Close the quick bar, deny a confirmation / skip a question |
| `Esc` `Esc` (double-tap) | Disarm Skyfall instantly |

## What runs on each platform

| Part | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Helper | `Skyfall.Helper.exe` (C# .NET 10, self-contained) | `Skyfall.Helper` (Swift, universal arm64 + x86_64) | `skyfall-helper.mjs` (Node script run by Electron's built-in Node) |
| Screen reading & Background | UI Automation | Accessibility (AX) | AT-SPI (`python3-pyatspi`) |
| Input, screenshots | SendInput, GDI | CoreGraphics events, `screencapture` | xdotool, ImageMagick/scrot |
| Global push-to-talk | `RegisterHotKey` | `CGEventTap` | `xinput` polling (X11) |
| Speech | SAPI | `say` | `spd-say` / `espeak-ng` |

The macOS helper asks for Accessibility permission on first start. On Linux, global shortcuts and window activation rely on X11 tools; Wayland sessions can use Skyfall in-app and in Drive mode where the tools work, but global push-to-talk needs an X11 session.

## Build from source

Requirements: Node.js 22+ (tested with Node 26) and npm. Platform extras:

- **Windows:** .NET 10 SDK to publish the C# helper.
- **macOS:** Xcode command line tools (`swiftc`, `lipo`) to build the Swift helper.
- **Linux:** no compiler needed for the helper (it is a plain Node script).

```bash
npm install
npm run build            # bundle main, preload, renderer into dist/
npm start                # build and launch in development
npm test                 # 24 unit tests (commands, safety gates, providers, updater, i18n)
npm run test:e2e         # Playwright smoke test with a local mock AI server
```

Packaging:

```bash
npm run package          # Windows: helper + NSIS installer + portable zip in release/
npm run package:win      # same as above
npm run package:mac      # macOS: universal helper + x64/arm64 dmg and zip
npm run package:linux    # Linux: AppImage + deb (x64)
```

- There are no runtime npm dependencies; everything ships in `dist/` and the platform helper.
- The end-to-end suite can drive a packaged build:
  - Windows: `node scripts/e2e.mjs --exe "release\win-unpacked\Skyfall.exe" --shots "$env:TEMP\skyfall-shots-packaged"`
  - macOS: `node scripts/e2e.mjs --exe "release/mac/Skyfall.app/Contents/MacOS/Skyfall"`
  - Linux (headless works with Xvfb): `xvfb-run -a -s "-screen 0 1440x900x24" node scripts/e2e.mjs --exe release/linux-unpacked/skyfall`
- Environment overrides for development and tests: `SKYFALL_DATA_DIR` (isolated data folder), `SKYFALL_PICTURES_DIR`, `SKYFALL_HELPER_PATH`, `SKYFALL_TEST=1` (skips tray/minimize/startup/updater setup).
- **CI / releases:** `.github/workflows/release.yml` runs the typecheck and unit tests, builds and packages all three platforms on every `v*` tag push (or manual dispatch), and publishes the files to a GitHub release with `GITHUB_TOKEN`. macOS and Linux packages are built on their native GitHub-hosted runners; unsigned builds are expected unless signing secrets are configured.

### Project layout

```
.github/                 release workflow and release notes
assets/                  brand logo, tray icons, app icon
helper/Skyfall.Helper/   Windows C# WPF helper: UI Automation, input, capture, hotkeys, TTS
helper/macos/            macOS Swift helper: Accessibility, input, capture, hotkeys, speech
helper/posix/            Linux Node helper: X11 tools, AT-SPI, capture, hotkeys, speech
scripts/                 build, helper build/publish, and end-to-end test scripts
src/shared/              types, presets, commands, safety rules, tools, prompts, i18n
src/main/                Electron main process: windows, overlay, engine, providers, voice
src/preload/             contextBridge API
src/renderer/            vanilla TypeScript UI, styles and secondary windows
tests/                   Node unit tests
```

## License

MIT — see [LICENSE](LICENSE).
