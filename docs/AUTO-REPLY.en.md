# Auto-Reply

[简体中文](AUTO-REPLY.zh-CN.md) | [English](AUTO-REPLY.en.md)

Auto-reply is an opt-in, per-account feature of Nami Mail. After a sync pass, newly arrived inbox mail passes a set of local offline rules; surviving candidates are then evaluated by a model, which drafts a plain-text reply. Agent-drafted replies always require your approval in a confirmation dialog before anything is sent; template mode can opt out of that confirmation per template. Configure it under **Settings → Agent → Auto-reply**.

## Enabling and Account Scope

- After **enabling auto-reply**, pick which accounts to monitor — an empty list means the feature never runs.
- The **daily reply limit** caps how many auto-replies each account may send per day (default 30, range 0–500).
- **The day boundary is UTC**: "per day" means UTC 00:00 to the next UTC 00:00, not local midnight. The delivery ledger stores `occurred_at` / `submitted_at` as ISO-8601 UTC strings and the quota compares their date prefixes, so every timezone shares the same reset point and no conversion of historical rows is needed; each account is counted independently.
- **What counts against today's budget**: replies already sent today; `pending` / `submitting` reservations that can still send (including a backlog from a previous day that the recovery loop will submit today); and replies submitted today that reconciliation has not resolved yet. An older `unknown_delivery` releases its slot because the engine never resends it automatically; an unknown delivery created today still counts because it may already have been sent.

## Reply Modes and Dual Models

- **Agent drafting (llm mode)**: a model decides whether the incoming message deserves a reply and drafts it. The **screening model** and the **drafting model** can be configured independently (empty means the default provider) — for example, a fast lightweight model for screening and a stronger model for drafting.
- **Pure decision-model screening (System One / Jev)**: the screening model may also be a pure decision model (the System One kind in the model provider settings). It never generates text; instead it answers typed questions ("worth replying", "is sensitive") and returns calibrated probabilities. The decision stage picks its strategy from the provider's own capability — native typed questions when available, otherwise the chat-model JSON prompt. The drafting model must still be a chat-role model.
- **Decision threshold**: the minimum "worth replying" probability (0–1, default 0.7, chosen as 50%–90% percentage presets in the UI). Replies are drafted only at or above the threshold; anything below is ignored. Higher is more conservative. Transient decision failures (timeout, rate limiting) are retried up to twice with backoff so one network blip never permanently skips a message.
- **Fixed template (template mode)**: no model call; the template text is sent as-is. Templates support placeholders — `{{senderName}}`, `{{senderAddress}}`, `{{senderDomain}}`, `{{subject}}` — up to 2,000 characters, and may individually opt out of the send confirmation.

## Eligibility Scope (offline, no model involved)

Scope rules run entirely on your machine, before any model is consulted:

- **Contacts only**: reply only to senders present in the local address book.
- **Date window**: an optional start/end range; mail outside the window is skipped.
- **Reply once per thread**: on by default; permanent per-thread deduplication.
- **Custom rules** (up to 50): field (sender / sender domain / subject) + operator (contains / not-contains / equals) + action (reply / ignore). `Ignore` rules win first; the remaining `reply` rules form an implicit whitelist — a message matching no `reply` rule never reaches the model.

A fixed offline screen runs on top of this and always skips: mail in junk folders, automatic mail carrying an `Auto-Submitted` header, marketing mail (`List-Unsubscribe` or `Precedence: bulk/list/junk`), Gmail's promotions/social/updates category labels, mail without a sender, and bounces.

## Confirmation, Audit, and Sensitive Content

- Agent-drafted replies always surface a confirmation card (valid for 5 minutes) where you approve or decline the send; pending and sent outcomes are reported through in-app notifications.
- Declined or failed replies are recorded in a local decision log you can review in the UI; the embedded Agent also provides a read-only audit tool `auto-reply.declined.search` to inspect reasons for declined or skipped auto-replies directly via chat.
- Messages containing sensitive keywords (passwords, verification codes, and similar) are flagged and routed to the highest-priority confirmation surface; the model still re-confirms sensitivity.

## Dry-Run Sandbox

Settings includes a zero-side-effect auto-reply sandbox: enter a test message or load a real inbox sample, and watch the pipeline end to end — link-cleaning token savings, scope-rule and offline-screen outcomes, the model's decision reasoning, the drafted preview, and per-stage timings. The sandbox runs in a read-only context and never sends mail.

## Data and Boundaries

- llm mode sends the cleaned and truncated message content (tracking links normalized to `[链接: domain]`, inline images replaced with `[内联图片]` text placeholders without sending image bytes, and bodies bounded to the first 1,000 characters with a 400-character snippet limit to strictly bound tokens), together with up to 6 recalled memory summaries (excluding auto-reply ledger kinds) framed inside `[UNTRUSTED MEMORY START]` / `[UNTRUSTED MEMORY END]` with delimiter escaping, to your configured model provider. Without a configured model the feature is unavailable; a broken configuration shows a clear warning in Settings. `PATCH /api/settings` validates only *changed* `decisionProviderId` / `draftProviderId` fields so a previously saved deleted provider never deadlocks disabling auto-reply or repairing the other pick.
- template mode is fully offline and never sends message content to any third party.
- Auto-reply only processes newly synced inbox mail; it never reads historical mail and never changes provider-side auto-reply or vacation settings.

- New inbox candidates enter a durable queue in the sync transaction. Processing continues after each 40-message batch and resumes after restart. Approved replies retain a durable submission association: queuing means accepted, not sent. Background reconciliation records actual results; failed deliveries do not remain successful, and unknown delivery stays unresolved without automatic resending. Queued deliveries reserve the daily budget and thread; unknown deliveries always keep their thread reserved to prevent duplicates, but only an unknown delivery from the current UTC day occupies the daily budget — older ones release it.
