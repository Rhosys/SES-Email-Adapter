// ---------------------------------------------------------------------------
// Post-Approval Calendar Handler
//
// When a quarantined email signal is approved (status → "active"), this handler
// checks for .ics attachments, processes them (creating the calendar signal),
// and triggers calendar forwarding. This is necessary because quarantined signals
// skip calendar processing during initial ingest.
// ---------------------------------------------------------------------------

import { DateTime } from "luxon";
import type { ContentStore } from "../../content-store.js";

import type { Signal, Thread } from "../../types/index.js";
import type { CalendarEventData, CalendarInviteInvalidData } from "../../types/calendar.js";
import type { ThreadDatabase } from "../../database/thread-database.js";
import type { AccountDatabase } from "../../database/account-database.js";
import type { Logger } from "../../logger.js";
import { generateId } from "../../utils/id.js";
import type { CalendarAttachmentExtractionResult } from "./calendar-event-extraction.js";
import { buildCalendarSignalLookupId } from "./signal-lookup.js";
import type { CalendarForwarder } from "./calendar-forwarder.js";
import { isRsvpRequested } from "./rsvp-request.js";

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

export interface PostApprovalCalendarHandlerDeps {
  threadDb: ThreadDatabase;
  accountDb: AccountDatabase;
  contentStore: ContentStore;
  calendarForwarder: CalendarForwarder;
  logger: Logger;
}

/**
 * After a quarantined email signal is approved and placed on a thread,
 * process any .ics attachment and forward the calendar invite.
 *
 * Takes the extraction the caller already ran (before the thread's single
 * create/update write, so the system:calendar label could be folded into that
 * one write instead of a second update to the same item) rather than fetching
 * and parsing attachments itself.
 *
 * Best-effort: failures are logged but do not fail the approval.
 */
export async function handlePostApprovalCalendar(
  signal: Signal,
  thread: Thread,
  deps: PostApprovalCalendarHandlerDeps,
  extraction: CalendarAttachmentExtractionResult | null,
): Promise<void> {
  const { threadDb, accountDb, contentStore, calendarForwarder, logger } = deps;
  const accountId = signal.accountId;

  if (!extraction) return;

  logger.trackPoint("post_approval_calendar_start", { signalId: signal.id, threadId: thread.id });

  for (const invalid of extraction.invalidAttachments) {
    const invalidId = generateId("sgn-");
    const invalidTimestamp = DateTime.utc().toISO()!;
    const invalidSignal: Signal<CalendarInviteInvalidData> = {
      id: invalidId,
      signalLookupId: invalidId,
      threadId: thread.id,
      accountId,
      source: "signal",
      type: "calendar_invite_invalid",
      status: "active",
      labels: [],
      createdAt: invalidTimestamp,
      data: {
        reason: invalid.reason,
        linkedSignalId: signal.id,
      },
    };
    const invalidSaveResult = await threadDb.saveSignal(invalidSignal);
    if (invalidSaveResult.isErr()) { logger.warn("Failed to save calendar_invite_invalid signal in post-approval", { code: "processor.post_approval_calendar.save_invalid_failed", accountId, error: invalidSaveResult.error }); }
    logger.warn("Post-approval calendar: .ics rejected by parser.", {
      code: "processor.post_approval_calendar.parse_rejected",
      accountId,
      signalId: signal.id,
      reason: invalid.reason,
      filename: invalid.attachment.filename,
    });
  }

  // Cache the account lookup across events — forwarding target doesn't change per event.
  const accountResult = await accountDb.getAccount(accountId);
  const calendarForwardingAddress = accountResult.isOk()
    ? accountResult.value?.defaultCalendarInviteForwardingTargetId ?? ""
    : "";
  const accountTimezone = accountResult.isOk() ? accountResult.value?.timezone : undefined;

  for (const { data: calendarData, rawIcsContent } of extraction.validEvents) {
    const calendarSignalId = generateId("sgn-");
    const calendarTimestamp = DateTime.utc().toISO()!;
    const signalLookupId = buildCalendarSignalLookupId(calendarData.organizer, calendarData.veventUid, calendarData.recurrenceId);

    // Store raw .ics as attachment on the calendar signal
    const icsS3Key = `accounts/${accountId}/calendar/${calendarSignalId}/invite.ics`;
    try {
      await contentStore.saveIcsContentAsCalendar(icsS3Key, rawIcsContent);
    } catch (e) {
      logger.warn("Post-approval calendar: failed to store .ics in content store.", {
        code: "processor.post_approval_calendar.s3_put_failed",
        accountId,
        signalId: signal.id,
        error: e,
      });
      continue;
    }

    // Build calendar signal with linkedSignalId pointing to the email signal
    const calendarSignal: Signal<CalendarEventData> = {
      id: calendarSignalId,
      signalLookupId,
      threadId: thread.id,
      accountId,
      source: "signal",
      type: "calendar_event",
      status: "active",
      labels: [],
      createdAt: calendarTimestamp,
      data: {
        ...calendarData,
        rsvpRequested: isRsvpRequested(calendarData, signal.data.recipientAddress),
        linkedSignalId: signal.id,
      },
    };

    // Forward first — external write before DB writes so a DDB failure never
    // leaves a committed record pointing to a calendar invite that was never sent.
    const forwardResult = await calendarForwarder.forwardInvite(
      {
        calendarSignal,
        calendarForwardingAddress,
        accountId,
        threadId: thread.id,
        aliasAddress: signal.data.recipientAddress,
        ...(accountTimezone ? { timezone: accountTimezone } : {}),
      },
      logger,
    );

    if (forwardResult.isErr()) {
      logger.warn("Post-approval calendar: forwarding failed.", {
        code: "processor.post_approval_calendar.forward_failed",
        accountId,
        signalId: signal.id,
        calendarSignalId,
        error: forwardResult.error,
      });
      continue;
    }

    const saveCalResult = await threadDb.saveCalendarEventSignal(calendarSignal);
    if (saveCalResult.isErr()) {
      logger.warn("Post-approval calendar: failed to save calendar signal.", {
        code: "processor.post_approval_calendar.save_failed",
        accountId,
        signalId: signal.id,
        error: saveCalResult.error,
      });
      continue;
    }

    // system:calendar was already folded into the thread's single create/update write by the
    // caller (signalsApi.ts, before this handler runs) — nothing to apply here.

    logger.info("Post-approval calendar: processed and forwarded.", {
      code: "processor.post_approval_calendar.complete",
      accountId,
      signalId: signal.id,
      calendarSignalId,
      threadId: thread.id,
      method: calendarData.method,
    });
  }
}
