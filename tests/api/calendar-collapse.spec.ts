import { describe, it, expect } from "vitest";
import { collapseCalendarSignals } from "../../src/api/calendar-collapse.js";
import type { Signal } from "../../src/types/index.js";
import type { CalendarMeetingData, CalendarMeetingMethod } from "../../src/types/calendar.js";
import { originalCalendar } from "../helpers/original-calendar.js";

function cal(overrides: {
  id: string;
  veventUid?: string;
  method?: CalendarMeetingMethod;
  sequence?: number;
  createdAt?: string;
  data?: Partial<CalendarMeetingData>;
}): Signal<CalendarMeetingData> {
  const veventUid = overrides.veventUid ?? "uid-1";
  return {
    id: overrides.id,
    signalLookupId: `lookup-${overrides.id}`,
    threadId: "thr-1",
    accountId: "acct-1",
    source: "signal",
    type: "calendar_event",
    status: "active",
    labels: [],
    createdAt: overrides.createdAt ?? "2025-03-15T09:00:00Z",
    data: {
      title: "Standup",
      startTime: "2025-03-15T10:00:00Z",
      endTime: "2025-03-15T10:30:00Z",
      location: "Room A",
      organizer: "alice@example.com",
      attendees: [],
      veventUid,
      originalVeventUid: veventUid,
      method: overrides.method ?? "REQUEST",
      sequence: overrides.sequence ?? 0,
      linkedSignalId: "sgn-email-1",
      original: originalCalendar(),
      ...overrides.data,
    },
  };
}

