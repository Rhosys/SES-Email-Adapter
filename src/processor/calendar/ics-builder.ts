import ICAL from "ical.js";
import type { CalendarAttendee, CalendarEventData } from "../../types/calendar.js";

/**
 * Parse an ISO 8601 date-time string into an ICAL.Time in UTC.
 * Handles both "2025-03-15T10:00:00Z" and "2025-03-15T10:00:00" formats.
 */
function isoToIcalTime(iso: string): InstanceType<typeof ICAL.Time> {
  const date = new Date(iso);
  return ICAL.Time.fromJSDate(date, true);
}

/**
 * Construct a forwarding `.ics` with proxy UID, proxy ORGANIZER, and the user's
 * calendarForwardingAddress as the sole ATTENDEE.
 *
 * Construction rules:
 * - UID: proxyUid
 * - ORGANIZER: proxyOrganizer with CN from organizerCn
 * - ATTENDEE: mailto:{attendeeAddress}; for an invite/update, the alias's PARTSTAT and RSVP from
 *   the source invite (RSVP=FALSE when the alias is not listed); for a METHOD:CANCEL listed
 *   without RSVP solicitation
 * - STATUS: forced to CANCELLED for a METHOD:CANCEL; otherwise passed through from source
 * - Preserves: SEQUENCE, DTSTART, DTEND, SUMMARY, LOCATION, DESCRIPTION, METHOD
 * - Strips: all VALARM components (none are added)
 */
export function buildForwardIcs(opts: {
  calendarData: CalendarEventData;
  proxyUid: string;
  proxyOrganizer: string;
  organizerCn: string;
  attendeeAddress: string;
  /** The source invite's ATTENDEE entry for the alias, if listed — passed through to the forward. */
  aliasAttendee?: CalendarAttendee | undefined;
}): string {
  const { calendarData, proxyUid, proxyOrganizer, organizerCn, attendeeAddress, aliasAttendee } = opts;

  // A METHOD:CANCEL forward must unambiguously remove the event from the target calendar.
  // Luma (and others) send CANCEL without a STATUS property and with the attendee still
  // PARTSTAT=ACCEPTED — so we cannot rely on the source. Force STATUS:CANCELLED and drop
  // the RSVP-solicitation framing, otherwise the forward reads as "please respond" for an
  // event that no longer exists.
  const isCancel = calendarData.method === "CANCEL";

  const cal = new ICAL.Component("vcalendar");
  cal.addPropertyWithValue("version", "2.0");
  cal.addPropertyWithValue("prodid", "-//Numaeel//Calendar Proxy//EN");
  cal.addPropertyWithValue("method", calendarData.method);

  const vevent = new ICAL.Component("vevent");

  // UID — proxy UID
  vevent.addPropertyWithValue("uid", proxyUid);

  // SEQUENCE
  vevent.addPropertyWithValue("sequence", calendarData.sequence);

  // DTSTART
  const dtstart = new ICAL.Property("dtstart");
  dtstart.setValue(isoToIcalTime(calendarData.startTime));
  vevent.addProperty(dtstart);

  // DTEND (optional)
  if (calendarData.endTime !== undefined) {
    const dtend = new ICAL.Property("dtend");
    dtend.setValue(isoToIcalTime(calendarData.endTime));
    vevent.addProperty(dtend);
  }

  // SUMMARY
  vevent.addPropertyWithValue("summary", calendarData.title);

  // LOCATION (optional)
  if (calendarData.location !== undefined) {
    vevent.addPropertyWithValue("location", calendarData.location);
  }

  // DESCRIPTION (optional)
  if (calendarData.description !== undefined) {
    vevent.addPropertyWithValue("description", calendarData.description);
  }

  // STATUS — forced to CANCELLED for a cancel (source often omits it); otherwise passed through.
  if (isCancel) {
    vevent.addPropertyWithValue("status", "CANCELLED");
  } else if (calendarData.status !== undefined) {
    vevent.addPropertyWithValue("status", calendarData.status);
  }

  // DTSTAMP (required by RFC 5545)
  const dtstamp = new ICAL.Property("dtstamp");
  dtstamp.setValue(ICAL.Time.fromJSDate(new Date(), true));
  vevent.addProperty(dtstamp);

  // ORGANIZER with CN
  const organizer = new ICAL.Property("organizer");
  organizer.setValue(proxyOrganizer);
  organizer.setParameter("cn", organizerCn);
  vevent.addProperty(organizer);

  // ATTENDEE — the forwarding target stands in for the alias, carrying the alias's own entry from
  // the source invite: its PARTSTAT, and RSVP=TRUE only if the organizer asked the alias to
  // respond. An invite that does not list the alias (a notification) solicits no response, so the
  // calendar shows no RSVP controls. A cancel never solicits an RSVP.
  const attendee = new ICAL.Property("attendee");
  attendee.setValue(`mailto:${attendeeAddress}`);
  if (!isCancel) {
    if (aliasAttendee?.partstat) attendee.setParameter("partstat", aliasAttendee.partstat);
    attendee.setParameter("rsvp", aliasAttendee?.rsvp === true ? "TRUE" : "FALSE");
  }
  vevent.addProperty(attendee);

  cal.addSubcomponent(vevent);

  return cal.toString();
}

/**
 * Construct a METHOD:REPLY `.ics` for sending an RSVP back to the organizer.
 *
 * Construction rules:
 * - METHOD: REPLY
 * - UID: veventUid (original, NOT proxy)
 * - ATTENDEE: mailto:{attendeeAddress} with PARTSTAT matching decision
 * - SEQUENCE: from opts
 * - ORGANIZER: organizerAddress
 */
export function buildReplyIcs(opts: {
  veventUid: string;
  sequence: number;
  attendeeAddress: string;
  decision: "ACCEPTED" | "DECLINED" | "TENTATIVE";
  organizerAddress: string;
}): string {
  const { veventUid, sequence, attendeeAddress, decision, organizerAddress } = opts;

  const cal = new ICAL.Component("vcalendar");
  cal.addPropertyWithValue("version", "2.0");
  cal.addPropertyWithValue("prodid", "-//Numaeel//Calendar Proxy//EN");
  cal.addPropertyWithValue("method", "REPLY");

  const vevent = new ICAL.Component("vevent");

  // UID — original VEVENT UID, not proxy
  vevent.addPropertyWithValue("uid", veventUid);

  // SEQUENCE
  vevent.addPropertyWithValue("sequence", sequence);

  // DTSTAMP (required by RFC 5545)
  const dtstamp = new ICAL.Property("dtstamp");
  dtstamp.setValue(ICAL.Time.fromJSDate(new Date(), true));
  vevent.addProperty(dtstamp);

  // ORGANIZER
  const organizer = new ICAL.Property("organizer");
  organizer.setValue(`mailto:${organizerAddress}`);
  vevent.addProperty(organizer);

  // ATTENDEE with PARTSTAT
  const attendee = new ICAL.Property("attendee");
  attendee.setValue(`mailto:${attendeeAddress}`);
  attendee.setParameter("partstat", decision);
  vevent.addProperty(attendee);

  cal.addSubcomponent(vevent);

  return cal.toString();
}
