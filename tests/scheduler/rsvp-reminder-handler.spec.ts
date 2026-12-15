// Feature: calendar-rsvp-reminder, Property 2: Fire-time notification decision
// Validates: Requirements 2.1, 2.2, 2.3, 5.1, 5.2

import { describe, it, expect, vi } from "vitest";
import { ok, err, dbError } from "../../src/errors.js";
import { RsvpReminderHandler } from "../../src/scheduler/rsvp-reminder-handler.js";
import { createMockLogger } from "../helpers/mock-logger.js";
import type { Thread, Signal } from "../../src/types/index.js";
import type { Notifier } from "../../src/notifier/types.js";
import type { RsvpReminderMessage } from "../../src/scheduler/rsvp-reminder.js";
import type { CalendarMeetingData } from "../../src/types/calendar.js";
import { mock } from "vitest-mock-extended";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ACCOUNT_ID = "acc-rsvp-001";
const ARC_ID = "arc-rsvp-001";
const SIGNAL_ID = "sgn-rsvp-001";
const VEVENT_UID = "event-uid-abc@example.com";

/** A start time guaranteed to be in the future (year 2099). */
const FUTURE_START = "2099-07-15T14:00:00Z";
/** A start time guaranteed to be in the past (year 2020). */
const PAST_START = "2020-01-01T08:00:00Z";

const MESSAGE: RsvpReminderMessage = { sqsMessageAttributeMessageType: "rsvp_reminder", accountId: ACCOUNT_ID, calendarSignalId: SIGNAL_ID, threadId: ARC_ID };

