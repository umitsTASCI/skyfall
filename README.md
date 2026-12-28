# Skyfall

Local-first, model-agnostic voice and screen desktop agent for Windows.

> Status: **P1 in progress.** Everything from P0 is implemented and verified,
> plus the encrypted DPAPI credential vault (`vault.bin`), local-only mode,
> live secure-field probing before text/key input, and the first live perception
> slice: a 45–60 FPS capture loop with a RAM ring buffer, read-only UI Automation
> target scans (Set-of-Mark ids with roles), local Windows OCR (`vision.ocrEnabled`
> + `windows` backend, warm in-memory PowerShell bridge, OCR text lines as
> `OcrText` targets and `ocrText` in the world snapshot), fresh `WorldState`
> snapshots fed into the session loop, and a deterministic local reflex fast path
> for direct Turkish/English commands (`agent.reflexEnabled`) that avoids the
> planner round-trip while keeping the safety gate, fresh-target revalidation and
> redaction. Provider reliability is covered too: an explicit
> policy-gated connection/capability probe (text streaming, model listing,
> synthetic-image vision check) and ordered per-model fallback that only switches
> before the first streamed chunk. On top of that, a loopback-only local
> integration bridge (bearer-authenticated MCP endpoint at `/mcp` plus a small
> CLI client for `/v1/status|run|cancel`, both off by default), a five-step
> first-run onboarding wizard, and a fully local voice pipeline (Windows SAPI
> text-to-speech plus System.Speech dictation over warm PowerShell bridges,
> push-to-talk mic button and global shortcut, optional wake-word gating, and
> automatic spoken replies) are implemented. The Electron shell (floating
> console, a separate Skydive-style command palette with a blurred in-window
> backdrop and a 12-tab settings drawer with Basic/Advanced/Expert levels,
> global settings search and JSON config backup/restore), `AgentHost` runtime,
> policy/safety gate, OpenAI-compatible provider adapter, core
> protocol/state/session loop and the native Windows helper (DXGI/GDI capture,
> SendInput, Esc×2 kill switch) are covered by 222 passing tests; the Electron
> smoke test passes. The Windows
> shell also has a working system tray (close-to-tray, Show/Hide/Quit menu) and
> start-on-login / start-minimized wiring. The eval harness
> covers 40 tile clicks, 22 reflex commands (each verified provider-free with
> p95 well under 50 ms), multi-step fallback cases and 4 safety scenarios.
> OpenSky-parity computer control is implemented end to end: on-demand JPEG
> screen frames for vision-capable profiles (only with full frame egress
> consent; text-only profiles never receive pixels), automatic planner
> continuation when a stream ends without `done` (fresh world + redacted action
> history + observation feedback, bounded by `agent.maxTurns`), and expanded
> actions — `middle_click`, target-ref `drag`, window list/control
> (`list_windows`, `window` minimize/maximize/restore/close/focus), `open`
> URLs/files, `clipboard_read`/`clipboard_write`, and UI Automation `invoke` /
> `set_value` with password-field refusal. Live perception measured ~58 FPS
> (9–10 ms avg frame, ~12 ms p95) at 320×180 preview from a 1920×1080 source
> while scanning UIA targets every 500 ms. Provider selection is now driven by a
> read-only OpenCode catalog (`GET /api/provider` + `/api/model`): every detected
> provider is auto-added, every chat model is listed and selectable (vision
> models can receive screen frames; text models run with local OCR + UIA), the
> guided flow is provider → API key (optional on gateway) → model, and profiles
> can use direct HTTP, the OpenCode gateway, or automatic direct→gateway
> fallback. Built-in `auto` profiles without a Skyfall key use the keyless
> OpenCode gateway; user-defined custom profiles still require their own key.

## Requirements

- Windows 10/11 x64 for the desktop shell and native helper
- Node.js 22.13+ (verified with Node 26.1.0)
- .NET SDK 10 to build the native helper (verified with 10.0.201)
- Electron 45.8.2 is installed as a dev dependency by `npm install`

## Quick start

- **English-first, multilingual UI** (`EN`, `TR`, `DE`, `ES`, `FR`, `RU`) — English is the default language; switch anytime in Settings or onboarding.
- **Worldwide privacy compliance, zero accounts, zero developer servers, zero telemetry** (GDPR, UK GDPR, CCPA/CPRA, KVKK, LGPD, PIPEDA, APPI, FADP, APPs, PDPA) — see [PRIVACY.md](./PRIVACY.md), [SECURITY.md](./SECURITY.md), and [LICENSE](./LICENSE).
- **Zero bundled API keys & zero-data-loss transactional setup** — `npm run setup` stages, verifies payload hygiene, swaps atomically, and rolls back automatically without touching `%LOCALAPPDATA%\Skyfall`.
- **Pre-release hygiene check:** run `npm run check:release` before publishing to verify zero personal paths, API keys, or sensitive files are tracked in git.

```powershell
cd skyfall
npm install
npm run build:helper
npm run build
npm test
npm run smoke
npm run check:release
npm start
```

`npm start` opens the Skyfall window in **Dry run** mode. Cloud providers stay
blocked until their per-provider consent is enabled, an allowlisted endpoint is
configured, and an API key is entered for that provider. When Windows DPAPI is
available the key is stored in the encrypted vault (`vault.bin`); otherwise it
stays in memory for the session and the UI says so.

### Install for all users (Start Menu)

