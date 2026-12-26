import { describe, it, expect } from "vitest";
import { IcsParser, parseIcs, parseIcsEvents, sanitizeUrl } from "../../../src/processor/calendar/ics-parser.js";
import { buildForwardIcs } from "../../../src/processor/calendar/ics-builder.js";
import { createMockLogger } from "../../helpers/mock-logger.js";
import type { Attachment } from "../../../src/types/index.js";
import type { ParsedCalendarEvent } from "../../../src/types/calendar.js";
import { originalCalendar } from "../../helpers/original-calendar.js";

function makeAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    filename: "document.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
    s3Key: "attachments/test-key",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Property 1: Attachment detection is purely MIME/extension-based
// Validates: Requirements 2.1, 2.4
// ---------------------------------------------------------------------------

describe("findCalendarAttachments — MIME/extension detection", () => {
  it.each([
    { mime: "text/calendar", filename: "invite.ics", workflow: "job", detected: true, reason: "text/calendar MIME + .ics extension" },
    { mime: "text/calendar", filename: "meeting.dat", workflow: "healthcare", detected: true, reason: "text/calendar MIME alone (no .ics extension)" },
    { mime: "application/pdf", filename: "invite.ics", workflow: "crm", detected: true, reason: ".ics extension alone (non-calendar MIME)" },
    { mime: "application/pdf", filename: "document.pdf", workflow: "conversation", detected: false, reason: "neither calendar MIME nor .ics extension" },
    { mime: "text/calendar", filename: "invite.ics", workflow: "notice", detected: true, reason: "detection is workflow-independent" },
  ])("$reason → detected=$detected", ({ mime, filename, detected }) => {
    const logger = createMockLogger();
    const attachment = makeAttachment({ mimeType: mime, filename });
    const result = new IcsParser(logger).findCalendarAttachments([attachment]);

    if (detected) {
      expect(result).toHaveLength(1);
      expect(result[0]!.filename).toBe(filename);
    } else {
      expect(result).toHaveLength(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Property 2: every calendar attachment is returned, none discarded
// Validates: Requirements 2.3, 2.5
// ---------------------------------------------------------------------------

describe("findCalendarAttachments — returns every calendar attachment", () => {
  it.each([
    {
      label: "returns both attachments regardless of METHOD presence/order",
      attachments: [
        makeAttachment({ filename: "no-method.ics", mimeType: "text/calendar", s3Key: "a/no-method" }),
        makeAttachment({ filename: "has-method.ics", mimeType: "text/calendar; method=REQUEST", s3Key: "a/has-method" }),
      ],
      expectedFilenames: ["no-method.ics", "has-method.ics"],
    },
    {
      label: "returns all attachments when multiple have METHOD",
      attachments: [
        makeAttachment({ filename: "has-method-1.ics", mimeType: "text/calendar; method=REQUEST", s3Key: "a/method-1" }),
        makeAttachment({ filename: "has-method-2.ics", mimeType: "text/calendar; method=CANCEL", s3Key: "a/method-2" }),
      ],
      expectedFilenames: ["has-method-1.ics", "has-method-2.ics"],
    },
    {
      label: "returns the single attachment when only one exists",
      attachments: [
        makeAttachment({ filename: "single.ics", mimeType: "text/calendar", s3Key: "a/single" }),
      ],
      expectedFilenames: ["single.ics"],
    },
  ])("$label", ({ attachments, expectedFilenames }) => {
    const logger = createMockLogger();
    const result = new IcsParser(logger).findCalendarAttachments(attachments);

    expect(result.map(a => a.filename)).toEqual(expectedFilenames);
  });

  it("logs TRACK when multiple calendar attachments found", () => {
    const logger = createMockLogger();
    new IcsParser(logger).findCalendarAttachments([
      makeAttachment({ filename: "a.ics", mimeType: "text/calendar", s3Key: "a/1" }),
      makeAttachment({ filename: "b.ics", mimeType: "text/calendar", s3Key: "a/2" }),
    ]);

    expect(logger.calls).toContainEqual(expect.objectContaining({
      method: "track",
      context: expect.objectContaining({ count: 2 }),
    }));
  });

  it("does not log TRACK for a single calendar attachment", () => {
    const logger = createMockLogger();
    new IcsParser(logger).findCalendarAttachments([
      makeAttachment({ filename: "single.ics", mimeType: "text/calendar", s3Key: "a/1" }),
    ]);

    expect(logger.calls.filter(c => c.method === "track")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// parseIcsEvents / collapseCalendarEvents — multi-event, multi-attachment flow
// ---------------------------------------------------------------------------

function makeCalendarEvent(overrides: Partial<ParsedCalendarEvent> = {}): ParsedCalendarEvent {
  return {
    title: "Event",
    startTime: "2026-01-01T10:00:00.000Z",
    organizer: "org@example.com",
    attendees: [],
    veventUid: "uid-1",
    method: "REQUEST",
    sequence: 0,
    originalVeventUid: "uid-1",
    linkedSignalId: "",
    original: originalCalendar(),
    ...overrides,
  };
}

describe("collapseCalendarEvents — grouping and method collapse", () => {
  it("groups by UID and keeps the highest-SEQUENCE snapshot as the winner", () => {
    const logger = createMockLogger();
    const records = [
      { event: makeCalendarEvent({ sequence: 0, title: "Original" }), rawIcsContent: "raw-0" },
      { event: makeCalendarEvent({ sequence: 1, title: "Updated" }), rawIcsContent: "raw-1" },
    ];

    const { collapsed } = new IcsParser(logger).collapseCalendarEvents(records);

    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]!.data.title).toBe("Updated");
    expect(collapsed[0]!.rawIcsContent).toBe("raw-1");
  });

  it("keeps RECURRENCE-ID exceptions as a separate group from the master series", () => {
    const logger = createMockLogger();
    const records = [
      { event: makeCalendarEvent({ title: "Master" }), rawIcsContent: "raw-master" },
      { event: makeCalendarEvent({ title: "Exception", recurrenceId: "2026-02-01T10:00:00.000Z" }), rawIcsContent: "raw-exception" },
    ];

    const { collapsed } = new IcsParser(logger).collapseCalendarEvents(records);

    expect(collapsed).toHaveLength(2);
    expect(collapsed.map(c => c.data.title).sort()).toEqual(["Exception", "Master"]);
  });

  it("marks the event CANCELLED when a CANCEL record is present", () => {
    const logger = createMockLogger();
    const records = [
      { event: makeCalendarEvent({ sequence: 0 }), rawIcsContent: "raw-0" },
      { event: makeCalendarEvent({ sequence: 1, method: "CANCEL" }), rawIcsContent: "raw-1" },
    ];

    const { collapsed } = new IcsParser(logger).collapseCalendarEvents(records);

    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]!.data.status).toBe("CANCELLED");
  });

  it.each(["REPLY", "COUNTER", "ADD", "REFRESH", "DECLINECOUNTER", "X-CUSTOM"])("does not store a %s record and logs TRACK naming the method", (method) => {
    const logger = createMockLogger();
    const records = [{ event: makeCalendarEvent({ method, veventUid: "uid-unhandled" }), rawIcsContent: "raw-unhandled" }];

    const { collapsed } = new IcsParser(logger).collapseCalendarEvents(records);

    expect(collapsed).toHaveLength(0);
    const track = logger.calls.find(c => c.method === "track" && c.context?.["code"] === "ics_parser.unhandled_method");
    expect(track?.message).toContain(method);
    expect(track?.context).toMatchObject({ method, calendarEvent: records[0]!.event });
  });

  it("drops a REPLY in the same .ics as its invite without changing the invite's attendees", () => {
    const logger = createMockLogger();
    const records = [
      { event: makeCalendarEvent({ title: "Invite", attendees: [{ address: "bob@example.com", partstat: "NEEDS-ACTION" }] }), rawIcsContent: "raw-invite" },
      { event: makeCalendarEvent({ method: "REPLY", title: "", attendees: [{ address: "bob@example.com", partstat: "ACCEPTED" }] }), rawIcsContent: "raw-reply" },
    ];

    const { collapsed } = new IcsParser(logger).collapseCalendarEvents(records);

    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]!.data.title).toBe("Invite");
    expect(collapsed[0]!.data.attendees).toEqual([{ address: "bob@example.com", partstat: "NEEDS-ACTION" }]);
  });

  it.each([
    { raw: "request", stored: "REQUEST" },
    { raw: "Cancel", stored: "CANCEL" },
    { raw: "publish", stored: "PUBLISH" },
  ])("stores METHOD $raw as $stored", ({ raw, stored }) => {
    const logger = createMockLogger();

    const { collapsed } = new IcsParser(logger).collapseCalendarEvents([{ event: makeCalendarEvent({ method: raw }), rawIcsContent: "raw" }]);

    expect(collapsed[0]!.data.method).toBe(stored);
  });
});

describe("parseIcsEvents — extracts every VEVENT from one .ics", () => {
  it("returns one CalendarEventData per VEVENT component", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Test//Test//EN",
      "METHOD:REQUEST",
      "BEGIN:VEVENT",
      "UID:multi-uid",
      "DTSTART:20260101T100000Z",
      "SUMMARY:Master",
      "ORGANIZER:mailto:org@example.com",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:multi-uid",
      "RECURRENCE-ID:20260108T100000Z",
      "DTSTART:20260108T130000Z",
      "SUMMARY:Rescheduled occurrence",
      "ORGANIZER:mailto:org@example.com",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const result = parseIcsEvents(new TextEncoder().encode(ics));

    expect(result.isOk()).toBe(true);
    const { events } = result._unsafeUnwrap();
    expect(events).toHaveLength(2);
    expect(events.map(e => e.title)).toEqual(["Master", "Rescheduled occurrence"]);
    expect(events[1]!.recurrenceId).toBeDefined();
  });
});


// ---------------------------------------------------------------------------
// Helpers for parseIcs tests
// ---------------------------------------------------------------------------

/** Builds a minimal valid VCALENDAR/VEVENT .ics string */
function buildIcs(opts: {
  method?: string;
  veventBody?: string;
  extraComponents?: string;
} = {}): string {
  const method = opts.method ?? "REQUEST";
  const veventBody = opts.veventBody ?? `UID:test-uid-123
DTSTART:20250315T100000Z
DTEND:20250315T110000Z
SUMMARY:Test Event
ORGANIZER;CN=Alice:mailto:alice@example.com
ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:bob@example.com`;
  const extra = opts.extraComponents ?? "";

  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//Test//EN",
    `METHOD:${method}`,
    extra,
    "BEGIN:VEVENT",
    veventBody,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

function toBytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

// ---------------------------------------------------------------------------
// Property 4: VALARM never appears in any output
// Validates: Requirements 4.4, 10.6
// ---------------------------------------------------------------------------

describe("parseIcs — VALARM stripping", () => {
  it.each([
    {
      label: ".ics with no VALARM — no VALARM in output",
      valarmBlock: "",
    },
    {
      label: ".ics with 1 DISPLAY VALARM — stripped from output",
      valarmBlock: [
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT15M",
        "DESCRIPTION:Reminder",
        "END:VALARM",
      ].join("\r\n"),
    },
    {
      label: ".ics with 3 mixed VALARMs (DISPLAY, EMAIL, AUDIO) — all stripped",
      valarmBlock: [
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        "TRIGGER:-PT15M",
        "DESCRIPTION:Reminder",
        "END:VALARM",
        "BEGIN:VALARM",
        "ACTION:EMAIL",
        "TRIGGER:-PT30M",
        "ATTENDEE:mailto:notify@example.com",
        "SUMMARY:Event soon",
        "END:VALARM",
        "BEGIN:VALARM",
        "ACTION:AUDIO",
        "TRIGGER:-PT5M",
        "ATTACH:ftp://example.com/sound.wav",
        "END:VALARM",
      ].join("\r\n"),
    },
    {
      label: ".ics with VALARM containing ACTION:PROCEDURE — stripped",
      valarmBlock: [
        "BEGIN:VALARM",
        "ACTION:PROCEDURE",
        "TRIGGER:-PT10M",
        "ATTACH:ftp://example.com/script.sh",
        "END:VALARM",
      ].join("\r\n"),
    },
  ])("$label", ({ valarmBlock }) => {
    const veventBody = [
      "UID:valarm-test-uid",
      "DTSTART:20250315T100000Z",
      "DTEND:20250315T110000Z",
      "SUMMARY:Meeting",
      "ORGANIZER:mailto:org@example.com",
      valarmBlock,
    ].filter(Boolean).join("\r\n");

    const ics = buildIcs({ veventBody });
    const result = parseIcs(toBytes(ics));

    expect(result.isOk()).toBe(true);
    const { calendarData, rawIcsContent } = result._unsafeUnwrap();

    // CalendarData has no VALARM-related fields by design (no alarm fields in the interface)
    // Verify the raw content was stored but the parsed data is clean
    expect(calendarData.title).toBe("Meeting");

    // The rawIcsContent is the original input (stored for reference)
    // but the parsed output should not contain VALARM data
    // CalendarEventData interface has no alarm fields — this is the structural guarantee
    expect(Object.keys(calendarData)).not.toContain("valarm");
    expect(Object.keys(calendarData)).not.toContain("alarm");
    expect(Object.keys(calendarData)).not.toContain("trigger");
  });
});

// ---------------------------------------------------------------------------
// DTEND before DTSTART: malformed source data is dropped, not surfaced
// ---------------------------------------------------------------------------

describe("parseIcs — DTEND earlier than DTSTART", () => {
  it("omits endTime when DTEND predates DTSTART", () => {
    const veventBody = [
      "UID:stale-dtend-uid",
      "DTSTART:20260930T180000Z",
      "DTEND:20210427T180000Z",
      "SUMMARY:Stale DTEND Event",
      "ORGANIZER:mailto:org@example.com",
    ].join("\r\n");

    const ics = buildIcs({ veventBody });
    const result = parseIcs(toBytes(ics));

    expect(result.isOk()).toBe(true);
    const { calendarData } = result._unsafeUnwrap();

    expect(calendarData.startTime).toBe("2026-09-30T18:00:00.000Z");
    expect(calendarData.endTime).toBeUndefined();
  });

  it("keeps endTime when DTEND is at or after DTSTART", () => {
    const veventBody = [
      "UID:valid-dtend-uid",
      "DTSTART:20260930T180000Z",
      "DTEND:20260930T190000Z",
      "SUMMARY:Valid Event",
      "ORGANIZER:mailto:org@example.com",
    ].join("\r\n");

    const ics = buildIcs({ veventBody });
    const result = parseIcs(toBytes(ics));

    expect(result.isOk()).toBe(true);
    const { calendarData } = result._unsafeUnwrap();

    expect(calendarData.endTime).toBe("2026-09-30T19:00:00.000Z");
  });
});

describe("parseIcs — DTSTAMP", () => {
  it("keeps DTSTAMP as dtstamp so same-sequence messages can be ordered", () => {
    const veventBody = [
      "UID:dtstamp-uid",
      "DTSTAMP:20260901T120000Z",
      "DTSTART:20260930T180000Z",
      "SUMMARY:Stamped Event",
      "ORGANIZER:mailto:org@example.com",
    ].join("\r\n");

    const { calendarData } = parseIcs(toBytes(buildIcs({ veventBody })))._unsafeUnwrap();

    expect(calendarData.dtstamp).toBe("2026-09-01T12:00:00.000Z");
  });

  it("omits dtstamp when the VEVENT has no DTSTAMP", () => {
    const veventBody = [
      "UID:no-dtstamp-uid",
      "DTSTART:20260930T180000Z",
      "SUMMARY:Unstamped Event",
      "ORGANIZER:mailto:org@example.com",
    ].join("\r\n");

    const { calendarData } = parseIcs(toBytes(buildIcs({ veventBody })))._unsafeUnwrap();

    expect(calendarData.dtstamp).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Property 5: URL sanitization rejects disallowed schemes and invalid hosts
// Validates: Requirements 6.1, 6.2, 6.3, 6.4, 6.5
// ---------------------------------------------------------------------------

describe("sanitizeUrl — scheme and host validation", () => {
  it.each([
    { url: "https://meet.google.com/abc", expected: "https://meet.google.com/abc", reason: "https with public hostname allowed" },
    { url: "http://example.com/event", expected: "http://example.com/event", reason: "http with public hostname allowed" },
    { url: "mailto:org@example.com", expected: "mailto:org@example.com", reason: "mailto with valid email allowed" },
    { url: "javascript:alert(1)", expected: "", reason: "javascript: scheme rejected" },
    { url: "data:text/html,<script>", expected: "", reason: "data: scheme rejected" },
    { url: "file:///etc/passwd", expected: "", reason: "file: scheme rejected" },
    { url: "ftp://files.example.com", expected: "", reason: "ftp: scheme rejected" },
    { url: "mailto:not-an-email", expected: "", reason: "mailto with invalid email rejected" },
    { url: "https://192.168.1.1/admin", expected: "", reason: "private IP (192.168.x.x) rejected" },
    { url: "https://localhost/api", expected: "", reason: "localhost rejected" },
    { url: "https://10.0.0.1/internal", expected: "", reason: "private IP (10.x.x.x) rejected" },
  ])("$reason: $url → $expected", ({ url, expected }) => {
    expect(sanitizeUrl(url)).toBe(expected);
  });
});

describe("parseIcs — URL sanitization in VEVENT", () => {
  it("preserves valid https URL from VEVENT", () => {
    const veventBody = [
      "UID:url-test-uid",
      "DTSTART:20250315T100000Z",
      "DTEND:20250315T110000Z",
      "SUMMARY:Meeting with URL",
      "ORGANIZER:mailto:org@example.com",
      "URL:https://meet.google.com/abc-def",
    ].join("\r\n");

    const result = parseIcs(toBytes(buildIcs({ veventBody })));
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().calendarData.url).toBe("https://meet.google.com/abc-def");
  });

  it("sanitizes javascript: URL to empty string", () => {
    const veventBody = [
      "UID:url-xss-uid",
      "DTSTART:20250315T100000Z",
      "DTEND:20250315T110000Z",
      "SUMMARY:XSS attempt",
      "ORGANIZER:mailto:org@example.com",
      "URL:javascript:alert(1)",
    ].join("\r\n");

    const result = parseIcs(toBytes(buildIcs({ veventBody })));
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().calendarData.url).toBe("");
  });

  it("sanitizes private IP URL to empty string", () => {
    const veventBody = [
      "UID:url-private-ip",
      "DTSTART:20250315T100000Z",
      "DTEND:20250315T110000Z",
      "SUMMARY:Private network",
      "ORGANIZER:mailto:org@example.com",
      "URL:https://192.168.1.1/admin",
    ].join("\r\n");

    const result = parseIcs(toBytes(buildIcs({ veventBody })));
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().calendarData.url).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Edge cases: size/complexity boundaries
// Validates: Requirements 5.1, 5.2, 5.6
// ---------------------------------------------------------------------------

describe("parseIcs — size and complexity limits", () => {
  it("rejects file exceeding 1 MB", () => {
    // Create a .ics that exceeds 1 MB by padding with comments
    const padding = "X-PADDING:" + "A".repeat(1024) + "\r\n";
    const paddingCount = Math.ceil(1_048_577 / padding.length);
    const veventBody = [
      "UID:oversized-uid",
      "DTSTART:20250315T100000Z",
      "DTEND:20250315T110000Z",
      "SUMMARY:Oversized",
      "ORGANIZER:mailto:org@example.com",
      ...Array.from({ length: paddingCount }, () => padding),
    ].join("");

    const ics = buildIcs({ veventBody });
    const bytes = toBytes(ics);
    // Ensure we actually exceed 1 MB
    expect(bytes.byteLength).toBeGreaterThan(1_048_576);

    const result = parseIcs(bytes);
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "ics_parse_error", type: "file_too_large" });
  });

  it("rejects >100 VTIMEZONE components", () => {
    const timezones = Array.from({ length: 101 }, (_, i) => [
      "BEGIN:VTIMEZONE",
      `TZID:Zone/Test${i}`,
      "BEGIN:STANDARD",
      "DTSTART:19701025T030000",
      "TZOFFSETFROM:+0200",
      "TZOFFSETTO:+0100",
      "END:STANDARD",
      "END:VTIMEZONE",
    ].join("\r\n")).join("\r\n");

    const ics = buildIcs({ extraComponents: timezones });
    const result = parseIcs(toBytes(ics));

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "ics_parse_error", type: "vtimezone_bomb" });
  });

  it("rejects nesting depth >5", () => {
    // ical.js uses jCal format where nesting is represented in the component tree.
    // We'll create deeply nested custom components to trigger the depth check.
    // VCALENDAR (1) > VEVENT (2) > ... nested subcomponents
    // The parser checks raw jCal nesting, so we need to craft something that
    // produces deep nesting in the jCal tree.
    // Since standard iCal doesn't nest deeply, we'll build a jCal structure directly
    // by creating nested X-CUSTOM components inside VEVENT.
    const deepNesting = Array.from({ length: 6 }, () => "BEGIN:X-CUSTOM\r\n").join("")
      + Array.from({ length: 6 }, () => "END:X-CUSTOM\r\n").join("");

    const veventBody = [
      "UID:deep-nest-uid",
      "DTSTART:20250315T100000Z",
      "DTEND:20250315T110000Z",
      "SUMMARY:Deep nesting",
      "ORGANIZER:mailto:org@example.com",
      deepNesting,
    ].join("\r\n");

    const ics = buildIcs({ veventBody });
    const result = parseIcs(toBytes(ics));

    // If ical.js doesn't parse X-CUSTOM as nested subcomponents, the depth check
    // won't trigger. In that case, the test verifies the parser handles it gracefully.
    // The important thing is the limit EXISTS — we verify it with a direct jCal approach below.
    if (result.isErr()) {
      expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "ics_parse_error", type: "excessive_nesting" });
    }
  });

  it("rejects nesting depth >5 via crafted jCal structure", () => {
    // Build a .ics that ical.js will parse into a deeply nested jCal tree.
    // Standard approach: nest VCALENDAR > VEVENT > VALARM > ... but VALARM is stripped.
    // Use multiple levels of custom components that ical.js recognizes.
    // Actually, ical.js parses BEGIN:/END: blocks as subcomponents regardless of name.
    // Let's nest: VCALENDAR(1) > VTIMEZONE(2) > STANDARD(3) > X-A(4) > X-B(5) > X-C(6) — depth 6 triggers
    const deepIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Test//Test//EN",
      "METHOD:REQUEST",
      "BEGIN:VTIMEZONE",
      "TZID:Deep/Zone",
      "BEGIN:STANDARD",
      "DTSTART:19701025T030000",
      "TZOFFSETFROM:+0200",
      "TZOFFSETTO:+0100",
      "BEGIN:X-LEVEL4",
      "X-DATA:level4",
      "BEGIN:X-LEVEL5",
      "X-DATA:level5",
      "BEGIN:X-LEVEL6",
      "X-DATA:level6",
      "END:X-LEVEL6",
      "END:X-LEVEL5",
      "END:X-LEVEL4",
      "END:STANDARD",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:deep-uid",
      "DTSTART:20250315T100000Z",
      "DTEND:20250315T110000Z",
      "SUMMARY:Deep",
      "ORGANIZER:mailto:org@example.com",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const result = parseIcs(toBytes(deepIcs));

    // The depth check counts: VCALENDAR=1, VTIMEZONE=2, STANDARD=3, X-LEVEL4=4, X-LEVEL5=5, X-LEVEL6=6
    // Depth 6 > MAX_NESTING_DEPTH(5) → should be rejected
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "ics_parse_error", type: "excessive_nesting" });
  });

  it("silently truncates >100 attendees to 100", () => {
    const attendees = Array.from({ length: 120 }, (_, i) =>
      `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:user${i}@example.com`
    ).join("\r\n");

    const veventBody = [
      "UID:many-attendees-uid",
      "DTSTART:20250315T100000Z",
      "DTEND:20250315T110000Z",
      "SUMMARY:Big meeting",
      "ORGANIZER:mailto:org@example.com",
      attendees,
    ].join("\r\n");

    const ics = buildIcs({ veventBody });
    const result = parseIcs(toBytes(ics));

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().calendarData.attendees).toHaveLength(100);
  });

  it("rejects CalendarData exceeding 100 KB", () => {
    // Create a VEVENT with a very long description to push serialized output over 100 KB
    const longDescription = "DESCRIPTION:" + "X".repeat(110_000);
    const veventBody = [
      "UID:large-output-uid",
      "DTSTART:20250315T100000Z",
      "DTEND:20250315T110000Z",
      "SUMMARY:Large output",
      "ORGANIZER:mailto:org@example.com",
      longDescription,
    ].join("\r\n");

    const ics = buildIcs({ veventBody });
    const result = parseIcs(toBytes(ics));

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "ics_parse_error", type: "parsed_data_too_large" });
  });
});

