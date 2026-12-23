# Skyfall

Local-first, model-agnostic voice and screen desktop agent for Windows.

> Status: **P1 in progress.** Everything from P0 is implemented and verified,
> plus the encrypted DPAPI credential vault (`vault.bin`), local-only mode and
> live secure-field probing before text/key input. The Electron shell (floating
> console plus a 12-tab settings drawer), `AgentHost` runtime, policy/safety
> gate, OpenAI-compatible provider adapter, core protocol/state/session loop and
> the native Windows helper (DXGI/GDI capture, SendInput, Esc×2 kill switch) are
> covered by 80 passing tests; the Electron smoke test passes and DXGI capture
> sustains ~60 FPS at 960×540.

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
| `npm test` | Runs all Node tests (80 tests) |
| `npm run smoke` | Boots hidden Electron with an isolated temp config in dry-run mode and prints `SKYFALL_SMOKE_OK`/`SKYFALL_SMOKE_FAIL` |
| `npm start` | Builds and launches the Electron app |
| `node src/native/bench-capture.ts 0.5 120` | Benchmarks capture at 0.5 scale (960×540 from 1920×1080) |

`npm run smoke` sets `SKYFALL_SMOKE_SCREENSHOT=<dir>` to save PNGs of the main
window and every settings tab. Smoke uses the helper with `dryRun` and `noHook`
enabled and a fresh temp config path, so it never injects input or touches the
user's `%LOCALAPPDATA%\Skyfall\config.json`.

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
  Entering a non-dry mode asks for confirmation first.
- **Settings drawer:** 12 tabs — General, Providers & Model, Capture, Vision &
  Targets, Voice, Agent Behavior, Safety & Approval, Privacy & Data, Network &
  Proxy, Integrations, Performance, Developer. Changes are validated and saved
  immediately; unsafe changes (e.g. enabling telemetry) are rejected.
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
  `bench_capture`, `focus_window`, `launch_app`, `probe_secure_field`.
- **Secure-field probe:** read-only check of the focused control — Win32
  `Edit`/`RichEdit` via `ES_PASSWORD`, otherwise UI Automation `IsPassword`
  with a bounded timeout that fails secure.
- **Kill switch:** global low-level keyboard hook; double Esc emits
  `kill_switch` and disarms until `arm`.
- **Measured capture throughput:** `bench-capture.ts 0.5 120` recorded
  59.55 FPS average, 13.26 ms average and 16.11 ms p95 for 960×540 frames from
  a 1920×1080 source (60 FPS target, DXGI backend). This is a raw capture
  benchmark, not yet the full perception pipeline.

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
  config/schema.ts             Typed settings schema, defaults, validation
  config/store.ts              Atomic JSON config load/save (user profile dir)
  config/vault.ts              Encrypted per-provider API key vault (DPAPI)
  providers/                   OpenAI-compatible streaming adapter + prompt
  native/helper-client.ts      Stdio JSON-lines helper client
  native/executor.ts           Native action executor over the helper
  native/bench-capture.ts      Capture benchmark CLI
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
test/                          Node test runner tests (80)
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

## Not yet implemented (next milestones)

- Live perception worker wiring capture, OCR/SoM and voice into the session loop
  at 45–60 FPS.
- Provider capability tests and automatic fallback, MCP/CLI with bearer auth and
  localhost binding, onboarding, installer/signing and CI egress tests.

## Attribution

Freefall (`walidboulanouar/freefall`, MIT) is the primary open-source reference
for command streaming, fast decision-model separation and safety-gate design.
See `NOTICE.md`.