`npm run setup` is the one-step machine-wide setup. It builds the native helper
and the app, asks for UAC once, then copies the packaged Electron runtime
(`Skyfall.exe`), the built app and the native helper to `C:\Program Files\Skyfall`
and refreshes `Skyfall.lnk` in the all-users Start Menu
(`C:\ProgramData\Microsoft\Windows\Start Menu\Programs`), so every Windows account
on the PC sees Skyfall in the Start Menu. Run it again after any change to update
the installed copy. Nothing is deleted; the installed files are overwritten in
place, so close a running Skyfall first.

```powershell
npm run setup
```

To reinstall without rebuilding, run `scripts\install-windows.ps1` from an
elevated PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-windows.ps1
```

## Commands

| Command | What it does |
| --- | --- |
| `npm run build:helper` | Builds `native/Skyfall.Helper` (Release, .NET 10, x64) |
| `npm run build` | Type-checks and compiles `src/` to `dist/`, copies renderer assets |
| `npm run typecheck` | Type-checks without emitting |
| `npm test` | Runs all Node tests (420+ tests) |
| `npm run check:release` | Verifies zero leaked API keys, personal paths, or sensitive tracked files before publishing |
| `npm run uninstall:app` | Safely uninstalls Skyfall (supports `-DryRun` and `-KeepUserData`) |
| `npm run cli -- status` | Runs the local CLI client against the bridge (`SKYFALL_TOKEN` required) |
| `npm run smoke` | Boots hidden Electron with an isolated temp config in dry-run mode and prints `SKYFALL_SMOKE_OK`/`SKYFALL_SMOKE_FAIL` |
| `npm start` | Builds and launches the Electron app |
| `npm run setup` | Builds helper + app, asks for UAC, installs Skyfall for all users (`C:\Program Files\Skyfall`) and refreshes the all-users Start Menu shortcut |
| `node src/native/bench-capture.ts 0.5 120` | Benchmarks capture at 0.5 scale (960×540 from 1920×1080) |

`npm run smoke` sets `SKYFALL_SMOKE_SCREENSHOT=<dir>` to save PNGs of the main
window, the onboarding wizard steps, every settings tab and the command palette.
Smoke uses the helper with `dryRun` and `noHook` enabled and a fresh temp config
path, so it never injects input or touches the user's
`%LOCALAPPDATA%\Skyfall\config.json`. It also verifies the fresh-config
onboarding overlay, walks all five wizard steps, skips the wizard, requires
`general.onboardingComplete === true`, and checks that the palette opens as its
own surface with the current command prefilled (`Mail app — Open`) and closes
cleanly. The smoke run also verifies the config UX: three level buttons with
Basic active, a `token` search that finds results across all levels and marks
hit tabs, clearing the search, and the export/import buttons on the General
tab. It also checks the floating panel: visible and always-on-top after
onboarding, its renderer bridge and controls present, hiding persists
`general.floatingPanel: false`, and re-showing from the main window syncs the
titlebar toggle. `SKYFALL_SMOKE_SCREENSHOT` also captures `panel.png`.

## Desktop shell

- **Window:** custom `skyfall://app/` protocol serving static assets from
  `dist/desktop/renderer` with MIME allowlisting, path-traversal guard, CSP
  (`connect-src 'none'`), sandboxed renderer, `contextIsolation`, no Node
  integration, denied permission requests, popups, webviews and external
  navigation. Mobile-sized minimum window 820×580; default 980×700.
- **Floating console:** five agent modes (`dry_run` default, `guide`,
  `background`, `drive`, `live`), task input (`Ctrl+Enter` to run), activity
  timeline, approval card with countdown (Approve/Deny), kill-switch banner
  with Re-arm, and a live status rail for provider, privacy, capture and safety.
  While a run is active the capture rail shows a live perception readout:
  CANLI badge, achieved FPS, average frame ms, ring size/capacity, scanned
  targets, scan count/latency, over-budget frames and capture/scan errors.
  Entering a non-dry mode asks for confirmation first. The composer also has a
  **Sesli komut** microphone button (pulsing **Dinliyorum…** while listening);
  the voice pipeline is described under Local voice pipeline.
- **Command palette:** separate from the settings drawer and status sheet.
  Opened from the titlebar **Komut Ctrl K** button or `Ctrl+K`; it blurs and
  dims the app behind a compact translucent floating palette. The top
  search/command field is prefilled with the current command (for example
  `Mail app — Open`), with run/stop, settings and close icon buttons top-right.
  Below it is a vertical list of icon + title rows: run the typed command, open
  settings (or jump to the provider tab), open the status sheet, toggle voice,
  re-arm the kill switch, switch agent mode, and inspect recent run steps
  (`SON ADIMLAR`). Typing filters actions and suggests running the text as a
  task; `↑`/`↓` move, `Enter` executes, `Esc` closes. Run state stays live while
  the palette is open, and the primary icon turns into a red stop button during
  a run.
