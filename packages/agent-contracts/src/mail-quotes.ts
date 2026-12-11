export const GMAIL_QUOTE_CLASS = "gmail_quote";
export const MAIL_QUOTE_SELECTOR = `blockquote, div.${GMAIL_QUOTE_CLASS}`;

const QUOTE_LINE = /^[^\S\r\n]*>/;
const ORIGINAL_MESSAGE_SEPARATOR = /^\s*[-—–]{2,}\s*(?:原始邮件|Original Message)\s*[-—–]{2,}\s*$/i;
const FORWARDED_MESSAGE_SEPARATOR = /^\s*[-—–]{2,}\s*(?:转发邮件|Forwarded Message)\s*[-—–]{2,}\s*$/i;

/** Splits the trailing quote shown behind the reader's expand control. */
export function splitQuotedMailText(text: string): { body: string; quote: string } {
  if (!text) return { body: "", quote: "" };
  const lines = text.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && !lines[end - 1]?.trim()) end -= 1;
  if (end === 0) return { body: text, quote: "" };

  // Keep interleaved replies visible. Only fold a trailing quoted block.
  let quoteStart = end;
  while (quoteStart > 0) {
    const previous = lines[quoteStart - 1]!;
    if (QUOTE_LINE.test(previous) || (!previous.trim() && QUOTE_LINE.test(lines[quoteStart - 2] ?? ""))) {
      quoteStart -= 1;
      continue;
    }
    break;
  }
  let separatorStart = -1;
  for (let index = 0; index < end; index += 1) {
    if (ORIGINAL_MESSAGE_SEPARATOR.test(lines[index]!)) separatorStart = index;
  }
  const start = separatorStart >= 0 && separatorStart < quoteStart ? separatorStart : quoteStart;
  if (start <= 0 || start >= end) return { body: text, quote: "" };
  return {
    body: lines.slice(0, start).join("\n").replace(/\n+$/, ""),
    quote: lines.slice(start, end).join("\n"),
  };
}

/** The text written in this message, including replies interleaved with quotes. */
export function unquotedMailText(text: string): string {
  const lines = text.split(/\r?\n/);
  const separator = lines.findIndex((line) => ORIGINAL_MESSAGE_SEPARATOR.test(line) || FORWARDED_MESSAGE_SEPARATOR.test(line));
  const currentLines = separator < 0 ? lines : lines.slice(0, separator);
  return currentLines.map((line) => QUOTE_LINE.test(line) ? "" : line).join("\n").trim();
}
