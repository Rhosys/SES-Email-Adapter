import { describe, it, expect } from "vitest";
import ICAL from "ical.js";
import { parseIcsEvents } from "../../../src/processor/calendar/ics-parser.js";
import { buildForwardIcs } from "../../../src/processor/calendar/ics-builder.js";

const ALIAS = "alias@acme.example";
const FORWARDING_ADDRESS = "user@gmail.com";

function parse(method: string, lines: string[]) {
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//Test//EN", `METHOD:${method}`,
    "BEGIN:VEVENT", "UID:uid-1", "DTSTAMP:20260101T000000Z", "DTSTART:20260105T090000Z", "SUMMARY:Sync",
    ...lines,
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  return parseIcsEvents(new TextEncoder().encode(ics), { aliasAddress: ALIAS })._unsafeUnwrap().events[0]!;
}

function forwardedVevent(method: "REQUEST" | "CANCEL", lines: string[]) {
  const event = parse(method, lines);
  const ics = buildForwardIcs({
    calendarData: { ...event, method },
    proxyUid: "proxy@platform.email.rhosys.cloud",
    proxyOrganizer: "mailto:alias@acc-1.platform.email.rhosys.cloud",
    organizerCn: event.organizerCn ?? event.organizer,
    aliasAddress: ALIAS,
    attendeeAddress: FORWARDING_ADDRESS,
  });
  return new ICAL.Component(ICAL.parse(ics)).getFirstSubcomponent("vevent")!;
}

const attendeeLines = (count: number) => Array.from({ length: count }, (_, i) => `ATTENDEE;CN=Guest ${i}:mailto:guest${i}@example.com`);

describe("parse — the attendee list the user sees", () => {
  it("keeps every attendee when there are 20 or fewer", () => {
    const event = parse("REQUEST", ["ORGANIZER:mailto:org@example.com", `ATTENDEE:mailto:${ALIAS}`, ...attendeeLines(19)]);
    expect(event.attendees).toHaveLength(20);
  });

  it("keeps only the user's line when there are more than 20", () => {
    const event = parse("REQUEST", ["ORGANIZER:mailto:org@example.com", `ATTENDEE;CN=Alias;PARTSTAT=ACCEPTED:mailto:${ALIAS}`, ...attendeeLines(20)]);
    expect(event.attendees).toEqual([{ address: ALIAS, cn: "Alias", partstat: "ACCEPTED" }]);
  });

  it("adds the user with no PARTSTAT or RSVP when the organizer did not list them", () => {
    const event = parse("REQUEST", ["ORGANIZER:mailto:org@example.com", "ATTENDEE:mailto:bob@example.com"]);
    expect(event.attendees).toEqual([{ address: "bob@example.com" }, { address: ALIAS }]);
  });

  it("finds the user's line among thousands of attendees, wherever it is", () => {
    const event = parse("REQUEST", ["ORGANIZER:mailto:org@example.com", ...attendeeLines(2500), `ATTENDEE;CN=Alias;PARTSTAT=TENTATIVE:mailto:${ALIAS}`, ...attendeeLines(2500)]);
    expect(event.attendees).toEqual([{ address: ALIAS, cn: "Alias", partstat: "TENTATIVE" }]);
  });

  it("adds the user without an RSVP request on a CANCEL", () => {
    const event = parse("CANCEL", ["ORGANIZER:mailto:org@example.com"]);
    expect(event.attendees).toEqual([{ address: ALIAS }]);
  });

  it("removes RSVP=TRUE from the user's line on a CANCEL and keeps their PARTSTAT", () => {
    const event = parse("CANCEL", ["ORGANIZER:mailto:org@example.com", `ATTENDEE;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:${ALIAS}`]);
    expect(event.attendees).toEqual([{ address: ALIAS, partstat: "ACCEPTED" }]);
  });

  it("matches the user's line case-insensitively", () => {
    const event = parse("REQUEST", ["ORGANIZER:mailto:org@example.com", "ATTENDEE:mailto:Alias@ACME.example"]);
    expect(event.attendees).toEqual([{ address: "Alias@ACME.example" }]);
  });

  it("keeps every ATTENDEE and ORGANIZER parameter as sent", () => {
    const event = parse("REQUEST", [
      'ORGANIZER;CN=Alice;SENT-BY="mailto:assistant@example.com":mailto:org@example.com',
      `ATTENDEE;CN=Alias;ROLE=REQ-PARTICIPANT;CUTYPE=INDIVIDUAL;RSVP=TRUE;X-NUM-GUESTS=0:mailto:${ALIAS}`,
    ]);
    expect(event.organizerParameters).toEqual({ "sent-by": "mailto:assistant@example.com" });
    expect(event.attendees[0]!.otherParameters).toEqual({ cutype: "INDIVIDUAL", rsvp: "TRUE", "x-num-guests": "0" });
  });
});

describe("forward — only the organizer's and the user's addresses change", () => {
  it("ORGANIZER keeps its parameters and points at the proxy address", () => {
    const vevent = forwardedVevent("REQUEST", ['ORGANIZER;CN=Alice;SENT-BY="mailto:assistant@example.com":mailto:org@example.com']);
    expect(vevent.getFirstProperty("organizer")!.toJSON()).toEqual(["organizer", { "sent-by": "mailto:assistant@example.com", cn: "Alice" }, "cal-address", "mailto:alias@acc-1.platform.email.rhosys.cloud"]);
  });

  it("the user's line keeps its parameters and carries the forwarding address; other attendees are unchanged", () => {
    const vevent = forwardedVevent("REQUEST", [
      "ORGANIZER:mailto:org@example.com",
      `ATTENDEE;CN=Alias;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;X-NUM-GUESTS=0:mailto:${ALIAS}`,
      "ATTENDEE;CN=Bob;PARTSTAT=ACCEPTED;X-NUM-GUESTS=2:mailto:bob@example.com",
    ]);
    expect(vevent.getAllProperties("attendee").map(p => p.toJSON())).toEqual([
      ["attendee", { rsvp: "TRUE", "x-num-guests": "0", cn: "Alias", partstat: "NEEDS-ACTION" }, "cal-address", `mailto:${FORWARDING_ADDRESS}`],
      ["attendee", { "x-num-guests": "2", cn: "Bob", partstat: "ACCEPTED" }, "cal-address", "mailto:bob@example.com"],
    ]);
  });

  it("a CANCEL never asks the user for an RSVP", () => {
    const vevent = forwardedVevent("CANCEL", ["ORGANIZER:mailto:org@example.com", `ATTENDEE;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:${ALIAS}`]);
    expect(vevent.getFirstProperty("attendee")!.toJSON()).toEqual(["attendee", { partstat: "ACCEPTED" }, "cal-address", `mailto:${FORWARDING_ADDRESS}`]);
  });
});
