import { describe, it, expect } from "vitest";
import { buildForwardIcs, buildReplyIcs } from "../../../src/processor/calendar/ics-builder.js";
import type { CalendarMeetingData } from "../../../src/types/calendar.js";
import ICAL from "ical.js";
import { originalCalendar } from "../../helpers/original-calendar.js";
import { parseIcs } from "../../../src/processor/calendar/ics-parser.js";
import type { IcalTime } from "../../../src/types/calendar.js";

function makeCalendarData(overrides: Partial<CalendarMeetingData> = {}): CalendarMeetingData {
  return {
    title: "Team Standup",
    startTime: "2025-03-15T10:00:00Z",
    endTime: "2025-03-15T11:00:00Z",
    organizer: "alice@example.com",
    organizerCn: "Alice Smith",
    attendees: [],
    veventUid: "uid-original-123",
    originalVeventUid: "uid-original-123",
    method: "REQUEST",
    sequence: 3,
    location: "Room 4B",
    description: "Weekly sync",
    status: "CONFIRMED",
    linkedSignalId: "sig-001",
    original: originalCalendar(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Property 7: Constructed .ics preserves required fields from CalendarData
// Validates: Requirements 10.5
// ---------------------------------------------------------------------------

describe("buildForwardIcs — field preservation", () => {
  const calendarData = makeCalendarData();
  const ics = buildForwardIcs({
    calendarData,
    proxyUid: "acc-abc123.arc-def456.uid-original-123.hmac1234567890ab@platform.email.rhosys.cloud",
    proxyOrganizer: "mailto:arc-def456@acc-abc123.platform.email.rhosys.cloud",
    organizerCn: "Alice Smith",
    aliasAddress: "alias@acme.example",
    attendeeAddress: "user@gmail.com",
  });

  it.each([
    { field: "sequence: 3", expected: "SEQUENCE:3", reason: "SEQUENCE preserved from CalendarData" },
    { field: "startTime", expected: "DTSTART:20250315T100000Z", reason: "DTSTART formatted as iCal UTC" },
    { field: "endTime", expected: "DTEND:20250315T110000Z", reason: "DTEND formatted as iCal UTC" },
    { field: "title", expected: "SUMMARY:Team Standup", reason: "SUMMARY preserved from title" },
    { field: "location", expected: "LOCATION:Room 4B", reason: "LOCATION preserved" },
    { field: "description", expected: "DESCRIPTION:Weekly sync", reason: "DESCRIPTION preserved" },
    { field: "status", expected: "STATUS:CONFIRMED", reason: "STATUS preserved" },
    { field: "method", expected: "METHOD:REQUEST", reason: "METHOD preserved at VCALENDAR level" },
  ])("$reason → contains $expected", ({ expected }) => {
    expect(ics).toContain(expected);
  });
});

// ---------------------------------------------------------------------------
// METHOD:CANCEL forward — force STATUS:CANCELLED and drop RSVP solicitation so the
// target calendar removes the event rather than prompting a response.
// ---------------------------------------------------------------------------

function parseVevent(ics: string) {
  const comp = new ICAL.Component(ICAL.parse(ics));
  return comp.getFirstSubcomponent("vevent")!;
}

describe("buildForwardIcs — METHOD:CANCEL handling", () => {
  const forward = (calendarData: CalendarMeetingData) => buildForwardIcs({
    calendarData,
    proxyUid: "acc.arc.uid-original-123.hmac@platform.email.rhosys.cloud",
    proxyOrganizer: "mailto:arc@acc.platform.email.rhosys.cloud",
    organizerCn: "Alice Smith",
    aliasAddress: "alias@acme.example",
    attendeeAddress: "user@gmail.com",
  });

  it("forces STATUS:CANCELLED even when the source ICS omitted STATUS", () => {
    const { status: _omitted, ...withoutStatus } = makeCalendarData({ method: "CANCEL" });
    const ics = forward(withoutStatus);
    expect(parseVevent(ics).getFirstPropertyValue("status")).toBe("CANCELLED");
  });

  it("forces STATUS:CANCELLED overriding a stale source STATUS:CONFIRMED", () => {
    const ics = forward(makeCalendarData({ method: "CANCEL", status: "CONFIRMED" }));
    expect(parseVevent(ics).getFirstPropertyValue("status")).toBe("CANCELLED");
    expect(ics).not.toContain("STATUS:CONFIRMED");
  });

  it("does not solicit an RSVP on a cancel: attendee has no partstat/rsvp params", () => {
    const attendee = parseVevent(forward(makeCalendarData({ method: "CANCEL" }))).getFirstProperty("attendee")!;
    expect(attendee.getFirstValue()).toBe("mailto:user@gmail.com");
    expect(attendee.getParameter("partstat")).toBeUndefined();
    expect(attendee.getParameter("rsvp")).toBeUndefined();
  });

  it("keeps METHOD:CANCEL at the VCALENDAR level", () => {
    expect(forward(makeCalendarData({ method: "CANCEL" }))).toContain("METHOD:CANCEL");
  });

  it("an invite keeps the user's line as the organizer sent it, RSVP=TRUE included", () => {
    const calendarData = makeCalendarData({ method: "REQUEST", attendees: [{ address: "alias@acme.example", partstat: "NEEDS-ACTION", otherParameters: { rsvp: "TRUE" } }] });
    const attendee = parseVevent(forward(calendarData)).getFirstProperty("attendee")!;
    expect(attendee.getFirstValue()).toBe("mailto:user@gmail.com");
    expect(attendee.getParameter("partstat")).toBe("NEEDS-ACTION");
    expect(attendee.getParameter("rsvp")).toBe("TRUE");
  });

  it("a user line the organizer did not send carries no PARTSTAT or RSVP", () => {
    const attendee = parseVevent(forward(makeCalendarData({ method: "REQUEST" }))).getFirstProperty("attendee")!;
    expect(attendee.toJSON()).toEqual(["attendee", {}, "cal-address", "mailto:user@gmail.com"]);
  });

  it("keeps the alias's existing PARTSTAT and RSVP=FALSE (e.g. already accepted elsewhere)", () => {
    const calendarData = makeCalendarData({ method: "REQUEST", attendees: [{ address: "alias@acme.example", partstat: "ACCEPTED", otherParameters: { rsvp: "FALSE" } }] });
    const attendee = parseVevent(forward(calendarData)).getFirstProperty("attendee")!;
    expect(attendee.getParameter("partstat")).toBe("ACCEPTED");
    expect(attendee.getParameter("rsvp")).toBe("FALSE");
  });
});

// ---------------------------------------------------------------------------
// Property 14: PARTSTAT correctly maps decision to iCal value
// Validates: Requirements 15.1
// ---------------------------------------------------------------------------

describe("buildReplyIcs — PARTSTAT mapping", () => {
  it.each([
    { decision: "ACCEPTED" as const, partstat: "ACCEPTED", reason: "accepted maps to ACCEPTED" },
    { decision: "DECLINED" as const, partstat: "DECLINED", reason: "declined maps to DECLINED" },
    { decision: "TENTATIVE" as const, partstat: "TENTATIVE", reason: "tentative maps to TENTATIVE" },
  ])("$reason", ({ decision, partstat }) => {
    const ics = buildReplyIcs({
      veventUid: "uid-original-123",
      sequence: 1,
      attendeeAddress: "alias@domain.com",
      decision,
      organizerAddress: "organizer@example.com",
    });

    // Parse back through ical.js to verify PARTSTAT on ATTENDEE
    const parsed = ICAL.parse(ics);
    const comp = new ICAL.Component(parsed);
    const vevent = comp.getFirstSubcomponent("vevent")!;
    const attendee = vevent.getFirstProperty("attendee")!;
    expect(attendee.getParameter("partstat")).toBe(partstat);
  });
});

// ---------------------------------------------------------------------------
// Property 10: REPLY .ics uses original VEVENT_UID, not proxy UID
// Validates: Requirements 11.3
// ---------------------------------------------------------------------------

describe("buildReplyIcs — uses original UID not proxy UID", () => {
  it.each([
    {
      originalUid: "uid-original-123",
      proxyUid: "acc.arc.uid-original-123.hmac@platform.email.rhosys.cloud",
      reason: "standard UID preserved in REPLY",
    },
    {
      originalUid: "event-abc",
      proxyUid: "acc.arc.event-abc.hmac@platform.email.rhosys.cloud",
      reason: "short UID preserved in REPLY",
    },
  ])("$reason", ({ originalUid, proxyUid }) => {
    const ics = buildReplyIcs({
      veventUid: originalUid,
      sequence: 1,
      attendeeAddress: "alias@domain.com",
      decision: "ACCEPTED",
      organizerAddress: "organizer@example.com",
    });

    // Parse and verify UID is the original, not the proxy
    const parsed = ICAL.parse(ics);
    const comp = new ICAL.Component(parsed);
    const vevent = comp.getFirstSubcomponent("vevent")!;
    expect(vevent.getFirstPropertyValue("uid")).toBe(originalUid);
    expect(ics).not.toContain(proxyUid);
  });
});

// ---------------------------------------------------------------------------
// Property 11: Proxy ORGANIZER address format
// Validates: Requirements 11.3
// ---------------------------------------------------------------------------

describe("buildForwardIcs — proxy ORGANIZER format and CN", () => {
  it("ORGANIZER is mailto:{arcId}@{accountId}.{serviceDomain} with original CN", () => {
    const ics = buildForwardIcs({
      calendarData: makeCalendarData(),
      proxyUid: "acc-abc123.arc-def456.uid-original-123.hmac1234567890ab@platform.email.rhosys.cloud",
      proxyOrganizer: "mailto:arc-def456@acc-abc123.platform.email.rhosys.cloud",
      organizerCn: "Alice Smith",
      aliasAddress: "alias@acme.example",
    attendeeAddress: "user@gmail.com",
    });

    // Parse and verify ORGANIZER value and CN parameter
    const parsed = ICAL.parse(ics);
    const comp = new ICAL.Component(parsed);
    const vevent = comp.getFirstSubcomponent("vevent")!;
    const organizer = vevent.getFirstProperty("organizer")!;

    expect(organizer.getFirstValue()).toBe("mailto:arc-def456@acc-abc123.platform.email.rhosys.cloud");
    expect(organizer.getParameter("cn")).toBe("Alice Smith");
  });
});

describe("buildForwardIcs — forwards the organizer's original values", () => {
  const sourceIcs = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Google Inc//Google Calendar 70.9054//EN", "METHOD:REQUEST",
    "X-WR-TIMEZONE:Europe/Zurich", "X-WR-CALNAME:Work",
    "BEGIN:VTIMEZONE", "TZID:Europe/Zurich", "X-LIC-LOCATION:Europe/Zurich",
    "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "TZNAME:CEST", "DTSTART:19700329T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
    "BEGIN:STANDARD", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "TZNAME:CET", "DTSTART:19701025T030000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VEVENT", "UID:weekly-1@google.com", "DTSTAMP:20260101T000000Z", "SEQUENCE:2", "SUMMARY:Weekly sync", "ORGANIZER;CN=Alice:mailto:alice@example.com",
    "DTSTART;TZID=Europe/Zurich:20260105T100000", "DTEND;TZID=Europe/Zurich:20260105T110000",
    "RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE;TZID=Europe/Zurich:20260112T100000", "RDATE;TZID=Europe/Zurich:20260124T100000",
    "CREATED:20251201T080000Z", "LAST-MODIFIED:20251202T080000Z", "TRANSP:OPAQUE", "CLASS:PUBLIC", "PRIORITY:5",
    "CATEGORIES:WORK,PLANNING", "RESOURCES:PROJECTOR", "CONTACT:Jim Dolittle", "COMMENT:Bring the slides", "GEO:47.37;8.54",
    "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij", "X-MICROSOFT-CDO-BUSYSTATUS:BUSY",
    "X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-ADDRESS=Bahnhofstrasse 1;X-TITLE=Office:geo:47.37,8.54",
    "X-NOT-TRACKED:dropped",
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const source = parseIcs(new TextEncoder().encode(sourceIcs))._unsafeUnwrap().calendarData;
  const forwarded = buildForwardIcs({
    calendarData: { ...source, method: "REQUEST" },
    proxyUid: "acc-abc123.arc-def456.weekly-1@google.com.hmac1234567890ab@platform.email.rhosys.cloud",
    proxyOrganizer: "mailto:arc-def456@acc-abc123.platform.email.rhosys.cloud",
    organizerCn: "Alice",
    aliasAddress: "alias@acme.example",
    attendeeAddress: "user@gmail.com",
  });
  const reparsed = parseIcs(new TextEncoder().encode(forwarded))._unsafeUnwrap();

  it("every tracked VEVENT value survives the forward unchanged", () => {
    expect(reparsed.calendarData.original.vevent).toEqual(source.original.vevent);
  });

  it("the VCALENDAR X-WR values and the VTIMEZONE survive the forward unchanged", () => {
    expect(reparsed.calendarData.original.vcalendar).toEqual(source.original.vcalendar);
    expect(reparsed.calendarData.original.vtimezones).toEqual(source.original.vtimezones);
  });

  it("DTSTART keeps its TZID rather than being converted to UTC", () => {
    expect(forwarded).toContain("DTSTART;TZID=Europe/Zurich:20260105T100000");
  });

  it("an untracked X- property is forwarded as sent", () => {
    expect(forwarded).toContain("X-NOT-TRACKED:dropped");
    expect(reparsed.calendarData.original.vevent.xProperties).toEqual(source.original.vevent.xProperties);
  });

  it("still writes the proxy UID", () => {
    expect(reparsed.calendarData.veventUid).toBe("acc-abc123.arc-def456.weekly-1@google.com.hmac1234567890ab@platform.email.rhosys.cloud");
  });
});

describe("buildForwardIcs — X- parameters, repeated lines and untracked X- properties", () => {
  const source = parseIcs(new TextEncoder().encode([
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//Test//EN", "METHOD:REQUEST", "X-PUBLISHED-TTL:PT1H",
    "BEGIN:VTIMEZONE", "TZID:Europe/Zurich", "X-TZ-NOTE:alpine",
    "BEGIN:STANDARD", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "TZNAME;X-SOURCE=olson:CET", "DTSTART:19701025T030000", "X-RULE-NOTE:winter", "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VEVENT", "UID:uid-1", "DTSTAMP:20260101T000000Z", "SUMMARY;X-LANG-HINT=en:Sync", "ORGANIZER:mailto:alice@example.com",
    "DTSTART;TZID=Europe/Zurich;X-SRC=a:20260105T100000", "X-GOOGLE-CONFERENCE;X-SOURCE=meet:https://meet.google.com/x", "X-FOO;X-BAR=1:baz",
    "RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE;TZID=Europe/Zurich;X-REASON=holiday:20260112T100000,20260119T100000", "EXDATE:20260126T090000Z",
    "CATEGORIES:WORK,PLANNING", "CATEGORIES;X-SOURCE=crm:CLIENT",
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n")))._unsafeUnwrap().calendarData;
  const forwarded = buildForwardIcs({ calendarData: { ...source, method: "REQUEST" }, proxyUid: "proxy@platform.email.rhosys.cloud", proxyOrganizer: "mailto:p@platform.email.rhosys.cloud", organizerCn: "Alice", aliasAddress: "alias@acme.example", attendeeAddress: "user@gmail.com" });
  const reparsed = parseIcs(new TextEncoder().encode(forwarded))._unsafeUnwrap().calendarData;

  it("every VEVENT line, its X- parameters and every untracked X- property survive the forward unchanged", () => {
    expect(reparsed.original.vevent).toEqual(source.original.vevent);
  });

  it("the VCALENDAR and VTIMEZONE, with their X- properties and parameters, survive the forward unchanged", () => {
    expect(reparsed.original.vcalendar).toEqual(source.original.vcalendar);
    expect(reparsed.original.vtimezones).toEqual(source.original.vtimezones);
  });

  it("the source really carried what the round trip compares", () => {
    expect(source.original.vevent.exdate).toHaveLength(2);
    expect(source.original.vevent.otherXParameters).toEqual({ summary: { "x-lang-hint": "en" } });
    expect(source.original.vtimezones[0]!.xProperties).toEqual([{ name: "x-tz-note", value: "alpine" }]);
    expect(source.original.vtimezones[0]!.standard[0]!.xProperties).toEqual([{ name: "x-rule-note", value: "winter" }]);
  });
});

describe("buildForwardIcs — occurrence and all-day values", () => {
  const forwardOf = (veventLines: string[]) => {
    const source = parseIcs(new TextEncoder().encode([
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//Test//EN", "METHOD:REQUEST",
      "BEGIN:VEVENT", "UID:uid-1", "DTSTAMP:20260101T000000Z", "SUMMARY:Event", "ORGANIZER:mailto:alice@example.com",
      ...veventLines, "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n")))._unsafeUnwrap().calendarData;
    const ics = buildForwardIcs({ calendarData: { ...source, method: "REQUEST" }, proxyUid: "proxy@platform.email.rhosys.cloud", proxyOrganizer: "mailto:p@platform.email.rhosys.cloud", organizerCn: "Alice", aliasAddress: "alias@acme.example", attendeeAddress: "user@gmail.com" });
    return new ICAL.Component(ICAL.parse(ics)).getFirstSubcomponent("vevent")!;
  };

  it("writes RECURRENCE-ID so the occurrence does not replace its master", () => {
    const vevent = forwardOf(["RECURRENCE-ID:20260112T100000Z", "DTSTART:20260112T130000Z"]);
    expect(vevent.getFirstProperty("recurrence-id")!.toJSON()).toEqual(["recurrence-id", {}, "date-time", "2026-01-12T10:00:00Z"]);
  });

  it("keeps an all-day event as a DATE", () => {
    const vevent = forwardOf(["DTSTART;VALUE=DATE:20260105", "DTEND;VALUE=DATE:20260106"]);
    expect(vevent.getFirstProperty("dtstart")!.toJSON()).toEqual(["dtstart", {}, "date", "2026-01-05"]);
  });

  it("writes DURATION when the source has no DTEND", () => {
    const vevent = forwardOf(["DTSTART:20260105T090000Z", "DURATION:PT1H30M"]);
    expect(vevent.getFirstPropertyValue("duration")!.toString()).toBe("PT1H30M");
    expect(vevent.getFirstProperty("dtend")).toBeNull();
  });
});

describe("buildReplyIcs — occurrence exception", () => {
  const replyVevent = (recurrenceId?: IcalTime) => new ICAL.Component(ICAL.parse(buildReplyIcs({
    veventUid: "uid-original-123",
    ...(recurrenceId ? { recurrenceId: { value: recurrenceId } } : {}),
    sequence: 3,
    attendeeAddress: "alias@example.com",
    decision: "ACCEPTED",
    organizerAddress: "alice@example.com",
  }))).getFirstSubcomponent("vevent")!;

  it("writes RECURRENCE-ID so the organizer applies the answer to that occurrence only", () => {
    expect(replyVevent({ value: "2025-03-22T10:00:00", tzid: "Europe/Zurich" }).getFirstProperty("recurrence-id")!.toJSON())
      .toEqual(["recurrence-id", { tzid: "Europe/Zurich" }, "date-time", "2025-03-22T10:00:00"]);
  });

  it("writes an all-day occurrence's RECURRENCE-ID as a DATE, matching the organizer's DTSTART", () => {
    expect(replyVevent({ value: "2025-03-22" }).getFirstProperty("recurrence-id")!.toJSON()).toEqual(["recurrence-id", {}, "date", "2025-03-22"]);
  });

  it("writes no RECURRENCE-ID when answering the master", () => {
    expect(replyVevent().getFirstPropertyValue("recurrence-id")).toBeNull();
  });
});

describe("PRODID — product name and bundled release date", () => {
  const expectedProdId = "-//Numaeel//Calendar Proxy 2026-01-01T00:00:00.000Z//EN";

  it("buildForwardIcs writes the product name and release date", () => {
    const ics = buildForwardIcs({
      calendarData: makeCalendarData(),
      proxyUid: "acc-abc123.arc-def456.uid-original-123.hmac1234567890ab@platform.email.rhosys.cloud",
      proxyOrganizer: "mailto:arc-def456@acc-abc123.platform.email.rhosys.cloud",
      organizerCn: "Alice Smith",
      aliasAddress: "alias@acme.example",
    attendeeAddress: "user@gmail.com",
    });
    expect(new ICAL.Component(ICAL.parse(ics)).getFirstPropertyValue("prodid")).toBe(expectedProdId);
  });

  it("buildReplyIcs writes the product name and release date", () => {
    const ics = buildReplyIcs({
      veventUid: "uid-original-123",
      sequence: 3,
      attendeeAddress: "alias@example.com",
      decision: "ACCEPTED",
      organizerAddress: "alice@example.com",
    });
    expect(new ICAL.Component(ICAL.parse(ics)).getFirstPropertyValue("prodid")).toBe(expectedProdId);
  });

  it("VERSION stays the iCalendar standard version", () => {
    const ics = buildReplyIcs({
      veventUid: "uid-original-123",
      sequence: 3,
      attendeeAddress: "alias@example.com",
      decision: "ACCEPTED",
      organizerAddress: "alice@example.com",
    });
    expect(new ICAL.Component(ICAL.parse(ics)).getFirstPropertyValue("version")).toBe("2.0");
  });
});
