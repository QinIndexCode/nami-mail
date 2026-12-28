# Documentation

[English](README.en.md) | [简体中文](README.zh-CN.md)

Nami Mail currently ships a Windows x64 desktop app. This page organizes the public documentation by task. See the [localization guide](LOCALIZATION.en.md) for UI language packs and documentation translations.

> **External Mail v1: paired, local, read-only by default.** CLI and MCP access Nami Mail through a Broker reachable only by the current Windows user; they do not reuse the local Fastify token and provide no HTTP/SQLite fallback. The default level withholds the seven write tools; writes only happen after the desktop setting is raised to `send-confirmed` (one desktop confirmation per write) or `full-access` (automatic). Optional free translation and AI translation remain separate and are opt-in through the UI only.

## Use Nami Mail

- [Windows installation and updates](INSTALLING.en.md): trusted downloads, installation, updates, uninstallation, and SmartScreen guidance.
- [Email provider setup](EMAIL-PROVIDERS.en.md): OAuth, app passwords, manual IMAP/SMTP setup, and connection troubleshooting.
- [Message translation](TRANSLATION.en.md): optional free translation and AI translation configuration, explicit-send boundary, and privacy considerations.
- [Calendar and mail invitations](CALENDAR.en.md): invite banners, ICS import/export with UID dedupe, and event reminders.
- [Auto-reply](AUTO-REPLY.en.md): dual-model screening and drafting, scope rules, the confirmation flow, and the dry-run sandbox.
- [Mail body translation API](TRANSLATION-API.en.md): the protected translation protocol between the desktop reader and the local service (status, configuration, and streaming translation); not a public network API.
- [External Mail interface](EXTERNAL-MAIL-INTERFACE.en.md): pairing, revocation, nine read-only plus seven write tools, security boundary, and recovery.
- [NamiMail Agent usage](agent/usage.en.md): conversations, mail scope, source citations, and confirmations.
- [NamiMail Agent model providers](agent/providers.en.md): model roles, Jev screening, the ChatGPT plan, OpenAI-compatible endpoints, API keys, and cloud mail-content consent.
- [NamiMail Agent external MCP servers](agent/mcp-servers.en.md): connecting external MCP servers to extend the assistant's tools.
- [NamiMail Agent architecture](agent/architecture.en.md): the local-first Agent design, embedded workspace, and external Broker boundary.
- [Mail RAG](rag/architecture.en.md): ingestion, cleaning, retrieval, deletion synchronization, and consistency.
- [CLI reference](cli/README.en.md): commands, parameters, output formats, and examples for the `namimail` CLI.
- [MCP Server](mcp/README.en.md): local MCP stdio integration, tool discovery, and security boundaries.
- [Privacy and local data](PRIVACY.en.md): local data, encryption boundaries, and third-party connections.
- [Support guide](../SUPPORT.en.md): suitable public reports, redaction requirements, and support boundaries.
- [Security policy](../SECURITY.en.md): the public route for reporting security issues privately.
- [Release notes](releases/README.en.md): user-facing release information and known limitations.

## Contribute

- [Contributing guide](../CONTRIBUTING.en.md): local development, testing, pull requests, and review requirements.
- [Code of conduct](../CODE_OF_CONDUCT.en.md): collaboration rules and reporting conduct issues.
- [Development guide](DEVELOPMENT.en.md): run modes, directories, and the validation baseline.
- [Architecture and trust boundaries](ARCHITECTURE.en.md): process, data, and update boundaries.
- [Design system](DESIGN-SYSTEM.en.md): visual baselines for prose measure, radius, shadows, type scale, colour, and interaction states.
- [Windows release guide](RELEASING.en.md): maintainer steps for signing, releases, and real update verification.
- [Agent implementation plan](development/implementation-plan.en.md): module ownership, phases, acceptance criteria, and rollback boundaries.
- [Interaction conventions](INTERACTION.en.md): cross-module rules for multi-select completion, optimistic updates, immediate feedback, and snapshot merging.
- [Large-file refactoring plan (archived)](development/REFACTORING-PLAN.archive.en.md): the 2026-09 seam mapping, with void line numbers and size figures; only the methodology carries over.
- [Known limitations and trade-offs](development/known-limitations.en.md): the single list of verified capability boundaries, deliberate trade-offs, and unfinished items.
- [Decision records](development/decisions/README.en.md): structural trade-offs already in effect — the problem, the path chosen, and what was given up.
- Archived development notes (published, not part of navigation; Chinese only): [Agent auto-reply and long-term memory plan](development/auto-reply-plan-progress.archive.zh-CN.md), [RAG lexical index persistence plan](development/rag-index-plan-progress.archive.zh-CN.md).

## Roadmap and website

- [Roadmap (unscheduled backlog)](ROADMAP.en.md): features and performance work confirmed but not yet scheduled; scheduled items live in the CHANGELOG `[Unreleased]` section.
- [Website and interactive demo](WEBSITE.en.md): the `site/` static site, demo-data boundaries, and local build steps.

## Languages and Versions

- [Localization guide](LOCALIZATION.en.md): rules for new UI JSON packs and documentation translations.
- [Changelog](../CHANGELOG.en.md): the English translation of the version history; [the Chinese original](../CHANGELOG.zh-CN.md) remains authoritative.
