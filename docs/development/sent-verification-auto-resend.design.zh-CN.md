# 发件核验增强与「核验后窄口自动重发」设计说明

状态：**F + E + A 已落地；第 4 步（自动重发）仅为本设计，未接线、无开关、无 schema 变更。**

适用范围：`apps/server` 发件台账（`outbound_submissions`）、发件任务（`tasks/kinds/send.ts`）、
IMAP 已发送核验（`sync-sent-verify.ts`）与发送状态弹窗（`SendingStatusModal.tsx`）。

## 1. 已落地部分（本次）

- **F 核验持久化与漏挂修补**
  - 三次 IMAP 核验（0s / 2s / 10s）的结论写入加密详情 `verification`（类型与规范化校验已拆至独立模块 `outbox-details.ts`）：
    `{ state: "unchecked" | "found" | "absent" | "unavailable", checkedAt, attempts, lastErrorCode }`；其中 `attempts` 在自动核验与手动核验之间累计，上限为 `100`。
    - `found`：写入结论并沿用 `markSubmissionConfirmed` 推进主状态（仅 `submitted` / `unknown_delivery` 会转为 `confirmed`，`failed` 保持不变）。
    - 每次核验都成功跑完但精确 Message-ID 未命中：`absent`。
    - 最后一次仍发生传输/IMAP 异常：`unavailable` + 脱敏归一化错误码（`mailErrorCode`），
      **绝不写入原始 `error.message`、密码、授权码或服务器原文**。
    - `abortSignal` 中止（应用关闭/测试取消）不落任何失败结论。
  - `send.ts` 两个 `unknown_delivery` 分支（SMTP 尝试超时竞态、模糊错误 catch）在抛出
    `TaskAbortError("unknown_delivery")` 前，best-effort 调用
    `deps.scheduleSentVerification(submissionId)`；调度失败不影响终态落库。
  - `updateSubmission` 重建加密详情时显式保留 `verification` / `diagnostic`，
    任何后续状态更新（confirmed/failed/…）都不会抹掉它们。
- **E 单条核验入口**
  - `POST /api/submissions/:id/verify-sent`：仅 IMAP，绝不调用 SMTP。
  - 三态业务结果统一 HTTP 200 返回：`found`（仅 `submitted` / `unknown_delivery` 经 `markSubmissionConfirmed` 推进为 `confirmed`；若当前记录为 `failed`，`markSubmissionConfirmed` 跳过状态转换，返回 `confirmed: false` 且 `verification.state: "found"`，主状态仍为 `failed`；若已为 `confirmed`，短路返回已持久化的 `checkedAt`）/ `absent` /
    `unavailable`（带安全 `code`，主状态不变）；参数错误 400、记录不存在 404、
    pending/submitting 等不可核验状态 409；同一记录核验进行中或 5 秒冷却期内返回 HTTP 429。
  - 前端「核查发件箱」按钮（原「同步发件箱」）改为先做单条精确核验，再刷新台账，
    行内与详情弹窗展示三态反馈；`failed` 状态也允许手动核验。
- **A 脱敏失败阶段**
  - 加密详情新增 `diagnostic: { code, smtpCommand?, phase? }`，`markSubmissionFailed` 支持接收可选 `diagnostic` 参数持久化该字段。
  - `phase` 白名单枚举：`connection` / `greeting` / `ehlo` / `auth` / `mail_from` /
    `rcpt_to` / `data_post_acceptance`。命令仅接受白名单 token（CONN/EHLO/AUTH/
    MAIL FROM/RCPT TO/DATA 等）归一化大写；无法可靠区分时宁可不填 phase。

主状态机 `deliveryStatus` 枚举未改；**无数据库 schema 迁移**，新字段只存在于既有加密详情 JSON。

## 2. 第 4 步设计：核验后窄口自动重发（未实现）

目标：仅对「服务器明确未受理」且「失败发生在受理前阶段」的 unknown 件，提供一次有界、
可解释、可被人工接管的自动重发，避免对「可能已受理」的邮件制造重复发送。

### 2.1 触发前置条件（全部满足才允许自动重发）

1. 台账状态为 `unknown_delivery`（或未来新增的等价窄口子状态），且
   `verification.state === "absent"`：至少完成一次（建议末次）IMAP 精确 Message-ID 核验，
   核验链路本身无异常。`unavailable` / `found` / 无核验结论 **一律不重发**。
2. 失败诊断满足「受理前」条件（A 提供）：
   - 允许的 phase：`connection`（仅限有明确连接拒绝/DNS/TLS 等证据，见下）、`greeting`、
     `ehlo`、`auth`、`mail_from`、`rcpt_to`；
   - **禁止** `phase === "data_post_acceptance"` 或命令为 `DATA` 后的任何模糊错误
     （最终响应可能在服务器已收信后丢失）；
   - `delivery-failure.ts` 现有 `CONN` 刻意排除规则保持不变：socket timeout/reset 发生在
     最终响应丢失窗口内时，即使 `absent` 也需更高置信度证据（见 2.2 宽限与复核）。
