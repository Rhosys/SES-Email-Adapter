// ---------------------------------------------------------------------------
// RFC 5322 message builder
//
// SES accepts a structured payload (SendEmailCommand's Simple content) and assembles the
// message itself. Provider send APIs do not: Gmail's messages.send and Graph's message
// resource both want a complete RFC 5322 message. This builds one from the same fields the
// SES path uses, so both send routes carry identical headers and body.
//
// Generation only — nothing here parses untrusted content, so it stays outside the isolated
// sanitizer boundary (see docs/adr/011-content-sanitizer-security-boundary.md).
// ---------------------------------------------------------------------------

import { splitAddressList } from "./address.js";

export interface MimeMessageOptions {
  from: string;
  to: string;
  /** Comma-separated address list, same shape as `to`. Omit when there are no Cc recipients. */
  cc?: string;
  /**
   * Comma-separated address list, same shape as `to`. Present only in the raw MIME handed to a
   * provider's sendMessage (Gmail/Graph deliver to a Bcc header and strip it from the copy every
   * other recipient sees) — an SES send must NEVER carry this header; Bcc there goes exclusively
   * through SendEmailCommand's `Destination.BccAddresses`, outside the message bytes entirely.
   */
  bcc?: string;
  subject: string;
  textBody: string;
  /** Rendered HTML counterpart of textBody. When present, the message is built as
   * multipart/alternative (text/plain + text/html) instead of a single text/plain part. */
  htmlBody?: string;
  /**
   * A calendar (iCalendar) payload. When present, the message is a single
   * `text/calendar` part carrying the `.ics` — this is the only way to deliver an
   * invite that a calendar client will act on. SESv2's `Simple` content cannot
   * express it: it always sends the body as `text/plain` and rejects a caller
   * `Content-Type` header outright (`Header <Content-Type> is not supported`), so
   * calendar sends must go out as raw MIME. `method` is the iCalendar METHOD
   * (REQUEST, CANCEL, REPLY, …) and is echoed into the Content-Type per RFC 6047.
   * When set without `ics`, `textBody` is the `.ics` content and `htmlBody` is ignored
   * (a bare iMIP message — used for RSVP replies to organizers).
   *
   * With `ics`, the message carries a human-readable body as well, in the structure Google
   * Calendar and Outlook send invites with:
   *   multipart/mixed
   *   ├─ multipart/alternative
   *   │   ├─ text/plain   (textBody)
   *   │   ├─ text/html    (htmlBody, when present)
   *   │   └─ text/calendar; method=… (ics) — what calendar clients act on
   *   └─ application/ics attachment (invite.ics) — for clients that only offer an import
   * A body-less calendar message reads as an empty email with an attachment, which spam
   * filters treat as suspicious.
   */
  calendar?: { method: string; ics?: string };
  /** Extra headers (In-Reply-To, References, …). Values are sanitized like every other header. */
  headers?: Array<{ Name: string; Value: string }>;
  /**
   * File attachments. When present, the message becomes `multipart/mixed`: the body computed from
   * textBody/htmlBody (text/plain or multipart/alternative) is the first part, followed by one part
   * per attachment (base64, `Content-Disposition: attachment`). When absent or empty, the output is
   * byte-identical to a message built without this field. Ignored for calendar sends (an iMIP body
   * is a single actionable part and must not be wrapped).
   */
  attachments?: Array<{ filename: string; mimeType: string; content: Uint8Array }>;
  /** Defaults to now. Injectable so tests get a stable Date header. */
  date?: Date;
}

const ASCII_PRINTABLE = /^[\x20-\x7E]*$/;

/**
 * Strips CR and LF from a header value.
 *
 * Header values here can originate from user-composed drafts (subject lines, display names),
 * and a bare newline in one would let the rest of the value be read as additional headers —
 * the classic header-injection route to an attacker-chosen Bcc or a forged body. Folding
 * whitespace is collapsed to a single space rather than preserved, because we never need to
 * emit multi-line headers and allowing them re-opens the same hole.
 */
