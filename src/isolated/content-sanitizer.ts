import { simpleParser } from "mailparser";
import { createHash } from "node:crypto";
import { Window } from "happy-dom";
import { sanitizeHtml, estimateHtmlHeight } from "./html-sanitizer.js";
import { extractAssets, type ExtractedAsset, type QrScanIssue } from "./asset-extractor.js";
import { buildDisplayRawEmail } from "./raw-email-display.js";
import type { Logger } from "../logger.js";
import { S3ObjectStorage, type PresignedPost, type UploadField, type S3UploadError } from "../s3-object-storage.js";
import { type Result } from "neverthrow";
import { resolveContentType, ensureFilenameExtension, buildContentDisposition } from "./mime.js";
import { verifyDkimDomains } from "./dkim-verifier.js";
import { parseHeaderLines, toEmailHeaderFields } from "./email-headers.js";
import { verifyNewestArcSeal } from "./arc-verifier.js";
import type { EmailHeaderFields, NewestArcSeal } from "../types/index.js";

// Lambda timeout is 60s (see deploy/compute.tf). Emitting a TRACK log past this
// threshold surfaces invocations that are close to timing out, before they start
// actually failing — mirrors the api.slow_request pattern in src/api/app.ts.
const SLOW_INVOCATION_THRESHOLD_MS = 50_000;

// Lower-bar threshold so a message that's merely slow to parse (large/complex MIME,
// many attachments) shows up before it gets anywhere near the 50s near-timeout alert —
// gives us an early signal to look at parsing performance, not just imminent failures.
const SLOW_PARSE_THRESHOLD_MS = 10_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface EmailAddress {
  address: string;
  name?: string;
}

interface AttachmentRef {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  s3Key: string;
}

interface DroppedAttachment {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  reason: "too_large" | "upload_failed";
  /** Populated for "upload_failed" — the HTTP status or caught error that made the S3 upload fail. */
  detail?: string;
}

/**
 * Builds a human-readable reason summary for the TRACK log title — not just the payload.
 * Reasons carrying a `detail` (currently only "upload_failed") are listed individually
 * with their full detail text, since that's the actual "why" and different attachments
 * can fail for different reasons; reasons with no further detail (e.g. "too_large") are
 * collapsed into a single count.
 */
function summarizeDroppedReasons(dropped: { reason: string; detail?: string }[]): string {
  const parts: string[] = [];
  const countsByReason = new Map<string, number>();
  for (const d of dropped) {
    if (d.detail) {
      parts.push(`${d.reason}: ${d.detail}`);
    } else {
      countsByReason.set(d.reason, (countsByReason.get(d.reason) ?? 0) + 1);
    }
  }
  for (const [reason, count] of countsByReason) parts.push(`${count} ${reason}`);
  return parts.join("; ");
}

// Number of bytes sampled at each probe point in the tiered content comparison.
const DEDUP_SAMPLE_WINDOW = 64;

/**
 * Decides whether two byte buffers are identical, cheaply. Used to detect that an orphaned
 * inline image is a byte-for-byte duplicate of a referenced one (senders sometimes ship the
 * same image twice under different filenames, so the filename check alone misses it).
 *
 * Tiered so the expensive step runs only when the cheap ones cannot decide:
 *   1. Length differs  -> definitely different. O(1).
 *   2. Lengths equal, sampled bytes at head/tail/midpoints differ -> definitely different.
 *      Reads a few hundred bytes regardless of size. A sample MATCH is inconclusive (two
 *      different files can share headers/trailers — common for PNG/PDF), so it never decides
 *      "equal" on its own.
 *   3. Length equal AND samples match -> hash both and compare digests. Only now do we pay
 *      the O(n) pass, and only to CONFIRM before a destructive drop. A hash match on
 *      differing bytes is astronomically unlikely (SHA-256), so this is a safe equality proxy.
 */
function bytesAreDuplicate(a: Buffer, b: Buffer): boolean {
  // Tier 1: length.
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;

  // Tier 2: sample head, tail, and two interior points.
  const len = a.length;
  const offsets = [0, Math.floor(len / 3), Math.floor((2 * len) / 3), Math.max(0, len - DEDUP_SAMPLE_WINDOW)];
  for (const start of offsets) {
    const end = Math.min(len, start + DEDUP_SAMPLE_WINDOW);
    if (!a.subarray(start, end).equals(b.subarray(start, end))) return false;
  }

  // Tier 3: confirm with a full hash before treating as a duplicate.
  const digestA = createHash("sha256").update(a).digest();
  const digestB = createHash("sha256").update(b).digest();
  return digestA.equals(digestB);
}

