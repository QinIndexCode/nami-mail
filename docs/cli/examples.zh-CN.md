# CLI 用法示例

[English](examples.en.md) | [外部 Agent 接入](agent-integration.zh-CN.md)

> **当前构建状态：可运行。** 0.8.0 安装包随附 `namimail` 可执行文件和 PATH shim。下列示例针对已配对、正在运行的 Agent 宿主执行。

## 本地版本检查

`version` 可在本地返回非敏感版本数据，无需宿主也不读取邮件数据：

```text
namimail version
```

```json
{"name":"NamiMail","version":"0.8.0"}
```

## 只读查询

CLI 仅允许已配对、范围受限的读取。外部只读命令共有九个：`accounts list`、`folders list`、`messages list`、`messages search`、`mail summarize`、`messages get`、`messages batch-get`、`threads get` 和 `attachments list`。`acct_work` 和日期范围只是示例值；账户 ID 必须处于已批准的账户范围内。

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

脚本必须只使用 `--output json`，先检查 `success` 再读取 `data`，并按稳定的 `error.code`、`retryable` 与 `requestId` 处理失败。不得依赖 `table` 列顺序、错误人类文本或 PowerShell 格式化结果。

## MCP 桥接

`mcp start` 将 stdout 专用于 MCP stdio，且仍要求已运行、已配对的宿主。它不会创建配对、隐式启动 Runtime，或回退到 HTTP。客户端形状见 [MCP 配置](../mcp/configuration.zh-CN.md)。

## 写操作边界

外部 CLI 的七个写命令（`draft create`、`draft update`、`draft delete`、`messages move`、`messages set-flag`、`messages send`、`mail reply`）受权限档位控制：在默认的 `read-only` 档调用返回 `PERMISSION_DENIED`；提升为 `send-confirmed` 后可用，但每次写操作都要等待可见的 NamiMail 桌面一次性确认，拒绝或超时分别返回 `CONFIRMATION_REJECTED` 或 `CONFIRMATION_EXPIRED`；提升为 `full-access` 后自动执行。

`drafts create`、`drafts update`、`drafts delete`、`mail forward`、`mail send`、`mail archive`、`mail move`、`mail trash`、`mail mark-read`、`mail mark-unread` 和 `rag rebuild` 不属于外部 CLI 命令集，解析器在本地直接返回 `PERMISSION_DENIED`，任何权限档位都不会开放。`--yes` 不是授权令牌，不会改变权限档位或代替桌面确认。
