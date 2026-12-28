# Agent/RAG Release Checklist

[Chinese](release-checklist.zh-CN.md) | [English](release-checklist.en.md)

This checklist is a release gate, not a future-work wish list. Do not publish an installer, GitHub Release, or update manifest claiming Agent/RAG/CLI/MCP while any blocker remains.

## Code and documentation

- [ ] Chinese/English documentation pairs, relative links, and commands are checked; planned capabilities are not written as shipped.
- [ ] `npm.cmd run docs:claims:check` exits 0 confirming every claim matches its source, and `npm.cmd run docs:release-review` reports an empty BLOCK section with every `shipped-as` file in its EDIT section already bumped to this version in this release's commits. Together these cover the two drifts that used to be found by hand: a document carrying an expired version or tool count, and a behaviour document still describing the previous release.
- [ ] Agent/RAG/CLI/MCP schemas, error codes, permissions, and user copy are reviewed.
- [ ] All new code comments are English; no debug keys, test credentials, real mail, or local databases enter version control.
- [ ] Message translation remains explicitly opt-in and is not an Agent provider.

## Security blockers

- [ ] Windows production Broker uses a real current-user SID-DACL exclusive named pipe, verified in an installed build.
- [ ] Missing adapter, failed pairing/signature/replay, and update drain fail closed; no TCP/HTTP/SQLite downgrade path exists.
- [ ] The three CLI/MCP permission levels read-only/send-confirmed/full-access take effect; the host clamps external levels to the configured tier and a paired client cannot raise its own level.
- [ ] `--yes`, CLI/MCP arguments, or model tool calls cannot bypass confirmation or elevate; full-access shows an explicit warning before enabling.
- [ ] External write tools (the 7 built-in mail write tools exposed to CLI/MCP) request a visible desktop confirmation for each operation on send-confirmed and run automatically on full-access; third-party MCP tools are hidden from external callers and always require desktop confirmation regardless of `readOnlyHint`, and `irreversible` tools (such as `accounts.delete`) always require confirmation even on full-access.
- [ ] GUI high-risk confirmation is immutable, one-time, visible, and durably audited; account-generation change invalidates it.
- [ ] Cloud mail-content egress is off by default; consent, provider configuration, and credential storage are manually validated.

## Data and RAG blockers

- [ ] `applyAgentStoreSchema` runs in the real AgentHost lifecycle before any Agent access.
- [ ] V1-to-current schema, injected failure, and backup/recovery are tested; unknown versions fail closed.
- [ ] Mail upsert/delete, move, archive, and account deletion generate correct source events in the same transaction as local mail state.
- [ ] Deleted/old-generation pages do not enter retrieval, conversations, or provider context.
- [ ] Crash recovery, retry, rebuild, memory-index clearing, and `rag verify` have real evidence.

## Product and runtime blockers

- [ ] GUI scope, citations, selection/copy, errors, cancellation, confirmation, and empty state are verified in a real desktop window.
- [ ] No provider, no consent, network/TLS, auth, rate limit, and unknown-send state show accurate actionable user information.
- [ ] Agent does not change existing sync, SMTP idempotency, Sent-folder reconciliation, archive, or draft semantics.
- [ ] Single instance, service mode, update drain, and installer-failure recovery are verified in an installed build.

## Build and delivery

- [ ] `npm.cmd run typecheck`, `npm.cmd test`, and `npm.cmd run build` succeed.
- [ ] Node/Electron SQLite ABI verification plus runtime, desktop, package, and installer smoke each succeed separately.
- [ ] Fresh install, existing-version handling, uninstall retain/delete-data choices, and update ZIP download/validation/removal are verified.
- [ ] Update metadata, GitHub Release assets, version, and signing/trust material point to one build; an unsigned build is not called signed.

## Release record

Record build commit, version, test commands, installed-app environment, verified security adapter, known limits, and rollback-material location in release notes. Anything not verified is a blocker or residual risk, never silently omitted.

See the [testing plan](testing-plan.en.md), [migration plan](migration-plan.en.md), and [Agent security](../agent/security.en.md).
