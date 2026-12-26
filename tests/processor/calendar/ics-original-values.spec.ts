import { describe, it, expect } from "vitest";
import ICAL from "ical.js";
import { ACCOUNTED_ICAL_PROPERTIES } from "../../../src/processor/calendar/ics-original-values.js";
import { parseIcsEvents } from "../../../src/processor/calendar/ics-parser.js";

const ZURICH_VTIMEZONE = [
  "BEGIN:VTIMEZONE",
  "TZID:Europe/Zurich",
  "X-LIC-LOCATION:Europe/Zurich",
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:+0100",
  "TZOFFSETTO:+0200",
  "TZNAME:CEST",
  "DTSTART:19700329T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:+0200",
  "TZOFFSETTO:+0100",
  "TZNAME:CET",
  "DTSTART:19701025T030000",
  "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
  "END:STANDARD",
  "END:VTIMEZONE",
];

function parse(lines: { vcalendar?: string[]; vevent: string[]; extraComponents?: string[] }) {
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//Test//EN", "METHOD:REQUEST",
    ...(lines.vcalendar ?? []),
    ...(lines.extraComponents ?? []),
    "BEGIN:VEVENT", "UID:uid-1", "DTSTAMP:20260101T000000Z", "SUMMARY:Weekly sync", "ORGANIZER:mailto:org@example.com",
    ...lines.vevent,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  return parseIcsEvents(new TextEncoder().encode(ics))._unsafeUnwrap();
}

const withVtimezone = (replace: (line: string) => string) =>
  parse({ extraComponents: ZURICH_VTIMEZONE.map(replace), vevent: ["DTSTART;TZID=Europe/Zurich:20260105T100000"] });

describe("ACCOUNTED_ICAL_PROPERTIES", () => {
  it("accounts for exactly the properties ical.js knows, so a library upgrade that adds one fails here", () => {
    const icalJsProperties = Object.keys(ICAL.design.icalendar.property).sort();
    // RFC 9073 properties we track that ical.js does not know yet.
    const beyondIcalJs = ["styled-description"];
    const accountedStandardProperties = [...ACCOUNTED_ICAL_PROPERTIES].filter(name => !name.startsWith("x-") && !beyondIcalJs.includes(name)).sort();
    expect(accountedStandardProperties).toEqual(icalJsProperties);
  });
});