- **Settings drawer:** 12 tabs — General, Providers & Model, Capture, Vision &
  Targets, Voice, Agent Behavior, Safety & Approval, Privacy & Data, Network &
  Proxy, Integrations, Performance, Developer. Changes are validated and saved
  immediately; unsafe changes (e.g. enabling telemetry) are rejected. Sections
  keep their natural height and scroll inside the drawer instead of clipping.
  The Providers tab is a guided catalog flow: **Kataloğu yenile** re-scans the
  local OpenCode install, every detected provider is listed (providers with
  zero catalog models stay visible, offline local servers stay disabled with a
  reason), selecting a provider activates it and stores its first preferred
  model (vision-capable models are preferred when present), then the active
  provider shows its API-key field (encrypted DPAPI vault; gateway and keyless
  auto profiles note that OpenCode's own credentials are used instead), a
  searchable list of all chat models tagged VISION or TEXT with free/selected
  badges, the connection and capability test with detailed rows (reachability,
  auth, text stream, vision, model listing, latency), fallback and profile
  settings — including a **Taşıma** selector for `direct`, `auto` (direct →
  gateway fallback, or keyless gateway when no Skyfall key is stored on
  built-in/discovered profiles) and `gateway`, the detected provider preset,
  base URL, model, locality, vision, token and temperature fields. Profiles
  without a catalog entry remain selectable as custom profiles.
- **Config UX levels, search and backup:** `general.configLevel` selects
  `basic` (Temel, default), `advanced` (Gelişmiş) or `expert` (Uzman). All 12
  tabs stay visible in the sidebar: tabs above the active level show a calm gate
  with a one-click upgrade button, and individual advanced/expert fields are
  hidden and tagged inside mixed groups. Basic keeps General, Providers, Voice,
  Agent, Safety and Privacy accessible; Capture, Vision, Network, Integrations
  and Performance unlock at Advanced, and Developer plus per-action safety rules
  and developer diagnostics unlock at Expert. The settings toolbar has a global
  search field (`Ctrl+F` while the drawer is open, `Esc` or × to clear) that
  folds Turkish casing and diacritics, requires every whitespace token to match
  labels, help text or group titles across every level, groups hits by tab with
  counts and lets a Basic user edit any matched field directly (with a jump
  button to its tab). General → **YEDEKLEME VE TAŞIMA** exports and imports
  JSON through native dialogs over sender-checked IPC: exports omit API keys
  (they stay in the vault/session) and mask proxy URL credentials; imports are
  capped at 1 MB, validated atomically, fill missing fields from defaults, keep
  zero-telemetry and secure-field hard locks, are rejected while a task runs,
  and never touch the API-key vault. A successful import reapplies shell
  preferences (tray, startup, minimized).
- **Onboarding wizard:** fresh configs (`general.onboardingComplete === false`)
  show a five-step overlay: welcome/data-flow summary, privacy toggles
  (local-only mode), guided provider step (catalog providers with flags, cloud
  consent, optional API-key entry and model selection with vision/text tags), safety summary
  (kill switch, blocked password fields, active mode), and integrations (off by
  default). **İleri / Geri / Kurulumu tamamla** and **Atla** persist
  `general.onboardingComplete: true`; General tab has a matching toggle and
  **Sihirbazı aç** button to replay it.
- **Tray and startup:** with `general.showTray` on (default), Skyfall creates a
  16/32 px tray icon whose menu offers **Skyfall'u göster**, **Gizle** and
  **Çıkış**; left-click restores the window, and closing the window hides it to
  the tray instead of exiting. If the tray cannot be created or is disabled,
  closing exits normally so the process is never stranded hidden. A second
  launch focuses/restores the existing window. `general.startOnLogin` is synced
  to Electron's Windows login-item API under the app's AppUserModelId (packaged
  builds launch the executable directly; dev runs pass the app path as an
  argument) and only writes when the desired state differs from the registered
  one, so a user-disabled Startup Apps entry is left untouched when it already
  matches `startOnLogin`. `general.startMinimized` starts
  hidden in the tray when available, otherwise minimized to the taskbar;
  first-run onboarding always opens visibly. Smoke skips tray/login-item OS
  mutation and verifies the bundled icon loads.
- **Floating panel:** with `general.floatingPanel` on (default) and after
  onboarding is complete, Skyfall opens a compact frameless translucent panel
  that stays above other windows (`alwaysOnTop`, not in the taskbar). It has
  its own renderer (`panel.html`/`panel.css`/`panel.ts`) over the same preload
  bridge: status pill, active provider and mode, a task field with mic and
  run/stop controls, blocker/error banners, approval actions with countdown,
  and kill-switch re-arm. The header is draggable; the panel remembers its
  position, resizes to its content (120–520 px tall, 384 px wide), and is
  clamped back onto a display when monitors change. It stays usable while the
  main window is hidden in the tray. Toggle it from the titlebar panel button,
  the tray menu (**Yüzen panel**), or General → **Yüzen panel (her zaman
  üstte)**; closing the panel hides it and persists the off state, and it never
  appears during first-run onboarding.
- **API key saving:** the provider vault can be written from onboarding (the
  key field's save button, or simply pressing **İleri** with a typed key, which
  saves it before advancing and keeps the success notice on the next step) and
  from the Provider tab. Keys are stored only in the DPAPI-encrypted `vault.bin`
  next to the config, never in `config.json` or exports, and are cleared from
  the input as soon as the save succeeds.
- **Integrations tab:** live bridge status (HATA / ÇALIŞIYOR / BAŞLATILIYOR /
  KAPALI), fixed loopback bind and endpoint URLs, token storage state
  (encrypted vault or session-only), and explicit **Token'ı göster / Kopyala /
  Token'ı yenile** actions. A revealed token stays in renderer memory only and
  is cleared when the tab changes, the drawer closes or the bridge is disabled;
  rotation asks for confirmation and immediately invalidates the old token.
- **IPC:** narrow preload API over named channels; main-process handlers check
  the sender role. Config writes, API-key changes, import/export, integrations
  and main-window controls accept only the main window; shared runtime actions
  (state, run/cancel, voice, approvals, helper re-arm) also accept the floating
  panel; panel-only channels (ready, restore-bounds, resize) require the panel
  window itself.

## Policy and safety

Run admission is decided locally in `src/desktop/policy.ts`, before any model
call:

- With `privacy.localOnly` enabled, every non-loopback provider is blocked with
  code `local_only` and frame egress is denied regardless of consent; loopback
  profiles such as Ollama (`127.0.0.1:11434`) still work.
- Cloud providers require `privacy.providerConsent[id] === true`; `opencode-zen`
  and `deepseek` presets also require an API key.
- A profile counts as local only when `local === true` **and** its URL host is
  loopback (`localhost`, `127.0.0.1`, `::1`, `*.localhost`). A local profile
  pointed at a remote host is treated as cloud.
- With `network.allowlistOnly` enabled, the endpoint host must match an
  allowlisted host exactly or as a subdomain.
- Explicit capability probes and every `providers.fallback` candidate go through
  the same gate (`getProviderBlockers`) before any request is made.
- Input modes (`background`, `drive`, `live`) require a running helper that is
  armed; after a kill-switch trip the helper stays disarmed until re-armed.
- Frames may only be sent to a provider when the profile's
  `consentToSendFrames` is true and, for cloud providers, both
  `privacy.shareFramesWithCloud` and provider consent are true.
- Frames are captured on demand at most once per planner turn, JPEG-encoded by
  the helper (`capture_image`, bounded by `capture.maxWidth`/`maxHeight`/
  `jpegQuality`), and attached as OpenAI-style `image_url` content parts. They
  are sent only when the active profile is vision-capable and frame egress is
  allowed by `consentToSendFrames` (plus `shareFramesWithCloud` and provider
  consent for cloud); if any eligible fallback is text-only or lacks frame
  consent, no image is captured or attached. Text-only providers always receive
  plain text. Live preview frames stay in RAM only.
- API keys are stored in an encrypted vault at `<config dir>/vault.bin` using
  Electron `safeStorage` async API (Windows DPAPI), written atomically with
  `0o600` permissions and an envelope (`format: "skyfall-vault"`, `alg:
  "safeStorage"`). If OS encryption is unavailable or the vault cannot be
  read/written, the failure is surfaced and the host fails closed; there is no
  plaintext fallback. Without a vault, keys stay in memory for the session.
  Keys are never returned in state, events, config exports or logs. Typed text
  and `set_value`/`clipboard_write` payloads are redacted in records, events,
  approval prompts and logs.
- Every action passes `SafetyGate` with per-action rules (`allow`/`ask`/`deny`);
  protected system shortcuts are always forced to `ask`, `window` close always
  asks, and `launch_app`, `open` and `clipboard_read` default to `ask`.
  `state.secureField` blocks `type`/`press`/`hotkey`/`set_value` and clipboard
  actions, and the host also queries the native `probe_secure_field` command
  right before text/key input, failing closed in input modes if the probe is
  unavailable. The helper independently refuses UI Automation `set_value` on
  password controls (`IsPassword`).
- After a kill-switch event the active run is aborted, pending approvals are
  cancelled, and the UI shows the disarmed state.
- Telemetry is hard-locked off in config (`privacy.telemetry === false`).

## Native helper

`native/Skyfall.Helper` is a .NET 10 console helper that speaks JSON lines over
stdio and requires a bearer token in `SKYFALL_HELPER_TOKEN`. Child process
environment variables are restricted to an allowlist.

- **Capture:** DXGI Desktop Duplication (`Vortice.Direct3D11` / `Vortice.DXGI`
  3.6.2) with GDI `BitBlt`/`StretchBlt` fallback (`--no-dxgi` forces GDI for
  testing). Capture/bench supports scaling to a target size with bilinear
  filtering.
- **Input:** `SendInput` mouse/keyboard/Unicode; `dry-run` never injects input;
  `no-hook` disables the Esc×2 keyboard kill switch for smoke/tests.
- **Control commands:** `ping`, `arm`, `status`, `input`, `capture`,
  `bench_capture`, `capture_image`, `focus_window`, `window_control`,
  `list_windows`, `launch_app`, `open_target`, `clipboard_read`,
  `clipboard_write`, `uia_invoke`, `uia_set_value`, `probe_secure_field`,
  `uia_targets`.
- **Input actions:** `move`, `click`, `double_click`, `right_click`,
  `middle_click`, `drag` (left button from/to points, kill-checked, button
  released in `finally`), `scroll` (optional at point), `type` (Unicode),
  `press`, `hotkey`. `dry-run` never injects input; live input requires armed.
- **Clipboard / windows / shell:** `clipboard_read`/`clipboard_write` use
  `CF_UNICODETEXT` with bounded global-memory reads (≤200k chars) and 6 retries;
  `list_windows` returns up to 60 visible titled windows with hex handles and
  the active title; `window_control` supports minimize/maximize/restore/close/
  focus; `open_target`/`launch_app` use `ShellExecute`. All mutating commands
  refuse to run while the kill switch is active and are no-ops in dry-run.
- **UI Automation actions:** `uia_invoke` toggles/selects/invokes the control
  at a normalized point (walking up ≤8 ancestors); `uia_set_value` writes a
  non-read-only, non-password `ValuePattern`. Both run off the capture loop.
- **`capture_image`:** captures a fresh frame at a clamped scale and returns a
  base64 JPEG (`mimeType`, `width`, `height`, `backend`, `fresh`) for
  consented vision planner turns.
- **Secure-field probe:** read-only check of the focused control — Win32
  `Edit`/`RichEdit` via `ES_PASSWORD`, otherwise UI Automation `IsPassword`
  with a bounded timeout that fails secure.
- **Target scan (`uia_targets`):** read-only UI Automation walk returning
  actionable controls as `{label, role, x, y, width, height}` in normalized
  0–1000 space, plus the active window title, truncation flag and elapsed ms.
  Only names, roles and geometry are read; typed text is never returned. Runs
  off the capture loop (bounded by `maxTargets`, `maxNodes`, `timeoutMs`) and
  skips offscreen, disabled, unlabeled and tiny elements.
- **Kill switch:** global low-level keyboard hook; double Esc emits
  `kill_switch` and disarms until `arm`.
- **Measured capture throughput:** `bench-capture.ts` at 0.5 scale recorded
  59.55 FPS average (960×540 from 1920×1080, DXGI backend).
- **Measured live perception:** `PerceptionWorker` against the real helper at
  a 60 FPS target with a 320×180 preview (preview scale ≈0.1667 for 1920×1080)
  and a UIA scan every 500 ms sustained ~58 FPS over 3 s: ~9–10 ms average
  frame round-trip, ~12 ms p95, 8-frame ring full, only the one-time resolution
  probe outside the frame budget. Scale switches reuse the last DXGI frame
  from the staging texture instead of waiting on the compositor.

Helper flags: `--dry-run`, `--no-hook`, `--no-dxgi`, `--kill-window-ms <ms>`.

## Layout

```text
src/
  protocol/actions.ts          Action DSL + streaming line parser
  core/safety.ts               Local safety policy and risk gate
  core/world.ts                World state + Set-of-Mark target resolution
  core/state.ts                State tracker and target tracker
  core/session.ts              Observe -> decide -> act -> verify loop
  core/executor.ts             Executor interface (dry-run native execution)
  capture/ring-buffer.ts       In-memory frame ring buffer
  perception/worker.ts         Live capture loop, change tracking and target scans
  config/schema.ts             Typed settings schema, defaults, validation, export sanitization
  config/store.ts              Atomic JSON load/save with legacy/default coercion
  config/vault.ts              Encrypted per-provider API key vault (DPAPI)
  providers/                   OpenAI-compatible adapter, OpenCode discovery/CLI, gateway + auto transport, capability probe, fallback, prompt
  native/helper-client.ts      Stdio JSON-lines helper client
  native/executor.ts           Native action executor over the helper
  native/bench-capture.ts      Capture benchmark CLI
  voice/                       Local SAPI TTS + Windows System.Speech STT bridges
  integrations/server.ts       Loopback HTTP bridge, bearer auth, route gating
  integrations/mcp.ts          Stateless MCP JSON-RPC handler (3 tools)
  integrations/cli-client.ts   Local CLI parser/runner (status/run/cancel)
  cli.ts                       CLI entry point (npm run cli)
  desktop/main.ts              Electron main process, protocol, IPC, smoke test
  desktop/preload.cts          Context-isolated preload bridge
  desktop/bridge.ts            IPC channel names and shared state types
  desktop/policy.ts            Consent/key/allowlist/helper/frame policy gate
  desktop/host.ts              Electron-independent AgentHost runtime
  desktop/shell-prefs.ts       Pure tray/close/startup/login-item decisions
  desktop/assets/              Tray icon (SVG source + 16/32 px PNGs)
  desktop/renderer/            Single-page console + 12-tab settings UI + floating panel
  desktop/renderer/config-ux.ts  Pure config level and search rules
  evals/                       Scripted eval harness and CLI
native/Skyfall.Helper/         C# native helper (DXGI/GDI capture, input, hook)
scripts/copy-assets.mjs        Copies renderer assets into dist/
scripts/smoke-electron.mjs     Hidden Electron smoke harness
test/                          Node test runner tests (222)
NOTICE.md                      Third-party attribution (Freefall, MIT)
```

## Action protocol

Planners stream one action per line. JSON lines are preferred; a matching text
DSL is accepted for instant/local commands.

```json
{"action":"look"}
{"action":"click","id":"e3"}
{"action":"click","x":500,"y":300}
{"action":"middle_click","id":"e3"}
{"action":"drag","from":{"id":"e3"},"to":{"id":"e7"},"durationMs":300}
{"action":"scroll","direction":"down","amount":3}
{"action":"type","text":"hello"}
{"action":"press","key":"enter"}
{"action":"hotkey","keys":["ctrl","s"]}
{"action":"window","op":"maximize","title":"Notepad"}
{"action":"list_windows"}
{"action":"open","target":"https://example.com"}
{"action":"clipboard_read"}
{"action":"clipboard_write","text":"hello"}
{"action":"invoke","id":"e5"}
{"action":"set_value","id":"e6","text":"Ali"}
{"action":"done","message":"Finished"}
```

Text DSL examples: `click #e3`, `click 500,300`, `middle_click #e3`,
`drag #e3 #e7 300`, `scroll down 3`, `type "hello"`, `press enter`,
`window maximize Notepad`, `open https://example.com`, `clipboard_read`,
`clipboard_write hello`, `invoke #e5`, `set_value #e6 Ali`, `done Finished`.

- Coordinates are normalized 0–1000 on the selected display.
- Actions execute only after a complete line is validated, and only after
  passing `SafetyGate`.
- `state.secureField` blocks `type`/`press`/`hotkey`/`set_value` and clipboard
  actions.
- Target IDs are resolved against the latest `WorldState`; missing or stale IDs
  fail instead of clicking blindly. Click, drag, invoke and set_value revalidate
  their target refs against one fresh frame per action before executing.
- When a provider stream ends without `done`, the session keeps going: it
  fetches a fresh world, appends redacted action records, outcomes and
  observation feedback (`clipboard_read`, `list_windows`, `open`, `window`,
  `invoke`, `set_value`) to `recentActivity`, and calls the planner again up to
  `agent.maxTurns` (default 12) or `agent.maxStepsPerTask` (default 80). An
  empty response ends as `incomplete`; an explicit `look` re-prompts with a
  fresh world immediately.
- `clipboard_read` content and observation feedback are treated as untrusted
  data in the prompt; action records/events keep only short safe summaries
  such as `[clipboard:19 chars]`.

## Provider

`OpenAICompatibleProvider` streams OpenAI-compatible chat completions over SSE.
Set `baseUrl` to an API root that includes the version segment, for example
`https://opencode.ai/zen/v1`, `https://api.deepseek.com/v1`, or a local
OpenAI-compatible endpoint such as `http://127.0.0.1:11434/v1`.

The provider layer is model-agnostic: any OpenCode/OpenChamber-compatible
image/text model can be used as the async planner, while the local pipeline is
designed to handle capture and reflex decisions at 45–60 FPS. Session API keys
are passed at runtime and never written into config exports or logs.

### OpenCode catalog, guided selection and transports

- **Discovery (`src/providers/discovery.ts`):** `discoverProviders` runs the
  local OpenCode CLI read-only (`opencode api GET /api/provider` and
  `GET /api/model`; `--data` is only used for gateway POSTs), via
  `runOpenCodeCli` (`src/providers/opencode-cli.ts`, bounded stdout/stderr,
  timeout and abort support, argv/streams never logged). The binary is resolved
  from `SKYFALL_OPENCODE_BIN` / `OPENCODE_BIN`, then standard Windows install
  locations and Unix paths. Only enabled chat providers are listed, **including
  providers with zero image models**; every chat model is kept and sorted with
  vision-capable models first, `vision` records declared image input, and `free`
  is set only when every declared cost tier is a numeric zero. Loopback
  providers are probed with `GET {baseUrl}/models` to flag offline local servers
  (`online: false`). Failures return an empty catalog with a readable Turkish
  error instead of throwing; `refreshCatalog` keeps the last known providers on
  error and dedupes concurrent refreshes.
- **Auto-included profiles:** a successful refresh adds a profile for every
  discovered provider (never overwriting existing/custom profiles or keys),
  appends the new remote host to `network.allowedHosts`, and maps OpenCode's
  `opencode` provider onto the built-in `opencode-zen` profile. New discovered
  profiles get `direct` transport when local, `gateway` for gateway-only
  providers and `anthropic`/`google`/`cloudflare-workers-ai`, and `auto`
  otherwise.
- **Model selection:** `selectProvider` activates the provider and stores its
  first catalog model, preferring vision-capable models when present;
  `selectModel` accepts any chat model from that provider's catalog (or a manual
  model id) and sets `profile.vision` from catalog/fetched metadata. A missing
  model id is the only model blocker (`missing_model`). `buildState`, `run()`
  admission, capability probes and fallback candidates all apply the same
  blockers, and frame egress still requires the profile's `vision` flag plus
  full frame consent. Catalog refresh and live model fetches reconcile a stale
  `vision` flag when the selected model id matches catalog metadata; custom
  profiles are never overwritten. Catalog-absent custom profiles remain usable
  as a manual escape hatch and are clearly flagged in the UI.