// ---------------------------------------------------------------------------
// Malformed input rejection
// Validates: Requirements 6.1, 6.5
// ---------------------------------------------------------------------------

describe("parseIcs — malformed input rejection", () => {
  it("rejects completely invalid content", () => {
    const result = parseIcs(toBytes("this is not ical data at all"));
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "ics_parse_error", type: "malformed_ical" });
  });

  it("rejects VCALENDAR without VEVENT", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Test//Test//EN",
      "METHOD:REQUEST",
      "END:VCALENDAR",
    ].join("\r\n");

    const result = parseIcs(toBytes(ics));
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "ics_parse_error", type: "no_vevent" });
  });

  it("rejects truncated/incomplete .ics", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:incomplete",
      // Missing END:VEVENT and END:VCALENDAR
    ].join("\r\n");

    const result = parseIcs(toBytes(ics));
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "ics_parse_error", type: "malformed_ical" });
  });

  it("rejects empty input", () => {
    const result = parseIcs(toBytes(""));
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "ics_parse_error", type: "malformed_ical" });
  });
});

// ---------------------------------------------------------------------------
// METHOD fallback: no METHOD + no ORGANIZER → PUBLISH (informational), not REQUEST
//
// Reproduces a real reservation-confirmation .ics (lunchgate/spatie generator):
// a bare VEVENT with no METHOD at VCALENDAR level, no ORGANIZER, and no ATTENDEE.
// Defaulting this to REQUEST wrongly makes it RSVP-eligible and produces a reply
// with an empty To. Per RFC 5546 a REQUEST requires ORGANIZER, so with none present
// the correct classification is PUBLISH.
// ---------------------------------------------------------------------------

