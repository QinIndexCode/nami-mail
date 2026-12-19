import type { ConfirmationRequest } from "@nami/agent-contracts";
import type { AutoReplyScopeReason } from "./auto-reply-screening.js";

export function parsedFlags(value: string | null): string[] {
  try {
    const parsed = JSON.parse(value ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((flag): flag is string => typeof flag === "string") : [];
  } catch {
    return [];
  }
}

export function replySubject(subject: string): string {
  const trimmed = subject.trim();
  if (/^re\s*:/i.test(trimmed)) return trimmed;
  return trimmed.length > 0 ? `Re: ${trimmed}` : "(无主题)";
}

export function autoReplyPreview(
  payload: { subject: string; fromName: string; fromAddress: string },
  replyText: string,
  sensitive: boolean,
): ConfirmationRequest["preview"] {
  const sender = payload.fromName ? `${payload.fromName}（${payload.fromAddress}）` : payload.fromAddress;
  const fields = [
    { label: "收件人", value: payload.fromAddress || payload.fromName },
    { label: "主题", value: replySubject(payload.subject) },
    { label: "回复内容", value: replyText.slice(0, 1_800) },
  ];
  if (sensitive) fields.push({ label: "注意", value: "这封邮件可能涉及敏感信息，请核对收件人和回复内容后再决定是否发送。" });
  return {
    title: sensitive ? "自动回复确认（敏感）" : "自动回复确认",
    summary: `Agent 想回复 ${sender} 的来信「${payload.subject}」。`,
    fields,
  };
}

const SCOPE_REASON_TEXT: Record<AutoReplyScopeReason, string> = {
  "outside-date-range": "不在回复日期范围内",
  "not-contact": "发件人不在联系人中",
  "ignore-rule": "命中忽略规则",
  "not-in-whitelist": "不在回复白名单中",
};

export function scopeReasonText(reason: AutoReplyScopeReason): string {
  return SCOPE_REASON_TEXT[reason] ?? reason;
}
