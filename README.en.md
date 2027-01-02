# Nami Mail
<!-- shipped-as: v0.8.0 -->

<p align="center">
  <a href="README.en.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="docs/nami-mail-wordmark.svg" alt="Nami Mail" width="480" />
</p>

<p align="center">
  <a href="https://github.com/QinIndexCode/nami-mail/releases"><img src="https://img.shields.io/github/v/release/QinIndexCode/nami-mail?label=Release&color=2563eb&style=flat" alt="Release" /></a>
  <a href="https://github.com/QinIndexCode/nami-mail/releases"><img src="https://img.shields.io/badge/Platform-Windows%20x64-0284c7?style=flat" alt="Platform" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524.21.0-16a34a?style=flat" alt="Node" /></a>
  <a href="https://www.electronjs.org/"><img src="https://img.shields.io/badge/Electron-45-4f46e5?style=flat" alt="Electron" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-059669?style=flat" alt="License" /></a>
  <a href="https://qinindexcode.github.io/nami-mail/"><img src="https://img.shields.io/badge/Website-Live-7c3aed?style=flat" alt="Website" /></a>
</p>

Nami Mail is a local-first, multi-account desktop mail client for Windows. It brings Gmail, iCloud, QQ, 163, Outlook/Hotmail, Yahoo, AOL, Fastmail, Yandex, and other IMAP/SMTP-capable accounts into one inbox that runs on your own machine. Common providers use app passwords or client authorization codes; configured Google and Microsoft accounts can use OAuth 2.0 sign-in.

<p align="center">
  <img src="docs/nami-mail-inbox-en.png" alt="Nami Mail inbox — light theme" width="1200" />
</p>

<p align="center">
  <em>Unified inbox with multiple accounts, folder navigation, and reading pane.</em>
</p>

<p align="center">
  <img src="docs/nami-mail-agent-en.png" alt="Nami Mail Agent workspace" width="1200" />
</p>

<p align="center">
  <em>NamiMail Agent: a local-first AI assistant for your mail, with source citations.</em>
</p>

> The password field is only for long-lived credentials required by the provider: Gmail and iCloud normally require an app password, QQ and NetEase require a client authorization code, and a self-hosted mailbox can require its mailbox password. Credentials are never sent to a service other than Nami Mail and the selected mail provider; they are used only for a direct provider connection. OAuth refresh tokens are also encrypted and stored locally only.

<!-- whats-new: v0.8.0 -->
## What's New in 0.8.0

0.8.0 sharpens the Agent, search, and day-to-day polish: multi-protocol thinking and signature replay work across Gemini, OpenAI-compatible, Anthropic, and OpenAI Responses, a Tidal Matrix thinking-effort control joins the composer, and ChatGPT plan sign-in (preview) completes the manual-chat flow. **This update raises the Agent store from v7 to v10 (minimum reader v8) — after the first launch you cannot roll back to 0.7.0 or older.** The main mail database stays at schema v5.

- **Multi-protocol thinking replay and effort slider**: captures and replays reasoning/signature artifacts across tool turns for Gemini, OpenAI-compatible, Anthropic, and OpenAI Responses (plus document `input_file`), paired with a dynamic per-provider thinking-effort control and decoupled Auto toggle in the composer.
- **Agent stability, context budget, and MCP hardening**: fixes multi-delete/new-chat/navigation races, yields the event loop during RAG repair and backfill, sizes context budgets from config and model capability with structural pruning, and always requires desktop confirmation for external MCP tools even when `readOnlyHint: true`.
- **ChatGPT plan sign-in (preview) and Jev hardening**: browser authorization, model discovery, and manual text chat without mail tools or MCP; verifies ID token signatures and protects local sensitivity flags during Jev screening.
- **Mail search, sorting, and verification notices**: searches recipients, Cc, and attachment filenames with highlights, pins filters with one-click clear, adds oldest-first keyset paging, temporary verification-code notices, in-app Back/Forward history, and a shortcut sheet.
- **Diagnostics, performance, and installer recovery**: adds a Diagnostics and logs entry (14-day retention), speeds up startup and shutdown, extends UIDVALIDITY checks to backup restore/move landings/filter rules, and falls back safely when a remembered install path or drive disappears.