3. 同一台账记录、同一 RFC Message-ID、同一收件人列表与正文：只做「原任务 reopen」，
   **不生成新的 Message-ID**。无人值守的新 Message-ID 重发不在本设计范围。
4. 自动重发计数 `auto_resend_count < 1`（硬上限 1 次）；超过即转人工出口。
5. 处于硬时间窗内：建议从首次 `unknown_delivery` 落库起 **15 分钟**；窗口外不再自动动作。

### 2.2 时序与宽限

1. 首次落 `unknown_delivery` 后，沿用 F 的 0/2/10s 核验；若结论为 `absent`，不立即重发。
2. 进入 **30–60s 宽限**（建议 45s，可配常量，不开放用户开关），等待 Sent 副本延迟可见与
   服务器端事务最终态。
3. 宽限结束做 **末次复核**（IMAP 精确 Message-ID；必要时增加 `\All` 文件夹只读搜索作为
   旁证，但仍以 `\Sent` 精确匹配为准）：
   - `found` → 走 `markSubmissionConfirmed`，取消重发；
   - `absent` 且诊断仍满足 2.1 →  reopen 原任务一次（沿用原 Message-ID 与台账行）；
   - `unavailable` / 不确定 → 不重发，保持 unknown 并保留人工出口。
4. reopen 后的发送仍走现有 `sendMail` 与超时/模糊分类；若再次落入 unknown，
   **不再自动重发**（计数已耗尽），仅继续 F 的核验调度并提示人工。

### 2.3 互斥与人工出口

- 同一 `submissionId` 的核验任务与重发任务共用现有模块级去重 Map 思路，保证
  「核验中不重发、重发中不核验」；任务领取使用既有 `startSubmission` 的 pending→submitting
  CAS，避免多实例/多标签页重复执行。
- 用户在 UI 点击「创建新草稿」（人工接管）或取消/驳回任务（dismiss）后，
  自动重发计划必须立即跳过：以台账状态/任务状态为准，不依赖前端定时器。
- 耗尽上限、超出硬窗、末次复核不可用：发送状态弹窗保持现有「核查发件箱 / 创建新草稿」
  人工出口，不新增静默动作。
- 自动重发的每次决策（跳过原因/触发原因/末次核验摘要）应写入既有任务事件或加密详情的
  独立审计块（只放枚举码与时间戳，不写报文/凭据）。

### 2.4 未来持久化（需要 schema 版本迁移时的建议，本次不做）

若后续需要跨重启保存重发计划，建议在 `outbound_submissions` 增加可空列（schema v6 迁移，
沿用现有版本化迁移机制）：

- `verification_status TEXT`（与加密详情内 `verification.state` 同口径的可索引冗余）；
- `verified_at TEXT`；
- `auto_resend_count INTEGER NOT NULL DEFAULT 0`；
- `auto_resend_deadline TEXT`（首次 unknown + 15min）。

在迁移落地前，自动重发只能作为进程内调度存在，进程重启后不恢复计划（安全默认：宁可不动）。

### 2.5 测试清单（实现第 4 步时必须补齐）

- **正路径**：absent + 受理前 phase（如 `smtp_auth_failed` 不适用，应取 `mail_from`/
  `rcpt_to` 拒绝或明确连接拒绝）+ 宽限后末次 absent → 原任务 reopen 恰好 1 次，
  SMTP 调用使用同一 Message-ID，台账行不变。
- **受理后负测**：`data_post_acceptance` / DATA 后模糊错误，即使 absent 也 **0 次重发**。
- **核验异常负测**：末次复核 `unavailable`、IMAP 抛错、abort 触发 → 不重发、状态不变。
- **found 竞态负测**：宽限期内 Sent 出现副本（或 `markSubmissionConfirmed` 先发生）→
  取消重发计划，不产生第二次 SMTP 调用。
- **上限/时间窗**：`auto_resend_count >= 1`、超过 15 分钟硬窗 → 不重发，转人工出口。
- **幂等与互斥**：调度器重复触发、任务被多 worker 领取、核验与重发定时器重叠时，
  SMTP 调用总数仍为 1（CAS + 去重 Map）。
- **人工接管**：dismiss / 取消 / 手动创建草稿后，待执行的重发定时器被跳过且无 SMTP 调用。
- **重启语义**：无 schema 列时重启不恢复重发计划；有列后按 `auto_resend_deadline` 与
  count 恢复，过期/耗尽不动作。
- **隐私**：审计块与 `verification.lastErrorCode` 不含原始 error.message、密码、授权码、
  服务器响应原文；加密详情往返测试覆盖脏数据/旧数据缺字段时读取不抛错。

### 2.6 明确不做

- 不做「新 Message-ID + 原正文」的无人值守自动重发（重复邮件风险与线程断裂风险高）。
- 不在核验 `unavailable` 时重发（无法区分「未发送」与「已发送但查不到」）。
- 不引入用户可见的自动重发开关、频率配置或静默后台重试队列；第 4 步实现时也应保持
  窄口常量与人工出口，不扩展为通用重试系统（通用重试属于 B 方案，本次未批准）。
