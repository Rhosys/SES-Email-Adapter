import { describe, it, expect } from "vitest";
import { CalendarExtractor } from "../../../src/processor/calendar/calendar-event-extraction.js";
import { createMockLogger } from "../../helpers/mock-logger.js";
import type { Attachment } from "../../../src/types/index.js";

const ATTACHMENT: Attachment = { filename: "invite.ics", mimeType: "text/calendar", sizeBytes: 512, s3Key: "attachments/invite.ics" };

function icsWith(veventLines: string[]): Uint8Array {
  return new TextEncoder().encode([
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//Test//EN", "METHOD:REQUEST",
    "BEGIN:VEVENT", "UID:uid-1", "DTSTAMP:20260101T000000Z", "DTSTART:20260105T090000Z", "SUMMARY:Sync", "ORGANIZER:mailto:org@example.com",
    ...veventLines,
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n"));
}

describe("CalendarExtractor — untracked iCalendar properties", () => {
  it("logs WARN with levelThreshold 20 for each untracked standard property", async () => {
    const logger = createMockLogger();
    const extractor = new CalendarExtractor({ getContent: () => Promise.resolve(icsWith(["COLOR:red", "IMAGE;VALUE=URI:https://example.com/a.png"])) }, logger);

    await extractor.extract([ATTACHMENT], "alias@acme.example");

    const warnings = logger.calls.filter(c => c.method === "warn" && c.context?.["code"] === "ics_parser.untracked_property");
    expect(warnings.map(w => (w.context!["untracked"] as { property: string }).property)).toEqual(["COLOR", "IMAGE"]);
    expect(warnings.every(w => w.context!["levelThreshold"] === 20)).toBe(true);
    expect(warnings[0]!.context!["attachment"]).toEqual(ATTACHMENT);
  });

  it("logs no WARN for tracked properties or any X- property or parameter", async () => {
    const logger = createMockLogger();
    const extractor = new CalendarExtractor({ getContent: () => Promise.resolve(icsWith(["X-GOOGLE-CONFERENCE:https://meet.google.com/x", "X-FOO;X-BAR=1:baz"])) }, logger);

    await extractor.extract([ATTACHMENT], "alias@acme.example");

    expect(logger.calls.filter(c => c.method === "warn")).toEqual([]);
  });
});
