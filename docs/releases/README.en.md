# Release Notes

[简体中文](README.zh-CN.md) | [English](README.en.md)

This directory contains reviewable, reusable GitHub Release bodies. Every release note should serve real users rather than copy build logs, CI output, or internal environment variables.

- [v0.8.0](v0.8.0.en.md) brings multi-protocol thinking replay with the Tidal Matrix effort slider, ChatGPT plan sign-in (preview), verification-code notices, and Agent/security/performance hardening (the Agent store rises to v10 / minimum reader v8 and cannot be downgraded to 0.7.0; the main mail database stays v5).
- [v0.7.0](v0.7.0.en.md) brings remote-image blocking by default, encrypted application snapshots, Markdown compose, and end-to-end BCC to the release line (the database gate rises to v5 and cannot be downgraded to 0.6.0).
- [v0.6.0](v0.6.0.en.md) is the milestone release of whole-database encryption, the unified task layer, and in-place attachment preview (not downgradeable; 0.5.1 users can update in-app).
- [v0.5.1](v0.5.1.en.md) is the critical patch release resolving Windows in-app updater process detachment, working directory drift, and in-place upgrade arguments.
- [v0.5.0](v0.5.0.en.md) is the milestone release covering full-stack local calendar, multimodal models, design system UI overhaul, and streaming hardening.
- [v0.4.3](v0.4.3.en.md) covers settings UI/UX overhaul, link sanitization & token reduction, context budget management, and auto-reply simulator.
- [v0.4.2](v0.4.2.en.md) is the Windows custom install directory fix and BIMI brand avatar release.
- [v0.4.1](v0.4.1.en.md) is the UX polish release with BIMI brand avatars and compose attachment improvements (drag-and-drop and clipboard paste).
- [v0.4.0](v0.4.0.en.md) is the stability-focused release (agent revoke/resend races, the notification-sound fix, conversation-thread completion and quote folding, plus the website and docs site).
- [v0.3.0](v0.3.0.en.md) is the release introducing the first External Mail v1 local interface (pairing, CLI, and MCP).
- [v0.2.1](v0.2.1.en.md) corresponds only to an unpublished source tag. It has no downloadable Release or update assets and must not be used as an installation or automatic-update source.
- [v0.2.0](v0.2.0.en.md) corresponds only to an unpublished source tag. It has no downloadable Release or update assets and must not be used as an installation or automatic-update source.
- [v0.1.2](v0.1.2.en.md) is the preceding published release note.
- [v0.1.1](v0.1.1.en.md) corresponds only to an unpublished source tag and must not be used as an installation or automatic-update source.
- [v0.1.1 candidate](v0.1.1-candidate.en.md) remains a pre-release checklist and must not be used as the published Release body.

## Rules of Use

1. After filling in the version title on GitHub Releases, copy the body from the matching note. Do not put private keys, certificates, tokens, test accounts, or local paths in Release Notes.
2. Before describing signature status or known limitations, confirm that the Release page has exactly the five required assets and that the version tag matches the installer name.
3. Do not write that online automatic-update verification is complete in the next note until [real post-release update validation](../RELEASING.en.md#real-post-release-update-validation) is complete and reviewable evidence is retained.
4. If assets, signing, a version, or the update manifest changes, withdraw or mark the Release first, then repeat release verification. Do not silently replace assets while retaining the old notes.

Users should always download the Windows `.exe` installer listed on the Release page. Versioned ZIPs, JSON manifests, `latest.yml`, and `.blockmap` are internal release and automatic-update assets, not manual installers.
