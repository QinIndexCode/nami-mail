# 任务清单 — Agent 工具与提示词层重构（第 3 版）

约定：每个修复任务包含“反证”子步骤；反证结果记录到 PR。

## P0-1 预算来源「配置 ∪ 能力」
- [x] T1.1 `context-budget.ts` 新增 `resolveContextBudget`（配置→能力→兜底 32_768/4_096，含收敛）。
- [x] T1.2 `adapterFor` 仅在已配置时传窗口/输出；新增 `capabilitiesFor`（异常返回 undefined）。
- [x] T1.3 `providerSummary` 只回显已配置值。
- [x] T1.4 `run-engine.ts` 用 `resolveContextBudget` 驱动预算。
- [x] T1.5 Web `settings-models.ts` 新建默认改空、编辑去掉 `?? 8192/2048`；`SettingsModelProviderDialog.tsx` 占位 + locales；更新 `SettingsModelsSection.test.tsx` 并新增“不回写”断言。
- [x] T1.6 测试（配置/能力/兜底三态 + 未配置走能力）与反证。

## P0-2 先剪枝后截断 + batch_get 聚合上限
- [x] T2.1 新增并单测 `truncateToTokens`；`pruneToolOutput` 字符串分支复用它。
- [x] T2.2 新增 `shrinkToolOutput`：数组整项保留 + `_pruned`；对象逐字段处理，禁止整对象 stringify，顶层标量必留。
- [x] T2.3 `run-engine.ts` 统一走 `shrinkToolOutput`，保留 safety-limit 跳过。
- [x] T2.4 `batch_get` 增 `MAX_BATCH_MESSAGES_TOKENS=1_500`；三档处理（完整 / 仅清 text+bodyTruncated / 整条省略），新增 `truncated`、`omittedBodyCount`、`omittedMessageCount`；省略时绝不输出半截 DTO。
- [x] T2.5 同步 `externalMessagesBatchGetOutputSchema`、`docs/EXTERNAL-MAIL-INTERFACE.*`、`external-mail.test.ts`。
- [x] T2.6 构造“外层预算 < 1_500”fixture，断言最终 token 与 `omittedBodyCount`/`omittedMessageCount` 仍在；另覆盖“元数据自身超限”。
- [x] T2.7 测试与反证。

## P0-3 工具集降级 + 128 校验
- [x] T3.1 新增 `tool-budget.ts`：核心读清单、`rankToolsForBudget`、`selectToolsWithinBudget`、`MAX_PROVIDER_TOOLS=128`；另含 `planToolBudget` 与 `visibleToolsForTurn`（为满足 `run-engine.ts` 行数棘轮而拆出）。
- [x] T3.2 `run-engine.ts`：先用不含工具清单的基础 prompt 判定“消息本身超窗”；再由 `planToolBudget` 用全量名字建 prompt 估算 → 选工具 → 用降级后名字重建并重估 → 只减不增收缩；`toolBudget = requestBudget - messagesTokens - 200`。
- [x] T3.3 空集时 `allowToolCalls=false` 并继续；发 `status.tools_budget_degraded`；`allowedToolNames` 等于降级后集合；system 的 Available tools 与最终集合一致；P0-2 预算用最终集合重算。
- [x] T3.4 改写 `agent-provider-context.test.ts` 1000/256 用例为“消息超窗”；新增“大窗口工具超预算降级继续”“无工具仍完成”“降级掉落的工具调用被拒”三条。
- [x] T3.5 新增 `agent-tool-budget.test.ts`；测试与反证（反证：关闭降级、去掉 128 截断、`allowedToolNames` 用降级前集合，均变红）。

## P0-4 Responses reasoning / item id 回放
- [x] T4.1 新增并执行 `scripts/probe-openai-responses-reasoning.mjs`（无凭证退出码 2），结论写入 `probe-responses-reasoning.md`。
- [x] T4.2 **BLOCKED（本环境无凭证）**：按规格不扩展契约，避免写入猜测协议。
- [x] T4.3 **BLOCKED（同 T4.2）**：未实现收集与回放。
- [x] T4.4 **BLOCKED（同 T4.2）**：测试与反证待探针产出结论后补做。

