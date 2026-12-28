# CLI Usage Examples

[Chinese](examples.zh-CN.md) | [Agent integration](agent-integration.en.md)

> **Current-build status: runnable.** The 0.7.0 installer ships the `namimail` executable and PATH shim. The examples below run against a paired, running Agent host.

## Local version check

`version` returns non-sensitive local version data without reading mail data or requiring a host:

```text
namimail version
```

```json
{"name":"NamiMail","version":"0.7.0"}
```

## Read-only queries

The CLI allows only paired, scope-limited reads. The nine external read commands are `accounts list`, `folders list`, `messages list`, `messages search`, `mail summarize`, `messages get`, `messages batch-get`, `threads get`, and `attachments list`. `acct_work` and date ranges are illustrative values only; an account ID must be inside approved account scope.

```text
namimail accounts list --output json
namimail folders list --account acct_work --output json
namimail messages list --folder INBOX --since 2026-07-01T00:00:00Z --limit 20 --output json
namimail messages search --query "invoice" --folder INBOX --output json
namimail mail summarize --folder INBOX --since 2026-07-01T00:00:00Z --limit 10 --output json
namimail messages get --message msg_1 --output json
namimail threads get --thread thr_1 --output json
namimail attachments list --message msg_1 --output json
```

Scripts must use `--output json`, check `success` before reading `data`, and handle failure using stable `error.code`, `retryable`, and `requestId`. They must not rely on table-column order, human-readable error text, or PowerShell formatting.

## MCP bridge

`mcp start` reserves stdout for MCP stdio and still requires a running, paired host. It does not create pairing, start Runtime implicitly, or fall back to HTTP. See [MCP configuration](../mcp/configuration.en.md) for the client shape.

## Write boundary

The seven external CLI write commands (`draft create`, `draft update`, `draft delete`, `messages move`, `messages set-flag`, `messages send`, and `mail reply`) are governed by the CLI access level: calling them at the default `read-only` level returns `PERMISSION_DENIED`; after raising the level to `send-confirmed` they are available, but every write waits for a visible one-time NamiMail desktop confirmation, and rejection or timeout returns `CONFIRMATION_REJECTED` or `CONFIRMATION_EXPIRED`; at `full-access` they execute automatically.

`drafts create`, `drafts update`, `drafts delete`, `mail forward`, `mail send`, `mail archive`, `mail move`, `mail trash`, `mail mark-read`, `mail mark-unread`, and `rag rebuild` are not part of the external CLI command set: the parser returns `PERMISSION_DENIED` locally, and no access level makes them available. `--yes` is not an authorization token; it does not change the access level or replace desktop confirmation.
