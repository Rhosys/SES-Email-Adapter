import ICAL from "ical.js";
import type {
  AppleStructuredLocation, CalendarMeetingData, IcalTime, OriginalVcalendar, OriginalVevent,
  OriginalVtimezone, OriginalVtimezoneRule,
} from "../../types/calendar.js";

type IcalComponent = InstanceType<typeof ICAL.Component>;
type IcalProperty = InstanceType<typeof ICAL.Property>;

/** One property reader: the iCalendar name it reads, and how to turn every occurrence of it into our value. */
interface PropertyReader<T> {
  name: string;
  read: (properties: IcalProperty[]) => T | undefined;
}

type ReadersFor<T> = { [K in keyof T]-?: PropertyReader<Exclude<T[K], undefined>> };

/** A property seen in an .ics that is neither tracked, read into another field, nor ignored. */
export interface UntrackedIcalProperty {
  component: string;
  property: string;
  value: unknown;
}

function jCalValues(property: IcalProperty): unknown[] {
  return (property.toJSON() as unknown[]).slice(3);
}

function parameter(property: IcalProperty, name: string): string | undefined {
  const value = property.getParameter(name);
  if (value === null || value === undefined) return undefined;
  return Array.isArray(value) ? String(value[0]) : String(value);
}

function icalTimeValue(value: unknown): string {
  return Array.isArray(value) ? value.join("/") : String(value);
}

function toIcalTimes(property: IcalProperty): IcalTime[] {
  const tzid = parameter(property, "tzid");
  return jCalValues(property).map(value => ({ value: icalTimeValue(value), ...(tzid !== undefined ? { tzid } : {}) }));
}

const firstText = (name: string): PropertyReader<string> => ({
  name,
  read: ([property]) => (property ? String(jCalValues(property)[0]) : undefined),
});

const allText = (name: string): PropertyReader<string[]> => ({
  name,
  read: properties => (properties.length > 0 ? properties.flatMap(p => jCalValues(p).map(String)) : undefined),
});

const firstTime = (name: string): PropertyReader<IcalTime> => ({
  name,
  read: ([property]) => (property ? toIcalTimes(property)[0] : undefined),
});

const allTimes = (name: string): PropertyReader<IcalTime[]> => ({
  name,
  read: properties => (properties.length > 0 ? properties.flatMap(toIcalTimes) : undefined),
});

const recurrenceRule = (name: string): PropertyReader<string> => ({
  name,
  read: ([property]) => (property ? String(property.getFirstValue()) : undefined),
});

const VEVENT_READERS: ReadersFor<OriginalVevent> = {
  dtstart: firstTime("dtstart"),
  dtend: firstTime("dtend"),
  duration: firstText("duration"),
  recurrenceId: firstTime("recurrence-id"),
  rrule: recurrenceRule("rrule"),
  exdate: allTimes("exdate"),
  rdate: allTimes("rdate"),
  created: firstText("created"),
  lastModified: firstText("last-modified"),
  transp: firstText("transp"),
  class: firstText("class"),
  priority: { name: "priority", read: ([property]) => (property ? Number(jCalValues(property)[0]) : undefined) },
  categories: allText("categories"),
  resources: allText("resources"),
  contact: allText("contact"),
  comment: allText("comment"),
  geo: {
    name: "geo",
    read: ([property]) => {
      if (!property) return undefined;
      const [latitude, longitude] = jCalValues(property)[0] as [number, number];
      return { latitude, longitude };
    },
  },
  xGoogleConference: firstText("x-google-conference"),
  xMicrosoftCdoBusystatus: firstText("x-microsoft-cdo-busystatus"),
  xMicrosoftCdoIntendedstatus: firstText("x-microsoft-cdo-intendedstatus"),
  xMicrosoftCdoImportance: firstText("x-microsoft-cdo-importance"),
  xMicrosoftMsncalendarAlldayevent: firstText("x-microsoft-msncalendar-alldayevent"),
  xMicrosoftDisallowCounter: firstText("x-microsoft-disallow-counter"),
  xAppleStructuredLocation: {
    name: "x-apple-structured-location",
    read: ([property]): AppleStructuredLocation | undefined => {
      if (!property) return undefined;
      const xAddress = parameter(property, "x-address");
      const xTitle = parameter(property, "x-title");
      const xAppleRadius = parameter(property, "x-apple-radius");
      const xAppleMapkitHandle = parameter(property, "x-apple-mapkit-handle");
      return {
        value: String(jCalValues(property)[0]),
        ...(xAddress !== undefined ? { xAddress } : {}),
        ...(xTitle !== undefined ? { xTitle } : {}),
        ...(xAppleRadius !== undefined ? { xAppleRadius } : {}),
        ...(xAppleMapkitHandle !== undefined ? { xAppleMapkitHandle } : {}),
      };
    },
  },
  xAppleTravelAdvisoryBehavior: firstText("x-apple-travel-advisory-behavior"),
  xAppleTravelDuration: firstText("x-apple-travel-duration"),
  xAppleTravelStart: firstText("x-apple-travel-start"),
};

