import { DateTime, IANAZone } from "luxon";

import type { Logger } from "../logger.js";
import { CLASSIFIER_WORKFLOW_REGISTRY } from "../types/workflow-registry.js";
import type { AmbiguousDateFormat } from "../types/index.js";
import { displayToInstant } from "./display-to-instant.js";
import { resolveZoneOffsetMinutes, DEFAULT_TIMEZONE } from "../api/timezone-allowlist.js";

/**
 * Coerces raw LLM workflowData fields to their declared types.
 *
 * LLMs output JSON — but they don't reliably distinguish between:
 * - `0` and `"0"` (number vs string)
 * - `true` and `"true"` (boolean vs string)
 * - `2` and `"2"` or `"two"` (numeric string variations)
 *
 * This module applies deterministic coercion at the classifier output boundary.
 * If a value cannot be deterministically coerced, it is nullified and a TRACK
 * log is emitted for follow-up investigation.
 *
 * Rules:
 * - string fields: accept string, number, boolean → String(). Reject objects/arrays.
 * - number fields (amounts, counts): accept number or numeric string → String().
 *   These are stored as strings because the LLM cannot reliably output numbers.
 *   Non-numeric strings (e.g. "two", "CHF 5") → null + TRACK.
 * - boolean fields: accept true/false, "true"/"false", 1/0, "1"/"0", "yes"/"no" → boolean.
 *   Anything else → null + TRACK.
 * - array fields: accept arrays, pass through. Non-arrays → null + TRACK.
 * - enum fields: accept only declared enum values. Anything else → null + TRACK.
 */

interface FieldSpec {
  name: string;
  type: string;
  required: boolean;
  enumValues?: Array<{ value: string }>;
}

/** Build a lookup from workflow name → field specs for fast access. */
const WORKFLOW_FIELDS: Map<string, FieldSpec[]> = new Map(
  CLASSIFIER_WORKFLOW_REGISTRY.map(w => [w.name, w.fields]),
);

/**
 * Coerces a numeric-like value to a string representation suitable for storage.
 * Accepts: number, or string that parses to a finite number.
 * Returns null if the value cannot be deterministically converted.
 */
function coerceNumericToString(value: unknown): string | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    // Try parsing as a number — handles "0", "149.00", "1,234.56" (after comma removal)
    const normalized = trimmed.replace(/,/g, "");
    const parsed = Number(normalized);
    if (Number.isFinite(parsed)) return String(parsed);
    return null;
  }
  return null;
}

/**
 * Coerces a boolean-like value to an actual boolean.
 * Accepts: boolean, "true"/"false", "yes"/"no", 1/0, "1"/"0".
 * Returns null if the value cannot be deterministically converted.
 */
function coerceBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true" || lower === "yes" || lower === "1") return true;
    if (lower === "false" || lower === "no" || lower === "0") return false;
    return null;
  }
  return null;
}

/**
 * Coerces a value to string. Accepts primitives — rejects objects/arrays.
 */
function coerceString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return null;
}

