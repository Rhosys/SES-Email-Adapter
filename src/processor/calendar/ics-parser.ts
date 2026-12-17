import ICAL from "ical.js";
import { ok, err } from "neverthrow";
import type { Result } from "neverthrow";

import type { Attachment } from "../../types/index.js";
import type { CalendarMeetingData, CalendarAttendee, ParsedCalendarEvent } from "../../types/calendar.js";
import { isCalendarMeetingMethod } from "../../types/calendar.js";
import { calendarMeetingKey } from "./signal-lookup.js";
import { readOriginalCalendarParts, readOriginalVevent } from "./ics-original-values.js";
import type { UntrackedIcalProperty } from "./ics-original-values.js";
import type { CalendarMeetingMethod, IcalParameterValue, OriginalCalendar } from "../../types/calendar.js";
import { attendeesForUser } from "./calendar-attendees.js";
import type { Logger } from "../../logger.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface IcsParseResult {
  calendarData: ParsedCalendarEvent;
  rawIcsContent: string;
  untrackedProperties: UntrackedIcalProperty[];
}

export interface IcsEventsParseResult {
  events: ParsedCalendarEvent[];
  rawIcsContent: string;
  untrackedProperties: UntrackedIcalProperty[];
}

/** Why the parser refused an .ics. Every one is an expected outcome of hostile or broken input. */
export type IcsParseErrorType = "file_too_large" | "malformed_ical" | "no_vevent" | "excessive_nesting" | "vtimezone_bomb" | "parse_timeout" | "parsed_data_too_large";

export interface IcsParseError {
  kind: "ics_parse_error";
  type: IcsParseErrorType;
  message: string;
}

const icsParseError = (type: IcsParseErrorType, message: string): IcsParseError => ({ kind: "ics_parse_error", type, message });

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_FILE_SIZE = 1_048_576; // 1 MB
const MAX_VTIMEZONE_COMPONENTS = 100;
const MAX_ATTENDEES = 100;
const MAX_NESTING_DEPTH = 5;
const PARSE_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_SIZE = 102_400; // 100 KB

// ---------------------------------------------------------------------------
// URL sanitization
// ---------------------------------------------------------------------------

const ALLOWED_SCHEMES = new Set(["https:", "http:", "mailto:"]);
const BASIC_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Private IPv4 ranges: 10.x.x.x, 172.16-31.x.x, 192.168.x.x, 127.x.x.x
const PRIVATE_IP_PATTERNS = [
  /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/,
  /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/,
  /^192\.168\.\d{1,3}\.\d{1,3}$/,
  /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/,
];

/**
 * Validates and sanitizes a URL extracted from iCal data.
 * Returns the URL if valid, empty string if disallowed.
 */
export function sanitizeUrl(raw: string): string {
  if (!raw) return "";

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return "";
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) return "";

  if (parsed.protocol === "mailto:") {
    // Extract email from mailto: URI (pathname contains the address)
    const email = parsed.pathname;
    if (!BASIC_EMAIL_REGEX.test(email)) return "";
    return raw;
  }

  // http/https: validate hostname
  const hostname = parsed.hostname;

  // Reject IP literals (IPv6 brackets or IPv4 dotted notation)
  if (hostname.startsWith("[")) return "";
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
    // It's an IPv4 address — check if private or localhost
    if (PRIVATE_IP_PATTERNS.some(p => p.test(hostname))) return "";
    // Even public IPs are rejected (spec says "no IP address literals")
    return "";
  }

  // Reject localhost
  if (hostname === "localhost" || hostname === "localhost.localdomain") return "";

  return raw;
}

// ---------------------------------------------------------------------------
// Nesting depth check
// ---------------------------------------------------------------------------

