# Mail Assistant Usage Guide (NamiMail Agent)

[简体中文](usage.zh-CN.md) | [Model configuration](providers.en.md) | [Architecture](architecture.en.md)

NamiMail Agent is the built-in mail AI workspace: local retrieval, source citations, and draft management within an explicit account scope. Before using it, [configure at least one usable model](providers.en.md).

## Conversations

- **New conversation**: create one from the workspace header; a new conversation prefers the default model.
- **Search / rename / delete**: the conversation list supports search; rename is an inline edit that saves directly, while delete requires a second confirmation.
- When no model is configured or the model service is unavailable, the conversation and your input are preserved with a recoverable next step; a provider timeout is never shown as completion.

## Mail Scope

Choose a scope before asking. The scope defines which mail the assistant may retrieve and which tools it may call:

| Scope | Meaning |
| --- | --- |
| All accounts (`all_accounts`) | Analyzes mail across all configured accounts; suitable for cross-account summaries |
| Selected account (`selected_account`) | Analyzes only the currently active/selected account; does not require selecting a specific message |

Legacy `current_message` / `current_thread` scopes stored in old conversations fold back to their owner account when reopened; the current picker offers only "All accounts" and "Selected account".

Mail outside the scope is never retrieved or sent; content sent to cloud models is always bounded by the selected scope.

## Asking and Generation

- Type a question and send; click **Stop** while generating.
- Adjust **thinking effort** to the right of the model selector below the composer (defaults to **Auto**, omitting the effort field from requests; stops adapt to the selected provider protocol, and the control is hidden on Ollama and ChatGPT plan).
- You can **attach files** as conversation context: when selecting a multimodal-enabled model, the file picker adaptively supports images (PNG/JPEG/GIF/WEBP) and PDF documents, displaying dedicated file type badges inside the composer; removing an attachment takes it out of the context.
- **Local endpoint** means Nami Mail connects to a service on this device. Check its forwarding settings before using real mail. A local proxy may send requests to the cloud.
- For direct cloud connections, the model receives only text you type until you grant access to mail. After consent, mail content stays within the selected scope.
- Sending mail and high-risk operations always require your confirmation.

## Source Citations

When the assistant cites mail, the reply shows a **Source mail** panel that can be expanded to view the cited message, subject, and sender. Retrieval uses the locally encrypted RAG index and covers only mail within the conversation scope.

## Drafts and High-Risk Operations

- The assistant can create and edit drafts within scope; sending always reuses the existing mail service's idempotent submission semantics.
- Write operations (send, delete, etc.) show a **Confirmation required** dialog before execution: you can **Approve** or **Reject**; confirmations expire, and an expired confirmation does not execute the operation.
- After a rejection or expiry, the reply clearly shows "This operation was not executed."

## Recovery

- When no model is configured, mail content is not authorized, or a provider health check fails, the UI preserves the conversation with a recoverable hint.
- If streaming is interrupted, retry; "Assistant temporarily unavailable" means the local service is unreachable, so confirm the app is still running.

## Related Documentation

- [Model provider configuration](providers.en.md): interface types, API keys, and cloud mail-content consent.
- [Built-in tools catalog](tools.en.md): permission and confirmation policy for every built-in tool; in the app, Settings → Agent Tools lists and searches them by domain and shows which writes the current level locks or asks to confirm.
- [Connecting external MCP servers](mcp-servers.en.md): extending the assistant with external tools.
- [Conversations and context](conversations.en.md), [Permissions](permissions.en.md), and [Security](security.en.md): context construction and execution boundaries.
