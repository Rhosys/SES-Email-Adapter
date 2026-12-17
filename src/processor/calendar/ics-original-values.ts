import ICAL from "ical.js";
import type {
  AppleStructuredLocation, CalendarMeetingData, IcalParameterValue, IcalTime, OriginalCalendar, OriginalVcalendar, OriginalVevent,
  OriginalVtimezone, OriginalVtimezoneRule, OriginalXProperty,
} from "../../types/calendar.js";

type IcalComponent = InstanceType<typeof ICAL.Component>;
type IcalProperty = InstanceType<typeof ICAL.Property>;

/** One property reader: the iCalendar name it reads, and how to turn every occurrence of it into our value. */
interface PropertyReader<T> {
  name: string;
  read: (properties: IcalProperty[]) => T | undefined;
  /** X- parameters this reader stores in its own fields, so they are not also kept as X- parameters. */
  ownParameters?: string[];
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
    ownParameters: ["x-address", "x-title", "x-apple-radius", "x-apple-mapkit-handle"],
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

// ---------------------------------------------------------------------------
// Writers: the inverse of the readers, used to forward the organizer's values unchanged.
// ---------------------------------------------------------------------------

function icalTimeJCal(name: string, time: IcalTime): unknown[] {
  const parameters = time.tzid !== undefined ? { tzid: time.tzid } : {};
  if (time.value.includes("/")) return [name, parameters, "period", time.value.split("/")];
  return [name, parameters, time.value.length === 10 ? "date" : "date-time", time.value];
}

function addJCal(component: IcalComponent, jCal: unknown[]): void {
  component.addProperty(new ICAL.Property(jCal as never));
}

function addRecurrenceRule(component: IcalComponent, rule: string): void {
  component.addPropertyWithValue("rrule", ICAL.Recur.fromString(rule));
}

type WritersFor<T> = { [K in keyof T]-?: (component: IcalComponent, value: Exclude<T[K], undefined>) => void };

const writeTime = (name: string) => (component: IcalComponent, time: IcalTime) => addJCal(component, icalTimeJCal(name, time));
const writeTimes = (name: string) => (component: IcalComponent, times: IcalTime[]) => times.forEach(time => addJCal(component, icalTimeJCal(name, time)));
const writeDateTime = (name: string) => (component: IcalComponent, value: string) => addJCal(component, [name, {}, "date-time", value]);
const writeText = (name: string) => (component: IcalComponent, value: string) => addJCal(component, [name, {}, "text", value]);
const writeTexts = (name: string) => (component: IcalComponent, values: string[]) => values.forEach(value => addJCal(component, [name, {}, "text", value]));
// X- values are written untyped so ical.js neither escapes nor re-types what the organizer sent.
const writeUnknown = (name: string) => (component: IcalComponent, value: string) => addJCal(component, [name, {}, "unknown", value]);

const VEVENT_WRITERS: WritersFor<OriginalVevent> = {
  dtstart: writeTime("dtstart"),
  dtend: writeTime("dtend"),
  duration: (component, value) => addJCal(component, ["duration", {}, "duration", value]),
  recurrenceId: writeTime("recurrence-id"),
  rrule: addRecurrenceRule,
  exdate: writeTimes("exdate"),
  rdate: writeTimes("rdate"),
  created: writeDateTime("created"),
  lastModified: writeDateTime("last-modified"),
  transp: writeText("transp"),
  class: writeText("class"),
  priority: (component, value) => addJCal(component, ["priority", {}, "integer", value]),
  categories: (component, values) => addJCal(component, ["categories", {}, "text", ...values]),
  resources: (component, values) => addJCal(component, ["resources", {}, "text", ...values]),
  contact: writeTexts("contact"),
  comment: writeTexts("comment"),
  geo: (component, { latitude, longitude }) => addJCal(component, ["geo", {}, "float", [latitude, longitude]]),
  xGoogleConference: writeUnknown("x-google-conference"),
  xMicrosoftCdoBusystatus: writeUnknown("x-microsoft-cdo-busystatus"),
  xMicrosoftCdoIntendedstatus: writeUnknown("x-microsoft-cdo-intendedstatus"),
  xMicrosoftCdoImportance: writeUnknown("x-microsoft-cdo-importance"),
  xMicrosoftMsncalendarAlldayevent: writeUnknown("x-microsoft-msncalendar-alldayevent"),
  xMicrosoftDisallowCounter: writeUnknown("x-microsoft-disallow-counter"),
  xAppleStructuredLocation: (component, location) => addJCal(component, ["x-apple-structured-location", {
    ...(location.xAddress !== undefined ? { "x-address": location.xAddress } : {}),
    ...(location.xTitle !== undefined ? { "x-title": location.xTitle } : {}),
    ...(location.xAppleRadius !== undefined ? { "x-apple-radius": location.xAppleRadius } : {}),
    ...(location.xAppleMapkitHandle !== undefined ? { "x-apple-mapkit-handle": location.xAppleMapkitHandle } : {}),
  }, "uri", location.value]),
  xAppleTravelAdvisoryBehavior: writeUnknown("x-apple-travel-advisory-behavior"),
  xAppleTravelDuration: writeUnknown("x-apple-travel-duration"),
  xAppleTravelStart: writeUnknown("x-apple-travel-start"),
};

const VCALENDAR_WRITERS: WritersFor<OriginalVcalendar> = {
  xWrTimezone: writeUnknown("x-wr-timezone"),
  xWrCalname: writeUnknown("x-wr-calname"),
  xWrCaldesc: writeUnknown("x-wr-caldesc"),
};

const VTIMEZONE_RULE_WRITERS: WritersFor<OriginalVtimezoneRule> = {
  dtstart: writeDateTime("dtstart"),
  tzoffsetfrom: (component, value) => addJCal(component, ["tzoffsetfrom", {}, "utc-offset", value]),
  tzoffsetto: (component, value) => addJCal(component, ["tzoffsetto", {}, "utc-offset", value]),
  rrule: addRecurrenceRule,
  rdate: (component, values) => values.forEach(value => addJCal(component, icalTimeJCal("rdate", { value }))),
  tzname: writeTexts("tzname"),
  comment: writeTexts("comment"),
};

function writeComponent<T extends object>(component: IcalComponent, values: T, writers: WritersFor<T>): void {
  for (const key of Object.keys(writers) as (keyof T)[]) {
    const value = values[key];
    if (value !== undefined) writers[key](component, value as Exclude<T[keyof T], undefined>);
  }
}

export function writeOriginalVevent(vevent: IcalComponent, values: OriginalVevent): void {
  writeComponent(vevent, values, VEVENT_WRITERS);
}

export function writeOriginalVcalendar(vcalendar: IcalComponent, values: OriginalVcalendar): void {
  writeComponent(vcalendar, values, VCALENDAR_WRITERS);
}

const VTIMEZONE_WRITERS: WritersFor<Omit<OriginalVtimezone, "standard" | "daylight">> = {
  tzid: writeText("tzid"),
  tzurl: (component, value) => addJCal(component, ["tzurl", {}, "uri", value]),
  lastModified: writeDateTime("last-modified"),
  xLicLocation: writeUnknown("x-lic-location"),
};

export function buildVtimezone(timezone: OriginalVtimezone): IcalComponent {
  const vtimezone = new ICAL.Component("vtimezone");
  const { standard, daylight, ...properties } = timezone;
  writeComponent(vtimezone, properties, VTIMEZONE_WRITERS);
  for (const [name, rules] of [["daylight", daylight], ["standard", standard]] as const) {
    for (const rule of rules) {
      const ruleComponent = new ICAL.Component(name);
      writeComponent(ruleComponent, rule, VTIMEZONE_RULE_WRITERS);
      vtimezone.addSubcomponent(ruleComponent);
    }
  }
  return vtimezone;
}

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

/** X- properties are vendor extensions passed through as sent, so they are never reported. */
function untrackedIn(component: IcalComponent, known: ReadonlySet<string>): UntrackedIcalProperty[] {
  return component.getAllProperties()
    .filter(property => !known.has(property.name) && !property.name.startsWith("x-"))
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

function propertyParameters(property: IcalProperty): Record<string, IcalParameterValue> {
  return (property.toJSON() as [string, Record<string, IcalParameterValue>])[1];
}

/** Untracked X- properties, kept whole so the forward carries them as sent. */
function xPropertiesIn(component: IcalComponent, known: ReadonlySet<string>): OriginalXProperty[] | undefined {
  const xProperties = component.getAllProperties()
    .filter(property => property.name.startsWith("x-") && !known.has(property.name))
    .map(property => {
      const parameters = propertyParameters(property);
      return { name: property.name, value: String(jCalValues(property)[0]), ...(Object.keys(parameters).length > 0 ? { parameters } : {}) };
    });
  return xProperties.length > 0 ? xProperties : undefined;
}

/**
 * The X- parameters on every property except ORGANIZER and ATTENDEE (those keep all their
 * parameters per line). A property repeated on several lines has its lines' X- parameters merged.
 */
function xParametersIn(component: IcalComponent, readers: Record<string, PropertyReader<unknown>>, known: ReadonlySet<string>): Record<string, Record<string, IcalParameterValue>> | undefined {
  const ownParameters = new Map(Object.values(readers).map(reader => [reader.name, reader.ownParameters ?? []]));
  const result: Record<string, Record<string, IcalParameterValue>> = {};
  for (const property of component.getAllProperties()) {
    if (property.name === "organizer" || property.name === "attendee") continue;
    if (property.name.startsWith("x-") && !known.has(property.name)) continue;
    const own = ownParameters.get(property.name) ?? [];
    const xParameters = Object.entries(propertyParameters(property)).filter(([name]) => name.startsWith("x-") && !own.includes(name));
    if (xParameters.length > 0) result[property.name] = { ...result[property.name], ...Object.fromEntries(xParameters) };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** The VCALENDAR-level values shared by every VEVENT of one .ics, and the untracked properties found there. */
export function readOriginalCalendarParts(vcalendar: IcalComponent): {
  vcalendar: OriginalVcalendar;
  vtimezones: OriginalVtimezone[];
  xProperties: OriginalXProperty[] | undefined;
  xParameters: Record<string, Record<string, IcalParameterValue>> | undefined;
  untracked: UntrackedIcalProperty[];
} {
  const vtimezones = vcalendar.getAllSubcomponents("vtimezone");
  const untracked = [
    ...untrackedIn(vcalendar, VCALENDAR_KNOWN),
    ...vtimezones.flatMap(vtimezone => [
      ...untrackedIn(vtimezone, VTIMEZONE_KNOWN),
      ...[...vtimezone.getAllSubcomponents("standard"), ...vtimezone.getAllSubcomponents("daylight")].flatMap(rule => untrackedIn(rule, VTIMEZONE_RULE_KNOWN)),
    ]),
  ];
  return {
    vcalendar: readComponent(vcalendar, VCALENDAR_READERS),
    vtimezones: vtimezones.map(readVtimezone),
    xProperties: xPropertiesIn(vcalendar, VCALENDAR_KNOWN),
    xParameters: xParametersIn(vcalendar, VCALENDAR_READERS, VCALENDAR_KNOWN),
    untracked,
  };
}

export function readOriginalVevent(vevent: IcalComponent): {
  vevent: OriginalVevent;
  xProperties: OriginalXProperty[] | undefined;
  xParameters: Record<string, Record<string, IcalParameterValue>> | undefined;
  untracked: UntrackedIcalProperty[];
} {
  return {
    vevent: readComponent(vevent, VEVENT_READERS),
    xProperties: xPropertiesIn(vevent, VEVENT_KNOWN),
    xParameters: xParametersIn(vevent, VEVENT_READERS, VEVENT_KNOWN),
    untracked: untrackedIn(vevent, VEVENT_KNOWN),
  };
}

/** Assemble `CalendarMeetingData.original` from the VCALENDAR parts and one VEVENT's values. */
export function originalCalendarOf(
  calendarParts: ReturnType<typeof readOriginalCalendarParts>,
  veventParts: ReturnType<typeof readOriginalVevent>,
): OriginalCalendar {
  return {
    vevent: veventParts.vevent,
    vcalendar: calendarParts.vcalendar,
    vtimezones: calendarParts.vtimezones,
    ...(veventParts.xProperties !== undefined ? { veventXProperties: veventParts.xProperties } : {}),
    ...(calendarParts.xProperties !== undefined ? { vcalendarXProperties: calendarParts.xProperties } : {}),
    ...(veventParts.xParameters !== undefined ? { veventXParameters: veventParts.xParameters } : {}),
    ...(calendarParts.xParameters !== undefined ? { vcalendarXParameters: calendarParts.xParameters } : {}),
  };
}

/** Forward untracked X- properties as sent. */
export function writeXProperties(component: IcalComponent, xProperties: OriginalXProperty[] | undefined): void {
  for (const xProperty of xProperties ?? []) addJCal(component, [xProperty.name, xProperty.parameters ?? {}, "unknown", xProperty.value]);
}

/** Put the organizer's X- parameters back on every line of each property (ORGANIZER and ATTENDEE carry their own). */
export function applyXParameters(component: IcalComponent, xParameters: Record<string, Record<string, IcalParameterValue>> | undefined): void {
  if (xParameters === undefined) return;
  for (const property of component.getAllProperties()) {
    if (property.name === "organizer" || property.name === "attendee") continue;
    for (const [name, value] of Object.entries(xParameters[property.name] ?? {})) property.setParameter(name, value as string);
  }
}
