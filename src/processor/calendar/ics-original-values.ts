import ICAL from "ical.js";
import type {
  AppleStructuredLocation, CalendarMeetingData, IcalLine, IcalParameterValue, IcalTime, OriginalCalendar,
  OriginalVcalendar, OriginalVevent, OriginalVtimezone, OriginalVtimezoneRule, OriginalXProperty, StyledDescription,
} from "../../types/calendar.js";

type IcalComponent = InstanceType<typeof ICAL.Component>;
type IcalProperty = InstanceType<typeof ICAL.Property>;
type Parameters = Record<string, IcalParameterValue>;

/** A property seen in an .ics that is neither tracked, read into another field, nor ignored. */
export interface UntrackedIcalProperty {
  component: string;
  property: string;
  value: unknown;
}

// ---------------------------------------------------------------------------
// Codecs: how one property line's value is read, and written back unchanged.
// ---------------------------------------------------------------------------

interface ValueCodec<T> {
  decode: (property: IcalProperty) => T;
  /** jCal parameters, value type and values for writing `value` back. */
  encode: (value: T) => { parameters?: Parameters; type: string; values: unknown[] };
  /** Parameters the codec keeps inside the value itself, so they are not also kept as X- parameters. */
  ownParameters?: string[];
}

function jCalValues(property: IcalProperty): unknown[] {
  return (property.toJSON() as unknown[]).slice(3);
}

function jCalParameters(property: IcalProperty): Parameters {
  return (property.toJSON() as [string, Parameters])[1];
}

function parameter(property: IcalProperty, name: string): string | undefined {
  const value = property.getParameter(name);
  if (value === null || value === undefined) return undefined;
  return Array.isArray(value) ? String(value[0]) : String(value);
}

/** jCal gives an RDATE period as [start, end]; we keep it as "start/end". */
function icalTimeValue(value: unknown): string {
  return Array.isArray(value) ? value.join("/") : String(value);
}

function jCalTime(value: string): { type: string; value: unknown } {
  if (value.includes("/")) return { type: "period", value: value.split("/") };
  return { type: value.length === 10 ? "date" : "date-time", value };
}

const textCodec = (type: string): ValueCodec<string> => ({
  decode: property => String(jCalValues(property)[0]),
  encode: value => ({ type, values: [value] }),
});

const TEXT = textCodec("text");
// X- values are kept untyped so ical.js neither escapes nor re-types what the organizer sent.
const UNKNOWN = textCodec("unknown");
const DATE_TIME = textCodec("date-time");
const DURATION = textCodec("duration");
const UTC_OFFSET = textCodec("utc-offset");
const URI = textCodec("uri");

const TEXT_LIST: ValueCodec<string[]> = {
  decode: property => jCalValues(property).map(String),
  encode: values => ({ type: "text", values }),
};

const INTEGER: ValueCodec<number> = {
  decode: property => Number(jCalValues(property)[0]),
  encode: value => ({ type: "integer", values: [value] }),
};

const GEO: ValueCodec<{ latitude: number; longitude: number }> = {
  decode: property => {
    const [latitude, longitude] = jCalValues(property)[0] as [number, number];
    return { latitude, longitude };
  },
  encode: ({ latitude, longitude }) => ({ type: "float", values: [[latitude, longitude]] }),
};

const RECUR: ValueCodec<string> = {
  decode: property => String(property.getFirstValue()),
  encode: value => ({ type: "recur", values: [ICAL.Recur.fromString(value).toJSON()] }),
};

const TIMES: ValueCodec<IcalTime[]> = {
  decode: property => {
    const tzid = parameter(property, "tzid");
    return jCalValues(property).map(value => ({ value: icalTimeValue(value), ...(tzid !== undefined ? { tzid } : {}) }));
  },
  encode: times => {
    const tzid = times[0]?.tzid;
    return { parameters: tzid !== undefined ? { tzid } : {}, type: jCalTime(times[0]?.value ?? "").type, values: times.map(time => jCalTime(time.value).value) };
  },
  ownParameters: ["tzid"],
};

const TIME: ValueCodec<IcalTime> = {
  decode: property => TIMES.decode(property)[0]!,
  encode: time => TIMES.encode([time]),
  ownParameters: ["tzid"],
};

const RULE_DATES: ValueCodec<string[]> = {
  decode: property => jCalValues(property).map(icalTimeValue),
  encode: values => ({ type: jCalTime(values[0] ?? "").type, values: values.map(value => jCalTime(value).value) }),
};

const APPLE_LOCATION_PARAMETERS = { xAddress: "x-address", xTitle: "x-title", xAppleRadius: "x-apple-radius", xAppleMapkitHandle: "x-apple-mapkit-handle" } as const;