const VCALENDAR_READERS: ReadersFor<OriginalVcalendar> = {
  xWrTimezone: firstText("x-wr-timezone"),
  xWrCalname: firstText("x-wr-calname"),
  xWrCaldesc: firstText("x-wr-caldesc"),
};

const VTIMEZONE_READERS: ReadersFor<Omit<OriginalVtimezone, "standard" | "daylight">> = {
  tzid: firstText("tzid"),
  tzurl: firstText("tzurl"),
  lastModified: firstText("last-modified"),
  xLicLocation: firstText("x-lic-location"),
};

const VTIMEZONE_RULE_READERS: ReadersFor<OriginalVtimezoneRule> = {
  dtstart: firstText("dtstart"),
  tzoffsetfrom: firstText("tzoffsetfrom"),
  tzoffsetto: firstText("tzoffsetto"),
  rrule: recurrenceRule("rrule"),
  rdate: { name: "rdate", read: properties => (properties.length > 0 ? properties.flatMap(p => jCalValues(p).map(icalTimeValue)) : undefined) },
  tzname: allText("tzname"),
  comment: allText("comment"),
};

/** iCalendar properties stored in their own `CalendarMeetingData` field rather than in `original`. */
export const READ_INTO_CALENDAR_MEETING_DATA = {
  method: "method",
  uid: "veventUid",
  summary: "title",
  description: "description",
  location: "location",
  url: "url",
  organizer: "organizer",
  attendee: "attendees",
  sequence: "sequence",
  status: "status",
  dtstamp: "dtstamp",
} as const satisfies Record<string, keyof CalendarMeetingData>;

/** iCalendar properties deliberately not kept or forwarded, each with the reason. */
export const IGNORED_ICAL_PROPERTIES: Record<string, string> = {
  prodid: "names the program that wrote the file, not the meeting; the forward writes our own",
  version: "the iCalendar version of the file; the forward writes 2.0",
  calscale: "GREGORIAN is the only calendar scale RFC 5545 defines",
  exrule: "removed from RFC 5545",
  attach: "a link or inline file outside our URL sanitizing; the email already carries its attachments",
  "related-to": "points at other events' UIDs, which our proxy UID replaces",
  "request-status": "only meaningful in a REPLY",
  action: "a VALARM property; VALARM is removed so the organizer cannot set alarms on the user's devices",
  trigger: "a VALARM property; VALARM is removed so the organizer cannot set alarms on the user's devices",
  repeat: "a VALARM property; VALARM is removed so the organizer cannot set alarms on the user's devices",
  completed: "a VTODO property",
  due: "a VTODO property",
  "percent-complete": "a VTODO property",
  freebusy: "a VFREEBUSY property",
};

