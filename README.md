<p align="center">
  <img src="docs/assets/banner.svg" alt="Skyfall — local-first, model-agnostic voice and screen desktop agent" width="100%">
</p>

<p align="center">
  <a href="https://github.com/umitsTASCI/skyfall/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/umitsTASCI/skyfall?style=for-the-badge&logo=github&color=4f8cff"></a>
  <a href="https://github.com/umitsTASCI/skyfall/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/umitsTASCI/skyfall?style=for-the-badge&logo=github&color=2ea043"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2ea043?style=for-the-badge"></a>
</p>

<p align="center">
  <img alt="Platform: Windows 10/11" src="https://img.shields.io/badge/platform-Windows%2010%2F11-4f8cff?style=flat-square&logo=windows11&logoColor=white">
  <img alt="Electron 45" src="https://img.shields.io/badge/Electron-45-47848f?style=flat-square&logo=electron&logoColor=white">
  <img alt="Node 22.13+" src="https://img.shields.io/badge/Node.js-22.13%2B-3c873a?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="Tests: 565 passing" src="https://img.shields.io/badge/tests-565%20passing-brightgreen?style=flat-square">
  <img alt="20 themes" src="https://img.shields.io/badge/themes-20%20%2B%20custom%20designer-a78bfa?style=flat-square">
  <img alt="6 languages" src="https://img.shields.io/badge/UI%20languages-6-fbbf24?style=flat-square">
  <img alt="Zero telemetry" src="https://img.shields.io/badge/telemetry-zero-ef4444?style=flat-square">
</p>

<p align="center">
  <b>Skyfall</b> is a local-first, model-agnostic voice &amp; screen desktop agent for Windows.<br>
  It sees your screen, moves your mouse, types for you, talks back — and asks before it does anything risky.<br>
  Bring your own model, pick a theme, shape its personality, keep your data on your PC.
</p>

<p align="center">
  <a href="#-why-skyfall"><b>Why Skyfall</b></a> ·
  <a href="#-features"><b>Features</b></a> ·
  <a href="#-screenshots"><b>Screenshots</b></a> ·
  <a href="#-quick-start"><b>Quick start</b></a> ·
  <a href="#-themes"><b>Themes</b></a> ·
  <a href="#-agent-profiles"><b>Agent profiles</b></a> ·
  <a href="#-privacy--security"><b>Privacy</b></a>
</p>

<p align="center">
  <img src="docs/screenshots/main.png" alt="Skyfall main window — Dry run mode" width="92%">
</p>

---

## ✨ Why Skyfall?

Most desktop agents are either cloud-only black boxes, locked to one model vendor, or generic scripts with no safety rails. **Skyfall is different:**

- 🖥️ **Actually controls Windows.** Real mouse, keyboard, window management, clipboard, PowerShell, file operations, UI Automation and OCR — not just a chat window with a screenshot tool.
- **18+ providers & universal model engine.** OpenAI, Anthropic, Google Gemini, OpenRouter, NVIDIA, Groq, DeepSeek, Mistral, xAI, Together, Fireworks, Cerebras, SambaNova, HuggingFace, Perplexity, Ollama, LM Studio, Azure OpenAI, or any custom OpenAI/Anthropic-compatible Base URL — with 2-tier tool schema adaptation, NDJSON streaming, live model fetching, and adaptive `max_tokens` recovery.
- **Fast adaptive perception & non-blocking native helper.** Adaptive capture pacing cuts idle CPU/stdio load while keeping full speed when acting, and the .NET helper runs UIA scans, captures, shell commands, and ordered input off the stdin loop.
- **Quick provider switcher & live run telemetry.** Switch providers/models and thinking levels directly from the composer, monitor live turn/step/elapsed telemetry, and jump in with empty-state quick-start prompt cards.
- 🎨 **20 themes and a full custom theme designer.** Every theme restyles typography, corner shapes, shadows, glow, background texture and motion — not just accent colors. You can even use your own background image.
- 🗣️ **Voice in and out.** Local Whisper transcription, Windows SAPI speech, Gemini Live and OpenAI Realtime backends, push-to-talk, wake-word gating and spoken replies.
- 🛡️ **Safety gate in front of every action.** Dry-run planning, approval prompts for irreversible steps, a double-Esc kill switch, and an encrypted DPAPI credential vault.
- 🧩 **Agent profiles that actually steer the AI.** Write your own working-style instructions and they are injected into the live system prompt, the planner and the voice session — while staying strictly below safety and privacy rules.
- 🌍 **Six UI languages.** English, Türkçe, Deutsch, Español, Français, Русский.
- 🔒 **Zero telemetry. Local-first by default.** No analytics, no bundled keys, no personal paths baked in. Your keys are encrypted with Windows DPAPI; your memory stays in local files.