// Renders a rejected value for a log title — objects would otherwise read "[object Object]".
function displayValue(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

interface CoercionContext {
  signalId?: string | undefined;
  accountId?: string | undefined;
  workflow: string;
  /** Subject of the email being classified, so a report identifies it without a signal lookup. */
  subject?: string | undefined;
  /** The original input given to the classifier. Attached only to date-parse failures. */
  input?: unknown;
}

/**
 * Coerces raw workflowData fields based on the workflow registry type declarations.
 * Returns a new record with coerced values — does not mutate the input.
 */
export function coerceWorkflowData(
  workflowData: Record<string, unknown>,
  workflow: string,
  logger: Logger,
  ctx: CoercionContext,
  receivedAt: string,
  localeHints: string[] = [],
  ambiguousDateFormat: AmbiguousDateFormat = "skip",
  accountTimezone = "Europe/London",
): Record<string, unknown> {
  const { input: classifierInput, ...logCtx } = ctx;
  // A rejected value rarely explains itself — its sibling fields do (e.g. job.jobType for job.applicationStatus).
  const reportCtx = { ...logCtx, workflowData };
  const result = { ...workflowData };
  const fields = WORKFLOW_FIELDS.get(workflow);
  if (!fields) return result;

  for (const field of fields) {
    if (!(field.name in result)) continue;
    const raw = result[field.name];
    if (raw === null || raw === undefined) {
      // Already null/undefined — leave as-is (will be omitted in output)
      continue;
    }

    switch (field.type) {
      case "string": {
        if (field.enumValues) {
          // Enum field — must match a declared value exactly (case-insensitive match → store canonical)
          const coerced = coerceEnumValue(raw, field.enumValues);
          if (coerced === null) {
            logger.reportToDevTeam(`Classifier returned invalid enum value [${displayValue(raw)}] for [${workflow}.${field.name}] — nullified.`, {
              code: "classifier.coercion_failed",
              field: field.name,
              value: raw,
              expectedValues: field.enumValues.map(e => e.value),
              ...reportCtx,
            });
            result[field.name] = null;
          } else {
            result[field.name] = coerced;
          }
        } else {
          const coerced = coerceString(raw);
          if (coerced === null) {
            logger.reportToDevTeam(`Classifier returned non-coercible value [${displayValue(raw)}] for string field [${workflow}.${field.name}] — nullified.`, {
              code: "classifier.coercion_failed",
              field: field.name,
              value: raw,
              ...reportCtx,
            });
            result[field.name] = null;
          } else {
            result[field.name] = coerced;
          }
        }
        break;
      }

      case "enum": {
        const coerced = coerceEnumValue(raw, field.enumValues ?? []);
        if (coerced === null) {
          logger.reportToDevTeam(`Classifier returned invalid enum value [${displayValue(raw)}] for [${workflow}.${field.name}] — nullified.`, {
            code: "classifier.coercion_failed",
            field: field.name,
            value: raw,
            expectedValues: (field.enumValues ?? []).map(e => e.value),
            ...reportCtx,
          });
          result[field.name] = null;
        } else {
          result[field.name] = coerced;
        }
        break;
      }

      case "number": {
        // Numbers from the LLM are stored as strings — see design doc.
        const coerced = coerceNumericToString(raw);
        if (coerced === null) {
          logger.reportToDevTeam(`Classifier returned non-numeric value [${displayValue(raw)}] for number field [${workflow}.${field.name}] — nullified.`, {
            code: "classifier.coercion_failed",
            field: field.name,
            value: raw,
            ...reportCtx,
          });
          result[field.name] = null;
        } else {
          result[field.name] = coerced;
        }
        break;
      }

      case "boolean": {
        const coerced = coerceBoolean(raw);
        if (coerced === null) {
          logger.reportToDevTeam(`Classifier returned non-boolean value [${displayValue(raw)}] for boolean field [${workflow}.${field.name}] — nullified.`, {
            code: "classifier.coercion_failed",
            field: field.name,
            value: raw,
            ...reportCtx,
          });
          result[field.name] = null;
        } else {
          result[field.name] = coerced;
        }
        break;
      }

      case "date": {
        const coerced = coerceDate(raw, receivedAt, localeHints, ambiguousDateFormat, accountTimezone);
        if (coerced === null && typeof raw === "string" && raw.trim() !== "") {
          if (isAmbiguousSlashSkip(raw, ambiguousDateFormat)) {
            // Expected policy skip — the date is a valid slash format but its
            // month/day order is ambiguous and the account opted to skip. Omit the
            // raw date: the value itself is not the problem, the ambiguity is.
            logger.warn("Classifier returned an ambiguous slash date format — skipped per account setting.", {
              code: "classifier.date_ambiguous_skipped",
              field: field.name,
              ...logCtx,
            });
          } else {
            const unsupported = unsupportedLocales(localeHints);
            logger.reportToDevTeam(`Classifier returned unparseable date value [${raw}] for [${workflow}.${field.name}] — nullified.`, {
              code: "classifier.date_parse_failed",
              field: field.name,
              value: raw,
              ...(unsupported.length > 0 ? { unsupportedLocaleHints: unsupported } : {}),
              ...reportCtx,
              input: classifierInput,
            });
          }
        }
        result[field.name] = coerced;
        // Compute the UTC instant once, here, alongside the display string. The
        // account timezone is only a fallback for offset-free display strings.
        // Stored as a "<field>Instant" sibling so downstream consumers (resource
        // resolution, thread triggers) never reparse the display string.
        result[`${field.name}Instant`] = coerced === null ? null : displayToInstant(coerced, accountTimezone);
        break;
      }

      case "array": {
        if (!Array.isArray(raw)) {
          logger.reportToDevTeam(`Classifier returned non-array value [${displayValue(raw)}] for array field [${workflow}.${field.name}] — nullified.`, {
            code: "classifier.coercion_failed",
            field: field.name,
            value: raw,
            ...reportCtx,
          });
          result[field.name] = null;
        }
        // Arrays pass through as-is — inner element coercion is out of scope
        // (items are typed loosely in the registry as notes)
        break;
      }

      default:
        // Unknown type in registry — pass through without coercion
        break;
    }
  }

  // Post-coercion defaults — workflow-specific fields that should never be empty
  if (workflow === "payments" && !result.date) {
    const dt = DateTime.fromISO(receivedAt, { zone: "utc" });
    if (dt.isValid) {
      result.date = dt.toFormat("yyyy-MM-dd");
    }
  }

  return result;
}

function coerceEnumValue(raw: unknown, enumValues: Array<{ value: string }>): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  for (const ev of enumValues) {
    if (ev.value.toLowerCase() === trimmed) return ev.value;
  }
  return null;
}

