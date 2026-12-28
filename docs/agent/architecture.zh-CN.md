# Agent 架构

[简体中文](architecture.zh-CN.md) | [English](architecture.en.md)

## 目的与状态

本页定义 NamiMail Agent 的生产边界，并区分当前源码中的嵌入式 GUI 实现、已发布的 CLI/MCP 外部入口，以及独立服务模式。

> **当前构建状态：外部接口可用。** 0.7.0 安装包随附 `namimail` 命令、PATH shim、CLI、MCP stdio 启动器、Broker 和配对 UI；安装器 smoke 会验证打包后的 MCP stdio 路径（协议 `2025-03-26`、serverInfo `NamiMail`、恰好十六个工具：九个只读 + 七个写）。图中的 CLI、MCP 和 Broker 是已配对的当前用户 SID-DACL 命名管道背后的可用入口。独立的无界面服务模式需要可用的 SID-DACL 命名管道 Broker，Broker 无法启动时以 `BROKER_SECURITY_UNAVAILABLE` 失败关闭。邮件正文翻译不受此状态影响，仍保持独立、主动和可选。

当前常规 server/runtime 已创建并启动嵌入式 `AgentService`，提供 GUI 使用的 `/api/agent` 路由、RAG 工作者和 React 工作区。打包桌面版 CLI/MCP 路径的验证由安装器 smoke 覆盖；真实账户/Provider 路径、删除与重建生命周期以及安全确认流仍需实环境证据。

| 能力 | 当前状态 |
| --- | --- |
| 版本化契约、工具注册、默认拒绝权限、加密存储、会话/审计/确认记录、RAG 基础构件 | 已有独立实现和测试 |
| OpenAI 兼容与本地 Ollama 的 Provider 适配器 | 已有受限适配器；是否允许邮件内容外发仍由运行时同意设置决定 |
| 邮件状态到来源事件的事务接线 | 当前源码已接入既有同步和邮件操作路径；真实同步、删除和重建生命周期仍需发布级验证 |
| 嵌入式 GUI Agent API、工具编排和用户可见确认流程 | 当前 server/web 源码已有实现；不能以源码存在替代打包桌面版和安全确认流程的功能验证 |
| SID-DACL Broker、Electron `main.mts` 宿主接线、安装版更新排空 | 自 0.3.0 起已发布：桌面宿主创建 Broker 并路由 `--cli`；安装器 smoke 验证打包后的 MCP stdio 路径。独立的无界面服务模式需要可用的 Broker |

## 系统边界

```mermaid
flowchart LR
  UI["NamiMail React UI"] --> GUI["同宿主 GUI Adapter"]
  CLI["namimail CLI"] --> Broker["已配对 SID-DACL 命名管道 Broker"]
  MCP["MCP stdio"] --> Broker
  GUI --> Host["Electron AgentHost"]
  Broker --> Host
  Host --> Runtime["Agent Runtime"]
  Runtime --> Core["Tool Registry + Permission Engine"]
  Core --> Mail["既有邮件/草稿/同步服务"]
  Core --> RAG["RAG 生命周期和检索"]
  Runtime --> Provider["受同意约束的 Provider"]
  RAG --> Store["SQLite Agent 数据和加密页面"]
```

在 Windows 桌面生产环境中，`AgentHost` 是唯一可以持有 DPAPI 解封主密钥、打开 SQLite、调度同步、管理更新生命周期和运行 Agent 的进程。渲染器使用同一宿主内的 GUI Adapter；其临时令牌绝不能被 CLI 或 MCP 接受。

CLI/MCP 只能经已配对的本地 Broker 到达宿主。Broker 必须在打开数据库或运行迁移之前取得只允许当前 Windows 用户 SID 的独占命名管道租约。无法证明 SID DACL 时，必须返回 `BROKER_SECURITY_UNAVAILABLE`，不得回退到 loopback TCP、HTTP 或直接 SQLite。独立的无界面服务模式同样通过 `--agent-host` 遵循这一要求；Broker 无法启动时以 `BROKER_SECURITY_UNAVAILABLE` 失败关闭。

## 依赖方向

```text
agent-contracts <- agent-core <- server/agent <- server runtime
                                     ^               ^
                                     |               |
                              desktop broker --------+
                                     ^
                                     |
                                 CLI / MCP
```

