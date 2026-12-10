# Responses reasoning / item id 探针结论

状态：**BLOCKED — 本环境无可用凭证，未实测。**

任务 T4.1 要求先实测再实现。仓库与当前运行环境都没有 Responses 端点的凭证，脚本按约定以退出码 2 结束；因此 T4.2（契约字段）与 T4.3（回放实现）**没有开工**，避免写入猜测出来的协议假设。

原生 OpenAI Responses 支持按顺序回传前一请求的输出项，无状态调用可申请加密推理内容。项目的 Responses 配置也接受其他兼容端点，仍需确认它们可用的回放字段与流式事件。[OpenAI 推理指南](https://developers.openai.com/api/docs/guides/reasoning)

## 复现步骤

探针脚本 `scripts/probe-openai-responses-reasoning.mjs` 按仓库既有规则（`.gitignore` 的 `scripts/probe*.mjs`）不入库，只存在于本地工作区；复现前请先确认该文件存在。

```powershell
$env:NAMI_PROBE_RESPONSES_ENDPOINT = "https://api.openai.com/v1"
$env:NAMI_PROBE_RESPONSES_API_KEY = "<真实 key，不要提交>"
$env:NAMI_PROBE_RESPONSES_MODEL = "<支持 reasoning 的模型>"
node scripts/probe-openai-responses-reasoning.mjs
```

## 需要记录的三件事

1. `output[].type` 是否包含 `reasoning`，以及 reasoning item 是否带 `id`、`encrypted_content`、`summary`。
2. `function_call` 的 `id` 与 `call_id` 是否都存在（回放需要哪一个）。
3. 把 reasoning item 原样放回 `input` 并附加 `function_call_output` 后，请求是否被接受；若被拒绝，错误码与信息原文。

## 已知边界

- 探针只针对 OpenAI Responses 兼容端点。其它厂商由各自的 adapter 能力声明决定，不共享这套字段。
- 在拿到结论前，`providerChatMessageSchema` 不新增 `reasoningItem`，`toolCallSchema` 不新增 `providerItemId`，`openai-responses-provider` 的 `responsesInput` 保持只回放 `call_id`。
- 探针脚本不写任何本地状态，也不记录请求体到磁盘；凭证只从环境变量读取。
