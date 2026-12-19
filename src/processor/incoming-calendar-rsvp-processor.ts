// ---------------------------------------------------------------------------
// IncomingCalendarRsvpProcessor — the lifecycle half of the inbound calendar loop.
//
// A message addressed to {aliasLocalPart}@{accountId}.{serviceDomain} is NOT a normal
// inbound email: it is an RSVP to an invite WE forwarded, coming back from the
// attendee's calendar app. It creates no email signal, has no classification, no
// thread-matching. Its job is narrow: fetch the raw message, pull every .ics part
// on it (MIME parsing delegated to MailparserMimeParser, outside this boundary per
// ADR 011 — a forwarding client can bundle more than one calendar attachment onto a
// single message, e.g. an assistant relaying several attendees' replies together),
// and process each independently: ask CalendarForwarder to validate it (stateless:
// METHOD:REPLY + PARTSTAT + proxy-UID HMAC), then — only on success — look up the
// thread, relay the RSVP back to the organizer from the alias that originally received
// the invite (never the proxy address it arrived at), and record the
// RSVP on the event's calendar_event signal.
//
// Every failure short of that resolves to ok(undefined) with a WARN: a message
// that reached this address but isn't a processable RSVP (no .ics, unparseable,
// wrong METHOD, forged HMAC, unknown thread) is dropped silently, never retried,
// never turned into a signal. Every attachment is still attempted even if one hits a
// genuine infrastructure error (S3/DB) — only after all have run does the first such
// error get returned as err, so a single failure never stops the rest from being relayed.
// ---------------------------------------------------------------------------

import { DateTime } from "luxon";
import { ok, err } from "../errors.js";
import type { DbError, Result } from "../errors.js";
import type { EmailServiceError } from "../email/email-service.js";
import type { InboundSignalMessage } from "./incoming-email-processor.js";
import type { EmailContentStore } from "../content-store.js";
import { MailparserMimeParser } from "../mime-parser.js";
import type { CalendarForwarder } from "./calendar/calendar-forwarder.js";
import { parseIcs } from "./calendar/ics-parser.js";
import { collapseCalendarSignals } from "../api/calendar-collapse.js";
import { isCalendarMeetingSignal } from "../types/calendar.js";
import { calendarMeetingKey } from "./calendar/signal-lookup.js";
import type { Logger } from "../logger.js";
import { isEmailSignal } from "../types/index.js";
import { extractFirstInReplyTo } from "./message-id.js";
import type { Thread, AnySignal, Signal, CalendarRsvpResponse } from "../types/index.js";
import type { CalendarMeetingData, CalendarRsvpData } from "../types/calendar.js";

// ---------------------------------------------------------------------------
// Narrow database surface — only what the RSVP loop touches. Kept minimal so the
// processor never grows an appetite for the wider signal pipeline.
// ---------------------------------------------------------------------------

export interface RsvpThreadStore {
  getThread(accountId: string, id: string): Promise<Result<Thread | null, DbError>>;
  setCalendarEventRsvp(accountId: string, answered: Signal<CalendarMeetingData>, rsvpResponse: CalendarRsvpResponse, sentRsvp?: { sesMessageId: string; outboundMsgId: string }): Promise<Result<Signal<CalendarRsvpData>, DbError>>;
  // Load the thread's signals so the relay path can find the ORIGINAL stored invite for the
  // RSVP's event and collapse the group to its latest state. The inbound REPLY tells us the
  // event identity (via the HMAC proxy UID); the stored invite is what we actually relay.
  listSignals(accountId: string, threadId: string, params: { limit?: number }): Promise<Result<{ items: AnySignal[] }, DbError>>;
  // Load the email that carried the invite, whose envelope recipient is the alias we reply FROM.
  getSignalById(accountId: string, signalId: string, threadId: string): Promise<Result<AnySignal | null, DbError>>;
}

export interface IncomingCalendarRsvpProcessorDeps {
  emailContentStore: EmailContentStore;
  calendarForwarder: CalendarForwarder;
  threadStore: RsvpThreadStore;
  logger: Logger;
}

export class IncomingCalendarRsvpProcessor {
  private readonly emailContentStore: EmailContentStore;
  private readonly calendarForwarder: CalendarForwarder;
  private readonly threadStore: RsvpThreadStore;
  private readonly logger: Logger;
  private readonly mimeParser = new MailparserMimeParser();