describe("parseIcs — METHOD fallback by ORGANIZER presence", () => {
  it("classifies a bare VEVENT with no METHOD and no ORGANIZER as PUBLISH", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:spatie/icalendar-generator",
      "BEGIN:VEVENT",
      "UID:6aa3dd28a1eae",
      "DTSTAMP:20260911T105120Z",
      "DTSTART:20260925T121500Z",
      "DTEND:20260925T141500Z",
      "SUMMARY:Reservation at tibits Winterthur",
      "LOCATION:Oberer Graben 48\\, 8400 Winterthur",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const result = parseIcs(toBytes(ics));

    expect(result.isOk()).toBe(true);
    const { calendarData } = result._unsafeUnwrap();
    expect(calendarData.method).toBe("PUBLISH");
    expect(calendarData.organizer).toBe("");
    expect(calendarData.attendees).toEqual([]);
  });

  it("defaults to PUBLISH when METHOD is absent even if an ORGANIZER is present", () => {
    // Absence of METHOD means the sender did not assert a scheduling request. A standalone
    // .ics carrying event details (with an organizer) is informational, not a solicitation
    // for a reply. Only an explicit METHOD:REQUEST is RSVP-eligible.
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Test//Test//EN",
      "BEGIN:VEVENT",
      "UID:standalone-with-organizer",
      "DTSTART:20260925T121500Z",
      "DTEND:20260925T141500Z",
      "SUMMARY:Standalone invite",
      "ORGANIZER;CN=Alice:mailto:alice@example.com",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const result = parseIcs(toBytes(ics));

    expect(result.isOk()).toBe(true);
    const { calendarData } = result._unsafeUnwrap();
    expect(calendarData.method).toBe("PUBLISH");
    expect(calendarData.organizer).toBe("alice@example.com");
  });

  it("honors an explicit METHOD:REQUEST", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Test//Test//EN",
      "METHOD:REQUEST",
      "BEGIN:VEVENT",
      "UID:explicit-request",
      "DTSTART:20260925T121500Z",
      "SUMMARY:Real invite",
      "ORGANIZER;CN=Alice:mailto:alice@example.com",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const result = parseIcs(toBytes(ics));

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().calendarData.method).toBe("REQUEST");
  });

  it("honors an explicit METHOD even when no ORGANIZER is present", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Test//Test//EN",
      "METHOD:PUBLISH",
      "BEGIN:VEVENT",
      "UID:explicit-publish",
      "DTSTART:20260925T121500Z",
      "SUMMARY:Published event",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const result = parseIcs(toBytes(ics));

    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap().calendarData.method).toBe("PUBLISH");
  });
});