const nameSet = (readers: Record<string, PropertyReader<unknown>>, ...extra: string[]): ReadonlySet<string> =>
  new Set([...Object.values(readers).map(r => r.name), ...extra, ...Object.keys(IGNORED_ICAL_PROPERTIES)]);

const VCALENDAR_KNOWN = nameSet(VCALENDAR_READERS, "method");
const VEVENT_KNOWN = nameSet(VEVENT_READERS, ...Object.keys(READ_INTO_CALENDAR_MEETING_DATA).filter(name => name !== "method"));
const VTIMEZONE_KNOWN = nameSet(VTIMEZONE_READERS);
const VTIMEZONE_RULE_KNOWN = nameSet(VTIMEZONE_RULE_READERS);

/** Every iCalendar property name this module accounts for; the test compares it with ical.js's list. */
export const ACCOUNTED_ICAL_PROPERTIES: ReadonlySet<string> = new Set([...VCALENDAR_KNOWN, ...VEVENT_KNOWN, ...VTIMEZONE_KNOWN, ...VTIMEZONE_RULE_KNOWN]);

function readComponent<T>(component: IcalComponent, readers: ReadersFor<T>): Partial<T> {
  const result: Partial<T> = {};
  for (const key of Object.keys(readers) as (keyof T)[]) {
    const reader = readers[key];
    const value = reader.read(component.getAllProperties(reader.name));
    if (value !== undefined) result[key] = value as T[keyof T];
  }
  return result;
}

function untrackedIn(component: IcalComponent, known: ReadonlySet<string>): UntrackedIcalProperty[] {
  return component.getAllProperties()
    .filter(property => !known.has(property.name))
    .map(property => ({ component: component.name.toUpperCase(), property: property.name.toUpperCase(), value: property.toJSON() }));
}

function readVtimezoneRule(rule: IcalComponent): OriginalVtimezoneRule {
  const read = readComponent(rule, VTIMEZONE_RULE_READERS);
  return { ...read, dtstart: read.dtstart ?? "", tzoffsetfrom: read.tzoffsetfrom ?? "", tzoffsetto: read.tzoffsetto ?? "" };
}

function readVtimezone(vtimezone: IcalComponent): OriginalVtimezone {
  const read = readComponent(vtimezone, VTIMEZONE_READERS);
  return {
    ...read,
    tzid: read.tzid ?? "",
    standard: vtimezone.getAllSubcomponents("standard").map(readVtimezoneRule),
    daylight: vtimezone.getAllSubcomponents("daylight").map(readVtimezoneRule),
  };
}

/** The VCALENDAR-level values shared by every VEVENT of one .ics, and the untracked properties found there. */
export function readOriginalCalendarParts(vcalendar: IcalComponent): { vcalendar: OriginalVcalendar; vtimezones: OriginalVtimezone[]; untracked: UntrackedIcalProperty[] } {
  const vtimezones = vcalendar.getAllSubcomponents("vtimezone");
  const untracked = [
    ...untrackedIn(vcalendar, VCALENDAR_KNOWN),
    ...vtimezones.flatMap(vtimezone => [
      ...untrackedIn(vtimezone, VTIMEZONE_KNOWN),
      ...[...vtimezone.getAllSubcomponents("standard"), ...vtimezone.getAllSubcomponents("daylight")].flatMap(rule => untrackedIn(rule, VTIMEZONE_RULE_KNOWN)),
    ]),
  ];
  return { vcalendar: readComponent(vcalendar, VCALENDAR_READERS), vtimezones: vtimezones.map(readVtimezone), untracked };
}

export function readOriginalVevent(vevent: IcalComponent): { vevent: OriginalVevent; untracked: UntrackedIcalProperty[] } {
  return { vevent: readComponent(vevent, VEVENT_READERS), untracked: untrackedIn(vevent, VEVENT_KNOWN) };
}
