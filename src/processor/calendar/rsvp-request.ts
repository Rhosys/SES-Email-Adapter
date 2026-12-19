import type { CalendarAttendee, CalendarMeetingData } from "../../types/calendar.js";

/** The invite's own ATTENDEE entry for the alias it was sent to, if the organizer listed it. */
export function findAliasAttendee(calendarData: Pick<CalendarMeetingData, "attendees">, aliasAddress: string): CalendarAttendee | undefined {
  const alias = aliasAddress.trim().toLowerCase();
  return calendarData.attendees.find((a) => a.address.trim().toLowerCase() === alias);
}

/**
 * Whether the organizer asked this alias to respond: the invite lists the alias as an ATTENDEE
 * with RSVP=TRUE (RFC 5545 §3.2.17 — RSVP defaults to FALSE). Organizers that merely notify
 * (e.g. a "see you at" confirmation with no ATTENDEE, from a no-reply organizer address) do not
 * solicit a reply, and relaying one would bounce.
 */
export function isRsvpRequested(calendarData: Pick<CalendarMeetingData, "attendees">, aliasAddress: string): boolean {
  const rsvp = findAliasAttendee(calendarData, aliasAddress)?.otherParameters?.["rsvp"];
  const value = Array.isArray(rsvp) ? rsvp[0] : rsvp;
  return value?.toUpperCase() === "TRUE";
}