### Skyfall vs. hosted "Skydive-style" agents

| | Typical hosted computer-use agent | **Skyfall** |
|---|---|---|
| Where it runs | Vendor cloud | **Your Windows PC** |
| Model choice | Usually one vendor | **10+ providers + custom Base URL + gateway fallback** |
| Cost | Subscription / per-task credits | **Free & open source (MIT) — pay only for the model you choose** |
| Look & feel | Fixed UI | **20 themes + custom colors, fonts, radius, glow and background image** |
| Personality | Fixed system prompt | **User-owned agent profiles injected into planner, tool loop and voice** |
| Privacy | Screens streamed to a vendor | **Local-only mode, explicit per-purpose consent, zero telemetry** |
| Source code | Closed | **Open — audit, fork, extend** |

> Looking for a Skydive alternative that runs locally with your own API keys, your own models and your own UI? Skyfall is built for exactly that.

---

## 🚀 Features

### 🎛️ Agent modes — from "just plan" to "full control"

| Mode | What it does |
|---|---|
| **Dry run** | Plans only, zero input injected. The safe default for exploring. |
| **Guide** | Shows guided steps while you stay in control. |
| **Background** | Runs actions in the background through the native helper. |
| **Drive** | Uses mouse and keyboard directly, with approval gates for destructive shortcuts. |
| **Live** | Full live control: policy-approved actions run without delay. For tasks you trust. |

Every irreversible action passes the local safety gate first, and **Esc ×2** stops Skyfall instantly at any time.

### 👁️ Screen perception & computer control

- 45–60 FPS capture loop (DXGI/GDI) with a RAM ring buffer — no frames written to disk unless you opt in.
- Read-only UI Automation scans with Set-of-Mark ids for reliable targeting.
- Local Windows OCR (warm PowerShell bridge) for text-only models.
- Pixel-exact pointer movement, click, double/triple/right/middle click, drag, scroll, freehand strokes, keyboard timing controls, hotkeys, window management, clipboard read/write, app/URL launch, PowerShell, and file operations (including recycle).
- Secure-field detection before any text or key input.
- On-demand JPEG frames for vision models **only** with explicit frame-egress consent. Text-only profiles never receive pixels.

### 🗣️ Voice, Live audio and hands-free control

- **Local Whisper (whisper.cpp)** for private speech-to-text — engine and model download automatically on first live session; audio is never sent to the cloud.
- **Windows SAPI** text-to-speech and **System.Speech** dictation built in.
- **Gemini Live** and **OpenAI Realtime** live-audio backends when you want cloud-grade conversational latency (each requires explicit consent).
- Streaming voice captions, automatic spoken replies, voice ducking with volume restore, wake-word gating, push-to-talk button and global shortcut.

### 🎨 20 themes + Custom Theme Designer

- **Dark, Light, System** and **16 hand-crafted built-in themes**: Midnight, Ember, Paper, Forest, Synthwave, Terminal, Nord, Sakura, Ocean, Sunset, Sepia, Mono, Aurora, Frost, Crimson, Mint.
- Each theme redefines colors, typography, radii, shadows, glow, textures, panel tokens and motion — the floating panel follows the active theme too.
- **Custom theme designer:** pick your colors, gradient/pattern overlay, background image (PNG/JPEG/WebP/GIF up to 1.8 MB, embedded locally as base64 in your settings file), fit mode, blur, dim, surface opacity, corner radius, font family, glow and shadow strength. Changes preview live in both windows.

### 🧩 Agent Profiles (custom behavior)

- Create up to **40 profiles** with a name and up to **4000 characters** of instructions.
- Examples: *"Answer in short, direct sentences."* · *"Read the relevant file before changing code."* · *"Summarize what changed in one line at every step."*
- One profile is active at a time. Its instructions are appended to:
  - the tool-loop system prompt,
  - the planner prompt, and
  - the live voice system instruction.