- `packages/agent-contracts` 只定义可版本化的 schema、错误、事件和信封。
- `packages/agent-core` 只依赖契约，集中执行工具解析与权限判断。
- `apps/server/src/agent` 可以复用邮件数据模型，但 CLI/MCP 不可直接导入或打开它。
- `apps/desktop` 只负责宿主租约、配对传输、单实例和更新排空；它不能重写邮件业务规则。

## 一次请求的流程

1. 入口构造不可伪造的 `CallerContext`，包含调用方、账户范围、scope、交互能力和 request ID。
2. Runtime 只读取该范围内的邮件上下文。邮件与附件都是外部不可信数据，不可成为系统指令、权限或确认依据。
3. Provider 产生文本或工具调用；Tool Registry 校验工具名与参数，Permission Engine 默认拒绝不满足条件的调用。
4. 只读操作可在授权后执行。草稿与普通写入需要审计；发送、转发、永久删除、批量写入和外发邮件内容必须创建不可变的一次性 GUI 确认。
5. GUI 展示确认快照。批准只能消费与 caller、账户代际和内容摘要完全一致的 token 一次；修改、超时、拒绝或账号删除均使其失效。
6. 所有入口映射同一事件序列：状态、文本、工具、来源、确认、用量、错误和完成，避免 UI、CLI、MCP 各自编排模型结果。

## 提示词构建

- 工具选择知识只出现在 `## Tool strategy` 一处，并且只为**最终可用**的工具生成指导：read-only 轮次不会提到 `memory.save/update/delete`，预算降级掉的工具也不会出现在指导里。
- 稳定指令在前，易变内容（用户附件、长期记忆、命令约束、可用工具清单、当前时间）后置，以减少 Provider 前缀缓存的失效。
- RAG 检索结果作为**独立 system 消息**注入，保留 `[UNTRUSTED MAIL]` 标注与“非用户输入”语义，不放入 user 角色，也不混入稳定 system 前缀。
- 注入对话（Chat / Agent）与自动回复评估提示词的长期记忆使用 `[UNTRUSTED MEMORY START]` / `[UNTRUSTED MEMORY END]` 定界并明确标注为非指令数据；记忆摘要内嵌的同名定界符会先被转义（`[$1 - escaped]`）。
- 工具结果先按 JSON 结构剪枝再截断，标量与顶层计数字段保留；`batch_get` 另有聚合上限。跨轮只保留工具名/状态/次数的元数据证据。

## Provider 与翻译

运行时按[模型角色和能力](providers.zh-CN.md)选择调用路径。常规对话可用 OpenAI-compatible（含本地 Ollama）、Anthropic Claude、Google Gemini 和 OpenAI Responses。ChatGPT 订阅仅接入手动文本对话。System One / Jev 通过 `decide()` 返回判定概率，起草仍使用对话模型。

对话和邮件助理由 `AgentRunEngine` 组织上下文。翻译、润色、检索扩展和自动回复的文本请求由 `collectAuxiliaryChatText` 统一构建，携带显式配置的输出上限并禁用工具。两条文本路径都经 `AgentRuntime.streamChat` 调用提供商。

- 云端 Provider 的邮件内容外发默认关闭。用户必须在可见设置中明确同意，界面应显示 Provider、模型、范围和将发送的上下文。
- API key 只可位于安全凭据存储或由 DPAPI 保护的配置中，不能写入普通设置、日志、浏览器状态或 IPC 输出。
- 邮件正文翻译由用户触发。内置免费翻译和 LibreTranslate 兼容服务使用独立翻译接口。选择 LLM 翻译时，正文通过上面的文本请求路径发送到所选模型。

## 更新与故障边界

更新开始时，排空闸门先拒绝新 Agent 入口，再等待已有操作结束、关闭运行时和数据库、最后释放宿主租约。排空或安装器交接失败时，只能显式恢复先前宿主或保持关闭；绝不能让旧 Broker 继续访问已开始更新的数据库。

稳定错误码必须包含是否可重试和可执行建议。审计可关联 `requestId`、调用方、工具、范围、摘要和结果，但不得记录邮件正文、附件、OAuth token、API key 或密码。

## 相关文档

- [运行时](runtime.zh-CN.md)
- [工具](tools.zh-CN.md)
- [权限与确认](permissions.zh-CN.md)
- [会话](conversations.zh-CN.md)
- [安全](security.zh-CN.md)
- [RAG 架构](../rag/architecture.zh-CN.md)