/**
 * Formats for human-readable date parsing (first match wins after ISO).
 * Slash-separated numeric formats are explicitly excluded — they are ambiguous.
 */
const BASE_DATE_FORMATS_WITH_YEAR = [
  "d MMMM yyyy",
  "MMMM d, yyyy",
  "d MMM yyyy",
  "MMM d, yyyy",
  "dd.MM.yyyy",
];

const BASE_DATE_FORMATS_YEARFREE = [
  "d MMMM",
  "MMMM d",
  "d MMM",
  "MMM d",
];

/**
 * Expands a format list with a leading-weekday variant of each entry, using luxon's
 * own "ccc"/"cccc" weekday tokens rather than an enumerated word list — those tokens
 * resolve locale-specific weekday names via Intl (same mechanism already relied on for
 * MMM/MMMM month names below), so this covers "Fri, ...", "Friday, ...", and their
 * equivalents in any locale hint without us hardcoding weekday names per language.
 */
function withWeekdayPrefix(formats: string[]): string[] {
  return formats.flatMap(fmt => [fmt, `ccc, ${fmt}`, `cccc, ${fmt}`, `ccc ${fmt}`, `cccc ${fmt}`]);
}

/**
 * Expands a format list with a trailing-period variant for any bare "MMM" token (not
 * "MMMM"), e.g. "MMM d, yyyy" → also try "MMM. d, yyyy". Many locales abbreviate months
 * with a trailing period (English "Nov.", French "janv."); luxon's MMM token already
 * resolves the locale-specific abbreviation itself, so adding the period as a literal
 * in the format string covers it without us enumerating month abbreviations.
 */
function withAbbrevMonthPeriod(formats: string[]): string[] {
  const bareMmm = /(?<!M)MMM(?!M)/;
  return formats.flatMap(fmt => (bareMmm.test(fmt) ? [fmt, fmt.replace(bareMmm, "MMM.")] : [fmt]));
}

const DATE_FORMATS_WITH_YEAR = withWeekdayPrefix(withAbbrevMonthPeriod(BASE_DATE_FORMATS_WITH_YEAR));
const DATE_FORMATS_YEARFREE = withWeekdayPrefix(withAbbrevMonthPeriod(BASE_DATE_FORMATS_YEARFREE));

/**
 * Trailing time connectors by base language subtag — the mirror image of
 * `DATE_CONNECTORS_BY_LANG` below (which handles a connector introducing the
 * DATE portion when time comes first). These introduce the TIME portion when
 * the date comes first, e.g. German "3 Januar 2027 um 18:00", French "1
 * février 2027 à 18:00". Same words as `LEADING_TIME_CONNECTOR` since a
 * connector reads the same whichever side it falls on.
 */
const TRAILING_TIME_CONNECTOR_WORDS = ["at", "um", "à", "a las", "alle", "om"];

const TIME_SUFFIXES = [
  "",
  " HH:mm",
  " h:mm a",
  ...TRAILING_TIME_CONNECTOR_WORDS.flatMap(word => [` '${word}' HH:mm`, ` '${word}' h:mm a`]),
  // Comma before the time, and a dot instead of a colon (e.g. "Oct 27, 2026, 18.30").
  ", HH.mm",
  // Dot-separated time (dot instead of colon), covering 24h and 12h-meridiem forms
  // with and without a comma before the time — e.g. "November 4th, 10.00 AM".
  " HH.mm",
  " h.mm a",
  ", h.mm a",
];

/** Ordinal day suffixes ("1st", "2nd", "3rd", "10th") — luxon's `d` token needs a bare number. */
const ORDINAL_DAY_SUFFIX = /(\d)(?:st|nd|rd|th)\b/gi;

