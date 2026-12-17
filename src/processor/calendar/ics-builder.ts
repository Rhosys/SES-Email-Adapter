import ICAL from "ical.js";
import type { CalendarMeetingData, IcalTime } from "../../types/calendar.js";
import { BUILD_VERSION, PRODUCT_NAME } from "../../constants.js";
import { applyXParameters, buildVtimezone, writeOriginalVcalendar, writeOriginalVevent, writeXProperties } from "./ics-original-values.js";
import { attendeesForUser } from "./calendar-attendees.js";

/**
 * Parse an ISO 8601 date-time string into an ICAL.Time in UTC.
 * Handles both "2025-03-15T10:00:00Z" and "2025-03-15T10:00:00" formats.
 */
function isoToIcalTime(iso: string): InstanceType<typeof ICAL.Time> {
  const date = new Date(iso);
  return ICAL.Time.fromJSDate(date, true);
}

/**
 * Rewrite the organizer's invite for the user's calendar. It is a redirect, not a mask: everything
 * is forwarded as the organizer sent it except the UID and the ORGANIZER address (so every reply
 * comes back to us) and the user's ATTENDEE address (`aliasAddress` → `attendeeAddress`).
 *
 * - STATUS: forced to CANCELLED for a METHOD:CANCEL; otherwise passed through from source
 * - Attendees: `attendeesForUser`, the same list the card shows
 * - Strips: all VALARM components (none are added)
 */
export function buildForwardIcs(opts: {
  calendarData: CalendarMeetingData;
  proxyUid: string;
  proxyOrganizer: string;
  organizerCn: string;
  aliasAddress: string;
  attendeeAddress: string;
}): string {
  const { calendarData, proxyUid, proxyOrganizer, organizerCn, aliasAddress, attendeeAddress } = opts;

  // A METHOD:CANCEL forward must unambiguously remove the event from the target calendar.
  // Luma (and others) send CANCEL without a STATUS property, so we cannot rely on the source.
  const isCancel = calendarData.method === "CANCEL";

  const cal = new ICAL.Component("vcalendar");
  cal.addPropertyWithValue("version", "2.0");
  cal.addPropertyWithValue("prodid", `-//${PRODUCT_NAME}//Calendar Proxy ${BUILD_VERSION.releaseDate}//EN`);
  cal.addPropertyWithValue("method", calendarData.method);
  writeOriginalVcalendar(cal, calendarData.original.vcalendar);
  writeXProperties(cal, calendarData.original.vcalendarXProperties);
  applyXParameters(cal, calendarData.original.vcalendarXParameters);
  for (const timezone of calendarData.original.vtimezones) cal.addSubcomponent(buildVtimezone(timezone));

  const vevent = new ICAL.Component("vevent");

  // UID — proxy UID
  vevent.addPropertyWithValue("uid", proxyUid);

  // SEQUENCE
  vevent.addPropertyWithValue("sequence", calendarData.sequence);

  const original = calendarData.original.vevent;
  // A CANCEL may omit DTSTART (RFC 5546 allows it once METHOD is set); the UTC times still name the meeting.
  if (original.dtstart === undefined) {
    const dtstart = new ICAL.Property("dtstart");
    dtstart.setValue(isoToIcalTime(calendarData.startTime));
    vevent.addProperty(dtstart);
  }
  if (original.dtend === undefined && original.duration === undefined && calendarData.endTime !== undefined) {
    const dtend = new ICAL.Property("dtend");
    dtend.setValue(isoToIcalTime(calendarData.endTime));
    vevent.addProperty(dtend);
  }
  writeOriginalVevent(vevent, original);

  // URL — the sanitized value, never the organizer's raw one.
  if (calendarData.url) vevent.addPropertyWithValue("url", calendarData.url);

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

  // ORGANIZER as sent with only the address replaced: the user's calendar replies to the proxy, never the organizer.
  vevent.addProperty(new ICAL.Property(["organizer", { ...calendarData.organizerParameters, cn: organizerCn }, "cal-address", proxyOrganizer] as never));

  // ATTENDEE lines as sent; the user's line carries the forwarding address so their calendar shows the accept/decline controls.
  for (const attendee of attendeesForUser(calendarData.attendees, aliasAddress, calendarData.method)) {
    const isUser = attendee.address.toLowerCase() === aliasAddress.toLowerCase();
    const parameters = {
      ...attendee.otherParameters,
      ...(attendee.cn !== undefined ? { cn: attendee.cn } : {}),
      ...(attendee.partstat !== undefined ? { partstat: attendee.partstat } : {}),
      ...(attendee.role !== undefined ? { role: attendee.role } : {}),
    };
    vevent.addProperty(new ICAL.Property(["attendee", parameters, "cal-address", `mailto:${isUser ? attendeeAddress : attendee.address}`] as never));
  }

  writeXProperties(vevent, calendarData.original.veventXProperties);
  applyXParameters(vevent, calendarData.original.veventXParameters);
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
  recurrenceId?: IcalTime;
  sequence: number;
  attendeeAddress: string;
  decision: "ACCEPTED" | "DECLINED" | "TENTATIVE";
  organizerAddress: string;
}): string {
  const { veventUid, recurrenceId, sequence, attendeeAddress, decision, organizerAddress } = opts;

  const cal = new ICAL.Component("vcalendar");
  cal.addPropertyWithValue("version", "2.0");
  cal.addPropertyWithValue("prodid", `-//${PRODUCT_NAME}//Calendar Proxy ${BUILD_VERSION.releaseDate}//EN`);
  cal.addPropertyWithValue("method", "REPLY");

  const vevent = new ICAL.Component("vevent");

  // UID — original VEVENT UID, not proxy
  vevent.addPropertyWithValue("uid", veventUid);

  if (recurrenceId !== undefined) writeOriginalVevent(vevent, { recurrenceId });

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
