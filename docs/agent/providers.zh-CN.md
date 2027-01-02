# Provider 能力声明

## 选对模型

在「设置 → 语言模型」添加模型。每种角色决定它可以承担哪些任务。

| 角色 | 可用位置 | 选择方式 |
| --- | --- | --- |
| `chat` | 邮件助理、普通对话、起草、翻译、润色和自动回复判定 | 可设为默认模型。工具和图片支持取决于模型能力 |
| `decision` | 自动回复初筛 | 在自动回复设置中选择 System One / Jev。起草另选对话模型 |
| `interactive-chat` | 普通对话中的手动文本聊天 | 在输入框下方选择 ChatGPT 订阅模型。无法设为默认或用于后台任务 |

### 用 Jev 筛选来信

添加 TypeSafe System One，填写服务地址 `https://api.typesafe.ai/v1`、模型名（例如 `jev-latest`）和 API Key。连接检查会用保存的模型发送一条简短的测试问题。使用云端模型处理邮件前，分别检查判定模型和起草模型的邮件内容授权。

代理可能共用一个模型列表，却给判定和聊天提供不同的基础地址。例如，若代理的判定接口是 `/zen/v1/systemone`，聊天接口是 `/v1/chat/completions`，请分别在 System One 和 OpenAI 兼容模型中填写以 `/zen/v1` 和 `/v1` 结尾的地址。应用会自动追加各自的接口路径。遇到 404 时，先核对代理提供的路径。即使地址是 `localhost`，代理也可能将邮件内容转发到云端。

在[自动回复设置](../AUTO-REPLY.zh-CN.md)中选择判定模型、起草模型和监控账户。应用用两个 [Noul 问题](https://docs.typesafe.ai/primitives/noul)分别评估回复价值和敏感性。回复价值达到所选阈值（默认 0.7）才起草。敏感概率达到 0.5 或命中本地敏感词时，确认框都会标记敏感。结果缺失或类型错误时停止本次起草。

### 使用 ChatGPT 订阅

1. 在「ChatGPT 订阅（预览）」选择「连接 ChatGPT 账户」，用系统浏览器完成授权。账户须获准使用订阅额度。
2. 选择「获取可用模型」，从当前账户的列表中选择模型，再点「添加聊天模型」。
3. 打开工作区，切换到「普通对话」，在输入框下方选择订阅模型后发送文本。若授权过期，在原账户上点「重新连接」。

此接入使用 [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source)。当前客户端按手动文本聊天实现，不会自动调用邮箱工具、MCP 或后台自动回复。登录使用浏览器授权，凭据加密保存在本机。切换账户后请重新获取该账户的模型列表。

## OpenAI 兼容端点

OpenAI-compatible 请求路径只读取一张能力声明表（`apps/server/src/agent/vendor-adapters.ts` 的 `providerVendorCapabilities`）：

- `reasoningField`：流式 delta 中承载原生 reasoning 的字段，或 `none`。
- `replayReasoning`：是否允许把历史 reasoning 回放给模型。

匹配只看端点的 **hostname**（等值或点号后缀），从不看模型名。

## 已知取舍

- 代理端点上的 OpenAI o 系列模型走 generic：会读取并回放 `reasoning_content`。官方 `api.openai.com` 相反：不读取、不回放。
- 模型名自称 `qwen`、`deepseek` 但主机未知时走 generic。这是有意为之：模型名无法证明端点实际实现的 wire contract。
- 看起来像官方的域名（如 `openai.com.proxy.example`、`api.openai.com.proxy.example`）不会被当成官方。
- `Azure OpenAI` 通过 `*.openai.azure.com` 后缀匹配。

## 修改方式

新增厂商时只添加声明行，不要恢复 `model.includes(...)` 或按模型名分支。若某个端点确实不返回 `reasoning_content`，把该声明的 `reasoningField` 设为 `none` 并关闭回放。

## 多协议思考链与签名回放

工具调用轮中的思考内容与校验签名按各协议要求捕获并回放：Gemini 单独分离 `thought` 文本并回放 `part.thoughtSignature`（同时映射 `thinkingConfig`）；OpenAI 兼容端点保留并回放 `extra_content.google.thought_signature`（同时映射 `reasoning_effort`）；Anthropic 在 `tool_use` 前回放 `thinking` / `redacted_thinking` 并按预算抬升 `max_tokens`；OpenAI Responses 回放 `reasoning` 项（并将非图片文档映射为 `input_file`）及 `reasoning.effort`。选中「自动」挡位时不发送显式思考强度字段。
