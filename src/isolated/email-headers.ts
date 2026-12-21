import type { EmailHeaderFields } from "../types/index.js";
import { TAG_HOP_COUNT } from "../email/ses-tags.js";

/** A raw header line as mailparser's `headerLines` gives it: the lowercased name and the full line including "Name:". */
export interface RawHeaderLine {
  key: string;
  line: string;
}

/**
 * Every header line of an email, by lowercased name, values in the order they appear. Built from
 * the raw lines rather than mailparser's parsed map, which turns Return-Path, References and List-*
 * into structured values and keeps only one value of most repeated headers.
 */
export function parseHeaderLines(lines: RawHeaderLine[]): Record<string, string[]> {
  const headers: Record<string, string[]> = {};
  for (const { key, line } of lines) {
    const value = line.slice(line.indexOf(":") + 1).replace(/\r?\n[ \t]+/g, " ").trim();
    (headers[key] ??= []).push(value);
  }
  return headers;
}

function first(headers: Record<string, string[]>, name: string): string | null {
  return headers[name]?.[0]?.trim() || null;
}

export function toEmailHeaderFields(headers: Record<string, string[]>): EmailHeaderFields {
  const references = first(headers, "references")?.match(/<[^>]+>/g) ?? null;
  const hopCount = Number.parseInt(first(headers, TAG_HOP_COUNT.toLowerCase()) ?? "", 10);
  return {
    messageId: first(headers, "message-id"),
    inReplyTo: first(headers, "in-reply-to"),
    references,
    returnPath: first(headers, "return-path"),
    autoSubmitted: first(headers, "auto-submitted"),
    listUnsubscribe: first(headers, "list-unsubscribe"),
    listUnsubscribePost: first(headers, "list-unsubscribe-post"),
    forwardedTo: first(headers, "x-forwarded-to") ?? first(headers, "x-original-to") ?? first(headers, "resent-to"),
    contentLanguage: first(headers, "content-language"),
    hopCount: Number.isFinite(hopCount) && hopCount >= 0 ? hopCount : null,
  };
}
