<!-- shipped-as: v0.8.0 -->
<p align="center">
  <a href="https://qinindexcode.github.io/nami-mail/">
    <img src="docs/nami-mail-wordmark.svg" alt="Nami Mail" width="480" />
  </a>
</p>

<p align="center">
  <strong>Local-first, multi-account email for Windows, with an embedded AI assistant.</strong><br />
  <sub>Your mail, your machine — credentials and message content never leave the device.</sub>
</p>

<p align="center">
  <a href="README.en.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/QinIndexCode/nami-mail/releases"><img src="https://img.shields.io/github/v/release/QinIndexCode/nami-mail?label=Release&color=2563eb&style=flat" alt="Release" /></a>
  <a href="https://github.com/QinIndexCode/nami-mail/releases"><img src="https://img.shields.io/badge/Platform-Windows%20x64-0284c7?style=flat" alt="Platform" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524.21.0-16a34a?style=flat" alt="Node" /></a>
  <a href="https://www.electronjs.org/"><img src="https://img.shields.io/badge/Electron-45-4f46e5?style=flat" alt="Electron" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-059669?style=flat" alt="License" /></a>
  <a href="https://qinindexcode.github.io/nami-mail/"><img src="https://img.shields.io/badge/Website-Live-7c3aed?style=flat" alt="Website" /></a>
</p>

---

<p align="center">
  <img src="docs/nami-mail-inbox-en.png" alt="Nami Mail — unified inbox across multiple accounts" width="960" />
</p>
<p align="center">
  <em>Unified inbox across accounts, folder navigation, and a modern reading pane.</em>
</p>

<p align="center">
  <img src="docs/nami-mail-agent-en.png" alt="Nami Mail Agent workspace" width="960" />
</p>
<p align="center">
  <em>NamiMail Agent — local-first AI assistance with verifiable source citations.</em>
</p>

---

Nami Mail is a local-first, multi-account desktop mail client for Windows. Gmail, iCloud, Outlook/Hotmail, QQ, NetEase 163, Yahoo, Fastmail, and any other IMAP/SMTP account live in one inbox that runs on your own machine: common providers use app passwords or client authorization codes, and configured Google and Microsoft accounts can sign in with OAuth 2.0. There is no hosted service behind it — credentials, message bodies, and the local search index stay on the device.

This page is the short tour. For installation, in-app updates, OAuth client setup, and the security model in depth, read the [full English README](README.en.md) or [简体中文说明](README.zh-CN.md).

## Highlights

- **Unified multi-account inbox** — Gmail, iCloud, Outlook/Hotmail, QQ, NetEase 163, Yahoo, Fastmail, and every standard IMAP/SMTP account in one window, with OAuth 2.0 or app passwords and an instant first paint.
- **Embedded local-first AI agent** — 30+ domain tools (mail search, drafts, calendar, contacts, memory, web search), multimodal input (image, PDF), answers with verifiable citations, and a one-time immutable confirmation card guarding high-risk writes.
- **Built-in calendar and meeting invites** — month-view events with full CRUD, one-click join banners for Tencent Meeting, Zoom, Feishu, Teams, and Google Meet, ICS import/export deduplicated in place by UID, and 15-minute reminders.
- **Privacy by construction** — the master key is protected by Windows DPAPI and sensitive data is encrypted at rest with AES-256-GCM. No central cloud, no telemetry tier: credentials and mail never leave the device.
- **CLI and MCP ecosystem** — a Windows SID-DACL–secured broker exposes a standard MCP stdio server and command-line tooling, so external scripts and IDEs can integrate without weakening the local boundary.

<!-- whats-new: v0.8.0 -->
## What's New in 0.8.0

0.8.0 sharpens the Agent, search, and day-to-day polish: multi-protocol thinking and signature replay work across Gemini, OpenAI-compatible, Anthropic, and OpenAI Responses, a Tidal Matrix thinking-effort control joins the composer, and ChatGPT plan sign-in (preview) completes the manual-chat flow. **This update raises the Agent store from v7 to v10 (minimum reader v8) — after the first launch you cannot roll back to 0.7.0 or older.** The main mail database stays at schema v5.

- **Multi-protocol thinking replay and effort slider** — captures and replays reasoning/signature artifacts across tool turns for Gemini, OpenAI-compatible, Anthropic, and OpenAI Responses (plus document `input_file`), paired with a dynamic per-provider thinking-effort control and decoupled Auto toggle in the composer.
- **Agent stability, context budget, and MCP hardening** — fixes multi-delete/new-chat/navigation races, yields the event loop during RAG repair and backfill, sizes context budgets from config and model capability with structural pruning, and always requires desktop confirmation for external MCP tools even when `readOnlyHint: true`.
- **ChatGPT plan sign-in (preview) and Jev hardening** — browser authorization, model discovery, and manual text chat without mail tools or MCP; verifies ID token signatures and protects local sensitivity flags during Jev screening.
- **Mail search, sorting, and verification notices** — searches recipients, Cc, and attachment filenames with highlights, pins filters with one-click clear, adds oldest-first keyset paging, temporary verification-code notices, in-app Back/Forward history, and a shortcut sheet.
- **Diagnostics, performance, and installer recovery** — adds a Diagnostics and logs entry (14-day retention), speeds up startup and shutdown, extends UIDVALIDITY checks to backup restore/move landings/filter rules, and falls back safely when a remembered install path or drive disappears.