> **Already running 0.7.0 or 0.6.0?** You can update in-app. **Still on 0.5.0 or older?** Those builds cannot update in-app; install 0.8.0 manually. Upgrading raises the Agent store to v10 (minimum reader v8), which 0.7.0 can no longer open (the main mail database stays v5) — back up `%APPDATA%\Nami Mail` first if you want a safety net.

See the [release notes](docs/releases/v0.8.0.en.md) and [changelog](CHANGELOG.en.md) for details.

## Get Started

For everyday use, download only the Windows x64 `.exe` installer listed on that version's [GitHub Release](https://github.com/QinIndexCode/nami-mail/releases) page. The `zip` and `json` assets are verified resources for in-app automatic updates, not manual installers. Running from source is for development and contribution only.

See [Windows installation and updates](docs/INSTALLING.en.md) for first installation, SmartScreen, reinstalling the same version, downgrade protection, retained data, uninstallation, and update behavior. See [email provider setup](docs/EMAIL-PROVIDERS.en.md) for account preparation, provider differences, OAuth prerequisites, and manual configuration.

## Documentation

- [Documentation index](docs/README.en.md): find English and Chinese documentation by user, contributor, or release task.
- [Windows installation and updates](docs/INSTALLING.en.md): downloads, installation, first launch, uninstallation, update prompts, and SmartScreen guidance.
- [Email provider setup](docs/EMAIL-PROVIDERS.en.md): provider preparation, OAuth, manual IMAP/SMTP, and common connection issues.
- [Calendar and mail invitations](docs/CALENDAR.en.md): invite banners, ICS import/export with UID dedupe, and event reminders.
- [Auto-reply](docs/AUTO-REPLY.en.md): dual-model screening and drafting, scope rules, the confirmation flow, and the dry-run sandbox.
- [External Mail interface](docs/EXTERNAL-MAIL-INTERFACE.en.md): the CLI/MCP interface (nine read-only plus seven write tools; read-only by default, promoted by access level) and security boundary for paired local scripts and MCP clients.
- [CLI reference](docs/cli/README.en.md): commands, parameters, output formats, and examples for the `namimail` CLI.
- [MCP Server](docs/mcp/README.en.md): local MCP stdio integration, tool discovery, and security boundaries.
- [NamiMail Agent usage](docs/agent/usage.en.md): using the mail assistant — conversations, mail scope, source citations, and confirmations.
- [NamiMail Agent tools catalog](docs/agent/tools.en.md): comprehensive suite of mail, calendar, contacts, memory, audit, and utility tools.
- [NamiMail Agent model providers](docs/agent/providers.en.md): model roles, Jev screening, the ChatGPT plan, OpenAI-compatible endpoints, API keys, and cloud mail-content consent.
- [NamiMail Agent external MCP servers](docs/agent/mcp-servers.en.md): connecting external MCP servers to extend the assistant's tools.
- [NamiMail Agent architecture](docs/agent/architecture.en.md): local-first Agent design, embedded workspace, and external Broker boundary.
- [Mail RAG](docs/rag/architecture.en.md): ingestion, cleaning, retrieval, deletion synchronization, and consistency.
- [Message translation](docs/TRANSLATION.en.md): optional translation-service configuration, the explicit-send boundary, and privacy considerations.
- [Privacy and local data](docs/PRIVACY.en.md): local data, encryption boundaries, and third-party connections.
- [Design system](docs/DESIGN-SYSTEM.en.md): visual baselines, 8px/12px/20px radius tokens, and concentric corner principles.
- [Support guide](SUPPORT.en.md): account setup, network problems, and suitable issue reports.
- [Security policy](SECURITY.en.md): how and when to report vulnerabilities privately.
- [Contributing guide](CONTRIBUTING.en.md), [code of conduct](CODE_OF_CONDUCT.en.md), [development guide](docs/DEVELOPMENT.en.md), and [architecture and trust boundaries](docs/ARCHITECTURE.en.md): local development, collaboration boundaries, tests, process boundaries, and pull-request requirements.
- [Windows release guide](docs/RELEASING.en.md), [release notes](docs/releases/README.en.md), and the [changelog](CHANGELOG.en.md): signing, GitHub Releases, user-facing version information, and release verification.
- [Localization guide](docs/LOCALIZATION.en.md): maintenance rules for UI JSON packs and documentation translations.

