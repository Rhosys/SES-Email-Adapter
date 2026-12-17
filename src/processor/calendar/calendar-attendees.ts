import type { CalendarAttendee, CalendarMeetingMethod } from "../../types/calendar.js";

/** Above this many attendees only the user's own line is kept; a long guest list is noise on the card and in the user's calendar. */
export const MAX_LISTED_ATTENDEES = 20;

/**
 * The attendee list the user sees, on our card and in the invite forwarded to their calendar, so the
 * two always match. The user is the alias the invite arrived at: always listed, added when the
 * organizer did not list it (a mailing list or BCC), and never asked to RSVP to a CANCEL.
 */
export function attendeesForUser(attendees: CalendarAttendee[], aliasAddress: string, method: CalendarMeetingMethod): CalendarAttendee[] {
  const isUser = (attendee: CalendarAttendee) => attendee.address.toLowerCase() === aliasAddress.toLowerCase();
  const listed = attendees.length > MAX_LISTED_ATTENDEES ? attendees.filter(isUser) : attendees;
  const withUser = listed.some(isUser) ? listed : [...listed, addedUserAttendee(aliasAddress, method)];
  return method === "CANCEL" ? withUser.map(attendee => (isUser(attendee) ? withoutRsvp(attendee) : attendee)) : withUser;
}

function addedUserAttendee(aliasAddress: string, method: CalendarMeetingMethod): CalendarAttendee {
  if (method === "CANCEL") return { address: aliasAddress };
  return { address: aliasAddress, partstat: "NEEDS-ACTION", otherParameters: { rsvp: "TRUE" } };
}

function withoutRsvp(attendee: CalendarAttendee): CalendarAttendee {
  if (attendee.otherParameters?.["rsvp"] === undefined) return attendee;
  const otherParameters = Object.fromEntries(Object.entries(attendee.otherParameters).filter(([name]) => name !== "rsvp"));
  const result: CalendarAttendee = { ...attendee, otherParameters };
  if (Object.keys(otherParameters).length === 0) delete result.otherParameters;
  return result;
}