describe("parseIcsEvents — original iCalendar values", () => {
  it("keeps DTSTART and DTEND with their TZID", () => {
    const { events } = parse({ extraComponents: ZURICH_VTIMEZONE, vevent: ["DTSTART;TZID=Europe/Zurich:20260105T100000", "DTEND;TZID=Europe/Zurich:20260105T110000"] });
    expect(events[0]!.original.vevent.dtstart).toEqual({ value: { value: "2026-01-05T10:00:00", tzid: "Europe/Zurich" } });
    expect(events[0]!.original.vevent.dtend).toEqual({ value: { value: "2026-01-05T11:00:00", tzid: "Europe/Zurich" } });
  });

  it("keeps an all-day DTSTART as a DATE", () => {
    const { events } = parse({ vevent: ["DTSTART;VALUE=DATE:20260105", "DTEND;VALUE=DATE:20260106"] });
    expect(events[0]!.original.vevent.dtstart).toEqual({ value: { value: "2026-01-05" } });
  });

  it("keeps RRULE, EXDATE and RDATE", () => {
    const { events } = parse({
      extraComponents: ZURICH_VTIMEZONE,
      vevent: [
        "DTSTART;TZID=Europe/Zurich:20260105T100000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
        "EXDATE;TZID=Europe/Zurich:20260112T100000,20260119T100000",
        "RDATE;TZID=Europe/Zurich:20260124T100000",
      ],
    });
    const vevent = events[0]!.original.vevent;
    expect(vevent.rrule).toEqual([{ value: "FREQ=WEEKLY;BYDAY=MO" }]);
    expect(vevent.exdate).toEqual([{ value: [{ value: "2026-01-12T10:00:00", tzid: "Europe/Zurich" }, { value: "2026-01-19T10:00:00", tzid: "Europe/Zurich" }] }]);
    expect(vevent.rdate).toEqual([{ value: [{ value: "2026-01-24T10:00:00", tzid: "Europe/Zurich" }] }]);
  });

  it("keeps RECURRENCE-ID with its TZID", () => {
    const { events } = parse({ extraComponents: ZURICH_VTIMEZONE, vevent: ["RECURRENCE-ID;TZID=Europe/Zurich:20260112T100000", "DTSTART;TZID=Europe/Zurich:20260112T130000"] });
    expect(events[0]!.original.vevent.recurrenceId).toEqual({ value: { value: "2026-01-12T10:00:00", tzid: "Europe/Zurich" } });
  });

  it("keeps the descriptive properties", () => {
    const { events } = parse({
      vevent: [
        "DTSTART:20260105T090000Z", "DURATION:PT1H", "CREATED:20251201T080000Z", "LAST-MODIFIED:20251202T080000Z",
        "TRANSP:TRANSPARENT", "CLASS:PRIVATE", "PRIORITY:5", "CATEGORIES:WORK,PLANNING", "RESOURCES:PROJECTOR",
        "CONTACT:Jim Dolittle", "COMMENT:Bring the slides", "GEO:47.37;8.54",
      ],
    });
    expect(events[0]!.original.vevent).toMatchObject({
      duration: { value: "PT1H" }, created: { value: "2025-12-01T08:00:00Z" }, lastModified: { value: "2025-12-02T08:00:00Z" },
      transp: { value: "TRANSPARENT" }, class: { value: "PRIVATE" }, priority: { value: 5 },
      categories: [{ value: ["WORK", "PLANNING"] }], resources: [{ value: ["PROJECTOR"] }],
      contact: [{ value: "Jim Dolittle" }], comment: [{ value: "Bring the slides" }], geo: { value: { latitude: 47.37, longitude: 8.54 } },
    });
  });

  it("keeps the tracked X- properties", () => {
    const { events } = parse({
      vevent: [
        "DTSTART:20260105T090000Z",
        "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij",
        "X-MICROSOFT-CDO-BUSYSTATUS:BUSY",
        "X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-ADDRESS=Bahnhofstrasse 1;X-TITLE=Office:geo:47.37,8.54",
      ],
    });
    expect(events[0]!.original.vevent).toMatchObject({
      xGoogleConference: { value: "https://meet.google.com/abc-defg-hij" },
      xMicrosoftCdoBusystatus: { value: "BUSY" },
      xAppleStructuredLocation: { value: { value: "geo:47.37,8.54", xAddress: "Bahnhofstrasse 1", xTitle: "Office" } },
    });
  });

  it("keeps the VCALENDAR X-WR properties and the VTIMEZONE", () => {
    const { events } = parse({ vcalendar: ["X-WR-TIMEZONE:Europe/Zurich", "X-WR-CALNAME:Work"], extraComponents: ZURICH_VTIMEZONE, vevent: ["DTSTART;TZID=Europe/Zurich:20260105T100000"] });
    const original = events[0]!.original;
    expect(original.vcalendar).toEqual({ xWrTimezone: { value: "Europe/Zurich" }, xWrCalname: { value: "Work" } });
    expect(original.vtimezones).toEqual([{
      tzid: { value: "Europe/Zurich" },
      xLicLocation: { value: "Europe/Zurich" },
      daylight: [{ dtstart: { value: "1970-03-29T02:00:00" }, tzoffsetfrom: { value: "+01:00" }, tzoffsetto: { value: "+02:00" }, tzname: [{ value: "CEST" }], rrule: [{ value: "FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU" }] }],
      standard: [{ dtstart: { value: "1970-10-25T03:00:00" }, tzoffsetfrom: { value: "+02:00" }, tzoffsetto: { value: "+01:00" }, tzname: [{ value: "CET" }], rrule: [{ value: "FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU" }] }],
    }]);
  });
});

describe("parseIcsEvents — a property that repeats is one entry per line", () => {
  it("keeps each EXDATE line, its TZID and its X- parameters separately", () => {
    const { events } = parse({
      extraComponents: ZURICH_VTIMEZONE,
      vevent: [
        "DTSTART;TZID=Europe/Zurich:20260105T100000",
        "EXDATE;TZID=Europe/Zurich;X-REASON=holiday:20260112T100000,20260119T100000",
        "EXDATE:20260126T090000Z",
      ],
    });
    expect(events[0]!.original.vevent.exdate).toEqual([
      { value: [{ value: "2026-01-12T10:00:00", tzid: "Europe/Zurich" }, { value: "2026-01-19T10:00:00", tzid: "Europe/Zurich" }], xParameters: { "x-reason": "holiday" } },
      { value: [{ value: "2026-01-26T09:00:00Z" }] },
    ]);
  });

  it("keeps each CATEGORIES line separately rather than merging their values", () => {
    const { events } = parse({ vevent: ["DTSTART:20260105T090000Z", "CATEGORIES:WORK,PLANNING", "CATEGORIES;X-SOURCE=crm:CLIENT"] });
    expect(events[0]!.original.vevent.categories).toEqual([{ value: ["WORK", "PLANNING"] }, { value: ["CLIENT"], xParameters: { "x-source": "crm" } }]);
  });

  it("keeps every RRULE line", () => {
    const { events } = parse({ vevent: ["DTSTART:20260105T090000Z", "RRULE:FREQ=WEEKLY;BYDAY=MO", "RRULE:FREQ=MONTHLY;BYMONTHDAY=1"] });
    expect(events[0]!.original.vevent.rrule).toEqual([{ value: "FREQ=WEEKLY;BYDAY=MO" }, { value: "FREQ=MONTHLY;BYMONTHDAY=1" }]);
  });
});

