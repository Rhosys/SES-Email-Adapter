import { describe, it, expect } from "vitest";
import { findAliasAttendee, isRsvpRequested } from "../../../src/processor/calendar/rsvp-request.js";
import { parseIcs } from "../../../src/processor/calendar/ics-parser.js";

const ics = (attendeeLines: string[]) => new TextEncoder().encode([
  "BEGIN:VCALENDAR", "VERSION:2.0", "METHOD:REQUEST", "BEGIN:VEVENT",
  "UID:uid-1", "DTSTAMP:20261211T171126Z", "DTSTART:20270119T173000Z", "DTEND:20270119T203000Z",
  "SUMMARY:Rust and Robotics", "ORGANIZER;CN=\"Meetup Reminder\":mailto:info@meetup.com",
  ...attendeeLines,
  "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n"));

function parse(attendeeLines: string[]) {
  const result = parseIcs(ics(attendeeLines));
  if (result.isErr()) throw new Error(JSON.stringify(result.error));
  return result.value.calendarData;
}

describe("isRsvpRequested", () => {
  it("is false for a notification that lists no attendees (Meetup 'See you at')", () => {
    expect(isRsvpRequested(parse([]), "meetup@warrenparad.net")).toBe(false);
  });

  it("is true when the alias is listed with RSVP=TRUE (case-insensitive address)", () => {
    const data = parse(["ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:Meetup@WarrenParad.net"]);
    expect(isRsvpRequested(data, "meetup@warrenparad.net")).toBe(true);
    expect(findAliasAttendee(data, "meetup@warrenparad.net")).toMatchObject({ partstat: "NEEDS-ACTION", otherParameters: { rsvp: "TRUE" } });
  });

  it("is false when the alias is listed without RSVP (RFC 5545 default FALSE)", () => {
    expect(isRsvpRequested(parse(["ATTENDEE;PARTSTAT=ACCEPTED:mailto:meetup@warrenparad.net"]), "meetup@warrenparad.net")).toBe(false);
  });

  it("is false when only other attendees are asked to respond", () => {
    expect(isRsvpRequested(parse(["ATTENDEE;RSVP=TRUE:mailto:someone@else.com"]), "meetup@warrenparad.net")).toBe(false);
  });
});