- **Transports (`src/providers/gateway.ts`):** `direct` uses
  `OpenAICompatibleProvider` over HTTP. `gateway` routes through the local
  OpenCode CLI's own credentials (no Skyfall key required): text-only turns try
  `POST /api/experimental/generate/text` first and fall back to a private,
  deny-all-permissions session before using `POST /session/:id/prompt`;
  vision turns always use that private session with validated base64 JPEG/PNG/
  WebP attachments (≤20 MB each) and poll messages until the assistant turn
  finishes. Request bodies above 8,000 characters (such as frame attachments)
  are sent over loopback HTTP to the registered OpenCode service using the
  local service password from `service.json`; they never appear on the CLI
  command line. Sessions are deleted in `finally` even on error or abort;
  401/403 are surfaced without fallback. The host passes `agent.stepTimeoutMs`
  (default 90 s) as the gateway turn budget. `auto` tries `direct` first and
  falls back to the gateway only when no chunk was streamed and the error is
  not an abort, 401 or 403. Built-in/discovered `auto` profiles with no Skyfall
  API key start directly on the keyless gateway instead of sending an
  unauthenticated direct request; local loopback and custom profiles stay
  direct-first. The effective gateway provider id maps `opencode-zen` to
  `opencode`.

### Capability probe

`probeProviderCapabilities` (`src/providers/capabilities.ts`) runs only when the
user clicks **Bağlantıyı test et** in the Providers tab (`skyfall:test-provider`
IPC) and is cached per profile in `HostState.providers[].capability`:

- The profile must first pass the same policy gate as a run (`local_only`,
  consent, API key, host allowlist); blocked profiles are reported as blocked
  with zero network requests.
- It sends only a fixed text prompt (`Reply with the single word: OK`) through
  the real streaming adapter, an optional `GET /models` check, and one
  non-streaming request containing a synthetic 1×1 PNG. The task, screen frames,
  target labels and typed text are never sent.
- The result classifies reachability, authentication, text streaming, vision
  support (`true` / `false` / unknown), model listing and latency. Only an
  explicit image/vision/content-type rejection marks vision as unsupported;
  transient errors stay unknown. HTTP 401/403 marks authentication failed and
  skips the remaining probes.
- Total time is bounded (`timeoutMs`, default 8 s); errors are truncated and any
  API key echoed by the provider is replaced with `[redacted]` before being
  stored, emitted or rendered.
- Results are invalidated when the profile, its API key or the provider list
  changes; concurrent tests for the same profile share one in-flight probe.

### Automatic fallback

`providers.fallback` is an ordered list of profile ids (default empty, max 8).
When the active provider throws before yielding any text chunk (network error,
HTTP error, timeout or construction error), `FallbackPlannerProvider`
(`src/providers/fallback.ts`) tries the next candidate in order:

- Candidates are filtered at admission time through `getProviderBlockers`, so
  local-only mode, missing consent, missing API key or host-allowlist violations
  skip a candidate instead of contacting it. Duplicates and the primary id are
  ignored.