  constructor(deps: IncomingCalendarRsvpProcessorDeps) {
    this.emailContentStore = deps.emailContentStore;
    this.calendarForwarder = deps.calendarForwarder;
    this.threadStore = deps.threadStore;
    this.logger = deps.logger;
  }

  async process(msg: InboundSignalMessage): Promise<Result<void, DbError | EmailServiceError>> {
    const recipient = msg.primaryRecipient;

    // --- 1. Fetch raw MIME + extract every .ics part ---
    // A forwarding calendar client can bundle more than one calendar attachment onto a
    // single message (e.g. an assistant relaying several attendees' replies together, or
    // a client that restates the invite alongside the reply) — process each independently
    // so none are silently dropped.
    const { attachments: icsAttachments, inReplyTo } = await this.extractIcsAttachments(msg.s3Key);
    if (icsAttachments.length === 0) {
      // Most likely the user hit "reply" on a forwarded invite instead of RSVPing. Tracked so
      // we can see how often that happens and decide whether such replies need handling.
      const inReplyToMsgId = inReplyTo ? extractFirstInReplyTo(inReplyTo) : null;
      this.logger.reportToDevTeam("Calendar RSVP: no calendar attachment on message — dropping.", {
        code: "processor.calendar_response.no_ics",
        recipient,
        compositeMailMessageId: msg.compositeMailMessageId,
        inReplyToOurMessage: inReplyToMsgId?.toLowerCase().endsWith(".amazonses.com") ?? false,
      });
      return ok(undefined);
    }

    // Attempt every attachment even if one hits a genuine infra error — a bundled message
    // might carry several attendees' replies, and one DB/send failure shouldn't stop the
    // rest from being relayed and recorded. Every failure is logged as it happens (so none
    // are lost even though only the first is returned); the first error is surfaced only
    // after all attachments have been attempted, so SQS retries the whole message.
    let firstError: DbError | EmailServiceError | undefined;
    for (const icsBytes of icsAttachments) {
      const result = await this.processOneIcs(icsBytes, recipient);
      if (result.isErr()) {
        // TransientSesError carries no `message` field, so log the whole typed error rather
        // than interpolate one that might not exist.
        this.logger.error("Calendar RSVP: failed to process attachment.", {
          code: "processor.calendar_response.attachment_failed",
          recipient,
          compositeMailMessageId: msg.compositeMailMessageId,
          error: result.error,
        });
        if (!firstError) firstError = result.error;
      }
    }
    if (firstError) return err(firstError);
    return ok(undefined);
  }

