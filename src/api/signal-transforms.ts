/**
 * Shared signal/thread transform functions used by both signalsApi and threadsApi.
 */
import type {
  Thread as DbThread,
  AnySignal,
  Attachment,
  EmailSignalData,
  InboundEmailSignalData,
  InlineImageRef,
  DeliverabilitySignalData,
  MatchedRuleResult,
  Signal as DbSignal,
  Workflow,
} from "../types/index.js";
import type * as Api from "./schemas.js";
import { ok, err, type Result, unknownSignalTypeError, type UnknownSignalTypeError } from "../errors.js";
import type { Logger } from "../logger.js";

// matchedRules is an append-only trace (e.g. a signal dismissed from quarantine gets a second
// SR-00 entry alongside whatever originally quarantined it). Collapse same-id entries down to the
// last one found before returning to the client, so re-evaluations/dismissals read as the current
// explanation rather than a duplicate-keyed list.
function collapseMatchedRules(rules: MatchedRuleResult[]): MatchedRuleResult[] {
  const byRuleId = new Map<string, MatchedRuleResult>();
  for (const rule of rules) byRuleId.set(rule.ruleId, rule);
  return [...byRuleId.values()];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Mirrors the detection in processor/calendar/ics-parser.ts (text/calendar media type OR
// .ics extension). Kept local so the API transform layer takes no dependency on processor
// code — the rule is a stable IETF media type, not business logic that can drift.
function isCalendarAttachment(attachment: Attachment): boolean {
  if (attachment.mimeType.toLowerCase().startsWith("text/calendar")) return true;
  if (attachment.filename.toLowerCase().endsWith(".ics")) return true;
  return false;
}

// s3Key-only references left by the content sanitizer (never a baked-in URL, so CDN config can
// change without a data migration) are resolved to CDN urls here, at the moment attachments and
// htmlBody are shaped for the wire: Attachment.s3Key -> the DTO's `url`, and any unresolved
// `cid:{contentId}` in htmlBody (an inline image too large, or past the per-message budget, to
// embed as a data URI — see MAX_INLINE_DATA_URI_SIZE / MAX_INLINE_DATA_URI_COUNT in the content
// sanitizer) -> the matching InlineImageRef's CDN url. inlineImages itself is never surfaced —
// it is write-side plumbing for this substitution, not something the client needs.
function resolveInlineImageUrls(htmlBody: string, inlineImages: InlineImageRef[] | undefined, cdnBase: string): string {
  if (!inlineImages || inlineImages.length === 0) return htmlBody;
  let resolved = htmlBody;
  for (const ref of inlineImages) {
    resolved = resolved.replace(new RegExp(`cid:${escapeRegExp(ref.contentId)}`, "g"), `${cdnBase}/${ref.s3Key}`);
  }
  return resolved;
}

// Calendar (.ics) attachments are surfaced as first-class calendar_event signals
// — the raw invite file is redundant noise in the attachment list, so it is not returned
// to the client. The stored attachment ref is left untouched (the calendar processor and
// post-approval handler still read it); this filter is API-read-side only.
function toApiAttachments(attachments: Attachment[], cdnBase: string): Api.Attachment[] {
  return attachments
    .filter(a => !isCalendarAttachment(a))
    .map(a => ({ filename: a.filename, mimeType: a.mimeType, sizeBytes: a.sizeBytes, url: `${cdnBase}/${a.s3Key}` }));
}

export function toApiThread(thread: DbThread): Api.Thread {
  return {
    threadId: thread.id,
    workflow: thread.workflow as Api.Thread["workflow"],
    labels: thread.labels,
    status: thread.status as Api.Thread["status"],
    summary: thread.summary,
    lastSignalAt: thread.lastSignalAt,
    ...(thread.deletedAt ? { deletedAt: thread.deletedAt } : {}),
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    // A saved thread has no retention to speak of — clients read `saved` instead.
    ...(thread.retentionDuration && !thread.saved ? { retentionDuration: thread.retentionDuration as Api.Thread["retentionDuration"] } : {}),
    saved: thread.saved === true,
    ...(thread.urgency ? { urgency: thread.urgency as Api.Thread["urgency"] } : {}),
    ...(thread.followupAt ? { followupAt: thread.followupAt } : {}),
    sender: { address: thread.sender?.address ?? "", ...(thread.sender?.name ? { name: thread.sender.name } : {}) },
    recipientAddress: thread.recipientAddress ?? "",
    subject: thread.subject ?? "",
  };
}

function toApiSource(source: DbSignal["source"]): "system" | "user" {
  return source === "user" ? "user" : "system";
}

// Workflows where an unsubscribe link is meaningful to surface. Bulk/marketing-style mail
// (content) and low-stakes relationship mail (conversation, notice, onboarding) legitimately
// carry a manage-preferences/unsubscribe link; unspecified is kept because we can't rule it
// out. Every other workflow (auth, payments, package, travel, healthcare, job, support,
// crm, events, healthcheck, test) is transactional/operational — an unsubscribe there is noise
// or actively misleading, so it is stripped from the DTO at read time (the stored signal keeps
// it for the one-click unsubscribe action).
const UNSUBSCRIBE_WORKFLOWS = new Set<Workflow>(["content", "conversation", "notice", "onboarding", "unspecified"]);

function workflowKeepsUnsubscribe(workflow: Workflow): boolean {
  return UNSUBSCRIBE_WORKFLOWS.has(workflow);
}

function toApiEmailSignalData(data: EmailSignalData, source: DbSignal["source"], cdnBase: string): Api.InboundEmailSignalData | Api.OutboundEmailSignalData {
  // A user-composed message (draft or sent) is outbound. Keying on `source` — not on
  // `sendInitiatedAt` — is what surfaces the body of a saved-but-unsent draft: an unsent draft
  // has no sendInitiatedAt, so the old check misrouted it to the inbound serializer and dropped
  // its body entirely.
  if (source === "user") {
    // Outbound email (user-composed). DB stores the markdown source in textBody; the API
    // contract calls it `body` in both directions (matching inbound). htmlBody is only present
    // on sent messages that rendered an HTML part, so fall back to it when textBody is absent.
    const outboundData = data as import("../types/index.js").OutboundEmailSignalData;
    const outboundBody = outboundData.textBody ?? outboundData.htmlBody;
    const outbound: Api.OutboundEmailSignalData = {
      from: data.from,
      to: data.to,
      cc: data.cc,
      bcc: outboundData.bcc,
      ...(data.replyTo ? { replyTo: data.replyTo } : {}),
      subject: data.subject,
      ...(outboundBody ? { body: outboundBody } : {}),
      attachments: toApiAttachments(data.attachments ?? [], cdnBase),
      sendInitiatedAt: outboundData.sendInitiatedAt ?? "",
      ...(outboundData.sentAt ? { sentAt: outboundData.sentAt } : {}),
      ...(outboundData.sendFailureReason ? { sendFailureReason: outboundData.sendFailureReason } : {}),
    };
    return outbound;
  }

  // Inbound email
  const inboundData = data as InboundEmailSignalData;
  const inbound: Api.InboundEmailSignalData = {
    receivedAt: data.receivedAt,
    summary: data.summary,
    ...(data.urgency ? { urgency: data.urgency as Api.InboundEmailSignalData["urgency"] } : {}),
    from: data.from,
    to: data.to,
    cc: data.cc,
    ...(data.replyTo ? { replyTo: data.replyTo } : {}),
    subject: data.subject,
    ...(inboundData.htmlBody ? { body: resolveInlineImageUrls(inboundData.htmlBody, inboundData.inlineImages, cdnBase) } : {}),
    ...(inboundData.htmlBody && inboundData.htmlBodyHeights?.length ? { bodyHeights: inboundData.htmlBodyHeights } : {}),
    attachments: toApiAttachments(data.attachments ?? [], cdnBase),
    headers: data.headers ?? {},
    recipientAddress: data.recipientAddress,
    workflow: inboundData.workflow as Api.InboundEmailSignalData["workflow"],
    ...(inboundData.workflowData ? { workflowData: inboundData.workflowData as Api.InboundEmailSignalData["workflowData"] } : {}),
    ...(data.matchedRules ? { matchedRules: collapseMatchedRules(data.matchedRules) as Api.InboundEmailSignalData["matchedRules"] } : {}),
    ...(inboundData.unsubscribe && workflowKeepsUnsubscribe(inboundData.workflow) ? { unsubscribe: inboundData.unsubscribe } : {}),
  };
  return inbound;
}

const isHtml = (fmttype: unknown) => typeof fmttype === "string" && fmttype.toLowerCase() === "text/html";

/** The organizer's own HTML description: a non-derived STYLED-DESCRIPTION (RFC 9073), else Outlook's X-ALT-DESC. */
function descriptionHtmlOf(original: import("../types/calendar.js").OriginalCalendar | undefined): string | undefined {
  const styled = (original?.vevent.styledDescription ?? []).map(line => line.value)
    .find(description => isHtml(description.parameters["fmttype"]) && String(description.parameters["derived"] ?? "").toUpperCase() !== "TRUE");
  if (styled) return styled.value;
  return original?.vevent.xProperties?.find(property => property.name === "x-alt-desc" && isHtml(property.parameters?.["fmttype"]))?.value;
}

function toApiCalendarData(type: string, data: unknown): unknown {
  if (type === "calendar_event") {
    const d = data as import("../types/calendar.js").CalendarMeetingData;
    const descriptionHtml = descriptionHtmlOf(d.original);
    return {
      title: d.title,
      ...(d.description ? { description: d.description } : {}),
      ...(descriptionHtml ? { descriptionHtml } : {}),
      startTime: d.startTime,
      ...(d.endTime ? { endTime: d.endTime } : {}),
      ...(d.location ? { location: d.location } : {}),
      ...(d.url ? { url: d.url } : {}),
      organizer: d.organizer,
      ...(d.organizerCn ? { organizerName: d.organizerCn } : {}),
      attendees: (d.attendees ?? []).map(a => ({
        address: a.address,
        ...(a.cn ? { name: a.cn } : {}),
        ...(a.partstat ? { rsvpStatus: a.partstat } : {}),
        ...(a.role ? { optional: a.role === "OPT-PARTICIPANT" } : {}),
      })),
      linkedSignalId: d.linkedSignalId,
      // Base value; the list endpoint overrides it from the collapsed winner's enrichment
      // (spread after this DTO). A calendar_event fetched outside collapse defaults to
      // non-rsvpable — the safe default, since eligibility can only be decided across the
      // whole event group (a later CANCEL vetoes a REQUEST).
      rsvpable: false,
    };
  }
  return data;
}

export function toApiSignal(signal: AnySignal, cdnBase: string): Result<Api.Signal, UnknownSignalTypeError> {
  const base = {
    signalId: signal.id,
    threadId: signal.threadId ?? null,
    source: toApiSource(signal.source),
    status: signal.status as Api.Signal["status"],
    createdAt: signal.createdAt,
  };

  switch (signal.type) {
    case "email": {
      const emailData = signal.data as EmailSignalData;
      if (signal.source === "user") {
        return ok({
          ...base,
          type: "email" as const,
          data: toApiEmailSignalData(emailData, signal.source, cdnBase) as Api.OutboundEmailSignalData,
        } as Api.Signal);
      }
      return ok({
        ...base,
        type: "email" as const,
        data: toApiEmailSignalData(emailData, signal.source, cdnBase) as Api.InboundEmailSignalData,
      } as Api.Signal);
    }
    case "deliverability": {
      const d = signal.data as DeliverabilitySignalData;
      return ok({
        ...base,
        type: "deliverability" as const,
        data: {
          linkedSignalId: d.linkedSignalId,
          bouncedRecipients: d.bouncedRecipients,
          subject: d.subject,
        },
      } as Api.Signal);
    }
    case "invalid_rule_function":
    case "invalid_template_function":
    case "auto_send_blocked":
    case "calendar_event":
    case "domain_misconfiguration":
      // These data shapes match API shapes directly (after DB type cleanup)
      return ok({
        ...base,
        type: signal.type,
        data: toApiCalendarData(signal.type, signal.data),
      } as Api.Signal);
    default:
      return err(unknownSignalTypeError((signal as AnySignal).type, (signal as AnySignal).id));
  }
}

/**
 * Types whose code was removed while their stored items remain in DynamoDB. They are still omitted
 * from responses, but are expected there, so they are not reported. `calendar_response`: removed in
 * 896973b (the RSVP moved onto the calendar event signal).
 */
const RETIRED_SIGNAL_TYPES: ReadonlySet<string> = new Set(["calendar_response"]);

/**
 * Shapes internal signals into their API DTOs for the read endpoints (thread list, single signal,
 * quarantine list, activation). Owns the logger so the one place that can fail — an unrecognised
 * signal type reaching the DB without a matching transform — is logged canonically here, and every
 * caller simply filters the `err` out of its response. The class carries no other state; it exists
 * so transform failures are reported from one place instead of four call sites.
 */
export class SignalTransformer {
  private readonly logger: Logger;

  constructor(logger: Logger) {
    this.logger = logger;
  }

  toApiSignal(signal: AnySignal, cdnBase: string): Result<Api.Signal, UnknownSignalTypeError> {
    const result = toApiSignal(signal, cdnBase);
    if (result.isErr() && !RETIRED_SIGNAL_TYPES.has(result.error.signalType)) {
      this.logger.reportToDevTeam(`Signal of type "${result.error.signalType}" has no API transform and was omitted from the response; a signal type reached the DB without a matching toApiSignal case.`, {
        code: "api.unknown_signal_type",
        levelThreshold: 20,
        signalId: result.error.signalId,
        signalType: result.error.signalType,
      });
    }
    return result;
  }
}