- Fallback factories are lazy; the healthy primary path creates no extra
  providers (and with an empty list the host uses the plain provider unchanged).
- A `provider_fallback` agent event (`from`, `to`, `model`, `reason`) is emitted
  and shown in the activity timeline. Once any chunk has streamed to the
  session, a later error is surfaced as a failed run rather than replaying the
  turn on another model, because earlier action lines may already have executed.

## Privacy defaults

- Zero telemetry; crash reports off; both hard-locked in the schema.
- Config and local data live under `%LOCALAPPDATA%\Skyfall` (`config.json`,
  encrypted `vault.bin` today).
- Local-only mode (`privacy.localOnly`) blocks all cloud providers and frame
  egress; loopback profiles still work.
- Frames stay in a memory ring buffer; persistent frame storage is opt-in and
  off by default.
- Typed text is not logged; only length/kind.
- Network allowlist and per-provider consent are enforced before any provider
  call; integrations and localhost API expose are disabled by default.

## Live perception

`PerceptionWorker` (`src/perception/worker.ts`) is started by `AgentHost` for the
duration of each run when an armed native helper is available, and stopped on
finish, cancel or kill switch:

- Probes the source once (5% scale) to derive a preview scale for a fixed
  long side (`previewLongSide`, default 320 px) clamped to 0.05–0.5, so 1080p,
  1440p and 4K displays all stay near 60 FPS.