const APPLE_STRUCTURED_LOCATION: ValueCodec<AppleStructuredLocation> = {
  decode: property => {
    const location: AppleStructuredLocation = { value: String(jCalValues(property)[0]) };
    for (const [field, name] of Object.entries(APPLE_LOCATION_PARAMETERS) as [keyof typeof APPLE_LOCATION_PARAMETERS, string][]) {
      const value = parameter(property, name);
      if (value !== undefined) location[field] = value;
    }
    return location;
  },
  encode: location => ({
    parameters: Object.fromEntries((Object.entries(APPLE_LOCATION_PARAMETERS) as [keyof typeof APPLE_LOCATION_PARAMETERS, string][])
      .filter(([field]) => location[field] !== undefined)
      .map(([field, name]) => [name, location[field]!])),
    type: "uri",
    values: [location.value],
  }),
  ownParameters: Object.values(APPLE_LOCATION_PARAMETERS),
};

// STYLED-DESCRIPTION has no default value type, so the line's own type and every non-X parameter
// (FMTTYPE, DERIVED, ALTREP, LANGUAGE) are kept to write it back exactly as sent.
const STYLED_DESCRIPTION: ValueCodec<StyledDescription> = {
  decode: property => ({
    value: String(jCalValues(property)[0]),
    type: property.type,
    parameters: Object.fromEntries(Object.entries(jCalParameters(property)).filter(([name]) => !name.startsWith("x-"))),
  }),
  encode: description => ({ parameters: description.parameters, type: description.type, values: [description.value] }),
};

// ---------------------------------------------------------------------------
// Fields: which iCalendar property each typed field holds, and whether it may repeat.
// ---------------------------------------------------------------------------

interface OneSpec<T> { name: string; multiple: false; codec: ValueCodec<T> }
interface ManySpec<T> { name: string; multiple: true; codec: ValueCodec<T> }
type SpecFor<F> = F extends IcalLine<infer V>[] ? ManySpec<V> : F extends IcalLine<infer V> ? OneSpec<V> : never;
type FieldsFor<T> = { [K in keyof T]-?: SpecFor<Exclude<T[K], undefined>> };

const one = <T>(name: string, codec: ValueCodec<T>): OneSpec<T> => ({ name, multiple: false, codec });
const many = <T>(name: string, codec: ValueCodec<T>): ManySpec<T> => ({ name, multiple: true, codec });

const VEVENT_FIELDS: FieldsFor<Omit<OriginalVevent, "xProperties" | "otherXParameters">> = {
  dtstart: one("dtstart", TIME),
  dtend: one("dtend", TIME),
  duration: one("duration", DURATION),
  recurrenceId: one("recurrence-id", TIME),
  // RFC 5545: RRULE "SHOULD NOT occur more than once", so more than one is possible.
  rrule: many("rrule", RECUR),
  exdate: many("exdate", TIMES),
  rdate: many("rdate", TIMES),
  created: one("created", DATE_TIME),
  lastModified: one("last-modified", DATE_TIME),
  transp: one("transp", TEXT),
  class: one("class", TEXT),
  priority: one("priority", INTEGER),
  categories: many("categories", TEXT_LIST),
  resources: many("resources", TEXT_LIST),
  contact: many("contact", TEXT),
  comment: many("comment", TEXT),
  geo: one("geo", GEO),
  styledDescription: many("styled-description", STYLED_DESCRIPTION),
  xGoogleConference: one("x-google-conference", UNKNOWN),
  xMicrosoftCdoBusystatus: one("x-microsoft-cdo-busystatus", UNKNOWN),
  xMicrosoftCdoIntendedstatus: one("x-microsoft-cdo-intendedstatus", UNKNOWN),
  xMicrosoftCdoImportance: one("x-microsoft-cdo-importance", UNKNOWN),
  xMicrosoftMsncalendarAlldayevent: one("x-microsoft-msncalendar-alldayevent", UNKNOWN),
  xMicrosoftDisallowCounter: one("x-microsoft-disallow-counter", UNKNOWN),
  xAppleStructuredLocation: one("x-apple-structured-location", APPLE_STRUCTURED_LOCATION),
  xAppleTravelAdvisoryBehavior: one("x-apple-travel-advisory-behavior", UNKNOWN),
  xAppleTravelDuration: one("x-apple-travel-duration", UNKNOWN),
  xAppleTravelStart: one("x-apple-travel-start", UNKNOWN),
};

const VCALENDAR_FIELDS: FieldsFor<Omit<OriginalVcalendar, "xProperties">> = {
  xWrTimezone: one("x-wr-timezone", UNKNOWN),
  xWrCalname: one("x-wr-calname", UNKNOWN),
  xWrCaldesc: one("x-wr-caldesc", UNKNOWN),
};