## P0-5 工具输入错误附带 issue.path
- [x] T5.1 `tool-registry.ts` 输出 `at <path>: <code> [expected ...]`，不回显 `issue.message`，限 3 条 / 300 字。
- [x] T5.2 测试：路径存在 + 敏感值不出现；反证（改回通用文案即变红）。

## P1-1 跨轮工具证据持久化
- [x] T6.1 新增 `tool-evidence.ts`（仅元数据摘要 + 不可信标注 + 渲染）。
- [x] T6.2 `AgentMessage` 增可选 `toolEvidence`；**改 `conversationMessages()` 白名单**；Web `agentTypes.ts` 同步。不改 `schemas.ts`/`record-envelopes.ts`。
- [x] T6.3 `run-engine.ts` 收集、落盘、仅渲染紧邻上一轮，继承 revoke 与云授权过滤。
- [x] T6.4 新增 `agent-tool-evidence.test.ts`（无正文、注入无效、revoke/授权不渲染、重载仍在）；反证。
- [x] T6.5 文档写明限制与 `tool-call`/`tool-result` canonical 演进路径。

## P1-2 提示词重组
- [x] T7.1 工具选择知识集中到 `## Tool strategy`，删除复述描述的重复句子。
- [x] T7.2 read-only 按 `availableToolNames` 条件化写工具指导（不举例 batch_get）。
- [x] T7.3 易变块后置（时间/工具清单/附件/memory/命令）。
- [x] T7.4 RAG 改独立 system 消息（不改 user），保留 untrusted 与“非用户指令”；补四家适配器形状用例。
- [x] T7.5 新增 `agent-prompt-shape.test.ts`、更新 `agent-service-rag.test.ts`；反证。
- [x] T7.6 中英文文档同步。

## P1-3 确认语义统一
- [x] T8.1 盘点确认判定调用点。
- [x] T8.2 `permissions.ts` 导出 `requiresUserConfirmation(descriptor, accessLevel)` 与 `mayRequireConfirmation(descriptor)`，替换两处；不新建模块。
- [x] T8.3 新增 `agent-confirmation-semantics.test.ts`（4 组合 + payload）；现有确认用例全绿；反证。
- [x] T8.4 文档注明 `policy=never` 的 `irreversible` 前向兼容注意事项。

## P1-4 vendor adapters 收敛为能力声明
- [x] T9.1 声明表仅含 `reasoningField`/`replayReasoning`；hostname 等值/后缀匹配，删除 model 名匹配。
- [x] T9.2 一次性完成声明表驱动 `extractReasoning` 与 `reasoningContent` 回放。
- [x] T9.3 更新 `docs/agent/providers.*`；测试（官方 o3 不回放、未知主机 o3 回放、deepseek 回放、代理域名不误判）与反证。

## P1-5 MCP 冲突与 schema 降级可见
- [x] T10.1 `McpToolAdapterOptions` 增可选 `report` 与 `reservedNames` 并原地填充；返回类型不变；manager 传入注册表已有名，`register` 失败计入 `dropped(collision)`。
- [x] T10.2 `renamed` 仅在 `used.has(candidate)` 进入冲突循环时通过可选回调记录（超长截断不算）；开放 schema 不记降级。
- [x] T10.3 `mcp-server-manager.sync()` 扩展 `AgentMcpSyncReport.registration`，`run-engine` 用现有 status 提示。
- [x] T10.4 测试（改名/丢弃/降级/开放 schema 不误报/常规前缀不记 renamed）与反证。

## 最终验证与交付
- [ ] V1 定向 + 全量：server / agent-contracts / agent-core / web。
- [ ] V2 `npm run typecheck`。
- [ ] V3 `npm run lint`。
- [ ] V4 从 `main` 切 `refactor/agent-tool-prompt-layer`，分组提交。
- [ ] V5 推送并开 PR 指向 `main`（不合并、不批准、不推 main），附测试/反证/探针结论与遗留分歧。