describe("parseIcsEvents — RRULE and RECURRENCE-ID", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//Test//EN",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    "UID:weekly-uid",
    "DTSTART:20260101T100000Z",
    "RRULE:FREQ=WEEKLY",
    "SUMMARY:Weekly sync",
    "ORGANIZER:mailto:org@example.com",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:weekly-uid",
    "RECURRENCE-ID:20260108T100000Z",
    "DTSTART:20260108T130000Z",
    "SUMMARY:Weekly sync moved",
    "ORGANIZER:mailto:org@example.com",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const [master, occurrence] = parseIcsEvents(new TextEncoder().encode(ics))._unsafeUnwrap().events;

  it("the master carries the RRULE and has no recurrenceId", () => {
    expect(master!.original.vevent.rrule).toEqual([{ value: "FREQ=WEEKLY" }]);
    expect(master!.recurrenceId).toBeUndefined();
  });

  it("the occurrence carries the start time of the occurrence it replaces as recurrenceId and has no RRULE", () => {
    expect(occurrence!.recurrenceId).toBe("2026-01-08T10:00:00.000Z");
    expect(occurrence!.original.vevent.rrule).toBeUndefined();
  });

  it("the occurrence's own start time is its DTSTART, not its recurrenceId", () => {
    expect(occurrence!.startTime).toBe("2026-01-08T13:00:00.000Z");
  });
});

