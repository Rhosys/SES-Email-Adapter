import { describe, it, expect } from "vitest";
import { mock } from "vitest-mock-extended";
import { ok, err, dbError } from "../../src/errors.js";
import { CalendarReminderHandler, type CalendarReminderThreadDb } from "../../src/scheduler/calendar-reminder-handler.js";
import type { CalendarReminderMessage, CalendarReminderPurpose } from "../../src/scheduler/calendar-reminder.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import type { Notifier } from "../../src/notifier/types.js";
import type { Signal, Thread } from "../../src/types/index.js";
import type { CalendarEventData, CalendarMeetingData, CalendarMeetingMethod, CalendarRsvpData } from "../../src/types/calendar.js";
import { originalCalendar } from "../helpers/original-calendar.js";

const ACCOUNT_ID = "acc-reminder-001";
const LOOKUP_ID = "sgn-meeting";
const FUTURE_START = "2099-07-15T14:00:00.000Z";
const PAST_START = "2020-01-01T08:00:00.000Z";
const PURPOSES: CalendarReminderPurpose[] = ["rsvp_reminder", "calendar_day_of_reminder"];

function meeting(overrides: { id?: string; threadId?: string; sequence?: number; method?: CalendarMeetingMethod; startTime?: string; dtstamp?: string } = {}): Signal<CalendarMeetingData> {
  return {
    id: overrides.id ?? "sgn-cal-1",
    signalLookupId: LOOKUP_ID,
    threadId: overrides.threadId ?? "thr-1",
    accountId: ACCOUNT_ID,
    source: "signal",
    type: "calendar_event",
    status: "active",
    labels: [],
    createdAt: "2024-06-01T12:00:00Z",
    data: {
      title: "Team standup",
      startTime: overrides.startTime ?? FUTURE_START,
      organizer: "organizer@example.com",
      attendees: [],
      veventUid: "uid-1",
      originalVeventUid: "uid-1",
      method: overrides.method ?? "REQUEST",
      sequence: overrides.sequence ?? 0,
      ...(overrides.dtstamp ? { dtstamp: overrides.dtstamp } : {}),
      linkedSignalId: "sgn-email-1",
      original: originalCalendar(),
    },
  };
}

function rsvp(sequence: number): Signal<CalendarRsvpData> {
  return {
    id: "sgn-rsvp-1", signalLookupId: LOOKUP_ID, threadId: "thr-1", accountId: ACCOUNT_ID, source: "user", type: "calendar_event", status: "active", labels: [], createdAt: "2024-06-02T10:00:00Z",
    data: { method: "RSVP", veventUid: "uid-1", sequence, rsvpResponse: { decision: "accepted", respondedAt: "2024-06-02T10:00:00Z" } },
  };
}

function thread(id: string): Thread {
  return {
    id, accountId: ACCOUNT_ID, workflow: "conversation", labels: [], status: "active", summary: "Calendar thread",
    lastSignalAt: "2024-06-01T12:00:00Z", createdAt: "2024-06-01T12:00:00Z", updatedAt: "2024-06-01T12:00:00Z",
    urgency: "high", sender: { address: "organizer@example.com" }, recipientAddress: "me@example.com", subject: "Standup",
  };
}

function message(purpose: CalendarReminderPurpose, sortKey = "000000#REQUEST#~"): CalendarReminderMessage {
  return { sqsMessageAttributeMessageType: purpose, accountId: ACCOUNT_ID, threadId: "thr-1", signalLookupId: LOOKUP_ID, sortKey };
}

function setup(partition: Array<Signal<CalendarEventData>>) {
  const threadDb = mock<CalendarReminderThreadDb>();
  threadDb.listCalendarEventSignals.mockResolvedValue(ok(partition));
  threadDb.getThread.mockImplementation(async (_accountId, threadId) => ok(thread(threadId)));
  const notifier = mock<Notifier>();
  notifier.notifyThread.mockResolvedValue(ok(undefined));
  const logger = createMockLogger();
  return { handler: new CalendarReminderHandler({ threadDb, notifier, logger }), threadDb, notifier, logger };
}

function trackCodes(logger: ReturnType<typeof createMockLogger>): unknown[] {
  return logger.calls.filter(c => c.method === "track").map(c => c.context?.["code"]);
}

