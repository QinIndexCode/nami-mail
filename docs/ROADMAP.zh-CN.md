# 路线图（Roadmap）

本文档记录已规划但尚未排期（backlog）的功能。已排期的功能请以 CHANGELOG 的 [Unreleased] 区块为准。

## Microsoft 邮箱 OAuth 内置授权（Outlook / Hotmail 接入恢复）

**状态**：阻塞中（2026-10-01）。详情、恢复路径与验收标准见 [issue #120](https://github.com/QinIndexCode/nami-mail/issues/120)。

**现状**：微软已于 2024-09 关闭 Outlook.com IMAP/SMTP 基础认证（普通密码与应用密码均被服务器拒绝），OAuth 是唯一接入方式；当前构建未内置 OAuth client ID，默认安装无法添加 Outlook / Hotmail 账号。开发者侧注册 Azure 应用需绑卡（万事达/Visa），为当前阻塞点；前端已对该状态做诚实说明。

**恢复步骤**（拿到 client ID 后一次性完成）：注册公共客户端应用（平台"移动和桌面应用程序"，回调 `http://localhost/api/oauth/microsoft/callback`，开启"允许公共客户端流"）→ 把应用（客户端）ID 填入 `apps/server/src/config.ts` 的 `builtinMicrosoftOAuthClientId`（机制已就绪，env 覆盖优先）→ 同步恢复三处"暂未开放"文案（zh/en）→ 门禁 + 实景验证后发布。

**边界**：个人账号无用户数上限；企业账号在完成 Publisher Verification（免费）前需管理员租户级同意。Gmail 侧受限范围有 Google 100 测试用户上限 + CASA 安全评估门槛，另行决策。

## 图片上传 / 多模态（vision）支持

**状态**：已完成（2026-10，PR #148 合入 main）。支持 OpenAI、Gemini、Anthropic 与 Ollama 多模态视觉传输、模型配置面板开关与纯文本/多模态动态附件校验过滤。

**目标**：用户在写邮件/Agent 对话中可上传图片，模型以视觉方式理解（如分析截图、发票、扫描件），并可结合图片起草回复。

**关键设计要点**（来自前期调研）：

- **vision 判定**：采用**显式开关**——模型配置（ProviderConfiguration）新增 `vision: boolean`，用户在新增/编辑模型时勾选"多模态模型"后才允许上传图片。不做模型名自动探测（不可靠）。
- **契约扩展（最小侵入）**：
  - `ProviderChatMessage` 的 `content` 扩展为联合类型 `string | ProviderContentPart[]`（包含 `text`、`image_url`、`document` parts 形态），纯文本字符串与历史消息完全向下兼容。
  - `providerCapabilitiesSchema` / 模型配置扩展 `modalities` 多模态能力描述。
- **各 provider 适配器转换**：
  | 适配器 | 转换目标 |
  |---|---|
  | OpenAI Responses | `input_image: { image_url }` |
  | OpenAI Chat Completions | `image_url` content part |
  | Gemini | `inline_data: { mime_type, data }` |
  | Anthropic | `image` source part |
- **前端**：`fileProcessor` 支持图片（读取 → 压缩 ≤1.5MB → base64 data URL）；composer 附件按钮在 vision 模型下可选图并显示缩略图；已附图片在消息气泡中展示。
- **限制**：单张 ≤1.5MB（压缩后）、每次 ≤4 张。
- **隐私**：图片 base64 会发送给云端模型，属于外部泄露范畴，需沿用现有门控/用户明确意图确认。
- **实施顺序建议**：先支持 OpenAI-compatible + Gemini（图片 API 最标准），Anthropic/Responses 后补，降低首轮风险。

## 错误日志落盘（feedback 支持日志粘贴的前提）

**状态**：部分完成。打包桌面已把启动阶段、崩溃、未处理拒绝与子进程 console 输出镜像进 userData 下的有界诊断文件（`startup-log.jsonl`、`startup-timings.json`、`runtime-log.jsonl`），数据目录另有有界的 `startup-request-log.jsonl`；仍缺的是面向用户的错误历史、日志查看与导出入口，因此反馈引导目前仍是"问题描述 + 截图 + 复现步骤"。若补上前端可查看/复制的日志历史，反馈引导可升级为"粘贴错误日志"。边界见[已知限制](development/known-limitations.zh-CN.md)第 11 条。

## 阅读区 AI 快捷入口（AI 总结 / AI 起草回复）

**状态**：已完成（2026-10）。升级阅读区按钮为「AI 总结」（自动挂载结构化引用 + `/summary` + 自动触发发送）；更多操作中提供「AI 起草回复」（挂载引用 + 预填 `/draft ` + 待用户审阅）；抽取 `readerAiActions` 与 `useInitialPrompt` 保持核心主文件行数纯净。

**目标**：阅读邮件时一键让 Agent 处理当前邮件，落进 Agent 工作台时**引用已挂好、指令已填好**。

**形态结论**（评估后刻意偏离"发一条模板用户信息"的直觉做法）：

- **复用结构化引用，不用模板句**：`currentMessage` → 引用 chip → 请求体 `references` 字段 → 服务端 `[REFERENCED MAIL n]` 注入（`agent-service.ts` 的 `referenceBlockFor`）。模板句会把结构化信息降级成自然语言，随语言/模型漂移。
- **复用既有 slash 命令**：总结用 `/summary`，起草回复用 `/draft`（`packages/agent-contracts/src/agent-commands.ts`），不新增需要维护的提示词文案。
- **总结可自动发送，起草回复只预填**：`mail.summarize` / `messages.get` 是只读工具、无确认卡，点击"AI 总结"本身即授权；`/draft` 产出草稿，发信走另一条确认链路（`AgentConfirmationCard`，默认 `send-confirmed`），自动发送会越过用户审阅这一步。
- **入口不平铺**：阅读工具栏已有 11 个控件且 ≤620px 窄窗吃紧，因此升级现有通用 `agent-launch-button`（`App.tsx`）为语义化的"AI 总结"，"AI 起草回复"放进既有"更多"菜单。
- **落地前置**：阅读区内联在 3818 行的 `App.tsx` 且无独立测试，需先把「意图 → 预置文本 / 是否自动发送」抽成纯函数并单测（照 `slashMenu.ts` / `contextMenu.ts` 模式），再接线。
- **缺口**：`AgentWorkspace` 目前无 `initialPrompt` / 自动发送 intent 能力（只能种引用 chip），需新增 prop。
- **约束**：新增文案必须同步 `zh-CN.json` + `en-US.json`（CI 的 `build-locale-catalog --check` 强制）。

## 写邮件弹窗支持展开为整页（混合模式）

**状态**：已确认方向，未排期（2026-09-27 交互评审提出）。

**目标**：撰写弹窗默认保持覆盖层形态（保留收件箱上下文、适合快速回复），在弹窗头部提供"展开为整页"切换，复用阅读视图已有的整页 + 返回箭头壳层，满足长文写作的沉浸需求。从阅读视图回复时保持覆盖层形态（上下文即当前邮件）。

**要点**：ComposeModal 增加尺寸状态与两档 CSS 布局；dialogRouting 的 Escape/焦点链基本不动；草稿内容需跨视图切换存续；移动端沿用弹窗形态。

## 界面与体验优化（2026-09-10 审计产出，分批推进）

**状态**：已确认方向，第一批已排（见下方候选）。

> **规则已文档化**：视觉基线见 [设计规范](DESIGN-SYSTEM.zh-CN.md)（阅读字宽、圆角、阴影、字号、行高、配色饱和度、交互五态、
> 收敛清单）。新增或修改样式前先读该文档；需要新增档位时同步更新它。

**已完成（2026-09-10，Batch Y/Z/AA）**：日历六色 token 化并补深色覆盖；半径 token 化（`var(--radius-*)` 引用 2 → 约 179 处，数值零变更，
并补掉 3 处漏网字面量）；阅读区居中块统一 `--measure`（~~原记统一为 672px~~ **已复核 2026-10-07：实际值为 `--measure:960px`**（`styles/tokens/variables.css:56`），且全仓当前只有 `.mail-text` 一处使用；「五个居中块统一」的设计已被推翻，该数字口径不再成立）；正文行高 1.85 → 1.7；
补齐孤儿类名 `.sync-progress-banner` 样式；**对比度基线**：按 WCAG 4.5:1 修掉两个浅色 token（`--text-faint` `#727279`→`#66666c`、
`--warning` `#b67816`→`#9a6510`）；**可执行基线落成**（`themeContrast.test.ts` 8 条 + `designTokens.test.ts` 10 条，后者含债务棘轮，
只许下降，并阻止新增越界值）。

**视觉一致性**（历史 `apps/web/src/styles.css` 16,900 行审计结论，现已拆分为 `styles/` 下 30 个子模块，总行数由 `styles-size.test.ts` 聚合棘轮门禁管控）：

- ~~硬编码颜色绕过 token：日历色板 6 色未 token 化且深色主题无覆盖~~ **已完成**（Batch Y）。
- ~~半径碎片化：至少 15 个不同值，而 token 只定义 `--radius-sm/md/lg`~~ **已完成数值归一与 token 化**（Batch Y/Z：`var(--radius-*)` 引用 2 → 约 179 处）；越界值仍以棘轮预算约束，待并档。
- ~~阴影硬编码：一次性高度阴影跨层级混用~~ **已完成**（Batch AC）：25 处候选里 12 处折进 `--shadow-raised`/`--shadow-sm`，另删 2 条多余深色覆盖；**高度阴影字面量现为 0**（余 18 处状态光晕 + 2 处原生滑杆细节，均属文档化豁免类别）。
- 字号碎片化：~~约 13 个值（含 `11.5px` 小数）~~ **已复核（2026-10-07）：`apps/web/src/styles/**` 中已无任何半像素 font-size**，该条已不成立；字号档位收敛情况需重新统计后再决定是否立项。
- ~~间距偏离 4px 栅格：最突出是 `7px` / `9px`（合计 100+ 处）~~ **已完成**（Batch AD）：7px/9px 归零，间距目标修正为 2px 子栅格，其余奇数值由棘轮预算锁定。
- ~~32 处 `!important` 中约 6 处冗余；42 处 `outline:none` 需逐条确认有 focus ring 配对~~ **已完成**（Batch AD）：可静态证明冗余的 1 处 `!important` 已消除，其余 53 处由棘轮锁定；未配对 `outline:none` 由自动化测试锁定为 0。
- ~~**孤儿类名**：`sync-progress-banner` 在 `App.tsx` 使用但样式文件中完全无对应规则。~~ **已复核（2026-10-07）：该类名已存在规则**（`styles/features/mail.css:786` 与 `styles/base/responsive.css:642`），本条与上方「已完成」段自相矛盾，现予撤销。
- 已有良好基础：`prefers-reduced-motion` 覆盖 9 处、`:focus-visible` 56 处、tone 色已在深色下覆盖。

**性能**（审计结论，按收益/工作量排序的上位项）：

- ~~列表接口对每页返回完整 `htmlBody`，IPC 体积大（详情正文随列表一起传）。~~ **已完成**：列表行以 `{ body: false }` 返回，正文只在打开阅读区时单独取（`apps/server/src/routes/messages.ts`）。
- ~~`/api/stats` 的徽标统计用全表 `SUM(CASE ...)`，`flags_json LIKE '%\Seen%'` 不可走索引，且缺少派生列索引。~~ **已完成**：侧边栏徽标改由 `folder-counts.ts` 的派生查询与 `idx_messages_unseen_by_folder` 部分索引提供，`/api/stats` 直接调用 `mailboxBadges`。
- 列表每页仍重算一次不带游标的 `COUNT(*)`（`routes/messages.ts` 的 `countMessageRows`），首屏之后可复用首屏 total。
- ~~列表排序用 `ORDER BY COALESCE(sent_at, created_at)` 表达式，无法用 `idx_messages_sent_at`；分页为 `LIMIT/OFFSET` 深分页。~~ **已完成**：已重构为 keyset 游标分页（`message-cursor.ts`、`message-list-indexes.ts`，游标字段为 `cursor`），支持百万级行数 O(1) 连续翻页，消除了深分页性能损耗。
- 每请求重复 `db.prepare(...)`，无语句缓存。
- `App.tsx` 首屏已并行（`Promise.all`），无需改动。

## 其他 backlog 候选（来自 0.3.0 前端调研，未排期）

- ~~Compose 富文本（Markdown 工具栏或 contentEditable + GFM 预览）。~~ **已完成（0.7.0）**：支持 GFM 排版、快捷工具栏与实时预览。
- ~~Compose 全屏/放大编辑模式。~~ **已完成（0.7.0）**：撰写弹窗最大化时提供左右实时分屏。
- 窄窗口下设置页的分组跳转导航（当前 ≤760px 时左侧导航隐藏）。
- 邮件列表行内快速操作的触屏/键盘可达性改进。

> 勘误（2026-09-09）：原列在此处的「收件人建议的完整键盘导航（方向键 + Enter 确认）」
> 已随键盘可达性批次完成——ComposeModal 收件人建议具备完整 combobox 语义与
> 方向键/Enter 交互（见 `ComposeModal.test.tsx`），故从 backlog 移除。
