# Privacy Policy & Global Data Protection Notice

**Skyfall** is an open-source, **local-first**, **account-free**, and **zero-telemetry** desktop agent for Windows. It is designed from the ground up for worldwide use with **English as the default language** (`EN`, `TR`, `DE`, `ES`, `FR`, `RU`).

## 1. Zero Accounts, Zero Developer Servers, Zero Telemetry
- Skyfall operates **no developer-owned cloud servers, user accounts, sign-in services, analytics trackers, ad networks, or crash-reporting endpoints**.
- `privacy.telemetry` and `privacy.crashReports` are **hard-locked to `false`** at the schema validation level and cannot be enabled through settings or imported config files.
- The developers never collect, receive, store, sell, or share any personal data.

## 2. Worldwide Privacy Framework Alignment
Because Skyfall keeps data on your device by default and sends nothing externally without explicit opt-in, its architecture aligns with major global data protection laws:

- **EU GDPR (Regulation (EU) 2016/679):** Data minimization & storage limitation (Art. 5), explicit opt-in consent before any cloud transfer (Art. 6/7), right of access & portability (Art. 15/20), right to erasure (Art. 17), privacy by design & by default (Art. 25), security of processing (Art. 32), and user-controlled cross-border transfers (Chapter V).
- **UK GDPR & Data Protection Act 2018:** Identical local-first controls, explicit consent gates, encryption at rest, export, and one-click permanent erasure.
- **California CCPA / CPRA (United States):** Zero "sale" and zero "sharing" of personal information, zero cross-context behavioral advertising, strict data minimization, and immediate local access/deletion rights.
- **Turkish KVKK (Law No. 6698):** Compliance with processing & transfer consent principles (Art. 4, 5, 9), security obligations (Art. 12), and data subject rights (Art. 11).
- **Brazilian LGPD (Law No. 13.709/2018):** Purpose limitation, necessity, free access, consent revocation, and permanent deletion.
- **Canadian PIPEDA, Swiss FADP, Japanese APPI, Australian APPs & Singapore PDPA:** Local-only default processing, transparent data flow documentation, security safeguards, and immediate user erasure controls.

> **Important Note on Third-Party AI Providers:** When you voluntarily supply your own API key and grant explicit consent for a cloud AI provider, **your device communicates directly with that provider** (never through a Skyfall server). That transfer is governed by the privacy policy, retention terms, and regional processing terms of the provider you chose.

## 3. Data Stored Locally on Your Device
All persistent state stays strictly inside your Windows user profile (`%LOCALAPPDATA%\Skyfall\`):

| File | Contents | Protection |
| --- | --- | --- |
| `config.json` | Language, theme, pointer settings, and consent toggles | Atomic `fsync` writes + rolling `config.json.bak` backup; zero API keys |
| `vault.bin` | Your own API keys & optional local bridge bearer token | Encrypted with **Windows DPAPI (`safeStorage`)** bound to your Windows account + atomic `fsync` + rolling `.bak` |
| `memory.bin` | Learned facts, preferences & optional session history | Encrypted with **Windows DPAPI** + secret-pattern filtering (`containsSecret`) + atomic `fsync` + rolling `.bak` |
| Screen frames & audio | Capture frames and live mic audio buffers | **RAM-only ring buffer by default** (`storeScreenshots: false`, `storeTypedText: false`) |

## 4. Local-Only Mode & Explicit Cloud Opt-In
- **100% Offline Operation:** With local models (`Ollama` or `LM Studio` on `127.0.0.1` / `localhost`) and **Local-only mode** (`privacy.localOnly: true`) enabled, zero bytes leave your computer.
- **Explicit Per-Layer Cloud Consent:** Cloud providers require all of the following before receiving any request:
  1. `privacy.localOnly` is `false`.
  2. You explicitly enable `privacy.providerConsent[providerId]`.
  3. You supply your own API key for that provider.
  4. Screen frames (`privacy.shareFramesWithCloud` + per-profile `consentToSendFrames`) and audio (`privacy.shareAudioWithCloud`) each require separate opt-in toggles.

## 5. Clean Official Setup & Zero Bundled Secrets
- Neither the GitHub repository, the GitHub Releases setup executable (`Skyfall-Setup-<version>.exe`, built by `scripts/package-setup.mjs`) nor the source installer (`npm run setup` / `scripts/install-windows.ps1`) contains any author API keys, tokens, `vault.bin`, `memory.bin`, `config.json`, or `.env` files.
- Updates use transactional staging, payload hygiene checks, atomic directory swap, and automatic rollback on failure — **never modifying or deleting `%LOCALAPPDATA%\Skyfall`**.

## 6. Exercising Your Privacy Rights
Because Skyfall requires no account, every right is exercised directly on your PC with one click:

- **Access & Portability (Export):** *Settings → General → Backup & Migration → Export* exports settings as JSON with API keys omitted and proxy URL credentials redacted.
- **Consent Withdrawal:** Toggle off any provider consent, frame sharing, audio sharing, or enable **Local-only mode** at any time in *Settings → Privacy & Data*.
- **Right to Erasure (One-Click Wipe):** *Settings → Privacy & Data → Global Privacy & Data Rights → **Delete All Personal Data*** permanently deletes all API keys, voice keys, local bridge tokens, encrypted memory, session history, and `.bak` backups, disables integrations, and resets all cloud consents.
- **Complete Uninstall:** *Settings → General → Uninstall Skyfall* or `scripts/uninstall-windows.ps1` (pass `-KeepUserData` if you want to remove the app while preserving your local settings/vault).

## 7. Sensitive Input & Password Protection
- `safety.blockSecureFields` is **hard-locked to `true`**. When a password/secure input field is detected, Skyfall automatically blocks typing, key presses, hotkeys, clipboard access, UI value writes, shell commands, and file mutations.
- Credential paths (`.ssh`, `.aws/credentials`, `.gnupg`, `vault.bin`, `memory.bin`, `SAM`, `ntds.dit`) are hard-denied in file and shell tools.

---

## Türkçe Özet (6698 Sayılı KVKK)
- **Hesap yok, geliştirici sunucusu yok, telemetri yok:** `telemetry` ve `crashReports` şema düzeyinde `false` olarak kilitlidir.
- **Küresel + KVKK uyumlu yerel depolama:** Tüm ayarlar (`config.json`), şifreli API anahtarı kasası (`vault.bin`) ve şifreli hafıza (`memory.bin`) yalnızca sizin bilgisayarınızda **Windows DPAPI** ile şifrelenerek saklanır; ekran/ses varsayılan olarak yalnızca RAM'de tutulur.
- **Açık rıza ve temiz kurulum:** Yerel modellerde (`127.0.0.1`) dışarı tek bayt çıkmaz; bulut sağlayıcılara aktarım yalnızca kendi API anahtarınızı girip açık rıza verdiğinizde doğrudan cihazınızdan yapılır. Resmi kurulumda geliştiriciye ait hiçbir API anahtarı veya kişisel veri bulunmaz.
- **Tek tıkla silme ve kaldırma:** *Settings → Privacy & Data → Delete All Personal Data* (*Ayarlar → Gizlilik & Veri → Tüm Kişisel Verileri Sil*) tüm API anahtarlarını, hafızayı ve `.bak` yedeklerini silip tüm bulut izinlerini sıfırlar.
