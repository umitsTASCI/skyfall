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
> console plus a 12-tab settings drawer), `AgentHost` runtime, policy/safety
> gate, OpenAI-compatible provider adapter, core protocol/state/session loop and
> the native Windows helper (DXGI/GDI capture, SendInput, Esc×2 kill switch) are
> covered by 152 passing tests; the Electron smoke test passes. The eval harness
> covers 40 tile clicks, 22 reflex commands (each verified provider-free with
> p95 well under 50 ms), multi-step fallback cases and 4 safety scenarios. Live perception
> measured ~58 FPS (9–10 ms avg frame, ~12 ms p95) at 320×180 preview from a
> 1920×1080 source while scanning UIA targets every 500 ms.

## Requirements

- Windows 10/11 x64 for the desktop shell and native helper
- Node.js 22.13+ (verified with Node 26.1.0)
- .NET SDK 10 to build the native helper (verified with 10.0.201)
- Electron 45.8.2 is installed as a dev dependency by `npm install`

## Quick start

```powershell
cd C:\Users\hp\projects\skyfall
npm install
npm run build:helper
npm run build
npm test
npm run smoke
npm start
```

`npm start` opens the Skyfall window in **Dry run** mode. Cloud providers stay
blocked until their per-provider consent is enabled, an allowlisted endpoint is
configured, and an API key is entered for that provider. When Windows DPAPI is
available the key is stored in the encrypted vault (`vault.bin`); otherwise it
stays in memory for the session and the UI says so.

## Commands

| Command | What it does |
| --- | --- |
| `npm run build:helper` | Builds `native/Skyfall.Helper` (Release, .NET 10, x64) |
| `npm run build` | Type-checks and compiles `src/` to `dist/`, copies renderer assets |
| `npm run typecheck` | Type-checks without emitting |
| `npm test` | Runs all Node tests (152 tests) |
| `npm run cli -- status` | Runs the local CLI client against the bridge (`SKYFALL_TOKEN` required) |
| `npm run smoke` | Boots hidden Electron with an isolated temp config in dry-run mode and prints `SKYFALL_SMOKE_OK`/`SKYFALL_SMOKE_FAIL` |
| `npm start` | Builds and launches the Electron app |
| `node src/native/bench-capture.ts 0.5 120` | Benchmarks capture at 0.5 scale (960×540 from 1920×1080) |

`npm run smoke` sets `SKYFALL_SMOKE_SCREENSHOT=<dir>` to save PNGs of the main
window, the onboarding wizard steps and every settings tab. Smoke uses the
helper with `dryRun` and `noHook` enabled and a fresh temp config path, so it
never injects input or touches the user's `%LOCALAPPDATA%\Skyfall\config.json`.
It also verifies the fresh-config onboarding overlay, walks all five wizard
steps, skips the wizard and requires `general.onboardingComplete === true`.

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
- **Settings drawer:** 12 tabs — General, Providers & Model, Capture, Vision &
  Targets, Voice, Agent Behavior, Safety & Approval, Privacy & Data, Network &
  Proxy, Integrations, Performance, Developer. Changes are validated and saved
  immediately; unsafe changes (e.g. enabling telemetry) are rejected. Sections
  keep their natural height and scroll inside the drawer instead of clipping.
  The Providers tab shows each profile's last capability result, an explicit
  **Bağlantıyı test et** action with detailed rows (reachability, auth, text
  stream, vision, model listing, latency), and an ordered fallback list.
- **Onboarding wizard:** fresh configs (`general.onboardingComplete === false`)
  show a five-step overlay: welcome/data-flow summary, privacy toggles
  (local-only mode), active provider selection plus per-provider cloud consent
  and API-key entry, safety summary (kill switch, blocked password fields,
  active mode), and integrations (off by default). **İleri / Geri / Kurulumu
  tamamla** and **Atla** persist `general.onboardingComplete: true`; General tab
  has a matching toggle and **Sihirbazı aç** button to replay it.
