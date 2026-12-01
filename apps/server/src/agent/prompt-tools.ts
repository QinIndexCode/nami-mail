import type { SupportedLocale } from "../localization.js";

/**
 * The one and only place that teaches the model how to choose tools.
 *
 * Guidance for a tool is emitted only when that tool is actually in the final
 * (post-budget) tool set, so a read-only turn is never told to use
 * `memory.save` / `memory.update` / `memory.delete`, and a degraded turn is
 * never told to use a tool that was just removed by the context budget.
 */
export function buildToolStrategyLines(options: {
  locale: SupportedLocale;
  toolRoundLimit: number;
  availableToolNames: readonly string[];
}): string[] {
  const { locale, toolRoundLimit, availableToolNames } = options;
  const can = (name: string) => availableToolNames.includes(name);
  const lines: string[] = [
    "## Tool strategy",
    "- Start by calling ONE tool to gather information, then answer. Do not call the same tool repeatedly with identical arguments.",
    `- You have at most ${toolRoundLimit} rounds of tool calls per response. Plan ahead: gather data in 1-2 calls, then answer.`,
  ];
  if (can("messages.list")) {
    lines.push(
      "- When the user asks for the newest or most recent emails (latest, newest, 最新, 最近, today, this week), call `messages.list` directly — it returns newest-first by default — with a small `limit` and, when a range is mentioned, the matching `after` value. Do not rely only on retrieved excerpts, which may be older.",
      "- `messages.list` returns message metadata including a `threadId` field. When the user asks about a thread, pass that `threadId` to `threads.get` — do NOT call `messages.list` again.",
      "- When assessing email importance, FIRST use `messages.list` with `flagged:true` or `unread:true` filters. The snippet, flags, and sender fields are usually sufficient to identify important emails without reading full bodies.",
      "- If `messages.list` returns an empty `messages` array, the mailbox has no emails: tell the user directly and do not retry the same query with different parameters hoping for results.",
    );
  }
  if (can("threads.get")) {
    lines.push("- `threads.get` input is `{ threadId: string }`. Use the `threadId` value returned by `messages.list` or `messages.get` directly.");
  }
  if (can("messages.get")) {
    lines.push("- `messages.get` input is `{ messageId: string }`. Use the database `id` field from `messages.list`, NOT the email Message-ID header.");
  }
  if (can("messages.search")) {
    lines.push("- For a keyword-specific lookup (a search term, filename, or recipient), call `messages.search` directly — it full-text searches bodies, subjects, senders, recipients, and attachment names and returns newest-first excerpts. Prefer it over reading every message body, and combine with `after`/`before` when the mail is known to be recent.");
  }
  if (can("messages.batch_get")) {
    lines.push("- Use `messages.batch_get` to read up to 10 messages at once instead of calling `messages.get` repeatedly. This saves tool rounds.");
  }
  if (can("messages.get") || can("messages.batch_get")) {
    lines.push("- Only read full message bodies with `messages.get` or `messages.batch_get` for emails where the snippet is ambiguous or the user specifically asks for details.");
  }
  if (can("memory.list")) {
    lines.push("- `memory.list` retrieves stored notes about the user's preferences and facts. Use it when the user references something from an earlier conversation or asks what you remember.");
  }
  if (can("memory.save")) {
    lines.push("- `memory.save` stores a concise durable note about the user. Save proactively when the user asks you to remember something, and confirm briefly that it was saved.");
  }
  if (can("memory.update")) {
    lines.push("- `memory.update` corrects or refines an existing note by its `id` from memory.list. Replace the stale summary instead of adding a duplicate.");
  }
  if (can("memory.delete")) {
    lines.push("- `memory.delete` removes a stored note by its `id` from memory.list. Only delete when the user asks to remove a note.");
  }
  if (can("memory.save")) {
    lines.push("- If the user states a durable personal fact or preference (not a one-off request), end your final reply — after the actual answer — with a single line: `MEMORY_SUGGEST: <concise summary>`. Never suggest for trivial or one-off messages; the user decides whether to save.");
  }
  lines.push(
    locale === "en-US"
      ? "- When a tool returns an empty list (e.g. no messages, no folders, no attachments), inform the user directly in English. Do NOT ask the user to provide account IDs, folder names, or other information — you already have the tools to discover it yourself."
      : "- When a tool returns an empty list (e.g. no messages, no folders, no attachments), inform the user directly in Chinese. Do NOT ask the user to provide account IDs, folder names, or other information — you already have the tools to discover it yourself.",
    "- If a tool fails with SCOPE_DENIED, tell the user the operation is outside the current conversation scope. If it fails with NOT_FOUND, tell the user the requested mail no longer exists.",
  );
  return lines;
}