- Captures preview frames on a paced clock (`capture.targetFps`) into a bounded
  in-memory ring (`capture.ringBufferFrames`); frames are hashed and diffed
  locally (`capture.diffThreshold`) and never leave RAM.
- Runs read-only `uia_targets` scans asynchronously at `vision.analyzeHz` when
  Set-of-Mark is enabled, serialized with a single in-flight guard; labels,
  roles and rects are sanitized and capped by `vision.somMaxTargets`, and target
  ids stay stable across scans via `TargetTracker`.
- Builds `WorldState` snapshots (frame hash, timestamp, display version,
  targets, active window) for the session. `getWorld({fresh:true})` waits for
  the first frame and for a scan no older than `staleScanMs`, both bounded, so a
  slow or failing scan never blocks the agent loop.
- Surfaces live stats through `HostState.perception` (`skyfall:state`) into the
  renderer rail: running state, achieved FPS, frame latency, ring usage,
  targets/scans, frame-budget overruns and capture/scan errors.

## Local voice pipeline

Voice stays on the machine end to end; microphone audio and transcripts never
leave it (`privacy.shareAudioWithCloud` is off and not bypassed).

- **Speech output (`src/voice/tts.ts`, `tts-bridge.ps1`):** `system` and
  `local` both map to Windows SAPI through a warm headless PowerShell 5.1 child
  (spawned lazily on first speech, minimal environment allowlist). Requests are
  serialized; `stop()` interrupts speech immediately, timeouts kill the child,
  and failures surface typed codes (`tts_unavailable`, `tts_timeout`,
  `tts_stopped`, `tts_disposed`). The host speaks `say` actions and the final
  `done` message automatically when `voice.enabled` and `voice.tts !== "off"`.
- **Speech input (`src/voice/stt.ts`, `stt-bridge.ps1`):** `local_whisper`
  currently maps to the built-in Windows `System.Speech` recognizer (no audio
  leaves the process); `provider` is explicitly unavailable
  (`stt_backend_unavailable`) instead of silently uploading audio; `off`
  disables input. Recognition runs over a warm stdio bridge with start/total
  timeouts, a hard `stop()` path and sanitized results.
