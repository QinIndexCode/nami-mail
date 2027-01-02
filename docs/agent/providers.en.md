# Provider capability declarations

## Choose a model

Add a model under **Settings → Language Models**. Each role determines which tasks the model can handle.

| Role | Available for | Selection |
| --- | --- | --- |
| `chat` | Mail assistant, Chat, drafting, translation, polishing and auto-reply screening | Can be the default. Tool and image support depend on the model |
| `decision` | Auto-reply screening | Select System One / Jev in auto-reply settings and choose a chat model for drafts |
| `interactive-chat` | Manual text conversations in Chat | Pick a ChatGPT subscription model below the composer. It cannot be the default or run background tasks |

### Screen mail with Jev

Add TypeSafe System One with the base URL `https://api.typesafe.ai/v1`, a model name such as `jev-latest`, and an API key. The connection check sends a short test question to that model. Review cloud mail consent separately for the screening and drafting models.

A proxy can share a model list across different base URLs. For example, if it exposes `/zen/v1/systemone` and `/v1/chat/completions`, use a base URL ending in `/zen/v1` for System One and `/v1` for OpenAI-compatible chat. Nami Mail appends each API path. If you get a 404, check the routes your proxy exposes. Even a proxy on `localhost` may forward mail content to the cloud.

In [auto-reply settings](../AUTO-REPLY.en.md), choose the screening model, drafting model and accounts to monitor. Two [Noul questions](https://docs.typesafe.ai/primitives/noul) estimate whether a reply is useful and whether the content is sensitive. Drafting starts at the configured reply threshold (0.7 by default). A sensitivity probability of at least 0.5 or a local keyword match flags the confirmation. Missing or mistyped answers stop drafting for that message.

### Use your ChatGPT plan

1. Choose **Connect ChatGPT account** in the ChatGPT plan preview and authorize in the system browser. The account must have permission to use its plan.
2. Choose **Get available models**, select a model from the account's list and click **Add chat model**.
3. Switch to **Chat** in the workspace and select the subscription model below the composer before sending text. If authorization expires, reconnect the original account.

Nami Mail uses [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) for manual text chat. Mail tools, MCP and background auto-replies are unavailable with this role. Browser authorization stores encrypted credentials locally. Refresh the model list after switching accounts.

## OpenAI-compatible endpoints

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

## Multi-protocol thinking and signature replay

Reasoning blocks and verification signatures produced during tool turns are captured and replayed per protocol: Gemini separates `thought` text and replays `part.thoughtSignature` (mapping `thinkingConfig`); OpenAI-compatible endpoints preserve and replay `extra_content.google.thought_signature` (mapping `reasoning_effort`); Anthropic replays `thinking` / `redacted_thinking` before `tool_use` and raises `max_tokens` to fit the thinking budget; OpenAI Responses replays `reasoning` items (and maps non-image documents to `input_file`) plus `reasoning.effort`. Choosing **Auto** omits the explicit effort field.