- **Integrations tab:** live bridge status (HATA / ÇALIŞIYOR / BAŞLATILIYOR /
  KAPALI), fixed loopback bind and endpoint URLs, token storage state
  (encrypted vault or session-only), and explicit **Token'ı göster / Kopyala /
  Token'ı yenile** actions. A revealed token stays in renderer memory only and
  is cleared when the tab changes, the drawer closes or the bridge is disabled;
  rotation asks for confirmation and immediately invalidates the old token.
- **IPC:** narrow preload API over named channels; main-process handlers verify
  `event.sender === mainWindow.webContents`.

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
- API keys are stored in an encrypted vault at `<config dir>/vault.bin` using
  Electron `safeStorage` async API (Windows DPAPI), written atomically with
  `0o600` permissions and an envelope (`format: "skyfall-vault"`, `alg:
  "safeStorage"`). If OS encryption is unavailable or the vault cannot be
  read/written, the failure is surfaced and the host fails closed; there is no
  plaintext fallback. Without a vault, keys stay in memory for the session.
  Keys are never returned in state, events, config exports or logs. Typed text
  is redacted in logs and in approval prompts.
- Every action passes `SafetyGate` with per-action rules (`allow`/`ask`/`deny`);
  protected system shortcuts are always forced to `ask`. `state.secureField`
  blocks `type`/`press`/`hotkey`, and the host also queries the native
  `probe_secure_field` command right before text/key input, failing closed in
  input modes if the probe is unavailable.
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
  `bench_capture`, `focus_window`, `launch_app`, `probe_secure_field`,
  `uia_targets`.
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
  config/schema.ts             Typed settings schema, defaults, validation
  config/store.ts              Atomic JSON config load/save (user profile dir)
  config/vault.ts              Encrypted per-provider API key vault (DPAPI)
  providers/                   OpenAI-compatible adapter, capability probe, fallback, prompt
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
  desktop/renderer/            Single-page console + 12-tab settings UI
  evals/                       Scripted eval harness and CLI
native/Skyfall.Helper/         C# native helper (DXGI/GDI capture, input, hook)
scripts/copy-assets.mjs        Copies renderer assets into dist/
scripts/smoke-electron.mjs     Hidden Electron smoke harness
test/                          Node test runner tests (152)
NOTICE.md                      Third-party attribution (Freefall, MIT)
```

## Action protocol

Planners stream one action per line. JSON lines are preferred; a matching text
DSL is accepted for instant/local commands.

```json
{"action":"look"}
{"action":"click","id":"e3"}
{"action":"click","x":500,"y":300}
{"action":"scroll","direction":"down","amount":3}
{"action":"type","text":"hello"}
{"action":"press","key":"enter"}
{"action":"done","message":"Finished"}
```

Text DSL examples: `click #e3`, `click 500,300`, `scroll down 3`,
`type "hello"`, `press enter`, `wait 100`, `done Finished`.

- Coordinates are normalized 0–1000 on the selected display.
- Actions execute only after a complete line is validated, and only after
  passing `SafetyGate`.
- `state.secureField` blocks `type`/`press`/`hotkey`.
- Target IDs are resolved against the latest `WorldState`; missing or stale IDs
  fail instead of clicking blindly.

## Provider

`OpenAICompatibleProvider` streams OpenAI-compatible chat completions over SSE.
Set `baseUrl` to an API root that includes the version segment, for example
`https://opencode.ai/zen/v1`, `https://api.deepseek.com/v1`, or a local
OpenAI-compatible endpoint such as `http://127.0.0.1:11434/v1`.

The provider layer is model-agnostic: any OpenCode/OpenChamber-compatible
image/text model can be used as the async planner, while the local pipeline is
designed to handle capture and reflex decisions at 45–60 FPS. Session API keys
are passed at runtime and never written into config exports or logs.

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
  System.Speech), provider STT, tray/start-on-login, per-app profiles and
  config UX levels (Basic/Advanced/Expert, search, import/export).
- Installer/signing, CI egress tests and additional usability polish.

## Attribution

Freefall (`walidboulanouar/freefall`, MIT) is the primary open-source reference
for command streaming, fast decision-model separation and safety-gate design.
See `NOTICE.md`.