> **Already running 0.7.0 or 0.6.0?** You can update in-app. **Still on 0.5.0 or older?** Those builds cannot update in-app; install 0.8.0 manually. Upgrading raises the Agent store to v10 (minimum reader v8), which 0.7.0 can no longer open (the main mail database stays v5) — back up `%APPDATA%\Nami Mail` first if you want a safety net.

See the [0.8.0 release notes](docs/releases/v0.8.0.en.md) and the [changelog](CHANGELOG.en.md) for the full detail.

## Quick Start

### For users

Download the latest Windows x64 `.exe` installer from [GitHub Releases](https://github.com/QinIndexCode/nami-mail/releases). The versioned `.zip` and `.json` assets are in-app update resources, not manual installers.

### For developers

Node.js 24.21.0 or newer is required — the floor pinned by `engines.node` in the root `package.json`; the desktop runtime is Electron 45.

```powershell
git clone https://github.com/QinIndexCode/nami-mail.git
cd nami-mail

npm.cmd install
npm.cmd run build
npm.cmd start
```

Open [http://127.0.0.1:3187](http://127.0.0.1:3187) in a browser. For hot-reload development use `npm.cmd run dev`; to run the desktop app from source use `npm.cmd run dev:desktop`.

## Documentation

The complete set is indexed in [docs/README.en.md](docs/README.en.md), with a Chinese mirror at [docs/README.md](docs/README.md).

- **Using Nami Mail** — [installation and updates](docs/INSTALLING.en.md) · [email provider setup](docs/EMAIL-PROVIDERS.en.md) · [calendar and invites](docs/CALENDAR.en.md) · [auto-reply](docs/AUTO-REPLY.en.md) · [message translation](docs/TRANSLATION.en.md)
- **NamiMail Agent** — [usage](docs/agent/usage.en.md) · [tools catalog](docs/agent/tools.en.md) · [model providers](docs/agent/providers.en.md) · [external MCP servers](docs/agent/mcp-servers.en.md) · [architecture](docs/agent/architecture.en.md)
- **Automation and integration** — [CLI reference](docs/cli/README.en.md) · [MCP server](docs/mcp/README.en.md) · [external mail interface](docs/EXTERNAL-MAIL-INTERFACE.en.md) · [mail RAG](docs/rag/architecture.en.md)
- **Engineering and security** — [privacy and local data](docs/PRIVACY.en.md) · [architecture and trust boundaries](docs/ARCHITECTURE.en.md) · [design system](docs/DESIGN-SYSTEM.en.md) · [mail body translation API](docs/TRANSLATION-API.en.md)
- **Project** — [development guide](docs/DEVELOPMENT.en.md) · [contributing](CONTRIBUTING.en.md) · [localization](docs/LOCALIZATION.en.md) · [release guide](docs/RELEASING.en.md) · [security policy](SECURITY.en.md) · [support](SUPPORT.en.md)

## Privacy and Local Data

- Data lives in `data/nami-mail.db`; the desktop master key at `data/master.key.dpapi` is wrapped by DPAPI for the current Windows user and never enters a URL, an ordinary environment variable, IPC, or a log.
- Credentials, OAuth refresh tokens, sensitive mail payloads, the outbound queue, and pending attachments are encrypted with AES-256-GCM. Mail HTML is sanitized before display, removing scripts, forms, and embedded content. Remote images are blocked by default, with per-message authorization and exact sender-address trust. Data and privacy settings control defaults, trusted senders, and revocation. Authorized images use the local proxy, which still exposes this machine's network exit and may reveal opens. Address trust is not sender authentication; revocation affects future loads and cannot retract information already sent.
- As of 0.6.0 the database file is encrypted at rest with SQLite3MultipleCiphers (ChaCha20-Poly1305 by default), and image caches are sealed per file; the master key is wrapped by DPAPI for the current Windows user, and existing plaintext databases migrate automatically on first launch. This is not full-disk encryption and does not defend against an administrator or a same-user process able to call DPAPI; the data is unrecoverable if the master key is lost, and after upgrading you **cannot roll back** to an older version.
- The local service binds to `127.0.0.1` only. A backup must protect the entire data directory, because the wrapped key is bound to the current Windows user.

Read more in [privacy and local data](docs/PRIVACY.en.md).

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
      <sub>640 commits</sub>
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

Contributions are welcome — see the [contributing guide](CONTRIBUTING.en.md), the [code of conduct](CODE_OF_CONDUCT.en.md), and the [development guide](docs/DEVELOPMENT.en.md).

## License

Nami Mail is released under the [MIT License](LICENSE).
