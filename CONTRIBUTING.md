# Contributing to Skyfall

Thank you for your interest in making Skyfall better! Whether you're fixing a bug on Linux X11, refining a Turkish translation, adding a new AI provider preset, or improving safety heuristics, contributions are welcome.

## Prerequisites

- **Node.js 22+** (tested with Node 24/26) and **npm**
- Platform-specific helper build tools (only needed if you edit or package that platform's helper):
  - **Windows:** [.NET 10 SDK](https://dotnet.microsoft.com/download) to build `helper/Skyfall.Helper/`
  - **macOS:** Xcode Command Line Tools (`swiftc`, `lipo`) to build `helper/macos/`
  - **Linux:** No compiler needed (`helper/posix/skyfall-helper.mjs` runs via Electron's built-in Node). Optional runtime packages: `xdotool`, `wmctrl`, `xinput`, `at-spi2-core`, `python3-pyatspi`, `imagemagick` or `scrot`, `speech-dispatcher` or `espeak-ng`.

## Local Development

```bash
git clone https://github.com/umitsTASCI/skyfall.git
cd skyfall
npm install

# Build main, preload, and renderer bundles into dist/
npm run build

# Build and launch Skyfall in development mode
npm start
```

### Useful Environment Overrides

| Variable | Purpose |
| --- | --- |
| `SKYFALL_DATA_DIR` | Use an isolated data folder instead of `%APPDATA%\Skyfall2` |
| `SKYFALL_PICTURES_DIR` | Override the destination for local `screenshot` commands |
| `SKYFALL_HELPER_PATH` | Point at a custom helper executable/script |
| `SKYFALL_TEST=1` | Skip tray, minimize-to-tray, startup registration, and updater pings |

## Verification Before Opening a PR

Please make sure all checks pass before submitting your pull request:

```bash
npm run typecheck   # TypeScript typecheck (tsc --noEmit)
npm test            # Unit tests (commands, safety gates, providers, updater, i18n)
npm run test:e2e    # Playwright Electron smoke test with a local mock AI server
```

> **Note on i18n:** `tests/shared.test.ts` strictly enforces that English (`en`) and Turkish (`tr`) dictionaries in `src/shared/i18n.ts` share identical keys and `{placeholder}` variables. When adding UI copy, update both languages.

## Safety & Privacy Principles

All contributions must preserve Skyfall's core promises:
1. **Zero telemetry** — no analytics, crash reporting, or background pings beyond the opt-in update check.
2. **Human in the loop** — never weaken password-field confirmation locks, Deny-by-default focus, or the double-`Esc` disarm mechanism.
3. **Secrets stay encrypted** — API keys must only pass through Electron `safeStorage` and never reach logs, histories, or renderer plaintext displays.
4. **No runtime npm bloat** — Skyfall ships with zero runtime npm dependencies.

## Submitting Changes

1. Fork the repository and create a descriptive branch (`feat/...`, `fix/...`, `docs/...`).
2. Keep commits focused and clear.
3. Include screenshots or a short GIF if your change modifies the UI.
4. Open a pull request against `main` using the PR template.

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