function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/** RFC 2047 encoded-word (base64, UTF-8) — used only when a value is not plain ASCII. */
function encodeWord(value: string): string {
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** Encodes an unstructured header value (Subject) if it carries anything beyond ASCII. */
function encodeUnstructured(value: string): string {
  const clean = sanitizeHeaderValue(value);
  return ASCII_PRINTABLE.test(clean) ? clean : encodeWord(clean);
}

/**
 * Encodes an address header, leaving the addr-spec untouched and RFC 2047-encoding a
 * non-ASCII display name. `Ada Lovelace <ada@example.com>` and a bare `ada@example.com`
 * are both accepted; a comma-separated list is handled element by element.
 */
function encodeAddressList(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (ASCII_PRINTABLE.test(clean)) return clean;
  return splitAddressList(clean).map((entry) => {
    const trimmed = entry.trim();
    const match = /^(.*?)\s*<([^>]+)>$/.exec(trimmed);
    if (!match) return ASCII_PRINTABLE.test(trimmed) ? trimmed : encodeWord(trimmed);
    const displayName = match[1]!.replace(/^"|"$/g, "").trim();
    const address = match[2]!;
    if (!displayName) return `<${address}>`;
    return `${ASCII_PRINTABLE.test(displayName) ? `"${displayName}"` : encodeWord(displayName)} <${address}>`;
  }).join(", ");
}

/** Base64 body, wrapped at 76 characters as RFC 2045 requires. */
function encodeBody(body: string): string {
  const encoded = Buffer.from(body, "utf8").toString("base64");
  return (encoded.match(/.{1,76}/g) ?? []).join("\r\n");
}

/** Headers the builder always emits itself — a caller-supplied duplicate is dropped. */
const RESERVED_HEADERS = new Set(["from", "to", "cc", "bcc", "subject", "date", "mime-version", "content-type", "content-transfer-encoding"]);

/**
 * Builds a complete RFC 5322 message. Body is always UTF-8 base64 so that non-ASCII content
 * and long lines survive intact regardless of what the provider does with the bytes.
 *
 * With `htmlBody`, emits multipart/alternative (text/plain part first, text/html second — per
 * RFC 2046 §5.1.4 the *last* alternative is a client's preferred rendering, so plain-text stays
 * the fallback). Without it, a single text/plain part, unchanged from before multipart existed.
 */
export function buildMimeMessage(options: MimeMessageOptions): Uint8Array {
  const date = options.date ?? new Date();

  const lines: string[] = [
    `From: ${encodeAddressList(options.from)}`,
    `To: ${encodeAddressList(options.to)}`,
    ...(options.cc ? [`Cc: ${encodeAddressList(options.cc)}`] : []),
    ...(options.bcc ? [`Bcc: ${encodeAddressList(options.bcc)}`] : []),
    `Subject: ${encodeUnstructured(options.subject)}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    "MIME-Version: 1.0",
  ];

  if (options.calendar?.ics !== undefined) {
    return buildRichCalendarMessage(options, lines, options.calendar.method, options.calendar.ics);
  }

  const boundary = `alt_${crypto.randomUUID()}`;
  // Attachments (only meaningful for non-calendar sends — an iMIP body is a single actionable part).
  const attachments = options.calendar ? [] : (options.attachments ?? []);
  const hasAttachments = attachments.length > 0;

  // ── Inner content: the Content-Type/CTE header line(s) for the body, plus the body itself. ──
  // Computed independently of any multipart/mixed wrapping so the two concerns don't tangle.
  const innerContentLines: string[] = [];
  if (options.calendar) {
    // METHOD is a single token per RFC 5545 §3.7.2 (REQUEST, CANCEL, REPLY, …). It reaches
    // us from parsed email content, so take only the leading run of letters — anything after
    // the first non-letter (a stray CRLF, `;`, or injected text) is dropped so it can never
    // split the Content-Type header. Defaults to REQUEST if nothing usable remains.
    const method = sanitizeCalendarMethod(options.calendar.method);
    innerContentLines.push(`Content-Type: text/calendar; method=${method}; charset=UTF-8`, "Content-Transfer-Encoding: base64");
  } else if (options.htmlBody) {
    innerContentLines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  } else {
    innerContentLines.push("Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64");
  }

  const innerBody = options.htmlBody && !options.calendar
    ? `--${boundary}\r\n`
      + "Content-Type: text/plain; charset=UTF-8\r\n"
      + "Content-Transfer-Encoding: base64\r\n\r\n"
      + `${encodeBody(options.textBody)}\r\n\r\n`
      + `--${boundary}\r\n`
      + "Content-Type: text/html; charset=UTF-8\r\n"
      + "Content-Transfer-Encoding: base64\r\n\r\n"
      + `${encodeBody(options.htmlBody)}\r\n\r\n`
      + `--${boundary}--\r\n`
    : `${encodeBody(options.textBody)}\r\n`;

  // Extra headers (In-Reply-To, References, …) always sit on the top-level header block, whether
  // or not the message is wrapped in multipart/mixed.
  const extraHeaderLines = buildExtraHeaderLines(options.headers);

  if (!hasAttachments) {
    // No attachments — top-level carries the inner content headers directly. Byte-identical to
    // the pre-attachment builder.
    const headerBlock = [...lines, ...innerContentLines, ...extraHeaderLines].join("\r\n");
    return new Uint8Array(Buffer.from(`${headerBlock}\r\n\r\n${innerBody}`, "utf8"));
  }

  // Attachments present — wrap in multipart/mixed. The inner content becomes the first part
  // (carrying its own Content-Type/CTE headers), followed by one part per attachment.
  const mixedBoundary = `mixed_${crypto.randomUUID()}`;
  const headerBlock = [
    ...lines,
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
    ...extraHeaderLines,
  ].join("\r\n");

  let mixedBody = `--${mixedBoundary}\r\n`
    + `${innerContentLines.join("\r\n")}\r\n\r\n`
    + `${innerBody}${innerBody.endsWith("\r\n") ? "" : "\r\n"}`;

  for (const att of attachments) {
    const encoded = (Buffer.from(att.content).toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
    const filename = sanitizeHeaderValue(att.filename) || "attachment";
    const encodedName = ASCII_PRINTABLE.test(filename) ? `"${filename}"` : encodeWord(filename);
    const mimeType = sanitizeHeaderValue(att.mimeType) || "application/octet-stream";
    mixedBody += `--${mixedBoundary}\r\n`
      + `Content-Type: ${mimeType}; name=${encodedName}\r\n`
      + "Content-Transfer-Encoding: base64\r\n"
      + `Content-Disposition: attachment; filename=${encodedName}\r\n\r\n`
      + `${encoded}\r\n\r\n`;
  }
  mixedBody += `--${mixedBoundary}--\r\n`;

  return new Uint8Array(Buffer.from(`${headerBlock}\r\n\r\n${mixedBody}`, "utf8"));
}

function buildExtraHeaderLines(headers: MimeMessageOptions["headers"]): string[] {
  const out: string[] = [];
  for (const header of headers ?? []) {
    if (RESERVED_HEADERS.has(header.Name.toLowerCase())) continue;
    const value = sanitizeHeaderValue(header.Value);
    if (!value) continue;
    out.push(`${sanitizeHeaderValue(header.Name)}: ${ASCII_PRINTABLE.test(value) ? value : encodeWord(value)}`);
  }
  return out;
}

/** METHOD is a single token per RFC 5545 §3.7.2. It reaches us from parsed email content, so only
 *  the leading run of letters is kept — it can never split the Content-Type header. */
function sanitizeCalendarMethod(method: string): string {
  return (/^[A-Za-z]+/.exec(method.trim())?.[0] ?? "REQUEST").toUpperCase();
}

/** See `MimeMessageOptions.calendar` for the structure. */
function buildRichCalendarMessage(options: MimeMessageOptions, lines: string[], rawMethod: string, ics: string): Uint8Array {
  const method = sanitizeCalendarMethod(rawMethod);
  const mixedBoundary = `mixed_${crypto.randomUUID()}`;
  const altBoundary = `alt_${crypto.randomUUID()}`;

  const part = (boundary: string, contentType: string, body: string, extra: string[] = []): string =>
    `--${boundary}\r\n`
    + [`Content-Type: ${contentType}`, "Content-Transfer-Encoding: base64", ...extra].join("\r\n")
    + `\r\n\r\n${encodeBody(body)}\r\n\r\n`;

  const alternative = part(altBoundary, "text/plain; charset=UTF-8", options.textBody)
    + (options.htmlBody ? part(altBoundary, "text/html; charset=UTF-8", options.htmlBody) : "")
    + part(altBoundary, `text/calendar; method=${method}; charset=UTF-8`, ics)
    + `--${altBoundary}--\r\n`;

  const body = `--${mixedBoundary}\r\n`
    + `Content-Type: multipart/alternative; boundary="${altBoundary}"\r\n\r\n`
    + `${alternative}\r\n`
    + part(mixedBoundary, `application/ics; name="invite.ics"`, ics, [`Content-Disposition: attachment; filename="invite.ics"`])
    + `--${mixedBoundary}--\r\n`;

  const headerBlock = [
    ...lines,
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
    ...buildExtraHeaderLines(options.headers),
  ].join("\r\n");
  return new Uint8Array(Buffer.from(`${headerBlock}\r\n\r\n${body}`, "utf8"));
}
