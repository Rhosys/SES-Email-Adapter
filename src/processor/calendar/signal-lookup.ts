import { deriveIdFromParts } from "../../utils/id.js";
import type { CalendarMeetingData } from "../../types/calendar.js";

/**
 * The signalLookupId shared by every calendar event signal of one meeting: the DynamoDB partition
 * that holds the meeting's messages. The email's sender is part of the key so another sender
 * reusing a UID cannot write into (or cancel) someone else's meeting; RECURRENCE-ID is part of it
 * because an occurrence exception is its own meeting, with its own RSVP and reminders.
 */
export function buildCalendarSignalLookupId(event: { from: string; organizer: string; veventUid: string; recurrenceId?: string }): string {
  return deriveIdFromParts("sgn-", [event.from.toLowerCase(), event.organizer, event.veventUid, event.recurrenceId ?? ""]);
}

/**
 * The DynamoDB sort key of a calendar event signal within its meeting's partition: one item per
 * (SEQUENCE, METHOD), so a CANCEL never overwrites the REQUEST it cancels. The trailing `~` (0x7E)
 * sorts the item after `…#RSVP` (`R` 0x52), the RSVP answering it.
 */
export function calendarEventSortKey(data: Pick<CalendarMeetingData, "sequence" | "method">): string {
  return `${String(data.sequence).padStart(6, "0")}#${data.method}#~`;
}

/**
 * The DynamoDB sort key of the RSVP to the REQUEST at this SEQUENCE. Only a REQUEST asks for an
 * RSVP, so the method slot is always REQUEST; `RSVP` sorts before that REQUEST's `~`.
 */
export function rsvpSortKey(data: { sequence: number }): string {
  return `${String(data.sequence).padStart(6, "0")}#REQUEST#RSVP`;
}