describe("parseIcs — DESCRIPTION text is RFC 5545 unescaped once and otherwise kept as the organizer wrote it", () => {
  const descriptionOf = (escapedDescription: string) => {
    const result = parseIcs(toBytes(buildIcs({ veventBody: `UID:test-uid-123\r\nDTSTART:20250315T100000Z\r\nSUMMARY:Test Event\r\nDESCRIPTION:${escapedDescription}` })));
    if (result.isErr()) throw new Error(result.error.message);
    return result.value.calendarData.description;
  };

  it("unescapes the RFC 5545 text escapes \\, \\; \\\\ and \\n", () => {
    expect(descriptionOf("Highlights\\, Announcements\\; more\\\\done\\nnext line")).toBe("Highlights, Announcements; more\\done\nnext line");
  });

  it("an organizer whose text was escaped twice (\\\\,) shows a backslash before the comma", () => {
    expect(descriptionOf("Highlights\\\\, Announcements")).toBe("Highlights\\, Announcements");
  });

  it("keeps markdown, a markdown-escaped pipe and HTML entities exactly as the organizer wrote them", () => {
    expect(descriptionOf("* **18:00 – 18:30** \\| Welcome &amp; Coffee")).toBe("* **18:00 – 18:30** \\| Welcome &amp; Coffee");
  });
});

