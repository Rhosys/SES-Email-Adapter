import type { AnySignal, Signal } from "./index.js";

// ---------------------------------------------------------------------------
// Calendar signal data interfaces
// ---------------------------------------------------------------------------

export interface CalendarAttendee {
  address: string;
  cn?: string;
  partstat?: string;
  role?: string;
}

/** The iCalendar METHODs stored as calendar event signals; every other METHOD is dropped. */
export const CALENDAR_MEETING_METHODS = ["REQUEST", "CANCEL", "PUBLISH"] as const;
export type CalendarMeetingMethod = (typeof CALENDAR_MEETING_METHODS)[number];

export function isCalendarMeetingMethod(method: string): method is CalendarMeetingMethod {
  return (CALENDAR_MEETING_METHODS as readonly string[]).includes(method);
}

export interface CalendarMeetingData {
  title: string;
  description?: string;
  startTime: string;
  endTime?: string;
  location?: string;
  url?: string;
  organizer: string;
  organizerCn?: string;
  attendees: CalendarAttendee[];
  veventUid: string;
  method: CalendarMeetingMethod;
  sequence: number;
  /** iCalendar DTSTAMP: when the organizer's calendar produced this message. Orders messages that share a SEQUENCE. */
  dtstamp?: string;
  status?: string;
  transparency?: string;
  created?: string;
  lastModified?: string;
  recurrenceRule?: string;
  recurrenceId?: string;
  xProperties?: Record<string, string>;
  proxyUid?: string;
  originalVeventUid: string;
  linkedSignalId: string;
}

/**
 * The account's RSVP to one REQUEST of a meeting, stored as its own calendar event signal next to
 * the REQUEST it answers (sort key `{sequence}#REQUEST#RSVP`). A REQUEST with a new SEQUENCE has no
 * RSVP until the user answers it again.
 */
export interface CalendarRsvpData {
  method: "RSVP";
  veventUid: string;
  recurrenceId?: string;
  /** SEQUENCE of the REQUEST this RSVP answers. */
  sequence: number;
  rsvpResponse: CalendarRsvpResponse;
  /**
   * SES messageId of the RSVP reply relayed to the organizer. A bounce of that reply comes back as
   * an inbound DSN whose In-Reply-To is this id (as an amazonses.com Message-ID); the item's gsi3pk
   * is keyed on that value so the DSN resolves here instead of being treated as untrusted mail.
   */
  sesMessageId?: string;
}

export type CalendarEventData = CalendarMeetingData | CalendarRsvpData;

/** One VEVENT as read from an .ics, before its METHOD is checked: any METHOD, including REPLY. */
export type ParsedCalendarEvent = Omit<CalendarMeetingData, "method"> & { method: string };

export interface CalendarRsvpResponse {
  decision: "accepted" | "declined" | "tentative";
  respondedAt: string;
}

export interface CalendarInviteInvalidData {
  reason: string;
  linkedSignalId: string;
}

export interface DomainMisconfigurationData {
  reason: string;
  linkedSignalId: string;
  aliasAddress: string;
  domain: string;
}

// ---------------------------------------------------------------------------
// Calendar signal type guards
// ---------------------------------------------------------------------------

export function isCalendarEventSignal(signal: AnySignal): signal is Signal<CalendarEventData> {
  return signal.type === "calendar_event";
}

/** A calendar event signal that is a meeting message (REQUEST, CANCEL or PUBLISH), not an RSVP. */
export function isCalendarMeetingSignal(signal: AnySignal): signal is Signal<CalendarMeetingData> {
  return isCalendarEventSignal(signal) && signal.data.method !== "RSVP";
}

export function isCalendarRsvpSignal(signal: AnySignal): signal is Signal<CalendarRsvpData> {
  return isCalendarEventSignal(signal) && signal.data.method === "RSVP";
}

export function isCalendarInviteInvalidSignal(signal: AnySignal): signal is Signal<CalendarInviteInvalidData> {
  return signal.type === "calendar_invite_invalid";
}

export function isDomainMisconfigurationSignal(signal: AnySignal): signal is Signal<DomainMisconfigurationData> {
  return signal.type === "domain_misconfiguration";
}
