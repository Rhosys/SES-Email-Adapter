import { describe, it, expect } from "vitest";
import { buildCalendarSignalLookupId, calendarEventSortKey } from "../../../src/processor/calendar/signal-lookup.js";
import { deriveIdFromParts, validateId } from "../../../src/utils/id.js";

const EVENT = { from: "alice@example.com", organizer: "alice@example.com", veventUid: "uid-123" };

describe("buildCalendarSignalLookupId", () => {
  it("is a valid sgn- id", () => {
    expect(validateId(buildCalendarSignalLookupId(EVENT), "sgn-")).toBe(true);
  });

  it("is derived from sender, organizer, UID and RECURRENCE-ID in that order", () => {
    expect(buildCalendarSignalLookupId({ from: "sender@example.com", organizer: "organizer@example.com", veventUid: "uid-123", recurrenceId: "2026-01-01T10:00:00.000Z" }))
      .toBe(deriveIdFromParts("sgn-", ["sender@example.com", "organizer@example.com", "uid-123", "2026-01-01T10:00:00.000Z"]));
  });

  it("is the same for every message about the same meeting", () => {
    expect(buildCalendarSignalLookupId(EVENT)).toBe(buildCalendarSignalLookupId({ ...EVENT }));
  });

  it("ignores the case of the sender address", () => {
    expect(buildCalendarSignalLookupId({ ...EVENT, from: "Alice@Example.COM" })).toBe(buildCalendarSignalLookupId(EVENT));
  });

  it("treats a missing RECURRENCE-ID as empty", () => {
    expect(buildCalendarSignalLookupId(EVENT)).toBe(deriveIdFromParts("sgn-", ["alice@example.com", "alice@example.com", "uid-123", ""]));
  });

  it.each([
    { label: "a different sender reusing the UID", change: { from: "mallory@evil.example" } },
    { label: "a different organizer", change: { organizer: "bob@example.com" } },
    { label: "a different UID", change: { veventUid: "uid-456" } },
    { label: "a RECURRENCE-ID occurrence of the series", change: { recurrenceId: "2026-01-01T10:00:00.000Z" } },
  ])("differs for $label", ({ change }) => {
    expect(buildCalendarSignalLookupId({ ...EVENT, ...change })).not.toBe(buildCalendarSignalLookupId(EVENT));
  });
});

describe("calendarEventSortKey", () => {
  it.each([
    { sequence: 0, method: "REQUEST", expected: "000000#REQUEST#~" },
    { sequence: 1, method: "CANCEL", expected: "000001#CANCEL#~" },
    { sequence: 123456, method: "PUBLISH", expected: "123456#PUBLISH#~" },
    { sequence: 2, method: "request", expected: "000002#REQUEST#~" },
  ])("sequence $sequence, method $method → $expected", ({ sequence, method, expected }) => {
    expect(calendarEventSortKey({ sequence, method })).toBe(expected);
  });

  it("sorts higher sequences after lower ones", () => {
    expect(calendarEventSortKey({ sequence: 10, method: "REQUEST" }) > calendarEventSortKey({ sequence: 9, method: "REQUEST" })).toBe(true);
  });
});
