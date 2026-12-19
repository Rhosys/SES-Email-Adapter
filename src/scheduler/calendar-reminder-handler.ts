import { DateTime } from "luxon";

import { ok, err } from "../errors.js";
import type { Result, DbError } from "../errors.js";
import type { Signal, Thread } from "../types/index.js";
import type { CalendarEventData } from "../types/calendar.js";
import { isCalendarMeetingSignal, isCalendarRsvpSignal } from "../types/calendar.js";
import { collapseCalendarSignals } from "../api/calendar-collapse.js";
import { calendarEventSortKey, rsvpSortKey } from "../processor/calendar/signal-lookup.js";
import type { Notifier } from "../notifier/types.js";
import type { Logger } from "../logger.js";
import type { CalendarReminderMessage } from "./calendar-reminder.js";

export interface CalendarReminderThreadDb {
  listCalendarEventSignals(accountId: string, signalLookupId: string): Promise<Result<Signal<CalendarEventData>[], DbError>>;
  getThread(accountId: string, threadId: string): Promise<Result<Thread | null, DbError>>;
}

/**
 * Handles both calendar reminders (day-of and RSVP). Every calendar event signal gets its own
 * schedules and none is ever rescheduled or deleted, so at fire time the meeting is rebuilt from
 * DynamoDB and the reminder only notifies if the calendar event signal it was created for is still
 * the meeting's current state.
 */
export class CalendarReminderHandler {
  private readonly threadDb: CalendarReminderThreadDb;
  private readonly notifier: Notifier;
  private readonly logger: Logger;

  constructor(deps: { threadDb: CalendarReminderThreadDb; notifier: Notifier; logger: Logger }) {
    this.threadDb = deps.threadDb;
    this.notifier = deps.notifier;
    this.logger = deps.logger;
  }

  async process(message: CalendarReminderMessage): Promise<Result<void, DbError>> {
    const { accountId, signalLookupId, sortKey, sqsMessageAttributeMessageType: purpose } = message;
    this.logger.info("Calendar reminder: processing", { code: "calendar_reminder.start", message });

    const partitionResult = await this.threadDb.listCalendarEventSignals(accountId, signalLookupId);
    if (partitionResult.isErr()) return err(partitionResult.error);
    const meetingSignals = partitionResult.value.filter(isCalendarMeetingSignal);
    const scheduled = meetingSignals.find(s => calendarEventSortKey(s.data) === sortKey);
    if (!scheduled) {
      // We created this schedule for a calendar event signal we stored — its absence is a
      // data-integrity fault (bad write, premature TTL), not a benign stale fire.
      this.logger.error("Calendar reminder: the calendar event signal it was scheduled for is not stored, discarding.", { code: "calendar_reminder.signal_missing", message, storedSortKeys: partitionResult.value.map(s => isCalendarMeetingSignal(s) ? calendarEventSortKey(s.data) : isCalendarRsvpSignal(s) ? rsvpSortKey(s.data) : null) });
      return ok(undefined);
    }

    const collapse = collapseCalendarSignals(meetingSignals);
    if (!collapse.winners.has(scheduled.id)) {
      const winner = meetingSignals.find(s => collapse.winners.has(s.id));
      if (winner?.data.method === "CANCEL") {
        this.logger.reportToDevTeam("Calendar reminder: the meeting was cancelled, discarding.", { code: "calendar_reminder.cancelled", message, scheduled, winner });
      } else {
        this.logger.reportToDevTeam("Calendar reminder: a later message replaced the one this reminder was scheduled for, discarding.", { code: "calendar_reminder.superseded", message, scheduled, winner });
      }
      return ok(undefined);
    }

    const eventStart = DateTime.fromISO(scheduled.data.startTime, { zone: "utc" });
    if (!eventStart.isValid || eventStart <= DateTime.utc()) {
      this.logger.reportToDevTeam("Calendar reminder: the meeting has started, discarding.", { code: "calendar_reminder.event_passed", message, scheduled });
      return ok(undefined);
    }

    if (purpose === "rsvp_reminder") {
      const answered = partitionResult.value.some(s => isCalendarRsvpSignal(s) && rsvpSortKey(s.data) === rsvpSortKey(scheduled.data));
      if (answered) {
        this.logger.reportToDevTeam("Calendar reminder: the user already answered, discarding.", { code: "calendar_reminder.already_responded", message, scheduled });
        return ok(undefined);
      }
    }

    const threadId = scheduled.threadId ?? message.threadId;
    const threadResult = await this.threadDb.getThread(accountId, threadId);
    if (threadResult.isErr()) return err(threadResult.error);
    const thread = threadResult.value;
    if (!thread) {
      this.logger.reportToDevTeam("Calendar reminder: thread not found, discarding.", { code: "calendar_reminder.thread_missing", message, scheduled, threadId });
      return ok(undefined);
    }

    return this.notifier.notifyThread(accountId, thread, thread.urgency ?? "normal", purpose);
  }
}