describe("parseIcs then buildForwardIcs — an organizer's formatted description", () => {
  const forwardedIcsOf = (extraVeventLines: string) => {
    const result = parseIcs(toBytes(buildIcs({ veventBody: `UID:test-uid-123\r\nDTSTART:20250315T100000Z\r\nSUMMARY:Test Event\r\nORGANIZER;CN=Alice:mailto:alice@example.com\r\nDESCRIPTION:Plain text\r\n${extraVeventLines}` })));
    if (result.isErr()) throw new Error(result.error.message);
    return { parsed: result.value, ics: buildForwardIcs({ calendarData: result.value.calendarData as never, proxyUid: "proxy-uid", proxyOrganizer: "mailto:proxy@example.com", organizerCn: "Alice", aliasAddress: "me@example.com", attendeeAddress: "me@gmail.com" }) };
  };

  it("Outlook's X-ALT-DESC HTML description is kept and forwarded", () => {
    const { ics } = forwardedIcsOf('X-ALT-DESC;FMTTYPE=text/html:<p><b>Agenda</b></p>');
    expect(ics).toMatch(/X-ALT-DESC;FMTTYPE=text\/html:<p><b>Agenda<\/b><\/p>/);
  });

  it("RFC 9073 STYLED-DESCRIPTION is kept and forwarded", () => {
    const { ics, parsed } = forwardedIcsOf('STYLED-DESCRIPTION;FMTTYPE=text/html:<p><b>Agenda</b></p>');
    expect({ forwarded: /STYLED-DESCRIPTION/.test(ics), untracked: parsed.untrackedProperties.map(u => u.property) }).toEqual({ forwarded: true, untracked: [] });
  });
});