function checkNestingDepth(jCal: unknown[], depth: number): boolean {
  if (depth > MAX_NESTING_DEPTH) return false;
  // jCal format: [name, properties[], subcomponents[]]
  const subcomponents = jCal[2];
  if (Array.isArray(subcomponents)) {
    for (const sub of subcomponents) {
      if (Array.isArray(sub) && !checkNestingDepth(sub as unknown[], depth + 1)) {
        return false;
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Time conversion helper
// ---------------------------------------------------------------------------

function icalTimeToIso(time: unknown): string | undefined {
  if (!time) return undefined;
  if (typeof time === "string") return time;
  // ICAL.Time objects have toJSDate()
  if (typeof (time as { toJSDate?: () => Date }).toJSDate === "function") {
    return (time as { toJSDate: () => Date }).toJSDate().toISOString();
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// parseIcs / parseIcsEvents
// ---------------------------------------------------------------------------

interface ParsedVCalendar {
  vcalendar: InstanceType<typeof ICAL.Component>;
  method: string | null;
  rawIcsContent: string;
  startTime: number;
}

/**
 * Shared jCal parse + validation: size limit, malformed-structure/nesting-depth
 * checks, VTIMEZONE bomb check, and VALARM stripping. Used by both the
 * single-event and all-events entry points below.
 */
function parseVCalendar(icsBytes: Uint8Array): Result<ParsedVCalendar, IcsParseError> {
  // --- Size limit ---
  if (icsBytes.byteLength > MAX_FILE_SIZE) {
    return err(icsParseError("file_too_large", "File exceeds 1 MB size limit"));
  }

  const rawIcsContent = new TextDecoder().decode(icsBytes);

  // --- Parse with timeout ---
  let jCalData: unknown;
  const startTime = Date.now();
  try {
    jCalData = ICAL.parse(rawIcsContent);
  } catch (e) {
    const message = e instanceof Error ? e.message : "unknown parse error";
    return err(icsParseError("malformed_ical", `Malformed iCal structure: ${message}`));
  }

  if (Date.now() - startTime > PARSE_TIMEOUT_MS) {
    return err(icsParseError("parse_timeout", "Parse timeout exceeded 5 seconds"));
  }

  // --- Nesting depth check ---
  if (!Array.isArray(jCalData) || jCalData.length < 3) {
    return err(icsParseError("malformed_ical", "Malformed iCal structure: invalid jCal data"));
  }
  if (!checkNestingDepth(jCalData as unknown[], 1)) {
    return err(icsParseError("excessive_nesting", "Excessive nesting depth"));
  }

  const vcalendar = new ICAL.Component(jCalData as unknown[]);

  // --- VTIMEZONE bomb check ---
  const vtimezones = vcalendar.getAllSubcomponents("vtimezone");
  if (vtimezones.length > MAX_VTIMEZONE_COMPONENTS) {
    return err(icsParseError("vtimezone_bomb", "Suspected VTIMEZONE bomb"));
  }

  // --- Strip all VALARM components ---
  const vevents = vcalendar.getAllSubcomponents("vevent");
  for (const vevent of vevents) {
    vevent.removeAllSubcomponents("valarm");
  }

  // --- Extract METHOD from VCALENDAR level ---
  // METHOD is not required by RFC 5545, but iTIP (RFC 5546) routing needs one. Absence of
  // METHOD means the sender did not assert a scheduling request, so the fallback is the
  // informational PUBLISH — NOT REQUEST. Only an explicit METHOD:REQUEST is treated as a
  // solicitation for a reply. A bare .ics attachment (a reservation confirmation, a "here
  // are the details" event) carries no METHOD; defaulting it to REQUEST wrongly makes it
  // RSVP-eligible and produces a reply with an empty To. RSVP eligibility is decided later
  // (calendar-collapse: rsvpable = method === "REQUEST" && organizer present), never here.
  const method = vcalendar.getFirstPropertyValue("method") as string | null;

  return ok({ vcalendar, method, rawIcsContent, startTime });
}

/**
 * Extracts structured CalendarEventData from a single VEVENT component.
 * Pure function — no I/O.
 */
function parametersExcept(property: InstanceType<typeof ICAL.Property>, excluded: string[]): Record<string, IcalParameterValue> | undefined {
  const parameters = (property.toJSON() as [string, Record<string, IcalParameterValue>])[1];
  const kept = Object.fromEntries(Object.entries(parameters).filter(([name]) => !excluded.includes(name)));
  return Object.keys(kept).length > 0 ? kept : undefined;
}

function buildEventData(vevent: InstanceType<typeof ICAL.Component>, method: string | null, original: OriginalCalendar, aliasAddress?: string): ParsedCalendarEvent {
  const title = (vevent.getFirstPropertyValue("summary") as string | null) ?? "";
  const description = vevent.getFirstPropertyValue("description") as string | null;
  const location = vevent.getFirstPropertyValue("location") as string | null;
  const urlRaw = vevent.getFirstPropertyValue("url") as string | null;
  const uid = (vevent.getFirstPropertyValue("uid") as string | null) ?? "";
  const status = vevent.getFirstPropertyValue("status") as string | null;
  const sequenceRaw = vevent.getFirstPropertyValue("sequence");
  const sequence = typeof sequenceRaw === "number" ? sequenceRaw : 0;

  // Time fields
  const dtstart = vevent.getFirstPropertyValue("dtstart");
  const dtend = vevent.getFirstPropertyValue("dtend");
  const dtstamp = vevent.getFirstPropertyValue("dtstamp");
  const recurrenceId = vevent.getFirstPropertyValue("recurrence-id");

  // --- ORGANIZER ---
  const organizerProp = vevent.getFirstProperty("organizer");
  let organizer = "";
  let organizerCn: string | undefined;
  if (organizerProp) {
    const orgValue = organizerProp.getFirstValue() as string | null;
    if (orgValue) {
      // ORGANIZER value is typically "mailto:email@example.com"
      organizer = orgValue.replace(/^mailto:/i, "");
    }
    const cn = organizerProp.getParameter("cn");
    if (cn) {
      organizerCn = Array.isArray(cn) ? cn[0] : cn;
    }
  }
  const organizerParameters = organizerProp ? parametersExcept(organizerProp, ["cn"]) : undefined;

  // --- ATTENDEES ---
  // With the alias known, attendeesForUser decides the list; without it (an inbound REPLY) the
  // list is capped at MAX_ATTENDEES as a size limit on untrusted input.
  const attendeeProps = vevent.getAllProperties("attendee");
  const readAttendees: CalendarAttendee[] = [];
  for (const prop of aliasAddress !== undefined ? attendeeProps : attendeeProps.slice(0, MAX_ATTENDEES)) {
    const value = prop.getFirstValue() as string | null;
    if (!value) continue;
    const address = value.replace(/^mailto:/i, "");
    const cn = prop.getParameter("cn");
    const partstat = prop.getParameter("partstat");
    const role = prop.getParameter("role");
    const otherParameters = parametersExcept(prop, ["cn", "partstat", "role"]);
    readAttendees.push({
      address,
      ...(cn ? { cn: Array.isArray(cn) ? cn[0] : cn } : {}),
      ...(partstat ? { partstat: Array.isArray(partstat) ? partstat[0] : partstat } : {}),
      ...(role ? { role: Array.isArray(role) ? role[0] : role } : {}),
      ...(otherParameters !== undefined ? { otherParameters } : {}),
    });
  }
  const eventMethod = method ?? "PUBLISH";
  const attendees = aliasAddress !== undefined && isCalendarMeetingMethod(eventMethod.toUpperCase())
    ? attendeesForUser(readAttendees, aliasAddress, eventMethod.toUpperCase() as CalendarMeetingMethod)
    : readAttendees;

  // --- URL sanitization ---
  const sanitizedUrl = urlRaw ? sanitizeUrl(urlRaw) : undefined;

  // --- Build CalendarEventData ---
  const startTimeIso = icalTimeToIso(dtstart);
  const dtendIso = dtend ? icalTimeToIso(dtend) : undefined;
  // Guard against malformed source data (e.g. a stale DTEND from a cloned recurring
  // event template): an end before the start isn't a usable range, so drop it rather
  // than surface a nonsensical date span.
  const endTimeIso = dtendIso && startTimeIso && dtendIso < startTimeIso ? undefined : dtendIso;
  const dtstampIso = dtstamp ? icalTimeToIso(dtstamp) : undefined;
  const recurrenceIdIso = recurrenceId ? icalTimeToIso(recurrenceId) : undefined;

  return {
    title,
    ...(description !== null ? { description } : {}),
    startTime: startTimeIso ?? "",
    ...(endTimeIso !== undefined ? { endTime: endTimeIso } : {}),
    ...(location !== null ? { location } : {}),
    ...(sanitizedUrl !== undefined ? { url: sanitizedUrl } : {}),
    organizer,
    ...(organizerCn !== undefined ? { organizerCn } : {}),
    ...(organizerParameters !== undefined ? { organizerParameters } : {}),
    attendees,
    veventUid: uid,
    // Absent METHOD → informational PUBLISH. Only an explicit METHOD:REQUEST solicits a reply.
    method: method ?? "PUBLISH",
    sequence,
    ...(dtstampIso !== undefined ? { dtstamp: dtstampIso } : {}),
    ...(status !== null ? { status } : {}),
    ...(recurrenceIdIso !== undefined ? { recurrenceId: recurrenceIdIso } : {}),
    originalVeventUid: uid,
    linkedSignalId: "",
    original,
  } satisfies ParsedCalendarEvent;
}

/**
 * Parses raw .ics bytes into structured CalendarEventData from its first VEVENT.
 *
 * Enforces size/complexity limits, strips VALARM, sanitizes URLs.
 * Pure function — no I/O.
 */
export function parseIcs(icsBytes: Uint8Array): Result<IcsParseResult, IcsParseError> {
  const parsed = parseVCalendar(icsBytes);
  if (parsed.isErr()) return err(parsed.error);
  const { vcalendar, method, rawIcsContent, startTime } = parsed.value;

  const vevent = vcalendar.getFirstSubcomponent("vevent");
  if (!vevent) {
    return err(icsParseError("no_vevent", "Malformed iCal structure: no VEVENT component found"));
  }

  const calendarParts = readOriginalCalendarParts(vcalendar);
  const { vevent: originalVevent, untracked } = readOriginalVevent(vevent);
  const calendarData = buildEventData(vevent, method, { vevent: originalVevent, vcalendar: calendarParts.vcalendar, vtimezones: calendarParts.vtimezones });

  // --- Output size limit ---
  const serialized = JSON.stringify(calendarData);
  if (Buffer.byteLength(serialized, "utf8") > MAX_OUTPUT_SIZE) {
    return err(icsParseError("parsed_data_too_large", "Parsed calendar data exceeds 100 KB limit"));
  }

  // --- Post-parse timeout check ---
  if (Date.now() - startTime > PARSE_TIMEOUT_MS) {
    return err(icsParseError("parse_timeout", "Parse timeout exceeded 5 seconds"));
  }

  return ok({ calendarData, rawIcsContent, untrackedProperties: [...calendarParts.untracked, ...untracked] });
}

/**
 * Parses raw .ics bytes into structured CalendarEventData for EVERY VEVENT
 * component present (a single .ics can carry a master recurring event plus
 * RECURRENCE-ID exceptions, or unrelated events entirely).
 *
 * Enforces size/complexity limits, strips VALARM, sanitizes URLs.
 * Pure function — no I/O.
 */
export function parseIcsEvents(icsBytes: Uint8Array, opts: { aliasAddress?: string } = {}): Result<IcsEventsParseResult, IcsParseError> {
  const parsed = parseVCalendar(icsBytes);
  if (parsed.isErr()) return err(parsed.error);
  const { vcalendar, method, rawIcsContent, startTime } = parsed.value;

  const vevents = vcalendar.getAllSubcomponents("vevent");
  if (vevents.length === 0) {
    return err(icsParseError("no_vevent", "Malformed iCal structure: no VEVENT component found"));
  }

  const calendarParts = readOriginalCalendarParts(vcalendar);
  const untrackedProperties = [...calendarParts.untracked];
  const events = vevents.map((vevent) => {
    const { vevent: originalVevent, untracked } = readOriginalVevent(vevent);
    untrackedProperties.push(...untracked);
    return buildEventData(vevent, method, { vevent: originalVevent, vcalendar: calendarParts.vcalendar, vtimezones: calendarParts.vtimezones }, opts.aliasAddress);
  });

  // --- Output size limit ---
  const serialized = JSON.stringify(events);
  if (Buffer.byteLength(serialized, "utf8") > MAX_OUTPUT_SIZE) {
    return err(icsParseError("parsed_data_too_large", "Parsed calendar data exceeds 100 KB limit"));
  }

  // --- Post-parse timeout check ---
  if (Date.now() - startTime > PARSE_TIMEOUT_MS) {
    return err(icsParseError("parse_timeout", "Parse timeout exceeded 5 seconds"));
  }

  return ok({ events, rawIcsContent, untrackedProperties });
}

/**
 * Determines whether an attachment is a calendar attachment based on MIME type or filename extension.
 */
function isCalendarAttachment(attachment: Attachment): boolean {
  if (attachment.mimeType.startsWith("text/calendar")) return true;
  if (attachment.filename.toLowerCase().endsWith(".ics")) return true;
  return false;
}

/**
 * Cheap, I/O-free check for whether a signal carries at least one calendar
 * attachment. Used to gate calendar-forwarding rules before the expensive
 * fetch+parse runs, so a rule can key on "this message has an invite" without
 * paying for extraction.
 */
export function hasCalendarAttachment(attachments: Attachment[]): boolean {
  return attachments.some(isCalendarAttachment);
}

// ---------------------------------------------------------------------------
// Event grouping / collapse
// ---------------------------------------------------------------------------

export interface CalendarEventRecord {
  event: ParsedCalendarEvent;
  rawIcsContent: string;
}

export interface CollapsedCalendarEvent {
  key: string;
  data: CalendarMeetingData;
  rawIcsContent: string;
}

export interface CollapseCalendarEventsResult {
  collapsed: CollapsedCalendarEvent[];
}

/**
 * Groups extracted VEVENTs (potentially from multiple .ics attachments on one
 * signal) by event identity (UID, or UID+RECURRENCE-ID for occurrence
 * exceptions), then collapses each group down to the one CalendarEventData
 * that should become that event's calendar_event signal:
 *
 * - Only REQUEST, CANCEL and PUBLISH are stored. Any other METHOD (REPLY,
 *   COUNTER, ADD, REFRESH, DECLINECOUNTER, …) is dropped with a TRACK log.
 * - Any CANCEL record in the group cancels the event (status set to CANCELLED).
 * - Otherwise the highest-SEQUENCE record wins.
 */
function collapseCalendarEventsWith(records: CalendarEventRecord[], logger: Logger): CollapseCalendarEventsResult {
  const groups = new Map<string, { event: CalendarMeetingData; rawIcsContent: string }[]>();
  for (const record of records) {
    const method = record.event.method.toUpperCase();
    if (!isCalendarMeetingMethod(method)) {
      logger.track(`Calendar record with METHOD ${method} is not stored; only REQUEST, CANCEL and PUBLISH become calendar event signals.`, {
        code: "ics_parser.unhandled_method",
        method,
        calendarEvent: record.event,
      });
      continue;
    }
    const event: CalendarMeetingData = { ...record.event, method };
    const key = calendarMeetingKey(event);
    const group = groups.get(key);
    if (group) {
      group.push({ event, rawIcsContent: record.rawIcsContent });
      continue;
    }
    groups.set(key, [{ event, rawIcsContent: record.rawIcsContent }]);
  }

  const collapsed: CollapsedCalendarEvent[] = [];

  for (const [key, group] of groups) {
    const winnerRecord = [...group].sort((a, b) => a.event.sequence - b.event.sequence).at(-1)!;
    const cancelled = group.some((r) => r.event.method === "CANCEL");

    if (group.length > 1) {
      logger.track(`Calendar event assembled from ${group.length} record(s) across attachments; collapsed to one signal.`, {
        code: "ics_parser.multiple_records_collapsed",
        calendarEvents: group.map(r => r.event),
        winner: winnerRecord.event,
        cancelled,
      });
    }

    const data: CalendarMeetingData = {
      ...winnerRecord.event,
      ...(cancelled ? { status: "CANCELLED" } : {}),
    };

    collapsed.push({ key, data, rawIcsContent: winnerRecord.rawIcsContent });
  }

  return { collapsed };
}

// ---------------------------------------------------------------------------
// IcsParser — the logging-bearing operations over calendar attachments.
// Pure parsing (parseIcs, parseIcsEvents), attachment classification
// (hasCalendarAttachment), and URL sanitization stay free functions above;
// only the two operations that emit TRACK logs live here so the logger is a
// constructor collaborator rather than a per-call parameter.
// ---------------------------------------------------------------------------

export class IcsParser {
  constructor(private readonly logger: Logger) {}

  /**
   * Finds every calendar attachment on a signal's attachment list. An attachment
   * qualifies on MIME type `text/calendar` OR a `.ics` filename. Every match is
   * returned so the caller can extract and merge events across all of them (see
   * collapseCalendarEvents).
   */
  findCalendarAttachments(attachments: Attachment[]): Attachment[] {
    const calendarAttachments = attachments.filter(isCalendarAttachment);

    if (calendarAttachments.length > 1) {
      this.logger.track(
        `Multiple calendar attachments found on signal (${calendarAttachments.length}). Extracting events from all of them.`,
        {
          code: "ics_parser.multiple_calendar_attachments",
          count: calendarAttachments.length,
          candidates: calendarAttachments.map((a) => ({ filename: a.filename, mimeType: a.mimeType })),
        },
      );
    }

    return calendarAttachments;
  }

  /**
   * Groups extracted VEVENTs (potentially from multiple .ics attachments on one
   * signal) by event identity, then collapses each group to the one snapshot
   * that becomes that event's calendar_event signal. See collapse rules on the
   * underlying implementation.
   */
  collapseCalendarEvents(records: CalendarEventRecord[]): CollapseCalendarEventsResult {
    return collapseCalendarEventsWith(records, this.logger);
  }
}