describe("collapseCalendarSignals", () => {
  it("a recurring meeting's master and its RECURRENCE-ID occurrence are two meetings, each its own winner", () => {
    const master = cal({ id: "s1", sequence: 0, data: { original: originalCalendar({ rrule: [{ value: "FREQ=WEEKLY" }] }) } });
    const occurrence = cal({ id: "s2", sequence: 1, createdAt: "2025-03-16T09:00:00Z", data: { recurrenceId: "2025-03-22T10:00:00.000Z" } });

    const result = collapseCalendarSignals([master, occurrence]);

    expect([...result.winners.keys()].sort()).toEqual(["s1", "s2"]);
    expect(result.superseded.size).toBe(0);
  });

  it("an invite that did not ask the alias to respond is not rsvpable", () => {
    const result = collapseCalendarSignals([cal({ id: "s1", data: { rsvpRequested: false } })]);
    expect(result.winners.get("s1")).toEqual({ rsvpable: false });
  });

  it("an invite stored before rsvpRequested existed stays rsvpable", () => {
    const result = collapseCalendarSignals([cal({ id: "s1" })]); // no rsvpRequested field
    expect(result.winners.get("s1")).toEqual({ rsvpable: true });
  });

  it("single invite: winner with no enrichment, nothing superseded, no orphans", () => {
    const result = collapseCalendarSignals([cal({ id: "s1" })]);
    expect(result.winners.get("s1")).toEqual({ rsvpable: true });
    expect(result.superseded.size).toBe(0);
    expect(result.orphans).toEqual([]);
  });

  it("update with prior: latest wins, prior superseded, previousValues holds only changed fields", () => {
    const invite = cal({ id: "s1", sequence: 0, createdAt: "2025-03-15T09:00:00Z" });
    const update = cal({
      id: "s2", sequence: 1, createdAt: "2025-03-16T09:00:00Z",
      data: { startTime: "2025-03-15T11:00:00Z", location: "Room A" }, // startTime changed, location same
    });

    const result = collapseCalendarSignals([invite, update]);

    expect(result.superseded.has("s1")).toBe(true);
    expect(result.winners.has("s2")).toBe(true);
    expect(result.winners.get("s2")).toEqual({
      rsvpable: true,
      previousValues: { changedAt: "2025-03-16T09:00:00Z", startTime: "2025-03-15T10:00:00Z" },
    });
    expect(result.orphans).toEqual([]);
  });

  it("update with prior but no field actually changed: winner has no previousValues", () => {
    const invite = cal({ id: "s1", sequence: 0 });
    const update = cal({ id: "s2", sequence: 1, createdAt: "2025-03-16T09:00:00Z" }); // identical display fields

    const result = collapseCalendarSignals([invite, update]);
    expect(result.winners.get("s2")).toEqual({ rsvpable: true });
    expect(result.orphans).toEqual([]);
  });

  it("update without prior in loaded set: orphan reported, best-effort winner with no diff", () => {
    const update = cal({ id: "s2", sequence: 3, createdAt: "2025-03-16T09:00:00Z" });

    const result = collapseCalendarSignals([update]);

    expect(result.winners.get("s2")).toEqual({ rsvpable: true });
    expect(result.orphans).toEqual([{ calendarEvent: update, reason: "update_without_prior" }]);
  });

  it("cancellation with prior: cancelledAt set from CANCEL, prior superseded, no orphan", () => {
    const invite = cal({ id: "s1", sequence: 0, createdAt: "2025-03-15T09:00:00Z" });
    const cancel = cal({ id: "s2", method: "CANCEL", sequence: 1, createdAt: "2025-03-16T09:00:00Z", data: { status: "CANCELLED" } });

    const result = collapseCalendarSignals([invite, cancel]);

    expect(result.superseded.has("s1")).toBe(true);
    expect(result.winners.get("s2")).toEqual({ rsvpable: false, cancelledAt: "2025-03-16T09:00:00Z" });
    expect(result.orphans).toEqual([]);
  });

  it("cancellation without prior: cancelledAt still set, orphan reported", () => {
    const cancel = cal({ id: "s2", method: "CANCEL", sequence: 0, createdAt: "2025-03-16T09:00:00Z" });

    const result = collapseCalendarSignals([cancel]);

    expect(result.winners.get("s2")).toEqual({ rsvpable: false, cancelledAt: "2025-03-16T09:00:00Z" });
    expect(result.orphans).toEqual([{ calendarEvent: cancel, reason: "cancellation_without_prior" }]);
  });

  it("cancellation supersedes an update: cancelled wins, no previousValues diff computed", () => {
    const invite = cal({ id: "s1", sequence: 0, createdAt: "2025-03-15T09:00:00Z" });
    const update = cal({ id: "s2", sequence: 1, createdAt: "2025-03-16T09:00:00Z", data: { startTime: "2025-03-15T11:00:00Z" } });
    const cancel = cal({ id: "s3", method: "CANCEL", sequence: 2, createdAt: "2025-03-17T09:00:00Z" });

    const result = collapseCalendarSignals([invite, update, cancel]);

    expect(result.superseded.has("s1")).toBe(true);
    expect(result.superseded.has("s2")).toBe(true);
    expect(result.winners.get("s3")).toEqual({ rsvpable: false, cancelledAt: "2025-03-17T09:00:00Z" });
  });

  it("groups independent events by veventUid, each collapsed separately", () => {
    const a1 = cal({ id: "a1", veventUid: "uid-A", sequence: 0 });
    const a2 = cal({ id: "a2", veventUid: "uid-A", sequence: 1, createdAt: "2025-03-16T09:00:00Z", data: { location: "Room B" } });
    const b1 = cal({ id: "b1", veventUid: "uid-B", sequence: 0 });

    const result = collapseCalendarSignals([a1, a2, b1]);

    expect(result.superseded.has("a1")).toBe(true);
    expect(result.winners.has("a2")).toBe(true);
    expect(result.winners.has("b1")).toBe(true);
    expect(result.winners.get("a2")).toEqual({
      rsvpable: true,
      previousValues: { changedAt: "2025-03-16T09:00:00Z", location: "Room A" },
    });
    expect(result.orphans).toEqual([]);
  });

  it("orders by sequence, not array position: out-of-order input still picks highest sequence", () => {
    const update = cal({ id: "s2", sequence: 2, createdAt: "2025-03-17T09:00:00Z", data: { title: "Renamed" } });
    const invite = cal({ id: "s1", sequence: 0, createdAt: "2025-03-15T09:00:00Z" });

    const result = collapseCalendarSignals([update, invite]); // winner listed first

    expect(result.winners.has("s2")).toBe(true);
    expect(result.superseded.has("s1")).toBe(true);
    expect(result.winners.get("s2")).toEqual({
      rsvpable: true,
      previousValues: { changedAt: "2025-03-17T09:00:00Z", title: "Standup" },
    });
  });

  // -------------------------------------------------------------------------
  // Reinstatement + rsvpable: cancellation is a property of the WINNER, not of
  // "a CANCEL exists". A later REQUEST after a CANCEL revives the event.
  // -------------------------------------------------------------------------

  it("reinstatement: a REQUEST after a CANCEL revives the event — not cancelled, rsvpable", () => {
    const invite = cal({ id: "s1", sequence: 0, createdAt: "2025-03-15T09:00:00Z" });
    const cancel = cal({ id: "s2", method: "CANCEL", sequence: 1, createdAt: "2025-03-16T09:00:00Z" });
    const reinstate = cal({ id: "s3", method: "REQUEST", sequence: 2, createdAt: "2025-03-17T09:00:00Z" });

    const result = collapseCalendarSignals([invite, cancel, reinstate]);

    expect(result.superseded.has("s1")).toBe(true);
    expect(result.superseded.has("s2")).toBe(true);
    expect(result.winners.get("s3")).toEqual({ rsvpable: true });
  });

  it("same sequence: a REQUEST processed after a CANCEL with a later DTSTAMP stays cancelled", () => {
    const cancel = cal({ id: "s1", method: "CANCEL", sequence: 1, createdAt: "2025-03-16T09:00:00Z", data: { dtstamp: "2025-03-16T08:00:00Z" } });
    const lateRequest = cal({ id: "s2", method: "REQUEST", sequence: 1, createdAt: "2025-03-16T09:05:00Z", data: { dtstamp: "2025-03-15T08:00:00Z" } });

    const result = collapseCalendarSignals([cancel, lateRequest]);

    expect(result.winners.has("s1")).toBe(true);
    expect(result.winners.get("s1")?.cancelledAt).toBeDefined();
    expect(result.superseded.has("s2")).toBe(true);
  });

  it("same sequence: the later DTSTAMP wins even when it was processed first", () => {
    const laterStamped = cal({ id: "s1", method: "REQUEST", sequence: 1, createdAt: "2025-03-16T09:00:00Z", data: { dtstamp: "2025-03-16T08:00:00Z", location: "Room B" } });
    const earlierStamped = cal({ id: "s2", method: "REQUEST", sequence: 1, createdAt: "2025-03-16T09:05:00Z", data: { dtstamp: "2025-03-15T08:00:00Z" } });

    const result = collapseCalendarSignals([laterStamped, earlierStamped]);

    expect(result.winners.has("s1")).toBe(true);
    expect(result.superseded.has("s2")).toBe(true);
  });

  it.each([
    { label: "neither has DTSTAMP", cancelStamp: undefined, requestStamp: undefined },
    { label: "only the REQUEST has DTSTAMP", cancelStamp: undefined, requestStamp: "2025-03-16T08:00:00Z" },
    { label: "only the CANCEL has DTSTAMP", cancelStamp: "2025-03-16T08:00:00Z", requestStamp: undefined },
    { label: "DTSTAMPs are equal", cancelStamp: "2025-03-16T08:00:00Z", requestStamp: "2025-03-16T08:00:00Z" },
  ])("same sequence: the CANCEL wins when $label, even if the REQUEST was processed later", ({ cancelStamp, requestStamp }) => {
    const cancel = cal({ id: "s1", method: "CANCEL", sequence: 1, createdAt: "2025-03-16T09:00:00Z", data: cancelStamp ? { dtstamp: cancelStamp } : {} });
    const request = cal({ id: "s2", method: "REQUEST", sequence: 1, createdAt: "2025-03-16T09:05:00Z", data: requestStamp ? { dtstamp: requestStamp } : {} });

    const result = collapseCalendarSignals([request, cancel]);

    expect(result.winners.has("s1")).toBe(true);
    expect(result.superseded.has("s2")).toBe(true);
  });

  it("same sequence: a REQUEST with a later DTSTAMP than the CANCEL wins", () => {
    const cancel = cal({ id: "s1", method: "CANCEL", sequence: 1, createdAt: "2025-03-16T09:00:00Z", data: { dtstamp: "2025-03-15T08:00:00Z" } });
    const request = cal({ id: "s2", method: "REQUEST", sequence: 1, createdAt: "2025-03-16T09:05:00Z", data: { dtstamp: "2025-03-16T08:00:00Z" } });

    const result = collapseCalendarSignals([cancel, request]);

    expect(result.winners.get("s2")?.cancelledAt).toBeUndefined();
    expect(result.superseded.has("s1")).toBe(true);
  });

  it("same sequence, same method, no DTSTAMP: the later processed one wins", () => {
    const first = cal({ id: "s1", method: "REQUEST", sequence: 1, createdAt: "2025-03-16T09:00:00Z" });
    const second = cal({ id: "s2", method: "REQUEST", sequence: 1, createdAt: "2025-03-16T09:05:00Z" });

    const result = collapseCalendarSignals([second, first]);

    expect(result.winners.has("s2")).toBe(true);
    expect(result.superseded.has("s1")).toBe(true);
  });

  it("a higher sequence wins over a later DTSTAMP", () => {
    const higher = cal({ id: "s1", method: "REQUEST", sequence: 2, createdAt: "2025-03-16T09:00:00Z", data: { dtstamp: "2025-03-15T08:00:00Z" } });
    const lower = cal({ id: "s2", method: "CANCEL", sequence: 1, createdAt: "2025-03-16T09:05:00Z", data: { dtstamp: "2025-03-16T08:00:00Z" } });

    const result = collapseCalendarSignals([lower, higher]);

    expect(result.winners.has("s1")).toBe(true);
  });

  it("rsvpable is false when the winner is a REQUEST with no organizer", () => {
    const invite = cal({ id: "s1", sequence: 0, data: { organizer: "" } });

    const result = collapseCalendarSignals([invite]);

    expect(result.winners.get("s1")).toEqual({ rsvpable: false });
  });

  it("rsvpable is false for a PUBLISH winner (informational event)", () => {
    const publish = cal({ id: "s1", method: "PUBLISH", sequence: 0, data: { organizer: "" } });

    const result = collapseCalendarSignals([publish]);

    expect(result.winners.get("s1")).toEqual({ rsvpable: false });
  });
});