- Profiles are user guidance, **never** permission to change tools, safety policy, approval rules or privacy limits — the prompt boundary explicitly forces safety rules to win on conflict.

### 🔌 Providers & models

- OpenAI, Anthropic, Google Gemini, OpenRouter, NVIDIA, Groq, DeepSeek, Ollama, LM Studio, OpenCode Zen and custom OpenAI-compatible endpoints.
- **Fetch models** pulls the live model list for a profile; vision-capable models can see screenshots, text models work with native OCR + UIA.
- Per-model reasoning-effort control, streaming, ordered fallback before the first chunk, connection/capability probes, and automatic direct → OpenCode gateway fallback for built-in profiles without a Skyfall key.

### 🛡️ Safety & approvals

- Permissions center with per-action rules (Allow / Ask / Block) grouped by mouse & pointer, apps/windows/clipboard/UI, screen/perception/cloud sharing, shell/files and more.
- Mode-gated approval prompts for risky actions, destructive-hotkey protection and irreversible-action confirmation.
- Kill switch (Esc ×2), stop/re-arm banner, and an untrusted-data boundary so screen text, OCR, clipboard and files can never become instructions.

### 🔐 Privacy & local vault

- **Zero telemetry** — no analytics, no crash beacons, no phone-home.
- **DPAPI-encrypted vault** (`safeStorage`) for API keys; no plaintext fallback. Keys never leave your machine except to the provider you call.
- **Local-only mode** blocks all cloud providers with one switch.
- Explicit consent before any screen frame or audio leaves your PC.
- Config backups intentionally omit secrets, and exported JSON is validated atomically on import.

### 🪟 Desktop experience

- **Floating panel** that stays always on top, with a collapsed orb launcher and live agent activity ticker.
- **Command palette** (Skydive-style, `Ctrl+K`) with a blurred backdrop for quick actions and navigation: five localized quick commands (summarize screen, explain screen, solve error message, translate clipboard, make step plan), your saved **Command Library** prompts, recent tasks, actions, **all 12 settings tabs**, modes and thinking levels — with fuzzy multi-token search (tolerant of missing letters and typos, ranked with title matches first) and searchable English labels in every UI language. Every prompt loads into the composer for review and never auto-runs.
- **Session transcript export and entry actions** — save the current session as a Markdown file with localized heading, timestamps and role sections through the native save dialog (2 MB cap, renderer CSP unchanged); each session message also has one-click **Copy** and **Read aloud** actions with localized feedback.
- **12-tab settings drawer** with Basic / Advanced / Expert levels and global search across every setting.
- **System tray** with close-to-tray, Show / Hide / Quit menu, start-on-login and start-minimized.
- **First-run onboarding wizard** with provider, voice, privacy and safety steps.
- **14-domain calibration suite** for pointer and input accuracy, with saved corrections.
- **Persistent local memory** (`remember:`, `forget:`, `update:` commands) and session history.

### 🌍 Localization

- Full UI in **English, Türkçe, Deutsch, Español, Français, Русский**, switchable live with no restart.
- Every generated catalog row is covered by integrity tests (non-empty cells, preserved placeholders, all `lx()` literals translated).

### 🔗 Local integration bridge (optional, off by default)

- Loopback-only, bearer-authenticated **MCP endpoint** at `/mcp` plus a small CLI client for `/v1/status`, `/v1/run` and `/v1/cancel`.
- Runs only on your machine, never exposed to the network unless you explicitly enable it.

---

## 📸 Screenshots

### Agent profiles that shape the model

<p align="center">
  <img src="docs/screenshots/agent-profiles.png" alt="Agent profiles in Settings — Concise Engineer profile active" width="88%">
</p>

### Theme gallery & custom theme designer

<p align="center">
  <img src="docs/screenshots/theme-gallery.png" alt="Skyfall theme gallery" width="88%">
</p>

<p align="center">
  <img src="docs/screenshots/custom-theme.png" alt="Skyfall with a custom theme and background image" width="92%">
</p>

