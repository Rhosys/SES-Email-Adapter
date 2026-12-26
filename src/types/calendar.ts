import type { AnySignal, Signal } from "./index.js";

// ---------------------------------------------------------------------------
// Calendar signal data interfaces
// ---------------------------------------------------------------------------

/** An iCalendar parameter value as sent; MEMBER, DELEGATED-TO and DELEGATED-FROM may carry several. */
export type IcalParameterValue = string | string[];

export interface CalendarAttendee {
  address: string;
  cn?: string;
  partstat?: string;
  role?: string;
  /** Every other ATTENDEE parameter (RSVP included) as the organizer sent it, so the forward reproduces the line. */
  otherParameters?: Record<string, IcalParameterValue>;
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
  /** Every ORGANIZER parameter other than CN as sent; the forward replaces only the address. */
  organizerParameters?: Record<string, IcalParameterValue>;
  attendees: CalendarAttendee[];
  veventUid: string;
  method: CalendarMeetingMethod;
  sequence: number;
  /** iCalendar DTSTAMP: when the organizer's calendar produced this message. Orders messages that share a SEQUENCE. */
  dtstamp?: string;
  status?: string;
  /** RECURRENCE-ID as UTC ISO; with veventUid it names the meeting (calendarMeetingKey). */
  recurrenceId?: string;
  proxyUid?: string;
  originalVeventUid: string;
  linkedSignalId: string;
  /**
   * Whether the invite asked the receiving alias to respond (it lists the alias as an ATTENDEE with
   * RSVP=TRUE). False means it is informational — no RSVP is offered or relayed to the organizer.
   * Absent on records stored before this field existed; treated as requested (the old behaviour).
   */
  rsvpRequested?: boolean;
  /**
   * The organizer's own iCalendar values, kept so the forward reproduces the meeting exactly: a
   * recurring meeting expanded from UTC instead of its TZID drifts by an hour across daylight saving.
   */
  original: OriginalCalendar;
}

/**
 * An iCalendar date or date-time exactly as sent. The value's format carries its type:
 * "2026-01-01" is a DATE (all-day), "2026-01-01T10:00:00" a local time in `tzid`, "…Z" UTC.
 * An RDATE period is "start/end".
 */
export interface IcalTime {
  value: string;
  tzid?: string;
}

export interface OriginalCalendar {
  vevent: OriginalVevent;
  vcalendar: OriginalVcalendar;
  vtimezones: OriginalVtimezone[];
}

/**
 * One property line as sent: its value and the X- parameters on that line. A property RFC 5545
 * allows more than once (EXDATE, CATEGORIES, …) is an array with one entry per line.
 */
export interface IcalLine<T> {
  value: T;
  xParameters?: Record<string, IcalParameterValue>;
}

/** An X- property no field tracks, kept whole so the forward carries it as sent. */
export interface OriginalXProperty {
  name: string;
  value: string;
  parameters?: Record<string, IcalParameterValue>;
}

export interface OriginalVevent {
  dtstart?: IcalLine<IcalTime>;
  dtend?: IcalLine<IcalTime>;
  duration?: IcalLine<string>;
  recurrenceId?: IcalLine<IcalTime>;
  rrule?: IcalLine<string>[];
  /** One entry per EXDATE line; a line may list several times sharing one TZID. */
  exdate?: IcalLine<IcalTime[]>[];
  rdate?: IcalLine<IcalTime[]>[];
  created?: IcalLine<string>;
  lastModified?: IcalLine<string>;
  transp?: IcalLine<string>;
  class?: IcalLine<string>;
  priority?: IcalLine<number>;
  categories?: IcalLine<string[]>[];
  resources?: IcalLine<string[]>[];
  contact?: IcalLine<string>[];
  comment?: IcalLine<string>[];
  geo?: IcalLine<{ latitude: number; longitude: number }>;
  xGoogleConference?: IcalLine<string>;
  xMicrosoftCdoBusystatus?: IcalLine<string>;
  xMicrosoftCdoIntendedstatus?: IcalLine<string>;
  xMicrosoftCdoImportance?: IcalLine<string>;
  xMicrosoftMsncalendarAlldayevent?: IcalLine<string>;
  xMicrosoftDisallowCounter?: IcalLine<string>;
  /** RFC 9073 rich-text descriptions (e.g. FMTTYPE=text/html); may repeat, one not DERIVED. */
  styledDescription?: IcalLine<StyledDescription>[];
  xAppleStructuredLocation?: IcalLine<AppleStructuredLocation>;
  xAppleTravelAdvisoryBehavior?: IcalLine<string>;
  xAppleTravelDuration?: IcalLine<string>;
  xAppleTravelStart?: IcalLine<string>;
  xProperties?: OriginalXProperty[];
  /**
   * X- parameters of the properties stored in their own `CalendarMeetingData` field (SUMMARY,
   * DTSTAMP, …), keyed by iCalendar property name. Each of those occurs at most once on a VEVENT.
   */
  otherXParameters?: Record<string, Record<string, IcalParameterValue>>;
}

/** X-APPLE-STRUCTURED-LOCATION: a `geo:` URI with the place's address and title as parameters. */
/** A STYLED-DESCRIPTION value with its value type and its parameters (FMTTYPE, DERIVED, …), kept as sent. */
export interface StyledDescription {
  value: string;
  type: string;
  parameters: Record<string, IcalParameterValue>;
}

export interface AppleStructuredLocation {
  value: string;
  xAddress?: string;
  xTitle?: string;
  xAppleRadius?: string;
  xAppleMapkitHandle?: string;
}

export interface OriginalVcalendar {
  xWrTimezone?: IcalLine<string>;
  xWrCalname?: IcalLine<string>;
  xWrCaldesc?: IcalLine<string>;
  xProperties?: OriginalXProperty[];
}

export interface OriginalVtimezone {
  tzid: IcalLine<string>;
  tzurl?: IcalLine<string>;
  lastModified?: IcalLine<string>;
  xLicLocation?: IcalLine<string>;
  xProperties?: OriginalXProperty[];
  standard: OriginalVtimezoneRule[];
  daylight: OriginalVtimezoneRule[];
}

export interface OriginalVtimezoneRule {
  dtstart: IcalLine<string>;
  tzoffsetfrom: IcalLine<string>;
  tzoffsetto: IcalLine<string>;
  rrule?: IcalLine<string>[];
  rdate?: IcalLine<string[]>[];
  tzname?: IcalLine<string>[];
  comment?: IcalLine<string>[];
  xProperties?: OriginalXProperty[];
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


export function isDomainMisconfigurationSignal(signal: AnySignal): signal is Signal<DomainMisconfigurationData> {
  return signal.type === "domain_misconfiguration";
}
