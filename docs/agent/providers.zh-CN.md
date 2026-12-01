# Provider 能力声明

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