interface InlineImageRef {
  contentId: string;
  mimeType: string;
  sizeBytes: number;
  s3Key: string;
  // A display name carried so that, if this image turns out NOT to be referenced by the
  // rendered body, it can be promoted into the attachment list (see the body-or-attachments
  // reclassification after HTML sanitization) with a meaningful, extension-bearing name.
  filename: string;
}

interface ContentSanitizeRequest {
  presignedGetUrl: string;
  presignedPost: PresignedPost<UploadField>;
  accountId: string;
  senderEtld1: string;
  keyPrefix: string;
  retentionTag: "365" | "3650" | null;
  invocationId?: string;
  verifyNewestArcSeal: boolean;
}

interface ExtractedLink {
  url: string;
  text: string | null;
}

/**
 * Fields pulled from an RFC 3464 `message/delivery-status` part — the machine-readable
 * body of a bounce/DSN. Presence of this field on the response is itself the "this message
 * is a bounce" signal; the processor never has to re-sniff Content-Type itself.
 */
interface BounceInfo {
  action?: string;
  status?: string;
  diagnosticCode?: string;
  originalRecipient?: string;
  finalRecipient?: string;
}

/**
 * Memory the sanitizer's execution environment has used, reported on every response so
 * the processor can warn before invocations start dying with Runtime.OutOfMemory.
 * `maxRssMb` is the process's peak RSS — a high-water mark for the whole (possibly warm,
 * reused) execution environment, not just this invocation.
 */
interface SanitizerMemoryUsage {
  maxRssMb: number;
  limitMb: number;
}

interface ContentSanitizeResponse {
  success: true;
  memory?: SanitizerMemoryUsage;
  /** Images skipped or failed during QR scanning — logged (TRACK) by the processor, not stored. */
  qrScanIssues?: QrScanIssue[];
  parsed: {
    from: EmailAddress;
    to: EmailAddress[];
    cc: EmailAddress[];
    replyTo?: EmailAddress;
    subject: string;
    textBody?: string;
    htmlBody?: string;
    /** Estimated rendered height (px) of htmlBody — a layout-free heuristic, see estimateBodyHeight. */
    htmlBodyHeight?: number;
    attachments: AttachmentRef[];
    headers: Record<string, string[]>;
    headerFields: EmailHeaderFields;
    /** Present only when the request asked for it. */
    newestArcSeal?: NewestArcSeal;
    sentAt?: string;
    assets?: ExtractedAsset[];
    links?: ExtractedLink[];
    droppedAttachments?: DroppedAttachment[];
    inlineImages?: InlineImageRef[];
    bounce?: BounceInfo;
    /** Lowercased d= of every DKIM-Signature that verified against DNS — see verifyDkimDomains. */
    verifiedDkimDomains: string[];
  };
}