/**
 * Non-English ordinal day markers, tried unconditionally like `ORDINAL_DAY_SUFFIX`
 * above — same safety property: each pattern only matches its own language's
 * literal marker, so it's a no-op everywhere else. French "1er"/"2ème", Spanish/
 * Italian "1º"/"2ª"/"3°", and German's ordinal period ("3. Januar" → "3 Januar",
 * only stripped when followed by whitespace so "03.02.2027" is untouched).
 */
const FR_ORDINAL_SUFFIX = /(\d)(?:er|re|ème)\b/gi;
const ES_IT_ORDINAL_SUFFIX = /(\d)[ºª°]/g;
const DE_ORDINAL_PERIOD = /(\d)\.(?=\s)/g;

/**
 * Dutch ordinal suffix ("3e januari" → "3 januari"). Unlike the markers above,
 * a bare "e" straight after a digit is not safely a no-op elsewhere (e.g.
 * scientific notation "3e10"), so this is only applied when "nl" is an actual
 * locale hint rather than tried unconditionally.
 */
const NL_ORDINAL_SUFFIX = /(\d)e\b/gi;

/**
 * A trailing timezone token after the time: an alphabetic abbreviation ("CEST",
 * "PST"), a numeric UTC/GMT offset ("GMT+2", "UTC-05:00"), or either wrapped in
 * parentheses ("(CEST)"). Captured (group 1) and stripped before format parsing,
 * then resolved to a numeric offset via the allowlist. Requires a leading space
 * so it never bites into the date itself.
 */
const TRAILING_ZONE_TOKEN = /\s\(?((?:UTC|GMT)(?:[+-]\d{1,2}(?::?\d{2})?)?|[+-]\d{2}:?\d{2}|(?!AM$|PM$)[A-Za-z]{2,5})\)?\s*$/i;

/**
 * A trailing IANA zone name after the time ("Europe/Zurich",
 * "America/Argentina/Buenos_Aires"), optionally parenthesized. Unlike an
 * abbreviation it names no fixed offset, so the offset is resolved for the
 * parsed date (DST-aware). Only accepted when luxon recognises the zone.
 */