const VTIMEZONE_FIELDS: FieldsFor<Omit<OriginalVtimezone, "xProperties" | "standard" | "daylight">> = {
  tzid: one("tzid", TEXT),
  tzurl: one("tzurl", URI),
  lastModified: one("last-modified", DATE_TIME),
  xLicLocation: one("x-lic-location", UNKNOWN),
};

const VTIMEZONE_RULE_FIELDS: FieldsFor<Omit<OriginalVtimezoneRule, "xProperties">> = {
  dtstart: one("dtstart", DATE_TIME),
  tzoffsetfrom: one("tzoffsetfrom", UTC_OFFSET),
  tzoffsetto: one("tzoffsetto", UTC_OFFSET),
  rrule: many("rrule", RECUR),
  rdate: many("rdate", RULE_DATES),
  tzname: many("tzname", TEXT),
  comment: many("comment", TEXT),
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

// ORGANIZER and ATTENDEE keep every parameter per line on CalendarMeetingData; METHOD is ours to write.
const VEVENT_OTHER_X_PARAMETER_PROPERTIES = Object.keys(READ_INTO_CALENDAR_MEETING_DATA).filter(name => !["method", "organizer", "attendee"].includes(name));

const knownNames = (fields: Record<string, { name: string }>, ...extra: string[]): ReadonlySet<string> =>
  new Set([...Object.values(fields).map(field => field.name), ...extra, ...Object.keys(IGNORED_ICAL_PROPERTIES)]);

const VCALENDAR_KNOWN = knownNames(VCALENDAR_FIELDS, "method");
const VEVENT_KNOWN = knownNames(VEVENT_FIELDS, ...Object.keys(READ_INTO_CALENDAR_MEETING_DATA).filter(name => name !== "method"));
const VTIMEZONE_KNOWN = knownNames(VTIMEZONE_FIELDS);
const VTIMEZONE_RULE_KNOWN = knownNames(VTIMEZONE_RULE_FIELDS);

/** Every iCalendar property name this module accounts for; the test compares it with ical.js's list. */
export const ACCOUNTED_ICAL_PROPERTIES: ReadonlySet<string> = new Set([...VCALENDAR_KNOWN, ...VEVENT_KNOWN, ...VTIMEZONE_KNOWN, ...VTIMEZONE_RULE_KNOWN]);

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function xParametersOf(property: IcalProperty, ownParameters: string[] = []): Parameters | undefined {
  const xParameters = Object.entries(jCalParameters(property)).filter(([name]) => name.startsWith("x-") && !ownParameters.includes(name));
  return xParameters.length > 0 ? Object.fromEntries(xParameters) : undefined;
}

function readLine<T>(property: IcalProperty, codec: ValueCodec<T>): IcalLine<T> {
  const xParameters = xParametersOf(property, codec.ownParameters);
  return { value: codec.decode(property), ...(xParameters !== undefined ? { xParameters } : {}) };
}

function readFields<T>(component: IcalComponent, fields: FieldsFor<T>): Partial<T> {
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(fields) as [string, OneSpec<unknown> | ManySpec<unknown>][]) {
    const properties = component.getAllProperties(field.name);
    if (properties.length === 0) continue;
    result[key] = field.multiple ? properties.map(property => readLine(property, field.codec)) : readLine(properties[0]!, field.codec);
  }
  return result as Partial<T>;
}

/** X- properties no field tracks, kept whole. */
function xPropertiesIn(component: IcalComponent, known: ReadonlySet<string>): { xProperties?: OriginalXProperty[] } {
  const xProperties = component.getAllProperties()
    .filter(property => property.name.startsWith("x-") && !known.has(property.name))
    .map(property => {
      const parameters = jCalParameters(property);
      return { name: property.name, value: String(jCalValues(property)[0]), ...(Object.keys(parameters).length > 0 ? { parameters } : {}) };
    });
  return xProperties.length > 0 ? { xProperties } : {};
}

/** X- properties are vendor extensions passed through as sent, so they are never reported. */
function untrackedIn(component: IcalComponent, known: ReadonlySet<string>): UntrackedIcalProperty[] {
  return component.getAllProperties()
    .filter(property => !known.has(property.name) && !property.name.startsWith("x-"))
    .map(property => ({ component: component.name.toUpperCase(), property: property.name.toUpperCase(), value: property.toJSON() }));
}

const EMPTY_LINE: IcalLine<string> = { value: "" };

function readVtimezoneRule(rule: IcalComponent): OriginalVtimezoneRule {
  const read = readFields(rule, VTIMEZONE_RULE_FIELDS);
  return {
    ...read,
    dtstart: read.dtstart ?? EMPTY_LINE,
    tzoffsetfrom: read.tzoffsetfrom ?? EMPTY_LINE,
    tzoffsetto: read.tzoffsetto ?? EMPTY_LINE,
    ...xPropertiesIn(rule, VTIMEZONE_RULE_KNOWN),
  };
}

