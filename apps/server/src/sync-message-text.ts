/**
 * The pure text transforms a synced message passes through before it is stored:
 * address flattening, Message-ID extraction, HTML-to-text and snippet clipping.
 *
 * Split out of sync.ts (a frozen-size monolith). None of these read the
 * database or the provider, which is what makes them safe to share with the
 * parsers that need the same spelling without importing the sync engine.
 */
import { GMAIL_QUOTE_CLASS } from "@nami/agent-contracts";
import type { AddressObject } from "mailparser";
import { redactUrls } from "./message-links.js";

export function addressValues(address: AddressObject | AddressObject[] | undefined): Array<{ name: string; address: string }> {
  if (!address) return [];
  return (Array.isArray(address) ? address : [address]).flatMap((item) =>
    item.value.map((entry) => ({ name: entry.name ?? "", address: entry.address ?? "" })),
  );
}

const messageIdPattern = /<[^<>\r\n]{1,998}>/g;

export function messageIdValues(value: string | string[] | undefined): string[] {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  const ids = values.flatMap((item) => item.match(messageIdPattern) ?? []);
  return [...new Set(ids)].slice(-50);
}

const SNIPPET_MAX_LENGTH = 150;

const htmlEntityMap: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: "\"",
};

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(?:#(x[0-9a-fA-F]+|\d+)|([a-zA-Z]+));/g, (whole, numeric: string | undefined, name: string | undefined) => {
    if (numeric) {
      const codePoint = numeric.startsWith("x") || numeric.startsWith("X")
        ? Number.parseInt(numeric.slice(1), 16)
        : Number.parseInt(numeric, 10);
      if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return whole;
      try { return String.fromCodePoint(codePoint); } catch { return whole; }
    }
    return name && htmlEntityMap[name.toLowerCase()] !== undefined ? htmlEntityMap[name.toLowerCase()]! : whole;
  });
}

export function htmlToSnippetText(html: string): string {
  return htmlText(visibleHtml(html)).replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

function visibleHtml(html: string): string {
  return html.replace(/<(script|style|head|noscript|svg)[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
}

function htmlText(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "));
}

const quoteTags = /<(\/?)(div|blockquote)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
const classAttribute = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

function isGmailQuote(tag: string): boolean {
  const classes = classAttribute.exec(tag);
  return (classes?.[1] ?? classes?.[2] ?? classes?.[3] ?? "").split(/\s+/).includes(GMAIL_QUOTE_CLASS);
}

/** Keep the current HTML text, including any reply below a quoted block. */
export function verificationHtmlText(html: string): { text: string; hasQuotes: boolean } {
  const visible = visibleHtml(html);
  const sections: string[] = [];
  let cursor = 0;
  let quoteTag = "";
  let depth = 0;
  for (const match of visible.matchAll(quoteTags)) {
    const tag = match[2]!.toLowerCase();
    const closing = match[1] === "/";
    if (depth > 0) {
      if (tag === quoteTag) {
        depth += closing ? -1 : 1;
        if (depth === 0) cursor = match.index + match[0].length;
      }
      continue;
    }
    if (closing || (tag === "div" && !isGmailQuote(match[0]))) continue;
    sections.push(visible.slice(cursor, match.index));
    quoteTag = tag;
    depth = 1;
  }
  const hasQuotes = sections.length > 0;
  if (depth === 0) sections.push(visible.slice(cursor));
  const separated = sections.join("\n").replace(/<\/?(?:p|div|br|tr|li)\b[^>]*>/gi, "\n");
  return { text: htmlText(separated).replace(/[^\S\n]+/g, " ").trim(), hasQuotes };
}

export function snippet(value: string): string {
  // Redact URLs up front so raw links never land in the stored snippet; the
  // neutral sentinel is rendered as a localized label by the consumer.
  const compact = redactUrls(value.replace(/\s+/g, " ").trim());
  return compact.length <= SNIPPET_MAX_LENGTH ? compact : `${compact.slice(0, SNIPPET_MAX_LENGTH).trimEnd()}…`;
}