const TRAILING_IANA_ZONE = /\s\(?([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)\)?\s*$/;

/** Pattern to detect slash-separated numeric dates (e.g. 01/02/2025, 1/2/25). */
const SLASH_DATE_PATTERN = /\d+\/\d+/;

/** Captures the two numeric components and optional year of a slash date. */
const SLASH_DATE_COMPONENTS = /(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/;

/**
 * True when a value was nullified specifically because it is a slash date whose
 * component order is genuinely ambiguous (both ≤ 12) and the account setting is
 * `skip`. Lets the caller downgrade the log to a WARN without the raw date — this
 * is an expected policy skip, not a parse failure. A slash date with a component
 * > 12 is unambiguous and would have parsed, so it is never an ambiguous skip.
 */
export function isAmbiguousSlashSkip(value: unknown, ambiguousDateFormat: AmbiguousDateFormat): boolean {
  if (ambiguousDateFormat !== "skip") return false;
  if (typeof value !== "string") return false;
  const match = value.trim().match(SLASH_DATE_COMPONENTS);
  if (!match) return false;
  const first = Number(match[1]);
  const second = Number(match[2]);
  return first >= 1 && first <= 12 && second >= 1 && second <= 12;
}

/** Captures an optional clock time (with optional meridiem) anywhere in the string. */
const SLASH_DATE_TIME = /(\d{1,2}):(\d{2})\s*([ap])\.?\s*m\.?/i;
const SLASH_DATE_TIME_24H = /(\d{1,2}):(\d{2})/;

/**
 * Parses a slash-separated numeric date, disambiguating month/day order.
 *
 * Disambiguation:
 * - If the first component > 12, it must be the day → day_then_month order.
 * - Else if the second component > 12, it must be the day → month_then_day order.
 * - Else both are ≤ 12 (genuinely ambiguous) → use `ambiguousDateFormat`:
 *   month_then_day → first is month; day_then_month → first is day; skip → null.
 *
 * A two-digit year is interpreted via luxon's pivot (fromObject with a 4-digit
 * year is unambiguous; two-digit years are expanded to 20xx by prefixing). A
 * missing year resolves to the next future occurrence relative to receivedAt.
 * An optional trailing time (after any separator, including "|") is preserved.
 */
function coerceSlashDate(
  input: string,
  receivedAt: DateTime,
  ambiguousDateFormat: AmbiguousDateFormat,
): string | null {
  const dateMatch = input.match(SLASH_DATE_COMPONENTS);
  if (!dateMatch) return null;

  const first = Number(dateMatch[1]);
  const second = Number(dateMatch[2]);
  const yearRaw = dateMatch[3];

  let month: number;
  let day: number;
  if (first > 12 && second <= 12) {
    day = first; month = second;
  } else if (second > 12 && first <= 12) {
    month = first; day = second;
  } else if (first > 12 && second > 12) {
    return null; // Neither can be a month — not a real date.
  } else {
    // Ambiguous — both ≤ 12.
    if (ambiguousDateFormat === "skip") return null;
    if (ambiguousDateFormat === "month_then_day") { month = first; day = second; }
    else { day = first; month = second; }
  }

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  // Optional time — prefer meridiem form, fall back to bare 24h. Search the whole
  // string so separators like "03/02/2027 | 18:30" don't need special handling.
  let hour: number | null = null;
  let minute = 0;
  const meridiem = input.match(SLASH_DATE_TIME);
  const bare = input.match(SLASH_DATE_TIME_24H);
  if (meridiem) {
    hour = Number(meridiem[1]) % 12;
    if (meridiem[3]!.toLowerCase() === "p") hour += 12;
    minute = Number(meridiem[2]);
  } else if (bare) {
    hour = Number(bare[1]);
    minute = Number(bare[2]);
  }

  const hasTime = hour !== null;

  let dt: DateTime;
  if (yearRaw !== undefined) {
    const year = yearRaw.length === 2 ? 2000 + Number(yearRaw) : Number(yearRaw);
    dt = DateTime.fromObject({ year, month, day, ...(hasTime ? { hour: hour!, minute } : {}) });
  } else {
    const resolved = resolveYearFree(month, day, receivedAt);
    dt = hasTime ? resolved.set({ hour: hour!, minute }) : resolved;
  }

  if (!dt.isValid) return null;
  if (hasTime) return `${dt.toFormat("yyyy-MM-dd")}T${dt.toFormat("HH:mm")}`;
  return dt.toFormat("yyyy-MM-dd");
}

/**
 * Resolves a year-free date to the next occurrence strictly after receivedAt.
 * If the candidate (in the receivedAt year) is after receivedAt, use it.
 * Otherwise advance to the next year.
 */
function resolveYearFree(month: number, day: number, receivedAt: DateTime): DateTime {
  const candidate = DateTime.fromObject({ year: receivedAt.year, month, day });
  if (candidate > receivedAt) return candidate;
  return DateTime.fromObject({ year: receivedAt.year + 1, month, day });
}

/**
 * Known locale time-noise suffixes that carry no semantic value beyond the time digits.
 * Stripped before attempting format-based parsing.
 */
const LOCALE_TIME_NOISE = /(?<=\d)\s*(?:Uhr|o'clock|h(?:rs?)?|heure[s]?|ч(?:ас(?:ов|а)?)?|uur|ore|godzin[ay]?)\s*$/i;

/**
 * Dotted meridiem markers (a.m./p.m. and locale-cased variants) that luxon's `a`
 * token does not match — it expects the undotted form (am/AM). Only the meridiem
 * is normalized; other periods (dd.MM.yyyy separators, MMM. month abbreviations)
 * are left intact. Requires a preceding digit so it can't collide with sentence text.
 */
const DOTTED_MERIDIEM = /(?<=\d)\s*([ap])\.\s*m\.?/gi;

/**
 * Date connectors by base language subtag. Emails often phrase appointments
 * time-first ("9:30 a.m. on February 1"), but every parse format is date-first.
 * These connectors introduce the DATE portion in a time-first string; we use the
 * classifier-detected locale to pick the right one and reorder to date-first.
 *
 * Ordering within each list matters: multi-word/longer connectors first so they
 * match before a shorter substring (e.g. "a las" before any bare token).
 */
const DATE_CONNECTORS_BY_LANG: Record<string, string[]> = {
  en: ["on"],
  de: ["am"],
  fr: ["le"],
  es: ["el"],
  it: ["il"],
  nl: ["op"],
};

/**
 * Base language subtags this file has explicit ordinal/connector support for
 * (mirrors `DATE_CONNECTORS_BY_LANG`'s keys). A locale hint outside this set on
 * a date that still failed to parse is a coverage-gap signal worth surfacing in
 * TRACK logs — the same way this file's own fr/de/nl support was discovered.
 */
const SUPPORTED_DATE_LOCALES = new Set(Object.keys(DATE_CONNECTORS_BY_LANG));

/**
 * Returns the base language subtags from `localeHints` that this file has no
 * explicit ordinal/connector support for. Used to flag date-parse failures
 * that may be a genuine locale coverage gap rather than a malformed value.
 */
function unsupportedLocales(localeHints: string[]): string[] {
  return [...new Set(localeHints.map(h => h.split("-")[0]!.toLowerCase()))].filter(
    lang => !SUPPORTED_DATE_LOCALES.has(lang),
  );
}

/**
 * Leading time connectors that introduce the TIME portion when it comes first
 * (German "um 17:00", French "à 14:30"). Stripped from the front before reorder
 * so the residual time token is clean. English "at" is handled by TIME_SUFFIXES.
 */
const LEADING_TIME_CONNECTOR = /^(?:um|à|a las|alle|om)\s+/i;

/** A bare clock time at the start of the string: "9:30", "14:30". */
const LEADING_TIME = /^\d{1,2}:\d{2}/;

/** An optional meridiem token immediately following a leading time: " am", " p.m.". */
const LEADING_MERIDIEM = /^\s*[ap]\.?\s*m\.?/i;

/**
 * Reorders a time-first string ("TIME <connector> DATE") into date-first
 * ("DATE TIME") so the existing date-first format machinery can parse it.
 * Returns the original string unchanged if it is not time-first.
 *
 * Locale-driven: the DATE connector is chosen from the detected language subtags,
 * which avoids cross-locale collisions (German "am" is a connector only under a
 * German hint, never treated as the English meridiem).
 */
function reorderTimeFirst(input: string, localeHints: string[]): string {
  const withoutLeadConnector = input.replace(LEADING_TIME_CONNECTOR, "");
  const timeMatch = withoutLeadConnector.match(LEADING_TIME);
  if (!timeMatch) return input;

  // Text after the bare clock time, before any meridiem token is consumed.
  const afterTime = withoutLeadConnector.slice(timeMatch[0].length);

  const langs = new Set(localeHints.map(h => h.split("-")[0]!.toLowerCase()));
  langs.add("en"); // English "on" is always in scope regardless of hint
  const connectors = [...langs].flatMap(lang => DATE_CONNECTORS_BY_LANG[lang] ?? []);

  // Try connector match twice: once treating a bare meridiem word as a connector
  // (German "am"), once treating it as the time's meridiem (English "9:30 am on").
  // Prefer the meridiem-inclusive read so "9:30 am on <date>" keeps its meridiem;
  // fall back to bare-time read so "17:00 am <date>" (de) reorders correctly.
  const meridiemMatch = afterTime.match(LEADING_MERIDIEM);
  const candidates: Array<{ time: string; rest: string }> = [];
  if (meridiemMatch) {
    candidates.push({
      time: (timeMatch[0] + meridiemMatch[0]).trim(),
      rest: afterTime.slice(meridiemMatch[0].length).trimStart(),
    });
  }
  candidates.push({ time: timeMatch[0].trim(), rest: afterTime.trimStart() });

  for (const { time, rest } of candidates) {
    for (const connector of connectors) {
      const re = new RegExp(`^${connector}\\s+`, "i");
      if (re.test(rest)) {
        const datePart = rest.replace(re, "");
        return `${datePart} ${time}`;
      }
    }
  }
  return input;
}

/**
 * Coerces a raw date value into a Display_Date string.
 *
 * Parse order:
 * 1. ISO 8601 (with or without offset)
 * 2. Human-readable formats (day MMMM yyyy, MMMM d yyyy, dot-separated, year-free, with/without time)
 * 3. Locale-aware fallback using localeHints (Content-Language, html lang, classifier-detected)
 * 4. null on failure
 *
 * Slash-separated numeric dates ("03/02/2027") are disambiguated by value where
 * possible (a component > 12 must be the day); when both components are ≤ 12 the
 * order is genuinely ambiguous and the account's `ambiguousDateFormat` setting
 * decides (month_then_day / day_then_month / skip).
 *
 * Output format:
 * - date+time+offset → "YYYY-MM-DDTHH:mm±HH:mm"
 * - date+time, no offset → "YYYY-MM-DDTHH:mm"
 * - date only → "YYYY-MM-DD"
 */
export function coerceDate(
  value: unknown,
  receivedAt: string,
  localeHints: string[] = [],
  ambiguousDateFormat: AmbiguousDateFormat = "skip",
  accountTimezone: string = DEFAULT_TIMEZONE,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;

  const receivedAtDt = DateTime.fromISO(receivedAt, { zone: "utc" });

  // Slash-separated numeric dates are ambiguous (dd/MM vs MM/dd). Disambiguate by
  // value, else fall back to the account setting. Handled before the format loops
  // because ISO/word-based formats never contain slashes.
  if (SLASH_DATE_PATTERN.test(trimmed)) {
    return coerceSlashDate(trimmed, receivedAtDt, ambiguousDateFormat);
  }

  // 1. Try ISO 8601
  const iso = DateTime.fromISO(trimmed, { setZone: true });
  if (iso.isValid) {
    return formatDisplayDate(iso, trimmed);
  }

  // Reorder time-first phrasings ("9:30 a.m. on February 1") into date-first,
  // then normalize dotted meridiem (a.m. → am) so luxon's `a` token matches, then
  // strip locale time noise (e.g. "Uhr", "o'clock") and a trailing zone abbreviation
  // (e.g. "(CEST)") for format-based parsing. Ordinal day suffixes ("3rd", "10th")
  // and the non-standard "Sept" abbreviation are normalized to forms luxon's `d`/`MMM`
  // tokens accept.
  const reordered = reorderTimeFirst(trimmed, localeHints);
  const normalized = reordered.replace(DOTTED_MERIDIEM, " $1m");
  const hintedLangs = new Set(localeHints.map(h => h.split("-")[0]!.toLowerCase()));

  // Capture a trailing timezone token (e.g. "CEST", "(CEST)", "GMT+2", "UTC-5")
  // and strip it so the residual date+time parses on the format path, which has
  // no zone token of its own. A zone always follows a time-of-day, so an
  // alphabetic token is only treated as a zone when a time precedes it —
  // otherwise a bare trailing month name ("15 March") would be mistaken for one.
  // Numeric/UTC/GMT tokens are unambiguous and accepted without that guard.
  const ianaMatch = normalized.match(TRAILING_IANA_ZONE);
  const ianaBefore = ianaMatch ? normalized.slice(0, ianaMatch.index) : "";
  const ianaZone = ianaMatch && IANAZone.isValidZone(ianaMatch[1]!) && /\d[:.]\d/.test(ianaBefore) ? ianaMatch[1]! : null;
  const zoneSource = ianaZone !== null ? ianaBefore.trimEnd() : normalized;

  const zoneMatch = ianaZone !== null ? null : zoneSource.match(TRAILING_ZONE_TOKEN);
  const candidateToken = zoneMatch ? zoneMatch[1]! : null;
  const tokenIsAlphabetic = candidateToken !== null && /^[A-Za-z]+$/.test(candidateToken) && !/^(?:UTC|GMT)$/i.test(candidateToken);
  const beforeToken = zoneMatch ? zoneSource.slice(0, zoneMatch.index) : zoneSource;
  const timePrecedesToken = /\d[:.]\d/.test(beforeToken);
  const acceptZone = candidateToken !== null && (!tokenIsAlphabetic || timePrecedesToken);
  const zoneToken = acceptZone ? candidateToken : null;
  const withoutZone = acceptZone ? beforeToken.trimEnd() : zoneSource;

  let cleaned = withoutZone
    .replace(LOCALE_TIME_NOISE, "")
    .replace(ORDINAL_DAY_SUFFIX, "$1")
    .replace(FR_ORDINAL_SUFFIX, "$1")
    .replace(ES_IT_ORDINAL_SUFFIX, "$1")
    .replace(DE_ORDINAL_PERIOD, "$1")
    .replace(/\bSept\b/gi, "Sep");
  if (hintedLangs.has("nl")) cleaned = cleaned.replace(NL_ORDINAL_SUFFIX, "$1");
  cleaned = cleaned.trim();
  const input = cleaned || trimmed;

  // Applies the resolved trailing-zone offset (if any) to a parsed date+time,
  // emitting YYYY-MM-DDTHH:mm±HH:mm. Falls back to the offset-free format when no
  // zone token was present or the token is unrecognized.
  const finalize = (parsed: DateTime, hasTime: boolean): string => {
    if (hasTime && (ianaZone !== null || zoneToken !== null)) {
      const offsetMinutes = ianaZone !== null
        ? DateTime.fromObject(
          { year: parsed.year, month: parsed.month, day: parsed.day, hour: parsed.hour, minute: parsed.minute },
          { zone: ianaZone },
        ).offset
        : resolveZoneOffsetMinutes(zoneToken!, accountTimezone);
      if (offsetMinutes !== null) {
        const sign = offsetMinutes < 0 ? "-" : "+";
        const abs = Math.abs(offsetMinutes);
        const off = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
        return `${parsed.toFormat("yyyy-MM-dd")}T${parsed.toFormat("HH:mm")}${off}`;
      }
    }
    return formatDisplayDate(parsed, trimmed, hasTime);
  };

  // 2. Try human-readable formats with year + time variants
  for (const fmt of DATE_FORMATS_WITH_YEAR) {
    for (const timeSuffix of TIME_SUFFIXES) {
      const fullFmt = fmt + timeSuffix;
      const parsed = DateTime.fromFormat(input, fullFmt);
      if (parsed.isValid) {
        return finalize(parsed, timeSuffix !== "");
      }
    }
  }

  // 3. Try year-free formats + time variants
  for (const fmt of DATE_FORMATS_YEARFREE) {
    for (const timeSuffix of TIME_SUFFIXES) {
      const fullFmt = fmt + timeSuffix;
      const parsed = DateTime.fromFormat(input, fullFmt);
      if (parsed.isValid) {
        const resolved = resolveYearFree(parsed.month, parsed.day, receivedAtDt);
        if (timeSuffix !== "") {
          const withTime = resolved.set({ hour: parsed.hour, minute: parsed.minute });
          return finalize(withTime, true);
        }
        return resolved.toFormat("yyyy-MM-dd");
      }
    }
  }

  // 4. Locale-aware fallback — try each locale hint with all formats
  const uniqueLocales = [...new Set(localeHints.filter(Boolean))];
  for (const locale of uniqueLocales) {
    for (const fmt of DATE_FORMATS_WITH_YEAR) {
      for (const timeSuffix of TIME_SUFFIXES) {
        const fullFmt = fmt + timeSuffix;
        const parsed = DateTime.fromFormat(input, fullFmt, { locale });
        if (parsed.isValid) {
          return finalize(parsed, timeSuffix !== "");
        }
      }
    }
    for (const fmt of DATE_FORMATS_YEARFREE) {
      for (const timeSuffix of TIME_SUFFIXES) {
        const fullFmt = fmt + timeSuffix;
        const parsed = DateTime.fromFormat(input, fullFmt, { locale });
        if (parsed.isValid) {
          const resolved = resolveYearFree(parsed.month, parsed.day, receivedAtDt);
          if (timeSuffix !== "") {
            const withTime = resolved.set({ hour: parsed.hour, minute: parsed.minute });
            return finalize(withTime, true);
          }
          return resolved.toFormat("yyyy-MM-dd");
        }
      }
    }
  }

  return null;
}

/**
 * Formats a parsed DateTime into the Display_Date output format.
 * - Has offset in original input → preserve as YYYY-MM-DDTHH:mm±HH:mm
 * - Has time but no offset → YYYY-MM-DDTHH:mm
 * - Date only → YYYY-MM-DD
 */
function formatDisplayDate(dt: DateTime, originalInput: string, hasTime?: boolean): string {
  const inputHasOffset = hasExplicitOffset(originalInput);
  const inputHasTime = hasTime ?? hasTimeComponent(originalInput);

  if (inputHasTime && inputHasOffset) {
    // Preserve the offset — format as YYYY-MM-DDTHH:mm±HH:mm
    const offset = dt.toFormat("ZZ");
    return `${dt.toFormat("yyyy-MM-dd")}T${dt.toFormat("HH:mm")}${offset}`;
  }
  if (inputHasTime) {
    return `${dt.toFormat("yyyy-MM-dd")}T${dt.toFormat("HH:mm")}`;
  }
  return dt.toFormat("yyyy-MM-dd");
}

/** Checks if the original string has an explicit timezone offset (Z, +HH:mm, -HH:mm). */
function hasExplicitOffset(input: string): boolean {
  // Z at end after a T separator (ISO style)
  if (/T.+Z$/i.test(input)) return true;
  // +HH:mm or -HH:mm at end
  if (/[+-]\d{2}:\d{2}$/.test(input)) return true;
  // +HHmm or -HHmm at end (compact offset)
  if (/[+-]\d{4}$/.test(input)) return true;
  return false;
}

/** Checks if the original string contains a time component. */
function hasTimeComponent(input: string): boolean {
  // ISO with T separator followed by time
  if (/T\d{2}:\d{2}/.test(input)) return true;
  // Human time pattern: digits:digits, possibly followed by AM/PM
  // Only matches if the colon-separated digits appear after a space (not standalone)
  if (/\s\d{1,2}:\d{2}/.test(input)) return true;
  return false;
}

// Exported for testing
export { coerceNumericToString, coerceBoolean, coerceString };
