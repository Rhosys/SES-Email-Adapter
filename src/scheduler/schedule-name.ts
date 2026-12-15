import { createHash } from "node:crypto";
import type { CalendarReminderPurpose } from "./calendar-reminder.js";

const MAX_LENGTH = 64;

/**
 * Build a schedule name: {accountId}.{signalId}.{suffix}
 * If full name exceeds 64 chars, suffix is replaced with base64url(SHA1(suffix)) sliced to fit.
 * Pattern constraint: [0-9a-zA-Z-_.]+
 */
export function buildScheduleName(accountId: string, signalId: string, suffix: string): string {
  const prefix = `${accountId}.${signalId}.`;
  const fullName = `${prefix}${suffix}`;

  if (fullName.length <= MAX_LENGTH) {
    return fullName;
  }

  const budget = MAX_LENGTH - prefix.length;
  const hash = createHash("sha1").update(suffix).digest("base64url");
  return `${prefix}${hash.slice(0, budget)}`;
}

/**
 * The schedule name of a calendar reminder: one per calendar event signal per purpose, rebuilt
 * identically on every delivery from the signal's DynamoDB keys (its `id` is regenerated on a
 * redelivery). Hashing keeps it within the 64-character limit: 17 (account id) + 1 + 43.
 */
export function buildCalendarScheduleName(accountId: string, signalLookupId: string, sortKey: string, purpose: CalendarReminderPurpose): string {
  return `${accountId}.${createHash("sha256").update(`${signalLookupId}\0${sortKey}\0${purpose}`).digest("base64url")}`;
}