  private async processOneIcs(
    icsBytes: Uint8Array,
    recipient: string,
  ): Promise<Result<void, DbError | EmailServiceError>> {
    // --- 2. Parse the .ics ---
    const parseResult = parseIcs(icsBytes);
    if (parseResult.isErr()) {
      this.logger.warn("Calendar RSVP: failed to parse .ics — dropping.", {
        code: "processor.calendar_response.ics_parse_failed",
        recipient,
        error: parseResult.error,
      });
      return ok(undefined);
    }
    for (const untracked of parseResult.value.untrackedProperties) {
      this.logger.warn(`iCalendar property ${untracked.property} on ${untracked.component} is not tracked; it is not kept or forwarded.`, {
        code: "ics_parser.untracked_property",
        levelThreshold: 20,
        untracked,
        recipient,
        calendarEvent: parseResult.value.calendarData,
      });
    }

    // --- 3. Stateless validation (METHOD:REPLY + PARTSTAT + proxy-UID HMAC) ---
    const validation = await this.calendarForwarder.validateRsvp(parseResult.value.calendarData);
    if (validation.isErr()) {
      this.logger.warn("Calendar RSVP: validation rejected — dropping.", {
        code: validation.error.code,
        recipient,
        rejection: validation.error.kind,
      });
      return ok(undefined);
    }

    const { decision, accountId, threadId, originalVeventUid, recurrenceId } = validation.value;
    const answeredMeetingKey = calendarMeetingKey({ veventUid: originalVeventUid, ...(recurrenceId !== undefined ? { recurrenceId } : {}) });

    // --- 4. Look up the thread (identity is HMAC-authoritative from here on) ---
    const threadResult = await this.threadStore.getThread(accountId, threadId);
    if (threadResult.isErr()) return err(threadResult.error);
    if (!threadResult.value) {
      this.logger.warn("Calendar RSVP: thread not found — dropping.", {
        code: "processor.calendar_response.thread_not_found",
        accountId,
        threadId,
      });
      return ok(undefined);
    }

    // --- 5. Load the ORIGINAL stored invite for this event and collapse its group ---
    // The inbound REPLY authenticated the event identity (via the HMAC proxy UID), but we relay
    // the RSVP off the stored REQUEST, not off the REPLY itself — the invite is the source of the
    // organizer, sequence, and eligibility. This mirrors the API path so both converge on the same
    // original invite and the same sendRsvpToOrganizer validation.
    const groupResult = await this.threadStore.listSignals(accountId, threadId, { limit: 100 });
    if (groupResult.isErr()) return err(groupResult.error);
    const inviteGroup = groupResult.value.items
      .filter(isCalendarMeetingSignal)
      .filter(s => calendarMeetingKey(s.data) === answeredMeetingKey);
    if (inviteGroup.length === 0) {
      this.logger.warn("Calendar RSVP: no stored invite found for the event — dropping.", {
        code: "processor.calendar_response.invite_not_found",
        accountId,
        threadId,
        rsvp: validation.value,
      });
      return ok(undefined);
    }
    const collapse = collapseCalendarSignals(inviteGroup);
    const [winnerId, enrichment] = [...collapse.winners.entries()][0]!;
    const winnerSignal = inviteGroup.find(s => s.id === winnerId)!;
    const originalCalendarMeetingInvite = winnerSignal.data;
    const inviteCancelled = enrichment.cancelledAt !== undefined;

    // Reply FROM the alias that originally received the invite — the envelope recipient of the
    // email that carried it — never the proxy address this RSVP arrived at. Mirrors the API path.
    const emailSignalResult = await this.threadStore.getSignalById(accountId, originalCalendarMeetingInvite.linkedSignalId, threadId);
    if (emailSignalResult.isErr()) return err(emailSignalResult.error);
    const emailSignal = emailSignalResult.value;
    const aliasAddress = emailSignal && isEmailSignal(emailSignal) && "recipientAddress" in emailSignal.data ? emailSignal.data.recipientAddress : "";
    if (!aliasAddress) {
      this.logger.warn("Calendar RSVP: alias address for the original invite not found — dropping.", {
        code: "processor.calendar_response.alias_not_found",
        accountId,
        threadId,
        linkedSignalId: originalCalendarMeetingInvite.linkedSignalId,
      });
      return ok(undefined);
    }

    // --- 6. Relay the RSVP back to the organizer (send-first, record-second) ---
    const replyResult = await this.calendarForwarder.sendRsvpToOrganizer(
      {
        decision,
        originalCalendarMeetingInvite,
        cancelled: inviteCancelled,
        aliasAddress,
        fromAddress: aliasAddress,
        accountId,
        calendarSignalId: winnerSignal.id,
        threadId,
      },
      this.logger,
    );
    if (replyResult.isErr()) return err(replyResult.error);

    // --- 7. Record the RSVP on the event's current (winner) calendar_event, same as the API path ---
    // When the reply was actually relayed, persist its outbound SES messageId + gsi3pk so a later
    // bounce (arriving as an inbound DSN) resolves back to this event instead of being blocked.
    const sentMessageId = replyResult.value.messageId;
    const recordResult = await this.threadStore.setCalendarEventRsvp(
      accountId,
      winnerSignal,
      { decision, respondedAt: DateTime.utc().toISO()! },
      sentMessageId ? { sesMessageId: sentMessageId, outboundMsgId: replyResult.value.outboundMsgId } : undefined,
    );
    if (recordResult.isErr()) return err(recordResult.error);

    this.logger.reportToDevTeam("Calendar RSVP processed successfully.", {
      code: "processor.calendar_response.success",
      accountId,
      threadId,
      rsvp: validation.value,
      calendarEvent: winnerSignal,
    });

    return ok(undefined);
  }

  /**
   * Fetch the raw inbound MIME from S3 and return the bytes of every
   * text/calendar (or .ics) part present. MIME parsing lives in
   * MailparserMimeParser (outside src/processor/) per ADR 011.
   */
  private async extractIcsAttachments(s3Key: string): Promise<{ attachments: Uint8Array[]; inReplyTo?: string }> {
    const rawMime = await this.emailContentStore.getRawEmail(s3Key);
    return this.mimeParser.extractCalendarAttachments(Buffer.from(rawMime));
  }
}
