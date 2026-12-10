# Provider capability declarations

The OpenAI-compatible request path reads a single capability table (`providerVendorCapabilities` in `apps/server/src/agent/vendor-adapters.ts`):

- `reasoningField`: the streaming-delta field carrying native reasoning, or `none`.
- `replayReasoning`: whether historical reasoning may be replayed to the model.

Matching uses the endpoint **hostname** only (equality or dot-suffix), never the model name.

## Known tradeoffs

- OpenAI o-series models behind a proxy endpoint are generic: `reasoning_content` is read and replayed. The official `api.openai.com` is the opposite: neither.
- A model named `qwen` or `deepseek` on an unknown host is generic. This is intentional: a model name cannot prove the endpoint's wire contract.
- Lookalike hosts (`openai.com.proxy.example`, `api.openai.com.proxy.example`) are not treated as official.
- Azure OpenAI matches by the `*.openai.azure.com` suffix.

## How to change

Add a declaration row; do not reintroduce `model.includes(...)` or model-name branches. When an endpoint truly does not return `reasoning_content`, set `reasoningField` to `none` and turn replay off.