describe("parseIcsEvents — untracked properties", () => {
  it("reports an untracked standard property on the VEVENT", () => {
    const { untrackedProperties } = parse({ vevent: ["DTSTART:20260105T090000Z", "COLOR:red"] });
    expect(untrackedProperties).toEqual([{ component: "VEVENT", property: "COLOR", value: ["color", {}, "unknown", "red"] }]);
  });

  it("reports an untracked standard property on the VCALENDAR and inside a VTIMEZONE rule", () => {
    const { untrackedProperties } = parse({
      vcalendar: ["REFRESH-INTERVAL;VALUE=DURATION:PT1H"],
      extraComponents: ZURICH_VTIMEZONE.map(line => (line === "TZNAME:CET" ? "TZNAME:CET\r\nCOLOR:blue" : line)),
      vevent: ["DTSTART:20260105T090000Z"],
    });
    expect(untrackedProperties.map(u => `${u.component}:${u.property}`)).toEqual(["VCALENDAR:REFRESH-INTERVAL", "STANDARD:COLOR"]);
  });

  it("never reports an X- property, on VCALENDAR, VEVENT or inside VTIMEZONE", () => {
    const { untrackedProperties } = parse({
      vcalendar: ["X-PUBLISHED-TTL:PT1H"],
      extraComponents: ZURICH_VTIMEZONE.map(line => (line === "TZNAME:CET" ? "TZNAME:CET\r\nX-RULE-NOTE:winter" : line)),
      vevent: ["DTSTART:20260105T090000Z", "X-FOO:bar"],
    });
    expect(untrackedProperties).toEqual([]);
  });

  it("does not report tracked, read-elsewhere or ignored properties", () => {
    const { untrackedProperties } = parse({
      extraComponents: ZURICH_VTIMEZONE,
      vevent: ["DTSTART;TZID=Europe/Zurich:20260105T100000", "SEQUENCE:2", "STATUS:CONFIRMED", "ATTENDEE:mailto:bob@example.com", "ATTACH:https://example.com/a.pdf", "X-GOOGLE-CONFERENCE:https://meet.google.com/x"],
    });
    expect(untrackedProperties).toEqual([]);
  });
});

describe("parseIcsEvents — X- parameters and untracked X- properties", () => {
  it("keeps an X- parameter the named fields do not hold on its line, and does not report it", () => {
    const { events, untrackedProperties } = parse({
      vevent: [
        "DTSTART:20260105T090000Z",
        "X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-ADDRESS=Bahnhofstrasse 1;X-TITLE=Office;X-APPLE-REFERENCEFRAME=1:geo:47.37,8.54",
      ],
    });
    expect(events[0]!.original.vevent.xAppleStructuredLocation).toEqual({
      value: { value: "geo:47.37,8.54", xAddress: "Bahnhofstrasse 1", xTitle: "Office" },
      xParameters: { "x-apple-referenceframe": "1" },
    });
    expect(untrackedProperties).toEqual([]);
  });

  it("keeps X- parameters on tracked lines and on properties read into other fields", () => {
    const { events } = parse({ vevent: ["DTSTART;X-SRC=a:20260105T090000Z", "X-GOOGLE-CONFERENCE;X-SOURCE=meet:https://meet.google.com/x", "STATUS;X-WHY=late:CONFIRMED"] });
    const vevent = events[0]!.original.vevent;
    expect(vevent.dtstart).toEqual({ value: { value: "2026-01-05T09:00:00Z" }, xParameters: { "x-src": "a" } });
    expect(vevent.xGoogleConference).toEqual({ value: "https://meet.google.com/x", xParameters: { "x-source": "meet" } });
    expect(vevent.otherXParameters).toEqual({ status: { "x-why": "late" } });
  });

  it("keeps an untracked X- property with its parameters, and does not report it", () => {
    const { events, untrackedProperties } = parse({ vcalendar: ["X-PUBLISHED-TTL:PT1H"], vevent: ["DTSTART:20260105T090000Z", "X-FOO;X-BAR=1:baz"] });
    expect(events[0]!.original.vevent.xProperties).toEqual([{ name: "x-foo", value: "baz", parameters: { "x-bar": "1" } }]);
    expect(events[0]!.original.vcalendar.xProperties).toEqual([{ name: "x-published-ttl", value: "PT1H" }]);
    expect(untrackedProperties).toEqual([]);
  });
});

describe("parseIcsEvents — X- inside VTIMEZONE", () => {
  it("keeps an untracked X- property inside a VTIMEZONE rule, and does not report it", () => {
    const { events, untrackedProperties } = withVtimezone(line => (line === "TZNAME:CET" ? "TZNAME:CET\r\nX-RULE-NOTE:winter" : line));
    expect(events[0]!.original.vtimezones[0]!.standard[0]!.xProperties).toEqual([{ name: "x-rule-note", value: "winter" }]);
    expect(untrackedProperties).toEqual([]);
  });

  it("keeps an X- parameter on a VTIMEZONE rule's line, and does not report it", () => {
    const { events, untrackedProperties } = withVtimezone(line => (line === "TZNAME:CET" ? "TZNAME;X-SOURCE=olson:CET" : line));
    expect(events[0]!.original.vtimezones[0]!.standard[0]!.tzname).toEqual([{ value: "CET", xParameters: { "x-source": "olson" } }]);
    expect(untrackedProperties).toEqual([]);
  });
});