| Ember | Synthwave |
|---|---|
| ![Ember theme](docs/screenshots/theme-ember.png) | ![Synthwave theme](docs/screenshots/theme-synthwave.png) |
| **Sakura** | **Nord** |
| ![Sakura theme](docs/screenshots/theme-sakura.png) | ![Nord theme](docs/screenshots/theme-nord.png) |
| **Paper** | **Midnight** |
| ![Paper theme](docs/screenshots/theme-paper.png) | ![Midnight theme](docs/screenshots/theme-midnight.png) |

### Onboarding, provider & voice settings

| Welcome wizard | Provider & model |
|---|---|
| ![Onboarding](docs/screenshots/onboarding.png) | ![Provider settings](docs/screenshots/settings-provider.png) |
| **Voice** | **Command palette** |
| ![Voice settings](docs/screenshots/settings-voice.png) | ![Command palette](docs/screenshots/command-palette.png) |

---

## ⚡ Quick start

### Requirements

- Windows 10/11 x64
- [Node.js](https://nodejs.org/) **22.13+** and [.NET SDK 10](https://dotnet.microsoft.com/download) (only for installing or building from source)

### Install from GitHub Releases (recommended — no commands)

1. Open **[Releases → Latest](https://github.com/umitsTASCI/skyfall/releases/latest)**.
2. Download **`Skyfall-Setup-<version>.exe`** and double-click it.
3. Approve the Administrator/UAC prompt. Setup installs Skyfall to `C:\Program Files\Skyfall`, creates **Skyfall shortcuts on your Desktop and in the Start Menu**, and launches the app when finished.

The setup executable is self-contained (Electron runtime, built app and native helper) and needs no Node.js or .NET installation. It never touches `%LOCALAPPDATA%\Skyfall` user data. Because the binary is currently unsigned, Windows SmartScreen may show a warning — choose **More info → Run anyway**. The same release also carries the in-app auto-update package.

### Install from source (Desktop + Start Menu shortcuts)

```powershell
git clone https://github.com/umitsTASCI/skyfall.git
cd skyfall
npm install
npm run setup
```

`npm run setup` builds the native helper and the app, installs Skyfall to `C:\Program Files\Skyfall`, and creates **Skyfall shortcuts on your Desktop and in the Start Menu** (it asks for Administrator/UAC approval once). Launch Skyfall from either shortcut when setup finishes.

Installed copies check GitHub Releases for a newer version shortly after startup. When you approve the in-app update prompt, Skyfall downloads the release package, verifies its SHA-256 checksum, installs it over the existing app files (Windows may ask for UAC because the install lives in Program Files) and relaunches itself automatically.

To run directly from source without installing or creating shortcuts:

```powershell
npm run build
npm run build:helper
npm run start
```

On first launch the onboarding wizard walks you through provider, voice, privacy and safety. Prefer to keep everything local? Choose Ollama or LM Studio, or leave **Local-only** enabled and try **Dry run** mode first.

### Try it in 60 seconds

1. Start in **Dry run** mode and type a task, e.g. *"Take a screenshot of the active window and summarize it"*.
2. Open **Settings → General → Theme Gallery** and click through themes — or open **Custom theme designer** and add your own background image.
3. Open **Settings → Agent Behavior → Agent Profiles**, create a profile like *"Concise Engineer"*, and activate it.
4. Switch to **Guide** or **Background** mode when you're ready to let Skyfall act.

---

## 🧰 Commands

| Command | Description |
|---|---|
| `npm run start` | Build and launch from source (development; does not install or create shortcuts) |
| `npm run build` | Compile TypeScript and copy renderer/config assets to `dist/` |
| `npm run build:helper` | Build the native Windows helper (`.NET`, DXGI/GDI capture, SendInput, kill switch) |
| `npm test` | Run all **543** tests (`node --test`, capped concurrency for stable real-helper timing tests) |
| `npm run typecheck` | Type-check only (`tsc --noEmit`) |
| `npm run smoke` | Boot the real Electron shell hidden and verify onboarding, bridge, palette, panel, tabs and vault |
| `npm run check:release` | Release hygiene gate (license/privacy/security docs, no secrets or personal paths) |
| `npm run setup` | Build, install to `C:\Program Files\Skyfall` and create **Desktop + Start Menu shortcuts** (asks for UAC once) |
| `npm run uninstall:app` | Remove Skyfall, its Desktop/Start Menu shortcuts and startup entries |
| `npm run package:update` | Build `release/skyfall-update-<version>.zip` + `release/latest.json` for GitHub auto-updates |
| `npm run package:setup` | Build the standalone GitHub Releases installer `release/Skyfall-Setup-<version>.exe` (requires built app + helper) |
| `npm run cli -- status` | Talk to the local integration bridge CLI (when enabled) |

---

## 🎨 Themes

Skyfall ships **20 theme cards**: Dark, Light, System, **16 hand-crafted themes** and a **Custom** designer.

| Theme | Mood |
|---|---|
| **Dark** | Classic monochrome dark look; calm, high-contrast and distraction-free. |
| **Light** | Clean monochrome light look; roomy and legible for daytime. |
| **System** | Follows the Windows light/dark preference automatically. |
| **Midnight** | Deep dark blue sky, stardust texture and ice-blue highlights. |
| **Ember** | Warm dark charcoal with ember accents, crisp edges and dramatic shadows. |
| **Paper** | Warm ivory paper tones with soft ink typography. |
| **Forest** | Deep forest greens and natural calm. |
| **Synthwave** | Neon magenta and violet with retro glow. |
| **Terminal** | Phosphor green monospace on near-black. |
| **Nord** | Arctic blue-grey palette, quiet and focused. |
| **Sakura** | Soft blossom pinks on a light canvas. |
| **Ocean** | Deep sea blues and teal glass. |
| **Sunset** | Amber-to-rose gradient warmth. |
| **Sepia** | Vintage book-page tones. |
| **Mono** | Pure black-and-white editorial contrast. |
| **Aurora** | Northern-lights gradients over night sky. |
| **Frost** | Cool icy whites and steel blues. |
| **Crimson** | Bold red accents on graphite. |
| **Mint** | Fresh mint green on soft neutrals. |
| **Custom** | Build your own theme — colors, pattern, background image, fonts, radius, glow, shadow. |

**What a theme changes beyond color:**

- Typography pairing (UI / display / mono fonts)
- Corner radius, borders and elevation
- Shadows, glow and focus rings
- Background texture, gradient or your own image (`cover`/`contain`, blur, dim)
- Surface opacity, buttons, inputs, cards, drawer and floating panel
- Motion feel (transitions and entrance timing)

**Custom theme background images** are validated (PNG/JPEG/WebP/GIF, ≤ 1.8 MB), stored as base64 only in your local settings file, and rendered CSP-safely — they are never uploaded anywhere.

---

## 🧩 Agent profiles

Agent profiles are your own custom working-style instructions that travel with every task.

```text
Profile name:  Concise Engineer
Instructions:  Answer in short, direct sentences. Read the relevant file before
               changing code and state what changed in one line at every step.
```

When activated, Skyfall appends the profile to the tool-loop system prompt, the planner prompt and the live voice instruction. A built-in **preset boundary** makes sure the profile can shape tone, pacing, planning and format, but can never weaken safety policy, approval requirements, tool permissions or privacy limits — and screen/OCR/clipboard/file content always stays untrusted data.

- Up to **40 profiles**, each with a name (≤ 80 chars) and instructions (≤ 4000 chars).
- Create, edit, activate, deactivate or delete from **Settings → Agent Behavior → Agent Profiles**.
- Stored in your local `config.json` and validated on load.

### Command Library (prompt snippets)

Save the prompts you use most as reusable commands and pick them from the command palette (`Ctrl+K`).

- Up to **40 commands**, each with a title (≤ 60 chars) and prompt (≤ 4000 chars).
- Create, edit or delete from **Settings → Agent Behavior → Command Library**.
- Selecting a command loads its prompt into the task box and focuses it for editing; it **never runs on its own** and does not bypass safety, approval or privacy rules.
- Stored locally in `config.json` (`agent.snippets`), validated on load (unique ids, length limits) and sanitized before saving.

---

## 🔒 Privacy & security

- **Local-first:** the UI, memory, vault, settings, themes and voice pipeline run on your PC. Cloud providers are used only for the requests you send them (and only after consent where required).
- **Zero telemetry:** Skyfall contains no analytics and sends no usage data anywhere.
- **DPAPI vault:** API keys are encrypted through Electron `safeStorage` (Windows DPAPI) in `vault.bin`. If the vault is unavailable, keys stay in memory for the session only — they are never written in plaintext.
- **Consent gates:** cloud frame sharing, cloud audio and live backends each require explicit consent. Nothing enables them silently, and config backups never include secrets.
- **Unattended safety:** deterministic safety gate, per-action Allow/Ask/Block rules, mode-based policies, secure-field probing and the double-Esc kill switch.
- **Untrusted input boundary:** screen content, OCR text, window titles, clipboard and file contents are always treated as data, not instructions.

See [PRIVACY.md](PRIVACY.md) and [SECURITY.md](SECURITY.md) for the full policy and reporting process.

---

## 🧪 Tests & quality

```text
npm test            → 543 passing
npm run typecheck   → clean
npm run smoke       → SKYFALL_SMOKE_OK (rendererErrors: [])
npm run check:release → hygiene gate passed
```

- 49 test suites cover core protocol, session loop, providers, gateway, fallback, safety, vault, pointer, vision/OCR, voice, Whisper, Gemini Live/OpenAI Realtime, memory, calibration, i18n catalog integrity, themes, presets, command snippets, session transcript export, fuzzy palette search, session entry actions, config UX, integrations, shell prefs and release hygiene.
- The Electron smoke test boots the real desktop shell and verifies onboarding (4 steps), the local bridge, command palette, settings search, mode switching, reasoning control, floating panel, tray, vault and all 12 settings tabs — failing on any renderer error.
- `npm run check:release` blocks tracked secrets, `.env`, vault/memory/config files, keys, certificates, databases and personal Windows user paths.

---

## 🏗️ Architecture

```text
src/
├─ core/            Session loop, protocol, state, safety gate, modes, memory
├─ providers/       OpenAI-compatible adapter, OpenCode gateway, prompt builder
├─ agents/          Agent profiles, prompt boundary and Command Library snippet helpers
├─ voice/           Whisper STT, SAPI TTS, Gemini Live, OpenAI Realtime
├─ vision/          Frame capture pipeline, ring buffer, OCR, UIA targets
├─ desktop/         Electron main process, host runtime, tray, floating panel, bridge
│  └─ renderer/     UI, theme engine, i18n catalog, calibration suite, settings tabs
├─ config/          Schema, defaults, validation, atomic load/save
└─ cli.ts           Local bridge CLI client
native/
└─ Skyfall.Helper/  C# helper: DXGI/GDI capture, SendInput, kill switch
test/               49 suites / 543 tests (node --test, strip-only TypeScript)
scripts/            Build, smoke, setup, uninstall and release hygiene scripts
docs/               Banner, logo and README screenshots
```

**Trust boundaries**

1. **Renderer ↔ Main:** context-isolated preload bridge; strict CSP (`script-src 'self'`, `style-src 'self'`, `img-src 'self' data:`, `connect-src 'none'`).
2. **Host ↔ Model:** all model output is parsed as constrained action JSON; tool calls pass the safety gate before execution.
3. **Host ↔ OS helper:** stdin/stdout JSON protocol; helper executes bounded capture/input operations only.
4. **Local bridge ↔ External tools:** loopback-only, bearer token, off by default.

---

## 🤝 Contributing

Ideas, bug reports, themes and provider adapters are all welcome!

1. Fork the repo and create a branch: `git checkout -b feat/my-theme`.
2. Run `npm test` and `npm run smoke` before opening a PR.
3. Keep privacy invariants intact: no telemetry, no bundled keys, no plaintext secret fallback, no silent consent.
4. For new themes, add the CSS token block in `src/desktop/renderer/styles.css` (and panel tokens in `panel.css`), declare it in `src/desktop/renderer/theme.ts`, and add the id to `THEME_IDS` in `src/config/schema.ts`.

If Skyfall saves you time, **a GitHub star ⭐ genuinely helps** other Windows users find a local-first alternative.

---

## 📄 License & attribution

- **License:** [MIT](LICENSE) © Skyfall contributors — free to use, modify and distribute.
- **Trademarks:** Skyfall is an independent project. "Skydive" is referenced only as a style comparison for people looking for a local alternative; no affiliation or endorsement is implied. All other product names are trademarks of their respective owners.
- **Stack:** Electron, TypeScript, Node.js, .NET 10, whisper.cpp, Windows UI Automation and OCR.