function readVtimezone(vtimezone: IcalComponent): OriginalVtimezone {
  const read = readFields(vtimezone, VTIMEZONE_FIELDS);
  return {
    ...read,
    tzid: read.tzid ?? EMPTY_LINE,
    ...xPropertiesIn(vtimezone, VTIMEZONE_KNOWN),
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
  return {
    vcalendar: { ...readFields(vcalendar, VCALENDAR_FIELDS), ...xPropertiesIn(vcalendar, VCALENDAR_KNOWN) },
    vtimezones: vtimezones.map(readVtimezone),
    untracked,
  };
}

export function readOriginalVevent(vevent: IcalComponent): { vevent: OriginalVevent; untracked: UntrackedIcalProperty[] } {
  const otherXParameters: Record<string, Parameters> = {};
  for (const name of VEVENT_OTHER_X_PARAMETER_PROPERTIES) {
    const property = vevent.getFirstProperty(name);
    const xParameters = property ? xParametersOf(property) : undefined;
    if (xParameters !== undefined) otherXParameters[name] = xParameters;
  }
  return {
    vevent: {
      ...readFields(vevent, VEVENT_FIELDS),
      ...xPropertiesIn(vevent, VEVENT_KNOWN),
      ...(Object.keys(otherXParameters).length > 0 ? { otherXParameters } : {}),
    },
    untracked: untrackedIn(vevent, VEVENT_KNOWN),
  };
}

/** Assemble `CalendarMeetingData.original` from the VCALENDAR parts and one VEVENT's values. */
export function originalCalendarOf(calendarParts: ReturnType<typeof readOriginalCalendarParts>, veventParts: ReturnType<typeof readOriginalVevent>): OriginalCalendar {
  return { vevent: veventParts.vevent, vcalendar: calendarParts.vcalendar, vtimezones: calendarParts.vtimezones };
}

// ---------------------------------------------------------------------------
// Writing: the inverse of reading, used to forward the organizer's values unchanged.
// ---------------------------------------------------------------------------

function writeLine<T>(component: IcalComponent, name: string, codec: ValueCodec<T>, line: IcalLine<T>): void {
  const { parameters, type, values } = codec.encode(line.value);
  component.addProperty(new ICAL.Property([name, { ...parameters, ...line.xParameters }, type, ...values] as never));
}

function writeFields<T extends object>(component: IcalComponent, values: Partial<T>, fields: FieldsFor<T>): void {
  for (const [key, field] of Object.entries(fields) as [string, OneSpec<unknown> | ManySpec<unknown>][]) {
    const value = (values as Record<string, unknown>)[key];
    if (value === undefined) continue;
    const lines = field.multiple ? (value as IcalLine<unknown>[]) : [value as IcalLine<unknown>];
    for (const line of lines) writeLine(component, field.name, field.codec, line);
  }
}

function writeXProperties(component: IcalComponent, xProperties: OriginalXProperty[] | undefined): void {
  for (const xProperty of xProperties ?? []) {
    component.addProperty(new ICAL.Property([xProperty.name, xProperty.parameters ?? {}, "unknown", xProperty.value] as never));
  }
}

/** Writes the tracked VEVENT fields and the untracked X- properties. */
export function writeOriginalVevent(vevent: IcalComponent, values: Partial<OriginalVevent>): void {
  writeFields(vevent, values, VEVENT_FIELDS);
  writeXProperties(vevent, values.xProperties);
}

/** Puts the organizer's X- parameters back on the properties written from their own `CalendarMeetingData` fields. */
export function applyOtherXParameters(vevent: IcalComponent, otherXParameters: OriginalVevent["otherXParameters"]): void {
  for (const [name, xParameters] of Object.entries(otherXParameters ?? {})) {
    const property = vevent.getFirstProperty(name);
    if (!property) continue;
    for (const [parameterName, value] of Object.entries(xParameters)) property.setParameter(parameterName, value as string);
  }
}

export function writeOriginalVcalendar(vcalendar: IcalComponent, values: OriginalVcalendar): void {
  writeFields(vcalendar, values, VCALENDAR_FIELDS);
  writeXProperties(vcalendar, values.xProperties);
}

export function buildVtimezone(timezone: OriginalVtimezone): IcalComponent {
  const vtimezone = new ICAL.Component("vtimezone");
  writeFields(vtimezone, timezone, VTIMEZONE_FIELDS);
  writeXProperties(vtimezone, timezone.xProperties);
  for (const [name, rules] of [["daylight", timezone.daylight], ["standard", timezone.standard]] as const) {
    for (const rule of rules) {
      const ruleComponent = new ICAL.Component(name);
      writeFields(ruleComponent, rule, VTIMEZONE_RULE_FIELDS);
      writeXProperties(ruleComponent, rule.xProperties);
      vtimezone.addSubcomponent(ruleComponent);
    }
  }
  return vtimezone;
}