function makeCalendarSignal(overrides: Partial<{ startTime: string; veventUid: string }> = {}): Signal {
  const data: CalendarMeetingData = {
    title: "Team standup",
    startTime: overrides.startTime ?? FUTURE_START,
    organizer: "organizer@example.com",
    attendees: [{ address: "me@example.com" }],
    veventUid: overrides.veventUid ?? VEVENT_UID,
    method: "REQUEST",
    sequence: 0,
    originalVeventUid: overrides.veventUid ?? VEVENT_UID,
    linkedSignalId: "sgn-email-001",
  };

  return {
    id: SIGNAL_ID,
    signalLookupId: SIGNAL_ID,
    threadId: ARC_ID,
    accountId: ACCOUNT_ID,
    source: "email",
    type: "calendar_event",
    status: "active",
    createdAt: "2024-06-01T12:00:00Z",
    data,
  } as unknown as Signal;
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: ARC_ID,
    accountId: ACCOUNT_ID,
    workflow: "conversation",
    labels: [],
    status: "active",
    summary: "Calendar arc",
    lastSignalAt: "2024-06-01T12:00:00Z",
    createdAt: "2024-06-01T12:00:00Z",
    updatedAt: "2024-06-01T12:00:00Z",
    urgency: "normal",
    sender: { address: "sender@example.com" },
    recipientAddress: "user@example.com",
    subject: "Test email",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

function setup() {
  const threadDb = { getSignalById: vi.fn(), getThread: vi.fn(), getCalendarRsvps: vi.fn().mockResolvedValue(ok(new Map())) };
  const notifier = mock<Notifier>();
  const logger = createMockLogger();

  const handler = new RsvpReminderHandler({ threadDb, notifier, logger });

  return { handler, threadDb, notifier, logger };
}

// ---------------------------------------------------------------------------
// Property 2: Fire-time notification decision
// Decision table: all 4 rows
// ---------------------------------------------------------------------------

describe("RsvpReminderHandler", () => {
  describe("Property 2: Fire-time notification decision", () => {
    it("Row 1: signal missing → discard (ERROR signal_missing)", async () => {
      const { handler, threadDb, notifier, logger } = setup();
      threadDb.getSignalById.mockResolvedValue(ok(null));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(threadDb.getThread).not.toHaveBeenCalled();
      expect(notifier.notifyThread).not.toHaveBeenCalled();

      // A scheduled reminder pointing at a missing calendar signal is a data-integrity fault, not a benign discard.
      const errorCalls = logger.calls.filter((c) => c.method === "error");
      expect(errorCalls).toHaveLength(1);
      expect(errorCalls[0]!.context).toMatchObject({ code: "rsvp_reminder.signal_missing" });
    });

    it("Row 2: event passed → discard (TRACK event_passed)", async () => {
      const { handler, threadDb, notifier, logger } = setup();
      threadDb.getSignalById.mockResolvedValue(ok(makeCalendarSignal({ startTime: PAST_START })));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(threadDb.getThread).not.toHaveBeenCalled();
      expect(notifier.notifyThread).not.toHaveBeenCalled();

      const trackCalls = logger.calls.filter((c) => c.method === "track");
      expect(trackCalls).toHaveLength(1);
      expect(trackCalls[0]!.context).toMatchObject({ code: "rsvp_reminder.event_passed" });
    });

    it("Row 3: an RSVP is recorded for this calendar event signal → discard (TRACK already_responded)", async () => {
      const { handler, threadDb, notifier, logger } = setup();
      const signal = makeCalendarSignal();
      threadDb.getSignalById.mockResolvedValue(ok(signal));
      threadDb.getCalendarRsvps.mockResolvedValue(ok(new Map([[SIGNAL_ID, { decision: "accepted", respondedAt: "2024-06-02T10:00:00Z" }]])));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(threadDb.getCalendarRsvps).toHaveBeenCalledWith(ACCOUNT_ID, [signal]);
      expect(notifier.notifyThread).not.toHaveBeenCalled();

      const trackCalls = logger.calls.filter((c) => c.method === "track");
      expect(trackCalls).toHaveLength(1);
      expect(trackCalls[0]!.context).toMatchObject({ code: "rsvp_reminder.already_responded" });
    });

    it("Row 4: no response → notify with reason rsvp_reminder", async () => {
      const { handler, threadDb, notifier } = setup();
      const signal = makeCalendarSignal();
      const arc = makeThread();
      threadDb.getSignalById.mockResolvedValue(ok(signal));
      threadDb.getThread.mockResolvedValue(ok(arc));
      vi.mocked(notifier.notifyThread).mockResolvedValue(ok(undefined));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).toHaveBeenCalledOnce();
      expect(notifier.notifyThread).toHaveBeenCalledWith(
        ACCOUNT_ID,
        expect.objectContaining({ id: ARC_ID }),
        "normal",
        "rsvp_reminder",
      );
    });
  });

  // ---------------------------------------------------------------------------
  // DB error propagation (triggers SQS retry)
  // ---------------------------------------------------------------------------

  describe("error propagation", () => {
    it("DB error on getSignalById → returns err (SQS retry)", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getSignalById.mockResolvedValue(err(dbError("DynamoDB timeout")));

      const result = await handler.process(MESSAGE);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().kind).toBe("db_error");
      expect(notifier.notifyThread).not.toHaveBeenCalled();
    });

    it("DB error reading the RSVP → returns err (SQS retry)", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getSignalById.mockResolvedValue(ok(makeCalendarSignal()));
      threadDb.getCalendarRsvps.mockResolvedValue(err(dbError("throttled")));

      const result = await handler.process(MESSAGE);

      expect(result.isErr()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
    });

    it("scheduled against an RSVP item → discard (ERROR signal_wrong_type)", async () => {
      const { handler, threadDb, notifier, logger } = setup();
      threadDb.getSignalById.mockResolvedValue(ok({
        id: SIGNAL_ID, signalLookupId: SIGNAL_ID, threadId: ARC_ID, accountId: ACCOUNT_ID, source: "user", type: "calendar_event", status: "active", labels: [], createdAt: "2024-06-02T10:00:00Z",
        data: { method: "RSVP", veventUid: VEVENT_UID, sequence: 0, rsvpResponse: { decision: "accepted", respondedAt: "2024-06-02T10:00:00Z" } },
      }));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();
      expect(logger.calls.find(c => c.method === "error")?.context).toMatchObject({ code: "rsvp_reminder.signal_wrong_type" });
    });

    it("DB error on getArc → returns err (SQS retry)", async () => {
      const { handler, threadDb, notifier } = setup();
      threadDb.getSignalById.mockResolvedValue(ok(makeCalendarSignal()));
      threadDb.getThread.mockResolvedValue(err(dbError("throttled")));

      const result = await handler.process(MESSAGE);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().kind).toBe("db_error");
      expect(notifier.notifyThread).not.toHaveBeenCalled();
    });

    it("arc not found → discard (TRACK arc_missing)", async () => {
      const { handler, threadDb, notifier, logger } = setup();
      threadDb.getSignalById.mockResolvedValue(ok(makeCalendarSignal()));
      threadDb.getThread.mockResolvedValue(ok(null));

      const result = await handler.process(MESSAGE);

      expect(result.isOk()).toBe(true);
      expect(notifier.notifyThread).not.toHaveBeenCalled();

      const trackCalls = logger.calls.filter((c) => c.method === "track");
      expect(trackCalls).toHaveLength(1);
      expect(trackCalls[0]!.context).toMatchObject({ code: "rsvp_reminder.thread_missing" });
    });
  });
});
