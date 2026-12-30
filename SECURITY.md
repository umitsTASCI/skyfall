# Security Policy

Security and user consent are foundational to Skyfall. Because a computer-use agent can observe the screen and trigger keyboard/mouse input, Skyfall enforces strict defense-in-depth safeguards by design.

## Supported Versions

| Version | Supported |
| --- | --- |
| `2.x` (`v2.0.0+`) | :white_check_mark: Active security fixes |
| `1.x` | :x: No longer maintained — please upgrade to `v2.0.0` |

## Built-in Security Guarantees

- **Zero telemetry & no accounts**: Skyfall only contacts the AI provider you explicitly configure (and GitHub only when you trigger *Check for updates* or download the optional local Whisper model).
- **Encrypted credentials at rest**: API keys are encrypted using the operating system's secret store via Electron `safeStorage` (DPAPI on Windows, Keychain on macOS, Secret Service on Linux). Plaintext keys are never exposed back to the renderer, logs, or task history.
- **Local-only firewall**: Enabling *Local-only mode* blocks all non-loopback endpoints, including cloud transcription.
- **Transient screenshots**: Screenshots attached to an agent `look` step are kept only for that turn, never written to task history or logs, and discarded on the next step.
- **Human-in-the-loop gates**:
  - Risky actions (sending, deleting, paying, closing, system shortcuts, etc. in English & Turkish) require confirmation in `Drive` mode (and optionally every action).
  - Confirmation dialogs are always-on-top, focus **Deny** by default, display an auto-deny countdown, and deny on `Esc`.
  - **Password / secure fields** always prompt for approval in every mode, including `Live`.
  - Double-tapping `Esc` anywhere disarms Skyfall immediately.
- **Strict local `open` allowlist**: The local `open` command only allows built-in app aliases, standard user folders, and non-loopback `http(s)` URLs.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report issues privately via **GitHub Private Vulnerability Reporting**:
1. Go to the [Security tab](https://github.com/umitsTASCI/skyfall/security) of this repository.
2. Click **Report a vulnerability**.
3. Provide a clear description, affected version & OS, reproduction steps, and potential impact.

If private reporting is unavailable for any reason, open a minimal issue asking to establish a private contact channel without disclosing exploit details.

### What to Expect
- Initial acknowledgment within **72 hours**.
- Assessment and confirmation of reproducibility.
- A coordinated fix and advisory credit once resolved (if you'd like to be credited).