interface ContentSanitizeError {
  success: false;
  memory?: SanitizerMemoryUsage;
  error: {
    message: string;
    type: "parse_error" | "limits_exceeded" | "missing_sender" | "fetch_failed" | "internal_error";
  };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_ATTACHMENTS = 50;
const MAX_TOTAL_ATTACHMENT_SIZE = 25 * 1024 * 1024; // 25MB
const MAX_SINGLE_ATTACHMENT_SIZE = 10 * 1024 * 1024; // 10MB

// DynamoDB's per-item cap is 400KB; MAX_HTML_BODY_BYTES in processor.ts already reserves
// 300KB of that for htmlBody as a last-resort truncation guard. These two caps keep most
// messages from ever needing that guard: a data URI runs ~33% larger than its source bytes,
// so 3 images at 100KB each tops out around 400KB of embedded text — big enough for a
// typical logo/signature image, small enough that inline images can't silently balloon
// htmlBody the way an unbounded embed would. Anything past either cap is uploaded to S3
// instead (see InlineImageRef) and resolved to a CDN url at API read time.
const MAX_INLINE_DATA_URI_SIZE = 100 * 1024; // 100KB
const MAX_INLINE_DATA_URI_COUNT = 3;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Renders a text/plain body as safe HTML for display when the message has no
 * text/html part at all (e.g. plain-text-only newsletters). The result is
 * already escaped, so it is not passed through sanitizeHtml/DOMPurify.
 */
function textToHtml(text: string): string {
  return `<pre style="white-space:pre-wrap;font-family:inherit;">${escapeHtml(text)}</pre>`;
}

function parseAddress(addr: unknown): EmailAddress | undefined {
  if (!addr || typeof addr !== "object") return undefined;
  const obj = addr as { value?: Array<{ address?: string; name?: string }> };
  const first = obj.value?.[0];
  if (!first?.address) return undefined;
  return { address: first.address, ...(first.name ? { name: first.name } : {}) };
}

/**
 * True when the message's top-level Content-Type declares it as an RFC 3464 delivery
 * status notification (`multipart/report; report-type=delivery-status`) — the standard
 * bounce/DSN envelope used by mailer-daemons across MTAs (Google, Postfix, Exchange, etc.).
 */
function isDeliveryStatusReport(parsed: { headers: Map<string, unknown> }): boolean {
  const contentType = parsed.headers.get("content-type") as { value?: string; params?: Record<string, string> } | undefined;
  if (!contentType?.value) return false;
  return contentType.value.toLowerCase() === "multipart/report"
    && (contentType.params?.["report-type"] ?? "").toLowerCase() === "delivery-status";
}

/**
 * Parses an RFC 3464 `message/delivery-status` part's per-recipient fields out of the
 * message body text. mailparser has no special handling for `message/delivery-status` —
 * it has no filename/disposition, so mailparser folds its raw "Field: value" lines
 * straight into `parsed.text` alongside the report's human-readable part, rather than
 * surfacing it as a separate attachment. The DSN body is a small, fixed set of such lines
 * (optionally split into a per-message block followed by one per-recipient block); we only
 * care about the handful of fields that identify what failed and why, so a flat line scan
 * over the combined text is sufficient — the last-seen value of each field wins, which is
 * correct for the common single-recipient case, and prose in the human-readable part is in
 * practice never going to collide with these exact field names.
 */
/**
 * True when a DSN's echoed original message (the `message/rfc822` part mailparser
 * surfaces as an attachment — see the call site) was itself a calendar invite/RSVP rather
 * than a real email. A bounced calendar reply is routine noise (calendar clients send these
 * on their own schedule; a stale attendee address, a since-cancelled event, a distribution
 * list that no longer accepts posts) rather than something the account owner needs to see —
 * unlike a bounced email they actually wrote, it needs no action and isn't worth surfacing.
 * Checked with a cheap header-line scan rather than a full parse: the DSN boundary already
 * establishes this is a small, known-shape MIME part, so a full mailparser re-parse of the
 * echoed message would be pure overhead for one header lookup.
 */
function echoedOriginalIsCalendarReply(attachments: Array<{ contentType?: string; content: Buffer }>): boolean {
  const echoed = attachments.find(a => (a.contentType ?? "").toLowerCase() === "message/rfc822");
  if (!echoed) return false;
  // Only scan the header block (before the first blank line) — the body of a calendar
  // reply is raw ICS text and must never be mistaken for a header.
  const headerBlock = echoed.content.toString("utf-8").split(/\r?\n\r?\n/)[0] ?? "";
  return /^content-type:\s*text\/calendar/im.test(headerBlock);
}

function parseDeliveryStatusPart(text: string): BounceInfo {
  const fields: BounceInfo = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z-]+):\s*(.*)$/);
    if (!match) continue;
    const [, rawKey, rawValue] = match;
    const key = rawKey!.toLowerCase();
    const value = rawValue!.trim();
    // Recipient fields are of the form "rfc822;address@example.com" — strip the address-type prefix.
    const addressValue = value.replace(/^rfc822;\s*/i, "");
    if (key === "action") fields.action = value.toLowerCase();
    else if (key === "status") fields.status = value;
    else if (key === "diagnostic-code") fields.diagnosticCode = value;
    else if (key === "original-recipient") fields.originalRecipient = addressValue;
    else if (key === "final-recipient") fields.finalRecipient = addressValue;
  }
  return fields;
}

function parseAddressList(addr: unknown): EmailAddress[] {
  if (!addr || typeof addr !== "object") return [];
  const obj = addr as { value?: Array<{ address?: string; name?: string }> };
  if (!obj.value) return [];
  return obj.value
    .filter((v): v is { address: string; name?: string } => Boolean(v.address))
    .map(v => ({ address: v.address, ...(v.name ? { name: v.name } : {}) }));
}

// Thin adapter over the shared S3ObjectStorage.upload primitive. The isolate holds no AWS
// credentials, so it only ever POSTs to a ticket it was handed — S3ObjectStorage.upload is
// static and touches no S3 client. Returns the Result unchanged so callers keep the typed
// S3UploadError (kind + reason) rather than a stringified boolean; all S3 field-name/policy
// handling lives in S3ObjectStorage.
async function uploadViaPresignedPost(
  presignedPost: PresignedPost<UploadField>,
  s3Key: string,
  content: Buffer | Uint8Array,
  contentType: string,
  contentDisposition?: string,
): Promise<Result<void, S3UploadError>> {
  return S3ObjectStorage.upload(presignedPost, s3Key, content, contentType, contentDisposition);
}


// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Content Sanitizer Lambda entry point. Decodes the inbound message body — MIME part tree,
 * transfer encodings, HTML, images, archives — inside an execution environment that holds no
 * AWS credentials, and returns only structured results to the processor.
 *
 * It exists to contain exploits in the body-decoding libraries (mailparser, happy-dom,
 * DOMPurify, image decoders, jszip), not to keep malicious bytes out of the system: every byte
 * is sender-controlled and is stored and read elsewhere regardless. Reading a single header line
 * does not require this boundary (ADR 011).
 *
 * Unanticipated exceptions are returned as a structured ContentSanitizeError rather than an
 * opaque Lambda "Unhandled" FunctionError, so the processor can surface the real message/type.
 */
export async function handler(event: ContentSanitizeRequest): Promise<ContentSanitizeResponse | ContentSanitizeError> {
  const start = Date.now();
  let logger: Logger | undefined;
  if (event.invocationId) {
    const { RequestLogger } = await import("../logger.js");
    const requestLogger = new RequestLogger();
    requestLogger.startInvocation(event.invocationId);
    requestLogger.info("content-sanitizer.invoked", { code: "content_sanitizer.invoked", invocationId: event.invocationId, accountId: event.accountId });
    logger = requestLogger;
  }

  // Holds the raw MIME (full headers + body) once the fetch completes, so the slow
  // timer below can dump the exact message that is parsing slowly into CloudWatch —
  // the timer fires from its own closure and has no other way to reach the fetched bytes.
  // Holds a reference to the fetched Buffer (not a string copy) — it is only converted to
  // latin1 if the timer actually fires, so the common path keeps one copy of the MIME.
  const diagnostics: { rawMime?: Buffer } = {};

  // Fires on its own clock at the 50s mark regardless of whether processEmail ever
  // settles — a stuck fetch/parse would never reach a `finally` after `await`, since
  // the await itself never returns. This is a plain timer, not a Promise.race, precisely
  // so it still fires even if the awaited work hangs all the way to the Lambda timeout.
  const slowInvocationTimer = setTimeout(() => {
    logger?.reportToDevTeam("Content sanitizer invocation exceeded 50s — at risk of Lambda timeout.", { code: "content_sanitizer.slow_invocation", elapsedMs: Date.now() - start, accountId: event.accountId, rawMime: diagnostics.rawMime?.toString("latin1") });
  }, SLOW_INVOCATION_THRESHOLD_MS);

  // One happy-dom Window for the whole invocation (DOMPurify + post-processing + link
  // extraction), closed in `finally` whatever happens — an unclosed Window keeps its DOM
  // and timers alive in the warm execution environment across invocations.
  const window = new Window({ url: "about:blank" });

  let response: ContentSanitizeResponse | ContentSanitizeError;
  try {
    response = await processEmail(event, window, logger, diagnostics);
  } catch (e) {
    response = {
      success: false,
      error: { message: e instanceof Error ? e.message : String(e), type: "internal_error" },
    };
  } finally {
    clearTimeout(slowInvocationTimer);
    delete diagnostics.rawMime;
    try {
      await window.happyDOM.close();
    } catch (e) {
      logger?.warn(`Failed to close happy-dom Window: ${e instanceof Error ? e.message : e}`, { code: "content_sanitizer.window_close_failed", error: e });
    }
  }
  response.memory = readMemoryUsage();
  return response;
}

function readMemoryUsage(): SanitizerMemoryUsage {
  // resourceUsage().maxRSS is in kilobytes.
  return {
    maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    limitMb: Number(process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE ?? 0),
  };
}