describe("CalendarReminderHandler", () => {
  describe.each(PURPOSES)("%s", (purpose) => {
    it("notifies on the winner's thread with the purpose as the reason when the calendar event signal is still the winner", async () => {
      const { handler, threadDb, notifier } = setup([meeting()]);

      const result = await handler.process(message(purpose));

      expect(result.isOk()).toBe(true);
      expect(threadDb.listCalendarEventSignals).toHaveBeenCalledWith(ACCOUNT_ID, LOOKUP_ID);
      expect(notifier.notifyThread).toHaveBeenCalledWith(ACCOUNT_ID, expect.objectContaining({ id: "thr-1" }), "high", purpose);
    });

    it("drops (TRACK superseded) when a later sequence is the winner", async () => {
      const { handler, notifier, logger } = setup([meeting(), meeting({ id: "sgn-cal-2", sequence: 1 })]);

      const result = await handler.process(message(purpose, "000000#REQUEST#~"));

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
      expect(trackCodes(logger)).toContain("calendar_reminder.superseded");
    });

    it("drops (TRACK cancelled) when a CANCEL is the winner, including one at the same sequence", async () => {
      const { handler, notifier, logger } = setup([meeting(), meeting({ id: "sgn-cancel", method: "CANCEL" })]);

      const result = await handler.process(message(purpose, "000000#REQUEST#~"));

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
      expect(trackCodes(logger)).toContain("calendar_reminder.cancelled");
    });

    it("drops (TRACK event_passed) when the meeting has started", async () => {
      const { handler, notifier, logger } = setup([meeting({ startTime: PAST_START })]);

      const result = await handler.process(message(purpose));

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
      expect(trackCodes(logger)).toContain("calendar_reminder.event_passed");
    });

    it("notifies on the thread of the calendar event signal it was scheduled for, when the meeting moved threads", async () => {
      const { handler, notifier } = setup([meeting({ threadId: "thr-1" }), meeting({ id: "sgn-cal-2", sequence: 1, threadId: "thr-2" })]);

      const result = await handler.process(message(purpose, "000001#REQUEST#~"));

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).toHaveBeenCalledWith(ACCOUNT_ID, expect.objectContaining({ id: "thr-2" }), "high", purpose);
    });

    it("drops (ERROR signal_missing) when the meeting has no calendar event signal at the scheduled sort key", async () => {
      const { handler, notifier, logger } = setup([meeting()]);

      const result = await handler.process(message(purpose, "000009#REQUEST#~"));

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
      expect(logger.calls.find(c => c.method === "error")?.context).toMatchObject({ code: "calendar_reminder.signal_missing" });
    });

    it("drops (TRACK thread_missing) when the winner's thread no longer exists", async () => {
      const { handler, threadDb, notifier, logger } = setup([meeting()]);
      threadDb.getThread.mockResolvedValue(ok(null));

      const result = await handler.process(message(purpose));

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
      expect(trackCodes(logger)).toContain("calendar_reminder.thread_missing");
    });

    it("returns the error (SQS retries) when the meeting cannot be read", async () => {
      const { handler, threadDb, notifier } = setup([]);
      threadDb.listCalendarEventSignals.mockResolvedValue(err(dbError("throttled")));

      const result = await handler.process(message(purpose));

      expect(result.isErr()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
    });

    it("returns the error (SQS retries) when the thread cannot be read", async () => {
      const { handler, threadDb, notifier } = setup([meeting()]);
      threadDb.getThread.mockResolvedValue(err(dbError("throttled")));

      const result = await handler.process(message(purpose));

      expect(result.isErr()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
    });
  });

  it("rsvp_reminder: drops (TRACK already_responded) when the user answered this calendar event signal", async () => {
    const { handler, notifier, logger } = setup([rsvp(0), meeting()]);

    const result = await handler.process(message("rsvp_reminder"));

    expect(result.isOk()).toBe(true);
    expect(notifier.notifyThread).not.toHaveBeenCalled();
    expect(trackCodes(logger)).toContain("calendar_reminder.already_responded");
  });

  it("rsvp_reminder: notifies when the RSVP answers an earlier sequence, not this one", async () => {
    const { handler, notifier } = setup([rsvp(0), meeting(), meeting({ id: "sgn-cal-2", sequence: 1 })]);

    const result = await handler.process(message("rsvp_reminder", "000001#REQUEST#~"));

    expect(result.isOk()).toBe(true);
    expect(notifier.notifyThread).toHaveBeenCalledOnce();
  });

  it("calendar_day_of_reminder: notifies even when the user answered", async () => {
    const { handler, notifier } = setup([rsvp(0), meeting()]);

    const result = await handler.process(message("calendar_day_of_reminder"));

    expect(result.isOk()).toBe(true);
    expect(notifier.notifyThread).toHaveBeenCalledOnce();
  });
});
