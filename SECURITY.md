# Security Policy

Skyfall controls real Windows mouse, keyboard, window, and system interfaces, so security is enforced locally at every boundary.

## Core Security Guarantees
- **Renderer isolation:** `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`, locked CSP (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; frame-ancestors 'none'`), `referrer-policy: no-referrer`, and denied webviews/popups/extra permissions globally via `web-contents-created`.
- **DPAPI credential vault:** API keys are stored encrypted with Windows DPAPI (`safeStorage`) inside `%LOCALAPPDATA%\Skyfall\vault.bin` with `fsync` atomic writes and rolling `.bak` backup — never in `config.json`, exports, logs, or prompts.
- **No telemetry / no accounts:** No backend server, no account credentials, no crash-report uploads (`telemetry: false`, `crashReports: false` hard-locked in schema validation).
- **Local SafetyGate & Prompt-Injection Defense:**
  - `blockSecureFields: true` hard-locked; password fields block typing, keys, hotkeys, clipboard, UIA value sets, shell, and file mutations.
  - Sensitive credential files (`vault.bin*`, `memory.bin*`, `.ssh/id_*`, `.aws/credentials`, `.gnupg`, `SAM`, `ntds.dit`) are hard-denied across file and shell tools even if the user generally allows them.
  - Catastrophic shell commands (`Format-Volume`, `Clear-Disk`, `bcdedit`, `vssadmin delete shadows`, encoded commands, download-and-execute chains `iex (irm ...)`) are hard-denied; high-risk system changes (`reg delete`, `Set-MpPreference`, `net user`, recursive deletes) always force approval.
  - Dangerous `open` URIs (`javascript:`, `vbscript:`, `data:`, `ms-msdt:`, `search-ms:`, UNC SMB `\\...` paths) are hard-denied.
- **Hardware Kill Switch:** `Esc ×2` immediately stops running actions, disarms the helper, and releases any held mouse buttons or keys.
- **Loopback-only integrations:** Optional MCP/CLI bridge is off by default, binds strictly to `127.0.0.1`, enforces `Host` and empty `Origin` checks, and validates a 256-bit bearer token in constant time.
- **Zero-data-loss transactional setup & safe uninstaller:**
  - `scripts/install-windows.ps1` stages into a sibling temp directory, strips debug/sensitive files, verifies payload hygiene, checks running processes, swaps atomically, and rolls back automatically on failure without touching user data.
  - The GitHub Releases setup executable (`Skyfall-Setup-<version>.exe`, `scripts/installer/SkyfallSetup.cs`) embeds an offline payload verified at package time; at install time it rejects path traversal, symlinks and sensitive files, requests UAC only for protected locations, stages into a sibling directory, swaps atomically with rollback and never touches `%LOCALAPPDATA%\Skyfall` or `%APPDATA%\skyfall`.
  - `scripts/uninstall-windows.ps1` and `src/desktop/uninstall.ts` enforce path depth, exact `Skyfall` / `Skyfall.lnk` basename, `.git` checkout refusal, and symlink/ReparsePoint rejection.

## Supported Versions
Only the latest commit on `main` is actively maintained.

## Reporting a Vulnerability
Please report security issues privately through GitHub's **Private Vulnerability Reporting** (Security tab → *Report a vulnerability*) instead of opening a public issue. Include reproduction steps, Windows version, and impact. Do not include real API keys or personal data in reports.