async function processEmail(event: ContentSanitizeRequest, window: Window, logger?: Logger, diagnostics?: { rawMime?: Buffer }): Promise<ContentSanitizeResponse | ContentSanitizeError> {
  // 1. Fetch raw MIME via presignedGetUrl
  logger?.trackPoint("fetch_mime_start");
  let rawMime: Buffer;
  try {
    const response = await fetch(event.presignedGetUrl);
    if (!response.ok) {
      let body = "";
      try { body = (await response.text()).slice(0, 500); } catch { /* body is best-effort diagnostic */ }
      return {
        success: false,
        error: { message: `Failed to fetch MIME: HTTP ${response.status} ${body}`.trim(), type: "fetch_failed" },
      };
    }
    rawMime = Buffer.from(await response.arrayBuffer());
    // Hand the fetched bytes to the slow-invocation timer so a near-timeout logs the
    // exact message (converted to latin1 — byte-faithful, unlike utf8 — only if it fires).
    if (diagnostics) diagnostics.rawMime = rawMime;
    logger?.trackPoint("fetch_mime_complete", { sizeBytes: rawMime.length });
  } catch (e) {
    return {
      success: false,
      error: { message: `Failed to fetch MIME: ${e instanceof Error ? e.message : "unknown error"}`, type: "fetch_failed" },
    };
  }

  // 1b. Build a display-safe copy of the raw MIME (attachments stripped, small inline
  // images kept — see raw-email-display.ts) and upload it. This is what the "view original
  // email" / download-as-.eml feature serves; the true original is never exposed through
  // that path. Best-effort — a failure here must not fail the whole sanitize, the feature
  // just falls back to unavailable for this message.
  logger?.trackPoint("display_raw_build_start");
  try {
    const displayRaw = buildDisplayRawEmail(rawMime.toString("latin1"));
    if (!displayRaw) {
      logger?.error("Display-raw build produced an empty body — nothing valid to upload.", { code: "content_sanitizer.display_raw_empty", accountId: event.accountId, keyPrefix: event.keyPrefix, sizeBytes: rawMime.length });
      logger?.trackPoint("display_raw_build_complete", { uploaded: false, detail: "empty display body" });
    } else {
      const key = `${event.keyPrefix}raw-display.eml`;
      const uploadResult = await uploadViaPresignedPost(event.presignedPost, key, Buffer.from(displayRaw, "latin1"), "message/rfc822", buildContentDisposition("message/rfc822", "original.eml"));
      uploadResult.match(
        () => logger?.trackPoint("display_raw_build_complete", { uploaded: true }),
        error => logger?.trackPoint("display_raw_build_complete", { uploaded: false, detail: error.reason }),
      );
    }
  } catch (e) {
    logger?.trackPoint("display_raw_build_failed", { detail: e instanceof Error ? e.message : "unknown" });
  }

  // 2. Parse with mailparser
  logger?.trackPoint("mime_parse_start");
  const parseStart = Date.now();
  let parsed;
  try {
    // keepCidLinks: mailparser's default behaviour is to eagerly replace every `cid:`
    // reference in the HTML with a base64 data URI itself, before this file ever sees the
    // parsed message — which would silently bypass the inline-image size/count budget below.
    // With this set, `cid:` references are left as-is in parsed.html for us to resolve.
    parsed = await simpleParser(rawMime, { keepCidLinks: true });
    const parseElapsedMs = Date.now() - parseStart;
    logger?.trackPoint("mime_parse_complete");
    if (parseElapsedMs > SLOW_PARSE_THRESHOLD_MS) {
      logger?.reportToDevTeam("MIME parse exceeded 10s.", { code: "content_sanitizer.slow_parse", elapsedMs: parseElapsedMs, sizeBytes: rawMime.length, accountId: event.accountId, rawMime: rawMime.toString("latin1") });
    }
  } catch (e) {
    return {
      success: false,
      error: { message: `MIME parse error: ${e instanceof Error ? e.message : "unknown error"}`, type: "parse_error" },
    };
  }

  // 3. Validate: from present
  const from = parseAddress(parsed.from);
  if (!from) {
    return {
      success: false,
      error: { message: "Sender address is required", type: "missing_sender" },
    };
  }

  // 4. Validate: attachment count ≤ 50, total size ≤ 25MB
  //
  // Bounce/DSN detection: a `multipart/report; report-type=delivery-status` message's
  // machine-readable `message/delivery-status` part has no filename/disposition, so
  // mailparser folds it straight into parsed.text rather than surfacing it as an attachment
  // (see parseDeliveryStatusPart) — nothing to exclude from the attachment loop below.
  const attachments = parsed.attachments ?? [];
  const rawBounceInfo = isDeliveryStatusReport(parsed) && parsed.text ? parseDeliveryStatusPart(parsed.text) : undefined;
  // A bounced calendar reply is routine noise, not something worth reporting — see
  // echoedOriginalIsCalendarReply. Drop it here, at the source, so nothing downstream
  // (processor WARN log, suppression, notice classification) ever sees it.
  const bounceInfo = rawBounceInfo && !echoedOriginalIsCalendarReply(attachments) ? rawBounceInfo : undefined;
  if (attachments.length > MAX_ATTACHMENTS) {
    return {
      success: false,
      error: { message: `Message has ${attachments.length} attachments, exceeds limit of ${MAX_ATTACHMENTS}`, type: "limits_exceeded" },
    };
  }

  const totalAttachmentSize = attachments.reduce((sum, a) => sum + a.size, 0);
  if (totalAttachmentSize > MAX_TOTAL_ATTACHMENT_SIZE) {
    return {
      success: false,
      error: { message: `Total attachment size ${totalAttachmentSize} bytes exceeds limit of 25MB`, type: "limits_exceeded" },
    };
  }
  logger?.trackPoint("attachment_limits_validated", { attachmentCount: attachments.length, totalAttachmentSize });

  // 5. Build CID map for inline images and upload real attachments to S3
  let uploadIndex = 0;
  const attachmentRefs: AttachmentRef[] = [];
  const cidMap: Record<string, string> = {};
  const inlineImages: Array<{ mimeType: string; content: Buffer }> = [];
  const attachmentsWithBytes: Array<{ filename: string; mimeType: string; content: Buffer; s3Key?: string }> = [];
  const droppedAttachments: DroppedAttachment[] = [];
  const inlineImageRefs: InlineImageRef[] = [];
  // Raw bytes of each over-budget inline image, keyed by contentId. Kept only for the
  // orphan-dedup decision after HTML sanitization (tiered content comparison) — never
  // persisted. InlineImageRef itself carries no bytes (it is a stored type).
  const inlineImageBytes = new Map<string, Buffer>();
  let inlinedDataUriCount = 0;

  for (const attachment of attachments) {
    // Recover the true content type: a mislabeled or absent header (senders routinely ship
    // PDFs/images as octet-stream) breaks the dashboard's inline preview and the served S3
    // Content-Type. resolveContentType trusts magic bytes first, then a specific declared
    // type, then the filename extension.
    const contentType = resolveContentType({
      content: attachment.content,
      declaredType: attachment.contentType,
      filename: attachment.filename,
    });

    if (attachment.size > MAX_SINGLE_ATTACHMENT_SIZE) {
      droppedAttachments.push({
        filename: ensureFilenameExtension(attachment.filename ?? `attachment-${uploadIndex}`, contentType),
        mimeType: contentType,
        sizeBytes: attachment.size,
        reason: "too_large",
      });
      continue;
    }

    // `cid` (not `contentId`) is the bracket-stripped form mailparser itself matches
    // `cid:` references against — it's what appears bare in `<img src="cid:...">`.
    // Gmail adds Content-ID to ALL parts (even PDFs, pkpass, ICS) — only treat as
    // inline when the part is NOT explicitly marked Content-Disposition: attachment.
    if (attachment.cid && attachment.contentDisposition !== "attachment") {
      const cid = attachment.cid;
      const fitsInlineBudget = attachment.size <= MAX_INLINE_DATA_URI_SIZE && inlinedDataUriCount < MAX_INLINE_DATA_URI_COUNT;

      if (fitsInlineBudget) {
        // Small inline image, still within the per-message budget — embed as a data URI, no S3 upload needed
        cidMap[cid] = `data:${contentType};base64,${attachment.content.toString("base64")}`;
        inlinedDataUriCount++;
        if (contentType.startsWith("image/")) {
          inlineImages.push({ mimeType: contentType, content: attachment.content });
        }
      } else {
        // Too large, or past the per-message inline budget — upload to S3 like a regular
        // attachment instead of embedding. Its `cid:` reference is deliberately left
        // unresolved below; the API layer resolves it to a CDN url at read time.
        const s3Key = `${event.keyPrefix}${uploadIndex}`;
        const filename = ensureFilenameExtension(attachment.filename ?? `inline-${uploadIndex}`, contentType);
        const uploadResult = await uploadViaPresignedPost(
          event.presignedPost,
          s3Key,
          attachment.content,
          contentType,
          buildContentDisposition(contentType, filename),
        );

        if (uploadResult.isOk()) {
          inlineImageRefs.push({ contentId: cid, mimeType: contentType, sizeBytes: attachment.size, s3Key, filename });
          inlineImageBytes.set(cid, attachment.content);
          // Still eligible for QR scanning via the attachment-image path in extractAssets
          if (contentType.startsWith("image/")) {
            attachmentsWithBytes.push({ filename, mimeType: contentType, content: attachment.content, s3Key });
          }
        } else {
          droppedAttachments.push({ filename, mimeType: contentType, sizeBytes: attachment.size, reason: "upload_failed", detail: uploadResult.error.reason });
        }
        uploadIndex++;
      }
      continue;
    }

    const s3Key = `${event.keyPrefix}${uploadIndex}`;
    const filename = ensureFilenameExtension(attachment.filename ?? `attachment-${uploadIndex}`, contentType);
    const uploadResult = await uploadViaPresignedPost(
      event.presignedPost,
      s3Key,
      attachment.content,
      contentType,
      buildContentDisposition(contentType, filename),
    );

    if (uploadResult.isOk()) {
      attachmentRefs.push({ filename, mimeType: contentType, sizeBytes: attachment.size, s3Key });
      attachmentsWithBytes.push({ filename, mimeType: contentType, content: attachment.content, s3Key });
    } else {
      droppedAttachments.push({ filename, mimeType: contentType, sizeBytes: attachment.size, reason: "upload_failed", detail: uploadResult.error.reason });
    }

    uploadIndex++;
  }
  logger?.trackPoint("attachments_processed", { attachmentRefCount: attachmentRefs.length, inlineImageCount: inlineImages.length, inlineImageRefCount: inlineImageRefs.length, droppedCount: droppedAttachments.length });
  if (droppedAttachments.length > 0) {
    const reasonSummary = summarizeDroppedReasons(droppedAttachments);
    logger?.reportToDevTeam(`Attachment(s) dropped from message: ${reasonSummary}`, {
      code: "content_sanitizer.attachments_dropped",
      accountId: event.accountId,
      droppedCount: droppedAttachments.length,
      dropped: droppedAttachments.map(d => ({ mimeType: d.mimeType, sizeBytes: d.sizeBytes, reason: d.reason, detail: d.detail })),
    });
  }

  // 6. Sanitize HTML and inline CID images
  let htmlBody: string | undefined;
  let htmlBodyHeight: number | undefined;
  const extractedLinks: Array<{ url: string; text: string | null }> = [];

  if (parsed.html) {
    const htmlInput = typeof parsed.html === "string" ? parsed.html : "";
    const sanitized = sanitizeHtml(htmlInput, window);
    const inlineImageContentIds = new Set(inlineImageRefs.map(ref => ref.contentId));
    htmlBody = sanitized.html.replace(/cid:([^"'\s>]+)/g, (match, id: string) => {
      if (id in cidMap) return cidMap[id] ?? "";
      if (inlineImageContentIds.has(id)) return match; // resolved to a CDN url at API read time
      return "";
    });
    htmlBodyHeight = sanitized.estimatedHeightPx;
    logger?.trackPoint("html_sanitized", { htmlLength: htmlInput.length });

    // Extract links from raw HTML using a DOM parser (before sanitization strips tracking pixels etc.)
    const linkDoc = window.document.implementation.createHTMLDocument();
    linkDoc.body.innerHTML = htmlInput;
    const seenUrls = new Set<string>();
    for (const anchor of linkDoc.querySelectorAll("a[href]")) {
      const href = anchor.getAttribute("href");
      if (!href) continue;
      try {
        const url = new URL(href);
        if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      } catch {
        continue;
      }
      if (seenUrls.has(href)) continue;
      seenUrls.add(href);
      const anchorText = (anchor.textContent ?? "").trim();
      const text = anchorText && anchorText !== href ? anchorText : null;
      extractedLinks.push({ url: href, text });
    }
    logger?.trackPoint("links_extracted_from_html", { linkCount: extractedLinks.length });
  }

  // Fallback: extract bare URLs from text body ONLY when no HTML part exists.
  // When HTML is present, it is the rendered view — text/plain may contain attacker-injected
  // URLs invisible to the user's mail client. Never trust text-body links if HTML exists.
  if (!parsed.html && parsed.text) {
    const urlRegex = /https?:\/\/[^\s<>"')\]]+/gi;
    const seenUrls = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = urlRegex.exec(parsed.text)) !== null) {
      const href = match[0];
      if (seenUrls.has(href)) continue;
      seenUrls.add(href);
      extractedLinks.push({ url: href, text: null });
    }

    // Text-only message (e.g. a plain-text newsletter) — the processor only persists
    // htmlBody on inbound signals (see InboundEmailSignalData), so without this the
    // message would be stored with no visible body at all. Render the plain text as
    // escaped, pre-formatted HTML so it flows through the existing display pipeline.
    htmlBody = textToHtml(parsed.text);
    htmlBodyHeight = estimateHtmlHeight(htmlBody, window);
    logger?.trackPoint("links_extracted_from_text_fallback", { linkCount: extractedLinks.length });
  }

  // 8. Body-or-attachments invariant for inline images.
  //
  // An over-budget inline image was recorded as an InlineImageRef on the assumption its
  // `cid:` token survives in the rendered body and gets swapped for a CDN url at API read
  // time. That assumption fails for an orphaned cid — one the sanitizer stripped, or that
  // never appeared in the HTML (e.g. a Content-ID part with no matching <img>, or a
  // text-only message). Such an image would render nowhere AND not appear as an attachment:
  // invisible and unreachable. Promote such an inline image into the attachment list so it
  // stays viewable/downloadable — UNLESS it duplicates a referenced inline image, in which
  // case promoting it would surface a redundant phantom attachment. An orphan is treated as
  // a duplicate when it matches a referenced image by EITHER:
  //   - filename (e.g. Gmail ships the same logo twice, once with a cid the HTML uses and
  //     once with a cid it doesn't — both named image_0.png), or
  //   - byte content (the same image shipped under two different filenames), compared via
  //     the cheap tiered check in bytesAreDuplicate.
  // Duplicates are dropped; genuinely unique orphans are still promoted.
  const renderedBody = htmlBody ?? "";
  const orphanedInlineImages = inlineImageRefs.filter(ref => !renderedBody.includes(`cid:${ref.contentId}`));
  const referencedInlineImages = inlineImageRefs.filter(ref => renderedBody.includes(`cid:${ref.contentId}`));
  const referencedFilenames = new Set(referencedInlineImages.map(ref => ref.filename));
  const isDuplicateOfReferenced = (orphan: InlineImageRef): boolean => {
    if (referencedFilenames.has(orphan.filename)) return true;
    const orphanBytes = inlineImageBytes.get(orphan.contentId);
    if (!orphanBytes) return false;
    return referencedInlineImages.some(ref => {
      const refBytes = inlineImageBytes.get(ref.contentId);
      return refBytes !== undefined && bytesAreDuplicate(orphanBytes, refBytes);
    });
  };
  const promotedInlineImages = orphanedInlineImages.filter(orphan => !isDuplicateOfReferenced(orphan));
  const droppedDuplicateInlineImages = orphanedInlineImages.filter(orphan => isDuplicateOfReferenced(orphan));
  for (const orphan of promotedInlineImages) {
    attachmentRefs.push({
      filename: orphan.filename,
      mimeType: orphan.mimeType,
      sizeBytes: orphan.sizeBytes,
      s3Key: orphan.s3Key,
    });
  }
  if (promotedInlineImages.length > 0) {
    logger?.trackPoint("inline_images_promoted_to_attachments", { promotedCount: promotedInlineImages.length });
  }
  if (droppedDuplicateInlineImages.length > 0) {
    logger?.trackPoint("duplicate_inline_images_dropped", { droppedCount: droppedDuplicateInlineImages.length });
  }

  // 9. Build response
  const to = parseAddressList(parsed.to);
  const cc = parseAddressList(parsed.cc);
  const replyTo = parseAddress(parsed.replyTo);
  const subject = parsed.subject ?? "";

  const headers = parseHeaderLines(parsed.headerLines);
  logger?.trackPoint("headers_extracted", { headerCount: Object.keys(headers).length });

  // 7. Extract scannable assets (QR codes, PKPass barcodes) — best-effort
  let extractedAssets: ExtractedAsset[] = [];
  const qrScanIssues: QrScanIssue[] = [];
  try {
    extractedAssets = await extractAssets(inlineImages, attachmentsWithBytes, qrScanIssues);
    logger?.trackPoint("assets_extracted", { assetCount: extractedAssets.length, qrScanIssueCount: qrScanIssues.length });
  } catch (e) {
    // extraction failure must never fail the sanitizer
    qrScanIssues.push({ source: "extraction", reason: "extraction_failed", detail: e instanceof Error ? e.message : String(e) });
    logger?.trackPoint("assets_extraction_failed");
  }

  const result: ContentSanitizeResponse = {
    success: true,
    ...(qrScanIssues.length > 0 ? { qrScanIssues } : {}),
    parsed: {
      from,
      to,
      cc,
      subject,
      attachments: attachmentRefs,
      headers,
      headerFields: toEmailHeaderFields(headers),
      verifiedDkimDomains: await verifyDkimDomains(rawMime, undefined, logger),
      ...(event.verifyNewestArcSeal ? { newestArcSeal: await verifyNewestArcSeal(rawMime, undefined, logger) } : {}),
    },
  };

  // Add optional fields only if present
  if (replyTo) {
    result.parsed.replyTo = replyTo;
  }
  if (parsed.text) {
    result.parsed.textBody = parsed.text;
  }
  if (htmlBody) {
    result.parsed.htmlBody = htmlBody;
    if (htmlBodyHeight !== undefined) result.parsed.htmlBodyHeight = htmlBodyHeight;
  }
  if (parsed.date) {
    result.parsed.sentAt = parsed.date.toISOString();
  }
  if (extractedAssets.length > 0) {
    result.parsed.assets = extractedAssets;
  }
  if (extractedLinks.length > 0) {
    result.parsed.links = extractedLinks;
  }
  if (droppedAttachments.length > 0) {
    result.parsed.droppedAttachments = droppedAttachments;
  }
  // Only body-referenced inline images stay as inlineImages (resolved to CDN urls at read
  // time). Orphaned ones were promoted into attachmentRefs above and must not also appear
  // here, or they'd be both an attachment and an unresolved inline ref.
  if (referencedInlineImages.length > 0) {
    result.parsed.inlineImages = referencedInlineImages;
  }
  if (bounceInfo) {
    result.parsed.bounce = bounceInfo;
  }

  logger?.trackPoint("response_built");
  return result;
}