## Run from Source

Node.js 24.21.0 or newer is required (the floor pinned by `engines.node` in the root `package.json`; the desktop runtime is Electron 45).

```powershell
# Run these commands from the project root.
npm.cmd install
npm.cmd run build
npm.cmd start
```

Open [http://127.0.0.1:3187](http://127.0.0.1:3187) in a browser. For development mode:

```powershell
npm.cmd run dev
```

The development service uses the root `better-sqlite3-multiple-ciphers` module directly. On Windows x64, v13 uses the N-API prebuilt module at `prebuilds/win32-x64.node`; command-line Node and Electron each run a real query to validate that module. No ABI-specific binary swapping is required. You can validate the load paths separately:

```powershell
npm.cmd run verify:node-sqlite
npm.cmd run verify:electron-sqlite
npm.cmd run smoke:server-node
```

## Windows Desktop Installer

Nami Mail can run as a native Windows app. Its mail UI, interactions, and animations share the same React/CSS implementation as the Web build.

Regular users should use the Windows `.exe` installer listed on the Release page, not extract and run an update ZIP. Before installation and whenever Windows shows a trust warning, verify the source and signing state through [Windows installation and updates](docs/INSTALLING.en.md).

```powershell
npm.cmd install
npm.cmd run package:win
```

After the build completes, the installer is at `release-artifacts/<package.json version>/Nami Mail Setup <package.json version>.exe`. The installed app's local database and encrypted master key are stored under `%APPDATA%\Nami Mail\data` for the current Windows user. They are not written to the installation directory, and development `data/` is not packaged.

### Installation, Updates, and Uninstallation

- When the same version is already installed, the interactive installer lets the user reinstall or keep the existing installation. Silent deployment can safely repeat an installation of the same version.
- When the installed version is lower than the installer, the installer clearly describes an upgrade and retains local data.
- When the installed version is higher than the installer, the interactive installer cancels a downgrade by default and continues only after explicit confirmation. A silent downgrade additionally requires `--nami-allow-downgrade`; otherwise it exits with code `3`.
- During uninstallation, the app asks whether to delete the current Windows user's local Nami Mail data and keeps it by default. Deletion removes only `%APPDATA%\Nami Mail`, including the local database, encryption keys, saved settings, and public OAuth configuration. It does not delete mail held by the provider. Silent uninstall keeps data by default; use `Uninstall Nami Mail.exe /S --nami-delete-data` for explicit deletion. A test or custom directory set with `NAMI_MAIL_USER_DATA_DIR` is never removed automatically by the installer.

The desktop app and Web server both use the native SQLite module. `better-sqlite3-multiple-ciphers 13` uses the same N-API prebuilt module on Windows x64. Before desktop startup or packaging, the project performs a real validation that Electron can load the root module.

For public Windows distribution, a timestamped Authenticode signature on the final installer is strongly recommended. An unsigned installer can still use an Ed25519 manifest trust root for updates, but Windows SmartScreen can display an origin warning.

### GitHub Automatic Updates

An installed production Windows build checks [GitHub Releases](https://github.com/QinIndexCode/nami-mail/releases) for a newer stable version after startup and periodically while it is running. Transient network failures use exponential backoff. Checks request public Release metadata only; they do not send a GitHub access token, mail credentials, or mail content to GitHub.

When an update is found, an in-app prompt consistent with the current theme lets the user choose:

- **Update this version**: download a ZIP update and validate it locally, then let the user choose **Restart and update**. The app never downloads or restarts on its own merely because it found an update.
- **Skip this version**: stop offering that version and clear its local ZIP cache if it was already downloaded.
- **Remind me later**: choose a reminder in one hour, tomorrow, one week, or 30 days. The prompt waits while important work such as composing, account setup, settings, or sending status is active instead of taking focus.

The app checks the Release version, asset name, size, and ZIP SHA-512 before and after download. An Ed25519 build first validates the JSON manifest signature and then uses that manifest to bind the ZIP. An Authenticode build also verifies that the extracted installer has the same signer as the current installer. An update ZIP may contain only one NSIS installer at its root; the update helper validates the ZIP again before running a silent upgrade.

After successful installation, the helper attempts cleanup of the downloaded ZIP and temporary extraction directory up to five times, rechecking after an increasing 100-millisecond delay. If files remain, the next version runs a best-effort `sweepUpdateCache()` after an update check resolves the offered version (not on the startup path), removing unreferenced `updates/<version>/` directories while keeping the current, offered, install-failure, and pending-install versions; failures are logged and swallowed without surfacing UI status. Another process under the same Windows user can still lock or rename files, so deletion cannot be promised absolutely. On installation failure, the helper records only version, failure stage, and time, then tries to reopen the old version after an integrity check. If recovery is not possible, the next manual launch shows recovery status. If the local mail service or outbound queue cannot shut down safely, the update does not start and the app remains usable.

A production release requires at least one trust root: a valid Authenticode signature on the current installer or an Ed25519 public key built into installer resources. The first restricts a new installer to the same signer as the current app; the second requires the GitHub JSON manifest to carry an Ed25519 signature made with the matching private key. A development run or ordinary local installer without GitHub update configuration or a trust root explicitly shows **not enabled** and never contacts an unknown address.

Building a GitHub update package must target the public repository `QinIndexCode/nami-mail` (or a public repository that maintainers explicitly migrate to). Default output is already isolated by the current version under `release-artifacts/<package.json version>`. A production release or parallel verification should still set `release-artifacts/<version>` explicitly so old build output cannot enter the current asset set:

```powershell
$env:NAMI_MAIL_GITHUB_REPOSITORY="QinIndexCode/nami-mail"
$env:NAMI_MAIL_RELEASE_DIRECTORY="release-artifacts/<version>"
# Configure at least one trust root below. The private key exists only in this process or GitHub Secrets.
$env:NAMI_MAIL_UPDATE_ED25519_PRIVATE_KEY="<Base64 PKCS#8 Ed25519 private key>"
# Authenticode additionally needs a fixed signing identity.
# $env:CSC_LINK="<certificate path, URL, or base64>"
# $env:CSC_KEY_PASSWORD="<certificate password>"
# $env:NAMI_MAIL_EXPECTED_WINDOWS_PUBLISHER="<certificate SimpleName or full Subject>"
# $env:NAMI_MAIL_EXPECTED_WINDOWS_CERTIFICATE_THUMBPRINT="<40-character SHA-1 thumbprint>"
npm.cmd run package:win:github
```

`package:win:github` verifies that the repository is public, generates the installer, `latest.yml`, blockmap, versioned ZIP, and JSON manifest, and runs an installer smoke test. It does not publish. Publish with `npm.cmd run publish:github` or push the exact tag `v<package.json version>`. Publication first creates a draft Release, then redownloads and checks the size and SHA-256 of these five assets before promoting it to a published Release:

1. `Nami Mail Setup <version>.exe`
2. `Nami Mail Setup <version>.exe.blockmap`
3. `latest.yml`
4. `nami-mail-update-<version>-win-x64.zip`
5. `nami-mail-update-<version>-win-x64.json`

`latest.yml` and the blockmap are electron-builder release metadata. The desktop runtime does not treat them as trust sources for ZIP updates; it uses GitHub `releases/latest`, the versioned JSON manifest, and the ZIP. The repository workflow `.github/workflows/release-windows.yml` validates and publishes when an exact version tag is pushed. It uses the short-lived `GITHUB_TOKEN` supplied by GitHub and optional Windows certificate material plus `NAMI_MAIL_UPDATE_ED25519_PRIVATE_KEY` from Secrets. Those values are never written to the app, update configuration, logs, or Release assets. Until the first public Release and a real old-version-to-new-version update verification occur, do not describe local tests as proof that automatic updates work online. See the [Windows release guide](docs/RELEASING.en.md) for complete maintainer steps.

## Add an Email Account

Select **Add account** from the left sidebar and enter an email address. Nami Mail uses the domain plus MX and SRV records to choose servers, and offers manual IMAP/SMTP configuration when needed. Normal setup does not require the user to enter ports or encryption modes.

1. In the account dialog, read the provider guidance and first finish the provider's required two-factor, IMAP-enable, or app-password preparation.
2. Enter the complete address. A recognized provider shows the recommended authentication method, official setup links, and important notes.
3. Prefer Google or Microsoft secure sign-in. For other providers, enter only a long-lived app password, client authorization code, or separate password, never a one-time code.
4. If a preset connection fails, open **Manual IMAP / SMTP configuration** and check the server, encryption, and username for each protocol.

Gmail, Outlook.com, Hotmail, Live, MSN, Microsoft 365 tenant default domains (`*.onmicrosoft.com`), and enterprise or school accounts discovered as Microsoft 365 preferentially show provider OAuth sign-in. After OAuth, Nami Mail uses provider-issued access tokens for IMAP/SMTP. An organization account whose Microsoft administrator disables IMAP still cannot synchronize through IMAP. Other providers show their app-password, client-authorization-code, or separate-password path.

Enter a long-lived provider credential here, not a one-time SMS, email, or authenticator code. Every IMAP/SMTP connection requires TLS or STARTTLS; manual configuration cannot downgrade to plaintext authentication.

| Provider | Authentication | Username | Notes |
| --- | --- | --- | --- |
| Gmail / Google Workspace | Google OAuth2; app password as a compatibility path | Full email address | Prefer Google sign-in for personal Gmail. Identify custom domains through OAuth or MX discovery. Do not enter a normal Google password. |
| Outlook.com / Hotmail / Live / MSN / Microsoft 365 | Microsoft OAuth2 | Full email address | Includes Microsoft 365 tenant default domains, `*.onmicrosoft.com`. Outlook/Microsoft 365 uses Modern Auth; IMAP is a compatibility transport that enterprise administrators can disable. |
| iCloud / me.com / mac.com | Apple app-specific password | Local part before `@` for IMAP; full address for SMTP | iCloud does not support POP; SMTP port 587 uses STARTTLS. |
| QQ / QQ VIP / Foxmail | QQ client authorization code | Full email address | Enable IMAP/SMTP in QQ Mail settings; do not enter the QQ sign-in password. |
| 163 / 126 / yeah / 188 / NetEase VIP | NetEase client authorization password | Full email address | Enable IMAP/SMTP in Web settings, then generate it. `163.net` is not misidentified as NetEase. |
| Yahoo / AOL | App password | Full email address | Nami Mail currently has no Yahoo OAuth integration. Yahoo Japan is a separate service. |
| Fastmail | App password | Full email address | The Basic plan does not provide third-party IMAP/SMTP. JMAP is not yet a synchronization backend. |
| Zoho | App password or account password | Full email address | Nami Mail currently has no Zoho OAuth integration. IMAP availability can differ between free plans and enterprise custom domains. |
| Yandex | App password | Full email address | Enable IMAP in settings, then create a mail-client app password. |
| Sina / Sohu / 139 / 189 / Aliyun | Provider authorization code, separate password, or client password | Usually full email address | Prefer a preset. Use manual configuration when provider pages specify different endpoints. |
| Other enterprise, school, or self-hosted mail | Mail password, app password, or provider authorization | As specified by the provider | Try DNS discovery, then standard endpoints, and manually verify IMAP/SMTP if needed. |

### OAuth Configuration

Google and Microsoft OAuth requires the deployer to register the matching public OAuth clients. Nami Mail uses Authorization Code + PKCE, state, and nonce; it does not accept or store an OAuth client secret. After authorization, the refresh token is stored locally encrypted with the master key and the access token stays in runtime memory only.

For the Windows desktop app, OAuth configuration priority is, from highest to lowest: operating-system environment variables set before Nami Mail starts, `nami-mail.env` in the user data directory, and the project-root `.env` fallback available only for development desktop builds. The standard installed-app configuration file is `%APPDATA%\Nami Mail\nami-mail.env`; it does not read the project-root `.env`. An installed build reads only these four public OAuth settings from that file. It cannot use it to change the listen address, database, or key path. Never put a `client secret` in any location.

```dotenv
NAMI_MAIL_GOOGLE_OAUTH_CLIENT_ID=your-google-client-id
NAMI_MAIL_MICROSOFT_OAUTH_CLIENT_ID=your-microsoft-client-id
# common, organizations, consumers, or a Microsoft Entra tenant ID
NAMI_MAIL_MICROSOFT_TENANT=common
# Authorization request lifetime in seconds (60-900)
NAMI_MAIL_OAUTH_FLOW_TTL_SECONDS=600
```

OAuth callbacks return to local `/api/oauth/google/callback` or `/api/oauth/microsoft/callback`. The development Web service defaults to `http://127.0.0.1:3187`. Before registering a callback for a real client, check the provider's current desktop/loopback-app host and port requirements. When no client ID is configured, the UI clearly explains that OAuth is unavailable and does not pretend that sign-in can work. Since 0.4.3 the server reserves built-in public client ID constants for both providers (`apps/server/src/config.ts`, environment variables win); once an official build embeds a registered client ID, users sign in with zero configuration, and the `nami-mail.env` override remains available for enterprise-owned apps.

- Google: create a Google Cloud **Desktop app** client. Nami Mail uses the native-app loopback flow and at runtime uses `http://127.0.0.1:<dynamic port>/api/oauth/google/callback`. Do not put a Web application client ID in this variable or you will get `redirect_uri_mismatch`. See [Google native-app OAuth documentation](https://developers.google.com/identity/protocols/oauth2/native-app).
- Microsoft: register under the Microsoft Entra **Mobile and desktop applications** platform (Electron apps belong there) and add the custom redirect URI **`http://localhost/api/oauth/microsoft/callback`** — the path must match the real callback exactly. At runtime Nami Mail uses `http://localhost:<dynamic port>/api/oauth/microsoft/callback`, and Microsoft **ignores the port when matching localhost redirect URIs** (per the official rule: loopback URIs are told apart by path, e.g. `http://localhost/MyWebApp` does not match `http://localhost/MyNativeApp`), so a path-bearing custom URI matches on any port. Two pitfalls: registering only the platform's auto-suggested **path-less** `http://localhost` fails with `AADSTS50011` (path mismatch); choosing the **Web** platform requires an exact port match, which always fails with the installed app's dynamic port. That callback is served by a local callback bridge bound only to IPv6 `::1`; the runtime host must stay `localhost` — **do not** change it to `127.0.0.1`, which is a different redirect URI. When the tenant is `common`, the app's supported account types must include personal Microsoft accounts (outlook.com/hotmail) or personal-account sign-in fails (AADSTS50020). Nami Mail is a public client: **never** supply a client secret. Microsoft has permanently retired Basic Auth, so there is no Google-style 16-character app password — Microsoft accounts have OAuth as their only path. Before a production release, perform one real sign-in with the target tenant. See [Microsoft redirect URI documentation](https://learn.microsoft.com/entra/identity-platform/reply-url), the [authorization code flow documentation](https://learn.microsoft.com/entra/identity-platform/v2-oauth2-auth-code-flow), the [OIDC protocol documentation](https://learn.microsoft.com/entra/identity-platform/v2-protocols-oidc), and the [Exchange Online Basic Auth retirement announcement](https://learn.microsoft.com/exchange/clients-and-mobile-in-exchange-online/deprecation-of-basic-authentication-exchange-online) (this registration guidance was first verified on 2026-01-09 and revised on 2026-10-01 after re-reading the redirect URI rules: the platform prescription changed from Web to Mobile and desktop).

## Features

- Unified multi-account inbox, account filtering, search, and unread state.
- Discovery for common providers; adding an account normally needs only two fields.
- Periodic background synchronization and manual synchronization.
- Full initial synchronization of selectable folders; the default cache is the newest 2000 messages per folder and can be changed in Settings → Sync (500/1000/2000/5000/All) or overridden by the `SYNC_MESSAGE_LIMIT` environment variable.
- Mail reading, plain-text and safe-HTML display, read state, real IMAP starring, and a cross-folder starred view.
- Real IMAP draft saving, editing, send replacement, and close confirmation for unsaved content.
- Attachment metadata and controlled streaming downloads without copying attachment bytes into the local database.
- Compose, reply, and send over SMTP using the matching account.
- **Scheduled send**: pick a send time while composing; the mail goes out over SMTP automatically at the scheduled time.
- **Template library**: manage frequently used subjects and bodies in Settings and insert one into a compose or reply with a single click.
- **Inline attachment preview**: PDFs and images render in a read-only viewer; DOCX/PPTX/XLSX and common text files get a read-only text preview without exporting the original file.
- **Calendar**: mail invite banners, ICS import (append/replace modes with UID-based dedupe so re-imports never double-book), event reminders, and ICS export.
- **BIMI brand marks**: read a sender domain's published BIMI record (the `l=` of its `default._bimi` TXT record) and display the SVG brand mark it points to, sanitized and cached locally; it resolves by domain only and does not authenticate the sender.
- **Auto-reply**: optional automatic replies with independently configured screening and drafting models; every send goes through a visible user confirmation.
- **Filter rules**: match incoming mail against combined conditions and run local actions (mark read, star, archive, or move to a folder); provider-side configurations are never modified.
- **Local backup export**: stream every account's mail into a ZIP archive with one click.
- **NamiMail Agent**: AI assistant with local retrieval, source citations, and draft management within an explicit account scope.
- **Mail translation**: free translation (Google/MyMemory) and optional AI-powered translation with streaming output and cancellation.
- **External Mail v1**: CLI and MCP stdio interface for paired local scripts and AI assistants (nine read-only plus seven write tools; read-only by default, promoted in desktop settings).
- System, light, and dark themes; complete offline background presets, a custom background image, and background intensity.
- Configurable Windows desktop notifications, foreground alerts, 8 notification sounds (`system`, `soft`, `bright`, `chime`, `bubble`, `calm`, `ping`, `none`), and a test button.
- Configurable background-sync period, account removal, restore-default settings, a desktop three-column layout, and responsive mobile layout.
- Local SQLite storage with AES-256-GCM application-layer encryption for credentials, sensitive mail payloads, the outbound queue, and outbound attachments.
- First-launch terms-and-privacy dialog covering the entire app, with explicit consent before any data is stored.

## Local Data and Security

- Database: `data/nami-mail.db`.
- Windows desktop master key: `data/master.key.dpapi`. Electron `safeStorage` protects it with the current Windows user's DPAPI. The key is passed to the local runtime only in desktop-process memory and never enters a URL, ordinary environment variable, IPC, or log.
- A legacy desktop `data/master.key` is removed after DPAPI wrapping is written and verified. If DPAPI is unavailable or a protected key cannot be unlocked, the desktop app blocks startup and never falls back to creating a new plaintext key.
- The command-line Node development service still uses an isolated development data path from `MASTER_KEY_PATH`; it is not the Windows desktop protection path.
- Credentials and OAuth refresh tokens are stored with AES-256-GCM encryption. Encrypted mail payloads contain Message-ID, subject, sender, recipients, preview, plain/HTML body, reply-thread fields, and attachment metadata. Legacy plaintext fields are migrated and cleared before the local API starts; WAL truncation and `VACUUM` clear old pages.
- The persistent outbound queue encrypts subject, recipients, body, HTML, Message-ID, and diagnostics with separate purpose-derived keys. Request fingerprints and Message-ID lookup values use a derived-key HMAC. Pending attachment content, names, and MIME types are also encrypted on disk; legacy plaintext attachments migrate at startup. Received attachment bytes are not copied into the local database and are streamed from the provider when downloaded.
- As of 0.6.0 the database file is encrypted with SQLite3MultipleCiphers (ChaCha20-Poly1305 by default), opened with a `PRAGMA key` derived from the DPAPI-unsealed master key; existing plaintext databases migrate automatically on first launch, and the application-layer encryption above continues to bound how decrypted data flows. Whole-database encryption is not full-disk encryption: it cannot stop a malicious process under the same Windows user from calling DPAPI, nor defend an unlocked running app or an administrator, and without a recoverable backup the data is unrecoverable if the master key is lost. After upgrading to 0.6.0 and completing its first launch you **cannot roll back** to an older version.
- The service listens on `127.0.0.1` only and is not exposed to the LAN.
- The master key, database, and outbound attachment directories are covered by `.gitignore`. A backup must protect the whole data directory; the DPAPI-wrapped desktop key is additionally bound to the current Windows user context.
- Mail HTML is sanitized before display. Remote images are blocked by default, with per-message authorization and exact sender-address trust. Data and privacy settings control defaults, trusted senders and revocation. Authorized images use the local proxy, which still exposes this machine’s network exit and may reveal opens. Address trust is not sender authentication; revocation affects future loads and cannot retract information already sent.

## Public Repository Boundary

Source code is published at [QinIndexCode/nami-mail](https://github.com/QinIndexCode/nami-mail). The repository keeps the npm package setting `private: true` to prevent accidental publication of a desktop app to npm. That does not affect the open source code, issues, releases, or installers on GitHub.

Do not commit `data/`, `.env`, database sidecar files, outbound attachment directories, certificates, private keys, `artifacts/` screenshots, or `release-current/` / `release-artifacts/` build output. The local `.gitignore` excludes them, but run these checks before publishing so the commit contains only intended source and documentation:

```powershell
git remote -v
git status --short --ignored
git check-ignore -v data/master.key data/master.key.dpapi .env release-artifacts/<version>/update.zip
```

You can copy `.env.example` to `.env` to change the port, data path, or log level. Mail sync frequency is controlled in app settings and takes effect immediately.

## Verification

```powershell
npm.cmd run typecheck
npm.cmd run test
npm.cmd run build
npm.cmd run smoke:runtime
npm.cmd run smoke:desktop
$env:NAMI_MAIL_RELEASE_DIRECTORY="release-artifacts/<version>"
npm.cmd run package:win
npm.cmd run smoke:installer
npm.cmd audit --omit=dev
```

## Technical Structure

- Web: React, TypeScript, Vite
- API: Fastify, TypeScript
- Mail: ImapFlow, MailParser, Nodemailer
- Storage: SQLite (`better-sqlite3-multiple-ciphers`)
- Key protection: Node.js `crypto` plus AES-256-GCM

The architecture draws on public implementation ideas from [ImapFlow](https://github.com/postalsys/imapflow), [Stork](https://github.com/paperkite-hq/stork), and [MailGo](https://github.com/MengMengCode/MailGo). Nami Mail itself uses a lightweight all-Node.js local architecture and does not depend on MySQL or Redis.

## Contributors

Thanks to everyone who has contributed to this project (bots excluded):

<!-- contributors-start -->
<table>
  <tr>
    <td align="center">
      <a href="https://github.com/QinIndexCode">
        <img src="https://avatars.githubusercontent.com/u/177287013?v=4" width="64" height="64" style="border-radius:50%" alt="QinIndexCode" /><br />
        <sub><b>QinIndexCode</b></sub>
      </a><br />
      <sub>630 commits</sub>
    </td>
    <td align="center">
      <a href="https://github.com/JIE-jiee">
        <img src="https://avatars.githubusercontent.com/u/130622560?v=4" width="64" height="64" style="border-radius:50%" alt="JIE-jiee" /><br />
        <sub><b>JIE-jiee</b></sub>
      </a><br />
      <sub>2 commits</sub>
    </td>
    <td align="center">
      <a href="https://github.com/imakeit94-dev">
        <img src="https://avatars.githubusercontent.com/u/262829755?v=4" width="64" height="64" style="border-radius:50%" alt="imakeit94-dev" /><br />
        <sub><b>imakeit94-dev</b></sub>
      </a><br />
      <sub>1 commit</sub>
    </td>
  </tr>
</table>
<!-- contributors-end -->

Contributions are welcome — see the [contributing guide](CONTRIBUTING.en.md).

## License

Nami Mail is available under the [MIT License](LICENSE).

See [Backup and restore](docs/BACKUP.en.md) for application snapshots, EML exports and restoration.