- **Push-to-talk and wake word:** the **Sesli komut** button in the composer or
  the configurable global shortcut (`voice.hotkey`, default
  `Ctrl+Shift+Space`) toggles listening. With `voice.pushToTalk: false`, the
  transcript must start with `voice.wakeWord` (Turkish diacritics/case folded,
  word-boundary checked); the wake word is stripped and ambient speech is
  dropped without being logged.
- **Agent flow:** an accepted transcript is emitted as a `voice` event and
  submitted through the normal `AgentHost.run` path, so policy, reflex, safety
  approvals, fresh-target revalidation and redaction all apply unchanged. The
  kill switch and Cancel stop speech; the kill switch also stops listening.
  Transcripts and spoken text never appear in `HostState` or logs.
- **Voice tab:** read-only **CANLI DURUM** group (listening, STT/TTS backend and
  availability, shortcut registration state/errors, last error) above the input
  and output settings.

## Local reflex fast path

`src/reflex/reflex.ts` parses a direct imperative (Turkish or English, diacritic-
and case-insensitive) and returns a deterministic action plan before any planner
call. It handles clicks (single/double/right click on a named target, with
quoted/possessive Turkish suffixes and optional role nouns such as `butonuna`),
`yaz: ...` / `type ...` literal typing, scrolling, hotkeys, single key presses,
window focus and app launch. Targets are matched against the current world:
UIA wins over an OCR line covering the same region, ambiguous or missing labels
fall back to the planner, and multi-step phrasing is never claimed.

Every reflex action still runs through the normal session pipeline: safety gate,
approvals (e.g. `launch_app`), fresh-frame revalidation before clicks, secure
field blocking, payload redaction in records/events, and the native executor.
The settings Agent tab exposes **Yerel refleks hızlı yolu**
(`agent.reflexEnabled`, default on). The eval harness runs 22 reflex cases
through the full session without any provider call and requires p95 under 50 ms,
plus fallback checks for unknown/multi-step tasks.

## Local MCP/CLI bridge

Both integration routes are disabled by default and share one loopback-only
HTTP listener (`src/integrations/server.ts`):

- Binds only `127.0.0.1` (configurable port, default `43110`), refuses any
  `Host` header other than `127.0.0.1:<port>` and any request carrying an
  `Origin` header (DNS-rebinding and browser cross-origin defense), and rejects
  request bodies over 64 KB.
- Every request requires the integration bearer token. The token is 32 random
  bytes (43-character base64url), compared in constant time via SHA-256 digests;
  it is never placed in config, `HostState`, events, logs or exports. On first
  enable it is generated and stored in the encrypted vault under the reserved
  key `__skyfall_integration_token__`; if no vault is available it stays
  session-only and the UI says so. `skyfall:get-integration-token` and
  `skyfall:rotate-integration-token` are explicit, sender-checked IPC calls;
  rotation immediately invalidates the previous token.
- **MCP (`integrations.mcp.enabled`, off):** `POST /mcp` implements a stateless
  JSON-RPC 2.0 subset for the MCP Streamable HTTP transport: `initialize`
  (negotiates `2025-06-18`, `2025-03-26` or `2024-11-05`, defaulting to
  `2025-06-18`), notifications (HTTP 202), `ping`, `tools/list` and
  `tools/call`. Exactly three tools exist: `skyfall_status`, `skyfall_run`
  and `skyfall_cancel`. Approvals are deliberately not exposed remotely and
  still happen only in the desktop window.
- **CLI (`integrations.cli.enabled`, off):** `GET /v1/status`, `POST /v1/run`
  (`{ "task": "..." }`) and `POST /v1/cancel` (`{}`).
- Every run must pass the same `AgentHost.run` policy/safety gate as the UI:
  consent, API key, host allowlist, `local_only` and running/armed helper checks
  for input modes all apply. Disabled routes return `404 integration_disabled`
  after auth; request-shape errors return 400/415/413; all responses are
  `cache-control: no-store`.

The CLI client lives in `src/integrations/cli-client.ts` (entry `src/cli.ts`,
`npm run cli -- <args>`):

```powershell
$env:SKYFALL_TOKEN = "<token from Settings → Integrations>"
npm run cli -- status
npm run cli -- run "Notepad'i aç" --wait 30
npm run cli -- cancel --json
```

`SKYFALL_URL` or `--url` must be a loopback HTTP origin (no credentials, path,
query or hash); other loopback spellings are normalized to `127.0.0.1` because
the bridge only accepts that literal `Host`. The token stays in the
`Authorization` header and is never printed. `--wait` polls status until the
agent is idle or the timeout (1–3600 s) expires.

## Onboarding

Fresh configs ship with `general.onboardingComplete: false`, which opens the
five-step onboarding overlay described under Desktop shell. Finishing or
skipping sets the flag to `true` and saves it atomically; the General tab can
replay the wizard or reset the flag. `general.onboardingComplete` must be a
boolean, local bridges remain off by default after onboarding, and the smoke
test exercises the overlay before capturing the main window.

## Not yet implemented (next milestones)

- Local Whisper model backend for STT (current local option is Windows
  System.Speech), provider STT and per-app profiles.
- Code signing, CI egress tests and additional usability polish.

## Attribution

Freefall (`walidboulanouar/freefall`, MIT) is the primary open-source reference
for command streaming, fast decision-model separation and safety-gate design.
See `NOTICE.md`.
